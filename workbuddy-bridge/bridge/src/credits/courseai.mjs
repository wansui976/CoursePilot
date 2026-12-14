// Read-only view of CoursePilot's own llm_usage table (the "$" side of the HUD).
//
// This is a DIFFERENT currency from WorkBuddy credits: CoursePilot records USD cost per call,
// WorkBuddy bills credits. The HUD shows both and must never imply they are the same number.
//
// Rules held here:
//   • Open with readOnly:true. The app owns this file; a bridge write would be a corruption bug.
//   • Never create or migrate anything. Missing table / locked DB degrades to available:false.
//   • node:sqlite is optional — if the host Node lacks it, degrade instead of crashing the bridge.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function defaultCourseAiDbPath(env = process.env) {
  if (env.COURSEAI_DB_PATH) return env.COURSEAI_DB_PATH;
  const home = env.USERPROFILE || homedir();
  // Measured install path for the Tauri app (identifier dev.courseai.app).
  return join(home, 'AppData', 'Roaming', 'dev.courseai.app', 'courseai.db');
}

/** 9 task slots + course_cover, measured from a real DB. Used only for display grouping. */
export const KNOWN_LABELS = Object.freeze([
  'notes',
  'chapters',
  'summary',
  'quiz',
  'mindmap',
  'rag',
  'correction',
  'digest',
  'assistant',
  'course_cover',
]);

const CACHE_TTL_MS = 15_000;

let sqliteModule; // undefined = not tried, null = unavailable, object = loaded
async function loadSqlite(log) {
  if (sqliteModule !== undefined) return sqliteModule;
  try {
    sqliteModule = await import('node:sqlite');
  } catch (err) {
    sqliteModule = null;
    log?.warn?.('node_sqlite_unavailable', { error: String(err?.message ?? err) });
  }
  return sqliteModule;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Start of "this month" in Asia/Shanghai, as a ms epoch (the at column is ms). */
export function monthStartMs(nowMs = Date.now()) {
  const shifted = new Date(nowMs + 8 * 3600_000);
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth();
  return Date.UTC(y, m, 1) - 8 * 3600_000;
}

export function createCourseAiReader({ path = defaultCourseAiDbPath(), log, now = () => Date.now() } = {}) {
  let cache = null;

  async function open() {
    const mod = await loadSqlite(log);
    if (!mod?.DatabaseSync) {
      return { ok: false, reason: 'node_sqlite_unavailable', path };
    }
    if (!existsSync(path)) return { ok: false, reason: 'db_missing', path };
    try {
      const db = new mod.DatabaseSync(path, { readOnly: true });
      // The app runs in WAL mode; a read-only handle still needs a busy timeout so we wait
      // instead of failing when a write transaction is in flight.
      try {
        db.exec('PRAGMA busy_timeout = 3000');
      } catch {
        /* pragma is best-effort on a read-only handle */
      }
      return { ok: true, db };
    } catch (err) {
      return { ok: false, reason: 'db_open_failed', path, error: String(err?.message ?? err) };
    }
  }

  async function read() {
    const opened = await open();
    if (!opened.ok) return opened;
    const db = opened.db;
    try {
      const has = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='llm_usage'")
        .get();
      if (!has) return { ok: false, reason: 'table_missing', path };

      const columns = db.prepare('PRAGMA table_info(llm_usage)').all().map((c) => String(c.name));
      // Only SELECT what actually exists: an older build may lack cached_tokens / reasoning_tokens.
      const col = (name, fallback = '0') => (columns.includes(name) ? name : fallback);

      const monthStart = monthStartMs(now());
      const totals = db
        .prepare(
          `SELECT COUNT(*) AS calls,
                  COALESCE(SUM(cost_usd),0.0) AS cost
             FROM llm_usage WHERE at >= ?`,
        )
        .get(monthStart);

      const allTime = db
        .prepare('SELECT COUNT(*) AS calls, COALESCE(SUM(cost_usd),0.0) AS cost FROM llm_usage')
        .get();

      const todayStart = new Date(now() + 8 * 3600_000);
      todayStart.setUTCHours(0, 0, 0, 0);
      const todayMs = todayStart.getTime() - 8 * 3600_000;
      const today = db
        .prepare('SELECT COUNT(*) AS calls, COALESCE(SUM(cost_usd),0.0) AS cost FROM llm_usage WHERE at >= ?')
        .get(todayMs);

      const byLabel = db
        .prepare(
          `SELECT label,
                  COUNT(*) AS calls,
                  COALESCE(SUM(cost_usd),0.0) AS cost,
                  COALESCE(SUM(prompt_tokens),0) AS prompt_tokens,
                  COALESCE(SUM(${col('cached_tokens')}),0) AS cached_tokens,
                  COALESCE(SUM(completion_tokens),0) AS completion_tokens,
                  COALESCE(SUM(${col('reasoning_tokens')}),0) AS reasoning_tokens
             FROM llm_usage WHERE at >= ?
             GROUP BY label ORDER BY cost DESC`,
        )
        .all(monthStart);

      const byModel = db
        .prepare(
          `SELECT model, COUNT(*) AS calls, COALESCE(SUM(cost_usd),0.0) AS cost
             FROM llm_usage WHERE at >= ? GROUP BY model ORDER BY cost DESC`,
        )
        .all(monthStart);

      const byDay = db
        .prepare(
          `SELECT at, cost_usd FROM llm_usage WHERE at >= ? ORDER BY at ASC`,
        )
        .all(monthStart);

      const recent = db
        .prepare(
          `SELECT id, at, ${col('video_id', 'NULL')} AS video_id, ${col('course_id', 'NULL')} AS course_id,
                  label, model, prompt_tokens, ${col('cached_tokens')} AS cached_tokens,
                  completion_tokens, ${col('reasoning_tokens')} AS reasoning_tokens, cost_usd
             FROM llm_usage ORDER BY at DESC LIMIT 20`,
        )
        .all();

      let budget = null;
      try {
        const row = db.prepare("SELECT value FROM settings WHERE key = 'ai_monthly_budget_usd'").get();
        if (row && row.value !== null && String(row.value).trim() !== '') budget = num(row.value);
      } catch {
        budget = null;
      }

      // Bucket the month by Shanghai calendar day for the sparkline.
      const dayMap = new Map();
      for (const r of byDay) {
        const key = new Date(num(r.at) + 8 * 3600_000).toISOString().slice(0, 10);
        dayMap.set(key, (dayMap.get(key) ?? 0) + num(r.cost_usd));
      }
      const days = [...dayMap.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .map(([day, cost]) => ({ day, cost: Math.round(cost * 1e6) / 1e6 }));

      const monthCost = num(totals.cost);
      return {
        ok: true,
        path,
        currency: 'USD',
        month: {
          cost: Math.round(monthCost * 1e6) / 1e6,
          calls: num(totals.calls),
          startMs: monthStart,
          budget,
          budgetUsedRatio: budget && budget > 0 ? Math.round((monthCost / budget) * 1e4) / 1e4 : null,
          budgetRemain: budget ? Math.round((budget - monthCost) * 1e6) / 1e6 : null,
        },
        today: {
          cost: Math.round(num(today.cost) * 1e6) / 1e6,
          calls: num(today.calls),
        },
        allTime: { cost: Math.round(num(allTime.cost) * 1e6) / 1e6, calls: num(allTime.calls) },
        byLabel: byLabel.map((r) => ({
          label: String(r.label ?? ''),
          calls: num(r.calls),
          cost: Math.round(num(r.cost) * 1e6) / 1e6,
          prompt_tokens: num(r.prompt_tokens),
          cached_tokens: num(r.cached_tokens),
          completion_tokens: num(r.completion_tokens),
          reasoning_tokens: num(r.reasoning_tokens),
        })),
        byModel: byModel.map((r) => ({
          model: String(r.model ?? ''),
          calls: num(r.calls),
          cost: Math.round(num(r.cost) * 1e6) / 1e6,
        })),
        days,
        recent: recent.map((r) => ({
          id: num(r.id),
          at: num(r.at),
          label: String(r.label ?? ''),
          model: String(r.model ?? ''),
          video_id: r.video_id ?? null,
          course_id: r.course_id ?? null,
          prompt_tokens: num(r.prompt_tokens),
          cached_tokens: num(r.cached_tokens),
          completion_tokens: num(r.completion_tokens),
          reasoning_tokens: num(r.reasoning_tokens),
          cost_usd: Math.round(num(r.cost_usd) * 1e9) / 1e9,
        })),
        fetchedAt: new Date(now()).toISOString(),
      };
    } catch (err) {
      log?.warn?.('courseai_read_failed', { path, error: String(err?.message ?? err) });
      return { ok: false, reason: 'query_failed', path, error: String(err?.message ?? err) };
    } finally {
      try {
        db.close();
      } catch {
        /* already closed */
      }
    }
  }

  return {
    path,
    async get({ force = false } = {}) {
      const t = now();
      if (!force && cache && t - cache.atMs < CACHE_TTL_MS) return cache.value;
      const value = await read();
      cache = { atMs: t, value };
      return value;
    },
    invalidate() {
      cache = null;
    },
  };
}
