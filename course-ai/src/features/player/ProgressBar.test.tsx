import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ProgressBar } from "./ProgressBar";
import i18n from "@/i18n";
import { usePlayer } from "@/stores/player";
import { useLookPrefs } from "@/stores/lookPrefs";
import { notesCoordinator } from "@/lib/notesCoordinator";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    ai: { getChapters: vi.fn(), getNotes: vi.fn(), saveNotes: vi.fn() },
    clips: { list: vi.fn() },
    slideInk: { marks: vi.fn() },
  },
}));

vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

function renderProgressBar(props: Partial<Parameters<typeof ProgressBar>[0]> = {}) {
  const base = {
    videoId: "video-1",
    skipRanges: [],
    onSeek: vi.fn(),
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ProgressBar {...base} {...props} />
    </QueryClientProvider>,
  );
}

describe("ProgressBar", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    usePlayer.setState({ currentMs: 0, durationMs: 60_000 });
    mockIpc.ai.getChapters.mockReset().mockResolvedValue([]);
    mockIpc.ai.getNotes.mockReset().mockResolvedValue(null);
    mockIpc.clips.list.mockReset().mockResolvedValue([]);
    mockIpc.slideInk.marks.mockReset().mockResolvedValue([]);
    mockIpc.ai.saveNotes.mockReset().mockResolvedValue(undefined);
    useLookPrefs.setState({ progressStyle: "ruler" });
  });

  it("课件上写过字的时刻也划一道铅笔记号，和笔记同一刻的只划一道", async () => {
    usePlayer.setState({ currentMs: 0, durationMs: 10 * 60_000 });
    mockIpc.ai.getNotes.mockResolvedValue("[02:00]");
    mockIpc.slideInk.marks.mockResolvedValue([120_000, 300_000]);
    const { container } = renderProgressBar();
    await waitFor(() => expect(container.querySelectorAll(".ca-ruler-pencil")).toHaveLength(2));
  });

  it("笔记存好后重读时间点，铅笔记号跟着更新", async () => {
    usePlayer.setState({ currentMs: 0, durationMs: 10 * 60_000 });
    mockIpc.ai.getNotes.mockResolvedValue("[02:00]");
    const { container } = renderProgressBar();
    await waitFor(() => expect(container.querySelectorAll(".ca-ruler-pencil")).toHaveLength(1));
    const doc = JSON.stringify({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "timestamp", attrs: { ms: 120_000 } }] },
        { type: "paragraph", content: [{ type: "timestamp", attrs: { ms: 300_000 } }] },
      ],
    });
    mockIpc.ai.getNotes.mockResolvedValue(doc);
    notesCoordinator.scheduleSave("video-1", doc, 0);
    await waitFor(() => expect(container.querySelectorAll(".ca-ruler-pencil")).toHaveLength(2));
  });

  it("直尺：分钟刻度、笔记处铅笔记号、摘录涂黄；换成素色就都不画", async () => {
    usePlayer.setState({ currentMs: 0, durationMs: 10 * 60_000 });
    mockIpc.ai.getNotes.mockResolvedValue("要点 [02:00]\n再看 [05:30]");
    mockIpc.clips.list.mockResolvedValue([
      { id: 1, video_id: "video-1", start_ms: 60_000, end_ms: 120_000, note: "", created_at: 0 },
    ]);
    const { container, unmount } = renderProgressBar();
    expect(container.querySelectorAll(".ca-ruler-tick")).toHaveLength(9);
    await waitFor(() => expect(container.querySelectorAll(".ca-ruler-pencil")).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId("progress-clip")).toHaveStyle({ left: "10%", width: "10%" }));
    unmount();

    useLookPrefs.setState({ progressStyle: "plain" });
    const plain = renderProgressBar();
    expect(plain.container.querySelector("[data-testid='progress-ruler']")).toBeNull();
    expect(mockIpc.clips.list).toHaveBeenCalledTimes(1);
  });

  it("exposes a keyboard-accessible seek slider", () => {
    const onSeek = vi.fn();
    usePlayer.setState({ currentMs: 30_000, durationMs: 60_000 });
    renderProgressBar({ onSeek });
    const slider = screen.getByRole("slider", { name: "播放进度" });
    expect(slider).toHaveAttribute("max", "60000");
    expect(slider).toHaveAttribute("step", "1");
    expect(slider).toHaveAttribute("aria-valuetext", "00:30 / 01:00");
    expect(slider).toHaveValue("30000");
  });

  it("keeps millisecond precision when seeking via the native range input", () => {
    const onSeek = vi.fn();
    usePlayer.setState({ currentMs: 30_000, durationMs: 60_000 });
    renderProgressBar({ onSeek });

    fireEvent.change(screen.getByRole("slider", { name: "播放进度" }), {
      target: { value: "45123" },
    });
    expect(onSeek).toHaveBeenCalledWith(45_123);
  });

  it("seeks in useful increments without moving focus away from the slider", () => {
    const onSeek = vi.fn();
    usePlayer.setState({ currentMs: 30_000, durationMs: 60_000 });
    renderProgressBar({ onSeek });
    const slider = screen.getByRole("slider", { name: "播放进度" });
    slider.focus();

    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    fireEvent.keyDown(slider, { key: "ArrowDown" });
    fireEvent.keyDown(slider, { key: "ArrowUp" });
    fireEvent.keyDown(slider, { key: "PageDown" });
    fireEvent.keyDown(slider, { key: "PageUp" });
    fireEvent.keyDown(slider, { key: "Home" });
    fireEvent.keyDown(slider, { key: "End" });

    expect(onSeek.mock.calls.map(([ms]) => ms)).toEqual([
      25_000,
      35_000,
      25_000,
      35_000,
      20_000,
      40_000,
      0,
      60_000,
    ]);
    expect(slider).toHaveFocus();
  });

  it("clamps keyboard seeks to the media bounds", () => {
    const onSeek = vi.fn();
    usePlayer.setState({ currentMs: 1_000, durationMs: 60_000 });
    renderProgressBar({ onSeek });
    const slider = screen.getByRole("slider", { name: "播放进度" });

    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    act(() => usePlayer.setState({ currentMs: 59_000 }));
    fireEvent.keyDown(slider, { key: "ArrowRight" });

    expect(onSeek).toHaveBeenNthCalledWith(1, 0);
    expect(onSeek).toHaveBeenNthCalledWith(2, 60_000);
  });

  it("splits the track at chapter boundaries from the shared chapters query", async () => {
    mockIpc.ai.getChapters.mockResolvedValue([
      { id: 1, video_id: "v1", title: "开场", summary: null, start_ms: 0, end_ms: 10_000, order_index: 0 },
      { id: 2, video_id: "v1", title: "主体", summary: null, start_ms: 10_000, end_ms: 60_000, order_index: 1 },
    ]);
    const { container } = renderProgressBar();
    // 轨道在章节分界处断开（YouTube 式）；片头 0 处不算分界。等章节查询解析。
    await waitFor(() => {
      expect(container.querySelector("[data-chapter-gaps]")).toHaveAttribute(
        "data-chapter-gaps",
        "1",
      );
    });
  });

  it("draws a danmaku heat curve with clickable peaks when danmaku is passed", () => {
    const onSeek = vi.fn();
    usePlayer.setState({ currentMs: 0, durationMs: 600_000 });
    const danmaku = [
      ...Array.from({ length: 40 }, (_, i) => i * 15_000),
      ...Array.from({ length: 100 }, (_, i) => 300_000 + i),
    ].map((start_ms) => ({
      mode: "scroll" as const,
      start_ms,
      text: "前方高能",
      color: null,
      font_size: null,
    }));
    renderProgressBar({ onSeek, danmaku });

    expect(screen.getByTestId("danmaku-heat")).toBeInTheDocument();
    const peak = screen.getByRole("button", { name: /^弹幕高峰 05:0/ });
    fireEvent.click(peak);
    expect(onSeek).toHaveBeenCalledTimes(1);
    expect(onSeek.mock.calls[0][0]).toBeGreaterThanOrEqual(300_000);
    expect(onSeek.mock.calls[0][0]).toBeLessThan(305_000);
  });

  it("skips the heat curve when there are too few danmaku", () => {
    renderProgressBar({
      danmaku: [{ mode: "scroll", start_ms: 1000, text: "hi", color: null, font_size: null }],
    });
    expect(screen.queryByTestId("danmaku-heat")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /弹幕高峰/ })).not.toBeInTheDocument();
  });

  it("手指点轨道就跳到那里，拖着走就跟着走(iOS 原生滑块只认按在圆点上)", () => {
    const onSeek = vi.fn();
    const { container } = renderProgressBar({ onSeek });
    const hit = container.querySelector(".group\\/progress") as HTMLElement;
    hit.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 600, height: 16, right: 600, bottom: 16, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    fireEvent.pointerDown(hit, { pointerType: "touch", pointerId: 7, clientX: 300 });
    expect(onSeek).toHaveBeenLastCalledWith(30_000);
    fireEvent.pointerMove(hit, { pointerType: "touch", pointerId: 7, clientX: 450 });
    expect(onSeek).toHaveBeenLastCalledWith(45_000);
    fireEvent.pointerUp(hit, { pointerType: "touch", pointerId: 7, clientX: 450 });
    onSeek.mockClear();
    fireEvent.pointerMove(hit, { pointerType: "touch", pointerId: 7, clientX: 100 });
    expect(onSeek).not.toHaveBeenCalled();
  });

  it("鼠标按下不走触屏换算，仍交给原生滑块", () => {
    const onSeek = vi.fn();
    const { container } = renderProgressBar({ onSeek });
    const hit = container.querySelector(".group\\/progress") as HTMLElement;
    hit.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 600, height: 16, right: 600, bottom: 16, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    fireEvent.pointerDown(hit, { pointerType: "mouse", pointerId: 1, clientX: 300 });
    expect(onSeek).not.toHaveBeenCalled();
  });

  it("always shows the time under the pointer, with the chapter title when there is one", async () => {
    mockIpc.ai.getChapters.mockResolvedValue([
      { id: 1, video_id: "v1", title: "开场", summary: null, start_ms: 0, end_ms: 30_000, order_index: 0 },
      { id: 2, video_id: "v1", title: "主体", summary: null, start_ms: 30_000, end_ms: 60_000, order_index: 1 },
    ]);
    const { container } = renderProgressBar();
    await waitFor(() =>
      expect(container.querySelector("[data-chapter-gaps]")).toHaveAttribute("data-chapter-gaps", "1"),
    );
    const hit = container.querySelector(".group\\/progress") as HTMLElement;
    hit.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 600, height: 16, right: 600, bottom: 16, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    fireEvent.pointerMove(hit, { clientX: 450 });

    expect(screen.getByText("主体")).toBeInTheDocument();
    expect(screen.getByText("00:45")).toBeInTheDocument();
    fireEvent.pointerLeave(hit);
    expect(screen.queryByText("00:45")).not.toBeInTheDocument();
  });
});
