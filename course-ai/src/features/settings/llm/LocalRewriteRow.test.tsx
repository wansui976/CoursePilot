import "@/i18n";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { LocalRewriteOffer, LocalRewriteProgress, LocalRewriteReport } from "@/lib/ipc";
import { readTaskMeta } from "@/lib/backgroundTasks";
import { qk } from "@/lib/queryKeys";
import { LocalRewriteRow } from "./LocalRewriteRow";

const { api, progress } = vi.hoisted(() => ({
  api: { offer: vi.fn(), run: vi.fn(), cancel: vi.fn(), dismiss: vi.fn(), onProgress: vi.fn() },
  progress: { emit: (_: unknown) => undefined as void },
}));
vi.mock("@/lib/ipc", () => ({ ipc: { localRewrite: api } }));

const offer: LocalRewriteOffer = {
  profileName: "DeepSeek",
  videos: 12,
  courses: [
    { id: "math", name: "高等数学", videos: 8 },
    { id: "physics", name: "大学物理", videos: 4 },
  ],
};

let client: QueryClient;
const row = () => (
  <QueryClientProvider client={client}>
    <LocalRewriteRow />
  </QueryClientProvider>
);
/** Query 缓存的通知排在下一拍，等它落到界面上。 */
const emit = (next: LocalRewriteProgress) =>
  act(async () => {
    progress.emit(next);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

/** 一次由测试决定什么时候结束的重写。 */
function pendingRun() {
  let finish!: (report: LocalRewriteReport) => void;
  let fail!: (error: unknown) => void;
  api.run.mockReturnValue(
    new Promise<LocalRewriteReport>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    }),
  );
  return { finish: (r: LocalRewriteReport) => act(async () => finish(r)), fail: (e: unknown) => act(async () => fail(e)) };
}

describe("LocalRewriteRow", () => {
  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    api.offer.mockReset().mockResolvedValue(offer);
    api.run.mockReset();
    api.cancel.mockReset().mockResolvedValue(undefined);
    api.dismiss.mockReset().mockResolvedValue(undefined);
    api.onProgress.mockReset().mockImplementation(async (listener: (next: unknown) => void) => {
      progress.emit = listener;
      return () => undefined;
    });
  });
  afterEach(() => cleanup());

  it("stays out of the way when there is nothing to rewrite", async () => {
    api.offer.mockResolvedValue(null);
    const { container } = render(row());
    await waitFor(() => expect(api.offer).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("rewrites everything, shows progress and says how it went", async () => {
    const run = pendingRun();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    render(row());
    expect(await screen.findByText("有 12 讲是本机小模型整理的，用「DeepSeek」重写一遍？")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重写" }));
    expect(await screen.findByText("正在重写…")).toBeInTheDocument();
    expect(api.run).toHaveBeenCalledWith(null);
    // 后台任务的入口认得它。
    expect(readTaskMeta(client.getMutationCache().getAll()[0].options.meta)?.kind).toBe("local-rewrite");

    await emit({ done: 0, total: 12, videoId: null });
    expect(screen.getByText("正在重写 0 / 12 讲")).toBeInTheDocument();
    await emit({ done: 1, total: 12, videoId: "v1" });
    expect(screen.getByText("正在重写 1 / 12 讲")).toBeInTheDocument();
    for (const kind of ["chapters", "summary", "mindmap"] as const) {
      expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.artifact(kind, "v1") });
    }

    api.offer.mockResolvedValue(null);
    await run.finish({ rewritten: 12, failed: 0, error: null });
    expect(await screen.findByText("重写好了 12 讲")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重写" })).toBeNull();
  });

  it("can rewrite just one course", async () => {
    pendingRun();
    render(row());
    const scope = await screen.findByLabelText("重写哪门课");
    expect(screen.getByRole("option", { name: "高等数学（8 讲）" })).toBeInTheDocument();
    fireEvent.change(scope, { target: { value: "physics" } });
    fireEvent.click(screen.getByRole("button", { name: "重写" }));
    await waitFor(() => expect(api.run).toHaveBeenCalledWith("physics"));
  });

  it("has no course picker when they are all in one course", async () => {
    api.offer.mockResolvedValue({ ...offer, courses: [offer.courses[0]] });
    render(row());
    await screen.findByRole("button", { name: "重写" });
    expect(screen.queryByLabelText("重写哪门课")).toBeNull();
  });

  it("asks once: 不用 makes it go away", async () => {
    render(row());
    fireEvent.click(await screen.findByRole("button", { name: "不用" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "重写" })).toBeNull());
    expect(api.dismiss).toHaveBeenCalledOnce();
    expect(api.run).not.toHaveBeenCalled();
  });

  it("keeps the offer for what is left and says why", async () => {
    const run = pendingRun();
    render(row());
    fireEvent.click(await screen.findByRole("button", { name: "重写" }));
    await screen.findByText("正在重写…");
    api.offer.mockResolvedValue({ ...offer, videos: 2, courses: [{ ...offer.courses[0], videos: 2 }] });
    await run.finish({ rewritten: 10, failed: 2, error: "请求超时" });
    expect(await screen.findByText(/有 2 讲是本机小模型整理的/)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("2 讲没写成：");
  });

  it("shows why nothing was rewritten", async () => {
    const run = pendingRun();
    render(row());
    fireEvent.click(await screen.findByRole("button", { name: "重写" }));
    await screen.findByText("正在重写…");
    await run.fail(new Error("本月 AI 花费已到预算"));
    expect(await screen.findByRole("alert")).toHaveTextContent("本月 AI 花费已到预算");
    expect(screen.getByRole("button", { name: "重写" })).toBeInTheDocument();
  });

  it("picks the running rewrite back up after leaving settings, and can stop it", async () => {
    const run = pendingRun();
    const first = render(row());
    fireEvent.click(await screen.findByRole("button", { name: "重写" }));
    await screen.findByText("正在重写…");
    await emit({ done: 3, total: 12, videoId: "v3" });
    first.unmount();
    await emit({ done: 4, total: 12, videoId: "v4" });

    const second = render(row());
    expect(screen.getByText("正在重写 4 / 12 讲")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(api.cancel).toHaveBeenCalledOnce();
    api.offer.mockResolvedValue(null);
    await run.finish({ rewritten: 4, failed: 0, error: null });
    expect(await screen.findByText("重写好了 4 讲")).toBeInTheDocument();

    // 看过结果再离开：回来不再说一遍。
    second.unmount();
    const third = render(row());
    await waitFor(() => expect(third.container).toBeEmptyDOMElement());
  });
});
