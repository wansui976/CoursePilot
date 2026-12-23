import { useCallback, useMemo, useRef, useState, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Box, Insets } from "@/lib/blackBars";
import {
  hashDistance,
  HASH_OTHER,
  inkAt,
  inkSpans,
  nextInkEdge,
  type InkSpan,
} from "@/lib/ink";
import { ipc } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { InkLayer } from "../workspace/ink/InkLayer";
import { useSlideInk } from "../workspace/ink/useSlideInk";
import { useMediaBoundary } from "./useMediaBoundary";
import { videoHash } from "./videoHash";

/** 多久看一眼画面上放的还是不是那页课件。 */
const LOOK_EVERY_MS = 1000;
const NOTHING: InkSpan[] = [];

/**
 * 播放时叠在画面上的手写：放到写过的那页课件（在它的出现时段里），笔迹跟着露出来；只写在
 * 画面上的，只在那一刻前后两秒露出来。镜头切到讲课的人时先收起，切回课件再露出来。
 */
export function StageInk({
  videoRef,
  videoId,
  mountKey,
  box,
  crop,
  filter,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  videoId: string;
  mountKey: string;
  /** 画面在屏幕上占多大（裁过黑边以后）。 */
  box: Box;
  crop: Insets;
  /** 画面套的滤镜（黑板主题下变暗）：笔迹跟着套，墨色才不会沉进黑底里。 */
  filter?: string;
}) {
  const { pages } = useSlideInk(videoId);
  const slides = useQuery({ queryKey: qk.slides(videoId), queryFn: () => ipc.slides.list(videoId) });
  const spans = useMemo(
    () => (slides.isPending ? NOTHING : inkSpans(slides.data ?? [], pages.filter((page) => page.strokes.length > 0))),
    [slides.isPending, slides.data, pages],
  );
  const [shown, setShown] = useState(NOTHING);
  const look = useRef({ at: -Infinity, ids: "", shown: "" });

  const sync = useCallback(
    (ms: number, video: HTMLVideoElement) => {
      const active = inkAt(spans, ms);
      const ids = active.map((span) => span.page.id).join();
      const last = look.current;
      // 跳转还没到、这一帧还没画出来：看不了，先照上一眼的来。
      const blind = video.seeking || video.readyState < 2;
      if (!blind && (ids !== last.ids || Math.abs(ms - last.at) >= LOOK_EVERY_MS)) {
        const visible = active.filter(
          (span) => !span.hash || hashDistance(span.hash, videoHash(video, span.crop)) < HASH_OTHER,
        );
        look.current = { at: ms, ids, shown: visible.map((span) => span.page.id).join() };
      }
      const seen = new Set(look.current.shown.split(","));
      const next = active.filter((span) => seen.has(span.page.id));
      setShown((now) => (now.length === next.length && now.every((span, i) => span === next[i]) ? now : next));
      return nextInkEdge(spans, ms);
    },
    [spans],
  );
  useMediaBoundary(videoRef, spans.length > 0 ? sync : null, mountKey);

  const strokes = useMemo(
    () => (spans.length > 0 ? shown.flatMap((span) => span.page.strokes) : []),
    [spans.length, shown],
  );
  if (strokes.length === 0) return null;
  return (
    <InkLayer
      testId="stage-ink"
      strokes={strokes}
      crop={crop}
      aspect={box.width / box.height}
      width={Math.round(box.width * Math.min(2, window.devicePixelRatio || 1))}
      className="pointer-events-none absolute inset-0 h-full w-full"
      style={{ filter }}
    />
  );
}
