/**
 * 窄屏外壳里一层层往里走的整屏：课程列表 → 课程 → 知识点。
 * 键和 Home 的 mainViewKey 一致；学习、队列、设置这些平级的页签不在里面，照常淡入。
 * 工作台也不在：封面放大 / 缩回的过渡（lib/viewTransition）已经说明了进退。
 */
const DEPTH: Record<string, number> = { courselist: 0, library: 1, concepts: 2 };

export type ViewStep = "push" | "pop";

/** 从 `from` 换到 `to` 是往里走还是往回退；有一边不在这条路上就没有方向。 */
export function viewStep(from: string, to: string): ViewStep | undefined {
  const a = DEPTH[from];
  const b = DEPTH[to];
  if (a === undefined || b === undefined || a === b) return undefined;
  return b > a ? "push" : "pop";
}
