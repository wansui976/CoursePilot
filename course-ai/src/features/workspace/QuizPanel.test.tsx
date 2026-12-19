import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QuizPanel } from "./QuizPanel";
import { useFillFormula } from "@/stores/fillFormula";

const { mockIpc, confirmDialog } = vi.hoisted(() => ({
  mockIpc: {
    ai: {
      getQuiz: vi.fn(),
      generate: vi.fn(),
      deleteQuizSet: vi.fn(),
      gradeQuizAnswer: vi.fn(),
      getQuizCourseRules: vi.fn(),
      setQuizCourseRules: vi.fn(),
      fillEquivalent: vi.fn(),
    },
    srs: {
      generate: vi.fn(),
      recordQuizAnswer: vi.fn(),
    },
  },
  confirmDialog: vi.fn(),
}));

vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: confirmDialog }));
// jsdom 解不了图：照片直接给一个 data URL。
vi.mock("@/lib/assistantImages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistantImages")>()),
  prepareAssistantImage: async () => "data:image/jpeg;base64,PHOTO",
}));
// 公式输入框：jsdom 跑不动 MathLive，换一个同样接口的自定义元素（LaTeX 进、ASCII 出）。
vi.mock("@/lib/mathlive", () => ({
  loadMathlive: async () => {
    class FakeMathField extends HTMLElement {
      value = "";
      readOnly = false;
      mathVirtualKeyboardPolicy = "";
      getValue() {
        return this.value.replace(/\\frac\{(.+?)\}\{(.+?)\}/, "($1)/($2)");
      }
    }
    if (!customElements.get("fake-math-field")) customElements.define("fake-math-field", FakeMathField);
    return {
      MathfieldElement: customElements.get("fake-math-field"),
      convertAsciiMathToLatex: (ascii: string) => `\\text{${ascii}}`,
    };
  },
}));

function renderQuizPanel() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <QuizPanel videoId="video-1" />
      </QueryClientProvider>,
    ),
  };
}

describe("QuizPanel", () => {
  beforeEach(() => {
    mockIpc.ai.getQuiz.mockReset();
    mockIpc.ai.generate.mockReset().mockResolvedValue(undefined);
    mockIpc.srs.generate.mockReset().mockResolvedValue(1);
    mockIpc.srs.recordQuizAnswer.mockReset().mockResolvedValue({ mistake: false });
    mockIpc.ai.deleteQuizSet.mockReset().mockResolvedValue(undefined);
    mockIpc.ai.gradeQuizAnswer.mockReset();
    mockIpc.ai.getQuizCourseRules.mockReset().mockResolvedValue("");
    mockIpc.ai.setQuizCourseRules.mockReset().mockResolvedValue(undefined);
    mockIpc.ai.fillEquivalent.mockReset().mockResolvedValue([]);
    confirmDialog.mockReset().mockResolvedValue(true);
    useFillFormula.getState().setOn(false);
  });

  it("adds the quiz to spaced-repetition review", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([{ type: "judge", stem: "地球是圆的", answer: true }]),
    );
    renderQuizPanel();

    fireEvent.click(await screen.findByRole("button", { name: /加入每日复习/ }));

    await waitFor(() =>
      expect(mockIpc.srs.generate).toHaveBeenCalledWith("video-1"),
    );
    expect(await screen.findByRole("button", { name: "已加入复习" })).toBeInTheDocument();
  });

  it("grades answers as they are picked and shows a summary once all are answered", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([
        { type: "judge", stem: "地球是圆的", answer: true },
        { type: "judge", stem: "太阳从西边升起", answer: false },
      ]),
    );
    renderQuizPanel();

    await screen.findByText("已答 0/2");
    // 第 1 题选「正确」（对），第 2 题也选「正确」（错）。
    fireEvent.click(screen.getAllByRole("button", { name: "正确" })[0]);
    expect(screen.getByText("已答 1/2")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "正确" })[1]);

    expect(await screen.findByText(/共 2 题，答对 1 题/)).toBeInTheDocument();
    // 答过的题锁住，不能改选。
    expect(screen.getAllByRole("button", { name: "错误" })[0]).toBeDisabled();
    // 重做这套：清掉作答。
    fireEvent.click(screen.getByRole("button", { name: "重做这套" }));
    expect(screen.getByText("已答 0/2")).toBeInTheDocument();
  });

  it("records the confidence marked before answering and files lucky guesses as mistakes", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([
        { type: "judge", stem: "地球是圆的", answer: true },
        { type: "judge", stem: "太阳从西边升起", answer: false },
      ]),
    );
    mockIpc.srs.recordQuizAnswer.mockResolvedValueOnce({ mistake: true });
    renderQuizPanel();

    await screen.findByText("已答 0/2");
    const confidence = screen.getAllByRole("group", { name: "把握" });
    // 标了再点一次就取消；最后标「猜的」。
    const sure = within(confidence[0]).getByRole("button", { name: "有把握" });
    fireEvent.click(sure);
    expect(sure).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(sure);
    expect(sure).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(within(confidence[0]).getByRole("button", { name: "猜的" }));
    fireEvent.click(screen.getAllByRole("button", { name: "正确" })[0]);

    await waitFor(() =>
      expect(mockIpc.srs.recordQuizAnswer).toHaveBeenCalledWith("video-1", "地球是圆的", "correct", "guess"),
    );
    expect(await screen.findByText("猜对的也收进了错题本，过几天再考你一次")).toBeInTheDocument();
    // 答完把握签换成标过的那一档，不能再改。
    expect(screen.getAllByRole("group", { name: "把握" })).toHaveLength(1);
    const first = screen.getByText("地球是圆的").closest("article")!;
    expect(within(first).getByText("猜的")).toBeInTheDocument();

    // 看答案不算作答，不记。
    fireEvent.click(screen.getByRole("button", { name: "显示答案" }));
    expect(mockIpc.srs.recordQuizAnswer).toHaveBeenCalledTimes(1);
  });

  it("explains every option once a choice question is answered", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([
        {
          type: "single",
          stem: "学习率过大会怎样",
          options: ["收敛更快", "来回震荡"],
          answer: "来回震荡",
          option_notes: ["错：这是把步长和速度混为一谈", "对：步子太大越过谷底"],
          explanation: "依据：07:10",
        },
      ]),
    );
    renderQuizPanel();

    const wrong = await screen.findByRole("button", { name: /收敛更快/ });
    expect(screen.queryByText(/把步长和速度混为一谈/)).not.toBeInTheDocument();
    fireEvent.click(wrong);

    expect(await screen.findByText(/把步长和速度混为一谈/)).toBeInTheDocument();
    expect(screen.getByText(/步子太大越过谷底/)).toBeInTheDocument();
    expect(screen.getByText(/答对 0 题/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /来回震荡/ })).toBeDisabled();
  });

  it("checks a multiple-choice answer only after submitting the whole selection", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([
        { type: "multi", stem: "哪些是正则化", options: ["L1", "L2", "Dropout", "加大学习率"], answer: ["L1", "L2", "Dropout"] },
      ]),
    );
    renderQuizPanel();

    const submit = await screen.findByRole("button", { name: "提交" });
    expect(submit).toBeDisabled();
    for (const name of [/L1/, /L2/, /Dropout/]) fireEvent.click(screen.getByRole("button", { name }));
    expect(screen.getByText("已答 0/1")).toBeInTheDocument();
    fireEvent.click(submit);
    expect(await screen.findByText(/共 1 题，答对 1 题/)).toBeInTheDocument();
  });

  it("checks BiliLearn-style fill answers locally, including equivalent alternatives", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([{
        type: "fill",
        stem: "牛顿第二定律为 ____，单位制中质量用 ____ 表示。",
        answer: "F=ma / F = ma | kg",
      }]),
    );
    renderQuizPanel();

    const first = await screen.findByRole("textbox", { name: "第 1 空" });
    const submit = screen.getByRole("button", { name: "提交" });
    expect(submit).toBeDisabled();
    fireEvent.change(first, { target: { value: "Ｆ＝ma" } });
    fireEvent.change(screen.getByRole("textbox", { name: "第 2 空" }), { target: { value: "伽利略" } });
    fireEvent.click(submit);

    expect(await screen.findByText("答对 1/2 空")).toBeInTheDocument();
    expect(screen.getByText("部分正确")).toBeInTheDocument();
    // 错的那空在旁边写出正确答案，答案区按空位分条列出。
    expect(screen.getByText("→ kg")).toBeInTheDocument();
    expect(screen.getByText("F=ma / F = ma")).toBeInTheDocument();
    expect(first).toBeDisabled();
  });

  it("keeps a bare slash inside a fill answer", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(JSON.stringify([{ type: "fill", stem: "一半写作 ____", answer: "1/2" }]));
    renderQuizPanel();
    fireEvent.change(await screen.findByRole("textbox", { name: "填在这里" }), { target: { value: "1/2" } });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    expect(await screen.findByText("答对 1/1 空")).toBeInTheDocument();
  });

  it("asks the math engine about blanks that look like numbers, and only those", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([{ type: "fill", stem: "一半是 ____，叫作 ____，学习率记作 ____。", answer: "1/2 | 二分之一 | η" }]),
    );
    mockIpc.ai.fillEquivalent.mockResolvedValue([true]);
    renderQuizPanel();
    fireEvent.change(await screen.findByRole("textbox", { name: "第 1 空" }), { target: { value: "0.5" } });
    fireEvent.change(screen.getByRole("textbox", { name: "第 2 空" }), { target: { value: "一半" } });
    fireEvent.change(screen.getByRole("textbox", { name: "第 3 空" }), { target: { value: "eta" } });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    expect(await screen.findByText("答对 1/3 空")).toBeInTheDocument();
    // 汉字、纯字母的空不去问：那些交给字符串规则。
    expect(mockIpc.ai.fillEquivalent).toHaveBeenCalledWith(["0.5"], [["1/2"]]);
  });

  it("answers a numeric blank in the formula box and remembers the choice", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([{ type: "fill", stem: "一半是 ____，学习率记作 ____。", answer: "1/2 | η" }]),
    );
    renderQuizPanel();
    // 只有像数或式子的空才有公式输入的开关。
    const toggles = await screen.findAllByRole("button", { name: "公式输入" });
    expect(toggles).toHaveLength(1);
    expect(toggles[0]).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggles[0]);
    expect(toggles[0]).toHaveAttribute("aria-pressed", "true");
    expect(localStorage.getItem("course-ai-fill-formula")).toBe("1");

    const field = await waitFor(() => {
      const found = document.querySelector<HTMLElement & { value: string; readOnly: boolean }>("fake-math-field");
      if (!found) throw new Error("公式框还没出来");
      return found;
    });
    expect(field).toHaveAttribute("aria-label", "第 1 空");
    act(() => {
      field.value = "\\frac{1}{2}";
      field.dispatchEvent(new Event("input"));
    });
    fireEvent.change(screen.getByRole("textbox", { name: "第 2 空" }), { target: { value: "η" } });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    // 公式框写出来的 (1)/(2) 收拾成 1/2，按字符串就对上了。
    expect(await screen.findByText("答对 2/2 空")).toBeInTheDocument();
    expect(field.readOnly).toBe(true);
    expect(mockIpc.ai.fillEquivalent).not.toHaveBeenCalled();
  });

  it("falls back to string matching when the math engine fails", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(JSON.stringify([{ type: "fill", stem: "一半是 ____", answer: "1/2" }]));
    mockIpc.ai.fillEquivalent.mockRejectedValue(new Error("boom"));
    renderQuizPanel();
    fireEvent.change(await screen.findByRole("textbox", { name: "填在这里" }), { target: { value: "0.5" } });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    expect(await screen.findByText("答对 0/1 空")).toBeInTheDocument();
  });

  it("drops fill questions whose answer is not a blank string", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([
        { type: "fill", stem: "坏题 ____", answer: ["kg"] },
        { type: "fill", stem: "单空 ____", answer: "kg" },
      ]),
    );
    renderQuizPanel();

    expect(await screen.findByRole("textbox", { name: "填在这里" })).toBeInTheDocument();
    expect(screen.queryByText("坏题 ____")).not.toBeInTheDocument();
  });

  it("peeking at the answer ends the question so it cannot be answered afterwards", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([{ type: "judge", stem: "地球是圆的", answer: true }]),
    );
    renderQuizPanel();

    fireEvent.click(await screen.findByRole("button", { name: "显示答案" }));
    expect(await screen.findByText("答案", { exact: true })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "正确" })).toBeDisabled();
    expect(screen.getByText(/共 1 题，答对 0 题/)).toBeInTheDocument();
  });

  it("sends a written answer for grading and shows the verdict", async () => {
    const question = {
      type: "correct",
      stem: "学习率越大收敛越快。",
      answer: "学习率过大会震荡甚至发散。",
      key_points: ["指出越大越快是错的"],
      ref_ms: 430000,
    };
    mockIpc.ai.getQuiz.mockResolvedValue(JSON.stringify([question]));
    mockIpc.ai.gradeQuizAnswer.mockResolvedValue({
      verdict: "partial",
      feedback: "错处找对了，改法不完整",
      missed: ["说出过大会震荡"],
    });
    renderQuizPanel();

    const box = await screen.findByRole("textbox", { name: "指出错在哪，并写出正确的说法" });
    const submit = screen.getByRole("button", { name: "提交批改" });
    expect(submit).toBeDisabled();
    fireEvent.change(box, { target: { value: "不是越大越快" } });
    fireEvent.click(submit);

    await waitFor(() =>
      expect(mockIpc.ai.gradeQuizAnswer).toHaveBeenCalledWith(
        "video-1",
        expect.objectContaining({ type: "correct", stem: "学习率越大收敛越快。", key_points: ["指出越大越快是错的"] }),
        "不是越大越快",
      ),
    );
    expect(await screen.findByText("部分正确")).toBeInTheDocument();
    expect(screen.getByText("说出过大会震荡")).toBeInTheDocument();
    expect(screen.getByText("参考答案")).toBeInTheDocument();
    expect(screen.getByText(/部分正确 1 题/)).toBeInTheDocument();
  });

  it("grades a photographed answer and shows what was read from it", async () => {
    const question = { type: "short", stem: "求 sin(x^2) 的导数", answer: "2x cos(x^2)", ref_ms: 60000 };
    mockIpc.ai.getQuiz.mockResolvedValue(JSON.stringify([question]));
    mockIpc.ai.gradeQuizAnswer.mockResolvedValue({
      verdict: "correct",
      feedback: "推导完整。",
      missed: [],
      read: "y' = 2x cos(x^2)",
    });
    renderQuizPanel();

    const submit = await screen.findByRole("button", { name: "提交批改" });
    expect(submit).toBeDisabled();
    expect(screen.getByRole("button", { name: "附照片" })).toBeEnabled();
    fireEvent.change(screen.getByTestId("quiz-photo-input"), {
      target: { files: [new File(["x"], "work.jpg", { type: "image/jpeg" })] },
    });
    expect(await screen.findByRole("img", { name: "你交的解答照片" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "写下你的回答" })).toHaveAttribute("placeholder", "可以补一句说明（可不填）");
    // 只交照片、不写字也能交。
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    await waitFor(() =>
      expect(mockIpc.ai.gradeQuizAnswer).toHaveBeenCalledWith(
        "video-1",
        expect.objectContaining({ type: "short", stem: "求 sin(x^2) 的导数" }),
        "",
        "data:image/jpeg;base64,PHOTO",
      ),
    );
    expect(await screen.findByText("从照片认出的")).toBeInTheDocument();
    expect(screen.getByText("y' = 2x cos(x^2)")).toBeInTheDocument();
    // 交了之后照片留着看，不能再去掉；没写字的空答题框收起。
    expect(screen.getByRole("img", { name: "你交的解答照片" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "去掉照片" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "写下你的回答" })).not.toBeInTheDocument();
  });

  it("says under the question when a photo can't be read, and lets the photo be removed", async () => {
    const question = { type: "short", stem: "求 sin(x^2) 的导数", answer: "2x cos(x^2)" };
    mockIpc.ai.getQuiz.mockResolvedValue(JSON.stringify([question]));
    mockIpc.ai.gradeQuizAnswer.mockRejectedValue("照片里认不出这道题的解答：太暗了。只拍这一道、拍正、光线亮一点再试。");
    renderQuizPanel();

    fireEvent.change(await screen.findByTestId("quiz-photo-input"), {
      target: { files: [new File(["x"], "work.jpg", { type: "image/jpeg" })] },
    });
    await screen.findByRole("img", { name: "你交的解答照片" });
    fireEvent.click(screen.getByRole("button", { name: "提交批改" }));

    const card = screen.getByText("求 sin(x^2) 的导数").closest("article") ?? document.body;
    expect(await within(card as HTMLElement).findByText(/照片里认不出这道题的解答/)).toBeInTheDocument();
    // 没判出对错：不记作答，可以去掉照片重来。
    expect(mockIpc.srs.recordQuizAnswer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "去掉照片" }));
    expect(screen.queryByRole("img", { name: "你交的解答照片" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "提交批改" })).toBeDisabled();
  });

  it("shows the newest set by default and switches between sets", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([
        { type: "judge", stem: "最早的旧题", answer: true },
        { type: "judge", stem: "新一套的题", answer: true, set_id: "s2", style: "apply", set_at: 1_700_000_000_000 },
      ]),
    );
    renderQuizPanel();

    expect(await screen.findByText("新一套的题")).toBeInTheDocument();
    expect(screen.queryByText("最早的旧题")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "选择题目套" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /最初的一套/ }));
    expect(await screen.findByText("最早的旧题")).toBeInTheDocument();
  });

  it("labels which kind of reasoning a 「考理解」 question tests", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([
        { type: "judge", stem: "去掉归一化会更快收敛", answer: false, set_id: "s3", style: "reason", skill: "counterfactual", set_at: 2 },
        { type: "judge", stem: "没标推理的题", answer: true, set_id: "s3", style: "reason", set_at: 2 },
      ]),
    );
    renderQuizPanel();

    expect(await screen.findByText("第 1 题 · 判断 · 反事实")).toBeInTheDocument();
    expect(screen.getByText("第 2 题 · 判断")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "选择题目套" })).toHaveTextContent("考理解");
  });

  it("deletes the shown set after confirming", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([{ type: "judge", stem: "题", answer: true, set_id: "s1", style: "recall", set_at: 1 }]),
    );
    renderQuizPanel();

    fireEvent.click(await screen.findByRole("button", { name: "选择题目套" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除这套题" }));
    await waitFor(() => expect(mockIpc.ai.deleteQuizSet).toHaveBeenCalledWith("video-1", "s1"));
  });

  it("generates a new set with the chosen style and saves this course's rules", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([{ type: "judge", stem: "题", answer: true }]),
    );
    mockIpc.ai.getQuizCourseRules.mockResolvedValue("旧要求");
    renderQuizPanel();

    fireEvent.click(await screen.findByRole("button", { name: "再出一套" }));
    const rules = await screen.findByRole("textbox", { name: "本课程的出题要求" });
    await waitFor(() => expect(rules).toHaveValue("旧要求"));
    fireEvent.click(screen.getByRole("radio", { name: /找错改错/ }));
    fireEvent.change(rules, { target: { value: "多出计算题" } });
    fireEvent.click(screen.getByRole("button", { name: "出题" }));

    await waitFor(() =>
      expect(mockIpc.ai.generate).toHaveBeenCalledWith("video-1", "quiz", { style: "correct", append: true }),
    );
    expect(mockIpc.ai.setQuizCourseRules).toHaveBeenCalledWith("video-1", "多出计算题");
  });

  it("shows and retries an add-to-review failure", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([{ type: "judge", stem: "地球是圆的", answer: true }]),
    );
    mockIpc.srs.generate
      .mockRejectedValueOnce(new Error("复习任务保存失败"))
      .mockResolvedValueOnce(1);
    renderQuizPanel();

    fireEvent.click(await screen.findByRole("button", { name: /加入每日复习/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent("复习任务保存失败");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    await waitFor(() => expect(mockIpc.srs.generate).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("button", { name: "已加入复习" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows a retryable read error instead of the empty state or generation entry", async () => {
    mockIpc.ai.getQuiz
      .mockRejectedValueOnce(new Error("题库读取失败"))
      .mockResolvedValueOnce(null);

    renderQuizPanel();

    expect(await screen.findByRole("alert")).toHaveTextContent("题库读取失败");
    expect(screen.queryByText(/还没有题目/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "开始生成" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    await waitFor(() => expect(mockIpc.ai.getQuiz).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/还没有题目/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "开始生成" })).toBeInTheDocument();
  });

  it("renders LaTeX math in quiz stems, options, and explanations", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([
        {
          type: "single",
          stem: "若速度为 \\(v\\)，求动能公式",
          options: ["\\(E_k=\\frac12mv^2\\)", "\\(E=mc^2\\)"],
          answer: "\\(E_k=\\frac12mv^2\\)",
          explanation: "代入 \\[E_k=\\frac12mv^2\\] 即可。",
          ref_ms: 1000,
        },
      ]),
    );

    const { container } = renderQuizPanel();

    await waitFor(() => {
      expect(container.querySelectorAll(".katex").length).toBeGreaterThanOrEqual(3);
    });

    fireEvent.click(screen.getByRole("button", { name: "显示答案" }));

    await waitFor(() => {
      // 题干 1 + 选项 2 + 解析 1；选择题的答案标在选项上，不再另写一遍。
      expect(container.querySelectorAll(".katex").length).toBeGreaterThanOrEqual(4);
    });
  });

  it("marks the right answer with the theme status token", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([
        { type: "judge", stem: "地球是圆的", answer: true },
      ]),
    );
    renderQuizPanel();

    fireEvent.click(await screen.findByRole("button", { name: "显示答案" }));

    // 对的那一项走主题 token 的底色（深浅主题对比都达标），不硬编码 tailwind 绿。
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /正确/ })).toHaveClass("bg-[var(--status-ok-bg)]"),
    );
  });

  it("shows the empty state (not a crash) when stored quiz JSON is not an array", async () => {
    // 旧数据 / 校验前生成的题库可能不是数组（如 {"questions":[...]}）。
    mockIpc.ai.getQuiz.mockResolvedValue('{"questions":[]}');

    renderQuizPanel();

    expect(
      await screen.findByText(/还没有题目/),
    ).toBeInTheDocument();
  });

  it("drops malformed stored questions instead of blanking the panel", async () => {
    // 逐题校验是后来才加的，库里存量题目没经过它。渲染时 options.map 撞上字符串
    // 就是 TypeError，一道坏题会让整个面板白屏——坏题丢掉，好题照常显示。
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([
        {},
        { type: "single", stem: null, options: ["a", "b"], answer: "a" },
        { type: "single", stem: "选项写成了字符串", options: "a、b", answer: "a" },
        { type: "single", stem: "答案是个对象", options: ["a", "b"], answer: { a: 1 } },
        { type: "single", stem: "这道题是好的", options: ["甲", "乙"], answer: "甲" },
      ]),
    );

    renderQuizPanel();

    expect(await screen.findByText("这道题是好的")).toBeInTheDocument();
    expect(screen.queryByText("选项写成了字符串")).not.toBeInTheDocument();
    expect(screen.queryByText("答案是个对象")).not.toBeInTheDocument();
    expect(screen.queryByText(/还没有题目/)).not.toBeInTheDocument();
  });

  it("still renders a question whose options are missing", async () => {
    // 判断题本来就没有选项；缺 options 不该被当成坏题丢掉。
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([{ type: "judge", stem: "地球是圆的", answer: true }]),
    );

    renderQuizPanel();

    expect(await screen.findByText("地球是圆的")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "显示答案" }));
    expect(await screen.findByText("答案", { exact: true })).toBeInTheDocument();
    expect(screen.getAllByText("正确").length).toBeGreaterThanOrEqual(2);
  });

  it("题目装在自己的滚动区里，而不是被标签页容器裁掉", async () => {
    // 真实反馈：练习翻不动。标签页容器是 overflow-hidden 的，这个面板却直接铺了一坨
    // 内容出去——不是滚不动，是压根没地方滚，后面的题被裁在视口外。
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify(
        Array.from({ length: 20 }, (_, i) => ({
          type: "judge",
          stem: `第 ${i + 1} 题`,
          answer: true,
        })),
      ),
    );

    renderQuizPanel();

    const last = await screen.findByText("第 20 题");
    const scroller = screen.getByLabelText("练习内容滚动区");
    // jsdom 不做布局，滚不出真实位移。能验证的是最后一题确实挂在这个滚动区里，
    // 且容器本身被撑满的父级限住高度、允许纵向滚动——少了任何一样，题目又被裁掉。
    expect(scroller).toContainElement(last);
    expect(scroller).toHaveClass("min-h-0", "flex-1", "overflow-y-auto");
    expect(scroller.parentElement).toHaveClass("h-full", "flex-col");
  });

  it("还没有题目时空状态里给出生成按钮，不再在右下角另浮一个", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(null);
    renderQuizPanel();

    expect(await screen.findByText(/还没有题目/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "生成" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "开始生成" }));

    await waitFor(() =>
      expect(mockIpc.ai.generate).toHaveBeenCalledWith("video-1", "quiz"),
    );
  });

  it("有题目时顶上是「再出一套」，不再有右下角的重新生成按钮", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([{ type: "judge", stem: "地球是圆的", answer: true }]),
    );
    renderQuizPanel();

    expect(await screen.findByRole("button", { name: "再出一套" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重新生成" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "生成" })).not.toBeInTheDocument();
  });

  it("生成失败要说出来，而不是按钮转一圈就没了", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(null);
    mockIpc.ai.generate.mockRejectedValueOnce(new Error("模型没配好"));
    renderQuizPanel();

    await screen.findByText(/还没有题目/);
    fireEvent.click(screen.getByRole("button", { name: "开始生成" }));

    expect(await screen.findByText(/模型没配好/)).toBeInTheDocument();
  });

  it("records an AI-graded answer under the video it was asked on, even after switching", async () => {
    const question = { type: "short", stem: "求 sin(x^2) 的导数", answer: "2x cos(x^2)", ref_ms: 60000 };
    mockIpc.ai.getQuiz.mockResolvedValue(JSON.stringify([question]));
    let finishGrade!: (value: unknown) => void;
    mockIpc.ai.gradeQuizAnswer.mockReturnValue(
      new Promise((resolve) => {
        finishGrade = resolve;
      }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const ui = (videoId: string) => (
      <QueryClientProvider client={queryClient}>
        <QuizPanel videoId={videoId} />
      </QueryClientProvider>
    );
    const { rerender } = render(ui("video-1"));

    fireEvent.change(await screen.findByRole("textbox", { name: "写下你的回答" }), {
      target: { value: "2x cos(x^2)" },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交批改" }));
    await waitFor(() => expect(mockIpc.ai.gradeQuizAnswer).toHaveBeenCalledTimes(1));

    // 判分还没回来就切到了下一讲。
    rerender(ui("video-2"));
    await act(async () => {
      finishGrade({ verdict: "wrong", feedback: "", missed: [] });
    });

    await waitFor(() =>
      expect(mockIpc.srs.recordQuizAnswer).toHaveBeenCalledWith("video-1", "求 sin(x^2) 的导数", "wrong", null),
    );
    expect(mockIpc.srs.recordQuizAnswer).not.toHaveBeenCalledWith(
      "video-2",
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("hides answers revealed for the previous video when videoId changes", async () => {
    mockIpc.ai.getQuiz.mockResolvedValue(
      JSON.stringify([{ type: "judge", stem: "地球是圆的", answer: true }]),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const ui = (videoId: string) => (
      <QueryClientProvider client={queryClient}>
        <QuizPanel videoId={videoId} />
      </QueryClientProvider>
    );
    const { rerender } = render(ui("video-1"));

    fireEvent.click(await screen.findByRole("button", { name: "显示答案" }));
    expect(await screen.findByText("答案", { exact: true })).toBeInTheDocument();

    rerender(ui("video-2"));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "显示答案" })).toBeInTheDocument(),
    );
    expect(screen.queryByText("答案", { exact: true })).not.toBeInTheDocument();
  });

  it("hides revealed answers when the same video's regenerated quiz arrives", async () => {
    mockIpc.ai.getQuiz
      .mockResolvedValueOnce(
        JSON.stringify([{ type: "judge", stem: "旧题", answer: true }]),
      )
      .mockResolvedValue(
        JSON.stringify([{ type: "judge", stem: "新题", answer: false }]),
      );
    renderQuizPanel();

    fireEvent.click(await screen.findByRole("button", { name: "显示答案" }));
    expect(await screen.findByText("答案", { exact: true })).toBeInTheDocument();

    // 有题时从「再出一套」进出题对话框，打开「替换」就是原来的重新生成。
    fireEvent.click(screen.getByRole("button", { name: "再出一套" }));
    fireEvent.click(await screen.findByRole("switch", { name: "替换现有题目" }));
    fireEvent.click(screen.getByRole("button", { name: "出题" }));
    await waitFor(() =>
      expect(mockIpc.ai.generate).toHaveBeenCalledWith("video-1", "quiz", { style: "apply", append: false }),
    );

    expect(await screen.findByText("新题")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "显示答案" })).toBeInTheDocument(),
    );
    expect(screen.queryByText("答案", { exact: true })).not.toBeInTheDocument();
  });

  it("does not reuse revealed indexes when the query cache receives a new quiz", async () => {
    const oldQuiz = JSON.stringify([{ type: "judge", stem: "旧题", answer: true }]);
    const newQuiz = JSON.stringify([{ type: "judge", stem: "外部更新的新题", answer: false }]);
    mockIpc.ai.getQuiz.mockResolvedValue(oldQuiz);
    const { queryClient } = renderQuizPanel();

    fireEvent.click(await screen.findByRole("button", { name: "显示答案" }));
    expect(await screen.findByText("答案", { exact: true })).toBeInTheDocument();

    act(() => queryClient.setQueryData(["quiz", "video-1"], newQuiz));

    expect(await screen.findByText("外部更新的新题")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "显示答案" })).toBeInTheDocument();
    expect(screen.queryByText("答案", { exact: true })).not.toBeInTheDocument();
  });
});
