import { describe, expect, it } from "vitest";
import {
  frameStats,
  looksLikePaper,
  nextTone,
  sampleRect,
  TONE_START,
  VIDEO_DARK_FILTER,
  type FrameStats,
} from "./videoTone";

/** 一帧全是同一种颜色的 RGBA。 */
function solid(r: number, g: number, b: number, pixels = 32 * 18): number[] {
  return Array.from({ length: pixels }, () => [r, g, b, 255]).flat();
}

/** 按 Filter Effects 规范把 invert / hue-rotate / contrast 依次作用在一个颜色上（每步截到 0～1）。 */
function applyCssFilter(rgb: [number, number, number]): [number, number, number] {
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  let [r, g, b] = rgb;
  // invert(1)
  [r, g, b] = [1 - r, 1 - g, 1 - b];
  // hue-rotate(180deg)：cos = −1，sin = 0
  const c = -1;
  const m = [
    [0.213 + c * 0.787, 0.715 - c * 0.715, 0.072 - c * 0.072],
    [0.213 - c * 0.213, 0.715 + c * 0.285, 0.072 - c * 0.072],
    [0.213 - c * 0.213, 0.715 - c * 0.715, 0.072 + c * 0.928],
  ];
  [r, g, b] = m.map((row) => clamp(row[0] * r + row[1] * g + row[2] * b)) as [number, number, number];
  // contrast(0.82)
  [r, g, b] = [r, g, b].map((v) => clamp(0.82 * v + (1 - 0.82) / 2)) as [number, number, number];
  return [r, g, b];
}

const luma = ([r, g, b]: [number, number, number]) => 0.213 * r + 0.715 * g + 0.072 * b;

describe("VIDEO_DARK_FILTER", () => {
  it("是 invert + hue-rotate(180deg) + contrast 这一串", () => {
    expect(VIDEO_DARK_FILTER).toBe("invert(1) hue-rotate(180deg) contrast(0.82)");
  });

  it("白底变成近黑、黑字变成近白，不出纯黑纯白", () => {
    const white = applyCssFilter([1, 1, 1]);
    const black = applyCssFilter([0, 0, 0]);
    white.forEach((v) => expect(v).toBeCloseTo(0.09, 2));
    black.forEach((v) => expect(v).toBeCloseTo(0.91, 2));
  });

  it("亮度反过来、颜色的方向不变（不像单用 invert 那样红变青）", () => {
    // 不饱和到会被截断的颜色：色度（c − Y）方向应当保持，亮度应当反过来。
    const original: [number, number, number] = [0.6, 0.35, 0.3];
    const out = applyCssFilter(original);
    const y = luma(original);
    const yOut = luma(out);
    expect(yOut).toBeGreaterThan(0.5);
    expect(y).toBeLessThan(0.5);
    // 红仍是三个通道里最大的，蓝仍是最小的。
    expect(out[0]).toBeGreaterThan(out[1]);
    expect(out[1]).toBeGreaterThan(out[2]);
    // 色度按 contrast 的比例缩了一点，方向一样。
    const chroma = original.map((v) => v - y);
    const chromaOut = out.map((v) => v - yOut);
    chroma.forEach((v, i) => expect(chromaOut[i]).toBeCloseTo(v * 0.82, 2));
  });
});

describe("frameStats", () => {
  it("白底算纸，黑边算近黑，彩色和中灰都不算", () => {
    expect(frameStats(solid(250, 250, 248))).toEqual({ paper: 1, black: 0 });
    expect(frameStats(solid(5, 5, 5))).toEqual({ paper: 0, black: 1 });
    expect(frameStats(solid(250, 210, 40))).toEqual({ paper: 0, black: 0 });
    expect(frameStats(solid(120, 120, 120))).toEqual({ paper: 0, black: 0 });
  });

  it("空数据不报错", () => {
    expect(frameStats([])).toEqual({ paper: 0, black: 0 });
  });

  it("按像素数算占比", () => {
    const half = [...solid(255, 255, 255, 50), ...solid(60, 80, 70, 50)];
    expect(frameStats(half).paper).toBeCloseTo(0.5);
  });
});

describe("looksLikePaper / nextTone", () => {
  const slide: FrameStats = { paper: 0.8, black: 0.02 };
  const camera: FrameStats = { paper: 0.1, black: 0.05 };
  const letterboxedSlide: FrameStats = { paper: 0.6, black: 0.3 };

  it("大半是白底才像课件；画进视频的黑边多了不算", () => {
    expect(looksLikePaper(slide)).toBe(true);
    expect(looksLikePaper(camera)).toBe(false);
    expect(looksLikePaper(letterboxedSlide)).toBe(false);
  });

  it("平常连着两次才切换", () => {
    let state = nextTone(TONE_START, slide);
    expect(state.dark).toBe(false);
    state = nextTone(state, slide);
    expect(state.dark).toBe(true);
    state = nextTone(state, camera);
    expect(state.dark).toBe(true);
    state = nextTone(state, camera);
    expect(state.dark).toBe(false);
  });

  it("中间夹一次不一样的就重新数", () => {
    let state = nextTone(TONE_START, slide);
    state = nextTone(state, camera);
    state = nextTone(state, slide);
    expect(state.dark).toBe(false);
  });

  it("在两条线之间不动：已经变暗的要掉到更低才变回来", () => {
    const between: FrameStats = { paper: 0.42, black: 0 };
    const dark = { dark: true, streak: 0 };
    expect(nextTone(nextTone(dark, between), between).dark).toBe(true);
    expect(nextTone(nextTone(TONE_START, between), between).dark).toBe(false);
  });

  it("刚打开、刚跳转时一次就定", () => {
    expect(nextTone(TONE_START, slide, true).dark).toBe(true);
    expect(nextTone({ dark: true, streak: 1 }, camera, true)).toEqual({ dark: false, streak: 0 });
  });
});

describe("sampleRect", () => {
  it("没裁边时取整帧", () => {
    expect(sampleRect(1920, 1080, null)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
  });

  it("去黑边裁掉的四边不取", () => {
    expect(sampleRect(1920, 1080, { top: 0, right: 0.125, bottom: 0, left: 0.125 })).toEqual({
      x: 240,
      y: 0,
      width: 1440,
      height: 1080,
    });
  });

  it("离谱的裁边收住，不取到负宽", () => {
    const rect = sampleRect(100, 100, { top: 0.9, right: Number.NaN, bottom: 0.9, left: -1 });
    expect(rect.width).toBe(100);
    expect(rect.height).toBeGreaterThanOrEqual(1);
  });
});
