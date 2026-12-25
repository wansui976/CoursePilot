import type { Content, JSONContent } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { CodeTable } from "@/lib/ipc";
import type { RunOutput } from "@/ui/CodeRun";

/** 「插进笔记」插的那种代码块：上面那段代码的输出。 */
const OUTPUT = "output";

function row(type: "tableHeader" | "tableCell", cells: readonly string[]): JSONContent {
  return {
    type: "tableRow",
    content: cells.map((text) => ({
      type,
      content: [{ type: "paragraph", content: text ? [{ type: "text", text }] : [] }],
    })),
  };
}

function tableNode({ columns, rows, more }: CodeTable): JSONContent {
  const body = rows.map((cells) => cells.map((cell) => cell ?? "NULL"));
  // 没列完的，末尾留一行省略号。
  if (more) body.push(columns.map(() => "…"));
  return { type: "table", content: [row("tableHeader", columns), ...body.map((cells) => row("tableCell", cells))] };
}

/** 表头一样，就当是上次插的同一张。 */
function isSameTable(node: PMNode | null | undefined, table: CodeTable): node is PMNode {
  if (node?.type.name !== "table") return false;
  const header: string[] = [];
  node.firstChild?.forEach((cell) => header.push(cell.textContent));
  return header.length === table.columns.length && header.every((name, i) => name === table.columns[i]);
}

/**
 * 运行结果接在代码后面（`at`）：先是 SQL 的几张表，再是打印的字（一块 `output`）。
 * 紧跟着的就是上次插的那些，换成新的，不越插越多。
 */
export function insertAfterCode(
  doc: PMNode,
  at: number,
  { text, tables }: RunOutput,
): { from: number; to: number; content: Content } {
  let to = at;
  for (const table of tables) {
    const next = doc.nodeAt(to);
    if (!isSameTable(next, table)) break;
    to += next.nodeSize;
  }
  const next = doc.nodeAt(to);
  if (next?.type.name === "codeBlock" && next.attrs.language === OUTPUT) to += next.nodeSize;
  const content: JSONContent[] = tables.map(tableNode);
  if (text) content.push({ type: "codeBlock", attrs: { language: OUTPUT }, content: [{ type: "text", text }] });
  return { from: at, to, content };
}
