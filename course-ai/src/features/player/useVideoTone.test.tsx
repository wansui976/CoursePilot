import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VIDEO_DARK_FILTER } from "@/lib/videoTone";
import { useLookPrefs } from "@/stores/lookPrefs";
import { useTheme } from "@/stores/theme";
import { mediaCrossOrigin, stageFilter, useVideoTone } from "./useVideoTone";

const LOCAL = "http://127.0.0.1:48123/m/v1?v=1";

/** 一个「有画面」的 video：jsdom 里 readyState / videoWidth 恒为 0，手动补上。 */
function videoWithFrame(): HTMLVideoElement {
  const video = document.createElement("video");
  Object.defineProperty(video, "readyState", { configurable: true, value: 4 });
  Object.defineProperty(video, "videoWidth", { configurable: true, value: 1920 });
  Object.defineProperty(video, "videoHeight", { configurable: true, value: 1080 });
  return video;
}

/** 让 canvas 取样读到的是 `pixel()` 给的那种颜色铺满整帧。 */
function stubCanvas(pixel: () => [number, number, number]) {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () =>
      ({
        drawImage,
        getImageData: (_x: number, _y: number, w: number, h: number) => {
          const [r, g, b] = pixel();
          const data = new Uint8ClampedArray(w * h * 4);
          for (let i = 0; i < data.length; i += 4) data.set([r, g, b, 255], i);
          return { data };
        },
      }) as unknown as CanvasRenderingContext2D,
  );
  return drawImage;
}

beforeEach(() => {
  useTheme.setState({ effective: "dark" });
  useLookPrefs.setState({ videoTone: "original" });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("stageFilter", () => {
  it("没有滤镜也没调暗时不写 filter", () => {
    expect(stageFilter(undefined)).toBeUndefined();
    expect(stageFilter(undefined, 1)).toBeUndefined();
  });

  it("变暗和手势调暗拼成一串", () => {
    expect(stageFilter(VIDEO_DARK_FILTER, 0.6)).toBe(`${VIDEO_DARK_FILTER} brightness(0.6)`);
    expect(stageFilter(undefined, 0.6)).toBe("brightness(0.6)");
  });
});

describe("mediaCrossOrigin", () => {
  it("「自动」时本地媒体按 CORS 加载，好画进 canvas 取样", () => {
    expect(mediaCrossOrigin(LOCAL, "auto")).toBe("anonymous");
  });

  it("别的源不改加载方式", () => {
    expect(mediaCrossOrigin("https://example.com/a.mp4", "auto")).toBeUndefined();
  });
});

describe("useVideoTone", () => {
  it("浅色主题下什么都不套", () => {
    useTheme.setState({ effective: "light" });
    useLookPrefs.setState({ videoTone: "dark" });
    const ref = { current: videoWithFrame() };
    const { result } = renderHook(() => useVideoTone(ref, { mountKey: "a" }));
    expect(result.current).toBeUndefined();
  });

  it("黑板主题选「变暗」就一直套，纯音频不套", () => {
    useLookPrefs.setState({ videoTone: "dark" });
    const ref = { current: videoWithFrame() };
    const { result, rerender } = renderHook(
      ({ disabled }) => useVideoTone(ref, { mountKey: "a", disabled }),
      { initialProps: { disabled: false } },
    );
    expect(result.current).toBe(VIDEO_DARK_FILTER);
    rerender({ disabled: true });
    expect(result.current).toBeUndefined();
  });

  it("「自动」：白底课件变暗，切到拍人的镜头连着两次才变回来", () => {
    vi.useFakeTimers();
    let pixel: [number, number, number] = [250, 250, 250];
    stubCanvas(() => pixel);
    useLookPrefs.setState({ videoTone: "auto" });
    const video = videoWithFrame();
    let time = 0;
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => time });
    const ref = { current: video };
    const { result } = renderHook(() => useVideoTone(ref, { mountKey: "a" }));
    // 挂上时就取了一次：白底，直接变暗。
    expect(result.current).toBe(VIDEO_DARK_FILTER);

    pixel = [70, 90, 80];
    time = 1;
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current).toBe(VIDEO_DARK_FILTER);
    time = 2;
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current).toBeUndefined();
  });

  it("「自动」：跳转后按一次取样直接定", () => {
    let pixel: [number, number, number] = [70, 90, 80];
    stubCanvas(() => pixel);
    useLookPrefs.setState({ videoTone: "auto" });
    const ref = { current: videoWithFrame() };
    const { result } = renderHook(() => useVideoTone(ref, { mountKey: "a" }));
    expect(result.current).toBeUndefined();
    pixel = [255, 255, 255];
    act(() => {
      ref.current.dispatchEvent(new Event("seeked"));
    });
    expect(result.current).toBe(VIDEO_DARK_FILTER);
  });

  it("「自动」：只取去黑边后看得见的那块", () => {
    const drawImage = stubCanvas(() => [255, 255, 255]);
    useLookPrefs.setState({ videoTone: "auto" });
    const ref = { current: videoWithFrame() };
    renderHook(() =>
      useVideoTone(ref, { mountKey: "a", insets: { top: 0, right: 0.125, bottom: 0, left: 0.125 } }),
    );
    expect(drawImage).toHaveBeenCalledWith(ref.current, 240, 0, 1440, 1080, 0, 0, 32, 18);
  });

  it("「自动」：读不出像素（画面跨源）就照原样放，不再试", () => {
    const getImageData = vi.fn(() => {
      throw new DOMException("tainted", "SecurityError");
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () => ({ drawImage: vi.fn(), getImageData }) as unknown as CanvasRenderingContext2D,
    );
    useLookPrefs.setState({ videoTone: "auto" });
    const ref = { current: videoWithFrame() };
    const { result } = renderHook(() => useVideoTone(ref, { mountKey: "a" }));
    act(() => {
      ref.current.dispatchEvent(new Event("seeked"));
    });
    expect(result.current).toBeUndefined();
    expect(getImageData).toHaveBeenCalledTimes(1);
  });

  it("换了源（mountKey 变了）旧的判断不作数", () => {
    stubCanvas(() => [255, 255, 255]);
    useLookPrefs.setState({ videoTone: "auto" });
    const first = videoWithFrame();
    const ref = { current: first };
    const { result, rerender } = renderHook(({ key }) => useVideoTone(ref, { mountKey: key }), {
      initialProps: { key: "a" },
    });
    expect(result.current).toBe(VIDEO_DARK_FILTER);
    // 新元素还没有画面：在它取到样之前按原样放。
    const next = document.createElement("video");
    ref.current = next;
    rerender({ key: "b" });
    expect(result.current).toBeUndefined();
  });
});
