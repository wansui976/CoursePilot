import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { BookmarkPlus, Check, CircleDashed, Eye, Sigma, X } from "lucide-react";
import { formatMs } from "@/lib/time";
import type { QuizGrade, QuizQuestion } from "@/lib/types";
import type { QuizConfidence } from "@/lib/ipc";
import { ErrorNote } from "@/ui/ErrorNote";
import { Button } from "@/ui/button";
import { CodeEditor } from "@/ui/CodeEditor";
import { MathText } from "@/ui/MathText";
import { MathField } from "@/ui/MathField";
import { looksMathematical } from "@/lib/mathAnswer";
import { answerText, fillGroups, gradeChoice, gradeFillBlanks, gradeJudge } from "@/lib/quizGrade";
import { questionDraftId, readCodeDraft, writeCodeDraft } from "@/lib/codeDrafts";
import { renderInlineMarkdown } from "@/lib/renderMarkdown";
import { useFillFormula } from "@/stores/fillFormula";
import { CodeAnswer } from "./CodeAnswer";
import { PhotoAnswerButton, PhotoAnswerPreview } from "./PhotoAnswer";
import { imageFilesFromClipboard, prepareAssistantImage } from "@/lib/assistantImages";
import { isImeComposing } from "@/lib/ime";

/** 一道题的作答情况。选择题前端判，改错 / 简答交给模型判。看了答案没作答算 skip。 */
export type Outcome = "correct" | "partial" | "wrong" | "skip";
export type AnswerState = {
  outcome?: Outcome;
  /** 选中的选项下标（单选 / 多选）。 */
  picked?: number[];
  /** 判断题选的是「正确」还是「错误」。 */
  judged?: boolean;
  /** 改错、简答写的字；编程题写的代码。 */
  text?: string;
  /** 改错 / 简答题拍的手写解答（data URL，只在这次打开时留着）。 */
  photo?: string;
  /** 填空题每个空填的字。 */
  blanks?: string[];
  fillResults?: boolean[];
  grade?: QuizGrade;
  /** 作答前标的把握。 */
  confidence?: QuizConfidence;
  /** 这道题收进了错题本（答错、对一部分或者猜对）。 */
  filed?: boolean;
};

/** 答题前能标的三档把握。 */
const CONFIDENCES: QuizConfidence[] = ["sure", "unsure", "guess"];

/**
 * 作答前标把握：有把握 / 不太确定 / 猜的，可不标，再点一次取消。选中是中性的深一档底，
 * 不用主题色。三个挨着排，触屏上靠自身高度撑够点按区（.ca-quiz-confidence）。
 */
function ConfidencePicker({
  value,
  onChange,
}: {
  value: QuizConfidence | undefined;
  onChange: (level: QuizConfidence) => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      role="group"
      aria-label={t("quiz.confidence.label")}
      title={t("quiz.confidence.hint")}
      className="ca-quiz-confidence flex flex-none items-center gap-0.5"
    >
      {CONFIDENCES.map((level) => (
        <button
          key={level}
          type="button"
          aria-pressed={value === level}
          onClick={() => onChange(level)}
          className="rounded px-1.5 py-0.5 transition hover:text-[var(--text-strong)] aria-pressed:bg-[var(--surface-card-active)] aria-pressed:font-medium aria-pressed:text-[var(--text-strong)]"
        >
          {t(`quiz.confidence.${level}`)}
        </button>
      ))}
    </div>
  );
}

/** 作答后卡片右上角的小标：只用图标和字的颜色，不把整张卡染色。 */
function OutcomeTag({ outcome }: { outcome: Outcome }) {
  const { t } = useTranslation();
  const tone: Record<Outcome, [string, typeof Check]> = {
    correct: ["text-[var(--status-ok)]", Check],
    partial: ["text-[var(--status-warn)]", CircleDashed],
    wrong: ["text-[var(--status-err)]", X],
    skip: ["text-[var(--text-faint)]", Eye],
  };
  const [color, Icon] = tone[outcome];
  return (
    <span className={`ca-t-2xs inline-flex flex-none items-center gap-1 font-medium ${color}`}>
      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
      {t(`quiz.outcome.${outcome}`)}
    </span>
  );
}

/** 选项前的圆形字母；作答后换成对 / 错的图标。 */
function OptionBadge({ letter, state, pop = false }: { letter: string; state: "idle" | "picked" | "right" | "wrong" | "dim"; pop?: boolean }) {
  const look = {
    idle: "border border-[var(--border-strong)] text-[var(--text-muted)]",
    dim: "border border-[var(--border-subtle)] text-[var(--text-faint)]",
    picked: "bg-[var(--text-strong)] text-[var(--surface-panel)]",
    right: "bg-[var(--status-ok)] text-[var(--on-status-ok)]",
    wrong: "bg-[var(--status-err)] text-[var(--on-status-err)]",
  }[state];
  return (
    <span className={`mt-px grid h-5 w-5 flex-none place-items-center rounded-full text-[length:var(--fs-2xs)] font-semibold ${look}${pop && (state === "right" || state === "wrong") ? " ca-answer-pop" : ""}`} aria-hidden="true">
      {state === "right" ? <Check className="h-3 w-3" strokeWidth={3} /> : state === "wrong" ? <X className="h-3 w-3" strokeWidth={3} /> : letter}
    </span>
  );
}

const ROW = "ca-quiz-option ca-touch-44";

/**
 * 一道能作答的题：练习面板里一题一段、题与题之间一道发丝线；复习里的错题变式（`bare`）
 * 画在复习卡上，不要那道线，「看答案」换成调用方给的 `leave`，字母键能选选项。
 */
export function QuestionCard({
  index,
  videoId,
  question: q,
  state,
  grading = false,
  gradeError = null,
  onChange,
  onGrade,
  onSeek,
  bare = false,
  leave,
}: {
  /** 第几题；不给就不写题号。 */
  index?: number;
  /** 哪一讲的题：编程题写到一半的代码按它存在本机。 */
  videoId?: string;
  question: QuizQuestion;
  state: AnswerState;
  grading?: boolean;
  gradeError?: unknown;
  onChange: (patch: AnswerState) => void;
  onGrade?: (text: string, photo?: string) => void;
  onSeek: (ms: number) => void;
  bare?: boolean;
  leave?: ReactNode;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<number[]>([]);
  /** 填空题提交后正在问计算引擎（一般几毫秒）。 */
  const [checking, setChecking] = useState(false);
  /** 选的图读不出来。 */
  const [photoError, setPhotoError] = useState<unknown>(null);
  const takePhoto = (photo: string) => {
    setPhotoError(null);
    onChange({ photo });
  };
  const acceptPhoto = (file: File) => void prepareAssistantImage(file).then(takePhoto, setPhotoError);
  // 刚作答的片刻：对错图标弹出、选错的行晃一下。过后摘掉，否则页签切走再切回来
  // （display:none → 显示会重播 CSS 动画）每道做过的题都要再晃一遍。
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    if (!fresh) return;
    const timer = window.setTimeout(() => setFresh(false), 700);
    return () => window.clearTimeout(timer);
  }, [fresh]);
  // 作答过或者看过答案都算这道题结束了：先看答案再点选项不能算答对。
  const answered = Boolean(state.outcome);
  const written = q.type === "correct" || q.type === "short";
  const task = q.type === "code" ? q.code : null;
  /** 上次写到一半的代码；这次一动就跟着 `state.text` 走。 */
  const [savedCode] = useState(() => (task && videoId ? readCodeDraft(videoId, questionDraftId(q.stem)) : ""));
  const code = state.text ?? (savedCode || task?.starter || "");
  /** 编程题没做对时先不亮参考写法，要看自己点。 */
  const [showSolution, setShowSolution] = useState(false);
  const solutionShown = showSolution || state.outcome === "skip";
  const groups = q.type === "fill" ? fillGroups(q.answer) : [];
  const blanks = state.blanks ?? [];
  const formulaOn = useFillFormula((store) => store.on);
  const setFormulaOn = useFillFormula((store) => store.setOn);

  function setBlank(k: number, value: string) {
    const next = groups.map((_, j) => blanks[j] ?? "");
    next[k] = value;
    onChange({ blanks: next });
  }
  /** 回车：跳到下一空，最后一空就交卷。 */
  function advanceFrom(k: number, from: Element) {
    const next = from.closest("ol")?.querySelectorAll<HTMLElement>("[data-blank]")[k + 1];
    if (next) next.focus();
    else if (blanks.some((one) => one.trim())) void submitFill();
  }

  function pickOption(j: number) {
    if (answered || !q.options) return;
    if (q.type === "multi") {
      setDraft((current) => (current.includes(j) ? current.filter((one) => one !== j) : [...current, j]));
      return;
    }
    setFresh(true);
    onChange({ picked: [j], outcome: gradeChoice(q, [j]) });
  }

  function submitMulti() {
    if (!q.options || draft.length === 0) return;
    setFresh(true);
    onChange({ picked: draft, outcome: gradeChoice(q, draft) });
  }
  async function submitFill() {
    if (groups.length === 0 || checking) return;
    setChecking(true);
    try {
      const { results, outcome } = await gradeFillBlanks(blanks, groups);
      setFresh(true);
      onChange({ fillResults: results, outcome });
    } finally {
      setChecking(false);
    }
  }

  // 复习是纯键盘的：字母键选选项，回车交多选。练习面板一屏好几道题，不接管键盘。
  const hotkeys = bare && !answered && Boolean(q.options);
  useEffect(() => {
    if (!hotkeys) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("input, textarea, math-field")) return;
      const j = event.key.length === 1 ? event.key.toLowerCase().charCodeAt(0) - 97 : -1;
      if (j >= 0 && j < (q.options?.length ?? 0)) {
        event.preventDefault();
        pickOption(j);
      } else if (event.key === "Enter" && q.type === "multi" && !target?.closest("button")) {
        event.preventDefault();
        submitMulti();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  function writeCode(next: string) {
    onChange({ text: next });
    // 和起点一样就不用存。
    if (videoId) writeCodeDraft(videoId, questionDraftId(q.stem), next === task?.starter ? "" : next);
  }

  const isAnswer = (opt: string) => (Array.isArray(q.answer) ? q.answer.includes(opt) : q.answer === opt);
  const rowLook = (picked: boolean, right: boolean) =>
    answered
      ? right
        ? "bg-[var(--status-ok-bg)] text-[var(--text-strong)] !shadow-none"
        : picked
          ? "bg-[var(--status-err-bg)] text-[var(--text-strong)] !shadow-none"
          : "bg-transparent text-[var(--text-muted)] !shadow-none"
      : picked
        ? // 选中是中性的（深一档的底 + 墨色细框），主题色只给「提交」这样的操作。
          "bg-[var(--surface-card-active)] text-[var(--text-strong)] !shadow-[inset_0_0_0_1px_var(--text-strong)]"
        : "text-[var(--text-normal)] hover:bg-[var(--surface-card-hover)]";
  const badgeState = (picked: boolean, right: boolean) =>
    answered ? (right ? "right" : picked ? "wrong" : "dim") : picked ? "picked" : "idle";

  const seekLink = typeof q.ref_ms === "number" && (
    <button
      type="button"
      className="ca-touch-44 ca-t-2xs flex-none text-[var(--accent-text)] hover:underline"
      onClick={() => onSeek(q.ref_ms!)}
    >
      {t("quiz.jumpTo", { time: formatMs(q.ref_ms) })}
    </button>
  );

  return (
    <article className={bare ? undefined : "ca-quiz-question"}>
      <div className="ca-t-2xs flex items-center justify-between gap-2 text-[var(--text-faint)]">
        <span>
          {index != null && `${t("quiz.questionNumber", { n: index + 1 })} · `}
          {t(`quiz.types.${q.type}`)}
          {q.skill && ` · ${t(`quiz.skills.${q.skill}`)}`}
        </span>
        {state.outcome ? (
          <span className="flex flex-none items-center gap-2">
            {state.confidence && <span>{t(`quiz.confidence.${state.confidence}`)}</span>}
            <OutcomeTag outcome={state.outcome} />
          </span>
        ) : (
          <ConfidencePicker
            value={state.confidence}
            onChange={(level) => onChange({ confidence: level === state.confidence ? undefined : level })}
          />
        )}
      </div>
      <div className="ca-quiz-stem ca-prose">
        {task ? renderInlineMarkdown(q.stem) : <MathText text={q.stem} />}
      </div>

      {task && (
        <CodeAnswer
          task={task}
          solution={String(q.answer)}
          code={code}
          onCode={writeCode}
          outcome={state.outcome}
          // 第一次交的算数：判过以后再交，只看这次过了几条。
          onJudged={(outcome) => !answered && onChange({ text: code, outcome })}
        />
      )}

      {q.options && (
        <ul className="mt-3 space-y-1.5" aria-label={t("quiz.optionsLabel")}>
          {q.options.map((opt, j) => {
            const picked = (state.picked ?? draft).includes(j);
            const right = isAnswer(opt);
            const note = answered ? q.option_notes?.[j] : undefined;
            return (
              <li key={j}>
                <button
                  type="button"
                  aria-pressed={picked}
                  disabled={answered}
                  onClick={() => pickOption(j)}
                  className={`${ROW} disabled:cursor-default ${rowLook(picked, right)}${fresh && answered && picked && !right ? " ca-answer-shake" : ""}`}
                >
                  <OptionBadge letter={String.fromCharCode(65 + j)} state={badgeState(picked, right)} pop={fresh} />
                  <span className="ca-prose min-w-0 flex-1">
                    <MathText text={opt} />
                    {note && (
                      <span className="ca-t-xs mt-0.5 block text-[var(--text-muted)]">
                        <MathText text={note} />
                      </span>
                    )}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {q.type === "judge" && (
        <div className="mt-3 grid grid-cols-2 gap-1.5">
          {([true, false] as const).map((value) => {
            const picked = state.judged === value;
            const right = q.answer === value;
            return (
              <button
                key={String(value)}
                type="button"
                aria-pressed={picked}
                disabled={answered}
                onClick={() => {
                  setFresh(true);
                  onChange({ judged: value, outcome: gradeJudge(q, value) });
                }}
                className={`${ROW} items-center justify-center disabled:cursor-default ${rowLook(picked, right)}${fresh && answered && picked && !right ? " ca-answer-shake" : ""}`}
              >
                {value ? <Check className="h-4 w-4" aria-hidden="true" /> : <X className="h-4 w-4" aria-hidden="true" />}
                {value ? t("quiz.correct") : t("quiz.incorrect")}
              </button>
            );
          })}
        </div>
      )}

      {q.type === "fill" && (
        <ol className="mt-3 space-y-1.5">
          {groups.map((alternatives, k) => {
            const result = state.fillResults?.[k];
            const look = !answered
              ? "border-[var(--border-subtle)] bg-[var(--surface-input)] focus:border-[var(--focus-ring)] focus-within:border-[var(--focus-ring)]"
              : result
                ? "border-transparent bg-[var(--status-ok-bg)]"
                : "border-transparent bg-[var(--status-err-bg)]";
            // 答案像数或式子的空才给公式输入（填汉字、术语的空用不上）。
            const mathy = alternatives.some(looksMathematical);
            const blankLabel = groups.length > 1 ? t("quiz.blankLabel", { n: k + 1 }) : t("quiz.placeholders.fill");
            const boxClass = `ca-touch-44 min-w-0 flex-1 rounded-lg border px-3 py-1.5 text-sm text-[var(--text-strong)] outline-none transition placeholder:text-[var(--text-faint)] disabled:text-[var(--text-strong)] ${look}`;
            return (
              <li key={k} className="flex items-center gap-2">
                {groups.length > 1 && (
                  <span className="ca-t-2xs w-4 flex-none text-right font-[family-name:var(--font-mono)] text-[var(--text-faint)]">
                    {k + 1}
                  </span>
                )}
                {mathy && formulaOn ? (
                  <MathField
                    label={blankLabel}
                    className={`${boxClass} ca-math-box`}
                    value={blanks[k] ?? ""}
                    disabled={answered}
                    onChange={(value) => setBlank(k, value)}
                    onEnter={() => {
                      const here = document.activeElement;
                      if (here) advanceFrom(k, here);
                    }}
                  />
                ) : (
                  <input
                    type="text"
                    data-blank=""
                    aria-label={blankLabel}
                    placeholder={t("quiz.placeholders.fill")}
                    autoComplete="off"
                    spellCheck={false}
                    className={boxClass}
                    value={blanks[k] ?? ""}
                    disabled={answered}
                    onChange={(event) => setBlank(k, event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" || isImeComposing(event)) return;
                      event.preventDefault();
                      advanceFrom(k, event.currentTarget);
                    }}
                  />
                )}
                {mathy && !answered && (
                  <button
                    type="button"
                    aria-pressed={formulaOn}
                    aria-label={t("quiz.formulaInput")}
                    title={t("quiz.formulaInputHint")}
                    className="inline-flex h-7 w-7 flex-none items-center justify-center rounded-md text-[var(--text-faint)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)] aria-pressed:bg-[var(--accent-weak)] aria-pressed:text-[var(--accent-text)]"
                    onClick={() => setFormulaOn(!formulaOn)}
                  >
                    <Sigma className="h-4 w-4" aria-hidden="true" />
                  </button>
                )}
                {answered && !result && (
                  <span className="ca-t-xs max-w-[45%] flex-none truncate text-[var(--text-muted)]" title={alternatives.join(" / ")}>
                    → {alternatives[0]}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      )}

      {written && !(answered && state.photo && !state.text?.trim()) && (
        <textarea
          aria-label={t(q.type === "correct" ? "quiz.placeholders.correct" : "quiz.placeholders.short")}
          className="mt-3 min-h-[72px] w-full resize-y rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm leading-relaxed text-[var(--text-strong)] outline-none transition placeholder:text-[var(--text-faint)] focus:border-[var(--focus-ring)] disabled:text-[var(--text-normal)]"
          placeholder={
            state.photo
              ? t("quiz.photo.notePlaceholder")
              : t(q.type === "correct" ? "quiz.placeholders.correct" : "quiz.placeholders.short")
          }
          value={state.text ?? ""}
          disabled={answered || grading}
          onChange={(event) => onChange({ text: event.target.value })}
          // 电脑上截了图、拍完传过来的照片：直接粘贴或拖进答题框。
          onPaste={(event) => {
            const file = imageFilesFromClipboard(event.clipboardData)[0];
            if (!file) return;
            event.preventDefault();
            acceptPhoto(file);
          }}
          onDragOver={(event) => {
            if (Array.from(event.dataTransfer.items ?? []).some((item) => item.kind === "file")) event.preventDefault();
          }}
          onDrop={(event) => {
            const file = Array.from(event.dataTransfer.files ?? []).find((one) => one.type.startsWith("image/"));
            if (!file) return;
            event.preventDefault();
            acceptPhoto(file);
          }}
        />
      )}
      {written && state.photo && (
        <PhotoAnswerPreview
          src={state.photo}
          onRemove={answered || grading ? undefined : () => onChange({ photo: undefined })}
        />
      )}
      {photoError != null && <ErrorNote className="mt-2" error={t("quiz.photo.unreadableFile")} />}

      {!answered && (
        <div className="mt-2.5 flex items-center justify-between gap-2">
          {leave ?? (
            <button
              type="button"
              className="ca-touch-44 ca-t-xs inline-flex items-center gap-1 text-[var(--text-faint)] hover:text-[var(--text-strong)]"
              onClick={() => onChange({ outcome: "skip" })}
            >
              <Eye className="h-3.5 w-3.5" aria-hidden="true" />
              {t("quiz.showAnswer")}
            </button>
          )}
          {q.type === "multi" && (
            <Button type="button" size="sm" variant="primary" className="ca-touch-44" disabled={draft.length === 0} onClick={submitMulti}>
              {t("quiz.submit")}
            </Button>
          )}
          {q.type === "fill" && (
            <Button type="button" size="sm" variant="primary" className="ca-touch-44" disabled={checking || !blanks.some((one) => one.trim())} onClick={() => void submitFill()}>
              {t("quiz.submit")}
            </Button>
          )}
          {written && (
            <div className="flex items-center gap-2">
              <PhotoAnswerButton disabled={grading} onPhoto={takePhoto} onError={setPhotoError} />
              <Button
                type="button"
                size="sm"
                variant="primary"
                className="ca-touch-44"
                disabled={grading || (!state.photo && (state.text ?? "").trim().length < 2)}
                onClick={() => onGrade?.(state.text ?? "", state.photo)}
              >
                {grading ? t("quiz.grading") : t("quiz.submitGrade")}
              </Button>
            </div>
          )}
        </div>
      )}
      {gradeError != null && <ErrorNote className="mt-2" error={gradeError} />}

      {answered && (
        <div className="mt-3 space-y-2.5 border-t border-[var(--border-faint)] pt-3">
          {state.grade?.read && (
            <Labeled label={t("quiz.photo.read")} action={null}>
              <span className="whitespace-pre-line">
                <MathText text={state.grade.read} />
              </span>
            </Labeled>
          )}
          {state.grade && (
            <div role="status" className="space-y-1">
              {state.grade.feedback && (
                <p className="ca-prose text-sm leading-relaxed text-[var(--text-normal)]">
                  <MathText text={state.grade.feedback} />
                </p>
              )}
              {state.grade.missed.length > 0 && (
                <ul className="space-y-1">
                  {state.grade.missed.map((point, k) => (
                    <li key={k} className="ca-prose ca-t-xs flex items-start gap-1.5 text-[var(--text-muted)]">
                      <CircleDashed className="mt-0.5 h-3 w-3 flex-none" aria-hidden="true" />
                      <MathText text={point} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {/* 选择题的正确项已经标在选项上；判断、改错、简答把答案写出来。 */}
          {q.type === "fill" && state.fillResults && (
            <p className="ca-t-xs text-[var(--text-muted)]">
              {t("quiz.fillResult", { correct: state.fillResults.filter(Boolean).length, total: state.fillResults.length })}
            </p>
          )}
          {task && !solutionShown && (
            <div className="flex items-center justify-between gap-2">
              <Button type="button" size="sm" variant="ghost" className="-ml-2.5" onClick={() => setShowSolution(true)}>
                {t("quiz.code.showSolution")}
              </Button>
              {state.outcome !== "correct" && seekLink}
            </div>
          )}
          {task && solutionShown && (
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="ca-t-2xs font-medium text-[var(--text-faint)]">{t("quiz.code.solution")}</span>
                {!q.explanation && seekLink}
              </div>
              <CodeEditor readOnly value={String(q.answer)} lang={task.lang} label={t("quiz.code.solution")} />
            </div>
          )}
          {!q.options && !task && (
            <Labeled label={written ? t("quiz.referenceLabel") : t("quiz.answerLabel")} action={q.explanation ? null : seekLink}>
              {q.type === "fill" && groups.length > 1 ? (
                <ol className="space-y-0.5">
                  {groups.map((g, k) => (
                    <li key={k} className="flex gap-2">
                      <span className="w-4 flex-none text-right font-[family-name:var(--font-mono)] text-[var(--text-faint)]">{k + 1}</span>
                      <MathText text={g.join(" / ")} />
                    </li>
                  ))}
                </ol>
              ) : (
                <MathText text={q.type === "fill" ? (groups[0] ?? []).join(" / ") : answerText(q.answer, t)} />
              )}
            </Labeled>
          )}
          {q.explanation && (!task || solutionShown || state.outcome === "correct") && (
            <Labeled label={t("quiz.explanationLabel")} action={seekLink}>
              {task ? renderInlineMarkdown(q.explanation) : <MathText text={q.explanation} />}
            </Labeled>
          )}
          {!q.explanation && q.options && seekLink && <div className="flex justify-end">{seekLink}</div>}
          {state.filed && (
            <p className="ca-t-xs flex items-start gap-1.5 text-[var(--text-muted)]">
              <BookmarkPlus className="mt-0.5 h-3.5 w-3.5 flex-none" aria-hidden="true" />
              {t(
                state.outcome === "correct"
                  ? "quiz.filedGuess"
                  : state.confidence === "sure"
                    ? "quiz.filedSure"
                    : "quiz.filed",
              )}
            </p>
          )}
        </div>
      )}
    </article>
  );
}

function Labeled({ label, action, children }: { label: string; action?: ReactNode; children: ReactNode }) {
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <span className="ca-t-2xs font-medium text-[var(--text-faint)]">{label}</span>
        {action}
      </div>
      <div className="ca-prose mt-0.5 text-sm leading-relaxed text-[var(--text-normal)]">{children}</div>
    </div>
  );
}
