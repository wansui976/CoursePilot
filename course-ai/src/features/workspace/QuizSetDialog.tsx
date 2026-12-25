import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { Brain, Check, Code, Lightbulb, ListPlus, Microscope, PenLine, Scale, type LucideIcon } from "lucide-react";
import { Modal } from "@/ui/dialog";
import { Button } from "@/ui/button";
import { Switch } from "@/ui/switch";
import { ipc } from "@/lib/ipc";
import type { QuizStyle } from "@/lib/types";
import { QUIZ_STYLES } from "@/lib/quizStyles";
import { queries } from "@/lib/queries";
import { runnableLang } from "@/lib/runnableCode";
import { formatFileSize } from "@/lib/fileSize";
import { useCanRunCode } from "@/ui/CodeRun";
import { useCodeRuntime } from "@/stores/codeRuntime";
import { qk } from "@/lib/queryKeys";
import { humanizeError } from "@/lib/errors";

const STYLE_ICONS: Record<QuizStyle, LucideIcon> = {
  recall: Brain,
  apply: Lightbulb,
  correct: PenLine,
  contrast: Scale,
  reason: Microscope,
  code: Code,
};

/**
 * 「写代码」给不给选：这一讲抄出过能在本机跑的代码才行；课件里像有代码、还没抄的先灰着，
 * 说明去哪抄；没有代码的课、跑不了代码的设备上不出现。
 */
function useCodeStyle(videoId: string, open: boolean) {
  const canRun = useCanRunCode(open);
  const lecture = useQuery({ ...queries.lectureCode(videoId), enabled: open && canRun }).data;
  const { progress, error, download } = useCodeRuntime();
  const python = useMemo(
    () => (lecture?.snippets ?? []).flatMap((one) => (runnableLang(one.lang) === "python" ? [one.code] : [])),
    [lecture],
  );
  // 每道题都要先在本机跑一遍：有 Python 代码就得先有 Python 和这几段用到的包。
  const missing = useQuery({
    queryKey: qk.codeMissing(python),
    queryFn: () => ipc.code.missing(python),
    enabled: open && canRun && python.length > 0,
  });
  if (!canRun || !lecture) return null;
  const langs = lecture.snippets.map((snippet) => runnableLang(snippet.lang)).filter((lang) => lang != null);
  if (langs.length === 0 && (lecture.scanned || lecture.spots === 0)) return null;
  return {
    ready: langs.length > 0,
    missing: python.length > 0 ? (missing.data ?? null) : null,
    progress,
    error,
    download: async (packages: string[]) => {
      await download(packages);
      await missing.refetch();
    },
  };
}

/**
 * 「再出一套」：选风格、写本课程的出题要求（同一门课的视频共用），默认追加为新的一套。
 */
export function QuizSetDialog({
  videoId,
  open,
  onClose,
  onStart,
}: {
  videoId: string;
  open: boolean;
  onClose: () => void;
  onStart: (options: { style: QuizStyle; append: boolean }) => void;
}) {
  const { t } = useTranslation();
  const [picked, setStyle] = useState<QuizStyle>("apply");
  const code = useCodeStyle(videoId, open);
  // 换到没有代码的讲：上次选的「写代码」不作数。
  const style = picked === "code" && !code?.ready ? "apply" : picked;
  const missing = style === "code" ? code?.missing : null;
  const size = formatFileSize(missing?.size ?? 0);
  const names = missing?.packages.join(t("common.listSep"));
  const needs = !missing?.python ? "quiz.code.needsPackages" : names ? "quiz.code.needsPythonWith" : "quiz.code.needsPython";
  const [replace, setReplace] = useState(false);
  const [rules, setRules] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const saved = useQuery({
    queryKey: qk.quizCourseRules(videoId),
    queryFn: () => ipc.ai.getQuizCourseRules(videoId),
    enabled: open,
  });
  useEffect(() => {
    if (open && saved.data !== undefined) setRules(saved.data);
  }, [open, saved.data]);

  async function start() {
    setSaveError(null);
    if (rules.trim() !== (saved.data ?? "").trim()) {
      setSaving(true);
      try {
        await ipc.ai.setQuizCourseRules(videoId, rules);
        await saved.refetch();
      } catch (error) {
        setSaveError(humanizeError(error));
        setSaving(false);
        return;
      }
      setSaving(false);
    }
    onStart({ style, append: !replace });
    onClose();
  }

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t("quiz.dialog.title")}
      icon={<ListPlus className="h-4 w-4" />}
      size="md"
    >
      <fieldset className="mt-2">
        <legend className="ca-t-2xs mb-2 font-medium text-[var(--text-faint)]">{t("quiz.dialog.styleLabel")}</legend>
        <div className="grid grid-cols-2 gap-2">
          {[...QUIZ_STYLES, ...(code ? (["code"] as const) : [])].map((value) => {
            const Icon = STYLE_ICONS[value];
            const on = style === value;
            const off = value === "code" && !code?.ready;
            return (
              <label
                key={value}
                className={`ca-touch-44 relative flex flex-col gap-1 rounded-xl border p-3 transition-colors [&:last-child:nth-child(odd)]:col-span-2 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--focus-ring)] ${
                  off
                    ? "border-[var(--border-subtle)]"
                    : on
                      ? "cursor-pointer border-[var(--text-strong)] bg-[var(--surface-card-active)]"
                      : "cursor-pointer border-[var(--border-subtle)] hover:bg-[var(--surface-card-hover)]"
                }`}
              >
                <input
                  type="radio"
                  name="quiz-style"
                  value={value}
                  checked={on}
                  disabled={off}
                  onChange={() => setStyle(value)}
                  className="sr-only"
                />
                <span className="flex items-center gap-2">
                  <Icon className={`h-4 w-4 ${on ? "text-[var(--text-strong)]" : "text-[var(--text-muted)]"}`} aria-hidden="true" />
                  <span className={`text-sm font-medium ${off ? "text-[var(--text-muted)]" : "text-[var(--text-strong)]"}`}>
                    {t(`quiz.styles.${value}`)}
                  </span>
                  {on && <Check className="ml-auto h-3.5 w-3.5 text-[var(--text-strong)]" aria-hidden="true" />}
                </span>
                <span className="ca-t-xs text-pretty leading-snug text-[var(--text-muted)]">
                  {off ? t("quiz.code.copyFirst") : t(`quiz.styleHints.${value}`)}
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      {code && missing && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-[var(--text-muted)]">
          <p role="status" className="min-w-0">
            {code.progress != null
              ? t("codeRun.downloading", { percent: Math.floor(code.progress * 100) })
              : t(needs, { size, names })}
          </p>
          {code.progress == null && (
            <Button type="button" size="sm" variant="outline" onClick={() => void code.download(missing.packages)}>
              {t("settings.codeRun.download", { size })}
            </Button>
          )}
          {code.error && code.progress == null && (
            <p role="alert" className="w-full text-[var(--status-err)]">
              {code.error}
            </p>
          )}
        </div>
      )}
      <label className="ca-t-2xs mt-4 block font-medium text-[var(--text-faint)]" htmlFor="quiz-course-rules">
        {t("quiz.dialog.courseRules")}
      </label>
      <textarea
        id="quiz-course-rules"
        className="mt-1.5 min-h-[76px] w-full resize-y rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm leading-relaxed text-[var(--text-strong)] outline-none transition placeholder:text-[var(--text-faint)] focus:border-[var(--focus-ring)]"
        value={rules}
        placeholder={t("quiz.dialog.courseRulesPlaceholder")}
        onChange={(event) => setRules(event.target.value)}
      />
      <p className="ca-t-2xs mt-1 text-[var(--text-faint)]">{t("quiz.dialog.courseRulesHint")}</p>
      <div className="mt-4 flex items-center justify-between gap-3 rounded-lg bg-[var(--surface-card-hover)] px-3 py-2.5">
        <span className="min-w-0">
          <span className="block text-sm text-[var(--text-strong)]">{t("quiz.dialog.replace")}</span>
          <span className="ca-t-2xs block text-[var(--text-faint)]">{t("quiz.dialog.replaceHint")}</span>
        </span>
        <Switch checked={replace} onCheckedChange={setReplace} aria-label={t("quiz.dialog.replace")} />
      </div>
      {saveError && <p className="mt-2 text-xs text-[var(--status-err)]">{saveError}</p>}
      <div className="mt-5 flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          {t("quiz.dialog.cancel")}
        </Button>
        <Button type="button" variant="primary" size="sm" onClick={() => void start()} disabled={saving || missing != null}>
          {t("quiz.dialog.start")}
        </Button>
      </div>
    </Modal>
  );
}
