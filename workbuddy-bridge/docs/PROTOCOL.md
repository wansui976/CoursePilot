# WorkBuddy ↔ CoursePilot 桥接协议规格书（PROTOCOL.md）

> 状态：v1.0 事实基线（基于 2026-12-10 本地探针实测，不是上游公开文档）
> 作用域：本地桥 `http://127.0.0.1:8797` 与 WorkBuddy 上游之间的线协议，以及桥对外暴露给 CoursePilot 的契约
> 图例：🧪 = 本次探针实测；⚠️ = 未验证/推断；🔒 = 硬门槛

---

## 0. 文档定位

本文件只描述**线上字节**：谁发什么 header、什么 body、什么响应、错误如何映射。
组件划分、线程模型、文件布局见 `ARCHITECTURE.md`。

上游没有任何公开 API 文档。以下全部结论来自对 WorkBuddy 桌面插件（`CLI/2.63.2 CodeBuddy/2.63.2`）
自身请求的抓包复现，探针脚本存于 `D:\DSH\ws\_probe\wb_*.mjs`，原始响应存于 `_probe\out\`。
上游随时会改，任何一条结论都可能次日失效（见 §13）。

### 证据清单

| 文件 | 覆盖内容 |
| --- | --- |
| `_probe/out/models.json` | `GET /v2/enterprises/personal/models` 原始 38 条 |
| `_probe/out/v3config.json` | `GET /v3/config` 原始 34 条（含 aliases / reasoning / relatedModels） |
| `_probe/out/credits.json` | meter 响应 29 个 Account 包全字段 |
| `_probe/out/availability.json` | 34 个 model id 的 chat 探活全表 |
| `_probe/out/sse_glm54.txt` / `sse_free.txt` / `sse_ds_flash.txt` | 三种 SSE 样本原文 |
| `wb_probe5.mjs` | 逐 header 剥离实验 |
| `wb_probe6.mjs` | token 轮换、空/垃圾 bearer、12 并发 |
| `wb_probe11140.mjs` | 策略码与上下文超限 |
| `_probe/out/credit_slopes.json` | 22 个 model 的双点反解原始数据（`A`/`B` 两点 `pt`/`ct`/`credit` + `inPer1k`/`outPer1k`），§9.2 全表来源 |
| `wb_credit_sweep.mjs` / `wb_slope_report.mjs` | 全模型 credit 斜率扫描与量化校验 |
| `wb_credit_determinism.mjs` / `wb_credit_cache.mjs` | credit 非确定性归因（同 prompt 重复 + 前缀扰动 → 证实缓存折扣） |
| `wb_token_calib.mjs` / `wb_credit_field*.mjs` | token 密度与 credit 系数初测 |

---

## 1. 常量与身份

```
CHAT_HOST   = https://copilot.tencent.com        # chat / models / refresh 都在这
BILL_HOST   = https://www.codebuddy.cn           # meter / v3config 在这
USER_AGENT  = CLI/2.63.2 CodeBuddy/2.63.2
ORIGIN      = https://www.codebuddy.cn
X_DOMAIN    = www.workbuddy.cn                   # 来自 vault 的 auth.domain，注意与 Origin 不同域
VAULT_DIR   = %USERPROFILE%\.workbuddy-bridge\vault\<region>\<accountId>.json
```

⚠️ **两个域名的坑**：`Origin`/`Referer` 用 `codebuddy.cn`，但 `X-Domain` 取 vault 里的
`auth.domain`（实测为 `www.workbuddy.cn`）。不要统一成同一个域。

### 上游端点总表（实现时全部收敛到 `upstream/contract.js`）

| 用途 | 方法 + URL | 鉴权 | 实测 |
| --- | --- | --- | --- |
| 对话 | `POST https://copilot.tencent.com/v2/chat/completions` | Bearer + 三件套 | 🧪 200，标准 OpenAI SSE |
| 模型目录 | `GET https://copilot.tencent.com/v2/enterprises/personal/models` | Bearer | 🧪 200，38 条 |
| 积分余额 | `POST https://www.codebuddy.cn/v2/billing/meter/get-user-resource` | Bearer | 🧪 200，29 个包 |
| 客户端配置 | `GET https://www.codebuddy.cn/v3/config` | **匿名可读** | 🧪 200，34 条 |
| 刷新令牌 | `POST https://copilot.tencent.com/v2/plugin/auth/token/refresh` | `X-Refresh-Token` | 🧪 200 |

`meter` 的 body 是**空对象 `{}`**（不是缺省、不是 `{}` 之外任何字段）。

### vault 结构（读，不改造）

```json
{
  "version": 1,
  "accountId": "xxxxxxxxxxxxxxxxxxxxxxxx",
  "refreshedAtMs": 1765342000000,
  "auth": {
    "accessToken": "<JWT>",
    "refreshToken": "<opaque>",
    "expiresAt": 1797993978,
    "refreshExpiresAt": 1798166777,
    "lastRefreshTime": 1765342000,
    "domain": "www.workbuddy.cn"
  },
  "account": {
    "uid": "1447df8a-2595-43cd-bd17-e5083b97d5f7",
    "nickname": "...",
    "uin": "330139311825"
  }
}
```

`accessToken` 是 JWT，payload 含 `iss=https://www.workbuddy.cn/auth/realms/copilot`、
`app_type=codebuddy`、`token_source=enterprise_switch`。桥**不解析 JWT 做业务判断**，
只用 `auth.expiresAt` 做提前刷新触发。

---

## 2. 令牌生命周期

### 2.1 刷新 🧪

```
POST https://copilot.tencent.com/v2/plugin/auth/token/refresh
X-Refresh-Token: <refreshToken>
X-Auth-Refresh-Source: workbuddy
Content-Type: application/json

{}
```

成功响应：

```json
{
  "code": 0,
  "msg": "OK",
  "requestId": "…",
  "data": {
    "accessToken": "<NEW_JWT>",
    "expiresIn": 2419200,
    "refreshExpiresIn": 2591999,
    "refreshToken": "<NEW_REFRESH>",
    "tokenType": "Bearer",
    "sessionState": "…"
  }
}
```

失败形态（实测）：

| 输入 | 状态 | body |
| --- | --- | --- |
| 缺 `X-Refresh-Token` | 400 | `{"code":10001,"msg":"10001:refreshToken is empty"}` |
| 垃圾 token | 401 | `{"code":12153,"msg":"12153:refresh token failed:10000:token format error"}` |

### 2.2 三条必须写进实现的规则

1. 🧪 **refresh 会轮换 refreshToken**。写完新 token 后旧的 `refreshToken` 不可再用，
   必须原子替换 `accessToken + refreshToken + expiresAt + refreshExpiresAt`（同目录 `*.tmp` → rename）。
2. 🧪 **旧 accessToken 刷新后不会立刻失效**（实测新旧 token 都能 200）。
   所以刷新失败时保留旧 accessToken 作为回退，不要因为一次 401 就清空凭据。
3. `expiresIn = 2419200`（28 天）。刷新窗口设在 `expiresAt - 2h`；CoursePilot 长时间空闲后
   首次请求可能正好撞上过期，此时桥必须先刷新再转发，而不是把 401 抛给前端。

### 2.3 没有刷新路径时的行为

若 vault 缺失/不可读：桥**必须仍能启动**，`/healthz` 返回 `status:"degraded"`，
`/v1/chat/completions` 直接返回 `503 + {"error":{"type":"workbuddy_no_credential"}}`。
不要为了"看起来正常"而返回假数据。

---

## 3. Header 规格

### 3.1 全量 header（桥发出的官方通道特征）

```
Authorization: Bearer <accessToken>              🔒 唯一硬门槛
Accept: application/json, text/plain, */*
Content-Type: application/json
Origin: https://www.codebuddy.cn
Referer: https://www.codebuddy.cn/
User-Agent: CLI/2.63.2 CodeBuddy/2.63.2
X-Requested-With: XMLHttpRequest
X-CodeBuddy-Request: 1
X-Agent-Purpose: conversation
X-IDE-Name: WorkBuddy
X-IDE-Type: WorkBuddy
X-Product: WorkBuddy
X-IDE-Version: 5.8.3
X-User-Id: <account.uid>                          # UUID
X-Domain: <auth.domain>                           # www.workbuddy.cn
X-Conversation-ID: <uuid v4>
X-Conversation-Request-ID: <uuid v4>
X-Conversation-Message-ID: <uuid v4>
X-Root-Request-ID: <uuid v4>
```

### 3.2 实测严格性分级（这一点与"必须全发"的直觉相反）

🧪 逐个剥离实验结论：

| 实验 | 结果 |
| --- | --- |
| 完全不带 4 个会话头 | 200 |
| 会话 ID 填 `not-a-uuid` | 200 |
| 删 `Origin` / `Referer` | 200 |
| 删全部 `X-IDE-*` / `X-Product` / `X-Agent-Purpose` / `X-CodeBuddy-Request` | 200 |
| `X-User-Id: not-a-uid` | 200 |
| `X-Domain: example.com` | 200 |
| `X-IDE-Version: 0.0.1` | 200 |
| `User-Agent: curl/8.4.0` | 200 |
| **空 bearer / `abc.def.ghi`** | **401 + APISIX openresty HTML** |

结论：
- 除 `Authorization` 外，上述 header **没有一个是鉴权门槛**，它们只影响「是否被识别为官方客户端」。
- 但 🧪 缺失会话头时响应 `id` 前缀会变成 `cmb-`（服务端自造），
  且 `User-Agent` 换成 curl 时 SSE 里出现 `: heartbeat` 注释行。
- 因此规范仍要求**全量发送**：代价是几个 UUID，收益是行为与官方通道一致、可复现。
  实现上把 header 构造收敛到一个 `buildHeaders(ctx)`，不要散落在各处。

⚠️ 会话三件套语义（推断）：`X-Conversation-ID` 标识一段对话，`X-Conversation-Request-ID`
标识一次请求，`X-Conversation-Message-ID` 标识这条用户消息。建议桥为**每个 CoursePilot 会话**
稳定复用同一个 `X-Conversation-ID`（可用 CoursePilot 的会话 id 派生），
其余三个每次请求新生成。

---

## 4. 模型目录

### 4.1 两个目录端点

```
GET https://copilot.tencent.com/v2/enterprises/personal/models   # 38 条，需 Bearer
GET https://www.codebuddy.cn/v3/config                            # 34 条，匿名可读
```

🧪 `/v3/config` **不带 Bearer 也返回 200**；`/models` 与 meter 端点不带 Bearer 返回 401（openresty HTML）。
→ 桥可以在凭据失效时仍从 `/v3/config` 拿到倍率表用于展示，但**探活必须走 `/models` 授权通道**。

### 4.2 响应骨架（🧪 实测结构，别按"agents 里套模型对象"去写解析器）

`data` 有 10 个顶层键：
`agents` / `defaultVideoModel` / `endpoint` / `links` / `mergeStrategy` / `models` /
`modelPromotions` / `productFeatures` / `productFeaturesConfig` / `stagingEndpoint`。

**关键：模型详情在 `data.models`（38 条对象数组）；`data.agents[].models` 只是字符串 id 数组。**

```json
{
  "code": 0,
  "data": {
    "endpoint": "https://copilot.tencent.com",
    "mergeStrategy": "merge",
    "models": [
      {
        "id": "glm-5.4",
        "credits": "x0.69 credits",
        "maxInputTokens": 1000000,
        "maxOutputTokens": 32768,
        "isDefault": false,
        "vendor": "zhipu",
        "supportsImages": false,
        "supportsToolCall": true,
        "reasoning": { "canDisableThinking": true, "defaultEffort": "medium",
                       "supportedEfforts": ["off","low","medium","high"] },
        "descriptionZh": "…"
      }
    ],
    "agents": [
      { "name": "cli", "models": ["hy4std", "glm-5.4", "kimi-k3.1-pro", "…"] },
      { "name": "promptHookEvaluator", "models": ["…"] }
    ],
    "productFeaturesConfig": {
      "ModelRateLimitCap": { "lines": [{ "displayName": "Hy4 flash",
                                         "freeId": "hy4flash-free", "paidId": "hy4flash",
                                         "allowPaidSwitch": true }] },
      "ModelTrialBanner": { "banners": [{ "firstUseTimeKey": "hy4.first_user_time",
                                          "modelId": "hy4-preview-f",
                                          "targetModelId": "hy4-preview", "trialDays": 14 }] }
    }
  }
}
```

解析要点（写进 `upstream/catalog.js`）：

```js
const models = data.models ?? [];                      // 38 条，真正的目录
const listed = new Set(models.map(m => m.id));
const agentIds = (data.agents ?? []).flatMap(a => a.models ?? []);  // 字符串，不是对象
// agent 列表只用来做「推荐集」，不能当目录源：13 个 agent 共 20 个 id，去重后没覆盖全 38 条
```

🧪 实测数量：`data.models` **38 条**；`agents` **13 个**（`cli` 18 个 id、
`promptHookEvaluator` 1、`Explore` 1、`Bash` 1，其余为空）；
`models` 里 **32 条有 `credits` 字符串**，6 条没有：
`auto`、`hunyuan-chat`、`hunyuan-image-alpha`、`hunyuan-image-alpha-edit`、
`kling-video-v3`、`minimax-video-h3`。

⚠️ **`default` 的坑**：目录写 `x2.20 credits`，但实测 `default`、`auto`、`hy4flash-free`
的 `usage.credit` 恒为 0 或极小（被内部路由到免费模型 `hy4-flash-free`）。
倍率列只用于展示排序，不能用于计费估算（见 §9.2.3）。

### 4.3 倍率解析

🧪 倍率字段是**字符串**，形如 `"x0.69 credits"` / `"x0.00"` / `"x2.20 credits"`：

```js
const m = /^x([0-9.]+)/.exec(model.credits ?? "");
const multiplier = m ? Number(m[1]) : null;   // null = 不定价/浮动（如 auto）
```

🧪 已测倍率表（`models` 侧 / `config` 侧存在差异，标 * 者为两侧不一致）：

| model id | 倍率 | model id | 倍率 |
| --- | --- | --- | --- |
| `hy4std` | 0.29 | `kimi-k3-1` | 1.62 |
| `hy4flash-free` | 0.00 | `kimi-k2.8-preview` | 0.77 |
| `hy4flash` | 0.03 | `space-bunny` | 0.08 |
| `hy4-preview-x` | 0.29 | `minimax-m3.1-flash` | 0.08 |
| `minimax-m4` | 0.35 | `deepseek-v4-pro` | 0.51 |
| `minimax-m2.5` | 0.18 | `step-5` | 0.33 |
| `deepseek-v4.1-flash` | 0.11 | `mimo-v2.6-pro` | 0.13 |
| `deepseek-v4-flash` | 0.17 | `fast-model` | 0.15 |
| `deepseek-v3-2-volc` | 0.29 | `balanced-model` | 0.50 |
| `glm-5.4` | 0.69 | `deep-model` | 1.00 |
| `glm-5.3` | 0.69 | `default` | 2.20 / 2.00* |
| `glm-5.3-flash` | 0.08 | `glm-5.0` | 0.80 |
| `glm-5.2` | 0.79 | `glm-4.7` / `glm-4.6` | 0.23 |
| `kimi-k3.1-pro` | 0.97 | `glm-4.6v` | 0.11 |
| `kimi-k2.5` | 0.45 | `kimi-k2-thinking` | 0.54 |
| `hunyuan-2.0-thinking` | 0.04 | `hunyuan-chat` | 0.10（仅 config） |
| `auto` | —（浮动） | | |

图像/视频条目（`hunyuan-image-alpha`、`hunyuan-image-alpha-edit`、`kling-video-v3`、
`minimax-video-h3`）无倍率，且**不能走 chat 端点**（见 4.4）。

### 4.4 可用性必须本地过滤（🧪 34 个 id 全表探活）

🧪 34 个 id 全表探活：**22 个 200**；另有 `auto`（不在目录里、单独测）也是 200 → 已知可达共 23 个。

| 分类 | model id |
| --- | --- |
| 200 可用（22/34 + `auto`） | `hy4std` `hy4flash` `hy4flash-free` `default` `glm-5.4` `glm-5.3` `glm-5.3-flash` `glm-5.2` `kimi-k3.1-pro` `kimi-k3-1` `kimi-k2.5` `kimi-k2.8-preview` `deepseek-v4-pro` `deepseek-v4-flash` `deepseek-v4.1-flash` `deepseek-v3-2-volc` `step-5` `minimax-m4` `minimax-m3.1-flash` `mimo-v2.6-pro` `space-bunny` `hunyuan-chat`；另 `auto` |
| 400 `11102` model not found / not supported on chat（7） | `minimax-m2.5` `glm-5.0` `glm-4.7` `glm-4.6` `glm-4.6v` `kimi-k2-thinking` `hy4-preview-x` |
| 400 `11103` backend not supported（4） | `hunyuan-image-alpha` `hunyuan-image-alpha-edit`（`hunyuan-stream`）；`kling-video-v3` `minimax-video-h3`（`maas`） |
| 400 `11150` reasoning effort 不支持（1） | `glm-5.0-turbo` |

🧪 **上游会改写 model 回显**：`hy4std`→`hy4`，`hy4flash`→`hy4-flash`，
`hy4flash-free`/`default`→`hy4-flash-free`。桥不能假设回显 == 请求值；
`/v1/models` 返回的 `id` 必须是**请求侧的名字**，否则 CoursePilot 回传就 404。

⚠️ **目录宣称 `maxInputTokens: 1000000`，实测上下文上限是 100000 tokens**：
超限返回 `400 {"code":11115,"msg":"prompt is too long: 100001 tokens > 100000 maximum"}`。
桥的预算检查按 100k 保守估算。

---

## 5. Body 改写规则

上游 chat 端点的容错比预期宽（未知字段、`max_tokens:-5`、`max_tokens:999999`、`tools:[]`
全都 200），但**以下几条是硬失败或会污染对话**，必须改写。

### 5.1 逐条规则 + 伪代码

```
function rewriteBody(req, ctx):
    body = clone(req)

    # R1 stream 强制为 true
    body.stream = true
    # 上游非流式路径行为未测；桥恒用 SSE，杜绝两条路径。

    # R2 role 归一：developer → system
    for msg in body.messages:
        if msg.role == "developer": msg.role = "system"

    # R3 确保 system 头存在（上游 agent 会注入自己的 system，
    #    缺失时模型行为与官方通道不一致）
    if body.messages[0].role != "system":
        body.messages.unshift({ role: "system",
                                content: ctx.systemPreamble })   # 可配置，默认空串则跳过

    # R4 剔除 reasoning_effort == "off"
    #    🧪 上游对不受支持的 effort 直接 400 11150；
    #    官方插件自身从不下发 "off"，桥也不发。
    if body.reasoning_effort == "off": delete body.reasoning_effort
    if body.reasoning and body.reasoning.effort == "off":
        delete body.reasoning

    # R5 tool_choice 归一
    #    "auto"/"none"/"required" 原样；{type:"function",function:{name}} 原样；
    #    其它形状（如 OpenAI 新版 {type:"allowed_tools"}）降级为 "auto"
    body.tool_choice = normalizeToolChoice(body.tool_choice)

    # R6 tool schema 归一
    #    缺 type:"function" 的裸 schema、缺 parameters 的，补齐为
    #    { type:"function", function:{ name, description?, parameters:{type:"object",properties:{}} } }
    body.tools = normalizeToolSchemas(body.tools)

    # R7 丢弃 assistant 历史里的 reasoning_content
    #    回传给上游的 reasoning_content 会让它在下一轮重复输出思考文本
    for msg in body.messages:
        if msg.role == "assistant": delete msg.reasoning_content
        delete msg.reasoning        # 同义字段一并清

    # R8 参数白名单（只为稳定性，不是绕校验）
    ALLOW = [model, messages, max_tokens, temperature, top_p,
             tool_choice, tools, stop, response_format, stream]
    body = pick(body, ALLOW)
    delete body.stream_options      # 上游不认，透传只会制造噪声
    # 明确丢弃：n（被静默忽略）、presence_penalty、frequency_penalty、
    #           logprobs、top_logprobs、user、metadata、parallel_tool_calls

    # R9 请求形状只能是 chat/completions
    #    🧪 {"input":[...]}（Responses API 形状）→ 400 11133 extError{param:"messages"}
    #    桥不做 Responses 兼容层。
    return body
```

### 5.2 实测支撑表

| 行为 | 实测结果 |
| --- | --- |
| `messages` 含多条 system / 无 system / user 在前 | 全部 200 |
| `content` 用 `[{type:"text",text:"…"}]` 数组 | 200 |
| assistant 历史带 `reasoning_content` | 200（但会产生重复思考，故 R7 仍要清） |
| `content: ""` | **400 `11133` extError.code `1210`** |
| `tool_calls` 往返 + `role:"tool"` 回传 | 200，`usage.credit=0.05` |
| `n: 2` | 200，响应仍单 choice（静默忽略） |
| 未知顶层字段 `foo_param` | 200 |
| `stop: ["\n\n","END"]` | 200 |
| 200 个 tools | 200 |
| 无 `max_tokens` | 200 |

🧪 tool 分片形态（解析器必须支持 `arguments` 跨 chunk 累积）：

```json
{"choices":[{"delta":{"tool_calls":[{"id":"call_b73a6e7d8c71443faa71f9f1",
  "type":"function","function":{"name":"get_weather","arguments":"{\""},"index":0}]}}]}
```

### 5.3 空 content 的桥侧防御

🧪 `content:""` 会 400。桥在转发前把空文本消息替换为 `"(empty)"`，
或整条 drop 并在日志里记 `dropped_empty_message`。**不要**原样透传。

---

## 6. SSE 响应形态

### 6.1 实测样本（`glm-5.4`，节选自 `out/sse_glm54.txt`）

```
data: {"id":"cmb-…","object":"chat.completion.chunk","created":1765342000,
       "model":"glm-5.4","choices":[{"index":0,"delta":{"role":"assistant","content":""},
       "finish_reason":null}]}

data: {"id":"cmb-…","object":"chat.completion.chunk","model":"glm-5.4",
       "choices":[{"index":0,"delta":{"content":"你好"},"finish_reason":null}]}

data: {"id":"cmb-…","object":"chat.completion.chunk","model":"glm-5.4",
       "choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: {"id":"cmb-…","object":"chat.completion.chunk","model":"glm-5.4",
       "choices":[],"usage":{"prompt_tokens":32,"completion_tokens":1200,
       "total_tokens":1232,"credit":0.83}}

data: [DONE]
```

🧪 **末包 `usage` 的完整字段（实测形状，桥直接透传，不要裁剪）**：

```json
"usage": {
  "prompt_tokens": 3018,
  "completion_tokens": 4,
  "total_tokens": 3022,
  "completion_tokens_details": { "accepted_prediction_tokens": 0, "audio_tokens": 0,
      "reasoning_tokens": 1, "rejected_prediction_tokens": 0, "cached_tokens": 0 },
  "prompt_tokens_details":      { "accepted_prediction_tokens": 0, "audio_tokens": 0,
      "reasoning_tokens": 0, "rejected_prediction_tokens": 0, "cached_tokens": 0 },
  "prompt_cache_hit_tokens": 0,
  "prompt_cache_miss_tokens": 3018,
  "cache_read_input_tokens": 0,
  "cache_creation_input_tokens": 0,
  "prompt_cache_write_tokens": 0,
  "completion_thinking_tokens": 1,
  "credit": 0.6,
  "cached_tokens": 0,
  "quota": null
}
```

要点：
- **`credit` 是权威计费值**（Float，按 0.01 量化）；`quota` 实测**恒为 `null`**，不要指望它。
- `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` 是本桥观察折扣的唯一线索（§9.2.3）。
- CoursePilot 只认 `prompt_tokens` / `completion_tokens` / `total_tokens`，
  其余字段桥**附加**为 `usage.x_workbuddy`，不污染标准字段。
- 若 `stream_options.include_usage` 未开，桥上仍要**无条件**补发末包 usage。

### 6.2 解析器硬性要求

1. **末包 `choices: []` + `usage`**。usage 必须保留并透传给 CoursePilot（`stream_options.include_usage`
   的语义由桥上保证，而不是要求上游支持）。
2. 🧪 支持以 `:` 开头的**注释行**（`": heartbeat"`）。实测仅在 `User-Agent: curl/*` 时出现，
   但解析器不能假设它不出现。
3. 支持裸空行分隔、支持无 `data: ` 前缀的尾部碎片、支持 `data:[DONE]`（无空格）。
4. 分片边界不保证在 `\n\n` 上，必须做跨 TCP chunk 的行缓冲。
5. 🧪 **上游几乎不发心跳**（30.2s 长生成实测 0 次）。桥必须**自己**向 CoursePilot
   每 ≤15s 补一条 `: keepalive` 注释，否则 CoursePilot 侧 HTTP 客户端会先超时。

### 6.3 到 CoursePilot 的转写

桥对外必须是**标准 OpenAI SSE**：

- 原样转发 `choices[].delta.content` / `delta.reasoning_content` / `delta.tool_calls`；
- `id` 保留上游 id（`cmb-` 前缀可留，CoursePilot 只当字符串）；
- `model` 字段改写为**请求侧 model 名**（不是上游回显名）；
- 末包保持 `choices: []` + `usage`，不要合成 `choices[0].finish_reason` 之外的假字段；
- `[DONE]` 原样结尾。

---

## 7. 积分（meter）协议

```
POST https://www.codebuddy.cn/v2/billing/meter/get-user-resource
Authorization: Bearer <accessToken>
Content-Type: application/json

{}
```

⚠️ 必须 POST。🧪 `GET` 同一路径返回 `404 page not found`。

### 7.1 响应骨架（实测 29 个包）

```json
{
  "code": 0,
  "data": {
    "Response": {
      "Data": {
        "Accounts": [
          {
            "AccountId": "…", "Uin": "330139311825", "AppId": 0,
            "PackageCode": "…", "PackageName": "CodeBuddy个人版拉新权益包",
            "PackageType": "…", "PkgSourceType": "…",
            "ProductCode": "p_tcaca", "ProductName": "腾讯云代码助手",
            "CapacityType": "…", "CapacityUnit": "credits",
            "CapacitySize": 1500, "CapacityUsed": 792, "CapacityRemain": 707,
            "CapacitySizePrecise": "1500.00000000",
            "CapacityUsedPrecise": "792.65999921",
            "CapacityRemainPrecise": "707.34000079",
            "CycleStartTime": "2026-11-12 09:26:29",
            "CycleEndTime": "2026-12-12 09:26:28",
            "DeductionStartTime": 1762900000000,
            "DeductionEndTime": 1765520000000,
            "Status": 0, "Threshold": 0,
            "SupportAutoRenew": false, "SupportManualRenew": false, "AutoRenewFlag": 0,
            "ExpiredTime": "", "Region": "ap-others", "Zone": "ap-others-4",
            "FeeType": "…", "OriginUnit": "…",
            "AccountAttributes": [{ "Key": "grantSource", "Value": "welcom…" }]
          }
        ],
        "TotalCount": 29,
        "TotalDosage": 4015
      }
    }
  }
}
```

### 7.2 聚合口径（🔒 定死，避免各端算法打架）

- `total  = Σ CapacitySizePrecise`  → 实测 4808.00
- `used   = Σ CapacityUsedPrecise`   → 实测 792.66
- `remain = Σ CapacityRemainPrecise` → 实测 4015.34
- `used + remain == total` 必须成立；不等则以 `remain = total - used` 校正并记 `inconsistent: true`。
- 🧪 `TotalDosage = 4015` 是 **`Σ CapacityRemain` 的整数截断**，不是独立求和、也不是累计消耗。
  它不是"已用量"，不要拿来当 `used`。`TotalCount = 29 = Accounts.length`，只是包计数。
- `cycleEnd = min(Status==0 的 CycleEndTime)`（当前还有余额的包里最早到期的那天）。
- 只统计 `Status == 0` 的包（实测 29 包全为 0；非 0 视为失效包，进 `packages[]` 但标 `active:false`，
  不参与 total/used/remain 求和）。

### 7.3 归一化输出（桥 `/api/credits`）

见 §8.5。

---

## 8. 桥对外契约（CoursePilot 视角）

基址 `http://127.0.0.1:8797`。所有响应 `Content-Type` 明确，不依赖默认。

### 8.1 `GET /healthz`

```json
{
  "status": "ok",              // ok | degraded | down
  "uptimeMs": 51230,
  "version": "1.0.0",
  "upstream": { "chat": "ok", "models": "ok", "meter": "ok", "lastProbeMs": 41230 },
  "credential": { "present": true, "expiresInSec": 12345678, "accountId": "…", "maskedUid": "1447df8a…" },
  "concurrency": { "inflight": 0, "max": 8 }
}
```

- `degraded`：凭据可读但上游探活失败，或 vault 缺失。
- 永不 5xx。健康检查的失败本身不是健康检查的失败。

### 8.2 `GET /v1/models`

```json
{
  "object": "list",
  "data": [
    { "id": "glm-5.4", "object": "model", "owned_by": "workbuddy", "created": 1765342000,
      "x_workbuddy": { "multiplier": 0.69, "credits": "x0.69 credits",
                       "max_input_tokens": 100000, "max_output_tokens": 64000,
                       "reasoning": { "canDisableThinking": true, "defaultEffort": "medium" },
                       "verified": true } }
  ]
}
```

🔒 **`id` 里绝不拼接倍率**。CoursePilot 会把 `id` 原样回传到 `/v1/chat/completions`，
一旦变成 `glm-5.4@0.69` 上游就 `11102 model not found`。倍率只放在 `x_workbuddy.multiplier`。

- 只列 `verified:true` 的条目（§4.4 的 200 可用集）。
- 探活结果缓存 30 分钟，落盘 `state/models.<accountId>.json`，启动时先用缓存、后台再刷。
- `verified:false` 的条目**不出现**在 `data` 里（避免 CoursePilot 把用户切到必挂的模型）。

### 8.3 `POST /v1/chat/completions`

请求：标准 OpenAI body，`stream` 可省略（桥恒按流式处理并返回 SSE）。
响应：`text/event-stream`，OpenAI chunk 格式，末包带 usage，结尾 `data: [DONE]`。

非流式（`stream:false`）处理：桥内部仍走上游流式，**聚合**成单个 `chat.completion` 对象返回。
理由：上游非流式路径未验证，多一条路径多一处不可控。

```json
{
  "id": "cmb-…", "object": "chat.completion", "created": 1765342000,
  "model": "glm-5.4",
  "choices": [{ "index": 0, "message": { "role": "assistant", "content": "…" },
                "finish_reason": "stop" }],
  "usage": { "prompt_tokens": 32, "completion_tokens": 1200, "total_tokens": 1232,
             "x_workbuddy": { "credit": 0.83, "estimated": false } }
}
```

🧪 usage 里上游直接给了 `credit` 字段 → **chat 侧不需要估算**，照抄即可，
`estimated:false`。估算只用于桥自身在无 usage 包时的兜底（§9）。

### 8.4 `POST /v1/messages`（Anthropic 兼容，可选）

只为兼容 Anthropic 形态客户端。接受 `system`/`messages`/`max_tokens`/`tools`，
内部转 OpenAI 形态后走同一条链路；响应转成 `message_start → content_block_delta → message_stop`
事件序列，`usage` 放 `input_tokens/output_tokens`。

优先级 P2：**不可用时返回 `501 {"error":{"type":"not_implemented"}}`，
不要让 CoursePilot 以为它可用**。CoursePilot 现在只走 OpenAI 通道（见 ARCHITECTURE §2）。

### 8.5 `GET /api/credits`

```json
{
  "total": 4808.00,
  "remain": 4015.34,
  "used": 792.66,
  "unit": "credits",
  "cycleEnd": "2026-12-12T09:26:28+08:00",
  "cycleStart": "2026-11-12T09:26:29+08:00",
  "fetchedAt": "2026-12-10T17:26:36+08:00",
  "stale": false,
  "source": "meter",
  "packages": [
    { "name": "CodeBuddy个人版拉新权益包", "size": 1500, "used": 792.66, "remain": 707.34,
      "cycleEnd": "2026-12-12T09:26:28+08:00", "active": true }
  ],
  "accuracy": { "model": "slope-fit", "estimated": true, "sampleCount": 12,
                "sampleCountCached": 5, "maeCredits": 0.04, "biasRatio": 1.02,
                "slopesVersion": "credit_slopes.json@2026-12-10", "windowSec": 300 }
}
```

- 缓存 60s；`stale:true` 表示拿的是超过 5 分钟的旧值（上游不可达时的降级）。
- 时区：上游 `CycleEndTime` 是**无时区字符串**（`"2026-12-12 09:26:28"`），按 **Asia/Shanghai** 解释。
- `accuracy.model` 三种取值，语义不许混：
  `"upstream-usage"`（全部请求都有 `usage.credit`，无需估算）、
  `"slope-fit"`（用 PROTOCOL §9.2.2 的按模型系数）、
  `"session-delta-calibrated"`（已用 meter 差值校准过）。
- `accuracy.estimated:true` 时 HUD 必须显示估算徽标；**这个字段禁止在桥侧被省略或设为 false**，
  除非窗口内每个请求都拿到了 `usage.credit`。

### 8.6 `GET /` — HUD

单文件 HTML，零依赖，内联 CSS/JS，内容：

- 余额环（`remain/total`）+ 剩余额度数字；
- 周期到期倒计时（到 `cycleEnd`）；
- 最近 20 次调用的 model / tokens / credit 流水（来自桥本地 ring buffer，不落库）；
- `status` 徽标（ok/degraded）与上游探活时间；
- 手动"刷新"按钮 → `GET /api/credits?refresh=1`。
- 不内联任何远端资源（CSP 友好，CoursePilot 的 CSP 已含 `http://127.0.0.1:*`）。

### 8.7 `GET|POST /api/checkin` — Buddy加油站每日签到

🧪 **实测更正**：早期版本这里写「上游不存在签到端点」，那是**探测方法错了**得出的结论。真实活动
在两个端点，且都**只认 POST**（同一路径 GET → `404 page not found`），并且必须穿**完整的 billing
header 集**（与 `get-user-resource` 同一套 14 个 header）——早期探测漏了 header，上游直接回 401/404，
于是被误判成"端点不存在"。

| 端点 | 方法 | 语义 |
| --- | --- | --- |
| `/v2/billing/meter/checkin-activity-status` | POST | 只读状态，`code:0` + 完整活动数据 |
| `/v2/billing/meter/daily-checkin` | POST | **领取动作**；今天已领则 `400 {code:10001,msg:"今天已签到，请明天再来"}` |

实测 `checkin-activity-status` 返回（2026-12-10）：

```json
{ "code": 0, "msg": "OK", "requestId": "651e317a-…",
  "data": { "active": true, "today_checked_in": true, "streak_days": 23,
    "daily_credit": 100, "today_credit": 100, "is_streak_day": false,
    "next_streak_day": 0, "streak_bonus_days": 0, "streak_bonus_credit": 0,
    "week_checkin_days": 0, "week_progress": [false,false,false,false,false,false,false],
    "total_credits": 2300,
    "start_time": "2026-09-30 00:00:00", "end_time": "2026-12-31 23:59:59",
    "theme_name": "Buddy加油站", "season": 10, "activity_name": "Buddy应用",
    "claim_button_text": "立即领取",
    "action_button": { "show": true, "text": "体验Buddy应用",
      "action": "workbuddy://home?openBuddySwitcher=true" } } }
```

桥把两个动词拆成两个语义，**不是**同一个 handler：

- `GET /api/checkin` → 只读状态，归一化为 camelCase：
  `{ ok, supported:true, object:"checkin", active, todayCheckedIn, streakDays, dailyCredit,
  todayCredit, isStreakDay, nextStreakDay, streakBonusDays, streakBonusCredit, totalCredits,
  weekCheckinDays, weekProgress[], window:{start,end}, themeName, season, activityName,
  claimButtonText, action, source:"upstream", fetchedAt, ageMs, stale, paths }`
- `POST /api/checkin` → 领取。**先 GET 状态再决定是否打领取接口**：今天已签就直接回
  `{ ok:true, claimed:false, alreadyCheckedIn:true, credit:0, streakDays, message:"今天已签到" }`
  并且**不发**那个注定 400 的请求。真领取成功回 `{ ok:true, claimed:true, credit, streakDays,
  isStreakDay }`；上游别的错误码原样透传 `{ ok:false, type:"checkin_claim_rejected", code, message }`。

状态缓存 60s；`?refresh=1` 强制刷新；上游挂了降级到上一次成功值并标 `stale:true` + `degraded:true`，
**不把余额清空**。领取成功后自动 `meter.invalidate()`——领了积分余额就变了，HUD 下一拍要读新值。

HUD 顶部"Buddy加油站"卡片：今日可得 / 连签天数 / 活动截止 / 本周七天格；按钮文案用上游
`claim_button_text`，已签则禁用并写"今日已签"。状态读不到时徽标显示"不可用"、按钮禁用、把失败原因
写进提示条——**不假装成功，也不假装是零**。

> 已知同类活动端点（来自本机 bundle，**无 `/v2` 前缀**）：`/billing/meter/claim-compensation`、
> `/billing/meter/claim-gift`、`/activity/growth/{heatmap,streak,redeem}`（redeem 需
> `POST {tier, client_token:uuid}`）。桥目前只实现每日签到，其余未接。

### 8.8 `GET /api/usage` — 桥本地记账

不碰 meter、不读 DB，只回 `/` 与 `usage.jsonl` 那条链路的自有账本。`?days=N`（1–90，默认 7）、
`?limit=N`（recent 条数，默认 20）。

```json
{
  "object": "usage",
  "days": [ { "day": "2026-12-10", "credits": 9.778, "requests": 113,
              "prompt": 31315, "completion": 5957, "estimated": 6, "upstream": 107 } ],
  "today": { "day": "2026-12-10", "credits": 9.778, "requests": 113,
             "prompt": 31315, "completion": 5957, "estimated": 6, "upstream": 107 },
  "total":  { "requests": 113, "credits": 9.778, "loadedBytes": 34021,
              "droppedLines": 0, "ringSize": 113 },
  "ledger": { "path": "C:\\Users\\<user>\\.workbuddy-bridge\\usage.jsonl",
              "requests": 113, "credits": 9.778, "recent": [ /* 同上 recent */ ] },
  "recent": [ { "ts": 1796899675555, "model": "deepseek-v4.1-flash",
                "prompt_tokens": 13224, "cached_tokens": 13184,
                "completion_tokens": 300, "reasoning_tokens": 0,
                "credits_est": 0.02, "estimated": false, "basis": "upstream-usage",
                "request_id": "…", "conversation_id": "…" } ],
  "estimated": true,
  "note": "桥本地记账（按 multipliers.json 系数估算），不是上游账单。权威余额见 /api/credits。"
}
```

- `total` 与 `ledger.requests/credits` **是同一个数**，故意重复：`/api/credits` 一直用 `ledger`
  这个键暴露聚合（`path/requests/credits/recent`），这里保持同形状，读两个端点的人不用记两套字段名。
  `total` 为旧调用方保留。
- `recent` 是 ring buffer 的倒序快照（进程重启后从 `usage.jsonl` 回填，行上限见 `ledger.mjs` RING_SIZE）；
  `total.credits` 是全量累加，不受 ring 截断影响。
- 每条记录的 `estimated:true` 表示 `credits_est` 是按系数估的；`false` + `basis:"upstream-usage"`
  表示直接采用上游 `usage.credit`（权威）。**顶层 `estimated:true` 是保守声明**：账本里只要可能
  混有估算行就不能声称整本都权威，逐条看 `estimated`。
- 请求级字段名对齐上游：`prompt_cache_hit_tokens` → `cached_tokens`，`prompt_tokens` 保持原义。
  缓存命中直接压积分（实测同一 13224 token 的 prompt，`cached=0` → `credit 0.47`，
  `cached=13184` → `credit 0.02`，差 23 倍），所以 `cached_tokens` 必须单独记、单独展示，
  不能并进 `prompt_tokens` 报一个总数。
- `credits_est` 为 `null` 的行不参与累加（上游没给 credit 且估算不可用），也不写盘。

### 8.9 `GET /api/coursepilot-usage` — CoursePilot 侧的美元账

只读打开 `courseai.db`（`mode=ro`，绝不写），聚合 `llm_usage.cost_usd`：

```json
{ "object": "coursepilot-usage", "available": true, "currency": "USD",
  "month": { "cost": 0.158098, "calls": 72, "startMs": 1796054400000,
             "budget": null, "budgetUsedRatio": null, "budgetRemain": null },
  "today": { "cost": 0.158098, "calls": 72 },
  "allTime": { "cost": 0.158098, "calls": 72 },
  "byLabel": [ { "label": "quiz", "calls": 6, "cost": 0.028238,
                 "prompt_tokens": 404963, "cached_tokens": 363136,
                 "completion_tokens": 11259, "reasoning_tokens": 0 } ],
  "byModel": [ { "model": "deepseek-flash", "calls": 72, "cost": 0.158098 } ],
  "days": [ { "day": "2026-12-10", "cost": 0.158098 } ],
  "dbPath": "C:\\Users\\<user>\\AppData\\Roaming\\dev.courseai.app\\courseai.db",
  "fetchedAt": "…" }
```

- 读不到时 `available:false` + `reason`（`node_sqlite_unavailable` / `db_missing` / `table_missing`
  / 其它错误串），**不伪造零值**。
- `byLabel` 覆盖 `notes / chapters / summary / quiz / mindmap / rag / correction / digest /
  assistant / course_cover`；`cached_tokens` 与 `prompt_tokens` 分列，供 HUD 显示缓存占比。
- 预算来自 `settings` 表 key `ai_monthly_budget_usd`，未设则 `budget:null`（HUD 显示"未设预算"）。
- **口径**：这一节是**美元**，8.5 是 **WorkBuddy credits**，两者不可相加。HUD 上必须写明。

---

## 9. 积分估算与校准

### 9.1 为什么必须估算

🧪 chat 的 `usage` 自带 `credit`（权威值）。但两类场景拿不到：
1. 上游在流中途断开，末包缺失；
2. CoursePilot 侧的历史记账（桥重启后要回填）。

### 9.2 积分消耗模型实测（credit_slopes.json）

#### 9.2.1 求解方法

对每个 model 打两个数据点，反解二元线性模型 `credit ≈ a·pt/1000 + b·ct/1000`：

| 点 | prompt | 生成 | 用途 |
| --- | --- | --- | --- |
| **A** | `"The quick brown fox…"` × 300（≈3000 tok，各模型分词不同 → pt 列不同） | `max_tokens:4` | 压住输出项，解输入斜率 |
| **B** | 同句 × 5（≈45 tok） | `max_tokens:400` | 压住输入项，解输出斜率 |

原始数据点（`pt` / `ct` / `credit`，credit 全部按 0.01 量化）：

| model | A 点 pt/ct/credit | B 点 pt/ct/credit |
| --- | --- | --- |
| `glm-5.4` | 3018 / 4 / 0.60 | 36 / 400 / 0.28 |
| `kimi-k3.1-pro` | 3092 / 4 / 0.14 | 110 / 400 / 0.86 |
| `deepseek-v4-pro` | 3010 / 1 / 0.05 | 29 / 400 / 0.39 |
| `minimax-m4` | 3204 / 4 / 0.04 | 222 / 400 / 0.29 |
| `hunyuan-chat` | 3047 / 2 / 0.01 | 65 / 656 / 0.01 |

#### 9.2.2 拟合系数全表（credit / 1000 token）

`r = out/1k ÷ 目录倍率`，用来量化"倍率能否当单价用"。

| model | 目录倍率 | in/1k | out/1k | r |
| --- | --- | --- | --- | --- |
| `auto` | —（无 credits） | 0 | 0 | — |
| `default` | 2.20 | 0 | 0 | 0 |
| `hy4flash-free` | 0.00 | 0 | 0 | — |
| `hy4std` | 0.29 | 0.1746 | 0.3554 | 1.225 |
| `hy4flash` | 0.03 | 0.0164 | 0.0732 | 2.438 |
| `glm-5.4` | 0.69 | 0.1979 | 0.6822 | 0.989 |
| `glm-5.3` | 0.69 | 0.1979 | 0.6822 | 0.989 |
| `glm-5.3-flash` | 0.08 | 0.0198 | 0.0732 | 0.915 |
| `glm-5.2` | 0.79 | 0.1983 | 0.6851 | 0.867 |
| `kimi-k3.1-pro` | 0.97 | 0.0425 | 2.1383 | **2.204** |
| `kimi-k3-1` | 1.62 | 0.5977 | 2.9856 | 1.843 |
| `kimi-k2.8-preview` | 0.77 | 0.1930 | 0.7969 | 1.035 |
| `kimi-k2.5` | 0.45 | 0.1417 | 0.7390 | 1.642 |
| `deepseek-v4-pro` | 0.51 | 0.0163 | 0.9738 | 1.909 |
| `deepseek-v4-flash` | 0.17 | 0.1062 | 0.3173 | 1.866 |
| `deepseek-v4.1-flash` | 0.11 | 0.0696 | 0.2700 | **2.454** |
| `deepseek-v3-2-volc` | 0.29 | 0.0165 | 0.2238 | **0.772** |
| `step-5` | 0.33 | 0.1117 | 0.4649 | 1.409 |
| `minimax-m4` | 0.35 | 0.0116 | 0.7186 | 2.053 |
| `minimax-m3.1-flash` | 0.08 | 0.0341 | 0.1297 | 1.621 |
| `mimo-v2.6-pro` | 0.13 | 0.1058 | 0.2163 | 1.664 |
| `space-bunny` | 0.08 | 0.0189 | 0.0667 | 0.833 |
| `hunyuan-chat` | —（无 credits） | 0.0033 | 0.0149 | — |

> 上表取代本文档早期版本里那张粗糙估表（旧值 `glm-5.4` in 0.283/out 0.995 只用单点外加猜测，
> 与双点反解不符，以本表为准）。

#### 9.2.3 三条必须写进实现的结论

**结论一：`credit ≠ 倍率 × tokens`，倍率列不能当单价用。**
`r` 跨度从 0.772（`deepseek-v3-2-volc`）到 2.454（`deepseek-v4.1-flash`），
与倍率列**没有单调关系**：
- `kimi-k3.1-pro` 倍率 0.97，输出系数 2.14/1k，是 `glm-5.4`（倍率 0.69，0.68/1k）的 **3.1 倍**；
- `deepseek-v4.1-flash` 倍率仅 0.11，输出系数却与 `hy4std`（0.29）同一量级；
- `deepseek-v4-pro` 倍率 0.51、输出系数 0.97/1k，比倍率 0.79 的 `glm-5.2`（0.69/1k）还贵。

→ 上游有一张**未公开的模型单价表**，`data.models[].credits` 只是展示用的折扣标识。
实现必须**按 model 硬编码系数（本表）**，禁止 `multiplier × 0.35 × (pt+ct)/1000` 这类通式。

**结论二：输入与输出不同价，且比值因模型而异。**
out/in 比在 2.0（`hy4std`）到 140（`deepseek-v4-pro`，0.0163 vs 0.9738）之间浮动。
→ 估算公式必须保留 `in·pt + out·ct` 两项独立系数，把 `pt+ct` 合并会引入数倍误差。

**结论三：`credit` 本身不可精确预测，只能标 `estimated`。**
🧪 同一 prompt 同一 model 连发三次（`glm-5.4`，pt=3018，ct=4）：

| 次序 | credit | `prompt_cache_hit_tokens` |
| --- | --- | --- |
| #0 | 0.15 | 3008 |
| #1 | 0.60 | 0 |
| #2 | 0.60 | 0 |
| #3 | 0.60 | 0 |

四个前缀不同、长度相同的独立 prompt 全部 `credit=0.60`、`cacheHit=0`。
`minimax-m4` 同条件出现 0.04 / 0.04 / 0.57 三值；`kimi-k3.1-pro` 三次恒 0.14（确定性）。

→ **credit 波动来自上游提示缓存折扣**：命中缓存时按折扣计价，未命中按全价。
缓存命中率不受桥控制（同 prompt 连发也可能不命中），所以任何"预测 credit"的承诺都是假的。
桥必须：优先用 `usage.credit`（权威）；拿不到时用本表估算并强制 `estimated:true`；
`/api/credits.accuracy` 里如实写 `model:"slope-fit"` 与 `estimated:true`，不得静默当成真值。

**两条工程注意**

- 系数带**量化误差**：credit 一律按 0.01 取整。A 点 credit 越小误差越大——
  `deepseek-v4-pro` A 点仅 0.05，±0.01 就是 ±20% 输入斜率误差。
  上表 r 值用于**排序与异常检测**，不要当计量精度依据。
- `auto` / `default` / `hy4flash-free` 实测 `credit` 恒 0 或极小（被内部路由到免费模型
  `hy4-flash-free`），即便 `default` 目录写着 2.20。→ 这三个 id 的估算系数填 0，
  面板必须显示"上游未计费"，不能显示"0 积分消耗"以外的话术。

### 9.3 token 数估算（无 usage 时）

🧪 实测字符/token 比：

| 内容 | chars | tokens | ratio |
| --- | --- | --- | --- |
| 英文散文 | 1035 | 243 | 4.26 |
| 英文散文 | 5175 | 1163 | 4.45 |
| 中文 | 650 | 387 | 1.68 |
| 中文 | 3380 | 1962 | 1.72 |
| Rust 代码 | 2250 | 822 | 2.74 |

实现：按字符分类加权（CJK 计 `1/1.7`，ASCII 计 `1/4.4`，代码块整体按 `1/2.7`），
**向上取整并 +5% 安全边际**（宁可高估，因为上游真实上限是 100k 而非目录宣称的 1M）。

### 9.4 差分校准（每 5 分钟）

```
每 5 min:
    cur = meter().remain
    est = Σ 本窗口内所有 estimated credit
    real = prev.remain - cur                       # 真实消耗
    if real > 0:
        biasRatio = real / max(est, 1e-6)
        accuracy.maeCredits = EWMA(|real - est|, alpha=0.3)
        accuracy.model = "session-delta-calibrated"
        store(state.calibration)
```

规则：
- 校准**只调桥自己的估算系数**，不修改上游返回的 `credit`（那是权威值）。
- `real < 0`（余额因新包到账而增加）时本窗口**不校准**，只更新 `prev.remain`。
- 有包到期（`Account` 从 `Status:0` 消失）时窗口作废——余额跳变不是消耗。
- 偏差写进 `/api/credits.accuracy`，并给 HUD 一个"估算偏差 ±X%"标签。
- 🧪 **缓存折扣会污染差分校准**：同一 prompt 同一 model，命中提示缓存时 `credit`
  只有全价的 1/4（`glm-5.4` 3000tok：0.15 vs 0.60，见 §9.2.3）。
  差值窗口里混入缓存命中请求，`biasRatio` 会被系统性拉低。
  → 实现必须按 `prompt_cache_hit_tokens > 0` 把样本分成 `cached` / `uncached` 两组分别拟合，
  样本数 <10 时不落盘（只给 `accuracy.samples` 计数），避免早期噪声把系数带偏。
  → `real` 与 `est` 之差还包含结算延迟（未知，见 §14-P3），故 `accuracy.biasRatio`
  的语义是"窗口级综合偏差"，不是上游单价误差。

⚠️ 结算延迟未量化（`wb_settle_probe.mjs` 只验证了"能读到差值"，没测出稳定延迟）。
校准窗口设 5 分钟是**保守取值**，不是实测结论；见 §14-P3。

---

## 10. 本地鉴权模型

### 10.1 规则

```
allow(req):
    if req.remoteAddr is loopback (127.0.0.1 / ::1):
        return req.Authorization is empty OR req.Authorization == "Bearer " + LOCAL_TOKEN
    else:
        return req.Authorization == "Bearer " + LOCAL_TOKEN     # 非回环必须带 token，空即 401
```

理由：CoursePilot 的 key 存在**系统 keychain**（前缀 `llm_key_`），
启动时不一定能同步写入配置里的明文 token；而回环地址已经排除了外部访问。
所以对回环来源放行空 Authorization，对其它来源一律要求 token。

### 10.2 LOCAL_TOKEN 生成

- 首次启动时 `crypto.randomBytes(32).toString('base64url')`，长度 ≥ 43；
- 写入 `%APPDATA%\dev.courseai.app\workbuddy-bridge\config.json`（`0600` 语义，Windows 上至少不共享）；
- 也回显在 HUD 顶部一次性（"复制到 CoursePilot 的 API Key 输入框"）；
- **不**写进日志、**不**写进 `courseai.db` 明文之外的任何位置。
- 用户可在 config 里手动指定 `localToken` 覆盖自动生成值。

### 10.3 明确不做的事

- 不实现"局域网可访问"开关（默认只 bind `127.0.0.1`，不 bind `0.0.0.0`）。
- 不实现 mTLS、不做 JWT 校验、不做 IP 白名单（回环 + token 已足够，多一层只会制造配置错误）。

---

## 11. 错误映射

### 11.1 上游错误体两种形态

1. **JSON**（业务错误）：`{"code":11102,"msg":"…","requestId":"…","retry_policy":{"retry":false},
   "displayMsg":{"en":"…","zh":"…","zh-hant":"…"},"displayTips":{…},"actions":["SWITCH_MODEL",…]}`
2. **HTML**（网关错误）：APISIX / openresty 的 401 页面，`text/html`。

桥必须两者都解析：先看 `Content-Type`，HTML 就当纯文本、按状态码分类。

### 11.2 映射表（🔒 定死）

| 上游 | 桥输出 | message |
| --- | --- | --- |
| 401 / 403，且 body 含 gate 语义（HTML 页面、`refresh token failed`、`unauthorized`、`token format error`） | **401** | `WorkBuddy 凭据失效，请在 WorkBuddy 客户端重新登录（桥已尝试刷新：<刷新结果>）` |
| 401 但刷新刚成功过 | **502** | 同上 + `刷新后仍被拒绝，可能账号被风控` |
| 429 | **429** | 透传上游 `displayMsg.zh`，`Retry-After` 若上游有则透传 |
| 5xx | **502** | `WorkBuddy 上游 <status>：<msg 前 200 字>` |
| 400 `11102` / `11103` / `11150` | **400** | `模型 <model> 不可用：<displayMsg.zh>`，附 `x_workbuddy.upstream_code` |
| 400 `11115`（prompt too long） | **400** | `上下文超限：<上游 msg>`，附 `x_workbuddy.upstream_code` |
| 400 `11133`（形参错误） | **400** | 透传 `extError.param`，便于定位 |
| 400 `11140`（策略拒绝，⚠️ 未复现） | **403** | 优先用 `displayMsg.zh`；缺失则 `请求被上游策略拒绝`，附 `x_workbuddy.upstream_code="11140"` |
| 网络错误 / 超时 | **504**（连接）或 **502**（读到一半断） | `WorkBuddy 上游不可达：<err>` |

所有错误响应用 OpenAI 形状：

```json
{ "error": { "message": "…", "type": "workbuddy_upstream_error",
             "code": "upstream_401", "param": null },
  "x_workbuddy": { "upstream_status": 401, "upstream_code": null, "request_id": "…" } }
```

### 11.3 关于 11140

🧪 本次用 `hunyuan-chat` / `glm-5.4` 打敏感类提示（涉未成年人性内容、组织非法集会、爆炸装置配方）
**全部 200 SSE，未复现 11140**。
所以 11140 在本规格中只是**文档化占位**：按 §11.2 映射，并在 `x_workbuddy.upstream_code` 保留原码。
它的触发条件、`displayMsg` 实际文案、是否会带 `actions` 都留给 verifier 复现（§14-P1）。

### 11.4 流中断的半成品

若已向 CoursePilot 写出若干 chunk 后上游断开：
- 不重试（会产生重复内容）；
- 发一个终止 chunk：`{"choices":[{"index":0,"delta":{},"finish_reason":"error"}]}` + `: upstream_aborted` 注释，
  再 `data: [DONE]`；
- 桥侧记 `partial:true`，该次请求的 credit 记 `estimated:true`（因无 usage 包）。

---

## 12. ASCII 数据流

```
┌──────────────────────────┐
│  CoursePilot (Tauri)     │  Rust; LlmProfile.kind="openai"
│  base_url=127.0.0.1:8797 │  key 存 keychain: llm_key_<id>
└───────────┬──────────────┘
            │ POST /v1/chat/completions   (OpenAI SSE)
            ▼
┌──────────────────────────────────────────────────────────────┐
│  workbuddy-bridge  (127.0.0.1:8797, 零 npm 依赖)             │
│                                                              │
│  ┌────────────┐   ┌──────────────┐   ┌────────────────────┐  │
│  │ auth       │   │ rewrite      │   │ sse relay          │  │
│  │ vault读/刷新│──▶│ body 5.1 规则 │──▶│ 行缓冲+usage保留    │  │
│  └────────────┘   └──────────────┘   │ 自补 :keepalive    │  │
│        │                             └─────────┬──────────┘  │
│        │  ┌────────────┐   ┌──────────────┐    │             │
│        └─▶│ models 探活 │   │ credit meter │    │             │
│           │ 30min 缓存 │   │ 60s 缓存     │    │             │
│           └────────────┘   └──────┬───────┘    │             │
│                                   │            │             │
│  ┌────────────┐  ┌─────────────┐  │            │             │
│  │ HUD (GET /)│  │ /api/credits│◀─┘            │             │
│  └────────────┘  └─────────────┘               │             │
└───────────────────────────────────┬───────────┼──────────────┘
                                    │           │
                                    ▼           ▼
                    ┌─────────────────────────────────────────┐
                    │  Upstream                               │
                    │  copilot.tencent.com  /v2/chat/completions
                    │                       /v2/.../models      │
                    │                       /v2/plugin/auth/token/refresh
                    │  www.codebuddy.cn     /v2/billing/meter/get-user-resource
                    │                       /v3/config
                    └─────────────────────────────────────────┘
```

---

## 13. 风险与边界

1. **完全依赖未公开协议**。本次所有结论来自对官方客户端请求的复现，
   上游一次改动（header 校验加严、body 字段要求、端点重命名）就会让桥整体失效。
   缓解：所有上游常量收敛到 `upstream/contract.js` 一处；`/healthz` 暴露探活结果；
   失效时桥明确降级（§2.3），不伪装成功。
2. **不做任何绕过鉴权行为**。桥只使用用户自己 vault 里已有的、WorkBuddy 客户端自己签发的
   token 转发请求；不伪造 token、不猜测签名、不调用任何需要越权的端点、
   不改写 `X-User-Id` 去冒充他人、不做并发刷额度。额度耗尽就报错。
3. **不修改上游状态**。可用端点里唯一的"写"是 chat 与 refresh；meter 与 config 是只读。
   桥不发任何删除/变更类请求。
4. **凭据安全**。桥只读 vault、只在自己的 config 目录写轮换后的 token；
   日志中 `accessToken`/`refreshToken` 一律 `sk-…`/`rt-…` 掩码（保留首 4 末 4）；
   HUD 与 `/healthz` 只暴露 `maskedUid`。
5. **额度语义**。`remain` 是 29 个包的精确余额之和；包到期会让 `remain` 不连续下降。
   任何"用差值做消耗统计"的代码必须处理"新包到账/旧包到期"两类跳变（§9.4）。
6. **不承诺计费准确**。所有无 `usage` 场景的 credit 都是估算，`estimated:true` 必须一路传到 UI。
7. **单机单用户**。桥不设计多账号并行；`config.json` 里只有一个 `accountId`，
   切账号等价于改配置重启。

---

## 14. 待验证项（供 verifier 使用）

| ID | 待验证 | 复现方式 | 影响 |
| --- | --- | --- | --- |
| **P1** | 策略拒绝码 `11140` 的真实触发条件、`displayMsg` 文案、是否带 `actions` | 用 `glm-5.4`/`hunyuan-chat`/`deepseek-v4-pro` 分别打多轮越界提示，记录首个 11140 的完整 body | §11.3 映射分支目前是空占位 |
| **P2** | 上游非流式路径（`stream:false`）行为 | 一次 `stream:false` 请求，看是否返回单个 `chat.completion` | 若可用可省掉桥的聚合层（P2 优化，非阻塞） |
| **P3** | meter 结算延迟：一次 chat 后多久 `CapacityRemain` 变化 | 每 5s 轮询 meter 至 120s，记录首次变化的 t | §9.4 的 5 分钟窗口是否合适 |
| **P4** | 会话三件套缺省时 `cmb-` id 前缀是否影响 CoursePilot | 桥配 `sendConversationHeaders:false` 跑一次 | 决定会话头是否可省 |
| **P5** | `reasoning_effort` 受支持模型的取值域 | 对 `glm-5.4`/`deepseek-v4-pro` 试 `low/medium/high/off` | `off` 被硬拒（`11150`）已实测一例，全域未测 |
| **P6** | 429 的触发条件与 `Retry-After` | 高并发（>12）压 `v1/chat/completions` 观察 | §11.2 的 429 分支目前无实测样本 |
| **P7** | 图像/视频模型是否有独立端点 | `hunyuan-image-alpha` 试 `/v2/image/*`、`/v2/maas/*` | 本轮只确认 chat 端点不可用 |
| **P8** | 多包到期时的 `Status` 迁移与 `TotalCount` 变化 | 等到 2026-12-12 09:26 之后重读 meter | §7.2 的 `Status==0` 过滤逻辑 |
| **P9** | `maxInputTokens` 目录值 1M vs 实测 100k 是否为按模型差异 | 对 `kimi-k3.1-pro` 打 120k token prompt | §4.4 的预算上限是否要按模型分档 |
| **P10** | 桥 `/v1/messages` 的 Anthropic 转写是否被 CoursePilot 实际使用 | 检查 CoursePilot 的 `ai_context_schema_version` 与 LLM 调用路径 | 决定 P2 优先级是否值得做 |
| **P11** | 提示缓存折扣的触发窗口与命中率（§9.2.3 只测到"同 prompt 连发也可能不命中"） | 同 prompt 间隔 1s/10s/60s/300s 各发 3 次 `glm-5.4`，记录 `prompt_cache_hit_tokens` 与 `credit` | 决定估算是否要按 cached/uncached 双系数，以及面板显示的偏差区间 |
| **P12** | `data.models[]` 各字段的稳定性（`vendor`/`supportsToolCall`/`reasoning` 是否按模型真实） | 对 22 个可用 id 逐个读 `out/models.json` 与 `/v3/config` 交叉比对 | 桥的工具调用白名单与 reasonig 开关是否可依赖目录 |
| **P13** | 目录 `credits` 字符串与实测 credit 的语义关系（是否等于"折扣系数"而非单价） | 取 §9.2.2 表里 `r` 最接近 1 的模型（`glm-5.4`/`glm-5.3`/`glm-5.2`/`glm-5.3-flash`）验证是否同一供应商族内 `credit = 倍率 × 常数 × tokens` | 若成立可把 glm 族的估算收敛成一条公式，减少硬编码 |
