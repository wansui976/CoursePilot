import { startTransition, useEffect, useState } from "react";

/**
 * 长列表分批挂上：先渲染前 `initial` 项（够铺满首屏），其余每个任务追加 `step` 项，
 * 不让几百张卡片挤进同一个长任务（打开 400 讲的课程页一次卡 180ms）。
 *
 * - 追加走 transition：渲染按 5ms 切片，用户一点一滚就先让给输入。
 * - 数量只增不减：列表里增删几项不会把已经挂上的卡片卸掉重来。
 * - `resetKey` 变了（换文件夹、换视图）从首屏数量重新开始，免得新一层一次渲染几百张。
 * - 总数不超过 `initial` 时一次渲染完，和不分批一样。
 */
export function useProgressiveCount(total: number, initial: number, step: number, resetKey: string = ""): number {
  const [state, setState] = useState({ key: resetKey, count: initial });
  let count = state.count;
  if (state.key !== resetKey) {
    // 渲染中按新 key 重置（React 允许在渲染里更新自己的 state，比 effect 少一轮整表渲染）。
    count = initial;
    setState({ key: resetKey, count: initial });
  }

  useEffect(() => {
    if (count >= total) return;
    const timer = window.setTimeout(() => {
      startTransition(() => {
        setState((current) =>
          current.key === resetKey ? { key: current.key, count: current.count + step } : current,
        );
      });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [count, total, step, resetKey]);

  return Math.min(count, total);
}

/** 课程页四周大约被占掉的地方：左边的栏 / 侧栏、上面的页头和工具条。按窄的估，宁可多挂几张。 */
const SIDE_CHROME_PX = 240;
const TOP_CHROME_PX = 160;

/**
 * 首屏大约放得下几项：窗口扣掉侧栏和页头后，按「每列宽（含间距）× 每行高」往多里估。
 * 估少了也只是首屏下沿晚一帧补上，估多了是白白多渲染——所以行数按偏矮的行高算、不另加一行。
 * `minColumns` 给手机这类窄屏：网格至少两列。
 */
export function firstScreenCount(columnWidth: number, rowHeight: number, minColumns = 1): number {
  if (typeof window === "undefined") return 24;
  const width = Math.max(0, window.innerWidth - SIDE_CHROME_PX);
  const height = Math.max(rowHeight, window.innerHeight - TOP_CHROME_PX);
  const columns = Math.max(minColumns, Math.floor(width / columnWidth));
  return columns * Math.ceil(height / rowHeight);
}
