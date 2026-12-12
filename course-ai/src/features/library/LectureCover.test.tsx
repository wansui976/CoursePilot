import "@testing-library/jest-dom/vitest";
import { act, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/lib/queryKeys";
import { LectureCover } from "./LectureCover";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    videos: { cover: vi.fn() },
    courses: { covers: vi.fn().mockResolvedValue([]) },
  },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

function renderCover(client = new QueryClient()) {
  const view = render(
    <QueryClientProvider client={client}>
      <LectureCover videoId="v1" title="第 3 讲 特征值" course={{ name: "线性代数", color: null }} className="aspect-video">
        <span data-testid="overlay" />
      </LectureCover>
    </QueryClientProvider>,
  );
  return { ...view, client };
}

describe("LectureCover", () => {
  beforeEach(() => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:cover-1"), revokeObjectURL: vi.fn() }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    mockIpc.videos.cover.mockReset();
  });

  it("首帧还在路上时只是一块素黑板，不先画板书；到了换成首帧，叠在上面的东西一直在", async () => {
    let resolve!: (bytes: Uint8Array) => void;
    mockIpc.videos.cover.mockReturnValue(new Promise((done) => (resolve = done)));
    const { container, getByTestId } = renderCover();
    expect(container.querySelector(".ca-video-cover")).toBeInTheDocument();
    expect(container.querySelector(".ca-board-cover")).toBeNull();
    expect(getByTestId("overlay")).toBeInTheDocument();
    await act(async () => resolve(new Uint8Array([1, 2, 3])));
    await waitFor(() => expect(container.querySelector("img")).toHaveAttribute("src", "blob:cover-1"));
    expect(container.querySelector(".ca-board-cover")).toBeNull();
    expect(getByTestId("overlay")).toBeInTheDocument();
  });

  it("取不到首帧就退回带讲次的黑板", async () => {
    mockIpc.videos.cover.mockResolvedValue([]);
    const { container } = renderCover();
    await waitFor(() => expect(container.querySelector(".ca-board-cover")).toBeInTheDocument());
    expect(container.querySelector(".ca-board-cover .no")).toHaveTextContent("03");
    expect(container.querySelector("img")).toBeNull();
  });

  it("等了一会儿还没来（排队截帧）就先画黑板，来了再换", async () => {
    vi.useFakeTimers();
    let resolve!: (bytes: Uint8Array) => void;
    mockIpc.videos.cover.mockReturnValue(new Promise((done) => (resolve = done)));
    const { container } = renderCover();
    expect(container.querySelector(".ca-board-cover")).toBeNull();
    await act(async () => vi.advanceTimersByTime(1000));
    expect(container.querySelector(".ca-board-cover")).toBeInTheDocument();
    await act(async () => {
      resolve(new Uint8Array([1]));
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(container.querySelector("img")).toHaveAttribute("src", "blob:cover-1");
    expect(container.querySelector(".ca-board-cover")).toBeNull();
  });

  it("缓存里已经有的首帧第一次渲染就用上", () => {
    const client = new QueryClient();
    client.setQueryData(qk.videoCover("v1"), "blob:cached");
    const { container } = renderCover(client);
    expect(container.querySelector("img")).toHaveAttribute("src", "blob:cached");
    expect(mockIpc.videos.cover).not.toHaveBeenCalled();
  });

  it("缓存里的首帧被回收时撤销 object URL", async () => {
    mockIpc.videos.cover.mockResolvedValue(new Uint8Array([1]));
    const { container, client, unmount } = renderCover();
    await waitFor(() => expect(container.querySelector("img")).toBeInTheDocument());
    unmount();
    client.removeQueries({ queryKey: qk.videoCover("v1") });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:cover-1");
  });
});
