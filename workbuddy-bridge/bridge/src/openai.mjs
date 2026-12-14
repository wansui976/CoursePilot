// OpenAI-compatible surface: /v1/models, /v1/chat/completions (SSE relay), health payload.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { CONTRACT, atomicWriteJson } from './config.mjs';
import { corsHeadersFor } from './auth.mjs';
import {
  BodyError,
  buildChatHeaders,
  classifyTransportError,
  classifyUpstreamError,
  fetchModelCatalog,
  makeRequestIds,
  prepareChatBody,
} from './upstream.mjs';

/* ------------------------------------------------------------------ */
/* SSE scanning (shared with the anthropic surface)                    */
/* ------------------------------------------------------------------ */

/** Line-oriented SSE splitter: survives chunk boundaries, CRLF, comments, bare data. */
export function createSseScanner() {
  let buffer = '';
  return {
    push(text, onLine) {
      buffer += text;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
      }
    },
    flush(onLine) {
      if (buffer.length > 0) {
        const line = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
        buffer = '';
        if (line !== '') onLine(line);
      }
    },
  };
}

/** Parse one SSE line into {kind:'data'|'comment'|'other', payload, raw}. */
export function parseSseLine(line) {
  const raw = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (raw === '') return { kind: 'blank', raw };
  if (raw.startsWith(':')) return { kind: 'comment', raw };
  const m = /^data:\s?(.*)$/.exec(raw);
  if (!m) return { kind: 'other', raw };
  return { kind: 'data', payload: m[1], raw };
}

/** Tolerant terminal marker: `[DONE]`, `[DONE] `, ` data:[DONE]`. */
export function isDonePayload(payload) {
  return typeof payload === 'string' && payload.trim() === '[DONE]';
}

/* ------------------------------------------------------------------ */
/* token estimation (§9.3 — only used when usage is missing)           */
/* ------------------------------------------------------------------ */

export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let cjk = 0;
  let ascii = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x2e80) cjk += 1;
    else if (cp > 0x20) ascii += 1;
  }
  return Math.max(1, Math.ceil((cjk / 1.7 + ascii / 4.4) * 1.05));
}

export function messagesTokenEstimate(messages) {
  let n = 0;
  for (const m of messages ?? []) {
    n += 4;
    if (typeof m.content === 'string') n += estimateTokens(m.content);
    else if (Array.isArray(m.content)) {
      n += m.content.reduce((acc, p) => acc + estimateTokens(typeof p?.text === 'string' ? p.text : ''), 0);
    }
    if (Array.isArray(m.tool_calls)) n += estimateTokens(JSON.stringify(m.tool_calls));
  }
  return n;
}

/* ------------------------------------------------------------------ */
/* upstream open                                                       */
/* ------------------------------------------------------------------ */

/** Calls the upstream and returns either a live SSE response or a classified error. */
/**
 * Concurrency + budget gate shared by both surfaces. Returns null when the call may
 * proceed, or {status, body} to send instead. Keeping it in one place is what stops
 * /v1/messages from being a way around the OpenAI path's limits (H2).
 */
export async function guardRequest(runtime, { log } = {}) {
  const config = runtime.config;
  const max = config?.upstream?.maxInflight ?? 8;
  if ((runtime.inflight ?? 0) >= max) {
    return {
      ok: false,
      status: 429,
      body: {
        error: { message: `桥本地并发已满（${max}）`, type: 'workbuddy_bridge_busy', code: 'bridge_busy', param: null },
      },
    };
  }

  // Reserve the slot before the first await. Testing here but counting after the body read
  // let a client that sends headers and only half a body clear the cap on every attempt (F-GATE-1).
  runtime.inflight = (runtime.inflight ?? 0) + 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    runtime.inflight = Math.max(0, (runtime.inflight ?? 1) - 1);
  };

  if (typeof runtime.hooks?.checkBudget === 'function') {
    try {
      const blocked = await runtime.hooks.checkBudget();
      if (blocked) {
        release();
        return {
          ok: false,
          status: blocked.status ?? 402,
          body: blocked.body ?? {
            error: { message: '积分额度不足', type: 'workbuddy_budget_exceeded', code: 'budget_exceeded', param: null },
          },
        };
      }
    } catch (err) {
      (log ?? runtime.log)?.warn?.('budget_guard_failed', { error: String(err?.message ?? err) });
    }
  }
  return { ok: true, release };
}

/**
 * Resolve once the client socket has flushed what we already wrote. The abort signal is part
 * of the race: an upstream that keeps producing into a paused reader must not park the relay
 * here forever, because the slot is only returned after the relay loop unwinds (F-SLOW-1).
 */
export function drainWithAbort(res, signal) {
  if (!res.writableNeedDrain) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      res.off('error', done);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
    res.once('error', done);
    if (signal) {
      if (signal.aborted) {
        done();
        return;
      }
      signal.addEventListener('abort', done, { once: true });
    }
  });
}

/**
 * Bound one upstream call: the caller's abort (client hung up) races the configured
 * wall-clock budget. Without this an upstream that accepts the socket and then goes
 * silent pins an inflight slot forever and the caller never gets a response (H1).
 */
function withDeadline(signal, timeoutMs) {
  if (!(timeoutMs > 0)) return { signal, timedOut: () => false, dispose() {} };
  const timer = new AbortController();
  const id = setTimeout(() => timer.abort(new Error('bridge_upstream_timeout')), timeoutMs);
  if (typeof id.unref === 'function') id.unref();
  const combined = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
  return {
    signal: combined,
    timedOut: () => timer.signal.aborted,
    dispose() {
      clearTimeout(id);
    },
  };
}

export async function openUpstream(runtime, { body, model, conversationId, signal, promptEstimate = 0 }) {
  const { credentials, config, log } = runtime;
  if (!credentials?.present) {
    return {
      ok: false,
      status: 503,
      body: {
        error: {
          message: 'WorkBuddy 凭据缺失：vault 中没有可用的 accessToken。请在 WorkBuddy 客户端登录后重试。',
          type: 'workbuddy_no_credential',
          code: 'workbuddy_no_credential',
          param: null,
        },
      },
    };
  }

  const fresh = await credentials.ensureFresh();
  const ids = makeRequestIds({ messages: body.messages, conversationId });
  const headers = buildChatHeaders({
    credentials,
    conversationId: ids.conversationId,
    requestId: ids.requestId,
    messageId: ids.messageId,
    rootRequestId: ids.rootRequestId,
    sendConversationHeaders: config.sendConversationHeaders !== false,
  });

  let res;
  const deadline = withDeadline(signal, config.upstream?.connectTimeoutMs ?? 20000);
  try {
    res = await fetch(`${CONTRACT.CHAT_HOST}${CONTRACT.CHAT_PATH}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: deadline.signal,
    });
  } catch (err) {
    deadline.dispose();
    if (signal?.aborted) return { ok: false, aborted: true };
    if (deadline.timedOut()) {
      log?.warn?.('upstream_connect_timeout', { model, timeoutMs: config.upstream?.connectTimeoutMs ?? 20000 });
      return { ok: false, ...classifyTransportError(new Error('ETIMEDOUT connect timeout')) };
    }
    log?.warn?.('upstream_transport_error', { error: String(err?.message ?? err), model });
    return { ok: false, ...classifyTransportError(err) };
  }
  deadline.dispose();

  if (!res.ok) {
    let text = '';
    try {
      text = await res.text();
    } catch {
      text = '';
    }
    // A 401 often means the WorkBuddy client switched account between our vault read and
    // this call. Re-read the vault once and retry before telling the user to re-login.
    if ((res.status === 401 || res.status === 403) && !fresh?.refreshed) {
      if (credentials.reloadIfChanged()) {
        const retryHeaders = buildChatHeaders({
          credentials,
          conversationId: ids.conversationId,
          requestId: ids.requestId,
          messageId: ids.messageId,
          rootRequestId: ids.rootRequestId,
          sendConversationHeaders: config.sendConversationHeaders !== false,
        });
        const retryDeadline = withDeadline(signal, config.upstream?.connectTimeoutMs ?? 20000);
        try {
          const retryRes = await fetch(`${CONTRACT.CHAT_HOST}${CONTRACT.CHAT_PATH}`, {
            method: 'POST',
            headers: retryHeaders,
            body: JSON.stringify(body),
            signal: retryDeadline.signal,
          });
          retryDeadline.dispose();
          if (retryRes.ok) {
            log?.info?.('upstream_retry_after_vault_switch', { model, accountId: credentials.accountId });
            return { ok: true, res: retryRes, ids, model, refreshed: false, promptEstimate };
          }
          res = retryRes;
          text = await retryRes.text().catch(() => '');
        } catch (err) {
          retryDeadline.dispose();
          log?.warn?.('upstream_retry_failed', { error: String(err?.message ?? err), model });
        }
      }
    }
    const classified = classifyUpstreamError({
      status: res.status,
      contentType: res.headers.get('content-type') ?? '',
      text,
      headers: Object.fromEntries(res.headers.entries()),
      model,
      refreshOutcome: {
        justRefreshed: Boolean(fresh?.refreshed),
        summary: fresh?.refreshed ? '刷新成功' : fresh?.error ? `刷新失败(${String(fresh.error).slice(0, 60)})` : '未触发',
      },
    });
    log?.warn?.('upstream_error', {
      status: res.status,
      upstream_code: classified.body?.x_workbuddy?.upstream_code ?? null,
      model,
    });
    return { ok: false, ...classified };
  }

  return { ok: true, res, ids, model, refreshed: Boolean(fresh?.refreshed), promptEstimate };
}

/* ------------------------------------------------------------------ */
/* models (§8.2)                                                       */
/* ------------------------------------------------------------------ */

/** 22 ids measured to answer 200 on the chat endpoint, plus `auto`. */
export const BASELINE_AVAILABLE = Object.freeze([
  'hy4std',
  'hy4flash',
  'hy4flash-free',
  'default',
  'glm-5.4',
  'glm-5.3',
  'glm-5.3-flash',
  'glm-5.2',
  'kimi-k3.1-pro',
  'kimi-k3-1',
  'kimi-k2.5',
  'kimi-k2.8-preview',
  'deepseek-v4-pro',
  'deepseek-v4-flash',
  'deepseek-v4.1-flash',
  'deepseek-v3-2-volc',
  'step-5',
  'minimax-m4',
  'minimax-m3.1-flash',
  'mimo-v2.6-pro',
  'space-bunny',
  'hunyuan-chat',
  'auto',
]);

export function parseMultiplier(credits) {
  if (typeof credits !== 'string') return null;
  const m = /^x([0-9.]+)/.exec(credits);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function stateDir(config, runtime) {
  const base = runtime.configPath ? dirname(runtime.configPath) : process.cwd();
  return join(base, 'state');
}

function modelsCachePath(runtime) {
  const accountId = runtime.credentials?.accountId || 'default';
  return join(stateDir(runtime.config, runtime), `models.${accountId}.json`);
}

function loadModelsCache(runtime) {
  try {
    const p = modelsCachePath(runtime);
    if (!existsSync(p)) return null;
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    return raw && Array.isArray(raw.data) ? raw : null;
  } catch {
    return null;
  }
}

function saveModelsCache(runtime, payload) {
  try {
    atomicWriteJson(modelsCachePath(runtime), payload);
  } catch (err) {
    runtime.log?.warn?.('models_cache_write_failed', { error: String(err?.message ?? err) });
  }
}

/** Build the OpenAI list payload. `id` is never decorated with the multiplier (§8.2). */
export function buildModelsPayload({ catalog, available = BASELINE_AVAILABLE, now = Date.now() }) {
  const byId = new Map();
  for (const m of catalog?.models ?? []) {
    if (m?.id) byId.set(String(m.id).toLowerCase(), m);
  }
  const created = Math.floor((catalog?.fetchedAt ?? now) / 1000);
  const data = [];
  const seen = new Set();

  const entryOf = (id, meta, verified) => ({
    id,
    object: 'model',
    owned_by: 'workbuddy',
    created,
    x_workbuddy: {
      multiplier: parseMultiplier(meta?.credits),
      credits: meta?.credits ?? null,
      max_input_tokens: meta?.maxInputTokens ?? CONTRACT.CONTEXT_LIMIT_TOKENS,
      max_output_tokens: meta?.maxOutputTokens ?? null,
      reasoning: meta?.reasoning ?? null,
      vendor: meta?.vendor ?? null,
      supports_tools: meta?.supportsToolCall ?? null,
      supports_images: meta?.supportsImages ?? null,
      description: meta?.descriptionZh ?? null,
      verified,
    },
  });

  for (const id of available) {
    data.push(entryOf(id, byId.get(id.toLowerCase()) ?? null, true));
    seen.add(id.toLowerCase());
  }
  for (const [lower, meta] of byId) {
    if (seen.has(lower) || !meta?.verified) continue;
    data.push(entryOf(meta.id, meta, false));
  }
  return { object: 'list', data };
}

/* ------------------------------------------------------------------ */
/* service                                                             */
/* ------------------------------------------------------------------ */

export function createOpenAiService(runtime) {
  const { config, log, credentials } = runtime;
  const modelsTtlMs = config.cache?.modelsTtlMs ?? 1800000;

  function sendJson(res, status, obj) {
    if (res.writableEnded) return;
    const body = JSON.stringify(obj);
    // Standard SDKs retry on the header, not on a body field (L1). Upstream's value is
    // forwarded when it is a plain number of seconds; a local 429 gets a conservative 1s.
    const retryAfter = obj?.x_workbuddy?.retry_after;
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      ...corsHeadersFor(res.req, config.cors),
    };
    if (retryAfter != null && /^\d{1,6}$/.test(String(retryAfter))) headers['Retry-After'] = String(retryAfter);
    else if (status === 429) headers['Retry-After'] = '1';
    res.writeHead(status, headers);
    res.end(body);
  }

  function recordCall(entry) {
    const ring = runtime.ring ?? (runtime.ring = []);
    ring.push({ at: Date.now(), ...entry });
    if (ring.length > 200) ring.splice(0, ring.length - 200);
    try {
      runtime.onCall?.(entry);
    } catch {
      /* observers must not break the relay */
    }
  }

  /**
   * Hands the authoritative upstream usage to the credits module (t3 contract).
   * Presence of the usage object — not credit > 0 — is the signal that usage arrived.
   */
  function reportUsage({ model, usage, ids, estimateOnly = false }) {
    const hook = runtime.hooks?.recordUsage;
    if (typeof hook !== 'function' || !usage) return;
    try {
      hook({
        model,
        usage: {
          prompt_tokens: usage.prompt_tokens ?? 0,
          completion_tokens: usage.completion_tokens ?? 0,
          reasoning_tokens: usage.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens ?? 0,
          cached_tokens: usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0,
          credit: usage.credit ?? usage.x_workbuddy?.credit ?? null,
          total_tokens: usage.total_tokens ?? null,
        },
        requestId: ids?.requestId ?? null,
        conversationId: ids?.conversationId ?? null,
        estimateOnly,
      });
    } catch (err) {
      log?.warn?.('record_usage_failed', { error: String(err?.message ?? err) });
    }
  }

  function readJsonBody(req, limit = config.limits?.maxBodyBytes ?? 32 * 1024 * 1024) {
    const bodyTimeoutMs = config.limits?.bodyTimeoutMs ?? 30000;
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      let settled = false;
      let timer = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
        fn(value);
      };
      // A client that sends headers and then stalls mid-body would otherwise hold the
      // inflight slot reserved for it until the socket dies (F-GATE-1).
      if (bodyTimeoutMs > 0) {
        timer = setTimeout(() => {
          finish(reject, Object.assign(new Error('body_timeout'), { status: 408 }));
        }, bodyTimeoutMs);
        timer.unref?.();
      }
      // A bare req.destroy() shows up at the client as ECONNRESET with no status line.
      // Stop buffering (drop what we already have), keep draining so the response can be
      // written, and let the caller answer 413 first.
      function onData(c) {
        if (settled) return;
        size += c.length;
        if (size > limit) {
          chunks.length = 0;
          finish(reject, Object.assign(new Error('payload_too_large'), { status: 413 }));
          return;
        }
        chunks.push(c);
      }
      function onEnd() {
        if (settled) return;
        const text = Buffer.concat(chunks).toString('utf8');
        if (text.trim() === '') return finish(resolve, {});
        try {
          finish(resolve, JSON.parse(text));
        } catch {
          finish(reject, Object.assign(new Error('invalid_json'), { status: 400 }));
        }
      }
      function onError(err) {
        finish(reject, err);
      }
      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
    });
  }

  async function refreshModels({ force = false } = {}) {
    const cache = runtime.modelsCache;
    if (!force && cache && Date.now() - (cache.fetchedAtMs ?? 0) < modelsTtlMs) return cache;
    try {
      const catalog = await fetchModelCatalog({ credentials });
      const payload = buildModelsPayload({ catalog });
      runtime.modelsCache = {
        ...payload,
        available: BASELINE_AVAILABLE,
        fetchedAtMs: Date.now(),
        accountId: credentials.accountId ?? null,
      };
      saveModelsCache(runtime, runtime.modelsCache);
      runtime.upstreamState = { ...(runtime.upstreamState ?? {}), models: 'ok', lastProbeMs: Date.now() };
      return runtime.modelsCache;
    } catch (err) {
      const stale = loadModelsCache(runtime) ?? runtime.modelsCache;
      runtime.upstreamState = {
        ...(runtime.upstreamState ?? {}),
        models: stale ? 'stale' : 'fail',
        lastProbeMs: Date.now(),
        modelsError: String(err?.message ?? err).slice(0, 160),
      };
      log?.warn?.('models_refresh_failed', { error: String(err?.message ?? err), stale: Boolean(stale) });
      if (stale) return stale;
      // No catalog at all: answer from the measured baseline so CoursePilot still gets a list.
      return { ...buildModelsPayload({ catalog: { models: [], fetchedAt: Date.now() } }), available: BASELINE_AVAILABLE, fetchedAtMs: Date.now(), degraded: true };
    }
  }

  async function listModels({ refresh = false } = {}) {
    if (!runtime.modelsCache) runtime.modelsCache = loadModelsCache(runtime) ?? null;
    const age = Date.now() - (runtime.modelsCache?.fetchedAtMs ?? 0);
    if (!runtime.modelsCache || age > modelsTtlMs) {
      runtime.modelsCache = await refreshModels({ force: refresh });
    } else if (refresh) {
      refreshModels({ force: true }).catch(() => {});
    }
    return runtime.modelsCache ?? { object: 'list', data: [] };
  }

  /**
   * POST /v1/chat/completions — the upstream is SSE-only, so `stream:false` is
   * served by aggregating our own stream (§8.3).
   */
  async function chatCompletions(req, res, { streamDefault = true } = {}) {
    const gate = await guardRequest(runtime, { log });
    if (!gate.ok) {
      sendJson(res, gate.status, gate.body);
      return;
    }

    // The slot reserved by guardRequest is held until the relay unwinds, on every exit path.
    let slotHeld = true;
    const releaseSlot = () => {
      if (!slotHeld) return;
      slotHeld = false;
      gate.release();
    };

    try {
      let raw;
      try {
        raw = await readJsonBody(req);
      } catch (err) {
        const status = err?.status ?? 400;
        const messages = {
          413: '请求体超过桥的上限',
          408: '请求体在限期内未发送完成',
        };
        sendJson(res, status, {
          error: {
            message: messages[status] ?? '请求体不是合法 JSON',
            type: 'workbuddy_bad_request',
            code: status === 413 ? 'payload_too_large' : status === 408 ? 'body_timeout' : 'invalid_json',
            param: null,
          },
        });
        return;
      }

      let body;
      try {
        body = prepareChatBody(raw, { systemPreamble: config.systemPreamble, log });
      } catch (err) {
        sendJson(res, 400, {
          error: {
            message: String(err?.message ?? err),
            type: 'workbuddy_bad_request',
            code: 'invalid_request_body',
            param: err?.param ?? null,
          },
        });
        return;
      }

      const model = String(body.model ?? raw.model ?? 'default');
      const wantsStream = raw.stream === undefined ? streamDefault : raw.stream !== false;
      const conversationId = typeof raw.conversation_id === 'string' ? raw.conversation_id : undefined;
      const promptEstimate = messagesTokenEstimate(body.messages);

      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.on('close', onClose);

      // Total wall-clock cap. connectTimeoutMs only bounds the wait for response headers;
      // an upstream that opens the stream and then stalls would otherwise hold the slot.
      const totalMs = config.upstream?.timeoutMs ?? 300000;
      let timedOut = false;
      const totalTimer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error('bridge_upstream_timeout'));
      }, totalMs);
      totalTimer.unref?.();

      const startedAt = Date.now();
      let opened = null;
      try {
        opened = await openUpstream(runtime, { body, model, conversationId, signal: controller.signal, promptEstimate });
      } catch (err) {
        res.off('close', onClose);
        clearTimeout(totalTimer);
        throw err;
      }

      if (!opened.ok) {
        res.off('close', onClose);
        clearTimeout(totalTimer);
        if (opened.aborted) {
          if (timedOut && !res.writableEnded) {
            sendJson(res, 504, {
              error: { message: `上游 ${Math.round(totalMs / 1000)}s 内无响应`, type: 'workbuddy_upstream_timeout', code: 'upstream_timeout', param: null },
            });
          }
          return;
        }
        sendJson(res, opened.status ?? 502, opened.body ?? {});
        recordCall({ model, ok: false, status: opened.status, ms: Date.now() - startedAt });
        return;
      }

      try {
        if (wantsStream) {
          await relayStream({ res, upstreamRes: opened.res, model, controller, startedAt, promptEstimate, ids: opened.ids });
        } else {
          await aggregate({ res, upstreamRes: opened.res, model, startedAt, promptEstimate, ids: opened.ids });
        }
      } catch (err) {
        log?.warn?.('relay_failed', { error: String(err?.message ?? err), model });
        if (!res.headersSent) {
          const classified = classifyTransportError(err, { headersSent: false });
          sendJson(res, classified.status, classified.body);
        } else if (!res.writableEnded) {
          res.end();
        }
      } finally {
        res.off('close', onClose);
        clearTimeout(totalTimer);
      }
    } finally {
      releaseSlot();
    }
  }

  function makeUsage(stats, promptFallback) {
    const prompt = Number(stats?.usageRaw?.prompt_tokens ?? 0) || promptFallback || 1;
    const completion = Number(stats?.usageRaw?.completion_tokens ?? 0) || estimateTokens(stats?.content ?? '');
    return {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      x_workbuddy: {
        estimated: !stats?.usageRaw,
        credit: stats?.usageRaw?.credit ?? null,
        prompt_cache_hit_tokens: stats?.usageRaw?.prompt_cache_hit_tokens ?? null,
      },
    };
  }

  /** Byte-faithful relay: upstream lines go out verbatim, plus keepalive and terminal guarantees. */
  async function relayStream({ res, upstreamRes, model, controller, startedAt, promptEstimate = 0, ids = null }) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...corsHeadersFor(res.req, config.cors),
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const keepaliveMs = config.upstream?.keepaliveMs ?? 12000;
    let lastWrite = Date.now();
    const keepalive = setInterval(() => {
      if (res.writableEnded) return;
      if (Date.now() - lastWrite < keepaliveMs) return;
      try {
        res.write(': keepalive\n\n');
        lastWrite = Date.now();
      } catch {
        clearInterval(keepalive);
      }
    }, Math.max(1000, Math.floor(keepaliveMs / 2)));
    keepalive.unref?.();

    const stats = { content: '', usageRaw: null, finishReason: null, sawDone: false, sawUsage: false, packets: 0 };

    /**
     * Wait for the socket to drain when the client reads slower than upstream writes.
     * Ignoring this lets the write buffer grow without bound against a stalled reader (L2).
     * The wait races the relay's abort so a dead upstream cannot park the loop here forever
     * and keep the inflight slot from being returned (F-SLOW-1).
     */
    const drain = () => drainWithAbort(res, controller.signal);

    const write = (line) => {
      if (res.writableEnded || stats.sawDone) return false;
      res.write(`${line}\n`);
      lastWrite = Date.now();
      return true;
    };

    const emitUsage = () => {
      const usage = makeUsage(stats, promptEstimate);
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ id: `chatcmpl-${randomUUID()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [], usage })}\n\n`);
        lastWrite = Date.now();
      }
      stats.usageRaw = usage;
      stats.sawUsage = true;
    };

    const handleLine = (line) => {
      const parsed = parseSseLine(line);
      if (parsed.kind === 'data' && !isDonePayload(parsed.payload)) {
        try {
          const j = JSON.parse(parsed.payload);
          stats.packets += 1;
          if (j?.usage) {
            stats.usageRaw = j.usage;
            stats.sawUsage = true;
          }
          const choice = Array.isArray(j?.choices) ? j.choices[0] : null;
          if (typeof choice?.delta?.content === 'string') stats.content += choice.delta.content;
          if (choice?.finish_reason) stats.finishReason = choice.finish_reason;
        } catch {
          /* non-JSON data line: still forward it untouched */
        }
      }
      if (parsed.kind === 'data' && isDonePayload(parsed.payload) && !stats.sawUsage) emitUsage();
      if (parsed.kind === 'data' && isDonePayload(parsed.payload)) {
        stats.sawDone = true;
        // The terminal event needs its own blank-line terminator; the per-line writer below
        // only emits "\n", which would leave the last event unterminated for strict parsers.
        res.write(`${parsed.raw}\n\n`);
        lastWrite = Date.now();
        return;
      }
      write(parsed.raw);
    };

    const scanner = createSseScanner();
    const decoder = new TextDecoder('utf-8');
    let broken = null;

    try {
      for await (const chunk of upstreamRes.body) {
        if (res.writableEnded) {
          controller.abort();
          break;
        }
        scanner.push(decoder.decode(chunk, { stream: true }), handleLine);
        // Chunk-granular backpressure: stop pulling from upstream while the client socket
        // is still flushing what we already wrote.
        await drain();
        if (controller.signal.aborted) break;
      }
      scanner.push(decoder.decode(), handleLine);
      scanner.flush(handleLine);
    } catch (err) {
      broken = err;
      log?.warn?.('relay_upstream_broken', { error: String(err?.message ?? err), model, partial: stats.content.length > 0 });
    } finally {
      clearInterval(keepalive);
      if (!res.writableEnded) {
        if (broken) res.write(': upstream_aborted\n\n');
        if (!stats.sawUsage) emitUsage();
        if (!stats.sawDone) {
          if (!stats.finishReason) {
            res.write(
              `data: ${JSON.stringify({
                id: `chatcmpl-${randomUUID()}`,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model,
                choices: [{ index: 0, delta: {}, finish_reason: broken ? 'error' : 'stop' }],
              })}\n\n`,
            );
          }
          res.write('data: [DONE]\n\n');
        }
        res.end();
      }
    }

    recordCall({
      model,
      ok: !broken,
      stream: true,
      status: 200,
      ms: Date.now() - startedAt,
      prompt_tokens: stats.usageRaw?.prompt_tokens ?? null,
      completion_tokens: stats.usageRaw?.completion_tokens ?? null,
      credit: stats.usageRaw?.credit ?? null,
      estimated: !stats.sawUsage || stats.usageRaw?.x_workbuddy?.estimated === true,
      cache_hit_tokens: stats.usageRaw?.prompt_cache_hit_tokens ?? 0,
      chars: stats.content.length,
    });
    if (stats.usageRaw) {
      reportUsage({ model, usage: stats.usageRaw, ids, estimateOnly: stats.usageRaw.x_workbuddy?.estimated === true || !stats.content });
    }
  }

  /** Non-stream: aggregate our own SSE into one chat.completion object. */
  async function aggregate({ res, upstreamRes, model, startedAt, promptEstimate = 0, ids = null }) {
    const scanner = createSseScanner();
    const decoder = new TextDecoder('utf-8');
    let id = null;
    let created = Math.floor(Date.now() / 1000);
    let content = '';
    let reasoning = '';
    let finishReason = null;
    let usageRaw = null;
    const toolCalls = [];

    const handleLine = (line) => {
      const parsed = parseSseLine(line);
      if (parsed.kind !== 'data' || isDonePayload(parsed.payload)) return;
      let j;
      try {
        j = JSON.parse(parsed.payload);
      } catch {
        return;
      }
      if (j?.id) id = j.id;
      if (j?.created) created = j.created;
      if (j?.usage) usageRaw = j.usage;
      const choice = Array.isArray(j?.choices) ? j.choices[0] : null;
      if (!choice) return;
      if (typeof choice.delta?.content === 'string') content += choice.delta.content;
      if (typeof choice.delta?.reasoning_content === 'string') reasoning += choice.delta.reasoning_content;
      if (Array.isArray(choice.delta?.tool_calls)) {
        for (const tc of choice.delta.tool_calls) {
          const idx = tc.index ?? 0;
          if (!toolCalls[idx]) toolCalls[idx] = { id: tc.id ?? '', type: 'function', function: { name: '', arguments: '' } };
          if (tc.id) toolCalls[idx].id = tc.id;
          if (tc.function?.name) toolCalls[idx].function.name += tc.function.name;
          if (tc.function?.arguments) toolCalls[idx].function.arguments += tc.function.arguments;
        }
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    };

    for await (const chunk of upstreamRes.body) scanner.push(decoder.decode(chunk, { stream: true }), handleLine);
    scanner.push(decoder.decode(), handleLine);
    scanner.flush(handleLine);

    const usage = makeUsage({ usageRaw, content }, promptEstimate);
    const message = { role: 'assistant', content };
    if (reasoning) message.reasoning_content = reasoning;
    if (toolCalls.length > 0) message.tool_calls = toolCalls.filter(Boolean);

    sendJson(res, 200, {
      id: id ?? `chatcmpl-${randomUUID()}`,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message, finish_reason: finishReason ?? 'stop' }],
      usage,
    });
    recordCall({
      model,
      ok: true,
      stream: false,
      status: 200,
      ms: Date.now() - startedAt,
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      credit: usage.x_workbuddy.credit,
      estimated: usage.x_workbuddy.estimated,
    });
    reportUsage({ model, usage: usageRaw ?? usage, ids, estimateOnly: !usageRaw });
  }

  /** §8.1 payload; never 5xx. Identity fields are withheld unless the caller is local. */
  function health({ exposeIdentity = true } = {}) {
    const present = Boolean(credentials?.present);
    const up = runtime.upstreamState ?? {};
    const upstreamOk = up.chat === 'ok' || up.chat === undefined || up.chat === 'untested';
    const status = present && upstreamOk ? 'ok' : 'degraded';
    return {
      status,
      ok: status === 'ok',
      uptimeMs: Date.now() - (runtime.startedAt ?? Date.now()),
      version: runtime.version ?? '1.0.0',
      upstream: {
        chat: up.chat ?? 'untested',
        models: up.models ?? 'untested',
        meter: up.meter ?? 'untested',
        lastProbeMs: up.lastProbeMs ?? null,
      },
      credential: exposeIdentity
        ? {
            present,
            expiresInSec: credentials?.expiresInSec ?? null,
            accountId: credentials?.accountId ?? null,
            maskedUid: credentials?.maskedUid ?? null,
            vaultPath: credentials?.path ?? null,
            lastRefresh: credentials?.lastRefreshOutcome ?? null,
          }
        : {
            // Keep it useful for probes without disclosing the account or filesystem layout.
            present,
            expiresInSec: credentials?.expiresInSec ?? null,
          },
      concurrency: { inflight: runtime.inflight ?? 0, max: config.upstream?.maxInflight ?? 8 },
      localAuth: { mode: 'loopback-anonymous-or-token', tokenLength: String(config.localToken ?? '').length },
      paths: {
        chat: ['/v1/chat/completions', '/chat/completions'],
        models: ['/v1/models', '/models'],
        messages: ['/v1/messages', '/messages'],
        credits: ['/v1/credits', '/api/credits'],
        hud: '/',
      },
    };
  }

  return {
    health,
    listModels,
    refreshModels,
    chatCompletions,
    readJsonBody,
    sendJson,
    recordCall,
    makeUsage,
    messagesTokenEstimate,
    openUpstream: (rt, args) => openUpstream(rt ?? runtime, args),
  };
}

export function hashOf(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}
