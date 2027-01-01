import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { act, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pageStartMs } from "@/lib/documents";
import type { TranscriptSegment, Video } from "@/lib/types";
import { usePlayer } from "@/stores/player";
import { DocumentStage } from "./DocumentStage";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    transcripts: { list: vi.fn() },
    documents: { file: vi.fn() },
    stats: { logWatch: vi.fn().mockResolvedValue(undefined), saveVideoProgress: vi.fn().mockResolvedValue(undefined) },
  },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

const video: Video = {
  id: "d1",
  course_id: "c1",
  title: "第一章 随机事件",
  source_type: "local",
  source_uri: "document:docx:3-4:概率论讲义.docx",
  file_path: "/books/概率论讲义.docx",
  duration_ms: null,
  width: null,
  height: null,
  order_index: 0,
  data_dir: "/data/d1",
  processed_status: "done",
  created_at: 0,
  subtitle_path: null,
  subtitle_lang: null,
  subtitle_autocorrect: null,
  subtitle_missing: null,
  bilibili_cid: null,
  crop_top: null,
  crop_right: null,
  crop_bottom: null,
  crop_left: null,
  folder_id: null,
};

function segment(id: number, page: number, text: string, offset = 0): TranscriptSegment {
  const start = pageStartMs(page) + offset;
  return { id, video_id: "d1", segment_idx: id, start_ms: start, end_ms: start + 1000, text };
}

function renderStage() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DocumentStage video={video} />
    </QueryClientProvider>,
  );
}

describe("DocumentStage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    // jsdom 没有 scrollTo。
    Element.prototype.scrollTo = vi.fn();
    // jsdom 也不排版：各页 offsetTop 都是 0，下一帧算「读到哪」会落在最后一页。按页的先后往下排，每页 1000px 高。
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.docPage === undefined || !this.parentElement) return 0;
      return [...this.parentElement.querySelectorAll(":scope > [data-doc-page]")].indexOf(this) * 1000;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.docPage === undefined ? 0 : 1000;
    });
    usePlayer.setState({ videoId: "d1", currentMs: 0, seekRequest: null, pendingSeek: null });
    mockIpc.transcripts.list.mockResolvedValue([
      segment(1, 3, "## 第一章 随机事件"),
      segment(2, 3, "随机试验的结果事先不能确定。", 20_000),
      segment(3, 4, "## 1.1 样本空间"),
      segment(4, 4, "所有可能结果组成的集合叫样本空间。", 30_000),
    ]);
  });

  it("Word 教材按页排成原文：标题用标题字，每页标页码，页码栏写这一讲的第几页", async () => {
    renderStage();
    const reader = await screen.findByRole("document", { name: "教材：第一章 随机事件" });
    const pages = await within(reader).findAllByRole("article");
    expect(pages.map((page) => page.getAttribute("aria-label"))).toEqual(["p.3", "p.4"]);
    expect(within(pages[0]).getByText("第一章 随机事件")).toHaveClass("ca-doc-h");
    expect(within(pages[1]).getByText("所有可能结果组成的集合叫样本空间。")).toHaveClass("ca-doc-p");
    // 等落位那一帧算完「读到哪」再看页码栏（CI 慢时这一帧常常已经跑过）。
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });
    expect(screen.getByRole("button", { name: "上一页" })).toBeDisabled();
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    // Word 没有原书页可看，不给「原书 / 文字」切换，也不去要原文件。
    expect(screen.queryByRole("radiogroup", { name: "阅读方式" })).not.toBeInTheDocument();
    expect(mockIpc.documents.file).not.toHaveBeenCalled();
  });

  it("电子书的代码块照原样换行，不当正文排", async () => {
    mockIpc.transcripts.list.mockResolvedValue([
      segment(1, 3, "## 快速排序"),
      segment(2, 3, "```\ndef sort(a):\n    return a  # 价格 $5\n```", 20_000),
    ]);
    renderStage();
    const reader = await screen.findByRole("document", { name: "教材：第一章 随机事件" });
    const code = await within(reader).findByText(/def sort/);
    expect(code.closest("pre")).toHaveClass("ca-doc-code");
    expect(code.textContent).toBe("def sort(a):\n    return a  # 价格 $5");
  });

  it("打开就报读到的位置（虚拟时间），别处点来的跳转打开时消费掉", async () => {
    usePlayer.setState({ pendingSeek: { videoId: "d1", ms: pageStartMs(4) } });
    renderStage();
    await screen.findAllByRole("article");
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });
    expect(usePlayer.getState().pendingSeek).toBeNull();
    expect(usePlayer.getState().currentMs).toBeGreaterThanOrEqual(pageStartMs(3));
  });
});
