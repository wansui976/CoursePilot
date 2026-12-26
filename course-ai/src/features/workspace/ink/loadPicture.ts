import type { QueryClient } from "@tanstack/react-query";
import { ipc } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";

/** 图的字节 → 解好码、能画进画布的 `<img>`。 */
export async function decodePicture(bytes: ArrayBuffer): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 一页课件的图（已经读过就用缓存里的）。 */
export async function slidePicture(client: QueryClient, videoId: string, path: string): Promise<HTMLImageElement> {
  return decodePicture(
    await client.fetchQuery({
      queryKey: qk.slideImage(videoId, path),
      queryFn: () => ipc.slides.image(videoId, path),
      staleTime: Infinity,
      retry: false,
    }),
  );
}
