import { describe, expect, it } from "vitest";
import { localDate, normalizeTemplate, renderStampTemplate, type StampContext } from "./stampTemplate";

const context: StampContext = {
  ms: 452_400.6,
  title: "03 梯度下降的直觉",
  chapter: "学习率：步子迈多大",
  sentence: "学习率太大，参数会在谷底两侧\n来回震荡",
  date: "2026-12-09",
};

describe("记一笔 / 截图说明的模板", () => {
  it("默认就是一个时间戳加空格", () => {
    expect(renderStampTemplate("{{time}} ", context)).toEqual([
      { type: "timestamp", attrs: { ms: 452_401 } },
      { type: "text", text: " " },
    ]);
  });

  it("占位符换成这一刻的内容，时间换成可点的时间戳", () => {
    expect(renderStampTemplate("〔{{chapter}}〕{{time}} > {{sentence}}", context)).toEqual([
      { type: "text", text: "〔学习率：步子迈多大〕" },
      { type: "timestamp", attrs: { ms: 452_401 } },
      { type: "text", text: " > 学习率太大，参数会在谷底两侧 来回震荡" },
    ]);
    expect(renderStampTemplate("{{ time }} {{title}} {{date}}：", context)).toEqual([
      { type: "timestamp", attrs: { ms: 452_401 } },
      { type: "text", text: " 03 梯度下降的直觉 2026-12-09：" },
    ]);
  });

  it("没写时间就放在最前面；结尾是时间戳时补空格", () => {
    expect(renderStampTemplate("{{chapter}}：", context)).toEqual([
      { type: "timestamp", attrs: { ms: 452_401 } },
      { type: "text", text: " 学习率：步子迈多大：" },
    ]);
    expect(renderStampTemplate("看这里 {{time}}", context)).toEqual([
      { type: "text", text: "看这里 " },
      { type: "timestamp", attrs: { ms: 452_401 } },
      { type: "text", text: " " },
    ]);
  });

  it("没有值的占位符连同后面的空格一起去掉，不认识的原样留着", () => {
    expect(renderStampTemplate("{{time}} {{chapter}} {{who}}", { ...context, chapter: null })).toEqual([
      { type: "timestamp", attrs: { ms: 452_401 } },
      { type: "text", text: " {{who}}" },
    ]);
  });

  it("模板只有一行，空了用默认的", () => {
    expect(normalizeTemplate("{{time}}\n{{title}}")).toBe("{{time}} {{title}}");
    expect(normalizeTemplate("   ")).toBe("{{time}} ");
    expect(normalizeTemplate("x".repeat(500))).toHaveLength(120);
  });

  it("日期按本地日历", () => {
    expect(localDate(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
  });
});
