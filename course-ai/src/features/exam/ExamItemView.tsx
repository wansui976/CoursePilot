import { useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Flag } from "lucide-react";
import type { ExamAnswer, ExamItem, ExamItemGrade, PaperLecture } from "@/lib/ipc";
import {
  answerText,
  blankCount,
  formatPoints,
  gradeMark,
  optionColumns,
  optionLetter,
  scoreFromHits,
  toggleChoice,
} from "@/lib/mockExam";
import { formatMs } from "@/lib/time";
import { MathText } from "@/ui/MathText";
import { Button } from "@/ui/button";

/** 红笔记号：勾、叉、半对（勾上加一撇）。 */
function PenMark({ mark, delay }: { mark: "tick" | "cross" | "half"; delay: number }) {
  const style = { "--pen-delay": `${delay}ms` } as CSSProperties;
  return (
    <svg viewBox="0 0 26 22" aria-hidden="true" style={style}>
      {mark === "cross" ? (
        <>
          <path d="M5 4 L21 18" />
          <path d="M21 4 L5 18" style={{ animationDelay: `${delay + 120}ms` }} />
        </>
      ) : (
        <>
          <path d="M3 11 L10 18 L24 3" />
          {mark === "half" && <path d="M14 7 L19 13" style={{ animationDelay: `${delay + 160}ms` }} />}
        </>
      )}
    </svg>
  );
}

export type ItemMode =
  | { kind: "answer"; answer: ExamAnswer | undefined; onChange: (patch: Partial<ExamAnswer>) => void }
  | {
      kind: "graded";
      answer: ExamAnswer | undefined;
      grade: ExamItemGrade | undefined;
      /** 第几道批出来（红笔一道道落下的先后）。 */
      order: number;
      onJump: (videoId: string, ms: number) => void;
      onSelfGrade?: (hits: boolean[] | null, score: number | null) => void;
      selfGrading?: boolean;
    };

/** 一道题：作答时可答可标记，批完以后只读、红笔打记号写得分，下面是参考答案和批语。 */
export function ExamItemView({
  item,
  number,
  lectures,
  mode,
  onActivate,
}: {
  item: ExamItem;
  number: number;
  lectures: PaperLecture[];
  mode: ItemMode;
  /** 用户在这道题上动了（计这道题的用时、答题卡上标「正在看」）。 */
  onActivate?: () => void;
}) {
  const { t } = useTranslation();
  const q = item.question;
  const graded = mode.kind === "graded";
  const answer = mode.answer;
  const grade = graded ? mode.grade : undefined;
  const mark = gradeMark(grade?.status);
  const options = q.options ?? [];
  const blanks = blankCount(item);
  const rightAnswers = Array.isArray(q.answer) ? q.answer.map(String) : [String(q.answer ?? "")];

  return (
    <article
      id={`exam-item-${item.key}`}
      className="ca-exam-item"
      onFocusCapture={onActivate}
      onPointerDownCapture={onActivate}
      aria-label={t("mockExam.itemLabel", { n: number })}
    >
      {graded && grade && (
        <div className="ca-exam-pen">
          {mark && <PenMark mark={mark} delay={Math.min(mode.order, 30) * 60} />}
          {grade.status !== "pending" && grade.status !== "needs_self" && (
            <span className="ca-exam-pen-score" aria-label={t("mockExam.scoreAria", { score: formatPoints(grade.score), max: formatPoints(grade.max) })}>
              {grade.score > 0 ? `+${formatPoints(grade.score)}` : "0"}
            </span>
          )}
        </div>
      )}

      <div className="ca-exam-item-stem">
        <span className="ca-exam-item-no">{number}.</span>
        <div className="min-w-0 flex-1">
          {item.kind === "correct" && (
            <span className="text-[var(--text-muted)]">{t("mockExam.correctPrompt")}</span>
          )}
          <MathText text={q.stem} />
          <span className="ca-exam-item-points">
            {" "}
            {t("mockExam.points", { points: formatPoints(item.points) })}
          </span>
        </div>
        {mode.kind === "answer" && (
          <button
            type="button"
            className="ca-hit-expand ca-exam-chrome relative grid h-7 w-7 flex-none place-items-center rounded-[var(--r-xs)] text-[var(--text-faint)] hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)] aria-pressed:text-[var(--text-strong)]"
            aria-pressed={Boolean(answer?.flagged)}
            aria-label={answer?.flagged ? t("mockExam.unflag") : t("mockExam.flag")}
            title={answer?.flagged ? t("mockExam.unflag") : t("mockExam.flag")}
            onClick={() => mode.onChange({ flagged: !answer?.flagged })}
          >
            <Flag className="h-3.5 w-3.5" fill={answer?.flagged ? "currentColor" : "none"} />
          </button>
        )}
      </div>

      {(item.kind === "single" || item.kind === "multi") && (
        <div
          className="ca-exam-options"
          data-cols={optionColumns(options)}
          role={item.kind === "single" ? "radiogroup" : "group"}
          aria-label={t(item.kind === "single" ? "mockExam.pickOne" : "mockExam.pickMany")}
        >
          {options.map((option, index) => {
            const picked = answer?.choice?.includes(index) ?? false;
            const right = rightAnswers.includes(option);
            return (
              <button
                key={index}
                type="button"
                role={item.kind === "single" ? "radio" : "checkbox"}
                aria-checked={picked}
                disabled={graded}
                data-right={graded && right ? "" : undefined}
                data-wrong={graded && picked && !right ? "" : undefined}
                className="ca-exam-option"
                onClick={() =>
                  mode.kind === "answer" && mode.onChange({ choice: toggleChoice(item.kind, answer?.choice, index) })
                }
              >
                <span className="ca-exam-letter">{optionLetter(index)}.</span>
                <span className="min-w-0 flex-1">
                  <MathText text={option} />
                </span>
              </button>
            );
          })}
        </div>
      )}

      {item.kind === "judge" && (
        <div className="ca-exam-options" data-cols="4" role="radiogroup" aria-label={t("mockExam.judgeLabel")}>
          {([true, false] as const).map((value) => {
            const picked = answer?.judged === value;
            const right = q.answer === value;
            return (
              <button
                key={String(value)}
                type="button"
                role="radio"
                aria-checked={picked}
                disabled={graded}
                data-right={graded && right ? "" : undefined}
                data-wrong={graded && picked && !right ? "" : undefined}
                className="ca-exam-option justify-center"
                onClick={() => mode.kind === "answer" && mode.onChange({ judged: value })}
              >
                {value ? t("mockExam.true") : t("mockExam.false")}
              </button>
            );
          })}
        </div>
      )}

      {item.kind === "fill" && (
        <ol className="mt-2 flex flex-wrap gap-x-6 gap-y-2 pl-[1.6em]">
          {Array.from({ length: blanks }, (_, k) => {
            const result = grade?.blanks?.[k];
            return (
              <li key={k} className="flex min-w-0 items-baseline gap-2">
                {blanks > 1 && (
                  <span className="text-[13px] tabular-nums text-[var(--text-faint)]">({k + 1})</span>
                )}
                <input
                  type="text"
                  className="ca-exam-blank ca-touch-44"
                  aria-label={t("mockExam.blankLabel", { n: k + 1 })}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={graded}
                  data-result={graded ? (result ? "right" : "wrong") : undefined}
                  value={answer?.blanks?.[k] ?? ""}
                  onChange={(event) => {
                    if (mode.kind !== "answer") return;
                    const next = Array.from({ length: blanks }, (_, j) => answer?.blanks?.[j] ?? "");
                    next[k] = event.target.value;
                    mode.onChange({ blanks: next });
                  }}
                />
              </li>
            );
          })}
        </ol>
      )}

      {(item.kind === "correct" || item.kind === "short" || item.kind === "synthesis") && graded && (
        // 批完的卷面：答了多少就占多高，不留一大块空输入框。
        <div
          className="ca-exam-writing"
          data-graded=""
          data-empty={(answer?.text ?? "").trim() ? undefined : ""}
          role="group"
          aria-label={t("mockExam.writingLabel", { n: number })}
        >
          {(answer?.text ?? "").trim() || t("mockExam.leftBlank")}
        </div>
      )}
      {(item.kind === "correct" || item.kind === "short" || item.kind === "synthesis") && !graded && (
        <textarea
          className="ca-exam-writing"
          aria-label={t("mockExam.writingLabel", { n: number })}
          placeholder={t(`mockExam.writingHint.${item.kind}`)}
          rows={item.kind === "correct" ? 3 : item.kind === "synthesis" ? 9 : 6}
          value={answer?.text ?? ""}
          onChange={(event) => mode.kind === "answer" && mode.onChange({ text: event.target.value })}
        />
      )}

      {graded && <GradedNotes item={item} lectures={lectures} mode={mode} />}
    </article>
  );
}

function GradedNotes({
  item,
  lectures,
  mode,
}: {
  item: ExamItem;
  lectures: PaperLecture[];
  mode: Extract<ItemMode, { kind: "graded" }>;
}) {
  const { t } = useTranslation();
  const grade = mode.grade;
  const q = item.question;
  const subjective = item.kind === "correct" || item.kind === "short" || item.kind === "synthesis";
  const correct = grade?.status === "correct";
  const objectiveAnswer = subjective ? "" : answerText(item);
  const refs = item.refs.filter((ref) => typeof ref.ms === "number");
  const lectureOf = (videoId: string) => lectures.find((lecture) => lecture.video_id === videoId);

  return (
    <div className="ca-exam-remark">
      {!correct && objectiveAnswer && (
        <p>
          <strong>{t("mockExam.rightAnswer")}</strong>
          {objectiveAnswer}
        </p>
      )}
      {subjective && q.answer != null && String(q.answer).trim() && (
        <p>
          <strong>{t("mockExam.referenceAnswer")}</strong>
          <MathText text={String(q.answer)} />
        </p>
      )}
      {grade?.feedback && (
        <p>
          <strong>{t("mockExam.feedback")}</strong>
          <MathText text={grade.feedback} />
        </p>
      )}
      {grade && grade.missed && grade.missed.length > 0 && (
        <p>
          <strong>{t("mockExam.missed")}</strong>
          {grade.missed.join("；")}
        </p>
      )}
      {!correct && q.explanation && (
        <p>
          <strong>{t("mockExam.explanation")}</strong>
          <MathText text={q.explanation} />
        </p>
      )}
      {grade?.status === "pending" && <p className="text-[var(--text-muted)]">{t("mockExam.aiGrading")}</p>}
      {grade?.status === "needs_self" && mode.onSelfGrade && (
        <SelfGrade item={item} grade={grade} busy={Boolean(mode.selfGrading)} onSubmit={mode.onSelfGrade} />
      )}
      {grade?.by === "self" && grade.status !== "needs_self" && (
        <p className="text-[12px] text-[var(--text-faint)]">{t("mockExam.selfGraded")}</p>
      )}
      {(grade?.card === "lapse" || grade?.card === "won") && (
        <p className="text-[12px] text-[var(--text-faint)]">
          {grade.card === "lapse" ? t("mockExam.intoMistakes") : t("mockExam.wonBack")}
        </p>
      )}
      {refs.length > 0 && (
        <p className="flex flex-wrap gap-x-3 gap-y-1">
          {refs.map((ref) => {
            const lecture = lectureOf(ref.video_id);
            return (
              <button
                key={`${ref.video_id}:${ref.ms}`}
                type="button"
                className="ca-exam-chrome ca-touch-44 text-[13px] text-[var(--accent-text)] hover:underline"
                onClick={() => mode.onJump(ref.video_id, ref.ms ?? 0)}
              >
                {t("mockExam.review", {
                  lecture: lecture ? t("mockExam.lectureNo", { n: lecture.index }) : "",
                  time: formatMs(ref.ms ?? 0),
                })}
              </button>
            );
          })}
        </p>
      )}
    </div>
  );
}

/** 自己评：对着参考答案勾答到的要点（按比例给分），或者直接写分。 */
function SelfGrade({
  item,
  grade,
  busy,
  onSubmit,
}: {
  item: ExamItem;
  grade: ExamItemGrade;
  busy: boolean;
  onSubmit: (hits: boolean[] | null, score: number | null) => void;
}) {
  const { t } = useTranslation();
  const points = item.question.key_points ?? [];
  const [hits, setHits] = useState<boolean[]>(() => points.map(() => false));
  const [typed, setTyped] = useState("");
  const typedScore = typed.trim() === "" ? null : Number(typed);
  const typedValid = typedScore !== null && Number.isFinite(typedScore) && typedScore >= 0 && typedScore <= item.points;
  const preview = typedValid ? typedScore : points.length > 0 ? scoreFromHits(item.points, hits) : null;

  return (
    <div className="mt-2 rounded-[var(--r-sm)] border border-[var(--border-subtle)] bg-[var(--surface-card)] p-3">
      <p className="text-[13px] font-medium text-[var(--text-strong)]">
        {grade.error ? t("mockExam.selfGradeAfterError") : t("mockExam.selfGradeTitle")}
      </p>
      {grade.error && <p className="mt-0.5 text-[12px] text-[var(--text-muted)]">{grade.error}</p>}
      {points.length > 0 && (
        <ul className="mt-2 space-y-1">
          {points.map((point, index) => (
            <li key={index}>
              <label className="ca-touch-44 flex cursor-pointer items-start gap-2 text-[13px] leading-6 text-[var(--text-normal)]">
                <input
                  type="checkbox"
                  className="mt-1.5 flex-none"
                  checked={hits[index]}
                  onChange={(event) =>
                    setHits((current) => current.map((value, j) => (j === index ? event.target.checked : value)))
                  }
                />
                <span className="min-w-0">
                  <MathText text={point} />
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-[13px] text-[var(--text-muted)]">
          {t("mockExam.typeScore")}
          <input
            type="number"
            inputMode="decimal"
            min={0}
            max={item.points}
            step={0.5}
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            className="ca-touch-44 w-16 rounded-[var(--r-xs)] border border-[var(--border-subtle)] bg-[var(--surface-input)] px-2 py-0.5 text-[13px] tabular-nums text-[var(--text-strong)]"
            aria-label={t("mockExam.typeScore")}
          />
          <span className="tabular-nums">/ {formatPoints(item.points)}</span>
        </label>
        <Button
          type="button"
          size="sm"
          variant="default"
          className="ca-touch-44 ml-auto"
          disabled={busy || preview === null}
          onClick={() => onSubmit(typedValid ? null : hits, typedValid ? typedScore : null)}
        >
          {preview === null
            ? t("mockExam.selfGradeNeedScore")
            : preview === 0 && !typedValid
              ? t("mockExam.selfGradeSubmitEmpty")
              : t("mockExam.selfGradeSubmit", { score: formatPoints(preview) })}
        </Button>
      </div>
    </div>
  );
}
