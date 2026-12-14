// Keeps the bridge alive.
//
// Why: the bridge died silently on 2026-12-10 20:44 (last log line was a successful
// 200; no crash, no launcher_uncaught, no shutdown event) and every node.exe on the box
// was gone at the same time, so it was killed from outside rather than crashed. Nothing
// inside the bridge can log that, and nothing inside it can recover from it either.
// This wrapper polls /healthz and re-launches the bridge when the probe fails.
//
// It supervises by health, not by child exit: a wedged-but-alive bridge is as broken as a
// dead one, and the probe catches both.
//
// Two watchdogs must never run at once, or a single outage gets two bridges racing for
// port 8797. A lock file holding the owner's PID enforces that; a lock whose PID is dead
// is reclaimed.
//
// Usage: node scripts/watchdog.mjs
// Env (defaults come from scripts/_paths.cmd when launched through it):
//   WB_PORT    port the bridge listens on          (default 8797)
//   WB_NODE    node executable to relaunch with
//   WB_STATE   state directory holding the pidfile (default %USERPROFILE%\.workbuddy-bridge)

import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const ENTRY = resolve(HERE, 'run-bridge.mjs');

const PORT = Number(process.env.WB_PORT || 8797);
const STATE = process.env.WB_STATE || resolve(homedir(), '.workbuddy-bridge');
const PIDFILE = resolve(STATE, 'bridge.pid');
const LOGFILE = resolve(STATE, 'watchdog.log');
const LOCKFILE = resolve(STATE, 'watchdog.lock');
const NODE = process.env.WB_NODE || process.execPath;

const PROBE_TIMEOUT_MS = 4000;
const TICK_MS = 10000;
const FAILS_BEFORE_RESTART = 2;
const BACKOFF_MS = 15000;

let child = null;
let fails = 0;
let lastRestart = 0;

/* Hidden processes have nowhere to print, so the log file is the only evidence of what
   the watchdog did. Append-only JSON lines, same shape as bridge.log. */
function note(event, extra = {}) {
  const line = `${JSON.stringify({ ts: new Date().toISOString(), event, ...extra })}\n`;
  try {
    mkdirSync(STATE, { recursive: true });
    appendFileSync(LOGFILE, line);
  } catch {
    /* a broken log must never stop supervision */
  }
  try {
    process.stdout.write(line);
  } catch {
    /* no stdout under wscript/Start-Process */
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function acquireLock() {
  try {
    mkdirSync(STATE, { recursive: true });
    if (existsSync(LOCKFILE)) {
      const held = Number(readFileSync(LOCKFILE, 'utf8').trim());
      if (pidAlive(held) && held !== process.pid) {
        return { ok: false, holder: held };
      }
      note('watchdog_lock_stale', { holder: held });
    }
    writeFileSync(LOCKFILE, String(process.pid), 'ascii');
    return { ok: true };
  } catch (err) {
    note('watchdog_lock_error', { error: String(err?.message ?? err) });
    return { ok: false, holder: null };
  }
}

function releaseLock() {
  try {
    const held = Number(readFileSync(LOCKFILE, 'utf8').trim());
    if (held === process.pid) rmSync(LOCKFILE, { force: true });
  } catch {
    /* nothing to release */
  }
}

async function healthy() {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS);
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/healthz`, { signal: ac.signal });
    if (!r.ok) return false;
    const j = await r.json();
    return j?.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

function killChild() {
  if (child && child.exitCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
  child = null;
  // A SIGKILLed launcher never runs its exit handler, so the pidfile it wrote survives and
  // would point stop-bridge.cmd at a dead (or reused) PID.
  if (existsSync(PIDFILE)) {
    try {
      rmSync(PIDFILE, { force: true });
    } catch {
      /* best effort */
    }
  }
}

function launch() {
  if (!existsSync(ENTRY)) {
    note('watchdog_entry_missing', { entry: ENTRY });
    return;
  }
  note('watchdog_spawn', { node: NODE, entry: ENTRY, port: PORT });
  child = spawn(NODE, [ENTRY], {
    cwd: ROOT,
    env: { ...process.env, WB_PIDFILE: PIDFILE, WB_LOG: resolve(STATE, 'bridge.log') },
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true,
  });
  child.on('exit', (code, signal) => {
    note('watchdog_child_exit', { code, signal });
    child = null;
  });
  child.on('error', (err) => {
    note('watchdog_spawn_error', { error: String(err?.message ?? err) });
    child = null;
  });
}

async function tick() {
  const ok = await healthy();
  if (ok) {
    if (fails > 0) note('watchdog_recovered', { afterProbeFailures: fails });
    fails = 0;
    return;
  }
  fails++;
  note('watchdog_probe_failed', { consecutive: fails, port: PORT });
  if (fails < FAILS_BEFORE_RESTART) return;
  if (Date.now() - lastRestart < BACKOFF_MS) {
    note('watchdog_backoff', { sinceLastRestartMs: Date.now() - lastRestart });
    return;
  }
  lastRestart = Date.now();
  fails = 0;
  killChild();
  launch();
}

const lock = acquireLock();
if (!lock.ok) {
  note('watchdog_already_running', { holder: lock.holder, self: process.pid });
  process.exit(0);
}

note('watchdog_start', { port: PORT, state: STATE, node: NODE });
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    note('watchdog_stop', { signal: sig });
    killChild();
    releaseLock();
    process.exit(0);
  });
}
process.on('exit', releaseLock);

// Immediate first tick so a bridge that is already down comes back within seconds of the
// watchdog starting, not one full interval later.
await tick();
setInterval(() => {
  tick().catch((err) => note('watchdog_tick_error', { error: String(err?.message ?? err) }));
}, TICK_MS);
