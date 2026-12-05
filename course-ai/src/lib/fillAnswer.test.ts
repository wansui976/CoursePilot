import { describe, expect, it } from "vitest";
import cases from "./fillAnswer.cases.json";
import { canonicalFillAnswer, fillGroups, judgeBlanks } from "./fillAnswer";

describe("fillAnswer（与后端模拟考判分共用用例）", () => {
  it.each(cases.canonical)("归一 $input → $output", ({ input, output }) => {
    expect(canonicalFillAnswer(input)).toBe(output);
  });

  it.each(cases.judge)("$answer 判 $blanks", ({ answer, blanks, results }) => {
    expect(judgeBlanks(answer, blanks)).toEqual(results);
  });

  it("等价答案只按两边有空白的斜杠切", () => {
    expect(fillGroups("1/2 / 0.5 | km/h")).toEqual([["1/2", "0.5"], ["km/h"]]);
    expect(fillGroups(42)).toEqual([]);
  });
});
