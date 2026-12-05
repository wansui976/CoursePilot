/** 滚到某道题，并把焦点放上去（键盘、读屏能接着答）。 */
export function scrollToItem(key: string) {
  const element = document.getElementById(`exam-item-${key}`);
  if (!element) return;
  element.scrollIntoView({ block: "start", behavior: "smooth" });
  const focusable = element.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled), textarea");
  focusable?.focus({ preventScroll: true });
}
