#!/usr/bin/env node
// Refresh + vault write-back test against a local mock upstream.
// Runs offline: a mock HTTP server stands in for copilot.tencent.com, so the real
// WorkBuddy account is never touched and no token rotates.
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
}

const ACCOUNT = 'a'.repeat(24);
const SEED_TOKEN = 'SEED_ACCESS_TOKEN_000000';
const NEW_TOKEN = 'REFRESHED_ACCESS_TOKEN_999999';
const NEW_REFRESH = 'REFRESHED_REFRESH_TOKEN_777777';

// Real upstream hands out ~28 days; the mock mirrors that so the skew logic is exercised
// honestly. `shortExpiry` flips it to the pathological case (expiresIn < skew) used to
// prove the anti-storm cooldown.
let shortExpiry = false;
let refreshCalls = 0;
const mock = createServer((req, res) => {
  if (req.url === '/v2/plugin/auth/token/refresh' && req.method === 'POST') {
    refreshCalls += 1;
    // The bridge must present the stored refreshToken, not a hardcoded value.
    const presented = req.headers['x-refresh-token'];
    if (presented !== 'SEED_REFRESH_TOKEN_111111') {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ code: 10001, msg: 'bad refresh token' }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(
      JSON.stringify({
        code: 0,
        data: {
          accessToken: NEW_TOKEN,
          refreshToken: NEW_REFRESH,
          expiresIn: shortExpiry ? 300 : 2419200,
          refreshExpiresIn: 2591999,
          tokenType: 'Bearer',
        },
      }),
    );
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"msg":"not found"}');
});

await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
const { port } = mock.address();
process.env.WORKBUDDY_CHAT_HOST = `http://127.0.0.1:${port}`;

const { Credentials } = await import('../src/upstream.mjs');
const { atomicWriteJson } = await import('../src/config.mjs');

const root = join(process.env.TEMP ?? '.', `wb-refresh-test-${Date.now()}`);
const dir = join(root, 'cn');
mkdirSync(dir, { recursive: true });
const vaultPath = join(dir, `${ACCOUNT}.json`);
const nowSec = Math.floor(Date.now() / 1000);
writeFileSync(
  vaultPath,
  JSON.stringify(
    {
      version: 1,
      accountId: ACCOUNT,
      auth: {
        accessToken: SEED_TOKEN,
        refreshToken: 'SEED_REFRESH_TOKEN_111111',
        expiresAt: nowSec - 120, // already expired → forces the refresh path
        domain: 'www.workbuddy.cn',
      },
      account: { uid: 'uid-under-test', nickName: 'keep-me' },
    },
    null,
    2,
  ),
);

try {
  const creds = new Credentials({ root, region: 'cn', log: { info() {}, warn() {} } });
  record('vault discovered from region dir', creds.present && creds.accountId === ACCOUNT, creds.path);
  record('expired token flagged for refresh', creds.needsRefresh() === true, `expiresInSec=${creds.expiresInSec}`);

  const before = creds.accessToken;
  const outcome = await creds.ensureFresh();
  record('ensureFresh refreshed once', outcome.ok === true && outcome.refreshed === true && refreshCalls === 1, JSON.stringify(outcome));
  record('in-memory token rotated', creds.accessToken === NEW_TOKEN && creds.accessToken !== before, 'rotated');
  record('refreshToken rotated too', creds.refreshToken === NEW_REFRESH, 'rotated');
  record('new expiry is in the future', creds.expiresInSec > 3000, `expiresInSec=${creds.expiresInSec}`);

  const written = JSON.parse(readFileSync(vaultPath, 'utf8'));
  record('vault file written back with new accessToken', written.auth.accessToken === NEW_TOKEN, 'write-back ok');
  record('vault file written back with new refreshToken', written.auth.refreshToken === NEW_REFRESH, 'write-back ok');
  record(
    'unrelated vault fields preserved',
    written.account?.uid === 'uid-under-test' && written.account?.nickName === 'keep-me' && written.accountId === ACCOUNT,
    'no field loss',
  );
  record(
    'write-back is atomic (no .tmp files left)',
    readdirSync(dir).every((f) => !f.endsWith('.tmp')),
    readdirSync(dir).join(','),
  );

  // A second ensureFresh on a now-valid token must not hit the network again.
  const again = await creds.ensureFresh();
  record('no refresh when token is still valid', again.refreshed === false && refreshCalls === 1, `refreshCalls=${refreshCalls}`);

  // Pathological case: upstream grants expiresIn (300s) far below the 2h skew, so the
  // token *always* looks expiring. The cooldown must stop a refresh storm.
  shortExpiry = true;
  writeFileSync(
    vaultPath,
    JSON.stringify(
      { version: 1, accountId: ACCOUNT, auth: { accessToken: 'OLD', refreshToken: 'SEED_REFRESH_TOKEN_111111', expiresAt: nowSec - 60 }, account: { uid: 'u' } },
      null,
      2,
    ),
  );
  const shortLived = new Credentials({ root, region: 'cn', log: { info() {}, warn() {} } });
  const callsBefore = refreshCalls;
  const first = await shortLived.ensureFresh();
  record(
    'short expiresIn (300s < skew) refreshes once',
    first.refreshed === true && refreshCalls - callsBefore === 1,
    `upstream calls=${refreshCalls - callsBefore}`,
  );
  record('token still looks expiring after that refresh', shortLived.needsRefresh() === true, `expiresInSec=${shortLived.expiresInSec}`);
  const storm = await Promise.all([shortLived.ensureFresh(), shortLived.ensureFresh(), shortLived.ensureFresh()]);
  record(
    'cooldown blocks a refresh storm',
    refreshCalls - callsBefore === 1,
    `upstream calls=${refreshCalls - callsBefore} for 1 initial + 3 storm callers`,
  );
  record(
    'cooldown reports refresh_cooldown but keeps ok=true',
    storm.every((o) => o.ok === true && o.error === 'refresh_cooldown'),
    `errors=${storm.map((o) => o.error).join('|')}`,
  );

  // Concurrent callers from a cold cache collapse into a single upstream call.
  shortExpiry = false;
  writeFileSync(
    vaultPath,
    JSON.stringify(
      { version: 1, accountId: ACCOUNT, auth: { accessToken: SEED_TOKEN, refreshToken: 'SEED_REFRESH_TOKEN_111111', expiresAt: nowSec - 60 }, account: { uid: 'u' } },
      null,
      2,
    ),
  );
  const callsBeforeBatch = refreshCalls;
  const fresh = new Credentials({ root, region: 'cn', log: { info() {}, warn() {} } });
  await Promise.all([fresh.ensureFresh(), fresh.ensureFresh(), fresh.ensureFresh(), fresh.ensureFresh()]);
  record(
    'concurrent refreshes collapse to one upstream call',
    refreshCalls - callsBeforeBatch === 1,
    `upstream calls=${refreshCalls - callsBeforeBatch} for 4 concurrent callers`,
  );

  // Corrupt vault must degrade, not throw.
  writeFileSync(vaultPath, '{ not json');
  const broken = new Credentials({ root, region: 'cn', log: { info() {}, warn() {} } });
  record('corrupt vault degrades without throwing', broken.present === false, 'present=false');
} catch (err) {
  record('refresh test run', false, String(err?.stack ?? err).slice(0, 600));
} finally {
  mock.close();
  rmSync(root, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\nrefresh summary: ${results.length - failed}/${results.length} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
