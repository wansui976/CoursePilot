import { ImportErrorNote } from "./ImportRepair";
import { useImportActions } from "./importStages";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { BookOpen } from "lucide-react";
import { Modal } from "@/ui/dialog";
import { Button } from "@/ui/button";
import { ipc } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import {
  documentKindOfPath,
  documentOf,
  draftChars,
  figuresIn,
  pageLabel,
  sectionChoices,
  visualPagesIn,
  withoutFigures,
  type DocumentDraft,
  type DocumentKind,
  type SectionChoice,
  type VisualPage,
} from "@/lib/documents";
import type { PdfExtractProgress } from "@/lib/pdfDocument";

function stemOf(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? path;
  const dot = name.lastIndexOf(".");
  return (dot > 0 ? name.slice(0, dot) : name).trim();
}

const KIND_LABEL: Record<DocumentKind, string> = { pdf: "PDF", docx: "Word", epub: "EPUB" };

type Phase =
  | { kind: "reading"; progress: PdfExtractProgress | null }
  | {
      kind: "ready";
      draft: DocumentDraft;
      ocrPages: number;
      bytes: ArrayBuffer | null;
      /** PDF 里排了公式、有插图的页。 */
      visual: VisualPage[];
    }
  | { kind: "error"; error: unknown };

/**
 * 导入文字教材：读 PDF / Word / EPUB → 按目录拆成几讲（可换拆法、取消勾选封面目录这类）→ 导入。
 * 导进来的每一讲走和视频同一条流水线（章节、摘要、笔记、出题），只是不用语音识别。
 */
export function ImportDocumentDialog({
  courseId,
  path,
  onClose,
  returnFocusRef,
}: {
  courseId: string;
  path: string;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const { t, i18n } = useTranslation();
  const imports = useImportActions();
  const queryClient = useQueryClient();
  const restoreFocusRef = useRef<HTMLElement | null>(
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const [phase, setPhase] = useState<Phase>({ kind: "reading", progress: null });
  const [choiceId, setChoiceId] = useState<string | null>(null);
  const [unchecked, setUnchecked] = useState<ReadonlySet<number>>(new Set());
  const [checked, setChecked] = useState<ReadonlySet<number>>(new Set());
  /** 导入之后还在做的事：画封面、画要看图的页。 */
  const [step, setStep] = useState<{ kind: "covers" } | { kind: "pages"; done: number; total: number } | null>(
    null,
  );
  const [readImages, setReadImages] = useState(true);
  const kind = documentKindOfPath(path);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let live = true;
    setPhase({ kind: "reading", progress: null });
    (async () => {
      try {
        if (kind === "docx" || kind === "epub") {
          const draft = await ipc.documents.parse(path);
          if (live) setPhase({ kind: "ready", draft, ocrPages: 0, bytes: null, visual: [] });
          return;
        }
        if (kind !== "pdf") throw new Error(t("documentImport.errors.unsupported"));
        const bytes = await ipc.documents.readFile(path);
        const { extractPdfDraft } = await import("@/lib/pdfDocument");
        const result = await extractPdfDraft(bytes.slice(0), stemOf(path), {
          signal: controller.signal,
          onProgress: (progress) => {
            if (live) setPhase({ kind: "reading", progress });
          },
          ocr: (image) => ipc.tools.ocrImage(image),
        });
        if (draftChars(result.draft) === 0) throw new Error(t("documentImport.errors.empty"));
        if (live) {
          setPhase({
            kind: "ready",
            draft: result.draft,
            ocrPages: result.ocrPages,
            bytes,
            visual: result.visual ?? [],
          });
        }
      } catch (error) {
        if (!live) return;
        const reason = (error as { reason?: string } | null)?.reason;
        if (reason === "password" || reason === "invalid") {
          setPhase({ kind: "error", error: new Error(t(`documentImport.errors.${reason}`)) });
        } else {
          setPhase({ kind: "error", error });
        }
      }
    })();
    return () => {
      live = false;
      controller.abort();
    };
  }, [kind, path, t, attempt]);

  const frontMatter = t("documentImport.frontMatter");
  const choices = useMemo(
    () => (phase.kind === "ready" ? sectionChoices(phase.draft, frontMatter) : []),
    [phase, frontMatter],
  );
  const choice: SectionChoice | undefined =
    choices.find((one) => one.id === choiceId) ?? choices[0];
  const isChecked = (index: number) => {
    const section = choice?.sections[index];
    if (!section) return false;
    return section.suggested ? !unchecked.has(index) : checked.has(index);
  };
  const picked = choice ? choice.sections.filter((_, index) => isChecked(index)) : [];

  // 选中的几讲里要看图的：PDF 按页，Word、电子书按图。
  const visualPicked = phase.kind === "ready" ? visualPagesIn(phase.visual, picked) : [];
  const imageCount =
    phase.kind !== "ready"
      ? 0
      : phase.draft.kind === "pdf"
        ? visualPicked.length
        : figuresIn(phase.draft, picked);

  function pickChoice(id: string) {
    setChoiceId(id);
    setUnchecked(new Set());
    setChecked(new Set());
  }

  function toggle(index: number) {
    const section = choice?.sections[index];
    if (!section) return;
    const flip = (set: ReadonlySet<number>) => {
      const next = new Set(set);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    };
    if (section.suggested) setUnchecked(flip);
    else setChecked(flip);
  }

  const outlineLabels = useMemo(() => {
    const labels = new Map<string, string>();
    choices
      .filter((one) => one.kind === "outline")
      .forEach((one, index) => {
        labels.set(one.id, t(index === 0 ? "documentImport.byChapter" : "documentImport.bySection"));
      });
    return labels;
  }, [choices, t]);

  function choiceLabel(one: SectionChoice): string {
    if (one.kind === "whole") return t("documentImport.whole");
    const name = one.kind === "pages" ? t("documentImport.byPages") : outlineLabels.get(one.id) ?? "";
    return t("documentImport.choiceCount", { name, count: one.sections.length });
  }

  function formatChars(chars: number): string {
    if (i18n.language.startsWith("zh") && chars >= 10_000) {
      return t("documentImport.charsWan", { value: (chars / 10_000).toFixed(1) });
    }
    if (!i18n.language.startsWith("zh") && chars >= 1_000) {
      return t("documentImport.charsK", { value: (chars / 1_000).toFixed(1) });
    }
    return t("documentImport.chars", { count: chars });
  }

  const commit = useMutation({
    mutationFn: async () => {
      if (phase.kind !== "ready") return [];
      const plans = picked.map(({ title, first_page, last_page }) => ({ title, first_page, last_page }));
      const isPdf = phase.draft.kind === "pdf";
      const read = readImages && imageCount > 0;
      // Word、电子书不看图：把图的路径去掉，后端就不取图；PDF 要看图：先别开始处理，等这边把页画好存进去。
      const draft = !isPdf && !read ? withoutFigures(phase.draft) : phase.draft;
      const defer = isPdf && read;
      const videos = await imports.importDocument(courseId, path, draft, plans, defer);
      queryClient.invalidateQueries({ queryKey: qk.videos.list(courseId) });
      // 这次新建的讲次（同一段再导一次给回的已有讲次不动）。
      const fresh = videos.filter((video) => video.processed_status === "pending");
      try {
        // PDF：每讲第一页画成封面（课程卡、课桌上用）。画不出来也不算导入失败。
        if (phase.bytes && videos.length > 0) {
          setStep({ kind: "covers" });
          try {
            const { renderCovers } = await import("@/lib/pdfDocument");
            const firstPages = videos.map((video) => documentOf(video)?.firstPage ?? 0);
            const covers = await renderCovers(phase.bytes.slice(0), firstPages);
            await Promise.all(
              videos.map(async (video, index) => {
                const cover = covers.get(firstPages[index]);
                if (!cover) return;
                try {
                  await ipc.documents.saveCover(video.id, cover);
                  queryClient.invalidateQueries({ queryKey: qk.videoCover(video.id) });
                } catch {
                  // 封面存不进去：退回黑板封面。
                }
              }),
            );
          } catch {
            // 同上。
          }
        }
        // PDF：排了公式、有插图的页画成图存进各讲，处理时让模型看图重写。画不出来的页照旧用取出的文字。
        if (defer && phase.bytes) {
          const targets = fresh.flatMap((video) => {
            const doc = documentOf(video);
            if (!doc) return [];
            return visualPagesIn(phase.visual, [{ first_page: doc.firstPage, last_page: doc.lastPage }]).map(
              (one) => ({ videoId: video.id, page: one.page }),
            );
          });
          if (targets.length > 0) {
            setStep({ kind: "pages", done: 0, total: targets.length });
            try {
              const { renderPageImages } = await import("@/lib/pdfDocument");
              const owners = new Map(targets.map((target) => [target.page, target.videoId]));
              await renderPageImages(
                phase.bytes.slice(0),
                targets.map((target) => target.page),
                async (page, jpeg) => {
                  const videoId = owners.get(page);
                  if (!videoId) return;
                  try {
                    await ipc.documents.savePageImage(videoId, page, jpeg);
                  } catch {
                    // 存不进去：这一页照旧用取出的文字。
                  }
                },
                { onProgress: (done, total) => setStep({ kind: "pages", done, total }) },
              );
            } catch {
              // 画不出来：这几讲照旧用取出的文字处理。
            }
          }
        }
      } finally {
        // 先别处理的那几讲：图存好了（或者画失败了），现在开始处理。
        if (defer && fresh.length > 0) {
          try {
            await ipc.documents.processImports(fresh.map((video) => video.id));
          } catch {
            // 排不进去：这几讲留在课程里，「处理」照样能点。
          }
        }
      }
      return videos;
    },
    onSuccess: () => onClose(),
    onSettled: () => setStep(null),
  });

  const draft = phase.kind === "ready" ? phase.draft : null;
  const pageCount = draft?.pages.length ?? 0;
  const progress = phase.kind === "reading" ? phase.progress : null;

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      locked={commit.isPending}
      title={t("documentImport.title")}
      icon={<BookOpen className="h-4 w-4" />}
      size="lg"
      className="flex flex-col"
      returnFocusTo={() => returnFocusRef?.current ?? restoreFocusRef.current}
    >
      <p className="mt-0.5 flex-none truncate font-[family-name:var(--font-display)] text-base text-[var(--text-strong)]">
        {stemOf(path)}
      </p>

      {phase.kind === "reading" && (
        <div className="mt-3 space-y-3" aria-live="polite">
          <p className="text-sm text-[var(--text-muted)]">
            {progress == null
              ? t("documentImport.reading")
              : progress.phase === "ocr"
                ? t("documentImport.ocrProgress", { done: progress.done + 1, total: progress.total })
                : t("documentImport.readProgress", { done: progress.done, total: progress.total })}
          </p>
          {progress && (
            <div className="h-1 overflow-hidden rounded-full bg-[var(--border-subtle)]" aria-hidden="true">
              <div
                className="ca-fill-ink h-full rounded-full"
                style={{ width: `${Math.round((Math.min(progress.done, progress.total) / Math.max(1, progress.total)) * 100)}%` }}
              />
            </div>
          )}
          {progress?.phase === "ocr" && (
            <p className="ca-t-xs text-[var(--text-faint)]">{t("documentImport.ocrHint")}</p>
          )}
          <div className="flex justify-end">
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              {t("documentImport.cancel")}
            </Button>
          </div>
        </div>
      )}

      {phase.kind === "error" && (
        <div className="mt-3 space-y-3">
          <ImportErrorNote source="document" retry={() => setAttempt((n) => n + 1)} error={phase.error} />
          <div className="flex justify-end">
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              {t("common.close")}
            </Button>
          </div>
        </div>
      )}

      {draft && choice && (
        <>
          <p className="ca-t-xs mt-1 text-[var(--text-muted)] tabular-nums">
            {t("documentImport.meta", {
              kind: KIND_LABEL[draft.kind],
              pages: pageCount,
              chars: formatChars(draftChars(draft)),
            })}
          </p>
          {phase.kind === "ready" && phase.ocrPages > 0 && (
            <p className="ca-t-xs mt-2 text-[var(--text-muted)]">
              {t("documentImport.ocrNote", { count: phase.ocrPages })}
            </p>
          )}
          {draft.estimated_pages && (
            <p className="ca-t-xs mt-2 text-[var(--text-muted)]">
              {t(draft.kind === "epub" ? "documentImport.estimatedPagesEpub" : "documentImport.estimatedPages")}
            </p>
          )}

          <p className="mt-4 text-xs font-medium text-[var(--text-muted)]">{t("documentImport.splitLabel")}</p>
          <div
            role="radiogroup"
            aria-label={t("documentImport.splitLabel")}
            className="mt-1.5 flex flex-wrap gap-1.5"
          >
            {choices.map((one) => {
              const active = one.id === choice.id;
              return (
                <button
                  key={one.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={commit.isPending}
                  onClick={() => pickChoice(one.id)}
                  className={cn(
                    "ca-touch-44 rounded-md border px-2.5 py-1 text-xs transition-colors",
                    // 选中用中性底：一屏里的主题色只留给「导入」。
                    active
                      ? "border-[var(--border-strong)] bg-[var(--surface-card-active)] font-medium text-[var(--text-strong)]"
                      : "border-[var(--border-subtle)] text-[var(--text-muted)] hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]",
                  )}
                >
                  {choiceLabel(one)}
                </button>
              );
            })}
          </div>

          <ul
            className="mt-3 max-h-[min(46vh,360px)] min-h-0 [@media(max-height:500px)]:min-h-32 flex-1 overflow-y-auto overscroll-contain border-y border-[var(--border-faint)] py-1"
            aria-label={t("documentImport.sections")}
          >
            {choice.sections.map((section, index) => (
              <li key={`${choice.id}-${section.first_page}-${index}`}>
                {/* 整行都是点按区（触屏上撑到 44px），勾选框本身保持小；勾上用中性色，主题色只留给「导入」。 */}
                <label className="ca-touch-44 flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-[var(--surface-card-hover)]">
                  <input
                    type="checkbox"
                    checked={isChecked(index)}
                    disabled={commit.isPending}
                    onChange={() => toggle(index)}
                    aria-label={section.title}
                  />
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate font-[family-name:var(--font-reading)] text-sm",
                      isChecked(index) ? "text-[var(--text-strong)]" : "text-[var(--text-muted)]",
                    )}
                    title={section.title}
                  >
                    {section.title}
                  </span>
                  <span className="flex-none font-[family-name:var(--font-mono)] text-[length:var(--fs-2xs)] text-[var(--text-faint)]">
                    {section.first_page === section.last_page
                      ? pageLabel(section.first_page)
                      : `${pageLabel(section.first_page)}–${pageLabel(section.last_page)}`}
                  </span>
                  <span className="w-[4.5em] flex-none text-right text-[length:var(--fs-2xs)] tabular-nums text-[var(--text-faint)]">
                    {formatChars(section.chars)}
                  </span>
                </label>
              </li>
            ))}
          </ul>

          {imageCount > 0 && (
            <div className="mt-3">
              <label className="ca-touch-44 flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-[var(--surface-card-hover)]">
                <input
                  type="checkbox"
                  checked={readImages}
                  disabled={commit.isPending}
                  onChange={(event) => setReadImages(event.target.checked)}
                />
                <span className="min-w-0 flex-1 text-sm text-[var(--text-strong)]">
                  {draft.kind === "pdf"
                    ? t("documentImport.readPdfImages", { count: imageCount })
                    : t("documentImport.readFigures", { count: imageCount })}
                </span>
              </label>
              <p className="ca-t-xs mt-0.5 pl-[34px] pr-2 text-[var(--text-faint)]">
                {draft.kind === "pdf"
                  ? t("documentImport.readImagesPdfHint", {
                      formula: visualPicked.filter((one) => one.formula).length,
                      figure: visualPicked.filter((one) => one.figure).length,
                    })
                  : t("documentImport.readFiguresHint")}
              </p>
            </div>
          )}

          <p className="ca-t-xs mt-2 text-[var(--text-faint)]">{t("documentImport.pipelineHint")}</p>

          {commit.isError && <ImportErrorNote source="document" retry={() => commit.mutate()} className="mt-2" error={commit.error} />}

          <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={commit.isPending} onClick={onClose}>
              {t("documentImport.cancel")}
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={picked.length === 0 || commit.isPending}
              onClick={() => commit.mutate()}
            >
              {commit.isPending
                ? step?.kind === "pages"
                  ? t("documentImport.pageImagesStep", { done: step.done, total: step.total })
                  : t(step?.kind === "covers" ? "documentImport.coverStep" : "documentImport.importing")
                : t("documentImport.importCount", { count: picked.length })}
            </Button>
          </div>
        </>
      )}
    </Modal>
  );
}
