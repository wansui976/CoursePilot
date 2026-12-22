import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { WritingPencil } from "@/features/assistant/WritingPencil";
import { QuestionCard, type AnswerState } from "@/features/workspace/QuestionCard";
import { haptic, playSound } from "@/lib/feedback";
import { ipc, type MistakeVariant } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { givenAnswer } from "@/lib/quizGrade";
import type { QuizQuestion } from "@/lib/types";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";

/** 校验过、能画的变式。 */
export type ReadyVariant = { id: string; question: QuizQuestion; changed: MistakeVariant["changed"] };

/**
 * 错题连对三次之后接着做的变式题，画在复习卡的下半张：一行小字写换了什么，下面是题。
 * 做对了盖「赢回来了」，没做对（或猜对）写一句、原题留在错题本里，都在「继续」左边：
 * 判完会滚到「继续」，小屏上盖在别处就看不见了。
 * 还在出题时是一支来回写的铅笔；不想等、不想做都能「下次再做」。
 */
export function MistakeVariantBlock({
  variant,
  videoId,
  onJump,
  onDone,
}: {
  /** null 是还在出题。 */
  variant: ReadyVariant | null;
  videoId: string | null;
  onJump: (ms: number) => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [state, setState] = useState<AnswerState>({});
  const blockRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);

  const record = useMutation({
    mutationFn: (final: AnswerState) =>
      ipc.srs.answerVariant(
        variant!.id,
        final.outcome as "correct" | "partial" | "wrong",
        final.confidence ?? null,
        givenAnswer(variant!.question, final, t) || null,
      ),
    onSuccess: ({ won }) => {
      if (won) playSound("stamp");
      haptic(won ? "success" : "warning");
      for (const queryKey of [
        qk.srs.mistakesAll(),
        qk.srs.countDue(),
        qk.srs.dueByCourse(),
        qk.srs.cardBox(),
        qk.srs.quizCalibrationAll(),
        qk.srs.conceptMastery.all(),
        ...(videoId ? [qk.srs.cardMarks(videoId)] : []),
      ]) {
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });
  const settled = record.isSuccess || record.isError;

  function change(patch: AnswerState) {
    const next = { ...state, ...patch };
    setState(next);
    if (next.outcome && !state.outcome) record.mutate(next);
  }

  // 题目出来、判完之后都可能比屏幕长：把新出来的那截滚进视野。
  useEffect(() => {
    blockRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [variant?.id]);
  // 判完焦点落在「继续」上：空格、回车直接下一张。
  useEffect(() => {
    if (settled) nextRef.current?.focus();
  }, [settled]);

  const later = (
    <button
      type="button"
      className="ca-touch-44 ca-t-xs text-[var(--text-faint)] hover:text-[var(--text-strong)]"
      onClick={onDone}
    >
      {t("review.variant.later")}
    </button>
  );

  return (
    <section
      ref={blockRef}
      aria-label={t("review.variant.label")}
      className="ca-reveal-enter mt-6 border-t border-[var(--border-subtle)] pt-4 text-left"
    >
      {!variant ? (
        <div className="flex items-center justify-between gap-3">
          <p role="status" className="flex items-center gap-2 text-sm text-[var(--text-muted)]">
            <WritingPencil />
            {t("review.variant.making")}
          </p>
          {later}
        </div>
      ) : (
        <>
          <p className="mb-2 text-sm text-[var(--text-muted)]">{t(`review.variant.changed.${variant.changed}`)}</p>
          <QuestionCard bare question={variant.question} state={state} onChange={change} onSeek={onJump} leave={later} />
          {record.isError && (
            <ErrorNote className="mt-3" error={record.error} onRetry={() => record.mutate(state)} />
          )}
          {settled && (
            <div className="mt-4 flex items-center justify-between gap-3">
              <p role="status" className="min-w-0 text-sm text-[var(--text-muted)]">
                {record.data &&
                  (record.data.won ? (
                    <span className="ca-grade-stamp" data-inline>
                      {t("review.variant.won")}
                    </span>
                  ) : (
                    t(state.outcome === "correct" ? "review.variant.keptGuess" : "review.variant.kept")
                  ))}
              </p>
              <Button ref={nextRef} variant="primary" className="ca-touch-44 flex-none px-5" onClick={onDone}>
                {t("review.variant.next")}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
