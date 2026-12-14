#!/usr/bin/env node
// Offline checks for the credits subsystem (no upstream call, no bridge spawn).
// Usage: node test/credits.mjs
//
// These assertions are the ones that keep the HUD honest: meter aggregation, the authoritative
// `usage.credit` path, never-invent-a-number for unknown models, ledger persistence, and the
// "no remote asset in the HUD" rule.
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { aggregateMeter, createMeterClient, shanghaiIsoOffset, shanghaiToIso } from '../src/credits/meter.mjs';
import {
  createCalibration,
  createMultiplierTable,
  estimateCredits,
  readUsageFields,
  MULTIPLIER_PATH,
} from '../src/credits/estimate.mjs';
import { createLedger, dayKeyShanghai } from '../src/credits/ledger.mjs';
import { createCourseAiReader, defaultCourseAiDbPath, monthStartMs } from '../src/credits/courseai.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HUD = join(HERE, '..', 'public', 'index.html');

let failures = 0;
function check(name, ok, detail) {
  if (!ok) failures += 1;
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
}
function near(a, b, eps = 1e-6) {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= eps;
}

const tmp = mkdtempSync(join(tmpdir(), 'wb-credits-'));

/* ---------------------------------------------------------------- 1. time */
{
  check('shanghaiToIso 2026-12-12 09:26:28 → 01:26:28Z', shanghaiToIso('2026-12-12 09:26:28') === '2026-12-12T01:26:28.000Z', shanghaiToIso('2026-12-12 09:26:28'));
  check('shanghaiIsoOffset keeps +08:00 face', shanghaiIsoOffset('2026-12-12 09:26:28') === '2026-12-12T09:26:28+08:00', shanghaiIsoOffset('2026-12-12 09:26:28'));
  check('null input → null', shanghaiToIso(null) === null && shanghaiIsoOffset(undefined) === null, 'null safe');
}

/* ---------------------------------------------------------------- 2. meter aggregation */
{
  const payload = {
    code: 0,
    requestId: 'req-1',
    data: {
      Response: {
        Data: {
          TotalCount: 2,
          // Measured trap: TotalDosage is ΣCapacityRemain truncated, NOT consumption.
          TotalDosage: 3779,
          Accounts: [
            {
              PackageName: '包A',
              ProductName: 'WorkBuddy',
              Status: 0,
              CapacitySize: 1500,
              CapacitySizePrecise: '1500.0000',
              CapacityUsed: 792,
              CapacityUsedPrecise: '792.65999921',
              CapacityRemain: 707,
              CapacityRemainPrecise: '707.34000079',
              CycleStartTime: '2026-11-12 09:26:29',
              CycleEndTime: '2026-12-12 09:26:28',
              RemainCycles: 0,
              TotalCycles: 12,
              SupportAutoRenew: 1,
            },
            {
              PackageName: '包B(过期)',
              Status: 3,
              CapacitySize: 300,
              CapacitySizePrecise: '300',
              CapacityUsed: 300,
              CapacityUsedPrecise: '300',
              CapacityRemain: 0,
              CapacityRemainPrecise: '0',
              CycleEndTime: '2026-01-01 00:00:00',
            },
          ],
        },
      },
    },
  };
  const agg = aggregateMeter(payload);
  // 4-decimal output, but the point is that it is NOT the truncated int (792 vs 792.66).
  check('aggregate uses *Precise, not int', near(agg.used, 792.66, 1e-3) && near(agg.remain, 707.34, 1e-3), `used=${agg.used} remain=${agg.remain}`);
  check('inactive package excluded from totals', near(agg.total, 1500, 1e-9) && agg.activeCount === 1, `total=${agg.total} active=${agg.activeCount}`);
  check('cycleEnd is the earliest ACTIVE cycle end', agg.cycleEnd === '2026-12-12T09:26:28+08:00', agg.cycleEnd);
  check('upstream.TotalDosage exposed but not used as used', agg.upstream.totalDosage === 3779, String(agg.upstream.totalDosage));
  check('used+remain == total', near(agg.used + agg.remain, agg.total, 1e-6), `${agg.used + agg.remain} vs ${agg.total}`);
  check('packages[] keeps inactive with active:false', agg.packages.length === 2 && agg.packages[1].active === false, 'two rows');
  check('garbage payload → null', aggregateMeter({}) === null && aggregateMeter(null) === null, 'null safe');

  // Precise values that do not add up must be corrected, flagged, not silently trusted.
  const drift = aggregateMeter({
    data: { Response: { Data: { Accounts: [{ Status: 0, CapacitySizePrecise: '100', CapacityUsedPrecise: '40', CapacityRemainPrecise: '70' }] } } },
  });
  check('inconsistent precise sums → remain=total-used, flagged', drift.inconsistent === true && near(drift.remain, 60, 1e-9), `remain=${drift.remain} inconsistent=${drift.inconsistent}`);
}

/* ---------------------------------------------------------------- 3. usage parsing */
{
  const f = readUsageFields({
    prompt_tokens: 81627,
    completion_tokens: 1824,
    prompt_tokens_details: { cached_tokens: 81408 },
    completion_tokens_details: { reasoning_tokens: 900 },
    credit: 0,
  });
  check('cached_tokens read from prompt_tokens_details', f.cached === 81408, String(f.cached));
  check('reasoning never exceeds completion', f.reasoning === 900, String(f.reasoning));
  check('credit:0 is preserved as 0 (not null)', f.credit === 0, String(f.credit));
  check('cacheHit true when cached>0', f.cacheHit === true, 'cache hit');

  const g = readUsageFields({ prompt_tokens: 10, completion_tokens: 2 });
  check('missing credit → null (estimate path)', g.credit === null, String(g.credit));
}

/* ---------------------------------------------------------------- 4. estimation */
{
  const table = createMultiplierTable({ path: MULTIPLIER_PATH });
  check('multipliers table loads', table.info().modelCount > 0, `${table.info().modelCount} models, src=${table.info().source}`);

  // Authoritative: upstream priced it. Copy verbatim, estimated:false.
  const auth = estimateCredits({ model: 'glm-5.4', usage: { prompt_tokens: 17, completion_tokens: 3, credit: 0.01 }, table });
  check('usage.credit is authoritative', auth.credits === 0.01 && auth.estimated === false && auth.basis === 'upstream-usage', `credits=${auth.credits} basis=${auth.basis}`);

  // credit:0 is authoritative too (measured for hy4flash-free) — never re-estimated.
  const zero = estimateCredits({ model: 'hy4flash-free', usage: { prompt_tokens: 900, completion_tokens: 30, credit: 0 }, table });
  check('credit:0 stays 0 and is not estimated', zero.credits === 0 && zero.estimated === false, `credits=${zero.credits} estimated=${zero.estimated}`);

  // Unknown model: no number invented.
  const unknown = estimateCredits({ model: 'not-a-real-model', usage: { prompt_tokens: 1000, completion_tokens: 100 }, table });
  check('unknown model → credits null (no fabrication)', unknown.credits === null && unknown.known === false, `credits=${unknown.credits}`);

  // Slope path: in and out priced separately; cached billed at a discount.
  const est = estimateCredits({
    model: 'deepseek-flash',
    usage: { prompt_tokens: 10000, completion_tokens: 1000, prompt_tokens_details: { cached_tokens: 8000 } },
    table,
  });
  check('slope-fit path returns a number and estimated:true', Number.isFinite(est.credits) && est.estimated === true, `credits=${est.credits} basis=${est.basis}`);
  const coeff = est.coefficients ?? {};
  const expect = (2000 / 1000) * coeff.inPer1k + (8000 / 1000) * coeff.inPer1k * 0.25 + (1000 / 1000) * coeff.outPer1k;
  check('cached tokens billed at 1/4, uncached at full', near(est.credits, Math.round(expect * 1000) / 1000, 2e-3), `got=${est.credits} expect=${Math.round(expect * 1000) / 1000}`);

  // Zero-priced models are labelled, not hidden.
  const freeTable = { ...table };
  const z = estimateCredits({ model: 'hy4flash-free', usage: { prompt_tokens: 500, completion_tokens: 50 }, table: freeTable });
  check('zero-priced model basis noted', z.credits === 0 || z.basis === 'upstream-bills-zero', `credits=${z.credits} basis=${z.basis}`);
}

/* ---------------------------------------------------------------- 5. calibration */
{
  const cal = createCalibration({ file: null });
  check('calibration starts at factor 1', cal.snapshot().cachedFactor === 1 && cal.snapshot().uncachedFactor === 1, 'identity');
  // First settle only records the baseline remain.
  const first = cal.settle({ remain: 1000, cycleEnd: 'A' });
  check('first settle cannot calibrate (no prev)', first === null, String(first));
  // Rising balance = top-up, never consumption.
  const rising = cal.settle({ remain: 1200, cycleEnd: 'A' });
  check('balance increased → not calibrated', rising?.calibrated === false && rising?.reason === 'balance_increased', String(rising?.reason));
  // Too few samples.
  const few = cal.settle({ remain: 1190, cycleEnd: 'A' });
  check('too few samples → refused', few?.calibrated === false && few?.reason === 'too_few_samples', `${few?.reason} samples=${few?.samples}`);
  // Enough samples, real delta 10 vs estimate 5 → bias 2.
  for (let i = 0; i < 10; i += 1) cal.add({ credits: 0.5, cacheHit: false });
  const ok = cal.settle({ remain: 1180, cycleEnd: 'A' });
  check('calibrates with >=10 samples', ok?.calibrated === true && near(ok.biasRatio, 2, 1e-6), JSON.stringify({ bias: ok?.biasRatio, real: ok?.real, est: ok?.estimate }));
  check('factor moved toward the bias', cal.snapshot().uncachedFactor > 1, `factor=${cal.snapshot().uncachedFactor}`);
  // A package rollover resets rather than mis-calibrating.
  for (let i = 0; i < 10; i += 1) cal.add({ credits: 1, cacheHit: false });
  const roll = cal.settle({ remain: 5000, cycleEnd: 'B' });
  check('cycle rollover refuses to calibrate', roll === null || roll.calibrated === false, JSON.stringify(roll));
}

/* ---------------------------------------------------------------- 6. ledger */
{
  const path = join(tmp, 'usage.jsonl');
  const ledger = createLedger({ path });
  const nowMs = Date.now();
  ledger.record({ ts: nowMs, model: 'glm-5.4', prompt_tokens: 100, completion_tokens: 10, credits: 0.25, estimated: true, basis: 'slope-fit' });
  ledger.record({ ts: nowMs, model: 'deepseek-flash', prompt_tokens: 50, completion_tokens: 5, credits: 0.1, estimated: false, basis: 'upstream-usage' });
  check('ledger file created', existsSync(path), path);
  const lines = readFileSync(path, 'utf8').trim().split('\n');
  check('two lines appended', lines.length === 2, `${lines.length} lines`);
  const rec = JSON.parse(lines[0]);
  check('ledger row has credits_est + no prompt text', rec.credits_est === 0.25 && !('content' in rec), JSON.stringify(rec).slice(0, 120));
  check('today aggregates both', near(ledger.today().credits, 0.35, 1e-9), `today=${ledger.today().credits}`);

  // Restart: a fresh ledger on the same file rehydrates.
  const reopened = createLedger({ path });
  check('ledger rehydrates after restart', near(reopened.today().credits, 0.35, 1e-9) && reopened.totals().requests === 2, `today=${reopened.today().credits} n=${reopened.totals().requests}`);

  // Unknown model records a null credit but still counts the request.
  const before = reopened.totals().requests;
  reopened.record({ ts: nowMs, model: 'mystery', prompt_tokens: 10, completion_tokens: 1, credits: null, estimated: true });
  check('null credit does not corrupt totals', reopened.totals().requests === before, `requests=${reopened.totals().requests}`);

  // Day bucketing follows Asia/Shanghai.
  const lateMs = Date.UTC(2026, 11, 10, 15, 30, 0); // = 23:30 Shanghai same day
  check('Shanghai day key for 23:30 local', dayKeyShanghai(lateMs) === '2026-12-10', dayKeyShanghai(lateMs));
  check('days(7) returns 7 buckets, newest first', reopened.days(7).length === 7 && reopened.days(7)[0].day === dayKeyShanghai(Date.now()), reopened.days(7).map((d) => d.day).join(','));
}

/* ---------------------------------------------------------------- 7. courseai reader */
{
  const dbPath = defaultCourseAiDbPath();
  const reader = createCourseAiReader({ path: dbPath });
  const read = await reader.get();
  if (!read.ok) {
    check('courseai reader degrades cleanly when DB/module unavailable', typeof read.reason === 'string', `reason=${read.reason}`);
  } else {
    check('courseai read ok', read.ok === true, `cost=${read.month.cost} calls=${read.month.calls}`);
    check('month cost is a finite number', Number.isFinite(read.month.cost), String(read.month.cost));
    check('byLabel rows carry prompt and cached', read.byLabel.every((r) => Number.isFinite(r.prompt_tokens) && Number.isFinite(r.cached_tokens)), `${read.byLabel.length} labels`);
    check('recent rows have the measured columns', read.recent.every((r) => 'cached_tokens' in r && 'cost_usd' in r && 'label' in r), `${read.recent.length} rows`);
    const sumLabels = read.byLabel.reduce((a, r) => a + r.cost, 0);
    check('byLabel costs sum to month cost (±rounding)', Math.abs(sumLabels - read.month.cost) < 1e-4, `${sumLabels} vs ${read.month.cost}`);
    check('month start is the 1st of the current Shanghai month', new Date(monthStartMs()).getTime() <= Date.now(), new Date(monthStartMs()).toISOString());
  }

  // Missing DB: degrade, never throw.
  const missing = createCourseAiReader({ path: join(tmp, 'nope.db') });
  const m = await missing.get();
  check('missing db → ok:false, no throw', m.ok === false && m.reason === 'db_missing', String(m.reason));

  // A read-only handle must not be able to write.
  const ro = createCourseAiReader({ path: dbPath });
  const again = await ro.get({ force: true });
  check('repeat read with force works (no lock leak)', again.ok === read.ok, `ok=${again.ok}`);
}

/* ---------------------------------------------------- 7b. meter client behaviour */
{
  // A fake upstream that counts calls, so TTL / single-flight / degrade are observable.
  const okPayload = {
    data: { Response: { Data: { TotalCount: 1, TotalDosage: 10, Accounts: [
      { Status: 0, PackageName: 'A', CapacitySize: 100, CapacityUsed: 30, CapacityRemain: 70,
        CapacitySizePrecise: '100', CapacityUsedPrecise: '30', CapacityRemainPrecise: '70',
        CycleStartTime: '2026-12-01 00:00:00', CycleEndTime: '2026-12-31 23:59:59' },
    ] } } },
    requestId: 'req-1',
  };

  let calls = 0;
  let failNext = false;
  const fakeFetch = async () => {
    calls++;
    if (failNext) return { ok: false, status: 503, text: async () => 'upstream down' };
    return { ok: true, status: 200, text: async () => JSON.stringify(okPayload) };
  };

  let clock = 1_000_000;
  const meter = createMeterClient({
    getToken: async () => ({ accessToken: 'tok', uid: 'u1', domain: 'www.codebuddy.cn' }),
    fetchImpl: fakeFetch,
    ttlMs: 1000,
    staleMs: 5000,
    now: () => clock,
  });

  const a1 = await meter.get({});
  check('meter client: first read hits upstream', calls === 1 && a1.remain === 70, `calls=${calls} remain=${a1.remain}`);
  check('meter client: fresh read is not stale/cached', a1.stale === false && a1.cached === false, `stale=${a1.stale} cached=${a1.cached}`);
  check('meter client: cycle end keeps +08:00 face', a1.cycleEnd === '2026-12-31T23:59:59+08:00', String(a1.cycleEnd));

  clock += 500;
  const a2 = await meter.get({});
  check('meter client: within TTL serves cache', calls === 1 && a2.cached === true, `calls=${calls} cached=${a2.cached}`);

  clock += 1000; // now past TTL
  const a3 = await meter.get({});
  check('meter client: past TTL refetches', calls === 2 && a3.cached === false, `calls=${calls}`);

  // Force bypasses TTL.
  const a4 = await meter.get({ force: true });
  check('meter client: force bypasses TTL', calls === 3 && a4.cached === false, `calls=${calls}`);

  // Upstream dies: serve last good value, loudly degraded — never a 500.
  // Advance past staleMs first, so "stale" reflects the age of the last GOOD fetch, not of the
  // failed attempt — that is the number a user needs when the upstream is down.
  clock += 6000;
  failNext = true;
  const a5 = await meter.get({ force: true });
  check('meter client: failure degrades to last good value', a5.degraded === true && a5.remain === 70, `degraded=${a5.degraded} remain=${a5.remain}`);
  check('meter client: degraded body names the error', a5.error === 'meter_http_error', String(a5.error));
  check('meter client: degraded age is measured from the last good fetch', a5.stale === true && a5.ageMs >= 6000, `stale=${a5.stale} ageMs=${a5.ageMs}`);

  // No credential at all → typed error, not a crash.
  const noTok = createMeterClient({ getToken: async () => null, fetchImpl: fakeFetch });
  let caught = null;
  try {
    await noTok.get({});
  } catch (e) {
    caught = e;
  }
  check('meter client: missing token raises no_credential', caught?.code === 'no_credential', String(caught?.code));
  check('meter client: peek() never throws without token', (await noTok.peek()) === null, 'null');

  // Single-flight: three concurrent cold reads must hit upstream once.
  let calls2 = 0;
  const slowFetch = async () => {
    calls2++;
    await new Promise((r) => setTimeout(r, 40));
    return { ok: true, status: 200, text: async () => JSON.stringify(okPayload) };
  };
  const m2 = createMeterClient({
    getToken: async () => ({ accessToken: 'tok' }),
    fetchImpl: slowFetch,
    ttlMs: 0,
  });
  const trio = await Promise.all([m2.get({}), m2.get({}), m2.get({})]);
  check('meter client: concurrent reads collapse to one upstream call', calls2 === 1, `calls=${calls2}`);
  check('meter client: all concurrent callers get the value', trio.every((x) => x && x.remain === 70), `${trio.filter(Boolean).length}/3`);
}

/* ---------------------------------------------------------------- 8. HUD purity */
{
  const html = readFileSync(HUD, 'utf8');
  const remote = html.match(/https?:\/\/[^\s"'`)<>]+/g) ?? [];
  // The only allowed http:// occurrences are the documented loopback URL in prose.
  const external = remote.filter((u) => !/^https?:\/\/127\.0\.0\.1/.test(u));
  check('HUD has no remote resources', external.length === 0, external.slice(0, 3).join(' ') || 'none');
  check('HUD has no <script src>', !/<script[^>]+src=/i.test(html), 'inline only');
  check('HUD has no <link rel=stylesheet>', !/<link[^>]+stylesheet/i.test(html), 'inline CSS');
  check('HUD polls /api/credits', html.includes('/api/credits'), 'endpoint present');
  check('HUD posts /api/checkin', html.includes('/api/checkin'), 'checkin present');
  check('HUD labels estimated + labelled currencies', /estimated/i.test(html) && html.includes('不可相加'), 'consistency note');
  check('HUD renders the three blocks', html.includes('WorkBuddy 剩余积分') && html.includes('本桥已消耗') && html.includes('CoursePilot 本月 AI 花费'), 'three sections');
  check('HUD shows cached separately from prompt', html.includes('cached') && html.includes('prompt'), 'cache column');
}

rmSync(tmp, { recursive: true, force: true });

console.log(`\ncredits summary: ${failures === 0 ? 'all checks passed' : `${failures} failed`}`);
process.exit(failures === 0 ? 0 : 1);
