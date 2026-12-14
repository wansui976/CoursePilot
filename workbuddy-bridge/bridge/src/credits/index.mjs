// WorkBuddy credits subsystem: meter balance, per-request estimation, ledger, HUD.
//
// Contract (task t3 / PROTOCOL §8.5, §8.6, §8.7, §9):
//   export register(routes, ctx)  — mount GET /, /api/credits, /v1/credits, /api/usage,
//                                   /api/coursepilot-usage, GET|POST /api/checkin
//   export getSnapshot()          — the same object /api/credits serves
//   export recordUsage(evt)       — called by openai.mjs after every completed request
//   export checkBudget()          — null lets the request through, else {status, body}
//
// The single most important rule in this file: a WorkBuddy *credit* and CoursePilot's *dollar*
// cost are two different currencies. They are reported separately, each labelled, and never
// added together — users were already confused once in the design review.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { atomicWriteJson, defaultConfigPath, defaultVaultRoot, resolveVaultPath } from '../config.mjs';
import {
  CALIBRATION_DEFAULTS,
  createCalibration,
  createMultiplierTable,
  estimateCredits,
  readUsageFields,
} from './estimate.mjs';
import { aggregateMeter, createMeterClient } from './meter.mjs';
import { createCheckinClient } from './checkin.mjs';
import { createLedger, defaultLedgerPath } from './ledger.mjs';
import { createCourseAiReader, defaultCourseAiDbPath } from './courseai.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HUD_PATH = join(HERE, '..', '..', 'public', 'index.html');

/** Defaults for the optional budget guard. config.creditBudget overrides any of these. */
const BUDGET_DEFAULTS = Object.freeze({
  enabled: false,
  // 剩余积分低于该值时拦截（仅当 enabled 为 true）。
  minRemain: 50,
  // warn 模式下只记录不拦截。
  mode: 'block', // 'block' | 'warn'
});

const CALIBRATION_INTERVAL_MS = 5 * 60_000;
const CYCLE_GUARD_MS = 60_000;

const STATE_DIR = process.env.WORKBUDDY_BRIDGE_STATE_DIR || join(process.env.USERPROFILE || homedir(), '.workbuddy-bridge');

/* ------------------------------------------------------------------ */
/* module-level state (lazily created so getSnapshot works pre-register) */
/* ------------------------------------------------------------------ */

let S = null;

function configFileFallback() {
  // Never call loadConfig() here: it may create/rewrite the config file, and the credits module
  // must stay read-only with respect to bridge configuration.
  try {
    const raw = JSON.parse(readFileSync(defaultConfigPath(), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

/** Read the vault directly, BOM-tolerant, as a fallback when ctx.vault is unavailable. */
function vaultTokenFallback({ log } = {}) {
  const path = resolveVaultPath({ root: defaultVaultRoot(), region: 'cn', accountId: null });
  if (!path) return null;
  try {
    const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
    const raw = JSON.parse(text);
    if (!raw?.auth?.accessToken) return null;
    return {
      accessToken: String(raw.auth.accessToken),
      uid: raw?.account?.uid ? String(raw.account.uid) : '',
      domain: String(raw.auth.domain ?? ''),
    };
  } catch (err) {
    log?.warn?.('vault_read_failed', { path, error: String(err?.message ?? err) });
    return null;
  }
}

function ensureState(ctx) {
  if (S) {
    // Late-bound context: index.mjs mounts us after boot, so refresh the live handles.
    if (ctx?.config) S.config = ctx.config;
    if (ctx?.log) S.log = ctx.log;
    if (ctx?.vault) S.vault = ctx.vault;
    if (ctx?.runtime) S.runtime = ctx.runtime;
    return S;
  }

  const config = ctx?.config ?? configFileFallback();
  const log = ctx?.log ?? null;
  const vault = ctx?.vault ?? null;

  const table = createMultiplierTable({ path: join(HERE, 'multipliers.json'), log });
  const calibration = createCalibration({ file: join(STATE_DIR, 'calibration.json'), log });
  const ledger = createLedger({ path: defaultLedgerPath(), log });
  const courseai = createCourseAiReader({ path: defaultCourseAiDbPath(), log });

  const credsTtl = Number(config?.cache?.creditsTtlMs);
  const getToken = async () => {
    if (vault?.accessToken?.()) {
      return {
        accessToken: vault.accessToken(),
        uid: vault.uid?.() ?? '',
        domain: vault.domain?.() ?? '',
      };
    }
    return vaultTokenFallback({ log });
  };
  const meter = createMeterClient({
    ttlMs: Number.isFinite(credsTtl) && credsTtl > 0 ? credsTtl : 60_000,
    log,
    getToken,
  });
  const checkin = createCheckinClient({ getToken, log });

  S = {
    config,
    log,
    vault,
    runtime: ctx?.runtime ?? null,
    table,
    calibration,
    ledger,
    courseai,
    meter,
    checkin,
    startedAt: Date.now(),
    session: {
      requests: 0,
      credits: 0,
      upstreamRequests: 0,
      estimatedRequests: 0,
      unknownRequests: 0,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
    },
    lastMeter: null, // last successful aggregate + fetchedAtMs
    lastMeterError: null,
    lastCalibrationOutcome: null,
    timer: null,
  };
  return S;
}

function budgetCfg(config) {
  const raw = config?.creditBudget;
  const merged = { ...BUDGET_DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
  const min = Number(merged.minRemain);
  merged.minRemain = Number.isFinite(min) ? min : BUDGET_DEFAULTS.minRemain;
  merged.mode = merged.mode === 'warn' ? 'warn' : 'block';
  return merged;
}

/* ------------------------------------------------------------------ */
/* accuracy block (§8.5) — three states, never mixed                    */
/* ------------------------------------------------------------------ */

function accuracyBlock(s) {
  const snap = s.calibration.snapshot();
  const info = s.table.info();
  const total = s.session.upstreamRequests + s.session.estimatedRequests + s.session.unknownRequests;

  let model = 'slope-fit';
  if (total > 0 && s.session.estimatedRequests === 0 && s.session.unknownRequests === 0) {
    model = 'upstream-usage';
  } else if (snap.windows > 0) {
    model = 'session-delta-calibrated';
  }

  // estimated must never be silently false: it is only false when every call carried usage.credit.
  const estimated = model !== 'upstream-usage';

  return {
    model,
    estimated,
    sampleCount: s.session.upstreamRequests + s.session.estimatedRequests,
    sampleCountCached: snap.sampleCountCached ?? 0,
    maeCredits: snap.maeCredits,
    biasRatio: snap.biasRatio ?? s.lastCalibrationOutcome?.biasRatio ?? null,
    cachedFactor: snap.cachedFactor,
    uncachedFactor: snap.uncachedFactor,
    cachedDiscount: snap.cachedDiscount,
    slopesVersion: info.source,
    slopesModelCount: info.modelCount,
    windowSec: CALIBRATION_INTERVAL_MS / 1000,
    windowsCalibrated: snap.windows,
    lastCalibratedAt: snap.lastCalibratedAt,
    // A >20% systematic deviation switches the HUD badge on (§t3.5).
    driftWarning: (() => {
      const bias = snap.biasRatio ?? s.lastCalibrationOutcome?.biasRatio;
      if (!Number.isFinite(Number(bias)) || Number(bias) <= 0) return false;
      return Math.abs(Number(bias) - 1) > 0.2;
    })(),
  };
}

/* ------------------------------------------------------------------ */
/* snapshot                                                             */
/* ------------------------------------------------------------------ */

async function buildSnapshot({ force = false, includeCourseAi = true } = {}) {
  const s = ensureState();
  const log = s.log;

  let meterRead = null;
  let meterError = null;
  try {
    meterRead = await s.meter.get({ force });
    if (!meterRead?.degraded) {
      s.lastMeter = { value: meterRead, fetchedAtMs: Date.now() };
      s.lastMeterError = null;
    } else {
      meterError = meterRead.error ?? 'meter_degraded';
      s.lastMeterError = { at: new Date().toISOString(), code: meterError };
    }
  } catch (err) {
    meterError = err?.code ?? 'meter_failed';
    s.lastMeterError = { at: new Date().toISOString(), code: meterError, message: String(err?.message ?? err) };
    log?.warn?.('credits_snapshot_meter_failed', s.lastMeterError);
  }

  const balance = meterRead ?? null;
  const accuracy = accuracyBlock(s);
  const budget = budgetCfg(s.config);
  const today = s.ledger.today();
  const days7 = s.ledger.days(7);
  const totals = s.ledger.totals();

  let coursepilot = null;
  if (includeCourseAi) {
    const read = await s.courseai.get({ force });
    coursepilot = read.ok
      ? {
          available: true,
          currency: read.currency,
          month: read.month,
          today: read.today,
          allTime: read.allTime,
          byLabel: read.byLabel,
          byModel: read.byModel,
          days: read.days,
          dbPath: read.path,
          fetchedAt: read.fetchedAt,
        }
      : { available: false, reason: read.reason, dbPath: read.path, error: read.error ?? null };
  }

  return {
    object: 'credits',
    total: balance?.total ?? null,
    remain: balance?.remain ?? null,
    used: balance?.used ?? null,
    unit: balance?.unit ?? 'credits',
    cycleEnd: balance?.cycleEnd ?? null,
    cycleStart: balance?.cycleStart ?? null,
    fetchedAt: balance?.fetchedAt ?? new Date().toISOString(),
    source: balance ? 'meter' : 'unavailable',
    stale: Boolean(balance?.stale),
    degraded: Boolean(meterError) || !balance,
    error: meterError,
    cacheAgeMs: balance?.ageMs ?? null,
    packages: balance?.packages ?? [],
    packageCount: balance?.packageCount ?? 0,
    activePackageCount: balance?.activeCount ?? 0,
    inconsistentTotal: Boolean(balance?.inconsistent),
    accuracy,
    // Bridge-local accounting: credits burned by requests that went through THIS bridge.
    session: {
      startedAt: new Date(s.startedAt).toISOString(),
      requests: s.session.requests,
      credits: round(s.session.credits, 4),
      upstreamRequests: s.session.upstreamRequests,
      estimatedRequests: s.session.estimatedRequests,
      unknownRequests: s.session.unknownRequests,
      promptTokens: s.session.promptTokens,
      completionTokens: s.session.completionTokens,
      cachedTokens: s.session.cachedTokens,
      estimated: s.session.estimatedRequests > 0 || s.session.unknownRequests > 0,
    },
    today: {
      day: today.day,
      credits: round(today.credits, 4),
      requests: today.requests,
      estimatedRequests: today.estimated ?? 0,
      upstreamRequests: today.upstream ?? 0,
      promptTokens: today.prompt,
      completionTokens: today.completion,
    },
    days: days7,
    ledger: {
      path: s.ledger.path,
      requests: totals.requests,
      credits: totals.credits,
      recent: s.ledger.recent(20),
    },
    coursepilot,
    budget: {
      enabled: Boolean(budget.enabled),
      mode: budget.mode,
      minRemain: budget.minRemain,
      triggered: Boolean(budget.enabled && Number.isFinite(Number(balance?.remain)) && Number(balance.remain) < budget.minRemain),
    },
    multipliers: s.table.info(),
    calibration: s.calibration.snapshot(),
    lastCalibration: s.lastCalibrationOutcome,
    upstreamState: s.runtime?.upstreamState ?? null,
    note:
      '剩余积分来自 WorkBuddy 计费接口（权威）；session/today/days 是本桥按模型系数估算（estimated）；' +
      'CoursePilot 金额来自本地 courseai.db 的 cost_usd（美元），两者口径不同，不可相加。',
  };
}

function round(n, digits) {
  if (!Number.isFinite(Number(n))) return 0;
  const f = 10 ** digits;
  return Math.round(Number(n) * f) / f;
}

export async function getSnapshot(opts = {}) {
  return buildSnapshot(opts);
}

/* ------------------------------------------------------------------ */
/* hooks called by the chat path                                        */
/* ------------------------------------------------------------------ */

/**
 * Record one completed request. Never throws — a ledger/estimate failure must not break chat.
 * evt = { model, usage:{prompt_tokens,completion_tokens,reasoning_tokens,cached_tokens,credit},
 *         requestId, conversationId, latency_ms, estimateOnly }
 */
export function recordUsage(evt = {}) {
  const s = ensureState();
  try {
    const model = String(evt.model ?? '');
    const usage = evt.usage ?? {};
    const est = estimateCredits({ model, usage, table: s.table, calibration: s.calibration.snapshot() });
    const fields = readUsageFields(usage);

    const credits = est.credits;
    s.session.requests += 1;
    s.session.promptTokens += fields.prompt;
    s.session.completionTokens += fields.completion;
    s.session.cachedTokens += fields.cached;

    if (credits === null) {
      s.session.unknownRequests += 1;
    } else {
      s.session.credits += Number(credits);
      if (est.estimated) {
        s.session.estimatedRequests += 1;
        s.calibration.add({ credits, cacheHit: fields.cacheHit });
      } else {
        s.session.upstreamRequests += 1;
      }
    }

    s.ledger.record({
      ts: Date.now(),
      model,
      prompt_tokens: fields.prompt,
      completion_tokens: fields.completion,
      cached_tokens: fields.cached,
      reasoning_tokens: fields.reasoning,
      credits,
      estimated: est.estimated,
      basis: est.basis,
      request_id: evt.requestId ?? null,
      conversation_id: evt.conversationId ?? null,
      latency_ms: evt.latency_ms,
    });

    if (!est.estimated && !est.known) s.log?.warn?.('credits_unknown_model', { model });
    return est;
  } catch (err) {
    s.log?.warn?.('credits_record_usage_failed', { error: String(err?.message ?? err) });
    return null;
  }
}

/**
 * Budget guard for POST /v1/chat/completions (§t3.6).
 * Returns null to let the request through. Fails OPEN: a meter outage must never block chat.
 */
export async function checkBudget() {
  const s = ensureState();
  const budget = budgetCfg(s.config);
  if (!budget.enabled) return null;

  const cached = s.lastMeter?.value;
  const ageMs = s.lastMeter ? Date.now() - s.lastMeter.fetchedAtMs : Infinity;

  if (!cached) {
    // No balance known yet: probe in the background and allow this request.
    s.meter.peek().then((v) => {
      if (v && !v.degraded) s.lastMeter = { value: v, fetchedAtMs: Date.now() };
    }).catch(() => {});
    return null;
  }

  if (ageMs > 5 * 60_000) {
    s.meter.peek().then((v) => {
      if (v && !v.degraded) s.lastMeter = { value: v, fetchedAtMs: Date.now() };
    }).catch(() => {});
  }

  const remain = Number(cached.remain);
  if (!Number.isFinite(remain)) return null;
  if (remain >= budget.minRemain) return null;

  s.log?.warn?.('credits_budget_low', { remain, minRemain: budget.minRemain, mode: budget.mode });
  if (budget.mode === 'warn') return null;

  return {
    status: 402,
    body: {
      error: {
        message: `WorkBuddy 剩余积分 ${remain} 低于设定的下限 ${budget.minRemain}。请到积分面板查看，或调高 config.creditBudget.minRemain / 关闭 creditBudget.enabled。`,
        type: 'workbuddy_budget_exceeded',
        code: 'budget_exceeded',
        param: null,
        credits: { remain, minRemain: budget.minRemain, cycleEnd: cached.cycleEnd ?? null },
      },
    },
  };
}

/* ------------------------------------------------------------------ */
/* background calibration (§t3.5)                                       */
/* ------------------------------------------------------------------ */

function startCalibrationLoop(s) {
  if (s.timer) return;
  const tick = async () => {
    try {
      const v = await s.meter.get({ force: true });
      if (!v || v.degraded) return;
      s.lastMeter = { value: v, fetchedAtMs: Date.now() };
      const outcome = s.calibration.settle({ remain: v.remain, cycleEnd: v.cycleEnd });
      if (outcome?.calibrated) {
        s.lastCalibrationOutcome = outcome;
        s.log?.info?.('credits_calibrated', outcome);
        try {
          atomicWriteJson(join(STATE_DIR, 'calibration.json'), s.calibration.toJSON());
        } catch (err) {
          s.log?.warn?.('calibration_write_failed', { error: String(err?.message ?? err) });
        }
      }
    } catch (err) {
      s.log?.warn?.('calibration_tick_failed', { error: String(err?.message ?? err) });
    }
  };
  s.timer = setInterval(tick, CALIBRATION_INTERVAL_MS);
  s.timer.unref?.();
  // Prime the baseline immediately: settle() needs a previous remain before it can diff anything.
  setTimeout(tick, 1500).unref?.();
}

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                         */
/* ------------------------------------------------------------------ */

function sendJson(res, status, obj) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    // No wildcard CORS here: this module's routes shadow the core's own handlers, and auth.mjs
    // already treats every 127.0.0.1/localhost page as a "local origin". Echoing `*` would let any
    // page served from any local port read the balance and drive the check-in.
  });
  res.end(body);
}

/* The HUD is an anonymous page on `/`: anyone who can reach the loopback port can load it, and it
   renders numbers pulled from upstream + the local courseai.db. Every interpolation in the page
   goes through esc(), but one missed call would be a live XSS on a page attached to a
   credentialed bridge — so the CSP is the structural guard rather than a stylistic one.
   Inline script/style must stay allowed (the page IS one inline <script> and one <style>), while
   remote origins, eval, forms and framing are all off. frame-ancestors matters most: the bridge
   is loopback-only, so a remote tab must never be able to frame the HUD. */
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
    // Same intent as frame-ancestors, still honoured by older engines.
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    // The page holds no state worth sharing cross-origin; keep the surface closed.
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
}

function sendHtml(res, html) {
  if (res.writableEnded) return;
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-cache',
    ...hudSecurityHeaders(),
  });
  res.end(html);
}

function readHud() {
  return readFileSync(HUD_PATH, 'utf8');
}

/* ------------------------------------------------------------------ */
/* routes                                                               */
/* ------------------------------------------------------------------ */

export function register(routes, ctx) {
  const s = ensureState(ctx);

  // GET / — HUD (single file, no remote assets).
  routes.add('GET', '/', (req, res) => {
    try {
      sendHtml(res, readHud());
    } catch (err) {
      s.log?.warn?.('hud_missing', { path: HUD_PATH, error: String(err?.message ?? err) });
      sendJson(res, 501, {
        ok: false,
        error: { message: '积分面板 HUD 文件缺失（public/index.html）', type: 'workbuddy_hud_missing', code: 'hud_missing' },
      });
    }
  });

  // GET /api/credits and /v1/credits — the same snapshot, two conventions.
  const creditsHandler = async (req, res, c = {}) => {
    const force = /[?&](refresh=1|force=1)\b/.test(req.url ?? '');
    try {
      const snap = await buildSnapshot({ force, includeCourseAi: c.query?.coursepilot !== '0' });
      sendJson(res, 200, snap);
    } catch (err) {
      sendJson(res, 200, {
        object: 'credits',
        total: null,
        remain: null,
        used: null,
        unit: 'credits',
        cycleEnd: null,
        degraded: true,
        source: 'unavailable',
        error: String(err?.message ?? err).slice(0, 300),
        fetchedAt: new Date().toISOString(),
      });
    }
  };
  routes.add('GET', '/api/credits', creditsHandler);
  routes.add('GET', '/v1/credits', creditsHandler);

  // GET /api/usage?days=7 — bridge-local ledger only (no meter call, no DB read).
  routes.add('GET', '/api/usage', (req, res, c = {}) => {
    const days = Number(c.query?.days ?? 7);
    const totals = s.ledger.totals();
    const recent = s.ledger.recent(Number(c.query?.limit ?? 20));
    sendJson(res, 200, {
      object: 'usage',
      days: s.ledger.days(days),
      today: s.ledger.today(),
      // `total` and `ledger` carry the same numbers on purpose: /api/credits has always exposed
      // the aggregate as `ledger` (path + requests + credits + recent), so a consumer that reads
      // both endpoints gets one shape instead of two. `total` stays for the older callers.
      total: totals,
      ledger: {
        path: s.ledger.path,
        requests: totals.requests,
        credits: totals.credits,
        recent,
      },
      recent,
      estimated: true,
      note: '桥本地记账（按 multipliers.json 系数估算），不是上游账单。权威余额见 /api/credits。',
    });
  });

  // GET /api/coursepilot-usage — the "$" side, read-only from courseai.db.
  routes.add('GET', '/api/coursepilot-usage', async (req, res, c = {}) => {
    const force = /[?&](refresh=1|force=1)\b/.test(req.url ?? '');
    const read = await s.courseai.get({ force });
    if (!read.ok) {
      sendJson(res, 200, { object: 'coursepilot-usage', available: false, reason: read.reason, path: read.path, error: read.error ?? null });
      return;
    }
    sendJson(res, 200, {
      object: 'coursepilot-usage',
      available: true,
      currency: read.currency,
      month: read.month,
      today: read.today,
      allTime: read.allTime,
      byLabel: read.byLabel,
      byModel: read.byModel,
      days: read.days,
      recent: read.recent,
      dbPath: read.path,
      fetchedAt: read.fetchedAt,
      note: '数值来自 CoursePilot 自己的 llm_usage.cost_usd（美元），与 WorkBuddy 积分无关。',
    });
  });

  // /api/checkin — real "Buddy加油站" daily check-in.
  //
  // GET  → read-only activity status (streakiest streak, whether today is already claimed).
  // POST → claim today's credit. Pre-flights the status call so an already-claimed day returns
  //        {alreadyCheckedIn:true} instead of making the upstream emit code 10001.
  //
  // §8.7 used to say "no upstream endpoint, answer 501". That was wrong: the endpoints exist but
  // are POST-only and need the full billing header set. Both facts are documented in checkin.mjs.
  const checkinStatusHandler = async (req, res, c = {}) => {
    const force = /[?&](refresh=1|force=1)\b/.test(req.url ?? '');
    const state = await s.checkin.status({ force });
    if (!state.ok) {
      sendJson(res, 200, {
        ok: false,
        supported: true,
        object: 'checkin',
        error: { type: state.type, message: state.message, status: state.status ?? null, code: state.code ?? null },
        paths: s.checkin.paths,
      });
      return;
    }
    sendJson(res, 200, { ok: true, supported: true, object: 'checkin', stale: state.stale ?? false, ...state, paths: s.checkin.paths });
  };

  const checkinClaimHandler = async (req, res) => {
    // Read state first: it both tells us whether claiming is even possible and refreshes the
    // cached streak numbers we echo back.
    const before = await s.checkin.status({});
    if (before.ok && before.todayCheckedIn) {
      sendJson(res, 200, {
        ok: true,
        claimed: false,
        alreadyCheckedIn: true,
        credit: 0,
        streakDays: before.streakDays,
        todayCredit: before.todayCredit,
        message: '今天已签到',
        status: before,
        note: '没有调用上游领取接口（避免必败的 code 10001 请求）。',
      });
      return;
    }

    const result = await s.checkin.claim();
    // Any claim attempt changes the activity state (even a rejection can mean the day flipped
    // over), so re-read it and drop the meter cache: a successful claim moves the balance.
    if (result.ok) s.meter.invalidate();
    const after = await s.checkin.status({ force: true });
    sendJson(res, 200, {
      ...result,
      supported: true,
      status: after.ok ? after : null,
    });
  };

  routes.add('GET', '/api/checkin', checkinStatusHandler);
  routes.add('POST', '/api/checkin', checkinClaimHandler);
  routes.add('GET', '/v1/checkin', checkinStatusHandler);
  routes.add('POST', '/v1/checkin', checkinClaimHandler);

  // Cheap status for supervisors: no meter call, no DB read.
  routes.add('GET', '/api/credits/status', (req, res) => {
    sendJson(res, 200, {
      ok: true,
      meter: s.lastMeter ? { remain: s.lastMeter.value.remain, ageMs: Date.now() - s.lastMeter.fetchedAtMs } : null,
      lastError: s.lastMeterError,
      session: s.session,
      calibration: s.calibration.snapshot(),
    });
  });

  startCalibrationLoop(s);
  s.log?.info?.('credits_mounted', {
    ledger: s.ledger.path,
    courseai: s.courseai.path,
    multipliers: s.table.info().source,
    budget: budgetCfg(s.config),
  });

  return { ok: true };
}

export const module_meta = Object.freeze({
  id: 'credits',
  version: '1.0.0',
  routes: [
    'GET /',
    'GET /api/credits',
    'GET /v1/credits',
    'GET /api/credits/status',
    'GET /api/usage',
    'GET /api/coursepilot-usage',
    'GET /api/checkin',
    'POST /api/checkin',
  ],
});

export default { register, getSnapshot, recordUsage, checkBudget, module_meta };

export { aggregateMeter, estimateCredits, CALIBRATION_DEFAULTS };
