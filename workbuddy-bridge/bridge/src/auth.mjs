// Local auth: loopback may omit Authorization; everything else must present the local token.
// Browser-origin requests are held to a stricter rule: a cross-site page must never be able
// to drive the bridge even though its TCP connection arrives from 127.0.0.1 (F4).
import { timingSafeEqual } from 'node:crypto';

export function isLoopback(remoteAddress) {
  if (!remoteAddress) return false;
  let addr = String(remoteAddress);
  if (addr.startsWith('::ffff:')) addr = addr.slice(7);
  if (addr === '::1' || addr === 'localhost') return true;
  return isLoopbackV4(addr);
}

/** 127/8 exactly: four numeric octets, first is 127. Never a prefix test. */
function isLoopbackV4(addr) {
  const parts = addr.split('.');
  if (parts.length !== 4) return false;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return false;
    const n = Number(p);
    if (n > 255) return false;
  }
  return Number(parts[0]) === 127;
}

/**
 * True when the configured bind address accepts connections from off this machine.
 * Node treats '' as "all interfaces", so an empty host is exposed too — the one value
 * that most looks like "nothing configured" is the widest bind there is.
 */
export function isExposedBind(host) {
  const h = String(host ?? '').trim().toLowerCase();
  if (h === '') return true;
  if (h === '0.0.0.0' || h === '::' || h === '[::]' || h === '*') return true;
  return !(h === 'localhost' || h === '::1' || h === '[::1]' || isLoopbackV4(h));
}

/**
 * True when an Origin header points at this machine. Everything else — including
 * null and file:// (which serialize to "null") — is treated as foreign.
 */
export function isLocalOrigin(origin) {
  if (typeof origin !== 'string' || origin === '') return false;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '[::1]') return true;
  return isLoopbackV4(host);
}

/** Echo an Origin back only when it is local; never wildcard when a browser is involved. */
export function corsOriginFor(req) {
  const origin = req?.headers?.origin;
  return isLocalOrigin(origin) ? origin : '';
}

/**
 * The only CORS header set this project emits. A wildcard would let any page read
 * responses, so the origin is echoed back and only for local origins.
 */
export function corsHeadersFor(req, enabled) {
  if (!enabled) return {};
  const origin = corsOriginFor(req);
  if (!origin) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization,Content-Type,anthropic-version,x-api-key,x-requested-with',
    'Access-Control-Expose-Headers': '*',
    'Access-Control-Max-Age': '86400',
  };
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return timingSafeEqual(ba, bb);
}

/** Extract the bearer value from an Authorization header, or '' when absent/malformed. */
export function bearerOf(req) {
  const raw = req?.headers?.authorization;
  if (typeof raw !== 'string') return '';
  const m = /^Bearer[ \t]+(.+)$/i.exec(raw.trim());
  return m ? m[1].trim() : '';
}

/**
 * allow(req): loopback with empty auth passes; loopback with a wrong token still fails
 * (a client that sent something clearly meant to be checked); non-loopback always needs the token.
 *
 * F4: when the request carries an Origin that is not local, the token is mandatory even
 * from loopback — otherwise any web page could POST through the browser to burn credits.
 */
export function allow(req, localToken) {
  const provided = bearerOf(req);
  const token = String(localToken ?? '');
  const origin = req?.headers?.origin;
  const foreignOrigin = typeof origin === 'string' && origin !== '' && !isLocalOrigin(origin);

  if (isLoopback(req?.socket?.remoteAddress)) {
    if (foreignOrigin) {
      if (token && safeEqual(provided, token)) return { ok: true, mode: 'loopback-origin-token' };
      return {
        ok: false,
        mode: 'loopback-foreign-origin',
        reason: provided === '' ? 'missing_local_token' : 'invalid_local_token',
      };
    }
    if (provided === '') return { ok: true, mode: 'loopback-anonymous' };
    if (token && safeEqual(provided, token)) return { ok: true, mode: 'loopback-token' };
    return { ok: false, mode: 'loopback-bad-token', reason: 'invalid_local_token' };
  }
  if (token && safeEqual(provided, token)) return { ok: true, mode: 'remote-token' };
  return {
    ok: false,
    mode: 'remote-denied',
    reason: provided === '' ? 'missing_local_token' : 'invalid_local_token',
  };
}

/** 401 body in OpenAI error shape. */
export function unauthorizedBody(reason) {
  return {
    error: {
      message:
        reason === 'missing_local_token'
          ? 'Missing local Authorization bearer. Use the localToken from ~/.workbuddy-bridge/config.json.'
          : 'Invalid local Authorization bearer (localToken mismatch).',
      type: 'workbuddy_local_auth',
      code: reason,
      param: null,
    },
  };
}
