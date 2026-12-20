import { useEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import {
  backgroundPlaybackSnapshot,
  releasePlayback,
  reportPlayback,
  subscribeBackgroundPlayback,
} from "@/lib/backgroundPlayback";

/** 设置里「后台播放」开没开（设置页改了马上跟着变）。 */
export function useBackgroundPlaybackEnabled(): boolean {
  return useSyncExternalStore(subscribeBackgroundPlayback, backgroundPlaybackSnapshot, () => false);
}

/**
 * 视频页的播放器和小窗都用它报状态（见 lib/backgroundPlayback）：在不在放、标题；
 * 通知栏 / 锁屏的播放暂停按到这个元素上。
 */
export function useBackgroundPlayback(
  ref: RefObject<HTMLMediaElement | null>,
  title: string,
  playing: boolean,
  listen = false,
): void {
  const idRef = useRef<symbol | null>(null);
  if (idRef.current === null) idRef.current = Symbol("player");
  const id = idRef.current;
  useEffect(() => {
    reportPlayback(
      id,
      { title, playing, listen },
      {
        play: () => void ref.current?.play().catch(() => undefined),
        pause: () => ref.current?.pause(),
      },
    );
  }, [id, ref, title, playing, listen]);
  useEffect(() => () => releasePlayback(id), [id]);
}
