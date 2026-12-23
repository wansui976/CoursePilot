import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ShellContext, type Shell } from "@/app/shell";
import i18n from "@/i18n";
import { MistakeDeck } from "./MistakeDeck";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    srs: { mistakes: vi.fn(), requestVariant: vi.fn(), answerVariant: vi.fn() },
    ai: { gradeQuizAnswer: vi.fn() },
    obsidian: {
      getConfig: vi.fn(async () => ({ enabled: false, write_enabled: true })),
      exportMistakes: vi.fn(),
    },
  },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("@/lib/viewTransition", () => ({ prefersReducedMotion: () => true }));

const card = (id: string, front: string) => ({
  card_id: id,
  video_id: "v",
  course_id: "c",
  front,
  back: "",
  source_ms: null,
  lapses: 2,
  streak: 1,
  needs_variant: false,
  can_variant: true,
});

const openVideoAt = vi.fn();

function renderDeck(onReview: () => void = () => {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ShellContext.Provider value={{ openVideoAt } as unknown as Shell}>
        <MistakeDeck onReview={onReview} />
      </ShellContext.Provider>
    </QueryClientProvider>,
  );
}

describe("错题本（抽认卡环）", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    mockIpc.srs.mistakes.mockReset();
  });

  it("最上面一张写题面、答错次数和连对进度，「只复习错题」开始错题复习", async () => {
    mockIpc.srs.mistakes.mockResolvedValue([
      { ...card("a", "重根时一定不能对角化吗？"), source_ms: 1000 },
      { ...card("b", "Q2"), lapses: 1, streak: 0 },
    ]);
    const onReview = vi.fn();
    renderDeck(onReview);
    expect(await screen.findByText("重根时一定不能对角化吗？")).toBeInTheDocument();
    expect(screen.getByText("答错 2 次")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "已连对 1 次，共需 3 次" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "只复习错题" }));
    expect(onReview).toHaveBeenCalled();
  });

  it("点最上面那张翻到下一张，翻完一圈回到第一张", async () => {
    mockIpc.srs.mistakes.mockResolvedValue([card("a", "第一题"), card("b", "第二题")]);
    renderDeck();
    const top = await screen.findByRole("button", { name: "翻到下一张（1 / 2）" });
    expect(top).toHaveTextContent("第一题");
    fireEvent.click(top);
    expect(await screen.findByRole("button", { name: "翻到下一张（2 / 2）" })).toHaveTextContent("第二题");
    fireEvent.keyDown(screen.getByRole("button", { name: /翻到下一张/ }), { key: "ArrowRight" });
    expect(await screen.findByRole("button", { name: "翻到下一张（1 / 2）" })).toHaveTextContent("第一题");
  });

  it("连对够了、还差变式题的写「还差一道变式题」", async () => {
    mockIpc.srs.mistakes.mockResolvedValue([{ ...card("a", "第一题"), streak: 3, needs_variant: true }]);
    renderDeck();
    expect(await screen.findByLabelText("还差一道变式题")).toHaveTextContent("还差一道变式题");
    expect(screen.queryByText(/3 \/ 3/)).toBeNull();
  });

  it("一开始就没有错题时什么都不显示", async () => {
    mockIpc.srs.mistakes.mockResolvedValue([]);
    const { container } = renderDeck();
    await vi.waitFor(() => expect(mockIpc.srs.mistakes).toHaveBeenCalled());
    expect(screen.queryByText("错题本")).toBeNull();
    expect(container).toBeEmptyDOMElement();
  });

  it("开了 Obsidian 写入时可以把错题本导出成一篇笔记", async () => {
    mockIpc.srs.mistakes.mockResolvedValue([card("a", "重根时一定不能对角化吗？")]);
    mockIpc.obsidian.getConfig.mockResolvedValue({ enabled: true, write_enabled: true });
    mockIpc.obsidian.exportMistakes.mockResolvedValue({
      path: "CoursePilot/错题本.md",
      created: true,
      images_dropped: false,
    });
    renderDeck();
    fireEvent.click(await screen.findByRole("button", { name: "导出到 Obsidian" }));
    await waitFor(() => expect(mockIpc.obsidian.exportMistakes).toHaveBeenCalled());
    expect(await screen.findByText("已写进 Obsidian《CoursePilot/错题本.md》")).toBeInTheDocument();
  });
});

describe("错题本里的「来一道变式」", () => {
  const short = {
    id: "variant-1",
    changed: "context",
    question: {
      type: "short",
      stem: "满载的卡车为什么停得更慢？",
      answer: "质量大，加速度小。",
      key_points: ["质量大", "加速度小"],
      ref_ms: 9000,
    },
  };

  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    mockIpc.srs.mistakes.mockReset().mockResolvedValue([card("a", "为什么质量越大越难推动？"), card("b", "第二题")]);
    mockIpc.srs.requestVariant.mockReset().mockResolvedValue(short);
    mockIpc.srs.answerVariant.mockReset().mockResolvedValue({ won: true });
    mockIpc.ai.gradeQuizAnswer.mockReset();
    openVideoAt.mockReset();
  });

  const ask = async () => fireEvent.click(await screen.findByRole("button", { name: "来一道变式" }));

  it("简答题写完交给模型判，答对了盖「做对了」，还没连对够就说还差几次", async () => {
    mockIpc.ai.gradeQuizAnswer.mockResolvedValue({ verdict: "correct", feedback: "两点都说到了。", missed: [] });
    renderDeck();
    await ask();
    const dialog = await screen.findByRole("dialog", { name: "变式题" });
    expect(dialog).toHaveTextContent("原题：为什么质量越大越难推动？");
    expect(await screen.findByText("换了个情境")).toBeInTheDocument();
    expect(mockIpc.srs.requestVariant).toHaveBeenCalledWith("a");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "质量大所以加速度小" } });
    fireEvent.click(screen.getByRole("button", { name: "提交批改" }));
    await waitFor(() =>
      expect(mockIpc.srs.answerVariant).toHaveBeenCalledWith("variant-1", "correct", null, "质量大所以加速度小"),
    );
    expect(mockIpc.ai.gradeQuizAnswer.mock.calls[0].slice(0, 3)).toEqual([
      "v",
      expect.objectContaining({ type: "short", key_points: ["质量大", "加速度小"] }),
      "质量大所以加速度小",
    ]);
    expect(await screen.findByText("做对了")).toBeInTheDocument();
    expect(screen.getByText("原题再连对 2 次就离开错题本。")).toBeInTheDocument();
    expect(screen.getByText("两点都说到了。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("只差变式的那道做对了：错题本空了，对话框还在，盖「赢回来了」", async () => {
    mockIpc.srs.mistakes
      .mockReset()
      .mockResolvedValueOnce([{ ...card("a", "第一题"), streak: 3, needs_variant: true }])
      .mockResolvedValue([]);
    mockIpc.srs.requestVariant.mockResolvedValue({
      id: "variant-2",
      changed: "wording",
      question: { type: "judge", stem: "练得越久越好。", answer: false, ref_ms: 9000 },
    });
    renderDeck();
    await ask();
    fireEvent.click(await screen.findByRole("button", { name: "错误" }));
    expect(await screen.findByText("赢回来了")).toBeInTheDocument();
    expect(await screen.findByText("错题都赢回来了")).toBeInTheDocument();
    expect(screen.queryByText(/再连对/)).toBeNull();
    // 点出处：关掉对话框，跳到那一刻。
    fireEvent.click(screen.getByRole("button", { name: /00:09/ }));
    expect(openVideoAt).toHaveBeenCalledWith("v", 9000);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("只答对一部分：错题再留一阵", async () => {
    mockIpc.ai.gradeQuizAnswer.mockResolvedValue({ verdict: "partial", feedback: "漏了一点。", missed: ["加速度小"] });
    mockIpc.srs.answerVariant.mockResolvedValue({ won: false });
    renderDeck();
    await ask();
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "质量大" } });
    fireEvent.click(screen.getByRole("button", { name: "提交批改" }));
    expect(await screen.findByText("变式只答对一部分，这道错题再留一阵。")).toBeInTheDocument();
  });

  it("判分没成时写原因、能再交；判到一半关掉就不记", async () => {
    mockIpc.ai.gradeQuizAnswer.mockRejectedValueOnce("网络断了");
    renderDeck();
    await ask();
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "质量大" } });
    fireEvent.click(screen.getByRole("button", { name: "提交批改" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("网络断了");
    let finish!: (value: unknown) => void;
    mockIpc.ai.gradeQuizAnswer.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    fireEvent.click(screen.getByRole("button", { name: "提交批改" }));
    await screen.findByRole("button", { name: "批改中…" });
    fireEvent.click(screen.getByRole("button", { name: "下次再做" }));
    finish({ verdict: "correct", feedback: "", missed: [] });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mockIpc.srs.answerVariant).not.toHaveBeenCalled();
  });

  it("出不了：没出成能重试，今天出够了说明天再来", async () => {
    mockIpc.srs.requestVariant.mockRejectedValueOnce("这次没出成合适的变式题，再试一次。").mockResolvedValue(null);
    renderDeck();
    await ask();
    expect(await screen.findByRole("alert")).toHaveTextContent("这次没出成合适的变式题");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("这道错题一天最多出两道变式题，明天再来。")).toBeInTheDocument();
  });

  it("出不了变式的那张空着按钮的位置；一张都出不了就不放", async () => {
    mockIpc.srs.mistakes.mockResolvedValue([{ ...card("a", "第一题"), can_variant: false }, card("b", "第二题")]);
    const first = renderDeck();
    const flip = await screen.findByRole("button", { name: "翻到下一张（1 / 2）" });
    expect(screen.getByText("来一道变式")).toHaveClass("invisible");
    fireEvent.click(flip);
    await waitFor(() => expect(screen.getByText("来一道变式")).not.toHaveClass("invisible"));
    first.unmount();
    mockIpc.srs.mistakes.mockResolvedValue([{ ...card("a", "第一题"), can_variant: false }]);
    renderDeck();
    await screen.findByText("第一题");
    expect(screen.queryByText("来一道变式")).toBeNull();
  });
});
