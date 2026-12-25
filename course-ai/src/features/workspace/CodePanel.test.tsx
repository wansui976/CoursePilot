import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeRunEvent, LectureCode } from "@/lib/ipc";
import { AppError } from "@/lib/ipc/error";
import { notesCoordinator } from "@/lib/notesCoordinator";
import { usePlayer } from "@/stores/player";
import { useCodeRuntime } from "@/stores/codeRuntime";
import { CodePanel } from "./CodePanel";

const api = vi.hoisted(() => ({
  lecture: vi.fn(),
  scan: vi.fn(),
  cancelScan: vi.fn(),
  status: vi.fn(),
  run: vi.fn(),
  stop: vi.fn(),
  onRun: vi.fn(),
}));
vi.mock("@/lib/ipc", async (original) => ({
  ...(await original<typeof import("@/lib/ipc")>()),
  ipc: { code: api },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(() => Promise.resolve(() => {})) }));

const PY = "def f(x):\n    return x + 1\nprint(f(1))";
const found: LectureCode = {
  scanned: true,
  spots: 2,
  snippets: [
    { id: "60000-0", startMs: 60_000, endMs: 90_000, lang: "python", code: PY, fromOcr: false },
    { id: "200000-0", startMs: 200_000, endMs: 230_000, lang: "java", code: "int a = 1;\nint b = 2;", fromOcr: true },
  ],
};

let finish: (event: CodeRunEvent) => void;

function show(videoId: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <CodePanel videoId={videoId} />
    </QueryClientProvider>,
  );
}

const type = (code: string) => fireEvent.change(screen.getByLabelText("你敲的代码"), { target: { value: code } });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  api.lecture.mockResolvedValue(found);
  api.run.mockResolvedValue(undefined);
  api.onRun.mockImplementation(async (_id: string, on: (event: CodeRunEvent) => void) => {
    finish = on;
    return () => {};
  });
  const status = {
    supported: true,
    pythonInstalled: true,
    pythonVersion: "3.14",
    pythonDownloadSize: 1,
    pythonSizeOnDisk: 1,
    pythonDownloading: false,
    packages: [],
    packagesDownloadSize: 0,
    packagesSizeOnDisk: 0,
  };
  api.status.mockResolvedValue(status);
  useCodeRuntime.setState({ status });
});

describe("CodePanel", () => {
  it("asks before copying, then shows progress and what was found", async () => {
    api.lecture.mockResolvedValueOnce({ scanned: false, spots: 2, snippets: [] });
    let resolve: (report: unknown) => void = () => {};
    api.scan.mockImplementation((_id, onProgress) => {
      onProgress({ done: 1, total: 2 });
      return new Promise((done) => (resolve = done));
    });
    show("scan");
    fireEvent.click(await screen.findByRole("button", { name: "抄出代码" }));
    expect(await screen.findByText("正在抄 1/2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(api.cancelScan).toHaveBeenCalledWith("scan");
    await act(async () => resolve({ failed: 1, error: "这页课件的截图读不出来" }));
    expect(await screen.findByText("def f(x):")).toBeInTheDocument();
    expect(screen.getByText(/有 1 处没抄成/)).toHaveTextContent("这页课件的截图读不出来");
  });

  it("stopping is not a failure, and finding nothing is said plainly", async () => {
    api.lecture.mockResolvedValue({ scanned: false, spots: 1, snippets: [] });
    api.scan.mockRejectedValue(new AppError("cancelled", "已停止"));
    show("stopped");
    fireEvent.click(await screen.findByRole("button", { name: "抄出代码" }));
    await waitFor(() => expect(api.lecture).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    api.lecture.mockResolvedValue({ scanned: true, spots: 1, snippets: [] });
    show("none");
    expect(await screen.findByText("没认出代码")).toBeInTheDocument();
  });

  it("type it first, run it, then see how many lines differ from the teacher's", async () => {
    show("practice");
    fireEvent.click(await screen.findByRole("button", { name: /def f\(x\):/ }));
    const run = screen.getByRole("button", { name: "运行" });
    expect(run).toBeDisabled();
    type("def f(x):\n    return x - 1\nprint(f(1))");
    // 敲着的时候不提哪里不一样。
    expect(screen.queryByText(/和老师的/)).not.toBeInTheDocument();
    fireEvent.click(run);
    await waitFor(() => expect(api.run).toHaveBeenCalled());
    expect(api.run.mock.calls[0][0]).toMatchObject({ lang: "python", code: "def f(x):\n    return x - 1\nprint(f(1))" });
    act(() => finish({ kind: "done", result: { status: "ok", error: null, line: null, missing: null, prepared: [], ms: 12 } }));
    expect(screen.getByText("和老师的有 1 行不一样")).toBeInTheDocument();

    expect(screen.queryByLabelText("老师写的代码")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "看老师的" }));
    expect(screen.getByLabelText("老师写的代码")).toHaveValue(PY);
    type(PY);
    expect(screen.getByText("和老师的一样")).toBeInTheDocument();
  });

  it("the draft is kept, and goes into the notes with its time", async () => {
    const first = show("draft");
    fireEvent.click(await screen.findByRole("button", { name: /def f\(x\):/ }));
    type("def g():\n    pass\n");
    first.unmount();
    // 回来还是展开的那段，敲的还在。
    show("draft");
    expect(await screen.findByLabelText("你敲的代码")).toHaveValue("def g():\n    pass\n");

    const append = vi
      .spyOn(notesCoordinator, "appendBlocks")
      .mockResolvedValue({ contentJson: "{}", appended: true });
    fireEvent.click(screen.getByRole("button", { name: "存进笔记" }));
    expect(await screen.findByRole("button", { name: "已存进笔记" })).toBeInTheDocument();
    const [videoId, blocks] = append.mock.calls[0];
    expect(videoId).toBe("draft");
    expect(JSON.stringify(blocks[0])).toContain("60000");
    expect(blocks[1]).toEqual({
      type: "codeBlock",
      attrs: { language: "python" },
      content: [{ type: "text", text: "def g():\n    pass" }],
    });
  });

  it("a query can use the tables from the SQL shown earlier in the lecture", async () => {
    const piece = (id: string, startMs: number, lang: string, code: string) => ({
      id, startMs, endMs: startMs + 1000, lang, code, fromOcr: false,
    });
    api.lecture.mockResolvedValue({
      scanned: true,
      spots: 3,
      snippets: [
        piece("a", 1000, "sql", "CREATE TABLE t(a)"),
        piece("b", 2000, "python", "print(1)"),
        piece("c", 3000, "sql", "SELECT * FROM t"),
      ],
    });
    show("sql");
    fireEvent.click(await screen.findByRole("button", { name: /SELECT/ }));
    type("SELECT a FROM t");
    fireEvent.click(screen.getByRole("button", { name: "运行" }));
    await waitFor(() => expect(api.run).toHaveBeenCalled());
    expect(api.run.mock.calls[0][0]).toMatchObject({ code: "SELECT a FROM t", before: ["CREATE TABLE t(a)"] });
  });

  it("a language that can't run here can still be typed and compared", async () => {
    show("java");
    fireEvent.click(await screen.findByRole("button", { name: /int a = 1;/ }));
    expect(screen.queryByRole("button", { name: "运行" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "看老师的" }));
    expect(screen.getByText("来自识别出的文字，缩进可能不对")).toBeInTheDocument();
    // 还一个字没敲时，可以拿老师的那段接着改。
    fireEvent.click(screen.getByRole("button", { name: "从这里改" }));
    expect(screen.getByLabelText("你敲的代码")).toHaveValue("int a = 1;\nint b = 2;");
    expect(screen.queryByRole("button", { name: "从这里改" })).not.toBeInTheDocument();
  });

  it("the piece on screen is marked, and its time jumps there", async () => {
    usePlayer.setState({ videoId: "play", currentMs: 70_000 });
    const requestSeek = vi.spyOn(usePlayer.getState(), "requestSeek");
    usePlayer.setState({ requestSeek });
    show("play");
    const rows = await screen.findAllByRole("listitem");
    expect(rows[0]).toHaveAttribute("data-playing");
    act(() => usePlayer.setState({ currentMs: 100_000 }));
    expect(rows[0]).not.toHaveAttribute("data-playing");
    fireEvent.click(within(rows[1]).getByRole("button", { name: "跳到 03:20" }));
    expect(requestSeek).toHaveBeenCalledWith(200_000);
  });
});
