# WorkBuddy 积分接入插件 · 架构设计（ARCHITECTURE.md）

> 配套文档：`PROTOCOL.md`（线协议事实基线）。本文只讲**怎么搭**，不重复线上字节。
> 目标宿主：CoursePilot（`D:\apps\course-ai`，Tauri + Rust，SQLite `courseai.db`）
> 交付物边界：**零 npm 依赖**。全部产物为纯 Node 内置模块 + Markdown 规格 + 一个 SQLite 注入器。

---

## 1. 目标与非目标

### 1.1 目标

| # | 目标 | 验收形态 |
| --- | --- | --- |
| G1 | CoursePilot 通过 OpenAI 兼容桥用上 WorkBuddy 上游模型 | CoursePilot 里选 profile → 发一条笔记生成请求 → 正常返回 |
| G2 | 桥是 `127.0.0.1:8797` 上的单进程，`node bridge.js` 即可起 | 无 `npm install`、无 `node_modules` |
| G3 | 注入器把 llm profile / task routing / key 写进 `courseai.db` | 重启 CoursePilot 后 profile 出现且可用 |
| G4 | 积分面板 HUD 展示余额、周期到期、调用流水 | 浏览器 `http://127.0.0.1:8797/` |
| G5 | 估算与实际偏差可观测 | `/api/credits.accuracy` + HUD 偏差标签 |

### 1.2 非目标（明确不做，避免范围膨胀）

- ❌ 不做 Tauri 前端页面（HUD 是浏览器页；CoursePilot 的 CSP 已含 `http://127.0.0.1:*`，可在 WebView 里内嵌，但不是本次交付）
- ❌ 不做多账号 / 账号切换 UI（改 config 重启即可）
- ❌ 不做 Anthropic `/v1/messages` 的完整实现（P2，先返回 501）
- ❌ 不写 `llm_usage` 表（CoursePilot 自己写；桥无法可靠推断 `label`/`video_id`）
- ❌ 不做代理池、不做并发刷额度、不做任何鉴权绕过（见 PROTOCOL §13）
- ❌ 不打包成 `.exe`（用系统 Node 跑脚本；打包留给后续）

---

## 2. 宿主事实（CoursePilot 侧，已实测）

### 2.1 数据库

路径：`C:\Users\<user>\AppData\Roaming\dev.courseai.app\courseai.db`
（注意是 `dev.courseai.app`，不是 `com.courseai.app`）

`settings` 表是 `(key TEXT, value TEXT)` 键值对。与本插件相关的三个键：

```jsonc
// key: llm_profiles  —— JSON 数组
[
  {
    "id": "q89ft1hb",                  // 8 位小写字母数字，profile 主键
    "name": "DeepSeek",
    "kind": "openai",                  // openai|anthropic|gemini|ollama|azure_openai
    "base_url": "https://api.deepseek.com",
    "model": "deepseek-flash"
  }
]

// key: llm_task_routing —— JSON 对象，9 个任务槽
{
  "notes": "q89ft1hb", "chapters": "q89ft1hb", "summary": "q89ft1hb",
  "quiz": "q89ft1hb", "mindmap": "q89ft1hb", "rag": "q89ft1hb",
  "correction": "q89ft1hb", "digest": "q89ft1hb", "assistant": "q89ft1hb"
}

// key: llm_key_<profileId> —— 明文 key（另有 keychain 路径，见 2.3）
```

`LlmProfile` 的可选字段（从二进制字符串取证）：`api_version`、`deployment`、
`models_path`、`max_output_tokens`、`key_required`、`thinking`。

### 2.2 CoursePilot 的 OpenAI 调用形态（决定桥必须支持什么）

从 `course-ai.exe` 取证到的既有能力：

- 拼接 `<base_url>/v1/chat/completions`；
- 解析 OpenAI SSE：`choices[].delta.content` / `delta.reasoning_content` /
  `delta.tool_calls`、`finish_reason`；
- 识别 usage：`prompt_tokens`、`completion_tokens`、`cached_tokens`（含
  `prompt_cache_hit_tokens` / `prompt_tokens_details.cached_tokens` 两种别名）、
  `reasoning_tokens`（含 `completion_tokens_details.reasoning_tokens`）；
- 读 `stream_options`、`thinking` 相关字段。

→ **桥只需产出标准 OpenAI SSE，CoursePilot 侧无需改动**。这是整个方案能成立的前提。

### 2.3 keychain

CoursePilot 的 key 存在系统凭据库（Rust 侧 `src\llm\keychain.rs`，
服务名前缀 `llm_key_` / `secret_`），`settings.llm_key_<id>` 是明文回退。
注入器**两条都写**：写 `llm_key_<id>` 明文（确保立即可用），并提示用户在 UI 里重存一次
以落到 keychain（或注入器直接调 keychain，见 §5.4 风险）。

### 2.4 CSP

`course-ai.exe` 内嵌的 CSP 含 `http://127.0.0.1:*` → WebView 可以直接 fetch 桥，无需改 CSP。

---

## 3. 组件总览

```
                       ┌──────────────────────────────────────────┐
                       │  CoursePilot (Tauri/Rust)                │
                       │  settings: llm_profiles / routing / keys │
                       └───────┬──────────────────────┬───────────┘
                     OpenAI SSE│                      │(用户手动/注入器)
                               ▼                      ▼
        ┌──────────────────────────────┐   ┌──────────────────────────┐
        │  workbuddy-bridge            │   │  injector.mjs            │
        │  ── 127.0.0.1:8797 ──        │   │  (一次性 CLI)            │
        │                              │   │  ── 写 courseai.db ──    │
        │  http/server.mjs             │   └──────────┬───────────────┘
        │   ├ routes/healthz.mjs       │              │
        │   ├ routes/models.mjs        │              │ 直接读写 SQLite
        │   ├ routes/chat.mjs          │              │ (node:sqlite)
        │   ├ routes/credits.mjs       │              ▼
        │   └ routes/hud.mjs           │      courseai.db
        │                              │
        │  core/                       │
        │   ├ auth.mjs   vault+refresh │
        │   ├ rewrite.mjs body 改写     │
        │   ├ sse.mjs    行缓冲/补心跳   │
        │   ├ meter.mjs  积分聚合       │
        │   ├ estimate.mjs 估算+校准    │
        │   └ errors.mjs 错误映射        │
        │                              │
        │  upstream/contract.js  ← 全部上游常量单点
        └──────────┬───────────────────┘
                   │ HTTPS
                   ▼
        copilot.tencent.com / www.codebuddy.cn
```

### 3.1 目录布局（最终形态）

```
wb-coursepilot/
├── docs/
│   ├── PROTOCOL.md              ← 已交付（线协议）
│   ├── ARCHITECTURE.md          ← 本文
│   └── VERIFY.md                ← 待 verifier 产出
├── bridge/
│   ├── bridge.js                ← 入口：读 config、起 http、注册路由
│   ├── config.example.json
│   ├── upstream/
│   │   └── contract.js          ← 端点/header/错误码常量，唯一可变点
│   ├── core/
│   │   ├── auth.js              ← vault 读 + token 刷新 + 原子写
│   │   ├── rewrite.js           ← PROTOCOL §5.1 的 R1–R9
│   │   ├── sse.js               ← 上游流 → 标准 OpenAI 流（含 keepalive）
│   │   ├── meter.js             ← meter 拉取 + 聚合 + 60s 缓存
│   │   ├── estimate.js          ← token/credit 估算 + 5min 差分校准
│   │   ├── errors.js            ← 上游 err → OpenAI err 映射
│   │   └── log.js               ← 掩码日志 + ring buffer（HUD 流水）
│   └── routes/
│       ├── healthz.js  models.js  chat.js  credits.js  hud.js  checkin.js
├── tools/
│   └── injector.mjs             ← courseai.db 注入器（CLI）
└── state/                       ← 运行时（gitignore）
    ├── config.json              ← 含 localToken（0600 语义）
    ├── models.<accountId>.json  ← 探活缓存
    └── calibration.json         ← 估算校准系数
```

---

## 4. 运行时设计

### 4.1 进程模型

单进程、单事件循环（`node:http` + `node:https` via fetch）。

- 并发上限 8（`MAX_INFLIGHT`），超出的请求在**桥侧排队**而不是直接拒绝——
  CoursePilot 一次会并发发好几个任务（notes/chapters/summary 并行），粗暴 429 会毁掉体验。
- 队列深度上限 32，超出返回 429（此时是真该拒绝）。
- 每个上游请求 180s 超时；SSE 空闲 90s 无字节则判定上游挂死。

### 4.2 不引入依赖的技术选择

| 需求 | 选择 | 理由 |
| --- | --- | --- |
| HTTP server | `node:http` | 零依赖，够用（只需 7 个路由） |
| 上游 HTTP 客户端 | 全局 `fetch` + `AbortSignal.timeout` | Node 18+ 内置 |
| SSE 解析 | 手写行缓冲（~60 行） | 解析规则就 5 条，包一层反而难调 |
| SQLite | `node:sqlite`（Node 22+）| 内置；若宿主 Node 版本低，回退到「让用户手动 SQL」见 §5.5 |
| UUID | `node:crypto.randomUUID` | 内置 |
| 配置/状态持久化 | `node:fs` + 原子 rename | 内置 |
| HUD | 单文件 HTML 字符串常驻内存 | 零构建、零 vite |

⚠️ `node:sqlite` 在 Node 22 是实验特性，需要 `--experimental-sqlite`；
Node 23+ 稳定。**桥启动时检测版本，注入器单独检测**，不因注入器不可用而阻止桥运行。

### 4.3 请求生命周期（chat）

```
1. 鉴权      allow(req)          PROTOCOL §10
2. 解析      JSON body → 校验 messages 非空
3. 改写      rewrite.js          PROTOCOL §5.1 R1–R9
4. 取令牌    auth.ensure()      过期则先 refresh；失败→401/502
5. 转发      fetch(upstream)    带全量 header
6. 分流      非 2xx → errors.js 映射（此时可能还没写任何 chunk，安全）
             2xx   → 进入 7
7. 转写      sse.js 逐 chunk 写回，同时：
               - 累积 assistant 文本/工具分片（供估算与 HUD）
               - 记 usage（末包）
               - ≤15s 未收到上游字节 → 自补 `: keepalive`
8. 收尾      写 [DONE]；estimate 记录；ring buffer 追加；inflight--
9. 异常      已写 chunk 后中断 → PROTOCOL §11.4（finish_reason:"error" + 不重试）
```

**关键不变量**：第 6 步之前不许向客户端写任何字节。这样上游报错时能返回干净的
JSON 错误体而不是"半个 SSE 流 + 一个 500"。

### 4.4 令牌刷新与并发

- `auth.ensure()` 用**单飞 promise**（`refreshPromise`）串行化：8 个并发请求同时撞上过期，
  只发一次 refresh，其余 await 同一个 promise。
- 刷新成功后原子写 vault（`*.tmp` → `fs.renameSync`），保留旧 token 作为回退（PROTOCOL §2.2）。
- 收到上游 401 时的处理顺序：
  1. 若本次请求用的 token 就是刚刷新出来的 → 直接 401（防死循环）；
  2. 否则强制刷新一次再重试**一次**；
  3. 重试仍 401 → 502 + "刷新后仍被拒绝"。
  **重试只允许在未向客户端写字节的阶段**（第 6 步之前）。

### 4.5 缓存与后台任务

| 任务 | 周期 | 说明 |
| --- | --- | --- |
| models 探活 | 30 min | 逐 model 发 `max_tokens:4` 的真实请求，结果落 `state/models.<id>.json` |
| meter 拉取 | 按需 + 60s 缓存 | `/api/credits` 触发；后台每 5 min 拉一次用于校准 |
| 估我校准 | 5 min | PROTOCOL §9.4 |
| HUD 流水 | 内存 ring buffer 500 条 | 不落盘，重启清空（隐私优先） |

🧪 探活**必须**是真实请求：`/v3/config` 里列了 34 个 model，chat 端点只有 22 个可用
（7 个 `11102`、4 个 `11103`、1 个 `11150`）。照抄目录 = 用户点一下就报错。
探活一次 22×~2s ≈ 45s，放后台串行跑，不阻塞启动（先用缓存，缓存空则只信任白名单）。

### 4.6 优雅停机

`SIGINT`/`SIGTERM` → 停止接受新连接 → 等 inflight 归零（最多 30s）→
中止剩余上游请求 → 写 `state/calibration.json` → exit 0。
不做 daemon 化、不做 Windows 服务（用户手动 `node bridge.js` 起）。

---

## 5. Database 注入器（`tools/injector.mjs`）

### 5.1 动作矩阵

```
node tools/injector.mjs install    # 写入 profile + routing + key（幂等）
node tools/injector.mjs uninstall  # 移除 profile，routing 回落到原 profile
node tools/injector.mjs status     # 打印当前 profile / routing / 桥可达性
```

### 5.2 写入 SQL（伪代码，逐条可执行）

```js
// 1) 备份
copy(courseai.db, courseai.db.bak.<ts>)

// 2) 读现有 profiles（不存在则 []）
const profiles = JSON.parse(get("llm_profiles") ?? "[]");
const routing  = JSON.parse(get("llm_task_routing") ?? "{}");

// 3) 构造或更新本插件的 profile（id 固定，保证幂等）
const PROFILE_ID = "wb000001";                 // 不改用户已有的 8 位随机 id
const profile = {
  id: PROFILE_ID,
  name: "WorkBuddy",
  kind: "openai",
  base_url: "http://127.0.0.1:8797",           // 桥
  model: "glm-5.4",                            // 默认模型，用户可改
  key_required: true,                          // 需要 Authorization
  // thinking 相关字段按 CoursePilot 类型定义可选填，本插件不设
};
upsert(profiles, profile);

// 4) 全部 9 个任务槽指向它
for (const slot of ["notes","chapters","summary","quiz","mindmap",
                    "rag","correction","digest","assistant"]) {
  routing[slot] = PROFILE_ID;
}

// 5) 写回（单事务）
BEGIN;
  INSERT OR REPLACE INTO settings(key,value) VALUES('llm_profiles', ?);
  INSERT OR REPLACE INTO settings(key,value) VALUES('llm_task_routing', ?);
  INSERT OR REPLACE INTO settings(key,value) VALUES('llm_key_wb000001', ?);   // = LOCAL_TOKEN
COMMIT;
```

要点：

1. **`PROFILE_ID` 固定为 `wb000001`**（8 位，符合 CoursePilot 现有 id 形态），
   install 反复执行结果一致；不要每次生成新 id（会堆出僵尸 profile）。
2. **不覆盖用户已有的 profile**，只 upsert 自己那一条。
3. uninstall 时 routing 里指向 `wb000001` 的槽**回落到 install 前的值**（存在
   `state/injector-backup.json` 里），若原来为空则删掉该槽。
4. `llm_key_wb000001` 写的是桥的 `LOCAL_TOKEN`，不是 WorkBuddy 的 accessToken。
   ⚠️ 这是最容易搞错的一点：CoursePilot → 桥 用 `LOCAL_TOKEN`；桥 → 上游 用 vault 里的 token。
5. CoursePilot 运行中时写库有风险（SQLite 锁 + 内存缓存未刷新）→ 注入器先
   **检测 `course-ai.exe` 是否存在**，存在则提示"退出 CoursePilot 后重跑"，
   `--force` 才继续。
6. 事务用 `node:sqlite` 的 `db.exec("BEGIN")…`；WAL 模式下建议 `PRAGMA busy_timeout=5000`。

### 5.3 幂等与回滚

- 每次 install 前把 `llm_profiles` / `llm_task_routing` 原值写进
  `state/injector-backup.<ts>.json`；
- `uninstall` 用最近一份备份恢复，且**只恢复这两个键**（不碰其它 settings）；
- `courseai.db.bak.<ts>` 是整库备份，作为最后手段。

### 5.4 keychain 问题

CoursePilot 优先读 keychain（`llm_key_<id>` 服务）。注入器写的是 SQLite 明文回退。
若 CoursePilot 在 keychain 里找不到就回退到 `settings`，则明文足够；
若它只在 keychain 里存过才用，则需用户在 CoursePilot UI 里把 `LOCAL_TOKEN` 填一次。
→ 注入器 `install` 结束后**打印一行提示**，`status` 子命令检查
`llm_key_wb000001` 是否非空并给出下一步。**不尝试直接写 Windows 凭据库**
（那需要额外 API 调用与权限，超出"零依赖"边界）。

### 5.5 无 `node:sqlite` 时的降级

若宿主 Node < 22：注入器打印一段可直接粘进 DBeaver/DB Browser 的 SQL，
并提示用户手动执行。桥本身不受影响（桥不读写 `courseai.db`）。

---

## 6. HUD 设计

### 6.1 形态

`GET /` 返回 `text/html`，一个字符串常量（约 200 行），无外部资源。

```
┌─ WorkBuddy ──────────────────────── ● ok ─┐
│                                            │
│   4015.34 / 4808.00 credits                │
│   ████████████████████░░░░░  83.5%         │
│                                            │
│   周期到期  2026-12-12 09:26（剩 1天16小时）│
│   估算偏差  ±0.8%   (12 样本)              │
│                                            │
│   ── 最近调用 ─────────────────────────    │
│   17:26  glm-5.4       1.2k tok   0.83 cr  │
│   17:24  glm-5.4       1.1k tok   0.23 cr  │
│   17:12  hy4std          0.7k tok  0.21 cr │
│                                            │
│   [刷新]  [复制 API Key]                   │
└────────────────────────────────────────────┘
```

### 6.2 数据来源

| 区块 | 来源 | 刷新 |
| --- | --- | --- |
| 余额/百分比 | `/api/credits` | 60s 自动 + 手动 |
| 周期到期 | `cycleEnd` 倒计时 | 前端 setInterval |
| 估算偏差 | `accuracy.maeCredits` | 随 credits |
| 调用流水 | 桥内存 ring buffer（`GET /api/credits` 里带 `recent[]` 或独立 `/api/activity`） | 10s |
| 状态徽标 | `/healthz.status` | 15s |

### 6.3 设计约束

- 单文件、内联 `<style>`/`<script>`，不引用 CDN；
- 颜色只用系统色 + 一个强调色，支持 `prefers-color-scheme`；
- 数字用 `tabular-nums`，避免刷新时抖动；
- **不在 HTML 里内联 LOCAL_TOKEN**（HUD 可被任何本机进程打开）；
  "复制 API Key" 按钮走 `POST /api/reveal` 且要求请求头带 token 才返回完整值——
  或者干脆改成"在终端里 `node bridge.js --print-token`"更简单，取后者。

---

## 7. 关键数据流

### 7.1 CoursePilot 生成笔记（端到端）

```
CoursePilot
   │ POST http://127.0.0.1:8797/v1/chat/completions
   │ Authorization: Bearer <LOCAL_TOKEN>
   │ {model:"glm-5.4", stream:true, messages:[system, user], max_tokens:4096}
   ▼
bridge: allow() → rewrite() → auth.ensure() (token 未过期，无刷新)
   │ POST https://copilot.tencent.com/v2/chat/completions
   │ 全量 header（PROTOCOL §3.1）+ 改写后的 body
   ▼
upstream: 200 text/event-stream
   │ data: {...delta.content:"笔"…}  ×N
   ▼
bridge sse.js: 逐 chunk 转写 → 保留 usage 末包 → 补 keepalive（如需）
   ▼
CoursePilot: 追加正文、结束、写 llm_usage 表（它自己的 cost_usd 用它的价格表，与豆包无关）
```

⚠️ **CoursePilot 的 `llm_usage.cost_usd` 会是 0 或按它的内置价格算**，与 WorkBuddy 的
credit 无关。要让用户看到 credit，靠 HUD，不靠 CoursePilot 的用量页。这一点必须在
README/安装说明里讲明，否则用户会以为两处数字冲突是 bug。

### 7.2 积分面板刷新

```
浏览器 GET /  → HTML
        JS fetch /api/credits
                │
                ▼
        meter.js 缓存命中？ → 是：直接返回（stale 标志）
                            否：POST get-user-resource {} → 聚合 → 缓存 60s
                ▼
        estimate.js 把最近窗口的估算消耗与 meter 差值对齐 → accuracy
```

### 7.3 校准回路

```
t0: remain=4015.34   prev.remain=4015.34
    ├─ 请求A  estimated 0.83（无 usage 包，走 CREDIT_SLOPE 表）
    ├─ 请求B  credit 0.23（有 usage，权威）
    ├─ 请求C  credit 0.06 cacheHit=3008（命中缓存 → 归入 cached 组，不参与 uncached 拟合）
t5m: remain=4014.20
    real = 4015.34 - 4014.20 = 1.14
    est  = 0.83 + 0.23 + 0.06 = 1.12
    → samples.uncached = 2, samples.cached = 1
    → maeCredits = EWMA(|1.14-1.12|) = 0.02（2 样本，<10 不落盘）
    → 只对 estimated 路径的系数做 ≤5% 的微调，绝不覆盖 usage.credit
```

新包到账 / 旧包到期的检测：比较 `TotalCount` 与 `Σ(CapacitySizePrecise)`，
任一变化即视为**包集合变更**，本窗口作废（PROTOCOL §9.4）。

⚠️ **这个回路比第一版设计要脏，实现必须知道三件事**（数据来自 PROTOCOL §9.2 实测）：

1. **估算系数不能由一个通式生成**，必须按 model 查表。上游 `credit` 与目录 `credits`
   倍率**不成比例**：`out/1k ÷ 倍率` 在 0.772（`deepseek-v3-2-volc`）到 2.454
   （`deepseek-v4.1-flash`）之间乱跳，`kimi-k3.1-pro` 的输出单价是 `glm-5.4` 的 3.1 倍
   而倍率只差 1.41 倍。→ `estimate.js` 里放一张 `CREDIT_SLOPE[model] = {in,out}` 表
   （数值见 PROTOCOL §9.2.2），未命中的 model 走"倍率 × 0.35 × (pt+ct)/1000"兜底并强制
   `estimated:true`。
2. **上游有提示缓存折扣，同一 prompt 同一 model 的 `credit` 可以差 4 倍**
   （`glm-5.4` 3000tok：命中缓存 0.15，未命中 0.60）。所以：
   - `est` 与 `real` 的对齐必须按 `prompt_cache_hit_tokens>0` 分组；
   - 样本 <10 个时**不落盘系数**，只报计数，避免早期噪声把表带偏；
   - HUD 的偏差标签文案要写"综合偏差（含缓存折扣与结算延迟）"，不能暗示是单价误差。
3. **结算延迟未量化**，5 分钟窗口是保守猜测（PROTOCOL §14-P3）。
   → `calibration.json` 里存 `windowSec` 与 `samples`，让后续能改窗口而不改代码。

---

## 8. 失败模式与降级

| 场景 | 桥的行为 | 用户可见 |
| --- | --- | --- |
| vault 文件缺失 | 启动成功，`degraded` | HUD 显示"未找到 WorkBuddy 登录凭据" |
| accessToken 过期且 refresh 失败 | 401 + 可读 message | "请重新登录 WorkBuddy 客户端" |
| 上游 5xx | 502 | 错误体带上游 status 与 msg 前 200 字 |
| 上游超时（180s） | 504 | "上游超时" |
| 上游流中断 | 已写 chunk → `finish_reason:"error"` + DONE | 正文截断，UI 提示重试 |
| meter 拉取失败 | 返回上次缓存 + `stale:true` | 余额数字灰显 + "数据可能过期" |
| 探活全失败 | `/v1/models` 返回内置白名单（PROTOCOL §4.4 的 22 个）+ `verified:false` | 型号仍可选，标注"未验证" |
| 端口 8797 被占 | 启动失败，明确报错并提示改 `port` | 报错信息含冲突进程提示 |
| 并发超限 | 排队；队列 >32 则 429 | "桥繁忙" |
| CoursePilot 未退出就注入 | 注入器拒绝（除非 `--force`） | "请先退出 CoursePilot" |

原则：**降级要显式**。任何"看起来正常但其实是假数据"的路径都不允许。

---

## 9. 安全边界

1. **只 bind 回环**。`server.listen(8797, "127.0.0.1")`，不提供 `0.0.0.0` 开关。
2. **不落盘明文 token 到日志**。`log.js` 统一掩码：`Bearer sk-…abcd` → `Bearer ****abcd`。
3. **HUD 不内联 token**（§6.3）。
4. **不读 vault 以外的凭据**。桥只打开 `workbuddy-vault\<region>\*.json` 与自己的 `state/`。
5. **不做任何鉴权绕过**：不伪造 `X-User-Id`、不猜 token、不刷额度、不绕 11140 策略。
   额度耗尽/被拒就如实报错（PROTOCOL §13.2）。
6. **注入器只改 3 个 key**，且先备份整库。

---

## 10. 交付顺序（给实现者的排期建议）

| 阶段 | 内容 | 依赖 |
| --- | --- | --- |
| P0 | `upstream/contract.js`（全部常量）+ `core/auth.js` + `/healthz` | 无 |
| P1 | `core/rewrite.js` + `core/sse.js` + `routes/chat.js` | P0 |
| P2 | `routes/models.js` + 探活缓存 | P0 |
| P3 | `core/meter.js` + `routes/credits.js` | P0 |
| P4 | `core/estimate.js` + 校准 | P1,P3 |
| P5 | `routes/hud.js` | P3,P4 |
| P6 | `tools/injector.mjs` | 无（可与 P1 并行） |
| P7 | `/v1/messages`（可 501 占位） | P1 |

验收关键路径是 **P0→P1→P2→P6**：走通"CoursePilot 选 WorkBuddy profile → 生成一条笔记"
就已经达成 G1/G2/G3。P3–P5 是 G4/G5。

---

## 11. 待验证项（架构层，与 PROTOCOL §14 互补）

| ID | 待验证 | 影响 |
| --- | --- | --- |
| **A1** | `llm_profiles` 的 `kind:"openai"` 是否会额外拼 `/v1` —— 即 `base_url` 该写 `http://127.0.0.1:8797` 还是 `.../v1` | 写错就是 404；从 exe 字符串看是 `<base_url>/v1/chat/completions`，但未在运行态验证 |
| **A2** | CoursePilot 读 key 的优先级（keychain vs `settings.llm_key_*`） | 决定注入器写完是否还要用户手动操作 |
| **A3** | `key_required:true` 时 CoursePilot 是否强制要求非空 key | 若强制，`LOCAL_TOKEN` 必须写成功才能用 |
| **A4** | `max_output_tokens` 是否需要设（不设会不会用 CoursePilot 默认值导致 `11115`） | 影响 §4.3 的预算检查 |
| **A5** | 9 个任务槽是否真的都会被调用（有些任务可能已废弃） | 决定 routing 是否全量覆盖 |
| **A6** | WebView 里内嵌 HUD 是否被 CSP 的 `frame-src` 拦住 | 决定 HUD 是浏览器页还是可内嵌 |
| **A7** | `node:sqlite` 在本机 Node 版本是否可用（需 `--experimental-sqlite`？） | 决定注入器是否需要降级到打印 SQL |
| **A8** | 8797 端口在本机是否被占用 | 启动冲突 |
| **A9** | CoursePilot 是否会在 profile 切换时清空 `llm_usage` 或重算 cost | 影响"两处数字冲突"的解释文案 |
| **A10** | 桥的 8 并发上限是否够（CoursePilot 一次批量任务会并发几个） | 排队策略是否要调 |
| **A11** | `data.models[]` 里 `supportsToolCall` / `reasoning.supportedEfforts` 是否按模型真实（只有 38 条静态快照） | 决定 `/v1/models` 是否要把 `tools` 能力写进 `x_workbuddy` 供 CoursePilot 关闭工具面板 |
| **A12** | CoursePilot 的历史记账是否会因为 `usage.x_workbuddy.credit` 为估算值而算错单价 | 决定是否要把估算字段放在顶层 `x_workbuddy` 而不是 `usage` 里（避免被当标准 usage 解析） |
| **A13** | HUD 的 60s 缓存与 5min 校准窗口叠加后，用户点"立即刷新"看到的是否为真值 | 决定是否要给 `/api/credits?fresh=1` 强制绕过缓存 |
