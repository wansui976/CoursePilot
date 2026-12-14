# course-ai 暗色模式移植 — 团队共享侦察笔记

所有成员开工前先读本文件。这里记录**已经验证过的事实**，不要重做。
工作根目录：`D:\DSH\ws\course-ai-dark`

---

## 1. 任务目标

用户原话（m00001）：
> `C:\Users\MECHREVO\Desktop\BiliFocus-v2.2.18.zip` 这个是装在 edge 上的插件，我希望你解析里面的暗色模式，并把这个功能装到 `C:\Users\MECHREVO\Desktop\course-ai.lnk` 这个软件上

拆解：
1. 解析 BiliFocus 扩展的暗色模式实现（已完成）；
2. 把这套暗色模式落到 course-ai 这个桌面软件上（待做）。

---

## 2. 插件侧（已完成解析）

源码已解压到：`D:\DSH\ws\bilifocus-src`

暗色模式 **只有两个文件** 相关，与 B 站页面解耦度高，可移植性好：

### `dark-filter.js`（5299B，98 行）— 核心滤镜引擎

纯字符串生成，**不依赖任何 chrome API**，直接可复制：

- 滤镜 id：`bf-paper-dark-v4`
- 亮度权重：`const luma = [0.2126, 0.7152, 0.0722];`
- 用 JS 生成 SVG `<filter>` 的 `tableValues` 采样表（33 点），`smoothstep(value, low, high)` 做软过渡抗闪烁
- 关键参数：
  - `chromaRetention = 0.76`（保色度）
  - `luminanceSlope = -0.78`（亮度斜率，负号=反相）
  - `inkColor = [0.89, 0.91, 0.935]`（石板色墨迹）
  - `tonoMatrix` 逐通道构造「反相亮度 + 保持色度」矩阵
- 识别管道：
  - `feColorMatrix` 取 luma → `alphaRamp("luma","highlight", v => smoothstep(v, .83, .96))`
  - 通道差取 chroma → `alphaRamp("chroma","neutral", v => 1 - smoothstep(v, .045, .17))`
  - 两者 `operator="in"` 得 `paperPixels`
- `neighborhood(input, name, radius, lower, upper)`：`feGaussianBlur stdDeviation` + 未预乘 RGB 归一化算邻域密度
  - 宽笔画/抗锯齿边缘：`.034 .060` → (0.40, 0.51)
  - 照片保护：`.014 .025` → (0.50, 0.68)
- 中间调与彩色内容保护：
  - `midtones` = `smoothstep(v,.10,.25) * (1 - smoothstep(v,.76,.90))`
  - `color` = `smoothstep(v,.075,.22)`
  - 合成 `protectedPhoto`
- 最终：`dark ∩ change` 与 `SourceGraphic ∩ !change` 相加（`k2=1 k3=1`）
- 导出：`global.BiliFocusDarkFilter = Object.freeze({ id, svg });`

### `video-dark.js`（4812B，139 行）— 注入调度层

依赖 `BiliFocusDarkFilter` / `BiliFocus.cleanPreferences` / `chrome.storage`：

- `surfaceSelector = "video, bwp-video"`
- `entries` Map 记录每个元素的原 `filter` 值与优先级，用于干净还原
- `hasAppliedFilter()` 检测 style 是否被外部覆盖，被覆盖则重挂
- `applyFilter`：`effect = mode === "invert" ? "invert(1)" : url("#${filter.id}")`，保留原 computed filter 前缀，`setProperty("filter", ..., "important")`
- `mountFilter()`：`DOMParser().parseFromString(filter.svg, "image/svg+xml")` 插入 `<html>` 末尾
- MutationObserver(childList/subtree) + style observer + `requestAnimationFrame` 节流
- `status()` → `{ok, enabled, mode, videos, engine: "invert" | "paper-v4"}`
- 订阅 `chrome.storage.onChanged` 的 `preferences`

### 无关文件（别浪费时间）

- `focus-theme.js` 只是强调色/背景 CSS 变量（`--focus-accent` 等），仅赞助用户生效，**不是暗色模式**
- `content.css` 是 B 站屏蔽/去弹幕/去推荐，与暗色无关
- `shared.js:96-97` 默认偏好 `videoDark:false, videoDarkMode:"auto"`；`:136-137` 校验
- 其它文件的 `@media (prefers-color-scheme: dark)` 只是零星样式

---

## 3. 目标侧 course-ai（关键结论）

> **本文件的定位**：最初一轮侦察笔记。t1 已把它系统化并纠正了若干推断（尤其是 §3.5「必须写 `<html>`」、§3.4「资产 172 个」）。
> **权威版本是 [`docs/01-mechanism.md`](docs/01-mechanism.md) + [`docs/assets-index.tsv`](docs/assets-index.tsv)（213 行）**，冲突时一律以那两份为准。
> 本文件保留下来是因为它记录了**踩过的坑和失败路径**，那部分仍有效。


### 3.1 基本形态

- 快捷方式 `C:\Users\MECHREVO\Desktop\course-ai.lnk` → `TargetPath = D:\apps\course-ai\course-ai.exe`，`WorkingDirectory = D:\apps\course-ai`
- exe：PE64，80599552 字节（76.9MB），Unsigned
- VersionInfo：`FileVersion 0.5.0` / `ProductName course-ai` / `CompanyName courseai`
- **框架 = Tauri**（窗口类名 `Tauri Window`、`Tao Thread Event Target`；字符串 `tauri`×210、`__TAURI`×57、`data-tauri`×4）。**不是 Electron、不是 Wails**
- 运行时 PID 12292，监听 `127.0.0.1:63863`（该端口是应用后端，`GET /` 回 403，`/index.html` `/assets/*` `/api/*` 全 404，**不要再去猜路径**）
- WebView2 用户数据：`C:\Users\MECHREVO\AppData\Local\dev.courseai.app\EBWebView`（Edge WebView2 158.0.4370.61）
- 应用数据：`C:\Users\MECHREVO\AppData\Roaming\dev.courseai.app`（courseai.db、backups、downloads；downloads 里有 bilibili 视频 → 它是网课播放器）
- 安装目录还有 ffmpeg.exe、yt-dlp-dist、ggml/llama/sherpa-onnx/tesseract（本地转写+OCR+LLM）

### 3.2 前端资源内嵌在 exe 里（brotli 压缩）

PE 节表：

| 节 | VA | VSize | RawOffset | RawSize |
|---|---|---|---|---|
| .text | 0x1000 | 0x033F9A30 | 0x400 | 0x033F9C00 |
| .rdata | 0x033FB000 | 0x015E9968 | 0x33FA000 | 0x015E9A00 |
| .data | 0x049E5000 | 0x00013380 | 0x049E3A00 | 0xCE00 |
| .pdata | 0x049F9000 | 0x002CF394 | 0x049F0800 | 0x2CF400 |
| .rsrc | 0x04CC9000 | 0x2A10 | 0x04CBFC00 | 0x2C00 |
| .reloc | 0x04CCC000 | 0x1B1B0 | 0x04CC2800 | 0x1B200 |

ImageBase = 0x140000000。资源全在 `.rdata`。

**布局规律（已实证）**：`.rdata` 里先是纯 ASCII 的 `assets/xxx-hash.js` 路径字符串，**紧跟其后就是该文件的 brotli 压缩字节流**。

→ 因此：`brotli 流偏移 = 路径字符串在 exe 中的偏移 + 路径字符串长度`

### 3.3 已验证可用的解压工具

`D:\DSH\ws\course-ai-dark\_probe\br.exe`（自己用 csc 编译的 P/Invoke 壳）

```
br.exe <exe路径> <offset> <容量上限字节> <输出文件>
```

- 依赖 `libbrotlidec.dll` + `libbrotlicommon.dll`（已拷到 `_probe`，版本 0x1002000）
- 成功时打印 `result=1 out=<解压长度> consumed=<压缩长度>`
- 源码在 `_probe\br.cs`，需要时用
  `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /out:br.exe br.cs` 重编译

**注意**：目录里**只有 brotli 解码库，没有编码库**（全盘没有 `libbrotlienc*`）。要回写压缩流得另想办法，见 §5。

### 3.4 已解出的关键资产（在 `_probe\out\`）

| 文件 | 长度 | 说明 |
|---|---|---|
| `index.css` | 247130 | 全站样式，含亮/暗两套 CSS 变量 |
| `index.js` | 1415236 | 主 bundle，含主题 store |
| `settings.js` | 135530 | SettingsPanel，含主题选项数组 |

其他资产路径共 **172 个**，清单见任务 t1 产出（`docs/assets-index.tsv`）。

代表性路径与偏移（供复查）：

```
54693398  assets/SlidesPanel-V-nmHGG8.js
54896444  assets/ClipsPanel-Ctrz1Yrz.js
54944963  assets/QuizPanel-DWXMiXnw.js
55018619  assets/ReviewSession-YoJ8Wk-K.js
55587796  assets/SettingsPanel-CULAgLPp.js
55638788  assets/Dashboard-B5IXzkGc.js
56553641  assets/MindmapPanel-CZQzb2dB.js
57105987  assets/TranscriptPanel-C-SQBQYF.js
57358056  assets/RagSearchPanel-D98z0Gvo.js
58040766  assets/index-CbvvjoAH.css      <- 偏移 58040791 起是 CSS 的 brotli 流
58142612  assets/index-BvgbwhWs.js      <- 偏移 58142636 起是 JS 的 brotli 流
58781374  assets/NotesPanel-Vk2j7KKR.js
58990045  assets/katex-Cp579UoJ.css
59330473  assets/ConceptsPanel-7k956VBV.js
59488427  assets/CommentsPanel-tXqqy59L.js
60728692  assets/MoreStudyPanel-B2EDNzX9.js
61036984  assets/AiViewPanel-BdDakX3C.js
```

### 3.5 主题系统（最重要）

**course-ai 自己就内建了完整暗色主题**，只是默认没开。

#### CSS 变量（`index.css` 偏移 87528 / 92200）

- `:root{color-scheme:light; --surface-app:#fbfbfa; --surface-rail:#f6f7f5; --surface-panel:#fff; --text-strong:#1b1f1d; --text-normal:#3f4642; ... }`
- `[data-theme=dark]{color-scheme:dark; --surface-app:#151a18; --surface-rail:#191f1c; --surface-panel:#1d2420; --surface-card:#1b221e; --border-subtle:#2f3833; --text-strong:#edf1ee; --text-normal:#c3cbc6; ... }`

完整变量集（暗色）已确认包含：surface 系列 10 个、border 系列 6 个、text 系列 4 个、accent 系列、marker、status（ok/warn/err/info）、tag（gray/red/orange/yellow/green/teal/blue/purple/pink 各 4 个）、scrollbar、grain/pencil/clip/window-frame、shadow 系列（暗色下改成 inset 高光 + 黑投影）。

→ **这意味着「界面暗色」不需要我们重画，只要切换 `data-theme` 属性即可。**

#### 主题状态机（`index.js`）

关键符号（压缩后的变量名，方便 grep）：

```js
GR = "course-ai-theme"          // localStorage key，值 ∈ {"light","dark","auto"}
lb = "course-ai-accent"         // 强调色 key
WR = "course-ai-custom-accent"  // 自定义强调色 key
ZC = "green"                    // 默认强调色
QR = [...accent 选项数组...]    // green/blue/purple/orange/red/custom
tV = {ink:"blue", slate:"blue", pine:"green", ochre:"orange", ...}

iV = { light:"#fbfbfa", dark:"#151a18" }   // 主题圆扩散动画的两个底色
cb = 600                                   // 扩散动画时长 ms

function uV(){ return window.matchMedia?.("(prefers-color-scheme: dark)").matches }
function Ph(e){ return e==="auto" ? (uV()?"dark":"light") : e }   // 解析实际主题
function Wy(){ if(typeof window>"u") return "light";
               const e = window.localStorage.getItem(GR);
               return (e==="dark"||e==="auto") ? e : "light" }    // 读偏好
function t_(){ ... 读 lb ... }                                    // 读强调色
function Vx(e){ return !!e && /^#[0-9a-fA-F]{6}$/.test(e) }       // 自定义色校验
```

主题 store（`index.js` 偏移约 837092）：

```js
const Ni = tn((e,t)=>({
  pref: Wy(),
  effective: Ph(Wy()),
  accent: t_(),
  customAccent: db(),
  setPref: n => { window.localStorage.setItem(GR, n);
                  const s = Ph(n);
                  s !== t().effective ? XR(()=>e({pref:n,effective:s}), s)
                                      : e({pref:n,effective:s}) },
  setAccent: n => { window.localStorage.setItem(lb, n); e({accent:n}) },
  setCustomAccent: n => { if(!Vx(n)) return; ... },
  ...
}))
```

写入 DOM：

```jsx
// .ca-app 容器（index.js 偏移约 1360856）
<div ref={fe} data-theme={w} data-bucket={je} data-device=... data-shell=... data-view=...>

// 同时外壳 effect 也写 <html>（index.js 偏移约 1357281）
y.useEffect(() => { document.documentElement.dataset.theme = w }, [w]);
```

> ⚠️ **本文件早前写的「挂在 `.ca-app` 上同样命中」是错的，已被 t1 实证推翻。**
> 正确结论（见 `docs/01-mechanism.md` §4.7）：**必须写 `<html>`**。理由三条：
> 1. `html,body,#root{background:var(--surface-app)}` 的变量在这三者**自己**身上解析，只有 `<html>` 带 `data-theme=dark` 才取到 `#151a18`；
> 2. 8 处 `createPortal(…, document.body)` 弹层是 `<body>` 直接子节点，**不是** `.ca-app` 后代，只认 `:root` 上的变量；
> 3. `color-scheme:dark` 写在 `[data-theme=dark]` 里，需落到 `<html>` 才能影响原生滚动条/表单控件。
>
> 应用自己就是两边都写（`documentElement.dataset.theme` + `.ca-app[data-theme]`），注入器照做。

主题切换动画：`oV(e,t,n)`（圆形扩散遮罩 + `dataset.theme = t` + `flushSync`）、`lV()`（`startViewTransition` + CSS 变量 `--theme-circle-x/y/r`）。我们注入时**不需要**动画，直接设 `dataset.theme` 即可。

#### 设置面板里的入口（`settings.js` 偏移 68444）

```js
En = [
  {key:"light", i18nKey:"settings.theme.light"},
  {key:"dark",  i18nKey:"settings.theme.dark"},
  {key:"auto",  i18nKey:"settings.theme.auto"}
];
```

即：**设置 → 外观 → 主题** 里本来就有「浅色 / 深色 / 跟随系统」三个选项。用户可能根本不知道有这个开关。这一点要在最终交付说明里写清楚（如果用户只是想要暗色，直接引导他用这个开关是最省事的方案；我们的注入器则是让它默认且更强地生效，并额外解决视频/白底课件不变暗的问题）。

### 3.6 视频与课件（真正需要移植插件能力的地方）

- 视频播放器：`index.js` 偏移 1296396 附近，`<video ref={g} crossOrigin=... aria-label="videoPlayer.player" data-theme-heavy="" ...>`。完整层级（t1 实证）：`div[data-video-player] > div[data-vt-stage] > div > video[data-theme-heavy]`；**迷你播放器的 video 没有 `data-theme-heavy`** ⇒ 选择器必须 `video, video[data-theme-heavy], .ca-mini-player video`
- 全 bundle 只有 **2 处** `l.jsx("video")`，其余 41 个 lazy chunk 无视频面 ⇒ 滤镜实现面很窄
- `data-theme-heavy` 的用途（`index.js` 偏移 832017 附近）：
  ```js
  function aV(){ for(const e of document.querySelectorAll("[data-theme-heavy]"))
                   if(typeof e.checkVisibility!="function" || e.checkVisibility()) return !0;
                 return !1 }
  ```
  → 用来判断「当前页面是否有重主题元素（视频/大图）」，供主题切换动画与背景色决策用。**这是插件 paper-dark 滤镜最该作用的区域**：视频画面里的白底幻灯片、白底讲义，应用自身的暗色主题管不到，正是 BiliFocus 那套 SVG filter 要解决的。

### 3.7 考古：已有人改过这个 exe

- 存在 `D:\apps\course-ai\course-ai.exe.wb-orig`，与现行 exe **字节数相同**（80599552）但 **SHA256 不同**：
  - 现行 `course-ai.exe`：`C0E96FE54BBD19FA6CF538D5984B1331FC198F36A41AE67B48ABBA79146C6BDF`
  - `course-ai.exe.wb-orig`：`9711F2E8D33D02D0C9890F9F8C46C4A0ACAC8293BC3EF0B9FE986ECB83D6589A`
  - 差异 148265 字节，集中在 `0x380EEDC–0x3ACCBB8`（落在 `.rdata` 的资产 blob 区）
- 含义：**上一轮已经有人把某些内嵌资产换成了另一份压缩流**。本轮不要覆盖 `wb-orig`，也不要假设它与现行 exe 的资产一致；如需对比，先各自解压再比。

---

## 4. 环境事实（决定实现手段）

| 能力 | 状态 |
|---|---|
| PowerShell | 5.1.26100.9711（.NET Framework，**无** `System.IO.Compression.BrotliStream`） |
| csc.exe | 有 `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe` |
| dotnet | 有 8.0.34 runtime，**无 SDK**（`dotnet --list-sdks` 空）→ 不能 `dotnet build`，但可用 csc 编译 |
| node / npm | **没有** |
| python / python3 | 只是 WindowsApps 存根，`python --version` 无输出，**不可用** |
| System.Net.WebSockets.ClientWebSocket | **可用**（可手写 CDP 客户端） |
| cscript.exe | 有（可做无窗口启动包装） |
| tar / curl | 有 |
| 7z / brotli CLI | 没有 |

**结论**：一切自研工具用 **C# + csc** 或 **PowerShell 5.1** 写。

## 5. 踩过的坑（别重复）

- `IO.File.ReadAllText` / `Encoding.Latin1.GetString` 读 76MB exe 会 OOM 或得空串 → 必须 `Encoding.GetEncoding(28591).GetString(bytes)`
- PowerShell 里逐字节 `for` 扫 80MB 要跑 2 分钟以上 → 改用 `[regex]::Matches` 在 Latin1 字符串上找
- 读 `EBWebView\Default\Local Storage\leveldb\*` 会被运行中的应用锁住（`IOException: 正由另一进程使用`）→ 要读本地存储，先关应用，或走 CDP 读
- `http://127.0.0.1:63863/` 及常见前端路径全 403/404，**不是静态资源服务**
- 试过 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9333'` 后启动 exe：没有产生新实例（应用单实例，旧进程还在），`9333` 连不上，`DevToolsActivePort` 文件不存在 → **这个方案尚未真正验证**，归 t3 实测（必须先完全退出应用再带环境变量启动）
- `Cache\Cache_Data` 里 41 个文件扫 `tauri.localhost|index-CbvvjoAH|:root{|--color|@charset` 全无命中（没有明文资源缓存）
- WebView2 的 `Preferences` 里 `theme.color_scheme2: 2`、`available_dark_theme_options: All` 只是浏览器层暗色，**与应用 UI 无关**

---

## 6. 目录约定

```
D:\DSH\ws\course-ai-dark\
  NOTES.md          本文件
  docs\             01-mechanism.md / 02-injector.md / 03-install.md / assets-index.tsv
  src\              cai-dark.js（注入脚本）、injector\*.cs
  bin\              cai-dark-inject.exe、course-ai-dark.cmd、uninstall-dark.cmd
  assets\           解压出来的前端资源（只读参考，勿改）
  evidence\         验收截图、日志片段
  logs\             injector.log 等
  backup\           原快捷方式与任何将被覆盖文件的备份
  _probe\           br.exe 等一次性工具（未整理，可复用）
```

## 7. 硬性约束

- **不要修改 `D:\apps\course-ai\` 下的任何原始文件**（尤其 `course-ai.exe` 与 `course-ai.exe.wb-orig`）
- 改桌面快捷方式前，必须先把原 `.lnk` 复制到 `backup\`
- 必须提供一键卸载，且卸载后应用行为与安装前一致
- 单文件注入脚本不能依赖 `chrome.*`，不能污染 `course-ai-theme` 之外的 key（例外：t2 约定的「首次把 `course-ai-theme` 设为 dark」这一条要可关、幂等）

---

## 8. t7 结论：主题所有权归应用，注入器只「播种 + 跟随」

v1.1.x 抢主题是「小太阳没用了」和「选择只能放托盘」的同一个根因。v1.2.x 的边界（`src\cai-dark.js`）：

| 谁 | 能写什么 |
|---|---|
| 应用 | `<html data-theme>`（小太阳 / 外观三卡 / auto 跟随系统）、`localStorage["course-ai-theme"]`、`--accent*` 内联变量 |
| 注入器 | 只读 `course-ai-theme`；**仅当该 key 从未存在时**写一次 `dark`（`seedThemePreference()`）；应用挂载前预置一次 `<html data-theme>`（`applyHtmlTheme()`，`state.booted` 后永不再写）；**内联 `background-color` 的持续同步**（`paintBootCanvas()`，切主题时换色） |

`themeObserver`（`src\cai-dark.js:913`）回调只做两件事：`lang` 变了重排外观分组、`paintBootCanvas()` 同步底色。**绝不写 `data-theme`、绝不写 `localStorage`。**

对应观测字段（`__CAI_DARK__.status()`）：`themeOwner:"app"` 恒真、`themeForced`/`themeSeeded`/`preferenceRewritten` 只在「本次会话播过种」时为 true、`themeEnforced`/`forceThemeSwitch` 恒 false（兼容旧探针）。

模式选择（纸感/反色/关闭）只在应用内「设置 → 外观 → 视频暗色」：`localStorage["cai-dark"]={"v":2,"mode":...}`；托盘只留只读标题与「外观设置…」（`docs\03-launcher.md` §15.2 / §15.15，报告 `docs\05-t7-report.md`）。