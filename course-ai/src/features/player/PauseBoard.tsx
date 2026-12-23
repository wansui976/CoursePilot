import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ChevronLeft, GraduationCap, PenLine, Square, Users, Volume2, X } from "lucide-react";
import { ipc } from "@/lib/ipc";
import type { BoardDiscussion, BoardNote, BoardSpeaker } from "@/lib/ipc";
import { formatMs } from "@/lib/time";
import { renderInlineMarkdown } from "@/lib/renderMarkdown";
import { speechLang, useSpeech, useVoices, type SpeechItem } from "@/lib/speech";
import { useFeynman } from "@/stores/feynman";
import { usePlayer } from "@/stores/player";
import { qk } from "@/lib/queryKeys";
import { humanizeError } from "@/lib/errors";

/** 停稳多久才露出「板书」按钮：拖进度条、点一下暂停马上又播的不算。 */
const SETTLE_MS = 700;
/** 同一格（30 秒）里停只生成一次。 */
const BUCKET_MS = 30_000;

/** 讨论里三个人的嗓音：有几个声音就分开用，只有一个声音时靠音高区分。 */
const VOICE_OF: Record<BoardSpeaker, { slot: number; pitch: number; rate: number }> = {
  teacher: { slot: 0, pitch: 0.9, rate: 0.95 },
  asker: { slot: 1, pitch: 1.2, rate: 1.05 },
  doubter: { slot: 2, pitch: 1.05, rate: 1 },
};

function boardSpeech(board: BoardNote): string[] {
  // 老后端没有 speech：念去掉公式符号的原文。
  return board.lines.map((line, i) => board.speech?.[i] || line.replace(/[$\\]/g, ""));
}

/**
 * 暂停即板书：视频停下来一会儿，画面右上角露出一个「板书」按钮；点了，一块小黑板滑出来，
 * AI 读这一刻前后的字幕，像老师那样用粉笔一行一行写下要点（公式照样排）。
 * 「讲一遍」用系统语音把每行念出来，念到哪行哪行底下浮一层粉笔灰；
 * 「听同学讨论」（借鉴 OpenMAIC 的多角色课堂）换成老师和两个同学就这一段说的几句话。
 * 听完可以「换我来讲」：黑板收起，就这一段去讲给同学听。
 * 继续播放就收起、停止朗读。每次点才请求，同一格按 30 秒缓存，不在每次暂停时花钱。
 *
 * 「板书」左边还有一支笔：在停着的画面上写字（`StageInkWriter`）；没有画面（纯音频）时不传 `onWrite`。
 */
export function PauseBoard({
  videoId,
  playing,
  onWrite,
}: {
  videoId: string;
  playing: boolean;
  onWrite?: () => void;
}) {
  const { t } = useTranslation();
  // 只订阅「有没有播放位置」：订阅进度本身的话，播放时这里每秒要跟着重渲染好几次。
  const hasPosition = usePlayer((s) => s.currentMs > 0);
  const [settled, setSettled] = useState(false);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"board" | "discussion">("board");
  const [atMs, setAtMs] = useState(0);
  const speech = useSpeech();
  const { stop } = speech;

  useEffect(() => {
    if (playing) {
      setSettled(false);
      setOpen(false);
      return;
    }
    const timer = window.setTimeout(() => setSettled(true), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [playing]);

  // 收起、继续播放、换到另一面都不接着念。
  useEffect(() => {
    if (!open || playing) stop();
  }, [open, playing, stop]);

  const bucket = Math.floor(atMs / BUCKET_MS);
  const board = useQuery({
    queryKey: qk.boardNote(videoId, bucket),
    queryFn: () => ipc.ai.boardNote(videoId, atMs),
    enabled: open,
    staleTime: Infinity,
    retry: false,
  });
  const discussion = useQuery({
    queryKey: qk.boardDiscussion(videoId, bucket),
    queryFn: () => ipc.ai.boardDiscussion(videoId, atMs),
    enabled: open && view === "discussion",
    staleTime: Infinity,
    retry: false,
  });

  const spoken =
    view === "board"
      ? board.data
        ? boardSpeech(board.data)
        : []
      : (discussion.data?.turns.map((turn) => turn.say || turn.text) ?? []);
  const lang = speechLang(spoken.join(""));
  const voices = useVoices(lang);

  if (playing || !settled || !hasPosition) return null;

  if (!open) {
    return (
      <div className="ca-pause-tools">
        {onWrite && (
          <button
            type="button"
            className="ca-pause-pen"
            aria-label={t("slideInk.write")}
            title={t("slideInk.write")}
            onClick={(event) => {
              event.stopPropagation();
              onWrite();
            }}
          >
            <PenLine className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className="ca-pause-board-btn"
          onClick={() => {
            setAtMs(usePlayer.getState().currentMs);
            setView("board");
            setOpen(true);
          }}
        >
          {t("videoPlayer.boardNote")}
        </button>
      </div>
    );
  }

  function switchView(next: "board" | "discussion") {
    stop();
    setView(next);
  }

  /** 就这一段讲给同学听。黑板先收起来：上面正写着答案，手机上还会盖住对话框。 */
  function teach({ topic: title, start_ms, end_ms }: BoardDiscussion) {
    setOpen(false);
    useFeynman
      .getState()
      .open({ kind: "passage", video_id: videoId, start_ms, end_ms, title }, title, videoId, "classmate");
  }

  function readAloud() {
    if (speech.speaking) {
      stop();
      return;
    }
    let items: SpeechItem[];
    if (view === "board") {
      items = spoken.map((text) => ({ text, voice: voices[0] ?? null }));
    } else {
      items = (discussion.data?.turns ?? []).map((turn, i) => {
        const tone = VOICE_OF[turn.speaker];
        return {
          text: spoken[i],
          voice: voices[tone.slot % Math.max(voices.length, 1)] ?? null,
          pitch: tone.pitch,
          rate: tone.rate,
        };
      });
    }
    speech.speak(items, lang);
  }

  const canSpeak = voices.length > 0 && spoken.length > 0;
  const speakButton = canSpeak && (
    <button
      type="button"
      className="ca-pause-board-action"
      aria-pressed={speech.speaking}
      onClick={readAloud}
    >
      {speech.speaking ? <Square className="h-3 w-3" aria-hidden="true" /> : <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />}
      {speech.speaking ? t("videoPlayer.boardNoteStop") : t("videoPlayer.boardNoteSpeak")}
    </button>
  );

  const range = (data: BoardNote | BoardDiscussion) => (
    <p className="ca-pause-board-range">
      {formatMs(data.start_ms)} – {formatMs(data.end_ms)}
    </p>
  );

  return (
    <aside
      className="ca-pause-board"
      data-view={view}
      aria-label={view === "board" ? t("videoPlayer.boardNote") : t("videoPlayer.boardDiscussTitle")}
      aria-busy={view === "board" ? board.isFetching : discussion.isFetching}
    >
      <button
        type="button"
        className="ca-pause-board-close ca-hit-expand"
        aria-label={t("videoPlayer.boardNoteClose")}
        onClick={() => setOpen(false)}
      >
        <X className="h-3.5 w-3.5" />
      </button>
      {view === "board" ? (
        board.isPending ? (
          <p className="ca-pause-board-wait" role="status">
            {t("videoPlayer.boardNoteWriting")}
          </p>
        ) : board.isError ? (
          <div className="ca-pause-board-wait" role="alert">
            <p>{t("videoPlayer.boardNoteFailed", { error: humanizeError(board.error) })}</p>
            <button type="button" className="ca-pause-board-retry" onClick={() => void board.refetch()}>
              {t("videoPlayer.boardNoteRetry")}
            </button>
          </div>
        ) : board.data.lines.length === 0 ? (
          <p className="ca-pause-board-wait">{t("videoPlayer.boardNoteEmpty")}</p>
        ) : (
          <>
            <ol className="ca-pause-board-lines">
              {board.data.lines.map((line, index) => (
                <li
                  key={index}
                  style={{ animationDelay: `${index * 0.45}s` }}
                  data-speaking={speech.index === index || undefined}
                >
                  {renderInlineMarkdown(line)}
                </li>
              ))}
            </ol>
            <div className="ca-pause-board-foot">
              {range(board.data)}
              <span className="ca-pause-board-actions">
                {speakButton}
                <button
                  type="button"
                  className="ca-pause-board-action"
                  onClick={() => switchView("discussion")}
                >
                  <Users className="h-3.5 w-3.5" aria-hidden="true" />
                  {t("videoPlayer.boardDiscuss")}
                </button>
              </span>
            </div>
          </>
        )
      ) : (
        <>
          <p className="ca-pause-board-title">{t("videoPlayer.boardDiscussTitle")}</p>
          {discussion.isPending ? (
            <p className="ca-pause-board-wait" role="status">
              {t("videoPlayer.boardDiscussWriting")}
            </p>
          ) : discussion.isError ? (
            <div className="ca-pause-board-wait" role="alert">
              <p>{t("videoPlayer.boardDiscussFailed", { error: humanizeError(discussion.error) })}</p>
              <button
                type="button"
                className="ca-pause-board-retry"
                onClick={() => void discussion.refetch()}
              >
                {t("videoPlayer.boardNoteRetry")}
              </button>
            </div>
          ) : discussion.data.turns.length === 0 ? (
            <p className="ca-pause-board-wait">{t("videoPlayer.boardDiscussEmpty")}</p>
          ) : (
            <ol className="ca-pause-board-talk">
              {discussion.data.turns.map((turn, index) => (
                <li
                  key={index}
                  data-speaker={turn.speaker}
                  data-speaking={speech.index === index || undefined}
                  style={{ animationDelay: `${index * 0.45}s` }}
                >
                  <span className="ca-pause-board-who">{t(`videoPlayer.boardSpeaker.${turn.speaker}`)}</span>
                  <span className="ca-pause-board-said">{renderInlineMarkdown(turn.text)}</span>
                </li>
              ))}
            </ol>
          )}
          <div className="ca-pause-board-foot">
            {discussion.data ? range(discussion.data) : <span />}
            <span className="ca-pause-board-actions">
              {discussion.data && speakButton}
              {discussion.data && discussion.data.turns.length > 0 && (
                <button
                  type="button"
                  className="ca-pause-board-action"
                  onClick={() => teach(discussion.data)}
                >
                  <GraduationCap className="h-3.5 w-3.5" aria-hidden="true" />
                  {t("videoPlayer.boardTeach")}
                </button>
              )}
              <button
                type="button"
                className="ca-pause-board-action"
                onClick={() => switchView("board")}
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                {t("videoPlayer.boardBack")}
              </button>
            </span>
          </div>
        </>
      )}
    </aside>
  );
}
