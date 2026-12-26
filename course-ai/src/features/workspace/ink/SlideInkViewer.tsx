import { useMemo, useRef, useState, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Check, ChevronLeft, ChevronRight, NotebookPen, X } from "lucide-react";
import { ipc, type InkStroke, type SlideInkPage } from "@/lib/ipc";
import {
  hashDistance,
  HASH_MOVED,
  imageHash,
  inkAnchorMs,
  inkBySlide,
  NO_INSETS,
  slideAt,
  slideInsets,
  type InkLoop,
} from "@/lib/ink";
import { inkSaver, useInkSaveError } from "@/lib/inkSaver";
import { qk } from "@/lib/queryKeys";
import { formatMs } from "@/lib/time";
import type { Slide } from "@/lib/types";
import { stageTool, useInkPrefs } from "@/stores/inkPrefs";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { useImageBytesUrl, useSlideImageUrl } from "../slideImageUrl";
import { composeInk } from "./composeInk";
import { InkLassoMenu } from "./InkLassoMenu";
import { InkStage } from "./InkStage";
import { InkToolbar } from "./InkToolbar";
import { useFingerHint } from "./useFingerHint";
import { useInkEditor } from "./useInkEditor";
import { useInkInsert } from "./useInkInsert";
import { useLasso } from "./useLasso";
import type { SlideInk } from "./useSlideInk";

/** 课件页大图：在课件上用笔写、划重点，← / → 翻页，写完可以连图带字插进笔记；圈一块可以问 AI、转成文字。 */
export function SlideInkViewer({
  videoId,
  slides,
  initialSlideId,
  ink,
  onJump,
  onClose,
}: {
  videoId: string;
  slides: Slide[];
  initialSlideId: number;
  ink: SlideInk;
  onJump: (ms: number) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const contentRef = useRef<HTMLDivElement>(null);
  const { pages, ready, read } = ink;
  const [at, setAt] = useState(() => ({
    id: initialSlideId,
    ms: slides.find((slide) => slide.id === initialSlideId)?.start_ms ?? 0,
  }));
  // 开着大图时后台把课件重截了：id 全换了，留在同一刻的那一页。
  const slide = slides.find((one) => one.id === at.id) ?? slideAt(slides, at.ms);
  const index = slide ? slides.indexOf(slide) : -1;
  const fingerHint = useFingerHint();
  const insert = useInkInsert(videoId);
  const saveError = useInkSaveError((s) => s.error);
  const bySlide = useMemo(() => inkBySlide(slides, pages), [slides, pages]);
  const mine = useMemo(() => bySlide.get(slide?.id ?? -1) ?? [], [bySlide, slide?.id]);
  const strokes = useMemo(() => mine.flatMap((page) => page.strokes), [mine]);
  // 底图：平时是课件图；课件重截过、对不上时可以换成写的那一刻的原画面。
  const [loop, setLoop] = useLasso();
  const base = useRef<{ image: HTMLImageElement; crop: ReturnType<typeof slideInsets> } | null>(null);
  const editor = useInkEditor(ink, {
    key: slide?.id ?? -1,
    pages: () => (slide ? (inkBySlide(slides, read()).get(slide.id) ?? []) : []),
    target: (all) => all[0],
    blank: () =>
      slide && {
        video_id: videoId,
        anchor: "slide",
        at_ms: inkAnchorMs(slide),
        frame_hash: base.current ? imageHash(base.current.image) : "",
      },
  });

  function go(delta: -1 | 1) {
    const next = slides[index + delta];
    if (!next) return;
    base.current = null;
    setAt({ id: next.id, ms: next.start_ms });
    setLoop(null);
    editor.clearFull();
    insert.reset();
  }

  function insertIntoNotes() {
    const picture = base.current;
    if (slide && picture) void insert.insert(slide.start_ms, () => composeInk(picture.image, strokes, picture.crop));
  }

  function onKeyDown(event: React.KeyboardEvent) {
    if (editor.onHistoryKey(event)) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (event.key === "ArrowLeft") go(-1);
    else if (event.key === "ArrowRight") go(1);
    else return;
    event.preventDefault();
  }

  if (!slide) return null;
  const title = t("slideInk.page", { page: slide.page_no + 1 });
  const pageOf = t("slideInk.pageOf", { page: slide.page_no + 1, total: slides.length });
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Content
          aria-modal="true"
          aria-describedby={undefined}
          ref={contentRef}
          tabIndex={-1}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            contentRef.current?.focus();
          }}
          onKeyDown={onKeyDown}
          onEscapeKeyDown={(event) => {
            // 圈着一块时 Esc（和 Android 的返回键）先取消圈，再按才关大图。
            if (!loop) return;
            event.preventDefault();
            setLoop(null);
          }}
          style={{
            paddingTop: "var(--safe-top)",
            paddingRight: "var(--safe-right)",
            paddingBottom: "var(--safe-bottom)",
            paddingLeft: "var(--safe-left)",
          }}
          className="fixed inset-0 z-50 flex flex-col ca-page outline-none"
        >
          <div className="ca-ink-bar">
            <header className="ca-full-head ca-ink-head">
              <span className="ca-ink-title">
                {/* 页头窄了只写「第 2 页」（见 .ca-ink-head）；读屏听到的总是带总页数的那句。 */}
                <Dialog.Title className="ca-full-title" aria-label={pageOf}>
                  <span className="ca-ink-page-of">{pageOf}</span>
                  <span className="ca-ink-page">{title}</span>
                </Dialog.Title>
                <button
                  type="button"
                  className="ca-ts-chip ca-hit-expand relative"
                  aria-label={t("slideInk.jump", { time: formatMs(slide.start_ms) })}
                  title={t("slideInk.jump", { time: formatMs(slide.start_ms) })}
                  onClick={() => onJump(slide.start_ms)}
                >
                  {formatMs(slide.start_ms)}
                </button>
              </span>
              <InkToolbar
                canUndo={editor.canUndo}
                canRedo={editor.canRedo}
                onUndo={editor.undo}
                onRedo={editor.redo}
              />
              <span className="ca-ink-actions">
                <button
                  type="button"
                  className="ca-icon-btn"
                  disabled={index === 0}
                  onClick={() => go(-1)}
                  aria-label={t("slideInk.previous")}
                  title={t("slideInk.previous")}
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  className="ca-icon-btn"
                  disabled={index === slides.length - 1}
                  onClick={() => go(1)}
                  aria-label={t("slideInk.next")}
                  title={t("slideInk.next")}
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={insert.state === "busy" || slide.image_path === ""}
                  onClick={insertIntoNotes}
                  title={t("slideInk.insertTitle")}
                  aria-label={insert.state === "done" ? t("slideInk.inserted") : t("slideInk.insert")}
                >
                  {insert.state === "done" ? <Check className="h-4 w-4" /> : <NotebookPen className="h-4 w-4" />}
                  <span className="ca-ink-label" aria-live="polite">
                    {insert.state === "done" ? t("slideInk.inserted") : t("slideInk.insert")}
                  </span>
                </Button>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label={t("common.close")}
                  className="ca-icon-btn ca-touch-44"
                >
                  <X className="h-4 w-4" />
                </button>
              </span>
            </header>
          </div>
          {saveError != null && (
            <ErrorNote className="mx-4 mb-2 flex-none" error={saveError} onRetry={() => void inkSaver.flush()} />
          )}
          {insert.error != null && (
            <ErrorNote className="mx-4 mb-2 flex-none" error={insert.error} onRetry={insertIntoNotes} />
          )}
          <InkPage
            key={slide.id}
            videoId={videoId}
            slide={slide}
            ink={mine}
            strokes={strokes}
            title={title}
            ready={ready}
            note={
              slide.image_path === ""
                ? t("slideInk.imageMissing")
                : editor.full
                  ? t("slideInk.full")
                  : fingerHint.hint
                    ? t("slideInk.fingerHint")
                    : null
            }
            onBase={(image, crop) => {
              base.current = { image, crop };
            }}
            loop={loop}
            menu={
              loop && (
                <InkLassoMenu
                  // 重新圈了一块：上一块认出来的字不留着。
                  key={loop.join()}
                  videoId={videoId}
                  ms={slide.start_ms}
                  loop={loop}
                  strokes={strokes}
                  picture={async () => {
                    if (!base.current) throw new Error(t("slideInk.noPicture"));
                    return base.current;
                  }}
                  onLeave={onClose}
                />
              )
            }
            onLoop={setLoop}
            onStroke={editor.addStroke}
            onErase={editor.erase}
            onSwipe={go}
            onPen={fingerHint.onPen}
            onIdleFinger={fingerHint.onIdleFinger}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** 一页课件和上面的笔迹。换页整个重挂：图、缩放、写到一半的那笔都从头来。 */
function InkPage({
  videoId,
  slide,
  ink,
  strokes,
  title,
  ready,
  note,
  loop,
  menu,
  onBase,
  onLoop,
  onStroke,
  onErase,
  onSwipe,
  onPen,
  onIdleFinger,
}: {
  videoId: string;
  slide: Slide;
  ink: SlideInkPage[];
  strokes: InkStroke[];
  title: string;
  ready: boolean;
  /** 图下面那一行要说的话。 */
  note: string | null;
  loop: InkLoop | null;
  menu: ReactNode;
  onBase: (image: HTMLImageElement, crop: ReturnType<typeof slideInsets>) => void;
  onLoop: (loop: InkLoop | null) => void;
  onStroke: (stroke: InkStroke) => boolean;
  onErase: (ids: string[]) => void;
  onSwipe: (direction: -1 | 1) => void;
  onPen: () => void;
  onIdleFinger: () => void;
}) {
  const { t } = useTranslation();
  const prefs = useInkPrefs();
  const { src: slideSrc, error: slideError, refetch } = useSlideImageUrl(videoId, slide.image_path);
  const [hash, setHash] = useState("");
  const [original, setOriginal] = useState(false);
  const moved = ink.some((page) => page.strokes.length > 0 && hashDistance(page.frame_hash, hash) >= HASH_MOVED);
  const atMs = ink[0]?.at_ms ?? slide.start_ms;
  const frame = useQuery({
    queryKey: qk.slideInkFrame(videoId, atMs),
    queryFn: () => ipc.slides.captureImage(videoId, atMs),
    enabled: original,
    staleTime: Infinity,
    retry: false,
  });
  const frameSrc = useImageBytesUrl(frame.data);
  // 原画面没截到（视频不在本机）就留在课件图上。
  const onFrame = original && frameSrc != null;
  const slideCrop = useMemo(() => slideInsets(slide), [slide]);
  const crop = onFrame ? NO_INSETS : slideCrop;
  const error = slideError ?? (original ? frame.error : null);

  return (
    <>
      {error != null && (
        <ErrorNote
          className="mx-4 mb-2 flex-none"
          error={error}
          onRetry={() => void (slideError ? refetch() : frame.refetch())}
        />
      )}
      {moved && (
        <p className="ca-ink-note" role="status">
          {onFrame ? t("slideInk.onOriginal") : t("slideInk.moved")}
          <button
            type="button"
            className="ca-touch-44 ml-2 text-[var(--text-strong)] underline underline-offset-2"
            onClick={() => setOriginal((value) => !value)}
          >
            {onFrame ? t("slideInk.backToSlide") : t("slideInk.showOriginal")}
          </button>
        </p>
      )}
      <InkStage
        base={{
          src: onFrame ? frameSrc : slideSrc,
          alt: title,
          onImage: (image) => {
            onBase(image, crop);
            if (!onFrame) setHash(imageHash(image));
          },
        }}
        crop={crop}
        strokes={strokes}
        tool={stageTool(prefs)}
        finger={prefs.finger}
        writable={ready}
        loop={loop}
        menu={menu}
        onLoop={onLoop}
        onStroke={onStroke}
        onErase={onErase}
        onSwipe={onSwipe}
        onPen={onPen}
        onIdleFinger={onIdleFinger}
      />
      {note && (
        <p className="ca-ink-note" role="status">
          {note}
        </p>
      )}
    </>
  );
}
