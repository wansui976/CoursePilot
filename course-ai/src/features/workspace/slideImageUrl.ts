import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ipc } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";

/**
 * 一张课件页图的地址。页图不是普通 URL——后端要校验这条路径确实登记在该视频名下，
 * 所以走 IPC 取字节再转 object URL。路径是空的（图还没到这台设备上）就不取。
 */
export function useSlideImageUrl(videoId: string, imagePath: string) {
  // 字节走 Query 缓存（staleTime: Infinity）：切 tab 重挂时不再逐张重新走 IPC。
  const { data, error, refetch } = useQuery({
    queryKey: qk.slideImage(videoId, imagePath),
    queryFn: () => ipc.slides.image(videoId, imagePath),
    enabled: imagePath !== "",
    staleTime: Infinity,
    gcTime: 30 * 60_000,
    retry: false,
  });
  return { src: useImageBytesUrl(data), error, refetch };
}

/** 图片字节 → object URL；换图、卸载时撤销旧的。 */
export function useImageBytesUrl(data: ArrayBuffer | undefined): string | null {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!data) return;
    const objectUrl = URL.createObjectURL(
      new Blob([new Uint8Array(data)], { type: "image/jpeg" }),
    );
    setSrc(objectUrl);
    return () => {
      URL.revokeObjectURL(objectUrl);
      setSrc(null);
    };
  }, [data]);
  return src;
}
