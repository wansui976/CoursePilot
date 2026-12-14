#!/usr/bin/env node
// WorkBuddy ⇄ CoursePilot bridge entrypoint.
// Zero dependencies: node: builtins only. Listens on 127.0.0.1 by default.
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { VERSION, loadConfig, defaultConfigPath, warnIfExposed, saveConfig, saveAccount, defaultVaultRoot } from './config.mjs';
import { createLogger } from './log.mjs';
import { allow, unauthorizedBody, corsHeadersFor, isExposedBind, isLoopback } from './auth.mjs';
import { Credentials } from './upstream.mjs';
import { startLogin, pollLogin, verificationUriOf } from './oauth.mjs';
import { renderQrSvg } from './qr.mjs';
import { createOpenAiService } from './openai.mjs';
import { createAnthropicService } from './anthropic.mjs';

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

/* ------------------------------------------------------------------ */
/* runtime                                                             */
/* ------------------------------------------------------------------ */

const { config, path: configPath, created } = loadConfig();
const log = createLogger({
  level: process.env.WORKBUDDY_BRIDGE_LOG_LEVEL || config.log?.level,
  file: config.log?.file || '',
});

const runtime = {
  version: VERSION,
  startedAt: Date.now(),
  config,
  configPath,
  log,
  inflight: 0,
  ring: [],
  upstreamState: { chat: 'untested', models: 'untested', meter: 'untested', lastProbeMs: null },
  modelsCache: null,
  lastPromptTokens: 0,
  hooks: {},
  routes: null,
};

runtime.credentials = new Credentials({
  region: config.region ?? 'cn',
  accountId: config.accountId ?? null,
  log,
  refreshSkewSec: config.upstream?.refreshSkewSec ?? 7200,
});

const openaiSvc = createOpenAiService(runtime);
const anthropicSvc = createAnthropicService(runtime);

/* ------------------------------------------------------------------ */
/* response helpers                                                    */
/* ------------------------------------------------------------------ */

/**
 * CORS headers for one request, from the single shared definition in auth.mjs.
 * A wildcard would let any page read responses; an Origin is only echoed when local.
 */
function corsHeaders(req) {
  return corsHeadersFor(req, config.cors);
}

function sendJson(res, status, obj, extra = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...corsHeaders(res.req),
    ...extra,
  });
  res.end(body);
}

function notFound(res, pathname) {
  sendJson(res, 404, {
    error: {
      message: `未知路径 ${pathname}。可用：GET /healthz, GET /v1/models, POST /v1/chat/completions, POST /v1/messages, GET /v1/credits, GET /api/credits, GET /`,
      type: 'workbuddy_not_found',
      code: 'not_found',
      param: null,
    },
  });
}

function notImplemented(res, what) {
  sendJson(res, 501, {
    error: {
      message: `${what} 尚未接入（对应模块未安装）。桥的其余能力正常。`,
      type: 'workbuddy_not_implemented',
      code: 'not_implemented',
      param: null,
    },
  });
}

/* ------------------------------------------------------------------ */
/* route registry (add/register) — credits module mounts here          */
/* ------------------------------------------------------------------ */

const routeTable = new Map(); // "METHOD /path" → handler(req,res,ctx)

const routes = {
  add(method, path, handler) {
    routeTable.set(`${String(method).toUpperCase()} ${normalizePath(path)}`, handler);
    return routes;
  },
  set(key, handler) {
    const [method, path] = String(key).split(/\s+/);
    return routes.add(method, path, handler);
  },
  register(entry) {
    if (Array.isArray(entry)) {
      for (const e of entry) routes.register(e);
      return routes;
    }
    const method = entry?.method ?? 'GET';
    const path = entry?.path ?? entry?.route;
    const handler = entry?.handler ?? entry?.fn;
    if (path && typeof handler === 'function') {
      const methods = Array.isArray(method) ? method : [method];
      for (const m of methods) routes.add(m, path, handler);
    }
    return routes;
  },
  has(method, path) {
    return routeTable.has(`${String(method).toUpperCase()} ${normalizePath(path)}`);
  },
  list() {
    return [...routeTable.keys()];
  },
};
runtime.routes = routes;

function normalizePath(p) {
  const s = String(p ?? '/').split('?')[0];
  const trimmed = s.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

/* ------------------------------------------------------------------ */
/* core handlers                                                       */
/* ------------------------------------------------------------------ */

function handleHealthz(req, res) {
  // Unauthenticated by design (supervisors probe it). Identity-bearing fields
  // (vaultPath / accountId) are withheld unless the caller is on this machine AND the
  // bridge is bound loopback-only: with an exposed bind a LAN peer's remoteAddress can
  // still look loopback through some proxies, so the bind is checked too (M2).
  const exposeIdentity = isLoopback(req.socket?.remoteAddress) && !isExposedBind(config.host);
  sendJson(res, 200, openaiSvc.health({ exposeIdentity }));
}

async function handleModels(req, res) {
  const refresh = /[?&]refresh=1\b/.test(req.url ?? '');
  const payload = await openaiSvc.listModels({ refresh });
  sendJson(res, 200, payload);
}

/* OpenAI's spec says `stream` defaults to false: a client that omits it wants one JSON
   body. Defaulting to true here breaks every ordinary SDK caller whose parser expects
   `chat.completion` — it gets `text/event-stream` instead and reports "response is not
   JSON". Callers that want SSE must say `stream: true`. */
async function handleChat(req, res) {
  runtime.upstreamState.chat = 'ok';
  await openaiSvc.chatCompletions(req, res, { streamDefault: false });
}

async function handleMessages(req, res) {
  runtime.upstreamState.chat = 'ok';
  await anthropicSvc.messages(req, res, openaiSvc);
}

/* The HUD is an anonymous page on `/`: anyone who can reach 127.0.0.1:8797 can load it, and it
   renders numbers pulled from upstream + the local DB. Every interpolation goes through esc(),
   but a single missed one would be a live XSS on a page that speaks to a credentialed bridge.
   A CSP is the structural guard: inline script/style stay allowed (the page IS one inline
   script), but no external origin, no eval, and no framing. `frame-ancestors 'none'` matters
   because the HUD is loopback-only — a remote tab must not be able to frame it. */
const HUD_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function hudSecurityHeaders() {
  return {
    'Content-Security-Policy': HUD_CSP,
    // Belt and braces for the same intent as frame-ancestors, honoured by older browsers.
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
}

function handleHudFallback(req, res) {
  const hudPath = join(SRC_DIR, '..', 'public', 'index.html');
  if (!existsSync(hudPath)) return notImplemented(res, '积分面板 HUD');
  try {
    const html = readFileSync(hudPath);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': html.length,
      'Cache-Control': 'no-cache',
      ...hudSecurityHeaders(),
      ...corsHeaders(req),
    });
    res.end(html);
  } catch (err) {
    log.warn('hud_read_failed', { error: String(err?.message ?? err) });
    notImplemented(res, '积分面板 HUD');
  }
}

function handleCreditsFallback(req, res) {
  notImplemented(res, '积分面板数据（credits 模块）');
}

function handleCheckinFallback(req, res) {
  // Only reached when ./credits/index.mjs failed to import. The real签到 lives there; this
  // fallback must not claim the upstream lacks the endpoint (it does — see PROTOCOL §8.7).
  notImplemented(res, '签到接口（credits 模块未加载）');
}

function handleAuthStatus(req, res) {
  const c = runtime.credentials;
  sendJson(res, 200, {
    loggedIn: c.present,
    account: c.present ? { uid: c.uid, maskedUid: c.maskedUid, domain: c.domain, expiresInSec: c.expiresInSec } : null,
    vaultRoot: defaultVaultRoot(),
    region: config.region ?? 'cn',
  });
}

async function handleAuthStart(req, res) {
  const result = await startLogin({ region: config.region ?? 'cn', base: config.auth?.baseUrl });
  if (result.error) return sendJson(res, 502, { error: { message: result.error, type: 'workbuddy_auth', code: 'start_failed', param: null } });
  sendJson(res, 200, result);
}

async function handleAuthQr(req, res, ctx) {
  const loginId = String(ctx.query?.loginId ?? '');
  const uri = verificationUriOf(loginId);
  if (!uri) return sendJson(res, 404, { error: { message: '登录会话不存在或已过期', type: 'workbuddy_auth', code: 'unknown_session', param: null } });
  const svg = renderQrSvg(uri, { light: '#ffffff', dark: '#000000' });
  res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Content-Length': Buffer.byteLength(svg), 'Cache-Control': 'no-store' });
  res.end(svg);
}

async function handleAuthPoll(req, res, ctx) {
  const loginId = String(ctx.query?.loginId ?? '');
  if (!loginId) return sendJson(res, 400, { error: { message: '缺少 loginId', type: 'workbuddy_auth', code: 'missing_login_id', param: null } });
  const result = await pollLogin(loginId, { region: config.region ?? 'cn' });
  if (result.error) return sendJson(res, 200, { done: true, error: result.error });
  if (!result.done || !result.account) return sendJson(res, 200, { done: false });
  const saved = saveAccount({ account: result.account, region: config.region ?? 'cn' });
  saveConfig(configPath, { accountId: saved.accountId });
  config.accountId = saved.accountId;
  runtime.credentials.load();
  log.info('auth_login_saved', { accountId: saved.accountId, region: config.region ?? 'cn' });
  sendJson(res, 200, {
    done: true,
    ok: true,
    account: { uid: result.account.uid, nickname: result.account.nickname, uin: result.account.uin },
    accountId: saved.accountId,
  });
}

function registerCoreRoutes() {
  routes.add('GET', '/healthz', handleHealthz);
  routes.add('HEAD', '/healthz', handleHealthz);
  routes.add('GET', '/health', handleHealthz);

  routes.add('GET', '/api/auth/status', handleAuthStatus);
  routes.add('POST', '/api/auth/start', handleAuthStart);
  routes.add('GET', '/api/auth/poll', handleAuthPoll);
  routes.add('GET', '/api/auth/qr', handleAuthQr);

  for (const p of ['/v1/models', '/models']) routes.add('GET', p, handleModels);
  for (const p of ['/v1/chat/completions', '/chat/completions']) routes.add('POST', p, handleChat);
  for (const p of ['/v1/messages', '/messages']) routes.add('POST', p, handleMessages);

  // Placeholders the credits module replaces when it is installed.
  routes.add('GET', '/', handleHudFallback);
  for (const p of ['/v1/credits', '/api/credits']) routes.add('GET', p, handleCreditsFallback);
  for (const p of ['/v1/checkin', '/api/checkin']) {
    routes.add('GET', p, handleCheckinFallback);
    routes.add('POST', p, handleCheckinFallback);
  }
}

/* ------------------------------------------------------------------ */
/* optional credits module (soft dependency)                           */
/* ------------------------------------------------------------------ */

async function loadCreditsModule() {
  let mod;
  try {
    mod = await import('./credits/index.mjs');
  } catch (err) {
    log.info('credits_module_absent', { note: '积分接口降级为 501', error: String(err?.message ?? err).slice(0, 120) });
    return null;
  }

  const ctx = {
    config,
    log,
    runtime,
    openai: openaiSvc,
    auth: {
      allow: (req) => allow(req, config.localToken),
      token: config.localToken,
    },
    vault: {
      path: runtime.credentials.path,
      read: () => runtime.credentials.vault,
      ensure: () => runtime.credentials.ensureFresh(),
      accessToken: () => runtime.credentials.accessToken,
      uid: () => runtime.credentials.uid,
      domain: () => runtime.credentials.domain,
    },
  };

  const register = mod.register ?? mod.default?.register;
  if (typeof register === 'function') {
    try {
      register(routes, ctx);
      log.info('credits_routes_mounted', { routes: routes.list().length });
    } catch (err) {
      log.error('credits_register_failed', { error: String(err?.stack ?? err).slice(0, 600) });
    }
  }

  if (typeof mod.recordUsage === 'function') runtime.hooks.recordUsage = mod.recordUsage;
  if (typeof mod.checkBudget === 'function') runtime.hooks.checkBudget = mod.checkBudget;
  log.info('credits_hooks', {
    recordUsage: typeof mod.recordUsage === 'function',
    checkBudget: typeof mod.checkBudget === 'function',
  });
  return mod;
}

/* ------------------------------------------------------------------ */
/* server                                                              */
/* ------------------------------------------------------------------ */

function gate(req, res) {
  const verdict = allow(req, config.localToken);
  if (verdict.ok) return true;
  sendJson(res, 401, unauthorizedBody(verdict.reason));
  log.warn('local_auth_rejected', { reason: verdict.reason, mode: verdict.mode });
  return false;
}

const server = createServer((req, res) => {
  const started = Date.now();
  let pathname = '/';
  try {
    pathname = normalizePath(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
  } catch {
    pathname = '/';
  }

  res.on('finish', () => {
    log.info('request', { method: req.method, path: pathname, status: res.statusCode, ms: Date.now() - started });
  });

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    res.end();
    return;
  }

  const method = String(req.method ?? 'GET').toUpperCase();
  const handler = routeTable.get(`${method} ${pathname}`) ?? (method === 'HEAD' ? routeTable.get(`GET ${pathname}`) : undefined);

  if (!handler) return notFound(res, pathname);

  // /healthz is deliberately unauthenticated so supervisors can probe it.
  const unauthenticated = pathname === '/healthz' || pathname === '/health';
  if (!unauthenticated && !gate(req, res)) return;

  const ctx = {
    config,
    log,
    runtime,
    query: Object.fromEntries(new URL(req.url ?? '/', 'http://127.0.0.1').searchParams),
    url: req.url,
    pathname,
  };

  Promise.resolve()
    .then(() => handler(req, res, ctx))
    .catch((err) => {
      log.error('handler_crashed', { path: pathname, error: String(err?.stack ?? err).slice(0, 2000) });
      if (!res.headersSent) {
        sendJson(res, 502, {
          error: {
            message: String(err?.message ?? err).slice(0, 300),
            type: 'workbuddy_bridge_error',
            code: 'handler_crashed',
            param: null,
          },
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
});

server.on('clientError', (err, socket) => {
  log.warn('client_error', { code: err?.code ?? null });
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

server.on('error', (err) => {
  log.error('server_error', { error: String(err?.message ?? err), code: err?.code ?? null });
  if (err?.code === 'EADDRINUSE') {
    log.error('port_in_use', { host: config.host, port: config.port });
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 50);
  }
});

/* ------------------------------------------------------------------ */
/* lifecycle                                                           */
/* ------------------------------------------------------------------ */

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutdown_begin', { signal });
  const done = () => {
    log.info('shutdown_complete', { signal });
    process.exit(0);
  };
  try {
    server.close(() => done());
    server.closeAllConnections?.();
    setTimeout(done, 3000).unref?.();
  } catch {
    done();
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  log.error('uncaught_exception', { error: String(err?.stack ?? err).slice(0, 2000) });
  if (!shuttingDown) process.exitCode = 1;
});
process.on('unhandledRejection', (reason) => {
  log.error('unhandled_rejection', { error: String(reason?.stack ?? reason).slice(0, 2000) });
});

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */

registerCoreRoutes();
await loadCreditsModule();

warnIfExposed(config, log);

server.listen(config.port, config.host, () => {
  log.info('listening', {
    url: `http://${config.host}:${config.port}`,
    configPath,
    configCreated: created,
    credential: runtime.credentials.present ? 'present' : 'missing',
    account: runtime.credentials.maskedUid,
    expiresInSec: runtime.credentials.expiresInSec,
    node: process.version,
    routes: routes.list(),
  });
  openaiSvc.listModels().catch((err) => log.warn('models_warmup_failed', { error: String(err?.message ?? err) }));
  if (runtime.credentials.needsRefresh()) {
    runtime.credentials.ensureFresh().catch((err) => log.warn('token_prefetch_failed', { error: String(err?.message ?? err) }));
  }
});

export { server, runtime, routes, configPath, defaultConfigPath };
