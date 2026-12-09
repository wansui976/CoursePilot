import i18n from "@/i18n";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RefObject } from "react";
import { usePlaybackTools } from "@/stores/playbackTools";
import { usePlayerTools } from "./usePlayerTools";

function fakeVideo(currentTime = 0) {
  return {
    currentTime,
    duration: 120,
    paused: true,
    play: vi.fn(function (this: { paused: boolean }) {
      this.paused = false;
      return Promise.resolve();
    }),
    pause: vi.fn(function (this: { paused: boolean }) {
      this.paused = true;
    }),
  } as unknown as HTMLVideoElement;
}

const segments = [
  { id: 1, video_id: "v", segment_idx: 0, start_ms: 0, end_ms: 4000, text: "a" },
  { id: 2, video_id: "v", segment_idx: 1, start_ms: 4000, end_ms: 9000, text: "b" },
];
const chapters = [
  { id: 1, video_id: "v", title: "一", summary: null, start_ms: 0, end_ms: 60_000, order_index: 0 },
  { id: 2, video_id: "v", title: "二", summary: null, start_ms: 60_000, end_ms: 120_000, order_index: 1 },
];

function setup(video: HTMLVideoElement) {
  const ref = { current: video } as RefObject<HTMLVideoElement | null>;
  return renderHook(() => usePlayerTools(ref, "v", segments, chapters));
}

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
  usePlaybackTools.setState({ loop: null, sleep: null, kick: 0, sentencePause: false });
});

describe("usePlayerTools", () => {
  it("loops back to A after crossing B", () => {
    const video = fakeVideo(10);
    const { result } = setup(video);
    act(() => result.current.applyLoop("step"));
    video.currentTime = 15;
    act(() => result.current.applyLoop("step"));
    expect(result.current.loop).toEqual({ videoId: "v", startMs: 10_000, endMs: 15_000 });
    // 定好终点时人在终点：直接回到起点开播。
    expect(video.currentTime).toBe(10);
    expect(video.play).toHaveBeenCalled();
    video.currentTime = 15.2;
    expect(result.current.handleTimeUpdate(video)).toBe(true);
    expect(video.currentTime).toBe(10);
    expect(result.current.notice).toBe("复读 00:10 – 00:15");
  });

  it("loops the current sentence", () => {
    const video = fakeVideo(5);
    const { result } = setup(video);
    act(() => result.current.applyLoop("sentence"));
    expect(result.current.loop).toMatchObject({ startMs: 4000, endMs: 9000 });
    expect(video.currentTime).toBe(4);
  });

  it("pauses at the end of the chapter", () => {
    const video = fakeVideo(30);
    const { result } = setup(video);
    act(() => result.current.applySleep("chapter"));
    expect(result.current.sleep).toEqual({ kind: "chapter", videoId: "v", endMs: 60_000 });
    video.currentTime = 59.9;
    act(() => {
      result.current.handleTimeUpdate(video);
    });
    expect(video.pause).toHaveBeenCalled();
    expect(usePlaybackTools.getState().sleep).toBeNull();
    expect(result.current.notice).toBe("定时已到，已暂停");
  });

  it("pauses right after each sentence ends, then plays on into the next one", () => {
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const caf = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const step = () => act(() => frames.shift()?.(0));
    try {
      const video = fakeVideo(3.5);
      (video as { paused: boolean }).paused = false;
      Object.assign(video, { seeking: false });
      const { result } = setup(video);
      act(() => result.current.toggleSentencePause());
      expect(result.current.sentencePause).toBe(true);
      expect(result.current.notice).toBe("逐句暂停：每句说完停一下");
      step();
      video.currentTime = 3.9;
      step();
      expect(video.pause).not.toHaveBeenCalled();
      video.currentTime = 4.02;
      step();
      expect(video.pause).toHaveBeenCalledTimes(1);
      // 接着播：同一个结尾不再停，播到下一句的结尾才停。
      (video as { paused: boolean }).paused = false;
      video.currentTime = 6;
      step();
      video.currentTime = 6.5;
      step();
      expect(video.pause).toHaveBeenCalledTimes(1);
      // 拖过去的不算：一步跨过结尾太远是在跳转。
      video.currentTime = 30;
      step();
      expect(video.pause).toHaveBeenCalledTimes(1);
      act(() => result.current.toggleSentencePause());
      expect(result.current.notice).toBe("已关闭逐句暂停");
    } finally {
      raf.mockRestore();
      caf.mockRestore();
    }
  });

  it("starts a loop requested from elsewhere", () => {
    const video = fakeVideo(100);
    setup(video);
    act(() => usePlaybackTools.getState().startLoop({ videoId: "v", startMs: 2000, endMs: 8000 }));
    expect(video.currentTime).toBe(2);
    expect(video.play).toHaveBeenCalled();
  });
});
