# 使用说明与排错

## 三步跑起来

```powershell
# 1. 起桥（后台，无窗口）
wscript.exe D:\apps\wb-coursepilot\scripts\start-bridge-silent.vbs

# 2. 注入到 CoursePilot（先完全退出 course-ai，含托盘图标）
D:\apps\wb-coursepilot\scripts\install-to-coursepilot.cmd

# 3. 打开积分面板
D:\apps\wb-coursepilot\scripts\open-dashboard.cmd
```

第 1 步要的是 `.vbs`，不是 `.cmd`：`.vbs` 用 `WScript.Shell.Run` 把宿主进程脱离出去，脚本返回后桥继续活着；`start-bridge-silent.cmd` 是它的前台宿主，由 `.cmd` 自己直接调用时，桥会跟着调用方的 shell 一起死（详见 §6「启动成功但连不上」）。

第二条会先 `curl /healthz` 探桥，再打印「将要写入」的完整计划，最后写库。写完重开 course-ai，模型下拉里会多出：

```
WorkBuddy 积分     ← 新增，指向 127.0.0.1:8797
DeepSeek           ← 原有，指向 api.deepseek.com
```

选中「WorkBuddy 积分」即可。九个任务槽（笔记、章节、摘要、测验、导图、RAG、纠错、提炼、助手）默认全走它。

### 前提

- CoursePilot 装在 `D:\apps\course-ai`（桌面 `course-ai` 图标指向它）
- WorkBuddy / CodeBuddy 账号在桥面板里扫码登录，凭据存在项目自有库 `%USERPROFILE%\.workbuddy-bridge\vault\cn\*.json`（初次启动会从旧的 `.dsh\workbuddy-vault` 自动迁移一次）
- 所有脚本默认用项目自带的运行时 `runtime\node\node.exe`（v24.21.0），
  由 `scripts\_paths.cmd` 统一解析，找不到才回落 `where node`；要用别的运行时设 `WB_NODE` 覆盖

### 脚本清单与实测状态

| 脚本 | 作用 | 实测 |
| --- | --- | --- |
| `_paths.cmd` | 公共路径解析（被 call，不单独跑） | ✅ 解析出 `WB_ROOT`/`WB_NODE`/`WB_PORT`/`WB_STATE`，默认用项目自带 `runtime\node\node.exe`，找不到才回落 `where node` |
| `start-bridge.cmd` | 前台起桥（看得到日志） | ✅ 冷启动 → 8797 Listen，`/healthz` 200；PID 文件写入监听进程号，`stop-bridge.cmd` 可据此精确清理 |
| `start-bridge-silent.cmd` | 后台起桥，输出追加到 `bridge.log` | ✅ 冷启动成功；端口已占时打印「端口 8797 已在监听，跳过启动」并 exit 0（幂等，不起第二个） |
| `start-bridge-silent.vbs` | 无窗口调上一条（自启项用它） | ✅ 两条分支都验过，无控制台窗口 |
| `stop-bridge.cmd` | 停桥 | ✅ 先读 `bridge.pid` 按 PID 杀（打印来源），缺失/过期时退回 `netstat` 按端口找；确认「端口 8797 已释放」并删掉 PID 文件；无监听时打印「未发现运行中的实例」并 exit 0 |
| `install-to-coursepilot.cmd` | 写入 CoursePilot 配置 | ✅ 应用在跑时 exit 2 拦截；桥不可达 exit 1；`--force` 两类拦截都放过；`--json` 输出 `tokenSource`/`writeKey`/`touchedKeys` |
| `uninstall-from-coursepilot.cmd` | 按清单还原 | ✅ 副本库 install → uninstall 回到安装前（profiles 只剩原 DeepSeek、`llm_key_workbuddy` 消失、24 行）；应用在跑时同样 exit 2，`--force` 可过 |
| `enable-autostart.cmd` | 写 `HKCU\...\Run\WorkBuddyBridge` | ✅ 注册表值 = `wscript.exe "…\scripts\start-bridge-silent.vbs"` |
| `disable-autostart.cmd` | 删自启项 | ✅ 删除后 `Get-ItemProperty` 返回空 |
| `open-dashboard.cmd` | 打开积分面板 | ✅ exit 0，`start` 拉起 `http://127.0.0.1:8797/` |

桥给前端暴露的路由（`bridge.log` 的 `listening` 事件原文）：

```
GET /healthz  HEAD /healthz  GET /health  GET /v1/models  GET /models
POST /v1/chat/completions  POST /chat/completions  POST /v1/messages  POST /messages
GET /  GET /v1/credits  GET /api/credits  GET /v1/checkin  POST /v1/checkin
GET /api/checkin  POST /api/checkin  GET /api/usage  GET /api/coursepilot-usage
GET /api/credits/status
```

## 已知限制

这几条是会让人误判成 bug 的地方，先看这里。

### 1. 上游只支持流式，非流式是桥伪造的

CoursePilot 是 Rust 后端直连 HTTP，它发 `stream:true`，正常。

但桥对 `stream:false` 返回 200 的 `chat.completion`，那**是桥自己把上游 SSE 逐块聚合成一只完整响应的结果**，不代表上游支持非流式。绕过桥直连上游发 `stream:false` 会拿到：

```
HTTP 400
{"code":11101,"message":"Non-stream chat request is currently not supported"}
```

所以：调不通非流式时先怀疑上游契约，不要先怀疑桥。实测经桥 `stream:false` 返回 `object=chat.completion`、`usage` 完整回填，是因为聚合器吃满整条 SSE 再收尾。

### 2. 积分与 token 不是线性关系

同一段系统提示词连发两次（`deepseek-v4-pro`，prompt 1961 tokens）：

| 次 | prompt | 缓存命中 | 计费 credit |
| --- | --- | --- | --- |
| 第一次 | 1961 | 0 | **0.31** |
| 第二次 | 1961 | 1920 | **0.02** |

**15.5 倍差**，token 一个都没少。命中缓存的部分按极低价计费，所以「省 token」和「省积分」不是一回事——把稳定不变的规范/教材原文放在 prompt 前部让它命中缓存，比压缩字数收益大得多。

反过来，小请求上游返 `credit: 0` 属正常，别当成没记账：上游有最小计量单位，几十个 token 的调用会被算成 0。真正准的账在 `%USERPROFILE%\.workbuddy-bridge\usage.jsonl`（一行一次调用，含 `credits_est`/`cached_tokens`）。

### 3. `.state/` 不能删

`installer\.state\` 里是按库隔离的原值清单（`original-<库 hash>.json`）和每次运行的留档（`runs\<stamp>.json`），**是 `uninstall.mjs` 精确还原的唯一依据**。

删了之后 `uninstall-from-coursepilot.cmd` 找不到清单，只能靠 `--backup-file` 整库还原（回退到某个 `.wb-backup-*` 时点，中途的其它设置改动一起丢）。

### 4. `stop-bridge.cmd` 优先按 PID 文件杀，找不到才退回 netstat

`scripts\run-bridge.mjs` 是启动器外层，它在 `import` 桥本体之前就把自己的 PID 写进 `%USERPROFILE%\.workbuddy-bridge\bridge.pid`，退出时（`exit` / `SIGINT` / `SIGTERM`）删掉。`stop-bridge.cmd` 先读这个文件，命中就按 PID 杀，并打印来源：

```
[WorkBuddy 桥] 正在停止端口 8797 上的实例…
  [ok] 已结束 PID 34644 (来自 C:\Users\<user>\.workbuddy-bridge\bridge.pid)
[完成] 端口 8797 已释放。
```

PID 文件缺失或已过期（进程号对不上活进程）时退回 `netstat` 按端口找占用者。写 PID 的时机在 `import` 之前，所以即使桥本体加载失败，`stop` 也照样能收拾干净。

副作用：桥实例如果在端口竞争里没抢到监听，它会活着但不占端口，`stop-bridge.cmd` 按端口杀不到它。遇到莫名多出 `node ... src/index.mjs` 进程，手工结束：

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'run-bridge\.mjs|index\.mjs' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

### 5. 手工备份真库不能直接复制文件

`courseai.db` 开着 WAL。WAL 里还压着没回写的页时，**主文件里根本没有那些数据**——极端情况下连表结构都还没落到主文件。

复现（历史脚本 `_waltest.py` 已归档到 `D:\DSH\ws\_probe\dbop\py-archive-20261214\`，造一个 25 行的 WAL 库，12 行已 checkpoint、13 行只在 `-wal` 里）：

```
主文件大小 = 4096
-wal 大小  = 28872
Copy-Item 主文件副本 settings 行数 = ERR no such table: settings
backup API 副本        settings 行数 = 25
```

也就是说 `Copy-Item` 复制出来的「备份」连 `settings` 表都查不到，`sqlite3` 的 backup API 拿到完整 25 行。

当前真库 `-wal` 是 0 字节（course-ai 退出时会 checkpoint），所以此刻复制碰巧是完整的——但只要 course-ai 开着，就不能赌。

注入器自己用的是 sqlite 的 backup API（`installer\db_op.mjs` 的 `make_backup`，`node:sqlite` 的 `backup(src, dst)`），WAL 安全，不用管这条。手工备份两种做法：

```powershell
# A. 用 backup API（项目自带 node 即可，不需要 python）
& "D:\apps\wb-coursepilot\runtime\node\node.exe" -e "const{backup,DatabaseSync}=require('node:sqlite');const s=new DatabaseSync(process.env.APPDATA+'/dev.courseai.app/courseai.db',{readOnly:true});backup(s,'D:/backup/courseai.db').then(()=>{s.close();console.log('done')})"

# B. 先完全退出 course-ai，再复制（连 -wal / -shm 一起，或等它 checkpoint）
```

## 1. 安装选项

```
scripts\install-to-coursepilot.cmd --dry-run          只算计划，不写库、不建备份
scripts\install-to-coursepilot.cmd --force            跳过「应用在跑 / 库被占用 / 桥不可达」拦截
scripts\install-to-coursepilot.cmd --model hy4std     换模型
scripts\install-to-coursepilot.cmd --routing assistant  只让「助手」槽走积分
```

退出码：

| 码 | 含义 | 实测触发方式 |
| --- | --- | --- |
| 0 | 成功 | 正常注入；或 `--force` 跳过拦截后注入 |
| 1 | 失败 | 桥不可达且未加 `--force`：`[提示] 桥未响应，先启动它: start-bridge.cmd` |
| 2 | 前置条件拦截 | course-ai 在跑：`× CoursePilot 正在运行：course-ai.exe(10332)` |
| 3 | 等待 `--yes` 确认 | 只有直接调 `node install.mjs` 才触发；`.cmd` 里写死了 `--yes`，走脚本永远拿不到 3 |
| 64 | 参数错误 | `--token` 后直接跟 `--routing`：`参数错误 --token 缺少取值` |

`--force` 实测能同时放过两道拦截：course-ai 在跑（不放过会 exit 2）和桥不可达（不放过会 exit 1）。加 `--force` 后桥不在也照写，只打印 `[跳过] 已指定 --force / --skip-bridge-check`。它是给「你确认库不在热写状态 / 稍后自己起桥」用的，别当日常路径。

`--routing` 可选 `all`（默认） / `assistant` / `none`。

模型（`/v1/models` 实测，倍率 = 每 token 扣的 credit 系数）：

| 模型 | 倍率 | 备注 |
| --- | --- | --- |
| `deepseek-v4.1-flash` | 0.11 | 最便宜，但软限流命中率高（见 §6「报 429」） |
| `deepseek-v4-flash` | 0.17 | **默认** |
| `deepseek-v4-pro` | 0.51 | |
| `hy4std` | 0.29 | 旗舰 |
| `hy4flash` | 0.03 | 便宜 |
| `hy4flash-free` | 0 | 免费 |
| `glm-5.3-flash` / `minimax-m3.1-flash` / `space-bunny` | 0.08 | |
| `auto` | — | 上游自选 |

完整 23 个见 <http://127.0.0.1:8797/v1/models>。

`base_url` **不带 `/v1`**：`openai.rs` 自己拼 `{base_url}/chat/completions`。桥两种路径都兜底，但配置要按 Rust 侧拼法来。

## 2. `llm_key_<id>` 三态

桥的回环鉴权是「不带 Authorization → 放行；带了但值不对 → 401」，所以写不写这个 key 都能用。

| `--token` | 写入值 | `tokenSource` | settings 总行数 |
| --- | --- | --- | --- |
| `auto`（默认） | `~/.workbuddy-bridge/config.json` 的 `localToken`（43 字符） | `bridge-config:<path>` | 24 → **25** |
| `--token=`（等号空值） | 同上，走 `auto` 分支 | `bridge-config:<path>` | 24 → **25** |
| `none` / `anonymous` / `empty` | **不写该 key** | `anonymous-loopback` | **24**（不变） |
| 任意其它值 | 原样（实测 18 字符 → `len=18`） | `explicit` | 24 → **25** |

四种都在同一份「注入前状态」副本上跑过（历史脚本 `_dbdump.py pristine` 造基线：24 行、`profiles=['q89ft1hb']`、只有 `llm_key_q89ft1hb` 且为空串，已归档到 `D:\DSH\ws\_probe\dbop\py-archive-20261214\`），跑完用同样已归档的 `_keycount.py` 复核：

```
===== A. pristine 基线 =====     llm_key_* 行数 = 1  profiles = ['q89ft1hb']                       总 keys = 24
===== B. --token none =====      llm_key_* 行数 = 1  profiles = ['q89ft1hb','workbuddy']           总 keys = 24
===== C. --token= =====          llm_key_* 行数 = 2  llm_key_workbuddy len=43                       总 keys = 25
===== D. 默认（auto）= =====     llm_key_* 行数 = 2  llm_key_workbuddy len=43                       总 keys = 25
===== E. --token sk-... =====    llm_key_* 行数 = 2  llm_key_workbuddy len=18                       总 keys = 25
```

**`--token=`（等号空值）不等于「写空串」**：空值走 `auto` 分支，结果是读到 `localToken` 照写，`touchedKeys` 仍是 3 个。想要「不写 key」就用关键字 `none`。

也别写 `--token ""`：空参数被 shell 吞掉，解析器看到 `--token` 后面直接是下一个 flag，报 `参数错误 --token 缺少取值`（exit 64，实测）。

写真实 `localToken` 的代价是桥换机/重置后要重跑一次；不写 key 则完全免疫，但要求桥侧允许匿名回环（默认允许）。

## 3. 看积分和用量

```
scripts\open-dashboard.cmd
```

面板显示：Buddy加油站签到（今日可得 / 连签 / 本周格子）、剩余积分 / 总额 / 已用、本周期结束时间、逐套餐明细、按天用量曲线、最近请求明细。

命令行等价物：

```
curl http://127.0.0.1:8797/v1/credits            实时额度（60 秒缓存）
curl http://127.0.0.1:8797/api/usage             本桥按天聚合
curl http://127.0.0.1:8797/api/coursepilot-usage 直读 courseai.db 的 llm_usage 表
curl http://127.0.0.1:8797/api/checkin           签到状态（只读）
curl -X POST http://127.0.0.1:8797/api/checkin   领取今日积分
curl http://127.0.0.1:8797/healthz               桥与凭据状态
```

## 4. 开机自启

```
scripts\enable-autostart.cmd   写 HKCU\Software\Microsoft\Windows\CurrentVersion\Run\WorkBuddyBridge
scripts\disable-autostart.cmd  删掉
```

自启项调用 `wscript.exe start-bridge-silent.vbs`，无窗口。

> **别用 `cmd /c start-bridge-silent.cmd` 从别的进程里起桥。** 那样拉起的 node 会跟着调用方的 shell 一起被拆掉——脚本会打印 `listening`、`/healthz` 也能通几秒，然后端口直接消失，`bridge.pid` 甚至来不及写。想要后台常驻就用 `.vbs`（它自己 `CreateObject("WScript.Shell").Run ..., 0, False` 脱离父进程），或者在终端里直接跑 `start-bridge.cmd` 前台看着。


## 5. 切回 DeepSeek

- **临时**：course-ai 模型下拉里直接选回 `DeepSeek`（原 profile `q89ft1hb` 一直留在数组里）
- **彻底**：`scripts\uninstall-from-coursepilot.cmd` —— 把 `llm_profiles` / `llm_task_routing` / `llm_key_workbuddy` 还原成安装前的原文

## 6. 常见问题

### 模型列表里没有「WorkBuddy 积分」

1. 桥没起：`curl http://127.0.0.1:8797/healthz` 无响应 → 跑 `start-bridge-silent.vbs`
2. 装到别的库去了：确认 `install-to-coursepilot.cmd` 输出里的「数据库」是 `%APPDATA%\dev.courseai.app\courseai.db`
3. course-ai 没重启：配置只在启动时读，必须完全退出再开（含托盘）

### 报 401 / unauthorized

先分清是**本地 token 不匹配**还是**上游凭据失效**，两者都表现为 401 但修法不同。看响应体里的 `code`：

- `invalid_local_token` —— 桥自身拒绝。`settings.llm_key_workbuddy` 和 `%USERPROFILE%\.workbuddy-bridge\config.json` 里的 `localToken` 不一致。最省事的修法是让库里不写这个 key，走回环匿名：

  ```
  scripts\install-to-coursepilot.cmd --token none
  ```

  注意是空格 + 关键字 `none`，不是 `--token=`（空值会退回自动写入）。

- `upstream_401` / `workbuddy_credential_invalid` —— 桥放行了，是 WorkBuddy 上游拒了你的账号凭据。通常是 WorkBuddy 账号换了、退出登录，或者 token 被后台吊销。

  打开桥面板（`scripts\open-dashboard.cmd`），顶部「账号」卡片会显示当前登录状态。点「重新登录 / 换账号」，用 WorkBuddy App 扫二维码完成登录，桥会把新凭据写进 `%USERPROFILE%\.workbuddy-bridge\vault\cn\` 并立刻切换，无需重启。回到 course-ai 点「重试」即可。

  如果遇到 402（预算拦截）或凭据刷新失败，再手动重启一次：

  ```
  scripts\stop-bridge.cmd
  scripts\start-bridge-watchdog.vbs
  ```

### 报 402 / 预算拦截

桥内置预算保护（默认关闭，`config.json` 里 `budget.enabled=false`）。若开了，剩余积分低于 `minRemain` 时会拒绝请求。改 `config.json` 的 `budget` 段，或设回 `enabled:false`。

### 积分数字不动

`/v1/credits` 有 60 秒缓存（`cache.creditsTtlMs`）；上游额度接口本身也有结算延迟。看 `cacheAgeMs` 判断是不是刚拉过。真正的消耗记录在 `usage.jsonl`。

### CoursePilot 报网络错误 / 一直转圈

1. `curl http://127.0.0.1:8797/healthz` 看 `ok` 和 `credential.present`
2. `credential.present: false` → vault 里没凭据或已过期，重新登录 WorkBuddy
3. 桥日志在 `%USERPROFILE%\.workbuddy-bridge\bridge.log`（静默启动时）
4. 单请求超时看 `config.json` 的 `upstream.timeoutMs`（默认 300000 = 5 分钟）

### 自己写脚本直连上游额度接口报 401

如果你不经过桥、直接拿 vault 里的 token 去请求 `https://www.codebuddy.cn/v2/billing/meter/get-user-resource`，401 有九成不是 header 的问题，而是**把 vault 的字段路径读错了**：

| 要的东西 | 正确路径 | 读错的后果 |
|---|---|---|
| accessToken | `auth.accessToken`（1566 字符） | 读顶层 `v.accessToken` 得 `undefined`，拼出字面量 `Bearer undefined` |
| uid | `account.uid` | header 里带上 `undefined` |
| domain | `auth.domain` | 同上 |

`Bearer undefined` 会被 APISIX 直接打回 **HTML** 401（`content-type: text/html; charset=utf-8`，约 251 字节），于是 `await resp.json()` 抛 `Unexpected token '<'` —— 报错信息完全指向错误的排查方向。

实测 6 组 header 变体：**只要 `Authorization` 正确就 200**，`Origin` / `Referer` / `User-Agent` / `X-Domain` / `X-User-Id` 一个都不是门槛。桥本身没这个问题（`bridge/src/credits/meter.mjs:135` 解构、`:175` 守卫）。

### 请求一直挂着不返回

桥有两道时间闸，都在 `config.json` 里可调：

| 配置 | 默认 | 管什么 |
|---|---|---|
| `upstream.connectTimeoutMs` | 20000 | 等上游响应头 |
| `upstream.timeoutMs` | 300000 | 整个请求的墙钟上限（含流式传输） |
| `limits.bodyTimeoutMs` | 30000 | 客户端把请求体发完的期限 |

`bodyTimeoutMs` 是并发闸门的配套：桥在**读完请求体之前**就已经占住了并发槽位（否则半截 body 的客户端能绕过 `maxInflight`），所以必须有个期限把这类连接收掉，否则槽位会被慢慢占满、后续请求全变 429。

### 提示启动成功，但 `/healthz` 连不上

桥被拉起来了但一转身就没了。看 `%USERPROFILE%\.workbuddy-bridge\bridge.log`：如果只有一行 `launcher_start` 加一行 `listening`，之后什么都没有，端口却空着，那就是**宿主进程被调用方带走了**。

原因：`start-bridge-silent.cmd` 是在**前台**跑 node 的（它必须如此，`start /b` 拉起的子进程会随 cmd 退出被拆掉）。所以从别的进程里 `cmd /c start-bridge-silent.cmd` 调用它，父 shell 一结束，整个进程树就没了。

正确起法：

| 场景 | 用什么 |
| --- | --- |
| 后台常驻（日常、自启） | `wscript.exe scripts\start-bridge-silent.vbs` |
| 想看实时日志 | 直接双击 `scripts\start-bridge.cmd`，留着那个窗口 |

`.vbs` 内部是 `WScript.Shell.Run(..., 0, False)`，`False` 表示不等它结束，所以 `.vbs` 立刻返回、桥继续活着。

### 数据库被占用

注入器写入前检查 course-ai 是否在跑，在跑就 exit 2 拒绝（除非 `--force`）。实测拦截输出：

```
× CoursePilot 正在运行：course-ai.exe(10332)
  请先完全退出（托盘图标也要退出），再重新运行本脚本。
```

`-wal` / `-shm` 存在时会提示库正以 WAL 打开，建议先退出应用。

### course-ai 升级后配置被覆盖

升级可能重写 settings 表，升级完重跑一次 `install-to-coursepilot.cmd` 即可——已有 `id=workbuddy` 则原地替换，不会重复追加。

### 模型下拉里选了「WorkBuddy 积分」，但积分不动、DeepSeek 余额在掉

`llm_task_routing` 被 course-ai 回写了。这个表是**任务槽 → profile id** 的映射，course-ai 在 UI 里改任何一处模型选择都会把它内存里的整份 routing 写回数据库。如果那次改动之前你已经在 app 里跑着，内存里还是注入前的旧值，写回就会把 8 个槽一起打回原样。

实测过的现场：注入后 9 槽全是 `workbuddy`，用户在 UI 里只把「提炼」切到 WorkBuddy，结果落库变成 `digest=workbuddy` + 其余 8 槽回 `q89ft1hb`，之后的 `notes` 调用走了真 DeepSeek（`llm_usage` 里 `cost_usd=0.0013536`）。

判定方法（只读）：

```powershell
& "D:\apps\wb-coursepilot\runtime\node\node.exe" -e "const{DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.env.APPDATA+'/dev.courseai.app/courseai.db',{readOnly:true});const v=Object.fromEntries(db.prepare('select key,value from settings').all().map(r=>[r.key,r.value]))['llm_task_routing'];console.log(JSON.stringify(JSON.parse(v)))"
```

九个槽全是 `workbuddy` 才算正常。修复：完全退出 course-ai（含托盘），重跑 `install-to-coursepilot.cmd`。**要在 app 完全退出之后再注入**，否则下一个 UI 改动还会覆盖。

### 报 429 / soft_rate，某几个模型整天不可用

上游对账号有**按模型的软限流**，撞上后返回：

```
HTTP 429
{"code":6004,"type":"soft_rate","message":"您的使用量已超出频率限制，将在 2026-12-11 18:13:14 UTC+8 重置，您也可以切换其他模型继续使用。"}
```

这是**按模型**算的，同一时刻别的模型照样能跑。2026-12-10 实测同一账号七个模型的真实状态：

| 模型 | 状态 |
| --- | --- |
| `deepseek-v4.1-flash` | **429**，待次日 18:13 重置 |
| `deepseek-v4-flash` | 200（1.2s） |
| `deepseek-v4-pro` | 200（2.1s），credit 0.02 |
| `hy4std` | 200（9.1s） |
| `hy4flash` / `hy4flash-free` | 200（1.7s），credit 0 |

所以注入的默认模型是 `deepseek-v4-flash`（倍率 0.17），不是更便宜的 `deepseek-v4.1-flash`（0.11）——便宜的那个一封就是整天。要换：

```powershell
scripts\install-to-coursepilot.cmd --model hy4flash-free   # 免费档
scripts\install-to-coursepilot.cmd --model deepseek-v4-pro # 最强
```

`--model` 只在 app 完全退出时能写进去；急的话也可以直接改 profile，`llm_profiles` 里 `id=workbuddy` 那条的 `model` 字段。

### 想换端口

`WB_PORT` 是脚本侧的单一开关。`start-bridge.cmd` / `start-bridge-silent.cmd` 在拉起桥之前会把它转成桥认的 `WORKBUDDY_BRIDGE_PORT`（`bridge/src/config.mjs:113-114` 是桥唯一的端口覆盖入口），所以一个变量同时管住「桥听哪个端口」和「脚本探哪个端口」。

```powershell
$env:WB_PORT = 8899
scripts\start-bridge-silent.cmd           # 桥听 8899（已实测）
scripts\install-to-coursepilot.cmd --port 8899   # base_url 写 http://127.0.0.1:8899
scripts\stop-bridge.cmd                   # 同样按 8899 找占用者
```

> 早期版本这里有个坑：脚本只做了 `netstat` 探活却没把 `WB_PORT` 传给桥进程，结果设了 `WB_PORT=8899` 后桥照旧听 8797、8899 无人监听。已在 `start-bridge.cmd` / `start-bridge-silent.cmd` 里补上 `set "WORKBUDDY_BRIDGE_PORT=%WB_PORT%"`（仅在未显式设置时），实测设 `WB_PORT=8899` 后只 8899 监听、8797 无人听、`8899/healthz` 200。

桥的配置优先级：`WORKBUDDY_BRIDGE_PORT` 环境变量 > `%USERPROFILE%\.workbuddy-bridge\config.json` 的 `port` > 默认 8797。用环境变量时 `config.json` 不必改；重启电脑后环境变量丢失的话要写回 `config.json`，或者干脆改 `config.json` 一处更稳。

## 7. 卸载全套

```
scripts\uninstall-from-coursepilot.cmd   还原数据库
scripts\stop-bridge.cmd                  停桥
scripts\disable-autostart.cmd            关自启
```

数据库备份 `<db>.wb-backup-*` 和 `%USERPROFILE%\.workbuddy-bridge\` 可手动删，不影响 course-ai。`installer\.state\` 建议留着——将来要再装一次还能精确还原。

## 8. 安全边界

- 桥只 `listen 127.0.0.1`，局域网和公网够不到
- 非回环来源必须带 `localToken`（43 位随机串），否则 401
- 上游 accessToken 只在内存和 vault 里，日志与上游错误响应里替换成 `<redacted>`（Bearer / JWT / `access_token=` / `api_key=` / `authorization:` / `cookie:` / `x-api-key:` 等形状一律命中，含 `Basic <base64>` 这种带 scheme 的写法）
- 日志单字段超过 1024 字符、单行超过 8192 字符会被截断并标注 `…[+N]`，避免一次上游报错把日志刷成几 MB
- **跨源请求（带外部 `Origin`）即使来自回环也强制校验 token**：实测 `Origin: https://evil.example` 打 `/v1/models` 直接 401（`local_auth_rejected / loopback-foreign-origin`）。CORS 只对本地 Origin 回显 `Access-Control-Allow-Origin`，外部 Origin 响应里一个 `Access-Control-*` 头都不带（`bridge/src/auth.mjs:78-89`）
- `/healthz` 是唯一免鉴权路径（给守护进程探活）；只在回环访问时返回账号与 vault 路径，非回环或 `host` 绑到 `0.0.0.0` 时自动隐去
- 注入器只写 `settings` 表的三行文本，不建表、不改 schema、不动业务数据；任何写入前整库备份（sqlite3 backup API，WAL 安全）
