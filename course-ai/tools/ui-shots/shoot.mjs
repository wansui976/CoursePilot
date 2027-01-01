#!/usr/bin/env node
/**
 * 界面截图：vite dev + 本机 Chrome（headless）+ 伪造 Tauri IPC，按场景逐页截图。
 *
 *   pnpm shots                              # 全部场景，桌面，浅色+深色
 *   pnpm shots --scenes home,workbench      # 只拍指定场景
 *   pnpm shots --device phone --theme dark  # 设备：desktop | phone | tablet | all（以上三种）
 *   pnpm shots --device platforms           # 按 iOS / Android / Windows 真实身份模拟（含横屏）
 *   pnpm shots --engine webkit              # 用 WebKit 渲染（= macOS / iOS 的 WKWebView 内核；
 *                                           #   原生控件外观等只在 WebKit 出现的问题）。首次先
 *                                           #   node_modules/.bin/playwright-core install webkit
 *   pnpm shots --out /tmp/shots             # 默认输出到 ui-shots/（已忽略）
 *   pnpm shots --update-baseline            # 拍完把这批图存为基准（ui-shots-baseline/，已忽略）
 *   pnpm shots --compare [--threshold 0.5]  # 拍完与基准逐像素比对，变化超过 0.5% 的列出并出差异图
 *   pnpm shots --audit                      # 顺带做布局审计（如图标被挤成独占一行），问题列在最后
 *   pnpm shots --audit --long-names         # 课名、讲名、知识点名都换成特别长的，看哪里被挤坏
 *                                           #   （按原名找东西的几个场景会失败，不用管）
 *   pnpm shots --lecture-video              # 示例课放一段现场生成的课件视频（要 ffmpeg），官网 / README 的图这样拍
 *
 * 端口 1420 已有 dev server 就复用，否则自己起一个、结束时关掉。
 * 有场景失败或页面抛错时以非零码退出；未处理的 IPC 命令会列出来，便于补假数据。
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { compareWithBaseline, updateBaseline } from "./compare.mjs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright-core";
import { installLongNames, installMockIpc } from "./mock-ipc.mjs";
import { scenes, useLectureVideo } from "./scenes.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BASE = "http://localhost:1420/";

const IOS_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const IPAD_UA =
  "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const ANDROID_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/129.0.0.0 Mobile Safari/537.36";
const ANDROID_TABLET_UA =
  "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/129.0.0.0 Safari/537.36";
const WINDOWS_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36 Edg/129.0.0.0";

const touch = { isMobile: true, hasTouch: true };

/**
 * 各机型的安全区（CSS 像素）。浏览器里 env(safe-area-inset-*) 恒为 0，不补的话刘海、灵动岛、
 * 状态栏、手势条和挖孔一概看不出来——横屏左右分栏钻进挖孔下面就是这样漏掉的。
 * 页面的 --safe-* 取 env() 与 --native-inset-* 的较大值，这里把真机的值写进后者。
 * iPhone 取刘海机（12–14），iPad 取状态栏 + 主屏指示条；Android 是 Pixel 模拟器上实测的值。
 */
const SAFE_AREAS = {
  iphone: { top: 47, right: 0, bottom: 34, left: 0 },
  "iphone-landscape": { top: 0, right: 47, bottom: 21, left: 47 },
  ipad: { top: 24, right: 0, bottom: 20, left: 0 },
  "phone-se": { top: 20, right: 0, bottom: 0, left: 0 },
  "phone-se-landscape": { top: 0, right: 0, bottom: 0, left: 0 },
  "phone-narrow": { top: 32, right: 0, bottom: 24, left: 0 },
  "phone-max": { top: 59, right: 0, bottom: 34, left: 0 },
  "fold-open": { top: 28, right: 0, bottom: 24, left: 0 },
  "ipad-landscape": { top: 24, right: 0, bottom: 20, left: 0 },
  android: { top: 51, right: 0, bottom: 24, left: 0 },
  "android-landscape": { top: 28, right: 0, bottom: 24, left: 52 },
  "android-tablet": { top: 24, right: 0, bottom: 24, left: 0 },
};

/** kind 决定场景里走哪套导航（desktop = 侧栏/rail，phone/tablet = 底部 Tab 的入口判断在场景里按可见性做）。 */
const DEVICES = {
  desktop: { kind: "desktop", viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 },
  // 大屏外接显示器：看内容在宽窗口里是靠左还是居中、行是不是拉得太长。
  wide: { kind: "desktop", viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
  // 笔记本上开得比较小的窗口：课程页工具条换行、空状态的按钮靠下，浮层最容易出界。
  "desktop-small": { kind: "desktop", viewport: { width: 1000, height: 655 }, deviceScaleFactor: 2 },
  // 13 寸笔记本（16:10）：官网的图按这个拍，缩到 980px 宽字还看得清，视频也不挤成一条。
  laptop: { kind: "desktop", viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 },
  phone: { kind: "phone", viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, ...touch },
  tablet: { kind: "tablet", viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, ...touch },
  // —— 按真实平台身份模拟（UA + 触屏 + 横竖屏），走到 iOS / Android / Windows 专属分支 ——
  iphone: { kind: "phone", viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, userAgent: IOS_UA, ...touch },
  "iphone-landscape": { kind: "phone", viewport: { width: 844, height: 390 }, deviceScaleFactor: 3, userAgent: IOS_UA, ...touch },
  ipad: { kind: "tablet", viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, userAgent: IPAD_UA, ...touch },
  "ipad-landscape": { kind: "tablet", viewport: { width: 1180, height: 820 }, deviceScaleFactor: 2, userAgent: IPAD_UA, ...touch },
  android: { kind: "phone", viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, userAgent: ANDROID_UA, ...touch },
  "android-landscape": { kind: "phone", viewport: { width: 915, height: 412 }, deviceScaleFactor: 2.625, userAgent: ANDROID_UA, ...touch },
  "android-tablet": { kind: "tablet", viewport: { width: 800, height: 1280 }, deviceScaleFactor: 2, userAgent: ANDROID_TABLET_UA, ...touch },
  windows: { kind: "desktop", viewport: { width: 1366, height: 768 }, deviceScaleFactor: 1.25, userAgent: WINDOWS_UA },
  // —— 不同屏幕比例：小而矮（SE）、极窄（折叠屏外屏）、大屏（Pro Max）、折叠屏展开（近方形）——
  "phone-se": { kind: "phone", viewport: { width: 375, height: 667 }, deviceScaleFactor: 2, userAgent: IOS_UA, ...touch },
  "phone-narrow": { kind: "phone", viewport: { width: 344, height: 882 }, deviceScaleFactor: 3, userAgent: ANDROID_UA, ...touch },
  "phone-max": { kind: "phone", viewport: { width: 430, height: 932 }, deviceScaleFactor: 3, userAgent: IOS_UA, ...touch },
  "fold-open": { kind: "tablet", viewport: { width: 673, height: 841 }, deviceScaleFactor: 2.625, userAgent: ANDROID_TABLET_UA, ...touch },
  "phone-se-landscape": { kind: "phone", viewport: { width: 667, height: 375 }, deviceScaleFactor: 2, userAgent: IOS_UA, ...touch },
};

const DEVICE_GROUPS = {
  all: ["desktop", "phone", "tablet"],
  ratios: ["phone-se", "phone-se-landscape", "phone-narrow", "phone-max", "fold-open", "iphone-landscape", "ipad-landscape"],
  platforms: ["iphone", "iphone-landscape", "ipad", "ipad-landscape", "android", "android-landscape", "android-tablet", "windows"],
};

function parseArgs(argv) {
  const opts = {
    scenes: null,
    device: "desktop",
    theme: "both",
    out: resolve(ROOT, "ui-shots"),
    baseline: resolve(ROOT, "ui-shots-baseline"),
    engine: "chromium",
    updateBaseline: false,
    compare: false,
    threshold: 0.5,
  };
  for (let i = 0; i < argv.length; i++) {
    const [key, inline] = argv[i].split("=");
    if (key === "--update-baseline") {
      opts.updateBaseline = true;
      continue;
    }
    if (key === "--audit") {
      opts.audit = true;
      continue;
    }
    if (key === "--compare") {
      opts.compare = true;
      continue;
    }
    if (key === "--long-names") {
      opts.longNames = true;
      continue;
    }
    if (key === "--lecture-video") {
      opts.lectureVideo = true;
      continue;
    }
    const value = inline ?? argv[++i];
    if (key === "--scenes") opts.scenes = value.split(",").filter(Boolean);
    else if (key === "--device") opts.device = value;
    else if (key === "--theme") opts.theme = value;
    else if (key === "--engine") opts.engine = value;
    else if (key === "--out") opts.out = resolve(value);
    else if (key === "--baseline") opts.baseline = resolve(value);
    else if (key === "--threshold") opts.threshold = Number(value);
    else if (key !== "--") throw new Error(`未知参数 ${key}`);
  }
  return opts;
}

/** 在页面里跑：等媒体就绪、再等所有滚动容器的位置连续几次不变（文稿「跟随」是平滑滚动，
 *  截到半路的话两次截图就对不上）。各最多等 3 秒。 */
async function waitForScrollIdle() {
  // 先等媒体就绪：播放器在 loadedmetadata 时才跳到上次进度，文稿据此才开始跟随滚动。
  for (let i = 0; i < 30; i++) {
    const media = [...document.querySelectorAll("video, audio")];
    if (media.every((el) => el.readyState >= 1)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 300));
  const positions = () =>
    [document.scrollingElement, ...document.querySelectorAll("*")]
      .filter((el) => el && el.scrollHeight > el.clientHeight)
      .map((el) => `${el.scrollTop},${el.scrollLeft}`)
      .join("|");
  let last = positions();
  let stable = 0;
  for (let i = 0; i < 30 && stable < 3; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const now = positions();
    stable = now === last ? stable + 1 : 0;
    last = now;
  }
}

/**
 * 在页面里跑的布局审计，查两类问题：
 *   1. 图标（svg，预设样式是 display:block）和文字并排放在非 flex / grid 容器里——图标会
 *      独占一行，把文字挤到下面、把卡片撑高；
 *   2. 写了 Tailwind 显示类却没生效（被未分层的全局规则压掉）；
 *   3. 文字被裁掉却没有省略号；
 *   4. 文字与背景对比度过低（< 3:1）；
 *   5. 原生外观的下拉框与带步进箭头的数字输入框（在 WebKit 里是系统旧式外观）；
 *   6. 可点的控件伸进了模拟出来的安全区（刘海、挖孔、状态栏、手势条底下）。
 * 返回问题元素的简短描述。
 */
function auditLayout() {
  const issues = [];
  const describe = (el) => {
    const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
    const cls = typeof el.className === "string" ? el.className.split(/\s+/).slice(0, 3).join(".") : "";
    return `<${el.tagName.toLowerCase()}${cls ? "." + cls : ""}> "${text}"`;
  };
  for (const svg of document.querySelectorAll("svg")) {
    const parent = svg.parentElement;
    const svgStyle = getComputedStyle(svg);
    if (!parent || svgStyle.display !== "block") continue;
    // 绝对定位的图标（下拉箭头、角标）不参与排版，不会挤占文字。
    if (svgStyle.position === "absolute" || svgStyle.position === "fixed") continue;
    const rect = svg.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const display = getComputedStyle(parent).display;
    if (/flex|grid/.test(display)) continue;
    const hasText = [...parent.childNodes].some(
      (node) =>
        (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) ||
        (node.nodeType === Node.ELEMENT_NODE && node !== svg && getComputedStyle(node).display.startsWith("inline") && node.textContent.trim()),
    );
    if (hasText) issues.push(describe(parent));
  }
  // 第二类：元素上写了 Tailwind 的显示类（flex / grid / hidden …），实际 display 却不是——
  // 说明被某条未分层的全局规则压掉了（未分层规则优先于 @layer utilities）。
  // 带变体前缀的（sm:flex、data-[…]:hidden）依赖状态，不判。
  const DISPLAY = {
    flex: "flex",
    "inline-flex": "inline-flex",
    grid: "grid",
    "inline-grid": "inline-grid",
    block: "block",
    "inline-block": "inline-block",
    hidden: "none",
  };
  for (const el of document.querySelectorAll("[class]")) {
    if (typeof el.className !== "string") continue;
    // 标签页、对话框里暂时收起的面板本来就会 display:none（hidden 属性 / Radix 的
    // data-state="inactive"），不算「显示类被压掉」。
    if (el.closest("[hidden], [inert], [data-state='inactive']")) continue;
    const classes = el.className.split(/\s+/);
    if (classes.some((c) => /:(flex|inline-flex|grid|inline-grid|block|inline-block|inline|hidden|contents|table)$/.test(c))) continue;
    const wanted = classes.filter((c) => c in DISPLAY);
    if (wanted.length !== 1) continue;
    // inline-flex 与 flex（inline-grid 与 grid）只差外层是行内还是块级，内部排版相同；
    // 而 flex / grid 容器的子项本来就会被「块级化」。两者都按同一种算。
    const outerless = (d) => d.replace(/^inline-(flex|grid)$/, "$1");
    let parent = el.parentElement;
    while (parent && getComputedStyle(parent).display === "contents") parent = parent.parentElement;
    let expected = outerless(DISPLAY[wanted[0]]);
    if (parent && /flex|grid/.test(getComputedStyle(parent).display) && expected === "inline-block") {
      expected = "block";
    }
    const actual = outerless(getComputedStyle(el).display);
    if (actual !== expected) {
      issues.push(`${describe(el)} 写了 ${wanted[0]}，实际 display:${actual}`);
    }
  }
  // 第零类：横向溢出——整页能左右拖动，或元素伸出屏幕右边（不在横向滚动容器里）。
  // 窄屏、横屏、折叠屏最常见，截图里伸出去的那截看不见，只能靠量。
  const vw = document.documentElement.clientWidth;
  if (document.documentElement.scrollWidth > vw + 1) {
    issues.push(`整页横向溢出（内容宽 ${document.documentElement.scrollWidth}px，屏宽 ${vw}px）`);
  }
  const scrollsX = (node) => {
    for (let p = node.parentElement; p; p = p.parentElement) {
      const o = getComputedStyle(p).overflowX;
      if (o === "auto" || o === "scroll" || o === "hidden" || o === "clip") return true;
    }
    return false;
  };
  for (const el of document.querySelectorAll("body *")) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1 || rect.right <= vw + 2) continue;
    const style = getComputedStyle(el);
    if (style.position === "fixed" || style.visibility === "hidden") continue;
    if (scrollsX(el)) continue;
    issues.push(`${describe(el)} 伸出屏幕右边 ${Math.round(rect.right - vw)}px`);
  }
  // 第零类之一：上下滚的整栏内容比栏宽——能左右晃，或右边被切掉一截。浏览器把
  // overflow-y: auto 的横向也算成 auto，上面那条会把整页都当成「在横向滚动容器里」放过，所以单独量。
  // 只看占了大半个屏宽、真的在上下滚的；代码块、表格这类有意横着滚的不在内。
  for (const el of document.querySelectorAll("body *")) {
    if (el.scrollWidth <= el.clientWidth + 1 || el.scrollHeight <= el.clientHeight + 1) continue;
    const style = getComputedStyle(el);
    if (style.overflowY !== "auto" && style.overflowY !== "scroll") continue;
    if (style.overflowX !== "auto" && style.overflowX !== "scroll") continue;
    if (el.clientWidth < vw * 0.6) continue;
    const edge = el.getBoundingClientRect().left + el.clientLeft + el.clientWidth;
    let widest = null;
    for (const child of el.querySelectorAll("*")) {
      const right = child.getBoundingClientRect().right;
      if (right > edge + 1 && (!widest || right >= widest.right)) widest = { child, right };
    }
    issues.push(
      `${describe(el)} 上下滚的一栏能左右拖（多出 ${el.scrollWidth - el.clientWidth}px` +
        `${widest ? `，撑宽的是 ${describe(widest.child)}` : ""}）`,
    );
  }
  // 第零类之二：触屏上的点按目标太小（< 28px 见方），手指点不准。
  if (matchMedia("(pointer: coarse)").matches) {
    for (const el of document.querySelectorAll("button, a[href], [role='button'], [role='tab'], input[type='checkbox']")) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) continue;
      if (el.closest("[hidden], [inert], [aria-hidden='true']")) continue;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.opacity === "0") continue;
      // 用伪元素向外扩了点按区域的（.ca-hit-expand 等）按扩过的大小算。
      const after = getComputedStyle(el, "::after");
      const expanded = after.content !== "none" && after.position === "absolute";
      const grow = expanded ? Math.max(0, -2 * parseFloat(after.top) || 0) : 0;
      // 伪元素直接写了宽高的（开关的 44×44 居中热区）按它的大小算。
      const afterW = expanded ? parseFloat(after.width) || 0 : 0;
      const afterH = expanded ? parseFloat(after.height) || 0 : 0;
      if (Math.max(rect.width + grow, afterW) >= 28 || Math.max(rect.height + grow, afterH) >= 28) continue;
      // 勾选框包在 label 里时，label（连同它向外扩的伪元素）才是点按区。
      const label = el.closest("label");
      if (label) {
        const box = label.getBoundingClientRect();
        const la = getComputedStyle(label, "::after");
        const lg = la.content !== "none" && la.position === "absolute" ? -2 * parseFloat(la.top) || 0 : 0;
        if (box.width + lg >= 28 || box.height + lg >= 28) continue;
      }
      if (rect.width + grow < 28 && rect.height + grow < 28) {
        issues.push(`${describe(el)} 点按目标太小（${Math.round(rect.width)}×${Math.round(rect.height)}）`);
      }
    }
  }
  // 第三类：文字被裁掉却没有省略号（overflow 隐藏、不换行、内容超宽、没设 ellipsis），
  // 看上去像字被生生切掉一截。
  for (const el of document.querySelectorAll("body *")) {
    const style = getComputedStyle(el);
    if (style.overflowX !== "hidden" && style.overflowX !== "clip") continue;
    if (style.whiteSpace !== "nowrap" || style.textOverflow === "ellipsis") continue;
    const ownText = [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
    if (!ownText) continue;
    const rect = el.getBoundingClientRect();
    // sr-only 等仅供读屏的文字本来就被裁成 1px，不算。
    if (rect.width <= 1 || rect.height <= 1) continue;
    if (el.scrollWidth > el.clientWidth + 1) issues.push(`${describe(el)} 文字被截断却没有省略号`);
  }
  // 第三类之二：文字被挤成一字一行——容器给的宽度不到两个字，几个字竖着往下排
  // （手机批量选择的「已选 3 项」就这样过）。三个字以上、排成三行以上才算，
  // 免得把本来就窄的数字、图标旁的短标签算进来。
  for (const el of document.querySelectorAll("body *")) {
    const text = [...el.childNodes]
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => n.textContent)
      .join("")
      .replace(/\s+/g, "");
    if ([...text].length < 3) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) continue;
    const style = getComputedStyle(el);
    if (style.writingMode.startsWith("vertical")) continue;
    const fontSize = parseFloat(style.fontSize);
    const lineHeight = parseFloat(style.lineHeight) || fontSize * 1.2;
    if (rect.width < fontSize * 2.2 && rect.height >= lineHeight * 2.8) {
      issues.push(`${describe(el)} 文字被挤成一字一行（宽 ${Math.round(rect.width)}px）`);
    }
  }
  // 第四类：文字与背景对比度过低（< 3:1）。背景取最近的不透明底色；途中遇到渐变或
  // 图片背景就跳过（算不准）。禁用态与仅供读屏的文字不算。
  // 计算样式里的颜色可能是 oklab()/oklch()/color-mix() 等：画到 1px 画布上再读回 RGBA，
  // 任何写法都能统一换算（只认 rgb() 的话会跳过这层背景，误判对比度）。
  const probe = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const parseColor = (value) => {
    if (!value || value === "transparent") return [0, 0, 0, 0];
    probe.clearRect(0, 0, 1, 1);
    probe.fillStyle = "rgba(0,0,0,0)";
    probe.fillStyle = value;
    probe.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const luminance = ([r, g, b]) => {
    const ch = (v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  };
  const backgroundOf = (el) => {
    for (let node = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.backgroundImage !== "none") return null;
      const color = parseColor(style.backgroundColor);
      if (color && color[3] >= 0.95) return color;
      if (color && color[3] > 0.05) return null;
    }
    return [255, 255, 255, 1];
  };
  for (const el of document.querySelectorAll("body *")) {
    const ownText = [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
    if (!ownText || el.closest("[disabled], [aria-disabled='true']")) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) continue;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden") continue;
    // 自动隐藏的控件（如播放器控制条）是祖先透明：沿途累乘透明度，看不见的不算。
    let opacity = 1;
    for (let node = el; node && opacity >= 0.9; node = node.parentElement) {
      opacity *= Number(getComputedStyle(node).opacity);
    }
    if (opacity < 0.9) continue;
    const fg = parseColor(style.color);
    const bg = backgroundOf(el);
    if (!fg || !bg || fg[3] < 0.9) continue;
    const [l1, l2] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
    const ratio = (l1 + 0.05) / (l2 + 0.05);
    if (ratio < 3) issues.push(`${describe(el)} 对比度 ${ratio.toFixed(2)}:1`);
  }
  // 第五类：可见的原生外观下拉框。WebKit（macOS / iOS）会把它画成系统灰色弹出按钮，
  // 与应用的扁平控件不搭——应改用 ui/select 的 Select / GhostSelect。
  // 第六类：模板化装饰——装饰性渐变 / 光晕与星星图标（应用的视觉原则：颜色只表达含义）。
  // 进度条、滑块的「已完成 / 未完成」两段是硬分界的纯色，不算装饰，按元素排除。
  // 有含义的渐变（如自定义颜色的色轮）在元素上写 data-allow-gradient 放行。
  // 设计规范里点了名的实物质感也放行：荧光笔划痕（.ca-mark）、笔记纸张的格线（纸张里的段落）、
  // 课桌的窗和摊开的笔记本（CLAUDE.md「实物质感只用在固定的几处」）。
  const fillTrack = (el) =>
    el.matches(
      'input[type="range"], .ca-slider, .course-video-progress, .course-video-volume, [data-allow-gradient], ' +
        '.ca-mark, .ca-paper-sheet, .ca-paper-sheet *, .ca-desk-window-bars, .ca-notebook-page, .ca-shelf, .ca-shelf-end, .ca-shelf-book, .ca-cardbox-pack, .ca-scratch, .ca-exam-board',
    );
  for (const el of document.querySelectorAll("body *")) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1 || fillTrack(el)) continue;
    const image = getComputedStyle(el).backgroundImage;
    if (image && image.includes("gradient(")) {
      issues.push(`${describe(el)} 用了装饰性渐变`);
    }
  }
  // 第七类：强调色用量。强调色只给每屏的主操作，用多了就是模板感：
  //   - 实色强调色块（按钮、徽标这类面积够大的底色）一屏超过 2 个；
  //   - 强调色文字（链接、状态、标签）一屏超过 8 处。
  // 细进度条、滑块的已完成段不算（高度不到 12px）。确实需要的写 data-allow-accent 放行。
  const appRoot = document.querySelector(".ca-app") ?? document.documentElement;
  const accentValue = getComputedStyle(appRoot).getPropertyValue("--accent").trim();
  const accentTextValue = getComputedStyle(appRoot).getPropertyValue("--accent-text").trim();
  if (accentValue) {
    const same = (a, b) => a && b && a[3] > 0.9 && Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) < 9;
    const accentRgb = parseColor(accentValue);
    const accentTextRgb = accentTextValue ? parseColor(accentTextValue) : null;
    const shown = (el) => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) return null;
      if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) return null;
      if (el.closest("[data-allow-accent], [disabled], [aria-hidden='true']")) return null;
      // 开关的「开」态和角标本来就用强调色：它们是状态/计数，不是一屏里的主操作按钮，
      // 计进来只会让每个带开关的设置页都误报。
      if (el.closest(".ca-switch, .ca-bottom-tab-badge")) return null;
      let opacity = 1;
      for (let node = el; node && opacity >= 0.9; node = node.parentElement) {
        opacity *= Number(getComputedStyle(node).opacity);
      }
      return opacity < 0.9 ? null : rect;
    };
    const solid = [];
    const texts = [];
    for (const el of document.querySelectorAll("body *")) {
      const style = getComputedStyle(el);
      if (same(parseColor(style.backgroundColor), accentRgb)) {
        const rect = shown(el);
        if (rect && rect.height >= 12 && rect.width >= 12) solid.push(el);
      }
      const ownText = [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
      if (ownText && (same(parseColor(style.color), accentTextRgb) || same(parseColor(style.color), accentRgb))) {
        if (shown(el)) texts.push(el);
      }
    }
    // 嵌套的只算最外层（按钮里的 span 与按钮同色，不重复计）。
    const outermost = (list) => list.filter((el) => !list.some((other) => other !== el && other.contains(el)));
    const solidBlocks = outermost(solid);
    const accentTexts = outermost(texts);
    if (solidBlocks.length > 2) {
      issues.push(
        `一屏有 ${solidBlocks.length} 个实色强调色块（主操作最多 1–2 个）：${solidBlocks.slice(0, 4).map(describe).join("、")}`,
      );
    }
    if (accentTexts.length > 8) {
      issues.push(
        `一屏有 ${accentTexts.length} 处强调色文字（状态、标签改用灰阶）：${accentTexts.slice(0, 4).map(describe).join("、")}`,
      );
    }
  }
  // 第八类：外层裁切容器（overflow: hidden）比自己的框高，里面又有滚动区。多半是滚动区没有定位，
  // 里面绝对定位的东西（sr-only 这类）挂到了外层、把它撑高：看不出来，但 scrollIntoView 会连外层
  // 一起滚走，页头被推出屏幕、底下空一截，用户还滚不回来。滚动区加 relative 就好。
  for (const el of document.querySelectorAll("body *")) {
    if (el.clientHeight < 200 || el.scrollHeight - el.clientHeight < 40) continue;
    if (getComputedStyle(el).overflowY !== "hidden") continue;
    const scroller = [...el.querySelectorAll("*")].find(
      (child) => /auto|scroll/.test(getComputedStyle(child).overflowY) && child.scrollHeight > child.clientHeight + 40,
    );
    if (!scroller) continue;
    const bottom = el.getBoundingClientRect().bottom + 40;
    const escaped = [...scroller.querySelectorAll("*")].find(
      (child) =>
        getComputedStyle(child).position === "absolute" &&
        child.offsetParent &&
        !scroller.contains(child.offsetParent) &&
        child.getBoundingClientRect().bottom > bottom,
    );
    if (escaped) issues.push(`${describe(el)} 被里面绝对定位的 ${describe(escaped)} 撑高（${el.scrollHeight}/${el.clientHeight}），会被连带滚走：滚动区 ${describe(scroller)} 加 relative`);
  }
  // 第九类：手机上浮着的助手按钮压住了别的按钮，而那块内容又滚不动——浮球只在往下读时收起，
  // 这时用户怎么都点不到（横屏的脑图「重新生成」就这样过）。
  for (const launcher of document.querySelectorAll('[data-tour="assistant"]')) {
    const ball = launcher.getBoundingClientRect();
    if (getComputedStyle(launcher).position !== "fixed" || ball.width === 0 || launcher.dataset.tucked) continue;
    for (const el of document.querySelectorAll("button, a[href], input, select, textarea, [role=button]")) {
      if (el === launcher) continue;
      const rect = el.getBoundingClientRect();
      const [x, y] = [rect.left + rect.width / 2, rect.top + rect.height / 2];
      if (rect.width <= 1 || x < ball.left || x > ball.right || y < ball.top || y > ball.bottom) continue;
      // 只算确实被它盖着的（不是被别的层遮住、或压根没显示的）。
      const stack = document.elementsFromPoint(x, y);
      const under = stack.findIndex((node) => el.contains(node));
      const over = stack.findIndex((node) => launcher.contains(node));
      if (over < 0 || under < 0 || under > over + 6) continue;
      let node = el.parentElement;
      while (node && !(/auto|scroll/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 24)) node = node.parentElement;
      if (!node) issues.push(`${describe(el)} 被助手浮球压住，又滚不开`);
    }
  }
  // 第十类：能滚的列表被挤得几乎看不见（矮屏上弹层里的列表被别的行压到 0 高，或被外层裁掉），
  // 单行省略的字被压扁成半行。外面还有能滚的一层时不算——往下滚就看得到。
  const visibleHeight = (el) => {
    const rect = el.getBoundingClientRect();
    let [top, bottom] = [rect.top, rect.bottom];
    for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
      const overflow = getComputedStyle(node).overflowY;
      if (/auto|scroll/.test(overflow) && node.scrollHeight > node.clientHeight + 4) return null;
      if (overflow === "visible") continue;
      const clip = node.getBoundingClientRect();
      top = Math.max(top, clip.top);
      bottom = Math.min(bottom, clip.bottom);
    }
    return bottom - top;
  };
  for (const el of document.querySelectorAll("body *")) {
    if (el instanceof SVGElement || el.matches("textarea, [contenteditable]") || el.closest(".sr-only, [aria-hidden=true]")) continue;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden") continue;
    if (/auto|scroll/.test(style.overflowY) && el.clientWidth > 80 && el.scrollHeight > el.clientHeight + 40) {
      const seen = visibleHeight(el);
      if (seen !== null && seen < 64) issues.push(`${describe(el)} 能滚的一块只露出 ${Math.max(0, Math.round(seen))}px`);
    }
    if (style.textOverflow === "ellipsis" && el.clientWidth > 24 && el.textContent.trim() && el.clientHeight > 0 && el.clientHeight < parseFloat(style.fontSize) * 0.9) {
      issues.push(`${describe(el)} 这行字被压扁到 ${el.clientHeight}px`);
    }
  }
  // 第十一类：按钮、输入框伸出了裁掉它的那一层（窄面板里一行放不下，最右边的「×」被挤出去一截）。
  // 能左右滑的一排不算——滑过去就看得到。
  for (const el of document.querySelectorAll("button, a[href], input, select, textarea, [role=button]")) {
    if (el.closest(".sr-only, [aria-hidden=true]")) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8 || getComputedStyle(el).visibility === "hidden") continue;
    // 铺满窗口的那一层（全屏播放器）外面的裁不到它，查到它为止。
    let fixed = false;
    for (let node = el.parentElement; node && node !== document.body && !fixed; node = node.parentElement) {
      const { overflowX: overflow, position } = getComputedStyle(node);
      fixed = position === "fixed";
      if (overflow === "visible") continue;
      if (/auto|scroll/.test(overflow) && node.scrollWidth > node.clientWidth + 1) break;
      const clip = node.getBoundingClientRect();
      const out = Math.max(rect.right - clip.right, clip.left - rect.left);
      if (out > 2 && rect.left < clip.right && rect.right > clip.left) {
        issues.push(`${describe(el)} 被 ${describe(node)} 裁掉 ${Math.round(out)}px`);
        break;
      }
    }
  }
  for (const icon of document.querySelectorAll("svg.lucide-sparkles, svg.lucide-wand-sparkles, svg.lucide-wand-2")) {
    const rect = icon.getBoundingClientRect();
    if (rect.width > 1 && rect.height > 1) issues.push(`${describe(icon.parentElement ?? icon)} 用了星星图标`);
  }
  for (const input of document.querySelectorAll('input[type="number"]')) {
    const rect = input.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) continue;
    const appearance = getComputedStyle(input).appearance;
    if (appearance && appearance !== "textfield" && appearance !== "none") {
      issues.push(`${describe(input)} 数字输入框带原生步进箭头（appearance:${appearance}）`);
    }
  }
  for (const select of document.querySelectorAll("select")) {
    const style = getComputedStyle(select);
    const rect = select.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1 || Number(style.opacity) < 0.05) continue;
    const appearance = style.appearance || style.webkitAppearance;
    if (appearance && appearance !== "none") {
      issues.push(`${describe(select)} 是原生外观的下拉框（appearance:${appearance}）`);
    }
  }
  // 第六类：可点的控件伸进了安全区（刘海、灵动岛、挖孔、状态栏、手势条底下）。安全区取模拟
  // 真机时写进的 --native-inset-*（浏览器里 env() 恒为 0）；桌面上全是 0，不查。
  //   - 在伸进去的那一块取个点，看最上层是不是它自己：被滚动容器裁掉、被底栏盖住的不算；
  //   - 盖满整屏的遮罩（点空白处关闭）本来就铺在安全区里，不算；
  //   - 滚动列表里的项目滚一下就能离开安全区，不算；但列表滚到底以后最后几项仍压在
  //     底部安全区里（滚动区没留够底部内边距），算。
  const inset = (side) =>
    parseFloat(document.documentElement.style.getPropertyValue(`--native-inset-${side}`)) || 0;
  const safe = { top: inset("top"), right: inset("right"), bottom: inset("bottom"), left: inset("left") };
  if (safe.top || safe.right || safe.bottom || safe.left) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const bands = {
      上: { left: 0, top: 0, right: vw, bottom: safe.top },
      下: { left: 0, top: vh - safe.bottom, right: vw, bottom: vh },
      左: { left: 0, top: 0, right: safe.left, bottom: vh },
      右: { left: vw - safe.right, top: 0, right: vw, bottom: vh },
    };
    const CONTROLS =
      'button, a[href], input, textarea, select, [role="button"], [role="tab"], [role="menuitem"], [role="slider"]';
    const scrollable = (el) => {
      const overflowY = getComputedStyle(el).overflowY;
      return (overflowY === "auto" || overflowY === "scroll") && el.scrollHeight > el.clientHeight + 1;
    };
    const scrollerOf = (el) => {
      for (let p = el.parentElement; p; p = p.parentElement) if (scrollable(p)) return p;
      return null;
    };
    const intrusions = (el) => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) return [];
      if (rect.width >= vw - 1 && rect.height >= vh - 1) return [];
      const hits = [];
      for (const [name, band] of Object.entries(bands)) {
        const left = Math.max(rect.left, band.left);
        const right = Math.min(rect.right, band.right);
        const top = Math.max(rect.top, band.top);
        const bottom = Math.min(rect.bottom, band.bottom);
        if (right - left < 2 || bottom - top < 2) continue;
        const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
        if (!hit || (hit !== el && !el.contains(hit))) continue;
        hits.push({ name, depth: Math.round(name === "上" || name === "下" ? bottom - top : right - left) });
      }
      return hits;
    };
    const label = (hits) => hits.map(({ name, depth }) => `${name} ${depth}px`).join("、");
    for (const el of document.querySelectorAll(CONTROLS)) {
      const scroller = scrollerOf(el);
      const hits = intrusions(el).filter(({ name }) => {
        if (!scroller) return true;
        if (name === "下") return false; // 往下还能滚的，下面单独按「滚到底」查
        if (name === "上") return scroller.scrollTop <= 0;
        return true;
      });
      if (hits.length) issues.push(`${describe(el)} 伸进安全区（${label(hits)}）`);
    }
    if (safe.bottom) {
      for (const scroller of document.querySelectorAll("body *")) {
        if (!scrollable(scroller)) continue;
        const rect = scroller.getBoundingClientRect();
        if (rect.bottom <= vh - safe.bottom + 1 || rect.height <= 1) continue;
        const before = scroller.scrollTop;
        scroller.scrollTo({ top: scroller.scrollHeight, behavior: "instant" });
        for (const el of scroller.querySelectorAll(CONTROLS)) {
          if (scrollerOf(el) !== scroller) continue;
          const hits = intrusions(el).filter(({ name }) => name === "下");
          if (hits.length) issues.push(`${describe(el)} 列表滚到底仍压在底部安全区（${label(hits)}）`);
        }
        scroller.scrollTo({ top: before, behavior: "instant" });
      }
    }
  }
  return [...new Set(issues)];
}

async function serverUp() {
  try {
    return (await fetch(BASE)).ok;
  } catch {
    return false;
  }
}

/** 没有现成 dev server 就起一个；返回关闭函数（复用现成的则什么都不做）。 */
async function ensureServer() {
  if (await serverUp()) return () => {};
  const vite = spawn(resolve(ROOT, "node_modules/.bin/vite"), ["--port", "1420", "--strictPort"], {
    cwd: ROOT,
    stdio: "ignore",
  });
  // 截图进程被中断（Ctrl+C、超时被杀）时 finally 不会执行：在这里兜底关掉自己起的 vite，
  // 否则它会成为孤儿进程一直占着 1420，`pnpm tauri dev` 起不来。
  const stop = () => {
    if (vite.exitCode === null) vite.kill();
  };
  process.once("exit", stop);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => {
      stop();
      process.exit(130);
    });
  }
  for (let i = 0; i < 60; i++) {
    if (await serverUp()) return stop;
    await new Promise((r) => setTimeout(r, 500));
  }
  vite.kill();
  throw new Error("dev server 30 秒内没起来");
}

const opts = parseArgs(process.argv.slice(2));
const devices = opts.device.split(",").flatMap((name) => DEVICE_GROUPS[name] ?? [name]);
const themes = opts.theme === "both" ? ["light", "dark"] : [opts.theme];
for (const device of devices) if (!DEVICES[device]) throw new Error(`未知设备 ${device}`);
const unknownScenes = (opts.scenes ?? []).filter((name) => !scenes.some((s) => s.name === name));
if (unknownScenes.length) throw new Error(`未知场景 ${unknownScenes.join(", ")}`);

mkdirSync(opts.out, { recursive: true });
const stopServer = await ensureServer();
if (!["chromium", "webkit"].includes(opts.engine)) throw new Error(`未知引擎 ${opts.engine}`);
// Chromium 用本机 Chrome（免下载）；WebKit 用 Playwright 自带的构建。
const browser =
  opts.engine === "webkit"
    ? await webkit.launch({ headless: true })
    : await chromium.launch(
        // 没装 Chrome 的环境（如 CI 容器）可用 CHROME_PATH 指向任意 Chromium 可执行文件。
        process.env.CHROME_PATH
          ? { executablePath: process.env.CHROME_PATH, headless: true }
          : { channel: "chrome", headless: true },
      );
const failures = [];
const pageErrors = new Set();
const unknownCmds = new Set();
let count = 0;
const shotNames = [];
const auditIssues = new Set();

try {
  for (const device of devices) {
    for (const theme of themes) {
      const selected = scenes.filter(
        (s) =>
          (s.devices ?? ["desktop"]).includes(DEVICES[device].kind) &&
          (!opts.scenes || opts.scenes.includes(s.name)),
      );
      for (const scene of selected) {
        // 每个场景一个全新上下文：localStorage 不跨场景残留（列表视图、助手展开等偏好
        // 会写进存储，带到下一个场景就会挡住按钮或换掉布局）。
        const contextOptions = { ...DEVICES[device] };
        delete contextOptions.kind; // 只是给场景用的分类，不是 Playwright 的上下文选项
        const context = await browser.newContext({ ...contextOptions, locale: "zh-CN" });
        await context.addInitScript(installMockIpc, { theme, safeArea: SAFE_AREAS[device] ?? null });
        if (opts.longNames) await context.addInitScript(installLongNames);
        const page = await context.newPage();
        page.on("pageerror", (error) => pageErrors.add(String(error)));
        page.on("console", (msg) => {
          if (msg.type() === "error") pageErrors.add(msg.text());
        });
        const shot = async (suffix) => {
          await page.waitForTimeout(700); // 等入场动画与异步封面落定
          await page.evaluate(waitForScrollIdle);
          const name = [opts.engine === "webkit" ? "webkit" : "", device, theme, scene.name, suffix]
            .filter(Boolean)
            .join("-");
          // 停掉动画（无限循环的直接取消、有限的快进到终态），同一界面两次截图才逐像素一致。
          await page.screenshot({ path: resolve(opts.out, `${name}.png`), animations: "disabled" });
          shotNames.push(`${name}.png`);
          if (opts.audit) {
            for (const issue of await page.evaluate(auditLayout)) auditIssues.add(`${name}: ${issue}`);
          }
          count++;
        };
        try {
          if (opts.lectureVideo) await useLectureVideo(page, opts.out);
          await page.goto(BASE, { waitUntil: "networkidle" });
          await scene.run({ page, shot, device, kind: DEVICES[device].kind, theme, out: opts.out });
        } catch (error) {
          failures.push(`${device}/${theme}/${scene.name}: ${String(error).split("\n").slice(0, 14).join(" | ")}`);
        }
        for (const cmd of (await page.evaluate(() => window.__unknownCmds ?? []).catch(() => []))) unknownCmds.add(cmd);
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
  stopServer();
}

console.log(`截图 ${count} 张 → ${opts.out}`);
if (unknownCmds.size) console.log(`未处理的 IPC 命令（返回了空值）：${[...unknownCmds].sort().join(", ")}`);
if (failures.length) console.log(`场景失败：\n  ${failures.join("\n  ")}`);
if (pageErrors.size) console.log(`页面错误：\n  ${[...pageErrors].slice(0, 10).join("\n  ")}`);
if (opts.audit) {
  console.log(
    auditIssues.size
      ? `布局审计发现 ${auditIssues.size} 处问题：\n  ${[...auditIssues].join("\n  ")}`
      : "布局审计：没有发现问题",
  );
}
let regressions = 0;
if (opts.updateBaseline) {
  console.log(`已把 ${updateBaseline(shotNames, opts.out, opts.baseline)} 张存为基准 → ${opts.baseline}`);
}
if (opts.compare) {
  const { changed, missing, compared } = compareWithBaseline(
    shotNames,
    opts.out,
    opts.baseline,
    opts.threshold / 100,
  );
  console.log(`与基准比对 ${compared} 张（阈值 ${opts.threshold}%）`);
  if (missing.length) console.log(`没有基准（先跑 --update-baseline）：${missing.join(", ")}`);
  if (changed.length) {
    console.log(`有变化（差异图在 ${resolve(opts.out, "diff")}）：`);
    for (const { name, ratio } of changed.sort((a, b) => b.ratio - a.ratio)) {
      console.log(`  ${(ratio * 100).toFixed(2).padStart(6)}%  ${name}`);
    }
  } else if (compared) {
    console.log("全部与基准一致");
  }
  regressions = changed.length;
}
process.exitCode = failures.length || pageErrors.size || regressions ? 1 : 0;
