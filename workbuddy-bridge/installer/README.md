# CoursePilot 配置注入器（installer/）

把 CoursePilot 的 LLM 配置指向本地 WorkBuddy 桥（`http://127.0.0.1:8797`）。
只动 `settings` 表里的 3 个 key，其余 8 个 key 一个字节都不碰。

| 文件 | 作用 |
| --- | --- |
| `install.mjs` | Node 编排：参数校验 → 桥健康检查 → 应用占用检查 → 快照 → 计划 → 确认 → 备份 → 写入 → 回读校验 |
| `uninstall.mjs` | 按清单精确还原 / 整库还原 / 列出可用回滚材料 |
| `db_op.mjs` | 真正的 sqlite3 操作（`node:sqlite`，纯 Node 内置），JSON 输出 |
| `_shared.mjs` | 两个 mjs 共用的日志、颜色、桥探测 |

## 快速用法

```bat
node install.mjs                                  :: 只打印计划，退出码 3
node install.mjs --yes                            :: 真写照
node install.mjs --yes --dry-run                  :: 等价 -n，零落盘
node uninstall.mjs --list                         :: 看有哪些备份/清单
node uninstall.mjs --yes                          :: 用清单精确还原
node uninstall.mjs --backup-file "…\courseai.db.wb-backup-…"   :: 整库还原
```

`scripts\install-to-coursepilot.cmd` / `uninstall-from-coursepilot.cmd` 是给普通用户的双击入口。

## 写进去什么

只写这 3 个 key（`touchedKeys` 会打出来）：

- `llm_profiles` — 在数组尾部追加 `id=workbuddy` 的 profile，**原 profile 原样保留**
  ```json
  {"id":"workbuddy","name":"WorkBuddy 积分","kind":"openai",
   "base_url":"http://127.0.0.1:8797","model":"deepseek-v4.1-flash","key_required":false}
  ```
- `llm_task_routing` — 按 `--routing` 改写（`all` 改 9 个槽 / `assistant` 只改 assistant / `none` 不改）
- `llm_key_workbuddy` — 见下

**`base_url` 不带 `/v1`**：`openai.rs` 自己拼 `{base_url}/chat/completions`，写成 `/v1` 会变成 `/v1/chat/completions` 之外的重复段。桥两种路径都兜底，但配置必须按 Rust 侧的拼法来。

`LlmProfile` 11 个字段（`id,name,kind,base_url,api_version,deployment,models_path,max_output_tokens,key_required,thinking,model`）里只有 5 个是必需的，省略的走 Rust 默认值；`key_required:false` 让 settings 里 key 为空也能选中。

## `llm_key_<id>` 三态

桥的 loopback 鉴权是「不带 Authorization → 放行；带错 → 401」，所以：

| `--token` | 写入值 | `tokenSource` | 库里的 key 数 |
| --- | --- | --- | --- |
| `auto`（默认） | `~/.workbuddy-bridge/config.json` 的 `localToken` | `bridge-config:<path>` | 12 |
| `auto` 但读不到配置 | **不写该 key** | `anonymous-loopback` | 11 |
| `none` / `anonymous` / `empty` | **不写该 key** | `anonymous-loopback` | 11 |
| 任意其它值 | 原样 | `explicit` | 12 |

写真实 `localToken` 的代价是桥换机/重置后要重跑一次；不写 key 则完全免疫，但要求桥侧允许匿名回环。

**`--token=`（等号空值）不等于「写空串」**：空值走的是 `auto` 分支，结果是读到 `localToken` 后照写。

```powershell
node install.mjs --token= --dry-run --force   # tokenSource=bridge-config:…  → 仍会写 43 字符
node install.mjs --token none --yes --force   # tokenSource=anonymous-loopback → 不写该 key
```

想在 PowerShell 里表达「空字符串」时别写 `--token ""`：空参数会被 shell 吞掉，
`parseArgs` 收到的是 `--token` 后面直接跟下一个 flag，于是报 `--token 缺少取值`（exit 64）。
需要「不写 key」就用关键字 `none`。

## 安全边界

1. **任何写入前整库备份** `<db>.wb-backup-<yyyyMMdd-HHMMSS>`（sqlite3 backup API，WAL 安全），备份失败即中止。
2. **原值清单** `installer/.state/original-<库路径 hash>.json` 只在首次创建，记录 `llm_profiles` / `llm_task_routing` / `llm_key_<id>` 的真实安装前值（`null` = 原本没有这一行，还原时删除）。每次安装另存 `runs/<stamp>.json`。
   **`.state/` 不要删**——它是 `uninstall.mjs` 精确还原的唯一依据。万一丢了，用 `--backup-file` 走整库还原；同一库的 `runs/*.json` 里也存着同样的 `original` 段，可据此重建对应 `<db>.wb-backup-*` 之外的清单。
3. **单事务**：`BEGIN IMMEDIATE` 内 `UPDATE settings SET value=? WHERE key=?`，`rowcount==0` 才 `INSERT`，异常 `ROLLBACK`。不做整表 INSERT OR REPLACE。
4. **`--dry-run` 零落盘**：只读连接用 `immutable=1`（库无非空 `-wal` 时），不建 `-wal/-shm`、不取锁、不改 mtime；`install --dry-run --force` 前后 sha256 与 mtime 完全一致。
5. **不对运行中的应用长持锁**：`course-ai.exe` 在跑就拒绝（`--force` 跳过），`courseai.db-wal/-shm` 存在时警告。
6. 幂等：重复 `--yes` 不会重复追加 profile（`profileAppended:false`），不产生多余 key。

## 退出码

`0` 成功 · `1` 失败 · `2` 前置条件拦截（应用在跑 / 库被占用 / 桥不可达）· `3` 等待 `--yes` 确认 · `64` 参数错误

## 依赖

只用 Node 内置模块（`node:sqlite`，Node ≥ 22.5），不需要 python。
