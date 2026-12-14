#!/usr/bin/env node
// One-time copy of DSH-managed WorkBuddy vault files into the bridge's own vault.
// Never overwrites: existing files in the destination win, so re-running is safe.
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const home = process.env.USERPROFILE || homedir();
const src = process.env.WORKBUDDY_LEGACY_VAULT || join(home, '.dsh', 'workbuddy-vault');
const dst = process.env.WORKBUDDY_VAULT_ROOT || join(home, '.workbuddy-bridge', 'vault');
const regions = ['cn', 'global'];

const copied = [];
const skipped = [];
const errors = [];

for (const region of regions) {
  const srcDir = join(src, region);
  if (!existsSync(srcDir)) continue;
  const dstDir = join(dst, region);
  mkdirSync(dstDir, { recursive: true });
  for (const f of readdirSync(srcDir)) {
    if (!f.endsWith('.json')) continue;
    const from = join(srcDir, f);
    const to = join(dstDir, f);
    if (existsSync(to)) {
      skipped.push(`${region}/${f}`);
      continue;
    }
    try {
      cpSync(from, to);
      copied.push(`${region}/${f}`);
    } catch (err) {
      errors.push(`${region}/${f}: ${err?.message ?? err}`);
    }
  }
}

process.stdout.write(`${JSON.stringify({ src, dst, copied, skipped, errors }, null, 2)}\n`);
