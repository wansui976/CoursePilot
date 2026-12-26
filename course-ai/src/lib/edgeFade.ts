/**
 * 横着滑的一排（格式条、二级页签、主题锚点）：哪一边还有没露出来的，哪一边就淡出去，
 * 不从半个图标、半个字中间切断。写成 `ref={edgeFade}`，样式在 base.css 的 `[data-fade]`。
 */
export function edgeFade(el: HTMLElement | null) {
  if (!el || typeof ResizeObserver === "undefined") return;

  const update = () => {
    const rest = el.scrollWidth - el.clientWidth;
    // 差一两像素多半是取整，不算还有。
    const start = el.scrollLeft > 2;
    const end = rest - el.scrollLeft > 2;
    const fade = start && end ? "both" : start ? "start" : end ? "end" : null;
    if (fade) el.dataset.fade = fade;
    else delete el.dataset.fade;
  };

  // 里面的宽度也会变（「正文」换成「标题 1」、换了语言、多出一颗按钮），所以每个孩子都看着。
  const sizes = new ResizeObserver(update);
  const watch = () => {
    sizes.disconnect();
    sizes.observe(el);
    for (const child of el.children) sizes.observe(child);
  };
  const children = new MutationObserver(watch);
  children.observe(el, { childList: true });
  watch();
  el.addEventListener("scroll", update, { passive: true });

  return () => {
    sizes.disconnect();
    children.disconnect();
    el.removeEventListener("scroll", update);
  };
}
