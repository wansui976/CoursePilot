// Final end-to-end verification from the relocated, DSH-independent project.
// Uses the real installer entry points against a copy of the live DB.
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDbOp } from '../installer/db_op.mjs';

const REAL_DB = join(process.env.APPDATA, 'dev.courseai.app', 'courseai.db');
const dir = mkdtempSync(join(tmpdir(), 'wb-final-e2e-'));
const db = join(dir, 'courseai.db');
copyFileSync(REAL_DB, db);
const stateDir = join(dir, 'state');

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`[PASS] ${name}`); }
  else { fail++; console.log(`[FAIL] ${name}${detail ? ' — ' + detail : ''}`); }
}
function readSetting(key) {
  const d = new DatabaseSync(db, { readOnly: true });
  try {
    const row = d.prepare('select value from settings where key = ?').get(key);
    return row ? row.value : null;
  } finally { d.close(); }
}

console.log(`node=${process.version} db=${db}`);

// 1. dry-run inspect: no write, no state files
let r = await runDbOp({ db, stateDir, args: ['inspect', '--db', db, '--readonly'] });
check('inspect readonly succeeds', r.code === 0 && r.result?.ok === true, JSON.stringify(r.result));
check('no state files after readonly inspect', !existsSync(stateDir));

// 2. dry-run install: plan only, no write
r = await runDbOp({ db, stateDir, args: ['install', '--db', db, '--dry-run', '--routing', 'all'] });
check('install dry-run succeeds', r.code === 0 && r.result?.ok === true, JSON.stringify(r.result));
check('dry-run reports profile to write', r.result?.profileId === 'workbuddy' || JSON.stringify(r.result).includes('workbuddy'));
check('no state files after dry-run', !existsSync(stateDir));

// 3. real install (force: app may be running)
r = await runDbOp({ db, stateDir, args: ['install', '--db', db, '--force', '--routing', 'all'] });
check('real install succeeds', r.code === 0 && r.result?.ok === true, JSON.stringify(r.result));
const routing = JSON.parse(readSetting('llm_task_routing') || '{}');
check('all 9 routing slots set to workbuddy', Object.keys(routing).length === 9 && Object.values(routing).every((v) => v === 'workbuddy'), JSON.stringify(routing));
const profiles = JSON.parse(readSetting('llm_profiles') || '[]');
check('workbuddy profile present', profiles.some((p) => p.id === 'workbuddy' && p.kind === 'openai'), JSON.stringify(profiles.map((p) => p.id)));
check('backup created', Object.values(r.result || {}).some((v) => typeof v === 'string' && v.includes('.wb-backup-')) || existsSync(stateDir));

// 4. verify
r = await runDbOp({ db, stateDir, args: ['verify', '--db', db, '--routing', 'all'] });
check('verify passes after install', r.code === 0 && r.result?.ok === true, JSON.stringify(r.result));

// 5. idempotent second install
r = await runDbOp({ db, stateDir, args: ['install', '--db', db, '--force', '--routing', 'all'] });
check('second install is idempotent', r.code === 0 && r.result?.ok === true, JSON.stringify(r.result));
const profiles2 = JSON.parse(readSetting('llm_profiles') || '[]');
check('no duplicate workbuddy profile', profiles2.filter((p) => p.id === 'workbuddy').length === 1, JSON.stringify(profiles2.map((p) => p.id)));

console.log(`\nfinal e2e summary: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
