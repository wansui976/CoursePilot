import type { QueryClient } from "@tanstack/react-query";
import type { HandoutInk, SlideInkPage } from "@/lib/ipc";
import { inkBySlide, inkOutlines, inkPalette, slideInsets } from "@/lib/ink";
import type { Slide } from "@/lib/types";
import { slidePicture } from "./loadPicture";

/**
 * 讲义要带上的手写：每页的笔画算成矢量轮廓，后端盖在课件图上，打印出来不发虚。
 * 轮廓按画面比例算，要先看一眼那页课件图多大；图读不出来的那页就不带。
 */
export async function handoutInk(
  client: QueryClient,
  videoId: string,
  slides: readonly Slide[],
  pages: readonly SlideInkPage[],
): Promise<HandoutInk[]> {
  const bySlide = inkBySlide(slides, pages);
  const palette = inkPalette(document.documentElement);
  const out: HandoutInk[] = [];
  for (const slide of slides) {
    const strokes = (bySlide.get(slide.id) ?? []).flatMap((page) => page.strokes);
    if (strokes.length === 0 || slide.image_path === "") continue;
    const image = await slidePicture(client, videoId, slide.image_path).catch(() => null);
    if (!image || image.naturalWidth <= 0 || image.naturalHeight <= 0) continue;
    const size = { w: image.naturalWidth, h: image.naturalHeight };
    out.push({ slide_id: slide.id, ...inkOutlines(strokes, size, slideInsets(slide), palette) });
  }
  return out;
}
