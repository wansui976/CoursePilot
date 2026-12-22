import "@testing-library/jest-dom/vitest";
import i18n from "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SyllabusEntry, SyllabusView } from "@/lib/ipc";
import { useInlineAsk } from "@/stores/inlineAsk";
import { SyllabusMap } from "./SyllabusMap";

const { syllabus, conceptMastery, openUrl, progress } = vi.hoisted(() => {
  const progress: { report: ((next: { done: number; total: number }) => void) | null } = { report: null };
  return {
    progress,
    syllabus: {
      get: vi.fn(),
      preview: vi.fn(),
      docxText: vi.fn(),
      save: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
      map: vi.fn(),
      cancelMap: vi.fn(async () => undefined),
      onProgress: vi.fn(async (_id: string, report: (next: { done: number; total: number }) => void) => {
        progress.report = report;
        return () => {};
      }),
    },
    conceptMastery: vi.fn(async () => [] as unknown[]),
    openUrl: vi.fn(async () => undefined),
  };
});
vi.mock("@/lib/ipc", () => ({ ipc: { syllabus, srs: { conceptMastery }, tools: { ocrImage: vi.fn() } } }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

const row = (patch: Partial<SyllabusEntry>): SyllabusEntry => ({
  id: "s1",
  section: "一、极限",
  text: "理解极限的概念",
  level: "understand",
  level_in_text: true,
  topic: "极限",
  state: "concepts",
  partial: false,
  concepts: [{ id: "k1", name: "极限" }],
  hits: [],
  ...patch,
});
const mapped: SyllabusView = {
  exam_plan_id: "",
  course_id: "c1",
  source_text: "一、极限\n1. 理解极限的概念",
  items: [
    row({}),
    row({
      id: "s2",
      text: "夹逼准则",
      level: "master",
      level_in_text: false,
      state: "mentioned",
      concepts: [],
      hits: [{ video_id: "v2", video_title: "02 极限.mp4", start_ms: 135_000 }],
    }),
    row({ id: "s3", section: "二、导数", text: "会求渐近线", topic: "渐近线", state: "gap", concepts: [] }),
  ],
  mapped_at: 1,
  to_map: 0,
  concept_count: 3,
  running: false,
};

let nextExam = 0;
function renderMap(view: SyllabusView | null, props: Partial<Parameters<typeof SyllabusMap>[0]> = {}) {
  // 展开到哪、滚到哪按考试记在模块里：每条测试换一场考试。
  const id = `e${(nextExam += 1)}`;
  syllabus.get.mockImplementation(async () => (view ? { ...view, exam_plan_id: id } : null));
  const handlers = { onClose: vi.fn(), onJump: vi.fn(), onOpenConcept: vi.fn(), onOpenKnowledge: vi.fn() };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = (
    <QueryClientProvider client={client}>
      <SyllabusMap exams={[{ id, name: "期末考试" }]} courseName="高等数学" {...handlers} {...props} />
    </QueryClientProvider>
  );
  return { id, ui, ...handlers, ...render(ui) };
}

describe("考纲对照", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    vi.clearAllMocks();
    conceptMastery.mockResolvedValue([]);
    useInlineAsk.setState({ pending: null });
  });

  it("一条一行写状态，展开看对上了哪个知识点、点了去那个知识点", async () => {
    conceptMastery.mockResolvedValue([
      {
        concept_id: "k1", cards: 2, reviewed: 2, retention: 0.9, last_reviewed: null, open_mistakes: 0,
        feynman: null, guessed_right: 0, sure_wrong: 0, variants: 0, variants_right: 0,
      },
    ]);
    const { onOpenConcept, onClose } = renderMap(mapped);
    const first = await screen.findByRole("button", { name: /理解极限的概念.*掌握了/ });
    expect(screen.getByRole("button", { name: /夹逼准则.*讲到过/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /会求渐近线.*课里没讲/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "二、导数" })).toBeInTheDocument();
    // 原文开头写着程度的不再挂一个，写在别处的才挂。
    expect(within(first).queryByText("理解")).not.toBeInTheDocument();
    expect(screen.getByText("掌握", { selector: ".ca-syllabus-level" })).toBeInTheDocument();

    fireEvent.click(first);
    const detail = screen.getByRole("region", { name: "理解极限的概念" });
    expect(detail).toHaveTextContent("90%");
    fireEvent.click(within(detail).getByRole("button", { name: "极限" }));
    expect(onClose).toHaveBeenCalled();
    expect(onOpenConcept).toHaveBeenCalledWith("k1", "极限");
  });

  it("讲到过的能跳到那一刻", async () => {
    const { onJump } = renderMap(mapped);
    fireEvent.click(await screen.findByRole("button", { name: /夹逼准则/ }));
    fireEvent.click(screen.getByRole("button", { name: /02 极限.*02:15/ }));
    expect(onJump).toHaveBeenCalledWith("v2", 135_000);
  });

  it("课里没讲的：带着这一条去问助手，或者去 B 站搜", async () => {
    const { onClose } = renderMap(mapped);
    fireEvent.click(await screen.findByRole("button", { name: /会求渐近线/ }));
    fireEvent.click(screen.getByRole("button", { name: "在 B 站找" }));
    expect(openUrl).toHaveBeenCalledWith(
      `https://search.bilibili.com/all?keyword=${encodeURIComponent("高等数学 渐近线")}`,
    );
    fireEvent.click(screen.getByRole("button", { name: "让助手讲一下" }));
    expect(onClose).toHaveBeenCalled();
    expect(useInlineAsk.getState().pending).toMatchObject({
      text: "高等数学 · 二、导数：会求渐近线",
      template: "syllabus",
    });
  });

  it("筛选只留课里没讲的；离开再回来还停在刚才那一条", async () => {
    const { ui, unmount } = renderMap(mapped);
    fireEvent.click(await screen.findByRole("button", { name: /^课里没讲/ }));
    expect(screen.queryByText("夹逼准则")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /会求渐近线/ }));
    unmount();
    render(ui);
    expect(await screen.findByRole("button", { name: "让助手讲一下" })).toBeInTheDocument();
    expect(screen.queryByText("夹逼准则")).not.toBeInTheDocument();
  });

  it("打开不请模型，点了才对照，对照时写进度、能停", async () => {
    const fresh: SyllabusView = {
      ...mapped,
      mapped_at: null,
      to_map: 3,
      items: mapped.items.map((item) => ({ ...item, state: "pending", concepts: [], hits: [] })),
    };
    let finish: () => void = () => {};
    syllabus.map.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    const { id } = renderMap(fresh);
    const start = await screen.findByRole("button", { name: "开始对照" });
    expect(syllabus.map).not.toHaveBeenCalled();
    // 还没对照：不写统计和筛选，条目也不能展开。
    expect(screen.queryByText("课里讲到")).not.toBeInTheDocument();
    expect(screen.queryByText("还没对照")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /理解极限的概念/ })).not.toBeInTheDocument();

    fireEvent.click(start);
    await waitFor(() => expect(progress.report).toBeTruthy());
    act(() => progress.report?.({ done: 2, total: 3 }));
    expect(screen.getByText("正在对照 2/3 条")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(syllabus.cancelMap).toHaveBeenCalledWith(id);

    syllabus.get.mockImplementation(async () => ({ ...mapped, exam_plan_id: id }));
    await act(async () => finish());
    expect(await screen.findByText("课里讲到")).toBeInTheDocument();
  });

  it("自己停的不当成出错", async () => {
    syllabus.map.mockRejectedValue({ kind: "cancelled", message: "已取消" });
    renderMap({ ...mapped, to_map: 1 });
    fireEvent.click(await screen.findByRole("button", { name: "重新对一遍" }));
    await waitFor(() => expect(syllabus.map).toHaveBeenCalled());
    expect(await screen.findByRole("button", { name: "重新对一遍" })).toBeInTheDocument();
    expect(screen.queryByText("已取消")).not.toBeInTheDocument();
  });

  it("这门课还没分析过就先去分析，不给对照", async () => {
    const { onOpenKnowledge } = renderMap({ ...mapped, mapped_at: null, to_map: 3, concept_count: 0 });
    fireEvent.click(await screen.findByRole("button", { name: "去分析课程" }));
    expect(onOpenKnowledge).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "开始对照" })).not.toBeInTheDocument();
  });

  it("导入：边打边拆，能删能改，存的是改过的", async () => {
    syllabus.preview.mockResolvedValue({
      items: [
        { id: "a", section: "一、极限", text: "理解极限的概念", level: "understand" },
        { id: "b", section: "一、极限", text: "参考书目", level: null },
      ],
      skipped: 2,
      truncated: false,
    });
    const { id } = renderMap(null, { importFirst: true });
    fireEvent.change(await screen.findByLabelText("考纲原文"), { target: { value: "一、极限\n1. 理解极限的概念" } });
    expect(await screen.findByText("认出 2 条")).toBeInTheDocument();
    expect(screen.getByText("跳过 2 行说明")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "去掉这一条：参考书目" }));
    fireEvent.change(screen.getByLabelText("改这一条：理解极限的概念"), {
      target: { value: "理解数列极限的概念" },
    });
    fireEvent.click(screen.getByRole("button", { name: "存下 1 条" }));
    await waitFor(() =>
      expect(syllabus.save).toHaveBeenCalledWith(id, "一、极限\n1. 理解极限的概念", [
        { id: "a", section: "一、极限", text: "理解数列极限的概念", level: "understand" },
      ]),
    );
  });

  it("改考纲时接着存着的那份，不重新拆；删要再问一句", async () => {
    renderMap(mapped);
    fireEvent.click(await screen.findByRole("button", { name: "改考纲" }));
    expect(await screen.findByText("认出 3 条")).toBeInTheDocument();
    expect(syllabus.preview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "删掉考纲" }));
    expect(syllabus.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "删掉考纲" }));
    await waitFor(() => expect(syllabus.remove).toHaveBeenCalled());
  });

  it("老的 .doc 说清楚怎么办，不拿去硬读", async () => {
    renderMap(null, { importFirst: true });
    fireEvent.change(await screen.findByTestId("syllabus-file"), {
      target: { files: [new File(["x"], "考纲.doc")] },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("另存为 .docx");
  });

  it("这门课没设考试时说先去设一场", async () => {
    renderMap(null, { exams: [] });
    expect(await screen.findByText("先设一场考试")).toBeInTheDocument();
    expect(syllabus.get).not.toHaveBeenCalled();
  });
});
