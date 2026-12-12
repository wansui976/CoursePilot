import { startTransition, useEffect, useState } from "react";
import { mainWidth } from "@/lib/mainWidth";
import { afterViewTransition } from "@/lib/viewTransition";

export type ProgressiveRange = {
  /** 从头数已经挂上的项数：[0, count)。 */
  count: number;
  /** 另外先挂上的一段（锚点前后），[from, to)；没有就是 from === to。 */
  from: number;
  to: number;
};

/**
 * 长列表分批挂上：先渲染前 `initial` 项（够铺满首屏），其余每个任务追加 `step` 项，
 * 不让几百张卡片挤进同一个长任务（打开 400 讲的课程页一次卡 180ms）。
 *
 * - 追加走 transition：渲染按 5ms 切片，用户一点一滚就先让给输入。
 * - 数量只增不减：列表里增删几项不会把已经挂上的卡片卸掉重来。
 * - `resetKey` 变了（换文件夹、换视图）从首屏数量重新开始，免得新一层一次渲染几百张。
 * - `anchor`（只在开始时读）：要先露出来的那一项。它不在首屏里时，先只挂它前后各约半屏多一排
 *   （各 0.8 个首屏的量，网格里锚点前那一排不一定从第一列开始），
 *   从头往下的那一路从 0 开始补——首屏那几张这时不在视野里，不用抢先。
 * - `deferFirst`（列表有占位格时）：首屏那一批也不跟着点击同步渲染，先只交出占位格，
 *   紧接着走 transition 补上——点进课程那一下只渲染页头和空格，十几张卡片的渲染可以切片、
 *   不和点击后浏览器补的那次排版挤进同一个长任务。前 16 张本来就从透明淡入（错峰入场），
 *   晚一两帧挂上看不出来。有锚点（从视频回来）时不推迟，收缩动画要对得上那张卡。
 * - 总数不超过 `initial` 时一次渲染完，和不分批一样。
 * - 课程库 ⇄ 视频的过渡正在播时先不补（`afterViewTransition`）：每补一批整个网格重排一次，
 *   正好落在收缩动画里就一顿一顿的。锚点那一段不等，它在过渡回调里就挂好了。
 */
export function useProgressiveCount(
  total: number,
  initial: number,
  step: number,
  resetKey: string = "",
  anchor: number = -1,
  deferFirst: boolean = false,
): ProgressiveRange {
  const start = (key: string) => {
    if (anchor < 0 && deferFirst && total > initial) return { key, count: 0, from: 0, to: 0 };
    if (anchor < initial || anchor >= total) return { key, count: initial, from: 0, to: 0 };
    const half = Math.ceil(initial * 0.8);
    return { key, count: 0, from: Math.max(0, anchor - half), to: anchor + half + 1 };
  };
  const [state, setState] = useState(() => start(resetKey));
  let current = state;
  if (state.key !== resetKey) {
    // 渲染中按新 key 重置（React 允许在渲染里更新自己的 state，比 effect 少一轮整表渲染）。
    current = start(resetKey);
    setState(current);
  }
  const { count } = current;
  const waitingFirst = count === 0 && current.from === current.to;

  useEffect(() => {
    if (count >= total) return;
    if (waitingFirst) {
      startTransition(() => {
        setState((previous) => (previous.key === resetKey ? { ...previous, count: initial } : previous));
      });
      return;
    }
    let timer = 0;
    const stopWaiting = afterViewTransition(() => {
      timer = window.setTimeout(() => {
        startTransition(() => {
          setState((previous) =>
            previous.key === resetKey ? { ...previous, count: previous.count + step } : previous,
          );
        });
      }, 0);
    });
    return () => {
      stopWaiting();
      window.clearTimeout(timer);
    };
  }, [count, total, step, resetKey, initial, waitingFirst]);

  return { count: Math.min(count, total), from: Math.min(current.from, total), to: Math.min(current.to, total) };
}

/** 课程页四周大约被占掉的地方：左边的栏 / 侧栏、上面的页头和工具条。按窄的估，宁可多挂几张。 */
const SIDE_CHROME_PX = 240;
const TOP_CHROME_PX = 160;
/** 课程页内容左右的留白：窄屏 18px、宽屏 34px。 */
const PAGE_PADDING_MIN_PX = 16;
const PAGE_PADDING_MAX_PX = 34;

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

export type GridGeometry = {
  /** 网格的最小列宽（`repeat(auto-fit, minmax(这个, 1fr))`）。 */
  minColumnWidth: number;
  gap: number;
  /** 卡片封面（16:9）下面那截最矮多高：标题一行 + 信息行。 */
  bodyHeight: number;
  minColumns?: number;
};

/**
 * 卡片网格的首屏大约放得下几张：主区宽（`lib/mainWidth`，还没量到就按窗口宽扣侧栏估）按网格规则算出列数，
 * 卡高 = 列宽 × 9/16 + 正文高，行数 = (窗口高 − 网格顶) / (卡高 + 间距) 往上取整。
 * 每一步都往「多挂」那边偏：列数按窄的留白数、卡宽按宽的留白算（卡算矮了排数就多），
 * 正文按标题一行算，网格顶（`top`）由调用方按页头最矮的情况给。
 * 按固定行高估时，1280×800 的窗口只看得见 6 张却挂 16 张；估少了也只是首屏下沿晚一两帧补上。
 */
export function firstScreenGridCount(geometry: GridGeometry, top: number): number {
  if (typeof window === "undefined") return 24;
  const { minColumnWidth, gap, bodyHeight, minColumns = 1 } = geometry;
  const main = mainWidth() ?? window.innerWidth - SIDE_CHROME_PX;
  const columns = Math.max(
    minColumns,
    Math.floor((main - 2 * PAGE_PADDING_MIN_PX + gap) / (minColumnWidth + gap)),
  );
  const columnWidth = Math.max(0, (main - 2 * PAGE_PADDING_MAX_PX - gap * (columns - 1)) / columns);
  const rowPitch = (columnWidth * 9) / 16 + bodyHeight + gap;
  const rows = Math.max(1, Math.ceil((window.innerHeight - top) / rowPitch));
  return columns * rows;
}
