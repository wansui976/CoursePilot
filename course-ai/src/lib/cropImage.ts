/** 截图框选（借鉴 Obsidian Media Extended 的区域截图）：选区按画面的比例记（0～1），裁的时候再换成像素。 */

export interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 选区每边至少占画面多少，小于这个当成手抖点了一下。 */
export const MIN_CROP = 0.03;

const clamp = (value: number) => Math.min(1, Math.max(0, value));

/** 拖动的起点和当前点（都是画面里的比例）围出的选区，出界的部分截掉。 */
export function rectBetween(a: { x: number; y: number }, b: { x: number; y: number }): CropRect {
  const x1 = clamp(Math.min(a.x, b.x));
  const y1 = clamp(Math.min(a.y, b.y));
  const x2 = clamp(Math.max(a.x, b.x));
  const y2 = clamp(Math.max(a.y, b.y));
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

export function usableCrop(rect: CropRect | null): rect is CropRect {
  return rect != null && rect.w >= MIN_CROP && rect.h >= MIN_CROP;
}

/** 选区换成原图上的像素框（至少 1 像素，不超出原图）。 */
export function pixelRect(rect: CropRect, width: number, height: number) {
  const sx = Math.min(width - 1, Math.max(0, Math.round(rect.x * width)));
  const sy = Math.min(height - 1, Math.max(0, Math.round(rect.y * height)));
  const sw = Math.max(1, Math.min(width - sx, Math.round(rect.w * width)));
  const sh = Math.max(1, Math.min(height - sy, Math.round(rect.h * height)));
  return { sx, sy, sw, sh };
}

/** 从图里裁出选区，存成 PNG（之后照常走 prepareImage 压缩）。 */
export async function cropImage(blob: Blob, rect: CropRect): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  try {
    const { sx, sy, sw, sh } = pixelRect(rect, bitmap.width, bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = sw;
    canvas.height = sh;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("canvas unavailable");
    context.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((out) => (out ? resolve(out) : reject(new Error("crop failed"))), "image/png"),
    );
  } finally {
    bitmap.close();
  }
}
