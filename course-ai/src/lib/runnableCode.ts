import type { CodeChunk, CodeImage, CodeLang, CodeTable } from "@/lib/ipc";

const LANGS: Record<string, CodeLang> = {
  python: "python",
  py: "python",
  python3: "python",
  javascript: "js",
  js: "js",
  node: "js",
  sql: "sql",
  mysql: "sql",
  sqlite: "sql",
};

/** 代码块写的语言能不能在本机跑；TypeScript、JSX 这些要先编译的不算。 */
export function runnableLang(lang: string | null | undefined): CodeLang | null {
  return LANGS[(lang ?? "").trim().toLowerCase()] ?? null;
}

/** 这段代码会不会停下来等人输入：会的话先让人把输入写好，一次交进去。只看个大概，注释里的不算。 */
export function readsInput(lang: CodeLang, code: string): boolean {
  if (lang === "sql") return false;
  const body = code.replace(lang === "python" ? /#.*$/gm : /\/\/.*$/gm, "");
  return lang === "python"
    ? /(?<![\w.])input\s*\(|\bsys\s*\.\s*stdin\b/.test(body)
    : /(?<![\w.])prompt\s*\(/.test(body);
}

/** 这一列都是数：靠右排。空值（SQL 的 NULL、pandas 的 NaN）不算。 */
export function isNumeric(cells: readonly (string | null)[]): boolean {
  const filled = cells.filter((cell) => cell != null && cell !== "NaN" && cell !== "<NA>");
  return filled.length > 0 && filled.every((cell) => /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(cell!));
}

/** 新来的接在后面；和上一段是同一路（都是打印、都是报错）就并成一段。 */
export function appendChunks(chunks: readonly CodeChunk[], more: readonly CodeChunk[]): CodeChunk[] {
  const out = [...chunks];
  for (const chunk of more) {
    const last = out[out.length - 1];
    if (last && last.err === chunk.err) out[out.length - 1] = { err: last.err, text: last.text + chunk.text };
    else out.push(chunk);
  }
  return out;
}

/** 跑出来的一样东西，按出来的先后排：打印的字、一张表（SQL 的查询、pandas 的表）、一张图。 */
export type RunPiece =
  | { kind: "text"; chunks: CodeChunk[] }
  | { kind: "table"; table: CodeTable }
  | { kind: "image"; image: CodeImage };

/** 打印的字接着上一段字写；中间隔着图或表的另起一段。 */
export function appendText(pieces: readonly RunPiece[], more: readonly CodeChunk[]): RunPiece[] {
  const last = pieces[pieces.length - 1];
  if (last?.kind !== "text") return [...pieces, { kind: "text", chunks: appendChunks([], more) }];
  return [...pieces.slice(0, -1), { kind: "text", chunks: appendChunks(last.chunks, more) }];
}
