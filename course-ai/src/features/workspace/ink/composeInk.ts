import type { InkStroke } from "@/lib/ipc";
import { drawStrokes, inkPalette, type Insets } from "@/lib/ink";

/** 课件图常是 1080p，再大没有必要：插进笔记前还要压到几百 KB。 */
const MAX_EDGE = 2000;

/** 把笔迹画在课件图上，合成一张图（插进笔记用）。原来的课件图不动。 */
export async function composeInk(
  image: HTMLImageElement,
  strokes: readonly InkStroke[],
  crop: Insets,
): Promise<Blob> {
  const scale = Math.min(1, MAX_EDGE / Math.max(image.naturalWidth, image.naturalHeight));
  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("canvas unavailable");
  context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0, width, height);
  drawStrokes(context, strokes, {
    image: { x: 0, y: 0, w: width, h: height },
    crop,
    scale: 1,
    palette: inkPalette(document.documentElement),
  });
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("canvas encode failed"))),
      "image/jpeg",
      0.92,
    ),
  );
}
