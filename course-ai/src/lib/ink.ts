import { getStroke } from "perfect-freehand";
import type { InkColor, InkStroke, SlideInkChange, SlideInkPage } from "@/lib/ipc";
import type { Slide } from "@/lib/types";

/**
 * 课件手写批注的几何和画法（见 `features/workspace/ink`）。
 *
 * 坐标按**原视频画面**记，量化到 0～16383：课件图可能裁过黑边，重截一次裁法还会变，
 * 按画面记，同一笔在哪张图上都落在同一处。画的时候换到「画面宽 = 1000」的单位里算粗细，
 * 所以放大、缩小、画进缩略图和插进笔记的图，粗细都跟着画面走。
 */

/** 和后端 `commands/slide_ink.rs` 一致。 */
export const COORD_MAX = 16383;
export const PRESSURE_MAX = 255;
/** 一页笔画最多这么大（存成 JSON 以后），后端按同一个数拦。 */
export const MAX_PAGE_BYTES = 400 * 1024;
/** 画面宽算多少单位；粗细都按它写。 */
const UNITS = 1000;

export type InkSize = 1 | 2 | 3;
export type InkTool = InkStroke["tool"];

export const PEN_COLORS = ["black", "red", "blue"] as const satisfies readonly InkColor[];
export const MARKER_COLORS = ["yellow", "pink", "blue"] as const satisfies readonly InkColor[];
export const INK_SIZES = [1, 2, 3] as const satisfies readonly InkSize[];

const PEN_WIDTH: Record<InkSize, number> = { 1: 2, 2: 3.4, 3: 6 };
const MARKER_WIDTH: Record<InkSize, number> = { 1: 12, 2: 20, 3: 32 };

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 课件图裁掉的四边（占原视频画面的比例）。 */
export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export const NO_INSETS: Insets = { top: 0, right: 0, bottom: 0, left: 0 };

export function slideInsets(slide: Slide): Insets {
  const { crop_top: top, crop_right: right, crop_bottom: bottom, crop_left: left } = slide;
  if (top == null || right == null || bottom == null || left == null) return NO_INSETS;
  return { top, right, bottom, left };
}

/** 图画在屏幕上的 `image` 这一块时，原视频画面（连同裁掉的黑边）占的是哪一块。 */
export function frameRect(image: Rect, crop: Insets): Rect {
  const w = image.w / (1 - crop.left - crop.right);
  const h = image.h / (1 - crop.top - crop.bottom);
  return { x: image.x - crop.left * w, y: image.y - crop.top * h, w, h };
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** 屏幕上的一点 → 存下来的 [x, y, 压力]；写出图外的拉回图边上，不留看不见的墨。 */
export function inkPoint(
  image: Rect,
  crop: Insets,
  x: number,
  y: number,
  pressure: number,
): [number, number, number] {
  const frame = frameRect(image, crop);
  const px = clamp(x, image.x, image.x + image.w);
  const py = clamp(y, image.y, image.y + image.h);
  return [
    clamp(Math.round(((px - frame.x) / frame.w) * COORD_MAX), 0, COORD_MAX),
    clamp(Math.round(((py - frame.y) / frame.h) * COORD_MAX), 0, COORD_MAX),
    clamp(Math.round(pressure * PRESSURE_MAX), 0, PRESSURE_MAX),
  ];
}

/** 离上一个点太近的不记（手写笔一秒报 240 个点，挨着的没有意义）；压力变了照记。 */
export function pushInkPoint(pts: number[], point: [number, number, number]): boolean {
  const n = pts.length;
  if (n >= 3) {
    const dx = point[0] - pts[n - 3];
    const dy = point[1] - pts[n - 2];
    if (dx * dx + dy * dy < 25 && Math.abs(point[2] - pts[n - 1]) < 24) return false;
  }
  pts.push(point[0], point[1], point[2]);
  return true;
}

export function strokeWidth(stroke: Pick<InkStroke, "tool" | "size">): number {
  const widths = stroke.tool === "pen" ? PEN_WIDTH : MARKER_WIDTH;
  return widths[clamp(stroke.size, 1, 3) as InkSize];
}

/** 笔画的点换到单位坐标（宽 1000、高按画面比例）。 */
function unitPoints(stroke: InkStroke, aspect: number): number[][] {
  const height = UNITS / aspect;
  const points: number[][] = [];
  for (let i = 0; i + 2 < stroke.pts.length; i += 3) {
    points.push([
      (stroke.pts[i] / COORD_MAX) * UNITS,
      (stroke.pts[i + 1] / COORD_MAX) * height,
      stroke.pts[i + 2] / PRESSURE_MAX,
    ]);
  }
  return points;
}

/** 一笔的轮廓（SVG 路径，单位坐标）。`done` 为假是还在写，尾巴不收笔。 */
export function strokePath(stroke: InkStroke, aspect: number, done = true): string {
  const points = unitPoints(stroke, aspect);
  if (points.length === 0) return "";
  // 鼠标和手指报的压力是死的：按速度模拟粗细，线条才不像一根铁丝。
  const flat = points.every((point) => point[2] === points[0][2]);
  const pen = stroke.tool === "pen";
  const outline = getStroke(points, {
    size: strokeWidth(stroke),
    thinning: pen ? 0.55 : 0,
    smoothing: 0.5,
    streamline: 0.35,
    simulatePressure: pen && flat,
    last: done,
  });
  return outlinePath(outline);
}

const fixed = (value: number) => Math.round(value * 100) / 100;

/** 轮廓的点连成平滑的闭合曲线。 */
export function outlinePath(outline: number[][]): string {
  if (outline.length < 3) return "";
  const parts: string[] = [];
  for (let i = 0; i < outline.length; i += 1) {
    const [x, y] = outline[i];
    const [nx, ny] = outline[(i + 1) % outline.length];
    if (i === 0) parts.push(`M${fixed((x + nx) / 2)} ${fixed((y + ny) / 2)}`);
    else parts.push(`Q${fixed(x)} ${fixed(y)} ${fixed((x + nx) / 2)} ${fixed((y + ny) / 2)}`);
  }
  const [x, y] = outline[0];
  const [nx, ny] = outline[1];
  parts.push(`Q${fixed(x)} ${fixed(y)} ${fixed((x + nx) / 2)} ${fixed((y + ny) / 2)}Z`);
  return parts.join("");
}

/** 写完的笔画不再变，轮廓算一次就够；写到一半的那笔每帧换新的，不进缓存。 */
const paths = new WeakMap<InkStroke, { aspect: number; path: Path2D }>();

function cachedPath(stroke: InkStroke, aspect: number): Path2D {
  const cached = paths.get(stroke);
  if (cached && Math.abs(cached.aspect - aspect) < 1e-6) return cached.path;
  const path = new Path2D(strokePath(stroke, aspect));
  paths.set(stroke, { aspect, path });
  return path;
}

export type InkPalette = (stroke: Pick<InkStroke, "tool" | "color">) => string;

/** 从 token 取画布要用的颜色。墨色两套主题一样，但用户可能在别处改主题，每次重画时现取。 */
export function inkPalette(element: Element): InkPalette {
  const style = getComputedStyle(element);
  return ({ tool, color }) => style.getPropertyValue(`--ink-${tool}-${color}`).trim() || "#000";
}

/**
 * 把笔画画进画布。`image` 是图在画布里的位置（CSS 像素），写到图外的部分裁掉。
 * 荧光笔一律垫在钢笔下面：先写字后划重点，字不该被盖浅。
 */
export function drawStrokes(
  context: CanvasRenderingContext2D,
  strokes: readonly InkStroke[],
  options: { image: Rect; crop: Insets; scale: number; palette: InkPalette; live?: boolean },
) {
  const { image, crop, scale, palette, live = false } = options;
  if (strokes.length === 0 || image.w <= 0 || image.h <= 0) return;
  const frame = frameRect(image, crop);
  const aspect = frame.w / frame.h;
  context.save();
  context.setTransform(scale, 0, 0, scale, 0, 0);
  context.beginPath();
  context.rect(image.x, image.y, image.w, image.h);
  context.clip();
  const unit = (frame.w / UNITS) * scale;
  context.setTransform(unit, 0, 0, unit, frame.x * scale, frame.y * scale);
  for (const tool of ["marker", "pen"] as const) {
    for (const stroke of strokes) {
      if (stroke.tool !== tool) continue;
      context.fillStyle = palette(stroke);
      context.fill(live ? new Path2D(strokePath(stroke, aspect, false)) : cachedPath(stroke, aspect));
    }
  }
  context.restore();
}

/** 点到线段的距离的平方。 */
function pointSegment2(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0, 1);
  const x = ax + t * dx - px;
  const y = ay + t * dy - py;
  return x * x + y * y;
}

function cross(ax: number, ay: number, bx: number, by: number, cx: number, cy: number) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

/** 两条线段最近的距离的平方；相交是 0。 */
function segmentSegment2(a: number[], b: number[], c: number[], d: number[]) {
  const d1 = cross(c[0], c[1], d[0], d[1], a[0], a[1]);
  const d2 = cross(c[0], c[1], d[0], d[1], b[0], b[1]);
  const d3 = cross(a[0], a[1], b[0], b[1], c[0], c[1]);
  const d4 = cross(a[0], a[1], b[0], b[1], d[0], d[1]);
  if (d1 * d2 < 0 && d3 * d4 < 0) return 0;
  return Math.min(
    pointSegment2(a[0], a[1], c[0], c[1], d[0], d[1]),
    pointSegment2(b[0], b[1], c[0], c[1], d[0], d[1]),
    pointSegment2(c[0], c[1], a[0], a[1], b[0], b[1]),
    pointSegment2(d[0], d[1], a[0], a[1], b[0], b[1]),
  );
}

/**
 * 橡皮从 `from` 擦到 `to`（存下来的坐标），碰到了哪几笔。`radius` 是橡皮半径，按画面宽 1000 算。
 * 整笔擦掉，不擦半笔。
 */
export function strokesTouched(
  strokes: readonly InkStroke[],
  from: readonly number[],
  to: readonly number[],
  radius: number,
  aspect: number,
): string[] {
  const height = UNITS / aspect;
  const unit = (p: readonly number[]) => [(p[0] / COORD_MAX) * UNITS, (p[1] / COORD_MAX) * height];
  const a = unit(from);
  const b = unit(to);
  const hits: string[] = [];
  for (const stroke of strokes) {
    const reach = radius + strokeWidth(stroke) / 2;
    const points = unitPoints(stroke, aspect);
    let previous = points[0];
    for (const point of points) {
      if (segmentSegment2(a, b, previous, point) <= reach * reach) {
        hits.push(stroke.id);
        break;
      }
      previous = point;
    }
  }
  return hits;
}

/** 圈出来的一圈：存下来的坐标，[x, y, x, y, …]，首尾不用重合。 */
export type InkLoop = readonly number[];

/** 圈小到这个程度（占画面宽的比例）就当成点了一下。 */
const LOOP_MIN = 0.015;

/** 挨得太近的点不记：圈只要看得出围住了什么，点多了判断笔画在不在里面就慢。 */
export function pushLoopPoint(loop: number[], [x, y]: readonly number[]) {
  const dx = x - loop[loop.length - 2];
  const dy = y - loop[loop.length - 1];
  if (Math.hypot(dx, dy) < COORD_MAX * 0.003) return;
  loop.push(x, y);
}

/** 这一圈在屏幕上的位置。 */
export function loopPoints(image: Rect, crop: Insets, loop: InkLoop): [number, number][] {
  const frame = frameRect(image, crop);
  const points: [number, number][] = [];
  for (let i = 0; i + 1 < loop.length; i += 2) {
    points.push([frame.x + (loop[i] / COORD_MAX) * frame.w, frame.y + (loop[i + 1] / COORD_MAX) * frame.h]);
  }
  return points;
}

function boundsOf(points: readonly (readonly number[])[]) {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export function pointsRect(points: readonly (readonly number[])[]): Rect | null {
  return points.length > 0 ? boundsOf(points) : null;
}

/** 点一下、画一道短线都不算圈。`aspect` 是原视频画面的宽高比。 */
export function isLoop(loop: InkLoop, aspect: number): boolean {
  if (loop.length < 6) return false;
  const { w, h } = boundsOf(loopPoints({ x: 0, y: 0, w: 1, h: 1 / aspect }, NO_INSETS, loop));
  return w >= LOOP_MIN && h >= LOOP_MIN;
}

/** 圈的外接矩形落在图上的哪一块（图自己的像素），四边多留一点，压着线的字不切掉。 */
export function loopRegion(image: { w: number; h: number }, crop: Insets, loop: InkLoop): Rect {
  const box = boundsOf(loopPoints({ x: 0, y: 0, ...image }, crop, loop));
  const pad = image.w * 0.012;
  const x = clamp(box.x - pad, 0, image.w - 1);
  const y = clamp(box.y - pad, 0, image.h - 1);
  return {
    x,
    y,
    w: clamp(box.x + box.w + pad, x + 1, image.w) - x,
    h: clamp(box.y + box.h + pad, y + 1, image.h) - y,
  };
}

function inLoop(loop: InkLoop, x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = loop.length - 2; i + 1 < loop.length; j = i, i += 2) {
    const [xi, yi, xj, yj] = [loop[i], loop[i + 1], loop[j], loop[j + 1]];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** 圈住了哪几笔：一笔有一半以上在圈里才算，擦着边的不算。 */
export function strokesInLoop(strokes: readonly InkStroke[], loop: InkLoop): InkStroke[] {
  return strokes.filter((stroke) => {
    let inside = 0;
    for (let i = 0; i + 2 < stroke.pts.length; i += 3) {
      if (inLoop(loop, stroke.pts[i], stroke.pts[i + 1])) inside += 1;
    }
    return inside > 0 && inside * 2 >= Math.floor(stroke.pts.length / 3);
  });
}

/** 这几笔占的那一块（占画面的比例，连笔的粗细一起）。 */
export function strokesBox(strokes: readonly InkStroke[], aspect: number): Rect | null {
  const points = strokes.flatMap((stroke) => {
    const half = strokeWidth(stroke) / 2;
    const height = UNITS / aspect;
    return unitPoints(stroke, aspect).flatMap(([x, y]) => [
      [(x - half) / UNITS, (y - half) / height],
      [(x + half) / UNITS, (y + half) / height],
    ]);
  });
  return pointsRect(points);
}

/** 笔画的轮廓连同颜色，拿去画 SVG（讲义）。`view` 是课件图在这套坐标里占的那一块。 */
export function inkOutlines(
  strokes: readonly InkStroke[],
  image: { w: number; h: number },
  crop: Insets,
  palette: InkPalette,
): { view: [number, number, number, number]; paths: { fill: string; d: string }[] } {
  const frame = frameRect({ x: 0, y: 0, ...image }, crop);
  const aspect = frame.w / frame.h;
  const height = UNITS / aspect;
  return {
    view: [
      crop.left * UNITS,
      crop.top * height,
      (1 - crop.left - crop.right) * UNITS,
      (1 - crop.top - crop.bottom) * height,
    ],
    paths: (["marker", "pen"] as const).flatMap((tool) =>
      strokes
        .filter((stroke) => stroke.tool === tool)
        .map((stroke) => ({ fill: palette(stroke), d: strokePath(stroke, aspect) }))
        .filter((path) => path.d !== ""),
    ),
  };
}

/**
 * 这一页的笔迹锚在哪一刻：这页课件出现后 3 秒（页很短就取正中）。不取开头那一刻——
 * 重截以后分页的边界常常差一两秒，锚在边上就归到前一页去了；也避开换页动画。
 */
export function inkAnchorMs(slide: Slide): number {
  const span = slide.end_ms == null ? 6_000 : Math.max(0, slide.end_ms - slide.start_ms);
  return Math.round(slide.start_ms + Math.min(3_000, span / 2));
}

/** 这一刻属于哪页课件：开头不晚于它的最后一页；比第一页还早就算第一页。 */
export function slideAt(slides: readonly Slide[], atMs: number): Slide | null {
  let found: Slide | null = null;
  for (const slide of slides) {
    if (found == null || slide.start_ms <= atMs) found = slide;
    if (slide.start_ms > atMs) break;
  }
  return found;
}

/** 每页课件上有哪几份笔迹（重截后两页并成一页时，一页上可以有两份）。 */
export function inkBySlide(slides: readonly Slide[], pages: readonly SlideInkPage[]): Map<number, SlideInkPage[]> {
  const ordered = [...slides].sort((a, b) => a.start_ms - b.start_ms);
  const map = new Map<number, SlideInkPage[]>();
  for (const page of pages) {
    if (page.anchor !== "slide") continue;
    const slide = slideAt(ordered, page.at_ms);
    if (!slide) continue;
    const list = map.get(slide.id);
    if (list) list.push(page);
    else map.set(slide.id, [page]);
  }
  return map;
}

/** 只写在画面上的（没有对应课件），前后这么久以内才露出来。 */
const FRAME_NEAR_MS = 2_000;

/** 一份笔迹在视频里露出来的那一段。 */
export interface InkSpan {
  page: SlideInkPage;
  start: number;
  end: number;
  /** 写的时候画面的指纹，和它是按哪一块算的（课件图裁过黑边）。不知道就是空串。 */
  hash: string;
  crop: Insets;
}

/** 每份笔迹什么时候露出来：写在课件上的跟着那页课件的出现时段，写在画面上的只在那一刻前后。 */
export function inkSpans(slides: readonly Slide[], pages: readonly SlideInkPage[]): InkSpan[] {
  const ordered = [...slides].sort((a, b) => a.start_ms - b.start_ms);
  return pages.map((page) => {
    const slide = page.anchor === "slide" ? slideAt(ordered, page.at_ms) : null;
    if (slide) {
      return {
        page,
        start: slide.start_ms,
        end: slide.end_ms ?? Infinity,
        hash: page.frame_hash,
        crop: slideInsets(slide),
      };
    }
    return {
      page,
      start: page.at_ms - FRAME_NEAR_MS,
      end: page.at_ms + FRAME_NEAR_MS,
      // 写在课件上、这台设备却没截课件（笔迹是同步来的）：不知道当时裁了多少，比不了。
      hash: page.anchor === "frame" ? page.frame_hash : "",
      crop: NO_INSETS,
    };
  });
}

/** 这一刻该露出来的几份。 */
export function inkAt(spans: readonly InkSpan[], ms: number): InkSpan[] {
  return spans.filter((span) => span.start <= ms && ms < span.end);
}

/** 这一刻之后，最近一次有笔迹要露出来或收走是什么时候。 */
export function nextInkEdge(spans: readonly InkSpan[], ms: number): number {
  let next = Infinity;
  for (const { start, end } of spans) {
    for (const edge of [start, end]) if (edge > ms && edge < next) next = edge;
  }
  return next;
}

/** 写过字的时刻（进度条记号）。 */
export function inkMarks(pages: readonly SlideInkPage[]): number[] {
  const marks = new Set<number>();
  for (const page of pages) if (page.strokes.length > 0) marks.add(page.at_ms);
  return [...marks].sort((a, b) => a - b);
}

let lastStrokeMs = 0;

/**
 * 一笔的编号：开头是写的时刻。一页的笔画一律按编号排，几台设备合到一起也是写的先后；
 * 同一毫秒里来两笔就往后挪一毫秒。
 */
export function newStrokeId(): string {
  lastStrokeMs = Math.max(Date.now(), lastStrokeMs + 1);
  return `${lastStrokeMs.toString(36)}-${crypto.randomUUID().slice(0, 4)}`;
}

const byId = (a: InkStroke, b: InkStroke) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** 去掉几笔、添上几笔（已经有的不重复添）；什么都没变就原样返回。 */
function patchStrokes(strokes: InkStroke[], added: readonly InkStroke[], gone: ReadonlySet<string>): InkStroke[] {
  const kept = strokes.filter((stroke) => !gone.has(stroke.id));
  const have = new Set(kept.map((stroke) => stroke.id));
  const fresh = added.filter((stroke) => !have.has(stroke.id));
  if (fresh.length === 0 && kept.length === strokes.length) return strokes;
  return [...kept, ...fresh].sort(byId);
}

/** 一次可以撤销的改动：写了一笔，或者橡皮擦掉几笔。 */
export interface InkOp {
  added: { pageId: string; stroke: InkStroke }[];
  removed: { pageId: string; stroke: InkStroke }[];
}

/** 把一次改动做上去；`reverse` 时撤掉它。没变的页原样返回，好知道该存哪几页。 */
export function applyInkOp(pages: SlideInkPage[], op: InkOp, reverse = false): SlideInkPage[] {
  const [added, removed] = reverse ? [op.removed, op.added] : [op.added, op.removed];
  return pages.map((page) => {
    const mine = (items: InkOp["added"]) => items.filter((item) => item.pageId === page.id).map((item) => item.stroke);
    const strokes = patchStrokes(page.strokes, mine(added), new Set(mine(removed).map((stroke) => stroke.id)));
    return strokes === page.strokes ? page : { ...page, strokes };
  });
}

/** 一页从 `before` 变成 `after`，多了哪几笔、少了哪几笔（存盘只交这些，见 `inkSaver`）。 */
export function inkChange(before: SlideInkPage | undefined, after: SlideInkPage): SlideInkChange {
  const { strokes, ...place } = after;
  const had = new Set(before?.strokes.map((stroke) => stroke.id));
  const has = new Set(strokes.map((stroke) => stroke.id));
  return {
    ...place,
    added: strokes.filter((stroke) => !had.has(stroke.id)),
    erased: [...had].filter((id) => !has.has(id)),
  };
}

/** 同一页先后两次改动并成一次：后一次说了算。 */
export function mergeInkChanges(first: SlideInkChange, second: SlideInkChange): SlideInkChange {
  const erasedLater = new Set(second.erased);
  const addedLater = new Set(second.added.map((stroke) => stroke.id));
  return {
    ...second,
    added: [
      ...first.added.filter((stroke) => !erasedLater.has(stroke.id) && !addedLater.has(stroke.id)),
      ...second.added,
    ],
    erased: [...new Set([...first.erased.filter((id) => !addedLater.has(id)), ...second.erased])],
  };
}

/** 把一次改动补到读出来的几页上；那一页库里还没有就新添一页。 */
export function applyInkChange(pages: SlideInkPage[], change: SlideInkChange): SlideInkPage[] {
  const { added, erased, ...place } = change;
  if (!pages.some((page) => page.id === change.id)) {
    return [...pages, { ...place, strokes: patchStrokes([], added, new Set()) }].sort((a, b) => a.at_ms - b.at_ms);
  }
  const gone = new Set(erased);
  return pages.map((page) =>
    page.id === change.id ? { ...page, strokes: patchStrokes(page.strokes, added, gone) } : page,
  );
}

/** 一笔存下来大约多少字节（和后端存的 JSON 一样紧凑）。 */
export function strokeBytes(stroke: InkStroke): number {
  return JSON.stringify(stroke).length + 1;
}

export function pageBytes(strokes: readonly InkStroke[]): number {
  return strokes.reduce((sum, stroke) => sum + strokeBytes(stroke), 2);
}

const HASH_COLS = 9;
const HASH_ROWS = 8;
const HASH_CELL = 8;
/** 比邻格亮这么多才算「更亮」：白底课件上大片一样白，差一两档是压缩噪点。 */
const HASH_DELTA = 3;

/** 9×8 格平均亮度 → 64 位差值哈希（16 位十六进制）。 */
export function hashFromCells(cells: readonly number[]): string {
  let hex = "";
  let nibble = 0;
  let bits = 0;
  for (let row = 0; row < HASH_ROWS; row += 1) {
    for (let col = 0; col < HASH_COLS - 1; col += 1) {
      const at = row * HASH_COLS + col;
      nibble = (nibble << 1) | (cells[at] > cells[at + 1] + HASH_DELTA ? 1 : 0);
      bits += 1;
      if (bits === 4) {
        hex += nibble.toString(16);
        nibble = 0;
        bits = 0;
      }
    }
  }
  return hex;
}

/** 一张图的指纹；`region` 只取图里那一块（按图自己的像素）。读不出像素时是空串（之后就不比）。 */
export function imageHash(source: CanvasImageSource, region?: Rect): string {
  try {
    const canvas = document.createElement("canvas");
    canvas.width = HASH_COLS * HASH_CELL;
    canvas.height = HASH_ROWS * HASH_CELL;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return "";
    context.imageSmoothingQuality = "high";
    if (region) {
      context.drawImage(source, region.x, region.y, region.w, region.h, 0, 0, canvas.width, canvas.height);
    } else {
      context.drawImage(source, 0, 0, canvas.width, canvas.height);
    }
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    const cells = new Array<number>(HASH_COLS * HASH_ROWS).fill(0);
    for (let y = 0; y < canvas.height; y += 1) {
      for (let x = 0; x < canvas.width; x += 1) {
        const at = (y * canvas.width + x) * 4;
        const luma = 0.299 * data[at] + 0.587 * data[at + 1] + 0.114 * data[at + 2];
        cells[Math.floor(y / HASH_CELL) * HASH_COLS + Math.floor(x / HASH_CELL)] += luma;
      }
    }
    return hashFromCells(cells.map((sum) => sum / (HASH_CELL * HASH_CELL)));
  } catch {
    return "";
  }
}

/** 两个指纹差几位；有一个是空的就当一样（不知道就不提示）。 */
export function hashDistance(a: string, b: string): number {
  if (a.length !== 16 || b.length !== 16) return 0;
  let distance = 0;
  for (let i = 0; i < 16; i += 1) {
    let diff = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (diff) {
      distance += diff & 1;
      diff >>= 1;
    }
  }
  return distance;
}

/** 去掉四边以后剩下的那块。 */
export function insideInsets(width: number, height: number, crop: Insets): Rect {
  return {
    x: crop.left * width,
    y: crop.top * height,
    w: (1 - crop.left - crop.right) * width,
    h: (1 - crop.top - crop.bottom) * height,
  };
}

/** 差到这么多位就说「课件重新截过，笔迹可能对不齐」。 */
export const HASH_MOVED = 10;
/** 差到这么多位，画面上放的已经不是那页课件了（切到讲课的人）。同一页上多放出几行字只差十来位。 */
export const HASH_OTHER = 20;
