import { useRef, type ReactNode } from "react";
import { useProgressiveCount } from "@/lib/useProgressiveCount";

type Cache<T> = { items: readonly T[]; render: (item: T) => ReactNode; built: ReactNode[] };

/**
 * 分批挂上的一串列表项（分批规则见 `useProgressiveCount`），直接铺在父容器里（不包元素）。
 *
 * 批次数量是这里自己的状态：补一批只重渲染这个组件，父组件（几千行的课程页）不跟着整页重算；
 * 已经建好的元素原样交回去（同一个对象），React 跳过它们，只渲染新来的那一批。
 * 父组件一重渲染（`items` 或 `render` 换了）就全部按新的来，和直接 map 一样新。
 * `render` 返回的元素要自带 key。
 */
export function ProgressiveItems<T>({
  items,
  render,
  initial,
  step,
  resetKey,
}: {
  items: readonly T[];
  render: (item: T) => ReactNode;
  initial: number;
  step: number;
  resetKey?: string;
}) {
  const count = useProgressiveCount(items.length, initial, step, resetKey);
  const cache = useRef<Cache<T> | null>(null);
  if (!cache.current || cache.current.items !== items || cache.current.render !== render) {
    cache.current = { items, render, built: [] };
  }
  const { built } = cache.current;
  while (built.length < count) built.push(render(items[built.length]));
  return built.length === count ? built : built.slice(0, count);
}
