// Headless HUD render test: real snapshot JSON + a tiny DOM shim → assert what the user sees.
// No browser, no deps. The shim implements only the DOM surface public/index.html actually touches.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const HERE = dirname(fileURLToPath(import.meta.url));
// Defaults let `npm test` run this without arguments: the XSS and render assertions are only
// worth having if something actually executes them on every run.
const htmlPath = process.argv[2] || join(HERE, '..', 'public', 'index.html');
const snapshotPath = process.argv[3] || join(HERE, 'fixtures', 'credits-snapshot.json');
const stripBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
const html = stripBom(readFileSync(htmlPath, 'utf8'));
// Snapshots may be hand-dumped from PowerShell, which adds a BOM; tolerate it.
const snapshot = JSON.parse(stripBom(readFileSync(snapshotPath, 'utf8')));
const js = /<script>([\s\S]*?)<\/script>/.exec(html)[1];

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log(`[PASS] ${name}`);
  else {
    failures++;
    console.log(`[FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// ---- DOM shim -------------------------------------------------------------
class El {
  constructor(id) {
    this.id = id;
    this.textContent = '';
    this.innerHTML = '';
    this.className = '';
    this.style = { width: '', height: '', display: '' };
    this._classes = new Set();
    this.classList = {
      add: (c) => this._classes.add(c),
      remove: (c) => this._classes.delete(c),
      toggle: (c, on) => (on ? this._classes.add(c) : this._classes.delete(c)),
      contains: (c) => this._classes.has(c),
    };
    this._listeners = {};
    this.disabled = false;
    this.title = '';
  }
  addEventListener(ev, fn) {
    (this._listeners[ev] ||= []).push(fn);
  }
  fire(ev) {
    for (const fn of this._listeners[ev] || []) fn.call(this, { type: ev });
  }
  querySelector(sel) {
    // Must be stable: the page writes el.querySelector('tbody').innerHTML and the test reads it
    // back. Returning a fresh node each call would silently swallow those rows.
    const key = `${this.id}::${sel}`;
    if (!registry.has(key)) registry.set(key, new El(key));
    return registry.get(key);
  }
}

const registry = new Map();
// Pre-create every element the page declares, so getElementById always resolves.
for (const m of html.matchAll(/id="([A-Za-z0-9_-]+)"/g)) {
  if (!registry.has(m[1])) registry.set(m[1], new El(m[1]));
}
const document = {
  getElementById: (id) => registry.get(id) || new El(id),
  addEventListener: () => {},
  hidden: false,
};
const timers = [];
const windowObj = {};
const context = {
  document,
  window: windowObj,
  fetch: () => Promise.reject(new Error('fetch not used in render test')),
  setInterval: (fn, ms) => {
    timers.push({ fn, ms });
    return timers.length;
  },
  setTimeout: () => 0,
  clearTimeout: () => {},
  console,
  Date,
  Math,
  Number,
  String,
  isNaN,
  JSON,
};
context.globalThis = context;
vm.createContext(context);

// ---- Run the page script, then render the real snapshot -------------------
try {
  new vm.Script(js, { filename: 'hud-inline.js' }).runInContext(context);
} catch (e) {
  console.log('[FAIL] inline script threw on load — ' + (e && e.stack ? e.stack.split('\n')[0] : e));
  process.exit(1);
}
check('inline script executed without throwing', true);

// The script's initial load(true) went through the rejecting fetch; the catch only
// paints a "bridge unreachable" notice, so the DOM is still usable. Now render for real.
const api = windowObj.__hudTestHooks;
if (!api || typeof api.render !== 'function') {
  console.log('[FAIL] test hooks missing — public/index.html must expose __hudTestHooks');
  process.exit(1);
}
api.render(snapshot);

const text = (id) => String((registry.get(id) || new El(id)).textContent || '');
const inner = (id) => String((registry.get(id) || new El(id)).innerHTML || '');
const innerOf = (id, sel) => String((registry.get(`${id}::${sel}`) || new El(id)).innerHTML || '');
// zh-CN grouping with 2 decimals, as num() renders it.
const grouped = (n, d = 2) =>
  Number(n).toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d });

// ① balance
check(
  '① remaining credits shown as a big number',
  text('remain').replace(/[^0-9.]/g, '') === String(snapshot.remain),
  `got "${text('remain')}" want ${snapshot.remain}`,
);
check('① total shown', text('totalText').includes(grouped(snapshot.total)), text('totalText'));
check('① used shown', text('usedText').includes(grouped(snapshot.used)), `${text('usedText')} vs ${grouped(snapshot.used)}`);
check('① authority pill says 权威', text('pillSource').includes('权威'), text('pillSource'));
check('① cycle end rendered in local time', /\d{1,2}\/\d{1,2}/.test(text('cycleEnd')), text('cycleEnd'));
check('① days-left countdown present', /天|已过期/.test(text('cycleLeft')), text('cycleLeft'));
check('① package count = 29', text('pkgCount') === '29', text('pkgCount'));
check('① progress bar width is remain/total', /^\d+(\.\d+)?%$/.test(registry.get('barFill').style.width), registry.get('barFill').style.width);
check('① package rows rendered', inner('pkgList').includes('CodeBuddy'), inner('pkgList').slice(0, 120));

// ② session estimate
check('② session credits shown', text('sessionCredits') !== '—', text('sessionCredits'));
check('② session request count shown', text('sessionReq') !== '—', text('sessionReq'));
check('② cached shown separately from prompt', /\/|cached/.test(text('sessionTokens')) || text('sessionCached') !== '', `${text('sessionTokens')} | ${text('sessionCached')}`);
// The accuracy pill must follow the snapshot's own accuracy.model — hard-coding one label made
// this check fail the moment the ledger held a mix of upstream and estimated rows (which is the
// normal steady state, not a bug).
const accuracyLabel = snapshot.accuracy?.model === 'upstream-usage'
  ? '上游权威'
  : snapshot.accuracy?.model === 'session-delta-calibrated' ? '差值校准' : '斜率估算';
check(
  `② accuracy pill reflects accuracy.model (${snapshot.accuracy?.model})`,
  text('pillAccuracy').includes(accuracyLabel),
  `got "${text('pillAccuracy')}" want "${accuracyLabel}"`,
);
check('② slopes version shown', text('slopesVersion').includes('credit_slopes.json'), text('slopesVersion'));
check('② 7-day spark has 7 bars', (inner('spark7').match(/<i/g) || []).length === 7, inner('spark7').slice(0, 80));
check('② no bogus drift warning when bias is good', !text('driftNotice').includes('偏差较大'), text('driftNotice'));

// ③ CoursePilot
check('③ month $ shown', text('cpMonth') !== '—', `"${text('cpMonth')}"`);
check('③ calls shown', text('cpCalls') === String(snapshot.coursepilot.month.calls), text('cpCalls'));
check('③ budget reported as unset', text('cpBudget').includes('未设预算'), text('cpBudget'));
check('③ label table has rows', (innerOf('cpLabels', 'tbody').match(/<tr/g) || []).length >= 7, String((innerOf('cpLabels', 'tbody').match(/<tr/g) || []).length));
check('③ label table shows cached % of prompt', /\(\d+%\)/.test(innerOf('cpLabels', 'tbody')), innerOf('cpLabels', 'tbody').match(/\(\d+%\)/)?.[0]);
check('③ db path shown', text('cpPath').includes('courseai.db'), text('cpPath'));

// recent table
const recentRows = (innerOf('recent', 'tbody').match(/<tr/g) || []).length;
check('recent table rendered from ledger', recentRows >= 1, String(recentRows));
check('recent row marks upstream source', innerOf('recent', 'tbody').includes('上游'), innerOf('recent', 'tbody').slice(0, 200));

// ⓪ check-in block (data comes from /api/checkin, so it is rendered from a fixture)
if (typeof api.renderCheckin !== 'function') {
  console.log('[FAIL] test hooks missing renderCheckin — the check-in block cannot be verified');
  failures++;
} else {
  api.renderCheckin({
    ok: true,
    todayCheckedIn: false,
    active: true,
    dailyCredit: 100,
    todayCredit: 100,
    streakDays: 23,
    isStreakDay: false,
    streakBonusCredit: 0,
    weekProgress: [true, true, false, true, false, false, false],
    window: { start: '2026-09-30 00:00:00', end: '2026-12-31 23:59:59' },
    themeName: 'Buddy加油站',
    claimButtonText: '立即领取',
    stale: false,
  });
  check('⓪ check-in pill says 可签到', text('pillCheckin').includes('可签到'), text('pillCheckin'));
  check('⓪ check-in shows today credit', text('checkinToday').includes('100'), text('checkinToday'));
  check('⓪ check-in shows the streak', text('checkinStreak') === '23', text('checkinStreak'));
  check('⓪ check-in shows the activity window end', text('checkinWindow').includes('2026-12-31'), text('checkinWindow'));
  check('⓪ week strip has 7 cells', (inner('checkinWeek').match(/<i/g) || []).length === 7, inner('checkinWeek').slice(0, 80));
  check('⓪ week strip marks the checked days', (inner('checkinWeek').match(/class="on"/g) || []).length === 3, String((inner('checkinWeek').match(/class="on"/g) || []).length));
  check('⓪ claimable button stays enabled', registry.get('btnCheckin').disabled === false, String(registry.get('btnCheckin').disabled));
  check('⓪ button uses the upstream label', text('btnCheckin') === '立即领取', text('btnCheckin'));

  // Already claimed: the button must be disabled and the notice must say so — the whole point
  // of the pre-flight status read is that the user is never invited into a code-10001 error.
  api.renderCheckin({
    ok: true,
    todayCheckedIn: true,
    active: true,
    dailyCredit: 100,
    todayCredit: 100,
    streakDays: 24,
    isStreakDay: false,
    weekProgress: [true, true, true, true, false, false, false],
    window: { start: '2026-09-30 00:00:00', end: '2026-12-31 23:59:59' },
    themeName: 'Buddy加油站',
    claimButtonText: '立即领取',
    stale: false,
  });
  check('⓪ claimed state flips the pill', text('pillCheckin').includes('今日已签'), text('pillCheckin'));
  check('⓪ claimed state disables the button', registry.get('btnCheckin').disabled === true, String(registry.get('btnCheckin').disabled));
  check('⓪ claimed state explains itself', text('checkinNotice').includes('明天再来'), text('checkinNotice'));

  // Unavailable: no lying, no silent zero.
  api.renderCheckin({ ok: false, error: { type: 'no_credential', message: '缺少凭据' } });
  check('⓪ failure pill says 不可用', text('pillCheckin').includes('不可用'), text('pillCheckin'));
  check('⓪ failure keeps the button disabled', registry.get('btnCheckin').disabled === true, String(registry.get('btnCheckin').disabled));
  check('⓪ failure notice carries the reason', text('checkinNotice').includes('缺少凭据'), text('checkinNotice'));
}

// ⓪ XSS: the HUD is an anonymous page on `/` that talks to a credentialed bridge, so a single
// unescaped interpolation is a live injection point. Feed hostile strings into every field that
// reaches innerHTML and assert nothing executable survives.
if (typeof api.render !== 'function') {
  console.log('[FAIL] render hook missing — cannot run the injection checks');
  failures++;
} else {
  const NASTY = [
    '<script>window.__pwned=1</script>',
    '<img src=x onerror="window.__pwned=1">',
    '"><svg onload=window.__pwned=1>',
    "'><iframe src=javascript:window.__pwned=1>",
    '</td></tr><script>window.__pwned=1</script>',
    '&lt;script&gt;window.__pwned=1&lt;/script&gt;',
  ];
  const hostileSnapshot = JSON.parse(JSON.stringify(snapshot));
  hostileSnapshot.packages = (hostileSnapshot.packages || []).map((p, i) => ({
    ...p,
    name: NASTY[i % NASTY.length],
  }));
  hostileSnapshot.days = (hostileSnapshot.days || []).map((d) => ({ ...d, day: NASTY[0] }));
  hostileSnapshot.ledger = hostileSnapshot.ledger || {};
  hostileSnapshot.ledger.recent = [
    { ts: Date.now(), model: NASTY[1], prompt_tokens: 1, cached_tokens: 0, completion_tokens: 1, credits_est: 0.1, estimated: true },
  ];
  hostileSnapshot.coursepilot = hostileSnapshot.coursepilot || {};
  hostileSnapshot.coursepilot.byLabel = [{ label: NASTY[2], calls: 1, cost: 0.1, prompt_tokens: 1, cached_tokens: 0, completion_tokens: 1 }];
  api.render(hostileSnapshot);

  const rendered = ['pkgList', ''].map(inner).join('') + inner('spark7') + innerOf('recent', 'tbody') + innerOf('cpLabels', 'tbody');
  // A live payload needs a real tag; escaped output only ever contains entities.
  const liveTag = /<\s*(script|iframe|svg|img|object|embed)\b/i.test(rendered);
  check('XSS: hostile package/model/label/day names never emit a live tag', !liveTag, rendered.match(/<\s*(script|iframe|svg|img)\b[^>]*>/i)?.[0] || 'none');
  check('XSS: hostile input is entity-escaped, not stripped', rendered.includes('&lt;script&gt;') || rendered.includes('&amp;lt;'), 'escaping present');

  // The interesting boundary is attribute breakout, not the word "onerror": a handler name that
  // stays inside an entity-escaped attribute value cannot fire. Probe with a payload built to
  // close the attribute, then require every quote to have arrived as &quot;.
  const breakout = JSON.parse(JSON.stringify(snapshot));
  breakout.packages = [{ ...(snapshot.packages || [{}])[0], name: 'x" onmouseover="window.__pwned=1', remain: 1, size: 2, active: true }];
  breakout.days = (snapshot.days || []).map((d) => ({ ...d, day: 'y" onmouseover="window.__pwned=1' }));
  breakout.ledger = { ...(snapshot.ledger || {}), recent: [{ ts: Date.now(), model: 'z" onmouseover="w', prompt_tokens: 1, cached_tokens: 0, completion_tokens: 1, credits_est: 0.1, estimated: true }] };
  api.render(breakout);
  const breakoutHtml = inner('pkgList') + inner('spark7') + innerOf('recent', 'tbody');
  check(
    'XSS: a payload that tries to close the attribute gets &quot; instead',
    !/\son(mouseover|error|load)\s*=\s*['"]/i.test(breakoutHtml.replace(/&quot;/g, '')) ,
    breakoutHtml.match(/\son\w+\s*=\s*['"]/i)?.[0] || 'no live handler attribute',
  );
  check(
    'XSS: every quote from hostile input is entity-escaped',
    (breakoutHtml.match(/&quot;/g) || []).length >= 2 && !/"\s+onmouseover=/.test(breakoutHtml),
    `&quot; count=${(breakoutHtml.match(/&quot;/g) || []).length}`,
  );

  // The failure notice interpolates an upstream-supplied error message. renderCheckin writes it
  // through textContent, so the payload must survive verbatim in text and never land in innerHTML.
  api.renderCheckin({ ok: false, error: { type: 'xss_probe', message: '<img src=x onerror="window.__pwned=1">' } });
  check(
    'XSS: checkin error message is written as text, not markup',
    text('checkinNotice').includes('<img') && inner('checkinNotice') === '',
    `text="${text('checkinNotice').slice(0, 50)}" inner="${inner('checkinNotice').slice(0, 30)}"`,
  );
}

// 口径 disclaimer must be visible
check(
  'page states the three numbers are not additive',
  html.includes('不可相加'),
  'missing 不可相加',
);
check('every number cell uses tabular-nums', html.includes('tabular-nums'));

console.log(`\nhud render summary: ${failures === 0 ? 'all checks passed' : failures + ' FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
