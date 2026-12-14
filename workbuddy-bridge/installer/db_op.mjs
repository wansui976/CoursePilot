#!/usr/bin/env node
/**
 * installer/db_op.mjs —— courseai.db 底层操作层（只用 node:sqlite，零外部依赖）。
 *
 * 取代旧的 db_op.py：注入器不再需要 python。子命令、参数和 stdout 那一行 JSON 的形状
 * 与 python 版保持一致，install.mjs / uninstall.mjs 通过 runDbOp() 在进程内调用。
 *
 * 安全契约（与 python 版一致）：
 *   * 只碰 3 个 key：llm_profiles / llm_task_routing / llm_key_<profileId>；
 *     其余 key 一个字节都不动，不 INSERT OR REPLACE 整表，不重排数组顺序。
 *   * 任何写入前：整库在线备份 <db>.wb-backup-<yyyymmdd-HHMMSS>（sqlite backup API）
 *     + 把原值另存 original-<hash>.json（只在首次创建，之后每次追加 runs/<ts>.json）。
 *   * 已有 key 走 UPDATE，只有库里原本没有的 key 才 INSERT。
 *   * dry-run 全程只读连接，不改 mtime、不建 -wal/-shm。
 *
 * 单独运行（stdout 只输出一行 JSON）：
 *   node installer/db_op.mjs --db <courseai.db> [--state-dir <dir>]
 *        <inspect|install|restore|restore-file|verify> [...]
 */

import { DatabaseSync, backup } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const KEY_PROFILES = 'llm_profiles';
const KEY_ROUTING = 'llm_task_routing';
const KEY_KEY_PREFIX = 'llm_key_';

const TASK_SLOTS = ['notes', 'chapters', 'summary', 'quiz', 'mindmap',
  'rag', 'correction', 'digest', 'assistant'];

const DEFAULT_PROFILE_ID = 'workbuddy';
const DEFAULT_PROFILE_NAME = 'WorkBuddy 积分';
const DEFAULT_PORT = 8797;
const DEFAULT_MODEL = 'deepseek-v4-flash';
const DEFAULT_TOKEN = 'auto'; // auto = 有 localToken 就写它，否则留空走桥的匿名 loopback
const ROUTING_MODES = ['all', 'assistant', 'none'];
const BACKUP_TAG = '.wb-backup-';
const APP_IMAGES = ['course-ai.exe', 'coursepilot.exe'];

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATE_DIR = join(HERE, '.state');

/* ------------------------------------------------------------------ 失败 */

/** 可预期的失败：调用方拿到 {ok:false, ...} 的 payload 和退出码，而不是异常栈。 */
class OpError extends Error {
  constructor(payload, exitCode = 1) {
    super(payload?.error ?? 'operation failed');
    this.payload = payload;
    this.exitCode = exitCode;
  }
}

const fail = (payload, exitCode = 1) => {
  throw new OpError(payload, exitCode);
};

/* ------------------------------------------------------------------ 基础 */

const p2 = (n) => String(n).padStart(2, '0');

function stampNow() {
  const d = new Date();
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`
    + `-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
}

/** 本地时区的 ISO 时间，形如 2026-12-13T21:03:16+0800（等价 python 的 %Y-%m-%dT%H:%M:%S%z）。 */
function isoLocal(d) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
    + `T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`
    + `${sign}${p2(Math.floor(abs / 60))}${p2(abs % 60)}`;
}

function sidecarsOf(db) {
  return { '-wal': existsSync(`${db}-wal`), '-shm': existsSync(`${db}-shm`) };
}

/** 仅当 -wal 存在且非空时为 true：此时库里有尚未 checkpoint 的页，不能用 immutable 读。 */
function hasNonEmptyWal(db) {
  try {
    return statSync(`${db}-wal`).size > 0;
  } catch {
    return false;
  }
}

function fileUri(db, query) {
  const p = db.replace(/\\/g, '/').replace(/\?/g, '%3f').replace(/#/g, '%23');
  return `file:${p}${query}`;
}

/**
 * 只读连接。没有非空 WAL 时加 immutable=1：sqlite 完全不建 -wal/-shm、不取锁，
 * dry-run 对库零痕迹（实测：普通 readOnly 打开 WAL 库会留下 0 字节 -wal 和 32KB -shm）。
 */
function openReadonly(db) {
  if (!hasNonEmptyWal(db)) {
    try {
      return new DatabaseSync(fileUri(db, '?mode=ro&immutable=1'), { readOnly: true });
    } catch {
      // 落到下面的普通只读
    }
  }
  return new DatabaseSync(fileUri(db, '?mode=ro'), { readOnly: true });
}

function openRW(db) {
  const con = new DatabaseSync(db, { timeout: 5000 });
  con.exec('PRAGMA busy_timeout=5000');
  return con;
}

function readAll(con) {
  const out = {};
  for (const row of con.prepare('SELECT key, value FROM settings').all()) {
    out[row.key] = row.value ?? '';
  }
  return out;
}

function settingsDdl(con) {
  const row = con.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='settings'").get();
  if (!row) return { exists: false };
  const ddl = row.sql || '';
  return {
    exists: true,
    ddl,
    keyIsPrimary: ddl.includes('key TEXT PRIMARY KEY') || ddl.toUpperCase().includes('PRIMARY KEY'),
  };
}

function quickCheck(con) {
  const row = con.prepare('PRAGMA quick_check').get();
  return row ? String(Object.values(row)[0]) : '';
}

function deepEqual(x, y) {
  if (x === y) return true;
  if (Array.isArray(x) && Array.isArray(y)) {
    return x.length === y.length && x.every((v, i) => deepEqual(v, y[i]));
  }
  if (x && y && typeof x === 'object' && typeof y === 'object'
      && !Array.isArray(x) && !Array.isArray(y)) {
    const a = Object.keys(x);
    const b = Object.keys(y);
    return a.length === b.length
      && a.every((k) => Object.prototype.hasOwnProperty.call(y, k) && deepEqual(x[k], y[k]));
  }
  return false;
}

const pub = (snap) => {
  const out = {};
  for (const [k, v] of Object.entries(snap)) if (k !== '_raw') out[k] = v;
  return out;
};

const pubPlan = (plan) => {
  const out = {};
  for (const [k, v] of Object.entries(plan)) if (!k.endsWith('Json')) out[k] = v;
  out.profilesJsonLength = plan.profilesJson.length;
  out.routingJsonLength = plan.routingJson.length;
  out.profilesJson = plan.profilesJson;
  out.routingJson = plan.routingJson;
  return out;
};

/* ------------------------------------------------------------------ 快照 / 探锁 */

function snapshot(db) {
  const con = openReadonly(db);
  let ddl;
  let st;
  try {
    ddl = settingsDdl(con);
    if (!ddl.exists) return { ok: false, error: 'settings 表不存在' };
    st = readAll(con);
  } finally {
    con.close();
  }

  let profiles = null;
  let profilesError = null;
  try {
    const raw = JSON.parse(st[KEY_PROFILES] || '[]');
    profiles = Array.isArray(raw) ? raw : null;
    if (profiles === null) profilesError = 'llm_profiles 不是 JSON 数组';
  } catch (err) {
    profilesError = String(err.message ?? err);
  }

  let routing = null;
  let routingError = null;
  try {
    const raw = JSON.parse(st[KEY_ROUTING] || '{}');
    routing = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    if (routing === null) routingError = 'llm_task_routing 不是 JSON 对象';
  } catch (err) {
    routingError = String(err.message ?? err);
  }

  const valueLengths = {
    [KEY_PROFILES]: st[KEY_PROFILES]?.length ?? 0,
    [KEY_ROUTING]: st[KEY_ROUTING]?.length ?? 0,
  };

  return {
    ok: true,
    db,
    settingsCount: Object.keys(st).length,
    ddl,
    profiles,
    profilesError,
    routing,
    routingError,
    keys: Object.keys(st).filter((k) => k.startsWith(KEY_KEY_PREFIX)).sort(),
    valueLengths,
    // -wal/-shm 存在 = 库现在（或刚才是）以 WAL 方式被打开，多半是 CoursePilot 还活着
    sidecar: sidecarsOf(db),
    _raw: st,
  };
}

/** 拿一次写事务来判断是否被别的进程占着。探测后清掉自己造出来的空侧车文件。 */
function probeLock(db) {
  const before = sidecarsOf(db);
  try {
    const con = openRW(db);
    try {
      con.exec('BEGIN IMMEDIATE');
      con.exec('ROLLBACK');
      return false;
    } finally {
      con.close();
    }
  } catch {
    // 与 python 版一致：拿不到写事务一律算「被占用」
    return true;
  } finally {
    for (const ext of ['-wal', '-shm']) {
      const p = db + ext;
      if (!before[ext] && existsSync(p)) {
        try {
          rmSync(p); // 这两个是本次探测自己造出来的，不属于用户
        } catch {
          // 被别的进程占着删不掉就算了
        }
      }
    }
  }
}

/* ------------------------------------------------------------------ 备份 / 原始值 */

function stateDirFor(override) {
  const d = override || DEFAULT_STATE_DIR;
  mkdirSync(d, { recursive: true });
  return d;
}

/** 把库路径压成短标签，用于按库隔离清单文件（与 python 版算出来的标签相同）。 */
function dbTag(db) {
  return createHash('sha1').update(resolve(db).toLowerCase()).digest('hex').slice(0, 8);
}

/** 整库在线备份，返回备份文件路径。备份件是单个自包含文件（rollback journal 模式）。 */
async function makeBackup(db) {
  let bak = `${db}${BACKUP_TAG}${stampNow()}`;
  for (let n = 1; existsSync(bak); n++) bak = `${db}${BACKUP_TAG}${stampNow()}-${n}`;
  const src = openReadonly(db);
  try {
    await backup(src, bak);
  } finally {
    src.close();
  }
  // backup() 的目标库继承源库的 WAL 日志模式，之后每次打开都会在旁边生成 -wal/-shm。
  // 备份件应当「拷走一个文件就能用」，所以改回 rollback journal。
  const dst = new DatabaseSync(bak);
  try {
    dst.exec('PRAGMA journal_mode=DELETE');
  } finally {
    dst.close();
  }
  return bak;
}

/** 该库自己的 original 清单候选（优先本次库专属，其次旧版全局 original.json）。 */
function manifestPaths(db, sdir) {
  return [join(sdir, `original-${dbTag(db)}.json`), join(sdir, 'original.json')];
}

/** runs/ 里属于这个库的清单，按时间倒序。 */
function runManifestsFor(db, sdir) {
  const runs = join(sdir, 'runs');
  if (!existsSync(runs)) return [];
  const target = resolve(db).toLowerCase();
  const out = [];
  for (const name of readdirSync(runs).sort().reverse()) {
    const p = join(runs, name);
    try {
      const manDb = JSON.parse(readFileSync(p, 'utf8'))?.db || '';
      if (manDb && resolve(manDb).toLowerCase() === target) out.push(p);
    } catch {
      // 不是 JSON 清单就跳过
    }
  }
  return out;
}

/**
 * original-<hash>.json 只在首次创建（保留真正的「安装前原值」）；
 * 每次安装另外追加 runs/<stamp>.json，供逐次精确回滚。
 * 清单按库隔离：否则在副本上演练一次，真库的安装就会误以为「原值已记录」。
 */
function writeState(db, st, profileId, sdir, extra = {}) {
  const keyName = KEY_KEY_PREFIX + profileId;
  const payload = {
    db,
    profileId,
    capturedAt: isoLocal(new Date()),
    original: {
      [KEY_PROFILES]: st[KEY_PROFILES] ?? null,
      [KEY_ROUTING]: st[KEY_ROUTING] ?? null,
      [keyName]: st[keyName] ?? null, // null = 库里原本没有这一行
    },
    ...extra,
  };

  const origPath = join(sdir, `original-${dbTag(db)}.json`);
  let created = false;
  if (!existsSync(origPath)) {
    writeFileSync(origPath, JSON.stringify(payload, null, 2), 'utf8');
    created = true;
  }

  const runs = join(sdir, 'runs');
  mkdirSync(runs, { recursive: true });
  const runPath = join(runs, `${stampNow()}.json`);
  writeFileSync(runPath, JSON.stringify(payload, null, 2), 'utf8');

  return { originalPath: origPath, originalCreated: created, runPath };
}

/* ------------------------------------------------------------------ 计划 / 写入 */

function buildPlan(st, { profileId, name, baseUrl, model, routingMode, token }) {
  if (!ROUTING_MODES.includes(routingMode)) {
    fail({ ok: false, error: `routing 模式非法：${routingMode}（${ROUTING_MODES}）` });
  }

  let profiles;
  try {
    const raw = JSON.parse(st[KEY_PROFILES] || '[]');
    if (!Array.isArray(raw)) throw new Error('不是数组');
    profiles = raw;
  } catch (err) {
    fail({ ok: false, error: `llm_profiles 无法解析：${err.message}；请先在 CoursePilot 里修好配置` });
  }

  const newProfile = {
    id: profileId,
    name,
    kind: 'openai',
    base_url: baseUrl,
    model,
    key_required: false, // provider 侧不强制，key 空串也能用
  };

  const out = [];
  let replaced = false;
  for (const p of profiles) {
    if (p && typeof p === 'object' && p.id === profileId) {
      out.push({ ...p, ...newProfile }); // 保留用户手工加过的未知字段
      replaced = true;
    } else {
      out.push(p); // 原 profile（含 DeepSeek）原样保留
    }
  }
  if (!replaced) out.push(newProfile);

  let routing;
  try {
    const raw = JSON.parse(st[KEY_ROUTING] || '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('不是对象');
    routing = raw;
  } catch (err) {
    fail({ ok: false, error: `llm_task_routing 无法解析：${err.message}` });
  }

  const newRouting = { ...routing };
  if (routingMode === 'all') {
    for (const slot of TASK_SLOTS) newRouting[slot] = profileId;
  } else if (routingMode === 'assistant') {
    newRouting.assistant = profileId;
  }

  const routingChanged = {};
  for (const s of TASK_SLOTS) {
    if (routing[s] !== newRouting[s]) routingChanged[s] = [routing[s] ?? null, newRouting[s] ?? null];
  }

  return {
    profilesJson: JSON.stringify(out),
    routingJson: JSON.stringify(newRouting),
    keyName: KEY_KEY_PREFIX + profileId,
    token,
    writeKey: Boolean(token), // 空 token = 不改 llm_key_<id>，走桥的匿名 loopback
    profile: newProfile,
    profileAppended: !replaced,
    routingMode,
    routingChanged,
    profileCount: [profiles.length, out.length],
    touchedKeys: [KEY_PROFILES, KEY_ROUTING].concat(token ? [KEY_KEY_PREFIX + profileId] : []),
  };
}

/** 已有 key 走 UPDATE，rowcount==0 才 INSERT（兼容没有 PRIMARY KEY 约束的库）。 */
function upsert(con, pairs) {
  const upd = con.prepare('UPDATE settings SET value=? WHERE key=?');
  const ins = con.prepare('INSERT INTO settings(key, value) VALUES(?,?)');
  for (const [key, value] of pairs) {
    if (upd.run(value, key).changes === 0) ins.run(key, value);
  }
}

function applyPlan(con, plan) {
  con.exec('BEGIN IMMEDIATE');
  try {
    const pairs = [[KEY_PROFILES, plan.profilesJson], [KEY_ROUTING, plan.routingJson]];
    if (plan.writeKey) pairs.push([plan.keyName, plan.token]);
    upsert(con, pairs);
    con.exec('COMMIT');
  } catch (err) {
    con.exec('ROLLBACK');
    throw err;
  }
}

function writeValues(con, values) {
  con.exec('BEGIN IMMEDIATE');
  try {
    const del = con.prepare('DELETE FROM settings WHERE key=?');
    const pairs = [];
    for (const [key, val] of Object.entries(values)) {
      if (val === null || val === undefined) del.run(key);
      else pairs.push([key, val]);
    }
    upsert(con, pairs);
    con.exec('COMMIT');
  } catch (err) {
    con.exec('ROLLBACK');
    throw err;
  }
}

/* ------------------------------------------------------------------ 校验 */

/** 把 --token 解析成 [实际写入 llm_key_<id> 的值, 来源说明]。 */
function resolveToken(requested) {
  // 桥的 loopback 鉴权是：不带头 = 放行，带错头 = 401。
  // 所以「空 key」是合法且最稳的选择；写真实 localToken 也行，但桥重启/换机后会失配。
  const req = String(requested ?? '').trim();
  if (['none', 'anonymous', 'empty'].includes(req.toLowerCase())) return ['', 'anonymous-loopback'];
  if (req && req.toLowerCase() !== 'auto') return [req, 'explicit'];
  // auto：能从桥配置读到 localToken 就写它，读不到就写空串（走匿名 loopback）
  const cfg = join(process.env.USERPROFILE || homedir(), '.workbuddy-bridge', 'config.json');
  try {
    const tok = String(JSON.parse(readFileSync(cfg, 'utf8'))?.localToken ?? '').trim();
    if (tok) return [tok, `bridge-config:${cfg}`];
  } catch {
    // 配置读不到 = 走匿名 loopback
  }
  return ['', 'anonymous-loopback'];
}

function verify(db, profileId, expectBaseUrl, expectRouting, {
  forbidV1 = true, expectToken = null, allowMissingToken = true,
} = {}) {
  const snap = snapshot(db);
  if (!snap.ok) return { ok: false, problems: [snap.error || '快照失败'], snapshot: snap };
  if (snap.profilesError) {
    return { ok: false, problems: [`llm_profiles: ${snap.profilesError}`], snapshot: snap };
  }
  if (snap.routingError) {
    return { ok: false, problems: [`llm_task_routing: ${snap.routingError}`], snapshot: snap };
  }

  const problems = [];
  const hits = snap.profiles.filter((p) => p && typeof p === 'object' && p.id === profileId);
  if (hits.length !== 1) {
    problems.push(`profile id=${profileId} 出现 ${hits.length} 次（应为 1）`);
  } else {
    const prof = hits[0];
    const baseUrl = String(prof.base_url ?? '');
    const trimmed = baseUrl.replace(/\/+$/, '');
    if (!prof.kind) problems.push('profile.kind 为空');
    if (expectBaseUrl && trimmed !== expectBaseUrl.replace(/\/+$/, '')) {
      problems.push(`base_url=${baseUrl} 期望 ${expectBaseUrl}`);
    }
    if (forbidV1 && trimmed.endsWith('/v1')) {
      problems.push('base_url 以 /v1 结尾；openai.rs 拼 {base_url}/chat/completions 会变成 /v1/v1/...');
    }
    if (!prof.model) problems.push('profile.model 为空');
  }

  for (const slot of expectRouting || []) {
    const got = (snap.routing || {})[slot] ?? null;
    if (got !== profileId) problems.push(`routing.${slot}=${got} 期望 ${profileId}`);
  }

  const keyName = KEY_KEY_PREFIX + profileId;
  const con = openReadonly(db);
  try {
    const row = con.prepare('SELECT value FROM settings WHERE key=?').get(keyName);
    const got = row ? String(row.value ?? '').trim() : null;
    // 桥的 loopback 策略：不带头 = 放行；带错头 = 401。所以 key 为空是合法的。
    if (got === '' && allowMissingToken) {
      // 合法
    } else if (expectToken !== null && got !== expectToken) {
      problems.push(`${keyName} 值不匹配期望 token`);
    } else if (got === null && !allowMissingToken) {
      problems.push(`${keyName} 这一行不存在`);
    }
    if (quickCheck(con) !== 'ok') problems.push('PRAGMA quick_check 未通过');
  } finally {
    con.close();
  }

  return { ok: problems.length === 0, problems, snapshot: snap };
}

/* ------------------------------------------------------------------ 进程探测 */

/** CoursePilot 是否在跑。只读探测（tasklist），不造任何进程。 */
function appRunning() {
  if (process.platform !== 'win32') return [];
  const found = [];
  for (const image of APP_IMAGES) {
    let out;
    try {
      const buf = execFileSync('tasklist',
        ['/FI', `IMAGENAME eq ${image}`, '/NH', '/FO', 'CSV'],
        { timeout: 10000, windowsHide: true });
      out = new TextDecoder('gbk').decode(buf); // 中文 Windows 的 tasklist 输出是 GBK
    } catch {
      return found;
    }
    for (const line of out.split(/\r?\n/)) {
      const parts = line.split('","').map((s) => s.trim().replace(/^"|"$/g, ''));
      if (parts.length >= 2 && parts[0].toLowerCase() === image) {
        found.push({ image: parts[0], pid: parts[1] });
      }
    }
  }
  return found;
}

/* ------------------------------------------------------------------ 子命令 */

function cmdInspect(a) {
  const db = a.flags.db;
  if (!existsSync(db)) fail({ ok: false, error: `库不存在：${db}` });
  const snap = snapshot(db);
  if (!snap.ok) fail({ ...snap, locked: null, appRunning: appRunning() });
  return {
    ...pub(snap),
    locked: a.flags.readonly ? null : probeLock(db),
    appRunning: appRunning(),
  };
}

function routingExpectation(mode) {
  if (mode === 'all') return TASK_SLOTS;
  if (mode === 'assistant') return ['assistant'];
  return [];
}

async function cmdInstall(a) {
  const f = a.flags;
  const db = f.db;
  if (!existsSync(db)) fail({ ok: false, error: `库不存在：${db}` });

  const profileId = f['profile-id'] || DEFAULT_PROFILE_ID;
  const baseUrl = f['base-url'] || `http://127.0.0.1:${DEFAULT_PORT}`;
  const model = f.model || DEFAULT_MODEL;
  const routingMode = f.routing || 'all';
  const planOpts = {
    profileId,
    name: f.name || DEFAULT_PROFILE_NAME,
    baseUrl,
    model,
    routingMode,
  };

  // --token auto（默认）= 读桥的 localToken；读不到就留空走匿名 loopback。
  const [token, tokenSource] = resolveToken(f.token ?? DEFAULT_TOKEN);
  Object.assign(planOpts, { token });

  if (f['dry-run']) {
    const snap = snapshot(db);
    if (!snap.ok) fail({ ok: false, error: snap.error });
    const plan = buildPlan(snap._raw, planOpts);
    plan.tokenSource = tokenSource;
    return {
      ok: true, dryRun: true, before: pub(snap), plan: pubPlan(plan),
      backupPath: null, stateFiles: null,
    };
  }

  const running = appRunning();
  if (running.length && !f.force) {
    fail({
      ok: false, refused: 'app_running',
      error: 'CoursePilot 正在运行，请先完全退出（含托盘）',
      processes: running,
    }, 2);
  }
  if (probeLock(db) && !f.force) {
    fail({
      ok: false, refused: 'db_locked',
      error: '数据库被占用；确认已退出后可用 --force',
    }, 2);
  }

  const snap = snapshot(db);
  if (!snap.ok) fail({ ok: false, error: snap.error });
  const plan = buildPlan(snap._raw, planOpts);
  plan.tokenSource = tokenSource;

  const bak = await makeBackup(db);
  const sdir = stateDirFor(a.stateDir);
  const state = writeState(db, snap._raw, profileId, sdir, {
    model, baseUrl, routingMode, tokenSource,
  });

  const con = openRW(db);
  try {
    applyPlan(con, plan);
  } finally {
    con.close();
  }

  const result = verify(db, profileId, baseUrl, routingExpectation(routingMode), {
    forbidV1: true,
    expectToken: token || null,
    allowMissingToken: true,
  });
  const payload = {
    ok: result.ok,
    dryRun: false,
    before: pub(snap),
    after: result.snapshot.ok ? pub(result.snapshot) : result.snapshot,
    plan: pubPlan(plan),
    backupPath: bak,
    stateFiles: state,
    problems: result.problems,
  };
  if (!result.ok) fail(payload);
  return payload;
}

async function cmdRestore(a) {
  const f = a.flags;
  const db = f.db;
  if (!existsSync(db)) fail({ ok: false, error: `库不存在：${db}` });
  // dry-run 只读快照，不需要独占：允许在应用运行/库被占用时先看计划
  const running = appRunning();
  if (running.length && !f.force && !f['dry-run']) {
    fail({
      ok: false, refused: 'app_running',
      error: 'CoursePilot 正在运行，请先退出',
      processes: running,
    }, 2);
  }

  // 优先按库隔离的 original-<hash>.json（真正的安装前原值）；否则用最新 run 清单
  let src = f.manifest || null;
  if (!src) {
    const sdir = stateDirFor(a.stateDir);
    const cand = manifestPaths(db, sdir).concat(runManifestsFor(db, sdir));
    src = cand.find((p) => existsSync(p)) || null;
    if (!src) {
      fail({
        ok: false,
        error: '找不到 original.json/清单，无法精确恢复；可用 --backup-file 走整库还原',
      });
    }
  }
  if (!existsSync(src)) fail({ ok: false, error: `清单不存在：${src}` });

  let man;
  try {
    man = JSON.parse(readFileSync(src, 'utf8'));
  } catch (err) {
    fail({ ok: false, error: `清单不可解析：${src}（${err.message}）` });
  }
  const original = man?.original || {};
  if (!original || typeof original !== 'object' || Object.keys(original).length === 0) {
    fail({ ok: false, error: `清单缺 original 段：${src}` });
  }

  const snap = snapshot(db);
  if (!snap.ok) fail({ ok: false, error: snap.error });

  if (f['dry-run']) {
    return { ok: true, dryRun: true, manifest: src, before: pub(snap), restoreTo: original };
  }

  let bak = null;
  if (!f['no-backup']) bak = await makeBackup(db);
  const con = openRW(db);
  try {
    writeValues(con, original);
  } finally {
    con.close();
  }

  const after = snapshot(db);
  if (!after.ok) fail({ ok: false, manifest: src, backupPath: bak, error: after.error });

  const problems = [];
  for (const k of [KEY_PROFILES, KEY_ROUTING]) {
    const want = original[k];
    if (want === null || want === undefined) continue;
    try {
      const cur = after._raw[k];
      if (!deepEqual(JSON.parse(want), JSON.parse(cur ?? 'null'))) {
        problems.push(`${k} 恢复后与原值不等`);
      }
    } catch (err) {
      problems.push(`${k} 恢复后 JSON 不可解析：${err.message}`);
    }
  }
  for (const k of Object.keys(original).filter((x) => x.startsWith(KEY_KEY_PREFIX))) {
    const want = original[k];
    const got = Object.prototype.hasOwnProperty.call(after._raw, k) ? after._raw[k] : null;
    if (want === null && got !== null) problems.push(`${k} 应删除但仍存在`);
    else if (want !== null && got !== want) problems.push(`${k} 恢复值不一致`);
  }

  const payload = {
    ok: problems.length === 0,
    manifest: src,
    backupPath: bak,
    before: pub(snap),
    after: pub(after),
    problems,
  };
  if (problems.length) fail(payload);
  return payload;
}

async function cmdRestoreFile(a) {
  const f = a.flags;
  const db = f.db;
  const bak = f['backup-file'];
  if (!bak || !existsSync(bak)) fail({ ok: false, error: `备份不存在：${bak}` });
  const running = appRunning();
  if (running.length && !f.force) {
    fail({
      ok: false, refused: 'app_running',
      error: 'CoursePilot 正在运行，请先退出',
      processes: running,
    }, 2);
  }
  if (f['dry-run']) return { ok: true, dryRun: true, wouldRestoreFrom: bak };

  let safety = null;
  if (existsSync(db)) {
    safety = `${db}${BACKUP_TAG}${stampNow()}-pre-restore`;
    copyFileSync(db, safety);
  }
  for (const ext of ['-wal', '-shm']) {
    try {
      rmSync(db + ext, { force: true });
    } catch {
      // 被占用删不掉：忽略（与 python 版一致）
    }
  }
  copyFileSync(bak, db);

  const con = openReadonly(db);
  try {
    const qc = quickCheck(con);
    const n = con.prepare('SELECT COUNT(*) AS n FROM settings').get().n;
    const payload = { ok: qc === 'ok', restoredFrom: bak, safetyCopy: safety, settingsRows: n };
    if (qc !== 'ok') fail(payload);
    return payload;
  } finally {
    con.close();
  }
}

function cmdVerify(a) {
  const f = a.flags;
  const baseUrl = f['base-url'] || `http://127.0.0.1:${DEFAULT_PORT}`;
  const r = verify(f.db, f['profile-id'] || DEFAULT_PROFILE_ID, baseUrl,
    routingExpectation(f.routing || 'all'), { forbidV1: !baseUrl.endsWith('/v1') });
  if (!r.snapshot?.ok) fail({ ok: false, problems: r.problems });
  const payload = { ok: r.ok, problems: r.problems, snapshot: pub(r.snapshot) };
  if (!r.ok) fail(payload);
  return payload;
}

/* ------------------------------------------------------------------ 入口 */

const CMDS = new Set(['inspect', 'install', 'restore', 'restore-file', 'verify']);
const BOOL_FLAGS = new Set(['dry-run', 'force', 'no-backup', 'readonly']);
const VAL_FLAGS = new Set(['db', 'state-dir', 'profile-id', 'name', 'base-url', 'model',
  'token', 'routing', 'manifest', 'backup-file']);

function parseCli(argv) {
  const a = { cmd: null, flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const name = eq === -1 ? tok.slice(2) : tok.slice(2, eq);
      if (!BOOL_FLAGS.has(name) && !VAL_FLAGS.has(name)) throw new Error(`未知参数：${tok}`);
      if (BOOL_FLAGS.has(name)) {
        a.flags[name] = eq === -1 ? true : !/^(0|false|no)$/i.test(tok.slice(eq + 1));
      } else if (eq !== -1) {
        a.flags[name] = tok.slice(eq + 1);
      } else {
        const v = argv[++i];
        if (v === undefined) throw new Error(`${tok} 缺少取值`);
        a.flags[name] = v;
      }
    } else if (a.cmd === null && CMDS.has(tok)) {
      a.cmd = tok;
    } else {
      throw new Error(`无法识别的参数：${tok}`);
    }
  }
  return a;
}

async function dispatch(argv, { db, stateDir } = {}) {
  const a = parseCli(argv);
  a.flags.db = a.flags.db || db;
  a.stateDir = a.flags['state-dir'] || stateDir || null;
  if (!a.cmd) throw new Error('缺少子命令（inspect|install|restore|restore-file|verify）');
  if (!a.flags.db) throw new Error('缺少 --db <courseai.db>');
  const fn = { inspect: cmdInspect, install: cmdInstall, restore: cmdRestore,
    'restore-file': cmdRestoreFile, verify: cmdVerify }[a.cmd];
  return fn(a);
}

/**
 * install.mjs / uninstall.mjs 的进程内入口。返回形状与旧的「spawn python」版一致：
 * {code, result, stdout, stderr}；可预期的失败不抛异常，真正的 bug 才抛。
 */
export async function runDbOp({ db, stateDir = null, args = [], timeoutMs = 120_000 }) {
  let timer;
  try {
    const result = await Promise.race([
      dispatch(args, { db, stateDir }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`db_op 超时（${timeoutMs}ms）`)), timeoutMs);
      }),
    ]);
    return { code: 0, result, stdout: JSON.stringify(result), stderr: '' };
  } catch (err) {
    if (err instanceof OpError) {
      return {
        code: err.exitCode, result: err.payload,
        stdout: JSON.stringify(err.payload), stderr: err.message,
      };
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/* 单独运行时：stdout 只输出一行 JSON，退出码与 python 版一致。 */
if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  const emit = (payload, code) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    process.exitCode = code;
  };
  try {
    const result = await dispatch(process.argv.slice(2));
    emit(result, 0);
  } catch (err) {
    if (err instanceof OpError) {
      emit(err.payload, err.exitCode);
    } else {
      process.stderr.write(`${err?.stack ?? err}\n`);
      emit({ ok: false, error: String(err?.message ?? err) }, 1);
    }
  }
}
