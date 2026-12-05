import { describe, expect, it } from "vitest";
import { countWords, readingMinutes } from "./wordCount";

describe("countWords", () => {
  it("counts CJK characters and Latin words, not punctuation", () => {
    expect(countWords("梯度下降，学习率。")).toBe(7);
    expect(countWords("Gradient descent uses the learning-rate α.")).toBe(5);
    expect(countWords("用 SGD 训练 3.5 个 epoch")).toBe(7);
    expect(countWords("  \n ")).toBe(0);
  });

  it("estimates reading time", () => {
    expect(readingMinutes(0)).toBe(1);
    expect(readingMinutes(1200)).toBe(3);
  });
});
