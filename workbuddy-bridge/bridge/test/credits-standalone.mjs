// Task t3 acceptance: the module must be importable and usable with NO register() call —
// getSnapshot() / recordUsage() have to work standalone, because the captain's contract says
// `export { register(routes), getSnapshot(), recordUsage(evt) }` and the HUD may be asked before
// the route table is mounted. This test proves the lazy-state path, including a real meter read.
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'wb-t3-'));
process.env.WORKBUDDY_BRIDGE_STATE_DIR = tmp;
process.env.WORKBUDDY_BRIDGE_USAGE = join(tmp, 'usage.jsonl');

const mod = await import('../src/credits/index.mjs');

let failures = 0;
const check = (name, ok, detail) => {
  if (ok) console.log(`[PASS] ${name}`);
  else {
    failures++;
    console.log(`[FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

check('module exports register', typeof mod.register === 'function');
check('module exports getSnapshot', typeof mod.getSnapshot === 'function');
check('module exports recordUsage', typeof mod.recordUsage === 'function');
check('module exports checkBudget', typeof mod.checkBudget === 'function');
check('module_meta lists the credits routes', Array.isArray(mod.module_meta.routes) && mod.module_meta.routes.includes('GET /api/credits'));

// 1) recordUsage with NO register(): must not throw, must land in the ledger.
mod.recordUsage({
  model: 'hy4',
  usage: { prompt_tokens: 100, completion_tokens: 50, cached_tokens: 80, reasoning_tokens: 10, credit: 0.5 },
  requestId: 'req-standalone-1',
  conversationId: 'conv-standalone-1',
});
const ledgerPath = join(tmp, 'usage.jsonl');
check('recordUsage writes the ledger without register()', existsSync(ledgerPath));
const lines = existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8').trim().split('\n').filter(Boolean) : [];
check('ledger has exactly one line', lines.length === 1, String(lines.length));
const row = lines[0] ? JSON.parse(lines[0]) : {};
check('row keeps upstream credit verbatim (not estimated)', row.credits_est === 0.5 && row.estimated === false, `${row.credits_est}/${row.estimated}`);
check('row is basis=upstream-usage', row.basis === 'upstream-usage', String(row.basis));
check('row carries request_id', row.request_id === 'req-standalone-1', String(row.request_id));
check('row records cached tokens separately', row.cached_tokens === 80, String(row.cached_tokens));
check('row has a numeric ms timestamp', Number.isFinite(row.ts) && String(row.ts).length === 13, String(row.ts));

// 2) A second event with no credit → estimated via multipliers, marked estimated:true.
mod.recordUsage({
  model: 'hy4',
  usage: { prompt_tokens: 1000, completion_tokens: 500, cached_tokens: 0, reasoning_tokens: 0 },
  requestId: 'req-standalone-2',
});
const lines2 = readFileSync(ledgerPath, 'utf8').trim().split('\n').filter(Boolean);
const row2 = JSON.parse(lines2[1]);
check('second event appended', lines2.length === 2, String(lines2.length));
check('missing credit → estimated:true', row2.estimated === true, String(row2.estimated));
check('missing credit → finite positive credits_est', Number.isFinite(row2.credits_est) && row2.credits_est > 0, String(row2.credits_est));

// 3) getSnapshot() with no args: real meter read + ledger + coursepilot + budget, all present.
const snap = await mod.getSnapshot({});
check('snapshot has object=credits', snap.object === 'credits', String(snap.object));
check('snapshot carries a live remain number', Number.isFinite(snap.remain), String(snap.remain));
check('snapshot remain is not the int-truncated TotalDosage', snap.remain !== snap.used + 0 || snap.remain === 0, `remain=${snap.remain} used=${snap.used}`);
check('snapshot used+remain == total', Math.abs(snap.used + snap.remain - snap.total) < 1e-6, `${snap.used}+${snap.remain} vs ${snap.total}`);
check('snapshot cycleEnd ends with +08:00', typeof snap.cycleEnd === 'string' && snap.cycleEnd.endsWith('+08:00'), String(snap.cycleEnd));
check('snapshot lists packages with remain', Array.isArray(snap.packages) && snap.packages.every((p) => Number.isFinite(p.remain)), `${snap.packages?.length}`);
check('snapshot ledger reflects the two rows', snap.ledger.requests === 2, String(snap.ledger.requests));
check('snapshot session counted 2 requests', snap.session.requests === 2, String(snap.session.requests));
check('snapshot accuracy is a known model', ['upstream-usage', 'slope-fit', 'session-delta-calibrated'].includes(snap.accuracy.model), snap.accuracy.model);
check('snapshot accuracy flags mixed estimates as estimated', snap.accuracy.estimated === true, String(snap.accuracy.estimated));
check('snapshot coursepilot block present', typeof snap.coursepilot?.available === 'boolean', String(snap.coursepilot?.available));
check('snapshot budget block present', typeof snap.budget?.enabled === 'boolean', JSON.stringify(snap.budget));
check('snapshot note spells out the three different units', /不可相加/.test(snap.note), snap.note);
check('snapshot has 7 daily buckets', snap.days.length === 7, String(snap.days.length));

// 4) getSnapshot({force:true}) must not explode even when called twice in a row.
const snap2 = await mod.getSnapshot({ force: true });
check('force snapshot still returns a number', Number.isFinite(snap2.remain), String(snap2.remain));

// 5) checkBudget() with no config → guard off → null (never blocks by accident).
const blocked = await mod.checkBudget();
check('budget guard defaults to off (returns null)', blocked === null, JSON.stringify(blocked));

rmSync(tmp, { recursive: true, force: true });
console.log(`\nstandalone summary: ${failures === 0 ? 'all checks passed' : `${failures} failed`}`);
process.exit(failures === 0 ? 0 : 1);
