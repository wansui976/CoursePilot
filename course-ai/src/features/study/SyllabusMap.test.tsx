import "@testing-library/jest-dom/vitest";
import i18n from "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SyllabusEntry, SyllabusView } from "@/lib/ipc";
import { useInlineAsk } from "@/stores/inlineAsk";
import { SyllabusMap } from "./SyllabusMap";

const { syllabus, conceptMastery, listConcepts, ocrImage, openUrl, progress, searchBilibili, listVideos, onlineStudy } = vi.hoisted(() => {
  const progress: { report: ((next: { done: number; total: number }) => void) | null } = { report: null };
  return {
    progress,
    ocrImage: vi.fn(async (_image: string) => ""),
    syllabus: {
      get: vi.fn(),
      preview: vi.fn(),
      docxText: vi.fn(),
      save: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
      map: vi.fn(),
      setMatch: vi.fn(async () => undefined),
      cancelMap: vi.fn(async () => undefined),
      onProgress: vi.fn(async (_id: string, report: (next: { done: number; total: number }) => void) => {
        progress.report = report;
        return () => {};
      }),
    },
    conceptMastery: vi.fn(async () => [] as unknown[]),
    listConcepts: vi.fn(async () => [
      { id: "k1", name: "极限", aliases: [], summary: null, explanation: null, occurrences: [] },
      { id: "k2", name: "夹逼定理", aliases: ["夹逼准则", "三明治定理"], summary: null, explanation: null, occurrences: [] },
      { id: "k3", name: "无穷小", aliases: [], summary: null, explanation: null, occurrences: [] },
    ]),
    openUrl: vi.fn(async () => undefined),
    searchBilibili: vi.fn(),
    listVideos: vi.fn(async () => [] as unknown[]),
    onlineStudy: { list: vi.fn(async () => []), createLecture: vi.fn() },
  };
});
vi.mock("@/lib/ipc", () => ({ ipc: { syllabus, srs: { conceptMastery }, concepts: { list: listConcepts }, tools: { ocrImage, searchBilibili }, videos: { list: listVideos }, onlineStudy } }));
vi.mock("@/lib/assistantImages", async (original) => ({
  ...(await original<typeof import("@/lib/assistantImages")>()),
  prepareAssistantImage: async () => "data:image/jpeg;base64,PHOTO",
}));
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
  concepts: [{ id: "k1", course_id: "c1", name: "极限", twins: [] }],
  manual: false,
  hits: [],
  ...patch,
});
const mapped: SyllabusView = {
  exam_plan_id: "",
  courses: [{ id: "c1", name: "高等数学", concepts: 3 }],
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
      hits: [{ course_id: "c1", video_id: "v2", video_title: "02 极限.mp4", start_ms: 135_000 }],
    }),
    row({ id: "s3", section: "二、导数", text: "会求渐近线", topic: "渐近线", state: "gap", concepts: [] }),
  ],
  mapped_at: 1,
  to_map: 0,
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
    listVideos.mockResolvedValue([]);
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
    expect(onOpenConcept).toHaveBeenCalledWith(expect.objectContaining({ id: "k1", course_id: "c1", name: "极限" }));
  });

  it("讲到过的能跳到那一刻", async () => {
    const { onJump } = renderMap(mapped);
    fireEvent.click(await screen.findByRole("button", { name: /夹逼准则/ }));
    fireEvent.click(screen.getByRole("button", { name: /02 极限.*02:15/ }));
    expect(onJump).toHaveBeenCalledWith("c1", "v2", 135_000);
  });

  it("课里没讲的：在 B 站搜几个，点一下取字幕导入；导过的直接打开", async () => {
    const link = "https://www.bilibili.com/video/BV1xx411c7mD";
    const lecture = { id: "v9", course_id: "c1", source_type: "bilibili", source_uri: link, file_path: "" };
    searchBilibili.mockResolvedValue([
      { title: "渐近线怎么求", url: link, uploader: "一数", duration_secs: 1247 },
      { title: "三种渐近线", url: "https://www.bilibili.com/video/BV1Et411j72N", uploader: null, duration_secs: null },
    ]);
    onlineStudy.createLecture.mockImplementation(async () => {
      listVideos.mockResolvedValue([lecture]);
      return { status: "created", video: lecture, partCount: 1, missingParts: [] };
    });
    const { onClose, onJump } = renderMap(mapped);
    fireEvent.click(await screen.findByRole("button", { name: /会求渐近线/ }));
    expect(searchBilibili).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "在 B 站找" }));
    const first = (await screen.findByText("渐近线怎么求")).closest("li")!;
    expect(searchBilibili).toHaveBeenCalledWith("高等数学 渐近线");
    expect(first).toHaveTextContent("一数 · 20:47");

    // 想先看看讲得怎么样：标题去 B 站，下面那行去搜索结果。
    fireEvent.click(within(first).getByRole("button", { name: "渐近线怎么求" }));
    expect(openUrl).toHaveBeenLastCalledWith(link);
    fireEvent.click(screen.getByRole("button", { name: "在 B 站看更多结果" }));
    expect(openUrl).toHaveBeenLastCalledWith(
      `https://search.bilibili.com/all?keyword=${encodeURIComponent("高等数学 渐近线")}`,
    );

    // 只考一门课，不问导到哪门；不用在对话框里再点一次「导入」。
    expect(screen.queryByRole("combobox", { name: "导入到" })).not.toBeInTheDocument();
    fireEvent.click(within(first).getByRole("button", { name: "导入「渐近线怎么求」" }));
    fireEvent.click(await within(first).findByRole("button", { name: "打开这一讲" }));
    expect(onlineStudy.createLecture).toHaveBeenCalledExactlyOnceWith(
      "c1", { url: link, title: "", single: undefined }, undefined, undefined,
    );
    expect(onClose).toHaveBeenCalled();
    expect(onJump).toHaveBeenCalledWith("c1", "v9", 0);
  });

  it("B 站没搜成：原地说原因，能再试", async () => {
    searchBilibili.mockRejectedValueOnce("B 站搜索请求失败: 连接超时").mockResolvedValue([]);
    renderMap(mapped);
    fireEvent.click(await screen.findByRole("button", { name: /会求渐近线/ }));
    fireEvent.click(screen.getByRole("button", { name: "在 B 站找" }));
    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    expect(await screen.findByText("没搜到合适的视频。")).toBeInTheDocument();
  });

  it("课里没讲的：带着这一条去问助手", async () => {
    const { onClose } = renderMap(mapped);
    fireEvent.click(await screen.findByRole("button", { name: /会求渐近线/ }));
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
    const { onOpenKnowledge } = renderMap({ ...mapped, mapped_at: null, to_map: 3, courses: [{ id: "c1", name: "高等数学", concepts: 0 }] });
    fireEvent.click(await screen.findByRole("button", { name: "去分析课程" }));
    expect(onOpenKnowledge).toHaveBeenCalledWith("c1");
    expect(screen.queryByRole("button", { name: "开始对照" })).not.toBeInTheDocument();
  });

  it("考几门课：写明是哪门课的，在哪门课里学会的都算，还没分析的那门单说一句", async () => {
    conceptMastery.mockImplementation((async (courseId: string) =>
      courseId === "c2"
        ? [
            {
              concept_id: "la1", cards: 2, reviewed: 2, retention: 0.9, last_reviewed: null, open_mistakes: 0,
              feynman: null, guessed_right: 0, sure_wrong: 0, variants: 0, variants_right: 0,
            },
          ]
        : []) as never);
    searchBilibili.mockResolvedValue([
      { title: "渐近线怎么求", url: "https://www.bilibili.com/video/BV1xx411c7mD", uploader: null, duration_secs: null },
    ]);
    const { onJump, onOpenKnowledge } = renderMap({
      ...mapped,
      courses: [
        { id: "c1", name: "高等数学", concepts: 3 },
        { id: "c2", name: "线性代数", concepts: 5 },
        { id: "c3", name: "概率论", concepts: 0 },
      ],
      items: [
        row({ concepts: [{ id: "k1", course_id: "c1", name: "极限", twins: [{ id: "la1", course_id: "c2" }] }] }),
        row({
          id: "s2", text: "特征值", state: "mentioned", concepts: [],
          hits: [{ course_id: "c2", video_id: "la-v2", video_title: "02 特征值.mp4", start_ms: 60_000 }],
        }),
        row({ id: "s3", text: "会求渐近线", topic: "渐近线", state: "gap", concepts: [] }),
      ],
    });
    expect(await screen.findByText("高等数学、线性代数、概率论")).toBeInTheDocument();
    // 高数里没练过，线代里记得牢：算掌握了。
    fireEvent.click(await screen.findByRole("button", { name: /理解极限的概念.*掌握了/ }));
    expect(screen.getByRole("region", { name: "理解极限的概念" })).toHaveTextContent(/高等数学、线性代数.*90%/);
    fireEvent.click(screen.getByRole("button", { name: /会求渐近线/ }));
    fireEvent.click(screen.getByRole("button", { name: "在 B 站找" }));
    // 说不准是哪门课的，就带上考试的名字；导入到哪门课能选。
    expect(searchBilibili).toHaveBeenCalledWith("期末考试 渐近线");
    expect(await screen.findByRole("combobox", { name: "导入到" })).toHaveValue("c1");
    expect(screen.getByText(/^「概率论」还没分析过/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "去分析课程" }));
    expect(onOpenKnowledge).toHaveBeenCalledWith("c3");
    fireEvent.click(screen.getByRole("button", { name: /特征值.*讲到过/ }));
    fireEvent.click(screen.getByRole("button", { name: /线性代数 · 02 特征值.*01:00/ }));
    expect(onJump).toHaveBeenCalledWith("c2", "la-v2", 60_000);
  });

  it("考几门课：改对应时从几门课里挑，重名的只列一个、写是哪门课的", async () => {
    const named = (courseId: string, ...names: string[]) =>
      names.map((name, index) => ({
        id: `${courseId}-${index}`, name, aliases: [], summary: null, explanation: null, occurrences: [],
      }));
    listConcepts
      .mockResolvedValueOnce(named("c1", "极限", "无穷小"))
      .mockResolvedValueOnce(named("c2", "极限", "行列式"));
    const { id } = renderMap({
      ...mapped,
      courses: [
        { id: "c1", name: "高等数学", concepts: 2 },
        { id: "c2", name: "线性代数", concepts: 2 },
      ],
    });
    fireEvent.click(await screen.findByRole("button", { name: /会求渐近线/ }));
    fireEvent.click(screen.getByRole("button", { name: "改对应的知识点" }));
    fireEvent.click(screen.getByRole("combobox", { name: "找知识点" }));
    await waitFor(() =>
      expect(screen.getAllByRole("option").map((one) => one.textContent)).toEqual([
        "极限高等数学",
        "无穷小高等数学",
        "行列式线性代数",
      ]),
    );
    fireEvent.mouseDown(screen.getByRole("option", { name: /行列式/ }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(syllabus.setMatch).toHaveBeenCalledWith(id, "s3", ["c2-1"], false));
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

  it("照片一张张认，接在后面；没认出字的说一声，提醒对一遍", async () => {
    syllabus.preview.mockResolvedValue({ items: [], skipped: 0, truncated: false });
    ocrImage.mockResolvedValueOnce("一、极限\n\n1. 理解极限的概念\n").mockResolvedValueOnce("  ").mockResolvedValueOnce("二、导数");
    renderMap(null, { importFirst: true });
    const source = await screen.findByLabelText("考纲原文");
    const photo = (name: string) => new File(["x"], name, { type: "image/jpeg" });
    fireEvent.change(screen.getByTestId("syllabus-file"), {
      target: { files: [photo("1.jpg"), photo("2.jpg"), photo("3.jpg")] },
    });
    await waitFor(() => expect(source).toHaveValue("一、极限\n1. 理解极限的概念\n二、导数"));
    expect(await screen.findByRole("alert")).toHaveTextContent("有 1 张图没认出文字");

    // 截图直接贴进来；带着文字的（从 Word 复制）照常粘贴文字。
    ocrImage.mockResolvedValueOnce("三、积分");
    const paste = (text: string) =>
      fireEvent.paste(source, {
        clipboardData: {
          items: [{ kind: "file", type: "image/png", getAsFile: () => photo("shot.png") }],
          getData: () => text,
        },
      });
    paste("三、积分");
    expect(ocrImage).toHaveBeenCalledTimes(3);
    paste("");
    await waitFor(() => expect(source).toHaveValue("一、极限\n1. 理解极限的概念\n二、导数\n三、积分"));
    expect(await screen.findByText("从图里认出来的，可能有错字，存之前对一遍")).toBeInTheDocument();
  });

  it("这门课没设考试时说先去设一场", async () => {
    renderMap(null, { exams: [] });
    expect(await screen.findByText("先设一场考试")).toBeInTheDocument();
    expect(syllabus.get).not.toHaveBeenCalled();
  });

  it("对得不对可以自己改：找知识点（别名也认）、标只讲了一部分，存完收起", async () => {
    const { id } = renderMap(mapped);
    fireEvent.click(await screen.findByRole("button", { name: /夹逼准则/ }));
    fireEvent.click(screen.getByRole("button", { name: "改对应的知识点" }));
    // 原来一个都没对上。
    expect(screen.getByText("一个都不选，就当课里没有对应的知识点。")).toBeInTheDocument();
    const input = screen.getByRole("combobox", { name: "找知识点" });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "三明治" } });
    expect(await screen.findByRole("option", { name: /夹逼定理/ })).toHaveAttribute("aria-selected", "true");
    // 输入法选字时的回车不算。
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(screen.queryByRole("button", { name: "去掉「夹逼定理」" })).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("button", { name: "去掉「夹逼定理」" })).toBeInTheDocument();
    // 选过的不再出现在候选里。
    fireEvent.click(input);
    expect(screen.getAllByRole("option").map((one) => one.textContent)).toEqual(["极限", "无穷小"]);
    fireEvent.click(screen.getByRole("checkbox", { name: "课里只讲到这一条的一部分" }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(syllabus.setMatch).toHaveBeenCalledWith(id, "s2", ["k2"], true));
    await waitFor(() => expect(screen.queryByRole("combobox")).not.toBeInTheDocument());
    expect(syllabus.get).toHaveBeenCalledTimes(2);
  });

  it("都去掉就是课里没有；自己改过的能恢复自动对照", async () => {
    const { id } = renderMap({ ...mapped, items: [row({ manual: true, partial: true })] });
    fireEvent.click(await screen.findByRole("button", { name: /理解极限的概念/ }));
    expect(screen.getByText("对应的知识点是你自己改的。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "改对应的知识点" }));
    fireEvent.click(screen.getByRole("button", { name: "去掉「极限」" }));
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    // 一个都没选，「只讲了一部分」不作数。
    await waitFor(() => expect(syllabus.setMatch).toHaveBeenCalledWith(id, "s1", [], false));

    await waitFor(() => expect(screen.queryByRole("combobox")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "改对应的知识点" }));
    fireEvent.click(screen.getByRole("button", { name: "恢复自动对照" }));
    await waitFor(() => expect(syllabus.setMatch).toHaveBeenLastCalledWith(id, "s1", null, false));
  });

  it("Esc 先收起候选，再收起改的框，不关整页", async () => {
    const { onClose } = renderMap(mapped);
    fireEvent.click(await screen.findByRole("button", { name: /夹逼准则/ }));
    fireEvent.click(screen.getByRole("button", { name: "改对应的知识点" }));
    const input = screen.getByRole("combobox", { name: "找知识点" });
    fireEvent.focus(input);
    expect(await screen.findByRole("listbox", { name: "找知识点" })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("对上的知识点不见了也能展开自己选；存不上写原因、框还在", async () => {
    syllabus.setMatch.mockRejectedValueOnce(new Error("磁盘满了"));
    renderMap({ ...mapped, items: [row({ state: "lost", concepts: [] })], to_map: 1 });
    fireEvent.click(await screen.findByRole("button", { name: /理解极限的概念/ }));
    expect(screen.getByText(/当时对上的知识点或出处现在找不到了/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "改对应的知识点" }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/磁盘空间不足/)).toBeInTheDocument();
    expect(screen.getByRole("combobox")).toBeInTheDocument();
  });
});
