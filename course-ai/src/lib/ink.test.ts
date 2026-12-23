import { describe, expect, it } from "vitest";
import type { InkStroke, SlideInkPage } from "@/lib/ipc";
import type { Slide } from "@/lib/types";
import {
  applyInkOp,
  COORD_MAX,
  frameRect,
  hashDistance,
  hashFromCells,
  inkAnchorMs,
  inkAt,
  inkBySlide,
  inkMarks,
  inkPoint,
  inkSpans,
  insideInsets,
  newStrokeId,
  nextInkEdge,
  NO_INSETS,
  outlinePath,
  pageBytes,
  pushInkPoint,
  slideAt,
  slideInsets,
  strokeBytes,
  strokePath,
  strokesTouched,
} from "./ink";

function slide(id: number, start_ms: number, end_ms: number | null, extra: Partial<Slide> = {}): Slide {
  return {
    id,
    video_id: "v1",
    image_path: `/s/${id}.jpg`,
    composed_path: null,
    start_ms,
    end_ms,
    page_no: id - 1,
    ocr_text: null,
    ...extra,
  } as Slide;
}

function stroke(id: string, pts: number[], extra: Partial<InkStroke> = {}): InkStroke {
  return { id, tool: "pen", color: "red", size: 2, pts, ...extra };
}

function page(id: string, at_ms: number, strokes: InkStroke[]): SlideInkPage {
  return { id, video_id: "v1", anchor: "slide", at_ms, frame_hash: "", strokes };
}

describe("坐标", () => {
  const image = { x: 100, y: 50, w: 800, h: 450 };

  it("没裁黑边时就按图记", () => {
    expect(inkPoint(image, NO_INSETS, 100, 50, 0.5)).toEqual([0, 0, 128]);
    expect(inkPoint(image, NO_INSETS, 900, 500, 1)).toEqual([COORD_MAX, COORD_MAX, 255]);
  });

  it("裁过黑边的图上写的字，换到没裁的原画面上还在同一处", () => {
    // 上下各裁掉一成：图的左上角在原画面的 10% 高处。
    const crop = { top: 0.1, right: 0, bottom: 0.1, left: 0 };
    const [x, y] = inkPoint(image, crop, 500, 275, 0.5);
    expect(x / COORD_MAX).toBeCloseTo(0.5, 3);
    expect(y / COORD_MAX).toBeCloseTo(0.5, 3);
    expect(inkPoint(image, crop, 100, 50, 0.5)[1] / COORD_MAX).toBeCloseTo(0.1, 3);
    const frame = frameRect(image, crop);
    expect(frame.h).toBeCloseTo(562.5);
    expect(frame.y).toBeCloseTo(50 - 56.25);
  });

  it("写到图外的点拉回图边", () => {
    expect(inkPoint(image, NO_INSETS, 2000, -30, 0.5).slice(0, 2)).toEqual([COORD_MAX, 0]);
  });

  it("裁边只有一部分时当没裁", () => {
    expect(slideInsets(slide(1, 0, 1))).toEqual(NO_INSETS);
    expect(slideInsets(slide(1, 0, 1, { crop_top: 0.1, crop_right: 0, crop_bottom: 0.1, crop_left: 0 }))).toEqual({
      top: 0.1,
      right: 0,
      bottom: 0.1,
      left: 0,
    });
  });

  it("挨得太近的点不记，压力变了照记", () => {
    const pts: number[] = [];
    expect(pushInkPoint(pts, [100, 100, 128])).toBe(true);
    expect(pushInkPoint(pts, [102, 101, 128])).toBe(false);
    expect(pushInkPoint(pts, [102, 101, 200])).toBe(true);
    expect(pushInkPoint(pts, [140, 101, 200])).toBe(true);
    expect(pts).toHaveLength(9);
  });
});

describe("笔画的轮廓", () => {
  it("点一下也有一个点，一条线是闭合的路径", () => {
    expect(strokePath(stroke("a", [8000, 8000, 128]), 16 / 9)).toMatch(/^M.*Z$/);
    expect(strokePath(stroke("a", [1000, 1000, 128, 9000, 1000, 128]), 16 / 9)).toMatch(/^M.*Z$/);
    expect(strokePath(stroke("a", []), 16 / 9)).toBe("");
    expect(outlinePath([[0, 0]])).toBe("");
  });
});

describe("橡皮", () => {
  const strokes = [
    stroke("across", [0, 8000, 128, COORD_MAX, 8000, 128]),
    stroke("corner", [200, 200, 128, 400, 200, 128]),
  ];

  it("擦过去穿过一笔的中间也算碰到，哪怕两头的点都很远", () => {
    expect(strokesTouched(strokes, [8000, 6000], [8000, 10000], 5, 16 / 9)).toEqual(["across"]);
  });

  it("没碰到就不擦；停在一笔上点一下也擦得掉", () => {
    expect(strokesTouched(strokes, [8000, 1000], [9000, 1000], 5, 16 / 9)).toEqual([]);
    expect(strokesTouched(strokes, [300, 210], [300, 210], 5, 16 / 9)).toEqual(["corner"]);
  });
});

describe("锚在哪一刻", () => {
  const slides = [slide(1, 0, 20_000), slide(2, 20_000, 22_000), slide(3, 22_000, null)];

  it("取这页出现后 3 秒，很短的页取正中", () => {
    expect(inkAnchorMs(slides[0])).toBe(3_000);
    expect(inkAnchorMs(slides[1])).toBe(21_000);
    expect(inkAnchorMs(slides[2])).toBe(25_000);
  });

  it("按时刻找回那一页；比第一页还早算第一页", () => {
    expect(slideAt(slides, 3_000)?.id).toBe(1);
    expect(slideAt(slides, 21_000)?.id).toBe(2);
    expect(slideAt(slides, 9_999_999)?.id).toBe(3);
    expect(slideAt([slide(5, 4_000, null)], 100)?.id).toBe(5);
    expect(slideAt([], 0)).toBeNull();
  });

  it("重截后两页并成一页，两份笔迹都归到那一页", () => {
    const pages = [page("a", 3_000, []), page("b", 21_000, [])];
    const merged = inkBySlide([slide(9, 0, null)], pages);
    expect(merged.get(9)?.map((one) => one.id)).toEqual(["a", "b"]);
    // 只写在画面上的不归到课件页。
    expect(inkBySlide(slides, [{ ...page("c", 3_000, []), anchor: "frame" }]).size).toBe(0);
  });

  it("进度条记号只算真写过字的", () => {
    const one = stroke("s", [1, 1, 1]);
    expect(inkMarks([page("b", 21_000, [one]), page("a", 3_000, [one]), page("c", 5_000, [])])).toEqual([3_000, 21_000]);
  });
});

describe("什么时候叠在画面上", () => {
  const cropped = slide(2, 60_000, 120_000, { crop_top: 0.1, crop_right: 0, crop_bottom: 0.1, crop_left: 0 });
  const spans = inkSpans(
    [cropped, slide(1, 0, 60_000)],
    [page("on", 63_000, []), { ...page("free", 90_000, []), anchor: "frame" }],
  );

  it("写在课件上的跟着那页课件，写在画面上的只在前后两秒", () => {
    const ids = (ms: number) => inkAt(spans, ms).map((span) => span.page.id);
    expect(ids(59_999)).toEqual([]);
    expect(ids(60_000)).toEqual(["on"]);
    expect(ids(88_000)).toEqual(["on", "free"]);
    expect(ids(92_000)).toEqual(["on"]);
    expect(ids(120_000)).toEqual([]);
  });

  it("挨个报出下一次要变的时刻，之后就没有了", () => {
    const edges: number[] = [];
    for (let ms = nextInkEdge(spans, 0); Number.isFinite(ms); ms = nextInkEdge(spans, ms)) edges.push(ms);
    expect(edges).toEqual([60_000, 88_000, 92_000, 120_000]);
  });

  it("比画面时只看课件图留下的那块；这台设备没截课件的不比、只看前后两秒", () => {
    expect(spans[0].crop).toEqual({ top: 0.1, right: 0, bottom: 0.1, left: 0 });
    const area = insideInsets(1920, 1080, spans[0].crop);
    expect([area.x, area.y, area.w, area.h].map(Math.round)).toEqual([0, 108, 1920, 864]);
    expect(inkSpans([], [{ ...page("on", 63_000, []), frame_hash: "0f" }])).toMatchObject([{ start: 61_000, end: 65_000, hash: "" }]);
  });
});

describe("撤销重做", () => {
  const [a, b, c] = ["a", "b", "c"].map((id) => stroke(id, [1, 1, 1]));

  it("写一笔撤掉、再重做", () => {
    const pages = [page("p", 0, [a])];
    const op = { added: [{ pageId: "p", stroke: b }], removed: [] };
    const written = applyInkOp(pages, op);
    expect(written[0].strokes).toEqual([a, b]);
    expect(applyInkOp(written, op, true)[0].strokes).toEqual([a]);
  });

  it("擦掉的几笔撤销后回到原来的先后", () => {
    const pages = [page("p", 0, [a, b, c]), page("q", 9, [])];
    const op = {
      added: [],
      removed: [
        { pageId: "p", stroke: a },
        { pageId: "p", stroke: b },
      ],
    };
    const erased = applyInkOp(pages, op);
    expect(erased[0].strokes).toEqual([c]);
    expect(erased[1]).toBe(pages[1]);
    expect(applyInkOp(erased, op, true)[0].strokes).toEqual([a, b, c]);
  });

  it("别的设备已经擦掉的，撤销、重做时不重复添、也不报错", () => {
    const op = { added: [], removed: [{ pageId: "p", stroke: a }] };
    const pages = [page("p", 0, [b])];
    expect(applyInkOp(pages, op)[0]).toBe(pages[0]);
    expect(applyInkOp([page("p", 0, [a, b])], op, true)[0].strokes).toEqual([a, b]);
  });
});

it("笔画的编号按写的先后排，挨得再近也不乱", () => {
  const ids = Array.from({ length: 50 }, () => newStrokeId());
  expect([...ids].sort()).toEqual(ids);
});

it("一页的大小按存下来的 JSON 算", () => {
  const one = stroke("a", [1, 2, 3]);
  expect(pageBytes([one, one])).toBeGreaterThanOrEqual(JSON.stringify([one, one]).length);
  expect(strokeBytes(one)).toBe(JSON.stringify(one).length + 1);
});

describe("图的指纹", () => {
  const cells = (f: (row: number, col: number) => number) =>
    Array.from({ length: 72 }, (_, i) => f(Math.floor(i / 9), i % 9));

  it("差一两档的压缩噪点不算变", () => {
    const flat = hashFromCells(cells(() => 250));
    const noisy = hashFromCells(cells((row, col) => 250 - ((row + col) % 3)));
    expect(flat).toBe("0".repeat(16));
    expect(hashDistance(flat, noisy)).toBe(0);
  });

  it("画面换了差很多位；缺一个指纹就当一样", () => {
    const left = hashFromCells(cells((_, col) => 255 - col * 20));
    const right = hashFromCells(cells((_, col) => col * 20));
    expect(left).toBe("f".repeat(16));
    expect(hashDistance(left, right)).toBe(64);
    expect(hashDistance("", left)).toBe(0);
  });
});
