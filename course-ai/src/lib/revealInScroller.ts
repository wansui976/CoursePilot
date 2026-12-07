/**
 * 把 `element` 滚到 `scroller` 视野中间（已经整个在视野里就不动），然后钉住它一会儿。
 *
 * 为什么要钉：从视频回到课程页时侧栏跟着展开、列数变了，前面的空格换成真卡片也会改高度，
 * 卡片会被挤走。Chrome 有滚动锚定会自己拉回来，WebKit（macOS 的 WebView）没有，
 * 所以 `pinMs` 内网格一变尺寸就按卡片原来离视野顶部的距离拉回去。
 * 用户一滚轮 / 触摸 / 按键 / 按住就交给用户。返回解除函数。
 */
export function revealInScroller(scroller: HTMLElement, element: HTMLElement, pinMs = 1500): () => void {
  const offsetOf = () => element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  const box = element.getBoundingClientRect();
  const view = scroller.getBoundingClientRect();
  if (box.top >= view.top && box.bottom <= view.bottom) return () => {};
  scroller.scrollTop += box.top - view.top - (view.height - box.height) / 2;
  if (typeof ResizeObserver === "undefined") return () => {};

  const pinned = offsetOf();
  const observer = new ResizeObserver(() => {
    if (!element.isConnected) return;
    const drift = offsetOf() - pinned;
    if (Math.abs(drift) > 1) scroller.scrollTop += drift;
  });
  // 网格本身（列数、卡片高度变了它就变）和滚动容器（侧栏展开、窗口缩放）都看着。
  const content = element.closest(".ca-grid, .ca-list") ?? scroller.firstElementChild;
  if (content) observer.observe(content);
  observer.observe(scroller);

  const release = () => {
    observer.disconnect();
    window.clearTimeout(timer);
    for (const type of USER_SCROLL_EVENTS) scroller.removeEventListener(type, release);
  };
  const timer = window.setTimeout(release, pinMs);
  for (const type of USER_SCROLL_EVENTS) scroller.addEventListener(type, release, { passive: true });
  return release;
}

const USER_SCROLL_EVENTS = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
