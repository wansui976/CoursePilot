// Secret scrubbing for anything that can leave the process: HTTP error bodies and logs.
// Deliberately pattern-based (not key-based) so a token embedded mid-sentence is caught.

export const REDACTED = '<redacted>';

// "Bearer <credential>" — the whole credential is replaced, not just the word. The value
// must actually look like a credential: prose such as "Bearer authentication scheme"
// names the scheme and must survive intact (M1).
const BEARER_RE = /\bBearer\s+([A-Za-z0-9._~+/=-]{6,})/gi;

// Base64url that starts with "eyJ" is a JSON header/payload — a JWT, or a truncated one.
// Requiring three parts with a long signature (the old rule) let a wrapped or clipped token
// through: copying a token out of a terminal often drops the signature line entirely.
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{3,})+/g;

// key = value / "key":"value" forms, including header names like x-refresh-token.
const ASSIGN_RE =
  /\b(access[-_]?token|refresh[-_]?token|api[-_]?key|apikey|secret|password|authorization|local[-_]?token|credential)("?\s*[:=]\s*"?)([^"'\s,;&}]{4,})/gi;

// Header-shaped echoes (`authorization: …`, `x-api-key: …`, `cookie: …`). These are never
// prose, so the value is masked unconditionally — a short or lowercase secret still counts (F-REDACT-1).
// The optional scheme word keeps `Basic <b64>` / `Bearer <tok>` from leaving the payload behind.
const HEADER_RE =
  /\b(proxy[-_]?authorization|authorization|x-api-key|api-key|apikey|cookie|set-cookie|x-access-token|x-refresh-token|x-auth-token)\s*:\s*(?:(?:basic|bearer|digest|negotiate|token)\s+)?([^\s"',;}]{4,})/gi;

/** A bare member expression (`req.body.password`) is a code reference, not a leaked value. */
const CODE_REF_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/;

/**
 * Credential-shaped: long enough, carries a digit/symbol a plain English word lacks, or is
 * not plain lowercase prose (`SECRETSECRETSECRET` is a credential, `authentication scheme` is not).
 */
function looksLikeCredential(value) {
  if (value.length >= 20) return true;
  if (/\d/.test(value)) return true;
  if (/[._~+/=-]/.test(value)) return true;
  return /[A-Z]/.test(value) && !/\s/.test(value);
}

/**
 * Mask credentials inside an arbitrary string.
 * Returns the input unchanged for non-strings so it can be used inline.
 */
export function scrubSecrets(input) {
  if (typeof input !== 'string' || input.length === 0) return input;
  const out = input
    .replace(HEADER_RE, (_m, key) => `${key}: ${REDACTED}`)
    .replace(BEARER_RE, (m, value) => (looksLikeCredential(value) ? `Bearer ${REDACTED}` : m))
    .replace(JWT_RE, REDACTED)
    .replace(ASSIGN_RE, (m, key, sep, value) => {
      if (!looksLikeCredential(value)) return m;
      if (CODE_REF_RE.test(value) && !/\d/.test(value)) return m;
      return `${key}${sep}${REDACTED}`;
    });
  // Header-shaped echoes such as "x-refresh-token: <value>" need a second pass because the
  // key pattern above anchors on a word boundary before the "x-" prefix.
  return out.replace(
    /\bx-(access|refresh|auth)-token\s*:\s*([^\s"',;}]{4,})/gi,
    (_m, kind) => `x-${kind}-token: ${REDACTED}`,
  );
}

/** True when the string contains something that looks like a live credential. */
export function looksSecret(input) {
  if (typeof input !== 'string' || input.length === 0) return false;
  return scrubSecrets(input) !== input;
}
