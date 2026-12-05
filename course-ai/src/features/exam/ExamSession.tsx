import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { ipc, type ExamAttempt, type ExamRecord } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { formatPoints, paperItems, remainingMs } from "@/lib/mockExam";
import { formatMs } from "@/lib/time";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { Skeleton } from "@/ui/skeleton";
import { ExamAnswering } from "./ExamAnswering";
import { ExamGraded } from "./ExamGraded";
import { ExamReportView } from "./ExamReportView";

type View =
  | { kind: "cover" }
  | { kind: "answer"; attempt: ExamAttempt }
  | { kind: "graded"; attempt: ExamAttempt }
  | { kind: "report"; attempt: ExamAttempt };

/** 卷子打开时先到哪：做到一半的、没做过的到封面；做完的直接看最近一次批改。 */
function initialView(attempts: ExamAttempt[], retake: boolean): View {
  const sorted = [...attempts].sort((a, b) => a.started_at - b.started_at);
  const latest = sorted[sorted.length - 1];
  if (retake || !latest || latest.status === "in_progress") return { kind: "cover" };
  return { kind: "graded", attempt: latest };
}

/**
 * 整屏的模拟考：封面（考前须知）→ 作答 → 批改 → 试卷分析。
 * 回看视频时先收起整屏再跳；作答中途关掉已自动保存，下次从封面「继续作答」。
 */
export function ExamSession({
  examId,
  retake = false,
  onClose,
  onJump,
  onFollowup,
}: {
  examId: string;
  retake?: boolean;
  onClose: () => void;
  onJump: (videoId: string, ms: number) => void;
  onFollowup: (attemptId: string) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const contentRef = useRef<HTMLDivElement>(null);
  const examQuery = useQuery({ queryKey: qk.mockExam(examId), queryFn: () => ipc.mockExam.get(examId) });
  const attemptsQuery = useQuery({
    queryKey: [...qk.mockExam(examId), "attempts"],
    queryFn: () => ipc.mockExam.attempts(examId),
  });
  const [view, setView] = useState<View | null>(null);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<unknown>(null);
  const exam = examQuery.data;

  useEffect(() => {
    if (view === null && attemptsQuery.data) setView(initialView(attemptsQuery.data, retake));
  }, [attemptsQuery.data, retake, view]);

  function refreshLists() {
    if (!exam) return;
    void queryClient.invalidateQueries({ queryKey: qk.mockExams(exam.course_id) });
    void queryClient.invalidateQueries({ queryKey: [...qk.mockExam(examId), "attempts"] });
  }

  async function start() {
    setOpening(true);
    setOpenError(null);
    try {
      const attempt = await ipc.mockExam.open(examId);
      setView({ kind: "answer", attempt });
      refreshLists();
    } catch (error) {
      setOpenError(error);
    } finally {
      setOpening(false);
    }
  }

  function close() {
    refreshLists();
    onClose();
  }

  function jump(videoId: string, ms: number) {
    refreshLists();
    onClose();
    onJump(videoId, ms);
  }

  const inProgress = attemptsQuery.data?.find((attempt) => attempt.status === "in_progress");
  const submitted = (attemptsQuery.data ?? [])
    .filter((attempt) => attempt.submitted_at !== null)
    .sort((a, b) => a.started_at - b.started_at);
  const lastGraded = submitted[submitted.length - 1];

  return (
    <Dialog.Root open onOpenChange={(open) => !open && close()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-[var(--surface-app)]" />
        <Dialog.Content
          aria-modal="true"
          aria-describedby={undefined}
          ref={contentRef}
          tabIndex={-1}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            contentRef.current?.focus();
          }}
          // 作答时 Esc 不退出（手滑会打断考试）；退出用左上角的叉，会先保存。
          onEscapeKeyDown={(event) => {
            if (view?.kind === "answer") event.preventDefault();
          }}
          style={{ padding: "var(--safe-top) var(--safe-right) var(--safe-bottom) var(--safe-left)" }}
          className="fixed inset-0 z-50 flex flex-col bg-[var(--surface-app)] outline-none"
        >
          <Dialog.Title className="sr-only">{exam?.title ?? t("mockExam.title")}</Dialog.Title>
          {(examQuery.error || attemptsQuery.error) && (
            <div className="m-6">
              <ErrorNote error={examQuery.error ?? attemptsQuery.error} onRetry={() => void examQuery.refetch()} />
              <Button type="button" variant="ghost" className="ca-touch-44 mt-3" onClick={close}>
                {t("mockExam.close")}
              </Button>
            </div>
          )}
          {(!exam || !view) && !examQuery.error && !attemptsQuery.error && (
            <div className="mx-auto mt-16 w-full max-w-[860px] px-6">
              <Skeleton className="h-64 w-full" />
            </div>
          )}
          {exam && view?.kind === "cover" && (
            <ExamCover
              exam={exam}
              inProgress={inProgress ?? null}
              lastGraded={lastGraded ?? null}
              opening={opening}
              error={openError}
              onStart={() => void start()}
              onShowGraded={(attempt) => setView({ kind: "graded", attempt })}
              onClose={close}
            />
          )}
          {exam && view?.kind === "answer" && (
            <ExamAnswering
              key={view.attempt.id}
              exam={exam}
              attempt={view.attempt}
              onSubmitted={(attempt) => {
                refreshLists();
                setView({ kind: "graded", attempt });
              }}
              onExit={() => {
                refreshLists();
                setView({ kind: "cover" });
                void attemptsQuery.refetch();
              }}
            />
          )}
          {exam && view?.kind === "graded" && (
            <ExamGraded
              key={view.attempt.id}
              exam={exam}
              attempt={view.attempt}
              onClose={close}
              onJump={jump}
              onReport={() => setView({ kind: "report", attempt: view.attempt })}
              onRetake={() => void start()}
              onFollowup={(attemptId) => {
                close();
                onFollowup(attemptId);
              }}
            />
          )}
          {exam && view?.kind === "report" && (
            <ExamReportView
              exam={exam}
              attemptId={view.attempt.id}
              onBack={() => setView({ kind: "graded", attempt: view.attempt })}
              onClose={close}
              onJump={jump}
              onFollowup={(attemptId) => {
                close();
                onFollowup(attemptId);
              }}
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** 封面：卷名、题量、时长、范围和考前须知；有做到一半的就「继续作答」。 */
function ExamCover({
  exam,
  inProgress,
  lastGraded,
  opening,
  error,
  onStart,
  onShowGraded,
  onClose,
}: {
  exam: ExamRecord;
  inProgress: ExamAttempt | null;
  lastGraded: ExamAttempt | null;
  opening: boolean;
  error: unknown;
  onStart: () => void;
  onShowGraded: (attempt: ExamAttempt) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const lectures = [...exam.paper.lectures].sort((a, b) => a.index - b.index);
  const subjective = paperItems(exam.paper).some((item) => ["correct", "short", "synthesis"].includes(item.kind));
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="ca-exam-chrome flex flex-none items-center justify-end px-3 py-2 sm:px-5">
        <button
          type="button"
          onClick={onClose}
          className="ca-icon-btn ca-touch-44 grid h-8 w-8 place-items-center"
          aria-label={t("mockExam.close")}
          title={t("mockExam.close")}
        >
          <X className="h-4 w-4" />
        </button>
      </header>
      <main className="ca-exam-scroll min-h-0 flex-1 overflow-y-auto pb-10 sm:px-6">
        <div className="ca-exam-sheet">
          <h1 className="ca-exam-title">{exam.title}</h1>
          <p className="ca-exam-subtitle">
            {t("mockExam.paperMeta", {
              minutes: exam.duration_min,
              points: formatPoints(exam.total_points),
              count: paperItems(exam.paper).length,
            })}
          </p>
          <p className="mt-6 text-center text-[13px] leading-6 text-[var(--text-muted)]">
            {t("mockExam.coverRange", {
              count: lectures.length,
              lectures: lectures
                .slice(0, 8)
                .map((lecture) => t("mockExam.lectureNo", { n: lecture.index }))
                .join("、") + (lectures.length > 8 ? t("mockExam.andMore") : ""),
            })}
          </p>
          <div className="ca-exam-section-head">
            <h2>{t("mockExam.rulesTitle")}</h2>
          </div>
          <ol className="mt-3 list-decimal space-y-1.5 pl-6 font-[family-name:var(--font-reading)] text-[15px] leading-7 text-[var(--text-normal)]">
            <li>{t("mockExam.ruleTime", { minutes: exam.duration_min })}</li>
            <li>{t("mockExam.rulePause")}</li>
            <li>{t("mockExam.ruleSave")}</li>
            <li>{subjective ? t("mockExam.ruleGradeAi") : t("mockExam.ruleGradeAuto")}</li>
            <li>{t("mockExam.ruleMistakes")}</li>
          </ol>
          {exam.paper.notes.length > 0 && (
            <ul className="mt-5 space-y-1 text-[13px] leading-6 text-[var(--text-muted)]">
              {exam.paper.notes.map((note) => (
                <li key={note}>· {note}</li>
              ))}
            </ul>
          )}
          {Boolean(error) && <ErrorNote className="mt-5" error={error} onRetry={onStart} />}
          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            {lastGraded && !inProgress && (
              <Button type="button" variant="ghost" className="ca-touch-44" onClick={() => onShowGraded(lastGraded)}>
                {t("mockExam.showLastGraded", {
                  score: formatPoints(lastGraded.score ?? 0),
                })}
              </Button>
            )}
            <Button type="button" variant="primary" size="lg" className="ca-touch-44" disabled={opening} onClick={onStart} autoFocus>
              {inProgress
                ? t("mockExam.continue", { time: formatMs(remainingMs(exam.duration_min, inProgress.elapsed_ms)) })
                : t("mockExam.start")}
            </Button>
          </div>
        </div>
      </main>
    </div>
  );
}
