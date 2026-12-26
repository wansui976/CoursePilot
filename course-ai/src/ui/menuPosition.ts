import { screenInsets } from "@/lib/safeInsets";

/** 菜单最高能顶到哪：把它裁在里面的那一层（学习面板、滚动区）的顶边。挂在 body 上的不受裁。 */
function clipTop(menu: HTMLElement): number {
  if (getComputedStyle(menu).position === "fixed") return 0;
  for (let node = menu.parentElement; node && node !== document.body; node = node.parentElement) {
    if (/auto|scroll|hidden|clip/.test(getComputedStyle(node).overflowY)) return node.getBoundingClientRect().top;
  }
  return 0;
}

/**
 * 从按钮往下展开的菜单不知道底下还剩多少：折叠屏、矮窗口上最后几项会伸到屏幕外，
 * 或者压进手势条、钻到底栏下面（`overTabs` 的菜单浮在底栏上面，不用让）。
 * 放不下就整块往上挪到放得下（和系统菜单一样，宁可盖住按钮，也不让最后几项看不见）；
 * 顶到头还放不下才限高、在菜单里滚。
 */
export function keepMenuOnScreen(menu: HTMLElement, { overTabs = false }: { overTabs?: boolean } = {}) {
  menu.style.translate = "";
  menu.style.maxHeight = "";
  // 入场动画第一帧是缩小着的，量之前先停掉，不然量出来偏矮；放回去就从头播。
  menu.style.animation = "none";
  const rect = menu.getBoundingClientRect();
  menu.style.animation = "";
  const insets = screenInsets();
  const tabs = overTabs ? null : document.querySelector(".ca-bottom-tab")?.getBoundingClientRect();
  const floor = (tabs?.height ? tabs.top : window.innerHeight - insets.bottom) - 8;
  const over = rect.bottom - floor;
  if (over <= 0) return;
  const shift = Math.min(over, Math.max(0, rect.top - Math.max(insets.top, clipTop(menu)) - 8));
  if (shift > 0) menu.style.translate = `0 -${shift}px`;
  if (over > shift) {
    menu.style.maxHeight = `${Math.max(120, rect.height - over + shift)}px`;
    menu.style.overflowY = "auto";
    menu.style.overscrollBehavior = "contain";
  }
}
