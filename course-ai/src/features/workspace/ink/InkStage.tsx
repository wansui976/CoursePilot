import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type { InkStroke } from "@/lib/ipc";
import {
  drawStrokes,
  frameRect,
  inkPalette,
  inkPoint,
  isLoop,
  loopPoints,
  newStrokeId,
  pointsRect,
  pushInkPoint,
  pushLoopPoint,
  strokesTouched,
  type InkLoop,
  type Insets,
  type Rect,
} from "@/lib/ink";
import { clampView, FIT_VIEW, fitSize, imageRect, zoomAt, type InkView } from "@/lib/inkView";
import type { StageTool } from "@/stores/inkPrefs";

/** 课件图四边留的空，图边上的字写得出头。 */
const PAD = 12;
/** 画布最多按 2 倍屏画：iPad Pro 3 倍没必要，两张画布要占几十 MB。 */
const MAX_DPR = 2;
/** 橡皮半径（CSS 像素）。 */
const ERASER_RADIUS = 9;
/** 触控笔离开这么久以内的触摸当手掌。 */
const PALM_MS = 500;
/** 单指横着划过这么远翻页。 */
const SWIPE_PX = 56;
/** 圈旁边那条操作离圈、离舞台边多远。 */
const MENU_GAP = 10;
const MENU_EDGE = 8;
/** 触控笔的橡皮头按下时 `buttons` 里的那一位。 */
const ERASER_BUTTON = 32;

type Gesture =
  | { kind: "draw"; pointer: number; touch: boolean; stroke: InkStroke }
  | { kind: "erase"; pointer: number; touch: boolean; last: number[]; gone: Set<string> }
  | { kind: "lasso"; pointer: number; touch: boolean; loop: number[] }
  | { kind: "pan"; pointer: number; x: number; y: number; view: InkView; moved: boolean }
  | { kind: "pinch"; distance: number; x: number; y: number; view: InkView };

/** 底下铺的是什么：一张课件图；或者已经摆在后面的视频画面，正好占满这块地方，放大、挪动时由 `onPlace` 跟着摆。 */
export type InkBase =
  | { src: string | null; alt: string; onImage: (image: HTMLImageElement) => void }
  | { aspect: number; onPlace: (rect: Rect, fit: Rect) => void };

/**
 * 写字的地方：课件图铺在底下，上面两张画布——下层是写完的笔画，上层只画正在写的这一笔，
 * 写字时每帧只重画上层。只有触控笔和鼠标落笔；手指翻页、缩放，打开「用手指写」才落笔。
 *
 * 拿着「圈一块」时划一圈就圈住一块（手指也行，圈完不留墨）：圈外压暗，`menu` 摆在圈旁边、
 * 跟着放大挪动走。
 */
export function InkStage({
  base,
  filter,
  crop,
  strokes,
  tool,
  finger,
  writable,
  loop = null,
  menu,
  onLoop,
  onStroke,
  onErase,
  onSwipe,
  onPen,
  onIdleFinger,
}: {
  base: InkBase;
  /** 底下的画面套了滤镜（黑板主题下变暗）时笔迹跟着套，墨色才不会沉进黑底里。 */
  filter?: string;
  crop: Insets;
  strokes: readonly InkStroke[];
  tool: StageTool;
  /** 手指也落笔。 */
  finger: boolean;
  /** 笔迹还没读出来时不落笔、不擦。 */
  writable: boolean;
  /** 圈住的那一块；没圈是空的。 */
  loop?: InkLoop | null;
  /** 对圈住的那一块能做什么。 */
  menu?: ReactNode;
  /** 圈好一块；点了一下（没圈成）是取消。 */
  onLoop: (loop: InkLoop | null) => void;
  /** 写完一笔；收下了返回真（写满了就不收）。 */
  onStroke: (stroke: InkStroke) => boolean;
  onErase: (ids: string[]) => void;
  onSwipe: (direction: -1 | 1) => void;
  /** 用了触控笔。 */
  onPen: () => void;
  /** 手指想写字（在图上划了一道，又不是翻页）但没开「用手指写」。 */
  onIdleFinger: () => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const inkRef = useRef<HTMLCanvasElement>(null);
  const liveRef = useRef<HTMLCanvasElement>(null);
  const loopRef = useRef<SVGSVGElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [imageAspect, setImageAspect] = useState<number | null>(null);
  const picture = "src" in base ? base : null;
  const src = picture?.src ?? null;
  const aspect = "aspect" in base ? base.aspect : imageAspect;
  const pad = picture ? PAD : 0;
  const view = useRef<InkView>(FIT_VIEW);
  const gesture = useRef<Gesture | null>(null);
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const lastPen = useRef(-Infinity);
  const frame = useRef(0);
  const dirty = useRef({ ink: false, live: false });
  // 刚写完、刚擦掉的，`strokes` 要晚一拍才更新：先按已经改好的画，中间不闪一下。
  const settling = useRef({ added: [] as InkStroke[], gone: new Set<string>() });

  const onPlace = "onPlace" in base ? base.onPlace : null;
  const latest = useRef({ strokes, crop, size, aspect, pad, onPlace, loop });
  latest.current = { strokes, crop, size, aspect, pad, onPlace, loop };

  const place = useCallback((): Rect | null => {
    const { size: stage, aspect: ratio, pad: margin } = latest.current;
    if (!ratio || stage.w <= 0 || stage.h <= 0) return null;
    return imageRect(stage, ratio, margin, view.current);
  }, []);

  const paint = useCallback(() => {
    frame.current = 0;
    const rect = place();
    const image = imageRef.current;
    const {
      crop: insets,
      strokes: all,
      size: stage,
      aspect: ratio,
      pad: margin,
      onPlace: placed,
      loop: chosen,
    } = latest.current;
    if (!rect || !ratio) return;
    placed?.(rect, imageRect(stage, ratio, margin, FIT_VIEW));
    if (image) {
      const fit = fitSize(stage, ratio, margin);
      image.style.width = `${fit.w}px`;
      image.style.height = `${fit.h}px`;
      image.style.transform = `translate(${rect.x}px, ${rect.y}px) scale(${view.current.scale})`;
      image.style.visibility = "visible";
    }
    const scale = pixelRatio();
    const current = gesture.current;
    if (dirty.current.ink && inkRef.current) {
      const context = clear(inkRef.current);
      const { added, gone } = settling.current;
      const erasing = current?.kind === "erase" ? current.gone : null;
      if (context) {
        const shown = [...all, ...added].filter((stroke) => !gone.has(stroke.id) && !erasing?.has(stroke.id));
        drawStrokes(context, shown, {
          image: rect,
          crop: insets,
          scale,
          palette: inkPalette(inkRef.current),
        });
      }
    }
    if (dirty.current.live && liveRef.current) {
      const context = clear(liveRef.current);
      if (context && current?.kind === "draw") {
        drawStrokes(context, [current.stroke], {
          image: rect,
          crop: insets,
          scale,
          palette: inkPalette(liveRef.current),
          live: true,
        });
      }
    }
    dirty.current = { ink: false, live: false };

    const drawing = current?.kind === "lasso" ? current.loop : null;
    const points = loopPoints(rect, insets, drawing ?? chosen ?? []);
    if (loopRef.current) drawLoop(loopRef.current, rect, points, drawing == null);
    if (menuRef.current) placeMenu(menuRef.current, stage, drawing ? [] : points);
  }, [place]);

  const repaint = useCallback(
    (what: "ink" | "live" | "both") => {
      if (what !== "live") dirty.current.ink = true;
      if (what !== "ink") dirty.current.live = true;
      if (frame.current === 0) frame.current = requestAnimationFrame(paint);
    },
    [paint],
  );

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const measure = () => {
      const w = stage.clientWidth;
      const h = stage.clientHeight;
      setSize((current) => (current.w === w && current.h === h ? current : { w, h }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  // 换了底图：回到整张放得下的样子。（换页时整个组件重挂。）
  useLayoutEffect(() => {
    view.current = FIT_VIEW;
    gesture.current = null;
    setImageAspect(null);
  }, [src]);

  // 画布大小跟着舞台走；改大小会清空画布，所以在同一次提交里马上重画，不等下一帧。
  useLayoutEffect(() => {
    const scale = pixelRatio();
    for (const canvas of [inkRef.current, liveRef.current]) {
      if (!canvas) continue;
      canvas.width = Math.max(1, Math.round(size.w * scale));
      canvas.height = Math.max(1, Math.round(size.h * scale));
    }
    if (aspect) view.current = clampView(size, aspect, pad, view.current);
    dirty.current = { ink: true, live: true };
    paint();
  }, [size, aspect, pad, paint]);

  // 写完的笔画变了（写了一笔、擦掉、撤销）：这一帧就画上。
  useLayoutEffect(() => {
    const ids = new Set(strokes.map((stroke) => stroke.id));
    const { added, gone } = settling.current;
    settling.current = {
      added: added.filter((stroke) => !ids.has(stroke.id)),
      gone: new Set([...gone].filter((id) => ids.has(id))),
    };
    dirty.current.ink = true;
    paint();
  }, [strokes, crop, paint]);

  // 圈好、取消，或者旁边那条操作变高了（认出了字）：重摆一次。
  const hasMenu = menu != null;
  useLayoutEffect(() => {
    paint();
    const box = menuRef.current;
    if (!hasMenu || !box || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => repaint("live"));
    observer.observe(box);
    return () => observer.disconnect();
  }, [loop, hasMenu, paint, repaint]);

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  // 滚轮：按住 Ctrl（触控板双指捏合也是这样报的）缩放，放大以后滚动是平移。
  // iPad 上触控笔的触摸默认会触发选中、双击放大，要在非 passive 的监听里拦掉。
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    // 圈旁边那条操作自己要点、要滚，不归舞台管。
    const onMenu = (event: Event) => menuRef.current?.contains(event.target as Node) === true;
    const onWheel = (event: WheelEvent) => {
      if (onMenu(event)) return;
      const { size: box, aspect: ratio, pad: margin } = latest.current;
      if (!ratio) return;
      if (!event.ctrlKey && view.current.scale <= 1) return;
      event.preventDefault();
      if (event.ctrlKey) {
        const bounds = stage.getBoundingClientRect();
        view.current = zoomAt(
          box,
          view.current,
          view.current.scale * Math.exp(-event.deltaY * 0.01),
          event.clientX - bounds.left,
          event.clientY - bounds.top,
        );
      } else {
        view.current = {
          ...view.current,
          dx: view.current.dx - event.deltaX,
          dy: view.current.dy - event.deltaY,
        };
      }
      view.current = clampView(box, ratio, margin, view.current);
      repaint("both");
    };
    const stop = (event: TouchEvent) => {
      if (event.cancelable && !onMenu(event)) event.preventDefault();
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    stage.addEventListener("touchstart", stop, { passive: false });
    stage.addEventListener("touchmove", stop, { passive: false });
    return () => {
      stage.removeEventListener("wheel", onWheel);
      stage.removeEventListener("touchstart", stop);
      stage.removeEventListener("touchmove", stop);
    };
  }, [repaint]);

  function local(event: { clientX: number; clientY: number }) {
    const bounds = stageRef.current!.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }

  /** 双指：两指中点跟着手走，两指间距决定倍数。 */
  function startPinch() {
    const [a, b] = [...touches.current.values()];
    gesture.current = {
      kind: "pinch",
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
      view: view.current,
    };
    repaint("both");
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const at = local(event);
    const touch = event.pointerType === "touch";
    if (event.pointerType === "pen") {
      lastPen.current = event.timeStamp;
      onPen();
    }
    if (touch) {
      // 正在用笔写、或刚写完：屏幕上的触摸是手掌。
      const busy = gesture.current != null && "touch" in gesture.current && !gesture.current.touch;
      if (busy || event.timeStamp - lastPen.current < PALM_MS) return;
      touches.current.set(event.pointerId, at);
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 测试环境、旧 WebKit 不支持也无妨。
    }
    if (touch && touches.current.size === 2) {
      // 第二根手指放下来是要缩放，刚才那半笔不算。
      startPinch();
      return;
    }
    if (touch && touches.current.size > 2) return;
    if (touch && !finger && tool.kind !== "lasso") {
      gesture.current = { kind: "pan", pointer: event.pointerId, x: at.x, y: at.y, view: view.current, moved: false };
      return;
    }
    // 已经有一支笔在写，另一个指针不插进来；手指（多半是先搭上来的手掌）正写着时让笔接过去，那半笔作废。
    const writing = gesture.current;
    if (writing && "touch" in writing && (touch || !writing.touch)) return;
    const rect = place();
    if (!rect) return;
    const point = inkPoint(rect, crop, at.x, at.y, pressureOf(event));
    const erasing = tool.kind === "eraser" || (event.buttons & ERASER_BUTTON) !== 0;
    if (!erasing && tool.kind === "lasso") {
      // 从图外面起笔也行：贴着图边的东西多半要这样圈。
      gesture.current = { kind: "lasso", pointer: event.pointerId, touch, loop: point.slice(0, 2) };
      repaint("live");
      return;
    }
    if (!writable) return;
    // 图外面落笔不算（点空白处不留一个点）。
    if (at.x < rect.x || at.y < rect.y || at.x > rect.x + rect.w || at.y > rect.y + rect.h) return;
    if (erasing || tool.kind === "lasso") {
      gesture.current = { kind: "erase", pointer: event.pointerId, touch, last: point, gone: new Set() };
      repaint("live");
      eraseTo(point);
      return;
    }
    gesture.current = {
      kind: "draw",
      pointer: event.pointerId,
      touch,
      stroke: {
        id: newStrokeId(),
        tool: tool.kind,
        color: tool.color,
        size: tool.size,
        pts: [...point],
      },
    };
    repaint("live");
  }

  function eraseTo(point: number[]) {
    const current = gesture.current;
    const rect = place();
    if (current?.kind !== "erase" || !rect) return;
    const frameWidth = rect.w / (1 - crop.left - crop.right);
    const frameAspect = frameWidth / (rect.h / (1 - crop.top - crop.bottom));
    const hits = strokesTouched(
      strokes.filter((stroke) => !current.gone.has(stroke.id)),
      current.last,
      point,
      (ERASER_RADIUS / frameWidth) * 1000,
      frameAspect,
    );
    current.last = point;
    if (hits.length === 0) return;
    for (const id of hits) current.gone.add(id);
    repaint("ink");
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType === "pen") lastPen.current = event.timeStamp;
    const current = gesture.current;
    if (touches.current.has(event.pointerId)) touches.current.set(event.pointerId, local(event));
    if (!current) return;
    const { size: box, aspect: ratio } = latest.current;
    if (current.kind === "pinch") {
      const [a, b] = [...touches.current.values()];
      if (!a || !b || !ratio) return;
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      const zoomed = zoomAt(box, current.view, current.view.scale * (distance / current.distance), current.x, current.y);
      view.current = clampView(box, ratio, pad, {
        ...zoomed,
        dx: zoomed.dx + (a.x + b.x) / 2 - current.x,
        dy: zoomed.dy + (a.y + b.y) / 2 - current.y,
      });
      repaint("both");
      return;
    }
    if (current.pointer !== event.pointerId) return;
    if (current.kind === "pan") {
      const at = local(event);
      const dx = at.x - current.x;
      const dy = at.y - current.y;
      if (Math.hypot(dx, dy) > 6) current.moved = true;
      if (current.view.scale > 1 && ratio) {
        view.current = clampView(box, ratio, pad, {
          ...current.view,
          dx: current.view.dx + dx,
          dy: current.view.dy + dy,
        });
        repaint("both");
      }
      return;
    }
    const rect = place();
    if (!rect) return;
    for (const sample of samplesOf(event)) {
      const at = local(sample);
      const point = inkPoint(rect, crop, at.x, at.y, pressureOf(sample));
      if (current.kind === "erase") eraseTo(point);
      else if (current.kind === "lasso") pushLoopPoint(current.loop, point);
      else pushInkPoint(current.stroke.pts, point);
    }
    if (current.kind !== "erase") repaint("live");
  }

  function finish(event: ReactPointerEvent<HTMLDivElement>, canceled: boolean) {
    touches.current.delete(event.pointerId);
    const current = gesture.current;
    if (!current) return;
    if (current.kind === "pinch") {
      // 抬起一根手指：剩下那根不接着写、也不翻页，等它也抬起来。
      if (touches.current.size < 2) gesture.current = null;
      return;
    }
    if (current.pointer !== event.pointerId) return;
    gesture.current = null;
    if (current.kind === "pan") {
      if (canceled || !current.moved || current.view.scale > 1) return;
      const at = local(event);
      const dx = at.x - current.x;
      if (Math.abs(dx) > SWIPE_PX && Math.abs(dx) > Math.abs(at.y - current.y) * 1.5) {
        onSwipe(dx < 0 ? 1 : -1);
      } else {
        onIdleFinger();
      }
      return;
    }
    if (current.kind === "lasso") {
      const rect = place();
      const area = rect && frameRect(rect, crop);
      onLoop(!canceled && area && isLoop(current.loop, area.w / area.h) ? current.loop : null);
      repaint("live");
      return;
    }
    if (current.kind === "erase") {
      if (current.gone.size > 0) {
        for (const id of current.gone) settling.current.gone.add(id);
        onErase([...current.gone]);
      }
      repaint("ink");
      return;
    }
    // 系统把触摸收走（来电话、切 App 的手势）：手指那笔作废；笔写的留下，丢字比多一笔更糟。
    if (canceled && current.touch) {
      repaint("live");
      return;
    }
    if (onStroke(current.stroke)) settling.current.added.push(current.stroke);
    repaint("both");
  }

  return (
    <div
      ref={stageRef}
      data-testid="ink-stage"
      data-tool={tool.kind}
      className="ca-ink-stage"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => finish(event, false)}
      onPointerCancel={(event) => finish(event, true)}
      onContextMenu={(event) => event.preventDefault()}
    >
      {picture && src && (
        <img
          ref={imageRef}
          src={src}
          alt={picture.alt}
          draggable={false}
          className="ca-ink-image"
          onLoad={(event) => {
            const image = event.currentTarget;
            if (image.naturalWidth <= 0 || image.naturalHeight <= 0) return;
            setImageAspect(image.naturalWidth / image.naturalHeight);
            picture.onImage(image);
          }}
        />
      )}
      <canvas ref={inkRef} aria-hidden="true" className="ca-ink-canvas" style={{ filter }} data-testid="ink-canvas" />
      <canvas ref={liveRef} aria-hidden="true" className="ca-ink-canvas" style={{ filter }} />
      <svg ref={loopRef} aria-hidden="true" className="ca-ink-loop">
        <path className="ca-ink-loop-shade" />
        <path className="ca-ink-loop-halo" />
        <path className="ca-ink-loop-line" />
      </svg>
      {menu != null && (
        <div
          ref={menuRef}
          className="ca-ink-pop"
          onPointerDown={(event) => event.stopPropagation()}
          onPointerMove={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
        >
          {menu}
        </div>
      )}
    </div>
  );
}

/** 圈的那道线；圈好了把圈外压暗，只剩圈里是亮的。 */
function drawLoop(svg: SVGSVGElement, image: Rect, points: [number, number][], done: boolean) {
  const line = points.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`).join("");
  const outline = line && done ? `${line}Z` : line;
  const [shade, ...lines] = svg.children;
  const { x, y, w, h } = image;
  shade.setAttribute("d", outline && done ? `M${x} ${y}h${w}v${h}h${-w}Z${outline}` : "");
  for (const path of lines) path.setAttribute("d", outline);
}

/** 摆在圈上面，放不下摆下面；都放不下就贴着舞台底边。没有圈（正在重新圈）时先藏着。 */
function placeMenu(menu: HTMLElement, stage: { w: number; h: number }, points: [number, number][]) {
  const box = pointsRect(points);
  menu.style.visibility = box ? "visible" : "hidden";
  if (!box) return;
  const w = menu.offsetWidth;
  const h = menu.offsetHeight;
  const left = Math.max(MENU_EDGE, Math.min(box.x + box.w / 2 - w / 2, stage.w - w - MENU_EDGE));
  let top = box.y - h - MENU_GAP;
  if (top < MENU_EDGE) top = box.y + box.h + MENU_GAP;
  top = Math.max(MENU_EDGE, Math.min(top, stage.h - h - MENU_EDGE));
  menu.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
}

function pixelRatio() {
  return Math.min(MAX_DPR, window.devicePixelRatio || 1);
}

function clear(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, canvas.width, canvas.height);
  return context;
}

/** 一帧里合并掉的那些点（手写笔一秒 240 个），笔迹才顺；不支持时就这一个点。 */
function samplesOf(event: ReactPointerEvent): { clientX: number; clientY: number; pressure: number; pointerType: string }[] {
  const native = event.nativeEvent;
  const merged = typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : [];
  return merged.length > 0 ? merged : [native];
}

/** 只有触控笔的压力是真的；鼠标、手指一律按中间值，粗细由速度模拟。 */
function pressureOf(event: { pressure: number; pointerType: string }): number {
  return event.pointerType === "pen" && event.pressure > 0 ? event.pressure : 0.5;
}
