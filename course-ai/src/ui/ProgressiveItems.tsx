import { useRef, type ReactNode } from "react";
import { useProgressiveCount } from "@/lib/useProgressiveCount";

type Cache<T> = {
  items: readonly T[];
  render: (item: T) => ReactNode;
  placeholder: ((item: T) => ReactNode) | undefined;
  built: ReactNode[];
  slots: ReactNode[];
};

/**
 * 分批挂上的一串列表项（分批规则见 `useProgressiveCount`），直接铺在父容器里（不包元素）。
 *
 * 批次数量是这里自己的状态：补一批只重渲染这个组件，父组件（几千行的课程页）不跟着整页重算；
 * 已经建好的元素原样交回去（同一个对象），React 跳过它们，只渲染新来的那一批。
 * 父组件一重渲染（`items`、`render` 或 `placeholder` 换了）就全部按新的来，和直接 map 一样新。
 *
 * 给了 `placeholder`，还没挂上的项先占一个空格：滚动条一开始就是全长，
 * 也才能先挂锚点（`anchor`）那一段——前面的格子撑着，它落在自己该在的位置上；
 * 没有锚点时首屏那一批也晚一步、走 transition 挂上（见 `useProgressiveCount` 的 `deferFirst`）。
 * `render` / `placeholder` 返回的元素要自带 key。
 */
export function ProgressiveItems<T>({
  items,
  render,
  placeholder,
  initial,
  step,
  resetKey,
  anchor = -1,
}: {
  items: readonly T[];
  render: (item: T) => ReactNode;
  placeholder?: (item: T) => ReactNode;
  initial: number;
  step: number;
  resetKey?: string;
  anchor?: number;
}) {
  const { count, from, to } = useProgressiveCount(
    items.length,
    initial,
    step,
    resetKey,
    placeholder ? anchor : -1,
    Boolean(placeholder),
  );
  const cache = useRef<Cache<T> | null>(null);
  if (
    !cache.current ||
    cache.current.items !== items ||
    cache.current.render !== render ||
    cache.current.placeholder !== placeholder
  ) {
    cache.current = { items, render, placeholder, built: [], slots: [] };
  }
  const { built, slots } = cache.current;
  if (!placeholder) {
    for (let index = built.length; index < count; index++) built[index] = render(items[index]);
    return built.length === count ? built : built.slice(0, count);
  }
  const out: ReactNode[] = [];
  for (let index = 0; index < items.length; index++) {
    if (index < count || (index >= from && index < to)) {
      out.push((built[index] ??= render(items[index])));
    } else {
      out.push((slots[index] ??= placeholder(items[index])));
    }
  }
  return out;
}
