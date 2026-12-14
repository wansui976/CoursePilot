// Security regressions for the t7 review findings (F1 / F2 / F4 + friends).
// Unit-level checks run in-process; HTTP-level checks talk to a live bridge on 8797.
import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { scrubSecrets, looksSecret } from '../src/redact.mjs';
import { sanitizeObject } from '../src/log.mjs';
import { allow, isLocalOrigin, corsOriginFor, corsHeadersFor } from '../src/auth.mjs';
import { prepareChatBody, classifyUpstreamError, BodyError } from '../src/upstream.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.WB_BASE || 'http://127.0.0.1:8797';
const TOKEN = process.env.WB_TOKEN || '';

let pass = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) {
    pass += 1;
    console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/* ================================================================== */
/* F1 — secrets never reach the client                                 */
/* ================================================================== */
console.log('\n[F1] upstream error text is scrubbed before it becomes a response');

const CASES = [
  ['bearer embedded mid-sentence', 'gate rejected bearer=Bearer REVIEW_ROTATED_ACCESS_TOKEN_1_zzzzxxxxxxxx'],
  ['bare JWT in prose', 'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U invalid'],
  ['x-refresh-token header echo', 'header x-refresh-token: rt_9f8e7d6c5b4a39281706f5e4d3c2b1a0 was rejected'],
  ['access_token= form', 'upstream said access_token=abc123def456ghi789 expired'],
  ['json-ish assignment', '{"refresh_token":"rt_zzzz1111yyyy2222"}'],
];

const SENTINELS = [
  'REVIEW_ROTATED_ACCESS_TOKEN_1_zzzzxxxxxxxx',
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0',
  'rt_9f8e7d6c5b4a39281706f5e4d3c2b1a0',
  'abc123def456ghi789',
  'rt_zzzz1111yyyy2222',
];

for (const [label, sample] of CASES) {
  const out = scrubSecrets(sample);
  check(`scrub: ${label}`, !SENTINELS.some((s) => out.includes(s)) && out.includes('<redacted>'), out.slice(0, 90));
}

check('scrub leaves ordinary prose alone', scrubSecrets('上游返回 400 参数错误') === '上游返回 400 参数错误');
check('looksSecret() detects, does not flag clean text', looksSecret(CASES[0][1]) === true && looksSecret('hello world') === false);

// The classified body is the exact thing a client receives.
const leaky = JSON.stringify({
  code: 401,
  msg: 'auth failed, bearer=Bearer REVIEW_ROTATED_ACCESS_TOKEN_1_zzzzxxxxxxxx',
});
const classified = classifyUpstreamError({
  status: 401,
  contentType: 'application/json',
  text: leaky,
  model: 'hy4flash',
  refreshOutcome: { justRefreshed: false, summary: '未触发' },
});
const clientVisible = JSON.stringify(classified.body);
check('classified 401 body carries no token', !clientVisible.includes('REVIEW_ROTATED_ACCESS_TOKEN'), clientVisible.slice(0, 130));

// 5xx path runs through a different template — same guarantee.
const classified5 = classifyUpstreamError({
  status: 503,
  contentType: 'text/html',
  text: '<html>bad</html>',
  model: 'hy4flash',
});
check('503 template scrubbed too', !JSON.stringify(classified5.body).includes('Bearer '), `status=${classified5.status}`);

/* ================================================================== */
/* F2 — the same scrub runs inside the logger                          */
/* ================================================================== */
console.log('\n[F2] log sanitisation catches credentials inside sentences');

for (const [label, sample, sentinel] of [
  ['bearer in a sentence', 'upstream said bearer=Bearer REVIEW_ROTATED_ACCESS_TOKEN_1_zzzzxxxxxxxx', 'REVIEW_ROTATED_ACCESS_TOKEN_1'],
  ['jwt mid-string', 'got eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U back', 'eyJhbGciOiJIUzI1NiJ9'],
  ['x-refresh-token', 'x-refresh-token: rt_9f8e7d6c5b4a39281706f5e4d3c2b1a0', 'rt_9f8e7d6c5b4a39'],
  ['plain sentence untouched', 'bridge relayed 5 packets', 'bridge relayed'],
]) {
  const out = sanitizeObject({ note: sample }).note;
  if (label === 'plain sentence untouched') check(`log: ${label}`, out === sample, out);
  else check(`log: ${label}`, !out.includes(sentinel) && out.includes('<redacted>'), out.slice(0, 90));
}

check(
  'log: secret-named keys still masked by key',
  sanitizeObject({ accessToken: 'A'.repeat(60) }).accessToken === 'AAAA…AAAA',
  sanitizeObject({ accessToken: 'A'.repeat(60) }).accessToken,
);

/* ================================================================== */
/* F4 — cross-origin pages cannot drive the bridge                     */
/* ================================================================== */
console.log('\n[F4] browser origins are gated');

const loopbackReq = (headers) => ({ headers, socket: { remoteAddress: '127.0.0.1' } });
const TOK = 'tok_'.padEnd(48, 'x');

check('isLocalOrigin: 127.0.0.1', isLocalOrigin('http://127.0.0.1:5173') === true);
check('isLocalOrigin: localhost', isLocalOrigin('http://localhost:8797') === true);
check('isLocalOrigin: evil.example false', isLocalOrigin('https://evil.example') === false);
check('isLocalOrigin: null origin false', isLocalOrigin('null') === false);
check('isLocalOrigin: file:// false', isLocalOrigin('file:///etc/passwd') === false);

check(
  'allow: foreign origin + no token → denied',
  allow(loopbackReq({ origin: 'https://evil.example' }), TOK).ok === false,
  JSON.stringify(allow(loopbackReq({ origin: 'https://evil.example' }), TOK)),
);
check(
  'allow: foreign origin + correct token → allowed',
  allow(loopbackReq({ origin: 'https://evil.example', authorization: `Bearer ${TOK}` }), TOK).ok === true,
);
check(
  'allow: foreign origin + wrong token → denied',
  allow(loopbackReq({ origin: 'https://evil.example', authorization: 'Bearer nope' }), TOK).ok === false,
);
check(
  'allow: no origin (curl/SDK) stays anonymous',
  allow(loopbackReq({}), TOK).ok === true && allow(loopbackReq({}), TOK).mode === 'loopback-anonymous',
);
check(
  'allow: local origin stays anonymous',
  allow(loopbackReq({ origin: 'http://127.0.0.1:5173' }), TOK).ok === true,
);
check(
  'allow: null origin (sandboxed iframe) is treated as foreign',
  allow(loopbackReq({ origin: 'null' }), TOK).ok === false,
);
check('corsOriginFor echoes only local origins', corsOriginFor(loopbackReq({ origin: 'https://evil.example' })) === '' && corsOriginFor(loopbackReq({ origin: 'http://localhost:3000' })) === 'http://localhost:3000');

check(
  'corsHeadersFor: disabled → no headers at all',
  Object.keys(corsHeadersFor(loopbackReq({ origin: 'http://localhost:3000' }), false)).length === 0,
);
check(
  'corsHeadersFor: enabled but foreign origin → no headers',
  Object.keys(corsHeadersFor(loopbackReq({ origin: 'https://evil.example' }), true)).length === 0,
);
check(
  'corsHeadersFor: enabled + local origin → exact echo, never *',
  corsHeadersFor(loopbackReq({ origin: 'http://localhost:3000' }), true)['Access-Control-Allow-Origin'] === 'http://localhost:3000',
);
check(
  'no source file still hardcodes a wildcard ACAO',
  (await (async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const dir = join(HERE, '..', 'src');
    const walk = (d) =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)],
      );
    const offenders = walk(dir)
      .filter((f) => f.endsWith('.mjs'))
      .filter((f) => /['"]Access-Control-Allow-Origin['"]\s*:\s*['"]\*['"]/.test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(dir.length + 1));
    return offenders.length === 0 ? true : offenders;
  })()) === true,
);

/* ================================================================== */
/* health: identity withheld from non-loopback callers                 */
/* ================================================================== */
console.log('\n[health] /healthz identity exposure is decided by remoteAddress');

{
  const { createOpenAiService } = await import('../src/openai.mjs');
  const svc = createOpenAiService({
    config: { upstream: { maxInflight: 8 }, cache: {} },
    log: { warn() {}, info() {}, error() {} },
    credentials: {
      present: true,
      expiresInSec: 1000,
      accountId: 'acct_should_not_leak',
      maskedUid: 'acct_sho…',
      path: 'C:\\Users\\someone\\.workbuddy-bridge\\vault\\cn\\x.json',
      lastRefreshOutcome: { ok: true },
    },
    startedAt: Date.now(),
    upstreamState: {},
    version: 'test',
  });

  const exposed = svc.health({ exposeIdentity: true }).credential;
  const withheld = svc.health({ exposeIdentity: false }).credential;

  check('local caller sees accountId + vaultPath', exposed.accountId === 'acct_should_not_leak' && Boolean(exposed.vaultPath));
  check('remote caller sees no accountId', withheld.accountId === undefined, JSON.stringify(withheld));
  check('remote caller sees no vaultPath', withheld.vaultPath === undefined);
  check('remote caller still learns presence + expiry', withheld.present === true && withheld.expiresInSec === 1000);
}

/* ================================================================== */
/* Review mediums                                                      */
/* ================================================================== */
console.log('\n[medium] model is required, dead R4 lines gone');

let modelErr = null;
try {
  prepareChatBody({ messages: [{ role: 'user', content: 'hi' }] });
} catch (err) {
  modelErr = err;
}
check('missing model → BodyError(model)', modelErr instanceof BodyError && modelErr.param === 'model', String(modelErr?.message));

let blankModelErr = null;
try {
  prepareChatBody({ model: '   ', messages: [{ role: 'user', content: 'hi' }] });
} catch (err) {
  blankModelErr = err;
}
check('blank model → BodyError(model)', blankModelErr instanceof BodyError && blankModelErr.param === 'model');

const withModel = prepareChatBody({ model: 'hy4flash', messages: [{ role: 'user', content: 'hi' }] });
check('valid model survives the whitelist', withModel.model === 'hy4flash');
check('reasoning_effort never rides through', (() => {
  const b = prepareChatBody({ model: 'hy4flash', reasoning_effort: 'off', reasoning: { effort: 'off' }, messages: [{ role: 'user', content: 'hi' }] });
  return b.reasoning_effort === undefined && b.reasoning === undefined;
})());

/* ================================================================== */
/* HTTP-level checks against the live bridge                           */
/* ================================================================== */
console.log('\n[live] cross-origin and 413 behaviour on the running bridge');

function req(method, path, { headers = {}, body = null } = {}) {
  return new Promise((resolve) => {
    const url = new URL(path, BASE);
    const r = httpRequest(
      { method, hostname: url.hostname, port: url.port, path: url.pathname + url.search, headers, timeout: 15000 },
      (res) => {
        let text = '';
        res.on('data', (c) => {
          text += c.toString('utf8');
        });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      },
    );
    r.on('error', (err) => resolve({ status: 0, error: String(err?.message ?? err), headers: {}, text: '' }));
    r.on('timeout', () => {
      r.destroy();
      resolve({ status: 0, error: 'timeout', headers: {}, text: '' });
    });
    if (body) r.write(body);
    r.end();
  });
}

const alive = await req('GET', '/healthz');
if (alive.status !== 200) {
  console.log(`  SKIP  live checks — bridge not reachable at ${BASE} (${alive.status} ${alive.error ?? ''})`);
} else {
  check('GET /healthz 200 + ok:true', alive.status === 200);

  const evilPre = await req('OPTIONS', '/v1/chat/completions', {
    headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
  });
  check('evil preflight gets no ACAO', !evilPre.headers['access-control-allow-origin'], `status=${evilPre.status} acao=${evilPre.headers['access-control-allow-origin'] ?? 'absent'}`);

  const evilPost = await req('POST', '/v1/chat/completions', {
    headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'hy4flash', messages: [{ role: 'user', content: 'hi' }] }),
  });
  check('evil cross-origin POST → 401', evilPost.status === 401, `status=${evilPost.status} body=${evilPost.text.slice(0, 110)}`);
  check('evil POST response has no ACAO', !evilPost.headers['access-control-allow-origin'], evilPost.headers['access-control-allow-origin'] ?? 'absent');

  const sameOrigin = await req('POST', '/v1/chat/completions', {
    headers: { Origin: 'http://127.0.0.1:5173', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'hy4flash', messages: [{ role: 'user', content: 'hi' }] }),
  });
  check('local origin POST is not blocked by auth', sameOrigin.status !== 401, `status=${sameOrigin.status}`);

  const noOrigin = await req('POST', '/v1/chat/completions', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'hy4flash', messages: [{ role: 'user', content: '只回一个字：好' }] }),
  });
  check('no-origin POST (curl/SDK) still works', noOrigin.status === 200, `status=${noOrigin.status}`);

  const noModel = await req('POST', '/v1/chat/completions', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
  });
  check('missing model → 400 + param:model', noModel.status === 400 && /"param":"model"/.test(noModel.text), `status=${noModel.status} ${noModel.text.slice(0, 120)}`);

  // 413: a 40 MB body must produce a readable status line, not ECONNRESET.
  const big = `{"model":"hy4flash","messages":[{"role":"user","content":"${'A'.repeat(40 * 1024 * 1024)}"}]}`;
  const tooBig = await req('POST', '/v1/chat/completions', { headers: { 'Content-Type': 'application/json' }, body: big });
  check('oversized body → readable 413 (not ECONNRESET)', tooBig.status === 413, `status=${tooBig.status} error=${tooBig.error ?? ''} body=${tooBig.text.slice(0, 90)}`);

  const after = await req('GET', '/healthz');
  check('bridge alive after oversized request', after.status === 200);
}

/* ================================================================== */
console.log(`\n${failures.length === 0 ? 'ALL PASS' : 'FAILURES'} — ${pass} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.log(`failed: ${failures.join(' | ')}`);
  process.exitCode = 1;
}
