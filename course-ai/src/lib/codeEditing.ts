/** 把 `from`～`to` 换成 `insert`，再选中 `start`～`end`。 */
export interface CodeEdit {
  from: number;
  to: number;
  insert: string;
  start: number;
  end: number;
}

const TWO_SPACES = ["javascript", "typescript", "html", "css", "json", "yaml"];

export function indentUnit(lang: string): string {
  return TWO_SPACES.includes(lang) ? "  " : "    ";
}

const lineStart = (text: string, at: number) => text.lastIndexOf("\n", at - 1) + 1;

const at = (from: number, to: number, insert: string): CodeEdit => {
  const caret = from + insert.length;
  return { from, to, insert, start: caret, end: caret };
};

/** Tab / Shift+Tab：没选中一段时补到下一格，选中几行时整段缩进、退回。 */
export function tabEdit(text: string, start: number, end: number, unit: string, back: boolean): CodeEdit | null {
  const from = lineStart(text, start);
  if (!back && !text.slice(start, end).includes("\n")) {
    return at(start, end, unit.slice((start - from) % unit.length));
  }
  // 选到下一行开头为止的，那一行不算。
  const last = end > start && text[end - 1] === "\n" ? end - 1 : end;
  const stop = text.indexOf("\n", last);
  const to = stop < 0 ? text.length : stop;
  const lines = text.slice(from, to).split("\n");
  const moved = lines.map((line) =>
    back ? line.slice(Math.min(unit.length, line.length - line.trimStart().length)) : line && unit + line,
  );
  const insert = moved.join("\n");
  if (insert === text.slice(from, to)) return null;
  const first = moved[0].length - lines[0].length;
  return {
    from,
    to,
    insert,
    start: Math.max(from, start + first),
    end: Math.max(from, end + insert.length - (to - from)),
  };
}

/** 回车：跟着上一行的缩进；上一行开了一块（`:`、`{`、`(`、`[`）就再缩一格。 */
export function enterEdit(text: string, start: number, end: number, unit: string): CodeEdit {
  const before = text.slice(lineStart(text, start), start);
  const indent = before.slice(0, before.length - before.trimStart().length);
  const opened = /[:{([]$/.test(before.trimEnd());
  // 光标正夹在一对括号中间：右括号另起一行。
  if (opened && /[{([]$/.test(before) && /^[})\]]/.test(text.slice(end))) {
    const insert = `\n${indent}${unit}\n${indent}`;
    const caret = start + 1 + indent.length + unit.length;
    return { from: start, to: end, insert, start: caret, end: caret };
  }
  return at(start, end, `\n${indent}${opened ? unit : ""}`);
}

/** 退格：光标前面只有缩进时一次退一格。别的照平常删，返回 null。 */
export function backspaceEdit(text: string, start: number, end: number, unit: string): CodeEdit | null {
  if (start !== end) return null;
  const from = lineStart(text, start);
  const before = text.slice(from, start);
  if (before.length < 2 || before.trim() !== "" || before.includes("\t")) return null;
  const back = before.length % unit.length || unit.length;
  return at(start - back, start, "");
}

/** 手机上编辑区上面那排：敲一下插一个，成对的把光标放中间。 */
export const CODE_SYMBOLS = [":", "()", "[]", "{}", "=", "''", "_", "#", "<", ">", ";"];

export function symbolEdit(text: string, start: number, end: number, symbol: string): CodeEdit {
  if (symbol.length < 2) return at(start, end, symbol);
  const inside = text.slice(start, end);
  return {
    from: start,
    to: end,
    insert: symbol[0] + inside + symbol[1],
    start: start + 1,
    end: start + 1 + inside.length,
  };
}
