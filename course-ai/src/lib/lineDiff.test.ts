import { describe, expect, it } from "vitest";
import { lineDiff, sectionAfter } from "./lineDiff";

describe("lineDiff", () => {
  it("keeps shared lines and marks the changed ones", () => {
    expect(lineDiff("a\nb\nc", "a\nB\nc\nd")).toEqual([
      { kind: "same", text: "a" },
      { kind: "del", text: "b" },
      { kind: "add", text: "B" },
      { kind: "same", text: "c" },
      { kind: "add", text: "d" },
    ]);
    expect(lineDiff("", "x")).toEqual([{ kind: "add", text: "x" }]);
  });
});

describe("sectionAfter", () => {
  it("composes the section like the server will", () => {
    expect(sectionAfter("旧", "replace", "新")).toBe("新");
    expect(sectionAfter("旧\n", "append", "补充")).toBe("旧\n\n补充");
    expect(sectionAfter("旧", "prepend", "先说")).toBe("先说\n\n旧");
  });
});
