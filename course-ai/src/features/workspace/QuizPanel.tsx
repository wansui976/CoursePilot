import { useEffect, useMemo, useRef, useState } from "react";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { Brain, Check, ChevronDown, RotateCcw, ListPlus, Loader2, Trash2, Upload } from "lucide-react";
import { ipc } from "@/lib/ipc";
import { usePlayer } from "@/stores/player";
import type { QuizQuestion, QuizSetStyle } from "@/lib/types";
import type { QuizConfidence } from "@/lib/ipc";
import { PanelEmptyState } from "@/ui/empty-state";
import { ErrorNote } from "@/ui/ErrorNote";
import { LoadFailed } from "@/ui/LoadFailed";
import { Skeleton } from "@/ui/skeleton";
import { Button } from "@/ui/button";
import { questionDraftId, writeCodeDraft } from "@/lib/codeDrafts";
import { givenAnswer, sanitizeQuestion } from "@/lib/quizGrade";
import { Menu, MenuItem, MenuSeparator } from "@/ui/menu";
import { ProgressRing } from "@/ui/ProgressRing";
import { GenerateEmptyAction } from "./PanelActions";
import { useAiGeneration } from "@/lib/useAiGeneration";
import { QuestionCard, type AnswerState } from "./QuestionCard";
import { QuizSetDialog } from "./QuizSetDialog";
import { ManualImportDialog, type ManualImportKind } from "./ManualImportDialog";

/** 一套题：「再出一套」追加的题按 set_id 分组；旧题库里没有 set_id 的算一套（id 为空串）。 */
type QuizSet = { id: string; style?: QuizSetStyle; at?: number; questions: QuizQuestion[] };

function groupSets(questions: QuizQuestion[]): QuizSet[] {
  const sets: QuizSet[] = [];
  for (const question of questions) {
    const id = question.set_id ?? "";
    let set = sets.find((one) => one.id === id);
    if (!set) {
      set = { id, style: question.style, at: question.set_at, questions: [] };
      sets.push(set);
    }
    set.questions.push(question);
  }
  return sets;
}

export function QuizPanel({ videoId }: { videoId: string }) {
  const { t, i18n } = useTranslation();
  const requestSeek = usePlayer((s) => s.requestSeek);
  const queryClient = useQueryClient();
  const { data: raw, isLoading, isLoadingError: isError, error, refetch } = useQuery(queries.quiz(videoId));
  const [dialogOpen, setDialogOpen] = useState(false);
  const [setMenuOpen, setSetMenuOpen] = useState(false);
  const [importKind, setImportKind] = useState<ManualImportKind | null>(null);

  // 作答状态随题库版本重置：不能等 useEffect，后者会让新题先带着旧下标的答案画出一帧。
  const [answersState, setAnswersState] = useState<{
    videoId: string;
    raw: string | null | undefined;
    values: Record<string, AnswerState>;
  }>({ videoId, raw, values: {} });
  /** 「重做这套」一次加一：题卡重新挂，选到一半的、写着的代码都从头来。 */
  const [round, setRound] = useState(0);
  const answers =
    answersState.videoId === videoId && answersState.raw === raw ? answersState.values : {};
  const [pickedSet, setPickedSet] = useState<{ raw: string | null | undefined; id: string } | null>(null);

  // 把这套题加入每日间隔重复复习。
  const addToReview = useMutation({
    mutationFn: () => ipc.srs.generate(videoId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.srs.countDue() }),
  });

  const generate = useAiGeneration(videoId, "quiz");

  const questions = useMemo<QuizQuestion[]>(() => {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      // 校验前生成的旧题库可能不是数组（如 {"questions":[...]}），非数组直接当空，避免渲染时崩溃。
      if (!Array.isArray(parsed)) return [];
      // 逐题过筛：坏题丢掉、好题照常显示（见 sanitizeQuestion）。
      return parsed.map(sanitizeQuestion).filter((one): one is QuizQuestion => one !== null);
    } catch {
      return [];
    }
  }, [raw]);
  const sets = useMemo(() => groupSets(questions), [questions]);
  // 默认看最新的一套；题库一变（追加了新的一套）就跳到最新那套。
  const current =
    sets.find((set) => pickedSet?.raw === raw && set.id === pickedSet?.id) ?? sets[sets.length - 1];

  const keyOf = (setId: string, index: number) => `${setId}:${index}`;
  function update(key: string, patch: AnswerState) {
    setAnswersState((state) => {
      const values = state.videoId === videoId && state.raw === raw ? state.values : {};
      return { videoId, raw, values: { ...values, [key]: { ...values[key], ...patch } } };
    });
  }
  function forgetCode(set: QuizSet) {
    for (const question of set.questions) {
      if (question.type === "code") writeCodeDraft(videoId, questionDraftId(question.stem), "");
    }
  }
  function resetSet(set: QuizSet) {
    forgetCode(set);
    setRound((n) => n + 1);
    setAnswersState((state) => {
      const values = { ...(state.videoId === videoId && state.raw === raw ? state.values : {}) };
      set.questions.forEach((_q, i) => delete values[keyOf(set.id, i)]);
      return { videoId, raw, values };
    });
  }

  // 每次判完记一笔：答错、对一部分、猜对的题收进错题本；标过把握的进学习面板的「把握和实际」。
  // 视频跟着这次作答走（放在参数里），不从闭包里取：面板换讲不重挂，请求回来时闭包里的
  // videoId 可能已经是下一讲了，错题会记到别的讲名下。
  const record = useMutation({
    mutationFn: ({
      videoId: answeredVideo,
      question,
      outcome,
      confidence,
      given,
    }: {
      videoId: string;
      key: string;
      rawAt: string | null | undefined;
      question: QuizQuestion;
      outcome: "correct" | "partial" | "wrong";
      confidence: QuizConfidence | null;
      given: string | null;
    }) => ipc.srs.recordQuizAnswer(answeredVideo, question.stem, outcome, confidence, given),
    onSuccess: (result, { videoId: answeredVideo, key, rawAt }) => {
      void queryClient.invalidateQueries({ queryKey: qk.srs.quizCalibrationAll() });
      if (!result.mistake) return;
      // 记下来的时候题库换过了（又出了一套）：下标对不上原来那道题，不往上标。
      setAnswersState((state) =>
        state.videoId !== answeredVideo || state.raw !== rawAt
          ? state
          : { ...state, values: { ...state.values, [key]: { ...state.values[key], filed: true } } },
      );
      void queryClient.invalidateQueries({ queryKey: qk.srs.mistakesAll() });
      void queryClient.invalidateQueries({ queryKey: qk.srs.countDue() });
      void queryClient.invalidateQueries({ queryKey: qk.srs.cardMarks(answeredVideo) });
      void queryClient.invalidateQueries({ queryKey: qk.srs.conceptMastery.all() });
    },
  });

  /** 作答：更新这道题的状态，第一次判出对错时记一笔（看答案不算作答）。 */
  function answer(key: string, question: QuizQuestion, patch: AnswerState) {
    const before = answers[key];
    update(key, patch);
    const outcome = patch.outcome;
    if (!outcome || outcome === "skip" || before?.outcome) return;
    record.mutate({
      videoId,
      key,
      rawAt: raw,
      question,
      outcome,
      confidence: before?.confidence ?? null,
      given: givenAnswer(question, { ...before, ...patch }, t) || null,
    });
  }

  // AI 判分要等模型，期间可以切去别的讲。mutationKey 带上视频，切走后这次判分的回调还按
  // 原来那一讲走；回来时人已经在别的讲上了，就只把这一笔记进错题本，不去动当前讲的作答状态。
  const liveVideo = useRef(videoId);
  useEffect(() => {
    liveVideo.current = videoId;
  }, [videoId]);
  const grade = useMutation({
    mutationKey: ["quiz", "grade", videoId],
    mutationFn: ({
      videoId: gradedVideo,
      question,
      text,
      photo,
    }: {
      videoId: string;
      key: string;
      rawAt: string | null | undefined;
      question: QuizQuestion;
      text: string;
      photo?: string;
    }) =>
      photo
        ? ipc.ai.gradeQuizAnswer(gradedVideo, question, text, photo)
        : ipc.ai.gradeQuizAnswer(gradedVideo, question, text),
    onSuccess: (result, { videoId: gradedVideo, key, rawAt, question, text }) => {
      if (liveVideo.current === gradedVideo) {
        answer(key, question, { grade: result, outcome: result.verdict });
        return;
      }
      record.mutate({
        videoId: gradedVideo,
        key,
        rawAt,
        question,
        outcome: result.verdict,
        confidence: null,
        given: givenAnswer(question, { text, grade: result }, t) || null,
      });
    },
  });

  const removeSet = useMutation({
    mutationFn: (setId: string) => ipc.ai.deleteQuizSet(videoId, setId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.artifact("quiz", videoId) }),
  });

  async function confirmRemove(set: QuizSet) {
    const ok = await confirmDialog(t("quiz.deleteSetConfirm", { count: set.questions.length }), {
      kind: "warning",
    });
    if (ok) removeSet.mutate(set.id, { onSuccess: () => forgetCode(set) });
  }

  // 套名：风格（旧题库那批叫「最初的一套」）；副标题：题数 · 生成时间。
  const setTitle = (set: QuizSet) =>
    set.id === "" && !set.style ? t("quiz.legacySet") : t(`quiz.styles.${set.style ?? "recall"}`);
  const setMeta = (set: QuizSet) =>
    [
      t("quiz.questionCount", { count: set.questions.length }),
      set.at
        ? new Date(set.at).toLocaleString(i18n.language, {
            month: "numeric",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          })
        : null,
    ]
      .filter(Boolean)
      .join(" · ");

  const outcomes = current
    ? current.questions.map((_q, i) => answers[keyOf(current.id, i)]?.outcome)
    : [];
  const answeredCount = outcomes.filter(Boolean).length;
  const correctCount = outcomes.filter((one) => one === "correct").length;
  const partialCount = outcomes.filter((one) => one === "partial").length;
  const total = current?.questions.length ?? 0;
  const allAnswered = total > 0 && answeredCount === total;

  // 加载中和空题库原先共用外壳：右下角「生成」按钮在最需要的空状态下也存在。
  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div aria-label={t("quiz.scrollArea")} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 pb-14 pt-4">
        {!isError && generate.isError && <ErrorNote error={generate.error} onRetry={generate.start} />}
        {isLoading ? (
          <div className="space-y-3" role="status" aria-label={t("quiz.loading")}>
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-28 w-full rounded-xl" />
            ))}
          </div>
        ) : isError ? (
          <LoadFailed error={error} onRetry={() => void refetch()} />
        ) : !current ? (
          <PanelEmptyState
            title={t("quiz.emptyTitle")}
            description={t("quiz.emptyDescription")}
            action={
              <div className="flex flex-col items-center gap-2">
                <GenerateEmptyAction onGenerate={generate.start} generating={generate.isPending} />
                <div className="flex flex-wrap justify-center gap-1">
                  <Button type="button" variant="ghost" size="sm" className="ca-touch-44" onClick={() => setImportKind("quiz")}>
                    {t("quiz.importQuizShort")}
                  </Button>
                  <Button type="button" variant="ghost" size="sm" className="ca-touch-44" onClick={() => setImportKind("cards")}>
                    {t("quiz.importCardsShort")}
                  </Button>
                </div>
              </div>
            }
          />
        ) : (
          <>
            {addToReview.isError && <ErrorNote error={addToReview.error} onRetry={() => addToReview.mutate()} />}
            {removeSet.isError && <ErrorNote error={removeSet.error} />}

            {/* 套别 + 操作：套名是个菜单（切换、删除），右边加入复习、再出一套。 */}
            <header className="space-y-2.5">
              <div className="flex items-center gap-1">
                <div className="relative min-w-0 flex-1">
                  <button
                    type="button"
                    aria-label={t("quiz.setPicker")}
                    aria-haspopup="menu"
                    aria-expanded={setMenuOpen}
                    onClick={() => setSetMenuOpen((open) => !open)}
                    className="ca-touch-44 -ml-1.5 flex max-w-full items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-[var(--surface-card-hover)]"
                  >
                    <span className="ca-name min-w-0 flex-none">{setTitle(current)}</span>
                    <span className="ca-t-2xs min-w-0 truncate text-[var(--text-faint)]">{setMeta(current)}</span>
                    <ChevronDown className="h-3.5 w-3.5 flex-none text-[var(--text-faint)]" aria-hidden="true" />
                  </button>
                  {setMenuOpen && (
                    <Menu
                      aria-label={t("quiz.setPicker")}
                      onClose={() => setSetMenuOpen(false)}
                      className="absolute left-0 top-full z-30 mt-1 w-max min-w-[220px] max-w-[300px]"
                    >
                      {[...sets].reverse().map((set) => (
                        <MenuItem
                          key={set.id}
                          role="menuitemradio"
                          aria-checked={set.id === current.id}
                          className="flex items-center gap-2"
                          onClick={() => {
                            setPickedSet({ raw, id: set.id });
                            setSetMenuOpen(false);
                          }}
                        >
                          <Check
                            className={`h-3.5 w-3.5 flex-none ${set.id === current.id ? "text-[var(--accent-text)]" : "invisible"}`}
                            aria-hidden="true"
                          />
                          <span className="min-w-0 flex-1 truncate">{setTitle(set)}</span>
                          <span className="ca-t-2xs flex-none text-[var(--text-faint)]">{setMeta(set)}</span>
                        </MenuItem>
                      ))}
                      <MenuSeparator />
                      <MenuItem
                        className="flex items-center gap-2"
                        onClick={() => {
                          setSetMenuOpen(false);
                          setImportKind("quiz");
                        }}
                      >
                        <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                        {t("quiz.importQuiz")}
                      </MenuItem>
                      <MenuItem
                        className="flex items-center gap-2"
                        onClick={() => {
                          setSetMenuOpen(false);
                          setImportKind("cards");
                        }}
                      >
                        <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                        {t("quiz.importCards")}
                      </MenuItem>
                      <MenuSeparator />
                      <MenuItem
                        tone="danger"
                        className="flex items-center gap-2"
                        disabled={removeSet.isPending}
                        onClick={() => {
                          setSetMenuOpen(false);
                          void confirmRemove(current);
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        {t("quiz.deleteSet")}
                      </MenuItem>
                    </Menu>
                  )}
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={addToReview.isSuccess ? t("quiz.addedToReview") : t("quiz.addToReview")}
                  title={addToReview.isSuccess ? t("quiz.addedToReview") : t("quiz.addToReview")}
                  onClick={() => addToReview.mutate()}
                  disabled={addToReview.isPending}
                  className="ca-touch-44 h-8 w-8 flex-none px-0"
                >
                  {addToReview.isSuccess ? (
                    <Check className="h-4 w-4 text-[var(--status-ok)]" />
                  ) : (
                    <Brain className="h-4 w-4" />
                  )}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setDialogOpen(true)}
                  disabled={generate.isPending}
                  className="ca-touch-44 flex-none gap-1.5 text-[var(--accent-text)] hover:text-[var(--accent-text)]"
                >
                  {generate.isPending ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ListPlus className="h-3.5 w-3.5" />
                  )}
                  {generate.isPending ? t("quiz.generating") : t("quiz.newSet")}
                </Button>
              </div>
              <div className="flex items-center gap-3">
                <div
                  className="h-1 flex-1 overflow-hidden rounded-full bg-[var(--surface-card-active)]"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={total}
                  aria-valuenow={answeredCount}
                  aria-label={t("quiz.answeredCount", { count: answeredCount, total })}
                >
                  <div
                    className="ca-fill-ink h-full rounded-full"
                    style={{ width: `${(answeredCount / total) * 100}%` }}
                  />
                </div>
                <span className="ca-t-2xs flex-none tabular-nums text-[var(--text-faint)]">
                  {t("quiz.answeredCount", { count: answeredCount, total })}
                </span>
              </div>
            </header>

            {allAnswered && (
              <section
                aria-label={t("quiz.summaryTitle")}
                className="flex items-center gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-3"
              >
                <ProgressRing value={correctCount / total} size={44}>
                  <span className="ca-t-2xs font-semibold tabular-nums text-[var(--text-strong)]">
                    {correctCount}/{total}
                  </span>
                </ProgressRing>
                <div className="min-w-0 flex-1">
                  <p className="ca-name">{t("quiz.summaryTitle")}</p>
                  <p className="ca-t-xs text-[var(--text-muted)]">
                    {t("quiz.summaryDetail", { correct: correctCount, total })}
                    {partialCount > 0 && t("quiz.summaryPartial", { partial: partialCount })}
                  </p>
                </div>
                {correctCount < total && (
                  <Button type="button" variant="secondary" size="sm" onClick={() => resetSet(current)} className="ca-touch-44 flex-none gap-1.5">
                    <RotateCcw className="h-3.5 w-3.5" />
                    {t("quiz.retrySet")}
                  </Button>
                )}
              </section>
            )}

            {current.questions.map((q, i) => {
              const key = keyOf(current.id, i);
              return (
                <QuestionCard
                  key={`${key}:${round}`}
                  index={i}
                  videoId={videoId}
                  question={q}
                  state={answers[key] ?? {}}
                  grading={grade.isPending && grade.variables?.key === key}
                  // 判分出错（照片看不清、模型看不了图）写在这道题底下，不在面板顶上。
                  gradeError={grade.isError && grade.variables?.key === key ? grade.error : null}
                  onChange={(patch) => answer(key, q, patch)}
                  onGrade={(text, photo) => grade.mutate({ videoId, key, rawAt: raw, question: q, text, photo })}
                  onSeek={requestSeek}
                />
              );
            })}
          </>
        )}
      </div>
      {/* 不挂右下角的「生成 / 重新生成」：有题时「再出一套」就在顶上，没题时空状态里有「开始生成」——
          再浮一个只会和助手按钮叠在一起，还挡住最后一题。 */}
      <QuizSetDialog
        videoId={videoId}
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        onStart={(options) => generate.startWith(options)}
      />
      <ManualImportDialog
        videoId={videoId}
        kind={importKind ?? "quiz"}
        open={importKind !== null}
        onClose={() => setImportKind(null)}
      />
    </div>
  );
}
