import { useCallback } from "react";

/** 只有前几个播：一屏之外的卡片反正看不见，几百张同时提层反而掉帧。 */
export const STAGGER_COUNT = 16;
/** 相邻两张入场相隔多久。 */
export const STAGGER_STEP_MS = 28;
/** 入场开始后这么久之内新插进前几位的（比如文件夹比视频晚一步到）也播。 */
const LATE_WINDOW_MS = 400;
/** 晚到的最后一张的延迟 + 动画时长（motion.css 的 ca-stagger-in，0.34s）+ 余量：过了就把标记摘掉。 */
const CLEAR_AFTER_MS = LATE_WINDOW_MS + (STAGGER_COUNT - 1) * STAGGER_STEP_MS + 340 + 240;

/**
 * 卡片网格 / 列表的错峰入场：给容器的前 16 个子元素写上 `data-ca-enter` 和各自的延迟
 * （`--ca-enter-delay`，按在容器里的位置每个晚 28ms，列表的表头占位但不播），
 * 动画由 motion.css 按这个属性挂上；播完摘掉，之后挪动顺序也不会重播。返回撤销函数。
 * 开始后 400ms 内新插进前 16 位的也按位置标上（已经在播的不动，免得改了延迟让它倒回去闪一下）。
 *
 * 不用 `:nth-child(k)` 写延迟：父元素的子元素一被 `:nth-child` 匹配过，往中间插一张或删一张，
 * 后面所有兄弟连同整棵子树都要重算样式、重建排版对象——几百讲的课分批补卡时，每批白花 10ms 上下。
 */
export function markEntrance(container: HTMLElement): () => void {
  const marked: HTMLElement[] = [];
  const children = container.children;
  const mark = (child: Element, position: number) => {
    if (!(child instanceof HTMLElement) || child.classList.contains("ca-list-head")) return;
    child.style.setProperty("--ca-enter-delay", `${position * STAGGER_STEP_MS}ms`);
    child.setAttribute("data-ca-enter", "");
    marked.push(child);
  };
  for (let position = 0; position < Math.min(children.length, STAGGER_COUNT); position++) {
    mark(children[position], position);
  }
  // 只看新插进来的：本来就在、因为前面删了几张而挪进前几位的不播（它早就露着了）。
  const late = new MutationObserver((records) => {
    const added = new Set<Node>();
    for (const record of records) for (const node of record.addedNodes) added.add(node);
    for (let position = 0; position < Math.min(children.length, STAGGER_COUNT); position++) {
      const child = children[position];
      if (added.has(child) && !child.hasAttribute("data-ca-enter")) mark(child, position);
    }
  });
  late.observe(container, { childList: true });
  const stopWatching = window.setTimeout(() => late.disconnect(), LATE_WINDOW_MS);
  const clear = () => {
    late.disconnect();
    for (const child of marked) {
      child.removeAttribute("data-ca-enter");
      child.style.removeProperty("--ca-enter-delay");
    }
    marked.length = 0;
  };
  const timer = window.setTimeout(clear, CLEAR_AFTER_MS);
  return () => {
    window.clearTimeout(stopWatching);
    window.clearTimeout(timer);
    clear();
  };
}

/**
 * 挂在卡片网格 / 列表容器上的 ref：容器挂上时，以及 `entranceKey` 变了（换课程、换文件夹、
 * 切网格 / 列表）时，前 16 个子元素错峰入场。不另起状态，不会让父组件多渲染一遍。
 * 加载骨架（role="status"）别挂，否则骨架错峰一遍、真卡片再错峰一遍。
 */
export function useStaggerEntrance<T extends HTMLElement>(entranceKey: string): (element: T | null) => (() => void) | undefined {
  return useCallback(
    (element: T | null) => (element ? markEntrance(element) : undefined),
    // entranceKey 一变就换一个回调：React 先撤销旧的标记，再对新的子元素重新标记。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [entranceKey],
  );
}
