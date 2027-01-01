import { SkipForward } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useOptionalShell } from "@/app/shell";
import { resumePositionMs } from "@/lib/documents";
import { readPlaybackProgress, WATCHED_RATIO } from "@/lib/playback";
import { displayTitle } from "@/lib/videoTitle";
import { useClipQueue } from "@/stores/clipQueue";

/**
 * 播完了：画面右下角给下一讲（这门课列表里的下一个），不用退回课程页去找。不自动跳，点了才去、接着放。
 * 最后一讲没有；正在「依次播放这几段」时也不给，那一条自己有「下一段」。
 */
export function NextLecture({
  videoId,
  bottom,
}: {
  videoId: string;
  /** 离舞台底边多远：让开控制栏。 */
  bottom: number;
}) {
  const { t } = useTranslation();
  const shell = useOptionalShell();
  const inClipQueue = useClipQueue((state) => state.items.length > 0);
  const index = shell?.courseVideos.findIndex((video) => video.id === videoId) ?? -1;
  const next = index >= 0 ? shell?.courseVideos[index + 1] : undefined;
  if (!shell || !next || inClipQueue) return null;
  const title = displayTitle(next.title);

  return (
    <button
      type="button"
      className="ca-next-lecture"
      style={{ bottom }}
      title={title}
      onClick={(event) => {
        event.stopPropagation();
        // 看过一半的接着看，看完了的从头。
        const { positionSec, ratio } = readPlaybackProgress(next.id);
        const ms = ratio < WATCHED_RATIO ? Math.round(positionSec * 1000) : 0;
        shell.openVideoAt(next.id, resumePositionMs(next, ms), { autoplay: true });
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <span className="text">
        <span className="flex-none">{t("videoPlayer.nextLecture")}</span>
        <span className="name">{title}</span>
      </span>
      <SkipForward className="h-4 w-4 flex-none" aria-hidden="true" />
    </button>
  );
}
