import { describe, expect, it } from "vitest";
import { backspaceEdit, enterEdit, indentUnit, symbolEdit, tabEdit, type CodeEdit } from "./codeEditing";

const UNIT = "    ";

/** 用 `|` 标光标、`[…]` 之外的选区用两个 `|`。 */
function at(marked: string): [string, number, number] {
  const start = marked.indexOf("|");
  const end = marked.lastIndexOf("|");
  const text = marked.replace(/\|/g, "");
  return [text, start, end === start ? start : end - 1];
}

function show(text: string, edit: CodeEdit | null): string {
  if (!edit) return "null";
  const next = text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
  return edit.start === edit.end
    ? `${next.slice(0, edit.start)}|${next.slice(edit.start)}`
    : `${next.slice(0, edit.start)}|${next.slice(edit.start, edit.end)}|${next.slice(edit.end)}`;
}

const tab = (marked: string, back = false) => show(at(marked)[0], tabEdit(...at(marked), UNIT, back));
const enter = (marked: string) => show(at(marked)[0], enterEdit(...at(marked), UNIT));
const backspace = (marked: string) => show(at(marked)[0], backspaceEdit(...at(marked), UNIT));

describe("code editing keys", () => {
  it("Tab fills up to the next stop, and moves whole lines when several are selected", () => {
    expect(tab("|x")).toBe("    |x");
    expect(tab("ab|")).toBe("ab  |");
    expect(tab("a\n|b\nc|\nd")).toBe("a\n    |b\n    c|\nd");
    // 选到下一行开头为止的，那一行不动。
    expect(tab("|a\nb\n|c")).toBe("    |a\n    b\n|c");
    expect(tab("a\n    b|", true)).toBe("a\nb|");
    expect(tab("  b|", true)).toBe("b|");
    expect(tab("b|", true)).toBe("null");
  });

  it("Enter keeps the indent and goes one deeper after a block opens", () => {
    expect(enter("    x = 1|")).toBe("    x = 1\n    |");
    expect(enter("def f():|")).toBe("def f():\n    |");
    expect(enter("  f(|)")).toBe("  f(\n      |\n  )");
    expect(enter("if (x) {|\n}")).toBe("if (x) {\n    |\n}");
  });

  it("Backspace in the indent goes back one stop, elsewhere it is an ordinary one", () => {
    expect(backspace("        |x")).toBe("    |x");
    expect(backspace("      |x")).toBe("    |x");
    expect(backspace("    x|")).toBe("null");
    expect(backspace(" |x")).toBe("null");
  });

  it("paired symbols wrap the selection", () => {
    const pair = (marked: string, symbol: string) => show(at(marked)[0], symbolEdit(...at(marked), symbol));
    expect(pair("f|", "()")).toBe("f(|)");
    expect(pair("|xs|", "[]")).toBe("[|xs|]");
    expect(pair("a|", ":")).toBe("a:|");
  });

  it("JavaScript indents by two", () => {
    expect(indentUnit("javascript")).toBe("  ");
    expect(indentUnit("python")).toBe(UNIT);
  });
});
