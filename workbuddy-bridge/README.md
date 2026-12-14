# WorkBuddy 积分接入层 · CoursePilot 版

让 **CoursePilot（course-ai）** 直接消耗你的 **WorkBuddy / CodeBuddy 积分**，而不是 DeepSeek 的余额。

不改 course-ai 本体，不打包、不注入、不重签名。整套东西是**本地回环桥 + 一行数据库配置**：

```
 ┌──────────────────┐   OpenAI 协议    ┌──────────────────────┐   HTTPS   ┌─────────────────────┐
 │  CoursePilot     │  /chat/completions│  WorkBuddy Bridge    │ ────────► │ copilot.tencent.com │
 │  course-ai.exe   │ ────────────────► │  127.0.0.1:8797      │           │  /v2/chat/...       │
 │  (Tauri + Rust)  │ ◄──────────────── │  零依赖 Node 进程     │ ◄──────── │  标准 OpenAI SSE     │
 └──────────────────┘   SSE 逐块透传     └──────────────────────┘           └─────────────────────┘
          │                                        │
          │ settings 表两行                         │ GET /v1/credits
          ▼                                        ▼
   %APPDATA%\dev.courseai.app\courseai.db   ┌─────────────────────┐
   llm_profiles / llm_task_routing          │ www.codebuddy.cn    │
                                            │ /v2/billing/meter/  │
                                            │ get-user-resource   │
                                            └─────────────────────┘
```

积分面板：<http://127.0.0.1:8797/>

---

## 三条命令装好

在 `scripts\` 目录下，按顺序双击（或在该目录开 cmd 运行）：

| 步骤 | 命令 | 作用 |
|---|---|---|
| 1 | `start-bridge-silent.vbs` | 后台起桥，监听 127.0.0.1:8797 |
| 2 | `install-to-coursepilot.cmd` | 往 courseai.db 写入「WorkBuddy 积分」这条模型配置 |
| 3 | 重开 course-ai | 模型下拉里选 **WorkBuddy 积分** |

看完事：`open-dashboard.cmd` 打开积分面板。

卸载一条命令：`uninstall-from-coursepilot.cmd`（数据库恢复到安装前原样）。

---

## 它做了什么

**桥（`bridge/`）** —— 零第三方依赖，只用 Node 内置模块，`dependencies: {}`。

- 对外是标准 OpenAI 接口：`POST /v1/chat/completions`、`POST /chat/completions`、`GET /v1/models`、`POST /v1/messages`（Anthropic 形状）
- 对内把请求转成 WorkBuddy 上游协议，带 `Bearer` + `X-Conversation-*` 三件套
- SSE 逐块透传，不缓冲整包，客户端断开即 abort 上游
- 凭据从项目自有库 `%USERPROFILE%\.workbuddy-bridge\vault\cn\*.json` 读，快过期时原子刷新（临时文件 + rename）
- 面板内置扫码登录（`POST /api/auth/start` → 二维码 → `GET /api/auth/poll`），换账号不需要碰 DSH
- 只监听 127.0.0.1，非回环来源必须带 `localToken`

**注入器（`installer/`）** —— 只改 SQLite 的两行文本，不改表结构。

- `settings.llm_profiles`：在原 DeepSeek profile 之后**追加**一条 `id=workbuddy`，原条目一字不动
- `settings.llm_task_routing`：9 个任务槽（notes/chapters/summary/quiz/mindmap/rag/correction/digest/assistant）指向 workbuddy
- 写前必备份 `<db>.wb-backup-<yyyymmdd-HHMMSS>` + `installer/.state/original.json`；`--restore` 逐字节还原

**积分（`bridge/src/credits/`）**

- `GET /v1/credits` 实时读 codebuddy.cn 的额度接口，返回 `total / remain / used / cycleEnd` 和逐套餐明细
- 每次调用把 `prompt_tokens / completion_tokens / cached_tokens / reasoning_tokens / credits` 追加到 `%USERPROFILE%\.workbuddy-bridge\usage.jsonl`
- `GET /api/usage` 按天聚合，`GET /api/coursepilot-usage` 直读 courseai.db 的 `llm_usage` 表做交叉核对
- `GET /` 是一个纯本地 HTML 面板（无任何外链资源）

---

## 目录

```
wb-coursepilot/
├─ bridge/            零依赖桥服务
│  ├─ src/            index / config / upstream / openai / anthropic / auth / log
│  │  └─ credits/     meter / estimate / ledger / courseai / multipliers.json
│  ├─ public/         积分面板 HTML
│  └─ test/           smoke / refresh / credits / sigint-harness
├─ installer/         数据库注入器（纯 Node，node:sqlite 落笔）
├─ scripts/           双击即用的 .cmd / .vbs
└─ docs/              PROTOCOL.md · ARCHITECTURE.md · USAGE.md
```

---

## 边界

- **不碰 course-ai.exe**：不 patch、不 hook、不替换二进制。它只是读到了一条新的模型配置。
- **不代理全局流量**：桥只在你显式把模型指向它时才被调用。
- **不写系统凭据库**：密钥走 `settings.llm_key_workbuddy`（也可留空，回环放行）。
- **可完全回滚**：`uninstall-from-coursepilot.cmd` 把两行配置还原成安装前的原文。

细节见 [USAGE.md](docs/USAGE.md)（操作与排错）、[PROTOCOL.md](docs/PROTOCOL.md)（协议规格）、[ARCHITECTURE.md](docs/ARCHITECTURE.md)（设计取舍）。
