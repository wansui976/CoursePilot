import { describe, expect, it } from "vitest";
import {
  applyOutline,
  assignHeadings,
  classifyVisualPage,
  formulaScore,
  joinText,
  linesToBlocks,
  looksScanned,
  ocrTextToBlocks,
  patternHeadingLevel,
  runsToLines,
  stripRunningHeaders,
  type TextLine,
  type TextRun,
} from "./pdfText";

function run(str: string, x: number, y: number, size = 10, eol = false): TextRun {
  return { str, x, y, width: str.length * size, size, eol };
}

function line(text: string, y: number, options: Partial<TextLine> = {}): TextLine {
  const size = options.size ?? 10;
  const x = options.x ?? 50;
  return { text, x, y, right: options.right ?? 500, size, ...options };
}

describe("joinText", () => {
  it("中文直接接，西文补空格，断词接回去", () => {
    expect(joinText("矩阵的", "乘法")).toBe("矩阵的乘法");
    expect(joinText("matrix", "product")).toBe("matrix product");
    expect(joinText("multi-", "plication")).toBe("multiplication");
    expect(joinText("A 的秩", "rank")).toBe("A 的秩rank");
  });
});

describe("runsToLines", () => {
  it("按内容流顺序拼行，基线跳了就换行", () => {
    const lines = runsToLines([
      run("第一", 50, 700),
      run("行", 70, 700),
      run("第二行", 50, 685),
    ]);
    expect(lines.map((one) => one.text)).toEqual(["第一行", "第二行"]);
  });

  it("西文片段之间有空隙时补空格，pdf.js 标的换行照换", () => {
    const lines = runsToLines([
      run("Linear", 50, 700, 10),
      run("algebra", 120, 700, 10, true),
      run("next", 50, 700, 10),
    ]);
    expect(lines.map((one) => one.text)).toEqual(["Linear algebra", "next"]);
  });

  it("上标这类基线小跳不换行", () => {
    const lines = runsToLines([run("x", 50, 700), run("2", 60, 703, 6), run("+1", 66, 700)]);
    expect(lines).toHaveLength(1);
    expect(lines[0].text).toBe("x2+1");
    expect(lines[0].size).toBe(10);
  });
});

describe("stripRunningHeaders", () => {
  it("去掉每页重复的书名页眉和页码，正文里的数字不动", () => {
    const pages = Array.from({ length: 6 }, (_, index) => [
      line("高等数学（第七版）", 800),
      line(`第 ${index + 1} 章的正文`, 700),
      line("2024 年版的说明文字", 600),
      line(String(index + 10), 40),
    ]);
    const stripped = stripRunningHeaders(pages);
    expect(stripped[0].map((one) => one.text)).toEqual(["第 1 章的正文", "2024 年版的说明文字"]);
    expect(stripped[5].map((one) => one.text)).toEqual(["第 6 章的正文", "2024 年版的说明文字"]);
  });

  it("页数太少时只去页码", () => {
    const stripped = stripRunningHeaders([[line("讲义", 800), line("正文", 700), line("- 1 -", 40)]]);
    expect(stripped[0].map((one) => one.text)).toEqual(["讲义", "正文"]);
  });
});

describe("linesToBlocks", () => {
  it("写满的行接成一段；没写满的行结束一段；首行缩进起新段", () => {
    const blocks = linesToBlocks([
      line("第一段第一行写满了", 700, { right: 500 }),
      line("第一段最后一行。", 686, { right: 300 }),
      line("第二段缩进的开头", 672, { x: 70, right: 500 }),
      line("第二段的结尾。", 658, { right: 280 }),
    ]);
    expect(blocks.map((one) => one.text)).toEqual(["第一段第一行写满了第一段最后一行。", "第二段缩进的开头第二段的结尾。"]);
  });

  it("字号变了、行距拉大都另起一段", () => {
    const blocks = linesToBlocks([
      line("第一章 行列式", 760, { size: 18, right: 200 }),
      line("正文第一行", 720, { right: 500 }),
      line("正文第二行", 706, { right: 500 }),
      line("隔了一大段", 640, { right: 500 }),
    ]);
    expect(blocks.map((one) => one.text)).toEqual(["第一章 行列式", "正文第一行正文第二行", "隔了一大段"]);
    expect(blocks[0].size).toBe(18);
  });
});

describe("标题", () => {
  it("按写法认标题级别", () => {
    expect(patternHeadingLevel("第三章 线性方程组")).toBe(1);
    expect(patternHeadingLevel("Chapter 2 Matrices")).toBe(1);
    expect(patternHeadingLevel("第二节 克拉默法则")).toBe(2);
    expect(patternHeadingLevel("3.2 向量组的秩")).toBe(2);
    expect(patternHeadingLevel("3.2.1 极大无关组")).toBe(3);
    expect(patternHeadingLevel("一、基本概念")).toBe(3);
    expect(patternHeadingLevel("3.14 是圆周率的近似值，")).toBeNull();
    expect(patternHeadingLevel("由定理 3.2 可知，这里的结论成立。")).toBeNull();
    expect(patternHeadingLevel("2.5")).toBeNull();
  });

  it("比正文大的短段按字号排级别；书签占掉的级数往下让", () => {
    const body = { text: "正文".repeat(200), size: 10, lines: 8 };
    const pages = [
      [{ text: "第一章 行列式", size: 20, lines: 1 }, body, { text: "行列式的定义", size: 14, lines: 1 }, body],
      [{ text: "排列", size: 14, lines: 1 }, body],
    ];
    expect(assignHeadings(pages).map((blocks) => blocks.map((one) => one.heading ?? 0))).toEqual([
      [1, 0, 2, 0],
      [2, 0],
    ]);
    expect(assignHeadings(pages, 2)[0][0].heading).toBe(3);
  });

  it("书签条目对到正文：认出同名段、拆开挤在一起的标题、找不到就补一个", () => {
    const out = applyOutline(
      [
        { number: 1, blocks: [{ text: "前言" }, { text: "第 一 章  行列式" }, { text: "正文" }] },
        { number: 2, blocks: [{ text: "1.1 二阶行列式 我们先看两个方程的方程组。" }] },
        { number: 3, blocks: [{ text: "这一页的标题是图片" }] },
      ],
      [
        { title: "第一章 行列式", level: 1, page: 1 },
        { title: "1.1 二阶行列式", level: 2, page: 2 },
        { title: "1.2 三阶行列式", level: 2, page: 3 },
      ],
    );
    expect(out[0].blocks[1]).toEqual({ text: "第 一 章  行列式", heading: 1 });
    expect(out[1].blocks).toEqual([
      { text: "1.1 二阶行列式", heading: 2 },
      { text: "我们先看两个方程的方程组。" },
    ]);
    expect(out[2].blocks[0]).toEqual({ text: "1.2 三阶行列式", heading: 2 });
  });
});

describe("扫描件", () => {
  it("平均每页没几个字就当扫描件", () => {
    expect(looksScanned([{ number: 1, blocks: [] }, { number: 2, blocks: [{ text: "12" }] }])).toBe(true);
    expect(looksScanned([{ number: 1, blocks: [{ text: "字".repeat(300) }] }])).toBe(false);
    expect(looksScanned([])).toBe(true);
  });

  it("OCR 的行排成段：句末又没写满的行结束一段，章标题单独成段", () => {
    const text = [
      "第二章 矩阵",
      "矩阵是由数排成的矩形数表，它在线性代",
      "数里处处都要用到。",
      "定义 1 由 m×n 个数排成的 m 行 n 列",
      "的数表称为矩阵。",
      "37",
    ].join("\n");
    expect(ocrTextToBlocks(text)).toEqual([
      { text: "第二章 矩阵", heading: 1 },
      { text: "矩阵是由数排成的矩形数表，它在线性代数里处处都要用到。" },
      { text: "定义 1 由 m×n 个数排成的 m 行 n 列的数表称为矩阵。" },
    ]);
  });
});

describe("公式和插图页", () => {
  const run = (str: string, x: number, y: number, size = 10): TextRun => ({
    str,
    x,
    y,
    width: str.length * size * 0.5,
    size,
    eol: false,
  });

  it("上下标、大符号、数学斜体字母、私用区字符算公式分，正文里的希腊字母只算一点", () => {
    expect(formulaScore([run("设随机变量 X 服从参数为 λ 的泊松分布，P(X = k) = λ^k e^(−λ) / k!", 0, 700)])).toBe(1);
    const formula = [
      run("𝑓(𝑥) = ∫", 0, 700),
      run("0", 40, 696, 7),
      run("1", 44, 706, 7),
      run("𝑥", 50, 700),
      run("2", 56, 704, 7),
      run("d𝑥 ≤ \uf0e5", 62, 700),
    ];
    // 数学斜体 𝑓 𝑥 𝑥 𝑥（4）+ ∫（2）+ 私用区（2）+ ≤（0.25）+ 3 个上下标（6）
    expect(formulaScore(formula)).toBe(14.25);
    // 汉字、长串、同一基线的小字不算上下标。
    expect(formulaScore([run("正文", 0, 700), run("注释文字", 30, 700, 7), run("脚注", 60, 704, 7)])).toBe(0);
  });

  it("够公式分或画了图的页才算", () => {
    expect(classifyVisualPage(3, 4, { imageArea: 0.01, paths: 3 })).toBeNull();
    expect(classifyVisualPage(3, 8, null)).toEqual({ page: 3, formula: true, figure: false });
    expect(classifyVisualPage(4, 0, { imageArea: 0.3, paths: 0 })).toEqual({ page: 4, formula: false, figure: true });
    expect(classifyVisualPage(5, 0, { imageArea: 0, paths: 60 })).toEqual({ page: 5, formula: false, figure: true });
  });
});
