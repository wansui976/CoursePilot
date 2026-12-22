import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Check, ChevronLeft, ChevronRight, NotebookPen, X } from "lucide-react";
import { ipc, type InkStroke, type SlideInkPage } from "@/lib/ipc";
import {
  applyInkOp,
  hashDistance,
  HASH_MOVED,
  imageHash,
  inkAnchorMs,
  inkBySlide,
  MAX_PAGE_BYTES,
  NO_INSETS,
  pageBytes,
  slideAt,
  slideInsets,
  strokeBytes,
  type InkOp,
} from "@/lib/ink";
import { inkSaver, useInkSaveError } from "@/lib/inkSaver";
import { notesCoordinator } from "@/lib/notesCoordinator";
import { qk } from "@/lib/queryKeys";
import { renderStampTemplate } from "@/lib/stampTemplate";
import { formatMs } from "@/lib/time";
import type { Slide } from "@/lib/types";
import { useInkPrefs } from "@/stores/inkPrefs";
import { useNoteTemplates } from "@/stores/noteTemplates";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { frameBlocks, storeNoteImage } from "../notes/insertImages";
import { stampContext } from "../notes/stampContext";
import { useImageBytesUrl, useSlideImageUrl } from "../slideImageUrl";
import { composeInk } from "./composeInk";
import { InkStage, type StageTool } from "./InkStage";
import { InkToolbar } from "./InkToolbar";
import type { SlideInk } from "./useSlideInk";

/** 一页的撤销记录：大图开着时各页各记各的，关掉就没了。 */
interface History {
  undo: InkOp[];
  redo: InkOp[];
}

const NO_HISTORY: History = { undo: [], redo: [] };
/** 「插进笔记了」留这么久。 */
const INSERTED_MS = 2000;

/** 课件页大图：在课件上用笔写、划重点，← / → 翻页，写完可以连图带字插进笔记。 */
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
  const client = useQueryClient();
  const contentRef = useRef<HTMLDivElement>(null);
  const { pages, ready, read, update } = ink;
  const [at, setAt] = useState(() => ({
    id: initialSlideId,
    ms: slides.find((slide) => slide.id === initialSlideId)?.start_ms ?? 0,
  }));
  // 开着大图时后台把课件重截了：id 全换了，留在同一刻的那一页。
  const slide = slides.find((one) => one.id === at.id) ?? slideAt(slides, at.ms);
  const index = slide ? slides.indexOf(slide) : -1;
  const [histories, setHistories] = useState<Map<number, History>>(() => new Map());
  const history = histories.get(slide?.id ?? -1) ?? NO_HISTORY;
  const [full, setFull] = useState(false);
  const [fingerHint, setFingerHint] = useState(false);
  const [insert, setInsert] = useState<{ state: "idle" | "busy" | "done"; error: unknown }>({
    state: "idle",
    error: null,
  });
  const finger = useInkPrefs((s) => s.finger);
  const saveError = useInkSaveError((s) => s.error);
  const bySlide = useMemo(() => inkBySlide(slides, pages), [slides, pages]);
  const mine = useMemo(() => bySlide.get(slide?.id ?? -1) ?? [], [bySlide, slide?.id]);
  const strokes = useMemo(() => mine.flatMap((page) => page.strokes), [mine]);
  // 底图：平时是课件图；课件重截过、对不上时可以换成写的那一刻的原画面。
  const base = useRef<{ image: HTMLImageElement; crop: ReturnType<typeof slideInsets> } | null>(null);
  const insertTimer = useRef(0);

  useEffect(() => () => window.clearTimeout(insertTimer.current), []);

  function go(delta: -1 | 1) {
    const next = slides[index + delta];
    if (!next) return;
    base.current = null;
    setAt({ id: next.id, ms: next.start_ms });
    setFull(false);
    setInsert({ state: "idle", error: null });
  }

  function record(next: (history: History) => History) {
    if (!slide) return;
    setHistories((all) => new Map(all).set(slide.id, next(all.get(slide.id) ?? NO_HISTORY)));
  }

  function run(op: InkOp) {
    update((all) => applyInkOp(all, op));
    record((h) => ({ undo: [...h.undo, op], redo: [] }));
  }

  /** 这一页此刻的笔迹（事件里用，比渲染时那份新）。 */
  const current = () => (slide ? (inkBySlide(slides, read()).get(slide.id) ?? []) : []);

  function addStroke(stroke: InkStroke): boolean {
    if (!slide) return false;
    const now = current();
    if (pageBytes(now.flatMap((page) => page.strokes)) + strokeBytes(stroke) > MAX_PAGE_BYTES) {
      setFull(true);
      return false;
    }
    let target = now[0]?.id;
    if (!target) {
      const id = crypto.randomUUID();
      target = id;
      update((all) => [
        ...all,
        {
          id,
          video_id: videoId,
          anchor: "slide",
          at_ms: inkAnchorMs(slide),
          frame_hash: base.current ? imageHash(base.current.image) : "",
          strokes: [],
        },
      ]);
    }
    run({ added: [{ pageId: target, stroke }], removed: [] });
    return true;
  }

  function erase(ids: string[]) {
    const gone = new Set(ids);
    const removed: InkOp["removed"] = [];
    for (const page of current()) {
      page.strokes.forEach((stroke, at) => {
        if (gone.has(stroke.id)) removed.push({ pageId: page.id, index: at, stroke });
      });
    }
    if (removed.length === 0) return;
    setFull(false);
    run({ added: [], removed });
  }

  function undo() {
    const op = history.undo[history.undo.length - 1];
    if (!op) return;
    update((all) => applyInkOp(all, op, true));
    record((h) => ({ undo: h.undo.slice(0, -1), redo: [...h.redo, op] }));
    setFull(false);
  }

  function redo() {
    const op = history.redo[history.redo.length - 1];
    if (!op) return;
    update((all) => applyInkOp(all, op));
    record((h) => ({ undo: [...h.undo, op], redo: h.redo.slice(0, -1) }));
  }

  async function insertIntoNotes() {
    const picture = base.current;
    if (!slide || !picture || insert.state === "busy") return;
    setInsert({ state: "busy", error: null });
    try {
      const blob = await composeInk(picture.image, strokes, picture.crop);
      const image = await storeNoteImage(videoId, blob);
      const ms = slide.start_ms;
      const caption = renderStampTemplate(
        useNoteTemplates.getState().frame,
        stampContext(client, videoId, ms),
      );
      await notesCoordinator.appendBlocks(videoId, frameBlocks(image, ms, caption));
      void client.invalidateQueries({ queryKey: qk.artifact("notes", videoId) });
      setInsert({ state: "done", error: null });
      window.clearTimeout(insertTimer.current);
      insertTimer.current = window.setTimeout(
        () => setInsert((current) => (current.state === "done" ? { state: "idle", error: null } : current)),
        INSERTED_MS,
      );
    } catch (error) {
      setInsert({ state: "idle", error });
    }
  }

  function onKeyDown(event: React.KeyboardEvent) {
    const key = event.key.toLowerCase();
    if (event.metaKey || event.ctrlKey) {
      if (key === "z") {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
      } else if (key === "y") {
        event.preventDefault();
        redo();
      }
      return;
    }
    if (event.altKey || event.shiftKey) return;
    if (key === "arrowleft") go(-1);
    else if (key === "arrowright") go(1);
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
                canUndo={history.undo.length > 0}
                canRedo={history.redo.length > 0}
                onUndo={undo}
                onRedo={redo}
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
                  disabled={insert.state === "busy"}
                  onClick={() => void insertIntoNotes()}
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
            <ErrorNote className="mx-4 mb-2 flex-none" error={insert.error} onRetry={() => void insertIntoNotes()} />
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
              full
                ? t("slideInk.full")
                : fingerHint && !finger
                  ? t("slideInk.fingerHint")
                  : null
            }
            onBase={(image, crop) => {
              base.current = { image, crop };
            }}
            onStroke={addStroke}
            onErase={erase}
            onSwipe={go}
            onPen={() => {
              if (!useInkPrefs.getState().penSeen) useInkPrefs.getState().set({ penSeen: true });
              setFingerHint(false);
            }}
            onIdleFinger={() => {
              if (!useInkPrefs.getState().penSeen) setFingerHint(true);
            }}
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
  onBase,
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
  onBase: (image: HTMLImageElement, crop: ReturnType<typeof slideInsets>) => void;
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

  const tool: StageTool =
    prefs.tool === "eraser"
      ? { kind: "eraser" }
      : prefs.tool === "marker"
        ? { kind: "marker", color: prefs.markerColor, size: prefs.markerSize }
        : { kind: "pen", color: prefs.penColor, size: prefs.penSize };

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
        src={onFrame ? frameSrc : slideSrc}
        alt={title}
        crop={crop}
        strokes={strokes}
        tool={tool}
        finger={prefs.finger}
        writable={ready}
        onImage={(image) => {
          onBase(image, crop);
          if (!onFrame) setHash(imageHash(image));
        }}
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
