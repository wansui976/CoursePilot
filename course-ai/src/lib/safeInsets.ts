/**
 * 屏幕安全区（刘海 / 灵动岛 / 挖孔 / 系统栏）的像素值，给要自己算位置的浮层用。
 *
 * --safe-* 是 max(env(...), var(...))，custom property 的 computed value 还是没算过的
 * token 串（parseFloat 只会得到 NaN）。借一个带内边距的临时元素让浏览器算成像素。
 * 转屏会改变刘海在哪一侧，窗口一变就重新量。
 */
export type Insets = { top: number; right: number; bottom: number; left: number };

let cachedInsets: Insets | null = null;

export function screenInsets(): Insets {
  if (cachedInsets) return cachedInsets;
  const zero = { top: 0, right: 0, bottom: 0, left: 0 };
  if (typeof document === "undefined" || !document.body) return zero;
  const probe = document.createElement("div");
  probe.style.cssText =
    "position:fixed;left:-9999px;top:-9999px;width:0;height:0;visibility:hidden;pointer-events:none;" +
    "padding:var(--safe-top) var(--safe-right) var(--safe-bottom) var(--safe-left)";
  document.body.appendChild(probe);
  const style = getComputedStyle(probe);
  cachedInsets = {
    top: Number.parseFloat(style.paddingTop) || 0,
    right: Number.parseFloat(style.paddingRight) || 0,
    bottom: Number.parseFloat(style.paddingBottom) || 0,
    left: Number.parseFloat(style.paddingLeft) || 0,
  };
  probe.remove();
  return cachedInsets;
}

if (typeof window !== "undefined") {
  window.addEventListener("resize", () => {
    cachedInsets = null;
  });
}

/**
 * 跟着光标弹出的小浮层横向落在哪：贴着光标左边，右边放不下就往左挪，两边都让开安全区。
 * 太宽放不下时靠左（安全区内）。
 */
export function clampLeft(left: number, width: number, margin: number): number {
  const insets = screenInsets();
  const min = margin + insets.left;
  const max = window.innerWidth - insets.right - margin - width;
  return Math.max(min, Math.min(left, max));
}
