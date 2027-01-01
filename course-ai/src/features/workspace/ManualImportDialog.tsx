import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, FileUp, Upload } from "lucide-react";
import { Modal } from "@/ui/dialog";
import { Button } from "@/ui/button";
import { ipc, type ImportProblem, type ManualImportResult } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { decodeTextFile } from "@/lib/manualImport";
import type { QuizQuestion } from "@/lib/types";
import { humanizeError } from "@/lib/errors";

export type ManualImportKind = "quiz" | "cards";

/** 预览里最多列几处导不了的。 */
const MAX_PROBLEMS_SHOWN = 6;

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

/**
 * 手动导入习题 / 复习卡：粘贴或从文件读进来，边打边预览能导几题、哪几行导不了，确认后导入。
 * 习题导成这一讲题库里新的一套（「自己导入的」）；复习卡挂在这一讲下、立即到期，同一正面再导会跳过。
 */
export function ManualImportDialog({
  videoId,
  kind,
  open,
  onClose,
}: {
  videoId: string;
  kind: ManualImportKind;
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  const [fileError, setFileError] = useState<string | null>(null);
  const [result, setResult] = useState<ManualImportResult | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const debounced = useDebounced(text, 250);
  const hasText = debounced.trim().length > 0;

  useEffect(() => {
    if (!open) {
      setText("");
      setFileError(null);
      setResult(null);
    }
  }, [open]);

  const preview = useQuery({
    queryKey: qk.manualImportPreview(kind, videoId, debounced),
    queryFn: async () => {
      if (kind === "quiz") {
        const quiz = await ipc.srs.previewQuizImport(videoId, debounced);
        return { count: quiz.questions.length, questions: quiz.questions, problems: quiz.problems };
      }
      const cards = await ipc.srs.previewCardImport(debounced);
      return { count: cards.cards.length, questions: [] as QuizQuestion[], problems: cards.problems };
    },
    enabled: open && hasText,
    staleTime: Infinity,
    retry: false,
  });

  const commit = useMutation({
    mutationFn: () => (kind === "quiz" ? ipc.srs.importQuiz(videoId, text) : ipc.srs.importCards(videoId, text)),
    onSuccess: async (done) => {
      if (kind === "quiz") {
        await queryClient.invalidateQueries({ queryKey: qk.artifact("quiz", videoId) });
        onClose();
        return;
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: qk.srs.countDue() }),
        queryClient.invalidateQueries({ queryKey: qk.srs.dueByCourse() }),
        queryClient.invalidateQueries({ queryKey: qk.srs.cardBox() }),
        queryClient.invalidateQueries({ queryKey: qk.srs.nextDue() }),
      ]);
      setResult(done);
    },
  });

  async function readFile(files: FileList | null) {
    const file = files?.[0];
    if (fileRef.current) fileRef.current.value = "";
    if (!file) return;
    setFileError(null);
    try {
      setText(await decodeTextFile(file));
    } catch (error) {
      setFileError(t("manualImport.fileError", { error: humanizeError(error) }));
    }
  }

  const stale = text !== debounced;
  const data = hasText ? preview.data : undefined;
  const count = data?.count ?? 0;
  const problems: ImportProblem[] = data?.problems ?? [];
  const canImport = !stale && !preview.isFetching && count > 0 && !commit.isPending;

  const typeSummary = (questions: QuizQuestion[]) => {
    const counts = new Map<QuizQuestion["type"], number>();
    for (const question of questions) counts.set(question.type, (counts.get(question.type) ?? 0) + 1);
    return [...counts.entries()].map(([type, n]) => `${t(`quiz.types.${type}`)} ${n}`).join(" · ");
  };

  const problemText = (one: ImportProblem) =>
    one.line > 0 ? t("manualImport.problemAt", { line: one.line, message: one.message }) : one.message;

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t(`manualImport.${kind}.title`)}
      icon={<Upload className="h-4 w-4" />}
      size="lg"
    >
      {result ? (
        <div className="mt-2 space-y-4">
          <p className="text-sm text-[var(--text-normal)]">
            {result.skipped > 0
              ? t("manualImport.cards.doneWithSkipped", { count: result.added, skipped: result.skipped })
              : t("manualImport.cards.done", { count: result.added })}
          </p>
          <div className="flex justify-end">
            <Button type="button" variant="primary" size="sm" onClick={onClose}>
              {t("manualImport.close")}
            </Button>
          </div>
        </div>
      ) : (
        <>
          <p className="ca-t-xs mt-1 text-[var(--text-muted)]">{t(`manualImport.${kind}.hint`)}</p>
          <textarea
            aria-label={t(`manualImport.${kind}.inputLabel`)}
            className="mt-3 h-52 w-full resize-y rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm leading-relaxed text-[var(--text-strong)] outline-none transition placeholder:text-[var(--text-faint)] focus:border-[var(--focus-ring)]"
            value={text}
            placeholder={t(`manualImport.${kind}.placeholder`)}
            spellCheck={false}
            onChange={(event) => setText(event.target.value)}
          />
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="ca-touch-44 -ml-2 gap-1.5"
              onClick={() => fileRef.current?.click()}
            >
              <FileUp className="h-3.5 w-3.5" aria-hidden="true" />
              {t("manualImport.fromFile")}
            </Button>
            <input
              ref={fileRef}
              type="file"
              hidden
              data-testid="manual-import-file"
              accept={kind === "quiz" ? ".txt,.md,.json,text/plain" : ".txt,.md,.tsv,.csv,text/plain"}
              onChange={(event) => void readFile(event.target.files)}
            />
            {fileError && <span className="ca-t-xs text-[var(--status-err)]">{fileError}</span>}
          </div>

          <details className="ca-disclosure mt-2">
            <summary>
              <ChevronRight aria-hidden="true" />
              {t("manualImport.formats")}
            </summary>
            <div className="ca-disclosure-body">
              <pre className="ca-t-xs max-h-48 overflow-y-auto whitespace-pre-wrap font-[family-name:var(--font-app)] leading-relaxed text-[var(--text-normal)]">
                {t(`manualImport.${kind}.example`)}
              </pre>
              <p className="ca-t-2xs mt-2 text-[var(--text-faint)]">{t(`manualImport.${kind}.rules`)}</p>
            </div>
          </details>

          <div className="mt-3 min-h-[44px]" aria-live="polite">
            {!hasText ? null : preview.isError ? (
              <p className="ca-t-xs text-[var(--status-err)]">{humanizeError(preview.error)}</p>
            ) : data ? (
              <>
                <p className="text-sm text-[var(--text-strong)]">
                  {count > 0
                    ? t(`manualImport.${kind}.found`, { count })
                    : t(`manualImport.${kind}.noneFound`)}
                  {kind === "quiz" && count > 0 && (
                    <span className="ca-t-xs ml-2 text-[var(--text-faint)]">{typeSummary(data.questions)}</span>
                  )}
                </p>
                {problems.length > 0 && (
                  <div className="mt-1.5">
                    <p className="ca-t-xs text-[var(--text-muted)]">
                      {t("manualImport.problemsTitle", { count: problems.length })}
                    </p>
                    <ul className="ca-t-xs mt-1 space-y-0.5 text-[var(--text-muted)]">
                      {problems.slice(0, MAX_PROBLEMS_SHOWN).map((one, index) => (
                        <li key={`${one.line}-${index}`} className="flex gap-1.5">
                          <span aria-hidden="true" className="text-[var(--status-warn)]">
                            •
                          </span>
                          <span className="min-w-0">{problemText(one)}</span>
                        </li>
                      ))}
                    </ul>
                    {problems.length > MAX_PROBLEMS_SHOWN && (
                      <p className="ca-t-2xs mt-0.5 text-[var(--text-faint)]">
                        {t("manualImport.moreProblems", { count: problems.length - MAX_PROBLEMS_SHOWN })}
                      </p>
                    )}
                  </div>
                )}
              </>
            ) : null}
          </div>

          {commit.isError && <p className="mt-2 text-xs text-[var(--status-err)]">{humanizeError(commit.error)}</p>}
          <div className="mt-4 flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              {t("manualImport.cancel")}
            </Button>
            <Button type="button" variant="primary" size="sm" disabled={!canImport} onClick={() => commit.mutate()}>
              {count > 0 && !stale
                ? t(`manualImport.${kind}.importCount`, { count })
                : t(`manualImport.${kind}.import`)}
            </Button>
          </div>
        </>
      )}
    </Modal>
  );
}
