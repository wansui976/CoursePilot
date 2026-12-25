import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConceptsPanel, type ConceptNavigationState } from "./ConceptsPanel";
import { AppError } from "@/lib/ipc/error";

const {
  get,
  analyze,
  cancelAnalyze,
  summarize,
  conceptDueCounts,
  dueByConcept,
  review,
  generate,
  generateForConcept,
  obsidianConfig,
  exportKnowledge,
  rankPrerequisites,
  conceptMastery,
  examPlans,
  syllabusGet,
} = vi.hoisted(() => ({
  get: vi.fn(),
  analyze: vi.fn(),
  cancelAnalyze: vi.fn(),
  summarize: vi.fn(),
  conceptDueCounts: vi.fn(),
  dueByConcept: vi.fn(),
  review: vi.fn(),
  generate: vi.fn(),
  generateForConcept: vi.fn(),
  obsidianConfig: vi.fn(async () => ({ enabled: false, write_enabled: true })),
  exportKnowledge: vi.fn(),
  rankPrerequisites: vi.fn(),
  conceptMastery: vi.fn(),
  examPlans: vi.fn().mockResolvedValue([
    { id: "e1", courseIds: ["c1"], name: "期中", date: "2026-01-01" },
    { id: "e2", courseIds: ["c1"], name: "期末", date: "2026-06-01" },
    { id: "e3", courseIds: ["c2"], name: "别的课", date: "2026-06-01" },
  ]),
  syllabusGet: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/ipc", () => ({
  ipc: {
    concepts: { get, analyze, cancelAnalyze, summarize, rankPrerequisites },
    srs: { conceptDueCounts, dueByConcept, review, generate, generateForConcept, conceptMastery },
    obsidian: { getConfig: obsidianConfig, exportKnowledge },
    // 复习卡最上面那行出处要课程名和讲次名。
    courses: { list: vi.fn().mockResolvedValue([]) },
    videos: { list: vi.fn().mockResolvedValue([]) },
    examPlans: { list: examPlans },
    syllabus: { briefs: vi.fn().mockResolvedValue([{ exam_plan_id: "e2", items: 1 }]), get: syllabusGet },
  },
}));

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

function renderPanel(
  onJump = vi.fn(),
  onClose = vi.fn(),
  initialNavigationState: ConceptNavigationState | undefined = undefined,
  queryClient = createQueryClient(),
) {
  const view = render(
    <QueryClientProvider client={queryClient}>
      <ConceptsPanel
        courseId="c1"
        courseName="申论"
        onClose={onClose}
        onJump={onJump}
        initialNavigationState={initialNavigationState}
      />
    </QueryClientProvider>,
  );
  return { onJump, onClose, queryClient, ...view };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const concept = {
  id: "k1",
  name: "贝叶斯定理",
  summary: "用先验信息和新证据更新判断。",
  explanation: "贝叶斯定理讲的是如何用新证据更新先验判断，课程借掷骰子的例子推导后验概率。",
  occurrences: [
    {
      video_id: "v1",
      video_title: "第一讲.mp4",
      start_ms: 65000,
      end_ms: 70000,
      excerpt: "先验概率会随着新的证据被更新。",
    },
    {
      video_id: "v2",
      video_title: "第二讲.mp4",
      start_ms: 5000,
      end_ms: 9000,
      excerpt: "条件概率是理解贝叶斯公式的前提。",
    },
  ],
};

const knowledge = {
  overview: "本课程先建立概率判断框架，再解释如何依据新证据更新结论。",
  groups: [
    {
      title: "概率推断",
      summary: "用概率模型组织不确定信息。",
      concepts: [concept],
    },
  ],
  generated_at: 1,
  covered_videos: 2,
  total_videos: 2,
  stale: false,
};

describe("ConceptsPanel", () => {
  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1024,
    });
    get.mockReset().mockResolvedValue(knowledge);
    analyze.mockReset().mockResolvedValue(1);
    cancelAnalyze.mockReset().mockResolvedValue(undefined);
    summarize.mockReset().mockResolvedValue(undefined);
    conceptDueCounts.mockReset().mockResolvedValue([]);
    dueByConcept.mockReset().mockResolvedValue([]);
    review.mockReset().mockResolvedValue(undefined);
    generate.mockReset().mockResolvedValue(3);
    generateForConcept.mockReset().mockResolvedValue(3);
    rankPrerequisites.mockReset().mockResolvedValue(0);
    conceptMastery.mockReset().mockResolvedValue([]);
    localStorage.removeItem("ca.knowledge.view.c1");
  });

  it("开了 Obsidian 写入时可以把知识点导出成双链笔记，并说清写到了哪", async () => {
    obsidianConfig.mockResolvedValue({ enabled: true, write_enabled: true });
    exportKnowledge.mockResolvedValue({
      dir: "CoursePilot/概率/知识点",
      map_path: "CoursePilot/概率/知识点/概率 知识地图.md",
      created: 3,
      updated: 1,
      failed: [["条件概率", "同名"]],
    });
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "导出到 Obsidian" }));
    await waitFor(() => expect(exportKnowledge).toHaveBeenCalledWith("c1"));
    expect(await screen.findByText(/新建 3 篇，更新 1 篇/)).toBeInTheDocument();
    expect(screen.getByText(/这几篇没写：条件概率/)).toBeInTheDocument();
    obsidianConfig.mockResolvedValue({ enabled: false, write_enabled: true });
  });

  it("页头的考纲对照先开有考纲的那场，几场考试能换着看", async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "考纲对照" }));
    expect(await screen.findByRole("dialog", { name: "考纲对照 · 期末" })).toBeInTheDocument();
    expect(syllabusGet).toHaveBeenLastCalledWith("e2");
    const pick = screen.getByRole("group", { name: "看哪场考试的考纲" });
    expect(within(pick).queryByText("别的课")).not.toBeInTheDocument();
    fireEvent.click(within(pick).getByRole("button", { name: "期中" }));
    expect(await screen.findByRole("dialog", { name: "考纲对照 · 期中" })).toBeInTheDocument();
    expect(syllabusGet).toHaveBeenLastCalledWith("e1");
  });

  it("shows a course overview, concept summary, AI explanation, and clickable subtitle evidence", async () => {
    const { onJump } = renderPanel();

    expect(await screen.findByText(knowledge.overview)).toBeInTheDocument();
    expect(screen.getByText("概率推断")).toBeInTheDocument();
    expect(screen.getByText(concept.summary)).toBeInTheDocument();
    expect(screen.getByText("2/2")).toBeInTheDocument();

    const disclosure = screen.getByRole("button", { name: /贝叶斯定理/ });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    // 展开后同时展示 AI 解释和可核验的真实字幕片段。
    expect(await screen.findByText(concept.explanation)).toBeInTheDocument();
    const excerpt = screen.getByText("先验概率会随着新的证据被更新。");
    expect(excerpt).toBeInTheDocument();
    expect(excerpt).toHaveClass("line-clamp-2");
    expect(screen.getByText("第一讲")).toBeInTheDocument();
    expect(screen.queryByText("第一讲.mp4")).not.toBeInTheDocument();

    const sourceButton = screen.getByRole("button", { name: "回看 第一讲 01:05" });
    expect(sourceButton).toHaveClass(
      "min-h-11",
      "ca-touch-44",
      "focus-visible:ring-[var(--focus-ring)]",
    );
    const scroller = screen.getByRole("main").parentElement!;
    scroller.scrollTop = 180;
    fireEvent.click(sourceButton);
    expect(onJump).toHaveBeenCalledWith("v1", 65000, {
      conceptId: "k1",
      conceptName: "贝叶斯定理",
      search: "",
      expandedConceptId: "k1",
      scrollTop: 180,
    });
  });

  it("uses real due counts for the next step and otherwise continues from a source", async () => {
    const { onJump } = renderPanel();

    expect(await screen.findByText("当前没有到期卡")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "继续学习" }));
    expect(onJump).toHaveBeenCalledWith(
      "v1",
      65000,
      expect.objectContaining({ conceptId: "k1", expandedConceptId: "k1" }),
    );
  });

  it("restores the search, expanded concept, and scroll position after returning", async () => {
    renderPanel(vi.fn(), vi.fn(), {
      conceptId: "k1",
      conceptName: "贝叶斯定理",
      search: "贝叶斯",
      expandedConceptId: "k1",
      scrollTop: 240,
    });

    expect(await screen.findByRole("searchbox", { name: "搜索课程知识" })).toHaveValue("贝叶斯");
    expect(screen.getByRole("button", { name: /贝叶斯定理/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await waitFor(() => expect(screen.getByRole("main").parentElement).toHaveProperty("scrollTop", 240));
  });

  it("renders the AI explanation as markdown, not raw text", async () => {
    get.mockReset().mockResolvedValue({
      ...knowledge,
      groups: [
        {
          ...knowledge.groups[0],
          concepts: [
            { ...concept, explanation: "**核心**：更新判断。\n\n- 先验\n- 后验" },
          ],
        },
      ],
    });
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /贝叶斯定理/ }));
    const region = await screen.findByRole("region", { name: "贝叶斯定理的解释与来源" });
    // 加粗解析成 <strong>，列表解析成 <li>，而不是显示原始 ** 与 -。
    expect(within(region).getByText("核心").tagName).toBe("STRONG");
    expect(within(region).getByText("先验").closest("li")).not.toBeNull();
    expect(within(region).getByText("后验").closest("li")).not.toBeNull();
    expect(within(region).queryByText(/\*\*核心\*\*/)).not.toBeInTheDocument();
  });

  it("lists merged-in aliases under the expanded concept and finds the concept by them", async () => {
    get.mockReset().mockResolvedValue({
      ...knowledge,
      groups: [
        {
          ...knowledge.groups[0],
          concepts: [{ ...concept, aliases: ["贝叶斯公式", "Bayes"] }],
        },
      ],
    });
    renderPanel();

    const search = await screen.findByRole("searchbox", { name: "搜索课程知识" });
    // 别名命中也算搜到，搜到的知识点自动展开，展开处写出它的其他叫法。
    fireEvent.change(search, { target: { value: "Bayes" } });
    const region = await screen.findByRole("region", { name: "贝叶斯定理的解释与来源" });
    expect(within(region).getByText("也叫：贝叶斯公式、Bayes")).toBeInTheDocument();
  });

  const prereq = {
    id: "k0",
    name: "条件概率",
    summary: "已知一件事发生时另一件事的概率。",
    explanation: "条件概率是在已知某事件发生的前提下，另一事件发生的概率。",
    occurrences: [
      {
        video_id: "v1",
        video_title: "第一讲.mp4",
        start_ms: 20000,
        end_ms: 26000,
        excerpt: "先看条件概率。",
      },
    ],
  };
  // 主题里贝叶斯排在前面；先修关系说它要先懂条件概率。
  const routed = {
    ...knowledge,
    groups: [
      knowledge.groups[0],
      { title: "基础", summary: "", concepts: [prereq] },
    ],
    route: { ranked_at: 1, edges: [["k1", "k0"]], order: ["k0", "k1"] },
  };

  it("arranges concepts in learning order and links each one to what it needs", async () => {
    get.mockReset().mockResolvedValue(routed);
    renderPanel();

    // 排过先后：下一步按学习顺序挑还没学过的那个，而不是主题里排第一的。
    expect(await screen.findByText("按学习先后，下一个学「条件概率」")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "按先后" }));
    expect(screen.getByRole("button", { name: "按先后" })).toHaveAttribute("aria-pressed", "true");
    const list = screen.getByRole("list", { name: "按学习先后排的知识点" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((row) => row.id)).toEqual(["concept-row-k0", "concept-row-k1"]);
    expect(within(rows[1]).getByText("先要懂：条件概率")).toBeInTheDocument();
    // 记住这门课的排法。
    expect(localStorage.getItem("ca.knowledge.view.c1")).toBe("route");

    fireEvent.click(within(rows[1]).getByRole("button", { name: /贝叶斯定理/ }));
    const region = await screen.findByRole("region", { name: "贝叶斯定理的解释与来源" });
    expect(within(region).getByText("学习先后")).toBeInTheDocument();
    // 点「先要懂」里的知识点：展开它。
    fireEvent.click(within(region).getByRole("button", { name: "条件概率" }));
    await waitFor(() =>
      expect(within(rows[0]).getByRole("button", { name: /条件概率/ })).toHaveAttribute(
        "aria-expanded",
        "true",
      ),
    );
    const prereqRegion = screen.getByRole("region", { name: "条件概率的解释与来源" });
    expect(within(prereqRegion).getByText("学完能接着学")).toBeInTheDocument();
    expect(within(prereqRegion).getByRole("button", { name: "贝叶斯定理" })).toBeInTheDocument();
  });

  it("says which prerequisite to shore up first, from mistakes or fading recall", async () => {
    get.mockReset().mockResolvedValue(routed);
    conceptMastery.mockResolvedValue([
      {
        concept_id: "k0",
        cards: 3,
        reviewed: 3,
        retention: 0.9,
        last_reviewed: 1,
        open_mistakes: 2,
        feynman: null,
        guessed_right: 0,
        sure_wrong: 0,
      },
    ]);
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /贝叶斯定理/ }));
    const region = await screen.findByRole("region", { name: "贝叶斯定理的解释与来源" });
    expect(
      await within(region).findByText("先补「条件概率」：还有 2 道错题没赢回来。"),
    ).toBeInTheDocument();
    // 条件概率已经复习过，下一步顺着学习顺序到贝叶斯定理。
    expect(screen.getByText("按学习先后，下一个学「贝叶斯定理」")).toBeInTheDocument();
  });

  it("puts what the syllabus asks you to master ahead of the learning order", async () => {
    get.mockReset().mockResolvedValue(routed);
    examPlans.mockResolvedValueOnce([
      { id: "e1", courseIds: ["c1"], name: "期中", date: "2000-01-01" },
      { id: "e2", courseIds: ["c1"], name: "期末", date: "2999-06-01" },
    ]);
    const item = (id: string, level: string, concept: { id: string; name: string }) => ({
      id, section: "", text: concept.name, level, level_in_text: true, topic: concept.name,
      state: "concepts", partial: false, manual: false, hits: [],
      concepts: [{ ...concept, course_id: "c1", twins: [] }],
    });
    syllabusGet.mockResolvedValueOnce({
      courses: [{ id: "c1", name: "概率论", concepts: 2 }],
      mapped_at: 1,
      items: [
        item("s1", "know", { id: "k0", name: "条件概率" }),
        item("s2", "master", { id: "k1", name: "贝叶斯定理" }),
      ],
    });
    renderPanel();
    // 考纲要求掌握的那个，要先懂的还没学：先学前面那个，说清是为了哪个。
    expect(await screen.findByText("考纲要求掌握「贝叶斯定理」，先学「条件概率」")).toBeInTheDocument();
    expect(syllabusGet).toHaveBeenLastCalledWith("e2");
  });

  it("offers to put concepts in order for data analyzed before there was a route", async () => {
    get.mockReset().mockResolvedValue({
      ...routed,
      route: { ranked_at: null, edges: [], order: ["k1", "k0"] },
    });
    rankPrerequisites.mockImplementation(async () => {
      get.mockResolvedValue(routed);
      return 1;
    });
    renderPanel();

    expect(await screen.findByText("还没排过这些知识点谁先谁后。")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "按先后" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "排学习先后" }));
    await waitFor(() => expect(rankPrerequisites).toHaveBeenCalledWith("c1"));
    // 排出了先后就直接换成按先后排。
    expect(await screen.findByRole("list", { name: "按学习先后排的知识点" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "按先后" })).toHaveAttribute("aria-pressed", "true");
  });

  it("does not offer ordering when the backend has no route at all", async () => {
    get.mockReset().mockResolvedValue({ ...routed, route: undefined });
    renderPanel();
    await screen.findByText("条件概率");
    expect(screen.queryByRole("button", { name: "排学习先后" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "按先后" })).not.toBeInTheDocument();
  });

  it("toggles the course AI chat drawer from the header", async () => {
    renderPanel();
    const toggle = await screen.findByRole("button", { name: "课程问答" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    // 抽屉里的课程问答面板已挂载，展示空态引导。
    expect(screen.getByText("向这门课程提问")).toBeInTheDocument();
  });

  it("treats the phone chat drawer as a focus-trapped modal and restores focus", async () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 320,
    });
    renderPanel();
    const toggle = await screen.findByRole("button", { name: "课程问答" });
    fireEvent.click(toggle);

    const dialog = await screen.findByRole("dialog", { name: "课程问答" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    const close = within(dialog).getByRole("button", { name: "关闭问答" });
    await waitFor(() => expect(close).toHaveFocus());

    fireEvent.keyDown(dialog, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute("aria-pressed", "false");
  });

  it("filters by source text without losing the grouped structure", async () => {
    renderPanel();
    await screen.findByText("贝叶斯定理");

    const search = screen.getByRole("searchbox", { name: "搜索课程知识" });
    expect(search).toHaveClass("focus:border-[var(--focus-ring)]");
    fireEvent.change(search, {
      target: { value: "条件概率" },
    });
    expect(await screen.findByText("贝叶斯定理")).toBeInTheDocument();
    // 命中即自动展开（匹配常落在折叠的讲解/出处里），无需再手动点开。
    const region = await screen.findByRole("region", { name: "贝叶斯定理的解释与来源" });
    expect(await within(region).findByText("条件概率", { selector: "mark" })).toBeInTheDocument();

    fireEvent.change(screen.getByRole("searchbox", { name: "搜索课程知识" }), {
      target: { value: "不存在" },
    });
    expect(await screen.findByText(/没有匹配.*不存在.*的知识点。/)).toBeInTheDocument();
  });

  it("shows three sources by default and provides an accessible expand and collapse control", async () => {
    const occurrences = [
      ...concept.occurrences,
      {
        video_id: "v3",
        video_title: "第三讲.mp4",
        start_ms: 15000,
        end_ms: 19000,
        excerpt: "第三处字幕证据。",
      },
      {
        video_id: "v4",
        video_title: "第四讲.mp4",
        start_ms: 25000,
        end_ms: 29000,
        excerpt: "第四处字幕证据。",
      },
      {
        video_id: "v5",
        video_title: "第五讲.mp4",
        start_ms: 35000,
        end_ms: 39000,
        excerpt: "第五处字幕证据。",
      },
    ];
    get.mockResolvedValue({
      ...knowledge,
      groups: [
        {
          ...knowledge.groups[0],
          concepts: [{ ...concept, occurrences }],
        },
      ],
    });
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /贝叶斯定理/ }));
    const region = await screen.findByRole("region", { name: "贝叶斯定理的解释与来源" });
    expect(within(region).getByText("第三处字幕证据。")).toBeInTheDocument();
    expect(within(region).queryByText("第四处字幕证据。")).not.toBeInTheDocument();
    expect(within(region).queryByText("第五处字幕证据。")).not.toBeInTheDocument();

    const expand = within(region).getByRole("button", { name: "展开其余 2 条来源" });
    expect(expand).toHaveAttribute("aria-expanded", "false");
    expect(expand).toHaveAttribute("aria-controls", "concept-sources-k1");
    expect(expand).toHaveClass("focus-visible:ring-[var(--focus-ring)]");
    fireEvent.click(expand);

    expect(within(region).getByText("第四处字幕证据。")).toBeInTheDocument();
    expect(within(region).getByText("第五处字幕证据。")).toBeInTheDocument();
    const collapse = within(region).getByRole("button", { name: "收起来源" });
    expect(collapse).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(collapse);
    expect(within(region).queryByText("第四处字幕证据。")).not.toBeInTheDocument();
  });

  it("shows a per-concept review button and launches a scoped review session", async () => {
    conceptDueCounts.mockResolvedValue([{ concept_id: "k1", due: 2 }]);
    dueByConcept.mockResolvedValue([
      { id: "c1", video_id: "v1", course_id: "c1", front: "卡片正面", back: "卡片背面", source_ms: 65000 },
    ]);
    renderPanel();

    expect(await screen.findByText("本课程共 2 张到期卡")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /复习 2/ }));
    await waitFor(() => expect(dueByConcept).toHaveBeenCalledWith("c1", "k1"));
    expect(await screen.findByText("卡片正面")).toBeInTheDocument();
  });

  it("highlights search hits and reports how many concepts matched", async () => {
    renderPanel();
    await screen.findByText("贝叶斯定理");

    fireEvent.change(screen.getByRole("searchbox", { name: "搜索课程知识" }), {
      target: { value: "贝叶斯" },
    });

    expect(await screen.findByText("命中 1/1 个知识点 · 1 个主题")).toBeInTheDocument();
    // 命中后概念自动展开，讲解里也会有高亮；这里验证标题行那一处。
    const disclosure = screen.getByRole("button", { name: /贝叶斯定理/ });
    const hit = within(disclosure).getByText("贝叶斯", { selector: "mark" });
    // 只有命中的那几个字被标出来，其余部分照常显示。
    expect(hit).toBeInTheDocument();
    expect(hit.closest("span")).toHaveTextContent("贝叶斯定理");
  });

  it("shows when the summary was generated", async () => {
    get.mockResolvedValue({ ...knowledge, generated_at: Date.now() - 3 * 3600_000 });
    renderPanel();

    expect(await screen.findByText("总结生成于 3 小时前")).toBeInTheDocument();
  });

  it("offers a summary-only refresh when the snapshot is stale but no video is missing", async () => {
    get.mockResolvedValue({ ...knowledge, stale: true });
    renderPanel();

    expect(await screen.findByText(/知识点没有增减，只更新总结即可/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /只更新总结/ }));
    await waitFor(() => expect(summarize).toHaveBeenCalledWith("c1"));
  });

  it("says a full re-analysis is needed when transcribed videos are missing from the concepts", async () => {
    // 3 个视频有字幕，但知识点只覆盖到 2 个 → 只更新总结补不出缺的那个视频的知识点。
    get.mockResolvedValue({ ...knowledge, stale: true, covered_videos: 3, total_videos: 3 });
    renderPanel();

    expect(
      await screen.findByText(/有 1 个含字幕的视频还没出现在知识点里，需要重新分析/),
    ).toBeInTheDocument();
    // 「已覆盖视频」数的是知识点真正出自几个视频，与上面这句话对得上（不是有字幕的 3 个）。
    expect(screen.getByText("2/3")).toBeInTheDocument();
  });

  it("lets a concept without due cards generate only concept-scoped cards", async () => {
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /贝叶斯定理/ }));
    expect(screen.queryByRole("button", { name: /复习 / })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "生成复习卡" }));
    await waitFor(() => expect(generateForConcept).toHaveBeenCalledWith("c1", "k1"));
    expect(generate).not.toHaveBeenCalled();
    expect((await screen.findAllByText(/已整理 3 张复习卡/)).length).toBeGreaterThanOrEqual(1);
  });

  it("explains both reasons when no concept-scoped cards could be made", async () => {
    generateForConcept.mockResolvedValue(0);
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /贝叶斯定理/ }));
    fireEvent.click(screen.getByRole("button", { name: "生成复习卡" }));

    expect(
      (await screen.findAllByText("相关视频还没有题目，或题目出处不在这个知识点范围内。")).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("offers an inexpensive summary generation path for legacy concept data", async () => {
    get.mockResolvedValue({
      ...knowledge,
      overview: null,
      groups: [{ title: "知识点", summary: null, concepts: [concept] }],
      generated_at: null,
    });
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "生成课程总结" }));
    await waitFor(() => expect(summarize).toHaveBeenCalledWith("c1"));
  });

  it("收集册在分析课程之前不摆一排 0，给的是同一个「分析本课程」", async () => {
    get.mockResolvedValue({ ...knowledge, groups: [], generated_at: null });
    conceptMastery.mockResolvedValue([]);
    renderPanel();

    fireEvent.mouseDown(await screen.findByRole("tab", { name: "收集册" }));
    const book = await screen.findByRole("tabpanel", { name: "收集册" });
    expect(await within(book).findByRole("heading", { name: "还没有课程知识" })).toBeInTheDocument();
    expect(within(book).queryByText(/0 \/ 0/)).not.toBeInTheDocument();

    fireEvent.click(within(book).getByRole("button", { name: "分析本课程" }));
    await waitFor(() => expect(analyze).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("tab", { name: "知识点" })).toHaveAttribute("aria-selected", "true");
  });

  it("shows an analyze CTA when empty and reloads after analyzing", async () => {
    get
      .mockReset()
      .mockResolvedValueOnce({
        overview: null,
        groups: [],
        generated_at: null,
        covered_videos: 0,
        total_videos: 1,
        stale: false,
      })
      .mockResolvedValue(knowledge);
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "分析本课程" }));
    await waitFor(() =>
      expect(analyze).toHaveBeenCalledWith("c1", expect.any(String), expect.any(Function)),
    );
    expect(await screen.findByText("贝叶斯定理")).toBeInTheDocument();
  });

  it("streams per-video progress and cancels the running analysis", async () => {
    get.mockReset().mockResolvedValue({
      overview: null,
      groups: [],
      generated_at: null,
      covered_videos: 0,
      total_videos: 3,
      stale: false,
    });
    // 分析挂起：先回报一次进度，promise 一直不 resolve，让进度面板保持可见。
    let capturedRequestId = "";
    analyze.mockReset().mockImplementation((_courseId, requestId, onProgress) => {
      capturedRequestId = requestId;
      onProgress({ done: 1, total: 3, title: "第二讲 归纳概括.mp4" });
      return new Promise<number>(() => {});
    });
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "分析本课程" }));

    expect(await screen.findByText("正在分析课程知识…")).toBeInTheDocument();
    expect(screen.getByText(/2\/3 · 第二讲 归纳概括/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(cancelAnalyze).toHaveBeenCalledWith(capturedRequestId));
  });

  it("treats a cancelled analysis as cancelled by its kind, not its wording", async () => {
    get.mockReset().mockResolvedValue({
      overview: null,
      groups: [],
      generated_at: null,
      covered_videos: 0,
      total_videos: 3,
      stale: false,
    });
    analyze.mockReset().mockRejectedValue(new AppError("cancelled", "Analysis cancelled"));
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "分析本课程" }));

    expect(await screen.findByText("已取消分析。")).toBeInTheDocument();
    expect(screen.queryByText("Analysis cancelled")).not.toBeInTheDocument();
  });

  it("still shows a real failure whose text happens to mention 已取消", async () => {
    get.mockReset().mockResolvedValue({
      overview: null,
      groups: [],
      generated_at: null,
      covered_videos: 0,
      total_videos: 3,
      stale: false,
    });
    analyze.mockReset().mockRejectedValue(new AppError("other", "上游订单已取消，请求失败"));
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "分析本课程" }));

    expect(await screen.findByText(/上游订单已取消/)).toBeInTheDocument();
    expect(screen.queryByText("已取消分析。")).not.toBeInTheDocument();
  });

  it("restores a running analysis across remounts and keeps its result", async () => {
    get.mockReset().mockResolvedValue({
      overview: null,
      groups: [],
      generated_at: null,
      covered_videos: 0,
      total_videos: 3,
      stale: false,
    });
    const analysis = deferred<number>();
    let requestId = "";
    let reportProgress: ((progress: { done: number; total: number; title: string }) => void) | undefined;
    analyze.mockReset().mockImplementation((_courseId, nextRequestId, onProgress) => {
      requestId = nextRequestId;
      reportProgress = onProgress;
      return analysis.promise;
    });
    const queryClient = createQueryClient();
    const first = renderPanel(vi.fn(), vi.fn(), undefined, queryClient);

    fireEvent.click(await screen.findByRole("button", { name: "分析本课程" }));
    await waitFor(() => expect(analyze).toHaveBeenCalledTimes(1));
    act(() => reportProgress?.({ done: 0, total: 3, title: "第一讲 起步.mp4" }));
    expect(await screen.findByText(/1\/3 · 第一讲 起步/)).toBeInTheDocument();
    first.unmount();

    const second = renderPanel(vi.fn(), vi.fn(), undefined, queryClient);
    expect(await screen.findByText("正在分析课程知识…")).toBeInTheDocument();
    expect(screen.getByText(/1\/3 · 第一讲 起步/)).toBeInTheDocument();
    act(() => reportProgress?.({ done: 1, total: 3, title: "第二讲 继续.mp4" }));
    expect(await screen.findByText(/2\/3 · 第二讲 继续/)).toBeInTheDocument();
    const pendingButton = screen.getByRole("button", { name: "分析中…" });
    expect(pendingButton).toBeDisabled();
    fireEvent.click(pendingButton);
    expect(analyze).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(cancelAnalyze).toHaveBeenCalledWith(requestId);
    second.unmount();

    await act(async () => {
      analysis.resolve(2);
      await analysis.promise;
    });
    renderPanel(vi.fn(), vi.fn(), undefined, queryClient);

    expect(await screen.findByText("已更新 2 个知识点和课程总结。")).toBeInTheDocument();
    expect(screen.queryByText("正在分析课程知识…")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "分析本课程" })).toBeEnabled();
  });

  it("restores an analysis failure after remount and only starts again on retry", async () => {
    get.mockReset().mockResolvedValue({
      overview: null,
      groups: [],
      generated_at: null,
      covered_videos: 0,
      total_videos: 1,
      stale: false,
    });
    const failedAnalysis = deferred<number>();
    const retriedAnalysis = deferred<number>();
    const progressReporters: Array<
      (progress: { done: number; total: number; title: string }) => void
    > = [];
    analyze.mockReset()
      .mockImplementationOnce((_courseId, _requestId, onProgress) => {
        progressReporters.push(onProgress);
        return failedAnalysis.promise;
      })
      .mockImplementationOnce((_courseId, _requestId, onProgress) => {
        progressReporters.push(onProgress);
        return retriedAnalysis.promise;
      });
    const queryClient = createQueryClient();
    const first = renderPanel(vi.fn(), vi.fn(), undefined, queryClient);

    fireEvent.click(await screen.findByRole("button", { name: "分析本课程" }));
    await waitFor(() => expect(analyze).toHaveBeenCalledTimes(1));
    first.unmount();
    await act(async () => {
      failedAnalysis.reject(new Error("分析服务不可用"));
      await failedAnalysis.promise.catch(() => undefined);
    });

    renderPanel(vi.fn(), vi.fn(), undefined, queryClient);
    expect(await screen.findByRole("alert")).toHaveTextContent("分析服务不可用");
    expect(analyze).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(analyze).toHaveBeenCalledTimes(2));
    expect(analyze.mock.calls[1]?.[1]).not.toBe(analyze.mock.calls[0]?.[1]);
    act(() => progressReporters[1]?.({ done: 1, total: 3, title: "新请求.mp4" }));
    expect(await screen.findByText(/2\/3 · 新请求/)).toBeInTheDocument();
    act(() => progressReporters[0]?.({ done: 2, total: 3, title: "旧请求迟到.mp4" }));
    expect(screen.queryByText(/旧请求迟到/)).not.toBeInTheDocument();
    expect(screen.getByText(/2\/3 · 新请求/)).toBeInTheDocument();
    await act(async () => {
      retriedAnalysis.resolve(1);
      await retriedAnalysis.promise;
    });
    expect(await screen.findByText("已更新 1 个知识点和课程总结。")).toBeInTheDocument();
  });

  it("restores a running summary across remounts, prevents duplicates, and keeps success", async () => {
    get.mockResolvedValue({
      ...knowledge,
      overview: null,
      groups: [{ title: "知识点", summary: null, concepts: [concept] }],
      generated_at: null,
    });
    const summary = deferred<void>();
    summarize.mockReset().mockReturnValue(summary.promise);
    const queryClient = createQueryClient();
    const first = renderPanel(vi.fn(), vi.fn(), undefined, queryClient);

    fireEvent.click(await screen.findByRole("button", { name: "生成课程总结" }));
    await waitFor(() => expect(summarize).toHaveBeenCalledTimes(1));
    first.unmount();

    const second = renderPanel(vi.fn(), vi.fn(), undefined, queryClient);
    const pendingButton = await screen.findByRole("button", { name: "生成中…" });
    expect(pendingButton).toBeDisabled();
    fireEvent.click(pendingButton);
    expect(summarize).toHaveBeenCalledTimes(1);
    second.unmount();

    await act(async () => {
      summary.resolve();
      await summary.promise;
    });
    renderPanel(vi.fn(), vi.fn(), undefined, queryClient);

    expect(await screen.findByText("课程总结已生成。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "生成课程总结" })).toBeEnabled();
  });

  it("restores a summary failure across remounts and retries only on request", async () => {
    get.mockResolvedValue({
      ...knowledge,
      overview: null,
      groups: [{ title: "知识点", summary: null, concepts: [concept] }],
      generated_at: null,
    });
    const failedSummary = deferred<void>();
    summarize.mockReset()
      .mockReturnValueOnce(failedSummary.promise)
      .mockResolvedValueOnce(undefined);
    const queryClient = createQueryClient();
    const first = renderPanel(vi.fn(), vi.fn(), undefined, queryClient);

    fireEvent.click(await screen.findByRole("button", { name: "生成课程总结" }));
    await waitFor(() => expect(summarize).toHaveBeenCalledTimes(1));
    first.unmount();
    await act(async () => {
      failedSummary.reject(new Error("总结服务不可用"));
      await failedSummary.promise.catch(() => undefined);
    });

    renderPanel(vi.fn(), vi.fn(), undefined, queryClient);
    expect(await screen.findByRole("alert")).toHaveTextContent("总结服务不可用");
    expect(summarize).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(summarize).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("课程总结已生成。")).toBeInTheDocument();
  });

  it("does not disguise a failed knowledge query as an empty course", async () => {
    get.mockRejectedValue(new Error("连接失败"));
    renderPanel();

    expect(await screen.findByRole("alert")).toHaveTextContent("连接失败");
    expect(screen.queryByRole("button", { name: "分析本课程" })).not.toBeInTheDocument();
  });
});
