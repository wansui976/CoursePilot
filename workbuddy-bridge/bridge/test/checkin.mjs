// Check-in client tests. No network: fetchImpl is injected, which is exactly why checkin.mjs
// takes it as a parameter. Real upstream behaviour encoded below comes from live probes:
//   POST checkin-activity-status → 200 {code:0,data:{today_checked_in,streak_days,...}}
//   POST daily-checkin           → 400 {code:10001,msg:'今天已签到，请明天再来'} when already done
//   GET  either path             → 404 (POST-only routes)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'wb-checkin-'));
process.env.WORKBUDDY_BRIDGE_STATE_DIR = tmp;

const { createCheckinClient, normalizeActivity } = await import('../src/credits/checkin.mjs');

let failures = 0;
let n = 0;
const check = (name, ok, detail) => {
  n++;
  if (ok) console.log(`[PASS] ${name}`);
  else {
    failures++;
    console.log(`[FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

const TOKEN = { accessToken: 'tok', uid: '42', domain: 'www.workbuddy.cn' };

const ACTIVITY = {
  code: 0,
  msg: 'OK',
  requestId: 'req-1',
  data: {
    active: true,
    today_checked_in: true,
    streak_days: 23,
    daily_credit: 100,
    today_credit: 100,
    is_streak_day: false,
    next_streak_day: 0,
    streak_bonus_days: 0,
    streak_bonus_credit: 0,
    checkin_dates: null,
    week_checkin_days: 0,
    week_progress: [false, false, false, false, false, false, false],
    total_credits: 2300,
    start_time: '2026-09-30 00:00:00',
    end_time: '2026-12-31 23:59:59',
    theme_name: 'Buddy加油站',
    season: 10,
    activity_name: 'Buddy应用',
    claim_button_text: '立即领取',
    action_button: { show: true, text: '体验Buddy应用', action: 'workbuddy://home?openBuddySwitcher=true' },
  },
};

/** Build a fetch mock that records calls and replays a queue of responses. */
function mockFetch(responses) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error('unexpected fetch: ' + url);
    return {
      status: next.status,
      text: async () => (typeof next.body === 'string' ? next.body : JSON.stringify(next.body)),
    };
  };
  impl.calls = calls;
  return impl;
}

/* ---- 1. normalizeActivity maps snake_case → camelCase ---- */
{
  const v = normalizeActivity(ACTIVITY.data);
  check('normalize: todayCheckedIn', v.todayCheckedIn === true);
  check('normalize: streakDays', v.streakDays === 23);
  check('normalize: todayCredit', v.todayCredit === 100);
  check('normalize: window.end', v.window.end === '2026-12-31 23:59:59');
  check('normalize: weekProgress is 7 booleans', v.weekProgress.length === 7 && v.weekProgress.every((x) => x === false));
  check('normalize: claimButtonText', v.claimButtonText === '立即领取');
  check('normalize: action deep-linked', v.action.action.startsWith('workbuddy://'));
  check('normalize: null payload → null', normalizeActivity(null) === null);
}

/* ---- 2. status(): 200 + code 0 → ok, decorated ---- */
{
  const fetchImpl = mockFetch([{ status: 200, body: ACTIVITY }]);
  const c = createCheckinClient({ getToken: async () => TOKEN, fetchImpl, now: () => 1000 });
  const s = await c.status({});
  check('status ok', s.ok === true && s.todayCheckedIn === true);
  check('status decorated with source', s.source === 'upstream');
  check('status carries fetchedAt iso', typeof s.fetchedAt === 'string' && s.fetchedAt.endsWith('Z'));
  check('status posts to the activity path', fetchImpl.calls[0].url.endsWith('/v2/billing/meter/checkin-activity-status'));
  check('status uses POST with empty json body', fetchImpl.calls[0].init.method === 'POST' && fetchImpl.calls[0].init.body === '{}');
  const h = fetchImpl.calls[0].init.headers;
  check('status wears Authorization', h.Authorization === 'Bearer tok');
  check('status wears the billing identity headers', h['X-Product'] === 'WorkBuddy' && h['X-User-Id'] === '42' && h['X-Domain'] === 'www.workbuddy.cn');
}

/* ---- 3. TTL cache: a second call inside the TTL makes no request ---- */
{
  const fetchImpl = mockFetch([{ status: 200, body: ACTIVITY }]);
  let clock = 5000;
  const c = createCheckinClient({ getToken: async () => TOKEN, fetchImpl, now: () => clock });
  await c.status({});
  clock += 10_000;
  await c.status({});
  check('cache: second read inside TTL is free', fetchImpl.calls.length === 1, String(fetchImpl.calls.length));
  clock += 120_000;
  await c.status({});
  check('cache: read past TTL refetches', fetchImpl.calls.length === 2, String(fetchImpl.calls.length));
}

/* ---- 4. force bypasses the cache ---- */
{
  const fetchImpl = mockFetch([{ status: 200, body: ACTIVITY }, { status: 200, body: ACTIVITY }]);
  const c = createCheckinClient({ getToken: async () => TOKEN, fetchImpl });
  await c.status({});
  await c.status({ force: true });
  check('force refetches immediately', fetchImpl.calls.length === 2, String(fetchImpl.calls.length));
}

/* ---- 5. upstream failure degrades to last good, flagged ---- */
{
  const fetchImpl = mockFetch([
    { status: 200, body: ACTIVITY },
    { status: 502, body: 'bad gateway' },
  ]);
  const c = createCheckinClient({ getToken: async () => TOKEN, fetchImpl });
  await c.status({});
  const s = await c.status({ force: true });
  check('degrade: still ok=true with stale data', s.ok === true && s.todayCheckedIn === true && s.stale === true);
  check('degrade: still degraded=true', s.degraded === true);
  check('degrade: error explains the http failure', s.error && s.error.type === 'checkin_http_error' && s.error.status === 502);
}

/* ---- 6. cold failure has no last-good to fall back on ---- */
{
  const fetchImpl = mockFetch([{ status: 500, body: 'boom' }]);
  const c = createCheckinClient({ getToken: async () => TOKEN, fetchImpl });
  const s = await c.status({});
  check('cold failure returns ok:false', s.ok === false && s.type === 'checkin_http_error', JSON.stringify(s));
}

/* ---- 7. missing credential is reported, never guessed ---- */
{
  const c = createCheckinClient({ getToken: async () => null, fetchImpl: async () => { throw new Error('should not fetch'); } });
  const s = await c.status({});
  check('no credential → ok:false type=no_credential', s.ok === false && s.type === 'no_credential', JSON.stringify(s));
}

/* ---- 8. claim: 200 code 0 → claimed with credit ---- */
{
  const fetchImpl = mockFetch([
    { status: 200, body: { code: 0, msg: 'OK', requestId: 'req-c', data: { credit: 100, streak_days: 4, is_streak_day: true } } },
  ]);
  const c = createCheckinClient({ getToken: async () => TOKEN, fetchImpl });
  const r = await c.claim();
  check('claim ok', r.ok === true && r.claimed === true && r.alreadyCheckedIn === false);
  check('claim reports the credit', r.credit === 100, String(r.credit));
  check('claim reports streak day', r.isStreakDay === true);
  check('claim posts to the daily-checkin path', fetchImpl.calls[0].url.endsWith('/v2/billing/meter/daily-checkin'));
  check('claim returns requestId', r.requestId === 'req-c');
}

/* ---- 9. claim: 400 code 10001 → alreadyCheckedIn, NOT an error ---- */
{
  const fetchImpl = mockFetch([
    { status: 400, body: { code: 10001, msg: '今天已签到，请明天再来', requestId: 'req-d' } },
  ]);
  const c = createCheckinClient({ getToken: async () => TOKEN, fetchImpl });
  const r = await c.claim();
  check('already-claimed is ok:true', r.ok === true, JSON.stringify(r));
  check('already-claimed sets the flag', r.alreadyCheckedIn === true && r.claimed === false);
  check('already-claimed credit is 0', r.credit === 0);
  check('already-claimed keeps the upstream message', r.message.includes('今天已签到'));
  check('already-claimed keeps the code', r.code === 10001);
}

/* ---- 10. claim: an unrelated rejection is a real failure ---- */
{
  const fetchImpl = mockFetch([{ status: 400, body: { code: 40010, msg: '活动未开始' } }]);
  const c = createCheckinClient({ getToken: async () => TOKEN, fetchImpl });
  const r = await c.claim();
  check('other upstream code → ok:false', r.ok === false && r.type === 'checkin_claim_rejected', JSON.stringify(r));
  check('other upstream code is surfaced verbatim', r.code === 40010 && r.message.includes('活动未开始'));
}

/* ---- 11. claim clears the status cache ---- */
{
  const fetchImpl = mockFetch([
    { status: 200, body: ACTIVITY },
    { status: 200, body: { code: 0, msg: 'OK', data: { credit: 50 } } },
    { status: 200, body: ACTIVITY },
  ]);
  const c = createCheckinClient({ getToken: async () => TOKEN, fetchImpl });
  await c.status({});
  await c.claim();
  await c.status({});
  check('claim invalidates the status cache', fetchImpl.calls.length === 3, String(fetchImpl.calls.length));
}

/* ---- 12. network throw is caught, not propagated ---- */
{
  const c = createCheckinClient({ getToken: async () => TOKEN, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  const s = await c.status({});
  check('network error → ok:false type=network_error', s.ok === false && s.type === 'network_error', JSON.stringify(s));
}

/* ---- 13. the probed paths are exported for the docs/HUD ---- */
{
  const c = createCheckinClient({ getToken: async () => TOKEN, fetchImpl: async () => ({ status: 200, text: async () => '{}' }) });
  check('paths.status is the activity endpoint', c.paths.status === '/v2/billing/meter/checkin-activity-status');
  check('paths.claim is the claim endpoint', c.paths.claim === '/v2/billing/meter/daily-checkin');
}

rmSync(tmp, { recursive: true, force: true });

console.log('');
if (failures > 0) {
  console.log(`checkin: ${failures}/${n} checks FAILED`);
  process.exit(1);
}
console.log(`checkin: all ${n} checks passed`);
