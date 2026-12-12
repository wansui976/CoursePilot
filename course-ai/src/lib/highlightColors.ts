/**
 * 笔记高亮（背景色）的颜色名。荧光黄是默认，也是 Obsidian 原生的 `==…==`；
 * 另有几种标签色给想分类划重点的人。不用绿色：笔记里正在朗读的那句已经是主题色淡底。
 *
 * 存的是颜色名，不存色值：画出来走 `--hl-<颜色>` 变量，纸和黑板两套主题各自配色。
 */
export const HIGHLIGHT_COLORS = ["yellow", "orange", "pink", "blue", "purple"] as const;
export type HighlightColor = (typeof HIGHLIGHT_COLORS)[number];

/** 认不出的颜色（老数据、别处粘来的 <mark>）一律当黄色。 */
export function highlightColor(value: unknown): HighlightColor {
  return HIGHLIGHT_COLORS.includes(value as HighlightColor) ? (value as HighlightColor) : "yellow";
}
