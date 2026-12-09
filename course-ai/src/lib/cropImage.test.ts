import { describe, expect, it } from "vitest";
import { pixelRect, rectBetween, usableCrop } from "./cropImage";

describe("截图框选", () => {
  it("往哪个方向拖都得到同一个选区，出界的截掉", () => {
    const rect = rectBetween({ x: 0.6, y: 0.8 }, { x: 0.2, y: 0.3 });
    expect([rect.x, rect.y, rect.w, rect.h].map((v) => Number(v.toFixed(6)))).toEqual([0.2, 0.3, 0.4, 0.5]);
    const clipped = rectBetween({ x: -0.2, y: 0.5 }, { x: 0.5, y: 1.4 });
    expect(clipped).toEqual({ x: 0, y: 0.5, w: 0.5, h: 0.5 });
  });

  it("太小的选区当成点了一下", () => {
    expect(usableCrop({ x: 0.1, y: 0.1, w: 0.01, h: 0.5 })).toBe(false);
    expect(usableCrop({ x: 0.1, y: 0.1, w: 0.2, h: 0.2 })).toBe(true);
    expect(usableCrop(null)).toBe(false);
  });

  it("换成原图上的像素框，不超出原图", () => {
    expect(pixelRect({ x: 0.25, y: 0.5, w: 0.5, h: 0.5 }, 1280, 720)).toEqual({ sx: 320, sy: 360, sw: 640, sh: 360 });
    expect(pixelRect({ x: 0.999, y: 0.999, w: 0.5, h: 0.5 }, 100, 100)).toEqual({ sx: 99, sy: 99, sw: 1, sh: 1 });
  });
});
