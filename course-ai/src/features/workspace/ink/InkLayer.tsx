import { useLayoutEffect, useRef, type CSSProperties } from "react";
import type { InkStroke } from "@/lib/ipc";
import { drawStrokes, inkPalette, type Insets } from "@/lib/ink";

/** 缩略图上的笔迹画成这么宽的位图，之后只由浏览器缩放，滚动时不重画。 */
const THUMB_WIDTH = 640;

/** 只看不写的一层笔迹：叠在课件缩略图上，或者播放时叠在画面上。画布和底下的图同宽高比、裁掉的边也一致。 */
export function InkLayer({
  strokes,
  crop,
  aspect,
  width = THUMB_WIDTH,
  className,
  style,
  testId,
}: {
  strokes: readonly InkStroke[];
  crop: Insets;
  /** 底下那张图（裁过黑边以后）的宽高比。 */
  aspect: number;
  /** 位图画多宽。 */
  width?: number;
  className: string;
  style?: CSSProperties;
  testId: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const height = Math.max(1, Math.round(width / aspect));
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return;
    drawStrokes(context, strokes, {
      image: { x: 0, y: 0, w: width, h: height },
      crop,
      scale: 1,
      palette: inkPalette(canvas),
    });
  }, [strokes, crop, aspect, width]);
  return <canvas ref={ref} aria-hidden="true" data-testid={testId} className={className} style={style} />;
}
