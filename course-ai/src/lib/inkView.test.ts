import { describe, expect, it } from "vitest";
import { clampView, FIT_VIEW, fitSize, imageRect, MAX_ZOOM, zoomAt } from "./inkView";

const stage = { w: 1000, h: 600 };
const aspect = 16 / 9;

describe("课件大图的摆法", () => {
  it("整张放得下、居中", () => {
    expect(fitSize(stage, aspect, 0)).toEqual({ w: 1000, h: 562.5 });
    const rect = imageRect(stage, aspect, 0, FIT_VIEW);
    expect(rect).toEqual({ x: 0, y: 18.75, w: 1000, h: 562.5 });
  });

  it("以手指下的那一点为中心缩放，那一点不动", () => {
    const at = { x: 300, y: 200 };
    const before = imageRect(stage, aspect, 0, FIT_VIEW);
    const after = imageRect(stage, aspect, 0, zoomAt(stage, FIT_VIEW, 2, at.x, at.y));
    expect((at.x - after.x) / after.w).toBeCloseTo((at.x - before.x) / before.w);
    expect((at.y - after.y) / after.h).toBeCloseTo((at.y - before.y) / before.h);
  });

  it("缩放限在 1～5 倍，图边不拖进舞台里面", () => {
    expect(clampView(stage, aspect, 0, { scale: 0.4, dx: 50, dy: 50 })).toEqual(FIT_VIEW);
    expect(clampView(stage, aspect, 0, { scale: 99, dx: 0, dy: 0 }).scale).toBe(MAX_ZOOM);
    const rect = imageRect(stage, aspect, 0, clampView(stage, aspect, 0, { scale: 2, dx: 9999, dy: -9999 }));
    expect(rect.x).toBe(0);
    expect(rect.y + rect.h).toBe(600);
  });
});
