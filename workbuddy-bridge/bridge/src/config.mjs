// Bridge configuration: defaults, first-run creation, atomic JSON writes.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const VERSION = '1.0.0';

/** %USERPROFILE%\.workbuddy-bridge\config.json — overridable for tests. */
export function defaultConfigPath(env = process.env) {
  if (env.WORKBUDDY_BRIDGE_CONFIG) return env.WORKBUDDY_BRIDGE_CONFIG;
  const home = env.USERPROFILE || homedir();
  return join(home, '.workbuddy-bridge', 'config.json');
}

/** Vault root: C:\Users\<user>\.workbuddy-bridge\vault (region subdirs live inside). */
export function defaultVaultRoot(env = process.env) {
  if (env.WORKBUDDY_VAULT_ROOT) return env.WORKBUDDY_VAULT_ROOT;
  const home = env.USERPROFILE || homedir();
  return join(home, '.workbuddy-bridge', 'vault');
}

export const CONTRACT = Object.freeze({
  // Hosts are env-overridable so the refresh/write-back path can be exercised against a
  // mock upstream in tests without touching the real WorkBuddy account.
  CHAT_HOST: process.env.WORKBUDDY_CHAT_HOST || 'https://copilot.tencent.com',
  BILL_HOST: process.env.WORKBUDDY_BILL_HOST || 'https://www.codebuddy.cn',
  CHAT_PATH: '/v2/chat/completions',
  MODELS_PATH: '/v2/enterprises/personal/models',
  REFRESH_PATH: '/v2/plugin/auth/token/refresh',
  METER_PATH: '/v2/billing/meter/get-user-resource',
  CONFIG_PATH: '/v3/config',
  USER_AGENT: 'CLI/2.63.2 CodeBuddy/2.63.2',
  ORIGIN: 'https://www.codebuddy.cn',
  REFERER: 'https://www.codebuddy.cn/',
  IDE_VERSION: '5.8.3',
  DEFAULT_X_DOMAIN: 'www.workbuddy.cn',
  CONTEXT_LIMIT_TOKENS: 100000,
});

export const DEFAULTS = Object.freeze({
  version: 1,
  host: '127.0.0.1',
  port: 8797,
  region: 'cn',
  accountId: null,
  localToken: '',
  systemPreamble: '',
  sendConversationHeaders: true,
  // F4: off by default. With a wildcard, any web page could drive the bridge through the
  // browser and burn credits. Turn it on only if you also keep localToken enforced.
  cors: false,
  log: { level: 'info', file: '' },
  upstream: {
    timeoutMs: 300000,
    connectTimeoutMs: 20000,
    refreshSkewSec: 7200,
    maxInflight: 8,
    keepaliveMs: 12000,
  },
  cache: { modelsTtlMs: 1800000, creditsTtlMs: 60000 },
  limits: { maxBodyBytes: 32 * 1024 * 1024, bodyTimeoutMs: 30000 },
});

let warnedLoopbackNote = false;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Shallow-merge nested defaults so partial config files stay usable. */
function mergeConfig(base, patch) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = mergeConfig(out[k], v);
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

/** Generate a 43+ char URL-safe local bearer token. */
export function generateLocalToken() {
  return randomBytes(32).toString('base64url');
}

/** Atomic write: temp file in the same directory, then rename over the target. */
export function atomicWriteJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
}

function readJsonIfPresent(path) {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Load config; on first run write a complete file with a fresh LOCAL_TOKEN.
 * Never throws because of an unreadable/corrupt config: falls back to defaults.
 */
export function loadConfig({ path = defaultConfigPath(), log } = {}) {
  const existing = readJsonIfPresent(path);
  let config = mergeConfig(structuredClone(DEFAULTS), existing ?? {});
  const created = !existing;

  // Env overrides keep the on-disk file as the single source of truth for secrets.
  const envPort = Number(process.env.WORKBUDDY_BRIDGE_PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) config.port = envPort;
  if (process.env.WORKBUDDY_BRIDGE_HOST) config.host = process.env.WORKBUDDY_BRIDGE_HOST;
  if (process.env.WORKBUDDY_BRIDGE_REGION) config.region = process.env.WORKBUDDY_BRIDGE_REGION;
  if (process.env.WORKBUDDY_BRIDGE_ACCOUNT) config.accountId = process.env.WORKBUDDY_BRIDGE_ACCOUNT;

  let tokenGenerated = false;
  if (typeof config.localToken !== 'string' || config.localToken.length < 43) {
    // A short/blank token cannot be honoured as-is: rotate to a proper one.
    config.localToken = generateLocalToken();
    tokenGenerated = true;
  }

  if (created || tokenGenerated) {
    try {
      atomicWriteJson(path, config);
    } catch (err) {
      log?.warn?.('config_write_failed', { path, error: String(err?.message ?? err) });
    }
  }

  if (created) log?.info?.('config_created', { path, tokenLength: config.localToken.length });
  if (tokenGenerated && !created) log?.info?.('config_local_token_rotated', { path });

  return {
    config,
    path,
    created,
    tokenGenerated,
    reload: () => loadConfig({ path, log }),
    save: (next) => {
      config = mergeConfig(config, next);
      atomicWriteJson(path, config);
      return config;
    },
  };
}

/** Rewrite the on-disk config (used by the HUD "show token" action). */
export function saveConfig(path, config) {
  atomicWriteJson(path, config);
  return config;
}

/** List candidate vault files: <root>/<region>/<accountId>.json, freshest first. */
export function listVaultFiles({ root = defaultVaultRoot(), region = 'cn' } = {}) {
  const dir = join(root, region);
  try {
    return readdirSync(dir)
      .filter((f) => /^[0-9a-f]{16,64}\.json$/i.test(f))
      .map((f) => {
        const full = join(dir, f);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        return { accountId: f.replace(/\.json$/i, ''), path: full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  }
}

/**
 * Accounts the WorkBuddy client explicitly logged out of: <root>/<region>/.dismissed.json
 * (`{version, accountIds[]}`). Their vault files linger, so a bridge that only sorts by
 * mtime can pick a dead account and 401 forever.
 */
export function readDismissedAccounts({ root = defaultVaultRoot(), region = 'cn' } = {}) {
  const path = join(root, region, '.dismissed.json');
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    const ids = Array.isArray(raw?.accountIds) ? raw.accountIds : [];
    return ids.map((id) => String(id).toLowerCase());
  } catch {
    return [];
  }
}

/** Live accounts only, freshest first. Falls back to the full list if every file is dismissed. */
export function listLiveVaultFiles({ root = defaultVaultRoot(), region = 'cn' } = {}) {
  const all = listVaultFiles({ root, region });
  const dead = new Set(readDismissedAccounts({ root, region }));
  const live = all.filter((f) => !dead.has(f.accountId.toLowerCase()));
  return live.length > 0 ? live : all;
}

/** Resolve the vault file to use: explicit accountId wins, else the freshest. */
export function resolveVaultPath({ root = defaultVaultRoot(), region = 'cn', accountId = null } = {}) {
  if (accountId) {
    const candidate = join(root, region, `${accountId}.json`);
    if (existsSync(candidate)) return candidate;
  }
  const files = listVaultFiles({ root, region });
  return files.length > 0 ? files[0].path : null;
}

export function readVault(path) {
  const raw = readJsonIfPresent(path);
  if (!raw || !raw.auth || typeof raw.auth.accessToken !== 'string') return null;
  return raw;
}

const VAULT_VERSION = 1;

export function accountIdOf(account) {
  const identity = account?.uin || account?.uid || account?.nickname || 'unknown';
  return createHash('sha256').update(`workbuddy\0${identity}`).digest('hex').slice(0, 24);
}

/** Persist a signed-in account into our own vault and make it the active one. */
export function saveAccount({ account, region = 'cn', root = defaultVaultRoot() }) {
  const accountId = accountIdOf(account);
  const dir = join(root, region);
  mkdirSync(dir, { recursive: true });
  const doc = {
    version: VAULT_VERSION,
    accountId,
    refreshedAtMs: Date.now(),
    auth: {
      accessToken: account.accessToken,
      refreshToken: account.refreshToken || '',
      expiresAt: Math.floor(account.expiresAtMs / 1000) || 0,
      refreshExpiresAt: account.refreshExpiresAtMs ? Math.floor(account.refreshExpiresAtMs / 1000) : 0,
      domain: account.domain || '',
    },
    account: {
      uid: account.uid,
      nickname: account.nickname || '',
      uin: account.uin || '',
    },
  };
  const path = join(dir, `${accountId}.json`);
  atomicWriteJson(path, doc);
  return { accountId, path };
}

/** Mark a vault account as logged out, so the bridge stops selecting it. */
export function dismissAccount({ accountId, region = 'cn', root = defaultVaultRoot() }) {
  const dir = join(root, region);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, '.dismissed.json');
  let ids = readDismissedAccounts({ root, region });
  const id = String(accountId).toLowerCase();
  if (!ids.includes(id)) ids.push(id);
  atomicWriteJson(path, { version: 1, accountIds: ids });
  return path;
}

/** Loopback note helper: warns once when the token is exposed over a non-loopback host. */
export function warnIfExposed(config, log) {
  if (warnedLoopbackNote) return;
  const host = config?.host ?? '127.0.0.1';
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return;
  warnedLoopbackNote = true;
  log?.warn?.('binding_non_loopback', { host, note: 'localToken required for every request' });
}
