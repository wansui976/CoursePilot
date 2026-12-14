#!/usr/bin/env node
/**
 * installer/_shared.mjs —— install.mjs / uninstall.mjs 共用的最小工具层。
 *
 * 设计约束：
 *  - 零第三方依赖（只用 node: 内置）。
 *  - 不碰 settings 的 SQL；所有库操作一律转交 db_op.mjs（唯一真源，只用 node:sqlite）。
 *  - 所有人类可读输出走 stdout/stderr，机器可解析的结果一律是 `--json` 下的一行 JSON。
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

/* ------------------------------------------------------------------ 常量 */

export const PROFILE_ID = 'workbuddy';
export const DEFAULT_PROFILE_NAME = 'WorkBuddy 积分';
export const DEFAULT_PORT = 8797;
/* deepseek-v4.1-flash 是最便宜的（0.11/token），但撞上软限流就整段不可用
 * （实测 2026-12-10：返回 code 6004 soft_rate，直到次日 18:13 才重置）。
 * 默认取同代、库存更稳的 deepseek-v4-flash（0.17），要省钱可用 --model 切回去。 */
export const DEFAULT_MODEL = 'deepseek-v4-flash';
export const DEFAULT_TOKEN = 'auto';
export const DEFAULT_ROUTING = 'all';

/** 桥的本地配置文件（localToken 在这里）。 */
export function bridgeConfigPath() {
  return path.join(process.env.USERPROFILE || homedir(), '.workbuddy-bridge', 'config.json');
}

/**
 * 解析要写进 llm_key_<id> 的值。
 *
 * 桥的 loopback 策略（bridge/src/auth.mjs:30-44 实测）：
 *   不带 Authorization 头 → 放行；带了但和 localToken 不符 → 401。
 * 所以「空 key」最稳（CoursePilot 用空 key 就不带 Authorization）。
 * 写真实 localToken 也可以，但桥重启换 token 后会失配。
 */
export function resolveToken(requested) {
  const req = String(requested ?? '').trim();
  if (req && req.toLowerCase() !== 'auto') return { value: req, source: 'explicit' };
  try {
    const cfg = JSON.parse(readFileSync(bridgeConfigPath(), 'utf8'));
    const tok = String(cfg?.localToken ?? '').trim();
    if (tok) return { value: tok, source: `bridge-config:${bridgeConfigPath()}` };
  } catch { /* 读不到就走匿名 */ }
  return { value: '', source: 'anonymous-loopback' };
}


/** 默认库路径：Tauri app id 决定的 %APPDATA%\dev.courseai.app\courseai.db */
export function defaultDbPath() {
  const appData = process.env.APPDATA
    || path.join(process.env.USERPROFILE || homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'dev.courseai.app', 'courseai.db');
}

/* ------------------------------------------------------------------ 参数解析 */

/**
 * 极简 argv 解析：只认 `--flag`、`--flag value`、`--flag=value`、`--no-flag`。
 * @param {string[]} argv
 * @param {Record<string, 'string'|'number'|'boolean'>} spec
 * @param {Record<string, string>} aliases  短名 → 长名
 */
export function parseArgs(argv, spec, aliases = {}) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new UsageError(`无法识别的参数：${token}`);
    let name = token.slice(2);
    let inline;
    const eq = name.indexOf('=');
    if (eq >= 0) {
      inline = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    name = aliases[name] ?? name;

    // --no-xxx 显式关掉布尔
    if (!(name in spec) && name.startsWith('no-') && spec[name.slice(3)] === 'boolean') {
      out[name.slice(3)] = false;
      continue;
    }
    const kind = spec[name];
    if (!kind) throw new UsageError(`未知选项：--${name}`);

    if (kind === 'boolean') {
      out[name] = inline === undefined ? true : !/^(0|false|no|off)$/i.test(inline);
      continue;
    }
    const raw = inline !== undefined ? inline : argv[++i];
    if (raw === undefined || (inline === undefined && raw.startsWith('--'))) {
      throw new UsageError(`--${name} 缺少取值`);
    }
    if (kind === 'number') {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new UsageError(`--${name} 需要数字，收到 ${raw}`);
      out[name] = n;
    } else {
      out[name] = raw;
    }
  }
  return out;
}

export class UsageError extends Error {}

/* ------------------------------------------------------------------ db_op 调用 */

/**
 * 跑一次 db_op 子命令（进程内调用 db_op.mjs，不再 spawn python）。
 * @returns {Promise<{code:number, result:any, stdout:string, stderr:string}>}
 */
export { runDbOp } from './db_op.mjs';

/* ------------------------------------------------------------------/* ------------------------------------------------------------------ 桥探测 */

/** GET /healthz，2s 超时。永不抛。 */
export async function probeBridge(port, { timeoutMs = 2000 } = {}) {
  const url = `http://127.0.0.1:${port}/healthz`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* 非 JSON 也算活着 */ }
    return { ok: res.ok, status: res.status, url, body, text: text.slice(0, 400) };
  } catch (err) {
    return { ok: false, status: 0, url, body: null, error: String(err?.message ?? err) };
  }
}

/** GET /v1/models，返回 {ok, ids[], error}。用于确认 --model 拼写。 */
export async function probeModels(port, { timeoutMs = 6000 } = {}) {
  const url = `http://127.0.0.1:${port}/v1/models`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.json();
    const ids = (body?.data ?? body?.models ?? [])
      .map((m) => (typeof m === 'string' ? m : m?.id))
      .filter(Boolean);
    return { ok: res.ok, ids, url, error: res.ok ? null : `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, ids: [], url, error: String(err?.message ?? err) };
  }
}

/* ------------------------------------------------------------------ 输出 */

const USE_COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (USE_COLOR ? `\u001b[${code}m${s}\u001b[0m` : String(s));
export const c = {
  dim: paint('2'), bold: paint('1'), red: paint('31'),
  green: paint('32'), yellow: paint('33'), cyan: paint('36'),
};

export function banner(title) {
  console.log(`\n${c.bold(title)}`);
  console.log(c.dim('─'.repeat(Math.max(20, title.length * 2))));
}

export function kv(label, value) {
  console.log(`  ${c.dim(label.padEnd(16))} ${value}`);
}

export function warn(msg) { console.log(`${c.yellow('!')} ${msg}`); }
export function fail(msg) { console.log(`${c.red('×')} ${msg}`); }
export function ok(msg) { console.log(`${c.green('✓')} ${msg}`); }

/** 抛给顶层统一处理的可预期错误。exitCode 决定进程退出码。 */
export class ScriptError extends Error {
  constructor(message, exitCode = 1, extra = {}) {
    super(message);
    this.exitCode = exitCode;
    Object.assign(this, extra);
  }
}
