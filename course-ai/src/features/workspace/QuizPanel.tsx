import { useEffect, useMemo, useState, type ReactNode } from "react";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import {
  BookmarkPlus,
  Brain,
  Check,
  ChevronDown,
  CircleDashed,
  Eye,
  RotateCcw,
  ListPlus,
  Loader2,
  Sigma,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { ipc } from "@/lib/ipc";
import { formatMs } from "@/lib/time";
import { usePlayer } from "@/stores/player";
import type { QuizGrade, QuizQuestion, QuizSetStyle } from "@/lib/types";
import type { QuizConfidence } from "@/lib/ipc";
import { PanelEmptyState } from "@/ui/empty-state";
import { ErrorNote } from "@/ui/ErrorNote";
import { Skeleton } from "@/ui/skeleton";
import { Button } from "@/ui/button";
import { MathText } from "@/ui/MathText";
import { MathField } from "@/ui/MathField";
import { looksMathematical } from "@/lib/mathAnswer";
import { useFillFormula } from "@/stores/fillFormula";
import { Menu, MenuItem, MenuSeparator } from "@/ui/menu";
import { ProgressRing } from "@/ui/ProgressRing";
import { GenerateEmptyAction } from "./PanelActions";
import { useAiGeneration } from "@/lib/useAiGeneration";
import { QUIZ_STYLES } from "@/lib/quizStyles";
import { QuizSetDialog } from "./QuizSetDialog";
import { ManualImportDialog, type ManualImportKind } from "./ManualImportDialog";

const TYPES = ["single", "multi", "judge", "fill", "correct", "short"] as const;
/** 答题前能标的三档把握。 */
const CONFIDENCES: QuizConfidence[] = ["sure", "unsure", "guess"];

function canonicalFillAnswer(value: string): string {
  return value
    .toLowerCase()
    .replace(/[！-～]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ")
    .replace(/[\s,.;:!?，。；：！？、'"’“”‘’()（）\x5B\x5D{}<>《》*=]+/g, "");
}

/** 填空题答案「F=ma / F = ma | kg」拆成每空的等价答案组。 */
function fillGroups(answer: QuizQuestion["answer"]): string[][] {
  if (typeof answer !== "string") return [];
  // 等价答案按两边带空白的「 / 」切（和后端 split_fill_alternatives 一致）：答案本身可以是 1/2、km/h。
  return answer.split("|").map((group) =>
    group
      .split(/\s\/\s/)
      .map((one) => one.trim())
      .filter(Boolean),
  );
}

function answerText(answer: QuizQuestion["answer"], t: (key: string) => string): string {
  if (Array.isArray(answer)) return answer.join("、");
  if (typeof answer === "boolean") return answer ? t("quiz.correct") : t("quiz.incorrect");
  return answer;
}

const stringList = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((one) => typeof one === "string") ? (value as string[]) : undefined;

/**
 * 把库里存的一条题目收敛成能安全渲染的形状；不合格返回 null。
 *
 * 后端现在逐题校验了，但**已经存在库里的**题库是在那之前生成的，里面可能有
 * `{}`、`stem: null`、options 写成字符串这些东西。渲染时 `options.map` 撞上字符串
 * 就是 TypeError，整个面板白屏——一道坏题不该毁掉整套题。
 */
function sanitizeQuestion(raw: unknown): QuizQuestion | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const stem = typeof item.stem === "string" ? item.stem.trim() : "";
  if (!stem) return null;

  const answer = item.answer;
  const answerOk =
    typeof answer === "string" ||
    typeof answer === "boolean" ||
    (Array.isArray(answer) && answer.every((one) => typeof one === "string"));
  if (!answerOk) return null;

  // 没有 options 是正常的（判断、改错、简答就没有）；有但不是字符串数组，说明这道题本身坏了：
  // 渲染出来是一道选不了的选择题，不如不显示。
  const hasOptions = item.options !== undefined && item.options !== null;
  const options = stringList(item.options);
  if (hasOptions && !options) return null;
  const type = TYPES.find((one) => one === item.type) ?? "single";
  // 填空题答案必须是「答案组 | 答案组」字符串，否则画不出空位。
  if (type === "fill" && (typeof answer !== "string" || !answer.trim())) return null;
  const notes = stringList(item.option_notes);

  return {
    type,
    stem,
    options,
    answer: answer as QuizQuestion["answer"],
    explanation: typeof item.explanation === "string" ? item.explanation : undefined,
    ref_ms: typeof item.ref_ms === "number" && item.ref_ms >= 0 ? item.ref_ms : undefined,
    option_notes: options && notes && notes.length === options.length ? notes : undefined,
    key_points: stringList(item.key_points),
    set_id: typeof item.set_id === "string" ? item.set_id : undefined,
    style: item.style === "imported" ? "imported" : QUIZ_STYLES.find((one) => one === item.style),
    set_at: typeof item.set_at === "number" ? item.set_at : undefined,
  };
}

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

/** 一道题的作答情况。选择题前端判，改错 / 简答交给模型判。看了答案没作答算 skip。 */
type Outcome = "correct" | "partial" | "wrong" | "skip";
type AnswerState = {
  outcome?: Outcome;
  /** 选中的选项下标（单选 / 多选）。 */
  picked?: number[];
  /** 判断题选的是「正确」还是「错误」。 */
  judged?: boolean;
  text?: string;
  /** 填空题每个空填的字。 */
  blanks?: string[];
  fillResults?: boolean[];
  grade?: QuizGrade;
  /** 作答前标的把握。 */
  confidence?: QuizConfidence;
  /** 这道题收进了错题本（答错、对一部分或者猜对）。 */
  filed?: boolean;
};

function sameSet(a: string[], b: string[]) {
  return a.length === b.length && a.every((one) => b.includes(one));
}

export function QuizPanel({ videoId }: { videoId: string }) {
  const { t, i18n } = useTranslation();
  const requestSeek = usePlayer((s) => s.requestSeek);
  const queryClient = useQueryClient();
  const { data: raw, isLoading, isError, error, refetch } = useQuery(queries.quiz(videoId));
  const [dialogOpen, setDialogOpen] = useState(false);
  const [setMenuOpen, setSetMenuOpen] = useState(false);
  const [importKind, setImportKind] = useState<ManualImportKind | null>(null);

  // 作答状态随题库版本重置：不能等 useEffect，后者会让新题先带着旧下标的答案画出一帧。
  const [answersState, setAnswersState] = useState<{
    videoId: string;
    raw: string | null | undefined;
    values: Record<string, AnswerState>;
  }>({ videoId, raw, values: {} });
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
  function resetSet(set: QuizSet) {
    setAnswersState((state) => {
      const values = { ...(state.videoId === videoId && state.raw === raw ? state.values : {}) };
      set.questions.forEach((_q, i) => delete values[keyOf(set.id, i)]);
      return { videoId, raw, values };
    });
  }

  // 每次判完记一笔：答错、对一部分、猜对的题收进错题本；标过把握的进学习面板的「把握和实际」。
  const record = useMutation({
    mutationFn: ({
      question,
      outcome,
      confidence,
    }: {
      key: string;
      rawAt: string | null | undefined;
      question: QuizQuestion;
      outcome: "correct" | "partial" | "wrong";
      confidence: QuizConfidence | null;
    }) => ipc.srs.recordQuizAnswer(videoId, question.stem, outcome, confidence),
    onSuccess: (result, { key, rawAt }) => {
      void queryClient.invalidateQueries({ queryKey: ["srs-quiz-calibration"] });
      if (!result.mistake) return;
      // 记下来的时候题库换过了（又出了一套）：下标对不上原来那道题，不往上标。
      setAnswersState((state) =>
        state.videoId !== videoId || state.raw !== rawAt
          ? state
          : { ...state, values: { ...state.values, [key]: { ...state.values[key], filed: true } } },
      );
      void queryClient.invalidateQueries({ queryKey: ["srs-mistakes"] });
      void queryClient.invalidateQueries({ queryKey: qk.srs.countDue() });
      void queryClient.invalidateQueries({ queryKey: qk.srs.cardMarks(videoId) });
      void queryClient.invalidateQueries({ queryKey: qk.srs.conceptMastery.all() });
    },
  });

  /** 作答：更新这道题的状态，第一次判出对错时记一笔（看答案不算作答）。 */
  function answer(key: string, question: QuizQuestion, patch: AnswerState) {
    const before = answers[key];
    update(key, patch);
    const outcome = patch.outcome;
    if (!outcome || outcome === "skip" || before?.outcome) return;
    record.mutate({ key, rawAt: raw, question, outcome, confidence: before?.confidence ?? null });
  }

  const grade = useMutation({
    mutationFn: ({ question, text }: { key: string; question: QuizQuestion; text: string }) =>
      ipc.ai.gradeQuizAnswer(videoId, question, text),
    onSuccess: (result, { key, question }) =>
      answer(key, question, { grade: result, outcome: result.verdict }),
  });

  const removeSet = useMutation({
    mutationFn: (setId: string) => ipc.ai.deleteQuizSet(videoId, setId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.artifact("quiz", videoId) }),
  });

  async function confirmRemove(set: QuizSet) {
    const ok = await confirmDialog(t("quiz.deleteSetConfirm", { count: set.questions.length }), {
      kind: "warning",
    });
    if (ok) removeSet.mutate(set.id);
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
      <div aria-label={t("quiz.scrollArea")} className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 pb-14">
        {!isError && generate.isError && <ErrorNote error={generate.error} onRetry={generate.start} />}
        {isLoading ? (
          <div className="space-y-3" role="status" aria-label={t("quiz.loading")}>
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-28 w-full rounded-xl" />
            ))}
          </div>
        ) : isError ? (
          <ErrorNote error={error} onRetry={() => void refetch()} />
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
            {grade.isError && <ErrorNote error={grade.error} />}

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
                    className="ca-touch-44 -ml-1.5 flex max-w-full items-baseline gap-2 rounded-md px-1.5 py-1 text-left hover:bg-[var(--surface-card-hover)]"
                  >
                    <span className="truncate text-sm font-semibold text-[var(--text-strong)]">{setTitle(current)}</span>
                    <span className="ca-t-2xs flex-none text-[var(--text-faint)]">{setMeta(current)}</span>
                    <ChevronDown className="h-3.5 w-3.5 flex-none self-center text-[var(--text-faint)]" aria-hidden="true" />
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
                    className="h-full rounded-full bg-[var(--accent)] transition-[width] duration-300 ease-out"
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
                className="flex items-center gap-3 rounded-xl border border-[var(--accent-weak-2)] bg-[var(--accent-weak)] p-3"
              >
                <ProgressRing value={correctCount / total} size={44}>
                  <span className="ca-t-2xs font-semibold tabular-nums text-[var(--text-strong)]">
                    {correctCount}/{total}
                  </span>
                </ProgressRing>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-[var(--text-strong)]">{t("quiz.summaryTitle")}</p>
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
                  key={key}
                  index={i}
                  question={q}
                  state={answers[key] ?? {}}
                  grading={grade.isPending && grade.variables?.key === key}
                  onChange={(patch) => answer(key, q, patch)}
                  onGrade={(text) => grade.mutate({ key, question: q, text })}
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
    <span className={`mt-px grid h-5 w-5 flex-none place-items-center rounded-full text-[11px] font-semibold ${look}${pop && (state === "right" || state === "wrong") ? " ca-answer-pop" : ""}`} aria-hidden="true">
      {state === "right" ? <Check className="h-3 w-3" strokeWidth={3} /> : state === "wrong" ? <X className="h-3 w-3" strokeWidth={3} /> : letter}
    </span>
  );
}

const ROW = "ca-touch-44 flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm leading-relaxed transition-colors";

function QuestionCard({
  index,
  question: q,
  state,
  grading,
  onChange,
  onGrade,
  onSeek,
}: {
  index: number;
  question: QuizQuestion;
  state: AnswerState;
  grading: boolean;
  onChange: (patch: AnswerState) => void;
  onGrade: (text: string) => void;
  onSeek: (ms: number) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<number[]>([]);
  /** 填空题提交后正在问计算引擎（一般几毫秒）。 */
  const [checking, setChecking] = useState(false);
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
    onChange({ picked: [j], outcome: q.options[j] === q.answer ? "correct" : "wrong" });
  }

  function submitMulti() {
    if (!q.options || draft.length === 0) return;
    const chosen = draft.map((j) => q.options![j]);
    const expected = Array.isArray(q.answer) ? q.answer : [String(q.answer)];
    setFresh(true);
    onChange({ picked: draft, outcome: sameSet(chosen, expected) ? "correct" : "wrong" });
  }
  async function submitFill() {
    if (groups.length === 0 || checking) return;
    const results = groups.map((alternatives, index) => {
      const answer = canonicalFillAnswer(blanks[index] ?? "");
      return Boolean(answer) && alternatives.map(canonicalFillAnswer).includes(answer);
    });
    // 字符串对不上、但两边都像数学式的空：「0.5」和「1/2」是同一个数。判断不了就照原样判。
    const unsure = results
      .map((ok, index) => (!ok && looksMathematical(blanks[index] ?? "") && groups[index].some(looksMathematical) ? index : -1))
      .filter((index) => index >= 0);
    if (unsure.length > 0) {
      setChecking(true);
      try {
        const equal = await ipc.ai.fillEquivalent(
          unsure.map((index) => blanks[index] ?? ""),
          unsure.map((index) => groups[index]),
        );
        unsure.forEach((index, k) => {
          if (equal[k]) results[index] = true;
        });
      } catch {
        // 计算引擎出错：照字符串规则判。
      } finally {
        setChecking(false);
      }
    }
    const correct = results.filter(Boolean).length;
    setFresh(true);
    onChange({
      fillResults: results,
      outcome: correct === results.length ? "correct" : correct > 0 ? "partial" : "wrong",
    });
  }


  const isAnswer = (opt: string) => (Array.isArray(q.answer) ? q.answer.includes(opt) : q.answer === opt);
  const rowLook = (picked: boolean, right: boolean) =>
    answered
      ? right
        ? "bg-[var(--status-ok-bg)] text-[var(--text-strong)]"
        : picked
          ? "bg-[var(--status-err-bg)] text-[var(--text-strong)]"
          : "text-[var(--text-muted)]"
      : picked
        ? // 选中是中性的（深一档的底 + 墨色细框），主题色只给「提交」这样的操作。
          "bg-[var(--surface-card-active)] text-[var(--text-strong)] ring-1 ring-inset ring-[var(--text-strong)]"
        : "bg-[var(--surface-card-hover)] text-[var(--text-normal)] hover:bg-[var(--surface-card-active)]";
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
    <article className="rounded-xl border border-[var(--border-faint)] bg-[var(--surface-card)] p-3.5 shadow-[var(--shadow-card)]">
      <div className="ca-t-2xs flex items-center justify-between gap-2 text-[var(--text-faint)]">
        <span>
          {t("quiz.questionNumber", { n: index + 1 })} · {t(`quiz.types.${q.type}`)}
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
      <div className="ca-prose mt-1.5 text-sm font-medium leading-relaxed text-[var(--text-strong)]">
        <MathText text={q.stem} />
      </div>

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
                  onChange({ judged: value, outcome: right ? "correct" : "wrong" });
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
              ? "border-[var(--border-subtle)] bg-[var(--surface-input)] focus:border-[var(--accent)] focus-within:border-[var(--accent)]"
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
                      if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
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

      {written && (
        <textarea
          aria-label={t(q.type === "correct" ? "quiz.placeholders.correct" : "quiz.placeholders.short")}
          className="mt-3 min-h-[72px] w-full resize-y rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm leading-relaxed text-[var(--text-strong)] outline-none transition placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] disabled:text-[var(--text-normal)]"
          placeholder={t(q.type === "correct" ? "quiz.placeholders.correct" : "quiz.placeholders.short")}
          value={state.text ?? ""}
          disabled={answered || grading}
          onChange={(event) => onChange({ text: event.target.value })}
        />
      )}

      {!answered && (
        <div className="mt-2.5 flex items-center justify-between gap-2">
          <button
            type="button"
            className="ca-touch-44 ca-t-xs inline-flex items-center gap-1 text-[var(--text-faint)] hover:text-[var(--text-strong)]"
            onClick={() => onChange({ outcome: "skip" })}
          >
            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
            {t("quiz.showAnswer")}
          </button>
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
            <Button
              type="button"
              size="sm"
              variant="primary"
              className="ca-touch-44"
              disabled={grading || (state.text ?? "").trim().length < 2}
              onClick={() => onGrade(state.text ?? "")}
            >
              {grading ? t("quiz.grading") : t("quiz.submitGrade")}
            </Button>
          )}
        </div>
      )}

      {answered && (
        <div className="mt-3 space-y-2.5 border-t border-[var(--border-faint)] pt-3">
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
          {!q.options && (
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
          {q.explanation && (
            <Labeled label={t("quiz.explanationLabel")} action={seekLink}>
              <MathText text={q.explanation} />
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
