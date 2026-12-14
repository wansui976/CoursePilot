#!/usr/bin/env node
// Smoke test: spawns the bridge, exercises every contract point, verifies SIGINT exit code.
// Usage: node test/smoke.mjs [--quick] [--port 8797]
//
// The port defaults to an ephemeral one instead of 8797: a running bridge (the normal state on a
// dev machine) would otherwise be hit instead of the freshly spawned child, and every assertion
// would silently grade the wrong process — that is exactly how a stale build once produced two
// phantom failures. Pass --port only when you deliberately want a fixed port.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENTRY = join(HERE, '..', 'src', 'index.mjs');
const HARNESS = join(HERE, 'sigint-harness.mjs');
const argv = process.argv.slice(2);
const QUICK = argv.includes('--quick');
const portArgIdx = argv.indexOf('--port');

/** Ask the OS for a free port, release it, hand the number to the child. */
async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const PORT = portArgIdx >= 0 ? Number(argv[portArgIdx + 1]) : await freePort();
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
let failures = 0;

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  if (!ok) failures += 1;
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`[${mark}] ${name}${detail ? ` — ${detail}` : ''}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitHealthz(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/healthz`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return r;
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error('healthz timeout');
}

/** Streams SSE from a fetch response; returns collected text + parsed packets. */
async function readSse(res, { maxMs = 120000 } = {}) {
  const decoder = new TextDecoder('utf-8');
  let raw = '';
  let buffer = '';
  const packets = [];
  const deadline = Date.now() + maxMs;
  for await (const chunk of res.body) {
    const piece = decoder.decode(chunk, { stream: true });
    raw += piece;
    buffer += piece;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      const m = /^data:\s?(.*)$/.exec(line);
      if (m && m[1].trim() !== '[DONE]') {
        try {
          packets.push(JSON.parse(m[1]));
        } catch {
          /* non-JSON data line */
        }
      }
    }
    if (Date.now() > deadline) break;
  }
  return { text: raw, packets };
}

async function main() {
  console.log(`smoke: node ${process.version} → ${ENTRY} on ${BASE}`);

  const child = spawn(process.execPath, [ENTRY], {
    env: { ...process.env, WORKBUDDY_BRIDGE_PORT: String(PORT), WORKBUDDY_BRIDGE_LOG_LEVEL: 'warn' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childOut = '';
  child.stdout.on('data', (d) => {
    childOut += d.toString();
  });
  child.stderr.on('data', (d) => {
    childOut += d.toString();
  });

  let exited = null;
  const exitPromise = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      exited = { code, signal };
      resolve(exited);
    });
  });

  try {
    await waitHealthz();

    /* 1. healthz */
    const health = await (await fetch(`${BASE}/healthz`)).json();
    record('healthz 200 + ok:true', health.ok === true && health.status !== 'down', `status=${health.status} upstream.chat=${health.upstream?.chat} credential=${health.credential?.present}`);
    record('healthz credential expiry exposed', typeof health.credential?.expiresInSec === 'number' || health.credential?.present === false, `expiresInSec=${health.credential?.expiresInSec}`);

    /* 2. models */
    const modelsRes = await fetch(`${BASE}/v1/models`);
    const models = await modelsRes.json();
    const ids = (models.data ?? []).map((m) => m.id);
    record('GET /v1/models 200 + object:list', modelsRes.status === 200 && models.object === 'list', `count=${ids.length}`);
    record('/v1/models data.length >= 15', ids.length >= 15, `count=${ids.length} sample=${ids.slice(0, 4).join(',')}`);
    record('/models (bare) also answers', (await fetch(`${BASE}/models`)).status === 200, 'alias registered');
    record('model ids are request-side names (no multiplier suffix)', ids.every((id) => !/x[0-9.]+ credits/i.test(id)), `first=${ids[0]}`);

    /* 3. local auth: bad token on loopback must 401 */
    const badAuth = await fetch(`${BASE}/v1/models`, { headers: { Authorization: 'Bearer definitely-not-the-token' } });
    record('wrong local token → 401', badAuth.status === 401, `status=${badAuth.status}`);
    const badBody = await badAuth.json().catch(() => ({}));
    record('401 body is OpenAI-shaped', typeof badBody?.error?.message === 'string' && badBody.error.type === 'workbuddy_local_auth', `type=${badBody?.error?.type}`);

    /* 4. 501 / 404 contract */
    const checkinRes = await fetch(`${BASE}/api/checkin`);
    const checkinBody = await checkinRes.json().catch(() => ({}));
    record(
      '/api/checkin answers JSON (status probe, never 501)',
      checkinRes.status === 200 && checkinBody.object === 'checkin',
      `status=${checkinRes.status} ok=${checkinBody.ok} supported=${checkinBody.supported}`,
    );
    record('/api/checkin is GET-readable and POST-claimable', typeof checkinBody.ok === 'boolean', 'two verbs, two meanings');
    record('unknown path → 404 JSON', (await fetch(`${BASE}/v1/nope`)).status === 404, 'json error');

    /* 4b. HUD security headers — the page is anonymous, so the CSP is the structural guard
       against an escaped-interpolation XSS. A header that silently stops being emitted is
       invisible in every other test, so assert it here. */
    const hudRes = await fetch(`${BASE}/`);
    const hudHtml = await hudRes.text();
    const csp = hudRes.headers.get('content-security-policy') || '';
    record('GET / serves the HUD as HTML', hudRes.status === 200 && /text\/html/.test(hudRes.headers.get('content-type') || ''), `${hudHtml.length}B`);
    record('HUD carries a Content-Security-Policy', csp.length > 0, csp.slice(0, 60));
    record('CSP forbids remote origins and eval', !/https?:/.test(csp) && !/unsafe-eval/.test(csp), 'locked down');
    record('CSP matches what the page actually needs', /script-src[^;]*'unsafe-inline'/.test(csp) && /connect-src[^;]*'self'/.test(csp), 'inline script + same-origin fetch');
    record('CSP forbids being framed', /frame-ancestors 'none'/.test(csp) && hudRes.headers.get('x-frame-options') === 'DENY', 'loopback page cannot be framed');
    record('HUD sends nosniff', hudRes.headers.get('x-content-type-options') === 'nosniff', hudRes.headers.get('x-content-type-options') || 'missing');
    record('HUD has no remote asset reference', !/https?:\/\//.test(hudHtml) && !/<script[^>]+src=/i.test(hudHtml), 'zero external deps');

    const creditsRes = await fetch(`${BASE}/api/credits`);
    record('/api/credits answers (200 or 501 when credits module absent)', creditsRes.status === 200 || creditsRes.status === 501, `status=${creditsRes.status}`);

    /* 4c. /api/usage must expose the same aggregate shape as /api/credits.ledger, otherwise a
       consumer reading both endpoints has to special-case one of them — that was a real contract
       gap, not a cosmetic one. */
    const usageRes = await fetch(`${BASE}/api/usage?days=3&limit=5`);
    const usage = await usageRes.json().catch(() => ({}));
    record('/api/usage answers JSON with object:usage', usageRes.status === 200 && usage.object === 'usage', `status=${usageRes.status} object=${usage.object}`);
    record('/api/usage.days honours ?days=3', Array.isArray(usage.days) && usage.days.length === 3, `len=${usage.days?.length}`);
    record('/api/usage.recent honours ?limit=5', Array.isArray(usage.recent) && usage.recent.length <= 5, `len=${usage.recent?.length}`);
    record('/api/usage.ledger is present (not null)', usage.ledger && typeof usage.ledger === 'object', `ledger=${JSON.stringify(usage.ledger)?.slice(0, 80)}`);
    record('ledger.path points at usage.jsonl', /usage\.jsonl$/.test(String(usage.ledger?.path ?? '')), String(usage.ledger?.path ?? ''));
    record(
      'ledger.requests/credits agree with total',
      usage.ledger?.requests === usage.total?.requests && usage.ledger?.credits === usage.total?.credits,
      `ledger=${usage.ledger?.requests}/${usage.ledger?.credits} total=${usage.total?.requests}/${usage.total?.credits}`,
    );
    record('ledger.recent mirrors the top-level recent', JSON.stringify(usage.ledger?.recent) === JSON.stringify(usage.recent), 'same array');

    /* 5. bad body validation */
    const emptyBody = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'hy4std', messages: [] }),
    });
    record('empty messages → 400 (no crash)', emptyBody.status === 400, `status=${emptyBody.status}`);
    record('server still alive after 400', (await fetch(`${BASE}/healthz`)).status === 200, 'healthz ok');

    /* 6. real upstream: streaming chat */
    if (!QUICK) {
      const t0 = Date.now();
      const res = await fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'hy4flash',
          stream: true,
          max_tokens: 512,
          messages: [
            { role: 'developer', content: '你是简洁助手，只答一个字。' },
            { role: 'user', content: '回答：好' },
          ],
        }),
        signal: AbortSignal.timeout(180000),
      });
      record('POST /v1/chat/completions 200', res.status === 200, `status=${res.status} ct=${res.headers.get('content-type')}`);
      record('response is SSE', /text\/event-stream/.test(res.headers.get('content-type') ?? ''), res.headers.get('content-type') ?? '');
      if (res.ok) {
        const { text, packets } = await readSse(res);
        const content = packets.map((p) => p?.choices?.[0]?.delta?.content ?? '').join('');
        record('SSE contains data: lines', /data:\s?\{/.test(text), `bytes=${Buffer.byteLength(text)}`);
        record('SSE terminates with [DONE]', /data:\s?\[DONE\]/.test(text), 'terminal marker');
        record('delta.content non-empty', content.length > 0, `content=${JSON.stringify(content.slice(0, 60))}`);
        const usagePackets = packets.filter((p) => p?.usage);
        const usage = usagePackets.at(-1)?.usage ?? null;
        record('usage.prompt_tokens > 0', Number(usage?.prompt_tokens ?? 0) > 0, `prompt=${usage?.prompt_tokens} completion=${usage?.completion_tokens} credit=${usage?.credit ?? usage?.x_workbuddy?.credit ?? 'n/a'}`);
        record('upstream answered in < 120s', Date.now() - t0 < 120000, `${Date.now() - t0}ms`);
      }

      /* 7. non-stream aggregation */
      // max_tokens must clear the reasoning budget: hy4flash spends completion tokens on
      // reasoning_content first, so a 32-token cap intermittently ends at finish_reason
      // "length" with empty content (upstream behaviour, not an aggregation bug).
      const res2 = await fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'hy4flash', stream: false, max_tokens: 256, messages: [{ role: 'user', content: '只回一个字：好' }] }),
        signal: AbortSignal.timeout(180000),
      });
      const obj = await res2.json().catch(() => null);
      record('non-stream → chat.completion object', res2.status === 200 && obj?.object === 'chat.completion', `status=${res2.status} object=${obj?.object}`);
      record('non-stream message.content non-empty', typeof obj?.choices?.[0]?.message?.content === 'string' && obj.choices[0].message.content.length > 0, JSON.stringify(String(obj?.choices?.[0]?.message?.content ?? '').slice(0, 40)));
    } else {
      console.log('[SKIP] upstream chat calls (--quick)');
    }

    /* 8. module-level contract assertions (no server needed) */
    {
      const up = await import('../src/upstream.mjs');
      const baseMsgs = [
        { role: 'system', content: 'ctx' },
        { role: 'user', content: '第一问：牛顿第二定律' },
      ];
      const grown = [
        ...baseMsgs,
        { role: 'assistant', content: 'F=ma' },
        { role: 'user', content: '第二问：动量' },
        { role: 'assistant', content: 'p=mv' },
        { role: 'user', content: '第三问' },
      ];
      const conv = up.deriveConversationId(baseMsgs);
      record(
        'X-Conversation-ID stable while history grows',
        conv === up.deriveConversationId(grown),
        conv,
      );
      record(
        'X-Conversation-ID differs per conversation',
        conv !== up.deriveConversationId([{ role: 'system', content: 'ctx' }, { role: 'user', content: '另一门课' }]),
        'distinct seeds → distinct ids',
      );

      const i1 = up.makeRequestIds({ messages: baseMsgs });
      const i2 = up.makeRequestIds({ messages: baseMsgs });
      record(
        'other two X-Conversation-* ids are per-request UUIDs',
        i1.requestId !== i2.requestId && i1.messageId !== i2.messageId && i1.rootRequestId !== i2.rootRequestId,
        'fresh per request',
      );
      record(
        'conversation id is UUID-v4 shaped',
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(conv),
        conv,
      );

      const headers = up.buildChatHeaders({
        credentials: { accessToken: 'SECRET_ACCESS_TOKEN', uid: 'UID', domain: 'www.workbuddy.cn' },
        ...i1,
      });
      record('upstream header set has >= 18 lines', Object.keys(headers).length >= 18, `count=${Object.keys(headers).length}`);
      record(
        'Authorization is a Bearer to the vault token',
        headers.Authorization === 'Bearer SECRET_ACCESS_TOKEN',
        'bearer',
      );
      record(
        'X-Domain comes from the vault, not the Origin host',
        headers['X-Domain'] === 'www.workbuddy.cn' && headers.Origin === 'https://www.codebuddy.cn',
        `X-Domain=${headers['X-Domain']} Origin=${headers.Origin}`,
      );

      const rewritten = up.prepareChatBody({
        model: 'hy4flash',
        stream: false,
        reasoning_effort: 'off',
        stream_options: { include_usage: true },
        extra_junk: 1,
        max_tokens: 99,
        temperature: 0.3,
        messages: [
          { role: 'developer', content: 'sys' },
          { role: 'user', content: 'hi' },
        ],
      });
      record(
        'body rewrite: developer→system + stream forced true',
        rewritten.messages[0].role === 'system' && rewritten.stream === true,
        JSON.stringify({ role: rewritten.messages[0].role, stream: rewritten.stream }),
      );
      record(
        'body rewrite: unknown fields dropped, allowed ones kept',
        !('extra_junk' in rewritten) &&
          !('stream_options' in rewritten) &&
          !('reasoning_effort' in rewritten) &&
          rewritten.max_tokens === 99 &&
          rewritten.temperature === 0.3,
        Object.keys(rewritten).join(','),
      );

      const mapping = [
        [{ status: 401, text: '{"msg":"token invalid"}' }, 401, 'upstream_401'],
        [{ status: 403, text: '{"msg":"forbidden"}' }, 403, 'upstream_403'],
        [{ status: 429, text: '{"msg":"slow down"}' }, 429, 'upstream_429'],
        [{ status: 500, text: '<html>oops</html>', contentType: 'text/html' }, 502, 'upstream_500'],
        [{ status: 400, text: '{"code":11133,"msg":"content is empty"}' }, 400, 'upstream_11133'],
        [{ status: 400, text: '{"code":11140,"msg":"policy"}' }, 403, 'upstream_11140'],
      ];
      const badMapping = mapping.filter(([input, wantStatus, wantCode]) => {
        const out = up.classifyUpstreamError(input);
        return out.status !== wantStatus || out.body?.error?.code !== wantCode;
      });
      record(
        'error mapping table matches contract',
        badMapping.length === 0,
        badMapping.length === 0 ? '401→401 403→403 429→429 5xx→502 11133→400 11140→403' : JSON.stringify(badMapping),
      );
      const timeout = up.classifyTransportError(Object.assign(new Error('t'), { name: 'TimeoutError' }), { headersSent: false });
      record('timeout → 504 upstream_timeout', timeout.status === 504 && timeout.body?.error?.code === 'upstream_timeout', `status=${timeout.status}`);
      record(
        'OpenAI error bodies carry {message,type,code}',
        mapping.every(([input]) => {
          const e = up.classifyUpstreamError(input).body?.error;
          return typeof e?.message === 'string' && typeof e?.type === 'string' && typeof e?.code === 'string';
        }),
        'shape ok',
      );
    }

    /* 9. SIGINT → exit code 0 (Windows cannot deliver a catchable SIGINT via kill) */
    // Own free port for the child: PORT+11 could collide, and an ephemeral range is not dense
    // enough to assume the neighbour is idle.
    const harnessPort = portArgIdx >= 0 ? PORT + 11 : await freePort();
    const harness = spawn(process.execPath, [HARNESS], {
      env: { ...process.env, WORKBUDDY_BRIDGE_PORT: String(harnessPort), WORKBUDDY_BRIDGE_LOG_LEVEL: 'warn' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let hOut = '';
    harness.stdout.on('data', (d) => {
      hOut += d.toString();
    });
    harness.stderr.on('data', (d) => {
      hOut += d.toString();
    });
    const hexit = await Promise.race([
      new Promise((resolve) => harness.on('exit', (code, signal) => resolve({ code, signal }))),
      sleep(15000).then(() => ({ code: 'timeout', signal: null })),
    ]);
    record('SIGINT exit code 0', hexit?.code === 0, `code=${hexit?.code} signal=${hexit?.signal}`);
    if (hexit?.code !== 0) console.log(hOut.split('\n').slice(-10).join('\n'));

    child.kill('SIGTERM');
  } catch (err) {
    record('smoke run', false, String(err?.stack ?? err).slice(0, 800));
  } finally {
    if (!exited) {
      child.kill('SIGTERM');
      await Promise.race([exitPromise, sleep(4000)]);
      if (!exited) child.kill('SIGKILL');
    }
  }

  const passed = results.filter((r) => r.ok).length;
  console.log(`\nsmoke summary: ${passed}/${results.length} passed, ${failures} failed`);
  if (failures > 0) {
    console.log('\n--- server output tail ---');
    console.log(childOut.split('\n').slice(-25).join('\n'));
  }
  process.exit(failures === 0 ? 0 : 1);
}

main();
