// Local usage ledger: in-memory ring buffer + append-only JSONL under ~/.workbuddy-bridge/.
//
// Why both: the ring buffer feeds the HUD instantly (and vanishes on restart, which is the
// privacy-friendly default), while the JSONL survives restarts so "today / last 7 days" still
// mean something. Nothing here ever stores prompt or completion text — only counts.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const RING_SIZE = 200;
/** Refuse to slurp a runaway ledger; aggregates stay correct for recent days, older ones cap out. */
const MAX_READ_BYTES = 8 * 1024 * 1024;

export function defaultLedgerPath(env = process.env) {
  if (env.WORKBUDDY_BRIDGE_USAGE) return env.WORKBUDDY_BRIDGE_USAGE;
  const home = env.USERPROFILE || homedir();
  return join(home, '.workbuddy-bridge', 'usage.jsonl');
}

function dayKeyShanghai(ms) {
  // Ledger days follow the user's wall clock (Asia/Shanghai), not UTC: a request at 23:30 must
  // count towards "today" for the user, not tomorrow.
  const d = new Date(ms + 8 * 3600_000);
  return d.toISOString().slice(0, 10);
}

function isFiniteNum(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

export function createLedger({ path = defaultLedgerPath(), log, now = () => Date.now() } = {}) {
  const ring = [];
  const byDay = new Map(); // 'YYYY-MM-DD' -> { credits, requests, prompt, completion, estimated }
  let totalCredits = 0;
  let totalRequests = 0;
  let loadedBytes = 0;
  let droppedLines = 0;

  function bump(entry) {
    const key = dayKeyShanghai(entry.ts);
    let day = byDay.get(key);
    if (!day) {
      day = { day: key, credits: 0, requests: 0, prompt: 0, completion: 0, estimated: 0, upstream: 0 };
      byDay.set(key, day);
    }
    day.credits += entry.credits;
    day.requests += 1;
    day.prompt += entry.prompt_tokens;
    day.completion += entry.completion_tokens;
    if (entry.estimated) day.estimated += 1;
    else day.upstream += 1;
  }

  /** Rehydrate aggregates from the tail of the ledger so the HUD is not blank after a restart. */
  function hydrate() {
    if (!existsSync(path)) return;
    let text;
    try {
      const size = statSync(path).size;
      if (size > MAX_READ_BYTES) {
        // Read only the tail; earlier days simply start from zero.
        const buf = readFileSync(path);
        text = buf.subarray(buf.length - MAX_READ_BYTES).toString('utf8');
        const nl = text.indexOf('\n');
        if (nl >= 0) text = text.slice(nl + 1);
      } else {
        text = readFileSync(path, 'utf8');
      }
      loadedBytes = Buffer.byteLength(text);
    } catch (err) {
      log?.warn?.('usage_ledger_unreadable', { path, error: String(err?.message ?? err) });
      return;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        droppedLines += 1;
        continue;
      }
      const entry = {
        ts: Number(rec.ts) || 0,
        model: String(rec.model ?? ''),
        prompt_tokens: Number(rec.prompt_tokens) || 0,
        completion_tokens: Number(rec.completion_tokens) || 0,
        credits: Number(rec.credits_est) || 0,
        estimated: rec.estimated !== false,
      };
      if (!entry.ts) continue;
      bump(entry);
      totalCredits += entry.credits;
      totalRequests += 1;
      ring.push({ ...rec, credits: entry.credits, estimated: entry.estimated });
      if (ring.length > RING_SIZE) ring.shift();
    }
    if (droppedLines > 0) log?.warn?.('usage_ledger_bad_lines', { path, droppedLines });
  }

  hydrate();

  return {
    path,
    /** Append one request. Never throws: a full disk must not break chat forwarding. */
    record({ ts = now(), model, prompt_tokens, completion_tokens, cached_tokens, reasoning_tokens, credits, credits_est, estimated, basis, request_id, conversation_id, latency_ms } = {}) {
      const creditValue = isFiniteNum(credits) ? credits : Number(credits_est);
      const entry = {
        ts: Number(ts) || now(),
        model: String(model ?? ''),
        prompt_tokens: Number(prompt_tokens) || 0,
        completion_tokens: Number(completion_tokens) || 0,
        cached_tokens: Number(cached_tokens) || 0,
        reasoning_tokens: Number(reasoning_tokens) || 0,
        credits_est: Number.isFinite(creditValue) ? Math.round(creditValue * 1e4) / 1e4 : null,
        estimated: estimated !== false,
        basis: String(basis ?? ''),
      };
      if (request_id) entry.request_id = String(request_id);
      if (conversation_id) entry.conversation_id = String(conversation_id);
      if (isFiniteNum(latency_ms)) entry.latency_ms = Math.round(latency_ms);

      ring.push(entry);
      if (ring.length > RING_SIZE) ring.shift();

      if (entry.credits_est !== null) {
        bump({ ...entry, credits: entry.credits_est });
        totalCredits += entry.credits_est;
        totalRequests += 1;
        try {
          mkdirSync(dirname(path), { recursive: true });
          appendFileSync(path, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
        } catch (err) {
          log?.warn?.('usage_ledger_append_failed', { path, error: String(err?.message ?? err) });
        }
      }
      return entry;
    },
    recent(limit = 20) {
      const n = Math.max(0, Math.min(RING_SIZE, Number(limit) || 20));
      return ring.slice(-n).reverse();
    },
    /** Aggregate the last `days` calendar days (Shanghai), newest first. */
    days(days = 7) {
      const want = Math.max(1, Math.min(90, Number(days) || 7));
      const out = [];
      const todayMs = now();
      for (let i = 0; i < want; i += 1) {
        const key = dayKeyShanghai(todayMs - i * 86_400_000);
        const day = byDay.get(key);
        out.push(
          day
            ? { ...day, credits: Math.round(day.credits * 1e4) / 1e4 }
            : { day: key, credits: 0, requests: 0, prompt: 0, completion: 0, estimated: 0, upstream: 0 },
        );
      }
      return out;
    },
    totals() {
      return {
        requests: totalRequests,
        credits: Math.round(totalCredits * 1e4) / 1e4,
        loadedBytes,
        droppedLines,
        ringSize: ring.length,
      };
    },
    today() {
      const key = dayKeyShanghai(now());
      const day = byDay.get(key);
      return day
        ? { ...day, credits: Math.round(day.credits * 1e4) / 1e4 }
        : { day: key, credits: 0, requests: 0, prompt: 0, completion: 0, estimated: 0, upstream: 0 };
    },
  };
}

export { dayKeyShanghai };
