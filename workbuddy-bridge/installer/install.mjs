#!/usr/bin/env node
/**
 * install.mjs —— 把 WorkBuddy 桥作为一条 OpenAI 兼容 profile 注入 CoursePilot。
 *
 * 做的事只有三件（全部由 db_op.mjs 在单个写事务里完成）：
 *   1. settings.llm_profiles        追加/替换 id=workbuddy 的 profile（原 profile 原样保留）
 *   2. settings.llm_task_routing    按 --routing 把任务槽指向 workbuddy
 *   3. settings.llm_key_workbuddy   按 --token 决定：auto=有 localToken 就写它，否则留空
 *                                   （桥在 loopback 上对「不带 Authorization」放行，
 *                                     带了但不对则 401 —— 所以空 key 是最稳的默认）
 *
 * 顺序契约（不可调换）：
 *   参数校验 → 桥健康检查 → 应用占用检查 → 库快照 → 计划 → 确认 → 备份 → 写入 → 回读校验
 *
 * 用法：
 *   node install.mjs                 # 打印计划并要求 --yes
 *   node install.mjs --yes           # 真写
 *   node install.mjs --dry-run       # 只看计划，一个字节都不落
 *   node install.mjs --yes --json    # 机器可读（一行 JSON）
 */

import path from 'node:path';
import process from 'node:process';

import {
  DEFAULT_MODEL, DEFAULT_PORT, DEFAULT_PROFILE_NAME, DEFAULT_ROUTING,
  DEFAULT_TOKEN, PROFILE_ID, ScriptError, UsageError,
  banner, c, defaultDbPath, fail, kv, ok, parseArgs,
  probeBridge, probeModels, runDbOp, warn,
} from './_shared.mjs';

const SPEC = {
  db: 'string', port: 'number', model: 'string', routing: 'string',
  name: 'string', token: 'string', 'profile-id': 'string',
  'state-dir': 'string',
  'dry-run': 'boolean', force: 'boolean', yes: 'boolean', json: 'boolean',
  'skip-bridge-check': 'boolean', help: 'boolean',
};

const ROUTING_MODES = ['all', 'assistant', 'none'];

function usage() {
  console.log(`
CoursePilot × WorkBuddy 配置注入

  node install.mjs [选项]

  --db <path>          courseai.db 路径（默认 %APPDATA%\\dev.courseai.app\\courseai.db）
  --port <n>           桥端口（默认 ${DEFAULT_PORT}）
  --model <id>         profile.model（默认 ${DEFAULT_MODEL}）
  --routing <mode>     all | assistant | none（默认 ${DEFAULT_ROUTING}）
  --profile-id <id>    profile id（默认 ${PROFILE_ID}）
  --name <text>        profile 显示名（默认「${DEFAULT_PROFILE_NAME}」）
  --token <text>       llm_key_<id> 的值。auto（默认）= 读桥的 localToken，
                       读不到就留空；none = 完全不写这个 key，走桥的
                       回环匿名放行（桥重启换 token 也不会失配，最稳）；
                       其它值 = 原样写入，桥必须收到同一个值
                       注意：--token= （等号空值）走 auto 分支，不是"写空串"
  --state-dir <path>   备份清单目录（默认 installer/.state）
  --dry-run            只算计划，不写库、不建备份
  --yes                确认写入（不加则只打印计划后退出）
  --force              跳过「应用在跑 / 库被占用 / 桥不可达」的拦截
  --skip-bridge-check  不探测桥（等价只跳过健康检查）
  --json               输出一行 JSON
  -h, --help           本帮助

退出码：0 成功 / 1 失败 / 2 前置条件拦截 / 3 等待 --yes 确认
`);
}

/* ------------------------------------------------------------------ 前置 */

async function resolveBridge(port, flags, log) {
  if (flags['skip-bridge-check']) {
    log.warn('已跳过桥健康检查（--skip-bridge-check）');
    return null;
  }
  const health = await probeBridge(port, { timeoutMs: flags.force ? 1200 : 2500 });
  if (!health.ok) {
    const detail = health.error || `HTTP ${health.status}`;
    if (!flags.force) {
      throw new ScriptError(
        `桥没有在 127.0.0.1:${port} 上应答（${detail}）。\n` +
        `  先启动桥：node ../bridge/src/index.mjs\n` +
        `  或确认端口：node install.mjs --port <n>；确实要跳过：--force`,
        2, { stage: 'bridge_check' });
    }
    log.warn(`桥不可达（${detail}），--force 继续；写入后 CoursePilot 会连不上模型。`);
    return null;
  }

  const models = await probeModels(port);
  if (models.ids.length && log.model && !models.ids.includes(log.model)) {
    log.warn(`--model ${log.model} 不在桥的 /v1/models 列表里；` +
             `桥会拒绝它。可用示例：${models.ids.slice(0, 5).join(', ')}…`);
  }
  return { health, models };
}

function showPlan(plan, flags, ctx) {
  banner('将要写入 CoursePilot 的配置');
  kv('数据库', ctx.db);
  kv('桥地址', argvBaseUrl(flags.port));
  kv('profile', `${plan.profile.id} · ${plan.profile.name} · ${plan.profile.model}`);
  kv('profile 数量', `${plan.profileCount[0]} → ${plan.profileCount[1]}` +
     (plan.profileAppended ? '（追加，原配置保留）' : '（替换同 id 的旧条目）'));
  kv('key_required', String(plan.profile.key_required ?? false));
  if (plan.writeKey) {
    kv('llm_key_' + plan.profile.id,
       `${plan.token.slice(0, 6)}…${plan.token.slice(-4)}（${plan.tokenSource}）`);
  } else {
    kv('llm_key_' + plan.profile.id,
       '留空／不写（桥对无 Authorization 的 loopback 请求放行）');
  }
  kv('routing', `${plan.routingMode}（${Object.keys(plan.routingChanged).length} 个槽会变）`);
  for (const [slot, [from, to]] of Object.entries(plan.routingChanged)) {
    console.log(`    ${c.dim(slot.padEnd(12))} ${from} → ${c.cyan(to)}`);
  }
  kv('改动 key', plan.touchedKeys.join(', '));
  console.log(c.dim(`\n  base_url 不带 /v1 —— openai.rs 会自己拼 {base_url}/chat/completions`));
}

function argvBaseUrl(port) {
  return `http://127.0.0.1:${port}`;
}

/* ------------------------------------------------------------------ 主流程 */

async function main(argv) {
  const flags = parseArgs(argv, SPEC, { h: 'help', n: 'dry-run', y: 'yes' });
  if (flags.help) { usage(); return 0; }

  const json = Boolean(flags.json);
  const log = json
    ? { info() {}, warn() {}, out() {} }
    : {
        info: (...a) => console.log(...a),
        out: (...a) => console.log(...a),
        warn: (m) => warn(m),
      };

  const db = path.resolve(flags.db || defaultDbPath());
  const port = flags.port ?? DEFAULT_PORT;
  const routing = flags.routing ?? DEFAULT_ROUTING;
  const profileId = flags['profile-id'] ?? PROFILE_ID;
  const model = flags.model ?? DEFAULT_MODEL;

  if (!ROUTING_MODES.includes(routing)) {
    throw new UsageError(`--routing 只能是 ${ROUTING_MODES.join(' | ')}，收到 ${routing}`);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UsageError(`--port 非法：${port}`);
  }

  /* 1. 桥健康检查 —— 先于任何库操作，失败就不该继续 */
  const bridge = await resolveBridge(port, flags, { ...log, model });

  /* 2. 库存在性 + 只读快照 + 计划（dry-run 与真写共用） */
  const dryRun = Boolean(flags['dry-run']);
  const inspect = await runDbOp({
    db, stateDir: flags['state-dir'],
    args: ['inspect', ...(dryRun ? ['--readonly'] : [])],
  });
  if (!inspect.result) {
    throw enrich(inspect, '读取库状态');
  }
  const snap = inspect.result;
  if (!snap.ok) {
    throw new ScriptError(snap.error || '库状态读取失败', 1, { stage: 'inspect' });
  }
  if (snap.appRunning?.length && !flags.force && !dryRun) {
    const names = snap.appRunning.map((p) => `${p.image}(${p.pid})`).join(', ');
    throw new ScriptError(
      `CoursePilot 正在运行：${names}\n  请先完全退出（托盘图标也要退出），再重新运行本脚本。`,
      2, { stage: 'app_running', processes: snap.appRunning });
  }
  if (snap.ddl && snap.ddl.exists === false) {
    throw new ScriptError('库里没有 settings 表 —— 不像 CoursePilot 的库，已停止。', 1,
      { stage: 'schema' });
  }
  /* -wal/-shm 在 = 库正被 WAL 打开，通常意味着 CoursePilot 还活着 */
  if (!flags.force && (snap.sidecar?.['-wal'] || snap.sidecar?.['-shm'])) {
    if (!json) {
      warn('检测到 courseai.db-wal / -shm：库正以 WAL 方式被打开。');
      console.log(c.dim('  建议先完全退出 course-ai.exe 再安装；确认无碍可加 --force。\n'));
    }
  }

  const planRun = await runDbOp({
    db, stateDir: flags['state-dir'],
    args: ['install', '--dry-run',
      '--profile-id', profileId,
      '--name', flags.name ?? DEFAULT_PROFILE_NAME,
      '--base-url', argvBaseUrl(port),
      '--model', model,
      '--token', flags.token ?? DEFAULT_TOKEN,
      '--routing', routing],
  });
  if (!planRun.result?.ok) throw enrich(planRun, '计算注入计划');
  const plan = planRun.result.plan;

  if (!json) showPlan(plan, { port }, { db });

  if (dryRun) {
    if (json) {
      emitJson({ ok: true, dryRun: true, db, port, before: planRun.result.before, plan });
    } else {
      console.log('');
      ok('dry-run 完成：没有写库，也没有生成备份。');
      console.log(c.dim('  确认无误后执行：node install.mjs --yes\n'));
    }
    return 0;
  }

  if (!flags.yes) {
    if (json) {
      emitJson({ ok: false, needConfirm: true, db, plan }, 3);
    } else {
      console.log('');
      warn('尚未写入。确认上面的计划后加 --yes 执行：');
      console.log(`    node install.mjs --yes${flags.force ? ' --force' : ''}\n`);
    }
    return 3;
  }

  /* 3. 真写：db_op.mjs 内部负责 备份 → 原值清单 → 单事务写入 → 回读校验 */
  const write = await runDbOp({
    db, stateDir: flags['state-dir'],
    args: ['install',
      '--profile-id', profileId,
      '--name', flags.name ?? DEFAULT_PROFILE_NAME,
      '--base-url', argvBaseUrl(port),
      '--model', model,
      '--token', flags.token ?? DEFAULT_TOKEN,
      '--routing', routing,
      ...(flags.force ? ['--force'] : [])],
  });
  const res = write.result;
  if (!res) throw enrich(write, '写入配置');
  if (res.refused) {
    throw new ScriptError(res.error || `写入被拒绝：${res.refused}`, 2,
      { stage: res.refused, processes: res.processes });
  }
  if (!res.ok) {
    throw new ScriptError(`写入后校验未通过：\n  ${(res.problems || ['未知']).join('\n  ')}`,
      1, { stage: 'verify', result: res });
  }

  if (json) {
    emitJson({
      ok: true, dryRun: false, db, port,
      backup_path: res.backupPath,
      state: res.stateFiles,
      before: res.before, after: res.after,
      plan: res.plan, bridge,
    });
    return 0;
  }

  banner('完成');
  kv('备份', res.backupPath);
  kv('原值清单', res.stateFiles?.originalPath || '-');
  kv('本次留档', res.stateFiles?.runPath || '-');
  kv('profiles', (res.after.profiles || []).map((p) => p.id).join(' → '));
  kv('routing', routing);
  console.log('');
  ok('CoursePilot 已指向 WorkBuddy 桥。');
  console.log(c.dim('  打开 CoursePilot → 设置 → 模型，应能看到「' + DEFAULT_PROFILE_NAME + '」。'));
  console.log(c.dim('  想撤销：node uninstall.mjs            （按清单精确还原）'));
  console.log(c.dim('  整库还原：node uninstall.mjs --backup-file "' + res.backupPath + '"\n'));
  return 0;
}

/* ------------------------------------------------------------------ 收尾 */

function enrich(run, stageName) {
  const tail = (run.stderr || '').trim().split(/\r?\n/).slice(-6).join('\n');
  return new ScriptError(
    `${stageName}失败（exit ${run.code}）${tail ? '：\n' + tail : ''}`,
    run.code === 0 ? 1 : run.code, { stage: stageName });
}

function emitJson(payload, code = 0) {
  process.stdout.write(JSON.stringify(payload) + '\n');
  process.exitCode = code;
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
