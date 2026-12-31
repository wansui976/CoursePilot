import "@testing-library/jest-dom/vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { useBackgroundTasks, useTaskCompletion } from "@/lib/backgroundTasks";
import type { OfflineCopy } from "@/lib/ipc";
import { useOfflineProgress } from "@/lib/offlineLecture";
import { createQueryClient } from "@/lib/queryClient";
import type { Video } from "@/lib/types";
import { OnlineLectureBar } from "./OnlineLectureBar";

const { mobile, networkInfo, offline, confirm, progress } = vi.hoisted(() => ({
  mobile: { on: true },
  networkInfo: vi.fn(),
  offline: { save: vi.fn(), stop: vi.fn(), list: vi.fn(), remove: vi.fn() },
  confirm: vi.fn(),
  progress: { send: (_: unknown) => {} },
}));
vi.mock("@/lib/platform", async (original) => ({
  ...(await original<typeof import("@/lib/platform")>()),
  isMobile: () => mobile.on,
}));
vi.mock("@/lib/ipc", async (original) => {
  const { ipc } = await original<typeof import("@/lib/ipc")>();
  return {
    ipc: { ...ipc, app: { ...ipc.app, networkInfo }, onlineStudy: { ...ipc.onlineStudy, offline } },
  };
});
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_: string, handler: (event: { payload: unknown }) => void) => {
    progress.send = (payload) => handler({ payload });
    return () => {};
  },
}));

const MB = 1024 * 1024;
const lecture = (id: string) =>
  ({
    id,
    course_id: "c1",
    title: "三视图",
    file_path: "",
    source_type: "bilibili",
    source_uri: "https://www.bilibili.com/video/BV1xx411c7mD",
  }) as unknown as Video;

const button = (name: string) => screen.queryByRole("button", { name });
const notices = vi.fn();
function Pill() {
  useTaskCompletion(notices);
  return <p>{useBackgroundTasks().map((task) => `${task.kind}:${task.videoId}`)}</p>;
}

describe("存到本机", () => {
  let copies: OfflineCopy[] = [];
  /** 后端那一次「存」什么时候、怎么结束。 */
  let finish = { ok: (_: boolean) => {}, fail: (_: unknown) => {} };
  const show = (...ids: string[]) =>
    render(
      <QueryClientProvider client={createQueryClient()}>
        {ids.map((id) => (
          <section key={id} aria-label={id}>
            <OnlineLectureBar video={lecture(id)} />
          </section>
        ))}
        <Pill />
      </QueryClientProvider>,
    );

  beforeEach(async () => {
    vi.stubGlobal("MediaSource", class {});
    await i18n.changeLanguage("zh-CN");
    localStorage.clear();
    mobile.on = true;
    copies = [];
    notices.mockClear();
    confirm.mockReset();
    networkInfo.mockReset().mockResolvedValue({ metered: false });
    offline.list.mockReset().mockImplementation(async () => copies);
    offline.stop.mockReset().mockResolvedValue(undefined);
    offline.remove.mockReset().mockResolvedValue(undefined);
    offline.save
      .mockReset()
      .mockImplementation(() => new Promise((ok, fail) => (finish = { ok, fail })));
    useOfflineProgress.setState({ byId: {} });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("电脑上没有（那里有「下载视频」），放不了应用播放器的手机上也没有", () => {
    mobile.on = false;
    const { unmount } = show("v1");
    expect(button("存到本机")).toBeNull();
    expect(offline.list).not.toHaveBeenCalled();
    unmount();
    mobile.on = true;
    vi.unstubAllGlobals();
    show("v1");
    expect(button("存到本机")).toBeNull();
  });

  it("点了就存，写存了多少；离开也接着存，存好了能从本机删掉", async () => {
    localStorage.setItem("course-ai-online-quality", "64");
    show("v1");
    fireEvent.click(await screen.findByRole("button", { name: "存到本机" }));
    await waitFor(() => expect(offline.save).toHaveBeenCalledWith("v1", 64));
    expect(await screen.findByRole("status")).toHaveTextContent("准备中");
    expect(screen.getByText("offline-save:v1")).toBeInTheDocument();
    act(() => progress.send({ videoId: "v1", done: 35 * MB, total: 210 * MB }));
    expect(screen.getByText("已存 35 MB / 210 MB")).toBeInTheDocument();

    copies = [{ videoId: "v1", bytes: 210 * MB, complete: true }];
    await act(async () => finish.ok(true));
    const saved = await screen.findByRole("button", { name: "已存到本机" });
    expect(notices).toHaveBeenCalledTimes(1);
    // 迟到的进度不算数。
    act(() => progress.send({ videoId: "v1", done: MB, total: 210 * MB }));
    expect(useOfflineProgress.getState().byId).toEqual({});

    confirm.mockResolvedValueOnce(false);
    fireEvent.click(saved);
    await waitFor(() => expect(confirm.mock.calls[0][0]).toContain("210 MB"));
    expect(offline.remove).not.toHaveBeenCalled();
    confirm.mockResolvedValueOnce(true);
    copies = [];
    fireEvent.click(saved);
    expect(await screen.findByRole("button", { name: "存到本机" })).toBeInTheDocument();
    expect(offline.remove).toHaveBeenCalledWith("v1");
  });

  it("用着流量时先问一句，说等 Wi-Fi 就不存；查不出网络类型不拦", async () => {
    networkInfo.mockResolvedValue({ metered: true });
    show("v1");
    const start = await screen.findByRole("button", { name: "存到本机" });
    confirm.mockResolvedValueOnce(false);
    fireEvent.click(start);
    await waitFor(() => expect(confirm.mock.calls[0]?.[0]).toContain("移动数据"));
    await act(async () => {});
    expect(offline.save).not.toHaveBeenCalled();
    expect(start).toBeInTheDocument();

    confirm.mockResolvedValueOnce(true);
    fireEvent.click(start);
    await waitFor(() => expect(offline.save).toHaveBeenCalledTimes(1));
    await act(async () => finish.ok(false));

    networkInfo.mockRejectedValue("没有这个命令");
    fireEvent.click(await screen.findByRole("button", { name: "存到本机" }));
    await waitFor(() => expect(offline.save).toHaveBeenCalledTimes(2));
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("停了就回到没存的样子，不说「完成」", async () => {
    show("v1");
    fireEvent.click(await screen.findByRole("button", { name: "存到本机" }));
    fireEvent.click(await screen.findByRole("button", { name: "停止" }));
    expect(offline.stop).toHaveBeenCalledWith("v1");
    await act(async () => finish.ok(false));
    expect(await screen.findByRole("button", { name: "存到本机" })).toBeInTheDocument();
    expect(notices).not.toHaveBeenCalled();
  });

  it("断在半路说原因，留着那一截接着存", async () => {
    show("v1");
    fireEvent.click(await screen.findByRole("button", { name: "存到本机" }));
    await waitFor(() => expect(offline.save).toHaveBeenCalledTimes(1));
    copies = [{ videoId: "v1", bytes: 35 * MB, complete: false }];
    await act(async () => finish.fail("取视频没成功（连接超时）"));
    expect(await screen.findByText(/连接超时|网络/)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "接着存" }));
    await waitFor(() => expect(offline.save).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/连接超时|网络/)).toBeNull();
  });

  it("前面有别的一讲在存就写「排队中」", async () => {
    show("v1", "v2");
    const [first, second] = await screen.findAllByRole("button", { name: "存到本机" });
    fireEvent.click(first);
    fireEvent.click(second);
    await waitFor(() => expect(offline.save).toHaveBeenCalledTimes(2));
    act(() => progress.send({ videoId: "v1", done: MB, total: 2 * MB }));
    expect(screen.getByText("排队中")).toBeInTheDocument();
  });
});
