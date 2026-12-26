import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileUp, X } from "lucide-react";
import { Modal } from "@/ui/dialog";
import { Button } from "@/ui/button";
import { ipc, type SyllabusItem, type SyllabusView } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { AssistantImageError, imageFilesFromClipboard, prepareAssistantImage } from "@/lib/assistantImages";
import { decodeTextFile } from "@/lib/manualImport";
import { ocrTextToLines } from "@/lib/pdfText";
import { groupBySection } from "@/lib/syllabus";
import { humanizeError } from "@/lib/errors";

/** 考纲再长也不过几十页，再多就是整本书了。 */
const MAX_PDF_PAGES = 80;
/** 一次最多认几张图：一份考纲拍下来也就几张。 */
const MAX_IMAGES = 12;
/** Windows 上 HEIC 没有类型，按后缀认：打不开也照图说，不拿去当文本读。 */
const IMAGE_NAME = /\.(jpe?g|png|webp|gif|bmp|hei[cf])$/i;
/** 和后端 MAX_SOURCE_CHARS 一致。 */
const MAX_SOURCE_CHARS = 60_000;

/**
 * 导入考纲：粘贴，或从 PDF / Word / 文本文件、照片和截图读；边打边在本机拆成一条一条，
 * 能删、能改字，确认后存到这场考试上。
 */
export function SyllabusImportDialog({
  examPlanId,
  current,
  onClose,
  onSaved,
}: {
  examPlanId: string;
  /** 已经导入过的那份：打开时接着它改。 */
  current: SyllabusView | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [text, setText] = useState(current?.source_text ?? "");
  const [debounced, setDebounced] = useState(text);
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const [edits, setEdits] = useState<ReadonlyMap<string, string>>(new Map());
  const [reading, setReading] = useState(false);
  /** 正在认第几张图；读文件时是 null。 */
  const [page, setPage] = useState<{ now: number; total: number } | null>(null);
  /** 有字是从图里认出来的：提醒对一遍。 */
  const [recognized, setRecognized] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const openRef = useRef(true);
  useEffect(() => {
    openRef.current = true;
    return () => {
      openRef.current = false;
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(text), 250);
    return () => window.clearTimeout(timer);
  }, [text]);

  // 原文没动过就用存着的那份：上次删掉、改过的条目不会又冒出来。
  const untouched = current != null && debounced === current.source_text;
  const hasText = debounced.trim().length > 0;
  const preview = useQuery({
    queryKey: qk.syllabus.preview(debounced),
    queryFn: () => ipc.syllabus.preview(debounced),
    enabled: hasText && !untouched,
    staleTime: Infinity,
    gcTime: 60_000,
    retry: false,
  });
  const parsed: SyllabusItem[] = useMemo(
    () => (untouched ? current.items : (preview.data?.items ?? [])),
    [untouched, current, preview.data],
  );
  const items = useMemo(() => parsed.filter((item) => !removed.has(item.id)), [parsed, removed]);
  const groups = useMemo(() => groupBySection(items), [items]);

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: qk.syllabus.briefs() }),
      queryClient.invalidateQueries({ queryKey: qk.syllabus.one(examPlanId) }),
    ]);
  const save = useMutation({
    mutationFn: () =>
      ipc.syllabus.save(
        examPlanId,
        debounced,
        items.map(({ id, section, text: original, level }) => ({
          id,
          section,
          text: edits.get(id) ?? original,
          level,
        })),
      ),
    onSuccess: async () => {
      await refresh();
      onSaved();
    },
  });
  const remove = useMutation({
    mutationFn: () => ipc.syllabus.remove(examPlanId),
    onSuccess: async () => {
      await refresh();
      onClose();
    },
  });
  const busy = save.isPending || remove.isPending;

  /** 照片、截图：一张张认，认出的接在已有的字后面——手机上多半一页一页拍。 */
  async function readImages(images: File[]) {
    setFileError(null);
    setReading(true);
    const wanted = images.slice(0, MAX_IMAGES);
    let empty = 0;
    try {
      for (const [index, image] of wanted.entries()) {
        // 关了对话框，剩下的就不认了（云端识字按张计费）。
        if (!openRef.current) return;
        setPage({ now: index + 1, total: wanted.length });
        const read = ocrTextToLines(await ipc.tools.ocrImage(await prepareAssistantImage(image))).join("\n");
        if (!read) {
          empty += 1;
          continue;
        }
        setText((before) => (before.trim() ? `${before.trimEnd()}\n${read}` : read));
        setRecognized(true);
      }
      if (empty > 0) setFileError(t("syllabus.emptyImages", { count: empty }));
      else if (images.length > MAX_IMAGES) setFileError(t("syllabus.tooManyImages", { max: MAX_IMAGES }));
    } catch (error) {
      setFileError(error instanceof AssistantImageError ? t("syllabus.badImage") : humanizeError(error));
    } finally {
      setReading(false);
      setPage(null);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function readFile(files: FileList | null) {
    const images = Array.from(files ?? []).filter(
      (one) => one.type.startsWith("image/") || IMAGE_NAME.test(one.name),
    );
    if (images.length > 0) return readImages(images);
    const file = files?.[0];
    if (!file) return;
    setFileError(null);
    setReading(true);
    try {
      const name = file.name.toLowerCase();
      let read: string;
      if (name.endsWith(".pdf")) {
        const { extractPdfLines } = await import("@/lib/pdfDocument");
        read = await extractPdfLines(await file.arrayBuffer(), {
          maxPages: MAX_PDF_PAGES,
          ocr: (image) => ipc.tools.ocrImage(image),
        });
      } else if (name.endsWith(".docx")) {
        read = await ipc.syllabus.docxText(file);
      } else if (name.endsWith(".doc")) {
        throw new Error(t("syllabus.oldDoc"));
      } else {
        read = await decodeTextFile(file);
      }
      if (!read.trim()) throw new Error(t("syllabus.emptyFile"));
      setText(read);
      setRecognized(false);
    } catch (error) {
      const reason = (error as { reason?: string } | null)?.reason;
      setFileError(
        reason === "password" || reason === "invalid"
          ? t(`documentImport.errors.${reason}`)
          : reason === "pages"
            ? t("syllabus.tooManyPages", { max: MAX_PDF_PAGES })
            : humanizeError(error),
      );
    } finally {
      setReading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  const stale = text !== debounced;
  const settled = !stale && !preview.isFetching;
  const skipped = untouched ? 0 : (preview.data?.skipped ?? 0);
  const truncated = !untouched && (preview.data?.truncated ?? false);

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      locked={busy}
      title={current ? t("syllabus.reimportTitle") : t("syllabus.importTitle")}
      size="lg"
    >
      <p className="ca-t-xs mt-1 text-[var(--text-muted)]">{t("syllabus.importHint")}</p>
      <textarea
        aria-label={t("syllabus.sourceLabel")}
        className="mt-3 h-28 w-full sm:h-36 resize-y rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm leading-relaxed text-[var(--text-strong)] outline-none transition placeholder:text-[var(--text-faint)] focus:border-[var(--focus-ring)]"
        value={text}
        maxLength={MAX_SOURCE_CHARS}
        placeholder={t("syllabus.placeholder")}
        spellCheck={false}
        onChange={(event) => setText(event.target.value)}
        onPaste={(event) => {
          // 从 Word、网页复制时文字和图都在，照常粘贴文字。
          const images = imageFilesFromClipboard(event.clipboardData);
          if (reading || images.length === 0 || event.clipboardData.getData("text/plain")) return;
          event.preventDefault();
          void readImages(images);
        }}
      />
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="ca-touch-44 gap-1.5 px-0 hover:bg-transparent"
          disabled={reading}
          onClick={() => fileRef.current?.click()}
        >
          <FileUp className="h-3.5 w-3.5" aria-hidden="true" />
          {page && page.total > 1
            ? t("syllabus.readingImage", page)
            : reading
              ? t("syllabus.readingFile")
              : t("syllabus.fromFile")}
        </Button>
        <input
          ref={fileRef}
          type="file"
          hidden
          multiple
          data-testid="syllabus-file"
          accept=".pdf,.docx,.txt,.md,application/pdf,text/plain,image/*"
          onChange={(event) => void readFile(event.target.files)}
        />
        {fileError && (
          <span role="alert" className="ca-t-xs text-[var(--status-err)]">
            {fileError}
          </span>
        )}
        {recognized && !reading && !fileError && (
          <span className="ca-t-xs text-[var(--text-muted)]">{t("syllabus.checkRecognized")}</span>
        )}
      </div>

      <div className="mt-2 min-h-6" aria-live="polite">
        {!hasText ? null : preview.isError ? (
          <p className="ca-t-xs text-[var(--status-err)]">{humanizeError(preview.error)}</p>
        ) : untouched || preview.data ? (
          <p className="text-sm text-[var(--text-strong)]">
            {items.length > 0 ? t("syllabus.found", { count: items.length }) : t("syllabus.noneFound")}
            <span className="ca-t-xs ml-2 text-[var(--text-faint)]">
              {[
                skipped > 0 ? t("syllabus.skipped", { count: skipped }) : null,
                truncated ? t("syllabus.truncated") : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </p>
        ) : null}
      </div>
      {items.length > 0 && (
        <div
          role="group"
          aria-label={t("syllabus.previewLabel")}
          className="ca-syllabus-preview mt-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card)]"
        >
          {groups.map((group, index) => (
            <section key={`${index}-${group.section}`}>
              {group.section && <h3>{group.section}</h3>}
              <ul>
                {group.items.map((item) => (
                  <li key={item.id}>
                    <input
                      value={edits.get(item.id) ?? item.text}
                      maxLength={120}
                      aria-label={t("syllabus.editItem", { text: item.text })}
                      onChange={(event) =>
                        setEdits((prev) => new Map(prev).set(item.id, event.target.value))
                      }
                    />
                    <button
                      type="button"
                      aria-label={t("syllabus.removeItem", { text: item.text })}
                      title={t("syllabus.removeItemShort")}
                      onClick={() => setRemoved((prev) => new Set(prev).add(item.id))}
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      {(save.isError || remove.isError) && (
        <p role="alert" className="mt-2 text-xs text-[var(--status-err)]">
          {humanizeError(save.error ?? remove.error)}
        </p>
      )}
      {confirmDelete ? (
        <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
          <p className="min-w-0 flex-1 text-sm text-[var(--text-normal)]">{t("syllabus.deleteConfirm")}</p>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setConfirmDelete(false)}>
            {t("common.cancel")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => remove.mutate()}
            className="text-[var(--status-err)]"
          >
            {t("syllabus.delete")}
          </Button>
        </div>
      ) : (
        <div className="mt-4 flex items-center gap-2">
          {current && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => setConfirmDelete(true)}
              className="px-0 text-[var(--status-err)] hover:bg-transparent"
            >
              {t("syllabus.delete")}
            </Button>
          )}
          <span className="flex-1" />
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={busy || reading || !settled || items.length === 0}
            onClick={() => save.mutate()}
          >
            {t("syllabus.save", { count: items.length })}
          </Button>
        </div>
      )}
    </Modal>
  );
}
