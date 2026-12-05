import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { ipc } from "@/lib/ipc";
import { formatMs } from "@/lib/time";
import { renderInlineMarkdown } from "@/lib/renderMarkdown";
import { usePlayer } from "@/stores/player";

/** 停稳多久才露出「板书」按钮：拖进度条、点一下暂停马上又播的不算。 */
const SETTLE_MS = 700;
/** 同一格（30 秒）里停只生成一次。 */
const BUCKET_MS = 30_000;

/**
 * 暂停即板书：视频停下来一会儿，画面右上角露出一个「板书」按钮；点了，一块小黑板滑出来，
 * AI 读这一刻前后的字幕，像老师那样用粉笔一行一行写下要点（公式照样排）。继续播放就收起。
 * 每次点才请求，同一格按 30 秒缓存，不在每次暂停时花钱。
 */
export function PauseBoard({ videoId, playing }: { videoId: string; playing: boolean }) {
  const { t } = useTranslation();
  const currentMs = usePlayer((s) => s.currentMs);
  const [settled, setSettled] = useState(false);
  const [open, setOpen] = useState(false);
  const [atMs, setAtMs] = useState(0);

  useEffect(() => {
    if (playing) {
      setSettled(false);
      setOpen(false);
      return;
    }
    const timer = window.setTimeout(() => setSettled(true), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [playing]);

  const bucket = Math.floor(atMs / BUCKET_MS);
  const board = useQuery({
    queryKey: ["board-note", videoId, bucket],
    queryFn: () => ipc.ai.boardNote(videoId, atMs),
    enabled: open,
    staleTime: Infinity,
    retry: false,
  });

  if (playing || !settled || currentMs <= 0) return null;

  if (!open) {
    return (
      <button
        type="button"
        className="ca-pause-board-btn"
        onClick={() => {
          setAtMs(currentMs);
          setOpen(true);
        }}
      >
        {t("videoPlayer.boardNote")}
      </button>
    );
  }

  return (
    <aside className="ca-pause-board" aria-label={t("videoPlayer.boardNote")} aria-busy={board.isFetching}>
      <button
        type="button"
        className="ca-pause-board-close ca-hit-expand"
        aria-label={t("videoPlayer.boardNoteClose")}
        onClick={() => setOpen(false)}
      >
        <X className="h-3.5 w-3.5" />
      </button>
      {board.isPending ? (
        <p className="ca-pause-board-wait" role="status">
          {t("videoPlayer.boardNoteWriting")}
        </p>
      ) : board.isError ? (
        <div className="ca-pause-board-wait" role="alert">
          <p>{t("videoPlayer.boardNoteFailed", { error: String(board.error) })}</p>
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
              <li key={index} style={{ animationDelay: `${index * 0.45}s` }}>
                {renderInlineMarkdown(line)}
              </li>
            ))}
          </ol>
          <p className="ca-pause-board-range">
            {formatMs(board.data.start_ms)} – {formatMs(board.data.end_ms)}
          </p>
        </>
      )}
    </aside>
  );
}
