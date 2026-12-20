import { invoke } from "@tauri-apps/api/core";
import { isAndroid } from "@/lib/platform";

type Insets = { top: number; right: number; bottom: number; left: number };

const SIDES = ["top", "right", "bottom", "left"] as const;

/**
 * 把 Android 系统栏占掉的边距写进 `--native-inset-*`，CSS 里的 `--safe-*` 取它和
 * `env(safe-area-inset-*)` 的较大值。
 *
 * targetSdk 35 起 Android 强制全面屏，页面画到状态栏和导航栏下面；而 WebView 的
 * `env(safe-area-inset-*)` 只报挖孔、不报系统栏——底部导航被手势条压住，没有挖孔的
 * 机器上页头还会钻进状态栏。iOS 的 env() 本来就准，不需要这一步。
 */
export async function applyNativeInsets(target?: HTMLElement) {
  if (!isAndroid()) return;
  // 播放器全屏后 300ms 补取一次边距；这时页面可能已经拆掉了（测试环境跑完就拆），
  // 没有 document 就什么都不做，别抛出一个没人接的错误。
  const root = target ?? (typeof document === "undefined" ? null : document.documentElement);
  if (!root) return;
  try {
    const insets = await invoke<Insets>("plugin:mobile-files|system_bar_insets");
    for (const side of SIDES) {
      root.style.setProperty(`--native-inset-${side}`, `${Math.max(0, insets[side] ?? 0)}px`);
    }
  } catch {
    // 拿不到就保持 0：退回只用 env()，至少不会比现在更糟。
  }
}

/** 启动时取一次，转屏 / 窗口变化时重取（横屏时导航栏会换到侧边）。 */
export function startNativeInsets() {
  if (!isAndroid()) return;
  void applyNativeInsets();
  window.addEventListener("resize", () => void applyNativeInsets());
}

/**
 * 现在 `--safe-*` 算出来是多少像素。`--safe-*` 是 max(env(...), var(...))，custom property 的
 * computed value 还是没算过的 token 串（parseFloat 只会得到 NaN）：借一个带内边距的临时元素
 * 让浏览器算成像素。
 */
export function measureSafeInsets(): Insets {
  const zero = { top: 0, right: 0, bottom: 0, left: 0 };
  if (typeof document === "undefined" || !document.body) return zero;
  const probe = document.createElement("div");
  probe.style.cssText =
    "position:fixed;left:-9999px;top:-9999px;width:0;height:0;visibility:hidden;pointer-events:none;" +
    "padding:var(--safe-top) var(--safe-right) var(--safe-bottom) var(--safe-left)";
  document.body.appendChild(probe);
  const style = getComputedStyle(probe);
  const insets = {
    top: Number.parseFloat(style.paddingTop) || 0,
    right: Number.parseFloat(style.paddingRight) || 0,
    bottom: Number.parseFloat(style.paddingBottom) || 0,
    left: Number.parseFloat(style.paddingLeft) || 0,
  };
  probe.remove();
  return insets;
}
