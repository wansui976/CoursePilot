import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ListChecks, Pause, Play, X } from "lucide-react";
import { ipc, type ExamAnswer, type ExamAnswers, type ExamAttempt, type ExamRecord } from "@/lib/ipc";
import {
  addItemTime,
  answeredCount,
  chineseNumber,
  formatPoints,
  itemNumbers,
  nextUnanswered,
  paperItems,
  patchAnswer,
  remainingMs,
  sectionPoints,
  timeTone,
} from "@/lib/mockExam";
import { formatMs } from "@/lib/time";
import { useContainerWidth } from "@/lib/useContainerWidth";
import { Button } from "@/ui/button";
import { Modal } from "@/ui/dialog";
import { ExamItemView } from "./ExamItemView";
import { AnswerSheet } from "./AnswerSheet";
import { scrollToItem } from "./scrollToItem";

/** 改了答案多久存一次。 */
const SAVE_EVERY_MS = 5000;

/**
 * 作答：卷面 + 计时 + 答题卡。暂停时卷面盖住；切到后台、锁屏也停表。
 * 每隔几秒自动保存（关掉应用再回来接着做，时间也接着算）；到点自动交卷。
 */
export function ExamAnswering({
  exam,
  attempt,
  onSubmitted,
  onExit,
}: {
  exam: ExamRecord;
  attempt: ExamAttempt;
  onSubmitted: (attempt: ExamAttempt) => void;
  onExit: () => void;
}) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const wide = useContainerWidth(rootRef) === "wide";
  const [answers, setAnswers] = useState<ExamAnswers>(attempt.answers ?? {});
  const [elapsed, setElapsed] = useState(attempt.elapsed_ms);
  const [paused, setPaused] = useState(false);
  const [current, setCurrent] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const answersRef = useRef(answers);
  const elapsedRef = useRef(elapsed);
  const currentRef = useRef(current);
  const dirtyRef = useRef(false);
  const submittedRef = useRef(false);
  answersRef.current = answers;
  elapsedRef.current = elapsed;
  currentRef.current = current;

  const numbers = itemNumbers(exam.paper);
  const total = paperItems(exam.paper).length;
  const answered = answeredCount(exam.paper, answers);
  const flagged = paperItems(exam.paper).filter((item) => answers[item.key]?.flagged).length;
  const remaining = remainingMs(exam.duration_min, elapsed);
  const tone = timeTone(remaining);

  const save = useCallback(async () => {
    if (submittedRef.current) return;
    dirtyRef.current = false;
    try {
      const at = await ipc.mockExam.save(attempt.id, answersRef.current, Math.round(elapsedRef.current));
      setSavedAt(at);
    } catch {
      // 存不上（比如另一台设备已经交了卷）就下次再试；交卷时会以这边的答案为准报错。
      dirtyRef.current = true;
    }
  }, [attempt.id]);

  // 走表：每秒加一次；暂停、切到后台不走。停留时间记在正在答的那道题上。
  useEffect(() => {
    if (paused) return;
    let last = performance.now();
    const timer = window.setInterval(() => {
      const now = performance.now();
      const delta = now - last;
      last = now;
      if (document.visibilityState === "hidden" || submittedRef.current) return;
      setElapsed((value) => value + delta);
      const key = currentRef.current;
      if (key) setAnswers((value) => addItemTime(value, key, delta));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [paused]);

  // 自动保存：改过就隔几秒存一次；切到后台、暂停、离开时马上存。
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (dirtyRef.current) void save();
    }, SAVE_EVERY_MS);
    const onHide = () => {
      if (document.visibilityState === "hidden") void save();
    };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onHide);
      void save();
    };
  }, [save]);

  // 只有用时变了也要存（停表的时间不能丢），但不用那么勤。
  useEffect(() => {
    dirtyRef.current = true;
  }, [answers]);

  const submit = useCallback(
    async (auto: boolean) => {
      if (submittedRef.current) return;
      submittedRef.current = true;
      setSubmitting(true);
      setSubmitError(null);
      try {
        const done = await ipc.mockExam.submit(attempt.id, answersRef.current, Math.round(elapsedRef.current));
        setConfirmOpen(false);
        onSubmitted(done);
      } catch (error) {
        submittedRef.current = false;
        setSubmitError(String(error));
        if (auto) setConfirmOpen(true);
      } finally {
        setSubmitting(false);
      }
    },
    [attempt.id, onSubmitted],
  );

  // 到点自动交卷。
  useEffect(() => {
    if (remaining <= 0 && !submittedRef.current) void submit(true);
  }, [remaining, submit]);

  function change(key: string, patch: Partial<ExamAnswer>) {
    setCurrent(key);
    setAnswers((value) => patchAnswer(value, key, patch));
  }

  function togglePause() {
    setPaused((value) => {
      if (!value) void save();
      return !value;
    });
  }

  async function exit() {
    await save();
    onExit();
  }

  function pick(key: string) {
    setSheetOpen(false);
    setCurrent(key);
    // 等底部弹层收起再滚，不然滚动被弹层的关闭动画吃掉。
    window.setTimeout(() => scrollToItem(key), sheetOpen ? 180 : 0);
  }

  const timer = (
    <span className="ca-exam-timer" data-tone={tone} role="timer" aria-label={t("mockExam.remainingAria", { time: formatMs(remaining) })}>
      {formatMs(remaining)}
    </span>
  );

  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-col">
      <header className="ca-exam-chrome flex flex-none items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-2 sm:px-5">
        <button
          type="button"
          onClick={() => void exit()}
          className="ca-icon-btn ca-touch-44 grid h-8 w-8 flex-none place-items-center"
          aria-label={t("mockExam.exitAnswering")}
          title={t("mockExam.exitAnswering")}
        >
          <X className="h-4 w-4" />
        </button>
        <span className="min-w-0 flex-1 truncate font-[family-name:var(--font-display)] text-[15px] font-semibold text-[var(--text-strong)]">
          {exam.title}
        </span>
        <span className="flex flex-none items-center gap-2">
          <span className="hidden text-[12px] tabular-nums text-[var(--text-muted)] sm:inline">
            {t("mockExam.progress", { answered, total })}
          </span>
          {timer}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="ca-touch-44"
            onClick={togglePause}
            aria-pressed={paused}
            aria-label={paused ? t("mockExam.resume") : t("mockExam.pause")}
            title={paused ? t("mockExam.resume") : t("mockExam.pause")}
          >
            {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
          </Button>
          {!wide && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="ca-touch-44"
              onClick={() => setSheetOpen(true)}
              aria-label={t("mockExam.answerSheet")}
              title={t("mockExam.answerSheet")}
            >
              <ListChecks className="h-3.5 w-3.5" />
              <span className="tabular-nums">
                {answered}/{total}
              </span>
            </Button>
          )}
          <Button type="button" variant="primary" size="sm" className="ca-touch-44" onClick={() => setConfirmOpen(true)}>
            {t("mockExam.submit")}
          </Button>
        </span>
      </header>

      <div className="relative flex min-h-0 flex-1">
        <main className="ca-exam-scroll relative min-h-0 flex-1 overflow-y-auto py-6 sm:px-6" aria-hidden={paused || undefined}>
          <div className="ca-exam-sheet">
            <h1 className="ca-exam-title">{exam.title}</h1>
            <p className="ca-exam-subtitle">
              {t("mockExam.paperMeta", {
                minutes: exam.duration_min,
                points: formatPoints(exam.total_points),
                count: total,
              })}
            </p>
            {exam.paper.sections.map((section, index) => {
              const info = sectionPoints(section);
              return (
                <section key={section.kind} aria-labelledby={`exam-section-${section.kind}`}>
                  <div className="ca-exam-section-head">
                    <h2 id={`exam-section-${section.kind}`}>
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
                      {section.kind === "multi" && ` ${t("mockExam.multiRule")}`}
                    </p>
                  </div>
                  {section.items.map((item) => (
                    <ExamItemView
                      key={item.key}
                      item={item}
                      number={numbers.get(item.key) ?? 0}
                      lectures={exam.paper.lectures}
                      onActivate={() => setCurrent(item.key)}
                      mode={{ kind: "answer", answer: answers[item.key], onChange: (patch) => change(item.key, patch) }}
                    />
                  ))}
                </section>
              );
            })}
            <div className="ca-exam-chrome mt-10 flex flex-wrap items-center justify-center gap-3 border-t border-[var(--border-faint)] pt-6">
              <span className="text-[13px] tabular-nums text-[var(--text-muted)]">
                {t("mockExam.progress", { answered, total })}
              </span>
              <Button type="button" variant="primary" className="ca-touch-44" onClick={() => setConfirmOpen(true)}>
                {t("mockExam.submit")}
              </Button>
            </div>
          </div>
        </main>
        {paused && (
          <div className="ca-exam-paused" role="dialog" aria-label={t("mockExam.paused")}>
            <div className="text-center">
              <p className="font-[family-name:var(--font-display)] text-xl font-semibold text-[var(--text-strong)]">
                {t("mockExam.paused")}
              </p>
              <p className="mt-1 text-[13px] text-[var(--text-muted)]">{t("mockExam.pausedHint", { time: formatMs(remaining) })}</p>
              <Button type="button" variant="primary" className="ca-touch-44 mt-4" onClick={togglePause} autoFocus>
                <Play className="h-3.5 w-3.5" />
                {t("mockExam.resume")}
              </Button>
            </div>
          </div>
        )}
        {wide && (
          <aside className="ca-exam-chrome w-[248px] flex-none overflow-y-auto border-l border-[var(--border-subtle)] px-4 py-5">
            <p className="text-[13px] font-medium text-[var(--text-strong)]">{t("mockExam.answerSheet")}</p>
            <p className="mb-3 mt-0.5 text-[12px] tabular-nums text-[var(--text-muted)]">
              {t("mockExam.sheetSummary", { answered, total, flagged })}
            </p>
            <AnswerSheet paper={exam.paper} answers={answers} current={current} onPick={pick} />
            <p className="mt-4 text-[12px] text-[var(--text-faint)]">
              {savedAt ? t("mockExam.savedAt", { time: new Date(savedAt).toLocaleTimeString() }) : t("mockExam.autosave")}
            </p>
          </aside>
        )}
      </div>

      {!wide && (
        <Modal open={sheetOpen} onOpenChange={setSheetOpen} title={t("mockExam.answerSheet")} description={t("mockExam.sheetSummary", { answered, total, flagged })}>
          <AnswerSheet paper={exam.paper} answers={answers} current={current} onPick={pick} />
        </Modal>
      )}

      <Modal
        open={confirmOpen}
        onOpenChange={(open) => !submitting && setConfirmOpen(open)}
        locked={submitting}
        title={remaining <= 0 ? t("mockExam.timeUp") : t("mockExam.confirmTitle")}
        description={
          answered < total || flagged > 0
            ? t("mockExam.confirmUnfinished", { left: total - answered, flagged })
            : t("mockExam.confirmDone")
        }
      >
        {submitError && <p className="mb-3 text-[13px] text-[var(--status-err)]">{submitError}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          {remaining > 0 && answered < total && (
            <Button
              type="button"
              variant="ghost"
              className="ca-touch-44"
              disabled={submitting}
              onClick={() => {
                setConfirmOpen(false);
                const next = nextUnanswered(exam.paper, answers, current);
                if (next) pick(next);
              }}
            >
              {t("mockExam.goToUnanswered")}
            </Button>
          )}
          <Button type="button" variant="primary" className="ca-touch-44" disabled={submitting} onClick={() => void submit(false)}>
            {submitting ? t("mockExam.submitting") : t("mockExam.submitNow")}
          </Button>
        </div>
      </Modal>
    </div>
  );
}
