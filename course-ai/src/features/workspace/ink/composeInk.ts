import type { InkStroke } from "@/lib/ipc";
import {
  drawStrokes,
  inkPalette,
  loopRegion,
  NO_INSETS,
  strokesBox,
  type InkLoop,
  type Insets,
} from "@/lib/ink";

/** 课件图常是 1080p，再大没有必要：插进笔记前还要压到几百 KB。 */
const MAX_EDGE = 2000;
/** 圈出来的一小块放大到这么大：字太小模型认不清，插进笔记也看不清。 */
const MIN_EDGE = 800;
const MAX_UPSCALE = 2;
/** 只画手写时整个画面按这么宽画，字大约几十像素高；圈得大就缩到长边不超过 `INK_EDGE`。 */
const INK_FRAME = 2400;
const INK_EDGE = 1600;
const INK_PAD = 24;

/** 把笔迹画在课件图上，合成一张图（插进笔记、问 AI 用）；给了圈就只要圈里那一块。原来的课件图不动。 */
export async function composeInk(
  image: HTMLImageElement,
  strokes: readonly InkStroke[],
  crop: Insets,
  loop?: InkLoop,
): Promise<Blob> {
  const { naturalWidth: w, naturalHeight: h } = image;
  const part = loop ? loopRegion({ w, h }, crop, loop) : { x: 0, y: 0, w, h };
  const edge = Math.max(part.w, part.h);
  const scale = loop && edge < MIN_EDGE ? Math.min(MAX_UPSCALE, MIN_EDGE / edge) : Math.min(1, MAX_EDGE / edge);
  const { canvas, context } = blank(part.w * scale, part.h * scale);
  const place = { x: -part.x * scale, y: -part.y * scale, w: w * scale, h: h * scale };
  context.imageSmoothingQuality = "high";
  context.drawImage(image, place.x, place.y, place.w, place.h);
  drawStrokes(context, strokes, {
    image: place,
    crop,
    scale: 1,
    palette: inkPalette(document.documentElement),
  });
  return toBlob(canvas, "image/jpeg");
}

/** 只有手写、没有课件的白底黑字图，拿去认字。`aspect` 是原视频画面的宽高比。 */
export async function composeHandwriting(strokes: readonly InkStroke[], aspect: number): Promise<Blob> {
  const box = strokesBox(strokes, aspect);
  if (!box) throw new Error("no strokes");
  const height = INK_FRAME / aspect;
  const scale = Math.min(1, INK_EDGE / Math.max(box.w * INK_FRAME, box.h * height));
  const frame = { w: INK_FRAME * scale, h: height * scale };
  const { canvas, context } = blank(box.w * frame.w + INK_PAD * 2, box.h * frame.h + INK_PAD * 2);
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  drawStrokes(context, strokes, {
    image: { x: INK_PAD - box.x * frame.w, y: INK_PAD - box.y * frame.h, ...frame },
    crop: NO_INSETS,
    scale: 1,
    palette: () => "#000",
  });
  return toBlob(canvas, "image/png");
}

function blank(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("canvas unavailable");
  return { canvas, context };
}

function toBlob(canvas: HTMLCanvasElement, type: "image/jpeg" | "image/png"): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("canvas encode failed"))), type, 0.92),
  );
}
