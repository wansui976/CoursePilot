import { describe, expect, it } from "vitest";
import {
  bookCode,
  figuresIn,
  visualPagesIn,
  withoutFigures,
  DOC_BASE_MS,
  PAGE_MS,
  documentOf,
  draftChars,
  isDocumentMs,
  pageOfMs,
  pageStartMs,
  parseDocumentUri,
  resolveDocumentTarget,
  resumePositionMs,
  sectionChoices,
  sectionsAtLevel,
  sectionsByPages,
  type DocumentDraft,
  type DraftPage,
} from "./documents";

function pages(chars: number[]): DraftPage[] {
  return chars.map((count, index) => ({
    number: index + 1,
    blocks: count > 0 ? [{ text: "字".repeat(count) }] : [],
  }));
}

describe("页码和虚拟时间", () => {
  it("第 N 页映射到一段一分钟宽的虚拟时间，来回一致", () => {
    expect(pageStartMs(1)).toBe(DOC_BASE_MS);
    expect(pageStartMs(12)).toBe(DOC_BASE_MS + 11 * PAGE_MS);
    expect(pageOfMs(pageStartMs(12))).toBe(12);
    expect(pageOfMs(pageStartMs(12) + PAGE_MS - 1)).toBe(12);
    expect(pageOfMs(pageStartMs(13))).toBe(13);
  });

  it("真实视频的时间不是页码", () => {
    expect(pageOfMs(0)).toBeNull();
    expect(pageOfMs(5 * 3_600_000)).toBeNull();
    expect(isDocumentMs(90_000)).toBe(false);
    expect(isDocumentMs(pageStartMs(3))).toBe(true);
    expect(pageOfMs(Number.NaN)).toBeNull();
  });
});

describe("讲次记号", () => {
  it("认后端写的 source_uri，文件名里可以有冒号", () => {
    expect(parseDocumentUri("document:pdf:12-40:高等数学: 上册.pdf")).toEqual({
      kind: "pdf",
      firstPage: 12,
      lastPage: 40,
      fileName: "高等数学: 上册.pdf",
    });
    expect(documentOf({ source_uri: "document:docx:1-3:讲义.docx" })?.kind).toBe("docx");
    expect(documentOf({ source_uri: "document:epub:1-3:讲义.epub" })?.kind).toBe("epub");
  });

  it("视频和写坏的记号都不算教材", () => {
    expect(parseDocumentUri(null)).toBeNull();
    expect(parseDocumentUri("https://www.bilibili.com/video/BV1xx")).toBeNull();
    expect(parseDocumentUri("document:pdf:40-12:x.pdf")).toBeNull();
    expect(parseDocumentUri("document:mobi:1-2:x.mobi")).toBeNull();
    expect(parseDocumentUri("document:pdf:0-2:x.pdf")).toBeNull();
  });
});

describe("按目录拆讲", () => {
  const draft: DocumentDraft = {
    kind: "pdf",
    title: "线性代数",
    // 1–2 封面目录，3 第一章标题页，4–9 第一章正文，10–15 第二章，16 参考文献
    pages: pages([30, 400, 40, 3000, 3000, 3000, 3000, 3000, 3000, 3000, 3000, 3000, 3000, 3000, 3000, 600]),
    outline: [
      { title: "第一章 行列式", level: 1, page: 3 },
      { title: "1.1 二阶行列式", level: 2, page: 4 },
      { title: "1.2 三阶行列式", level: 2, page: 7 },
      { title: "第二章 矩阵", level: 1, page: 10 },
      { title: "2.1 矩阵运算", level: 2, page: 10 },
      { title: "2.2 逆矩阵", level: 2, page: 13 },
      { title: "参考文献", level: 1, page: 16 },
    ],
  };

  it("按章：书签前几页合成「开头部分」不默认导，参考文献不默认导", () => {
    const sections = sectionsAtLevel(draft, 1);
    expect(sections.map((one) => [one.title, one.first_page, one.last_page, one.suggested])).toEqual([
      ["开头部分", 1, 2, false],
      ["第一章 行列式", 3, 9, true],
      ["第二章 矩阵", 10, 15, true],
      ["参考文献", 16, 16, false],
    ]);
  });

  it("按节：章标题页太短并进第一节；同一页开始的章和节只留一段", () => {
    const sections = sectionsAtLevel(draft, 2);
    expect(sections.map((one) => [one.title, one.first_page, one.last_page])).toEqual([
      ["开头部分", 1, 2],
      ["1.1 二阶行列式", 3, 6],
      ["1.2 三阶行列式", 7, 9],
      ["2.1 矩阵运算", 10, 12],
      ["2.2 逆矩阵", 13, 15],
      ["参考文献", 16, 16],
    ]);
  });

  it("推荐的拆法排第一，最后永远有整本一讲", () => {
    const choices = sectionChoices(draft);
    expect(choices.map((one) => one.id)).toEqual(["outline-1", "outline-2", "whole"]);
    const whole = choices[choices.length - 1];
    expect(whole.sections).toEqual([
      { title: "线性代数", first_page: 1, last_page: 16, chars: draftChars(draft), suggested: true },
    ]);
  });

  it("只有一个一级条目（书名）时从第二级起", () => {
    const choices = sectionChoices({
      ...draft,
      outline: [
        { title: "线性代数", level: 1, page: 1 },
        ...draft.outline.map((entry) => ({ ...entry, level: entry.level + 1 })),
      ],
    });
    expect(choices[0].id).toBe("outline-2");
    expect(choices[0].sections.map((one) => one.title)).toContain("第二章 矩阵");
  });
});

describe("没有目录的书按页数分", () => {
  it("每讲大约同样多的字，只在页与页之间断", () => {
    const sections = sectionsByPages({ kind: "pdf", title: "x", pages: pages([500, 500, 500, 500, 500]), outline: [] }, 1_000);
    expect(sections.map((one) => [one.first_page, one.last_page, one.chars])).toEqual([
      [1, 2, 1000],
      [3, 4, 1000],
      [5, 5, 500],
    ]);
    expect(sections[0].title).toBe("p.1–p.2");
  });

  it("字少的书不给按页数分，只能整本一讲", () => {
    const choices = sectionChoices({ kind: "docx", title: "讲义", pages: pages([800, 900]), outline: [] });
    expect(choices.map((one) => one.id)).toEqual(["whole"]);
  });

  it("字多的书给按页数分", () => {
    const choices = sectionChoices({
      kind: "pdf",
      title: "x",
      pages: pages(Array.from({ length: 40 }, () => 2_000)),
      outline: [],
    });
    expect(choices[0].id).toBe("pages");
    expect(choices[0].sections.length).toBeGreaterThanOrEqual(3);
  });
});

describe("阅读位置", () => {
  const doc = { kind: "pdf" as const, firstPage: 12, lastPage: 20, fileName: "x.pdf" };

  it("虚拟时间 → 页和页内比例，越界的夹到这一讲的页里", () => {
    expect(resolveDocumentTarget(doc, pageStartMs(15) + PAGE_MS / 2)).toEqual([15, 0.5]);
    expect(resolveDocumentTarget(doc, pageStartMs(3))).toEqual([12, 0]);
    expect(resolveDocumentTarget(doc, pageStartMs(99))).toEqual([20, 0]);
  });

  it("存下的相对位置从这一讲第一页数起", () => {
    expect(resolveDocumentTarget(doc, 0)).toEqual([12, 0]);
    expect(resolveDocumentTarget(doc, 2.25 * PAGE_MS)).toEqual([14, 0.25]);
    expect(resolveDocumentTarget(doc, 50 * PAGE_MS)[0]).toBe(20);
  });

  it("继续学习的位置换回页码，视频原样", () => {
    const video = { source_uri: "document:pdf:12-20:x.pdf" };
    expect(resumePositionMs(video, 3 * PAGE_MS)).toBe(pageStartMs(15));
    expect(resumePositionMs({ source_uri: null }, 95_000)).toBe(95_000);
  });
});

describe("公式和插图", () => {
  const draft: DocumentDraft = {
    kind: "docx",
    title: "讲义",
    outline: [],
    pages: [
      { number: 1, blocks: [{ text: "正文" }, { text: "【图】函数图像", figure: "word/media/image1.png" }] },
      { number: 2, blocks: [{ text: "【图】外链" }, { text: "【图】", figure: "word/media/image2.png" }] },
    ],
  };

  it("只数选中的几讲", () => {
    expect(figuresIn(draft, [{ first_page: 1, last_page: 2 }])).toBe(2);
    expect(figuresIn(draft, [{ first_page: 2, last_page: 2 }])).toBe(1);
    const visual = [
      { page: 2, formula: true, figure: false },
      { page: 9, formula: false, figure: true },
    ];
    expect(visualPagesIn(visual, [{ first_page: 1, last_page: 3 }])).toEqual([visual[0]]);
  });

  it("不看图就去掉图的路径，文字照留", () => {
    const stripped = withoutFigures(draft);
    expect(stripped.pages[0].blocks[1]).toEqual({ text: "【图】函数图像" });
    expect(figuresIn(stripped, [{ first_page: 1, last_page: 2 }])).toBe(0);
    expect(draft.pages[0].blocks[1].figure).toBe("word/media/image1.png");
  });
});

it("认代码块：头尾各一行 ``` 才算", () => {
  expect(bookCode("```\nfor i in range(3):\n    print(i)\n```")).toBe("for i in range(3):\n    print(i)");
  expect(bookCode("行内的 ``` 不算")).toBeNull();
  expect(bookCode("```\n没有收尾")).toBeNull();
});
