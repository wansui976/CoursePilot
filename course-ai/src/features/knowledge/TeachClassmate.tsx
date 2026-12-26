import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useMutation } from "@tanstack/react-query";
import { ArrowUp, Mic, Square, Volume2, VolumeX } from "lucide-react";
import { WritingPencil } from "@/features/assistant/WritingPencil";
import { ipc } from "@/lib/ipc";
import { readTeachVoice, writeTeachVoice, type MarkedPiece } from "@/lib/feynman";
import { isImeComposing } from "@/lib/ime";
import { speechLang, useSpeech, useVoices } from "@/lib/speech";
import { formatMs } from "@/lib/time";
import type { TeachTurn } from "@/lib/types";
import { canRecord, MAX_RECORDING_MS, useRecorder } from "@/lib/useRecorder";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { IconButton } from "@/ui/icon-button";
import type { TeachSession } from "./useTeachSession";

/** 输入框最多长到这么高，再长就在里面滚。 */
const MAX_INPUT_PX = 132;

/** 一列来回的话：每句前面一小列写谁说的，和复习播客的稿子同一种写法，不做气泡。 */
export function TeachDialogue({
  turns,
  marked,
  currentIndex = null,
  onReplay,
  children,
}: {
  turns: TeachTurn[];
  /** 判完分：「我」的话带上讲对、讲错的标记，同学故意想错的那句注明一下。 */
  marked?: (MarkedPiece[] | null)[];
  /** 正在念的那一句。 */
  currentIndex?: number | null;
  onReplay?: (index: number) => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <ol className="ca-podcast-lines ca-teach-lines" aria-label={t("feynman.teach.dialogue")}>
      {turns.map((turn, index) => {
        const student = turn.who === "student";
        const label = t(student ? "feynman.teach.student" : "feynman.teach.me");
        return (
          <li key={index} data-speaker={student ? "guest" : "host"}>
            {student && onReplay ? (
              <button
                type="button"
                className="ca-podcast-who"
                onClick={() => onReplay(index)}
                aria-label={t("feynman.teach.replay", { n: index + 1 })}
                title={t("feynman.teach.replay", { n: index + 1 })}
              >
                {label}
              </button>
            ) : (
              <span className="ca-podcast-who">{label}</span>
            )}
            <span className="ca-podcast-said">
              <span className={currentIndex === index ? "ca-podcast-current" : undefined}>
                {marked?.[index] ? <MarkedText pieces={marked[index]} /> : turn.text}
              </span>
              {marked && turn.kind === "misconception" && (
                <span className="ca-teach-slip">{t("feynman.teach.slip")}</span>
              )}
            </span>
          </li>
        );
      })}
      {children}
    </ol>
  );
}

/** 讲解原文：讲对的垫一层绿，讲错的画红色波浪线。 */
export function MarkedText({ pieces }: { pieces: MarkedPiece[] }) {
  return pieces.map((piece, index) =>
    piece.kind === "covered" ? (
      <mark key={index} className="rounded bg-[var(--status-ok-bg)] px-0.5 text-inherit">
        {piece.text}
      </mark>
    ) : piece.kind === "wrong" ? (
      <span
        key={index}
        title={piece.note}
        className="underline decoration-[var(--status-err)] decoration-wavy underline-offset-4"
      >
        {piece.text}
      </span>
    ) : (
      <span key={index}>{piece.text}</span>
    ),
  );
}

export function TeachClassmate({
  title,
  session,
  evaluating,
  evaluateError,
  onFinish,
  leaving,
  onStay,
  onLeave,
}: {
  title: string;
  session: TeachSession;
  evaluating: boolean;
  evaluateError: unknown;
  onFinish: () => void;
  /** 用户要关对话框，而这场还没讲完：底下换成问一句。 */
  leaving: boolean;
  onStay: () => void;
  onLeave: () => void;
}) {
  const { t } = useTranslation();
  const { turns, draft, setDraft, pending } = session;
  const speech = useSpeech();
  const { speak, stop } = speech;
  // 第一句总是同学说的；它跟着用户换语言时，按最近那句挑声音。
  const lang = speechLang([...turns].reverse().find((turn) => turn.who === "student")?.text ?? title);
  const voices = useVoices(lang);
  const canSpeak = voices.length > 0;
  /** 没选过要不要念时：用户自己出声讲过，同学才出声回，免得在安静的地方突然响起来。 */
  const [voiceChoice, setVoiceChoice] = useState(readTeachVoice);
  const [spokeAloud, setSpokeAloud] = useState(false);
  const voiceOn = canSpeak && (voiceChoice ?? spokeAloud);
  const [playing, setPlaying] = useState<number | null>(null);

  const play = useCallback(
    (index: number) => {
      setPlaying(index);
      // 和「听同学讨论」里的同学甲一样：第二个声音，音高一点、快一点。
      const voice = voices[1 % Math.max(voices.length, 1)] ?? null;
      const text = turns[index].text.replace(/[$\\]/g, "");
      speak([{ text, voice, pitch: 1.2, rate: 1.05 }], lang);
    },
    [turns, voices, lang, speak],
  );
  // 同学说完一句就念出来；切走再切回来时已经说过的不重念。
  const heard = useRef(turns.length);
  useEffect(() => {
    if (turns.length <= heard.current) return;
    heard.current = turns.length;
    if (voiceOn && turns[turns.length - 1]?.who === "student") play(turns.length - 1);
  }, [turns, voiceOn, play]);

  // 新说的一句、等着的铅笔、报错都要露出来。
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = scrollRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [turns.length, pending, session.error]);

  if (!session.started) {
    return (
      <div className="mt-4 space-y-4">
        <p className="text-sm leading-relaxed text-[var(--text-normal)]">{t("feynman.teach.intro", { topic: title })}</p>
        <Button variant="primary" title={t("feynman.teach.startHint")} onClick={session.start}>
          {t("feynman.teach.start")}
        </Button>
      </div>
    );
  }

  const error = session.error ?? evaluateError;
  return (
    <div className="mt-3 flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} className="ca-teach-scroll">
        <TeachDialogue
          turns={turns}
          currentIndex={speech.speaking ? playing : null}
          onReplay={canSpeak ? play : undefined}
        >
          {pending && (
            <li data-speaker="guest">
              <span className="ca-podcast-who">{t("feynman.teach.student")}</span>
              <span role="status" aria-label={t("feynman.teach.thinking")} className="ca-podcast-said">
                <WritingPencil />
              </span>
            </li>
          )}
        </TeachDialogue>
        {error != null && !evaluating && (
          <ErrorNote error={error} onRetry={session.error ? session.retry : onFinish} className="mt-3" />
        )}
      </div>

      {leaving ? (
        <div role="alert" className="ca-teach-foot space-y-3">
          <p className="text-sm text-[var(--text-normal)]">{t("feynman.teach.leaveAsk")}</p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onLeave}>
              {t("feynman.teach.leaveGo")}
            </Button>
            <Button variant="primary" autoFocus onClick={onStay}>
              {t("feynman.teach.leaveStay")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="ca-teach-foot space-y-2">
          {session.closed ? (
            <p className="text-sm text-[var(--text-muted)]">{t("feynman.teach.closed")}</p>
          ) : (
            <TeachInput
              text={draft}
              onText={setDraft}
              busy={pending || evaluating}
              onSend={() => {
                stop();
                session.say();
              }}
              onRecord={() => {
                stop();
                setSpokeAloud(true);
              }}
            />
          )}
          <div className="flex items-center gap-2">
            {canSpeak && (
              <IconButton
                aria-pressed={voiceOn}
                aria-label={t("feynman.teach.voice")}
                title={t("feynman.teach.voice")}
                className={voiceOn ? "bg-[var(--accent-weak)] text-[var(--accent-text)]" : undefined}
                onClick={() => {
                  setVoiceChoice(!voiceOn);
                  writeTeachVoice(!voiceOn);
                  if (voiceOn) stop();
                }}
              >
                {voiceOn ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
              </IconButton>
            )}
            <span className="flex-1" />
            {!session.closed && (
              <Button variant="ghost" disabled={!session.canRestate || evaluating} onClick={session.restate}>
                {t("feynman.teach.restate")}
              </Button>
            )}
            <Button
              variant={session.closed ? "primary" : "outline"}
              disabled={!session.canFinish || evaluating}
              title={session.canFinish ? undefined : t("feynman.teach.finishHint")}
              onClick={() => {
                stop();
                onFinish();
              }}
            >
              {evaluating ? t("feynman.checking") : t("feynman.teach.finish")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** 输入框 + 右边一个圆钮：空着时是麦克风，写了字就是发送。录完的话转成文字放进框里，能改了再发。 */
function TeachInput({
  text,
  onText,
  busy,
  onSend,
  onRecord,
}: {
  text: string;
  onText: (update: string | ((current: string) => string)) => void;
  busy: boolean;
  onSend: () => void;
  onRecord: () => void;
}) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const recorder = useRecorder();
  const recording = recorder.state.status === "recording";
  const elapsed = recorder.state.status === "recording" ? recorder.state.elapsedMs : 0;
  const transcribe = useMutation({
    mutationFn: (audio: string) => ipc.feynman.transcribe(audio),
    onSuccess: (recognized) => {
      onText((current) => [current.trim(), recognized.trim()].filter(Boolean).join("\n"));
      inputRef.current?.focus();
    },
  });
  const { mutate: transcribeClip } = transcribe;
  const { autoClip, takeAutoClip } = recorder;
  useEffect(() => {
    if (!autoClip) return;
    const clip = takeAutoClip();
    if (clip) transcribeClip(clip);
  }, [autoClip, takeAutoClip, transcribeClip]);
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, MAX_INPUT_PX)}px`;
  }, [text, recording]);

  const canSend = Boolean(text.trim()) && !busy && !transcribe.isPending;
  const micFirst = canRecord() && !text.trim();
  const toggleRecording = async () => {
    if (recording) {
      const clip = await recorder.stop();
      if (clip) transcribeClip(clip);
      return;
    }
    onRecord();
    void recorder.start();
  };
  const round = "ca-touch-44 grid h-9 w-9 flex-none place-items-center rounded-full transition disabled:opacity-50";

  return (
    <div className="space-y-2">
      <div className="ca-ask-shell ca-teach-input">
        {recording ? (
          <div className="flex min-h-9 min-w-0 flex-1 items-center gap-3 px-3">
            <span aria-hidden="true" className="flex h-6 items-center gap-[3px]">
              {recorder.levels.map((level, index) => (
                <span
                  key={index}
                  className="w-[3px] rounded-full bg-[var(--text-strong)] transition-[height] duration-75"
                  style={{ height: `${Math.max(3, level * 24)}px` }}
                />
              ))}
            </span>
            <span className="truncate text-xs tabular-nums text-[var(--text-muted)]" aria-live="polite">
              {t("feynman.recording", { elapsed: formatMs(elapsed), max: formatMs(MAX_RECORDING_MS) })}
            </span>
          </div>
        ) : (
          <textarea
            ref={inputRef}
            rows={1}
            value={text}
            enterKeyHint="send"
            autoFocus={!canRecord()}
            aria-label={t("feynman.teach.input")}
            placeholder={transcribe.isPending ? t("feynman.transcribing") : t("feynman.teach.placeholder")}
            onChange={(event) => onText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || isImeComposing(event)) return;
              event.preventDefault();
              if (canSend) onSend();
            }}
            className="ca-ask-input min-w-0 flex-1 resize-none bg-transparent px-3 py-1.5 text-[var(--text-strong)] outline-none placeholder:text-[var(--text-faint)]"
          />
        )}
        {canRecord() && (recording || !micFirst) && (
          <button
            type="button"
            aria-pressed={recording}
            aria-label={recording ? t("feynman.stopRecording") : t("feynman.startRecording")}
            disabled={!recording && (busy || transcribe.isPending)}
            onClick={() => void toggleRecording()}
            className={`${round} ${
              recording
                ? "bg-[var(--status-err)] text-[var(--on-status-err)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-strong)]"
            }`}
          >
            {recording ? <Square className="h-3.5 w-3.5 fill-current" /> : <Mic className="h-4 w-4" />}
          </button>
        )}
        {!recording && (
          <button
            type="button"
            aria-label={micFirst ? t("feynman.startRecording") : t("feynman.teach.send")}
            title={micFirst ? t("feynman.startRecording") : t("feynman.teach.send")}
            disabled={micFirst ? busy || transcribe.isPending : !canSend}
            onClick={() => (micFirst ? void toggleRecording() : onSend())}
            className={`${round} ca-fill-brand text-[var(--on-accent)] hover:opacity-90`}
          >
            {micFirst ? <Mic className="h-4 w-4" /> : <ArrowUp className="h-4 w-4" />}
          </button>
        )}
      </div>
      {recorder.state.status === "error" && (
        <p role="alert" className="text-xs text-[var(--status-err)]">
          {t(`feynman.micError.${recorder.state.reason}`)}
        </p>
      )}
      {transcribe.isError && <ErrorNote error={transcribe.error} />}
    </div>
  );
}
