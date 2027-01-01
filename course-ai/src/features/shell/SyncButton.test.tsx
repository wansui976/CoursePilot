import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { startRemoteSyncListener } from "@/app/remoteSyncEvents";
import type { RemoteSyncRunState } from "@/lib/ipc";
import { SyncButton } from "./SyncButton";

const { mockIpc, handlers } = vi.hoisted(() => ({
  mockIpc: { remoteSync: { status: vi.fn(), now: vi.fn(), nudge: vi.fn(() => Promise.resolve()) } },
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("@/lib/playback", () => ({ hydratePlaybackProgress: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((event: string, handler: (event: { payload: unknown }) => void) => {
    handlers.set(event, handler);
    return Promise.resolve(() => {});
  }),
}));

// 监听全局只挂一次，所以整份测试共用一个 client。
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
startRemoteSyncListener(client);

const MINUTE = 60_000;
const idle: RemoteSyncRunState = { running: false, lastSuccessAt: null, lastError: null, lastReport: null };
let run = idle;

/** 后端报一次状态：之后再读也是这个样子。 */
function report(patch: Partial<RemoteSyncRunState>) {
  run = { ...run, ...patch };
  act(() => handlers.get("remote-sync:status")?.({ payload: run }));
}

function mount(variant: "sidebar" | "rail" | "screen" = "sidebar") {
  return render(
    <QueryClientProvider client={client}>
      <SyncButton variant={variant} />
    </QueryClientProvider>,
  );
}

describe("SyncButton", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    client.clear();
    run = idle;
    mockIpc.remoteSync.status.mockReset().mockImplementation(() => Promise.resolve({ enabled: true, state: run }));
    mockIpc.remoteSync.now.mockReset();
  });
  afterEach(() => onlineManager.setOnline(true));

  it("没开同步时不出现", async () => {
    mockIpc.remoteSync.status.mockResolvedValue({ enabled: false, state: idle });
    const { container } = mount();
    await waitFor(() => expect(mockIpc.remoteSync.status).toHaveBeenCalled());
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });

  it.each(["sidebar", "screen"] as const)("%s：写着上次同步的时间，点一下马上同步，完了换成刚刚", async (variant) => {
    run = { ...idle, lastSuccessAt: Date.now() - 4 * MINUTE };
    let finish = () => {};
    mockIpc.remoteSync.now.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    mount(variant);
    const button = await screen.findByRole("button", { name: "立即同步 · 上次同步：4 分钟前" });
    expect(button).toHaveTextContent("同步4 分钟前");

    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveTextContent("正在同步…"));
    // 正在同步时再点不重复发。
    fireEvent.click(button);
    expect(mockIpc.remoteSync.now).toHaveBeenCalledTimes(1);

    report({ running: true });
    report({ running: false, lastSuccessAt: Date.now() });
    await act(async () => finish());
    await waitFor(() => expect(button).toHaveTextContent("同步好了"));
    await waitFor(() => expect(button).toHaveTextContent("同步刚刚"), { timeout: 3000 });
  });

  it("后台自己在同步时也转起来，完了时间跟着变", async () => {
    run = { ...idle, lastSuccessAt: Date.now() - 90 * MINUTE };
    mount();
    const button = await screen.findByRole("button", { name: /1 小时前/ });
    report({ running: true });
    await waitFor(() => expect(button).toHaveAttribute("aria-busy", "true"));
    report({ running: false, lastSuccessAt: Date.now() });
    await waitFor(() => expect(button).toHaveTextContent("同步刚刚"));
  });

  it("还没同步过就照实说", async () => {
    mount();
    expect(await screen.findByRole("button", { name: "立即同步 · 还没同步过" })).toBeInTheDocument();
  });

  it("后台没同步成功只在按钮上写一句；自己点了还不行才摆出原因，能收起", async () => {
    run = { ...idle, lastSuccessAt: Date.now() - 3 * 24 * 60 * MINUTE, lastError: "同步连接失败：连不上服务器" };
    mockIpc.remoteSync.now.mockRejectedValue("同步连接失败：连不上服务器");
    mount();
    const button = await screen.findByRole("button", { name: "同步没成功，点一下再试 · 上次同步：3 天前" });
    expect(button).toHaveTextContent("上次成功 3 天前");
    expect(button.title).toContain("连不上");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.click(button);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("点的那次没成功，之后后台同步成功了，原因自己收起来", async () => {
    mockIpc.remoteSync.now.mockRejectedValue("同步连接失败：连不上服务器");
    mount("rail");
    fireEvent.click(await screen.findByRole("button", { name: /立即同步/ }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    report({ running: false, lastSuccessAt: Date.now() + 1, lastError: null });
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("断网时也照样去试，不一直转", async () => {
    onlineManager.setOnline(false);
    mockIpc.remoteSync.now.mockRejectedValue("同步连接失败：连不上服务器");
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /立即同步/ }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });
});
