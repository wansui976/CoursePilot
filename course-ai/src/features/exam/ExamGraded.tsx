import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BarChart3, RotateCcw, Target, X } from "lucide-react";
import { ipc, type ExamAttempt, type ExamGradeProgress, type ExamRecord } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { chineseNumber, formatPoints, itemNumbers, paperItems, sectionPoints, sectionScores } from "@/lib/mockExam";
import { formatMs } from "@/lib/time";
import { useContainerWidth } from "@/lib/useContainerWidth";
import { WritingPencil } from "@/features/assistant/WritingPencil";
import { Button } from "@/ui/button";
import { ExamItemView } from "./ExamItemView";
import { AnswerSheet } from "./AnswerSheet";
import { scrollToItem } from "./scrollToItem";

/**
 * 批完的卷子：卷首得分栏和总分用红笔写，每道题左边打勾打叉、写得分，题后是参考答案、批语和回看链接。
 * 主观题 AI 在后台批，批完一道这里落一道；没配模型或 AI 没批成的，在题下面对着要点自己评。
 */
export function ExamGraded({
  exam,
  attempt: initial,
  onClose,
  onJump,
  onReport,
  onRetake,
  onFollowup,
}: {
  exam: ExamRecord;
  attempt: ExamAttempt;
  onClose: () => void;
  onJump: (videoId: string, ms: number) => void;
  onReport: (attemptId: string) => void;
  onRetake: () => void;
  onFollowup: (attemptId: string) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const rootRef = useRef<HTMLDivElement>(null);
  const wide = useContainerWidth(rootRef) === "wide";
  const attemptKey = qk.mockExamAttempt(initial.id);
  const { data: attempt = initial } = useQuery({
    queryKey: attemptKey,
    queryFn: () => ipc.mockExam.attempt(initial.id),
    initialData: initial,
  });
  const [progress, setProgress] = useState<ExamGradeProgress | null>(null);
  const [gradeError, setGradeError] = useState<string | null>(null);
  const grading = attempt.status === "grading";

  // 跟着后台批改：批完一道刷新一次（红笔一道道落下）；打开时没在批就接着批。
  useEffect(() => {
    if (attempt.status !== "grading") return;
    let alive = true;
    let unlisten: (() => void) | null = null;
    void ipc.mockExam
      .listenGrade(initial.id, {
        onProgress: (value) => {
          setProgress(value);
          void queryClient.invalidateQueries({ queryKey: attemptKey });
        },
        onDone: (done) => {
          queryClient.setQueryData(attemptKey, done);
          void queryClient.invalidateQueries({ queryKey: qk.mockExams(exam.course_id) });
          setProgress(null);
        },
        onError: (message) => {
          setGradeError(message);
          void queryClient.invalidateQueries({ queryKey: attemptKey });
        },
      })
      .then((stop) => {
        if (alive) unlisten = stop;
        else stop();
      });
    void ipc.mockExam
      .grading(initial.id)
      .then((running) => (running ? true : ipc.mockExam.grade(initial.id, false)))
      .catch((error) => setGradeError(String(error)));
    return () => {
      alive = false;
      unlisten?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt.status, initial.id]);

  const selfGrade = useMutation({
    mutationFn: (input: { key: string; hits: boolean[] | null; score: number | null }) =>
      ipc.mockExam.selfGrade(initial.id, input.key, input.hits, input.score),
    onSuccess: (next) => {
      queryClient.setQueryData(attemptKey, next);
      void queryClient.invalidateQueries({ queryKey: qk.mockExams(exam.course_id) });
    },
  });

  const retryAi = useMutation({
    mutationFn: () => ipc.mockExam.grade(initial.id, true),
    onSuccess: () => {
      setGradeError(null);
      void queryClient.invalidateQueries({ queryKey: attemptKey });
    },
    onError: (error) => setGradeError(String(error)),
  });

  const numbers = itemNumbers(exam.paper);
  const scores = sectionScores(exam.paper, attempt.grading);
  const settled = attempt.status === "graded";
  const failedAi = Object.values(attempt.grading ?? {}).some((g) => g.status === "needs_self" && g.error);
  const needsSelf = Object.values(attempt.grading ?? {}).filter((g) => g.status === "needs_self").length;
  const lost = paperItems(exam.paper).some((item) => {
    const g = attempt.grading?.[item.key];
    return g && g.status !== "pending" && g.status !== "needs_self" && g.score < g.max;
  });
  let order = 0;

  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-col">
      <header className="ca-exam-chrome flex flex-none flex-wrap items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-2 sm:px-5">
        <button
          type="button"
          onClick={onClose}
          className="ca-icon-btn ca-touch-44 grid h-8 w-8 flex-none place-items-center"
          aria-label={t("mockExam.close")}
          title={t("mockExam.close")}
        >
          <X className="h-4 w-4" />
        </button>
        <span className="min-w-0 flex-1 truncate font-[family-name:var(--font-display)] text-[15px] font-semibold text-[var(--text-strong)]">
          {exam.title}
        </span>
        <span className="flex flex-none flex-wrap items-center gap-1">
          <Button type="button" variant="ghost" size="sm" className="ca-touch-44" onClick={() => onReport(attempt.id)}>
            <BarChart3 className="h-3.5 w-3.5" />
            {t("mockExam.report")}
          </Button>
          <Button type="button" variant="ghost" size="sm" className="ca-touch-44" onClick={onRetake}>
            <RotateCcw className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">{t("mockExam.retake")}</span>
          </Button>
          {lost && (
            <Button type="button" variant="ghost" size="sm" className="ca-touch-44" onClick={() => onFollowup(attempt.id)}>
              <Target className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{t("mockExam.followup")}</span>
            </Button>
          )}
        </span>
      </header>

      {(grading || needsSelf > 0 || gradeError) && (
        <div role="status" className="ca-exam-chrome flex flex-none flex-wrap items-center gap-2 border-b border-[var(--border-faint)] px-4 py-2 text-[13px] text-[var(--text-normal)] sm:px-6">
          {grading && (
            <>
              <WritingPencil />
              <span>
                {progress && progress.total > 0
                  ? t("mockExam.gradingProgress", { done: progress.done, total: progress.total })
                  : t("mockExam.gradingStarted")}
              </span>
            </>
          )}
          {!grading && needsSelf > 0 && <span>{t("mockExam.needsSelfBanner", { count: needsSelf })}</span>}
          {gradeError && !grading && <span className="text-[var(--text-muted)]">{gradeError}</span>}
          {!grading && failedAi && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="ca-touch-44 ml-auto"
              disabled={retryAi.isPending}
              onClick={() => retryAi.mutate()}
            >
              {t("mockExam.retryAi")}
            </Button>
          )}
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <main className="ca-exam-scroll min-h-0 flex-1 overflow-y-auto py-6 sm:px-6">
          <div className="ca-exam-sheet">
            {settled && attempt.score !== null && (
              <div className="ca-exam-total" aria-label={t("mockExam.totalAria", { score: formatPoints(attempt.score), max: formatPoints(exam.total_points) })}>
                {formatPoints(attempt.score)}
              </div>
            )}
            <h1 className="ca-exam-title">{exam.title}</h1>
            <p className="ca-exam-subtitle">
              {t("mockExam.gradedMeta", {
                points: formatPoints(exam.total_points),
                used: formatMs(attempt.elapsed_ms),
                minutes: exam.duration_min,
              })}
            </p>
            <div className="overflow-x-auto">
              <table className="ca-exam-scorebar">
                <thead>
                  <tr>
                    <th scope="col">{t("mockExam.sectionNo")}</th>
                    {exam.paper.sections.map((section, index) => (
                      <th key={section.kind} scope="col">
                        {t("mockExam.sectionNumeral", { no: chineseNumber(index + 1), n: index + 1 })}
                      </th>
                    ))}
                    <th scope="col">{t("mockExam.totalScore")}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <th scope="row">{t("mockExam.scoreRow")}</th>
                    {scores.map((score, index) => (
                      <td key={exam.paper.sections[index].kind}>{score === null ? "" : formatPoints(score)}</td>
                    ))}
                    <td>{settled && attempt.score !== null ? formatPoints(attempt.score) : ""}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            {exam.paper.sections.map((section, index) => {
              const info = sectionPoints(section);
              return (
                <section key={section.kind} aria-labelledby={`graded-section-${section.kind}`}>
                  <div className="ca-exam-section-head">
                    <h2 id={`graded-section-${section.kind}`}>
                      {t("mockExam.sectionHeading", {
                        no: chineseNumber(index + 1),
                        n: index + 1,
                        name: t(`mockExam.kinds.${section.kind}`),
                      })}
                    </h2>
                    <p>
                      {info.each !== null
                        ? t("mockExam.sectionEach", { count: info.count, each: formatPoints(info.each), total: formatPoints(info.total) })
                        : t("mockExam.sectionTotal", { count: info.count, total: formatPoints(info.total) })}
                    </p>
                  </div>
                  {section.items.map((item) => (
                    <ExamItemView
                      key={item.key}
                      item={item}
                      number={numbers.get(item.key) ?? 0}
                      lectures={exam.paper.lectures}
                      mode={{
                        kind: "graded",
                        answer: attempt.answers[item.key],
                        grade: attempt.grading?.[item.key],
                        order: order++,
                        onJump,
                        selfGrading: selfGrade.isPending,
                        onSelfGrade: (hits, score) => selfGrade.mutate({ key: item.key, hits, score }),
                      }}
                    />
                  ))}
                </section>
              );
            })}
          </div>
        </main>
        {wide && (
          <aside className="ca-exam-chrome w-[248px] flex-none overflow-y-auto border-l border-[var(--border-subtle)] px-4 py-5">
            <p className="mb-3 text-[13px] font-medium text-[var(--text-strong)]">{t("mockExam.answerSheet")}</p>
            <AnswerSheet paper={exam.paper} answers={attempt.answers} grading={attempt.grading} onPick={scrollToItem} />
          </aside>
        )}
      </div>
    </div>
  );
}
