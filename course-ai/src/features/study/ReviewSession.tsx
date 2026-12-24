import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { qk } from "@/lib/queryKeys";
import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, CheckCircle2, LineChart, RotateCcw, X, XCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/ui/button";
import { ipc, type DueCard, type MistakeCard } from "@/lib/ipc";
import { formatStudyInterval } from "@/lib/time";
import { ReviewOrigin } from "./ReviewOrigin";
import { cn } from "@/lib/utils";
import { useClauseBreak } from "@/lib/clauseBreak";
import { prefersReducedMotion } from "@/lib/viewTransition";
import { haptic, playSound } from "@/lib/feedback";
import { sanitizeQuestion } from "@/lib/quizGrade";
import { MathText } from "@/ui/MathText";
import { renderInlineMarkdown } from "@/lib/renderMarkdown";
import { MemoryCurve } from "./MemoryCurve";
import { MistakeVariantBlock, type ReadyVariant } from "./MistakeVariantBlock";
import { SourceClip } from "./SourceClip";
import { useSwipeCard } from "./useSwipeCard";
import { CardBox } from "./CardBox";
import { cardBoxSlot } from "@/lib/cardBox";
import { useLookPrefs } from "@/stores/lookPrefs";
import { humanizeError } from "@/lib/errors";

/** 评完分甩出去的时长（与 design.css 的 ca-toss 一致）。 */
const TOSS_MS = 320;
/** 甩出去之前先批改：盖章 / 红笔圈出来，停这么久让人看清（与 design.css 的 ca-stamp-thump、ca-red-circle 一致）。 */
const MARK_MS = 380;

const GRADES: { rating: number; labelKey: string; key: string }[] = [
  { rating: 1, labelKey: "review.again", key: "1" },
  { rating: 2, labelKey: "review.hard", key: "2" },
  { rating: 3, labelKey: "review.good", key: "3" },
  { rating: 4, labelKey: "review.easy", key: "4" },
];
const SESSION_LIMIT = 50;
let reviewSessionSequence = 0;

type ChoiceData = {
  options: string[];
  correctOptions: string[];
  multiple: boolean;
};

function getChoiceData(card: DueCard | undefined): ChoiceData | null {
  const options = card?.options;
  const correctOptions = card?.correct_options;
  if (
    !options ||
    options.length < 2 ||
    !correctOptions ||
    correctOptions.length === 0 ||
    correctOptions.some((correct) => !options.includes(correct))
  ) {
    return null;
  }
  return {
    options,
    correctOptions,
    multiple: card.question_type === "multi",
  };
}

function sameAnswers(selected: string[], correct: string[]) {
  return (
    selected.length === correct.length &&
    selected.every((answer) => correct.includes(answer))
  );
}

function isInteractiveTarget(target: EventTarget | null) {
  return (
    target instanceof Element &&
    Boolean(target.closest("button, input, select, textarea, a, [contenteditable='true']"))
  );
}

/** 错题本里的卡没有排期预览（可能还没到期），按钮上就不显示间隔。 */
function mistakeToDueCard(card: MistakeCard): DueCard {
  return {
    id: card.card_id,
    video_id: card.video_id,
    course_id: card.course_id,
    front: card.front,
    back: card.back,
    source_ms: card.source_ms,
    // 选择 / 判断题照到期卡那样点选作答。
    question_type: card.question_type,
    options: card.options,
    correct_options: card.correct_options,
    preview_ms: [],
  };
}

/** 居中的题面和短答案：折两行时在标点后面断。 */
function CenteredText({ text, className, children }: { text: string; className: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useClauseBreak(ref, text);
  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
}

/** 全屏、纯键盘的复习会话：空格翻面，1–4 打分，答错可回看出处。
 * 默认复习今日全部到期卡；给 `concept` 则只复习该课程该概念下的到期卡。 */
export function ReviewSession({
  onClose,
  onJump,
  concept,
  mistakes,
}: {
  onClose: () => void;
  onJump: (card: DueCard) => void;
  concept?: { courseId: string; conceptId: string; name: string };
  /** 只复习错题本里的卡（可以提前复习）。null 表示全部课程。 */
  mistakes?: { courseId: string | null };
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  // 每次打开都是一副新的到期牌组。会话内锁定列表避免卡片位移，重新打开时
  // 则必须重新查库，不能复用上一轮已经评分过的卡。
  const [sessionId] = useState(() => ++reviewSessionSequence);
  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: concept
      ? qk.srs.conceptSession(concept.courseId, concept.conceptId, sessionId)
      : mistakes
        ? // 不挂在错题本的键下面：评一次分错题本就整组失效，会话里的牌跟着重取、重排，会跳过几张。
          qk.srs.mistakeSession(mistakes.courseId, sessionId)
        : qk.srs.session(sessionId),
    queryFn: (): Promise<DueCard[]> =>
      concept
        ? ipc.srs.dueByConcept(concept.courseId, concept.conceptId)
        : mistakes
          ? ipc.srs.mistakes(mistakes.courseId).then((list) => list.map(mistakeToDueCard))
          : ipc.srs.due(SESSION_LIMIT),
    // 会话期间锁定这批卡，复习不即时刷新列表（避免卡片在脚下位移）。
    staleTime: Infinity,
    // 关闭后立刻丢弃这副牌；下一次打开必须按最新排期重新取数。
    gcTime: 0,
    refetchOnWindowFocus: false,
  });

  const [index, setIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);
  /** 评完分的这张正被甩向右边（做完的那摞），动画结束才换下一张。 */
  const [tossing, setTossing] = useState(false);
  const [showCurve, setShowCurve] = useState(false);
  // 卡片盒样式：评完分卡片飞进对应的格子（flight 是相对卡片自身的位移），落下的那格亮一下。
  const boxStyle = useLookPrefs((s) => s.reviewStyle) === "box";
  const { data: boxCounts } = useQuery({
    queryKey: qk.srs.cardBox(),
    queryFn: () => ipc.srs.cardBox(),
    enabled: boxStyle,
  });
  const boxRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const [flight, setFlight] = useState<{ x: number; y: number } | null>(null);
  const [landed, setLanded] = useState<number | null>(null);
  /** 刚评的分：「重来」用红笔圈住答案，其余盖一个对应的章。 */
  const [verdict, setVerdict] = useState<number | null>(null);
  /** 评完分要先做变式题：记下刚评的分，做完（或「下次再做」）再按它甩走。 */
  const [variantRating, setVariantRating] = useState<number | null>(null);
  // 手机上：翻面后左滑「重来」、右滑「良好」（困难 / 容易仍用按钮）。
  const swipe = useSwipeCard({
    enabled: revealed && !tossing && variantRating == null,
    onSwipe: (direction) => void grade(direction === "left" ? 1 : 3),
  });
  const [selectedOptions, setSelectedOptions] = useState<string[]>([]);
  const exitButtonRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(
    typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const selectedOptionsRef = useRef<string[]>([]);
  const gradingRef = useRef(false);
  const cards = data ?? [];
  const card: DueCard | undefined = cards[index];
  const choiceData = getChoiceData(card);
  const done = !isLoading && !isError && index >= cards.length;

  // 错题变式：连对了两次的错题一出现就备下一道（别的卡后端查一下就回 null），
  // 等用户评完分多半已经好了。出不了就照旧，连对三次离开错题本。
  const variantQuery = useQuery({
    queryKey: qk.srs.variant(card?.id ?? "", sessionId, index),
    queryFn: async () => (await ipc.srs.prepareVariant(card!.id)) ?? null,
    enabled: Boolean(card),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
  const variant = useMemo<ReadyVariant | null>(() => {
    const question = sanitizeQuestion(variantQuery.data?.question);
    return variantQuery.data && question
      ? { id: variantQuery.data.id, changed: variantQuery.data.changed, question }
      : null;
  }, [variantQuery.data]);
  const variantComing = variant != null || variantQuery.isFetching;
  const variantComingRef = useRef(variantComing);
  variantComingRef.current = variantComing;

  const review = useMutation({
    mutationFn: ({ cardId, rating }: { cardId: string; rating: number }) =>
      mistakes ? ipc.srs.reviewMistake(cardId, rating) : ipc.srs.review(cardId, rating),
  });

  async function grade(rating: number) {
    if (!card || gradingRef.current) return;
    gradingRef.current = true;
    let waiting = false;
    try {
      await review.mutateAsync({ cardId: card.id, rating });
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: qk.srs.countDue() }),
        queryClient.invalidateQueries({ queryKey: qk.srs.nextDue() }),
        queryClient.invalidateQueries({ queryKey: qk.srs.dueByCourse() }),
        queryClient.invalidateQueries({ queryKey: qk.srs.conceptDue.all() }),
        queryClient.invalidateQueries({ queryKey: qk.weakConcepts() }),
        queryClient.invalidateQueries({ queryKey: qk.srs.mistakesAll() }),
        queryClient.invalidateQueries({ queryKey: qk.srs.cardBox() }),
        queryClient.invalidateQueries({ queryKey: qk.srs.conceptMastery.all() }),
      ]);
      // 不论评几分都往右甩：放到「做完的那摞」上。等级只看按钮，不看方向。
      haptic(rating === 1 ? "warning" : "tick");
      if (!prefersReducedMotion()) {
        setVerdict(rating);
        await new Promise((resolve) => window.setTimeout(resolve, MARK_MS));
      }
      if (rating >= 3 && variantComingRef.current) {
        waiting = true;
        setVerdict(null);
        setVariantRating(rating);
        return;
      }
      await leave(card, rating);
    } catch {
      // useMutation keeps the error for the inline retry state below.
    } finally {
      // 变式做完之前不接新的评分，由 finishVariant 放开。
      if (!waiting) gradingRef.current = false;
    }
  }

  /** 这张做完了：往右甩走（卡片盒样式下飞进对应的格子），换下一张。 */
  async function leave(current: DueCard, rating: number) {
    const interval = current.preview_ms?.[rating - 1];
    const slot = boxStyle && interval != null ? cardBoxSlot(interval) : null;
    const target = slot != null ? fileTarget(slot) : null;
    if (!prefersReducedMotion()) {
      playSound("flip");
      if (target) setFlight(target);
      else setTossing(true);
      await new Promise((resolve) => window.setTimeout(resolve, TOSS_MS));
    }
    if (slot != null) {
      setLanded(slot);
      window.setTimeout(() => setLanded((current) => (current === slot ? null : current)), 700);
    }
    setFlight(null);
    setVerdict(null);
    setTossing(false);
    setRevealed(false);
    setVariantRating(null);
    selectedOptionsRef.current = [];
    setSelectedOptions([]);
    setIndex((i) => i + 1);
  }

  const leavingRef = useRef(false);
  /** 变式做完、「下次再做」或没出成：接着把原来这张甩走。 */
  async function finishVariant() {
    if (!card || variantRating == null || leavingRef.current) return;
    leavingRef.current = true;
    try {
      await leave(card, variantRating);
    } finally {
      leavingRef.current = false;
      gradingRef.current = false;
    }
  }
  // 等着的时候才知道出不了：不留人，照老规矩离开。
  useEffect(() => {
    if (variantRating != null && !variantComing) void finishVariant();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [variantRating, variantComing]);

  /** 卡片中心到卡片盒某一格的位移（px），盒子不在屏上就不飞。 */
  function fileTarget(slot: number): { x: number; y: number } | null {
    const well = boxRef.current?.querySelector(`[data-slot="${slot}"] .ca-cardbox-well`);
    const cardEl = cardRef.current;
    if (!well || !cardEl) return null;
    const to = well.getBoundingClientRect();
    const from = cardEl.getBoundingClientRect();
    return {
      x: to.left + to.width / 2 - (from.left + from.width / 2),
      y: to.top + to.height / 2 - (from.top + from.height / 2),
    };
  }

  function selectOption(option: string) {
    if (!choiceData || revealed) return;
    setSelectedOptions((selected) => {
      const next = choiceData.multiple
        ? selected.includes(option)
          ? selected.filter((item) => item !== option)
          : [...selected, option]
        : [option];
      selectedOptionsRef.current = next;
      return next;
    });
  }

  function revealAnswer() {
    if (choiceData && selectedOptionsRef.current.length === 0) return;
    playSound("flip");
    haptic("soft");
    setRevealed(true);
  }

  useEffect(() => {
    selectedOptionsRef.current = [];
    setSelectedOptions([]);
    setRevealed(false);
    setShowCurve(false);
  }, [card?.id]);

  // 会话结束刷新待复习计数（仪表盘据此更新）。
  useEffect(() => {
    if (done) queryClient.invalidateQueries({ queryKey: qk.srs.countDue() });
    // 一副牌复习完：轻轻盖个章。
    if (done && cards.length > 0) {
      playSound("stamp");
      haptic("success");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done, queryClient]);

  // 键盘：有选项时 A–Z 选答案，空格/回车翻面；翻面后 1–4 打分。
  // Esc 和焦点约束交给 Dialog，避免全局监听与模态关闭重复触发。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!card) return;
      // ⌘C / Ctrl+C 是复制，不是选 C。
      const plainKey = !e.metaKey && !e.ctrlKey && !e.altKey;
      if (!revealed && choiceData && plainKey && e.key.length === 1) {
        const optionIndex = e.key.toLowerCase().charCodeAt(0) - 97;
        if (optionIndex >= 0 && optionIndex < choiceData.options.length) {
          e.preventDefault();
          selectOption(choiceData.options[optionIndex]);
          return;
        }
      }
      if (!revealed && (e.key === " " || e.key === "Enter")) {
        if (isInteractiveTarget(e.target)) return;
        e.preventDefault();
        revealAnswer();
        return;
      }
      if (revealed) {
        const g = GRADES.find((x) => x.key === e.key);
        if (g) grade(g.rating);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card, revealed]);

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !review.isPending) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 ca-page" />
        <Dialog.Content
          aria-modal="true"
          aria-describedby={undefined}
          // 焦点放在整屏容器上，不放在「退出」按钮上：界面提示「空格显示答案」，
          // 而空格落在已聚焦的按钮上会直接按下它——一进来按空格就退出了复习。
          ref={contentRef}
          tabIndex={-1}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            contentRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            restoreFocusRef.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (review.isPending) event.preventDefault();
          }}
          aria-busy={review.isPending}
          // 整屏覆盖：退出按钮和翻卡按钮都得让开状态栏、刘海和底部指示条。
          style={{ padding: "var(--safe-top) var(--safe-right) var(--safe-bottom) var(--safe-left)" }}
          className="fixed inset-0 z-50 flex flex-col ca-page outline-none"
        >
      {/* 会话完成度：顶边一根墨线，与全应用的进度条同一种写法。 */}
      {cards.length > 0 && !done && (
        <div role="progressbar" aria-label={t("review.title")} aria-valuemin={0} aria-valuemax={cards.length} aria-valuenow={index} className="h-0.5 w-full flex-none bg-[var(--surface-card-active)]">
          <div
            className="ca-fill-ink h-full"
            style={{ width: `${Math.min(100, Math.round((index / cards.length) * 100))}%` }}
          />
        </div>
      )}
      <Dialog.Title className="sr-only">
        {concept ? `${t("review.title")}: ${concept.name}` : t("review.title")}
      </Dialog.Title>
      <header className="ca-full-head">
        <span className="flex min-w-0 items-baseline gap-3">
          <span className="ca-full-title">
            {concept ? concept.name : t("review.title")}
          </span>
          {cards.length > 0 && !done && (
            <span className="flex-none text-[length:var(--fs-sm)] tabular-nums text-[var(--text-muted)]">
              {index + 1} / {cards.length}
            </span>
          )}
        </span>
        <button
          ref={exitButtonRef}
          type="button"
          aria-label={t("review.exit")}
          onClick={onClose}
          disabled={review.isPending}
          className="ca-icon-btn ca-touch-44"
        >
          <X className="h-5 w-5" />
        </button>
      </header>

      <div className="ca-review-stage min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="ca-review-center mx-auto flex min-h-full w-full max-w-[640px] flex-col">
          <div className="w-full">
          {isLoading ? (
            <p className="text-center text-sm text-[var(--text-faint)]">{t("review.loading")}</p>
          ) : isError ? (
            <div className="text-center">
              <p role="alert" className="text-sm text-[var(--status-err)]">
                {t("review.loadError", { error: humanizeError(error) })}
              </p>
              <button
                type="button"
                disabled={isFetching}
                onClick={() => void refetch()}
                className="ca-touch-44 mt-4 rounded-lg border border-[var(--border-subtle)] px-4 py-2 text-sm text-[var(--text-normal)] hover:bg-[var(--surface-card-hover)] disabled:opacity-50"
              >
                {isFetching ? t("review.retrying") : t("review.retry")}
              </button>
            </div>
          ) : done ? (
            <div className="text-center">
              <div className="font-[family-name:var(--font-display)] text-[length:var(--fs-subheading)] font-medium text-[var(--text-strong)]">
                {cards.length === 0
                  ? concept
                    ? t("review.noConceptCards")
                    : t("review.noDueCards")
                  : t("review.completed")}
              </div>
              <Button
                variant="primary"
                onClick={onClose}
                className="ca-touch-44 mt-4"
              >
                {t("review.done")}
              </Button>
            </div>
          ) : card ? (
            <div className="ca-review-pile">
              {/* 卡下垫着的几张纸：剩得越少垫得越薄。 */}
              {Array.from({ length: Math.min(2, cards.length - index - 1) }, (_, depth) => (
                <span
                  key={depth}
                  aria-hidden="true"
                  className="ca-review-under"
                  style={{ "--d": depth + 1 } as React.CSSProperties}
                />
              ))}
            <div
              key={card.id}
              ref={cardRef}
              // 一张纸卡：翻面时绕竖轴转一下，评完分甩向右边（卡片盒样式下飞进对应的格子）。
              className="ca-review-card ca-card-enter"
              data-revealed={revealed ? "" : undefined}
              data-tossing={tossing ? "" : undefined}
              data-filing={flight ? "" : undefined}
              data-dragging={swipe.dx !== 0 ? "" : undefined}
              data-ring={mistakes ? "" : undefined}
              style={
                flight
                  ? ({ "--fly-x": `${flight.x}px`, "--fly-y": `${flight.y}px` } as React.CSSProperties)
                  : swipe.dx !== 0
                    ? { transform: `translateX(${swipe.dx}px) rotate(${swipe.dx / 18}deg)` }
                    : undefined
              }
              {...swipe.handlers}
            >
              {/* 错题模式：卡片左上角打孔、穿着活页环，和错题本那串卡一样。 */}
              {mistakes && (
                <>
                  <span className="ca-ring-hole" aria-hidden="true" />
                  <span className="ca-ring" aria-hidden="true" />
                </>
              )}
              {revealed && (
                <>
                  <span className="ca-stamp left" style={{ opacity: swipe.leftStamp }} aria-hidden="true">
                    {t("review.again")}
                  </span>
                  <span className="ca-stamp right" style={{ opacity: swipe.rightStamp }} aria-hidden="true">
                    {t("review.good")}
                  </span>
                </>
              )}
              <ReviewOrigin card={card} />
              <CenteredText text={card.front} className="ca-reading ca-review-question">
                {renderInlineMarkdown(card.front)}
              </CenteredText>

              {variantRating != null && (
                <MistakeVariantBlock
                  key={index}
                  variant={variant}
                  videoId={card.video_id}
                  onJump={(ms) => onJump({ ...card, source_ms: ms })}
                  onDone={() => void finishVariant()}
                />
              )}

              {choiceData && variantRating == null && (
                <div
                  className="mt-5 space-y-2"
                  role="group"
                  aria-label={choiceData.multiple ? t("review.choiceOptions") : t("review.singleOptions")}
                >
                  <div className="text-xs font-medium text-[var(--text-muted)]">
                    {choiceData.multiple ? t("review.multipleChoice") : t("review.singleChoice")}
                  </div>
                  {choiceData.options.map((option, optionIndex) => {
                    const selected = selectedOptions.includes(option);
                    const correct =
                      revealed && choiceData.correctOptions.includes(option);
                    const selectedWrong = revealed && selected && !correct;
                    const optionKey = String.fromCharCode(65 + optionIndex);
                    return (
                      <button
                        key={`${optionKey}-${option}`}
                        type="button"
                        aria-pressed={selected}
                        aria-label={t("review.optionLabel", { key: optionKey, option })}
                        onClick={() => selectOption(option)}
                        className={cn(
                          "ca-touch-44 flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left text-sm transition",
                          !revealed && selected
                            ? // 选中还没判：中性选中底 + 墨色细框（和模拟考的选项同一写法，不用主题色）。
                              "border-[var(--text-strong)] bg-[var(--surface-card-active)] text-[var(--text-strong)]"
                            : "border-[var(--border-subtle)] bg-[var(--surface-panel)] text-[var(--text-normal)]",
                          !revealed &&
                            "hover:border-[var(--border-strong)] hover:bg-[var(--surface-card-hover)]",
                          correct &&
                            "border-[var(--status-ok)] bg-[var(--status-ok-bg)] text-[var(--text-strong)]",
                          selectedWrong &&
                            "border-[var(--status-err)] bg-[var(--status-err-bg)] text-[var(--text-strong)]",
                        )}
                      >
                        <span
                          className={cn(
                            "grid h-7 w-7 flex-none place-items-center rounded-md border text-xs font-semibold",
                            selected && !revealed
                              ? "border-[var(--text-strong)] bg-[var(--text-strong)] !text-[var(--surface-card)]"
                              : "border-[var(--border-strong)] text-[var(--text-muted)]",
                            correct &&
                              "border-[var(--status-ok)] bg-[var(--status-ok)] !text-[var(--on-status-ok)]",
                            selectedWrong &&
                              "border-[var(--status-err)] bg-[var(--status-err)] !text-[var(--on-status-err)]",
                          )}
                        >
                          {revealed && (correct || selectedWrong) ? (
                            correct ? (
                              <Check className="h-4 w-4" aria-hidden="true" />
                            ) : (
                              <X className="h-4 w-4" aria-hidden="true" />
                            )
                          ) : (
                            optionKey
                          )}
                        </span>
                        <span className="min-w-0 flex-1 break-words">
                          <MathText text={option} />
                        </span>
                        {revealed && correct && (
                          <span className="flex-none text-xs font-medium text-[var(--status-ok)]">
                            {t("review.correctAnswer")}
                          </span>
                        )}
                        {selectedWrong && (
                          <span className="flex-none text-xs font-medium text-[var(--status-err)]">
                            {t("review.yourAnswer")}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              {variantRating != null ? null : revealed ? (
                <div className="ca-reveal-enter">
                  {choiceData && (
                    <div
                      role="status"
                      className={cn(
                        "mt-4 flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-medium",
                        sameAnswers(selectedOptions, choiceData.correctOptions)
                          ? "bg-[var(--status-ok-bg)] text-[var(--status-ok)]"
                          : "bg-[var(--status-err-bg)] text-[var(--status-err)]",
                      )}
                    >
                      {sameAnswers(selectedOptions, choiceData.correctOptions) ? (
                        <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <XCircle className="h-4 w-4" aria-hidden="true" />
                      )}
                      {sameAnswers(selectedOptions, choiceData.correctOptions)
                        ? t("review.answerCorrect")
                        : t("review.answerIncorrect")}
                    </div>
                  )}
                  <div className="relative mt-4 border-t border-[var(--border-subtle)] pt-4 text-center">
                    {/* 评了「困难 / 良好 / 容易」：在分隔线右端盖一个章，不压题目和答案。 */}
                    {verdict != null && verdict > 1 && (
                      <span className="ca-grade-stamp" data-grade={verdict} aria-hidden="true">
                        {t(GRADES[verdict - 1].labelKey)}
                      </span>
                    )}
                    <CenteredText
                      text={card.back}
                      className="ca-reading whitespace-pre-wrap text-balance text-[length:calc(1rem*var(--reading-scale,1))] text-[var(--text-normal)]"
                    >
                      <span className="relative inline-block max-w-full">
                      {renderInlineMarkdown(card.back)}
                      {/* 评了「重来」：红笔把答案圈起来，像老师批改时圈出要记的地方。 */}
                      {verdict === 1 && (
                        <svg className="ca-red-circle" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">
                          <path
                            d="M8 22 C 6 8, 40 2, 62 4 C 88 6, 98 14, 95 24 C 92 35, 55 39, 30 37 C 10 35, 2 28, 12 14"
                            pathLength={100}
                          />
                        </svg>
                      )}
                      </span>
                    </CenteredText>
                    {card.source_ms != null && card.video_id && (
                      <SourceClip key={card.id} videoId={card.video_id} sourceMs={card.source_ms} />
                    )}
                    {card.source_ms != null && card.video_id && (
                      <button
                        onClick={() => onJump(card)}
                        disabled={review.isPending}
                        className="ca-touch-44 mt-3 inline-flex items-center gap-1 text-xs text-[var(--accent-text)] hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        {t("review.reviewSource")}
                      </button>
                    )}
                    <button
                      type="button"
                      aria-expanded={showCurve}
                      onClick={() => setShowCurve((open) => !open)}
                      className="ca-touch-44 ml-3 mt-3 inline-flex items-center gap-1 text-xs text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:underline"
                    >
                      <LineChart className="h-3.5 w-3.5" />
                      {t("memoryCurve.toggle")}
                    </button>
                    {showCurve && <MemoryCurve cardId={card.id} />}
                  </div>
                  <div className="ca-grade-row mt-5 grid grid-cols-4 gap-2">
                    {GRADES.map((g) => {
                      // 该档按下去会推到多久之后。后端与真正落库的排期同源，这里只负责显示；
                      // 缺失（老后端）时整行不出现，不猜一个数字糊上去。
                      const interval = card.preview_ms?.[g.rating - 1];
                      return (
                        <button
                          key={g.rating}
                          type="button"
                          onClick={() => grade(g.rating)}
                          disabled={review.isPending}
                          aria-label={
                            interval == null
                              ? t(g.labelKey)
                              : t("review.nextReviewIn", { label: t(g.labelKey), interval: formatStudyInterval(interval) })
                          }
                          data-grade={g.rating}
                          className="ca-grade ca-touch-44"
                        >
                          <span className="ca-grade-label">{t(g.labelKey)}</span>
                          {interval != null && (
                            <span className="ca-grade-interval">{formatStudyInterval(interval)}</span>
                          )}
                          <kbd className="ca-grade-key">{g.key}</kbd>
                        </button>
                      );
                    })}
                  </div>
                  {review.isError && (
                    <p
                      role="alert"
                      className="mt-3 rounded-lg bg-[var(--status-err-bg)] px-3 py-2 text-center text-xs text-[var(--status-err)]"
                    >
                      {t("review.ratingError", { error: humanizeError(review.error) })}
                    </p>
                  )}
                </div>
              ) : (
                // 次要按钮、按文字宽：不再是一条横贯整张卡的蓝色长条（空格键同样能翻面）。
                <Button
                  variant={choiceData ? "primary" : "outline"}
                  onClick={revealAnswer}
                  disabled={Boolean(choiceData && selectedOptions.length === 0)}
                  className="ca-review-show ca-touch-44"
                >
                  {/* 包成一段：按钮是 flex，提示若单独成项会被 gap 拉开，和全角括号叠出一大块空白。 */}
                  <span>
                    {choiceData ? t("review.submitAnswer") : t("review.showAnswer")}
                    <span className="ca-kbd-hint">{t("review.spaceHint")}</span>
                  </span>
                </Button>
              )}
            </div>
            </div>
          ) : null}
          </div>
        </div>
      </div>
      {boxStyle && boxCounts && (
        <div className="ca-cardbox-dock">
          <CardBox ref={boxRef} counts={boxCounts} landed={landed} />
        </div>
      )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
