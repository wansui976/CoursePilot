import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import {
  ipc,
  type MockExamAnswer,
  type MockExamPaper,
  type MockExamQuestion,
  type MockExamResult,
} from "@/lib/ipc";
import { humanizeError } from "@/lib/errors";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { hasMatches } from "@/lib/syllabus";
import { useKeyboardInset } from "@/lib/useKeyboardInset";
import { formatMs, formatRelativeTime } from "@/lib/time";
import {
  correctAnswer,
  fillGroups,
  givenAnswer,
  gradeChoice,
  gradeFillBlanks,
  gradeJudge,
  optionLetter,
  sanitizeQuestion,
} from "@/lib/quizGrade";
import type { QuizQuestion } from "@/lib/types";
import { WritingPencil } from "@/features/assistant/WritingPencil";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { MathText } from "@/ui/MathText";
import { Switch } from "@/ui/switch";
import { OutcomeMark } from "./OutcomeMark";

/** 一套卷子能选的题数，和后端 PAPER_SIZES 一致。 */
const SIZES = [10, 20, 30] as const;
/** 照错题新出的题最多几道，和后端 FRESH_MAX、FRESH_SHARE 一致。 */
const freshLimit = (size: number, sources: number) => Math.min(4, size / 5, sources);
/** 最后五分钟倒计时换成提醒色。 */
const HURRY_MS = 5 * 60_000;

type Item = { meta: MockExamQuestion; q: QuizQuestion };
type Response = { picked?: number[]; judged?: boolean; blanks?: string[] };
type Outcome = MockExamAnswer["outcome"];
type Graded = { outcome: Outcome; fillResults?: boolean[] };

type Phase =
  | { kind: "setup" }
  | { kind: "exam"; items: Item[]; startedAt: number; limitMs: number; note: string | null }
  | {
      kind: "result";
      items: Item[];
      responses: Record<number, Response>;
      graded: Graded[];
      times: number[];
      usedMs: number;
      limitMs: number;
      result: MockExamResult;
    };

function hasResponse(item: Item, response: Response | undefined): boolean {
  if (!response) return false;
  if (item.q.type === "judge") return response.judged !== undefined;
  if (item.q.type === "fill") return (response.blanks ?? []).some((one) => one.trim());
  return (response.picked ?? []).length > 0;
}

async function grade(item: Item, response: Response | undefined): Promise<Graded> {
  if (!hasResponse(item, response)) return { outcome: "blank" };
  const q = item.q;
  if (q.type === "judge") return { outcome: gradeJudge(q, response!.judged!) };
  if (q.type === "fill") {
    const { results, outcome } = await gradeFillBlanks(response!.blanks ?? [], fillGroups(q.answer));
    return { outcome, fillResults: results };
  }
  return { outcome: gradeChoice(q, response!.picked ?? []) };
}

/**
 * 模拟考（借鉴 unyra 的考试窗口）：从课程各讲的练习里按知识点抽一套，限时作答，
 * 交卷前不判对错；交卷后给分、逐题对照、每题用时，答错的进错题本，历次成绩留在本机。
 */
export function MockExam({
  courses,
  examName,
  syllabus = null,
  onClose,
  onJump,
}: {
  /** 考哪几门课：从「考试倒数」进来是那场考试的几门，从课程知识页进来就这一门。 */
  courses: { id: string; name: string }[];
  /** 从「考试倒数」进来时是那场考试的名字，记进成绩里。 */
  examName?: string | null;
  /** 照哪场考试的考纲抽：要求高的知识点先抽到。没导入过考纲的不给。 */
  syllabus?: { id: string; name: string } | null;
  onClose: () => void;
  onJump: (courseId: string, videoId: string, startMs: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const [phase, setPhase] = useState<Phase>({ kind: "setup" });
  const [size, setSize] = useState<number>(20);
  const [onlySyllabus, setOnlySyllabus] = useState(false);
  const [fresh, setFresh] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const keyboard = useKeyboardInset();
  const courseIds = courses.map((course) => course.id);
  const courseName = courses.map((course) => course.name).join(t("common.listSep"));

  const history = useQuery({
    queryKey: qk.srs.mockExamHistory(courseIds),
    queryFn: () => ipc.mockExam.history(courseIds),
  });

  const freshSources = useQuery({
    queryKey: qk.srs.mockExamFresh.courses(courseIds),
    queryFn: () => ipc.mockExam.freshCount(courseIds),
  });
  const freshCount = freshLimit(size, freshSources.data ?? 0);

  const syllabusView = useQuery(queries.syllabus(syllabus?.id));
  // 导入了还没对照的，没法照它抽。
  const bySyllabus = syllabus && hasMatches(syllabusView.data?.items ?? []) ? syllabus : null;
  const only = bySyllabus !== null && onlySyllabus;

  const draw = useMutation({
    mutationFn: (withFresh: boolean) =>
      ipc.mockExam.draw(courseIds, size, bySyllabus && { examPlanId: bySyllabus.id, only }, withFresh),
  });
  const emptyCourse = draw.isSuccess && phase.kind === "setup";
  const makingFresh = draw.isPending && draw.variables;

  function start(withFresh: boolean) {
    // 回调挂在这一次上：不等新题、直接开考以后，前一次晚到的卷子不顶掉正在答的。
    draw.mutate(withFresh, {
      onSuccess: (paper: MockExamPaper) => {
        const items = paper.questions.flatMap((meta) => {
          const q = sanitizeQuestion(meta.question);
          return q ? [{ meta, q }] : [];
        });
        if (items.length === 0) return;
        const made = items.filter((item) => item.meta.variant).length;
        const note = !withFresh
          ? null
          : made > 0
            ? t("mockExam.freshMade", { count: made })
            : paper.fresh_error
              ? t("mockExam.freshFailed", { error: humanizeError(paper.fresh_error, i18n.language) })
              : t("mockExam.freshNone");
        setPhase({ kind: "exam", items, startedAt: Date.now(), limitMs: paper.time_limit_ms, note });
      },
    });
  }

  function requestClose() {
    if (phase.kind === "exam") setConfirmLeave(true);
    else onClose();
  }

  const title = examName
    ? t("mockExam.titleFor", { name: examName })
    : t("mockExam.title");

  return (
    <Dialog.Root open onOpenChange={(open) => !open && requestClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 ca-page" />
        <Dialog.Content
          aria-modal="true"
          aria-describedby={undefined}
          ref={contentRef}
          tabIndex={-1}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            contentRef.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (phase.kind === "exam") {
              event.preventDefault();
              setConfirmLeave(true);
            }
          }}
          style={{
            paddingTop: "var(--safe-top)",
            paddingRight: "var(--safe-right)",
            paddingLeft: "var(--safe-left)",
            // 填空弹出键盘时，把底部(交卷、上下题)抬到键盘上方。四边分开写：和 padding 简写混用，
            // 键盘收起时 React 会把底边清成 0，按钮落到 Home 指示条下面。
            paddingBottom: keyboard ? `${keyboard}px` : "var(--safe-bottom)",
          }}
          className="fixed inset-0 z-50 flex flex-col ca-page outline-none"
        >
          <Dialog.Title className="sr-only">{title}</Dialog.Title>
          {phase.kind === "exam" ? (
            <ExamSheet
              key={phase.startedAt}
              title={title}
              items={phase.items}
              startedAt={phase.startedAt}
              limitMs={phase.limitMs}
              note={phase.note}
              confirmLeave={confirmLeave}
              onAskLeave={() => setConfirmLeave(true)}
              onStay={() => setConfirmLeave(false)}
              onLeave={onClose}
              onSubmit={async (responses, times) => {
                const graded = await Promise.all(
                  phase.items.map((item, index) => grade(item, responses[index])),
                );
                const answers: MockExamAnswer[] = phase.items.map((item, index) => ({
                  video_id: item.meta.video_id,
                  stem: item.q.stem,
                  type: item.q.type,
                  outcome: graded[index].outcome,
                  elapsed_ms: Math.round(times[index] ?? 0),
                  concept_id: item.meta.concept_id,
                  answer: givenAnswer(item.q, responses[index] ?? {}, t) || null,
                  variant_id: item.meta.variant?.id ?? null,
                }));
                const result = await ipc.mockExam.submit(
                  courseIds,
                  examName ?? null,
                  phase.startedAt,
                  phase.limitMs,
                  answers,
                );
                for (const key of [
                  qk.srs.mockExamHistory(courseIds),
                  qk.srs.mockExamFresh.all(),
                  qk.srs.mistakes(null),
                  ...courseIds.map((id) => qk.srs.mistakes(id)),
                  qk.srs.countDue(),
                  qk.srs.conceptMastery.all(),
                  qk.srs.quizCalibration(null),
                  ...courseIds.map((id) => qk.srs.quizCalibration(id)),
                ]) {
                  void queryClient.invalidateQueries({ queryKey: key });
                }
                setPhase({
                  kind: "result",
                  items: phase.items,
                  responses,
                  graded,
                  times,
                  usedMs: Math.min(Date.now() - phase.startedAt, phase.limitMs),
                  limitMs: phase.limitMs,
                  result,
                });
              }}
            />
          ) : (
            <>
              <header className="ca-full-head">
                <span className="min-w-0">
                  <span className="ca-full-title block">{title}</span>
                  {courseName && (
                    <span title={courseName} className="block truncate text-xs text-[var(--text-muted)]">
                      {courseName}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label={t("common.close")}
                  className="ca-icon-btn ca-touch-44 flex-none"
                >
                  <X className="h-4 w-4" />
                </button>
              </header>
              <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6">
                <div className="mx-auto w-full max-w-[720px]">
                  {phase.kind === "setup" ? (
                    <section aria-labelledby="mock-exam-setup" className="space-y-5">
                      <div>
                        <h2 id="mock-exam-setup" className="ca-kn-heading">
                          {t("mockExam.setupTitle")}
                        </h2>
                        <p className="mt-2 text-sm leading-6 text-[var(--text-muted)]">
                          {t("mockExam.setupHint")}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-3">
                        <span className="text-sm text-[var(--text-normal)]">{t("mockExam.sizeLabel")}</span>
                        <div role="group" aria-label={t("mockExam.sizeLabel")} className="ca-kn-view">
                          {SIZES.map((one) => (
                            <button
                              key={one}
                              type="button"
                              aria-pressed={size === one}
                              onClick={() => setSize(one)}
                              className="tabular-nums"
                            >
                              {t("mockExam.sizeOption", { count: one })}
                            </button>
                          ))}
                        </div>
                      </div>
                      {bySyllabus && (
                        <SetupSwitch
                          id="mock-exam-only-syllabus"
                          checked={onlySyllabus}
                          onChange={(next) => {
                            setOnlySyllabus(next);
                            draw.reset();
                          }}
                          label={t("mockExam.onlySyllabus")}
                          hint={t(onlySyllabus ? "mockExam.onlySyllabusHint" : "mockExam.syllabusHint", {
                            name: bySyllabus.name,
                          })}
                        />
                      )}
                      {freshCount > 0 && (
                        <SetupSwitch
                          id="mock-exam-fresh"
                          checked={fresh}
                          onChange={(next) => {
                            setFresh(next);
                            draw.reset();
                          }}
                          label={t("mockExam.fresh")}
                          hint={t("mockExam.freshHint", { count: freshCount })}
                        />
                      )}
                      {emptyCourse && (
                        <p role="status" className="text-sm leading-6 text-[var(--text-muted)]">
                          {t(only ? "mockExam.noSyllabusQuestions" : "mockExam.noQuestions")}
                        </p>
                      )}
                      {draw.isError && (
                        <ErrorNote error={draw.error} onRetry={() => start(draw.variables ?? false)} />
                      )}
                      {makingFresh ? (
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                          <p role="status" className="flex items-center gap-2 text-sm text-[var(--text-muted)]">
                            <WritingPencil />
                            {t("mockExam.freshMaking")}
                          </p>
                          <Button type="button" variant="outline" onClick={() => start(false)} className="ca-touch-44">
                            {t("mockExam.freshSkip")}
                          </Button>
                        </div>
                      ) : (
                        <Button
                          type="button"
                          variant="primary"
                          onClick={() => start(fresh && freshCount > 0)}
                          // 考纲还没读出来就开考，会当成没有考纲抽。
                          disabled={draw.isPending || syllabusView.isLoading}
                          className="ca-touch-44"
                        >
                          {draw.isPending ? t("mockExam.drawing") : t("mockExam.start")}
                        </Button>
                      )}
                      {history.isLoadingError && (
                        <div className="space-y-3 pt-2">
                          <h3 className="ca-kn-topic">{t("mockExam.historyTitle")}</h3>
                          <ErrorNote error={history.error} onRetry={() => void history.refetch()} />
                        </div>
                      )}
                      <ExamHistory rows={history.data ?? []} />
                    </section>
                  ) : (
                    <ExamResult
                      phase={phase}
                      onAgain={() => {
                        draw.reset();
                        setPhase({ kind: "setup" });
                      }}
                      onDone={onClose}
                      onJump={(courseId, videoId, ms) => {
                        onClose();
                        onJump(courseId, videoId, ms);
                      }}
                    />
                  )}
                </div>
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** 选题数那页的一个开关：标签下面一行小字说会怎样。 */
function SetupSwitch({
  id,
  checked,
  onChange,
  label,
  hint,
}: {
  id: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  hint: string;
}) {
  return (
    <div className="flex items-start gap-3">
      <Switch id={id} checked={checked} onCheckedChange={onChange} className="mt-0.5" />
      <span className="min-w-0">
        <label htmlFor={id} className="block text-sm text-[var(--text-normal)]">
          {label}
        </label>
        <span className="mt-0.5 block text-xs leading-5 text-[var(--text-muted)]">{hint}</span>
      </span>
    </div>
  );
}

/** 答卷：顶上倒计时和「交卷」，题号一排（答过的中性深底），一次一道题，交卷前不判对错。 */
function ExamSheet({
  title,
  items,
  startedAt,
  limitMs,
  note,
  confirmLeave,
  onAskLeave,
  onStay,
  onLeave,
  onSubmit,
}: {
  title: string;
  items: Item[];
  startedAt: number;
  limitMs: number;
  /** 卷首一行：新题出了几道，或者为什么没有。 */
  note: string | null;
  confirmLeave: boolean;
  onAskLeave: () => void;
  onStay: () => void;
  onLeave: () => void;
  onSubmit: (responses: Record<number, Response>, times: number[]) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [index, setIndex] = useState(0);
  const [responses, setResponses] = useState<Record<number, Response>>({});
  const [now, setNow] = useState(() => Date.now());
  const [confirmSubmit, setConfirmSubmit] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // 每道题停留的时间：切题、交卷时把这一段记到当前这道题上。
  const timesRef = useRef<number[]>(items.map(() => 0));
  const enteredAtRef = useRef(Date.now());

  const remaining = Math.max(0, startedAt + limitMs - now);
  // 倒计时按秒往上取整：刚开始写满整数分钟，最后一秒还显示 00:01，到 00:00 才交卷。
  const remainingLabel = formatMs(Math.ceil(remaining / 1000) * 1000);
  const unanswered = items.filter((item, i) => !hasResponse(item, responses[i])).length;

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  function settleTime() {
    const at = Date.now();
    timesRef.current[index] += at - enteredAtRef.current;
    enteredAtRef.current = at;
  }

  function go(next: number) {
    if (next < 0 || next >= items.length || next === index) return;
    settleTime();
    setIndex(next);
  }

  async function submit() {
    if (submitting) return;
    settleTime();
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit(responses, [...timesRef.current]);
    } catch (cause) {
      setError(cause);
      setSubmitting(false);
    }
  }

  // 时间到了自动交卷（只交一次；交卷失败留在卷面上给重试）。
  const autoSubmitted = useRef(false);
  useEffect(() => {
    if (remaining > 0 || autoSubmitted.current) return;
    autoSubmitted.current = true;
    void submit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remaining]);

  function update(patch: Response) {
    setResponses((prev) => ({ ...prev, [index]: { ...prev[index], ...patch } }));
  }

  const item = items[index];
  const response = responses[index] ?? {};

  return (
    <>
      <header className="ca-full-head ca-exam-head">
        <button
          type="button"
          onClick={onAskLeave}
          aria-label={t("mockExam.leave")}
          className="ca-icon-btn ca-touch-44 flex-none"
        >
          <X className="h-4 w-4" />
        </button>
        <span className="ca-full-title flex-1">{title}</span>
        <span
          role="timer"
          aria-label={t("mockExam.remaining", { time: remainingLabel })}
          className={`flex-none font-[family-name:var(--font-mono)] text-sm tabular-nums ${
            remaining <= HURRY_MS ? "text-[var(--status-warn)]" : "text-[var(--text-normal)]"
          }`}
        >
          {remainingLabel}
        </span>
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={submitting}
          onClick={() => (unanswered > 0 ? setConfirmSubmit(true) : void submit())}
          // 底下那行正问着「确定交卷？」时，这里先藏起来（占着位置，倒计时不跳）：两个一样的主按钮叠着，分不清该点哪个。
          className={`ca-touch-44 flex-none${confirmLeave || confirmSubmit ? " invisible" : ""}`}
        >
          {submitting ? t("mockExam.submitting") : t("mockExam.submit")}
        </Button>
      </header>

      {(confirmLeave || confirmSubmit) && (
        <div
          role="alertdialog"
          aria-label={confirmLeave ? t("mockExam.leaveTitle") : t("mockExam.submitTitle")}
          className="flex flex-none flex-wrap items-center gap-x-3 gap-y-2 border-b border-[var(--border-subtle)] bg-[var(--surface-panel)] px-4 py-2.5 sm:px-6"
        >
          <p className="min-w-[14em] flex-1 text-sm text-[var(--text-normal)]">
            {confirmLeave
              ? t("mockExam.leaveConfirm")
              : t("mockExam.submitConfirm", { count: unanswered })}
          </p>
          <span className="ml-auto flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              // 刚按的「交卷」藏起来了，键盘焦点接到这里，不掉回页面开头。
              autoFocus
              onClick={() => (confirmLeave ? onStay() : setConfirmSubmit(false))}
              className="ca-touch-44"
            >
              {t("mockExam.keepGoing")}
            </Button>
            <Button
              type="button"
              variant={confirmLeave ? "outline" : "primary"}
              size="sm"
              onClick={() => {
                if (confirmLeave) onLeave();
                else {
                  setConfirmSubmit(false);
                  void submit();
                }
              }}
              className="ca-touch-44"
            >
              {confirmLeave ? t("mockExam.giveUp") : t("mockExam.submit")}
            </Button>
          </span>
        </div>
      )}
      {error != null && (
        <div className="flex-none px-4 pt-3 sm:px-6">
          <ErrorNote error={error} onRetry={() => void submit()} />
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-10 pt-5 sm:px-6">
        <div className="mx-auto w-full max-w-[720px] space-y-8">
          <div className="space-y-3">
            {note && <p className="text-xs leading-5 text-[var(--text-muted)]">{note}</p>}
            <nav aria-label={t("mockExam.questionNav")} className="ca-exam-nav">
              {items.map((one, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => go(i)}
                  aria-current={i === index ? "step" : undefined}
                  data-answered={hasResponse(one, responses[i]) || undefined}
                  aria-label={t("mockExam.questionNumber", { number: i + 1 })}
                >
                  {i + 1}
                </button>
              ))}
            </nav>
          </div>

          <article aria-labelledby="mock-exam-stem" className="space-y-5">
            <p className="text-xs text-[var(--text-muted)]">
              {t(`mockExam.section.${item.q.type}`)}
              {" · "}
              <span className="tabular-nums">
                {t("mockExam.progress", { number: index + 1, total: items.length })}
              </span>
              {item.meta.variant && ` · ${t("mockExam.freshTag")}`}
            </p>
            <div id="mock-exam-stem" className="ca-reading ca-exam-stem">
              <MathText text={item.q.stem} />
            </div>
            <QuestionInput item={item} response={response} onChange={update} />
          </article>

          <div className="flex items-center justify-between gap-3 border-t border-[var(--border-faint)] pt-4">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => go(index - 1)}
              disabled={index === 0}
              className="ca-touch-44 gap-1"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              {t("mockExam.previous")}
            </Button>
            <span className="text-xs tabular-nums text-[var(--text-muted)]">
              {t("mockExam.unanswered", { count: unanswered })}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => go(index + 1)}
              disabled={index === items.length - 1}
              className="ca-touch-44 gap-1"
            >
              {t("mockExam.next")}
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}

/** 作答区：选项、对错、填空，选中都是中性深一档底，不提示对错。 */
function QuestionInput({
  item,
  response,
  onChange,
}: {
  item: Item;
  response: Response;
  onChange: (patch: Response) => void;
}) {
  const { t } = useTranslation();
  const q = item.q;
  if (q.type === "judge") {
    return (
      <div role="group" aria-label={t("mockExam.judgeLabel")} className="flex gap-2">
        {[true, false].map((value) => (
          <button
            key={String(value)}
            type="button"
            aria-pressed={response.judged === value}
            onClick={() => onChange({ judged: value })}
            className="ca-exam-option min-w-24 justify-center"
          >
            {value ? t("quiz.correct") : t("quiz.incorrect")}
          </button>
        ))}
      </div>
    );
  }
  if (q.type === "fill") {
    const groups = fillGroups(q.answer);
    const blanks = response.blanks ?? [];
    return (
      <ol className="space-y-2">
        {groups.map((_, k) => (
          <li key={k} className="flex items-center gap-2">
            <label htmlFor={`mock-blank-${k}`} className="w-14 flex-none text-xs text-[var(--text-muted)]">
              {t("mockExam.blank", { number: k + 1 })}
            </label>
            <input
              id={`mock-blank-${k}`}
              type="text"
              autoComplete="off"
              value={blanks[k] ?? ""}
              onChange={(event) => {
                const next = groups.map((__, j) => blanks[j] ?? "");
                next[k] = event.target.value;
                onChange({ blanks: next });
              }}
              className="ca-touch-44 min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm text-[var(--text-strong)] focus:border-[var(--focus-ring)]"
            />
          </li>
        ))}
      </ol>
    );
  }
  const picked = response.picked ?? [];
  const multi = q.type === "multi";
  return (
    <div role="group" aria-label={multi ? t("mockExam.multiLabel") : t("mockExam.singleLabel")} className="space-y-2">
      {(q.options ?? []).map((option, j) => {
        const on = picked.includes(j);
        return (
          <button
            key={j}
            type="button"
            aria-pressed={on}
            onClick={() =>
              onChange({
                picked: multi ? (on ? picked.filter((one) => one !== j) : [...picked, j].sort()) : [j],
              })
            }
            className="ca-exam-option w-full text-left"
          >
            <span className="ca-exam-letter">{optionLetter(j)}</span>
            <span className="min-w-0 flex-1">
              <MathText text={option} />
            </span>
          </button>
        );
      })}
      {multi && <p className="text-xs text-[var(--text-muted)]">{t("mockExam.multiHint")}</p>}
    </div>
  );
}

/** 交卷后：分数、和上次比、丢分最多的知识点，逐题对照（你的答案、正确答案、用时、回看出处）。 */
function ExamResult({
  phase,
  onAgain,
  onDone,
  onJump,
}: {
  phase: Extract<Phase, { kind: "result" }>;
  onAgain: () => void;
  onDone: () => void;
  onJump: (courseId: string, videoId: string, ms: number) => void;
}) {
  const { t } = useTranslation();
  const { summary, filed, previous_score: previous } = phase.result;
  const lost = useMemo(() => {
    const counts = new Map<string, number>();
    phase.items.forEach((item, i) => {
      const outcome = phase.graded[i].outcome;
      if (outcome === "correct" || outcome === "blank" || !item.meta.concept_name) return;
      counts.set(item.meta.concept_name, (counts.get(item.meta.concept_name) ?? 0) + 1);
    });
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
  }, [phase]);
  const delta = previous == null ? null : summary.score - previous;

  return (
    <section aria-labelledby="mock-exam-score" className="space-y-6">
      <div className="space-y-2">
        <p id="mock-exam-score" className="flex items-baseline gap-1.5">
          <span className="font-[family-name:var(--font-display)] text-5xl font-medium tabular-nums text-[var(--text-strong)]">
            {summary.score}
          </span>
          <span className="text-sm text-[var(--text-muted)]">{t("mockExam.points")}</span>
        </p>
        <p className="text-sm text-[var(--text-normal)]">
          {t("mockExam.tally", {
            correct: summary.correct,
            partial: summary.partial,
            wrong: summary.wrong,
            blank: summary.blank,
          })}
        </p>
        <p className="text-sm text-[var(--text-muted)]">
          {t("mockExam.used")}{" "}
          <span className="font-[family-name:var(--font-mono)] tabular-nums">{formatMs(phase.usedMs)}</span>
          {" / "}
          <span className="font-[family-name:var(--font-mono)] tabular-nums">{formatMs(phase.limitMs)}</span>
          {delta != null && (
            <>
              {" · "}
              {delta > 0
                ? t("mockExam.higher", { count: delta })
                : delta < 0
                  ? t("mockExam.lower", { count: -delta })
                  : t("mockExam.same")}
            </>
          )}
        </p>
        {filed > 0 && <p className="text-sm text-[var(--text-normal)]">{t("mockExam.filed", { count: filed })}</p>}
        {lost.length > 0 && (
          <p className="text-sm text-[var(--text-normal)]">
            {t("mockExam.lostMost", {
              names: lost.map(([name, count]) => t("mockExam.lostItem", { name, count })).join(t("common.listSep")),
            })}
          </p>
        )}
        <div className="flex flex-wrap gap-2 pt-2">
          <Button type="button" variant="primary" onClick={onDone} className="ca-touch-44">
            {t("mockExam.done")}
          </Button>
          <Button type="button" variant="outline" onClick={onAgain} className="ca-touch-44">
            {t("mockExam.again")}
          </Button>
        </div>
      </div>

      <div>
        <h3 className="ca-kn-topic">{t("mockExam.reviewTitle")}</h3>
        <ol className="mt-2 divide-y divide-[var(--border-faint)] rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card)]">
          {phase.items.map((item, i) => {
            const outcome = phase.graded[i].outcome;
            const mine = givenAnswer(item.q, phase.responses[i] ?? {}, t);
            const refMs = item.q.ref_ms;
            return (
              <li key={i} className="space-y-1.5 px-3 py-3">
                <div className="flex items-start gap-2">
                  <span className="ca-kn-step">{i + 1}</span>
                  <div className="ca-name min-w-0 flex-1 !leading-6">
                    <MathText text={item.q.stem} />
                  </div>
                  <OutcomeMark outcome={outcome} />
                </div>
                <dl className="ml-8 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs leading-5">
                  <dt className="text-[var(--text-muted)]">{t("mockExam.yourAnswer")}</dt>
                  <dd className="min-w-0 text-[var(--text-normal)]">
                    {mine ? <MathText text={mine} /> : t("mockExam.outcome.blank")}
                  </dd>
                  {outcome !== "correct" && (
                    <>
                      <dt className="text-[var(--text-muted)]">{t("mockExam.rightAnswer")}</dt>
                      <dd className="min-w-0 text-[var(--text-normal)]">
                        <MathText text={correctAnswer(item.q, t)} />
                      </dd>
                    </>
                  )}
                  {outcome !== "correct" && item.q.explanation && (
                    <>
                      <dt className="text-[var(--text-muted)]">{t("mockExam.explanation")}</dt>
                      <dd className="min-w-0 text-[var(--text-muted)]">
                        <MathText text={item.q.explanation} />
                      </dd>
                    </>
                  )}
                </dl>
                <div className="ml-8 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--text-muted)]">
                  <span>
                    {t("mockExam.timeSpent")}{" "}
                    <span className="font-[family-name:var(--font-mono)] tabular-nums">
                      {formatMs(phase.times[i] ?? 0)}
                    </span>
                  </span>
                  {item.meta.concept_name && <span className="truncate" title={item.meta.concept_name}>{item.meta.concept_name}</span>}
                  {typeof refMs === "number" && (
                    <button
                      type="button"
                      onClick={() => onJump(item.meta.course_id, item.meta.video_id, refMs)}
                      className="rounded px-1 font-[family-name:var(--font-mono)] tabular-nums text-[var(--accent-text)] hover:bg-[var(--accent-weak)]"
                      aria-label={t("mockExam.jumpTo", { time: formatMs(refMs) })}
                    >
                      {formatMs(refMs)}
                    </button>
                  )}
                  {item.meta.variant && (
                    <span>
                      {t("mockExam.freshTag")}
                      {" · "}
                      {t(`review.variant.changed.${item.meta.variant.changed}`)}
                    </span>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}

/** 历次成绩：最近几次，日期、分数、答对几题、用时。只存本机。 */
function ExamHistory({ rows }: { rows: { id: string; name: string | null; finished_at: number; started_at: number; score: number; correct: number; total: number }[] }) {
  const { t } = useTranslation();
  if (rows.length === 0) return null;
  return (
    <div className="pt-2">
      <h3 className="ca-kn-topic">{t("mockExam.historyTitle")}</h3>
      <ul className="divide-y divide-[var(--border-faint)] border-b border-[var(--border-faint)]">
        {rows.slice(0, 8).map((row) => (
          <li key={row.id} className="flex items-baseline gap-3 py-2">
            <span className="w-12 flex-none text-right font-[family-name:var(--font-display)] text-lg tabular-nums text-[var(--text-strong)]">
              {row.score}
            </span>
            <span className="min-w-0 flex-1 truncate text-sm text-[var(--text-normal)]">
              {row.name ?? t("mockExam.title")}
            </span>
            <span className="flex-none text-xs tabular-nums text-[var(--text-muted)]">
              {t("mockExam.historyCorrect", { correct: row.correct, total: row.total })}
              {" · "}
              <span className="font-[family-name:var(--font-mono)]">{formatMs(row.finished_at - row.started_at)}</span>
              {" · "}
              {formatRelativeTime(row.finished_at)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
