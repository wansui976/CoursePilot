// WorkBuddy sign-in: request a state, poll for the token, collect the account profile.
// Zero dependencies; login sessions live only in-process and vanish on restart.
import { randomUUID } from 'node:crypto';

const API_PREFIX = '/v2/plugin';
const SESSION_TTL_MS = 6 * 60 * 1000;
const CN_BILLING_BASE = 'https://www.codebuddy.cn';
const GLOBAL_BILLING_BASE = 'https://www.workbuddy.ai';

const sessions = new Map();

function envelopeData(doc) {
  const d = doc?.data;
  return d && typeof d === 'object' ? d : {};
}

function firstString(obj, keys) {
  for (const k of keys) {
    const v = obj?.[k];
    if (typeof v === 'string' && v) return v;
  }
  return '';
}

function optionalString(obj, keys) {
  return firstString(obj, keys) || undefined;
}

async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

function expiryMs(obj, absKeys, relKeys) {
  for (const k of absKeys) {
    const raw = obj?.[k];
    if (raw === undefined || raw === null || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
  }
  for (const k of relKeys) {
    const raw = obj?.[k];
    if (raw === undefined || raw === null || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return Date.now() + n * 1000;
  }
  return 0;
}

function jwtIdentityOf(token) {
  const empty = { sub: '', nickname: '', uin: '', preferredUsername: '' };
  if (typeof token !== 'string') return empty;
  const parts = token.split('.');
  if (parts.length < 2) return empty;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1] || '', 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    return {
      sub: firstString(parsed, ['sub', 'Sub']),
      nickname: firstString(parsed, ['nickname', 'NickName']),
      uin: firstString(parsed, ['uin', 'Uin']),
      preferredUsername: firstString(parsed, ['preferred_username', 'preferredUsername', 'PreferredUsername']),
    };
  } catch {
    return empty;
  }
}

export async function startLogin({ region = 'cn', base } = {}) {
  const fallback = region === 'cn' ? CN_BILLING_BASE : GLOBAL_BILLING_BASE;
  const billingBase = String(base || fallback).trim().replace(/\/+$/, '') || fallback;
  let res;
  try {
    res = await fetch(`${billingBase}${API_PREFIX}/auth/state?platform=workbuddy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(30000),
    });
  } catch (err) {
    return { error: `无法连接登录服务：${err?.message ?? err}` };
  }
  const doc = await readJson(res);
  if (!doc) return { error: `登录服务返回了非 JSON 内容（HTTP ${res.status}）` };
  const data = envelopeData(doc);
  const state = firstString(data, ['state', 'State']);
  if (!state) return { error: `登录服务没有返回 state（HTTP ${res.status}）` };
  const authUrl = firstString(data, ['authUrl', 'auth_url', 'url', 'Url'])
    || `${billingBase}/login?state=${encodeURIComponent(state)}`;
  const loginId = `wbo_${randomUUID().replaceAll('-', '')}`;
  sessions.set(loginId, { region, base: billingBase, state, verificationUri: authUrl, expiresAtMs: Date.now() + SESSION_TTL_MS });
  return { loginId, verificationUri: authUrl, expiresIn: 600 };
}

async function collectAccount(session, accessToken, tokenData) {
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };
  const domain = firstString(tokenData, ['domain', 'Domain']);
  if (domain) headers['X-Domain'] = domain;
  let profile = {};
  for (const path of [`${API_PREFIX}/account`, `${API_PREFIX}/login/account`]) {
    try {
      const doc = await readJson(await fetch(`${session.base}${path}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(30000),
      }));
      if (!doc) continue;
      const candidate = envelopeData(doc);
      if (firstString(candidate, ['uid', 'Uid', 'userId', 'UserID'])) {
        profile = candidate;
        break;
      }
    } catch {}
  }
  const jwt = jwtIdentityOf(accessToken);
  const uid = firstString(profile, ['uid', 'Uid', 'userId', 'UserID']) || jwt.sub;
  if (!uid) {
    throw new Error('无法识别账号：上游未返回身份信息，登录令牌里也没有可用的身份。请稍后重试。');
  }
  return {
    accessToken,
    refreshToken: firstString(tokenData, ['refreshToken', 'refresh_token', 'RefreshToken']),
    expiresAtMs: expiryMs(tokenData, ['expiresAt', 'expires_at'], ['expiresIn', 'expires_in']),
    refreshExpiresAtMs: expiryMs(tokenData, ['refreshExpiresAt', 'refresh_expires_at'], ['refreshExpiresIn', 'refresh_expires_in']) || undefined,
    domain: domain || firstString(profile, ['domain', 'Domain']),
    uid,
    nickname: optionalString(profile, ['nickname', 'NickName', 'ScreenName']) ?? optionalString(jwt, ['nickname']) ?? optionalString(jwt, ['preferredUsername']),
    uin: optionalString(profile, ['uin', 'Uin']) ?? optionalString(jwt, ['uin']),
    enterpriseId: optionalString(profile, ['enterpriseId', 'EnterpriseId']),
  };
}

export function verificationUriOf(loginId) {
  return sessions.get(String(loginId ?? ''))?.verificationUri ?? null;
}

export async function pollLogin(loginId, { region = 'cn' } = {}) {
  const session = sessions.get(loginId);
  if (!session) return { done: true, error: '登录会话不存在，请重新开始' };
  if (session.region !== region) return { done: true, error: '登录会话的区域不匹配' };
  if (Date.now() > session.expiresAtMs) {
    sessions.delete(loginId);
    return { done: true, error: '登录超时，请重新开始' };
  }
  let res;
  try {
    res = await fetch(`${session.base}${API_PREFIX}/auth/token?state=${encodeURIComponent(session.state)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    return { done: false };
  }
  const doc = await readJson(res);
  if (!doc) return { done: false };
  const code = typeof doc.code === 'number' ? doc.code : -1;
  if (code !== 0 && code !== 200) return { done: false };
  const data = envelopeData(doc);
  const accessToken = firstString(data, ['accessToken', 'access_token', 'AccessToken']);
  if (!accessToken) return { done: false };
  try {
    const account = await collectAccount(session, accessToken, data);
    sessions.delete(loginId);
    return { done: true, account };
  } catch (err) {
    sessions.delete(loginId);
    return { done: true, error: err?.message ?? String(err) };
  }
}
