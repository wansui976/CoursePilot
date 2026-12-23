import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExamAnswer, FeynmanAttempt, TeachReply, TeachTurn } from "@/lib/types";
import { FeynmanDialog } from "./FeynmanDialog";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    feynman: {
      transcribe: vi.fn(),
      evaluate: vi.fn(),
      evaluateLesson: vi.fn(),
      teachTurn: vi.fn(),
      attempts: vi.fn(),
      examReady: vi.fn(),
      exam: vi.fn(),
    },
    srs: { addCard: vi.fn() },
  },
}));
vi.mock("@/lib/ipc", () => ({
  ipc: mockIpc,
  feynmanTopicKey: (topic: { concept_id?: string }) => `concept:${topic.concept_id}`,
}));

const plan = { points: ["沿负梯度更新"], misconception: "越大越快" };
const says = (kind: TeachTurn["kind"], text: string, closed = false): TeachReply => ({
  turn: { who: "student", kind, text },
  plan,
  closed,
});
const judged = (turns: TeachTurn[], corrected: boolean | null = true): FeynmanAttempt => ({
  id: "a1",
  topic_key: "concept:k1",
  explanation: turns.filter((turn) => turn.who === "me").map((turn) => turn.text).join("\n"),
  teach: { turns, corrected },
  created_at: 1,
  result: { covered: [{ point: "方向", quote: "往坡下走" }], missed: [], wrong: [], comment: "" },
});

const topic = { kind: "concept" as const, concept_id: "k1" };
function open(startWith?: "classmate") {
  const onClose = vi.fn();
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <FeynmanDialog topic={topic} title="梯度下降" cardVideoId="v3" startWith={startWith} onClose={onClose} onOpenAt={vi.fn()} onGuide={vi.fn()} />
    </QueryClientProvider>,
  );
  return { onClose, unmount: view.unmount };
}
const input = () => screen.getByLabelText("讲给同学的话");
const button = (name: string) => screen.getByRole("button", { name });
function tell(text: string) {
  fireEvent.change(input(), { target: { value: text } });
  fireEvent.keyDown(input(), { key: "Enter" });
}
async function begin() {
  fireEvent.click(await screen.findByRole("button", { name: "讲给同学听" }));
  fireEvent.click(button("开始讲"));
  await screen.findByText("往哪走呀？");
}

describe("讲给同学听", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mockIpc.feynman.attempts.mockResolvedValue([]);
    mockIpc.feynman.examReady.mockResolvedValue(0);
    mockIpc.feynman.teachTurn.mockReset();
    mockIpc.feynman.teachTurn.mockResolvedValueOnce(says("open", "往哪走呀？"));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("选过一次就记住；点了「开始讲」才请求", async () => {
    const first = open();
    fireEvent.click(await screen.findByRole("button", { name: "讲给同学听" }));
    first.unmount();

    open();
    expect(await screen.findByRole("button", { name: "讲给同学听" })).toHaveAttribute("aria-pressed", "true");
    expect(mockIpc.feynman.teachTurn).not.toHaveBeenCalled();
    fireEvent.click(button("开始讲"));
    await screen.findByText("往哪走呀？");
    expect(mockIpc.feynman.teachTurn).toHaveBeenCalledWith(topic, null, [], false);
  });

  it("从「换我来讲」进来直接是讲给同学听，不改记住的选择", async () => {
    open("classmate").unmount();
    open("classmate");
    expect(await screen.findByRole("button", { name: "讲给同学听" })).toHaveAttribute("aria-pressed", "true");
    expect(button("开始讲")).toBeInTheDocument();
    expect(localStorage.getItem("course-ai-feynman-mode")).toBeNull();
  });

  it("一来一回之后才能「讲完了」，判分带整场对话，连没发出去的那段也算上", async () => {
    open();
    await begin();
    expect(button("讲完了")).toBeDisabled();
    expect(button("让同学复述一遍")).toBeDisabled();

    mockIpc.feynman.teachTurn.mockResolvedValueOnce(says("ask", "走多远呢？"));
    // 输入法还在组字时的回车不发送。
    fireEvent.change(input(), { target: { value: "往坡下走" } });
    fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
    expect(mockIpc.feynman.teachTurn).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(input(), { key: "Enter" });
    await screen.findByText("走多远呢？");
    const soFar = [
      { who: "student", kind: "open", text: "往哪走呀？" },
      { who: "me", text: "往坡下走" },
    ];
    expect(mockIpc.feynman.teachTurn).toHaveBeenLastCalledWith(topic, plan, soFar, false);

    mockIpc.feynman.teachTurn.mockResolvedValueOnce(says("misconception", "那越大越快吧"));
    tell("学习率定的");
    await screen.findByText("那越大越快吧");
    // 当场不说破。
    expect(screen.queryByText("这是故意想错的")).not.toBeInTheDocument();

    mockIpc.feynman.evaluateLesson.mockImplementation((_topic, turns) => Promise.resolve(judged(turns)));
    fireEvent.change(input(), { target: { value: "太大会冲过头" } });
    fireEvent.click(button("讲完了"));
    expect(await screen.findByText("同学追问了 1 次 · 同学想错的那处，你纠正了")).toBeInTheDocument();
    const [, turns] = mockIpc.feynman.evaluateLesson.mock.calls[0];
    expect(turns[turns.length - 1]).toEqual({ who: "me", text: "太大会冲过头" });
    // 判完分：整场对话带标记，说破哪句是故意的。
    const talk = screen.getByRole("list", { name: "和同学的对话" });
    expect(within(talk).getByText("往坡下走").tagName).toBe("MARK");
    expect(within(talk).getByText("这是故意想错的")).toBeInTheDocument();

    // 再讲一遍：从头开始，不接着上一场。
    fireEvent.click(button("再讲一遍"));
    expect(button("开始讲")).toBeInTheDocument();
  });

  it("同学没回上话：前面讲的还在，原地重试同一句", async () => {
    open();
    await begin();
    mockIpc.feynman.teachTurn.mockRejectedValueOnce("网络断了");
    tell("往坡下走");
    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    expect(screen.getByText("往坡下走")).toBeInTheDocument();
    const calls = mockIpc.feynman.teachTurn.mock.calls;
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2]).toEqual(calls[1]);
  });

  it("复述带上写了没发的那段；到头了只剩「讲完了」", async () => {
    open();
    await begin();
    mockIpc.feynman.teachTurn.mockResolvedValueOnce(says("restate", "就是一直往下走", true));
    fireEvent.change(input(), { target: { value: "往坡下走" } });
    fireEvent.click(button("让同学复述一遍"));
    await screen.findByText("就是一直往下走");
    const [, , turns, restate] = mockIpc.feynman.teachTurn.mock.calls[1];
    expect(turns[1]).toEqual({ who: "me", text: "往坡下走" });
    expect(restate).toBe(true);
    expect(screen.queryByLabelText("讲给同学的话")).not.toBeInTheDocument();
    expect(button("讲完了")).toBeEnabled();
  });

  it("讲到一半要关：先问一句；只听了开场就直接关", async () => {
    const early = open();
    await begin();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(early.onClose).toHaveBeenCalledTimes(1);
    early.unmount();

    mockIpc.feynman.teachTurn.mockResolvedValueOnce(says("open", "往哪走呀？"));
    const { onClose } = open();
    fireEvent.click(await screen.findByRole("button", { name: "开始讲" }));
    await screen.findByText("往哪走呀？");
    fireEvent.change(input(), { target: { value: "往坡下走" } });
    // 切去「自己讲」再要关也一样：对话还在，回到那一场来问。
    fireEvent.click(button("自己讲"));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("这次的对话不会保存");
    fireEvent.click(button("接着讲"));
    expect(input()).toHaveValue("往坡下走");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.click(button("关掉"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("没有系统语音就不出声、不放开关；有声音时打开开关才念，点名字再听一遍", async () => {
    const silent = open();
    await begin();
    expect(screen.queryByRole("button", { name: "念出同学的话" })).not.toBeInTheDocument();
    silent.unmount();

    const speak = vi.fn();
    const voice = { name: "Tingting", lang: "zh-CN", localService: true };
    vi.stubGlobal("speechSynthesis", {
      speak,
      cancel: vi.fn(),
      getVoices: () => [voice],
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        constructor(public text: string) {}
      },
    );
    mockIpc.feynman.teachTurn.mockResolvedValueOnce(says("open", "往哪走呀？"));
    open();
    fireEvent.click(await screen.findByRole("button", { name: "开始讲" }));
    await screen.findByText("往哪走呀？");
    // 一直是打字：不突然出声。
    expect(speak).not.toHaveBeenCalled();
    fireEvent.click(button("再听一遍第 1 句"));
    expect(speak).toHaveBeenCalledTimes(1);

    fireEvent.click(button("念出同学的话"));
    mockIpc.feynman.teachTurn.mockResolvedValueOnce(says("ask", "走多远呢？"));
    tell("往坡下走");
    await screen.findByText("走多远呢？");
    expect(speak.mock.lastCall?.[0]).toMatchObject({ text: "走多远呢？", pitch: 1.2 });
  });
});

describe("同学去考试", () => {
  const lesson = judged([
    { who: "student", kind: "open", text: "往哪走呀？" },
    { who: "me", text: "往坡下走，学习率越大越快" },
  ]);
  const question = (stem: string) => ({
    type: "single",
    stem,
    options: ["更快到谷底", "来回震荡"],
    answer: "来回震荡",
    explanation: "步子太大会越过谷底",
    ref_ms: 180_000,
  });
  const sheet: ExamAnswer[] = [
    {
      video_id: "v3",
      question: question("学习率太大会怎样？"),
      outcome: "wrong",
      picked: [0],
      judged: null,
      basis: "学习率越大越快",
      source: "me",
      say: "越大越快嘛，选这个",
    },
    {
      video_id: "v3",
      question: question("批量大小影响什么？"),
      outcome: "untaught",
      picked: [],
      judged: null,
      basis: null,
      source: null,
      say: "",
    },
  ];
  const sat: FeynmanAttempt = { ...lesson, teach: { ...lesson.teach!, exam: sheet } };

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mockIpc.feynman.attempts.mockResolvedValue([lesson]);
    mockIpc.feynman.examReady.mockResolvedValue(2);
  });

  it("点了才考：写它答了什么、照的哪句、正确答案，没讲到的空着", async () => {
    let finish: (attempt: FeynmanAttempt) => void = () => {};
    mockIpc.feynman.exam.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    open();
    const go = await screen.findByRole("button", { name: "让同学做 2 道题" });
    expect(mockIpc.feynman.exam).not.toHaveBeenCalled();
    fireEvent.click(go);
    expect(await screen.findByText("同学在做题…")).toBeInTheDocument();
    expect(mockIpc.feynman.exam).toHaveBeenCalledWith(topic, "a1");
    expect(screen.queryByRole("button", { name: "让同学做 2 道题" })).toBeNull();

    finish(sat);
    const exam = within(await screen.findByRole("region", { name: "同学去考试" }));
    expect(await exam.findByText("做了 2 道，答对 0 道")).toBeInTheDocument();
    const [first, second] = exam.getAllByRole("listitem");
    expect(first).toHaveTextContent("A. 更快到谷底");
    expect(first).toHaveTextContent("你说的「学习率越大越快」");
    expect(first).toHaveTextContent("B. 来回震荡");
    expect(first).toHaveTextContent("答错");
    expect(second).toHaveTextContent("没听你讲到这儿，空着没答");
    expect(second).toHaveTextContent("没答");
    expect(second).not.toHaveTextContent("照哪句");
  });

  it("题库里没有相关的题就不给这个钮；考过的直接写结果，不再问", async () => {
    mockIpc.feynman.examReady.mockResolvedValue(0);
    const first = open();
    await waitFor(() => expect(mockIpc.feynman.examReady).toHaveBeenCalled());
    expect(await screen.findByRole("button", { name: "再讲一遍" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /让同学做/ })).toBeNull();
    first.unmount();

    mockIpc.feynman.examReady.mockClear();
    mockIpc.feynman.attempts.mockResolvedValue([sat]);
    open();
    expect(await screen.findByText("做了 2 道，答对 0 道")).toBeInTheDocument();
    expect(mockIpc.feynman.examReady).not.toHaveBeenCalled();
  });

  it("没考成写原因、能重试；这时点了「再讲一遍」，晚到的答卷不把新的一场盖掉", async () => {
    mockIpc.feynman.exam.mockRejectedValueOnce(new Error("网络断了"));
    open();
    fireEvent.click(await screen.findByRole("button", { name: "让同学做 2 道题" }));
    expect(await screen.findByText(/网络断了/)).toBeInTheDocument();
    let finish: (attempt: FeynmanAttempt) => void = () => {};
    mockIpc.feynman.exam.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    fireEvent.click(button("重试"));
    await screen.findByText("同学在做题…");
    fireEvent.click(button("再讲一遍"));
    expect(await screen.findByRole("button", { name: "自己讲" })).toBeInTheDocument();
    finish(sat);
    await waitFor(() => expect(mockIpc.feynman.attempts).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("做了 2 道，答对 0 道")).toBeNull();
    expect(button("自己讲")).toBeInTheDocument();
  });
});
