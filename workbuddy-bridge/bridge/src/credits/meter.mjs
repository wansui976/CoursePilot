// Meter (credit balance) client: fetch → aggregate → normalise (PROTOCOL §7).
//
// Aggregation is deliberately crude and fixed, because three different consumers (HUD, /v1/credits,
// calibration) must agree on one number. The traps this file exists to avoid:
//   • TotalDosage is Σ CapacityRemain truncated to an int — NOT consumption, NOT an independent sum.
//   • TotalCount is the package count, not a balance.
//   • CapacitySize/Used/Remain are ints; the *Precise strings carry the real fractional value.
//   • GET on the meter path returns "404 page not found"; only POST works.
import { CONTRACT } from '../config.mjs';

const SHANGHAI_OFFSET_MIN = 8 * 60;

/** Upstream sends naive local strings ("2026-12-12 09:26:28") that mean Asia/Shanghai. */
export function shanghaiToIso(value) {
  if (!value || typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(value.trim());
  if (!m) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  const [, y, mo, d, h, mi, s] = m;
  const utcMs =
    Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)) -
    SHANGHAI_OFFSET_MIN * 60_000;
  return new Date(utcMs).toISOString();
}

/** "2026-12-12T09:26:28+08:00" — keep the +08:00 face so the HUD needs no timezone math. */
export function shanghaiIsoOffset(value) {
  const iso = shanghaiToIso(value);
  if (!iso) return null;
  const ms = Date.parse(iso) + SHANGHAI_OFFSET_MIN * 60_000;
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(
    d.getUTCHours(),
  )}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}+08:00`;
}

function precise(value, fallback) {
  const n = Number(value);
  if (Number.isFinite(n)) return n;
  const f = Number(fallback);
  return Number.isFinite(f) ? f : 0;
}

/**
 * Aggregate the Accounts[] array into one balance (PROTOCOL §7.2).
 * Only Status === 0 packages are summed; the rest still appear in packages[] with active:false.
 */
export function aggregateMeter(payload) {
  const accounts = payload?.data?.Response?.Data?.Accounts;
  if (!Array.isArray(accounts)) return null;

  let total = 0;
  let used = 0;
  let remain = 0;
  const packages = [];
  const cycleEnds = [];
  const cycleStarts = [];

  for (const a of accounts) {
    const status = Number(a?.Status);
    const active = status === 0;
    const size = precise(a?.CapacitySizePrecise, a?.CapacitySize);
    const usedP = precise(a?.CapacityUsedPrecise, a?.CapacityUsed);
    const remainP = precise(a?.CapacityRemainPrecise, a?.CapacityRemain);
    const cycleEnd = shanghaiIsoOffset(a?.CycleEndTime);
    const cycleStart = shanghaiIsoOffset(a?.CycleStartTime);

    packages.push({
      name: String(a?.PackageName ?? a?.ProductName ?? '未命名套餐'),
      product: String(a?.ProductName ?? ''),
      size: round(size, 4),
      used: round(usedP, 4),
      remain: round(remainP, 4),
      cycleStart,
      cycleEnd,
      active,
      unit: String(a?.CapacityUnit ?? 'credits'),
      remainCycles: Number(a?.RemainCycles ?? 0),
      totalCycles: Number(a?.TotalCycles ?? 0),
      autoRenew: Boolean(Number(a?.SupportAutoRenew ?? 0)),
    });

    if (!active) continue;
    total += size;
    used += usedP;
    remain += remainP;
    if (cycleEnd) cycleEnds.push(cycleEnd);
    if (cycleStart) cycleStarts.push(cycleStart);
  }

  let inconsistent = false;
  if (Math.abs(total - (used + remain)) > 1e-6) {
    // Prefer the published total; recompute remain so remain + used == total holds.
    inconsistent = true;
    remain = total - used;
  }

  cycleEnds.sort();
  cycleStarts.sort();

  return {
    total: round(total, 4),
    remain: round(remain, 4),
    used: round(used, 4),
    unit: 'credits',
    cycleEnd: cycleEnds.length > 0 ? cycleEnds[0] : null,
    cycleStart: cycleStarts.length > 0 ? cycleStarts[0] : null,
    packages,
    packageCount: accounts.length,
    activeCount: packages.filter((p) => p.active).length,
    inconsistent,
    // Kept only so a curious HUD can show "upstream says N" — never used as consumption.
    upstream: {
      totalCount: Number(payload?.data?.Response?.Data?.TotalCount ?? accounts.length),
      totalDosage: Number(payload?.data?.Response?.Data?.TotalDosage ?? 0),
      requestId: payload?.requestId ?? null,
    },
  };
}

function round(n, digits) {
  if (!Number.isFinite(n)) return 0;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/**
 * Build billing headers. Only Authorization is a real gate (§3.2); the rest mark us as official.
 * Exported because the check-in client talks to the same /v2/billing family and must wear the
 * identical identity — a different header set is what made an earlier probe answer 404.
 */
export function meterHeaders({ accessToken, uid, domain }) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    Origin: CONTRACT.ORIGIN,
    Referer: CONTRACT.REFERER,
    'User-Agent': CONTRACT.USER_AGENT,
    'X-Requested-With': 'XMLHttpRequest',
    'X-CodeBuddy-Request': '1',
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Type': 'WorkBuddy',
    'X-Product': 'WorkBuddy',
    'X-IDE-Version': CONTRACT.IDE_VERSION,
  };
  if (uid) headers['X-User-Id'] = uid;
  headers['X-Domain'] = domain || CONTRACT.DEFAULT_X_DOMAIN;
  return headers;
}

/**
 * Create the meter client.
 * getToken: async () => { accessToken, uid, domain } | null  — supplied by the bridge (or a
 * vault fallback in credits/index.mjs). fetchImpl is injectable for tests.
 */
export function createMeterClient({
  getToken,
  ttlMs = 60_000,
  staleMs = 5 * 60_000,
  fetchImpl = globalThis.fetch,
  log,
  now = () => Date.now(),
} = {}) {
  let cache = null; // { value, fetchedAtMs }
  let inflight = null;
  let lastError = null;

  async function fetchOnce() {
    const cred = await getToken?.();
    if (!cred?.accessToken) {
      const err = new Error('no_access_token');
      err.code = 'no_credential';
      throw err;
    }
    const res = await fetchImpl(`${CONTRACT.BILL_HOST}${CONTRACT.METER_PATH}`, {
      method: 'POST',
      headers: meterHeaders(cred),
      // Measured: the endpoint wants POST + a JSON body. `{}` is accepted.
      body: '{}',
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
    if (!res.ok) {
      const err = new Error(`meter_http_${res.status}`);
      err.code = 'meter_http_error';
      err.status = res.status;
      err.body = text.slice(0, 400);
      throw err;
    }
    const agg = aggregateMeter(payload);
    if (!agg) {
      const err = new Error('meter_shape_unexpected');
      err.code = 'meter_shape_error';
      throw err;
    }
    return agg;
  }

  function decorate(value, fetchedAtMs, extra = {}) {
    const ageMs = now() - fetchedAtMs;
    return {
      ...value,
      fetchedAt: new Date(fetchedAtMs).toISOString(),
      ageMs,
      stale: ageMs > staleMs,
      source: 'meter',
      ...extra,
    };
  }

  return {
    /** Cached read. force=true bypasses the TTL (HUD "refresh" button). */
    async get({ force = false } = {}) {
      const t = now();
      if (!force && cache && t - cache.fetchedAtMs < ttlMs) {
        return decorate(cache.value, cache.fetchedAtMs, { cached: true });
      }
      if (inflight) {
        const value = await inflight.catch(() => null);
        if (value) return decorate(cache.value, cache.fetchedAtMs, { cached: true });
      }
      inflight = (async () => {
        try {
          const value = await fetchOnce();
          cache = { value, fetchedAtMs: now() };
          lastError = null;
          return value;
        } catch (err) {
          lastError = {
            at: new Date().toISOString(),
            code: err?.code ?? 'meter_failed',
            message: String(err?.message ?? err),
          };
          log?.warn?.('meter_fetch_failed', lastError);
          throw err;
        } finally {
          inflight = null;
        }
      })();

      try {
        const value = await inflight;
        return decorate(value, cache.fetchedAtMs, { cached: false });
      } catch (err) {
        // Degraded mode: serve the last good value, loudly marked stale, rather than a 500.
        if (cache) {
          return decorate(cache.value, cache.fetchedAtMs, {
            cached: true,
            degraded: true,
            error: lastError?.code ?? 'meter_failed',
          });
        }
        throw err;
      }
    },
    /** Non-throwing variant for background calibration. */
    async peek() {
      try {
        return await this.get({});
      } catch {
        return null;
      }
    },
    lastError: () => lastError,
    invalidate() {
      cache = null;
    },
  };
}
