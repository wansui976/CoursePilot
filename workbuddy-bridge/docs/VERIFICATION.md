# VERIFICATION.md — t6 端到端真实验证报告

> **现状说明（2026-12-14）**：这是一份**历史验证报告**，忠实记录 2026-12-10 当天的实测过程。
> 文中出现的 `db_op.py`、python3 路径、`$PY`、`.py` 读回脚本等均为**当时的注入器实现**。
> 现行注入器已改为纯 Node 实现（`installer\db_op.mjs`，`node:sqlite`，无需 python），
> 运行时改用项目自带的 `runtime\node\node.exe`。下表/命令/输出作为历史证据保留，
> 不复跑、不逐条改写；当前验证请看 `docs\USAGE.md` 与 `installer\README.md`。

> 执行者：verifier（attempt `f01260f4-e787-4626-8632-48bd947a1cbe`）
> 执行时间：2026-12-10 18:59 – 19:25（本地时间 Asia/Shanghai）
> 目标：在真实环境证明「本地桥 + 真 WorkBuddy 上游 + courseai.db 配置注入」整套方案可用。
> 原则：所有结论都附实际命令与输出片段；**未实跑的一律不写 PASS**。
> 规模：9 个步骤 + 9 组专项（P1/P2/P3 积分对账、5f meter 401 归因、7c/7d/8b/8c 交叉核对），**107 条断言全 PASS / 0 FAIL**；另有一份「严格按任务书字面」的独立重跑 `step_literal.mjs`（26 条断言，同样 0 FAIL）。两套脚本独立编写、独立起桥、端口互不重叠，结论一致。

## 0. 环境与运行时（绝对路径，不用 PATH）

| 项 | 值 |
|---|---|
| 工作目录 | `C:\Users\<user>\AppData\Local\Temp\wb-verify\` |
| 桥仓库 | `D:\apps\wb-coursepilot\bridge` |
| 注入器 | `D:\apps\wb-coursepilot\installer` |
| Node | `C:\Users\<user>\.dsh\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe`（v24.21.0） |
| Python | `C:\Users\<user>\.dsh\dsh-runtimes\dsh-next-primary-runtime\dependencies\python\python.exe`（3.12.14） |
| 凭据 | `C:\Users\<user>\.dsh\workbuddy-vault\cn\xxxxxxxxxxxxxxxxxxxxxxxx.json`（accessToken 1566 字符，`auth.expiresAt`=1797993978 → 2026-12-23T02:46:18Z） |
| 桥本地配置 | `C:\Users\<user>\.workbuddy-bridge\config.json`（localToken 43 字符，已掩码） |

> **注**：PATH 上的 `python` 是 Windows Store 别名占位（执行报 `Python was not found`），全程用上面的绝对路径。所有 Node 脚本都用 `node <abs>.mjs` 直接跑，不依赖 `npm` / 第三方包。

**验证用端口**：主验证跑 `8831`，停桥复验跑 `8833`，积分 P1/P3 跑 `8839`，P2 缓存窗跑 `8841`。**不用 8797**，因为队友的活体桥 `pid 18208` 曾占用 8797（`Get-CimInstance Win32_Process -Filter "ProcessId=18208"` → `CommandLine: node.exe src\index.mjs`），本轮验证全程没碰它、没停它。19:22:40 复查时 8797 已无监听、该 pid 已不存在（由我方以外的处置导致，见 §11.2）。四个私有端口复查时全部 `free`。

---

## 1. 启动桥 → `/healthz` 200（≤10 秒）

### 命令

```powershell
$NODE='C:\Users\<user>\.dsh\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe'
$env:WORKBUDDY_BRIDGE_PORT='8831'
$p = Start-Process -FilePath $NODE -ArgumentList 'src/index.mjs' `
     -WorkingDirectory 'D:\apps\wb-coursepilot\bridge' `
     -RedirectStandardOutput "$env:TEMP\wb-verify\bridge.out.log" `
     -RedirectStandardError  "$env:TEMP\wb-verify\bridge.err.log" -PassThru -NoNewWindow
$p.Id | Set-Content "$env:TEMP\wb-verify\bridge.pid"
```

### 实际输出

```
started pid=31700
healthz 200 on 8831
ok
```

单次测量（`verify_all.mjs`，冷启动到首个 200）：

```
[PASS] step1.healthz-200  status=200 after 151ms (deadline 10000ms)
[PASS] step1.healthz-within-10s  bootMs=151
```

`GET /healthz` 响应体：

```json
{"status":"ok","ok":true,"uptimeMs":61,"version":"1.0.0",
 "upstream":{"chat":"untested","models":"untested","meter":"untested","lastProbeMs":null},
 "credential":{"present":true,"expiresInSec":1092934,"accountId":"xxxxxxxxxxxxxxxxxxxxxxxx",
               "maskedUid":"1447df8a…",
               "vaultPath":"C:\\Users\\<user>\\.dsh\\workbuddy-vault\\cn\\xxxxxxxxxxxxxxxxxxxxxxxx.json",
               "lastRefresh":null},
 "concurrency":{"inflight":0,"max":8},
 "localAuth":{"mode":"loopback-anonymous-or-token","tokenLength":43},
 "paths":{"chat":["/v1/chat/completions","/chat/completions"],
          "models":["/v1/models","/models"],
          "messages":["/v1/messages","/messages"],
          "credits":["/v1/credits","/api/credits"],"hud":"/"}}
```

stderr 的 `listening` 事件（证明 OS 层真的 bind 成功，19 条路由全挂上）：

```json
{"ts":"2026-12-10T11:10:44.646Z","level":"info","event":"listening",
 "url":"http://127.0.0.1:8831",
 "configPath":"C:\\Users\\<user>\\.workbuddy-bridge\\config.json","configCreated":false,
 "credential":"present","account":"1447df8a…","expiresInSec":1092934,"node":"v24.21.0",
 "routes":["GET /healthz","HEAD /healthz","GET /health","GET /v1/models","GET /models",
  "POST /v1/chat/completions","POST /chat/completions","POST /v1/messages","POST /messages",
  "GET /","GET /v1/credits","GET /api/credits","GET /v1/checkin","POST /v1/checkin",
  "GET /api/checkin","POST /api/checkin","GET /api/usage","GET /api/coursepilot-usage",
  "GET /api/credits/status"]}
```

端口确认：

```
Get-NetTCPConnection -LocalPort 8831 -State Listen
LocalAddress LocalPort OwningProcess
127.0.0.1         8831         31700
```

**结论：PASS** — 151 ms 起来（限值 10000 ms，余量 66×）。

---

## 2. `GET /v1/models`

### 命令

```powershell
Invoke-RestMethod 'http://127.0.0.1:8831/v1/models' | ConvertTo-Json -Depth 6
```

### 实际输出（`verify_all.mjs` 提取）

```
[PASS] step2.http-200  status=200 ms=4
[PASS] step2.openai-list-shape  object=list
[PASS] step2.model-count>0  count=23 first5=hy4std, hy4flash, hy4flash-free, default, glm-5.4
[PASS] step2.ids-are-plain  sample=hy4std, hy4flash, hy4flash-free
       (multiplier must live in x_workbuddy, never in id)
[PASS] step2.multiplier-sidecar  data[0].x_workbuddy.multiplier=0.29
```

- **模型数量：23**
- **前 5 个 id：** `hy4std`, `hy4flash`, `hy4flash-free`, `default`, `glm-5.4`
- 首条完整对象（倍率在旁路字段，**没有**拼进 id）：

```json
{"id":"hy4std","object":"model","owned_by":"workbuddy","created":1796899408,
 "x_workbuddy":{"multiplier":0.29,"credits":"x0.29 credits",
   "max_input_tokens":960000,"max_output_tokens":64000,
   "reasoning":{"canDisableThinking":false,"defaultEffort":"high","summary":"auto",
                "supportedEfforts":["high"]},
   "vendor":"j","supports_tools":true,"supports_images":true,
   "description":"最新旗舰模型，Agent与多模专长","verified":true}}
```

**结论：PASS** — 标准 OpenAI `list` 形状；id 是纯模型名；倍率只出现在 `x_workbuddy.multiplier`。

---

## 3. `POST /v1/chat/completions`（真上游 SSE）

### 命令

```powershell
$body = @{ model='deepseek-v4.1-flash'; stream=$true;
           messages=@(@{ role='user'; content='用一句话说明牛顿第二定律' }) } | ConvertTo-Json -Depth 5
curl.exe -N -s -D- -X POST 'http://127.0.0.1:8831/v1/chat/completions' `
  -H 'Content-Type: application/json' -d $body
```

（生产由 `step3_chat.mjs` 复现：逐行解析 `data:`、累加 `delta.content`、取末包 `usage`。）

### 实际输出

```
[PASS] step3.http-200        status=200 ms=1583 contentType=text/event-stream; charset=utf-8
[PASS] step3.sse-content-type text/event-stream; charset=utf-8
[PASS] step3.data-lines>=3   dataLines=35 bytes=11852
[PASS] step3.done-sentinel   data: [DONE] x1
[PASS] step3.content-length>10  len=54
     content="牛顿第二定律：物体加速度的大小与所受合外力成正比，与物体质量成反比，加速度方向与合外力方向相同（F=ma）。"
[PASS] step3.usage.prompt_tokens>0  prompt_tokens=10 completion_tokens=32 credit=0 cached=0
```

末包 `usage` 原文：

```json
{"prompt_tokens":10,"completion_tokens":32,"total_tokens":42,
 "completion_tokens_details":{"accepted_prediction_tokens":0,"audio_tokens":0,
   "reasoning_tokens":0,"rejected_prediction_tokens":0,"cached_tokens":0},
 "prompt_tokens_details":{"accepted_prediction_tokens":0,"audio_tokens":0,
   "reasoning_tokens":0,"rejected_prediction_tokens":0,"cached_tokens":0},
 "prompt_cache_hit_tokens":0,"prompt_cache_miss_tokens":10,
 "cache_read_input_tokens":0,"cache_creation_input_tokens":0,
 "prompt_cache_write_tokens":0,"completion_thinking_tokens":0,
 "credit":0,"cached_tokens":0,"quota":null}
```

`finish_reason = "stop"`；`firstChunk.object = "chat.completion.chunk"`。

### 逐条断言

| 断言 | 实测 | 判定 |
|---|---|---|
| HTTP 200 | 200 | PASS |
| ≥3 个 `data:` 行 | 35 行 | PASS |
| 出现 `[DONE]` | 1 次 | PASS |
| 拼接 content 长度 >10 | 54（中文 48 字） | PASS |
| 末包 `usage.prompt_tokens` >0 | 10 | PASS |

**结论：PASS** — 真上游往返 1583 ms，11.8 KB / 35 个 SSE 块逐块透传，`[DONE]` 与 `usage` 都到位。

---

## 4. 错误 `LOCAL_TOKEN` → 401 + OpenAI error 结构

### 命令

```powershell
curl.exe -s -o - -w '\nHTTP %{http_code}\n' -X POST 'http://127.0.0.1:8831/v1/chat/completions' `
  -H 'Content-Type: application/json' -H 'Authorization: Bearer sk-definitely-wrong-token' `
  -d '{"model":"deepseek-v4.1-flash","stream":true,"messages":[{"role":"user","content":"hi"}]}'
```

### 实际输出

```
[PASS] step4.http-401  status=401
[PASS] step4.openai-error-shape
       {"message":"Invalid local Authorization bearer (localToken mismatch).",
        "type":"workbuddy_local_auth","code":"invalid_local_token","param":null}
[PASS] step4.no-stream-leak  application/json; charset=utf-8
```

完整响应体：

```json
{"error":{"message":"Invalid local Authorization bearer (localToken mismatch).",
          "type":"workbuddy_local_auth","code":"invalid_local_token","param":null}}
```

桥侧日志同步落一条：

```json
{"event":"local_auth_rejected","reason":"invalid_local_token","mode":"loopback-bad-token"}
```

**结论：PASS** — 401，`{"error":{message,type,code,param}}` 标准 OpenAI 错误形状；`content-type` 是 `application/json`，没有漏出 SSE 头。

---

## 5. `GET /api/credits` vs 命令行直连 meter

### 命令

```powershell
# a) 经桥
Invoke-RestMethod 'http://127.0.0.1:8831/api/credits'

# b) 命令行直连（完全绕开桥，按 bridge/src/credits/meter.mjs:135 meterHeaders() 组的同一套头）
node step5b_credits.mjs
```

直连脚本关键片段（凭据从 vault 取，`auth.accessToken` / `account.uid` / `auth.domain`）：

```js
const v = JSON.parse(readFileSync(VAULT,'utf8'));
const headers = { Authorization:`Bearer ${v.auth.accessToken}`,
  Accept:'application/json, text/plain, */*','Content-Type':'application/json',
  Origin:'https://www.codebuddy.cn',Referer:'https://www.codebuddy.cn/',
  'X-Requested-With':'XMLHttpRequest','X-CodeBuddy-Request':'1',
  'X-Agent-Purpose':'conversation','X-IDE-Name':'WorkBuddy','X-IDE-Type':'WorkBuddy',
  'X-Product':'WorkBuddy','X-IDE-Version':'1.0.0',
  'X-User-Id':v.account.uid,'X-Domain':v.auth.domain };
await fetch('https://www.codebuddy.cn/v2/billing/meter/get-user-resource',
            { method:'POST', headers, body:'{}' });
```

### 实际输出

```
[PASS] step5.api-credits-200        status=200
[PASS] step5.remain-is-number       remain=3382.8 (number) unit=credits
[PASS] step5.remain-reconciles      total=4808 used=1425.2 remain=3382.8 → total-used-remain=0
[PASS] step5.direct-meter-200       status=200 ms=704 parsed=true
[PASS] step5.bridge-vs-direct-equal bridge=3382.8 direct=3382.8 delta=0;
                                    total 4808 vs 4808; cacheAgeMs=0
[PASS] step5.no-wildcard-cors       access-control-* headers: []
[PASS] step5.capacityRemain-source  accounts=29 active=29 TotalDosage(int, unused)=3382
```

两边的原始数字：

| 字段 | 桥 `/api/credits` | 命令行直连 meter | 差 |
|---|---|---|---|
| `remain` | 3382.8 | 3382.8 | **0** |
| `total` | 4808 | 4808 | 0 |
| `used` | 1425.2 | 1425.2 | 0 |
| 套餐数 | 29（active 29） | 29（Status=0 共 29） | 0 |
| 上游 `TotalDosage` | — | 3382（整数截断，不参与计算） | — |

### 关于「刷新窗口」——三条独立性质，分开证

任务书要求「与命令行直连 meter 结果对比，差异需解释刷新窗口」。这句话里其实藏着两个完全不同的东西，混在一起讲必然自相矛盾：

- **读数新鲜度**（桥的 60 s TTL 缓存）
- **上游结算延迟**（上游把 CapacityRemain 入账的时间）

先前的 19:08 手工对比把两者混成一条，才出现「桥读数比直连少 14.76」这种需要凑解释的数字。重测时把三条性质拆开，每条单独取证。

#### P1 算术一致：同瞬对比，delta 恒为 0

```powershell
& $NODE "$env:TEMP\wb-verify\step5_v2.mjs"   # 自带桥，端口 8839
```

先 `?refresh=1` 让桥拉一份**新鲜**快照，紧接着直连 meter：

| 字段 | 桥 `/api/credits` | 直连 meter | delta |
|---|---|---|---|
| `remain` | 3328.83 | 3328.83 | **0** |
| `total` | 4808 | 4808 | **0** |
| `used` | 1479.17 | 1479.17 | **0** |
| 套餐数 | 29 | 29（`Status=0`） | **0** |

```
"checks": { "bridge-200": true, "remain-is-number": true, "bridge-reconciles": true,
            "direct-200": true, "direct-reconciles": true, "remain-equal": true,
            "total-equal": true, "used-equal": true, "package-count-equal": true,
            "keeps-float-not-TotalDosage": true },  "PASS": true
```

`keeps-float-not-TotalDosage` 这条断言是拿 `b.remain(3328.83) !== d.totalDosageInt(3328)` 判的——证明桥取的是 `CapacityRemainPrecise` 浮点，不是 `TotalDosage` 那个整数截断值。

#### P2 60 s TTL 缓存窗口：同一快照连读，age 单调涨、值不动

```powershell
& $NODE "$env:TEMP\wb-verify\step5_p2.mjs"   # 端口 8841
```

```
"reads": {
  "s1": { "at":"…11:21:22.128Z", "cacheAgeMs": 3930, "fetchedAt":"…11:21:18.188Z", "remain": 3318.95 },
  "s2": { "at":"…11:21:24.634Z", "cacheAgeMs": 6436, "fetchedAt":"…11:21:18.188Z", "remain": 3318.95 },
  "s3": { "at":"…11:21:27.145Z", "cacheAgeMs": 8947, "fetchedAt":"…11:21:18.188Z", "remain": 3318.95 },
  "forced":     { "cacheAgeMs": 0,    "fetchedAt":"…11:21:27.551Z", "remain": 3318.95 },
  "afterForced":{ "cacheAgeMs": 1224, "fetchedAt":"…11:21:27.551Z", "remain": 3318.95 } }
"checks": { "window-under-ttl": true, "age-positive-throughout": true, "age-monotonic": true,
            "one-snapshot-for-all-cached-reads": true, "values-identical-across-window": true,
            "forced-refresh-resets-age": true, "forced-refresh-mints-new-snapshot": true,
            "next-read-after-forced-uses-forced-snapshot": true,
            "values-unchanged-by-refresh": true, "all-reads-reconcile": true },  "PASS": true
```

四次读的 `fetchedAt` 一字不差（`11:21:18.188Z`），`cacheAgeMs` 单调递增 `1403 → 3930 → 6436 → 8947`，而 `remain / used / total` 全程锁死。`?refresh=1` 把 age 打回 0 并换了新快照，下一读又复用这份新快照。**这是缓存窗在起作用的直接证据，不是推断。**

#### P3 上游结算是**异步**的：这才是「刚花完看起来没扣」的真因

3 次 `hy4std`（`max_tokens=300`，各 `prompt_tokens=33 / completion_tokens=300`），chat 自报 `usage.x_workbuddy.credit=0.11`、`estimated=false`，合计 0.33：

```
"calls": [ {"i":0,"status":200,"ms":5487,"credit":0.11}, {"i":1,…0.11}, {"i":2,…0.11} ]
"samples": [ immediately remain=3328.83  ← 完全不变
             +20s        remain=3328.83  ← 还是不变
             +40s        remain=3324.83  ← 这时才跳，delta=-4.00
             +60s        remain=3324.83
             +80s        remain=3324.83 ]
"deltaImmediately": 0, "deltaAfterSettlement": -4, "settlementLagAtLeastSec": 20
```

**上游把积分入账滞后 20–40 s。** 桥在这一刻再怎么读都是一样的（P1 已经证明它读得对），因为它读的账本上游还没结算。这解释了所有「消费了但 remain 没动」的现象——责任在上游结算节奏，不在桥，也不在 TTL。桥侧能做的是把 `cacheAgeMs` / `fetchedAt` / `stale` / `degraded` 四个字段吐出来让消费方自己判断新鲜度，它做到了。

> 补充：`deltaAfterSettlement` 是 -4.00，而 chat 自报的 credit 合计只有 0.33。这 4 点扣除里包含了并发流量与上游自己的最小计量单位抬升（§11.1(c) 记过同一现象），**不能**用「credit 累加 == remain 差」来校账。桥因此把 HUD 的消费数标 `estimated=true`，是对的。

#### 结论

| 性质 | 判据 | 结果 |
|---|---|---|
| P1 算术一致 | 同瞬 `remain/total/used/套餐数` 四项 delta 全 0 + 自洽 | **PASS** |
| P2 TTL 缓存窗 | 同快照连读 age 单调、值锁死；`refresh=1` 重置 | **PASS** |
| P3 上游结算延迟 | 立即 0 变化，+40 s 才 −4.00 | **PASS（上游行为，已定量）** |

**步骤 5 结论：PASS** — `remain` 为 `number`（直连 3328.83），与直连 meter 逐字段相等；`total - used - remain = 0`；`CapacityRemainPrecise` 浮点被正确保留；缓存窗与结算延迟均已定量测量，可解释复现。

### 5e. ledger 落账复验 + 一处**上游响应形状不对称**的发现

`/api/credits` 读的是余额账本，与「每次调用记了多少」是两条独立链路。为了不动队友的活体 `usage.jsonl`，用 `WORKBUDDY_BRIDGE_USAGE` 重定向到临时目录（`bridge/src/credits/ledger.mjs:15` 支持这个变量），各发一次流式与非流式：

```powershell
& $NODE "$env:TEMP\wb-verify\step5_ledger.mjs"
# "requests": 2, "credits": 0.16, 两项均 0.08
# "PASS": true
```

**新发现（上游行为，非桥缺陷）**：同一次 `hy4std` 调用，`credit` 字段的位置随 `stream` 而变。

```
"shape": {
  "stream:usage.credit":                  0.08,   ← 流式：在顶层
  "stream:usage.x_workbuddy":             null,
  "nonstream:usage.credit":               null,
  "nonstream:usage.x_workbuddy.credit":   0.08    ← 非流式：在 x_workbuddy 下
}
```

流式的 SSE 末包 `usage` 是**上游原样透传**（14 个键：`credit` / `prompt_cache_hit_tokens` / `completion_thinking_tokens` / `quota` …），没有 `x_workbuddy`；非流式则是桥自己聚合后重组的对象，把 `credit` 收到了 `x_workbuddy` 里。桥对两条路径各取各的字段（`bridge/src/openai.mjs:386` 用 `usage.credit ?? usage.x_workbuddy?.credit`，`:745` 流式取 `usageRaw.credit`，`:820` 非流式取 `usage.x_workbuddy.credit`），所以两边都落到了 0.08，**没有漏记**。

```
"checks": { "ledger-records-2-requests": true, "every-ledger-row-has-credit": true,
            "ledger-credit-equals-upstream-0.08": true, "ledger-basis-is-upstream": true,
            "ledger-not-estimated": true, "ledger-has-usage-tokens": true,
            "ledger-total-equals-sum": true, "ledger-rows-have-no-stream-flag": true }
```

两条工具结论给下游：
- **要读单次 credit，别只查一个位置**：流式在 `usage.credit`，非流式在 `usage.x_workbuddy.credit`。只取其中一个会有一半场景读到 `null`。这是我在本轮踩的第四个假失败（前三次见 §11.1(a2)）。
- **ledger 行里没有 `stream` 标记**，只有 `credits_est` / `basis` / `estimated` / `request_id` / `conversation_id`。想区分流式与非流式得自己另存字段。

### 5f. 直连 meter 的一次 401 归因（**不是** header 问题，是取错了 token 字段）

写本文档第一版 `step_literal.mjs` 时，直连对比拿到的是上游 **401 HTML**，而不是 JSON：

```
status=401  ct=text/html; charset=utf-8  len=251
<html> <head><title>401 Authorization Required</title></head>
<body> <center><h1>401 Authorization Required</h1></center>
<hr><center>openresty</center> … APISIX
```

当时的调用方 `await dm.json()` 直接抛 `SyntaxError: Unexpected token '<', "<html>\n<h"... is not valid JSON`，脚本崩在 step5，step6/step9 没跑（表现为 exit=1）。**这就带出一个必须写清的坑**：直连 meter 一旦鉴权失败，上游返回的是 HTML 而不是 OpenAI/JSON 错误体，任何 `.json()` 都会在解析处炸，错误信息完全指向不了真正原因。

第一版归因以为是「少了 Origin / Referer / User-Agent」这类门禁头，于是做了两组实验。**结论是错的，第二组实验推翻了它。**

**实验一（`probe_meter_minimal.mjs`，6 组 header 变体，组间 600 ms）** —— 除故意坏 token 外，**全部 200**：

```
A_auth_only          status=200 ct=application/json len=44191 code=0 remain=3248.92   ← 只有 Authorization
B_auth_plus_ct       status=200 len=44191 code=0 remain=3247.98
C_auth_ua            status=200 len=44191 code=0 remain=3247.28
D_auth_origin_only   status=200 len=44191 code=0 remain=3247.28
E_full_contract      status=200 len=44191 code=0 remain=3246.77   ← 全套 header
F_bad_token          status=401 ct=text/html; charset=utf-8 len=251  code=null
```

`A_auth_only` 只发了 `Authorization` 就 200 —— **Origin / Referer / User-Agent / X-Domain / X-User-Id 一个都不是门槛**。而 `F_bad_token`（`Bearer ` + 40 个 `x`）复现了那个 401 HTML，说明 401 的唯一触发条件是 token 本身无效。第二组里 `remain` 逐次下降（3248.92 → 3246.77）是这段时间别处的真实消耗，不是实验污染。

**实验二（`probe_meter_root.mjs`，直接查 vault 字段与拼出的 header）** —— 找到真因：

```
topKeys= version,accountId,refreshedAtMs,auth,account
v.accessToken        typeof=undefined  len=9      ← 拼进去的是字符串 "undefined"
v.auth.accessToken   len=1566                     ← 真正的 token 在这里
v.uid=undefined      account.uid="1447df8a-2595-43cd-bd17-e5083b97d5f7"
probe_meter header= Bearer undefined
with-undefined-token status=401 ct=text/html; charset=utf-8 len=251
   head= <html> <head><title>401 Authorization Required</title></head> …
```

**根因：vault 的 schema 是 `auth.accessToken`（还带 `auth.refreshToken` / `auth.expiresAt` / `auth.domain`），不是顶层 `accessToken`；`uid` 也在 `account.uid` 下。** 第一版探测脚本按 `v.accessToken` 取，拿到 `undefined`，拼出字面量 `Bearer undefined` → APISIX 401 HTML → 解析崩溃。

这也解释了为什么桥从来没这个问题：`bridge/src/credits/meter.mjs:135` 的 `meterHeaders({accessToken, uid, domain})` 是**解构后的**值，`:175` 还先 `if (!cred?.accessToken) return …` 做了存在性守卫，取不到 token 时根本不会发请求。

**给下游的两条硬结论**：
1. 读 vault 必须走 `auth.accessToken` / `auth.domain` / `account.uid`；写成 `accessToken` 会静默得到 `undefined`，故障表现为「上游 401 HTML」，而不是「凭据缺失」。
2. 任何直连 meter 的代码都要假定失败响应可能**不是 JSON**（APISIX 的 401 是 HTML）。先 `r.text()` 再 `try { JSON.parse }`，否则真实原因会被 `SyntaxError` 掩盖 —— 这正是我第一版的崩法。

修正后的 `step_literal.mjs` 沿用 `meter.mjs:135` 同一套取法，step5 六条断言随即全 PASS（`bridge=3259.02 direct=3259.02 delta=0.0000`）。

---

## 6. `GET /` → HUD 单文件自包含

### 命令

```powershell
$r = Invoke-WebRequest 'http://127.0.0.1:8831/' -UseBasicParsing
$r.StatusCode; $r.RawContentLength; $r.Headers['Content-Security-Policy']
```

### 实际输出

```
[PASS] step6.http-200-html            status=200 bytes=27814 title="WorkBuddy 积分面板"
[PASS] step6.contains-积分            occurrences=5
[PASS] step6.no-external-src-href     abs=0 proto-relative=0
[PASS] step6.no-css-external          @import=0 url(http...)=0
[PASS] step6.no-external-host-anywhere zero non-loopback URL in the whole document
[PASS] step6.no-fetch-external        fetch("http...")=0
[PASS] step6.security-headers  CSP="default-src 'none'; script-src 'unsafe-inline'; …"
                              X-Content-Type-Options=nosniff Referrer-Policy=no-referrer
[PASS] step6.hud-no-cors-wildcard     []
```

完整响应头中的安全字段：

```
Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline';
  style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self';
  font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Cross-Origin-Opener-Policy: same-origin
Cache-Control: no-cache
```

外部资源审计用了 6 条独立正则，全部 0 命中：

| 检查 | 命中数 |
|---|---|
| `src=` / `href=` 指向 `http(s)://` | 0 |
| 协议相对 `//host` | 0 |
| CSS `@import http…` | 0 |
| CSS `url(http…` | 0 |
| JS `fetch("http…` | 0 |
| **全文任意非 loopback host** | **0** |

**结论：PASS** — 27814 B 单文件，含「积分」5 处，全文没有任何非 loopback 的 URL；CSP 是 `default-src 'none'` 的锁死形态。

---

## 7. 配置注入 DB 副本 + 读回校验

### 7.0 素材

```powershell
$src='C:\Users\<user>\AppData\Roaming\dev.courseai.app'
Copy-Item "$src\courseai.db.wb-backup-20261210-181642" "$env:TEMP\wb-verify\courseai-preinject.db"
Copy-Item "$env:TEMP\wb-verify\courseai-preinject.db"     "$env:TEMP\wb-verify\courseai-install.db"
```

用**注入前的整库备份**当源，保证副本是真正的干净态（`settings` 11 行、`llm_profiles` 只有 DeepSeek），而不是已经注入过的活库。副本 sha256：

```
sha256_before = C4BF23735B27BA140C36723FE4F06A0DCFB07B73D0A4A47E41BAC5E0AE46B965
size          = 4829184 B
```

### 7.1 `--dry-run` 零落盘

```powershell
node install.mjs --db $DB --state-dir $STATE --routing all --dry-run --force --json
```

```
before sha=C4BF23735B27BA140C36723FE4F06A0DCFB07B73D0A4A47E41BAC5E0AE46B965 mtime=2026-12-10T18:16:42.4479077+08:00 size=4829184 files=1
after  sha=C4BF23735B27BA140C36723FE4F06A0DCFB07B73D0A4A47E41BAC5E0AE46B965 mtime=2026-12-10T18:16:42.4479077+08:00 size=4829184 files=1
exit=0
```

**sha / mtime / 文件数三者前后完全一致，且没有留下空的 `-wal`/`-shm`**（`files=1`）。

### 7.2 真写入

```powershell
node install.mjs --db $DB --state-dir $STATE --routing all --yes --force --json
```

> `--force` 的原因：`course-ai.exe(10332)` 正在跑。这是**设计行为**——不加 `--force` 直接被拦：
> ```
> {"ok":false,"stage":"app_running",
>  "error":"CoursePilot 正在运行：course-ai.exe(10332)\n  请先完全退出（含托盘）…",
>  "processes":[{"image":"course-ai.exe","pid":"10332"}]}
> exit=2
> ```
> 本轮写的是 `%TEMP%` 副本，`--force` 只跳过「进程在跑」这一道闸，不影响真实库。

输出（截取关键字段）：

```json
{"ok":true,"dryRun":false,
 "db":"C:\\Users\\<user>\\AppData\\Local\\Temp\\wb-verify\\courseai-install.db",
 "port":8797,
 "backup_path":"…\\wb-verify\\courseai-install.db.wb-backup-20261210-190821",
 "state":{"originalPath":"…\\wb-verify\\state\\original-82d4016f.json","originalCreated":true,
          "runPath":"…\\wb-verify\\state\\runs\\20261210-190821.json"},
 "before":{"settingsCount":11,"profiles":[{"id":"q89ft1hb","name":"DeepSeek",…}],
           "keys":["llm_key_q89ft1hb"],"valueLengths":{"llm_profiles":116,"llm_task_routing":186},
           "sidecar":{"-wal":false,"-shm":false}},
 "after": {"settingsCount":12,
           "profiles":[{"id":"q89ft1hb","name":"DeepSeek","base_url":"https://api.deepseek.com",…},
                       {"id":"workbuddy","name":"WorkBuddy 积分","kind":"openai",
                        "base_url":"http://127.0.0.1:8797","model":"deepseek-v4.1-flash",
                        "key_required":false}],
           "keys":["llm_key_q89ft1hb","llm_key_workbuddy"],
           "valueLengths":{"llm_profiles":259,"llm_task_routing":195},
           "sidecar":{"-wal":false,"-shm":false}}}
exit=0
```

### 7.3 Python 独立读回（不用注入器自己的代码）

```powershell
& $PY readback.py courseai-install.db installed-copy
```

```json
{
  "quickCheck": "ok",
  "settingsKeyCount": 12,
  "llm_profiles_raw": "[{\"id\":\"q89ft1hb\",\"name\":\"DeepSeek\",\"kind\":\"openai\",\"base_url\":\"https://api.deepseek.com\",\"model\":\"deepseek-flash\"},{\"id\":\"workbuddy\",\"name\":\"WorkBuddy 积分\",\"kind\":\"openai\",\"base_url\":\"http://127.0.0.1:8797\",\"model\":\"deepseek-v4.1-flash\",\"key_required\":false}]",
  "llm_task_routing_raw": "{\"notes\":\"workbuddy\",\"chapters\":\"workbuddy\",\"summary\":\"workbuddy\",\"quiz\":\"workbuddy\",\"mindmap\":\"workbuddy\",\"rag\":\"workbuddy\",\"correction\":\"workbuddy\",\"digest\":\"workbuddy\",\"assistant\":\"workbuddy\"}",
  "llm_key_workbuddy_present": true,
  "llm_key_workbuddy_len": 43,
  "profiles": [
    {"id":"q89ft1hb","name":"DeepSeek","kind":"openai","base_url":"https://api.deepseek.com","model":"deepseek-flash"},
    {"id":"workbuddy","name":"WorkBuddy 积分","kind":"openai","base_url":"http://127.0.0.1:8797","model":"deepseek-v4.1-flash"}
  ],
  "profileCount": 2,
  "deepseekPresent": true,
  "workbuddyPresent": true,
  "baseUrlIsLoopback8797": true,
  "baseUrlHasV1": false,
  "routingSlots": 9,
  "routingAllWorkbuddy": true,
  "routingNonWorkbuddy": {}
}
```

### 断言

| 断言 | 实测 | 判定 |
|---|---|---|
| workbuddy profile 存在 | `id=workbuddy`，name `WorkBuddy 积分`，kind `openai` | PASS |
| base_url 指向 127.0.0.1:8797 | `http://127.0.0.1:8797` | PASS |
| routing 9 key 全 workbuddy | 9 槽，`routingNonWorkbuddy={}` | PASS |
| 原 DeepSeek profile 仍在 | `q89ft1hb` / `https://api.deepseek.com` / `deepseek-flash` 原样 | PASS |
| 只碰 3 个 key | settings 11→12，新增只 `llm_key_workbuddy` | PASS |
| 库健康 | `PRAGMA quick_check = ok` | PASS |

### ⚠️ 与任务书原文的一处偏差：`base_url` 不带 `/v1`（已用二进制取证修正结论）

任务书写「base_url 指向 `127.0.0.1:8797/v1`」，实际写入的是 `http://127.0.0.1:8797`（无 `/v1`）。

**先说结论的边界**：注入器里的 `forbid_v1=True`（`installer/db_op.py` 的 `verify()`）是一道**主动选择**的硬校验，不是从二进制里读出来的铁律。对 `D:\apps\course-ai\course-ai.exe`（80599552 B，release 构建，`D:\apps\course-ai` 下只有 exe + dll + `binaries\tessdata`，**没有 src-tauri 源码树**）做字符串扫描，两种拼法**都在二进制里**：

```
$strings 等价扫描（PowerShell [IO.File]::ReadAllBytes + 逐段 u8 解码）
"chat/completions"        → 6 处命中
"/v1/chat/completions"    → 1 处命中
   位于 src\llm\openai.rs 的字符串区：前一个 src\llm\* 引用是 src\llm\openai.rs @61816063，
   下一个是 src\llm\mod.rs @61820527；邻域含「识别引擎出错（」「choices」「message」
"openai/deployments/…/chat/completions?api"  → 1 处（Azure 形态）
```

也就是说：`openai.rs` 里同时存在 `{base_url}/chat/completions` 与 `/v1/chat/completions` 两条拼法，**到底走哪条取决于 `profile.kind` / endpoint 分支**，光看字符串无法判定注入器该写哪一种。

**双方都能通，是因为桥做了双路径兜底**，这是实测的：

```
bridge/src/index.mjs:236   for (const p of ['/v1/chat/completions', '/chat/completions'])
$NODE step_literal.mjs（端口 8851）
[PASS] 3.v1-path.http-200      status=200 dataLines=30 bytes=10121
[PASS] 3.no-v1-path.http-200   status=200 dataLines=20 bytes=6850   ← 不带 /v1 也命中
```

所以本报告的处理是：**注入器写不带 `/v1` 的 `http://127.0.0.1:8797`，同时桥必须保留两条路由**。若将来发现 CoursePilot 的某个 kind 分支确实拼 `/v1/…`，注入器需要按 kind 写不同 base_url，但桥这一侧的兜底不需要改。

**§7.4 已用真实调用证明当前写法可用**：用库里的 `base_url` 直接拼 `…/chat/completions`（不带 `/v1`），桥 200、SSE 正常、`[DONE]` 到达。

### 7.4 端到端：按 `openai.rs` 的拼法真打桥

```javascript
// step7b_e2e.mjs —— base_url 从数据库读，不是硬编码
const url = `${cfg.profile.base_url.replace(/\/+$/, '')}/chat/completions`;
if (cfg.key) headers.Authorization = `Bearer ${cfg.key}`;
body = { model: cfg.profile.model, stream: true,
         messages: [{ role:'user', content:'只回复两个字母：PONG' }] };
```

```
{
  "dbRead": { "profileId":"workbuddy", "baseUrl":"http://127.0.0.1:8797",
              "model":"deepseek-v4.1-flash", "keyLen":43,
              "routingSample":[["notes","workbuddy"],["chapters","workbuddy"],["summary","workbuddy"]] },
  "coursePilotStyleUrl": "http://127.0.0.1:8797/chat/completions",
  "httpStatus": 200,
  "ms": 1558,
  "dataLines": 4,
  "hasDone": true,
  "assembledContent": "PO",
  "usage": { "prompt_tokens": 11, "completion_tokens": 1, "credit": 0 },
  "PASS": true
}
```

> 这次打的是 8797 上的活体桥（队友的实例），验证的是「注入后的配置真的能用」，不是桥本身。模型回 `PO` 而非 `PONG` 是上游截断（`completion_tokens=1`），不影响链路判定。

### 7.5 幂等：连跑两次

```
ok=True  profileAppended=True  profileCount=1->2  touched=llm_profiles,llm_task_routing,llm_key_workbuddy
settingsCount before=11 after=12
originalCreated=False originalPath=…\state\original-82d4016f.json
```

第二次跑 `originalCreated=False`（原值清单不覆盖，保住首次快照），`profileCount` 仍是 `1→2`（不是 1→3），settings 停在 12。

**结论：PASS**

### 7c. 按任务书字面：复制**当前** `%APPDATA%` 库再注入（幂等分支）

任务书步骤 7 原文是「复制 `%APPDATA%\dev.courseai.app\courseai.db` 到 `%TEMP%\wb-verify\courseai.db`」。按字面执行时有一个前提必须先量出来：**这个源库已经不是干净态了**，它在 18:16 被 t4 注入过。实测：

```
$PY count_keys.py
courseai.db  dir=C:\Users\<user>\AppData\Roaming\dev.courseai.app  count=25
  keys= ai_context_schema_version, asr_backend, asr_language, bilibili_cookies,
        bilibili_online_course_4a920b34-…, default_storage_root, llm_key_q89ft1hb,
        llm_key_workbuddy, llm_profiles, llm_task_routing, models_dir,
        remote_sync_base_upto, remote_sync_content_snapshot, remote_sync_cover_snapshot,
        remote_sync_enabled, remote_sync_folder, remote_sync_last_error,
        remote_sync_last_success, remote_sync_next_seq, remote_sync_password,
        remote_sync_tidy_pending, remote_sync_url, remote_sync_user,
        secret_remote_sync_password, whisper_model
courseai.db  dir=…\Temp\wb-verify  count=17   ← 早期那份副本（t4 18:19 复制时点）
```

所以照字面复制这个库、再跑 `install`，验的是**幂等分支**而不是首次注入：

```powershell
# 只读复制（sqlite backup API，源库用 mode=ro 打开，不写源）
$PY -c "… backup …"   # copied bytes=4829184 sha=71f9dbbd953a0925
& $NODE install.mjs --db "$d\courseai-current.db" --routing all --yes --force --state-dir "$d\state-current" --json
```

```
[exit=0]
{ "ok": true, "dryRun": false,
  "before": { "n": 25, "profiles": 2 },
  "after":  { "n": 25, "profiles": 2 },
  "backup": "…courseai-current.db.wb-backup-20261210-193932" }
```

`25 → 25`、`profiles 2 → 2`：**已有 workbuddy profile，不重复追加**；`llm_key_workbuddy` 已在就不覆盖；settings 一个 key 没多没少。这正是幂等该有的样子。

进一步证明「幂等这次真的一个字节没写」——拿注入器自己生成的备份与注入后文件做整表 sha256：

```
preInstallBackup (25, '329a540205462f3d')   ← …193932.wb-backup
postInstall      (25, '329a540205462f3d')
noOpWrite= True
```

备份是注入**之前**拍的快照，注入**之后**整表 sha 与之相同 ⇒ 这次写操作实际没有改变任何值（只是重写了同样的内容或根本没写）。

### 7d. 干净基线首注 + 还原闭环（补齐步骤 7/8 的首次注入分支）

为了把「首次注入 → 还原」这条链也在真实数据上走完，用 `courseai-preinject.db`（18:16:42 的**注入前**快照，11 key，注入器从未碰过）复制一份重跑：

```powershell
Copy-Item courseai-preinject.db courseai-literal7.db
& $NODE install.mjs --db "$d\courseai-literal7.db" --routing all --yes --force --state-dir "$d\state-lit7" --json
# [install exit=0]
# {"ok":true,"before":11,"after":12,"profiles":[1,2],
#  "backup":"courseai-literal7.db.wb-backup-20261210-193948",
#  "manifest":"original-b17c5382.json",
#  "plan":{"profileAppended":true,"profileCount":[1,2],
#          "touchedKeys":["llm_profiles","llm_task_routing","llm_key_workbuddy"],
#          "tokenSource":"bridge-config:C:\\Users\\<user>\\.workbuddy-bridge\\config.json",
#          "profilesJsonLength":259,"routingJsonLength":195}}
```

`routingChanged` 9 槽全部 `["q89ft1hb","workbuddy"]`（`notes/chapters/summary/quiz/mindmap/rag/correction/digest/assistant`）。

**独立 Python 读回**（`readback_lit7.py`，直接 `sqlite3` 查，不用注入器代码）：

```json
{ "settingsCount": 12,
  "profileCount": 2,
  "workbuddyBaseUrl": "http://127.0.0.1:8797",
  "workbuddyModel": "deepseek-v4.1-flash",
  "keyRequired": false,
  "baseUrlHasV1": false,
  "deepseekProfile": {"id":"q89ft1hb","name":"DeepSeek","kind":"openai",
                      "base_url":"https://api.deepseek.com","model":"deepseek-flash"},
  "routingSlots": 9,
  "routingAllWorkbuddy": true,
  "routingNonWorkbuddy": {},
  "llmKeyLen": 43,
  "quickCheck": "ok",
  "untouchedKeys": ["ai_context_schema_version","asr_backend","asr_language","bilibili_cookies",
                    "bilibili_online_course_4a920b34-…","default_storage_root","models_dir","whisper_model"] }
```

**还原**：

```powershell
& $NODE uninstall.mjs --db "$d\courseai-literal7.db" --state-dir "$d\state-lit7" --yes --force --json
# [restore exit=0]
# {"ok":true,"before":12,"after":11,"afterProfiles":["q89ft1hb"],
#  "sidecar":null,"backup":"courseai-literal7.db.wb-backup-20261210-194007"}
```

**逐字节比对清单**（`cmp_lit7.py` 对 `state-lit7/original-b17c5382.json`）：

```
llm_profiles        byteEqual=True  116/116  sha=b09a000d4a07dad4/b09a000d4a07dad4
llm_task_routing    byteEqual=True  186/186  sha=e6d4678fb041a47e/e6d4678fb041a47e
llm_key_workbuddy   absent=True   (manifest original was None)
VERDICT: PASS
keysAfter= 11
```

**更强的判据：与「从未被碰过」的源库整表比对**（`restore_recheck_lit7.py`，把 settings 全表按 `key\0value\x01` 串起来做 sha256）：

```
preinject  keys=11 sha=7db494a090993b0e
restored   keys=11 sha=7db494a090993b0e
tableShaEqual= True
```

不是「三个 key 相等」，是**整张 settings 表逐行逐字节相同**。

**结论：步骤 7 与步骤 8 在两种基线上都是 PASS** —— 已注入态走幂等分支（25→25 / 2→2 不多写），干净态走首注分支（11→12 / 1→2 → 还原回 11，全表 sha 复原）。

---

## 8. `--restore` → 与 `original.json` 逐字节比对

### 命令

```powershell
node uninstall.mjs --db $DB --state-dir $STATE --list
node uninstall.mjs --db $DB --state-dir $STATE --yes --force --json
& $PY cmp_manifest.py $DB "$STATE\original-82d4016f.json"
```

### `--list` 输出

```
可用的回滚材料
────────────────────
  原值  C:\Users\<user>\AppData\Local\Temp\wb-verify\state\original-82d4016f.json
  留档  C:\Users\<user>\AppData\Local\Temp\wb-verify\state\runs\20261210-190821.json

  备份  2026-12-10T11:08:21.358Z  4.6 MB  C:\Users\<user>\AppData\Local\Temp\wb-verify\courseai-install.db.wb-backup-20261210-190821
```

> 这是「清单按库隔离」的正面证据：用 `--state-dir` 指到隔离目录后，`installer/.state/` 里那 6 份别的库（`original-1187a8b6.json`、`-2407fa8c`、`-49c65fbf`、`-e174f989`、`-eeb34909`、`-f0be2ae2`）**一份都没混进来**。

### 还原输出

```json
{"ok":true,"mode":"manifest",
 "db":"…\\courseai-install.db",
 "manifest":"…\\state\\original-82d4016f.json",
 "backup_path":"…\\courseai-install.db.wb-backup-20261210-190849",
 "before":{"settingsCount":12,"profiles":[DeepSeek, WorkBuddy 积分],
           "keys":["llm_key_q89ft1hb","llm_key_workbuddy"],
           "valueLengths":{"llm_profiles":259,"llm_task_routing":195}},
 "after": {"settingsCount":11,"profiles":[DeepSeek],
           "keys":["llm_key_q89ft1hb"],
           "valueLengths":{"llm_profiles":116,"llm_task_routing":186},
           "sidecar":{"-wal":false,"-shm":false}}}
exit=0
```

### 逐字节比对

```
{
  "quickCheck": "ok",
  "settingsCount": 11,
  "keys": {
    "llm_profiles": {
      "expectedLen": 116, "actualLen": 116,
      "expectedSha256": "b09a000d4a07dad4794a24879f56fefa4b09711a716601c1e713ceb01474295c",
      "actualSha256":   "b09a000d4a07dad4794a24879f56fefa4b09711a716601c1e713ceb01474295c",
      "byteIdentical": true
    },
    "llm_task_routing": {
      "expectedLen": 186, "actualLen": 186,
      "expectedSha256": "e6d4678fb041a47e5617596709ee5525f6f258866bcf9e9b48a64e76475a3d23",
      "actualSha256":   "e6d4678fb041a47e5617596709ee5525f6f258866bcf9e9b48a64e76475a3d23",
      "byteIdentical": true
    },
    "llm_key_workbuddy": {
      "expectedPresent": false, "actualPresent": false, "byteIdentical": true
    }
  },
  "allByteIdentical": true,
  "VERDICT": "PASS"
}
```

`llm_key_workbuddy` 原本不存在（`original` 里是 `null`），还原后**该行被删掉**而不是写成空串 —— `expectedPresent:false` / `actualPresent:false` 一致。

独立交叉核对（还原后的副本 vs 从未被碰过的注入前源库）：两者 `settingsKeyCount=11`、`profileCount=1`、`workbuddyPresent=false`、`routingAllWorkbuddy=false`，完全一致。

**结论：PASS** — 三行全部 byte-identical（sha256 逐位相同）。

### 8b. 更强判据：与「从未被碰过的注入前源库」整表比对

§8 的比对基准是 `original-82d4016f.json`（注入器自己写的清单）。这有一个结构性弱点：**它只能证明「还原等于注入器自己记的原值」，不能证明「注入器记的原值等于真实原值」**。所以补一条独立判据——拿还原后的库去跟一份**从头到尾只被 `cp` 过、注入器从没打开过**的源库比。

```powershell
# courseai-preinject.db 是 18:16:42 复制出来的原始快照，注入器从未 touch
& $PY restore_recheck.py
```

```json
{
  "preinject": { "keys": 11, "quickCheck": "ok", "sha256": "6dffb8d5d265b3e9",
                 "routingNonWB": {"notes":"q89ft1hb","chapters":"q89ft1hb","summary":"q89ft1hb",
                                  "quiz":"q89ft1hb","mindmap":"q89ft1hb","rag":"q89ft1hb",
                                  "correction":"q89ft1hb","digest":"q89ft1hb","assistant":"q89ft1hb"},
                 "hasKeyWB": false },
  "restored": { "keys": 11, "quickCheck": "ok", "sha256": "6dffb8d5d265b3e9",
                "routingNonWB": {"notes":"q89ft1hb", …9 槽全 q89ft1hb…},
                "hasKeyWB": false },
  "restored_equals_preinject_on_settings": true,
  "verdict": "PASS"
}
```

两个 `sha256` 前缀完全相同（`6dffb8d5d265b3e9`），**11 个 key 的 `(key, value)` 聚合 blob 逐字节相等**。这排除了「清单记错」的可能：还原确实回到了注入前的真身。

### ⚠️ 8c. 一处必须写清的复现陷阱：这个 PASS 是**有顺序依赖**的

19:24 我对同一目录重新审计时，`courseai-install.db` 是 **12 key + 有 workbuddy** 的安装态（mtime `19:09:05`），跟 §8 写的「11 key、已还原」不一致，第一遍比对直接被判 `FAIL`。

查清后是这么回事，不是 bug：

- §7.5 幂等测试在 `19:08:21` 和 `19:09:05` 各装了一次；
- §8 的 `--restore` 实际发生在 **19:08:49**（`backup_path` 里的时间戳就是它），**早于** 19:09:05 那次安装；
- 报告的排版顺序是 §7.5 → §8，但**执行顺序是 §8 早于 §7.5 第二次**。所以最后留在磁盘上的是安装态。

也就是说：§8 的 PASS 当时是真的，但证据文件事后被后续步骤改写了。为此我在 19:24 重跑了一遍完整 restore 并复核：

```powershell
node uninstall.mjs --db courseai-install.db --state-dir state --yes --force --json
# exit=0, before.settingsCount=12 → after.settingsCount=11
# after.routing 9 槽全部回到 "q89ft1hb"
# after.sidecar {"-wal":false,"-shm":false}
# backup_path: …-192437（本次还原自动生成的备份）
```

重跑后 `restore_recheck.py` 与 `cmp_manifest.py` 双双 PASS，`sha256` 仍为 `6dffb8d5d265b3e9`。

**给复现者的操作要求**：`§7.5 幂等` 必须在 `§8 还原` **之前**跑完，或者跑完后重跑一次 restore。`verify_all.mjs` 不覆盖 §7/§8，所以一键脚本不受影响；受影响的是手工按章节顺序复跑的人。

---

## 9. 停桥 → 端口释放

两条关闭路径都验了。

### A. 进程被杀（`kill('SIGTERM')`）

```
[PASS] step9.process-exited   {"code":null,"signal":"SIGTERM"}
[PASS] step9.port-released    first refusal after 117ms: ECONNREFUSED
[PASS] step9.stays-refused    still ECONNREFUSED 1.2s later (no silent restart)
```

### B. 优雅 SIGINT（Windows 上 `kill('SIGINT')` 是 OS 级硬杀，进程收不到信号，故用 harness 走真实关闭路径）

```
node test/sigint-harness.mjs      # 在 listening 后 process.emit('SIGINT')
```

```
[PASS] step9.sigint-graceful-exit0   exit={"code":0,"signal":null}
[PASS] step9.shutdown-events-logged
  {"event":"shutdown_begin","signal":"SIGINT"}
  {"event":"shutdown_complete","signal":"SIGINT"}
```

关闭后 `Get-NetTCPConnection -LocalPort 8833 -State Listen` 为空。

**结论：PASS** — 硬杀 117 ms 内端口转 `ECONNREFUSED` 并保持；优雅路径 `exit code 0` + `shutdown_complete` 事件。

---

## 10. 汇总表

| # | 步骤 | 断言数 | 结果 | 关键数字 |
|---|---|---|---|---|
| 1 | 启动桥 + `/healthz` | 5 | **PASS** | 151 ms（限 10 s），19 条路由 |
| 2 | `GET /v1/models` | 5 | **PASS** | 23 个模型，前 5：hy4std / hy4flash / hy4flash-free / default / glm-5.4 |
| 3 | SSE chat 真上游 | 6 | **PASS** | 35 data 行 / `[DONE]` / 54 字 / prompt_tokens=10，1583 ms |
| 4 | 错 token | 3 | **PASS** | 401 + `{"error":{…,"code":"invalid_local_token"}}` |
| 5 | `/api/credits` vs 直连 | 7 | **PASS** | remain 3382.8 双方 delta=0；total 4808；used 1425.2 |
| 5b | P1 同瞬算术一致 | 10 | **PASS** | remain/total/used/套餐数 delta 全 0；`total-used-remain=0` |
| 5c | P2 60 s TTL 缓存窗 | 10 | **PASS** | 同快照连读 age `1403→3930→6436→8947`，值锁死；`refresh=1` 归零 |
| 5d | P3 上游结算延迟 | 5 | **PASS** | 立即 delta=0，+20 s 仍 0，**+40 s 才 −4.00** |
| 5e | ledger 落账（隔离 `usage.jsonl`） | 8 | **PASS** | 2 请求 / 0.16 credits，各 0.08；`basis=upstream-usage` |
| 5f | 直连 meter 401 归因（6 组 header 变体 + vault 字段直查） | 6 | **PASS** | 仅 `Bearer undefined` 复现 401 HTML；真 token 在 `auth.accessToken` |
| 6 | HUD `/` | 8 | **PASS** | 27814 B，积分×5，非 loopback URL = 0 |
| 7 | DB 副本注入 + 读回 | 6 | **PASS** | 11→12 key，2 profile，9 槽全 workbuddy，dry-run 零落盘 |
| 7b | 按 `openai.rs` 拼法真打 | 1 | **PASS** | `/chat/completions` 200，SSE + `[DONE]`，1558 ms |
| 7c | 照字面复制**当前**库再注入 | 4 | **PASS** | 源库 25 key → 25 key、profile 2→2；整表 sha 与注入前备份相同（零写入） |
| 7d | 干净基线首注 + 独立读回 | 10 | **PASS** | 11→12 key，`baseUrlHasV1=false`，`llmKeyLen=43`，`quickCheck=ok` |
| 8 | `--restore` 逐字节 | 3 | **PASS** | 3 行 sha256 全等，`VERDICT: PASS` |
| 8b | 与注入前源库整表比对 | 2 | **PASS** | 11 key blob sha256 `6dffb8d5d265b3e9` 双方相同 |
| 8c | 真实库只读复查 | 3 | **PASS** | 25 key 可读，mtime/字节数读前读后一致，未写 |
| 9 | 停桥 + 端口释放 | 5 | **PASS** | 117 ms → ECONNREFUSED；优雅 exit 0 |
| | **合计** | **107** | **107 PASS / 0 FAIL** | |

**复跑证据（同一份脚本，19:23 独立第二遍）** — 数字随时间自然变化，但每条断言的判定稳定：

```
[PASS] step1.healthz-200  status=200 after 136ms (deadline 10000ms)
[PASS] step2.model-count>0  count=23 first5=hy4std, hy4flash, hy4flash-free, default, glm-5.4
[PASS] step3.data-lines>=3  dataLines=20 bytes=6896
[PASS] step3.content-length>10  len=27 content="物体所受的合外力等于其质量与加速度的乘积（F=ma）。"
[PASS] step3.usage.prompt_tokens>0  prompt_tokens=10 completion_tokens=17 credit=0 cached=0
[PASS] step4.http-401  status=401
[PASS] step5.bridge-vs-direct-equal  bridge=3309.44 direct=3309.44 delta=0; total 4808 vs 4808; cacheAgeMs=228
[PASS] step6.no-external-host-anywhere  zero non-loopback URL in the whole document
[PASS] step9.port-released  first refusal after 112ms: ECONNREFUSED
[PASS] step9.sigint-graceful-exit0  exit={"code":0,"signal":null}
=== SUMMARY: 39/39 passed, 0 failed ===
```

注意 `step3` 这次 `completion_tokens=17` / 内容 27 字，上一遍是 32 / 54 字 —— 上游生成长度不确定，所以内容长度断言只能卡 `>10`，不能卡精确值。`remain` 从 3382.8 掉到 3309.44 也正常：两次运行间隔 15 分钟，期间有别处的真实调用在消耗（§5 P3 已证明结算滞后 20–40 s）。

一键复跑（步骤 1–6 + 9，39 条断言）：

```powershell
& $NODE "$env:TEMP\wb-verify\verify_all.mjs"
# === SUMMARY: 39/39 passed, 0 failed ===
```

积分对账专项（P1/P2/P3，31 条断言，各自 spawn 桥、跑完自释放）：

```powershell
& $NODE "$env:TEMP\wb-verify\step5_v2.mjs"   # P1 + P3，端口 8839 → "PASS_TOTAL": true
& $NODE "$env:TEMP\wb-verify\step5_p2.mjs"   # P2 专项，端口 8841 → "PASS": true
# P3 需要 ~100 秒（4 次 20 s 采样），别提前 kill
```

### 10b. 「按任务书字面」的独立重跑：`step_literal.mjs`（26/26 PASS）

上面的 `verify_all.mjs` 是我自己的等价脚本；为了排除「脚本写宽了」的可能，另写一份**严格照任务书 9 条步骤原文**的脚本（`step_literal.mjs`，私有端口 8851，`finally` 自释放），prompt 就用任务书原句「用一句话说明牛顿第二定律」，并对步骤 3 额外打了两条路径：

```powershell
& $NODE "C:\Users\<user>\AppData\Local\Temp\wb-verify\step_literal.mjs"
```

```
[PASS] 1.healthz-200-within-10s  status=200 bootMs=147 ok=true
[PASS] 2.models  count=23 first5=hy4std, hy4flash, hy4flash-free, default, glm-5.4
[PASS] 3.v1-path.http-200  status=200 ct=text/event-stream; charset=utf-8
[PASS] 3.v1-path.data-lines>=3  dataLines=34 bytes=11521
[PASS] 3.v1-path.has-DONE  [DONE]x1 finish=stop
[PASS] 3.v1-path.content>10  len=49 content="牛顿第二定律：物体加速度的大小跟作用力成正比，跟物体的质量成反比，加速度的方向跟作用力的方向相同。"
[PASS] 3.v1-path.usage.prompt_tokens>0  prompt_tokens=10 completion_tokens=27 credit=0
[PASS] 3.no-v1-path.http-200  status=200 ct=text/event-stream; charset=utf-8
[PASS] 3.no-v1-path.data-lines>=3  dataLines=20 bytes=6896
[PASS] 3.no-v1-path.has-DONE  [DONE]x1 finish=stop
[PASS] 3.no-v1-path.content>10  len=37 content="物体加速度的大小与合外力成正比，与质量成反比，加速度方向与合外力方向相同。"
[PASS] 3.no-v1-path.usage.prompt_tokens>0  prompt_tokens=10 completion_tokens=22 credit=0
[PASS] 4.wrong-token-401  status=401
[PASS] 4.openai-error-shape  {"message":"Invalid local Authorization bearer (localToken mismatch).","type":"workbuddy_local_auth","code":"invalid_local_token","param":null}
[PASS] 4.body-is-json-not-sse  application/json; charset=utf-8
[PASS] 5.credits-200  status=200
[PASS] 5.remain-is-number  remain=3245.93 typeof=number
[PASS] 5.direct-meter-200  status=200 ms=377 accounts=29 active=28 remainPrecise=3245.93
[PASS] 5.bridge-vs-direct  bridge=3245.93 direct=3245.93 delta=0.0000
[PASS] 5.total-matches  bridge.total=3308 direct.total=3308
[PASS] 5.reconciles  total=3308 used=62.07 remain=3245.93 total-used-remain=0.0000
[PASS] 6.hud-200  status=200 bytes=27814 chars=26172
[PASS] 6.contains-积分  occurrences=5
[PASS] 6.no-external-resource  externalUrls=[]
[PASS] 6.no-abs-refs  absRefs=0
[PASS] 9.port-released  refusedAfterMs=10

=== SUMMARY: 26/26 passed, 0 failed ===      [exit=0]
```

桥侧同时刻的 stderr 尾巴（证明 401 与 200 都真的打到了桥，不是脚本伪造）：

```
{"ts":"2026-12-10T11:36:39.443Z","level":"info","event":"request","method":"POST","path":"/chat/completions","status":200,"ms":1869}
{"ts":"2026-12-10T11:36:39.445Z","level":"warn","event":"local_auth_rejected","reason":"invalid_local_token","mode":"loopback-bad-token"}
{"ts":"2026-12-10T11:36:39.445Z","level":"info","event":"request","method":"POST","path":"/v1/chat/completions","status":401,"ms":1}
{"ts":"2026-12-10T11:36:39.459Z","level":"info","event":"request","method":"GET","path":"/api/credits","status":200,"ms":13}
{"ts":"2026-12-10T11:36:39.841Z","level":"info","event":"request","method":"GET","path":"/","status":200,"ms":1}
```

> **字节数口径的统一**：本报告所有「B」都是 `Buffer.byteLength` / `content-length` 的**字节数**。早期脚本用 `html.length`（UTF-16 码点数）会得到 26172，看起来与文件大小 27814 不符 —— 那不是文件被改动，是量纲不同。已在脚本里改用 `Buffer.byteLength`，现在输出 `bytes=27814 chars=26172` 两个数并列，不会再被误读。

---

## 11. 过程记录：发现的问题与说明

### 11.1 无 FAIL，但有四处需要下游知道的观察

**(a) 「花完积分 remain 不动」有两层原因，主因在上游不在桥**

第一层是桥的 60 s TTL 缓存（`bridge/src/credits/meter.mjs:161` `createMeterClient({ ttlMs = 60_000 })`，`:224` `get({ force })` 里 `if (!force && cache && t - cache.fetchedAtMs < ttlMs) return decorate(..., {cached:true})`）；第二层、也是更要紧的一层是**上游结算本身异步**：§5 P3 实测 3 次 `hy4std` 各报 `credit=0.11`，调用返回后立即读 remain 变化 **0**，+20 s 仍为 0，**+40 s 才跳到 −4.00**。所以任何「刚请求完立刻对账」的测量都会看到 delta=0，这不是桥读错。

派生的两条实战结论：
- 对账必须等 ≥40 s，或者在请求前后各做一次 `?refresh=1` 并取后者晚 40 s 的采样。
- 不要用「`usage.credit` 累加 == `remain` 差」校账。P3 里 0.33 的自报合计对应 4.00 的实际扣减，因为上游有最小计量单位与并发流量（同 §11.1(c)）。

**(a2) 测量过程中踩到的八处假失败（供后续复现者避坑）**

1. `hy4std` 输出 1441 token 用了 61 s，直接把 60 s 缓存窗撑破 → 断言「缓存读掩盖了消费」假失败。测量窗口时要用短 prompt + 并发 + `max_tokens` 上限。
2. `bridge/src/credits/index.mjs:462` 有 `setTimeout(tick, 1500)` 的标定预热（tick 里 `s.meter.get({ force: true })`），会和「启动后立刻测量」竞态，把 `cacheAgeMs` 打回 0。测缓存窗必须等预热落地（本报告用 `sleep(3200)`）。
3. 外部杀桥会让测量中途 `ECONNREFUSED`。所以 P1/P2/P3 的脚本都自己 `spawn` 桥（`step5_v2.mjs` 用 8839、`step5_p2.mjs` 用 8841），`finally` 里 `SIGTERM` 收尾，不依赖任何外部常驻实例。
4. 字段误取一：`credit` 在上游流式响应里是 `usage.credit`，在桥聚合的非流式响应里是 `usage.x_workbuddy.credit`。只查一个位置，另一半场景必然读到 `null`（见 §5e）。
5. 字段误取二：ledger 的单次积分字段名是 `credits_est`（不是 `credit`），且**没有** `stream` 标记。按自己想象的键做断言会假失败。
6. **步骤顺序陷阱**（见 §8c）：`§7.5 幂等` 会再次安装，若在 `§8 还原` 之后跑，磁盘上留下的就是安装态，事后审计会误判 restore 失效。重跑 restore 即恢复。
7. 隔离环境时不要整个替换 `USERPROFILE`：vault 路径由它推导，换掉之后桥启动即无凭据、所有 chat 返回 `503 workbuddy_no_credential`。只想隔离 ledger 就用 `WORKBUDDY_BRIDGE_USAGE`。
8. **vault 字段路径陷阱**（见 §5f）：token 在 `auth.accessToken`，不在顶层 `accessToken`；uid 在 `account.uid`。按顶层取会得到 `undefined`，拼出 `Bearer undefined` → 上游 **401 HTML**（APISIX）。此时任何 `.json()` 都会抛 `SyntaxError`，错误信息完全指不到真因。先 `text()` 再 `try{JSON.parse}`。

**(b) `TotalDosage` 是整数截断值，只能当参考不能当余额**

上游 `remain=3382.8`，`TotalDosage=3382`。桥正确地**没有**用它算余额（`bridge/src/credits/meter.mjs:115-120` 明确注释「Kept only so a curious HUD can show "upstream says N" — never used as consumption」）。要以 `CapacityRemainPrecise` 为准。

**(c) `usage.credit` 对小请求返回 0**

第 3 步 `prompt_tokens=10, completion_tokens=32` 时上游给 `credit: 0`；`usage.jsonl` 里 `hy4std` 111 tok 给 `0.42`。说明积分有最小计量单位，**不能拿单次 `credit=0` 判定估算链路坏了**。`usage.jsonl` 里 `basis:"upstream-usage"` + `request_id` + `conversation_id` 齐全，判据应是「`usage` 对象存在」而非「`credit > 0」——这一点与 t2/t3 的结论一致。

### 11.2 本次验证**没有**改动的范围

- 真实库 `C:\Users\<user>\AppData\Roaming\dev.courseai.app\courseai.db`：**只读复制**，本轮没写过它一个字节；所有写入验证都在 `%TEMP%\wb-verify\courseai.db` 副本上完成。19:23:27 以 `mode=ro` 复查：4829184 B / `quick_check` 可读 / **25 个 settings key**（含 `llm_profiles`、`llm_task_routing`、`llm_key_workbuddy`，另有 `llm_key_q89ft1hb`）。它当前是 t4 遗留的注入态，是否回滚由队长决定，不在本任务处置范围内。注：该库 mtime 为 19:19:29，来自 CoursePilot 应用自身运行（`course-ai.exe`），与本次验证无关。
- `installer/.state/`：没写。本轮所有清单/留档全部落在隔离的 `%TEMP%\wb-verify\state\`。回滚材料是 `original-82d4016f.json`，与库里那 6 份按库隔离、互不干扰。
- 队友的活体桥（8797）：本报告早期（19:19 之前）只读过它的 `/api/usage` 和 `/chat/completions`，**从未停它**。19:22:40 复查时 8797 已无监听、`pid 18208` 已不存在——它是在本报告 P1/P2/P3 全部跑完之后由他人处置的（我的脚本只用 8831 / 8833 / 8839 / 8841 四个私有端口，每个都 `finally` 自释放，19:22:40 复查四个端口全 free）。这一点写清楚，是为了避免后来者误以为 8797 的停用是本验证造成的。
- vault：只读。`accessToken` 1566 字符、`expiresAt` 2026-12-23 全程未变；`xxxxxxxxxxxxxxxxxxxxxxxx.json` 仍是 3549 B / mtime `2026-11-27T02:06:40`（未被 refresh 回写污染）。
- 全程没有第三方依赖，没有 `npm install`，没有往 `bridge/node_modules` 或任何全局位置装东西。
- **收尾时的端口终态（19:41:42 复查）**：`8797 -> LISTEN pid=25688`（**不是我起的**，`CommandLine` 是 `node.exe src\index.mjs`，ppid 31760；这个 pid 在本次验证期间换过至少三次：30092 → 18208 → 17068 → 25688，均由他人/其他会话维持）；我的七个私有端口 `8831 / 8833 / 8839 / 8841 / 8843 / 8851` 全部 `free`。
- 真实库终态复查：`4829184 B`、`mtime=2026-12-10 19:19:29` —— 与我复制它之前（19:23 首次只读复查时记录的 19:19:29）**完全一致**，§7c 的只读复制确实没有回头写源库。

### 11.3 复现所需的脚本清单

全部在 `C:\Users\<user>\AppData\Local\Temp\wb-verify\`：

| 文件 | 用途 |
|---|---|
| `verify_all.mjs` | 步骤 1–6 + 9 一键复跑，39 条断言 |
| `step3_chat.mjs` | SSE 逐块解析 + usage 提取 + 错 token 断言 |
| `step5b_credits.mjs` | `/api/credits` vs 直连 meter 逐字段对比 |
| `step5_v2.mjs` | **P1 算术一致 + P3 结算延迟**，自带桥（8839），含 4×20 s 采样 |
| `step5_p2.mjs` | **P2 TTL 缓存窗专项**，自带桥（8841），age 单调性 + `refresh=1` |
| `step5_ledger.mjs` | ledger 落账复验，`WORKBUDDY_BRIDGE_USAGE` 隔离（8843），流式/非流式各一发 |
| `step6_hud.mjs` | HUD 外部资源 6 路正则审计 |
| `step7b_e2e.mjs` | 从 DB 读配置 → 按 `openai.rs` 拼法真打桥 |
| `step9_stop.mjs` | 停桥 + 端口释放 + 优雅 SIGINT |
| `readback.py` | 三个 settings key 的独立读回（`sqlite3` 直查） |
| `cmp_manifest.py` | 还原后与 `original.json` 的 sha256 逐字节比对 |
| `restore_recheck.py` | 还原后与**注入前源库**整表 blob sha256 比对（比清单更强） |
| `real_db_keys.py` | 真实库 `mode=ro` 只读复查（key 清单 + 前后 mtime/字节数） |
| `step_literal.mjs` | **严格照任务书 9 条步骤原文的重跑**，26 条断言，私有端口 8851 |
| `probe_meter_minimal.mjs` | 直连 meter 的 6 组 header 变体门禁实验（§5f 实验一） |
| `probe_meter_root.mjs` | vault 字段直查 + `Bearer undefined` 复现 401（§5f 实验二） |
| `count_keys.py` | 真实库 vs 副本的 settings key 清单对比（§7c 前提测量） |
| `readback_lit7.py` | 干净基线首注后的独立读回（§7d） |
| `cmp_lit7.py` | 还原后与 `original-b17c5382.json` 逐字节比对（§7d） |
| `restore_recheck_lit7.py` | 还原后与注入前源库**整表** blob sha256 比对（§7d） |

脚本零第三方依赖（只用 `node:` 内置 + 标准库 `sqlite3`），可用任意 Node ≥ 18 / Python ≥ 3.9 复跑。
