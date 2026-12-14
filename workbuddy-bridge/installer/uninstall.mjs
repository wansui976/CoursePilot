#!/usr/bin/env node
/**
 * uninstall.mjs —— 撤销 WorkBuddy 注入，把 CoursePilot 恢复到注入之前的配置。
 *
 * 两条路径，优先精确的那条：
 *   A. 清单还原（默认）：读 installer/.state/original-<hash>.json（这个库首次注入前
 *      抓的原值），只把 llm_profiles / llm_task_routing / llm_key_<id> 写回；
 *      库原本没有的 key 会被删掉。
 *   B. 整库还原（--backup-file）：直接用 <db>.wb-backup-<ts> 覆盖整库，最粗暴但最彻底。
 *
 * 用法：
 *   node uninstall.mjs                    # 打印计划（需要 --yes 才写）
 *   node uninstall.mjs --yes              # 按清单还原
 *   node uninstall.mjs --yes --backup-file "…/courseai.db.wb-backup-20261210-120000"
 *   node uninstall.mjs --list             # 列出可用的备份与清单
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {
  DEFAULT_PORT, PROFILE_ID, ScriptError, UsageError,
  banner, c, defaultDbPath, kv, ok, parseArgs, runDbOp, warn,
} from './_shared.mjs';

const SPEC = {
  db: 'string', 'profile-id': 'string', 'state-dir': 'string',
  'backup-file': 'string', manifest: 'string',
  'dry-run': 'boolean', yes: 'boolean', force: 'boolean', json: 'boolean',
  list: 'boolean', help: 'boolean',
};

const BACKUP_TAG = '.wb-backup-';

function usage() {
  console.log(`
CoursePilot × WorkBuddy 卸载 / 回滚

  node uninstall.mjs [选项]

  --db <path>           courseai.db 路径（默认 %APPDATA%\\dev.courseai.app\\courseai.db）
  --profile-id <id>     要撤的 profile id（默认 ${PROFILE_ID}；卸载只看这个 id）
  --state-dir <path>    清单目录（默认 installer/.state）
  --manifest <path>     指定清单（默认优先本库的 original-<hash>.json，其次本库的 runs/*.json）
  --backup-file <path>  整库还原：用这份 .wb-backup-* 覆盖整库
  --list                只列出可用的清单与备份
  --dry-run             只打印将要还原成什么
  --yes                 确认写入（不加只打印计划）
  --force               跳过「应用在跑 / 库被占用」的拦截
  --json                输出一行 JSON
  -h, --help            本帮助

退出码：0 成功 / 1 失败 / 2 前置条件拦截 / 3 等待 --yes
`);
}

function stateDirFor(flags, db) {
  return flags['state-dir'] || path.join(path.dirname(new URL(import.meta.url).pathname
    .replace(/^\/([A-Za-z]:)/, '$1')), '.state');
}

function listArtifacts(db, stateDir) {
  const dir = path.dirname(db);
  const base = path.basename(db);
  let backups = [];
  try {
    backups = readdirSync(dir)
      .filter((n) => n.startsWith(base + BACKUP_TAG)
                     && !n.endsWith('-wal') && !n.endsWith('-shm'))
      .map((n) => {
        const p = path.join(dir, n);
        const st = statSync(p);
        return { path: p, bytes: st.size, mtime: st.mtime.toISOString() };
      })
      .sort((a, b) => (a.mtime < b.mtime ? 1 : -1));
  } catch { /* 目录读不到就空 */ }

  /* 清单按库隔离（original-<hash>.json）——只列属于这个库的 */
  const target = path.resolve(db).toLowerCase();
  const belongs = (p) => {
    try {
      const man = JSON.parse(readFileSync(p, 'utf8'));
      if (!man?.db) return false;
      return path.resolve(man.db).toLowerCase() === target;
    } catch { return false; }
  };

  const manifests = [];
  let names = [];
  try { names = readdirSync(stateDir); } catch { names = []; }
  for (const n of names.filter((x) => x.startsWith('original') && x.endsWith('.json')).sort()) {
    const p = path.join(stateDir, n);
    if (belongs(p)) manifests.push({ path: p, kind: 'original' });
  }
  const runsDir = path.join(stateDir, 'runs');
  try {
    for (const n of readdirSync(runsDir).sort().reverse()) {
      if (!n.endsWith('.json')) continue;
      const p = path.join(runsDir, n);
      if (belongs(p)) manifests.push({ path: p, kind: 'run' });
    }
  } catch { /* 无 runs */ }

  /* 别的库留下的清单只做汇总提示，不当成本库的回滚材料 */
  let foreign = 0;
  try {
    foreign = readdirSync(runsDir).filter((n) => n.endsWith('.json')
      && !belongs(path.join(runsDir, n))).length;
  } catch { foreign = 0; }

  return { backups, manifests, foreignRunManifests: foreign };
}

function showArtifacts(art) {
  banner('可用的回滚材料');
  if (!art.manifests.length) {
    console.log(c.dim('  (没有清单)'));
  }
  for (const m of art.manifests) {
    console.log(`  ${m.kind === 'original' ? c.green('原值') : c.dim('留档')}  ${m.path}`);
  }
  console.log('');
  if (!art.backups.length) {
    console.log(c.dim('  (没有整库备份)'));
  }
  for (const b of art.backups) {
    console.log(`  ${c.dim('备份')}  ${b.mtime}  ${(b.bytes / 1048576).toFixed(1)} MB  ${b.path}`);
  }
  if (art.foreignRunManifests) {
    console.log(c.dim(`\n  （另有 ${art.foreignRunManifests} 份别的库的留档，与本库无关，已忽略）`));
  }
  console.log('');
}

async function main(argv) {
  const flags = parseArgs(argv, SPEC, { h: 'help', y: 'yes', n: 'dry-run' });
  if (flags.help) { usage(); return 0; }

  const json = Boolean(flags.json);
  const log = json ? { warn() {} } : { warn: (m) => warn(m) };
  const db = path.resolve(flags.db || defaultDbPath());
  const stateDir = stateDirFor(flags, db);
  const profileId = flags['profile-id'] ?? PROFILE_ID;

  if (!existsSync(db)) {
    throw new ScriptError(`数据库不存在：${db}`, 1, { stage: 'db' });
  }

  const artifacts = listArtifacts(db, stateDir);
  if (flags.list) {
    if (json) {
      process.stdout.write(JSON.stringify({ ok: true, db, stateDir, ...artifacts }) + '\n');
      return 0;
    }
    showArtifacts(artifacts);
    return 0;
  }

  /* 应用 / 锁 拦截（--force 可跳过；dry-run 只读探一次，不拦截） */
  {
    const inspect = await runDbOp({ db, stateDir, args: ['inspect'] });
    const snap = inspect.result;
    if (!snap) throw enrich(inspect, '读取库状态');
    if (!flags['dry-run'] && snap.appRunning?.length && !flags.force) {
      const names = snap.appRunning.map((p) => `${p.image}(${p.pid})`).join(', ');
      throw new ScriptError(
        `CoursePilot 正在运行：${names}\n  请先完全退出（托盘也要退）。`, 2,
        { stage: 'app_running', processes: snap.appRunning });
    }
    if (!flags['dry-run'] && snap.locked && !flags.force) {
      throw new ScriptError('数据库被占用，确认已退出后可用 --force。', 2, { stage: 'db_locked' });
    }
    if (!flags.force && (snap.sidecar?.['-wal'] || snap.sidecar?.['-shm']) && !json) {
      warn('检测到 courseai.db-wal / -shm：库正以 WAL 方式被打开，建议先完全退出 course-ai.exe。');
    }
  }

  /* ---------------- 路径 B：整库还原 ---------------- */
  if (flags['backup-file']) {
    const file = path.resolve(flags['backup-file']);
    if (!existsSync(file)) {
      throw new ScriptError(`备份不存在：${file}`, 1, { stage: 'restore_file' });
    }
    if (json && flags['dry-run']) {
      process.stdout.write(JSON.stringify({ ok: true, dryRun: true, mode: 'file', db, file }) + '\n');
      return 0;
    }
    if (!flags['dry-run']) {
      banner('整库还原');
      kv('数据库', db);
      kv('从备份', file);
      console.log(c.dim('  整库覆盖 —— 注入之后你在 CoursePilot 里改的所有设置都会一起回退。\n'));
    }
    if (!flags['dry-run'] && !flags.yes) {
      if (json) { process.stdout.write(JSON.stringify({ ok: false, needConfirm: true, mode: 'file' }) + '\n'); return 3; }
      warn('尚未执行。确认后加 --yes。\n');
      return 3;
    }
    const r = await runDbOp({
      db, stateDir,
      args: ['restore-file', '--backup-file', file, ...(flags.force ? ['--force'] : [])],
    });
    if (!r.result?.ok) throw enrich(r, '整库还原');
    if (json) {
      process.stdout.write(JSON.stringify({ ok: true, mode: 'file', ...r.result }) + '\n');
      return 0;
    }
    ok(`整库已还原（${r.result.settingsRows} 行 settings）`);
    kv('还原前快照', r.result.safetyCopy || '-');
    return 0;
  }

  /* ---------------- 路径 A：按清单精确还原 ---------------- */
  const manifestArg = flags.manifest ? ['--manifest', path.resolve(flags.manifest)] : [];

  const planRun = await runDbOp({
    db, stateDir,
    args: ['restore', ...manifestArg, '--dry-run'],
  });
  const plan = planRun.result;
  if (!plan?.ok) {
    const hint = plan?.error?.includes('找不到')
      ? `\n  没有本库的 original 清单说明注入不是本工具做的；用整库还原：\n` +
        `    node uninstall.mjs --list\n` +
        `    node uninstall.mjs --yes --backup-file "<上面任一 .wb-backup-* 路径>"`
      : '';
    throw new ScriptError((plan?.error || (planRun.stderr || '').trim() || '计算还原计划失败') + hint,
      1, { stage: 'restore_plan' });
  }

  const original = plan.restoreTo || {};
  const before = plan.before || {};

  if (!json) {
    banner('将要还原的配置');
    kv('数据库', db);
    kv('清单', plan.manifest);
    for (const [k, v] of Object.entries(original)) {
      const shown = v === null ? c.yellow('（删除该 key —— 注入前不存在）')
        : String(v).length > 90 ? String(v).slice(0, 90) + '…' : String(v);
      console.log(`  ${c.dim(k.padEnd(22))} ${shown}`);
    }
    const cur = before.profiles || [];
    if (cur.length) {
      kv('当前 profiles', cur.map((p) => p.id).join(', '));
    }
    console.log('');
  }

  if (flags['dry-run']) {
    if (json) {
      process.stdout.write(JSON.stringify({ ok: true, dryRun: true, mode: 'manifest',
        db, manifest: plan.manifest, restoreTo: original, before }) + '\n');
      return 0;
    }
    ok('dry-run 完成：没有写库。');
    console.log(c.dim('  确认无误后执行：node uninstall.mjs --yes\n'));
    return 0;
  }

  if (!flags.yes) {
    if (json) {
      process.stdout.write(JSON.stringify({ ok: false, needConfirm: true, mode: 'manifest',
        restoreTo: original }) + '\n');
      return 3;
    }
    warn('尚未还原。确认后加 --yes。\n');
    return 3;
  }

  const run = await runDbOp({
    db, stateDir,
    args: ['restore', ...manifestArg, ...(flags.force ? ['--force'] : [])],
  });
  const res = run.result;
  if (!res) throw enrich(run, '还原配置');
  if (res.refused) {
    throw new ScriptError(res.error || `还原被拒绝：${res.refused}`, 2, { stage: res.refused });
  }
  if (!res.ok) {
    throw new ScriptError(`还原后校验未通过：\n  ${(res.problems || ['未知']).join('\n  ')}`,
      1, { stage: 'verify', result: res });
  }

  if (json) {
    process.stdout.write(JSON.stringify({
      ok: true, mode: 'manifest', db, manifest: res.manifest,
      backup_path: res.backupPath, before: res.before, after: res.after,
    }) + '\n');
    return 0;
  }

  banner('完成');
  kv('清单', res.manifest);
  kv('还原前快照', res.backupPath || '-');
  kv('profiles', (res.after.profiles || []).map((p) => p.id).join(' → ') || '(空)');
  kv('routing', JSON.stringify(res.after.routing || {}));
  console.log('');
  ok('CoursePilot 配置已回到注入之前。');
  console.log(c.dim('  桥进程可以继续跑，也可以关掉；CoursePilot 不会再引用它。\n'));
  return 0;
}

function enrich(run, stageName) {
  const tail = (run.stderr || '').trim().split(/\r?\n/).slice(-6).join('\n');
  return new ScriptError(
    `${stageName}失败（exit ${run.code}）${tail ? '：\n' + tail : ''}`,
    run.code === 0 ? 1 : run.code, { stage: stageName });
}

main(process.argv.slice(2))
  .then((code) => { if (code !== undefined) process.exitCode = code; })
  .catch((err) => {
    if (err instanceof UsageError) {
      console.error(`${c.red('参数错误')} ${err.message}`);
      console.error(c.dim('  用 --help 看用法'));
      process.exitCode = 64;
      return;
    }
    const code = err?.exitCode ?? 1;
    console.error(`${c.red('×')} ${err.message}`);
    if (process.argv.includes('--json')) {
      process.stdout.write(JSON.stringify({
        ok: false, stage: err?.stage ?? null, error: err.message,
        processes: err?.processes ?? undefined,
      }) + '\n');
    }
    process.exitCode = code;
  });
