import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Check, NotebookPen } from "lucide-react";
import type { Box, Insets } from "@/lib/blackBars";
import {
  hashDistance,
  HASH_OTHER,
  imageHash,
  inkAnchorMs,
  inkAt,
  inkSpans,
  insideInsets,
  NO_INSETS,
  slideAt,
  slideInsets,
  type Rect,
} from "@/lib/ink";
import { inkSaver, useInkSaveError } from "@/lib/inkSaver";
import { ipc, type SlideInkPage } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { formatMs } from "@/lib/time";
import type { Slide } from "@/lib/types";
import { stageTool, useInkPrefs } from "@/stores/inkPrefs";
import { ErrorNote } from "@/ui/ErrorNote";
import { composeInk } from "../workspace/ink/composeInk";
import { InkLassoMenu } from "../workspace/ink/InkLassoMenu";
import { InkStage } from "../workspace/ink/InkStage";
import { InkToolbar } from "../workspace/ink/InkToolbar";
import { decodePicture, slidePicture } from "../workspace/ink/loadPicture";
import { useFingerHint } from "../workspace/ink/useFingerHint";
import { useInkEditor } from "../workspace/ink/useInkEditor";
import { useInkInsert } from "../workspace/ink/useInkInsert";
import { useLasso } from "../workspace/ink/useLasso";
import { useSlideInk } from "../workspace/ink/useSlideInk";
import { StageNotice } from "./StageOverlays";
import { videoHash } from "./videoHash";

const NO_SLIDES: Slide[] = [];

/** 写在哪：画面就是那页课件时写进那页课件（缩略图、大图里都看得到），不然写在这一刻的画面上。 */
interface Place {
  slide: Slide | null;
  /** 新建一份时记下的画面指纹。 */
  hash: string;
  /** 时段里有、但画面上放的已经不是它的那几份：不显示，也擦不到。 */
  hidden: Set<string>;
}

const frameQuery = (videoId: string, atMs: number) => ({
  queryKey: qk.slideInkFrame(videoId, atMs),
  queryFn: () => ipc.slides.captureImage(videoId, atMs),
  staleTime: Infinity,
  retry: false,
});

async function findPlace(
  client: QueryClient,
  video: HTMLVideoElement,
  { videoId, atMs, slides, pages }: { videoId: string; atMs: number; slides: Slide[]; pages: SlideInkPage[] },
): Promise<Place> {
  const active = inkAt(inkSpans(slides, pages), atMs);
  const found = slideAt(slides, atMs);
  const slide = found && found.start_ms <= atMs ? found : null;
  let hashOf = (crop: Insets) => videoHash(video, crop);
  // iPad、Mac 上视频的像素读不出来：请后端截这一帧来比。截不到（边看边传）就只看时段。
  if (!hashOf(NO_INSETS) && (slide || active.length > 0)) {
    const frame = await client.fetchQuery(frameQuery(videoId, atMs)).then(decodePicture).catch(() => null);
    if (frame) hashOf = (crop) => imageHash(frame, insideInsets(frame.naturalWidth, frame.naturalHeight, crop));
  }
  const hidden = new Set(
    active.filter((span) => hashDistance(span.hash, hashOf(span.crop)) >= HASH_OTHER).map((span) => span.page.id),
  );
  if (slide) {
    // 课件是同步来的、图还没到这台设备上：没有图可比，和读不出像素一样只看时段。
    if (slide.image_path === "") return { slide, hash: hashOf(slideInsets(slide)), hidden };
    const picture = await slidePicture(client, videoId, slide.image_path).catch(() => null);
    const hash = picture ? imageHash(picture) : "";
    // 和「该不该叠出来」同一个门槛：要点一条条放出来的课件，停在半页也算这一页。
    if (picture && hashDistance(hash, hashOf(slideInsets(slide))) < HASH_OTHER) return { slide, hash, hidden };
  }
  return { slide: null, hash: hashOf(NO_INSETS), hidden };
}

/**
 * 暂停画面上写：视频停着不动，笔迹直接写在画面上；工具在画面下面那一条里（字幕条的位置），不压画面。
 * 继续播放、拖动就收起。双指放大时后面的视频跟着放大。圈一块可以问 AI、把写的字转成文字。
 */
export function StageInkWriter({
  videoRef,
  videoId,
  atMs,
  box,
  crop,
  filter,
  bar,
  onLeave,
  onDone,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  videoId: string;
  /** 停在哪一刻。 */
  atMs: number;
  box: Box;
  crop: Insets;
  filter?: string;
  /** 画面下面那一条，工具放进去。 */
  bar: HTMLElement | null;
  /** 圈的那块问出去了、要去设置：全屏时得先退出来，不然看不见。 */
  onLeave: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const layerRef = useRef<HTMLDivElement>(null);
  const prefs = useInkPrefs();
  const saveError = useInkSaveError((s) => s.error);
  const fingerHint = useFingerHint();
  const insert = useInkInsert(videoId);
  const ink = useSlideInk(videoId);
  const { pages, ready, read } = ink;
  const slidesQuery = useQuery({ queryKey: qk.slides(videoId), queryFn: () => ipc.slides.list(videoId) });
  const slides = slidesQuery.data ?? NO_SLIDES;
  const loaded = ready && !slidesQuery.isPending;
  const [place, setPlace] = useState<Place | null>(null);
  const [loop, setLoop] = useLasso();

  useEffect(() => {
    layerRef.current?.focus({ preventScroll: true });
  }, []);

  // 只在打开时认一次：写到一半笔迹变了、课件重截了，不换地方。
  const opening = useRef({ slides, read });
  opening.current = { slides, read };
  useEffect(() => {
    const video = videoRef.current;
    if (!loaded || !video) return;
    let stale = false;
    const now = opening.current;
    void findPlace(client, video, { videoId, atMs, slides: now.slides, pages: now.read() }).then((found) => {
      if (!stale) setPlace(found);
    });
    return () => {
      stale = true;
    };
  }, [client, videoRef, videoId, atMs, loaded]);

  // 收起时把放大过的画面放回去。
  useEffect(() => {
    const video = videoRef.current;
    return () => {
      if (video) placeVideo(video, null, null);
    };
  }, [videoRef]);

  /** 这一刻画面上的几份笔迹。 */
  const here = useCallback(
    (all: SlideInkPage[]) =>
      place
        ? inkAt(inkSpans(slides, all), atMs)
            .map((span) => span.page)
            .filter((page) => !place.hidden.has(page.id))
        : [],
    [place, slides, atMs],
  );
  const strokes = useMemo(() => here(pages).flatMap((page) => page.strokes), [here, pages]);
  const editor = useInkEditor(ink, {
    key: atMs,
    pages: () => here(read()),
    target: (all) =>
      place?.slide
        ? all.find((page) => page.anchor === "slide")
        : all
            .filter((page) => page.anchor === "frame")
            .sort((a, b) => Math.abs(a.at_ms - atMs) - Math.abs(b.at_ms - atMs))[0],
    blank: () =>
      place && {
        video_id: videoId,
        anchor: place.slide ? "slide" : "frame",
        at_ms: place.slide ? inkAnchorMs(place.slide) : atMs,
        frame_hash: place.hash,
      },
  });
  const base = useMemo(
    () => ({
      aspect: box.width / box.height,
      onPlace: (rect: Rect, fit: Rect) => {
        if (videoRef.current) placeVideo(videoRef.current, rect, fit);
      },
    }),
    [box.width, box.height, videoRef],
  );

  /** 视频的像素在 iPad、Mac 上读不出来，要图时一律请后端截这一帧。 */
  const frame = async () => decodePicture(await client.fetchQuery(frameQuery(videoId, atMs)));

  function insertIntoNotes() {
    void insert.insert(atMs, async () => composeInk(await frame(), strokes, NO_INSETS));
  }

  const note = editor.full ? t("slideInk.full") : fingerHint.hint ? t("slideInk.fingerHintBelow") : null;
  const inserted = insert.state === "done";
  const stop = (event: React.SyntheticEvent) => event.stopPropagation();
  return (
    <div
      ref={layerRef}
      role="group"
      tabIndex={-1}
      // Android 的返回键先收起写字，再说换页。
      data-system-back-layer=""
      aria-label={
        place?.slide
          ? t("slideInk.writingOnSlide", { page: place.slide.page_no + 1 })
          : t("slideInk.writingOnFrame", { time: formatMs(atMs) })
      }
      className="absolute inset-0 z-20 flex flex-col outline-none"
      // 点画面是播放 / 暂停、双击是全屏：写字时都不传出去。
      onClick={stop}
      onDoubleClick={stop}
      onKeyDown={(event) => {
        if (editor.onHistoryKey(event)) return;
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (loop) setLoop(null);
        else onDone();
      }}
    >
      <InkStage
        base={base}
        filter={filter}
        crop={crop}
        strokes={strokes}
        tool={stageTool(prefs)}
        finger={prefs.finger}
        writable={place != null}
        loop={loop}
        menu={
          loop && (
            <InkLassoMenu
              key={loop.join()}
              videoId={videoId}
              ms={atMs}
              loop={loop}
              strokes={strokes}
              picture={async () => ({ image: await frame(), crop: NO_INSETS })}
              onLeave={onLeave}
            />
          )
        }
        onLoop={setLoop}
        onStroke={editor.addStroke}
        onErase={editor.erase}
        onSwipe={fingerHint.onIdleFinger}
        onPen={fingerHint.onPen}
        onIdleFinger={fingerHint.onIdleFinger}
      />
      {note && <StageNotice align="center">{note}</StageNotice>}
      {bar &&
        createPortal(
          <>
            {(saveError ?? ink.error) != null && (
              <ErrorNote
                className="mx-3 mt-2"
                error={saveError ?? ink.error}
                onRetry={() => void (saveError != null ? inkSaver.flush() : ink.refetch())}
              />
            )}
            {insert.error != null && <ErrorNote className="mx-3 mt-2" error={insert.error} onRetry={insertIntoNotes} />}
            <div className="ca-stage-ink-row">
              <InkToolbar
                canUndo={editor.canUndo}
                canRedo={editor.canRedo}
                onUndo={editor.undo}
                onRedo={editor.redo}
              />
              <span className="ca-stage-ink-actions">
                <button
                  type="button"
                  className="ca-ink-tool"
                  disabled={insert.state === "busy"}
                  onClick={insertIntoNotes}
                  title={t("slideInk.insertFrameTitle")}
                  aria-label={inserted ? t("slideInk.inserted") : t("slideInk.insert")}
                >
                  {inserted ? <Check className="h-4 w-4" /> : <NotebookPen className="h-4 w-4" />}
                </button>
                <button type="button" className="ca-stage-ink-done" onClick={onDone}>
                  {t("slideInk.done")}
                </button>
              </span>
            </div>
          </>,
          bar,
        )}
    </div>
  );
}

/**
 * 双指放大时把后面的视频摆到和笔迹同一个位置。用单独的 `translate` / `scale` 属性，
 * 不碰播放器自己写在 `transform` 里的那句；`fit` 是没放大时的位置。
 */
function placeVideo(video: HTMLVideoElement, rect: Rect | null, fit: Rect | null) {
  const scale = rect && fit ? rect.w / fit.w : 1;
  if (!rect || !fit || scale === 1) {
    for (const name of ["translate", "scale", "transform-origin"]) video.style.removeProperty(name);
    return;
  }
  const { offsetLeft: left, offsetTop: top } = video;
  video.style.setProperty("transform-origin", "0 0");
  video.style.setProperty("scale", String(scale));
  video.style.setProperty(
    "translate",
    `${rect.x + (left - fit.x) * scale - left}px ${rect.y + (top - fit.y) * scale - top}px`,
  );
}
