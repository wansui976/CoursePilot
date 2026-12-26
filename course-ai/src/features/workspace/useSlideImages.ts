import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { ipc, type SlideImagesProgress } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import type { Slide } from "@/lib/types";

const missingImages = (slides: readonly Slide[]) => slides.filter((slide) => slide.image_path === "").length;

/**
 * 从别的设备同步过来的课件只有页码、时间和文字，图在打开这一讲时补：本机有视频就从视频里截，
 * 没有就从网盘下（后端 `cmd_ensure_slide_images`）。工作台一打开就开始取，课件面板用的是
 * 同一个查询，不会取两遍。图都在时什么都不做。
 */
export function useSlideImages(videoId: string, enabled = true) {
  const client = useQueryClient();
  const slides = useQuery({ queryKey: qk.slides(videoId), queryFn: () => ipc.slides.list(videoId), enabled });
  const missing = missingImages(slides.data ?? []);
  const images = useQuery({
    // 键里带着还缺几页：补上一部分、或者又同步来几页，就按新的情况再取一次。
    queryKey: qk.slideImages(videoId, missing),
    queryFn: async () => {
      const outcome = await ipc.slides.ensureImages(videoId);
      // 哪怕只补上几页也马上摆出来。
      if (outcome.missing < missing) await client.invalidateQueries({ queryKey: qk.slides(videoId) });
      return outcome;
    },
    enabled: enabled && missing > 0,
    staleTime: 60_000,
    retry: false,
  });
  return { ...images, missing };
}

/** 正在取的那一讲取到第几页了；没在取是空的。 */
export function useSlideImagesProgress(videoId: string, fetching: boolean): SlideImagesProgress | null {
  const [progress, setProgress] = useState<SlideImagesProgress | null>(null);
  useEffect(() => {
    if (!fetching) return;
    const unlisten = listen<SlideImagesProgress>("slide-images:progress", (event) => {
      if (event.payload.videoId === videoId) setProgress(event.payload);
    });
    return () => {
      setProgress(null);
      void unlisten.then((stop) => stop());
    };
  }, [videoId, fetching]);
  return progress;
}
