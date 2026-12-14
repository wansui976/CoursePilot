// Daily check-in ("Buddy加油站") client.
//
// Why this file exists at all: PROTOCOL §8.7 originally declared "the upstream has no check-in
// endpoint" and the bridge answered 501. That conclusion came from probing only /v2/billing/meter/
// checkin-style paths. The real activity lives at two different endpoints, and they are NOT
// symmetric:
//
//   POST /v2/billing/meter/checkin-activity-status   read-only status, answers 200
//   POST /v2/billing/meter/daily-checkin             the claim action, answers 400 code 10001
//                                                    once today is already claimed
//
// Both are POST-only: the same paths answer `404 page not found` for GET. Both must wear the
// exact meter header set — an earlier probe that sent a thinner header set got 404 and that
// false negative is what produced the 501 in the first place.
//
// The client therefore never *assumes* success: it reports what the upstream reported, and it
// pre-flights the status call so a second claim attempt returns `alreadyCheckedIn` without
// making the upstream produce an error.
import { CONTRACT } from '../config.mjs';
import { meterHeaders } from './meter.mjs';

const STATUS_PATH = '/v2/billing/meter/checkin-activity-status';
const CLAIM_PATH = '/v2/billing/meter/daily-checkin';

/** Upstream codes that mean "you already claimed today", not "your request was malformed". */
const ALREADY_CODES = new Set([10001]);
const ALREADY_HINTS = ['已签到', '已领取', 'already'];

const DEFAULT_TTL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 20_000;

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function looksAlready(msg) {
  const text = String(msg ?? '').toLowerCase();
  return ALREADY_HINTS.some((h) => text.includes(h.toLowerCase()));
}

/** Normalise the activity payload into the shape the HUD consumes. */
export function normalizeActivity(data) {
  if (!data || typeof data !== 'object') return null;
  const progress = Array.isArray(data.week_progress) ? data.week_progress.map(Boolean) : [];
  return {
    active: Boolean(data.active),
    todayCheckedIn: Boolean(data.today_checked_in),
    streakDays: num(data.streak_days),
    dailyCredit: num(data.daily_credit),
    todayCredit: num(data.today_credit),
    isStreakDay: Boolean(data.is_streak_day),
    nextStreakDay: num(data.next_streak_day),
    streakBonusDays: num(data.streak_bonus_days),
    streakBonusCredit: num(data.streak_bonus_credit),
    totalCredits: num(data.total_credits),
    weekCheckinDays: num(data.week_checkin_days),
    weekProgress: progress,
    window: {
      start: data.start_time ? String(data.start_time) : '',
      end: data.end_time ? String(data.end_time) : '',
    },
    themeName: data.theme_name ? String(data.theme_name) : '',
    season: data.season ?? null,
    activityName: data.activity_name ? String(data.activity_name) : '',
    claimButtonText: data.claim_button_text ? String(data.claim_button_text) : '',
    action: data.action_button && typeof data.action_button === 'object'
      ? {
        show: Boolean(data.action_button.show),
        text: String(data.action_button.text ?? ''),
        action: String(data.action_button.action ?? ''),
      }
      : null,
  };
}

/**
 * POST a billing endpoint and return {httpStatus, json, text}. Never throws on a non-2xx body:
 * the claim endpoint answers 400 with a meaningful JSON body, which is a success signal here.
 */
async function postBilling({ path, getToken, fetchImpl, timeoutMs }) {
  const cred = await getToken();
  if (!cred?.accessToken) {
    return { error: { type: 'no_credential', message: '缺少 WorkBuddy 凭据（vault 里没有 accessToken）' } };
  }
  let res;
  try {
    res = await fetchImpl(CONTRACT.BILL_HOST + path, {
      method: 'POST',
      headers: meterHeaders({ accessToken: cred.accessToken, uid: cred.uid, domain: cred.domain }),
      body: '{}',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { error: { type: 'network_error', message: String(err?.message ?? err).slice(0, 200) } };
  }

  const text = await res.text().catch(() => '');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { httpStatus: res.status, json, text };
}

export function createCheckinClient({
  getToken,
  fetchImpl = globalThis.fetch,
  log,
  now = () => Date.now(),
  ttlMs = DEFAULT_TTL_MS,
} = {}) {
  let cache = null; // {value, fetchedAtMs}

  function decorate(state) {
    if (!state.ok) return state;
    const value = { ...state.value };
    return {
      ok: true,
      ...value,
      source: 'upstream',
      fetchedAt: new Date(state.fetchedAtMs).toISOString(),
      ageMs: Math.max(0, now() - state.fetchedAtMs),
    };
  }

  async function fetchStatus() {
    const out = await postBilling({ path: STATUS_PATH, getToken, fetchImpl, timeoutMs: DEFAULT_TIMEOUT_MS });
    if (out.error) return { ok: false, ...out.error };

    if (out.httpStatus !== 200 || !out.json || typeof out.json !== 'object') {
      return {
        ok: false,
        type: 'checkin_http_error',
        status: out.httpStatus,
        message: String(out.text ?? '').replace(/\s+/g, ' ').slice(0, 200),
      };
    }
    const body = out.json;
    if (body.code != null && Number(body.code) !== 0) {
      return {
        ok: false,
        type: 'checkin_upstream_code',
        code: body.code,
        message: String(body.msg ?? '').slice(0, 200),
        requestId: body.requestId ?? null,
      };
    }
    const value = normalizeActivity(body.data);
    if (!value) {
      return { ok: false, type: 'checkin_shape_error', message: '上游返回缺少 data 对象' };
    }
    return { ok: true, value, fetchedAtMs: now(), requestId: body.requestId ?? null };
  }

  /** Read the activity state. TTL-cached; `force` bypasses the cache. */
  async function status({ force = false } = {}) {
    if (!force && cache && now() - cache.fetchedAtMs < ttlMs) {
      return decorate({ ...cache, ok: true });
    }
    const fresh = await fetchStatus();
    if (fresh.ok) {
      cache = { value: fresh.value, fetchedAtMs: fresh.fetchedAtMs };
      return decorate({ ...fresh, ok: true });
    }
    // Degrade to the last good read rather than blanking the HUD.
    if (cache) {
      const stale = decorate({ ok: true, value: cache.value, fetchedAtMs: cache.fetchedAtMs });
      return { ...stale, stale: true, degraded: true, error: fresh };
    }
    return fresh;
  }

  /** Claim today's credit. Caller is expected to have checked `status()` first. */
  async function claim() {
    const out = await postBilling({ path: CLAIM_PATH, getToken, fetchImpl, timeoutMs: DEFAULT_TIMEOUT_MS });
    if (out.error) return { ok: false, ...out.error };

    const body = out.json && typeof out.json === 'object' ? out.json : null;
    const code = body?.code;
    const msg = String(body?.msg ?? out.text ?? '').slice(0, 200);

    if (out.httpStatus === 200 && (code == null || Number(code) === 0)) {
      const data = body?.data && typeof body.data === 'object' ? body.data : {};
      cache = null; // state just changed; next status() must re-read
      return {
        ok: true,
        claimed: true,
        alreadyCheckedIn: false,
        credit: num(data.credit ?? data.today_credit ?? data.daily_credit ?? body?.credit),
        streakDays: num(data.streak_days ?? data.streakDays),
        isStreakDay: Boolean(data.is_streak_day ?? data.isStreakDay),
        message: msg || 'OK',
        requestId: body?.requestId ?? null,
      };
    }

    if (ALREADY_CODES.has(Number(code)) || looksAlready(msg)) {
      return {
        ok: true,
        claimed: false,
        alreadyCheckedIn: true,
        credit: 0,
        streakDays: null,
        isStreakDay: false,
        message: msg,
        code: code ?? null,
        requestId: body?.requestId ?? null,
      };
    }

    return {
      ok: false,
      type: 'checkin_claim_rejected',
      status: out.httpStatus,
      code: code ?? null,
      message: msg,
      requestId: body?.requestId ?? null,
    };
  }

  return {
    status,
    claim,
    paths: { status: STATUS_PATH, claim: CLAIM_PATH },
    peek: () => (cache ? decorate({ ok: true, value: cache.value, fetchedAtMs: cache.fetchedAtMs }) : null),
    invalidate: () => {
      cache = null;
    },
  };
}
