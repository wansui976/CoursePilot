import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockExam } from "./MockExam";

const { draw, freshCount, submit, history, fillEquivalent, getSyllabus } = vi.hoisted(() => ({
  draw: vi.fn(),
  freshCount: vi.fn(),
  submit: vi.fn(),
  history: vi.fn(),
  fillEquivalent: vi.fn(),
  getSyllabus: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ({
  ipc: {
    mockExam: { draw, freshCount, submit, history },
    ai: { fillEquivalent },
    syllabus: { get: getSyllabus },
  },
}));

const meta = (question: unknown, extra: Record<string, unknown> = {}) => ({
  video_id: "v1",
  video_title: "第一讲",
  concept_id: "k1",
  concept_name: "梯度下降",
  course_id: "c1",
  question,
  time_ms: 60_000,
  variant: null,
  ...extra,
});

const paper = {
  available: 3,
  time_limit_ms: 210_000,
  fresh_error: null,
  questions: [
    meta({ type: "single", stem: "学习率太大会怎样？", options: ["震荡", "收敛更快"], answer: "震荡", ref_ms: 30_000 }),
    meta({ type: "judge", stem: "梯度指向函数值下降最快的方向。", answer: false, ref_ms: 40_000 }),
    meta(
      { type: "fill", stem: "抛一枚均匀硬币，正面朝上的概率是 ____", answer: "0.5 / 50%", ref_ms: 50_000 },
      { concept_id: "k2", concept_name: "概率", time_ms: 90_000 },
    ),
  ],
};

function renderExam(props: Partial<Parameters<typeof MockExam>[0]> = {}) {
  const onClose = vi.fn();
  const onJump = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MockExam courses={[{ id: "c1", name: "机器学习" }]} onClose={onClose} onJump={onJump} {...props} />
    </QueryClientProvider>,
  );
  return { onClose, onJump };
}

describe("MockExam", () => {
  beforeEach(() => {
    draw.mockReset().mockResolvedValue(paper);
    freshCount.mockReset().mockResolvedValue(0);
    getSyllabus.mockReset();
    history.mockReset().mockResolvedValue([]);
    fillEquivalent.mockReset().mockResolvedValue([]);
    submit.mockReset().mockImplementation(async (_course, _name, startedAt, limit, answers) => ({
      summary: {
        id: "m1",
        name: null,
        started_at: startedAt,
        finished_at: startedAt + 60_000,
        time_limit_ms: limit,
        total: answers.length,
        correct: 1,
        partial: 0,
        wrong: 1,
        blank: 1,
        score: 33,
      },
      filed: 1,
      previous_score: 50,
    }));
  });

  it("hides right and wrong until hand-in, then scores and reviews every question", async () => {
    const { onClose, onJump } = renderExam({ examName: "期中考试" });

    // 选题数后开始：按 20 题抽。
    fireEvent.click(screen.getByRole("button", { name: "20 题" }));
    fireEvent.click(screen.getByRole("button", { name: "开始考试" }));
    expect(await screen.findByText("学习率太大会怎样？")).toBeInTheDocument();
    // 没有考纲：照知识点轮流抽，也不摆考纲那个开关。
    expect(draw).toHaveBeenCalledWith(["c1"], 20, null, false);
    expect(getSyllabus).not.toHaveBeenCalled();
    expect(screen.getByText(/单选题/)).toBeInTheDocument();
    expect(screen.getByRole("timer")).toHaveTextContent("03:30");

    // 选了也不判对错：选中只是按下去，没有「答对」字样。
    const option = screen.getByRole("button", { name: /震荡/ });
    fireEvent.click(option);
    expect(option).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText("答对")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "第 1 题" })).toHaveAttribute("data-answered", "true");

    // 判断题答错（答案是「错误」），填空题空着。
    fireEvent.click(screen.getByRole("button", { name: "下一题" }));
    expect(screen.getByText(/判断题/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "正确" }));
    expect(screen.getByText("还有 1 题没答")).toBeInTheDocument();

    // 还有没答的题：交卷先问一句。
    fireEvent.click(screen.getByRole("button", { name: "交卷" }));
    const ask = screen.getByRole("alertdialog", { name: "交卷" });
    expect(within(ask).getByText("还有 1 题没答，没答的不得分。确定交卷？")).toBeInTheDocument();
    fireEvent.click(within(ask).getByRole("button", { name: "交卷" }));

    await waitFor(() => expect(submit).toHaveBeenCalled());
    const [course, name, , limit, answers] = submit.mock.calls[0];
    expect(course).toEqual(["c1"]);
    expect(name).toBe("期中考试");
    expect(limit).toBe(210_000);
    expect(answers.map((a: { outcome: string }) => a.outcome)).toEqual(["correct", "wrong", "blank"]);
    expect(answers[2]).toMatchObject({ video_id: "v1", type: "fill", concept_id: "k2", answer: null, variant_id: null });
    // 答的是什么跟着交上去：出错题变式时看当时想错在哪。
    expect(answers[0].answer).toMatch(/^[A-D]\. /);
    // 空着的填空不问计算引擎。
    expect(fillEquivalent).not.toHaveBeenCalled();

    expect(await screen.findByText("33")).toBeInTheDocument();
    expect(screen.getByText("答对 1 · 对一部分 0 · 答错 1 · 没答 1")).toBeInTheDocument();
    expect(screen.getByText(/比上次低 17 分/)).toBeInTheDocument();
    expect(screen.getByText("答错和只对一部分的 1 道收进了错题本。")).toBeInTheDocument();
    expect(screen.getByText("丢分最多的知识点：梯度下降（1 道）")).toBeInTheDocument();
    // 答错的题写出正确答案；点出处时间跳回原片。
    expect(screen.getAllByText("正确答案").length).toBe(2);
    fireEvent.click(screen.getByRole("button", { name: "回看原片 00:40" }));
    expect(onClose).toHaveBeenCalled();
    expect(onJump).toHaveBeenCalledWith("c1", "v1", 40_000);
  });

  it("grades fill-in blanks with the same rules as practice, asking the math engine when needed", async () => {
    draw.mockResolvedValue({ ...paper, questions: [paper.questions[2]] });
    fillEquivalent.mockResolvedValue([true]);
    renderExam();
    fireEvent.click(screen.getByRole("button", { name: "开始考试" }));
    fireEvent.change(await screen.findByLabelText("第 1 空"), { target: { value: "1/2" } });
    fireEvent.click(screen.getByRole("button", { name: "交卷" }));
    await waitFor(() => expect(submit).toHaveBeenCalled());
    // 「1/2」和「0.5」字面对不上，两边都像数：问计算引擎。
    expect(fillEquivalent).toHaveBeenCalledWith(["1/2"], [["0.5", "50%"]]);
    expect(submit.mock.calls[0][4][0].outcome).toBe("correct");
  });

  it("asks before leaving mid-exam and records nothing when you leave", async () => {
    const { onClose } = renderExam();
    fireEvent.click(screen.getByRole("button", { name: "开始考试" }));
    await screen.findByText("学习率太大会怎样？");
    fireEvent.click(screen.getByRole("button", { name: "退出模拟考" }));
    const ask = screen.getByRole("alertdialog", { name: "退出模拟考" });
    fireEvent.click(within(ask).getByRole("button", { name: "接着答" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "退出模拟考" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "退出" }));
    expect(onClose).toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("hands in by itself when time runs out", async () => {
    draw.mockResolvedValue({ ...paper, time_limit_ms: 1_000 });
    renderExam();
    fireEvent.click(screen.getByRole("button", { name: "开始考试" }));
    await screen.findByText("学习率太大会怎样？");
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    expect(submit.mock.calls[0][4].every((a: { outcome: string }) => a.outcome === "blank")).toBe(true);
  });

  it("says how to get questions when the course has none, and lists past scores", async () => {
    draw.mockResolvedValue({ ...paper, available: 0, questions: [] });
    history.mockResolvedValue([
      {
        id: "m0",
        name: "期中考试",
        started_at: 0,
        finished_at: 600_000,
        time_limit_ms: 900_000,
        total: 10,
        correct: 8,
        partial: 1,
        wrong: 1,
        blank: 0,
        score: 85,
      },
    ]);
    renderExam();
    expect(await screen.findByText("历次成绩")).toBeInTheDocument();
    expect(screen.getByText("85")).toBeInTheDocument();
    expect(screen.getByText(/答对 8\/10/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "开始考试" }));
    expect(await screen.findByText(/课里还没有能进卷子的题/)).toBeInTheDocument();
  });

  it("draws by the syllabus of the exam, and can stay inside it", async () => {
    getSyllabus.mockResolvedValue({ items: [{ id: "s1", level: "master", concepts: [{ id: "k1", name: "梯度下降" }] }] });
    draw.mockResolvedValueOnce({ ...paper, questions: [], available: 0 });
    renderExam({ syllabus: { id: "e1", name: "期末考试" } });

    const only = await screen.findByRole("switch", { name: "只抽考纲里的" });
    expect(screen.getByText(/要求掌握、会用的先抽到/)).toBeInTheDocument();
    fireEvent.click(only);
    expect(screen.getByText("照「期末考试」的考纲抽，考纲没提到的不出现。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "开始考试" }));
    await waitFor(() => expect(draw).toHaveBeenLastCalledWith(["c1"], 20, { examPlanId: "e1", only: true }, false));
    // 范围内没有题：说清楚是考纲范围，关掉开关就收起这句、能再抽。
    expect(await screen.findByText(/题库里还没有考纲范围内的题/)).toBeInTheDocument();
    fireEvent.click(only);
    expect(screen.queryByText(/题库里还没有考纲范围内的题/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "开始考试" }));
    expect(await screen.findByText("学习率太大会怎样？")).toBeInTheDocument();
    expect(draw).toHaveBeenLastCalledWith(["c1"], 20, { examPlanId: "e1", only: false }, false);
  });

  it("ignores a syllabus that has not been matched to anything yet", async () => {
    getSyllabus.mockResolvedValue({ items: [{ id: "s1", level: "master", concepts: [] }] });
    renderExam({ syllabus: { id: "e1", name: "期末考试" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "开始考试" })).toBeEnabled());
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "开始考试" }));
    await waitFor(() => expect(draw).toHaveBeenCalledWith(["c1"], 20, null, false));
  });
});

describe("MockExam 照错题出新题", () => {
  const question = {
    type: "single",
    stem: "把学习率从 0.1 调到 10，损失会怎样？",
    options: ["来回震荡", "降得更稳"],
    answer: "来回震荡",
    ref_ms: 30_000,
  };
  const withFresh = {
    ...paper,
    questions: [meta(question, { variant: { id: "x1", changed: "number" } }), paper.questions[1]],
  };
  const start = () => fireEvent.click(screen.getByRole("button", { name: "开始考试" }));

  beforeEach(() => {
    draw.mockReset().mockResolvedValue(withFresh);
    freshCount.mockReset().mockResolvedValue(3);
    history.mockReset().mockResolvedValue([]);
    submit.mockReset().mockResolvedValue({
      summary: { id: "m1", total: 2, correct: 0, partial: 0, wrong: 0, blank: 2, score: 0 },
      filed: 0,
      previous_score: null,
    });
  });

  it("offers it only when there are mistakes to work from, and hands the answers in as variants", async () => {
    renderExam();
    const fresh = await screen.findByRole("switch", { name: "照错题出几道新题" });
    // 默认不开：要花模型额度。最多占五分之一、至多四道，也不超过能用的错题数。
    expect(fresh).not.toBeChecked();
    expect(screen.getByText(/这套最多 3 道/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "10 题" }));
    expect(screen.getByText(/这套最多 2 道/)).toBeInTheDocument();

    fireEvent.click(fresh);
    start();
    expect(await screen.findByText("把学习率从 0.1 调到 10，损失会怎样？")).toBeInTheDocument();
    expect(draw).toHaveBeenCalledWith(["c1"], 10, null, true);
    expect(screen.getByText("有 1 道是照你的错题新出的，混在卷子里。")).toBeInTheDocument();
    expect(screen.getByText(/照错题新出的$/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /来回震荡/ }));
    fireEvent.click(screen.getByRole("button", { name: "交卷" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "交卷" }));
    await waitFor(() => expect(submit).toHaveBeenCalled());
    expect(submit.mock.calls[0][4].map((one: { variant_id: string | null }) => one.variant_id)).toEqual(["x1", null]);
    expect(await screen.findByText(/换了数字，同一个道理/)).toBeInTheDocument();
  });

  it("does not offer it without open mistakes", async () => {
    freshCount.mockResolvedValue(0);
    renderExam();
    await waitFor(() => expect(freshCount).toHaveBeenCalled());
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });

  it("lets you start without waiting, and drops the paper that arrives late", async () => {
    let finish: (value: unknown) => void = () => {};
    draw.mockReturnValueOnce(new Promise((resolve) => (finish = resolve))).mockResolvedValueOnce(paper);
    renderExam();
    fireEvent.click(await screen.findByRole("switch", { name: "照错题出几道新题" }));
    start();
    expect(await screen.findByText("正在照错题出新题")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "不等了，直接开考" }));
    expect(await screen.findByText("学习率太大会怎样？")).toBeInTheDocument();
    expect(draw).toHaveBeenLastCalledWith(["c1"], 20, null, false);
    fireEvent.click(screen.getByRole("button", { name: /震荡/ }));
    await act(async () => finish(withFresh));
    expect(screen.getByText("学习率太大会怎样？")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "第 1 题" })).toHaveAttribute("data-answered", "true");
  });

  it("goes on with the question bank and says why when nothing could be written", async () => {
    draw.mockResolvedValue({ ...paper, fresh_error: "这次没出成合适的变式题。" });
    renderExam();
    fireEvent.click(await screen.findByRole("switch", { name: "照错题出几道新题" }));
    start();
    expect(await screen.findByText("没出成新题，卷子上都是题库里的题。原因：这次没出成合适的变式题。")).toBeInTheDocument();
  });
});

describe("MockExam 让开键盘", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("键盘弹起时底边抬到键盘上方，收起后回到安全区，不清成 0", async () => {
    history.mockReset().mockResolvedValue([]);
    const viewport = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0 });
    vi.stubGlobal("visualViewport", viewport);
    const resizeTo = async (height: number) => {
      await act(async () => {
        viewport.height = height;
        viewport.dispatchEvent(new Event("resize"));
        await new Promise((resolve) => window.setTimeout(resolve, 60));
      });
    };
    renderExam();
    const sheet = await screen.findByRole("dialog");
    expect(sheet.style.paddingBottom).toBe("var(--safe-bottom)");
    await resizeTo(window.innerHeight - 300);
    expect(sheet.style.paddingBottom).toBe("300px");
    await resizeTo(window.innerHeight);
    expect(sheet.style.paddingBottom).toBe("var(--safe-bottom)");
    expect(sheet.style.paddingTop).toBe("var(--safe-top)");
  });
});
