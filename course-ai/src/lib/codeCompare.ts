/** 几种语言的单行注释记号；认不出语言时当 `#` 和 `//` 都是。 */
const COMMENTS: Record<string, string[]> = {
  python: ["#"],
  bash: ["#"],
  sql: ["--"],
};
const SLASHED = ["javascript", "typescript", "java", "c", "cpp", "csharp", "go", "rust", "kotlin", "swift", "php"];

/** 一行里真正算数的部分：去掉注释和空白，单引号双引号当成一样。引号里的 `#` 不是注释。 */
function essence(line: string, marks: string[]): string {
  let quote = "";
  let end = line.length;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (marks.some((mark) => line.startsWith(mark, i))) {
      end = i;
      break;
    }
  }
  return line.slice(0, end).replace(/\s+/g, "").replace(/"/g, "'");
}

export interface CodeDifference {
  /** 自己写的、老师写的里对不上的行，从 0 数。 */
  mine: number[];
  theirs: number[];
}

/**
 * 逐行比自己敲的和老师写的：按先后对齐，注释、空行、空白和引号的写法不算。
 * 只说哪几行不一样，不判对错。
 */
export function compareCode(mine: string, theirs: string, lang: string): CodeDifference {
  const marks = COMMENTS[lang] ?? (SLASHED.includes(lang) ? ["//"] : ["#", "//"]);
  const solid = (code: string) =>
    code.split("\n").flatMap((line, index) => {
      const text = essence(line, marks);
      return text ? [{ text, index }] : [];
    });
  const a = solid(mine);
  const b = solid(theirs);
  // table[i][j]：a 的第 i 行起、b 的第 j 行起，最多能对上几行。
  const table = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i][j] = a[i].text === b[j].text ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const out: CodeDifference = { mine: [], theirs: [] };
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i].text === b[j].text) {
      i += 1;
      j += 1;
    } else if (j >= b.length || (i < a.length && table[i + 1][j] >= table[i][j + 1])) {
      out.mine.push(a[i].index);
      i += 1;
    } else {
      out.theirs.push(b[j].index);
      j += 1;
    }
  }
  return out;
}
