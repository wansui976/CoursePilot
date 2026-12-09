import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { SourceClip } from "./SourceClip";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: { videos: { mediaUrl: vi.fn() }, transcripts: { list: vi.fn() } },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

function renderClip(sourceMs = 65_000) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SourceClip videoId="v1" sourceMs={sourceMs} />
    </QueryClientProvider>,
  );
}

describe("复习卡的原片", () => {
  const frames: FrameRequestCallback[] = [];
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    frames.length = 0;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event("pause"));
    });
    mockIpc.transcripts.list.mockResolvedValue([
      { id: 1, video_id: "v1", segment_idx: 0, start_ms: 60_000, end_ms: 63_000, text: "上一句" },
      { id: 2, video_id: "v1", segment_idx: 1, start_ms: 63_000, end_ms: 68_500, text: "出处这句" },
    ]);
  });
  afterEach(() => vi.restoreAllMocks());

  it("画面停在出处那句的开头，点一下只放这一句", async () => {
    mockIpc.videos.mediaUrl.mockResolvedValue("http://127.0.0.1:9/v1");
    const { container } = renderClip();
    expect(await screen.findByText("01:03 – 01:08")).toBeInTheDocument();
    const video = container.querySelector("video")!;
    expect(video.getAttribute("src")).toBe("http://127.0.0.1:9/v1#t=63.00");

    fireEvent.click(screen.getByRole("button", { name: "听原句" }));
    expect(video.currentTime).toBe(63);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "停止" })).toBeInTheDocument();

    video.currentTime = 66;
    act(() => frames.shift()?.(0));
    expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
    video.currentTime = 68.6;
    act(() => frames.shift()?.(0));
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    // 放完回到句首，下次从头放。
    expect(video.currentTime).toBe(63);
    expect(screen.getByRole("button", { name: "听原句" })).toBeInTheDocument();
  });

  it("本机没有这个视频就整块不显示", async () => {
    mockIpc.videos.mediaUrl.mockRejectedValue(new Error("文件不在本机"));
    const { container } = renderClip();
    await act(async () => {
      await Promise.resolve();
    });
    expect(container).toBeEmptyDOMElement();
  });
});
