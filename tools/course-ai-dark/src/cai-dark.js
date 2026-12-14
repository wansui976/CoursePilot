/*!
 * cai-dark.js — course-ai 暗色注入器
 * ================================================================
 * 移植自 BiliFocus v2.2.18（Edge 扩展）的 paper-dark-v4 暗色机制：
 *   - dark-filter.js  → 本文件「② 滤镜生成器」（原样移植，只改 filter id）
 *   - video-dark.js   → 本文件「⑥ 调度层」（选择器改为 course-ai 的真实 DOM）
 *
 * 形态约束（由 CSP 与 CDP 决定，不是风格偏好）：
 *   - 单文件、自执行 IIFE；无 import / export / require
 *   - 无 eval / new Function（course-ai 的 CSP `unsafe-eval` = 0）
 *   - 不依赖 chrome.* API
 *   - 全文作为一段源码交给 CDP `Page.addScriptToEvaluateOnNewDocument`，
 *     亦可在 `Runtime.evaluate` 里补跑；因此必须靠 `window.__CAI_DARK__` 判重。
 *
 * 对外 API：window.__CAI_DARK__
 *   .status()        → 状态快照（对齐插件 video-dark.js 的 status()）
 *   .setMode(m)      → "paper" | "invert" | "off"，持久化到 localStorage["cai-dark"]
 *   .openAppearance()→ 打开「设置 → 外观」并滚到「视频暗色」分组（托盘「外观设置…」用）
 *   .setForceTheme(b)→ 【已退役】兼容空操作：v1.2.0 起主题归应用自己管（见下）
 *   .cycle()         → 循环切换（Ctrl+Alt+D 同款）
 *   .reapply()       → 幂等重挂（补注入 / teardown 后重装都走这里）
 *   .teardown()      → 还原：filter 属性、SVG、toast、内联底色、主题、观察者，全部复位
 *   .config          → 见下方 ① 集中配置块
 *
 * v1.2.0（2026-12-13，用户反馈「不要在这边选择，把那些选择放进外观里；左下角小太阳没用了」）：
 *   1) 主题不再「强制 / 重断言」。旧版 sync() 尾部与主题守卫会把 <html data-theme> 和
 *      localStorage["course-ai-theme"] 不断抢回 dark，于是小太阳（store 的 toggle）按下即被改回。
 *      现在：只在偏好【从未设置】时首次写入一次 dark；其余时候主题完全归应用
 *      （「设置 → 外观 → 主题」三张卡 + 左下角小太阳 + 命令面板）。脚本只「预应用」
 *      应用自己的有效主题来消首帧闪，并在主题变化时把内联底色换成对应颜色。
 *   2) 模式选择搬进应用「设置 → 外观」：在「主题」分组后面注入一张「视频暗色」分组
 *      （讲义暗色 / 反色 / 关闭，卡片式，中英随界面语言），见 ⑬。
 *
 * 真机结果（captain 在真 course-ai 上跑通，证据 evidence/shot-11-real-video.png）：
 *   武忠祥高数第 2 讲 1920 宽主播放器 filter=url("#cai-paper-dark-v4")；
 *   讲义白底→深灰蓝、手写公式变白字、老师人脸肤色自然（未变青绿/番茄）、
 *   红色批注保留红倾向、AI 摘要面板的 lim 与 \varphi(x) 正常、字幕条深底白字。
 *   ⇒ 滤镜参数（chromaRetention=0.76 / luminanceSlope=-0.78）原样即正确，不需要调。
 *   ⇒ inlineBg 常驻是对的：captain 实测撤掉它会重现白闪窗口（v1.2.0 起颜色随主题，深色 rgb(21,26,24)）。
 *   ⇒ SPA 切视图后 videos 0→1 自动挂上；teardown 后 __CAI_DARK__ 变 undefined、
 *     SVG 移除、inlineBg 回 (none)，干净。
 *
 * 全屏结果（captain 在 129-3 机 DPR=2 上验完，证据 evidence/shot-16-fs.png）：
 *   这个应用的「全屏」按钮【不走 DOM requestFullscreen】—— 点完 document.fullscreenElement
 *   仍是 null，但视口 1100×720 → 1280×800、视频 vw 659 → 1280。即 Tauri 窗口全屏，
 *   DOM 树完全不变 ⇒ ::backdrop / stacking context 那套风险根本走不到。
 *   实测三种状态下 video 的 computed/inline filter 恒为 url("#cai-paper-dark-v4")，
 *   svgRoot=true、bodyFilter="none"（没误伤），截图视觉与窗口内一致。
 *   ⇒ 不需要挂 ::backdrop，也不需要改挂父容器。
 *   （captain 一开始直接 v.requestFullscreen() 没反应，那是缺用户手势，不是脚本问题。）
 *
 * 启动时序（t3 真机实测，docs/02-runtime-findings.md）：
 *   t0+0ms   document-start：documentElement 可能为 null，document 已存在，
 *            localStorage 完全可用（dt=0 实测可读写）
 *   t0+1ms   MutationObserver 捕到 documentElement → 写 data-theme + 内联深色底
 *   t0+2ms   readyState=interactive
 *   t0+98ms  DOMContentLoaded → 样式表生效，computed bg 才变 rgb(21,26,24)
 *   ⇒ 属性 1ms 就位，但 CSS 到 ~98ms 才生效；这 97ms 里 <html> 背景是透明的，
 *     透出 WebView2 宿主浅色底 ⇒ 必须用内联 background-color（!important）兜住。
 *     装入期间【不】撤这条内联底色：撤掉等于把白闪窗口还回去。只在 teardown
 *     里清掉（CONFIG.bootBackgroundReleaseMs > 0 时可按毫秒放开）；颜色随当前主题变。
 * ================================================================ */
(function () {
  "use strict";

  /* ============================================================
   * ⓪ 判重 —— Runtime.evaluate 可能对同一个 document 重入
   * ============================================================ */
  if (typeof window !== "undefined" && window.__CAI_DARK__ && window.__CAI_DARK__.installed) {
    try {
      window.__CAI_DARK__.reapply();
    } catch (error) { /* noop */ }
    return;
  }

  /* ============================================================
   * ① 集中配置块 —— 后续调整只需要改这里
   * ============================================================
   * 说明（每条都对应 t1/t3 的实测结论，改动前先读 docs/01-mechanism.md）：
   *
   * selector          三个选择器缺一不可：
   *                     · 主播放器 video 带 data-theme-heavy
   *                     · 迷你播放器 video【不】带 data-theme-heavy
   *                     · 裸 video 兜底（未来新的渲染点）
   * filterHeavyContainers
   *                   [data-theme-heavy] 是两个语义区域：主 video + 逐字稿滚动区。
   *                   逐字稿是文字区，挂 filter 会让字形边缘发灰，因此默认 false
   *                   —— 逐字稿只吃应用自己的暗色 CSS 变量。
   *                   打开后只对「内部不含 video」的 heavy 容器挂，避免与 video 叠滤镜。
   * seedThemeWhenUnset
   *                   v1.2.0 起主题归应用自己管。localStorage["course-ai-theme"] 不存在
   *                   （用户从没选过）→ 首次写入 dark，仅此一次；之后不再碰这个 key。
   *                   （v1.1.x 的 forceWhenUnset / forceOverAuto / overrideExplicitLight /
   *                   themeReassertLimit 已全部退役 —— 它们就是小太阳失效的原因。）
   * preApplyTheme     document-start 抢在应用挂载前，把【应用自己的有效主题】预先写到
   *                   <html data-theme>（算法同 bundle 的 Wy()/Ph()）。必须写 <html>（不是 .ca-app）：
   *                   `html,body,#root{background:var(--surface-app)}` 在它们自己身上
   *                   解析变量；且 8 处 createPortal(…, document.body) 弹层不是 .ca-app 后代。
   * bootBackground    内联底色。必需，不是可选美化：
   *                     t0+1ms  写完 data-theme，但样式表还没到 ⇒ html 背景 transparent
   *                     t0+98ms DOMContentLoaded 后 CSS 才给出 rgb(21,26,24)
   *                   ⇒ 中间 ~97ms 透出 WebView2 宿主浅色底 = 白闪。
   *                   内联 background-color 优先级高于样式表，加载前后都生效。
   * bootBackgroundColors
   *                   按主题取色，取值 = 应用自己的 --surface-app（:root #fbfbfa、
   *                   [data-theme=dark] #151a18，computed rgb(21,26,24)）。
   * bootBackgroundReleaseMs
   *                   0 = 装入期间永不自动撤除（撤了就意味着白闪可能在后续重渲染
   *                   时复现，且探针会读到 inlineBg:(none)）。只在 teardown 里清掉。
   *                   想验证「撤掉后能否靠 CSS 撑住」再设成正数。
   * appearance        在应用的「设置 → 外观」里注入「视频暗色」分组（模式选择的唯一入口）。
   * ============================================================ */
  var CONFIG = {
    version: "1.3.0",

    filterId: "cai-paper-dark-v4",
    selector: "video, video[data-theme-heavy], .ca-mini-player video",
    filterHeavyContainers: false,
    // v1.3.0：paper 模式优先用 WebGL 单 pass 覆盖层（SVG 滤镜的 29 个原语在
    // WebView2/Chromium 上每帧要多 pass 合成，GPU 占用 ~15%、频率顶满 2580MHz）。
    // 建不了 WebGL / 跨域污染 / 带原生 controls 的视频退回 SVG 滤镜。
    paperWebgl: true,

    modes: ["paper", "invert", "off"],
    defaultMode: "paper",

    storageKey: "cai-dark",
    appThemeKey: "course-ai-theme",

    // —— v1.2.0：主题归应用管，脚本只做「首次播种」与「预应用」——
    seedThemeWhenUnset: true,     // 偏好从未设置 → 首次写入 dark（仅此一次，之后不再碰）
    preApplyTheme: true,          // document-start 把应用自己的有效主题预先写到 <html data-theme>
    restoreThemeOnTeardown: true,
    keepFilterWhenOff: true,

    // teardown 的语义是「把视觉还原」，不是「抹掉用户的选择」。
    // false ⇒ 保留 cai-dark 里的 mode，下次注入回来还是用户上次选的模式。
    // 想连偏好一起清成出厂状态，改成 true。
    clearStoredConfigOnTeardown: false,

    bootBackground: true,
    // 内联底色随主题：各主题 --surface-app 的实测值（index-CbvvjoAH.css 的 :root / [data-theme=dark]）。
    // v1.1.x 写死 #151a18 是因为主题被强制成 dark；现在主题会变，底色必须跟着变，
    // 否则切到浅色后 <html> 上还压着一层深底。
    bootBackgroundColors: { dark: "#151a18", light: "#fbfbfa" },
    bootBackgroundPriority: "important",
    bootBackgroundReleaseMs: 0,

    // 「设置 → 外观」里的「视频暗色」分组（见 ⑬）
    appearance: true,

    watchAttributeOverrides: true,

    // 视口/DPR 变化时补一次 sync（rAF 节流，已被 hasAppliedFilter 短路 ⇒ 不会重写相同值）。
    // 真机实测：course-ai 的「全屏」走 Tauri 窗口全屏（视口 1100×720 → 1280×800，
    // document.fullscreenElement 始终 null，DOM 树不变），滤镜没掉 —— 所以这**不是必需项**，
    // 只是一道几乎零成本的保险，覆盖 DPR 跨屏拖动导致合成层重建、以及将来改用 DOM
    // 全屏时 stacking context 变化这两种本次没测到的路径。
    // 想关掉把这里改 false。
    syncOnResize: true,
    syncOnFullscreenChange: true,

    hotkey: { ctrl: true, alt: true, shift: false, key: "d" },

    toast: {
      enabled: true,
      durationMs: 1500,
      offsetRight: 18,
      offsetBottom: 18,
      background: "#1b221e",
      color: "#edf1ee",
      border: "#2f3833",
      font: '-apple-system, "Segoe UI", "Microsoft YaHei", system-ui, sans-serif'
    },

    debug: false
  };

  /* ============================================================
   * ② 滤镜生成器 —— dark-filter.js 原样移植
   * ------------------------------------------------------------
   * 唯一改动：id 由 "bf-paper-dark-v4" 改为 "cai-paper-dark-v4"
   * （与真装了 BiliFocus 的场景共存时 <defs> 不会互相覆盖）。
   * 参数保持：
   *   chromaRetention = 0.76
   *   luminanceSlope  = -0.78
   *   inkColor        = [0.89, 0.91, 0.935]
   *   33 点 tableValues 软过渡（smoothstep）
   *   邻域密度保护（neighborhood + 未预乘 RGB 归一化）
   * ============================================================ */
  var FILTER = (function buildFilter() {
    var id = CONFIG.filterId;
    var luma = [0.2126, 0.7152, 0.0722];
    var emptyRgb = "0 0 0 0 0";
    var alphaFrom = function (weights) {
      return emptyRgb + " " + emptyRgb + " " + emptyRgb + " " + weights + " 0 0";
    };

    // Sample the luma/chroma ramps into SVG lookup tables. Soft transitions
    // between mask values reduce flicker on compressed video and moving text.
    function table(curve) {
      return Array.from({ length: 33 }, function (_, index) {
        return curve(index / 32).toFixed(4);
      }).join(" ");
    }

    function smoothstep(value, low, high) {
      var t = Math.max(0, Math.min(1, (value - low) / (high - low)));
      return t * t * (3 - 2 * t);
    }

    function alphaRamp(input, output, curve) {
      return '<feComponentTransfer in="' + input + '" result="' + output + '">\n' +
        '      <feFuncA type="table" tableValues="' + table(curve) + '"/>\n' +
        '    </feComponentTransfer>';
    }

    // Blur an opaque grayscale mask. At the frame edge the blur's alpha
    // records coverage, so reading its unpremultiplied RGB normalizes the
    // density against the pixels that were actually sampled.
    function neighborhood(input, name, radius, lower, upper) {
      var alphaToGray = "0 0 0 1 0";
      return '<feColorMatrix in="' + input + '" type="matrix" result="' + name + 'Opaque"\n' +
        '            values="' + alphaToGray + " " + alphaToGray + " " + alphaToGray + ' 0 0 0 0 1"/>\n' +
        '        <feGaussianBlur in="' + name + 'Opaque" stdDeviation="' + radius + '" result="' + name + 'Samples"/>\n' +
        '        <feColorMatrix in="' + name + 'Samples" type="matrix" values="' + alphaFrom("1 0 0") + '" result="' + name + 'Density"/>\n' +
        '        ' + alphaRamp(name + "Density", name, function (value) {
          return smoothstep(value, lower, upper);
        });
    }

    // Move the original color toward a reversed luminance while retaining
    // its chroma. Neutral paper becomes slate and dark ink becomes light.
    var chromaRetention = 0.76;
    var luminanceSlope = -0.78;
    var inkColor = [0.89, 0.91, 0.935];
    var toneMatrix = luma.map(function (_, channel) {
      var row = luma.map(function (weight, index) {
        return weight * (luminanceSlope - chromaRetention) +
          (index === channel ? chromaRetention : 0);
      });
      return row.map(function (value) {
        return value.toFixed(6);
      }).join(" ") + " 0 " + inkColor[channel];
    }).join(" ");

    var svg = '<svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" width="0" height="0">\n' +
      '    <defs>\n' +
      '      <filter id="' + id + '" x="0%" y="0%" width="100%" height="100%"\n' +
      '              primitiveUnits="objectBoundingBox" color-interpolation-filters="sRGB">\n' +
      '        <feColorMatrix in="SourceGraphic" type="matrix" values="' + alphaFrom(luma.join(" ")) + '" result="luma"/>\n' +
      '        ' + alphaRamp("luma", "highlight", function (value) {
        return smoothstep(value, 0.83, 0.96);
      }) + '\n' +
      '        <feColorMatrix in="SourceGraphic" type="matrix" result="channelDifferences"\n' +
      '            values=".5 -.5 0 0 .5  0 .5 -.5 0 .5  -.5 0 .5 0 .5  0 0 0 1 0"/>\n' +
      '        <feComponentTransfer in="channelDifferences" result="absoluteDifferences">\n' +
      '          <feFuncR type="table" tableValues="1 0 1"/>\n' +
      '          <feFuncG type="table" tableValues="1 0 1"/>\n' +
      '          <feFuncB type="table" tableValues="1 0 1"/>\n' +
      '        </feComponentTransfer>\n' +
      '        <feColorMatrix in="absoluteDifferences" type="matrix" result="chroma"\n' +
      '            values="' + alphaFrom(".5 .5 .5") + '"/>\n' +
      '        ' + alphaRamp("chroma", "neutral", function (value) {
        return 1 - smoothstep(value, 0.045, 0.17);
      }) + '\n' +
      '        <feComposite in="highlight" in2="neutral" operator="in" result="paperPixels"/>\n' +
      '\n' +
      '        <!-- Wide sampling carries the paper color through letters, rules and antialiased edges. -->\n' +
      '        ' + neighborhood("paperPixels", "paper", ".034 .060", 0.40, 0.51) + '\n' +
      '\n' +
      '        <!-- Nearby midtones and sustained color protect illustrations and video inserts. -->\n' +
      '        ' + alphaRamp("luma", "midtones", function (value) {
        return smoothstep(value, 0.10, 0.25) * (1 - smoothstep(value, 0.76, 0.90));
      }) + '\n' +
      '        ' + alphaRamp("chroma", "color", function (value) {
        return smoothstep(value, 0.075, 0.22);
      }) + '\n' +
      '        <feComposite in="color" in2="midtones" operator="over" result="photoPixels"/>\n' +
      '        ' + neighborhood("photoPixels", "photo", ".014 .025", 0.50, 0.68) + '\n' +
      '        <feComposite in="photo" in2="paperPixels" operator="out" result="photoDetail"/>\n' +
      '        <feComposite in="photo" in2="photoDetail" operator="arithmetic"\n' +
      '            k2=".32" k3=".68" result="protectedPhoto"/>\n' +
      '        <feComposite in="paper" in2="protectedPhoto" operator="out" result="normalChange"/>\n' +
      '\n' +
      '        <!-- Restore the paper mask for light pixels at the edge of artwork.\n' +
      '             Photo protection remains active for the colored material itself. -->\n' +
      '        ' + alphaRamp("paperDensity", "edgePaper", function (value) {
        return smoothstep(value, 0.055, 0.24);
      }) + '\n' +
      '        <feComposite in="edgePaper" in2="paperPixels" operator="in" result="lightEdges"/>\n' +
      '        <feComposite in="lightEdges" in2="normalChange" operator="over" result="change"/>\n' +
      '\n' +
      '        <feColorMatrix in="SourceGraphic" type="matrix"\n' +
      '            values="' + toneMatrix + ' 0 0 0 1 0" result="dark"/>\n' +
      '        <feComposite in="dark" in2="change" operator="in" result="converted"/>\n' +
      '        <feComposite in="SourceGraphic" in2="change" operator="out" result="original"/>\n' +
      '        <feComposite in="converted" in2="original" operator="arithmetic" k2="1" k3="1"/>\n' +
      '      </filter>\n' +
      '    </defs>\n' +
      '  </svg>';

    return { id: id, svg: svg };
  })();

  /* ============================================================
   * ③ 状态与工具
   * ============================================================ */
  var state = {
    mode: CONFIG.defaultMode,
    disposed: false,
    frame: 0,
    priorAppTheme: undefined,
    appearance: null,          // ⑬ 外观分组句柄；未挂 / 被应用卸载时为 null
    appearanceAnchor: null,    // ⑬ 注入位置参照物（应用自己的「主题」分组）
    canvasColor: "",           // 内联底色最近一次画上去的颜色（判断「该不该重画」用）
    booted: false,             // DOM 就绪回调跑过 ⇒ 应用已接管 <html data-theme>，脚本不再写它
    priorHtmlTheme: undefined,
    themeWrittenByUs: false,
    canvasPainted: false,
    canvasReleased: false,
    observersOn: false
  };

  var entries = new Map();
  var overlays = new Map();       // ⑤b WebGL 覆盖层：video → controller
  var overlayBlocked = new Set(); // 覆盖层不可用（无 WebGL / 跨域污染 / 带 controls）⇒ 留 SVG 滤镜
  var overlaySupport = null;      // 懒探测：null 未试 / true 可用 / false 不可用
  var svgRoot = null;
  var toastEl = null;
  var toastHideTimer = 0;
  var canvasTimer = 0;
  var readyQueue = [];
  var readyHooked = false;
  var readyTimer = 0;             // ⑩ DOM 就绪的兜底定时器
  var appearanceFrame = 0;
  var revealTimer = 0;
  var appearanceRetry = 0;        // ⑬ 语言切换后「锚点暂时找不到」的延时段数（见 ensureAppearance）
  var appearanceRetryTimer = 0;
  var appearanceCheckTimers = []; // ⑬ 语言切换后的延时复查

  function log() {
    if (!CONFIG.debug) return;
    try {
      var args = Array.prototype.slice.call(arguments);
      args.unshift("[cai-dark]");
      console.log.apply(console, args);
    } catch (error) { /* noop */ }
  }

  function warn() {
    try {
      var args = Array.prototype.slice.call(arguments);
      args.unshift("[cai-dark]");
      console.warn.apply(console, args);
    } catch (error) { /* noop */ }
  }

  function htmlEl() {
    try {
      return document.documentElement || null;
    } catch (error) {
      return null;
    }
  }

  function readRaw(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (error) {
      return null;
    }
  }

  function writeRaw(key, value) {
    try {
      window.localStorage.setItem(key, value);
      return true;
    } catch (error) {
      log("localStorage 写入失败", key, error);
      return false;
    }
  }

  function removeRaw(key) {
    try {
      window.localStorage.removeItem(key);
      return true;
    } catch (error) {
      return false;
    }
  }

  /* ============================================================
   * ④ 主题层（v1.2.0：跟随，不强制）
   * ------------------------------------------------------------
   * 暗色外观用的是应用自带的 [data-theme=dark] 变量集。变量在 <html> 上解析，
   * 所以预应用必须写 <html>（不是 .ca-app）：
   *   html,body,#root{background:var(--surface-app)} 在它们自己身上解析变量；
   *   且 8 处 createPortal(…, document.body) 弹层不是 .ca-app 后代。
   *
   * v1.1.x 的做法是「把 <html data-theme> 和 localStorage["course-ai-theme"]
   * 不断抢回 dark」（sync() 尾部 + 主题守卫重断言）。结果应用自己的主题状态机
   * ——左下角小太阳、「外观 → 主题」三张卡、命令面板——一改就被改回，
   * 这就是用户说的「小太阳没用了」。
   *
   * 现在脚本只做三件事，全都不与应用抢：
   *   a) 播种 seedThemePreference：偏好【从未设置】时写一次 dark（「装了就是暗色」）；
   *   b) 预应用 applyHtmlTheme：仅限启动阶段（应用挂载前，state.booted=false），
   *      把【应用自己的有效主题】预先写到 <html data-theme>；
   *   c) 底色 paintBootCanvas：内联底色颜色随【当前实际主题】变。
   * 应用挂载后 <html data-theme> 完全归应用：主题守卫只「看」不「改」。
   *
   * 应用没有 window "storage" 监听器（bundle 内 0 命中），派发 storage 事件
   * 只是对外可观测。绝不调用 Ni.getState().setPref()：那会触发 600ms 圆扩散。
   * ============================================================ */
  // —— 应用自己的主题算法（bundle：Wy() 读偏好，Ph() 解析 auto）——
  function appPref() {
    var raw = readRaw(CONFIG.appThemeKey);
    return raw === "dark" || raw === "auto" ? raw : "light";
  }

  function systemPrefersDark() {
    try {
      return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    } catch (error) {
      return false;
    }
  }

  function effectiveTheme(pref) {
    var value = pref || appPref();
    return value === "auto" ? (systemPrefersDark() ? "dark" : "light") : value;
  }

  // 当前实际主题：<html data-theme> 有值就以它为准（挂载后归应用管），
  // 没值（document-start 阶段）才按偏好算。
  function currentTheme() {
    var el = htmlEl();
    var attr = el ? el.getAttribute("data-theme") : null;
    return attr === "dark" || attr === "light" ? attr : effectiveTheme();
  }

  function announceTheme(next, previous) {
    try {
      window.dispatchEvent(new StorageEvent("storage", {
        key: CONFIG.appThemeKey,
        newValue: next,
        oldValue: previous === null ? null : previous,
        url: window.location ? window.location.href : "",
        storageArea: window.localStorage
      }));
    } catch (error) {
      try {
        var legacy = document.createEvent("Event");
        legacy.initEvent("storage", false, false);
        legacy.key = CONFIG.appThemeKey;
        legacy.newValue = next;
        window.dispatchEvent(legacy);
      } catch (inner) { /* noop */ }
    }
    try {
      document.dispatchEvent(new CustomEvent("cai-theme-change", {
        detail: { theme: next, previous: previous }
      }));
    } catch (error) { /* noop */ }
  }

  // a) 播种：只在偏好从未设置（null）时写一次 dark，之后这个 key 归应用。
  //    只碰 course-ai-theme 一个 key，其余 course-ai-* 一律不动。
  function seedThemePreference() {
    if (!CONFIG.seedThemeWhenUnset) return false;
    if (readRaw(CONFIG.appThemeKey) !== null) return false;
    if (!writeRaw(CONFIG.appThemeKey, "dark")) return false;
    state.themeWrittenByUs = true;
    announceTheme("dark", null);
    log("course-ai-theme 未设置 → 播种 dark（仅此一次）");
    return true;
  }

  // b) 预应用：只在应用挂载前写 <html data-theme>（值 = 应用自己的有效主题）。
  //    document-start 时 documentElement 为 null（实测），必须带 null 保护。
  // 「应用已挂载」的判据：DOM 已离开 loading，或 <html data-theme> 已被应用写过。
  // 运行期补注入（注入器对现存文档 evaluate）时两者都会命中 —— 此时 data-theme
  // 归应用管，再按偏好预写就可能把应用已解析好的主题（auto → light）改掉。
  function appAlreadyMounted() {
    var el = htmlEl();
    if (el && el.getAttribute("data-theme") === "dark") return true;
    if (el && el.getAttribute("data-theme") === "light") return true;
    try {
      return document.readyState !== "loading";
    } catch (error) {
      return false;
    }
  }

  function applyHtmlTheme() {
    if (!CONFIG.preApplyTheme || state.booted) return false;
    if (appAlreadyMounted()) {
      // 应用已在：从这一刻起 <html data-theme> 归它，脚本不再写
      state.booted = true;
      return true;
    }
    var el = htmlEl();
    if (!el) return false;
    var theme = effectiveTheme();
    var previous = el.getAttribute("data-theme");
    if (previous === theme) return true;
    try {
      el.setAttribute("data-theme", theme);
    } catch (error) {
      return false;
    }
    announceTheme(theme, previous);
    return true;
  }

  // c) 内联底色。必需，不是可选美化：
  // 样式表生效前 <html> 背景是 transparent，会透出 WebView2 宿主浅色底；
  // 内联背景色优先级高于样式表，加载前后都生效 —— 这是消灭白闪的关键一步，
  // 只写 dataset.theme 是不够的（实测 t0+1ms 属性已就位但 computed bg 仍透明）。
  // 用 !important：应用的 html,body,#root{background:var(--surface-app)} 是
  // 普通声明，内联普通声明在优先级上会输给它的 !important 变体（若有）。
  // 颜色随【当前实际主题】：切回浅色后不能还压着一层深底。
  function paintBootCanvas() {
    if (!CONFIG.bootBackground) return false;
    var el = htmlEl();
    if (!el) return false;
    var colors = CONFIG.bootBackgroundColors || {};
    var color = colors[currentTheme()] || colors.dark;
    if (!color) return false;
    var current = "";
    try {
      current = el.style.getPropertyValue("background-color");
    } catch (error) {
      current = "";
    }
    // 值没变、也没被外部清掉 ⇒ 不重写（少一次样式失效）
    if (current && state.canvasPainted && state.canvasColor === color) return true;
    try {
      el.style.setProperty("background-color", color, CONFIG.bootBackgroundPriority);
    } catch (error) {
      try {
        el.style.setProperty("background-color", color);
      } catch (inner) {
        return false;
      }
    }
    state.canvasPainted = true;
    state.canvasReleased = false;
    state.canvasColor = color;
    return true;
  }

  // 兜底：装上之后又被外部清掉的极端情况（应用重渲染整套 style 属性时）。
  // bootBackgroundReleaseMs = 0 时不自动撤除；正数则到点无条件放开。
  function releaseBootCanvas() {
    if (!state.canvasPainted) return;
    var el = htmlEl();
    if (!el) return;
    try {
      el.style.removeProperty("background-color");
    } catch (error) { /* noop */ }
    state.canvasPainted = false;
    state.canvasReleased = true;
    state.canvasColor = "";
    log("内联启动底色已撤除");
  }

  function scheduleCanvasRelease() {
    if (!state.canvasPainted) return;
    if (!CONFIG.bootBackgroundReleaseMs) return;   // 0 = 装入期间保持
    if (canvasTimer) window.clearTimeout(canvasTimer);
    canvasTimer = window.setTimeout(function () {
      canvasTimer = 0;
      releaseBootCanvas();
    }, CONFIG.bootBackgroundReleaseMs);
  }

  // teardown 用。只撤销「我们自己播的种」，且此后这个值没变过（仍是 dark）；
  // 用户在外观里选过别的主题（light / auto）⇒ 这个 key 已经是他的，不动。
  // 已知限制：播种后用户又【显式】选了一次「深色」，值与播种值相同，这里分辨不出来，
  // 「完全退出」仍会把这个 key 撤回安装前的状态（退出去之后在外观里再点一次深色即可）。
  function restoreTheme() {
    if (!CONFIG.restoreThemeOnTeardown) return;
    var seedUndone = false;
    if (state.themeWrittenByUs && readRaw(CONFIG.appThemeKey) === "dark") {
      var raw = state.priorAppTheme;
      if (raw === null || raw === undefined) removeRaw(CONFIG.appThemeKey);
      else writeRaw(CONFIG.appThemeKey, raw);
      seedUndone = true;
      announceTheme(effectiveTheme(), "dark");
      log("撤销播种：course-ai-theme 还原为", raw);
    }
    state.themeWrittenByUs = false;

    // 内联底色属于主题还原的一部分：不清掉页面会永久变深。
    var el = htmlEl();
    if (el) {
      try {
        el.style.removeProperty("background-color");
      } catch (error) { /* noop */ }
    }
    state.canvasPainted = false;
    state.canvasReleased = false;
    state.canvasColor = "";
    if (canvasTimer) {
      window.clearTimeout(canvasTimer);
      canvasTimer = 0;
    }

    var root = htmlEl();
    if (!root) return;
    var want;
    if (seedUndone) {
      want = effectiveTheme();           // 播种撤销后应用应有的主题，界面立刻跟上
    } else if (state.booted) {
      state.priorHtmlTheme = undefined;
      return;                            // 属性归应用管，不动
    } else {
      want = state.priorHtmlTheme;       // 应用还没挂载：我们预应用的，撤回原样
    }
    try {
      if (want === null || want === undefined) root.removeAttribute("data-theme");
      else root.setAttribute("data-theme", want);
    } catch (error) { /* noop */ }
    state.priorHtmlTheme = undefined;
  }

  /* ============================================================
   * ⑤ SVG 滤镜节点
   * ============================================================ */
  function filterPresent() {
    try {
      return !!document.getElementById(FILTER.id);
    } catch (error) {
      return false;
    }
  }

  function mountFilter() {
    var root = htmlEl();
    if (!root) return null;               // document-start 阶段静默返回，等 DOM
    if (svgRoot && svgRoot.isConnected && filterPresent()) return svgRoot;

    if (!svgRoot) {
      var node = null;
      try {
        var parsed = new DOMParser().parseFromString(FILTER.svg, "image/svg+xml");
        node = parsed && parsed.documentElement;
      } catch (error) {
        node = null;
      }
      if (!node || String(node.nodeName).toLowerCase() !== "svg") {
        warn("SVG 解析失败");
        return null;
      }
      try {
        svgRoot = document.importNode ? document.importNode(node, true) : node;
      } catch (error) {
        svgRoot = node;
      }
      svgRoot.setAttribute("data-cai-dark", "filter");
      // 与插件同款：0 尺寸 + 隐藏，不参与布局，也不影响 filter 引用解析。
      // 不用 display:none / visibility:hidden —— 会让 Chromium 丢弃 defs。
      var css = svgRoot.style;
      css.position = "fixed";
      css.top = "0";
      css.left = "0";
      css.width = "0";
      css.height = "0";
      css.overflow = "hidden";
      css.pointerEvents = "none";
    }

    try {
      root.appendChild(svgRoot);
    } catch (error) {
      if (document.body) {
        try {
          document.body.appendChild(svgRoot);
        } catch (inner) {
          warn("插入 SVG 失败", inner);
          return null;
        }
      } else {
        return null;
      }
    }
    log("SVG filter 挂载完成", FILTER.id);
    return svgRoot;
  }

  function unmountFilter() {
    if (!svgRoot) return;
    try {
      svgRoot.remove();
    } catch (error) { /* noop */ }
    svgRoot = null;
  }

  /* ============================================================
   * ⑤b WebGL 单 pass 覆盖层（v1.3.0）
   * ------------------------------------------------------------
   * 原来的 29 原语 SVG 滤镜在 WebView2（Chromium）上每帧要走多次全屏离屏
   * pass：真机实测 video 挂 paper 滤镜时 GPU 进程占用 ~15%（基线 3.5%）、
   * 频率顶满 2580MHz。改成一张盖在 video 上的 canvas，一次 fragment shader
   * 算出同样的结果，只有 1 个 pass。
   *
   * 数学逐条照 FILTER 生成的那 29 个原语翻译：
   *   luma / chroma / highlight / neutral → paperPixels
   *   blur(paperPixels, σ=.034/.060) → smoothstep(.40,.51) → paper
   *   midtones / color → photoPixels → blur(σ=.014/.025) → smoothstep(.50,.68) → photo
   *   photoDetail = photo*(1-paperPixels)；protectedPhoto = .32photo + .68photoDetail
   *   normalChange = paper*(1-protectedPhoto)
   *   edgePaper = smoothstep(blur(paperPixels), .055,.24)；lightEdges = edgePaper*paperPixels
   *   change = lightEdges + normalChange*(1-lightEdges)
   *   tone(c) = clamp(.76c - 1.54*luma(c) + ink)；out = mix(src, tone, change)
   * 高斯模糊用 3 点 Gauss-Hermite 可分离核（节点 0 与 ±1.5811σ，权重 .6/.2）
   * 展成 3×3；边界按 coverage 归一化，对齐 SVG 的未预乘 RGB 归一化。
   *
   * 退路：建不了 WebGL、texImage2D 抛异常（跨域污染）、context lost、
   * 视频带原生 controls（覆盖层会盖住控制条）⇒ 加进 overlayBlocked，
   * 照旧走 SVG 滤镜（applyEffect）。
   * ============================================================ */
  var OVERLAY_VERTEX = [
    "attribute vec2 aPos;",
    "varying vec2 vUv;",
    "void main() {",
    "  vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);",
    "  gl_Position = vec4(aPos, 0.0, 1.0);",
    "}"
  ].join("\n");

  var OVERLAY_FRAGMENT = [
    "#ifdef GL_FRAGMENT_PRECISION_HIGH",
    "precision highp float;",
    "#else",
    "precision mediump float;",
    "#endif",
    "varying vec2 vUv;",
    "uniform sampler2D uTex;",
    "const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);",
    "const vec3 INK = vec3(0.89, 0.91, 0.935);",
    "float lumaOf(vec3 c) { return dot(c, LUMA); }",
    "float chromaOf(vec3 c) { return 0.5 * (abs(c.r - c.g) + abs(c.g - c.b) + abs(c.b - c.r)); }",
    "float paperPixel(vec3 c) {",
    "  float l = lumaOf(c);",
    "  float hl = smoothstep(0.83, 0.96, l);",
    "  float ch = chromaOf(c);",
    "  return hl * (1.0 - smoothstep(0.045, 0.17, ch));",
    "}",
    "float photoPixel(vec3 c) {",
    "  float l = lumaOf(c);",
    "  float ch = chromaOf(c);",
    "  float mid = smoothstep(0.10, 0.25, l) * (1.0 - smoothstep(0.76, 0.90, l));",
    "  float col = smoothstep(0.075, 0.22, ch);",
    "  return col + mid - col * mid;",
    "}",
    "bool inFrame(vec2 p) { return p.x >= 0.0 && p.x <= 1.0 && p.y >= 0.0 && p.y <= 1.0; }",
    "float samplePaper(vec2 p) {",
    "  if (!inFrame(p)) return 0.0;",
    "  return paperPixel(texture2D(uTex, vec2(clamp(p.x, 0.0, 1.0), clamp(p.y, 0.0, 1.0))).rgb);",
    "}",
    "float samplePhoto(vec2 p) {",
    "  if (!inFrame(p)) return 0.0;",
    "  return photoPixel(texture2D(uTex, vec2(clamp(p.x, 0.0, 1.0), clamp(p.y, 0.0, 1.0))).rgb);",
    "}",
    "float covAt(vec2 p) { return inFrame(p) ? 1.0 : 0.0; }",
    "float blurPaper(vec2 uv) {",
    "  vec2 dx = vec2(0.0538, 0.0);",
    "  vec2 dy = vec2(0.0, 0.0949);",
    "  float s = 0.36 * samplePaper(uv)",
    "    + 0.12 * (samplePaper(uv + dx) + samplePaper(uv - dx) + samplePaper(uv + dy) + samplePaper(uv - dy))",
    "    + 0.04 * (samplePaper(uv + dx + dy) + samplePaper(uv + dx - dy) + samplePaper(uv - dx + dy) + samplePaper(uv - dx - dy));",
    "  float c = 0.36 * covAt(uv)",
    "    + 0.12 * (covAt(uv + dx) + covAt(uv - dx) + covAt(uv + dy) + covAt(uv - dy))",
    "    + 0.04 * (covAt(uv + dx + dy) + covAt(uv + dx - dy) + covAt(uv - dx + dy) + covAt(uv - dx - dy));",
    "  return s / max(c, 0.0001);",
    "}",
    "float blurPhoto(vec2 uv) {",
    "  vec2 dx = vec2(0.0221, 0.0);",
    "  vec2 dy = vec2(0.0, 0.0395);",
    "  float s = 0.36 * samplePhoto(uv)",
    "    + 0.12 * (samplePhoto(uv + dx) + samplePhoto(uv - dx) + samplePhoto(uv + dy) + samplePhoto(uv - dy))",
    "    + 0.04 * (samplePhoto(uv + dx + dy) + samplePhoto(uv + dx - dy) + samplePhoto(uv - dx + dy) + samplePhoto(uv - dx - dy));",
    "  float c = 0.36 * covAt(uv)",
    "    + 0.12 * (covAt(uv + dx) + covAt(uv - dx) + covAt(uv + dy) + covAt(uv - dy))",
    "    + 0.04 * (covAt(uv + dx + dy) + covAt(uv + dx - dy) + covAt(uv - dx + dy) + covAt(uv - dx - dy));",
    "  return s / max(c, 0.0001);",
    "}",
    "void main() {",
    "  vec3 src = texture2D(uTex, vec2(clamp(vUv.x, 0.0, 1.0), clamp(vUv.y, 0.0, 1.0))).rgb;",
    "  float l = lumaOf(src);",
    "  float pp = paperPixel(src);",
    "  float paperDensity = blurPaper(vUv);",
    "  float paperMask = smoothstep(0.40, 0.51, paperDensity);",
    "  float photo = smoothstep(0.50, 0.68, blurPhoto(vUv));",
    "  float photoDetail = photo * (1.0 - pp);",
    "  float protectedPhoto = 0.32 * photo + 0.68 * photoDetail;",
    "  float normalChange = paperMask * (1.0 - protectedPhoto);",
    "  float edgePaper = smoothstep(0.055, 0.24, paperDensity);",
    "  float lightEdges = edgePaper * pp;",
    "  float change = lightEdges + normalChange * (1.0 - lightEdges);",
    "  vec3 dark = clamp(0.76 * src + (-1.54) * l + INK, 0.0, 1.0);",
    "  gl_FragColor = vec4(mix(src, dark, change), 1.0);",
    "}"
  ].join("\n");

  var OVERLAY_CONTEXT_ATTRIBUTES = {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: false,
    powerPreference: "low-power"
  };

  function isVideoNode(element) {
    return !!element && String(element.tagName || "").toLowerCase() === "video";
  }

  function overlayWebglSupported() {
    if (overlaySupport !== null) return overlaySupport;
    overlaySupport = false;
    try {
      if (typeof document.createElement !== "function") return overlaySupport;
      var probe = document.createElement("canvas");
      if (!probe || typeof probe.getContext !== "function") return overlaySupport;
      var gl = probe.getContext("webgl", OVERLAY_CONTEXT_ATTRIBUTES);
      if (!gl) return overlaySupport;
      overlaySupport = true;
      releaseOverlayGl(gl);
    } catch (error) {
      overlaySupport = false;
    }
    return overlaySupport;
  }

  function releaseOverlayGl(gl) {
    if (!gl) return;
    try {
      var lose = gl.getExtension && gl.getExtension("WEBGL_lose_context");
      if (lose && lose.loseContext) lose.loseContext();
    } catch (error) { /* noop */ }
  }

  function compileOverlayShader(gl, type, source) {
    var shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      try { gl.deleteShader(shader); } catch (error) { /* noop */ }
      return null;
    }
    return shader;
  }

  function ensureOverlayPlacement(overlay) {
    var video = overlay.video;
    var canvas = overlay.canvas;
    if (!video || !canvas) return false;
    var parent = video.parentNode;
    if (!parent || typeof parent.insertBefore !== "function") return false;
    var next = video.nextSibling;
    while (next && next.nodeType !== 1) next = next.nextSibling;
    if (canvas.parentNode === parent && next === canvas) return true;
    try {
      parent.insertBefore(canvas, video.nextSibling);
    } catch (error) {
      return false;
    }
    return true;
  }

  function destroyOverlay(video) {
    var overlay = overlays.get(video);
    if (!overlay) return;
    overlays.delete(video);
    overlay.alive = false;
    var i;
    for (i = 0; i < overlay.listeners.length; i += 1) {
      var listener = overlay.listeners[i];
      try { listener[0].removeEventListener(listener[1], listener[2], false); } catch (error) { /* noop */ }
    }
    overlay.listeners.length = 0;
    try {
      if (typeof video.cancelVideoFrameCallback === "function" && overlay.frameId) {
        video.cancelVideoFrameCallback(overlay.frameId);
      }
    } catch (error) { /* noop */ }
    overlay.frameId = 0;
    if (overlay.rafId && typeof window.cancelAnimationFrame === "function") {
      try { window.cancelAnimationFrame(overlay.rafId); } catch (error) { /* noop */ }
    }
    overlay.rafId = 0;
    try {
      if (overlay.canvas && overlay.canvas.parentNode) overlay.canvas.parentNode.removeChild(overlay.canvas);
    } catch (error) { /* noop */ }
    var gl = overlay.gl;
    if (gl) {
      try {
        if (!gl.isContextLost || !gl.isContextLost()) {
          if (overlay.buffer) gl.deleteBuffer(overlay.buffer);
          if (overlay.texture) gl.deleteTexture(overlay.texture);
          if (overlay.program) gl.deleteProgram(overlay.program);
        }
      } catch (error) { /* noop */ }
      releaseOverlayGl(gl);
    }
    overlay.gl = null;
  }

  function destroyAllOverlays() {
    var videos = [];
    overlays.forEach(function (_overlay, video) { videos.push(video); });
    for (var i = 0; i < videos.length; i += 1) destroyOverlay(videos[i]);
  }

  function failOverlay(video, reason) {
    if (overlays.has(video)) destroyOverlay(video);
    if (video && video.nodeType === 1) overlayBlocked.add(video);
    if (reason) log("WebGL 覆盖层回退到 SVG 滤镜", reason);
    scheduleSync();
  }

  function drawOverlay(overlay) {
    var gl = overlay.gl;
    var video = overlay.video;
    if (!overlay.alive || !gl) return "dead";
    if (gl.isContextLost && gl.isContextLost()) return "lost";
    var width = video.videoWidth | 0;
    var height = video.videoHeight | 0;
    if (!width || !height) return "wait";
    var canvas = overlay.canvas;
    var bufferWidth = width;
    try {
      var rect = video.getBoundingClientRect ? video.getBoundingClientRect() : null;
      if (rect && rect.width > 1) {
        var dpr = Math.min(window.devicePixelRatio || 1, 2);
        var target = Math.round(rect.width * dpr);
        if (target > 32 && target < bufferWidth) bufferWidth = target;
      }
    } catch (error) { /* noop */ }
    var bufferHeight = Math.max(2, Math.round(bufferWidth * height / width));
    if (overlay.sizeDirty || canvas.width !== bufferWidth || canvas.height !== bufferHeight) {
      overlay.sizeDirty = false;
      if (canvas.width !== bufferWidth || canvas.height !== bufferHeight) {
        canvas.width = bufferWidth;
        canvas.height = bufferHeight;
      }
      gl.viewport(0, 0, bufferWidth, bufferHeight);
    }

    // 画布压在 video 上面，应用自己给 video 写的 brightness()（手势调亮度）要搬到画布上
    var baseFilter = "";
    try {
      if (video.style) baseFilter = video.style.getPropertyValue("filter") || "";
    } catch (error) { baseFilter = ""; }
    if (baseFilter !== overlay.lastBaseFilter) {
      overlay.lastBaseFilter = baseFilter;
      try { canvas.style.filter = baseFilter; } catch (error) { /* noop */ }
    }

    gl.bindTexture(gl.TEXTURE_2D, overlay.texture);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    } catch (error) {
      return "tainted";
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    if (!overlay.shown) {
      overlay.shown = true;
      try { canvas.style.visibility = "visible"; } catch (error) { /* noop */ }
    }
    return "ok";
  }

  function scheduleOverlayFrame(overlay) {
    var video = overlay.video;
    if (!overlay.alive) return;
    if (typeof video.requestVideoFrameCallback === "function") {
      if (overlay.frameId) return;
      try {
        overlay.frameId = video.requestVideoFrameCallback(function () {
          overlay.frameId = 0;
          if (!overlay.alive) return;
          var result = drawOverlay(overlay);
          if (result === "tainted" || result === "lost" || result === "dead") {
            failOverlay(overlay.video, result);
            return;
          }
          scheduleOverlayFrame(overlay);
        });
      } catch (error) {
        overlay.frameId = 0;
      }
    } else if (typeof window.requestAnimationFrame === "function") {
      if (overlay.rafId) return;
      overlay.rafId = window.requestAnimationFrame(function () {
        overlay.rafId = 0;
        if (!overlay.alive) return;
        var result = drawOverlay(overlay);
        if (result === "tainted" || result === "lost" || result === "dead") {
          failOverlay(overlay.video, result);
          return;
        }
        scheduleOverlayFrame(overlay);
      });
    }
  }

  function startOverlay(video) {
    if (!CONFIG.paperWebgl || !overlayWebglSupported()) return null;
    if (!isVideoNode(video)) return null;
    if (video.hasAttribute && video.hasAttribute("controls")) return null;
    var parent = video.parentNode;
    if (!parent || typeof parent.insertBefore !== "function") return null;
    var parentPosition = "";
    try {
      parentPosition = window.getComputedStyle ? String(window.getComputedStyle(parent).position || "") : "";
    } catch (error) { parentPosition = ""; }
    if (parentPosition === "static") return null;

    var canvas = document.createElement("canvas");
    canvas.setAttribute("data-cai-dark", "overlay");
    var css = canvas.style;
    css.position = "absolute";
    css.left = "0";
    css.top = "0";
    css.width = "100%";
    css.height = "100%";
    css.display = "block";
    css.pointerEvents = "none";
    css.visibility = "hidden";
    try {
      var videoStyle = window.getComputedStyle ? window.getComputedStyle(video) : null;
      if (videoStyle) {
        if (videoStyle.objectFit) css.objectFit = videoStyle.objectFit;
        if (videoStyle.objectPosition) css.objectPosition = videoStyle.objectPosition;
      }
    } catch (error) { /* noop */ }

    var gl = null;
    try {
      gl = canvas.getContext("webgl", OVERLAY_CONTEXT_ATTRIBUTES);
    } catch (error) {
      gl = null;
    }
    if (!gl) return null;

    var program = null;
    var buffer = null;
    var texture = null;
    try {
      var vertexShader = compileOverlayShader(gl, gl.VERTEX_SHADER, OVERLAY_VERTEX);
      var fragmentShader = compileOverlayShader(gl, gl.FRAGMENT_SHADER, OVERLAY_FRAGMENT);
      if (!vertexShader || !fragmentShader) {
        releaseOverlayGl(gl);
        return null;
      }
      program = gl.createProgram();
      if (!program) {
        releaseOverlayGl(gl);
        return null;
      }
      gl.attachShader(program, vertexShader);
      gl.attachShader(program, fragmentShader);
      gl.linkProgram(program);
      try {
        gl.deleteShader(vertexShader);
        gl.deleteShader(fragmentShader);
      } catch (error) { /* noop */ }
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        try { gl.deleteProgram(program); } catch (error) { /* noop */ }
        releaseOverlayGl(gl);
        return null;
      }

      buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      var position = gl.getAttribLocation(program, "aPos");
      gl.enableVertexAttribArray(position);
      gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
      gl.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, "uTex"), 0);
      gl.activeTexture(gl.TEXTURE0);
      texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
    } catch (error) {
      try {
        if (buffer) gl.deleteBuffer(buffer);
        if (texture) gl.deleteTexture(texture);
        if (program) gl.deleteProgram(program);
      } catch (inner) { /* noop */ }
      releaseOverlayGl(gl);
      return null;
    }

    var overlay = {
      video: video,
      canvas: canvas,
      gl: gl,
      program: program,
      buffer: buffer,
      texture: texture,
      listeners: [],
      frameId: 0,
      rafId: 0,
      shown: false,
      alive: true,
      sizeDirty: true,
      lastBaseFilter: null
    };

    overlays.set(video, overlay);
    if (!ensureOverlayPlacement(overlay)) {
      overlays.delete(video);
      try {
        gl.deleteBuffer(buffer);
        gl.deleteTexture(texture);
        gl.deleteProgram(program);
      } catch (error) { /* noop */ }
      releaseOverlayGl(gl);
      return null;
    }

    var first = drawOverlay(overlay);
    if (first === "tainted" || first === "lost" || first === "dead") {
      destroyOverlay(video);
      overlayBlocked.add(video);
      log("WebGL 覆盖层首次绘制失败", first);
      return null;
    }

    var refresh = function () {
      if (!overlay.alive) return;
      var result = drawOverlay(overlay);
      if (result === "tainted" || result === "lost" || result === "dead") failOverlay(video, result);
    };
    var eventNames = ["loadeddata", "seeked", "play", "pause", "resize"];
    for (var i = 0; i < eventNames.length; i += 1) {
      try {
        video.addEventListener(eventNames[i], refresh, false);
        overlay.listeners.push([video, eventNames[i], refresh]);
      } catch (error) { /* noop */ }
    }
    var onLost = function (event) {
      try { if (event && event.preventDefault) event.preventDefault(); } catch (error) { /* noop */ }
      if (overlays.get(video) === overlay) failOverlay(video, "context-lost");
    };
    try {
      canvas.addEventListener("webglcontextlost", onLost, false);
      overlay.listeners.push([canvas, "webglcontextlost", onLost]);
    } catch (error) { /* noop */ }

    scheduleOverlayFrame(overlay);
    log("WebGL 覆盖层已挂载", video);
    return overlay;
  }

  /* ============================================================
   * ⑥ 调度层 —— video-dark.js 原样移植 + course-ai 适配
   * ------------------------------------------------------------
   * 相对插件的适配：
   *   a) selector 换成 CONFIG.selector（迷你播放器 video 没有
   *      data-theme-heavy，只写 [data-theme-heavy] 会漏）
   *   b) 基底 filter 取「inline 值 > computed 值」：应用只在
   *      brightness<1 时写 style.filter=brightness(Tt)，其余时刻该属性
   *      不存在；取 inline 能保证把 brightness(...) 原样拼回前缀
   *   c) entry 记录 applied/value，被外部覆盖时先还原再重挂，避免叠层
   *
   * PiP：主播放器带 disablePictureInPicture；即便触发，PiP 是原生窗口，
   *      CSS filter 对 PiP 画面必然无效 —— 机制上限，不做伪修复。
   * ============================================================ */
  function hasAppliedFilter(element, entry) {
    if (!element.style) return false;
    var current = element.style.getPropertyValue("filter");
    if (current !== entry.applied && current !== entry.value) return false;
    return element.style.getPropertyPriority("filter") === "important";
  }

  function restoreFilter(element, entry) {
    var style = element.style;
    if (!style) return;
    var current = style.getPropertyValue("filter");
    if (current !== entry.applied && current !== entry.value) return;
    try {
      if (entry.original) style.setProperty("filter", entry.original, entry.priority);
      else style.removeProperty("filter");
    } catch (error) { /* noop */ }
  }

  function effectForMode() {
    if (state.mode === "invert") return "invert(1)";
    return 'url("#' + FILTER.id + '")';
  }

  function applyEffect(element) {
    var style = element.style;
    if (!style) return false;

    if (state.mode === "paper" && !filterPresent()) {
      // filter 引用解析不到时元素会整体不渲染（变透明），必须先确认 defs 在文档里
      mountFilter();
      if (!filterPresent()) {
        log("filter 未就绪，跳过", element.tagName);
        return false;
      }
    }

    var original = style.getPropertyValue("filter");
    var priority = style.getPropertyPriority("filter");
    var computed = "";
    try {
      computed = window.getComputedStyle ? window.getComputedStyle(element).filter : "";
    } catch (error) {
      computed = "";
    }
    if (!computed || computed === "none") computed = "";
    var base = original || computed;
    var effect = effectForMode();
    var value = base ? base + " " + effect : effect;

    try {
      style.setProperty("filter", value, "important");
    } catch (error) {
      warn("写入 filter 失败", error);
      return false;
    }
    entries.set(element, {
      original: original,
      priority: priority,
      value: value,
      applied: style.getPropertyValue("filter"),
      mode: state.mode
    });
    return true;
  }

  function matchesSelector(node, selector) {
    try {
      return !!(node.matches && node.matches(selector));
    } catch (error) {
      return false;
    }
  }

  function collectsTargets() {
    var out = [];
    var seen = new Set();
    var nodes;
    try {
      nodes = document.querySelectorAll(CONFIG.selector);
    } catch (error) {
      nodes = [];
    }
    for (var i = 0; i < nodes.length; i += 1) {
      if (!seen.has(nodes[i])) {
        seen.add(nodes[i]);
        out.push(nodes[i]);
      }
    }
    if (CONFIG.filterHeavyContainers) {
      var heavy;
      try {
        heavy = document.querySelectorAll("[data-theme-heavy]");
      } catch (error) {
        heavy = [];
      }
      for (var j = 0; j < heavy.length; j += 1) {
        var container = heavy[j];
        if (seen.has(container)) continue;
        // 内部已有 video 的容器不再挂，否则和 video 叠一层滤镜
        try {
          if (container.querySelector && container.querySelector(CONFIG.selector)) continue;
        } catch (error) { /* noop */ }
        seen.add(container);
        out.push(container);
      }
    }
    return out;
  }

  function sync() {
    state.frame = 0;
    if (state.disposed) return;

    if (state.mode === "paper") mountFilter();

    var targets = collectsTargets();
    var targetSet = new Set(targets);

    styleObserver.disconnect();

    entries.forEach(function (entry, element) {
      // keep 三条件：模式仍是当初写入的那个、元素仍在选择器范围内、
      // 当前样式值仍是我们写的那个（没被外部覆盖）。
      // 缺 mode 这一条会在切模式时留下旧滤镜（applied 仍匹配 ⇒ 误判 keep）。
      var keep = state.mode !== "off" &&
        entry.mode === state.mode &&
        targetSet.has(element) &&
        hasAppliedFilter(element, entry);
      if (keep) return;
      restoreFilter(element, entry);
      entries.delete(element);
    });

    // ⑤b 覆盖层：先清掉不再符合条件的（换模式 / 元素离开选择器 / 已被移除），
    // 仍在用的检查一下位置（应用重排 DOM 后 canvas 可能不再紧跟 video）
    overlays.forEach(function (overlay, video) {
      if (state.mode !== "paper" || !targetSet.has(video) || !video.isConnected) {
        destroyOverlay(video);
      } else {
        ensureOverlayPlacement(overlay);
      }
    });

    for (var i = 0; i < targets.length; i += 1) {
      var element = targets[i];
      var overlayOn = overlays.has(element);
      var wantsOverlay = state.mode === "paper" && !overlayOn && isVideoNode(element) && !overlayBlocked.has(element);
      if (wantsOverlay && entries.has(element)) {
        // 先摘掉之前挂的 CSS 滤镜（比如从 SVG 回退切到覆盖层），否则两层叠在一起
        restoreFilter(element, entries.get(element));
        entries.delete(element);
      }
      if (wantsOverlay) {
        var started = null;
        try {
          started = startOverlay(element);
        } catch (error) {
          started = null;
          log("WebGL 覆盖层创建异常", error);
        }
        overlayOn = !!started;
      }
      if (state.mode !== "off" && !entries.has(element) && !overlayOn) applyEffect(element);
      if (!entries.has(element) || !CONFIG.watchAttributeOverrides) continue;
      try {
        styleObserver.observe(element, { attributes: true, attributeFilter: ["style"] });
      } catch (error) { /* noop */ }
    }

    if (state.mode === "off" && !CONFIG.keepFilterWhenOff) unmountFilter();

  }

  // 视口/DPR/全屏变化：只补一次 sync。sync 内部靠 hasAppliedFilter + entry.mode
  // 判断 keep，值没变就不会重写 style，所以对正常播放是零副作用；
  // 真正被外部清掉/改掉的情况才会重挂。
  var viewportSyncCount = 0;
  function onViewportChange() {
    if (state.disposed || !api.installed) return;
    if (state.mode === "off") return;
    viewportSyncCount += 1;
    overlays.forEach(function (overlay) { overlay.sizeDirty = true; });
    scheduleSync();
  }

  function scheduleSync() {
    if (state.disposed) return;
    if (state.frame) return;
    if (typeof window.requestAnimationFrame !== "function") {
      sync();
      return;
    }
    state.frame = window.requestAnimationFrame(sync);
  }

  function touchesTargets(node) {
    if (!node || node.nodeType !== 1) return false;
    if (matchesSelector(node, CONFIG.selector)) return true;
    try {
      return !!(node.querySelector && node.querySelector(CONFIG.selector));
    } catch (error) {
      return false;
    }
  }

  var treeObserver = new MutationObserver(function (records) {
    if (state.disposed) return;
    // ⑬ 外观面板可能在任何一次 DOM 增删里出现 / 消失：
    //   锚点（应用自己的「主题」分组）已被卸载 ⇒ 同步摘掉自己的节点，不留一帧孤儿；
    //   分组已挂 ⇒ 每批都查一次（快路径 O(1)）；
    //   分组未挂 ⇒ 只有「有新增节点」的批次才扫（没有新增节点，面板不可能出现）。
    if (CONFIG.appearance) {
      if (state.appearance && state.appearanceAnchor && !state.appearanceAnchor.isConnected) removeAppearance();
      if (state.appearance || hasAddedNodes(records)) scheduleAppearance();
    }
    for (var i = 0; i < records.length; i += 1) {
      var record = records[i];
      var added = record.addedNodes || [];
      var removed = record.removedNodes || [];
      var j;
      for (j = 0; j < added.length; j += 1) {
        if (touchesTargets(added[j])) {
          scheduleSync();
          return;
        }
      }
      for (j = 0; j < removed.length; j += 1) {
        if (touchesTargets(removed[j])) {
          scheduleSync();
          return;
        }
      }
    }
  });

  var styleObserver = new MutationObserver(function (records) {
    if (state.disposed) return;
    for (var i = 0; i < records.length; i += 1) {
      var target = records[i].target;
      var entry = entries.get(target);
      if (entry && !hasAppliedFilter(target, entry)) {
        scheduleSync();
        return;
      }
    }
  });

  // 主题守卫（v1.2.0：只跟随，不改写）。
  // 应用（小太阳 / 外观三张卡 / 命令面板）或系统（auto）改了 <html data-theme>
  // ⇒ 把内联底色换成对应颜色：切到深色不白闪，切回浅色也不被深底压着。
  // 这里绝不写 data-theme、绝不写 localStorage —— 主题归应用。
  // 界面语言变了之后的两次延时复查：应用可能先改 <html lang>、下一帧甚至更晚才改文案
  function queueLangRecheck() {
    var delays = [300, 1200];
    for (var i = 0; i < delays.length; i += 1) {
      appearanceCheckTimers.push(window.setTimeout(scheduleAppearance, delays[i]));
    }
  }

  var themeObserver = new MutationObserver(function (records) {
    if (state.disposed) return;
    for (var i = 0; i < records.length; i += 1) {
      // 界面语言变了 ⇒ 分组文字重排（重试额度重置，并补两次延时复查）
      if (records[i].attributeName === "lang") {
        appearanceRetry = 0;
        scheduleAppearance();
        queueLangRecheck();
      }
    }
    paintBootCanvas();
  });

  /* ============================================================
   * ⑦ 右下角 toast
   * ============================================================ */
  function ensureToast() {
    if (!document.body) return null;
    if (toastEl && toastEl.isConnected) return toastEl;
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.setAttribute("data-cai-dark", "toast");
      toastEl.setAttribute("role", "status");
      toastEl.setAttribute("aria-live", "polite");
      var css = toastEl.style;
      css.position = "fixed";
      css.right = String(CONFIG.toast.offsetRight) + "px";
      css.bottom = String(CONFIG.toast.offsetBottom) + "px";
      css.zIndex = "2147483647";
      css.padding = "8px 12px";
      css.borderRadius = "10px";
      css.border = "1px solid " + CONFIG.toast.border;
      css.background = CONFIG.toast.background;
      css.color = CONFIG.toast.color;
      css.font = "13px/1.45 " + CONFIG.toast.font;
      css.boxShadow = "0 8px 24px rgba(0,0,0,.45)";
      css.pointerEvents = "none";
      css.opacity = "0";
      css.transition = "opacity .16s ease";
      css.maxWidth = "320px";
      css.whiteSpace = "nowrap";
    }
    try {
      document.body.appendChild(toastEl);
    } catch (error) {
      return null;
    }
    return toastEl;
  }

  function toast(message) {
    if (!CONFIG.toast.enabled) return;
    var el = ensureToast();
    if (!el) return;
    el.textContent = message;
    if (toastHideTimer) {
      window.clearTimeout(toastHideTimer);
      toastHideTimer = 0;
    }
    try {
      el.style.opacity = "1";
    } catch (error) { /* noop */ }
    toastHideTimer = window.setTimeout(function () {
      toastHideTimer = 0;
      if (!toastEl) return;
      try {
        toastEl.style.opacity = "0";
      } catch (error) { /* noop */ }
    }, CONFIG.toast.durationMs);
  }

  // 界面语言跟随应用：<html lang>（bundle 的 XA() 写入 "en" / "zh-CN"）
  function lang() {
    var value = "";
    try {
      value = String(document.documentElement.lang || "").toLowerCase();
    } catch (error) {
      value = "";
    }
    return value.indexOf("en") === 0 ? "en" : "zh";
  }

  // 文案：分组里的措辞取自 BiliFocus 原版设置页（settings.html:80-83）
  //   「讲义暗色（自动）— 识别浅色纸面，提亮文字，尽量保留图片与彩色标记」
  //   「反色模式 — 整个视频直接反色，视频中的图片和人像也会反色」
  var I18N = {
    zh: {
      videoDark: "视频暗色",
      mode: "模式",
      paper: "讲义暗色",
      invert: "反色",
      off: "关闭",
      paperDesc: "识别视频里的浅色纸面讲义，转成深底浅字，尽量保留图片与彩色标记。",
      invertDesc: "整个视频直接反色，视频里的图片和人像也会反色。",
      offDesc: "不改视频画面，只保留界面主题。",
      hint: "用于白底课件、讲义视频，可随时按 Ctrl+Alt+D 切换。",
      toastPrefix: "视频暗色：",
      toastSuffix: " · Ctrl+Alt+D 切换"
    },
    en: {
      videoDark: "Video dark mode",
      mode: "Mode",
      paper: "Paper dark",
      invert: "Invert",
      off: "Off",
      paperDesc: "Detects light paper slides in the video and turns them dark with light text, keeping images and coloured marks where possible.",
      invertDesc: "Inverts the whole video; images and faces in the video are inverted too.",
      offDesc: "Leaves the video untouched; only the interface theme applies.",
      hint: "For white-board slides and handout videos. Ctrl+Alt+D switches at any time.",
      toastPrefix: "Video dark mode: ",
      toastSuffix: " · Ctrl+Alt+D to switch"
    }
  };

  function t(key) {
    var table = I18N[lang()] || I18N.zh;
    if (Object.prototype.hasOwnProperty.call(table, key)) return table[key];
    return Object.prototype.hasOwnProperty.call(I18N.zh, key) ? I18N.zh[key] : key;
  }

  function modeLabel(mode) {
    return t(mode === "invert" ? "invert" : (mode === "off" ? "off" : "paper"));
  }

  /* ============================================================
   * ⑧ 模式切换与持久化（cai-dark，不碰 course-ai-theme）
   * ============================================================ */
  function readStoredConfig() {
    var raw = readRaw(CONFIG.storageKey);
    if (!raw) return null;
    try {
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return null;
      return parsed;
    } catch (error) {
      return null;
    }
  }

  function persistConfig() {
    // v2：只剩 mode（v1.1.x 的 forceTheme 已退役；读到旧对象时忽略该字段即可）
    writeRaw(CONFIG.storageKey, JSON.stringify({ v: 2, mode: state.mode }));
  }

  function isValidMode(mode) {
    return CONFIG.modes.indexOf(mode) >= 0;
  }

  function setMode(mode, options) {
    var next = isValidMode(mode) ? mode : CONFIG.defaultMode;
    state.mode = next;
    if (!options || options.persist !== false) persistConfig();
    if (next === "paper") mountFilter();
    sync();
    scheduleAppearance();                // 外观面板里的选中态跟着变
    // 来自面板里的点击：选中态本身就是反馈，这一帧就同步，不等 rAF
    if (options && options.ui && state.appearance) syncAppearance(state.appearance);
    // options.ui = 改动来自「设置 → 外观」里的分段控件：选中态本身就是反馈，不再弹 toast
    if (!options || (options.quiet !== true && options.ui !== true)) {
      toast(t("toastPrefix") + modeLabel(next) + t("toastSuffix"));
    }
    return status();
  }

  function cycleMode() {
    var index = CONFIG.modes.indexOf(state.mode);
    if (index < 0) index = 0;
    return setMode(CONFIG.modes[(index + 1) % CONFIG.modes.length]);
  }

  // 【已退役，v1.2.0】主题归应用自己管（「外观 → 主题」+ 左下角小太阳）。
  // 保留函数只为兼容旧调用方（旧托盘 / 旧探针）：不持久化、不改主题、无提示。
  function setForceTheme() {
    return status();
  }

  /* ============================================================
   * ⑨ 快捷键
   * ============================================================ */
  function onKeyDown(event) {
    if (state.disposed || !event) return;
    var hot = CONFIG.hotkey;
    if (!!event.ctrlKey !== hot.ctrl) return;
    if (!!event.altKey !== hot.alt) return;
    if (!!event.shiftKey !== hot.shift) return;
    if (event.metaKey) return;
    var key = String(event.key || "").toLowerCase();
    var code = String(event.code || "");
    if (key !== hot.key && code !== "Key" + hot.key.toUpperCase()) return;
    try {
      event.preventDefault();
      event.stopPropagation();
    } catch (error) { /* noop */ }
    cycleMode();
  }

  /* ============================================================
   * ⑩ DOM 就绪
   * ============================================================ */
  // 就绪回调只跑一次：跑完（或 teardown）就把 DOMContentLoaded / load 监听与兜底定时器摘掉
  function unhookReady() {
    readyHooked = false;
    try {
      document.removeEventListener("DOMContentLoaded", runReadyQueue, true);
    } catch (error) { /* noop */ }
    try {
      window.removeEventListener("load", runReadyQueue, true);
    } catch (error) { /* noop */ }
    if (readyTimer) {
      window.clearTimeout(readyTimer);
      readyTimer = 0;
    }
  }

  function runReadyQueue() {
    if (!readyQueue.length) return;
    unhookReady();
    var queue = readyQueue.slice();
    readyQueue.length = 0;
    for (var i = 0; i < queue.length; i += 1) {
      try {
        queue[i]();
      } catch (error) {
        warn("就绪回调失败", error);
      }
    }
  }

  function whenReady(fn) {
    var ready = false;
    try {
      ready = document.readyState !== "loading" && !!document.body;
    } catch (error) {
      ready = false;
    }
    if (ready) {
      try {
        fn();
      } catch (error) {
        warn("立即执行失败", error);
      }
      return;
    }
    readyQueue.push(fn);
    if (readyHooked) return;
    readyHooked = true;
    try {
      document.addEventListener("DOMContentLoaded", runReadyQueue, true);
    } catch (error) { /* noop */ }
    try {
      window.addEventListener("load", runReadyQueue, true);
    } catch (error) { /* noop */ }
    // 兜底：万一 DOMContentLoaded 已错过（运行期补注入的极端情况）
    if (readyTimer) window.clearTimeout(readyTimer);
    readyTimer = window.setTimeout(runReadyQueue, 4000);
  }

  /* ============================================================
   * ⑬ 「设置 → 外观」里的「视频暗色」分组
   * ------------------------------------------------------------
   * 用户原话：「我不想要在这边（托盘）选择，我要你把那些选择放进外观里」。
   * 做法：在外观面板里、应用自己的「主题」分组后面插一个同款分组：
   *
   *   div.mb-7[data-cai-dark=appearance]
   *     ├ div.mb-2.flex.items-center.gap-1.px-4 > h3.ca-t-sm…      「视频暗色」
   *     └ 卡片（divide-y · rounded-2xl · border · bg-surface-card）
   *         ├ 行：标签「模式」+ 分段控件（讲义暗色 / 反色 / 关闭）
   *         └ 说明小字：当前模式的说明 + 快捷键提示
   *
   * 纪律：
   *   · 只用应用已编译的类名（_probe/css-facts.js 逐个核对过），不注入样式表；
   *     文案取自 BiliFocus 原版设置页。
   *   · 定位靠内容不靠序号：先找「浅色 / 深色 / 自动」三张主题卡，再取它们所在的
   *     分组；应用调整分组顺序也不会插错地方。
   *   · 面板被应用卸载（切分类 / 退出设置）时立刻摘掉自己的节点，不留孤儿；
   *     React 按自己的 fiber 增删节点，兄弟里多一个外来节点不影响它。
   *   · 语言跟随应用：<html lang>（en → 英文，其余 → 中文）。
   * ============================================================ */
  function hasAddedNodes(records) {
    for (var i = 0; i < records.length; i += 1) {
      if (records[i].addedNodes && records[i].addedNodes.length) return true;
    }
    return false;
  }

  function textOf(node) {
    try {
      return String(node.textContent || "").replace(/\s+/g, " ").trim();
    } catch (error) {
      return "";
    }
  }

  // 应用自己的三张主题卡文案（词典 settings.theme）
  function themeLabels() {
    return lang() === "en" ? ["Light", "Dark", "Auto"] : ["浅色", "深色", "自动"];
  }

  // 注入锚点 = 三张主题卡所在的分组（应用自己的 div.mb-7）；面板不在时返回 null
  function findThemeGroup() {
    var btns;
    try {
      btns = document.querySelectorAll("button[aria-pressed]");
    } catch (error) {
      return null;
    }
    var labels = themeLabels();
    // 按「父节点」归组：三张主题卡是同一个父节点下的直接子元素（真机 DOM：div.flex.gap-6）。
    // 不能拿「第一个文案命中的按钮」当锚 —— 应用别处也可能有文案是「自动」的
    // aria-pressed 按钮，那样会认错父节点、永远凑不齐三张。
    var buckets = [];
    for (var i = 0; i < btns.length; i += 1) {
      var index = labels.indexOf(textOf(btns[i]));
      if (index < 0) continue;
      var parent = btns[i].parentNode;
      if (!parent) continue;
      var bucket = null;
      for (var j = 0; j < buckets.length; j += 1) {
        if (buckets[j].parent === parent) { bucket = buckets[j]; break; }
      }
      if (!bucket) {
        bucket = { parent: parent, first: btns[i], seen: 0 };
        buckets.push(bucket);
      }
      bucket.seen |= 1 << index;
    }
    for (var k = 0; k < buckets.length; k += 1) {
      if (buckets[k].seen !== 7) continue;            // 三张卡不全 ⇒ 不是主题卡那一排
      if (!buckets[k].first.closest) continue;
      var group = buckets[k].first.closest("div.mb-7");
      if (!group) group = buckets[k].first.closest("div.divide-y");
      if (group && group.parentNode) return group;
    }
    return null;                                       // 外观面板不在
  }

  // 类名全部取自应用外观面板自己的分段控件（真机 DOM 原样抄来）
  var SEG_ON = "ca-touch-44 rounded-[5px] px-3 py-1 text-xs transition-colors bg-[var(--surface-card-hover)] font-medium text-[var(--text-strong)]";
  var SEG_OFF = "ca-touch-44 rounded-[5px] px-3 py-1 text-xs transition-colors text-[var(--text-muted)] hover:text-[var(--text-strong)]";

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function buildAppearance() {
    var group = el("div", "mb-7");
    group.setAttribute("data-cai-dark", "appearance");
    group.setAttribute("data-cai-lang", lang());

    var head = el("div", "mb-2 flex items-center gap-1 px-4");
    head.appendChild(el("h3", "ca-t-sm font-semibold text-[var(--text-muted)]", t("videoDark")));

    var card = el("div", "divide-y divide-[var(--border-faint)] overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-card)]");
    card.setAttribute("data-cai-dark", "appearance-card");

    var row = el("div", "flex min-h-[44px] flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3");
    var left = el("div", "min-w-[7em] flex-1");
    var wrap = el("div", "flex items-center gap-1");
    wrap.appendChild(el("label", "block text-sm font-medium tracking-[-0.01em] text-[var(--text-strong)]", t("mode")));
    left.appendChild(wrap);

    var right = el("div", "flex-none");
    var seg = el("div", "inline-flex rounded-md border border-[var(--border-subtle)] p-0.5");
    seg.setAttribute("role", "radiogroup");
    seg.setAttribute("aria-label", t("videoDark"));
    for (var i = 0; i < CONFIG.modes.length; i += 1) {
      var btn = el("button", SEG_OFF, t(CONFIG.modes[i]));
      btn.type = "button";
      btn.setAttribute("data-mode", CONFIG.modes[i]);
      btn.setAttribute("role", "radio");
      btn.setAttribute("aria-checked", "false");
      seg.appendChild(btn);
    }
    right.appendChild(seg);
    row.appendChild(left);
    row.appendChild(right);

    var desc = el("div", "px-4 py-3 text-xs leading-relaxed text-[var(--text-muted)]");
    desc.setAttribute("data-cai-dark", "appearance-desc");

    card.appendChild(row);
    card.appendChild(desc);
    group.appendChild(head);
    group.appendChild(card);

    group.addEventListener("click", onAppearanceClick);
    syncAppearance(group);
    return group;
  }

  // 选中态 + 说明文字跟 state.mode 走（幂等）
  function syncAppearance(group) {
    if (!group) return;
    var btns = group.querySelectorAll("button[data-mode]");
    for (var i = 0; i < btns.length; i += 1) {
      var on = btns[i].getAttribute("data-mode") === state.mode;
      var cls = on ? SEG_ON : SEG_OFF;          // 值没变就不写：这个函数每帧都可能跑
      if (btns[i].className !== cls) btns[i].className = cls;
      var checked = on ? "true" : "false";
      if (btns[i].getAttribute("aria-checked") !== checked) btns[i].setAttribute("aria-checked", checked);
    }
    if (group.getAttribute("data-cai-mode") !== state.mode) {
      group.setAttribute("data-cai-mode", state.mode);
      var desc = group.querySelector("[data-cai-dark=appearance-desc]");
      if (desc) desc.textContent = t(state.mode + "Desc") + " " + t("hint");
    }
  }

  function onAppearanceClick(event) {
    if (state.disposed || !state.appearance) return;
    var target = event.target;
    var btn = target && target.closest ? target.closest("button[data-mode]") : null;
    if (!btn || !state.appearance.contains(btn)) return;
    var next = btn.getAttribute("data-mode");
    if (next === state.mode) return;     // 点的就是当前项：不写存储、不重挂滤镜
    setMode(next, { ui: true });
  }

  function scheduleAppearance() {
    if (!CONFIG.appearance || state.disposed || !api.installed || !state.booted) return;
    if (appearanceFrame) return;
    if (typeof window.requestAnimationFrame !== "function") {
      ensureAppearance();
      return;
    }
    appearanceFrame = window.requestAnimationFrame(ensureAppearance);
  }

  function removeAppearance() {
    var node = state.appearance;
    state.appearance = null;
    state.appearanceAnchor = null;
    if (!node) return;
    try {
      node.removeEventListener("click", onAppearanceClick);
    } catch (error) { /* noop */ }
    try {
      node.remove();
    } catch (error) { /* noop */ }
  }

  function ensureAppearance() {
    appearanceFrame = 0;
    if (!CONFIG.appearance || state.disposed || !api.installed || !state.booted) return;

    var node = state.appearance;
    var anchor = state.appearanceAnchor;
    var sameLang = !node || node.getAttribute("data-cai-lang") === lang();
    // 快路径（绝大多数帧）：分组仍紧贴在锚点后面、语言没变 ⇒ 只同步选中态与文字
    if (node && anchor && sameLang && node.isConnected && anchor.isConnected &&
        node.parentNode === anchor.parentNode && node.previousElementSibling === anchor) {
      syncAppearance(node);
      return;
    }

    var group = findThemeGroup();
    if (!group) {
      // 语言刚切换：<html lang> 先变、应用下一帧才改文案 —— 这时找不到锚点不是「面板关了」，
      // 别急着摘（文案若是以 characterData 方式改的，treeObserver 收不到通知，摘了就挂不回来）。
      // 分组还连在文档上且语言确实变了 ⇒ 限次延时重试，超次再摘。
      if (node && node.isConnected && !sameLang && appearanceRetry < 4) {
        appearanceRetry += 1;
        if (!appearanceRetryTimer) {
          appearanceRetryTimer = window.setTimeout(function () {
            appearanceRetryTimer = 0;
            scheduleAppearance();
          }, 250);
        }
        return;
      }
      removeAppearance();               // 外观面板不在 ⇒ 摘掉自己的节点，不留孤儿
      return;
    }
    appearanceRetry = 0;
    if (node && (!node.isConnected || !sameLang)) {
      removeAppearance();               // 语言变了 ⇒ 整个重建（文字随语言走）
      node = null;
    }
    if (!node) node = buildAppearance();
    if (node.parentNode !== group.parentNode || node.previousElementSibling !== group) {
      group.parentNode.insertBefore(node, group.nextSibling);
    }
    state.appearance = node;
    state.appearanceAnchor = group;
    syncAppearance(node);
  }

  /* ============================================================
   * ⑭ openAppearance() —— 托盘「外观设置…」入口
   * ------------------------------------------------------------
   * 三步全走应用自己的点击路径（不碰它的 store）：
   *   ① 设置没开 ⇒ 点侧栏「设置」（展开态 aside.ca-side / 折叠态 nav.ca-rail 各一个）
   *   ② 没停在外观 ⇒ 点分类导航里的「外观」
   *   ③ 滚到「视频暗色」分组并把卡片高亮 1.2s
   * 每一步都要等 React 渲染，所以整体是异步的（50ms 轮询，3s 超时）；
   * 函数本身立即返回，由 pickOpen() 推进，失败只 console.warn 一条。
   * ============================================================ */
  var openState = null;
  var openResult = null;      // 最近一次 openAppearance() 的结果（status().appearance.open，供启动器回读）

  function findSettingsButton() {
    var label = lang() === "en" ? "Settings" : "设置";
    var list;
    try {
      list = document.querySelectorAll("aside.ca-side .ca-side-foot button.ca-side-item");
    } catch (error) {
      list = [];
    }
    var fallback = null;
    for (var i = 0; i < list.length; i += 1) {
      if (textOf(list[i]) === label) return list[i];
      if (!fallback) fallback = list[i];
    }
    // 侧栏底部的文字按钮只有「设置」这一个：文案对不上（将来改词典）也认它
    if (fallback) return fallback;
    // 折叠侧栏（nav.ca-rail）：按钮没有文字，认 data-tour="settings"；
    // 其它视图（如课程工作台）入口位置未知 ⇒ 退一步在全文里找同一个标记
    try {
      return document.querySelector('nav.ca-rail button[data-tour="settings"]') ||
        document.querySelector('[data-tour="settings"]');
    } catch (error) {
      return null;
    }
  }

  // 分类按钮的文案偶尔会被图标 / 角标撑长（真机是纯净的「外观」+ 一个 aria-hidden 的箭头），
  // 所以「完全相等」优先，「含这段文字且不太长」兜底 —— 不用 indexOf>=0 直接放行，
  // 否则「设置分类」这类标题也会被当成按钮命中。
  function categoryTextHit(text, label) {
    if (!text) return false;
    if (text === label) return true;
    return text.length <= label.length + 8 && text.indexOf(label) >= 0;
  }

  // 设置分类导航的两种真机形态（宽窗左侧 / 窄窗列表页），class 完全不同，
  // 唯一共同的可靠标记是「里面有一项叫『外观』」。侧栏自己的 nav.ca-side-group
  // （课程库 / 学习面板 / …）没有这一项，所以按文案挑 nav 不会误命中。
  function findCategoryNav() {
    var label = lang() === "en" ? "Appearance" : "外观";
    var list;
    try {
      list = document.querySelectorAll("nav");
    } catch (error) {
      list = [];
    }
    for (var i = 0; i < list.length; i += 1) {
      var buttons;
      try {
        buttons = list[i].querySelectorAll("button, a");
      } catch (error) {
        continue;
      }
      for (var j = 0; j < buttons.length; j += 1) {
        if (categoryTextHit(textOf(buttons[j]), label)) return list[i];
      }
    }
    // 回退：v1.2.0 之前只认这个选择器（宽窗），留着不吃亏
    try {
      return document.querySelector("nav.w-52");
    } catch (error) {
      return null;
    }
  }

  function findCategoryButton() {
    var label = lang() === "en" ? "Appearance" : "外观";
    var nav = findCategoryNav();
    if (!nav) return null;
    var list = nav.querySelectorAll("button, a");
    var near = null;
    for (var i = 0; i < list.length; i += 1) {
      var txt = textOf(list[i]);
      if (txt === label) return list[i];
      if (!near && categoryTextHit(txt, label)) near = list[i];
    }
    return near;
  }

  // 窄窗：设置以「二级页」打开（header.ca-view-header[data-level=secondary] 里一个返回按钮），
  // 这一层没有分类导航 —— 得先点「返回」退回分类列表，才能点「外观」。
  // 只在 secondary 头里找，避免命中别的视图（课程工作台等）自带的返回按钮。
  function findBackButton() {
    var label = lang() === "en" ? "Back" : "返回";
    var header;
    try {
      header = document.querySelector('header.ca-view-header[data-level="secondary"]');
    } catch (error) {
      header = null;
    }
    if (!header) return null;
    var list = header.querySelectorAll("button, a");
    for (var i = 0; i < list.length; i += 1) {
      var aria = String(list[i].getAttribute("aria-label") || "");
      if (aria.indexOf(label) >= 0) return list[i];
      if (textOf(list[i]) === label) return list[i];
    }
    // 真机上返回按钮是 header 里第一个 button.ca-icon-btn（无文字，靠 aria-label 认）
    return list.length ? list[0] : null;
  }

  // 开关类按钮的「已打开」态（真机：设置打开后侧栏按钮带 class active）
  function isPressed(btn) {
    if (!btn) return false;
    if ((" " + String(btn.className || "") + " ").indexOf(" active ") >= 0) return true;
    return btn.getAttribute("aria-pressed") === "true" || btn.getAttribute("aria-expanded") === "true";
  }

  function pickOpen(attempt) {
    if (openState !== attempt || state.disposed) return;
    attempt.tries += 1;

    if (!findThemeGroup()) {
      var settings = findSettingsButton();
      var settingsOpen = isPressed(settings);
      var cat = findCategoryButton();
      // 窄窗的二级页（设置 → 某一分类）里没有分类导航，要先退出到列表页。
      // 只在设置确实打开时才点「返回」：别的视图也有二级页头，误点会把用户退出当前页。
      var back = cat || !settingsOpen ? null : findBackButton();
      if (cat) {
        // 分类导航已在：第一次见到就点「外观」，之后每 500ms 补一回
        // （已停在外观时应用自己会忽略这次点击）
        if (attempt.catAt === undefined || attempt.tries - attempt.catAt >= 10) {
          attempt.catAt = attempt.tries;
          try { cat.click(); } catch (error) { /* noop */ }
        }
      } else if (back) {
        // 返回到分类列表就够，不必每帧都点（点多了会退到设置首页）
        if (attempt.backAt === undefined || attempt.tries - attempt.backAt >= 10) {
          attempt.backAt = attempt.tries;
          try { back.click(); } catch (error) { /* noop */ }
        }
      } else {
        // 入口暂时找不到不立刻判失败（应用可能还没渲染完）：记一笔，等到超时再定原因
        if (!settings) attempt.noEntry = true;
        // 「设置」是开关钮：设置已开时再点会关掉 ⇒ 只在没有分类导航时点、每 500ms 一回，
        // 且按钮已是「打开」态（带 active / aria-pressed=true…）时不点
        if (settings && (attempt.setAt === undefined || attempt.tries - attempt.setAt >= 10) && !settingsOpen) {
          attempt.setAt = attempt.tries;
          try { settings.click(); } catch (error) { /* noop */ }
        }
      }
      if (attempt.tries >= 60) {
        var why = attempt.noEntry && !findSettingsButton() ? "no-settings-entry" : "timeout";
        warn("openAppearance: 没能打开外观面板（" + why + "，tries=" + attempt.tries + "）");
        openResult = { ok: false, note: why, tries: attempt.tries };
        openState = null;
        return;
      }
      attempt.timer = window.setTimeout(function () { pickOpen(attempt); }, 50);
      return;
    }

    openState = null;
    ensureAppearance();                  // 面板已在 ⇒ 立刻挂分组（不等下一帧）
    var node = state.appearance;
    openResult = { ok: !!node, note: node ? null : "group-not-mounted", tries: attempt.tries };
    if (!node) {
      warn("openAppearance: 外观面板在，但分组没挂上");
      return;
    }
    try {
      node.scrollIntoView({ block: "center" });
    } catch (error) {
      try { node.scrollIntoView(); } catch (inner) { /* noop */ }
    }
    var card = node.querySelector("[data-cai-dark=appearance-card]");
    if (!card) return;
    try {
      card.style.setProperty("box-shadow", "0 0 0 3px var(--accent)", "important");
    } catch (error) {
      return;
    }
    if (revealTimer) window.clearTimeout(revealTimer);
    revealTimer = window.setTimeout(function () {
      revealTimer = 0;
      try {
        card.style.removeProperty("box-shadow");
      } catch (error) { /* noop */ }
    }, 1200);
  }

  function openAppearance() {
    // 上一次还没走完：作废它（身份检查本就会让它空转一回，这里连定时器一起清掉）
    if (openState && openState.timer) {
      window.clearTimeout(openState.timer);
      openState.timer = 0;
    }
    // 已卸载：如实回「没排队」，不能留一个永远不会推进的 pending
    if (state.disposed || !api.installed) {
      openState = null;
      openResult = { ok: false, note: "not-installed", tries: 0 };
      return { ok: false, queued: false, booted: !!state.booted, note: "not-installed" };
    }
    var attempt = { tries: 0 };
    openState = attempt;
    openResult = { ok: null, note: "pending", tries: 0 };
    pickOpen(attempt);
    return { ok: true, queued: true, booted: !!state.booted };
  }

  /* ============================================================
   * ⑪ 对外 API
   * ============================================================ */
  function countVideos() {
    var count = 0;
    entries.forEach(function (_entry, element) {
      if (isVideoNode(element)) count += 1;
    });
    overlays.forEach(function (_overlay, video) {
      if (isVideoNode(video)) count += 1;
    });
    return count;
  }

  function status() {
    var root = htmlEl();
    var inlineBg = "";
    if (root) {
      try {
        inlineBg = root.style.getPropertyValue("background-color") || "";
      } catch (error) {
        inlineBg = "";
      }
    }
    return {
      ok: true,
      enabled: state.mode !== "off",
      mode: state.mode,
      modes: CONFIG.modes.slice(),
      videos: countVideos(),
      targets: entries.size + overlays.size,
      overlays: overlays.size,
      filterId: FILTER.id,
      filterMounted: filterPresent(),
      svgRoot: !!(svgRoot && svgRoot.isConnected),
      engine: state.mode === "invert" ? "invert" : (state.mode === "off" ? "none" : (overlays.size > 0 ? "paper-gl" : "paper-v4")),
      // —— 主题（v1.2.0：以下全部只读，脚本不抢主题）——
      theme: root ? root.getAttribute("data-theme") : null,   // <html data-theme> 的原值
      appTheme: currentTheme(),                               // 当前实际主题（dark | light）
      themePreference: readRaw(CONFIG.appThemeKey),           // 应用自己的偏好原值（null = 从未设置）
      // themeForced（沿用旧语义）= 本次会话是否写过 course-ai-theme。
      // v1.2.0 只有「播种」一种写法：偏好原为 null → dark，仅此一次。
      themeForced: state.themeWrittenByUs,
      themeSeeded: state.themeWrittenByUs,
      // 兼容字段：v1.1.x 的「强制主题」已退役，恒为 false（旧探针不致读到 undefined）
      themeEnforced: false,
      preferenceRewritten: state.themeWrittenByUs,
      forceThemeSwitch: false,
      themeOwner: "app",
      // bootBackground  = 是否启用了内联启动底色
      // bootBackgroundColor = 最近一次画上去的颜色（随实际主题变）
      // inlineBg        = 当前 <html> 上实实在在写着的那条内联值（探针直接比对此）
      bootBackground: CONFIG.bootBackground,
      bootBackgroundColor: state.canvasColor,
      inlineBg: inlineBg,
      // —— 「设置 → 外观」里的「视频暗色」分组 ——
      appearance: {
        enabled: !!CONFIG.appearance,
        mounted: !!(state.appearance && state.appearance.isConnected),
        mode: state.appearance ? state.appearance.getAttribute("data-cai-mode") : null,
        lang: state.appearance ? state.appearance.getAttribute("data-cai-lang") : null,
        // open = 最近一次 openAppearance() 的结果：ok true 已定位 / false 失败（note 说明原因）/ null 还没调用
        open: openResult ? { ok: openResult.ok, note: openResult.note, tries: openResult.tries } : null
      },
      installed: !!api.installed,
      disposed: state.disposed,
      booted: !!state.booted,
      // viewportSyncs = 因 resize / orientationchange / fullscreenchange 触发的补挂次数。
      // 正常播放该值为 0；拖窗口、缩放、进出全屏会涨。用来判定保险有没有白跑。
      viewportSyncs: viewportSyncCount,
      version: CONFIG.version
    };
  }

  function reapply() {
    if (state.disposed) install();
    else {
      // 已在运行：不碰 <html data-theme>（归应用），只补底色、滤镜、分组
      paintBootCanvas();                  // 被外部清掉时补回；值没变则不重写
      scheduleCanvasRelease();
      if (state.mode === "paper") mountFilter();
      sync();
      ensureAppearance();
    }
    return status();
  }

  function teardown() {
    state.disposed = true;
    if (state.frame && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(state.frame);
    }
    state.frame = 0;
    try {
      treeObserver.disconnect();
    } catch (error) { /* noop */ }
    try {
      styleObserver.disconnect();
    } catch (error) { /* noop */ }
    try {
      themeObserver.disconnect();
    } catch (error) { /* noop */ }
    // ⑬ 摘掉外观分组与高亮定时器（观察者已断开，不会再挂回来）
    removeAppearance();
    if (appearanceFrame && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(appearanceFrame);
    }
    appearanceFrame = 0;
    if (openState && openState.timer) {
      window.clearTimeout(openState.timer);
      openState.timer = 0;
    }
    openState = null;
    openResult = null;
    if (revealTimer) {
      window.clearTimeout(revealTimer);
      revealTimer = 0;
    }
    if (appearanceRetryTimer) {
      window.clearTimeout(appearanceRetryTimer);
      appearanceRetryTimer = 0;
    }
    for (var ti = 0; ti < appearanceCheckTimers.length; ti += 1) {
      window.clearTimeout(appearanceCheckTimers[ti]);
    }
    appearanceCheckTimers.length = 0;
    appearanceRetry = 0;
    // 就绪回调一并作废（没跑的话）；reapply 会重新排队
    readyQueue.length = 0;
    unhookReady();
    try {
      if (bootObserver) bootObserver.disconnect();
    } catch (error) { /* noop */ }
    var restored = 0;
    entries.forEach(function (entry, element) {
      restoreFilter(element, entry);
      restored += 1;
    });
    entries.clear();
    destroyAllOverlays();
    overlayBlocked.clear();
    unmountFilter();
    if (toastEl) {
      try {
        toastEl.remove();
      } catch (error) { /* noop */ }
      toastEl = null;
    }
    if (toastHideTimer) {
      window.clearTimeout(toastHideTimer);
      toastHideTimer = 0;
    }
    try {
      window.removeEventListener("keydown", onKeyDown, true);
    } catch (error) { /* noop */ }
    try {
      window.removeEventListener("resize", onViewportChange, { passive: true });
      window.removeEventListener("orientationchange", onViewportChange, { passive: true });
      document.removeEventListener("fullscreenchange", onViewportChange, true);
      document.removeEventListener("webkitfullscreenchange", onViewportChange, true);
    } catch (error) { /* noop */ }
    restoreTheme();
    if (CONFIG.clearStoredConfigOnTeardown) removeRaw(CONFIG.storageKey);
    state.observersOn = false;
    state.priorAppTheme = undefined;
    viewportSyncCount = 0;
    api.installed = false;
    log("teardown 完成，还原元素数", restored);
    return { ok: true, restored: restored };
  }

  var api = {
    version: CONFIG.version,
    installed: false,
    config: CONFIG,
    status: status,
    setMode: setMode,
    cycle: cycleMode,
    setForceTheme: setForceTheme,
    openAppearance: openAppearance,
    reapply: reapply,
    teardown: teardown,
    toast: toast
  };

  /* ============================================================
   * ⑫ 启动
   * ------------------------------------------------------------
   * 顺序按实测时序排：
   *   1. 记录安装前原值（此时 localStorage 可读，documentElement 可能为 null）
   *   2. 播种：偏好从未设置才写一次 localStorage["course-ai-theme"]=dark（实测 dt=0 可用）
   *   3. documentElement 若已存在 → 立刻写 data-theme + 内联底色；
   *      否则在 document 上挂 MutationObserver 等它出现（实测 1ms 内）
   *   4. DOM 就绪后再插 SVG、挂 filter、装观察者、装快捷键
   * ============================================================ */
  var bootObserver = null;

  function bootPaint() {
    var applied = applyHtmlTheme();
    var painted = paintBootCanvas();
    return applied || painted;
  }

  function install() {
    state.disposed = false;
    api.installed = true;

    // ① 记录安装前原值（此时 localStorage 可读，documentElement 可能为 null）
    if (state.priorAppTheme === undefined) state.priorAppTheme = readRaw(CONFIG.appThemeKey);
    var root = htmlEl();
    if (state.priorHtmlTheme === undefined) {
      state.priorHtmlTheme = root ? root.getAttribute("data-theme") : null;
    }

    var stored = readStoredConfig();
    if (stored && isValidMode(stored.mode)) state.mode = stored.mode;

    // ② 播种（不依赖 DOM，document-start 就能完成）：偏好从未设置 → dark，仅此一次
    seedThemePreference();

    // ③ 预应用 <html data-theme>（应用自己的有效主题）+ 内联底色；
    //    documentElement 不存在时用 document 上的观察者兜底
    if (!bootPaint()) {
      if (!bootObserver) {
        bootObserver = new MutationObserver(function () {
          if (bootPaint()) {
            bootObserver.disconnect();
            bootObserver = null;
            if (state.mode === "paper") mountFilter();
            scheduleSync();
          }
        });
      }
      try {
        bootObserver.observe(document, { childList: true, subtree: true });
      } catch (error) {
        log("boot observer 挂载失败", error);
      }
    } else {
      scheduleCanvasRelease();
    }

    // ④ DOM 就绪后：应用随即挂载 ⇒ 主题交给它；脚本挂滤镜、观察者、外观分组
    whenReady(function () {
      if (state.disposed) return;
      state.booted = true;                // 从这一刻起 <html data-theme> 归应用，脚本不再写
      if (state.mode === "paper") mountFilter();
      sync();

      if (!state.observersOn) {
        state.observersOn = true;
        try {
          treeObserver.observe(document.documentElement || document, {
            childList: true,
            subtree: true
          });
        } catch (error) { /* noop */ }
        try {
          themeObserver.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ["data-theme", "lang"]
          });
        } catch (error) { /* noop */ }
        try {
          window.addEventListener("keydown", onKeyDown, true);
        } catch (error) { /* noop */ }
        if (CONFIG.syncOnResize) {
          try {
            window.addEventListener("resize", onViewportChange, { passive: true });
            window.addEventListener("orientationchange", onViewportChange, { passive: true });
          } catch (error) { /* noop */ }
        }
        if (CONFIG.syncOnFullscreenChange) {
          try {
            document.addEventListener("fullscreenchange", onViewportChange, true);
            document.addEventListener("webkitfullscreenchange", onViewportChange, true);
          } catch (error) { /* noop */ }
        }
      }

      // 样式表已生效；这里【不】撤内联底色 —— 撤了等于把白闪窗口还回去，
      // 而且应用后续重渲染、切换主题时还会再出现同样的窗口期。
      // 只在被外部清掉时补回来，颜色随当前实际主题。
      paintBootCanvas();
      scheduleCanvasRelease();
      ensureAppearance();
      log("就绪", status());
    });
  }

  try {
    window.__CAI_DARK__ = api;
  } catch (error) { /* noop */ }

  install();
})();
