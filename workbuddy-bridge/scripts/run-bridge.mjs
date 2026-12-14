// Launcher wrapper around the bridge entry point.
//
// Why this file exists:
//   * `start /b` children die when the launching cmd exits (verified on this box), so the
//     bridge must run in the FOREGROUND of a hidden host process that stays alive as its
//     parent. This wrapper is that foreground command.
//   * The bridge itself never records its PID, so a wrapper is the only place we can write
//     one without touching bridge/src/. stop-bridge.cmd prefers this PID and falls back to
//     netstat when the file is missing or stale.
//   * Silent mode has no console, so stderr must also land in bridge.log. PowerShell's
//     Tee-Object writes UTF-16 and would corrupt the JSON-lines log, so the mirror is done
//     here in-process with raw UTF-8 appends.
//
// Usage (as the foreground child of start-bridge.cmd / start-bridge-silent.cmd):
//   node scripts/run-bridge.mjs
// Environment (all optional, defaults come from scripts\_paths.cmd):
//   WB_PIDFILE   absolute path of the PID file to write ('' disables)
//   WB_LOG       absolute path of the log file to append to ('' disables mirroring)

import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENTRY = resolve(HERE, '..', 'bridge', 'src', 'index.mjs');

const pidFile = process.env.WB_PIDFILE || '';
let logFile = process.env.WB_LOG || '';

function ensureDir(file) {
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
  } catch {
    /* best effort */
  }
}

/* If config.json already asks the logger to append to this very file, skip the mirror —
 * otherwise every line would be written twice. */
function configLogPath() {
  try {
    const p = process.env.WORKBUDDY_BRIDGE_CONFIG
      || resolve(homedir(), '.workbuddy-bridge', 'config.json');
    const cfg = JSON.parse(readFileSync(p, 'utf8'));
    const f = cfg?.log?.file;
    return typeof f === 'string' && f.trim() ? resolve(f) : '';
  } catch {
    return '';
  }
}
if (logFile && configLogPath() === resolve(logFile)) logFile = '';

/* PID file: written before the bridge imports so `stop` works even if import fails. */
if (pidFile) {
  ensureDir(pidFile);
  try {
    writeFileSync(pidFile, String(process.pid), 'ascii');
  } catch (err) {
    process.stderr.write(
      `${JSON.stringify({ ts: new Date().toISOString(), level: 'warn', event: 'pidfile_write_failed', path: pidFile, error: String(err?.message ?? err) })}\n`,
    );
  }
  const cleanup = () => {
    try {
      rmSync(pidFile, { force: true });
    } catch {
      /* already gone */
    }
  };
  process.on('exit', cleanup);
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
}

/* Mirror stderr into bridge.log as raw UTF-8 bytes. */
if (logFile) {
  ensureDir(logFile);
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, encoding, callback) => {
    try {
      appendFileSync(logFile, chunk, typeof encoding === 'string' ? encoding : undefined);
    } catch {
      /* the log file is best-effort; never let it break a request */
    }
    return write(chunk, encoding, callback);
  };
  process.stderr.write(
    `${JSON.stringify({ ts: new Date().toISOString(), level: 'info', event: 'launcher_start', pid: process.pid, entry: ENTRY, log: logFile })}\n`,
  );
}

process.on('uncaughtException', (err) => {
  process.stderr.write(
    `${JSON.stringify({ ts: new Date().toISOString(), level: 'error', event: 'launcher_uncaught', error: String(err?.stack ?? err) })}\n`,
  );
  process.exit(1);
});

await import(pathToFileURL(ENTRY).href);
