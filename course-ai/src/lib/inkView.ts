import type { Rect } from "@/lib/ink";

/** 大图的摆法：先把课件整张放进舞台，再按双指缩放的倍数和位移摆。 */
export interface InkView {
  scale: number;
  /** 图的中心离舞台中心多远（CSS 像素）。 */
  dx: number;
  dy: number;
}

export const FIT_VIEW: InkView = { scale: 1, dx: 0, dy: 0 };
export const MAX_ZOOM = 5;

/** 整张放得下的大小（四边留 `pad`），不放大小图以外的限制。 */
export function fitSize(stage: { w: number; h: number }, aspect: number, pad: number) {
  const w = Math.max(1, stage.w - pad * 2);
  const h = Math.max(1, stage.h - pad * 2);
  return w / h > aspect ? { w: h * aspect, h } : { w, h: w / aspect };
}

export function imageRect(stage: { w: number; h: number }, aspect: number, pad: number, view: InkView): Rect {
  const fit = fitSize(stage, aspect, pad);
  const w = fit.w * view.scale;
  const h = fit.h * view.scale;
  return { x: stage.w / 2 + view.dx - w / 2, y: stage.h / 2 + view.dy - h / 2, w, h };
}

/** 缩放限在 1～5 倍；放大时图边不许拖进舞台里面，比舞台小的那个方向就居中。 */
export function clampView(stage: { w: number; h: number }, aspect: number, pad: number, view: InkView): InkView {
  const scale = Math.min(MAX_ZOOM, Math.max(1, view.scale));
  if (scale <= 1) return FIT_VIEW;
  const fit = fitSize(stage, aspect, pad);
  const slackX = Math.max(0, (fit.w * scale - stage.w) / 2 + pad);
  const slackY = Math.max(0, (fit.h * scale - stage.h) / 2 + pad);
  return {
    scale,
    dx: Math.min(slackX, Math.max(-slackX, view.dx)),
    dy: Math.min(slackY, Math.max(-slackY, view.dy)),
  };
}

/** 以舞台上的 (x, y) 为中心放大到 `scale`：那一点下面的内容不动。 */
export function zoomAt(stage: { w: number; h: number }, view: InkView, scale: number, x: number, y: number): InkView {
  const next = Math.min(MAX_ZOOM, Math.max(1, scale));
  const ratio = next / view.scale;
  const cx = x - stage.w / 2;
  const cy = y - stage.h / 2;
  return { scale: next, dx: cx - (cx - view.dx) * ratio, dy: cy - (cy - view.dy) * ratio };
}
