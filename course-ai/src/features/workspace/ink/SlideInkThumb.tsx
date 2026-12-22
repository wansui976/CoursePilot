import { useLayoutEffect, useRef } from "react";
import type { InkStroke } from "@/lib/ipc";
import { drawStrokes, inkPalette, type Insets } from "@/lib/ink";

/** 缩略图上的笔迹画成这么宽的位图，之后只由浏览器缩放，滚动时不重画。 */
const THUMB_WIDTH = 640;

/** 叠在课件缩略图上的笔迹。画布和图同宽高比、同样 object-cover，裁掉的边也一致。 */
export function SlideInkThumb({
  strokes,
  crop,
  aspect,
  className,
}: {
  strokes: readonly InkStroke[];
  crop: Insets;
  /** 课件图的宽高比。 */
  aspect: number;
  className: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const height = Math.max(1, Math.round(THUMB_WIDTH / aspect));
    canvas.width = THUMB_WIDTH;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return;
    drawStrokes(context, strokes, {
      image: { x: 0, y: 0, w: THUMB_WIDTH, h: height },
      crop,
      scale: 1,
      palette: inkPalette(canvas),
    });
  }, [strokes, crop, aspect]);
  return <canvas ref={ref} aria-hidden="true" data-testid="slide-ink-thumb" className={className} />;
}
