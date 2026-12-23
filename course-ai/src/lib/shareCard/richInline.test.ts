import { describe, expect, it } from "vitest";
import { marksByLine, readableMath, richInline } from "./richInline";

describe("richInline", () => {
  it("高亮留下位置和颜色，记号本身不画出来", () => {
    expect(richInline('太大会==震荡==，<mark data-color="blue" style="background: rgba(1, 2, 3, 0.3)">太小</mark>很慢')).toEqual({
      text: "太大会震荡，太小很慢",
      marks: [
        { start: 3, end: 5, color: "yellow" },
        { start: 6, end: 8, color: "blue" },
      ],
    });
  });

  it("加粗套着高亮、中间有时间戳也对得上位置", () => {
    const rich = richInline("▶ [02:15] **先看==负梯度 [01:00]==方向**");
    expect(rich.text).toBe("先看负梯度方向");
    expect(rich.marks.map((m) => rich.text.slice(m.start, m.end))).toEqual(["负梯度"]);
  });

  it("转义过的字照写，互链只写名字，嵌入的图不画", () => {
    expect(richInline("a \\=\\=b== 和 2 \\* 3 \\* 4，见 [[学习率衰减]]、[[讲/03|第三讲]] ![[a.png]]")).toEqual({
      text: "a ==b== 和 2 * 3 * 4，见 学习率衰减、第三讲",
      marks: [],
    });
  });

  it("斜体、删除线去掉记号；下划线变量名、比较号不动", () => {
    expect(richInline("_斜体_ ~~划掉~~ `x*y*z` max_len_x，a < b 且 c > d").text).toBe(
      "斜体 划掉 x*y*z max_len_x，a < b 且 c > d",
    );
  });

  it("价钱不当公式，教材页码和时间戳一样去掉", () => {
    expect(richInline("$5 和 $10 [p.12]").text).toBe("$5 和 $10");
  });
});

describe("readableMath", () => {
  it.each([
    ["\\theta \\leftarrow \\theta - \\eta \\nabla L", "θ ← θ - η∇L"],
    ["w_{t+1} = w_t - 0.1", "wₜ₊₁ = wₜ - 0.1"],
    ["\\frac{1}{2}mv^2", "1/2mv²"],
    ["\\frac{a+b}{\\sqrt{x_1}}", "(a+b)/√x₁"],
    ["\\sum_{i=1}^{n} x_i \\leq 10\\%", "∑ᵢ₌₁ⁿ xᵢ ≤ 10%"],
    ["\\text{损失} \\to 0", "损失 → 0"],
    ["e^{kx+b}", "e^(kx+b)"],
    ["90^\\circ \\alpha x", "90° αx"],
  ])("%s", (latex, expected) => {
    expect(readableMath(latex)).toBe(expected);
  });
});

describe("marksByLine", () => {
  it("一处高亮跨两行，每行各划一段；断行丢掉的空格不影响位置", () => {
    const text = "hello big world";
    expect(marksByLine(text, ["hello big", "world"], [{ start: 6, end: 13, color: "pink" }])).toEqual([
      [{ start: 6, end: 9, color: "pink" }],
      [{ start: 0, end: 3, color: "pink" }],
    ]);
  });
});
