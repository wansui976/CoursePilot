import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  GraduationCap,
  Keyboard,
  LoaderCircle,
  Mic,
  PencilLine,
  Plus,
  RotateCcw,
  Square,
} from "lucide-react";
import { feynmanTopicKey, ipc } from "@/lib/ipc";
import {
  clearFeynmanDraft,
  coverage,
  filledGaps,
  markDialogue,
  markExplanation,
  pointCount,
  readFeynmanDraft,
  readFeynmanMode,
  writeFeynmanDraft,
  writeFeynmanMode,
  type FeynmanMode,
} from "@/lib/feynman";
import { Segmented } from "@/features/settings/primitives";
import { qk } from "@/lib/queryKeys";
import { formatMs } from "@/lib/time";
import type { FeynmanAttempt, FeynmanTopic } from "@/lib/types";
import { canRecord, MAX_RECORDING_MS, useRecorder } from "@/lib/useRecorder";
import { usePlayer } from "@/stores/player";
import { Modal } from "@/ui/dialog";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { ProgressRing } from "@/ui/ProgressRing";
import { isDocumentMs } from "@/lib/documents";
import { ClassmateExam } from "./ClassmateExam";
import { MarkedText, TeachClassmate, TeachDialogue } from "./TeachClassmate";
import { useTeachSession } from "./useTeachSession";

/**
 * 费曼复述：把一个知识点用自己的话讲一遍（对着麦克风，或者打字），
 * 拿课程原文对照，看讲到了几点、漏了什么、哪里讲错了——漏和错都能一键回看原片。
 * 两种讲法：自己一口气讲，或者讲给一个 AI 扮的同学听（`TeachClassmate`），最后是同一套判分。
 */
export function FeynmanDialog({
  topic,
  title,
  /** 建复习卡要挂在一个视频上：知识点没有固定视频时用它最早出现的那个。 */
  cardVideoId,
  startWith,
  onClose,
  onOpenAt,
  onGuide,
}: {
  topic: FeynmanTopic;
  title: string;
  cardVideoId: string | null;
  /** 从「换我来讲」进来时直接是讲给同学听；不给就用上次选的，也不改记住的选择。 */
  startWith?: FeynmanMode;
  onClose: () => void;
  onOpenAt: (videoId: string, ms: number) => void;
  onGuide: (text: string) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const topicKey = feynmanTopicKey(topic);
  // 打开就暂停：接下来的录音不能把正在讲的课一起录进去。
  useEffect(() => {
    usePlayer.getState().requestPause();
  }, []);
  const [how, setHow] = useState(() => startWith ?? readFeynmanMode());
  const lesson = useTeachSession(topic);
  /** 讲到一半要关对话框：先问一句，不直接丢掉。 */
  const [leaving, setLeaving] = useState(false);
  const [mode, setMode] = useState<"speak" | "type">(() => (canRecord() ? "speak" : "type"));
  // 讲完之前关掉对话框 / 评估失败时，讲的内容要还在：按话题存一份草稿。
  const [text, setText] = useState(() => readFeynmanDraft(topicKey));
  useEffect(() => {
    writeFeynmanDraft(topicKey, text);
  }, [topicKey, text]);
  const [attempt, setAttempt] = useState<FeynmanAttempt | null>(null);
  const history = useQuery({
    queryKey: qk.feynman.attempts(topicKey),
    queryFn: () => ipc.feynman.attempts(topicKey),
  });
  /** 进入这次复述之前的最近一次：「再讲一遍」后拿来对比补上了什么。 */
  const [previous, setPrevious] = useState<FeynmanAttempt | null>(null);
  // 上次的结果必须从库里恢复：关闭对话框/切走页面回来时，不能只剩一个「开始录音」。
  // 不在第一次拿到空缓存时就「恢复完毕」——评估后紧接关闭时，新结果的 refetch
  // 可能晚一步回来；这里允许空结果之后再来数据时补上，点「再讲一遍」才明确停止恢复。
  const composingRef = useRef(false);
  useEffect(() => {
    if (composingRef.current || attempt || !history.data) return;
    const [latest, older] = history.data;
    if (!latest) return;
    // 手头有未提交草稿：继续讲这份草稿，只把最近一次拿来当对比基线。
    if (text.trim()) {
      setPrevious(latest);
      return;
    }
    setAttempt(latest);
    setPrevious(older ?? null);
  }, [attempt, history.data, text]);

  const transcribe = useMutation({
    mutationFn: (audio: string) => ipc.feynman.transcribe(audio),
    onSuccess: (recognized) => setText((current) => [current.trim(), recognized.trim()].filter(Boolean).join("\n")),
  });
  const evaluate = useMutation({
    mutationFn: (by: "solo" | "classmate") =>
      by === "classmate"
        ? ipc.feynman.evaluateLesson(topic, lesson.withDraft())
        : ipc.feynman.evaluate(topic, text),
    onSuccess: (result, by) => {
      setAttempt(result);
      if (by === "classmate") {
        lesson.reset();
        setLeaving(false);
      } else {
        clearFeynmanDraft(topicKey);
      }
      void queryClient.invalidateQueries({ queryKey: qk.feynman.attempts(topicKey) });
      void queryClient.invalidateQueries({ queryKey: qk.feynman.mastered.all() });
      // 仪表盘的汇总用的是另一个 key，不复用「mastered」的前缀。
      void queryClient.invalidateQueries({ queryKey: qk.feynman.masterySummary() });
      // 知识点的「掌握依据」也写着最近一次复述。
      void queryClient.invalidateQueries({ queryKey: qk.srs.conceptMastery.all() });
    },
  });

  // 判分已经发出去的话关掉也会记下来，不用问。
  const wouldLose = !attempt && lesson.dirty && !evaluate.isPending;
  const toClassmate = attempt ? Boolean(attempt.teach) : how === "classmate";
  const talking = !attempt && how === "classmate" && lesson.started;
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (open) return;
        if (!wouldLose) {
          onClose();
          return;
        }
        setHow("classmate");
        setLeaving(true);
      }}
      // 对话自己滚，操作行钉在底下；手机上撑满整屏。
      className={talking ? "ca-teach-dialog flex flex-col overflow-hidden" : undefined}
      title={t(toClassmate ? "feynman.teach.title" : "feynman.title", { topic: title })}
      icon={<GraduationCap className="h-4 w-4" />}
      size="lg"
    >
      {attempt ? (
        <FeynmanResultView
          attempt={attempt}
          topic={topic}
          previous={previous}
          cardVideoId={cardVideoId}
          // 答完时可能已经点了「再讲一遍」：只换还在看的那一次。
          onExam={(sat) => setAttempt((current) => (current?.id === sat.id ? sat : current))}
          onOpenAt={(videoId, ms) => {
            onOpenAt(videoId, ms);
            onClose();
          }}
          onRetry={() => {
            composingRef.current = true;
            setPrevious(attempt);
            setAttempt(null);
            setText("");
            evaluate.reset();
          }}
          onGuide={() => {
            const wrong = attempt.result.wrong.map((item) => item.quote).join("；");
            onGuide(t("feynman.guidePrompt", { topic: title, wrong }));
            onClose();
          }}
        />
      ) : history.isPending && !text.trim() ? (
        <div role="status" className="flex items-center justify-center gap-2 py-10 text-sm text-[var(--text-muted)]">
          <LoaderCircle className="h-4 w-4 animate-spin" />
          {t("common.loading")}
        </div>
      ) : (
        <>
          <div className="mt-3">
            <Segmented
              label={t("feynman.teach.mode")}
              options={[
                { key: "solo", label: t("feynman.teach.solo") },
                { key: "classmate", label: t("feynman.teach.classmate") },
              ]}
              value={how}
              onChange={(next) => {
                // 正在判分：切走会让「讲完了」又能点，判两遍。
                if (evaluate.isPending) return;
                setHow(next);
                writeFeynmanMode(next);
                setLeaving(false);
                evaluate.reset();
              }}
            />
          </div>
          {how === "classmate" ? (
            <TeachClassmate
              title={title}
              session={{
                ...lesson,
                start: () => {
                  // 讲上了就不再拿晚到的旧结果把这场盖掉。
                  composingRef.current = true;
                  lesson.start();
                },
              }}
              evaluating={evaluate.isPending}
              evaluateError={evaluate.error}
              onFinish={() => evaluate.mutate("classmate")}
              leaving={leaving}
              onStay={() => setLeaving(false)}
              onLeave={onClose}
            />
          ) : (
            <div className="mt-3 space-y-3">
              <p className="text-sm text-[var(--text-normal)]">{t("feynman.prompt", { topic: title })}</p>
              {mode === "speak" ? (
                <SpeakInput
                  transcribing={transcribe.isPending}
                  onClip={(audio) => transcribe.mutate(audio)}
                  onTypeInstead={() => setMode("type")}
                />
              ) : (
                canRecord() && (
                  <button
                    type="button"
                    onClick={() => setMode("speak")}
                    className="ca-touch-44 inline-flex items-center gap-1 text-xs text-[var(--accent-text)] hover:underline"
                  >
                    <Mic className="h-3.5 w-3.5" />
                    {t("feynman.speakInstead")}
                  </button>
                )
              )}
              {transcribe.isError && <ErrorNote error={transcribe.error} />}
              {(mode === "type" || text) && (
                <textarea
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                  rows={6}
                  autoFocus={mode === "type"}
                  placeholder={t("feynman.placeholder")}
                  aria-label={t("feynman.yourExplanation")}
                  className="ca-prose w-full resize-y rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm text-[var(--text-strong)] outline-none focus:border-[var(--focus-ring)]"
                />
              )}
              {evaluate.isError && <ErrorNote error={evaluate.error} />}
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-[var(--text-faint)]">
                  {previous ? t("feynman.lastTime", { count: previous.result.covered.length, total: previous.result.covered.length + previous.result.missed.length }) : ""}
                </span>
                <Button
                  variant="primary"
                  disabled={text.trim().length < 4 || evaluate.isPending || transcribe.isPending}
                  onClick={() => evaluate.mutate("solo")}
                  className="gap-1.5"
                >
                  {evaluate.isPending && <LoaderCircle className="h-4 w-4 animate-spin" />}
                  {evaluate.isPending ? t("feynman.checking") : t("feynman.check")}
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

function SpeakInput({
  transcribing,
  onClip,
  onTypeInstead,
}: {
  transcribing: boolean;
  onClip: (audio: string) => void;
  onTypeInstead: () => void;
}) {
  const { t } = useTranslation();
  const recorder = useRecorder();
  const recording = recorder.state.status === "recording";
  const elapsed = recorder.state.status === "recording" ? recorder.state.elapsedMs : 0;
  const { autoClip, takeAutoClip } = recorder;
  useEffect(() => {
    if (!autoClip) return;
    const clip = takeAutoClip();
    if (clip) onClip(clip);
  }, [autoClip, onClip, takeAutoClip]);

  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-[var(--border-subtle)] px-4 py-5">
      <div aria-hidden="true" className="flex h-8 items-center gap-[3px]">
        {recorder.levels.map((level, index) => (
          <span
            key={index}
            className="w-1 rounded-full bg-[var(--accent)] transition-[height] duration-75"
            style={{ height: `${Math.max(3, level * 32)}px`, opacity: recording ? 1 : 0.25 }}
          />
        ))}
      </div>
      <button
        type="button"
        aria-pressed={recording}
        disabled={transcribing}
        onClick={async () => {
          if (recording) {
            const clip = await recorder.stop();
            if (clip) onClip(clip);
          } else {
            void recorder.start();
          }
        }}
        // 字色跟着底色走：黑板主题下录音中的红底是浅红，白字只有 2:1，看不清。
        className={`ca-touch-44 grid h-16 w-16 place-items-center rounded-full shadow-[var(--shadow-raise)] transition ${
          recording
            ? "bg-[var(--status-err)] text-[var(--on-status-err)]"
            : "ca-fill-brand text-[var(--on-accent)] hover:opacity-90"
        } disabled:opacity-50`}
        aria-label={recording ? t("feynman.stopRecording") : t("feynman.startRecording")}
      >
        {transcribing ? (
          <LoaderCircle className="h-6 w-6 animate-spin" />
        ) : recording ? (
          <Square className="h-5 w-5 fill-current" />
        ) : (
          <Mic className="h-6 w-6" />
        )}
      </button>
      <p className="text-xs tabular-nums text-[var(--text-muted)]" aria-live="polite">
        {transcribing
          ? t("feynman.transcribing")
          : recording
            ? t("feynman.recording", { elapsed: formatMs(elapsed), max: formatMs(MAX_RECORDING_MS) })
            : t("feynman.tapToSpeak")}
      </p>
      {recorder.state.status === "error" && (
        <p role="alert" className="text-center text-xs text-[var(--status-err)]">
          {t(`feynman.micError.${recorder.state.reason}`)}
        </p>
      )}
      <button
        type="button"
        onClick={onTypeInstead}
        className="ca-touch-44 inline-flex items-center gap-1 text-xs text-[var(--text-muted)] hover:text-[var(--text-strong)]"
      >
        <Keyboard className="h-3.5 w-3.5" />
        {t("feynman.typeInstead")}
      </button>
    </div>
  );
}

function FeynmanResultView({
  attempt,
  topic,
  previous,
  cardVideoId,
  onExam,
  onOpenAt,
  onRetry,
  onGuide,
}: {
  attempt: FeynmanAttempt;
  topic: FeynmanTopic;
  previous: FeynmanAttempt | null;
  cardVideoId: string | null;
  onExam: (attempt: FeynmanAttempt) => void;
  onOpenAt: (videoId: string, ms: number) => void;
  onRetry: () => void;
  onGuide: () => void;
}) {
  const { t } = useTranslation();
  const { result } = attempt;
  const total = pointCount(result);
  const filled = previous ? filledGaps(previous.result, result) : [];
  const { teach } = attempt;
  const asked = teach?.turns.filter((turn) => turn.kind === "ask").length ?? 0;
  // 同学那边发生了什么，一行事实：追问几次、故意想错的那处纠正了没有。
  const classmate = [
    asked > 0 && t("feynman.teach.asked", { count: asked }),
    teach?.corrected != null && t(teach.corrected ? "feynman.teach.corrected" : "feynman.teach.notCorrected"),
  ].filter(Boolean);
  const [cards, setCards] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const queryClient = useQueryClient();
  // 题库里有没有能考它的题：没有就不放那个钮。
  const examReady = useQuery({
    queryKey: qk.feynman.examReady(attempt.topic_key),
    queryFn: () => ipc.feynman.examReady(topic),
    enabled: Boolean(teach) && !teach?.exam,
    // 刚去练习里出了一套题再回来：马上就有得考。
    staleTime: 0,
  });
  const exam = useMutation({
    mutationFn: () => ipc.feynman.exam(topic, attempt.id),
    onSuccess: (sat) => {
      onExam(sat);
      void queryClient.invalidateQueries({ queryKey: qk.feynman.attempts(attempt.topic_key) });
    },
  });

  const jump = (videoId: string | null, ms: number | null) =>
    videoId && ms != null ? (
      <button
        type="button"
        onClick={() => onOpenAt(videoId, isDocumentMs(ms) ? ms : Math.max(0, ms - 3000))}
        className="ca-touch-44 flex-none text-xs text-[var(--accent-text)] hover:underline"
      >
        {t("feynman.rewatch", { time: formatMs(ms) })}
      </button>
    ) : null;

  return (
    <div className="mt-3 space-y-3">
      <div className="flex items-center gap-3">
        {/* 只有「讲错了哪句」、没有要点的复述：别显示 0/0 这种像出错的数字。 */}
        {total > 0 && (
          <ProgressRing value={coverage(result)} size={52} stroke={5}>
            <span className="text-xs font-semibold tabular-nums text-[var(--text-strong)]">
              {result.covered.length}/{total}
            </span>
          </ProgressRing>
        )}
        <div className="min-w-0">
          {total > 0 && (
            <p className="text-sm font-medium text-[var(--text-strong)]">
              {t("feynman.coverage", { count: result.covered.length, total })}
            </p>
          )}
          {result.comment && <p className="ca-prose text-xs text-[var(--text-muted)]">{result.comment}</p>}
          {classmate.length > 0 && (
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">{classmate.join(" · ")}</p>
          )}
          {filled.length > 0 && (
            <p className="mt-0.5 text-xs font-medium text-[var(--status-ok)]">
              {t("feynman.filled", { count: filled.length })}
            </p>
          )}
        </div>
      </div>

      {!teach && (
        <section aria-label={t("feynman.yourExplanation")} className="ca-prose rounded-lg bg-[var(--surface-card)] px-3 py-2 text-sm leading-relaxed text-[var(--text-normal)]">
          <MarkedText pieces={markExplanation(attempt.explanation, result)} />
        </section>
      )}

      {result.wrong.length > 0 && (
        <ul className="space-y-1.5" aria-label={t("feynman.wrongTitle")}>
          {result.wrong.map((item) => (
            <li key={item.quote} className="flex items-start gap-2 rounded-lg border border-[var(--status-err)]/30 px-3 py-2 text-xs">
              <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none text-[var(--status-err)]" />
              <span className="ca-prose min-w-0 flex-1">
                <span className="text-[var(--text-muted)] line-through">{item.quote}</span>
                <span className="block text-[var(--text-normal)]">{item.correction}</span>
              </span>
              {jump(item.video_id, item.ref_ms)}
            </li>
          ))}
        </ul>
      )}
      {result.missed.length > 0 && (
        <ul className="space-y-1.5" aria-label={t("feynman.missedTitle")}>
          {result.missed.map((item) => (
            <li key={item.point} className="flex items-center gap-2 rounded-lg border border-dashed border-[var(--border-strong)] px-3 py-2 text-xs">
              <CircleDashed className="h-3.5 w-3.5 flex-none text-[var(--text-muted)]" />
              <span className="ca-prose min-w-0 flex-1 text-[var(--text-normal)]">{t("feynman.missed", { point: item.point })}</span>
              {jump(item.video_id, item.ref_ms)}
            </li>
          ))}
        </ul>
      )}
      {total > 0 && result.missed.length === 0 && result.wrong.length === 0 && (
        <p className="flex items-center gap-1.5 text-sm text-[var(--status-ok)]">
          <CircleCheck className="h-4 w-4" />
          {t("feynman.allClear")}
        </p>
      )}
      {/* 整场对话比一段讲解长得多：放在漏的、错的后面，不把它们挤到底下去。 */}
      {teach && (
        <section className="rounded-lg bg-[var(--surface-card)] px-3 py-2.5">
          <TeachDialogue turns={teach.turns} marked={markDialogue(teach.turns, attempt.explanation, result)} />
        </section>
      )}
      {(teach?.exam || exam.isPending) && <ClassmateExam answers={teach?.exam ?? null} jump={jump} />}
      {exam.isError && <ErrorNote error={exam.error} onRetry={() => exam.mutate()} />}

      <div className="flex flex-wrap gap-2 border-t border-[var(--border-faint)] pt-3 max-sm:gap-1.5 max-sm:[&>button]:px-2">
        <Button variant="secondary" className="gap-1.5" onClick={onRetry}>
          <RotateCcw className="h-4 w-4" />
          {t("feynman.retry")}
        </Button>
        {!teach?.exam && !exam.isPending && !exam.isError && Boolean(examReady.data) && (
          <Button
            variant="secondary"
            className="gap-1.5"
            title={t("feynman.teach.exam.goHint")}
            onClick={() => exam.mutate()}
          >
            <PencilLine className="h-4 w-4" />
            {t("feynman.teach.exam.go", { count: examReady.data })}
          </Button>
        )}
        {result.missed.length > 0 && cardVideoId && (
          <Button
            variant="secondary"
            className="gap-1.5"
            disabled={cards === "saving" || cards === "saved"}
            onClick={async () => {
              setCards("saving");
              try {
                for (const item of result.missed) {
                  await ipc.srs.addCard(
                    item.video_id ?? cardVideoId,
                    "feynman",
                    t("feynman.cardFront", { point: item.point }),
                    item.point,
                    item.ref_ms,
                  );
                }
                setCards("saved");
              } catch {
                setCards("failed");
              }
            }}
          >
            <Plus className="h-4 w-4" />
            {cards === "saved"
              ? t("feynman.cardsSaved", { count: result.missed.length })
              : cards === "failed"
                ? t("feynman.cardsFailed")
                : t("feynman.makeCards", { count: result.missed.length })}
          </Button>
        )}
        {result.wrong.length > 0 && (
          <Button variant="secondary" className="gap-1.5" onClick={onGuide}>
            <GraduationCap className="h-4 w-4" />
            {t("feynman.guideMe")}
          </Button>
        )}
      </div>
    </div>
  );
}
