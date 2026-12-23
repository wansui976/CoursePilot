import { useLayoutEffect, type RefObject } from "react";
import { usePlayer } from "@/stores/player";

const EVENTS = [
  "playing",
  "pause",
  "seeking",
  "seeked",
  "ratechange",
  "timeupdate",
  "waiting",
  "loadedmetadata",
  "loadeddata",
];

/**
 * 按媒体时钟安排下一个边界（下一句字幕、下一页课件的笔迹），避免 WebView 的低频 timeupdate 漏掉短的。
 * 播放、变速、跳转和缓冲恢复都会重新校时，暂停时不轮询。
 *
 * `sync` 收到现在的毫秒数，回下一个边界在哪一刻（没有就回 Infinity）；要用 `useCallback` 稳住，
 * 它变了就马上再叫一次。不需要的时候传 null。`mountKey` 是 `<video>` 重挂用的 key。
 */
export function useMediaBoundary(
  ref: RefObject<HTMLVideoElement | null>,
  sync: ((ms: number, media: HTMLVideoElement) => number) | null,
  mountKey: string,
) {
  useLayoutEffect(() => {
    const media = ref.current;
    if (!media || !sync) return;
    let timer: number | undefined;
    const run = () => {
      window.clearTimeout(timer);
      const ms = media.readyState || media.currentTime ? media.currentTime * 1000 : usePlayer.getState().currentMs;
      const boundary = sync(ms, media);
      if (!media.paused && !media.seeking && media.readyState >= 3 && Number.isFinite(boundary)) {
        timer = window.setTimeout(run, Math.max(12, (boundary - ms) / Math.max(0.1, media.playbackRate)));
      }
    };
    EVENTS.forEach((name) => media.addEventListener(name, run));
    run();
    return () => {
      window.clearTimeout(timer);
      EVENTS.forEach((name) => media.removeEventListener(name, run));
    };
  }, [ref, sync, mountKey]);
}
