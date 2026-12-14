// Upstream client for WorkBuddy CN: headers, body rewrite, credential refresh, error mapping.
// Only node: builtins. All upstream constants live in CONTRACT (config.mjs).
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { CONTRACT, atomicWriteJson, defaultVaultRoot, listLiveVaultFiles } from './config.mjs';
import { scrubSecrets } from './redact.mjs';

const JSON_TYPE = 'application/json';

/* ------------------------------------------------------------------ */
/* credentials                                                         */
/* ------------------------------------------------------------------ */

/**
 * Reads the vault, refreshes the access token before expiry, and writes rotated
 * tokens back atomically. Failure to refresh keeps the previous access token
 * (measured: the old token stays valid after rotation).
 */
export class Credentials {
  constructor({ root = defaultVaultRoot(), region = 'cn', accountId = null, log, refreshSkewSec = 7200, refreshCooldownMs = 30000 } = {}) {
    this.root = root;
    this.region = region;
    // An account pinned by config/env stays fixed. Without this split the accountId inferred
    // from the first vault file would pin itself and the bridge could never follow a switch.
    this.pinnedAccountId = accountId;
    this.accountId = accountId;
    this.loadedPath = null;
    this.loadedMtimeMs = 0;
    this.log = log;
    this.refreshSkewSec = refreshSkewSec;
    // Anti-storm guard: upstream may hand out an expiresIn shorter than the skew, which
    // would otherwise make every single request trigger /token/refresh.
    this.refreshCooldownMs = refreshCooldownMs;
    this.lastRefreshAttemptMs = 0;
    this.path = null;
    this.vault = null;
    this.inflightRefresh = null;
    this.lastRefreshOutcome = null;
    this.load();
  }

  load() {
    const candidates = listLiveVaultFiles({ root: this.root, region: this.region });
    const picked = this.pinnedAccountId
      ? candidates.find((c) => c.accountId.toLowerCase() === String(this.pinnedAccountId).toLowerCase())
      : candidates[0];
    if (!picked) {
      this.path = null;
      this.vault = null;
      return this;
    }
    this.path = picked.path;
    this.loadedPath = picked.path;
    this.loadedMtimeMs = picked.mtimeMs;
    try {
      const raw = JSON.parse(readFileSync(picked.path, 'utf8'));
      if (raw?.auth?.accessToken) {
        this.vault = raw;
        this.accountId = raw.accountId || picked.accountId;
      } else {
        this.vault = null;
      }
    } catch (err) {
      this.vault = null;
      this.log?.warn?.('vault_parse_failed', { path: picked.path, error: String(err?.message ?? err) });
    }
    return this;
  }

  /**
   * Follow the WorkBuddy client when it switches account or re-logs-in: re-read the vault
   * directory when the freshest file differs from the one in memory, or when that file
   * changed on disk. Without this the bridge keeps a token the client already discarded and
   * every request 401s until someone restarts it by hand.
   * Returns true when the in-memory credential was replaced.
   */
  reloadIfChanged() {
    if (this.pinnedAccountId) {
      // Pinned to one account: only re-read that same file if it was rewritten.
      if (!this.path) return false;
      let st;
      try {
        st = statSync(this.path);
      } catch {
        return false;
      }
      if (st.mtimeMs === this.loadedMtimeMs) return false;
      return this.adopt(this.path, st.mtimeMs);
    }

    const candidates = listLiveVaultFiles({ root: this.root, region: this.region });
    if (candidates.length === 0) return false;
    const freshest = candidates[0];
    if (freshest.path === this.loadedPath && freshest.mtimeMs === this.loadedMtimeMs) return false;
    // Never fall back to an older account just because the current file vanished: that would
    // resurrect a credential the client already discarded.
    if (this.loadedMtimeMs > 0 && freshest.mtimeMs < this.loadedMtimeMs) return false;
    return this.adopt(freshest.path, freshest.mtimeMs);
  }

  adopt(path, mtimeMs) {
    let raw;
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      this.log?.warn?.('vault_parse_failed', { path, error: String(err?.message ?? err) });
      return false;
    }
    if (!raw?.auth?.accessToken) return false;
    const nextId = raw.accountId || path;
    if (nextId === this.accountId && raw.auth.accessToken === this.accessToken) {
      this.path = path;
      this.loadedPath = path;
      this.loadedMtimeMs = mtimeMs;
      return false;
    }
    this.log?.info?.('vault_switched', { from: this.accountId, to: nextId, path });
    this.path = path;
    this.loadedPath = path;
    this.loadedMtimeMs = mtimeMs;
    this.vault = raw;
    this.accountId = nextId;
    this.lastRefreshOutcome = null;
    this.lastRefreshAttemptMs = 0;
    this.inflightRefresh = null;
    return true;
  }

  get present() {
    return Boolean(this.vault?.auth?.accessToken);
  }

  get accessToken() {
    return this.vault?.auth?.accessToken ?? '';
  }

  get refreshToken() {
    return this.vault?.auth?.refreshToken ?? '';
  }

  get uid() {
    return this.vault?.account?.uid ?? '';
  }

  get domain() {
    return this.vault?.auth?.domain || CONTRACT.DEFAULT_X_DOMAIN;
  }

  get expiresAt() {
    return Number(this.vault?.auth?.expiresAt ?? 0);
  }

  get expiresInSec() {
    if (!this.expiresAt) return null;
    return Math.max(0, this.expiresAt - Math.floor(Date.now() / 1000));
  }

  get maskedUid() {
    const uid = this.uid;
    if (!uid) return null;
    return uid.length > 8 ? `${uid.slice(0, 8)}…` : '…';
  }

  needsRefresh() {
    if (!this.present) return false;
    // A vault written by a newer client can omit expiresAt (0). That is not "fresh forever":
    // refresh once so the bridge learns the real deadline instead of showing null forever.
    if (!this.expiresAt) return this.lastRefreshOutcome?.ok !== true;
    const nowSec = Math.floor(Date.now() / 1000);
    return this.expiresAt - nowSec <= this.refreshSkewSec;
  }

  /** True while a recent refresh attempt is still cooling down (see refreshCooldownMs). */
  coolingDown() {
    return this.lastRefreshAttemptMs > 0 && Date.now() - this.lastRefreshAttemptMs < this.refreshCooldownMs;
  }

  /** Refresh if needed; returns {ok, refreshed, error}. Never throws. */
  async ensureFresh() {
    const switched = this.reloadIfChanged();
    if (!this.present) return { ok: false, refreshed: false, error: 'no_credential' };
    if (switched) return { ok: true, refreshed: false, switched: true };
    if (!this.needsRefresh()) return { ok: true, refreshed: false };
    if (this.coolingDown()) return { ok: true, refreshed: false, error: 'refresh_cooldown' };
    if (!this.refreshToken) return { ok: true, refreshed: false, error: 'no_refresh_token' };
    try {
      await this.refresh();
      return { ok: true, refreshed: true };
    } catch (err) {
      this.log?.warn?.('token_refresh_failed', { error: String(err?.message ?? err) });
      // Old access token may still work; keep serving with it.
      return { ok: true, refreshed: false, error: String(err?.message ?? err) };
    }
  }

  /** POST /v2/plugin/auth/token/refresh with X-Refresh-Token. Rotates refreshToken. */
  async refresh() {
    if (this.inflightRefresh) return this.inflightRefresh;
    if (!this.refreshToken) throw new Error('no_refresh_token');

    this.lastRefreshAttemptMs = Date.now();
    this.inflightRefresh = (async () => {
      const url = `${CONTRACT.CHAT_HOST}${CONTRACT.REFRESH_PATH}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': JSON_TYPE,
          Accept: 'application/json, text/plain, */*',
          'X-Refresh-Token': this.refreshToken,
          'X-Auth-Refresh-Source': 'workbuddy',
          'User-Agent': CONTRACT.USER_AGENT,
        },
        body: '{}',
        signal: AbortSignal.timeout(30000),
      }).catch((err) => {
        throw new Error(`refresh_unreachable: ${err?.message ?? err}`);
      });

      const text = await res.text();
      if (!res.ok) {
        this.lastRefreshOutcome = { ok: false, status: res.status, at: Date.now() };
        throw new Error(`refresh_http_${res.status}: ${text.slice(0, 200)}`);
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error('refresh_bad_json');
      }
      const data = parsed?.data;
      if (!data?.accessToken) {
        this.lastRefreshOutcome = { ok: false, status: res.status, at: Date.now() };
        throw new Error(`refresh_rejected: ${String(parsed?.msg ?? '').slice(0, 200)}`);
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const expiresIn = Number(data.expiresIn ?? 2419200);
      const refreshExpiresIn = Number(data.refreshExpiresIn ?? 2591999);
      if (!this.vault) this.vault = { version: 1, auth: {}, account: {} };
      this.vault.auth.accessToken = data.accessToken;
      if (typeof data.refreshToken === 'string' && data.refreshToken) {
        this.vault.auth.refreshToken = data.refreshToken;
      }
      this.vault.auth.expiresAt = nowSec + expiresIn;
      this.vault.auth.refreshExpiresAt = nowSec + refreshExpiresIn;
      this.vault.auth.lastRefreshTime = nowSec;
      this.vault.auth.tokenType = data.tokenType ?? this.vault.auth.tokenType ?? 'Bearer';
      this.vault.refreshedAtMs = Date.now();
      this.vault.accountId = this.accountId ?? this.vault.accountId;
      if (this.vault.auth.sessionState === undefined && data.sessionState) {
        this.vault.auth.sessionState = data.sessionState;
      }

      try {
        atomicWriteJson(this.path, this.vault);
      } catch (err) {
        this.log?.warn?.('vault_write_failed', { path: this.path, error: String(err?.message ?? err) });
      }

      this.lastRefreshOutcome = { ok: true, status: res.status, at: Date.now() };
      this.log?.info?.('token_refreshed', { expiresIn, accountId: this.accountId });
      return true;
    })().finally(() => {
      this.inflightRefresh = null;
    });

    return this.inflightRefresh;
  }
}

/* ------------------------------------------------------------------ */
/* conversation ids                                                    */
/* ------------------------------------------------------------------ */

/**
 * Derive a stable UUID-shaped id so one chat keeps one conversation.
 * Seed = the FIRST user message. CoursePilot resends the whole history every turn,
 * so the first user turn is the only part that stays byte-identical while the
 * conversation grows; seeding from a fixed 3-message prefix would rotate the id on
 * turn 3 and break §3.1 "same conversation ⇒ same X-Conversation-ID".
 */
export function deriveConversationId(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const first = list.find((m) => m?.role === 'user') ?? list[0];
  const seed = first
    ? `${first?.role ?? ''}:${typeof first?.content === 'string' ? first.content : JSON.stringify(first?.content ?? '')}`
    : '';
  const digest = createHash('sha256').update(seed.slice(0, 4096), 'utf8').digest();
  const b = Buffer.from(digest.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x40; // version 4
  b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/* ------------------------------------------------------------------ */
/* headers                                                             */
/* ------------------------------------------------------------------ */

/**
 * Full 18-line header set the official client sends. Only Authorization is a hard
 * gate, but sending everything keeps behavior identical to the official channel.
 */
export function buildChatHeaders({ credentials, conversationId, requestId, messageId, rootRequestId, extraHeaders, sendConversationHeaders = true }) {
  const headers = {
    Authorization: `Bearer ${credentials?.accessToken ?? ''}`,
    Accept: 'application/json, text/plain, */*',
    'Content-Type': JSON_TYPE,
    Origin: CONTRACT.ORIGIN,
    Referer: CONTRACT.REFERER,
    'User-Agent': CONTRACT.USER_AGENT,
    'X-Requested-With': 'XMLHttpRequest',
    'X-CodeBuddy-Request': '1',
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Type': 'WorkBuddy',
    'X-Product': 'WorkBuddy',
    'X-IDE-Version': CONTRACT.IDE_VERSION,
    'X-User-Id': credentials?.uid ?? '',
    'X-Domain': credentials?.domain ?? CONTRACT.DEFAULT_X_DOMAIN,
    'Accept-Encoding': 'identity',
  };
  if (sendConversationHeaders) {
    headers['X-Conversation-ID'] = conversationId;
    headers['X-Conversation-Request-ID'] = requestId;
    headers['X-Conversation-Message-ID'] = messageId;
    headers['X-Root-Request-ID'] = rootRequestId ?? requestId;
  }
  for (const [k, v] of Object.entries(extraHeaders ?? {})) {
    if (v !== undefined && v !== null) headers[k] = v;
  }
  return headers;
}

/** Build the per-request id triplet (§3.1): stable conversation id, fresh the rest. */
export function makeRequestIds({ messages, conversationId }) {
  const conv = conversationId || deriveConversationId(messages);
  return {
    conversationId: conv,
    requestId: randomUUID(),
    messageId: randomUUID(),
    rootRequestId: randomUUID(),
  };
}

/* ------------------------------------------------------------------ */
/* body rewrite (§5.1)                                                 */
/* ------------------------------------------------------------------ */

const ALLOWED_TOP_LEVEL = new Set([
  'model',
  'messages',
  'max_tokens',
  'temperature',
  'top_p',
  'tool_choice',
  'tools',
  'stop',
  'response_format',
  'stream',
]);

export class BodyError extends Error {
  constructor(message, param) {
    super(message);
    this.name = 'BodyError';
    this.param = param ?? null;
  }
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .join('');
  }
  return '';
}

function isBlankContent(content) {
  if (content === '' || content === null || content === undefined) return true;
  if (Array.isArray(content)) return content.length === 0 || content.every((p) => typeof p?.text === 'string' && p.text.trim() === '');
  return false;
}

/** R5: keep known tool_choice shapes, degrade everything else to "auto". */
export function normalizeToolChoice(choice) {
  if (choice === undefined || choice === null) return undefined;
  if (typeof choice === 'string') {
    const v = choice.toLowerCase();
    if (v === 'auto' || v === 'none' || v === 'required') return v;
    return 'auto';
  }
  if (typeof choice === 'object') {
    if (choice.type === 'function' && choice.function?.name) return { type: 'function', function: { name: String(choice.function.name) } };
    return 'auto';
  }
  return 'auto';
}

/** R6: wrap bare schemas so the upstream sees {type:"function",function:{...}}. */
export function normalizeToolSchemas(tools) {
  if (!Array.isArray(tools)) return undefined;
  return tools
    .map((t) => {
      if (!t || typeof t !== 'object') return null;
      if (t.type === 'function' && t.function?.name) {
        const fn = { ...t.function };
        if (!fn.parameters || typeof fn.parameters !== 'object') {
          fn.parameters = { type: 'object', properties: {} };
        }
        return { type: 'function', function: fn };
      }
      if (typeof t.name === 'string' && t.name) {
        return {
          type: 'function',
          function: {
            name: t.name,
            ...(t.description ? { description: String(t.description) } : {}),
            parameters: t.parameters && typeof t.parameters === 'object' ? t.parameters : { type: 'object', properties: {} },
          },
        };
      }
      return null;
    })
    .filter(Boolean);
}

/**
 * R1–R9: turn an OpenAI request into the shape the upstream accepts.
 * Throws BodyError (→ 400) on shapes that cannot be repaired.
 */
export function prepareChatBody(input, { systemPreamble = '', log } = {}) {
  if (!input || typeof input !== 'object') throw new BodyError('request body must be a JSON object', null);
  if (!Array.isArray(input.messages) || input.messages.length === 0) {
    throw new BodyError('messages must be a non-empty array', 'messages');
  }
  // The upstream happily answers a model-less request with its default model, which would
  // silently bill the wrong model. Require it explicitly (§8.3).
  const requestedModel = typeof input.model === 'string' ? input.model.trim() : '';
  if (requestedModel === '') {
    throw new BodyError('model is required', 'model');
  }

  const body = {};
  for (const k of ALLOWED_TOP_LEVEL) {
    if (input[k] !== undefined) body[k] = input[k];
  }
  // Accept the newer OpenAI alias before the whitelist drops it.
  if (body.max_tokens === undefined && input.max_completion_tokens !== undefined) {
    body.max_tokens = input.max_completion_tokens;
  }

  // R1: the bridge is SSE-only toward the upstream.
  body.stream = true;

  const messages = [];
  let droppedEmpty = 0;
  let bumpedAssistant = 0;

  for (const raw of input.messages) {
    if (!raw || typeof raw !== 'object') continue;
    const msg = { ...raw };
    // R2
    if (msg.role === 'developer') msg.role = 'system';
    // R7: replaying reasoning text makes the model echo its thoughts next turn.
    delete msg.reasoning_content;
    delete msg.reasoning;
    delete msg.reasoning_details;
    // Unknown message fields are noise; keep only the ones the upstream understands.
    for (const k of Object.keys(msg)) {
      if (!['role', 'content', 'name', 'tool_calls', 'tool_call_id', 'refusal', 'function_call'].includes(k)) delete msg[k];
    }
    if (isBlankContent(msg.content)) {
      droppedEmpty += 1;
      continue;
    }
    messages.push(msg);
  }

  if (messages.length === 0) throw new BodyError('all messages had empty content', 'messages');

  // R3: keep a system head so model behavior matches the official channel.
  const preamble = String(systemPreamble ?? '');
  if (preamble && messages[0]?.role !== 'system') {
    messages.unshift({ role: 'system', content: preamble });
    bumpedAssistant += 1;
  }

  // §5.3: some clients emit a trailing empty assistant turn; that would 400 (11133).
  while (messages.length > 1 && messages.at(-1)?.role === 'assistant' && isBlankContent(messages.at(-1)?.content)) {
    messages.pop();
    droppedEmpty += 1;
  }

  body.messages = messages;

  // R4 moved into the whitelist above: reasoning_effort / reasoning are not in
  // ALLOWED_TOP_LEVEL, so they can never reach the body and the old "delete if off"
  // lines were unreachable.

  // R5 / R6
  const choice = normalizeToolChoice(body.tool_choice);
  if (choice === undefined) delete body.tool_choice;
  else body.tool_choice = choice;

  const tools = normalizeToolSchemas(body.tools);
  if (tools === undefined || tools.length === 0) delete body.tools;
  else body.tools = tools;

  if (!body.tools && body.tool_choice) delete body.tool_choice;

  // R8: stream_options is not understood upstream; presence only adds noise.
  delete body.stream_options;

  if (Array.isArray(body.stop) && body.stop.length === 0) delete body.stop;
  if (typeof body.stop === 'string' && body.stop === '') delete body.stop;

  if (droppedEmpty || bumpedAssistant) {
    log?.debug?.('body_rewritten', { droppedEmpty, preambleAdded: bumpedAssistant > 0, messages: body.messages.length });
  }
  return body;
}

/* ------------------------------------------------------------------ */
/* error classification (§11)                                          */
/* ------------------------------------------------------------------ */

const GATE_RE = /(unauthorized|token format error|refresh token failed|invalid token|gateway|no permission)/i;

function errorBody({ status, message, type, code, param = null, upstream }) {
  return {
    status,
    body: {
      // F1: upstream prose can quote the Authorization header it rejected; scrub before it
      // ever becomes a client-visible field.
      error: { message: scrubSecrets(message), type, code, param },
      x_workbuddy: {
        upstream_status: upstream?.status ?? null,
        upstream_code: upstream?.upstreamCode ?? null,
        request_id: upstream?.requestId ?? null,
        retryable: Boolean(upstream?.retryable),
        ...(upstream?.retryAfter ? { retry_after: upstream.retryAfter } : {}),
      },
    },
  };
}

/**
 * Map an upstream failure to a bridge status + OpenAI-shaped body.
 * `ctx.refreshOutcome` lets a post-refresh 401 become a 502 (gate, not staleness).
 */
export function classifyUpstreamError({ status, contentType = '', text = '', headers, model = '', refreshOutcome = null }) {
  const isHtml = /text\/html/i.test(contentType) || /^\s*<(!doctype|html)/i.test(text);
  let parsed = null;
  if (!isHtml && text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  const upstreamCode = parsed?.code ?? null;
  const displayZh = parsed?.displayMsg?.zh ?? parsed?.display_msg?.zh ?? null;
  // F1: scrub at the source so every downstream template (message, log, x_workbuddy) is safe.
  const msg = scrubSecrets(String(parsed?.msg ?? parsed?.message ?? (isHtml ? `gateway ${status}` : text.slice(0, 200)) ?? ''));
  const requestId = parsed?.requestId ?? parsed?.request_id ?? null;
  const retryable = parsed?.retry_policy?.retry === true;
  const upstream = { status, upstreamCode, requestId, retryable, msg: msg.slice(0, 200) };

  if (status === 401 || status === 403) {
    // A 403 whose body is plain "forbidden" is an authorization decision, not a stale
    // token; only a gate-looking 401/403 means the credential is actually dead.
    const gate = status === 401 || isHtml || GATE_RE.test(text);
    if (!gate) {
      return errorBody({
        status: 403,
        message: `WorkBuddy 上游拒绝该请求（403）：${msg.slice(0, 200)}`,
        type: 'workbuddy_forbidden',
        code: 'upstream_403',
        upstream,
      });
    }
    if (refreshOutcome?.justRefreshed) {
      return errorBody({
        status: 502,
        message: `WorkBuddy 凭据被拒绝（刷新后仍 401，可能账号被风控）：${msg.slice(0, 200)}`,
        type: 'workbuddy_upstream_error',
        code: 'upstream_401_after_refresh',
        upstream,
      });
    }
    return errorBody({
      status: 401,
      message: `WorkBuddy 凭据失效，请在 WorkBuddy 客户端重新登录（桥已尝试刷新：${refreshOutcome?.summary ?? '未触发'}）：${msg.slice(0, 200)}`,
      type: 'workbuddy_credential_invalid',
      code: 'upstream_401',
      upstream,
    });
  }

  if (status === 429) {
    return errorBody({
      status: 429,
      message: scrubSecrets(displayZh || '') || msg || 'WorkBuddy 上游限流（429）',
      type: 'workbuddy_rate_limited',
      code: 'upstream_429',
      upstream: { ...upstream, retryAfter: headers?.['retry-after'] ?? null },
    });
  }

  if (status >= 500) {
    return errorBody({
      status: 502,
      message: `WorkBuddy 上游 ${status}：${msg.slice(0, 200)}`,
      type: 'workbuddy_upstream_error',
      code: `upstream_${status}`,
      upstream,
    });
  }

  if (status === 400) {
    if (upstreamCode === 11140) {
      return errorBody({
        status: 403,
        message: displayZh || '请求被上游策略拒绝',
        type: 'workbuddy_policy_rejected',
        code: 'upstream_11140',
        upstream,
      });
    }
    if (upstreamCode === 11115) {
      return errorBody({
        status: 400,
        message: `上下文超限：${msg.slice(0, 200)}`,
        type: 'workbuddy_context_too_long',
        code: 'upstream_11115',
        param: 'messages',
        upstream,
      });
    }
    if (upstreamCode === 11102 || upstreamCode === 11103 || upstreamCode === 11150) {
      return errorBody({
        status: 400,
        message: `模型 ${model || '(unknown)'} 不可用：${displayZh || msg.slice(0, 200)}`,
        type: 'workbuddy_model_unavailable',
        code: `upstream_${upstreamCode}`,
        param: 'model',
        upstream,
      });
    }
    if (upstreamCode === 11133) {
      return errorBody({
        status: 400,
        message: `请求形参错误：${msg.slice(0, 200)}`,
        type: 'workbuddy_bad_request',
        code: 'upstream_11133',
        param: parsed?.extError?.param ?? null,
        upstream,
      });
    }
    return errorBody({
      status: 400,
      message: displayZh || msg.slice(0, 200) || 'WorkBuddy 上游拒绝了该请求',
      type: 'workbuddy_bad_request',
      code: upstreamCode ? `upstream_${upstreamCode}` : 'upstream_400',
      param: parsed?.extError?.param ?? null,
      upstream,
    });
  }

  return errorBody({
    status: 502,
    message: `WorkBuddy 上游返回 ${status}：${msg.slice(0, 200)}`,
    type: 'workbuddy_upstream_error',
    code: `upstream_${status}`,
    upstream,
  });
}

/** Network-level failures: 504 for connect/timeout, 502 for a mid-body break. */
export function classifyTransportError(err, { headersSent = false } = {}) {
  const name = err?.name ?? '';
  const code = err?.cause?.code ?? err?.code ?? '';
  const msg = String(err?.message ?? err ?? 'unknown');
  const timedOut = name === 'TimeoutError' || name === 'AbortError' || /timeout/i.test(msg) || code === 'UND_ERR_CONNECT_TIMEOUT';
  const body = {
    error: {
      message: `WorkBuddy 上游不可达：${msg.slice(0, 200)}`,
      type: timedOut ? 'workbuddy_upstream_timeout' : 'workbuddy_upstream_unreachable',
      code: timedOut ? 'upstream_timeout' : 'upstream_network_error',
      param: null,
    },
    x_workbuddy: { upstream_status: null, upstream_code: code || null, partial: Boolean(headersSent) },
  };
  return { status: headersSent ? 502 : timedOut ? 504 : 502, body };
}

/* ------------------------------------------------------------------ */
/* catalog / meter                                                     */
/* ------------------------------------------------------------------ */

/** data.models from the personal catalog (Bearer required). */
export async function fetchModelCatalog({ credentials, signal }) {
  if (!credentials?.present) throw new Error('no_credential');
  const res = await fetch(`${CONTRACT.CHAT_HOST}${CONTRACT.MODELS_PATH}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${credentials.accessToken}`,
      Accept: 'application/json, text/plain, */*',
      'User-Agent': CONTRACT.USER_AGENT,
      Origin: CONTRACT.ORIGIN,
      Referer: CONTRACT.REFERER,
      'X-User-Id': credentials.uid,
      'X-Domain': credentials.domain,
      'X-Product': 'WorkBuddy',
      'X-IDE-Name': 'WorkBuddy',
      'X-IDE-Version': CONTRACT.IDE_VERSION,
    },
    signal: signal ?? AbortSignal.timeout(20000),
  });

  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`catalog_http_${res.status}`);
    err.status = res.status;
    err.text = text.slice(0, 500);
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('catalog_bad_json');
  }
  const models = parsed?.data?.models;
  if (!Array.isArray(models)) throw new Error('catalog_shape_unexpected');
  return {
    models,
    agents: Array.isArray(parsed?.data?.agents) ? parsed.data.agents : [],
    endpoint: parsed?.data?.endpoint ?? null,
    fetchedAt: Date.now(),
  };
}

/** /v3/config is anonymous; used for multiplier display when the token is dead. */
export async function fetchClientConfig({ signal } = {}) {
  const res = await fetch(`${CONTRACT.BILL_HOST}${CONTRACT.CONFIG_PATH}`, {
    method: 'GET',
    headers: { Accept: 'application/json, text/plain, */*', 'User-Agent': CONTRACT.USER_AGENT },
    signal: signal ?? AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`config_http_${res.status}`);
  const parsed = await res.json();
  return { raw: parsed, fetchedAt: Date.now() };
}

/** Meter: POST {} with Bearer. GET on the same path 404s. */
export async function fetchMeter({ credentials, signal }) {
  if (!credentials?.present) throw new Error('no_credential');
  const res = await fetch(`${CONTRACT.BILL_HOST}${CONTRACT.METER_PATH}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${credentials.accessToken}`,
      'Content-Type': JSON_TYPE,
      Accept: 'application/json, text/plain, */*',
      'User-Agent': CONTRACT.USER_AGENT,
      Origin: CONTRACT.ORIGIN,
      Referer: CONTRACT.REFERER,
      'X-User-Id': credentials.uid,
      'X-Domain': credentials.domain,
    },
    body: '{}',
    signal: signal ?? AbortSignal.timeout(20000),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`meter_http_${res.status}`);
    err.status = res.status;
    err.text = text.slice(0, 500);
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('meter_bad_json');
  }
  return parsed;
}

export function vaultDirFor(region = 'cn', root = defaultVaultRoot()) {
  return join(root, region);
}

export function vaultPathFor(accountId, { region = 'cn', root = defaultVaultRoot() } = {}) {
  const p = join(root, region, `${accountId}.json`);
  return existsSync(p) ? p : null;
}

export function vaultDirOf(path) {
  return dirname(path);
}
