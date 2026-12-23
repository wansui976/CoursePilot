import { useEffect, useMemo, useRef, useState } from "react";
import { taskMeta } from "@/lib/backgroundTasks";
import { qk } from "@/lib/queryKeys";
import { useTranslation } from "react-i18next";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import {
  Camera,
  FileText,
  FileUp,
  Images,
  type LucideIcon,
  MoreHorizontal,
  PenLine,
  RotateCw,
  ScanText,
  Square,
  X,
} from "lucide-react";
import { Button } from "@/ui/button";
import { PanelEmptyState } from "@/ui/empty-state";
import { Menu, MenuItem } from "@/ui/menu";
import { ErrorNote } from "@/ui/ErrorNote";
import { TextSkeleton } from "@/ui/skeleton";
import { humanizeError } from "@/lib/errors";
import { isMobile, shareFile } from "@/lib/mobileFiles";
import {
  ipc,
  type SlideDeckStatus,
  type SlidesOcrOutcome,
  type SlidesOcrProgress,
  type SlidesProgress,
} from "@/lib/ipc";
import type { InkStroke } from "@/lib/ipc";
import { inkBySlide, slideInsets } from "@/lib/ink";
import type { Slide } from "@/lib/types";
import { handoutInk } from "./ink/handoutInk";
import { InkLayer } from "./ink/InkLayer";
import { SlideInkViewer } from "./ink/SlideInkViewer";
import { useSlideInk } from "./ink/useSlideInk";
import { panelActionButtonClass } from "./PanelActions";
import { SlideImage } from "./SlideImage";
import { MathText } from "@/ui/MathText";
import { formatMs } from "@/lib/time";
import { getSlidesSensitivity, sensitivityToThreshold } from "@/lib/slides";
import { usePlayer } from "@/stores/player";

/**
 * 提取进度的按钮文案。采样阶段是"通读整段视频"，一节 90 分钟的课要好几分钟，
 * 只写「提取中…」等于让人干等；拿不到时长时退化成不确定态。
 */
function progressLabel(progress: SlidesProgress | null, t: TFunction): string {
  if (!progress) return t("slides.extracting");
  if (progress.phase === "capture") return t("slides.captureProgress", { done: progress.done, total: progress.total });
  if (progress.total > 0) {
    return t("slides.samplingPercent", { percent: Math.min(99, Math.round((progress.done / progress.total) * 100)) });
  }
  return t("slides.sampling");
}

/**
 * 一次批量识别结束后说什么。
 *
 * 三件事必须分得开：中途叫停、部分失败、正常跑完。原来只有一句「已识别 N 页」，
 * 按下停止是它，额度耗尽后 90 页全挂也是它——用户没有任何线索。
 */
function ocrFeedbackText(outcome: SlidesOcrOutcome, t: TFunction): string {
  if (outcome.canceled) return t("slides.stoppedRecognized", { count: outcome.recognized });
  if (outcome.stoppedEarly) {
    const remaining = Math.max(0, outcome.total - outcome.attempted);
    const reason = outcome.error ? `：${humanizeError(outcome.error)}` : "";
    return t("slides.ocrPartialStop", { attempted: outcome.attempted, total: outcome.total, remaining, reason });
  }
  if (outcome.failed > 0) {
    const reason = outcome.error ? `：${humanizeError(outcome.error)}` : "";
    return t("slides.ocrPartialFail", { recognized: outcome.recognized, failed: outcome.failed, reason });
  }
  if (outcome.recognized === 0) return t("slides.ocrNoText");
  return outcome.formulas > 0
    ? t("slides.recognizedWithFormulas", { count: outcome.recognized, formulas: outcome.formulas })
    : t("slides.recognized", { count: outcome.recognized });
}

/** 导入的 PPT 那一行在文件名后面接着说的话：对上了几页、还在等认字的、要不要重新生成笔记。 */
function deckDetails(deck: SlideDeckStatus, justImported: boolean, t: TFunction): string {
  const parts = [
    deck.totalSlides === 0
      ? t("slides.deckNoSlides")
      : deck.matchedSlides > 0
        ? t("slides.deckMatched", { matched: deck.matchedPages })
        : t("slides.deckNoneMatched"),
  ];
  if (deck.slidesWaitingOcr > 0) parts.push(t("slides.deckWaiting", { count: deck.slidesWaitingOcr }));
  if (justImported) parts.push(t("slides.deckRegenerate"));
  const sep = t("slides.deckSep");
  return sep + parts.join(sep);
}

type SlidesOperation = "extract" | "pages-ocr" | "capture" | "frame-ocr" | "handout" | "pptx";
type RequestOperation = { requestId: string };
type PagesOcrRequest = RequestOperation & { force: boolean };
type FrameRequest = { atMs: number };

type OperationSnapshot<TData, TVariables> = {
  status: "idle" | "pending" | "error" | "success";
  submittedAt: number;
  data: TData | undefined;
  error: unknown;
  variables: TVariables | undefined;
};

function operationKey(videoId: string, operation: SlidesOperation) {
  return ["slides-panel", videoId, operation] as const;
}

/**
 * useMutation 的 observer 会随面板卸载而消失，但 MutationCache 中的任务仍在运行。
 * 从 cache 取同一视频、同一操作最近一次状态，让二级页切走再回来不会误回 idle。
 */
function useLatestOperation<TData, TVariables>(
  mutationKey: ReturnType<typeof operationKey>,
): OperationSnapshot<TData, TVariables> | undefined {
  const snapshots = useMutationState({
    filters: { mutationKey, exact: true },
    select: (mutation) => ({
      status: mutation.state.status,
      submittedAt: mutation.state.submittedAt,
      data: mutation.state.data as TData | undefined,
      error: mutation.state.error,
      variables: mutation.state.variables as TVariables | undefined,
    }),
  });
  return snapshots.reduce<OperationSnapshot<TData, TVariables> | undefined>(
    (latest, snapshot) =>
      !latest || snapshot.submittedAt >= latest.submittedAt ? snapshot : latest,
    undefined,
  );
}

const NO_SLIDES: Slide[] = [];

export function SlidesPanel({ videoId }: { videoId: string }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const requestSeek = usePlayer((s) => s.requestSeek);
  // 不订阅 currentMs（避免播放时每秒 4 次重渲染）；点「截图/OCR」时按需读取当前进度。
  const currentMs = () => usePlayer.getState().currentMs;

  const slidesQuery = useQuery({
    queryKey: qk.slides(videoId),
    queryFn: () => ipc.slides.list(videoId),
  });
  const shotsQuery = useQuery({
    queryKey: qk.screenshots(videoId),
    queryFn: () => ipc.slides.screenshots(videoId),
  });
  // 导入的 PPT 对上了几页。键挂在 slides 下面：提取、认字之后课件页一刷新它也跟着刷
  // （认完字后端会再对一遍页）。
  const deckQuery = useQuery({
    queryKey: qk.slideDeck(videoId),
    queryFn: () => ipc.slides.deckStatus(videoId),
  });
  const deck = deckQuery.data ?? null;
  const slides = slidesQuery.data ?? NO_SLIDES;
  const shots = shotsQuery.data ?? [];
  const pptxInput = useRef<HTMLInputElement>(null);
  // 课件上的手写批注：缩略图叠着画，点右下角的笔开大图写。
  const ink = useSlideInk(videoId, slides.length > 0);
  const inkStrokes = useMemo(() => {
    const map = new Map<number, InkStroke[]>();
    for (const [id, pages] of inkBySlide(slides, ink.pages)) {
      const strokes = pages.flatMap((page) => page.strokes);
      if (strokes.length > 0) map.set(id, strokes);
    }
    return map;
  }, [slides, ink.pages]);
  const [writing, setWriting] = useState<number | null>(null);

  const extractKey = operationKey(videoId, "extract");
  const pagesOcrKey = operationKey(videoId, "pages-ocr");
  const captureKey = operationKey(videoId, "capture");
  const frameOcrKey = operationKey(videoId, "frame-ocr");
  const handoutKey = operationKey(videoId, "handout");
  const pptxKey = operationKey(videoId, "pptx");

  const extractState = useLatestOperation<number, RequestOperation>(extractKey);
  const pagesOcrState = useLatestOperation<SlidesOcrOutcome, PagesOcrRequest>(pagesOcrKey);
  const captureState = useLatestOperation<unknown, FrameRequest>(captureKey);
  const frameOcrState = useLatestOperation<string, FrameRequest>(frameOcrKey);
  // 讲义要等大模型逐页写讲解，一份要几十秒。切到别的界面再回来时，组件已经重新挂载，
  // 只看 useMutation 自己的状态会回到空闲——任务明明还在后台跑，按钮却又能点了。
  const handoutState = useLatestOperation<string, void>(handoutKey);
  const pptxState = useLatestOperation<SlideDeckStatus, File>(pptxKey);

  const extractPending = extractState?.status === "pending";
  const pagesOcrPending = pagesOcrState?.status === "pending";
  const capturePending = captureState?.status === "pending";
  const frameOcrPending = frameOcrState?.status === "pending";
  const handoutPending = handoutState?.status === "pending";
  const pptxPending = pptxState?.status === "pending";

  // 进行中那次提取的进度与 requestId（供「停止」定位后台任务）。
  const [progress, setProgress] = useState<SlidesProgress | null>(null);
  const extractRequest = useRef<string | null>(null);
  // 课件页文字识别的进度与 requestId。导入时会自动认一遍，这里是补跑/换引擎重认的入口。
  const [pagesOcrProgress, setPagesOcrProgress] = useState<SlidesOcrProgress | null>(null);
  const startingOperations = useRef(new Set<SlidesOperation>());

  const extract = useMutation<number, unknown, RequestOperation>({
    mutationKey: extractKey,
    meta: taskMeta("slides-extract", { videoId }),
    // 灵敏度在「设置 → 课件提取」里调，这里取当前值换算成门槛（"自动"档为 null）。
    mutationFn: ({ requestId }) => {
      extractRequest.current = requestId;
      setProgress(null);
      return ipc.slides.extract(
        videoId,
        sensitivityToThreshold(getSlidesSensitivity()),
        requestId,
        setProgress,
      );
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.slides(videoId) });
      void qc.invalidateQueries({ queryKey: qk.silenceSkips(videoId) });
    },
    onSettled: () => {
      extractRequest.current = null;
      setProgress(null);
    },
  });
  const capture = useMutation<unknown, unknown, FrameRequest>({
    mutationKey: captureKey,
    mutationFn: ({ atMs }) => ipc.slides.capture(videoId, atMs),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.screenshots(videoId) }),
  });
  const ocr = useMutation<string, unknown, FrameRequest>({
    mutationKey: frameOcrKey,
    mutationFn: ({ atMs }) => ipc.tools.ocr(videoId, atMs),
  });
  // 讲义：每页课件配这一页的讲解要点。桌面端导出后直接在浏览器里打开（自动弹打印框，
  // 存成 PDF 一步到位）；移动端走系统分享。没配大模型时后端自动退回讲稿摘录。
  // 写过字的课件可以连手写一起印（`withInk`），按钮就变成一个两项的小菜单。
  const handoutMenu = useToolMenu();
  const handout = useMutation<string, unknown, boolean>({
    mutationKey: handoutKey,
    meta: taskMeta("handout", { videoId }),
    mutationFn: async (withInk) => {
      const mobile = isMobile();
      const path = await ipc.export.handout(videoId, {
        useAi: true,
        english: i18n.language.startsWith("en"),
        open: !mobile,
        ink: withInk ? await handoutInk(qc, videoId, slides, ink.read()) : [],
      });
      if (mobile) await shareFile(path, "text/html");
      return path;
    },
  });
  // 导入 PPT：读出每页文字和备注，对上的课件页文字换成原文（课件页列表和笔记上下文都变了）。
  const importPptx = useMutation<SlideDeckStatus, unknown, File>({
    mutationKey: pptxKey,
    mutationFn: (file) => ipc.slides.importPptx(videoId, file),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.slides(videoId) });
      releaseStart("pptx");
    },
  });
  const removeDeck = useMutation<void, unknown, void>({
    mutationFn: () => ipc.slides.removeDeck(videoId),
    onSuccess: () => {
      importPptx.reset();
      for (const mutation of qc.getMutationCache().findAll({ mutationKey: pptxKey, exact: true })) {
        qc.getMutationCache().remove(mutation);
      }
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: qk.slides(videoId) }),
  });
  // 整批认课件页上的文字。默认只认还没认过的页；按住 shift 点则全部重认（换了引擎时用）。
  const pagesOcr = useMutation<SlidesOcrOutcome, unknown, PagesOcrRequest>({
    mutationKey: pagesOcrKey,
    meta: taskMeta("slides-ocr", { videoId }),
    mutationFn: ({ force, requestId }) => {
      setPagesOcrProgress(null);
      return ipc.slides.ocr(videoId, requestId, force, setPagesOcrProgress);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.slides(videoId) });
      setPagesOcrProgress(null);
    },
  });
  // 「还没认过」是 ocr_text 为 null；认过但没认出可用文字的页记的是空串。
  // 按「有没有文字」来数的话，纯图页、封面页会永远算在「还没认」里，重认按钮永远出不来，
  // 而且每次重跑都要把它们再认一遍（云端 OCR 就是重复付费）。
  const pending = slides.filter((slide) => slide.ocr_text === null).length;
  const listReady = !slidesQuery.isPending && !slidesQuery.isError;
  const hasSlides = listReady && slides.length > 0;
  // OCR 结果复制成功的短暂反馈（1.5s）。
  const [copied, setCopied] = useState(false);
  async function copyOcrResult() {
    // clipboard 可能不可用（权限受限等）：静默降级，不显示假的成功。
    try {
      await navigator.clipboard.writeText(ocrResult ?? "");
    } catch {
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  }

  function startOnce(operation: SlidesOperation, start: () => void) {
    if (startingOperations.current.has(operation)) return;
    startingOperations.current.add(operation);
    start();
  }

  function releaseStart(operation: SlidesOperation) {
    startingOperations.current.delete(operation);
  }

  function startExtract() {
    if (slidesQuery.isPending || slidesQuery.isError || extractPending || pagesOcrPending) return;
    startOnce("extract", () =>
      extract.mutate(
        { requestId: crypto.randomUUID() },
        { onSettled: () => releaseStart("extract") },
      ),
    );
  }

  function startHandout(withInk: boolean) {
    handoutMenu.setOpen(false);
    if (handoutPending) return;
    startOnce("handout", () => handout.mutate(withInk, { onSettled: () => releaseStart("handout") }));
  }

  function startPagesOcr(force: boolean) {
    if (slidesQuery.isPending || slidesQuery.isError || pagesOcrPending || extractPending) return;
    startOnce("pages-ocr", () =>
      pagesOcr.mutate(
        { force, requestId: crypto.randomUUID() },
        { onSettled: () => releaseStart("pages-ocr") },
      ),
    );
  }

  function startCapture() {
    if (capturePending) return;
    startOnce("capture", () =>
      capture.mutate(
        { atMs: Math.floor(currentMs()) },
        { onSettled: () => releaseStart("capture") },
      ),
    );
  }

  function clearSettledFrameOcr() {
    ocr.reset();
    const cache = qc.getMutationCache();
    for (const mutation of cache.findAll({ mutationKey: frameOcrKey, exact: true })) {
      if (mutation.state.status !== "pending") cache.remove(mutation);
    }
  }

  function startFrameOcr() {
    if (frameOcrPending) return;
    clearSettledFrameOcr();
    startOnce("frame-ocr", () =>
      ocr.mutate(
        { atMs: Math.floor(currentMs()) },
        { onSettled: () => releaseStart("frame-ocr") },
      ),
    );
  }

  const pagesOcrFeedback =
    pagesOcrState?.status === "success" ? pagesOcrState.data ?? null : null;
  const ocrResult = frameOcrState?.status === "success" ? frameOcrState.data : undefined;

  return (
    <div className="flex h-full flex-col">
      {/* 左边写有几页，右边是操作。提取过课件以后，偶尔才用一次的几样（截图 OCR、导入 PPT、重认文字、
          重新提取）收进「⋯」：六个按钮排在一起会折成两行。正在跑的那样照旧露在外面，看得见进度、点得到停止。
          还没有课件页时全部露着，唯一的主操作「提取课件」在空状态正中；面板拖得很窄时按钮自己折行，别把它挤出去。 */}
      <div className="flex flex-none flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-[var(--border-subtle)] px-3 py-2.5">
        {hasSlides && (
          <span className="text-xs tabular-nums text-[var(--text-muted)]">
            {t("slides.pageCount", { count: slides.length })}
          </span>
        )}
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1.5">
          {pagesOcrPending ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                const requestId = pagesOcrState.variables?.requestId;
                if (requestId) void ipc.slides.cancelOcr(requestId);
              }}
              title={t("slides.stopOcrTitle")}
            >
              <Square className="h-3 w-3" />
              {pagesOcrProgress
                ? t("slides.ocrProgress", { done: pagesOcrProgress.done, total: pagesOcrProgress.total })
                : t("slides.ocrBusy")}
            </Button>
          ) : (
            hasSlides &&
            pending > 0 && (
              <Button
                size="sm"
                variant="ghost"
                disabled={extractPending}
                onClick={(event) => startPagesOcr(event.shiftKey)}
                title={t("slides.ocrPending", { count: pending })}
              >
                <ScanText className="h-3.5 w-3.5" />
                {t("slides.recognizeText")}
              </Button>
            )
          )}
          {hasSlides && (
            <div ref={handoutMenu.rootRef} className="relative">
              <Button
                ref={handoutMenu.triggerRef}
                size="sm"
                variant="ghost"
                disabled={handoutPending || extractPending}
                onClick={() => (inkStrokes.size > 0 ? handoutMenu.setOpen((open) => !open) : startHandout(false))}
                title={t("slides.handoutTitle")}
                {...(inkStrokes.size > 0 ? { "aria-haspopup": "menu", "aria-expanded": handoutMenu.open } : {})}
              >
                <FileText className="h-3.5 w-3.5" />
                {handoutPending ? t("slides.handoutBusy") : t("slides.handout")}
              </Button>
              {handoutMenu.open && (
                <Menu
                  aria-label={t("slides.handout")}
                  onClose={() => handoutMenu.setOpen(false)}
                  triggerRef={handoutMenu.triggerRef}
                  className="absolute right-0 top-full z-30 mt-1 w-max min-w-[180px]"
                >
                  <MenuItem onClick={() => startHandout(true)}>{t("slides.handoutWithInk")}</MenuItem>
                  <MenuItem onClick={() => startHandout(false)}>{t("slides.handoutPlain")}</MenuItem>
                </Menu>
              )}
            </div>
          )}
          <input
            ref={pptxInput}
            type="file"
            accept=".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation"
            className="hidden"
            data-testid="pptx-input"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) startOnce("pptx", () => importPptx.mutate(file));
            }}
          />
          {(!hasSlides || pptxPending) && (
            <Button
              size="sm"
              variant="ghost"
              disabled={pptxPending || pagesOcrPending || extractPending}
              onClick={() => pptxInput.current?.click()}
              title={t("slides.importPptxTitle")}
            >
              <FileUp className="h-3.5 w-3.5" />
              {pptxPending ? t("slides.importPptxBusy") : t("slides.importPptx")}
            </Button>
          )}
          {(!hasSlides || frameOcrPending) && (
            <Button
              size="sm"
              variant="ghost"
              disabled={frameOcrPending}
              onClick={startFrameOcr}
              title={t("slides.screenshotOcrTitle")}
            >
              <ScanText className="h-3.5 w-3.5" />
              {frameOcrPending ? t("slides.screenshotOcrBusy") : t("slides.screenshotOcr")}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={capturePending}
            onClick={startCapture}
            title={t("slides.screenshotTitle")}
          >
            <Camera className="h-3.5 w-3.5" />
            {capturePending ? t("slides.screenshotBusy") : t("slides.screenshot")}
          </Button>
          {extractPending && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                const requestId = extractState.variables?.requestId ?? extractRequest.current;
                if (requestId) void ipc.slides.cancelExtract(requestId);
              }}
              title={t("slides.stopExtractTitle")}
            >
              <Square className="h-3 w-3" />
              {t("slides.stopExtract")}
            </Button>
          )}
          {hasSlides && extractPending && (
            <Button size="sm" disabled title={t("slides.extractTitle")}>
              <Images className="h-3.5 w-3.5" />
              {progressLabel(progress, t)}
            </Button>
          )}
          {hasSlides && (
            <SlidesMoreMenu
              items={[
                {
                  icon: ScanText,
                  label: t("slides.screenshotOcr"),
                  title: t("slides.screenshotOcrTitle"),
                  disabled: frameOcrPending,
                  onSelect: startFrameOcr,
                },
                {
                  icon: FileUp,
                  label: t("slides.importPptx"),
                  title: t("slides.importPptxTitle"),
                  disabled: pptxPending || pagesOcrPending || extractPending,
                  onSelect: () => pptxInput.current?.click(),
                },
                ...(pending === 0
                  ? [
                      {
                        icon: RotateCw,
                        label: t("slides.reRecognize"),
                        title: t("slides.allRecognized"),
                        disabled: pagesOcrPending || extractPending,
                        onSelect: startPagesOcr,
                      },
                    ]
                  : []),
                {
                  icon: Images,
                  label: t("slides.reExtract"),
                  title: t("slides.extractTitle"),
                  disabled: extractPending || pagesOcrPending,
                  onSelect: startExtract,
                },
              ]}
            />
          )}
        </div>
      </div>

      {pptxState?.status === "error" && (
        <ErrorNote className="mx-3 mb-2 flex-none" error={pptxState.error} />
      )}
      {removeDeck.isError && (
        <ErrorNote
          className="mx-3 mb-2 flex-none"
          error={removeDeck.error}
          onRetry={() => removeDeck.mutate()}
        />
      )}
      {deck && (
        <div
          role="status"
          className="mx-3 mb-2 mt-2 flex flex-none flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-3 py-2 text-xs text-[var(--text-muted)]"
        >
          <span className="min-w-[14em] flex-1">
            <span className="text-[var(--text-normal)]">
              {t("slides.deckSummary", { name: deck.fileName, pages: deck.pages })}
            </span>
            {deckDetails(deck, pptxState?.status === "success", t)}
          </span>
          <Button
            size="sm"
            variant="ghost"
            disabled={removeDeck.isPending || pptxPending}
            onClick={() => removeDeck.mutate()}
            title={t("slides.removeDeckTitle")}
          >
            {t("slides.removeDeck")}
          </Button>
        </div>
      )}
      {pagesOcrState?.status === "error" && (
        <ErrorNote
          className="mx-3 mb-2 flex-none"
          error={pagesOcrState.error}
          onRetry={() => startPagesOcr(pagesOcrState.variables?.force ?? false)}
        />
      )}
      {pagesOcrFeedback && (
        // 有页失败就不能用绿色的成功样式：识别出来的页确实写进库了，可另外那些没有，
        // 而额度耗尽、鉴权失效正是从半路开始一页页失败的样子。
        <div
          role="status"
          className={`mx-3 mb-2 flex-none rounded-md px-3 py-2 text-xs ${
            pagesOcrFeedback.failed > 0 ||
            pagesOcrFeedback.canceled ||
            pagesOcrFeedback.stoppedEarly
              ? "bg-[var(--status-warn-bg)] text-[var(--status-warn)]"
              : "bg-[var(--status-ok-bg)] text-[var(--status-ok)]"
          }`}
        >
          {ocrFeedbackText(pagesOcrFeedback, t)}
        </div>
      )}
      {handoutState?.status === "error" && (
        <ErrorNote
          className="mx-3 mb-2 flex-none"
          error={handoutState.error}
          onRetry={() => startHandout(handoutState.variables ?? false)}
        />
      )}
      {extractState?.status === "error" && (
        <ErrorNote
          className="mx-3 mb-2 flex-none"
          error={extractState.error}
          onRetry={startExtract}
        />
      )}
      {ink.error != null && (
        <ErrorNote
          className="mx-3 mb-2 flex-none"
          error={ink.error}
          onRetry={() => void ink.refetch()}
        />
      )}
      {slidesQuery.isError && (
        <ErrorNote
          className="mx-3 mb-2 flex-none"
          error={slidesQuery.error}
          onRetry={() => void slidesQuery.refetch()}
        />
      )}
      {shotsQuery.isError && (
        <ErrorNote
          className="mx-3 mb-2 flex-none"
          error={shotsQuery.error}
          onRetry={() => void shotsQuery.refetch()}
        />
      )}
      {captureState?.status === "error" && (
        <ErrorNote
          className="mx-3 mb-2 flex-none"
          error={captureState.error}
          onRetry={startCapture}
        />
      )}
      {frameOcrState?.status === "error" && (
        <ErrorNote
          className="mx-3 mb-2 flex-none"
          error={frameOcrState.error}
          onRetry={startFrameOcr}
        />
      )}
      {ocrResult !== undefined && (
        <div className="flex-none border-b border-[var(--border-subtle)] bg-[var(--surface-card)] px-3 py-2 text-xs">
          <div className="mb-1 flex items-center justify-between">
            <span className="flex items-center gap-2 font-medium text-[var(--text-muted)]">
              {t("slides.ocrResultTitle")}
              {copied && (
                <span className="inline-flex items-center rounded-full bg-[var(--status-ok-bg)] px-1.5 py-0.5 font-medium text-[var(--status-ok)]">
                  {t("slides.copied")}
                </span>
              )}
            </span>
            <button
              aria-label={t("slides.closeOcr")}
              title={t("slides.close")}
              onClick={clearSettledFrameOcr}
              className="ca-touch-44 ca-workbench-touch grid h-9 w-9 place-items-center rounded text-[var(--text-muted)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
          <button
            className="block max-h-40 w-full overflow-y-auto whitespace-pre-wrap text-left text-[var(--text-normal)] hover:text-[var(--text-strong)]"
            onClick={() => void copyOcrResult()}
          >
            {/* 视觉模型会把公式认成 LaTeX，这里按 KaTeX 渲染；复制出去的仍是原文。 */}
            {ocrResult ? <MathText text={ocrResult} /> : t("slides.noOcrText")}
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-14 pt-3">
        {slidesQuery.isPending ? (
          <div className="p-1">
            <TextSkeleton lines={5} />
          </div>
        ) : slidesQuery.isError ? null : slides.length === 0 ? (
          <PanelEmptyState
            title={t("slides.emptyTitle")}
            description={t("slides.emptyDescription")}
            action={
              <Button
                size="sm"
                variant="primary"
                className="ca-touch-44 gap-1.5"
                disabled={extractPending || pagesOcrPending}
                onClick={startExtract}
                title={t("slides.extractTitle")}
              >
                <Images className="h-3.5 w-3.5" />
                {extractPending ? progressLabel(progress, t) : t("slides.extract")}
              </Button>
            }
          />
        ) : (
          <div className="grid grid-cols-2 gap-2.5">
            {slides.map((s) => (
              <SlideCard
                key={s.id}
                videoId={videoId}
                slide={s}
                strokes={inkStrokes.get(s.id)}
                onSeek={() => requestSeek(s.start_ms)}
                onWrite={() => setWriting(s.id)}
              />
            ))}
          </div>
        )}

        {shots.length > 0 && (
          <div className="mt-5">
            <div className="mb-2 text-xs font-medium text-[var(--text-muted)]">
              {t("slides.myScreenshots")}
            </div>
            <div className="flex gap-2 overflow-x-auto pb-1">
              {shots.map((sh) => (
                <button
                  key={sh.id}
                  onClick={() => requestSeek(sh.at_ms)}
                  className="shrink-0"
                  title={formatMs(sh.at_ms)}
                >
                  <SlideImage
                    videoId={videoId}
                    imagePath={sh.image_path}
                    alt={formatMs(sh.at_ms)}
                    className="h-16 rounded-lg border border-[var(--border-subtle)] hover:border-[var(--border-strong)]"
                  />
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      {writing != null && slides.length > 0 && (
        <SlideInkViewer
          videoId={videoId}
          slides={slides}
          initialSlideId={writing}
          ink={ink}
          onJump={(ms) => {
            setWriting(null);
            requestSeek(ms);
          }}
          onClose={() => setWriting(null)}
        />
      )}
    </div>
  );
}

type MoreAction = {
  icon: LucideIcon;
  label: string;
  title: string;
  disabled: boolean;
  /** 「重认文字」要看有没有按住 Shift，所以把它带过去。 */
  onSelect: (shiftKey: boolean) => void;
};

/** 工具条上挂在按钮下面的小菜单：点外面就收起。 */
function useToolMenu() {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  return { open, setOpen, rootRef, triggerRef };
}

/** 工具条最右边的「⋯」：偶尔才用一次的操作。 */
function SlidesMoreMenu({ items }: { items: MoreAction[] }) {
  const { t } = useTranslation();
  const { open, setOpen, rootRef, triggerRef } = useToolMenu();
  return (
    <div ref={rootRef} className="relative flex-none">
      <button
        ref={triggerRef}
        type="button"
        aria-label={t("slides.more")}
        title={t("slides.more")}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className={panelActionButtonClass}
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>
      {open && (
        <Menu
          aria-label={t("slides.more")}
          triggerRef={triggerRef}
          onClose={() => setOpen(false)}
          className="absolute right-0 top-full z-30 mt-1 w-max min-w-[160px]"
        >
          {items.map(({ icon: Icon, label, title, disabled, onSelect }) => (
            <MenuItem
              key={label}
              disabled={disabled}
              title={title}
              className="flex items-center gap-2"
              onClick={(event) => {
                setOpen(false);
                onSelect(event.shiftKey);
              }}
            >
              <Icon className="h-3.5 w-3.5 flex-none" aria-hidden="true" />
              {label}
            </MenuItem>
          ))}
        </Menu>
      )}
    </div>
  );
}

/** 一页课件：点图跳到这页讲的时候，右下角的笔打开大图写批注；写过的页叠着笔迹。 */
function SlideCard({
  videoId,
  slide,
  strokes,
  onSeek,
  onWrite,
}: {
  videoId: string;
  slide: Slide;
  strokes: InkStroke[] | undefined;
  onSeek: () => void;
  onWrite: () => void;
}) {
  const { t } = useTranslation();
  const [aspect, setAspect] = useState<number | null>(null);
  const crop = useMemo(() => slideInsets(slide), [slide]);
  const page = slide.page_no + 1;
  return (
    <div className="relative">
      <button
        type="button"
        onClick={onSeek}
        className="group block w-full overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card)] text-left transition hover:border-[var(--border-strong)] hover:shadow-[var(--shadow-card)]"
      >
        <span className="relative block">
          <SlideImage
            videoId={videoId}
            imagePath={slide.image_path}
            alt={`P${page}`}
            className="aspect-video w-full object-cover"
            onAspect={setAspect}
          />
          {strokes && aspect != null && (
            <InkLayer
              testId="slide-ink-thumb"
              strokes={strokes}
              crop={crop}
              aspect={aspect}
              className="pointer-events-none absolute inset-0 h-full w-full object-cover"
            />
          )}
        </span>
        <div className="flex h-8 items-center justify-between gap-1.5 pl-2 pr-9 text-xs text-[var(--text-muted)]">
          <span className="min-w-0 truncate font-medium text-[var(--text-normal)]">
            P{page}
            {slide.deck_page != null && (
              <span
                className="ml-1.5 font-normal text-[var(--text-muted)]"
                title={t("slides.deckPage", { page: slide.deck_page })}
              >
                · PPT {slide.deck_page}
              </span>
            )}
          </span>
          <span className="font-[family-name:var(--font-mono)] tabular-nums">{formatMs(slide.start_ms)}</span>
        </div>
      </button>
      <button
        type="button"
        className="ca-slide-pen"
        aria-label={t("slideInk.open", { page })}
        title={t("slideInk.openTitle")}
        onClick={onWrite}
      >
        <PenLine className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
