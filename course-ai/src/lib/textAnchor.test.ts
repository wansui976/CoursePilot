import { describe, expect, it } from "vitest";
import { approxMatches, editDistance, locateQuote, plainOf, plainProjection } from "./textAnchor";

describe("铅笔批注的锚", () => {
  it("和后端同一个规矩去掉空白和记号，记得每个字原来在哪", () => {
    expect(plainOf("## 学习率\n- **太大**：▶ 02:15")).toBe("学习率-太大：02:15");
    const { plain, map } = plainProjection("a b*c");
    expect(plain).toBe("abc");
    expect(map).toEqual([0, 2, 4]);
  });

  it("编辑距离", () => {
    expect(editDistance("梯度下降", "梯度上升")).toBe(2);
    expect(editDistance("", "abc")).toBe(3);
    expect(editDistance("同样", "同样")).toBe(0);
  });

  it("模糊找：差几个字的片段连同起止位置", () => {
    const text = "前文参数会在谷底两侧来回地震荡后文";
    const [best] = approxMatches(text, "参数在谷底两侧来回震荡", 2);
    expect(best.errors).toBe(2);
    expect(text.slice(best.start, best.end)).toBe("参数会在谷底两侧来回地震荡");
    expect(approxMatches(text, "完全不相干的一句话呢", 2)).toEqual([]);
  });

  it("原文还在就一字不差地锚，几处里挑前后文最像的", () => {
    const plain = "学习率太大会发散。批量太大会占满显存。";
    expect(locateQuote(plain, { quote: "太大" })).toEqual({ start: 3, end: 5, exact: true });
    expect(locateQuote(plain, { quote: "太大", prefix: "发散。批量", suffix: "会占满" })).toEqual({
      start: 11,
      end: 13,
      exact: true,
    });
  });

  it("短原文差一个字可能意思反了：前后文对不上就不锚", () => {
    const plain = "学习率太小时收敛很慢，要等很久。";
    // 「太大」改成了「太小」：原文只有 4 个字，前后文也不一样，宁可找不到。
    expect(locateQuote(plain, { quote: "学习率太大", prefix: "发散的原因", suffix: "会来回跳" })).toBeNull();
    // 老批注没有前后文：不到 8 个字不模糊找。
    expect(locateQuote(plain, { quote: "学习率太大" })).toBeNull();
  });

  it("前后文对得上，原文改了几个字也找得到", () => {
    const plain = "前面一段。学习率过大时参数会在谷底两侧来回地震荡，甚至发散。";
    const match = locateQuote(plain, {
      quote: "参数在谷底两侧来回震荡",
      prefix: "前面一段。学习率太大时",
      suffix: "，甚至发散。",
    });
    expect(match?.exact).toBe(false);
    expect(plain.slice(match!.start, match!.end)).toBe("参数会在谷底两侧来回地震荡");
  });
});
