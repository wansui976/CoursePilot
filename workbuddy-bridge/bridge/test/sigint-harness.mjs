#!/usr/bin/env node
// SIGINT harness: boots the real entrypoint, then delivers SIGINT the same way an
// interactive Ctrl+C does (Node dispatches OS signals through this very emit path).
// Used by smoke.mjs because Windows cannot deliver a catchable SIGINT through kill().
import { server } from '../src/index.mjs';

server.on('listening', () => {
  // Give the listen callback a tick to finish, then raise the signal.
  setTimeout(() => process.emit('SIGINT', 'SIGINT'), 150);
});
