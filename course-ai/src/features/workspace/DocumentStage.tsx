import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { ipc } from "@/lib/ipc";
import { queries } from "@/lib/queries";
import {
  bookCode,
  documentOf,
  DOC_BASE_MS,
  figureNote,
  pageLabel,
  pageOfMs,
  pageStartMs,
  PAGE_MS,
  resolveDocumentTarget,
  type DocumentRef,
} from "@/lib/documents";
import { posKey, syncPlaybackProgress, writePlaybackDuration, writePlaybackPosition } from "@/lib/playback";
import { useWatchLogger } from "@/lib/useWatchLogger";
import type { PdfDocument } from "@/lib/pdfDocument";
import type { TranscriptSegment, Video } from "@/lib/types";
import { usePlayer } from "@/stores/player";
import { ErrorNote } from "@/ui/ErrorNote";
import { TextSkeleton } from "@/ui/skeleton";
import { MathText } from "@/ui/MathText";
import { cn } from "@/lib/utils";
import { displayTitle } from "@/lib/videoTitle";

type Mode = "pages" | "text";
const MODE_KEY = "document-reader-mode";
/** 读到哪一页按视区上方这条线算（和文稿「跟随」同一处视线）。 */
const READING_LINE = 0.3;
/** 原书页最宽画多宽（再宽一行字太长）。 */
const MAX_PAGE_WIDTH = 860;
/** 多久没碰阅读器就不算在读（不计学习时长）。 */
const IDLE_AFTER_MS = 2 * 60_000;

function readMode(): Mode | null {
  try {
    const value = localStorage.getItem(MODE_KEY);
    return value === "pages" || value === "text" ? value : null;
  } catch {
    return null;
  }
}

function writeMode(mode: Mode) {
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch {
    // 记不住就下次再选。
  }
}

/** 读到的位置 → 存进进度的相对秒数（第一页开头是 0，读到最后一页底就是整讲「看完」）。 */
function relativeSeconds(doc: DocumentRef, page: number, fraction: number): number {
  return ((page - doc.firstPage + fraction) * PAGE_MS) / 1000;
}

/** 用户在动阅读器：滚动、点按、按键。闲下来两分钟就不算在读了。 */
function useReadingActivity(target: HTMLElement | null): boolean {
  const [active, setActive] = useState(true);
  useEffect(() => {
    if (!target) return;
    let timer = window.setTimeout(() => setActive(false), IDLE_AFTER_MS);
    const poke = () => {
      window.clearTimeout(timer);
      setActive(document.visibilityState === "visible");
      timer = window.setTimeout(() => setActive(false), IDLE_AFTER_MS);
    };
    const onVisibility = () => {
      if (document.visibilityState !== "visible") setActive(false);
    };
    const events = ["scroll", "pointerdown", "keydown", "wheel", "touchstart"] as const;
    for (const name of events) target.addEventListener(name, poke, { passive: true });
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(timer);
      for (const name of events) target.removeEventListener(name, poke);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [target]);
  return active;
}

/** 这一讲的原书 PDF：取文件、交给 pdf.js；卸载时放掉。没有原文件（Word、别的设备同步来的）时为 null。 */
function usePdfDocument(videoId: string, enabled: boolean) {
  const [state, setState] = useState<{ pdf: PdfDocument | null; error: unknown; loading: boolean }>({
    pdf: null,
    error: null,
    loading: enabled,
  });
  useEffect(() => {
    if (!enabled) {
      setState({ pdf: null, error: null, loading: false });
      return;
    }
    let live = true;
    let opened: PdfDocument | null = null;
    setState({ pdf: null, error: null, loading: true });
    (async () => {
      try {
        const [bytes, { openPdf }] = await Promise.all([
          ipc.documents.file(videoId),
          import("@/lib/pdfDocument"),
        ]);
        const pdf = await openPdf(bytes);
        if (!live) {
          void pdf.loadingTask.destroy();
          return;
        }
        opened = pdf;
        setState({ pdf, error: null, loading: false });
      } catch (error) {
        if (live) setState({ pdf: null, error, loading: false });
      }
    })();
    return () => {
      live = false;
      if (opened) void opened.loadingTask.destroy();
    };
  }, [videoId, enabled]);
  return state;
}

/**
 * 文字教材的「舞台」：原书页（PDF）或排好的原文（Word，或者这台设备上没有原文件）。
 * 读到哪一页就把播放器的位置报成那一页（虚拟时间），文稿跟随、记一笔、问 AI「这一页讲了什么」
 * 都照视频那一套走；笔记里点 [p.12] 就翻到第 12 页。
 */
export function DocumentStage({ video }: { video: Video }) {
  const { t } = useTranslation();
  const doc = useMemo(() => documentOf(video), [video]);
  const hasFile = video.file_path !== "" && doc?.kind === "pdf";
  const pdfState = usePdfDocument(video.id, hasFile);
  const segmentsQuery = useQuery(queries.transcripts(video.id));
  const segments = segmentsQuery.data;
  const [preferredMode, setPreferredMode] = useState<Mode | null>(() => readMode());
  const pdfReady = pdfState.pdf != null;
  const mode: Mode = pdfReady && preferredMode !== "text" ? "pages" : "text";
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const [page, setPage] = useState(doc?.firstPage ?? 1);
  const reading = useReadingActivity(scrollEl);
  useWatchLogger(doc ? video.id : null, reading);

  const setScroll = useCallback((node: HTMLDivElement | null) => {
    scrollRef.current = node;
    setScrollEl(node);
  }, []);

  // 读到的位置：报给播放器（文稿跟随、记一笔用），存成进度（继续学习、完成度用）。
  const lastSaved = useRef<{ page: number; at: number } | null>(null);
  const report = useCallback(
    (nextPage: number, fraction: number, atEnd: boolean) => {
      if (!doc) return;
      setPage(nextPage);
      usePlayer.getState().setCurrentMs(pageStartMs(nextPage) + Math.floor(fraction * PAGE_MS));
      const total = relativeSeconds(doc, doc.lastPage, 1);
      const seconds = atEnd ? total : relativeSeconds(doc, nextPage, fraction);
      const previous = lastSaved.current;
      if (!previous || previous.page !== nextPage || atEnd || Date.now() - previous.at > 5_000) {
        lastSaved.current = { page: nextPage, at: Date.now() };
        writePlaybackDuration(video.id, total);
        writePlaybackPosition(video.id, Math.max(0.5, seconds));
      }
    },
    [doc, video.id],
  );

  // 离开这一讲、切到后台时把进度同步进库。
  useEffect(() => {
    const id = video.id;
    const onHide = () => {
      if (document.visibilityState === "hidden") syncPlaybackProgress(id);
    };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      syncPlaybackProgress(id);
    };
  }, [video.id]);

  // 各页在滚动容器里的位置：两种视图都给每页一个 [data-doc-page] 元素。
  const pageElement = useCallback((target: number) => {
    return scrollRef.current?.querySelector<HTMLElement>(`[data-doc-page="${target}"]`) ?? null;
  }, []);

  const scrollToTarget = useCallback(
    (targetPage: number, fraction: number, behavior: ScrollBehavior = "auto") => {
      const container = scrollRef.current;
      const element = pageElement(targetPage);
      if (!container || !element) return false;
      const top = element.offsetTop + element.offsetHeight * fraction;
      // 页开头对齐到视区顶上一点（手机上顶边让着返回键，跟滚动区的上内边距走）；页中间的位置对齐到视线。
      const topInset = Math.max(12, Number.parseFloat(getComputedStyle(container).paddingTop) || 0);
      const offset = fraction > 0.02 ? container.clientHeight * READING_LINE : topInset;
      container.scrollTo({ top: Math.max(0, top - offset), behavior });
      return true;
    },
    [pageElement],
  );

  // 滚动时算读到哪：视线那条线落在哪一页、在页里多深。
  const onScroll = useCallback(() => {
    const container = scrollRef.current;
    if (!container || !doc) return;
    const line = container.scrollTop + container.clientHeight * READING_LINE;
    const pages = container.querySelectorAll<HTMLElement>("[data-doc-page]");
    let found: HTMLElement | null = null;
    for (const element of pages) {
      if (element.offsetTop <= line) found = element;
      else break;
    }
    if (!found) found = pages[0] ?? null;
    if (!found) return;
    const number = Number(found.dataset.docPage);
    const fraction = Math.min(0.999, Math.max(0, (line - found.offsetTop) / Math.max(1, found.offsetHeight)));
    // 读到底才算读完这一讲；还没滚过（内容比视区短、还在加载）不算。
    const atEnd =
      container.scrollTop > 0 && container.scrollTop + container.clientHeight >= container.scrollHeight - 4;
    report(number, fraction, atEnd);
  }, [doc, report]);

  const frame = useRef(0);
  const handleScroll = useCallback(() => {
    if (frame.current) return;
    frame.current = window.requestAnimationFrame(() => {
      frame.current = 0;
      onScroll();
    });
  }, [onScroll]);
  useEffect(() => () => window.cancelAnimationFrame(frame.current), []);

  // 打开时落到哪：别处点来的跳转 > 上次读到的地方 > 第一页。换视图时保住当前位置。
  const [pagesReady, setPagesReady] = useState(false);
  useEffect(() => setPagesReady(false), [pdfState.pdf]);
  const contentReady = mode === "pages" ? pdfReady && pagesReady : segments !== undefined;
  const positionRef = useRef<[number, number] | null>(null);
  useLayoutEffect(() => {
    if (!doc || !contentReady) return;
    const player = usePlayer.getState();
    let target: [number, number] | null = positionRef.current;
    if (player.pendingSeek?.videoId === video.id) {
      target = resolveDocumentTarget(doc, player.pendingSeek.ms);
      player.clearPendingSeek();
    } else if (!target) {
      let saved = Number.NaN;
      try {
        saved = Number(localStorage.getItem(posKey(video.id)));
      } catch {
        // 没有记录。
      }
      const total = relativeSeconds(doc, doc.lastPage, 1);
      target =
        Number.isFinite(saved) && saved > 0 && saved < total
          ? resolveDocumentTarget(doc, saved * 1000)
          : [doc.firstPage, 0];
    }
    positionRef.current = target;
    const [targetPage, fraction] = target;
    // 原书页的占位高度要等 pdf.js 量出页面比例：下一帧再滚一次兜底。
    scrollToTarget(targetPage, fraction);
    const again = window.requestAnimationFrame(() => {
      scrollToTarget(targetPage, fraction);
      onScroll();
    });
    return () => window.cancelAnimationFrame(again);
    // 只在内容就绪、换视图时落位；滚动中的位置由 onScroll 记。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, contentReady, mode, video.id]);

  // 笔记、文稿、题目出处里点了页码：翻过去。
  const seekRequest = usePlayer((s) => s.seekRequest);
  // 打开前就有的跳转请求是上一个视频的，不归这一讲。
  const staleSeek = useRef(usePlayer.getState().seekRequest?.nonce ?? null);
  useEffect(() => {
    if (!seekRequest || !doc || seekRequest.nonce === staleSeek.current) return;
    const [targetPage, fraction] = resolveDocumentTarget(doc, seekRequest.ms);
    positionRef.current = [targetPage, fraction];
    scrollToTarget(targetPage, fraction, "smooth");
  }, [seekRequest, doc, scrollToTarget]);

  // 记住当前位置，换视图时用。
  useEffect(() => {
    if (!doc) return;
    const ms = usePlayer.getState().currentMs;
    if (ms >= DOC_BASE_MS) positionRef.current = resolveDocumentTarget(doc, ms);
  }, [page, doc]);

  const goPage = useCallback(
    (delta: number) => {
      if (!doc) return;
      const target = Math.min(doc.lastPage, Math.max(doc.firstPage, page + delta));
      positionRef.current = [target, 0];
      scrollToTarget(target, 0, "smooth");
    },
    [doc, page, scrollToTarget],
  );

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      goPage(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      goPage(1);
    }
  };

  const switchMode = (next: Mode) => {
    if (doc) {
      const ms = usePlayer.getState().currentMs;
      positionRef.current = ms >= DOC_BASE_MS ? resolveDocumentTarget(doc, ms) : [page, 0];
    }
    setPreferredMode(next);
    writeMode(next);
  };

  if (!doc) return null;
  const pageCount = doc.lastPage - doc.firstPage + 1;
  const fileMissing = doc.kind === "pdf" && video.file_path === "";

  return (
    <div className="ca-doc-stage" data-mode={mode} data-vt-stage="">
      <div
        ref={setScroll}
        className="ca-doc-scroll"
        onScroll={handleScroll}
        onKeyDown={onKeyDown}
        tabIndex={0}
        role="document"
        aria-label={t("documentReader.label", { title: displayTitle(video.title) })}
      >
        {segmentsQuery.isError && mode === "text" ? (
          <ErrorNote className="m-4" error={segmentsQuery.error} onRetry={() => void segmentsQuery.refetch()} />
        ) : mode === "pages" && pdfState.pdf ? (
          <PdfPages
            pdf={pdfState.pdf}
            doc={doc}
            container={scrollEl}
            onLayout={handleScroll}
            onReady={() => setPagesReady(true)}
          />
        ) : (
          <TextPages doc={doc} segments={segments ?? []} loading={segments === undefined} />
        )}
      </div>
      <div className="ca-doc-bar">
        <button
          type="button"
          className="ca-icon-btn"
          onClick={() => goPage(-1)}
          disabled={page <= doc.firstPage}
          aria-label={t("documentReader.prevPage")}
          title={t("documentReader.prevPage")}
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
        <span className="ca-doc-pos" aria-live="polite">
          <span className="ca-doc-pos-page">{pageLabel(page)}</span>
          <span className="ca-doc-pos-of">
            {page - doc.firstPage + 1} / {pageCount}
          </span>
        </span>
        <button
          type="button"
          className="ca-icon-btn"
          onClick={() => goPage(1)}
          disabled={page >= doc.lastPage}
          aria-label={t("documentReader.nextPage")}
          title={t("documentReader.nextPage")}
        >
          <ChevronRight className="h-4 w-4" />
        </button>
        <span className="ca-doc-note">
          {pdfState.error
            ? t("documentReader.fileUnreadable")
            : fileMissing
              ? t("documentReader.fileMissing")
              : pdfState.loading
                ? t("documentReader.opening")
                : null}
        </span>
        {pdfReady && (
          <div role="radiogroup" aria-label={t("documentReader.view")} className="ca-seg flex-none">
            {(["pages", "text"] as const).map((key) => (
              <button
                key={key}
                type="button"
                role="radio"
                aria-checked={mode === key}
                onClick={() => switchMode(key)}
                className={cn("ca-touch-44", mode === key && "on")}
              >
                {t(key === "pages" ? "documentReader.pages" : "documentReader.text")}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 原书页

function PdfPages({
  pdf,
  doc,
  container,
  onLayout,
  onReady,
}: {
  pdf: PdfDocument;
  doc: DocumentRef;
  container: HTMLElement | null;
  onLayout: () => void;
  /** 量出了页面比例、占位高度定了：这时才能按位置滚过去。 */
  onReady: () => void;
}) {
  const last = Math.min(doc.lastPage, pdf.numPages);
  const numbers = useMemo(() => {
    const out: number[] = [];
    for (let n = doc.firstPage; n <= last; n += 1) out.push(n);
    return out;
  }, [doc.firstPage, last]);
  // 页面比例（高 / 宽）：先拿第一页的当所有页的占位，画到哪页再换成那页自己的。
  const [baseRatio, setBaseRatio] = useState<number | null>(null);
  const [ratios, setRatios] = useState<ReadonlyMap<number, number>>(new Map());
  useEffect(() => {
    let live = true;
    void pdf
      .getPage(doc.firstPage)
      .then((page) => {
        const viewport = page.getViewport({ scale: 1 });
        if (live) setBaseRatio(viewport.width > 0 ? viewport.height / viewport.width : 1.414);
      })
      .catch(() => {
        if (live) setBaseRatio(1.414);
      });
    return () => {
      live = false;
    };
  }, [pdf, doc.firstPage]);

  // 页宽跟着舞台宽走；画的分辨率按 200px 一档取整，拖宽窗口时不每帧重画。
  const [width, setWidth] = useState(() => container?.clientWidth ?? 0);
  useEffect(() => {
    if (!container) return;
    const measure = () => setWidth(container.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [container]);
  const pageWidth = Math.max(160, Math.min(MAX_PAGE_WIDTH, width - 32));
  const renderWidth = Math.ceil((pageWidth * Math.min(2, window.devicePixelRatio || 1)) / 200) * 200;

  // 只画视区附近的页（上下各一屏半），离开就放掉画布。
  const [near, setNear] = useState<ReadonlySet<number>>(new Set([doc.firstPage]));
  useEffect(() => {
    if (!container || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        setNear((previous) => {
          const next = new Set(previous);
          for (const entry of entries) {
            const number = Number((entry.target as HTMLElement).dataset.docPage);
            if (entry.isIntersecting) next.add(number);
            else next.delete(number);
          }
          return next;
        });
      },
      { root: container, rootMargin: "150% 0px" },
    );
    for (const element of container.querySelectorAll("[data-doc-page]")) observer.observe(element);
    return () => observer.disconnect();
  }, [container, numbers]);

  // 占位高度变了（量出了真实比例）：重新报一次读到哪。
  useLayoutEffect(() => {
    onLayout();
  }, [baseRatio, ratios, pageWidth, onLayout]);
  const readyRef = useRef(onReady);
  readyRef.current = onReady;
  useEffect(() => {
    if (baseRatio != null && width > 0) readyRef.current();
  }, [baseRatio, width]);

  const onRatio = useCallback((number: number, ratio: number) => {
    setRatios((previous) => {
      if (Math.abs((previous.get(number) ?? 0) - ratio) < 0.001) return previous;
      const next = new Map(previous);
      next.set(number, ratio);
      return next;
    });
  }, []);

  return (
    <div className="ca-doc-pages">
      {numbers.map((number) => (
        <PdfPageSlot
          key={number}
          pdf={pdf}
          number={number}
          width={pageWidth}
          renderWidth={renderWidth}
          ratio={ratios.get(number) ?? baseRatio ?? 1.414}
          visible={near.has(number)}
          onRatio={onRatio}
        />
      ))}
    </div>
  );
}

const PdfPageSlot = memo(function PdfPageSlot({
  pdf,
  number,
  width,
  renderWidth,
  ratio,
  visible,
  onRatio,
}: {
  pdf: PdfDocument;
  number: number;
  width: number;
  renderWidth: number;
  ratio: number;
  visible: boolean;
  onRatio: (number: number, ratio: number) => void;
}) {
  const { t } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!visible || !canvas) return;
    let cancelled = false;
    let task: { cancel: () => void; promise: Promise<unknown> } | null = null;
    (async () => {
      try {
        const page = await pdf.getPage(number);
        if (cancelled) return;
        const base = page.getViewport({ scale: 1 });
        onRatio(number, base.height / base.width);
        let scale = renderWidth / base.width;
        // iOS 画布上限约 1677 万像素。
        const maxPixels = 12_000_000;
        if (base.width * base.height * scale * scale > maxPixels) {
          scale = Math.sqrt(maxPixels / (base.width * base.height));
        }
        const viewport = page.getViewport({ scale });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        task = page.render({ canvas, viewport });
        await task.promise;
        if (!cancelled) {
          setDrawn(true);
          setFailed(false);
        }
      } catch (error) {
        if (!cancelled && (error as { name?: string } | null)?.name !== "RenderingCancelledException") {
          setFailed(true);
        }
      }
    })();
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [pdf, number, renderWidth, visible, onRatio]);

  // 离开视区：放掉画布内存（Safari 不放的话几十页之后就画不出来了）。
  useEffect(() => {
    if (visible) return;
    const canvas = canvasRef.current;
    if (canvas && canvas.width > 0) {
      canvas.width = 0;
      canvas.height = 0;
    }
    setDrawn(false);
  }, [visible]);

  return (
    <section
      data-doc-page={number}
      className="ca-doc-page"
      style={{ width, height: Math.round(width * ratio) }}
      aria-label={pageLabel(number)}
    >
      <canvas ref={canvasRef} className="ca-doc-canvas" data-drawn={drawn ? "" : undefined} />
      {failed && <span className="ca-doc-page-failed">{t("documentReader.pageFailed")}</span>}
      <span className="ca-doc-pageno" aria-hidden="true">
        {pageLabel(number)}
      </span>
    </section>
  );
});

// ---------------------------------------------------------------------------
// 原文（Word，或没有原 PDF 时）

/** 书里的文字：有 `$…$` 公式就交给 KaTeX。 */
function BookMath({ text }: { text: string }) {
  return text.includes("$") ? <MathText text={text} /> : <>{text}</>;
}

function TextPages({
  doc,
  segments,
  loading,
}: {
  doc: DocumentRef;
  segments: TranscriptSegment[];
  loading: boolean;
}) {
  const { t } = useTranslation();
  const pages = useMemo(() => {
    const byPage = new Map<number, TranscriptSegment[]>();
    for (const segment of segments) {
      if (!segment.text.trim()) continue;
      const number = pageOfMs(segment.start_ms);
      if (number == null) continue;
      const list = byPage.get(number) ?? [];
      list.push(segment);
      byPage.set(number, list);
    }
    return Array.from(byPage.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([number, list]) => ({ number, list: list.sort((a, b) => a.start_ms - b.start_ms) }));
  }, [segments]);

  if (loading) {
    return (
      <div className="ca-doc-sheets">
        <div className="ca-doc-sheet">
          <TextSkeleton lines={9} className="space-y-4 p-0 pt-4" label={t("documentReader.loading")} />
        </div>
      </div>
    );
  }
  if (pages.length === 0) {
    return <p className="ca-doc-empty">{t("documentReader.empty", { from: pageLabel(doc.firstPage) })}</p>;
  }
  return (
    <div className="ca-doc-sheets">
      {pages.map(({ number, list }) => (
        <article key={number} data-doc-page={number} className="ca-doc-sheet" aria-label={pageLabel(number)}>
          <span className="ca-doc-pageno" aria-hidden="true">
            {pageLabel(number)}
          </span>
          {list.map((segment) => {
            const heading = /^(#{1,6})\s+(.*)$/s.exec(segment.text);
            if (heading) {
              const level = Math.min(3, heading[1].length);
              return (
                <p key={segment.id} className="ca-doc-h" data-level={level}>
                  <BookMath text={heading[2]} />
                </p>
              );
            }
            const figure = figureNote(segment.text);
            if (figure != null) {
              // 原书这里有一张图：写的是模型看图给的说明（没看过图时是原文件里的替代文字）。
              return (
                <p key={segment.id} className="ca-doc-fig">
                  <span className="ca-doc-fig-tag">{t("documentReader.figure")}</span>
                  <span className="min-w-0">
                    {figure ? <BookMath text={figure} /> : t("documentReader.figureWithoutNote")}
                  </span>
                </p>
              );
            }
            const code = bookCode(segment.text);
            if (code != null) {
              return (
                <pre key={segment.id} className="ca-doc-code ca-scrollbar" tabIndex={0}>
                  <code>{code}</code>
                </pre>
              );
            }
            const text = segment.text.trim();
            return (
              <p
                key={segment.id}
                className="ca-doc-p"
                data-display={text.startsWith("$$") && text.endsWith("$$") ? "" : undefined}
              >
                <BookMath text={segment.text} />
              </p>
            );
          })}
        </article>
      ))}
    </div>
  );
}
