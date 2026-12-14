// Credit estimation model + drift calibration (PROTOCOL §9).
//
// Two hard rules from the measured data, both encoded here and never "optimised" away:
//   1. credit ≠ multiplier × tokens. The catalogue multiplier is a display badge; the real
//      per-model unit price is unpublished. Coefficients therefore come from multipliers.json
//      (two-point fit: A clamps output, B clamps input) and a model MISSING from that table
//      yields credits:null — we do not invent a number from the multiplier.
//   2. input and output are priced separately, and the out/in ratio varies from ~2x to ~140x
//      across models, so pt and ct are never merged into one term.
//
// A third measured fact drives the cached branch: a prompt-cache hit bills at roughly 1/4 of
// the full input price (glm-5.4, 3000 tok: 0.15 vs 0.60). cached_tokens is therefore billed
// at inPer1k × cachedDiscount, and the remainder at full inPer1k.
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/** Built-in coefficient table. Placeholder values come from a real two-point probe. */
export const MULTIPLIER_PATH = join(HERE, 'multipliers.json');

/** Upstream rewrites some model ids on the echo path (PROTOCOL §4.4); mirror it both ways. */
const ECHO_TO_REQUEST = Object.freeze({
  hy4: 'hy4std',
  'hy4-flash': 'hy4flash',
  'hy4-flash-free': 'hy4flash-free',
});

/** Unknown-model policy: never fake a number. */
const UNKNOWN = Object.freeze({ credits: null, estimated: true, known: false });

const DEFAULTS = Object.freeze({
  cachedDiscount: 0.25,
  // Calibration is a window-level ratio, not a per-request truth: EWMA keeps one bad window
  // (settlement lag, a package expiring) from poisoning the coefficient forever.
  ewmaAlpha: 0.3,
  minSamplesToPersist: 10,
  clampFactor: [0.2, 5],
});

function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Load multipliers.json, hot-reloading when its mtime changes (task contract §3). */
export function createMultiplierTable({ path = MULTIPLIER_PATH, log } = {}) {
  let cache = null;
  let stamp = -1;

  function load() {
    let mtimeMs = -1;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      mtimeMs = -1;
    }
    if (cache && mtimeMs === stamp) return cache;
    if (mtimeMs === -1) {
      // File gone: keep the last good table so a deleted file cannot zero out live billing.
      if (cache) {
        log?.warn?.('multipliers_missing_keep_last', { path });
        return cache;
      }
      cache = { models: {}, aliases: {}, cachedDiscount: DEFAULTS.cachedDiscount, source: 'empty' };
      stamp = -1;
      return cache;
    }
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8'));
      const reloaded = {
        version: num(raw.version) || 1,
        source: String(raw.source ?? `${path}@${new Date(mtimeMs).toISOString()}`),
        unit: String(raw.unit ?? 'credits per 1000 tokens'),
        note: raw.note ?? '',
        cachedDiscount: Number.isFinite(Number(raw.cachedDiscount))
          ? Number(raw.cachedDiscount)
          : DEFAULTS.cachedDiscount,
        models: raw.models && typeof raw.models === 'object' ? raw.models : {},
        aliases: raw.aliases && typeof raw.aliases === 'object' ? raw.aliases : {},
      };
      if (cache && stamp !== -1) log?.info?.('multipliers_reloaded', { path, models: Object.keys(reloaded.models).length });
      cache = reloaded;
      stamp = mtimeMs;
      return cache;
    } catch (err) {
      log?.warn?.('multipliers_parse_failed', { path, error: String(err?.message ?? err) });
      if (cache) return cache;
      cache = { models: {}, aliases: {}, cachedDiscount: DEFAULTS.cachedDiscount, source: 'parse-failed' };
      return cache;
    }
  }

  return {
    path,
    load,
    /** Resolve a model id to table coefficients; returns null when unknown. */
    lookup(modelId) {
      const table = load();
      const raw = String(modelId ?? '').trim();
      if (!raw) return null;
      const candidates = [raw, ECHO_TO_REQUEST[raw], table.aliases?.[raw]].filter(
        (v) => typeof v === 'string' && v.length > 0,
      );
      for (const id of candidates) {
        const row = table.models[id];
        if (!row) continue;
        return {
          id,
          requested: raw,
          inPer1k: num(row.inPer1k),
          outPer1k: num(row.outPer1k),
          multiplier: Number.isFinite(Number(row.multiplier)) ? Number(row.multiplier) : null,
          notes: String(row.notes ?? ''),
        };
      }
      return null;
    },
    info() {
      const table = load();
      return {
        source: table.source,
        unit: table.unit,
        modelCount: Object.keys(table.models ?? {}).length,
        cachedDiscount: table.cachedDiscount,
        settledZero: Object.entries(table.models ?? {})
          .filter(([, r]) => num(r.inPer1k) === 0 && num(r.outPer1k) === 0)
          .map(([k]) => k),
      };
    },
  };
}

/** Pull the billed token counts out of an upstream usage object (shape is measured, not guessed). */
export function readUsageFields(usage) {
  const u = usage && typeof usage === 'object' ? usage : {};
  const prompt = num(u.prompt_tokens);
  const completion = num(u.completion_tokens);
  const cached = num(u.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens);
  const reasoning = num(
    u.reasoning_tokens ??
      u.completion_tokens_details?.reasoning_tokens ??
      u.completion_thinking_tokens ??
      0,
  );
  const creditRaw = u.credit;
  const credit = creditRaw === null || creditRaw === undefined ? null : Number(creditRaw);
  return {
    prompt,
    completion,
    cached: Math.min(cached, prompt > 0 ? prompt : cached),
    // reasoning is a subset of completion in the OpenAI shape: never bill it twice.
    reasoning: Math.min(reasoning, completion > 0 ? completion : reasoning),
    credit: Number.isFinite(credit) ? credit : null,
    cacheHit: cached > 0 || num(u.prompt_cache_hit_tokens) > 0,
  };
}

/**
 * Estimate credits for one request.
 * Returns { credits, estimated, known, basis, model, tokens }.
 * credits is null (never a guess) when the model is absent from the coefficient table.
 */
export function estimateCredits({ model, usage, table, calibration } = {}) {
  const fields = readUsageFields(usage);
  const row = table?.lookup?.(model) ?? null;
  const base = {
    model: String(model ?? ''),
    tokens: {
      prompt: fields.prompt,
      cached: fields.cached,
      completion: fields.completion,
      reasoning: fields.reasoning,
    },
    cacheHit: fields.cacheHit,
  };

  // Authoritative path: upstream already priced it. Copy, never recompute.
  if (fields.credit !== null) {
    return { ...base, credits: fields.credit, estimated: false, known: true, basis: 'upstream-usage' };
  }

  if (!row) return { ...base, ...UNKNOWN, basis: 'unknown-model' };

  const discount = Number.isFinite(calibration?.cachedDiscount)
    ? calibration.cachedDiscount
    : (table?.info?.().cachedDiscount ?? DEFAULTS.cachedDiscount);
  const uncachedPrompt = Math.max(0, fields.prompt - fields.cached);
  const raw =
    (uncachedPrompt / 1000) * row.inPer1k +
    (fields.cached / 1000) * row.inPer1k * discount +
    (fields.completion / 1000) * row.outPer1k;

  // Window-level calibration only scales the estimate; the upstream credit is never touched.
  const factor = fields.cacheHit
    ? calibration?.cachedFactor ?? 1
    : calibration?.uncachedFactor ?? 1;
  const scaled = raw * clamp(num(factor) || 1, ...DEFAULTS.clampFactor);
  const rounded = Math.round(scaled * 1000) / 1000;

  return {
    ...base,
    credits: rounded,
    estimated: true,
    known: true,
    basis: row.inPer1k === 0 && row.outPer1k === 0 ? 'upstream-bills-zero' : 'slope-fit',
    coefficients: { inPer1k: row.inPer1k, outPer1k: row.outPer1k, multiplier: row.multiplier },
    calibrated: Math.abs(num(factor) - 1) > 1e-9,
  };
}

/**
 * Drift calibration state (PROTOCOL §9.4).
 * A 5-minute window compares meter-delta (truth) with the summed estimate; the result is an
 * EWMA ratio used to scale future estimates. cached / uncached samples are fitted separately
 * because a cache hit bills at ~1/4 price and would otherwise drag the ratio down.
 */
export function createCalibration({ file = null, log, alpha = DEFAULTS.ewmaAlpha } = {}) {
  let persisted = null;
  if (file) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      persisted = raw && typeof raw === 'object' ? raw : null;
    } catch {
      persisted = null;
    }
  }

  const state = {
    cachedDiscount:
      Number.isFinite(Number(persisted?.cachedDiscount))
        ? Number(persisted.cachedDiscount)
        : DEFAULTS.cachedDiscount,
    cachedFactor: Number.isFinite(Number(persisted?.cachedFactor)) ? Number(persisted.cachedFactor) : 1,
    uncachedFactor: Number.isFinite(Number(persisted?.uncachedFactor))
      ? Number(persisted.uncachedFactor)
      : 1,
    biasRatio: Number.isFinite(Number(persisted?.biasRatio)) ? Number(persisted.biasRatio) : null,
    maeCredits: Number.isFinite(Number(persisted?.maeCredits)) ? Number(persisted.maeCredits) : null,
    windows: num(persisted?.windows),
    samples: num(persisted?.samples),
    lastCalibratedAt: persisted?.lastCalibratedAt ?? null,
    prevRemain: Number.isFinite(Number(persisted?.prevRemain)) ? Number(persisted.prevRemain) : null,
    prevCycleEnd: persisted?.prevCycleEnd ?? null,
    model: persisted?.model ?? 'slope-fit',
  };

  let window = { samples: [], estSum: 0, estCached: 0, estUncached: 0, nCached: 0, nUncached: 0 };

  return {
    state,
    /** Collect one request into the current window. */
    add(sample = {}) {
      const credits = Number(sample.credits);
      if (!Number.isFinite(credits)) return;
      window.samples.push({ credits, cacheHit: Boolean(sample.cacheHit) });
      window.estSum += credits;
      if (sample.cacheHit) {
        window.estCached += credits;
        window.nCached += 1;
      } else {
        window.estUncached += credits;
        window.nUncached += 1;
      }
    },
    /** Compare with a freshly fetched remain; returns null when the window is not usable. */
    settle({ remain, cycleEnd } = {}) {
      const prev = state.prevRemain;
      const cur = Number(remain);
      const windowSampleCount = window.samples.length;
      const cycleChanged = Boolean(cycleEnd && state.prevCycleEnd && cycleEnd !== state.prevCycleEnd);

      state.prevRemain = Number.isFinite(cur) ? cur : prev;
      if (cycleEnd) state.prevCycleEnd = cycleEnd;

      if (!Number.isFinite(prev) || !Number.isFinite(cur)) return null;
      const real = prev - cur;
      // A rising balance is a top-up or a new package, never consumption.
      if (real <= 0) return { calibrated: false, reason: real < 0 ? 'balance_increased' : 'no_delta', real };
      if (cycleChanged) return { calibrated: false, reason: 'cycle_changed', real };
      if (windowSampleCount < DEFAULTS.minSamplesToPersist) {
        return {
          calibrated: false,
          reason: 'too_few_samples',
          real,
          samples: windowSampleCount,
          minSamples: DEFAULTS.minSamplesToPersist,
        };
      }
      const est = window.estSum;
      if (!(est > 1e-6)) return { calibrated: false, reason: 'no_estimate', real };

      const bias = real / est;
      state.biasRatio = bias;
      state.maeCredits =
        state.maeCredits === null
          ? Math.abs(real - est)
          : state.maeCredits * (1 - alpha) + Math.abs(real - est) * alpha;

      // Split the window so a cache-hit-heavy window does not flatten the uncached price.
      if (window.nUncached > 0 && window.nCached > 0 && window.estCached > 1e-6) {
        const impliedUncached = (real - window.estCached) / window.estUncached;
        const impliedCached = (real - window.estUncached) / window.estCached;
        if (Number.isFinite(impliedUncached) && impliedUncached > 0) {
          state.uncachedFactor =
            state.uncachedFactor * (1 - alpha) + clamp(impliedUncached, ...DEFAULTS.clampFactor) * alpha;
        }
        if (Number.isFinite(impliedCached) && impliedCached > 0) {
          state.cachedFactor =
            state.cachedFactor * (1 - alpha) + clamp(impliedCached, ...DEFAULTS.clampFactor) * alpha;
        }
      } else if (window.nUncached > 0) {
        state.uncachedFactor =
          state.uncachedFactor * (1 - alpha) + clamp(bias, ...DEFAULTS.clampFactor) * alpha;
      }

      state.samples += windowSampleCount;
      state.windows += 1;
      state.model = 'session-delta-calibrated';
      state.lastCalibratedAt = new Date().toISOString();

      const outcome = {
        calibrated: true,
        real,
        estimate: Math.round(est * 1000) / 1000,
        biasRatio: Math.round(bias * 10000) / 10000,
        samples: windowSampleCount,
        cachedSamples: window.nCached,
        uncachedSamples: window.nUncached,
        uncachedFactor: Math.round(state.uncachedFactor * 10000) / 10000,
        cachedFactor: Math.round(state.cachedFactor * 10000) / 10000,
      };
      window = { samples: [], estSum: 0, estCached: 0, estUncached: 0, nCached: 0, nUncached: 0 };
      return outcome;
    },
    /** Freeze a window without calibrating (e.g. upstream outage). */
    resetWindow() {
      window = { samples: [], estSum: 0, estCached: 0, estUncached: 0, nCached: 0, nUncached: 0 };
    },
    snapshot() {
      return {
        model: state.model,
        // Never claim a measured number: credit is not predictable (cache hits are upstream's call).
        estimated: true,
        sampleCount: state.samples,
        sampleCountCached: state.cachedSamples ?? 0,
        maeCredits: state.maeCredits === null ? null : Math.round(state.maeCredits * 1e4) / 1e4,
        biasRatio: state.biasRatio === null ? null : Math.round(state.biasRatio * 1e4) / 1e4,
        cachedFactor: Math.round(state.cachedFactor * 1e4) / 1e4,
        uncachedFactor: Math.round(state.uncachedFactor * 1e4) / 1e4,
        cachedDiscount: state.cachedDiscount,
        windows: state.windows,
        lastCalibratedAt: state.lastCalibratedAt,
        windowSamples: window.samples.length,
      };
    },
    toJSON() {
      return {
        version: 1,
        cachedDiscount: state.cachedDiscount,
        cachedFactor: state.cachedFactor,
        uncachedFactor: state.uncachedFactor,
        biasRatio: state.biasRatio,
        maeCredits: state.maeCredits,
        windows: state.windows,
        samples: state.samples,
        lastCalibratedAt: state.lastCalibratedAt,
        prevRemain: state.prevRemain,
        prevCycleEnd: state.prevCycleEnd,
        model: state.model,
      };
    },
  };
}

export const CALIBRATION_DEFAULTS = DEFAULTS;
