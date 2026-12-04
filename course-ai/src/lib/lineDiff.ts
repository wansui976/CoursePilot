/**
 * 按行比较两段文字（最长公共子序列）。用在 Obsidian 确认卡的「看改动」上：
 * 只为让人看清改了哪几行，不追求最短编辑距离。行数太多时退回「整段删、整段加」。
 */
export type DiffLine = { kind: "same" | "add" | "del"; text: string };

const MAX_CELLS = 400 * 400;

export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.length ? before.split("\n") : [];
  const b = after.length ? after.split("\n") : [];
  if (a.length * b.length > MAX_CELLS) {
    return [
      ...a.map((text) => ({ kind: "del" as const, text })),
      ...b.map((text) => ({ kind: "add" as const, text })),
    ];
  }
  // lcs[i][j] = a[i..] 与 b[j..] 的最长公共子序列长度。
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i] });
      i += 1;
      j += 1;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push({ kind: "del", text: a[i] });
      i += 1;
    } else {
      out.push({ kind: "add", text: b[j] });
      j += 1;
    }
  }
  while (i < a.length) out.push({ kind: "del", text: a[i++] });
  while (j < b.length) out.push({ kind: "add", text: b[j++] });
  return out;
}

/** 按标题改小节之后这一节会变成什么（和后端 update_section 的拼法一致：段与段之间空一行）。 */
export function sectionAfter(
  previous: string,
  operation: "create" | "replace" | "append" | "prepend",
  content: string,
): string {
  const prev = previous.trim();
  const next = content.trim();
  if (operation === "replace" || operation === "create" || !prev) return next;
  return operation === "append" ? `${prev}\n\n${next}` : `${next}\n\n${prev}`;
}
