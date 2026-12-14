// Structured logging: JSON lines to stderr, optional append-only file.
// Rule: never print accessToken / refreshToken / localToken in clear text.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { scrubSecrets } from './redact.mjs';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

const SECRET_KEY_RE = /(token|authorization|cookie|secret|password|apikey|api_key)/i;
const JWT_RE = /^eyJ[A-Za-z0-9_-]{10,}/;

/** Keep first 4 / last 4 characters so a token can still be correlated in logs. */
export function mask(value) {
  if (typeof value !== 'string' || value.length === 0) return value;
  if (value.length <= 12) return '…';
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

function sanitizeValue(key, value) {
  if (typeof value === 'string') {
    if (SECRET_KEY_RE.test(key) || JWT_RE.test(value)) return mask(value);
    // F2: key-name matching misses credentials embedded in a sentence
    // ("upstream said bearer=Bearer xxx"); scrub by pattern too.
    return scrubSecrets(value);
  }
  if (Array.isArray(value)) return value.map((v) => sanitizeValue(key, v));
  if (value && typeof value === 'object') return sanitizeObject(value);
  return value;
}

export function sanitizeObject(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj ?? {})) out[k] = sanitizeValue(k, v);
  return out;
}

export function createLogger({ level = 'info', file = '' } = {}) {
  const min = LEVELS[level] ?? 20;
  // One oversized field (an upstream HTML body echoed into a warning) otherwise turns a log
  // line into megabytes of noise with no added diagnostic value (F-LOG-1).
  const MAX_LINE = 8192;
  const MAX_FIELD = 1024;

  function truncate(value) {
    if (typeof value === 'string') {
      return value.length > MAX_FIELD ? `${value.slice(0, MAX_FIELD)}…[+${value.length - MAX_FIELD}]` : value;
    }
    if (Array.isArray(value)) return value.slice(0, 32).map(truncate);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = truncate(v);
      return out;
    }
    return value;
  }

  function emit(lvl, event, fields) {
    if ((LEVELS[lvl] ?? 20) < min) return;
    let line;
    try {
      line = JSON.stringify({ ts: new Date().toISOString(), level: lvl, event, ...truncate(sanitizeObject(fields ?? {})) });
    } catch {
      line = JSON.stringify({ ts: new Date().toISOString(), level: lvl, event, note: 'unserializable_fields' });
    }
    if (line.length > MAX_LINE) line = `${line.slice(0, MAX_LINE)}…[truncated ${line.length - MAX_LINE}]`;
    try {
      process.stderr.write(`${line}\n`);
    } catch {
      /* stderr closed; nothing else to do */
    }
    if (file) {
      try {
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(file, `${line}\n`);
      } catch {
        /* log file is best-effort */
      }
    }
  }

  return {
    level: min,
    mask,
    debug: (event, fields) => emit('debug', event, fields),
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
    child: (extra) => {
      const scoped = (event, fields) => emit('info', event, { ...extra, ...(fields ?? {}) });
      return {
        level: min,
        mask,
        debug: (event, fields) => emit('debug', event, { ...extra, ...(fields ?? {}) }),
        info: scoped,
        warn: (event, fields) => emit('warn', event, { ...extra, ...(fields ?? {}) }),
        error: (event, fields) => emit('error', event, { ...extra, ...(fields ?? {}) }),
      };
    },
  };
}
