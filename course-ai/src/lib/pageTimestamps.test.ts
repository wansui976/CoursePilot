import { describe, expect, it } from "vitest";
import { pageStartMs } from "./documents";
import { parseTimestamp, TIMESTAMP_RE } from "./markdownToTiptap";
import { formatMs } from "./time";

function labels(text: string): string[] {
  return Array.from(text.matchAll(new RegExp(TIMESTAMP_RE.source, "g")), (match) => match[1]);
}

describe("教材页码当时间戳用", () => {
  it("认 [p.12]、页码区间，和时间混在一起也认", () => {
    expect(labels("见 [p.12]，推导在 [p.13–p.15]、[p. 20-22]，视频 [03:20]")).toEqual([
      "p.12",
      "p.13",
      "p. 20",
      "03:20",
    ]);
  });

  it("B 站分 P、普通方括号不当页码", () => {
    expect(labels("[P2] 第二集 [p12] [12]")).toEqual([]);
  });

  it("页码解析成虚拟时间，格式化回 p.N", () => {
    expect(parseTimestamp("p.12")).toBe(pageStartMs(12));
    expect(parseTimestamp("P. 3")).toBe(pageStartMs(3));
    expect(parseTimestamp("p.0")).toBe(0);
    expect(formatMs(pageStartMs(12) + 30_000)).toBe("p.12");
    expect(formatMs(65_000)).toBe("01:05");
  });
});
