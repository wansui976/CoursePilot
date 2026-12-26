import { describe, expect, it } from "vitest";
import { compareCode } from "./codeCompare";

const THEIRS = `def bubble(xs):
    # 从头到尾比一遍
    for i in range(len(xs)):
        if xs[i] > xs[i + 1]:
            print("换")
    return xs`;

describe("compareCode", () => {
  it("comments, blank lines, spacing and quotes don't count", () => {
    const mine = `def bubble( xs ):

  for i in range(len(xs)):  # 我自己写的注释
    if xs[i]>xs[i+1]:
      print('换')
  return xs`;
    expect(compareCode(mine, THEIRS, "python")).toEqual({ mine: [], theirs: [] });
  });

  it("points at the changed lines on both sides, and at missing ones on theirs", () => {
    const mine = `def bubble(xs):
    for i in range(len(xs)):
        if xs[i] < xs[i + 1]:
            print("换")`;
    expect(compareCode(mine, THEIRS, "python")).toEqual({ mine: [2], theirs: [3, 5] });
  });

  it("a comment mark inside a string is not a comment", () => {
    expect(compareCode('print("#1")', 'print("#2")', "python").mine).toEqual([0]);
    expect(compareCode("SELECT a -- 名字", "SELECT a", "sql")).toEqual({ mine: [], theirs: [] });
    expect(compareCode("x = 7 // 2", "x = 7 // 3", "python").mine).toEqual([0]);
    expect(compareCode("int a; // 数", "int a;", "java")).toEqual({ mine: [], theirs: [] });
  });
});
