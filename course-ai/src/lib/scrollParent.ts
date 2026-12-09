/** 最近的、真能滚的上层；都不能滚就是整页。 */
export function scrollParent(element: Element | null): Element | Window {
  for (let node = element?.parentElement ?? null; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight) return node;
  }
  return window;
}
