import type { Content, JSONContent } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { CodeTable } from "@/lib/ipc";
import type { RunOutput } from "@/ui/CodeRun";
import { sniffImageType } from "./imageType";
import { storeNoteImage, type StoredImage } from "./insertImages";

/** 「插进笔记」插的那种代码块：上面那段代码的输出。画出来的图也拿它当说明，好认出是上次插的。 */
const OUTPUT = "output";

/** 图已经存进笔记图片库的运行结果。 */
export type StoredOutput = (Exclude<RunOutput[number], { kind: "image" }> | { kind: "image"; image: StoredImage })[];

export function hasNoImages(output: RunOutput | StoredOutput): output is Exclude<RunOutput[number], { kind: "image" }>[] {
  return output.every((piece) => piece.kind !== "image");
}

/** 把图存进这一讲的笔记图片库。 */
export function storeOutputImages(videoId: string, output: RunOutput): Promise<StoredOutput> {
  return Promise.all(
    output.map(async (piece) => {
      if (piece.kind !== "image") return piece;
      const bytes = Uint8Array.from(atob(piece.image.dataBase64), (char) => char.charCodeAt(0));
      const image = await storeNoteImage(videoId, new Blob([bytes], { type: sniffImageType(bytes) }));
      return { kind: "image" as const, image };
    }),
  );
}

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

const headerOf = (node: PMNode) => {
  const header: string[] = [];
  node.firstChild?.forEach((cell) => header.push(cell.textContent));
  return header.join("\0");
};

/** 上次插的：说明是 `output` 的图和代码块，还有表头和这次某一张一样的表。 */
function insertedBefore(node: PMNode, headers: string[]): boolean {
  if (node.type.name === "image") return node.attrs.alt === OUTPUT;
  if (node.type.name === "codeBlock") return node.attrs.language === OUTPUT;
  if (node.type.name !== "table") return false;
  const i = headers.indexOf(headerOf(node));
  if (i >= 0) headers.splice(i, 1);
  return i >= 0;
}

/**
 * 运行结果按跑出来的先后接在代码后面（`at`）：打印的字是一块 `output`，表接成表格，图是图。
 * 紧跟着的就是上次插的那些，换成新的，不越插越多。
 */
export function insertAfterCode(
  doc: PMNode,
  at: number,
  output: StoredOutput,
): { from: number; to: number; content: Content } {
  const headers = output.flatMap((piece) => (piece.kind === "table" ? [piece.table.columns.join("\0")] : []));
  let to = at;
  for (let next = doc.nodeAt(to); next && insertedBefore(next, headers); next = doc.nodeAt(to)) to += next.nodeSize;
  const content = output.map((piece): JSONContent => {
    if (piece.kind === "table") return tableNode(piece.table);
    if (piece.kind === "image") return { type: "image", attrs: { ...piece.image, alt: OUTPUT } };
    return { type: "codeBlock", attrs: { language: OUTPUT }, content: [{ type: "text", text: piece.text }] };
  });
  return { from: at, to, content };
}
