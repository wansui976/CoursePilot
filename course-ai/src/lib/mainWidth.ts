/**
 * 外壳主区（`.ca-main`）现在有多宽：ResizeObserver 一直记着，渲染时直接取，不为量它触发一次排版。
 * 课程页估首屏放得下几张卡（`firstScreenGridCount`）用它：侧栏展开 / 收起、助手停靠都会改主区宽，
 * 按窗口宽扣一个固定值估，列数一错就多挂好几排。还没量到（测试环境、刚启动）时是 null。
 */
let current: number | null = null;

export function mainWidth(): number | null {
  return current;
}

export function observeMainWidth(element: HTMLElement): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  const observer = new ResizeObserver(([entry]) => {
    if (!entry) return;
    current = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width;
  });
  observer.observe(element);
  return () => {
    observer.disconnect();
    current = null;
  };
}
