import { describe, expect, it } from "vitest";
import type { FeynmanResult } from "@/lib/types";
import {
  clearFeynmanDraft,
  coverage,
  filledGaps,
  markDialogue,
  markExplanation,
  readFeynmanDraft,
  samePoint,
  writeFeynmanDraft,
} from "./feynman";

const result = (over: Partial<FeynmanResult>): FeynmanResult => ({
  covered: [],
  missed: [],
  wrong: [],
  comment: "",
  ...over,
});

describe("feynman", () => {
  it("把原话切成讲对 / 讲错 / 普通几段，讲错的带上正确说法", () => {
    const text = "梯度下降就是沿着负梯度走。学习率越大越好。";
    const pieces = markExplanation(
      text,
      result({
        covered: [{ point: "方向", quote: "沿着负梯度走。" }],
        wrong: [{ quote: "学习率越大越好", correction: "过大会震荡", video_id: null, ref_ms: null }],
      }),
    );
    expect(pieces.map((piece) => piece.kind)).toEqual(["plain", "covered", "wrong", "plain"]);
    expect(pieces[2]).toEqual({ text: "学习率越大越好", kind: "wrong", note: "过大会震荡" });
    expect(pieces.map((piece) => piece.text).join("")).toBe(text);
  });

  it("引语对不上原文时不标，原文完整保留", () => {
    const pieces = markExplanation("我的理解", result({ covered: [{ point: "x", quote: "完全不同的话" }] }));
    expect(pieces).toEqual([{ text: "我的理解", kind: "plain" }]);
  });

  it("判断两个要点是否同一件事", () => {
    expect(samePoint("学习率过大会震荡", "学习率太大时会来回震荡")).toBe(true);
    expect(samePoint("学习率过大会震荡", "梯度是增长最快的方向")).toBe(false);
    expect(samePoint("学习率过大会震荡", "学习率的选择")).toBe(false);
  });

  it("再讲一遍：数出上次漏掉、这次补上的要点；覆盖率按要点算", () => {
    const previous = result({ missed: [{ point: "学习率过大会震荡", video_id: null, ref_ms: null }] });
    const current = result({ covered: [{ point: "学习率太大时会来回震荡", quote: "" }], missed: [{ point: "x", video_id: null, ref_ms: null }] });
    expect(filledGaps(previous, current)).toEqual(["学习率过大会震荡"]);
    expect(coverage(current)).toBe(0.5);
    expect(coverage(result({}))).toBe(0);
  });

  it("同一句话被两个要点引用时，第二处也要标到", () => {
    const text = "先算梯度。先算梯度。再更新参数。";
    const pieces = markExplanation(
      text,
      result({
        covered: [
          { point: "第一步", quote: "先算梯度。" },
          { point: "第二步", quote: "先算梯度。" },
        ],
      }),
    );
    const covered = pieces.filter((piece) => piece.kind === "covered").map((piece) => piece.text);
    expect(covered).toEqual(["先算梯度。", "先算梯度。"]);
    expect(pieces.map((piece) => piece.text).join("")).toBe(text);
  });

  it("复述草稿按话题保存，讲成功 / 清空时删掉", () => {
    const key = "concept:k1";
    expect(readFeynmanDraft(key)).toBe("");
    writeFeynmanDraft(key, "我理解的梯度下降是……");
    expect(readFeynmanDraft(key)).toContain("梯度下降");
    writeFeynmanDraft(key, "   ");
    expect(readFeynmanDraft(key)).toBe("");
    writeFeynmanDraft(key, "草稿");
    clearFeynmanDraft(key);
    expect(readFeynmanDraft(key)).toBe("");
  });

  it("讲给同学听：标记落回各自那一句，同学的话不标；被截掉的那段照原文补上", () => {
    const turns = [
      { who: "student" as const, kind: "open" as const, text: "往哪走？" },
      { who: "me" as const, text: "沿负梯度走。" },
      { who: "student" as const, kind: "misconception" as const, text: "学习率越大越好吧" },
      { who: "me" as const, text: "学习率越大越好\n就这样" },
      { who: "me" as const, text: "最后一句" },
    ];
    const marked = markDialogue(
      turns,
      // 后端按总字数截断：最后一句只剩两个字。
      "沿负梯度走。\n学习率越大越好\n就这样\n最后",
      result({
        covered: [{ point: "方向", quote: "沿负梯度走" }],
        wrong: [{ quote: "学习率越大越好", correction: "会震荡", video_id: null, ref_ms: null }],
      }),
    );
    expect(marked[0]).toBeNull();
    expect(marked[2]).toBeNull();
    expect(marked[1]).toEqual([
      { text: "沿负梯度走", kind: "covered" },
      { text: "。", kind: "plain" },
    ]);
    expect(marked[3]).toEqual([
      { text: "学习率越大越好", kind: "wrong", note: "会震荡" },
      { text: "\n就这样", kind: "plain" },
    ]);
    expect(marked[4]?.map((piece) => piece.text).join("")).toBe("最后一句");
  });
});
