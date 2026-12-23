import type { Insets } from "@/lib/blackBars";
import { imageHash, insideInsets } from "@/lib/ink";

/** 视频此刻这一帧的指纹；`crop` 是只看去掉四边以后的那块。读不出像素（没按 CORS 加载）是空串。 */
export function videoHash(video: HTMLVideoElement, crop: Insets): string {
  if (video.readyState < 2 || video.videoWidth <= 0) return "";
  return imageHash(video, insideInsets(video.videoWidth, video.videoHeight, crop));
}
