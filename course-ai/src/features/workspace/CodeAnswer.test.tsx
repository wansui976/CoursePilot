import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { CodeCheckResult, CodeResult, CodeRunEvent, CodeRunInput, CodeRuntimeStatus, LectureCode } from "@/lib/ipc";
import { gradeCode, sanitizeQuestion } from "@/lib/quizGrade";
import { useCodeRuntime } from "@/stores/codeRuntime";
import { QuizPanel } from "./QuizPanel";

const mocks = vi.hoisted(() => ({
  code: {
    status: vi.fn(),
    run: vi.fn(),
    stop: vi.fn(),
    onRun: vi.fn(),
    downloadPython: vi.fn(),
    lecture: vi.fn(),
    missing: vi.fn(),
  },
  ai: { getQuiz: vi.fn(), generate: vi.fn(), getQuizCourseRules: vi.fn(), setQuizCourseRules: vi.fn() },
  srs: { recordQuizAnswer: vi.fn() },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mocks }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const READY: CodeRuntimeStatus = {
  supported: true,
  pythonInstalled: true,
  pythonVersion: "3.14",
  pythonDownloadSize: 6_487_361,
  pythonSizeOnDisk: 13_000_000,
  pythonDownloading: false,
  packages: [
    { name: "numpy", version: "2.4.6", installed: true },
    { name: "pandas", version: "3.0.2", installed: true },
    { name: "matplotlib", version: "3.10.8", installed: true },
  ],
  packagesDownloadSize: 0,
  packagesSizeOnDisk: 17_000_000,
};
const OK: CodeResult = { status: "ok", error: null, line: null, missing: null, prepared: [], ms: 12 };
const CHECK: CodeCheckResult = { ok: true, got: null, error: null, line: null, want: null };

const STARTER = "def bubble(xs):\n    ...";
const PYTHON = {
  type: "code",
  set_id: "s1",
  style: "code",
  stem: "把 `bubble(xs)` 改成从大到小排，返回新的列表。",
  answer: "def bubble(xs):\n    return sorted(xs, reverse=True)",
  explanation: "把比较的方向反过来。",
  ref_ms: 750_000,
  code: {
    lang: "python",
    starter: STARTER,
    setup: "",
    tests: [
      { call: "bubble([3, 1, 2])", expect: "[3, 2, 1]" },
      { call: "bubble([])", expect: "[]" },
      { call: "bubble([1, 1])", expect: "[1, 1]" },
    ],
  },
};
const SQL = {
  type: "code",
  set_id: "s1",
  style: "code",
  stem: "查出 90 分以上的学生。",
  answer: "SELECT name FROM sc WHERE score > 90",
  code: { lang: "sql", starter: "", setup: "CREATE TABLE sc(name TEXT, score INT);", tests: [] },
};

let sinks: Map<string, (event: CodeRunEvent) => void>;
const lastRun = () => mocks.code.run.mock.calls[mocks.code.run.mock.calls.length - 1][0] as CodeRunInput;
const send = (event: CodeRunEvent) => act(() => sinks.get(lastRun().runId)!(event));
/** 这一次提交对出来的：一条条报，再报跑完。 */
async function judged(checks: Partial<CodeCheckResult>[], result: Partial<CodeResult> = {}) {
  for (const check of checks) send({ kind: "check", check: { ...CHECK, ...check } });
  send({ kind: "done", result: { ...OK, ...result } });
  // 记一笔是异步的：等它发出去。
  return act(async () => {});
}

function open(questions: unknown[], videoId = "video-1") {
  mocks.ai.getQuiz.mockResolvedValue(JSON.stringify(questions));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <QuizPanel videoId={videoId} />
    </QueryClientProvider>,
  );
}
const editor = () => screen.findByLabelText<HTMLTextAreaElement>("你写的代码");
async function submit(name = "提交") {
  const before = mocks.code.run.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name }));
  await waitFor(() => expect(mocks.code.run).toHaveBeenCalledTimes(before + 1));
}

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
  vi.clearAllMocks();
  localStorage.clear();
  sinks = new Map();
  mocks.code.status.mockResolvedValue(READY);
  mocks.code.run.mockResolvedValue(undefined);
  mocks.code.stop.mockResolvedValue(undefined);
  mocks.code.onRun.mockImplementation(async (id: string, onEvent: (event: CodeRunEvent) => void) => {
    sinks.set(id, onEvent);
    return () => {};
  });
  mocks.ai.generate.mockResolvedValue(undefined);
  mocks.ai.getQuizCourseRules.mockResolvedValue("");
  mocks.srs.recordQuizAnswer.mockResolvedValue({ mistake: true });
  useCodeRuntime.setState({ status: READY, progress: null, error: null });
});

describe("编程题", () => {
  it("从起点写起，第一次提交的算数，之后改好再交只看结果", async () => {
    open([PYTHON]);
    const field = await editor();
    expect(field).toHaveValue(STARTER);
    fireEvent.change(field, { target: { value: "def bubble(xs):\n    return sorted(xs)" } });
    await submit();
    expect(lastRun()).toMatchObject({
      lang: "python",
      code: "def bubble(xs):\n    return sorted(xs)",
      check: { tests: PYTHON.code.tests, setup: "", solution: "" },
    });
    await judged([{ ok: false, got: "[1, 2, 3]" }, { ok: true }, { ok: false, error: "TypeError: 不行" }]);

    expect(screen.getByText("3 条测试过了 1 条")).toBeInTheDocument();
    const rows = within(screen.getByText("bubble([3, 1, 2])").closest("ol")!).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("得到[1, 2, 3]应该是[3, 2, 1]");
    expect(rows[1]).not.toHaveTextContent("得到");
    expect(rows[2]).toHaveTextContent("报错TypeError: 不行应该是[1, 1]");
    expect(screen.getByText("部分正确")).toBeInTheDocument();
    expect(mocks.srs.recordQuizAnswer).toHaveBeenCalledWith(
      "video-1",
      PYTHON.stem,
      "partial",
      null,
      "def bubble(xs):\n    return sorted(xs)",
    );
    expect(await screen.findByText("收进了错题本")).toBeInTheDocument();
    // 没做对：参考写法和解析先不亮，自己点了才看。
    expect(screen.queryByText("把比较的方向反过来。")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "看参考写法" }));
    expect(screen.getByLabelText("参考写法")).toHaveValue(PYTHON.answer);
    expect(screen.getByText("把比较的方向反过来。")).toBeInTheDocument();

    fireEvent.change(await editor(), { target: { value: PYTHON.answer } });
    await submit("再交一次");
    await judged([{}, {}, {}]);
    expect(screen.getByText(/3 条测试都过了/)).toHaveTextContent("记的是第一次交的");
    expect(screen.getByText("部分正确")).toBeInTheDocument();
    expect(mocks.srs.recordQuizAnswer).toHaveBeenCalledTimes(1);
  });

  it("代码自己没跑起来的不算交卷", async () => {
    open([PYTHON]);
    await editor();
    await submit();
    await judged([], { status: "error", error: "SyntaxError: invalid syntax", line: 1 });
    expect(screen.getByText("代码没跑起来，这次不算，改好再交")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("SyntaxError");
    expect(mocks.srs.recordQuizAnswer).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "提交" })).toBeInTheDocument();
  });

  it("卡在哪一条就写后面的没跑到", async () => {
    open([PYTHON]);
    await editor();
    await submit();
    await judged([{}], { status: "timeout", ms: 10_000 });
    expect(screen.getByText("跑了 10 秒还没完，停了")).toBeInTheDocument();
    // 交卷限的就是这么久，不给「从头再跑」。
    expect(screen.queryByRole("button", { name: /从头再跑/ })).not.toBeInTheDocument();
    expect(screen.getAllByText("没跑到这一条")).toHaveLength(2);
    expect(mocks.srs.recordQuizAnswer.mock.calls[0][2]).toBe("partial");
  });

  it("运行只是跑着看，不判也不记", async () => {
    open([PYTHON]);
    await editor();
    fireEvent.click(screen.getByRole("button", { name: "运行" }));
    await waitFor(() => expect(mocks.code.run).toHaveBeenCalledTimes(1));
    expect(lastRun().check).toBeUndefined();
    send({ kind: "done", result: OK });
    await act(async () => {});
    expect(screen.queryByText(/条测试/)).not.toBeInTheDocument();
    expect(mocks.srs.recordQuizAnswer).not.toHaveBeenCalled();
  });

  it("SQL 比查出来的表，没对上就摆出应该查出的", async () => {
    open([SQL]);
    fireEvent.change(await editor(), { target: { value: "SELECT name FROM sc" } });
    fireEvent.click(screen.getByRole("button", { name: "看表和数据" }));
    expect(screen.getByLabelText("先建好的表和数据")).toHaveValue(SQL.code.setup);
    fireEvent.click(screen.getByRole("button", { name: "运行" }));
    await waitFor(() => expect(mocks.code.run).toHaveBeenCalledTimes(1));
    expect(lastRun().before).toEqual([SQL.code.setup]);
    send({ kind: "done", result: OK });
    await submit();
    expect(lastRun()).toMatchObject({ before: [], check: { setup: SQL.code.setup, solution: SQL.answer, tests: [] } });
    await judged([{ ok: false, want: { columns: ["name"], rows: [["甲"]], more: false } }]);
    expect(screen.getByText("查出来的和参考写法不一样")).toBeInTheDocument();
    expect(within(screen.getByRole("group", { name: "应该查出" })).getByRole("cell", { name: "甲" })).toBeInTheDocument();
    expect(mocks.srs.recordQuizAnswer.mock.calls[0][2]).toBe("wrong");
  });

  it("写到一半的代码下次还在，重做这套从起点来", async () => {
    const first = open([PYTHON]);
    fireEvent.change(await editor(), { target: { value: "写到一半" } });
    first.unmount();
    open([PYTHON]);
    expect(await editor()).toHaveValue("写到一半");
    fireEvent.click(screen.getByRole("button", { name: "显示答案" }));
    expect(screen.getByLabelText("参考写法")).toHaveValue(PYTHON.answer);
    fireEvent.click(await screen.findByRole("button", { name: "重做这套" }));
    expect(await editor()).toHaveValue(STARTER);
  });

  it("没装 Python 先问一句，下完接着交", async () => {
    mocks.code.run.mockResolvedValueOnce({ python: true, packages: [], size: 6_487_361 });
    mocks.code.downloadPython.mockResolvedValue(undefined);
    open([PYTHON]);
    await editor();
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    fireEvent.click(await screen.findByRole("button", { name: "下载并运行" }));
    await waitFor(() => expect(mocks.code.run).toHaveBeenCalledTimes(2));
    expect(lastRun().check?.tests).toHaveLength(3);
    // 没跑起来的那次不算交卷。
    expect(mocks.srs.recordQuizAnswer).not.toHaveBeenCalled();
  });
});

describe("题的形状", () => {
  it("缺了判不了分的那几样就不要", () => {
    expect(sanitizeQuestion(PYTHON)).toMatchObject({ type: "code", style: "code", code: PYTHON.code });
    expect(sanitizeQuestion(SQL)?.code?.lang).toBe("sql");
    for (const code of [
      undefined,
      { ...PYTHON.code, lang: "java" },
      { ...PYTHON.code, tests: [] },
      { ...PYTHON.code, tests: [{ call: "f(1)" }] },
      { ...SQL.code, setup: "" },
    ]) {
      expect(sanitizeQuestion({ ...PYTHON, code })).toBeNull();
    }
  });

  it("过几条算哪一档", () => {
    expect(gradeCode(2, [CHECK, CHECK], "ok")).toBe("correct");
    expect(gradeCode(2, [CHECK, { ...CHECK, ok: false }], "ok")).toBe("partial");
    expect(gradeCode(2, [{ ...CHECK, ok: false }], "timeout")).toBe("wrong");
    expect(gradeCode(2, [], "timeout")).toBe("wrong");
    expect(gradeCode(2, [], "error")).toBeNull();
  });
});

describe("再出一套里的「写代码」", () => {
  const JUDGE = { type: "judge", stem: "地球是圆的", answer: true };
  const snippet = { id: "c1", startMs: 1000, endMs: 2000, lang: "python", code: "x = 1", fromOcr: false };
  async function openDialog(lecture: Partial<LectureCode>) {
    mocks.code.lecture.mockResolvedValue({ snippets: [], spots: 0, scanned: false, ...lecture });
    open([JUDGE]);
    fireEvent.click(await screen.findByRole("button", { name: "再出一套" }));
    await waitFor(() => expect(mocks.code.lecture).toHaveBeenCalled());
  }

  it("抄出过代码的讲才能选", async () => {
    await openDialog({ snippets: [snippet], spots: 1, scanned: true });
    fireEvent.click(await screen.findByRole("radio", { name: /写代码/ }));
    fireEvent.click(screen.getByRole("button", { name: "出题" }));
    await waitFor(() => expect(mocks.ai.generate).toHaveBeenCalledWith("video-1", "quiz", { style: "code", append: true }));
  });

  it("课件里有代码、还没抄的先灰着", async () => {
    await openDialog({ spots: 3 });
    expect(await screen.findByRole("radio", { name: /先到「更多 → 代码」抄出来/ })).toBeDisabled();
  });

  it("没有代码、抄出来的跑不了，就不摆", async () => {
    await openDialog({ snippets: [{ ...snippet, lang: "java" }], spots: 1, scanned: true });
    await act(async () => {});
    expect(screen.queryByRole("radio", { name: /写代码/ })).not.toBeInTheDocument();
  });

  it("没装 Python、差用到的包时先一起下载", async () => {
    mocks.code.missing.mockResolvedValue({ python: true, packages: ["numpy"], size: 9_447_929 });
    mocks.code.downloadPython.mockImplementation(async () => mocks.code.missing.mockResolvedValue(null));
    await openDialog({ snippets: [{ ...snippet, code: "import numpy" }, { ...snippet, id: "c2", lang: "sql" }], spots: 1, scanned: true });
    fireEvent.click(await screen.findByRole("radio", { name: /写代码/ }));
    expect(await screen.findByText(/先下载 Python 运行环境和 numpy，约 9 MB/)).toBeInTheDocument();
    expect(mocks.code.missing).toHaveBeenCalledWith(["import numpy"]);
    expect(screen.getByRole("button", { name: "出题" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /^下载/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: "出题" })).toBeEnabled());
    expect(mocks.code.downloadPython).toHaveBeenCalledWith(["numpy"]);
  });
});
