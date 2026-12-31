import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { documentKindOfPath, type DocumentDraft } from "@/lib/documents";
import { ImportDocumentDialog } from "./ImportDocumentDialog";

const { mockIpc, mockPdf } = vi.hoisted(() => ({
  mockIpc: {
    documents: {
      parse: vi.fn(),
      readFile: vi.fn(),
      import: vi.fn(),
      saveCover: vi.fn(),
      savePageImage: vi.fn(),
      processImports: vi.fn(),
    },
    tools: { ocrImage: vi.fn() },
  },
  mockPdf: {
    extractPdfDraft: vi.fn(),
    renderCovers: vi.fn(),
    renderPageImages: vi.fn(),
  },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("@/lib/pdfDocument", () => mockPdf);

const body = (chars: number) => [{ text: "字".repeat(chars) }];

const draft: DocumentDraft = {
  kind: "docx",
  title: "概率论讲义",
  pages: [
    { number: 1, blocks: [{ text: "目录", heading: 1 }, { text: "第一章……1" }] },
    { number: 2, blocks: [{ text: "第一章 随机事件", heading: 1 }, ...body(3000)] },
    { number: 3, blocks: body(3000) },
    { number: 4, blocks: [{ text: "第二章 随机变量", heading: 1 }, ...body(3000)] },
  ],
  outline: [
    { title: "目录", level: 1, page: 1 },
    { title: "第一章 随机事件", level: 1, page: 2 },
    { title: "第二章 随机变量", level: 1, page: 4 },
  ],
  estimated_pages: true,
};

function renderDialog(path: string) {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ImportDocumentDialog courseId="c1" path={path} onClose={onClose} />
    </QueryClientProvider>,
  );
  return { onClose };
}

describe("ImportDocumentDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIpc.documents.parse.mockResolvedValue(draft);
    mockIpc.documents.import.mockResolvedValue([]);
  });

  it("认文件类型", () => {
    expect(documentKindOfPath("/a/b/线代.PDF")).toBe("pdf");
    expect(documentKindOfPath("C:\\书\\讲义.docx")).toBe("docx");
    expect(documentKindOfPath("/a/操作系统.EPUB")).toBe("epub");
    expect(documentKindOfPath("/a/讲义.doc")).toBeNull();
  });

  it("Word 按章列出几讲，目录默认不勾；导入时只交勾上的", async () => {
    const { onClose } = renderDialog("/books/概率论讲义.docx");
    const list = await screen.findByRole("list", { name: "要导入的部分" });
    expect(mockIpc.documents.parse).toHaveBeenCalledWith("/books/概率论讲义.docx");
    expect(screen.getByText("这份 Word 没记下分页，页码是按字数估的。")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "按章 · 3 讲" })).toHaveAttribute("aria-checked", "true");

    const boxes = within(list).getAllByRole("checkbox");
    expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([false, true, true]);
    expect(within(list).getByText("p.2–p.3")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "导入 2 讲" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockIpc.documents.import).toHaveBeenCalledWith("c1", "/books/概率论讲义.docx", draft, [
      { title: "第一章 随机事件", first_page: 2, last_page: 3 },
      { title: "第二章 随机变量", first_page: 4, last_page: 4 },
    ], false, undefined);
    expect(mockPdf.renderCovers).not.toHaveBeenCalled();
    // 没有图：不出「看图」那一项，也不推迟处理。
    expect(screen.queryByText(/看图/)).not.toBeInTheDocument();
    expect(mockIpc.documents.processImports).not.toHaveBeenCalled();
  });

  it("EPUB 走后端解析，说清楚页码是估的；插图可以让 AI 看", async () => {
    const book: DocumentDraft = {
      ...draft,
      kind: "epub",
      pages: draft.pages.map((page) =>
        page.number === 4 ? { ...page, blocks: [...page.blocks, { text: "【图】", figure: "OEBPS/img/a.png" }] } : page,
      ),
    };
    mockIpc.documents.parse.mockResolvedValue(book);
    mockIpc.documents.import.mockResolvedValue([{ id: "v1", source_uri: "document:epub:2-3:概率论讲义.epub" }]);
    const { onClose } = renderDialog("/books/概率论讲义.epub");
    await screen.findByRole("list", { name: "要导入的部分" });
    expect(mockIpc.documents.parse).toHaveBeenCalledWith("/books/概率论讲义.epub");
    expect(screen.getByText(/^EPUB · 4 页/)).toBeInTheDocument();
    expect(screen.getByText("电子书没有固定页码，这里的页码是按字数估的。")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /插图让 AI 看图写说明（1 张）/ })).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "导入 2 讲" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    // 勾着看图：图的路径留着，后端自己从压缩包里取。
    expect(mockIpc.documents.import.mock.calls[0][2]).toEqual(book);
    expect(mockPdf.renderCovers).not.toHaveBeenCalled();
  });

  it("别的格式不收，说清楚能导入哪几种", async () => {
    renderDialog("/books/讲义.mobi");
    expect(await screen.findByRole("alert")).toHaveTextContent("mobi / azw3 请先转成 .epub");
    expect(mockIpc.documents.parse).not.toHaveBeenCalled();
  });

  it("换成整本一讲；手动勾上默认不导的段", async () => {
    renderDialog("/books/概率论讲义.docx");
    const list = await screen.findByRole("list", { name: "要导入的部分" });
    fireEvent.click(within(list).getAllByRole("checkbox")[0]);
    expect(screen.getByRole("button", { name: "导入 3 讲" })).toBeEnabled();

    fireEvent.click(screen.getByRole("radio", { name: "整本一讲" }));
    expect(within(screen.getByRole("list", { name: "要导入的部分" })).getAllByRole("checkbox")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "导入 1 讲" })).toBeEnabled();
  });

  it("PDF 读完画封面：每讲第一页存成封面", async () => {
    const pdfDraft: DocumentDraft = { ...draft, kind: "pdf", estimated_pages: false };
    mockIpc.documents.readFile.mockResolvedValue(new ArrayBuffer(8));
    mockPdf.extractPdfDraft.mockResolvedValue({ draft: pdfDraft, ocrPages: 2, visual: [] });
    mockPdf.renderCovers.mockResolvedValue(new Map([[2, "AAAA"], [4, "BBBB"]]));
    mockIpc.documents.import.mockResolvedValue([
      { id: "v1", source_uri: "document:pdf:2-3:概率论讲义.pdf" },
      { id: "v2", source_uri: "document:pdf:4-4:概率论讲义.pdf" },
    ]);
    const { onClose } = renderDialog("/books/概率论讲义.pdf");
    await screen.findByRole("list", { name: "要导入的部分" });
    expect(mockPdf.extractPdfDraft.mock.calls[0][1]).toBe("概率论讲义");
    expect(screen.getByText("有 2 页是扫描的图片，文字是 OCR 认出来的，可能有错字。")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "导入 2 讲" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockPdf.renderCovers.mock.calls[0][1]).toEqual([2, 4]);
    expect(mockIpc.documents.saveCover).toHaveBeenCalledWith("v1", "AAAA");
    expect(mockIpc.documents.saveCover).toHaveBeenCalledWith("v2", "BBBB");
  });

  it("PDF 有公式、插图页：导入先不处理，把新建那几讲的这些页画成图存好再开始处理", async () => {
    const pdfDraft: DocumentDraft = { ...draft, kind: "pdf", estimated_pages: false };
    mockIpc.documents.readFile.mockResolvedValue(new ArrayBuffer(8));
    mockPdf.extractPdfDraft.mockResolvedValue({
      draft: pdfDraft,
      ocrPages: 0,
      visual: [
        { page: 1, formula: true, figure: false },
        { page: 3, formula: true, figure: false },
        { page: 4, formula: false, figure: true },
      ],
    });
    mockPdf.renderCovers.mockResolvedValue(new Map());
    mockPdf.renderPageImages.mockImplementation(async (_data, pages: number[], save) => {
      for (const page of pages) await save(page, `IMG${page}`);
      return pages.length;
    });
    mockIpc.documents.import.mockResolvedValue([
      { id: "v1", source_uri: "document:pdf:2-3:概率论讲义.pdf", processed_status: "pending" },
      // 同一段以前导过：给回已有那讲，不再画它的页。
      { id: "v2", source_uri: "document:pdf:4-4:概率论讲义.pdf", processed_status: "done" },
    ]);
    const { onClose } = renderDialog("/books/概率论讲义.pdf");
    await screen.findByRole("list", { name: "要导入的部分" });
    // 目录那页（p.1）没勾，不算。
    const option = screen.getByRole("checkbox", { name: /公式和插图页让 AI 看图重写（2 页）/ });
    expect(option).toBeChecked();
    expect(screen.getByText(/1 页排了公式、1 页有插图/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "导入 2 讲" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockIpc.documents.import.mock.calls[0][4]).toBe(true);
    expect(mockPdf.renderPageImages.mock.calls[0][1]).toEqual([3]);
    expect(mockIpc.documents.savePageImage).toHaveBeenCalledWith("v1", 3, "IMG3");
    expect(mockIpc.documents.processImports).toHaveBeenCalledWith(["v1"]);
  });

  it("不看图：照常导入、马上处理；Word 的图去掉路径", async () => {
    const withFigure: DocumentDraft = {
      ...draft,
      pages: draft.pages.map((page) =>
        page.number === 2 ? { ...page, blocks: [...page.blocks, { text: "【图】示意图", figure: "word/media/a.png" }] } : page,
      ),
    };
    mockIpc.documents.parse.mockResolvedValue(withFigure);
    const { onClose } = renderDialog("/books/概率论讲义.docx");
    const option = await screen.findByRole("checkbox", { name: /插图让 AI 看图写说明（1 张）/ });
    fireEvent.click(option);
    fireEvent.click(screen.getByRole("button", { name: "导入 2 讲" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const [, , sent, , defer] = mockIpc.documents.import.mock.calls[0];
    expect(defer).toBe(false);
    expect(sent.pages[1].blocks.at(-1)).toEqual({ text: "【图】示意图" });
    expect(mockIpc.documents.processImports).not.toHaveBeenCalled();
  });

  it("读不出来时说清楚原因", async () => {
    mockIpc.documents.readFile.mockResolvedValue(new ArrayBuffer(8));
    mockPdf.extractPdfDraft.mockRejectedValue(Object.assign(new Error("password"), { reason: "password" }));
    renderDialog("/books/加密.pdf");
    expect(await screen.findByRole("alert")).toHaveTextContent("这份 PDF 加了打开密码");
  });
});
