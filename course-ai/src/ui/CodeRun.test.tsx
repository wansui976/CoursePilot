import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { CodeResult, CodeRunEvent, CodeRunInput, CodeRuntimeStatus } from "@/lib/ipc";
import { useCodeRuntime } from "@/stores/codeRuntime";
import { CodeBlock } from "./CodeBlock";

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  run: vi.fn(),
  stop: vi.fn(),
  onRun: vi.fn(),
  downloadPython: vi.fn(),
  removePython: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ({ ipc: { code: mocks } }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const READY: CodeRuntimeStatus = {
  supported: true,
  pythonInstalled: true,
  pythonVersion: "3.14",
  pythonDownloadSize: 6_487_361,
  pythonSizeOnDisk: 13_000_000,
  pythonDownloading: false,
};
const OK: CodeResult = { status: "ok", error: null, line: null, missing: null, prepared: [], ms: 12 };

/** 每次运行的号 → 把事件送给它。 */
let sinks: Map<string, (event: CodeRunEvent) => void>;
let off: ReturnType<typeof vi.fn>;
const lastRun = () => mocks.run.mock.calls[mocks.run.mock.calls.length - 1][0] as CodeRunInput;
const send = (event: CodeRunEvent, runId = lastRun().runId) => act(() => sinks.get(runId)!(event));
const done = (result: Partial<CodeResult> = {}) => send({ kind: "done", result: { ...OK, ...result } });
const runButton = () => screen.getAllByRole("button", { name: "运行" })[0];

async function start(code: string, lang = "python") {
  render(<CodeBlock code={code} lang={lang} />);
  fireEvent.click(runButton());
  await waitFor(() => expect(mocks.run).toHaveBeenCalled());
}

describe("代码块的「运行」", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    vi.clearAllMocks();
    sinks = new Map();
    off = vi.fn();
    mocks.status.mockResolvedValue(READY);
    mocks.run.mockResolvedValue(undefined);
    mocks.stop.mockResolvedValue(undefined);
    mocks.onRun.mockImplementation(async (id: string, onEvent: (event: CodeRunEvent) => void) => {
      sinks.set(id, onEvent);
      return off;
    });
    useCodeRuntime.setState({ status: READY, progress: null, error: null });
  });

  it("只有能跑的语言、能跑的设备才有", () => {
    const { rerender } = render(<CodeBlock code="{}" lang="json" />);
    expect(screen.queryByRole("button", { name: "运行" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制代码" })).toBeInTheDocument();
    rerender(<CodeBlock code="1" lang="js" />);
    expect(runButton()).toBeInTheDocument();
    act(() => useCodeRuntime.setState({ status: null }));
    expect(screen.queryByRole("button", { name: "运行" })).not.toBeInTheDocument();
  });

  it("一段段接着打印，跑完写用时，收起就没了", async () => {
    await start("print(1)");
    expect(lastRun()).toMatchObject({ lang: "python", code: "print(1)", stdin: "", limitMs: 10_000 });
    expect(screen.getByRole("button", { name: "停止" })).toBeInTheDocument();
    send({ kind: "output", chunks: [{ err: false, text: "1\n" }] });
    send({ kind: "output", chunks: [{ err: true, text: "小心\n" }] });
    done();
    expect(screen.getByLabelText("输出")).toHaveTextContent("1 小心");
    expect(screen.getByText("小心")).toHaveAttribute("data-err");
    expect(screen.getByText("用时 0.01 秒")).toBeInTheDocument();
    expect(off).toHaveBeenCalledTimes(1);
    // 助手回答里没有「插进笔记」：不知道该插到哪。
    expect(screen.queryByRole("button", { name: "插进笔记" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(screen.queryByRole("group", { name: "运行结果" })).not.toBeInTheDocument();
  });

  it("报错写在输出后面，说第几行", async () => {
    await start("null.x", "js");
    done({ status: "error", error: "Uncaught TypeError: null is not an object", line: 3 });
    expect(screen.getByRole("alert")).toHaveTextContent("TypeError: null is not an object");
    expect(screen.getByRole("alert")).not.toHaveTextContent("Uncaught");
    expect(screen.getByText("第 3 行出错")).toBeInTheDocument();
  });

  it("缺包时说清楚只有自带的库", async () => {
    await start("import numpy");
    done({ status: "error", error: "ModuleNotFoundError: No module named 'numpy'", line: 1, missing: "numpy" });
    expect(screen.getByText("没有 numpy 这个包：现在只能用 Python 自带的库")).toBeInTheDocument();
  });

  it("到点停了可以从头再跑久一点，再到点就不给了", async () => {
    await start("while True: pass");
    done({ status: "timeout", ms: 10_000 });
    expect(screen.getByText("跑了 10 秒还没完，停了")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "从头再跑，最多 1 分钟" }));
    await waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(2));
    expect(lastRun().limitMs).toBe(60_000);
    done({ status: "timeout", ms: 60_000 });
    expect(screen.queryByRole("button", { name: /从头再跑/ })).not.toBeInTheDocument();
  });

  it("要读输入的先把输入写好，一次交进去；写过就直接跑", async () => {
    render(<CodeBlock code={"print(input())"} lang="python" />);
    fireEvent.click(runButton());
    expect(mocks.run).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("输入"), { target: { value: "小明" } });
    fireEvent.click(screen.getAllByRole("button", { name: "运行" })[1]);
    await waitFor(() => expect(lastRun().stdin).toBe("小明"));
    done({ status: "error", error: "EOFError: EOF when reading a line", line: 1 });
    expect(screen.getByText("代码还要再读一行，上面的输入不够")).toBeInTheDocument();
    fireEvent.click(runButton());
    await waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(2));
  });

  it("头一回跑 Python 先问要不要下载，下完接着跑", async () => {
    useCodeRuntime.setState({ status: { ...READY, pythonInstalled: false } });
    render(<CodeBlock code="print(1)" lang="python" />);
    fireEvent.click(runButton());
    expect(screen.getByText(/要先下载运行环境，约 6 MB/)).toBeInTheDocument();
    expect(mocks.run).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "暂不" }));
    expect(mocks.downloadPython).not.toHaveBeenCalled();
    // 下载失败：写原因，还能再点。
    mocks.downloadPython.mockRejectedValueOnce(new Error("连不上"));
    fireEvent.click(runButton());
    fireEvent.click(screen.getByRole("button", { name: "下载并运行" }));
    expect(await screen.findByText("连不上")).toBeInTheDocument();
    expect(mocks.run).not.toHaveBeenCalled();
    mocks.downloadPython.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: "下载并运行" }));
    await waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(1));
  });

  it("JavaScript 不用下载", async () => {
    useCodeRuntime.setState({ status: { ...READY, pythonInstalled: false } });
    await start("console.log(1)", "js");
    expect(lastRun().lang).toBe("js");
  });

  it("SQL 不用下载；一句查询一张表，前面用到的表说一声", async () => {
    useCodeRuntime.setState({ status: { ...READY, pythonInstalled: false } });
    render(
      <div data-code-scope>
        <CodeBlock code="CREATE TABLE student(id INT)" lang="sql" />
        <CodeBlock code="print(1)" lang="python" />
        <CodeBlock code="SELECT * FROM student" lang="SQL" />
        <CodeBlock code="SELECT 2" lang="sql" />
      </div>,
    );
    fireEvent.click(screen.getAllByRole("button", { name: "运行" })[2]);
    await waitFor(() => expect(mocks.run).toHaveBeenCalled());
    // 只带前面的 SQL，后面的、别的语言的不带。
    expect(lastRun()).toMatchObject({ lang: "sql", before: ["CREATE TABLE student(id INT)"] });
    const rows = [["1", "张三"], ["2", null]];
    send({ kind: "table", table: { columns: ["id", "name"], rows, more: false } });
    send({ kind: "table", table: { columns: ["n"], rows: [["1"]], more: true } });
    done({ prepared: ["student", "sc"] });
    const [first, second] = screen.getAllByRole("table");
    expect(first).toHaveTextContent("2 行");
    expect(screen.getByRole("columnheader", { name: "id" })).toHaveAttribute("data-numeric");
    expect(screen.getByRole("columnheader", { name: "name" })).not.toHaveAttribute("data-numeric");
    expect(screen.getByRole("cell", { name: "NULL" })).toHaveAttribute("data-null");
    expect(second).toHaveTextContent("只列了前 1 行");
    expect(screen.getByText("用时 0.01 秒；用到的 student、sc 照前面的代码先建好了")).toBeInTheDocument();
  });

  it("SQL 没有查询、缺表、写错各有说法", async () => {
    await start("CREATE TABLE t(a)", "sql");
    done();
    expect(screen.getByText("跑完了，没有查询（用时 0.01 秒）")).toBeInTheDocument();
    fireEvent.click(runButton());
    await waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(2));
    done({ status: "error", error: "no such table: sc", line: 1, missing: "sc" });
    expect(screen.getByText("没有 sc 这张表：先建表、插几行数据再查")).toBeInTheDocument();
    fireEvent.click(runButton());
    await waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(3));
    done({ status: "error", error: 'near "FORM": syntax error', line: 2 });
    expect(screen.getByText("第 2 行出错；这里用 SQLite 跑，少数 MySQL 写法不认")).toBeInTheDocument();
  });

  it("停止只叫停这一次；后端排上号之前点的也算", async () => {
    let accepted = () => {};
    mocks.run.mockImplementation(() => new Promise<void>((resolve) => (accepted = resolve)));
    await start("while True: pass");
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(mocks.stop).not.toHaveBeenCalled();
    accepted();
    await waitFor(() => expect(mocks.stop).toHaveBeenCalledWith(lastRun().runId));
    done({ status: "stopped" });
    expect(screen.getByText("停了")).toBeInTheDocument();
  });

  it("窗口没开成写原因；关掉页面时停掉还在跑的", async () => {
    await start("print(1)");
    send({ kind: "failed", message: "跑代码的窗口没有反应" });
    expect(screen.getByRole("alert")).toHaveTextContent("跑代码的窗口没有反应");
    fireEvent.click(runButton());
    await waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(2));
    const { runId } = lastRun();
    document.body.innerHTML = "";
    const { cleanup } = await import("@testing-library/react");
    cleanup();
    await waitFor(() => expect(mocks.stop).toHaveBeenCalledWith(runId));
  });
});
