import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Pause, Play } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ipc } from "@/lib/ipc";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { FALLBACK_CLIP_MS, sentenceAt } from "@/lib/sentencePause";
import { formatMs } from "@/lib/time";

/**
 * 复习卡翻面后的「原片」（借鉴 asbplayer 的截图 + 音频卡）：出处那一刻的画面，点一下只放出处那一句。
 * 不另存图片和音频——直接从本机的视频里取；本机没有这个视频（别的设备同步来的、文件挪走了）就整块不显示。
 */
export function SourceClip({ videoId, sourceMs }: { videoId: string; sourceMs: number }) {
  const { t } = useTranslation();
  const media = useQuery({
    queryKey: qk.mediaUrl.video(videoId),
    queryFn: () => ipc.videos.mediaUrl(videoId),
    retry: false,
    staleTime: 5 * 60_000,
  });
  // 复习时不等讲稿生成：没有就按出处往后放几秒。
  const { data: segments } = useQuery({ ...queries.transcripts(videoId), refetchInterval: false });
  const range = useMemo(() => {
    const sorted = [...(segments ?? [])].sort((a, b) => a.start_ms - b.start_ms);
    const sentence = sentenceAt(sorted, sourceMs);
    return sentence
      ? { start: sentence.start_ms, end: sentence.end_ms }
      : { start: sourceMs, end: sourceMs + FALLBACK_CLIP_MS };
  }, [segments, sourceMs]);

  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [broken, setBroken] = useState(false);

  // 放到这句结尾就停，再回到句首（画面停在这句开头，下次从头放）。
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      const video = videoRef.current;
      if (video && video.currentTime * 1000 >= range.end) {
        video.pause();
        video.currentTime = range.start / 1000;
        return;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, range]);

  if (!media.data || broken) return null;

  function toggle() {
    const video = videoRef.current;
    if (!video) return;
    if (!video.paused) {
      video.pause();
      return;
    }
    video.currentTime = range.start / 1000;
    void video.play().catch(() => setPlaying(false));
  }

  const label = playing ? t("review.clip.stop") : t("review.clip.play");
  return (
    <div className="ca-source-clip mt-3 flex items-center justify-center gap-3">
      {/* 画面本身也能点（鼠标、手指顺手）；读屏和键盘用旁边那个按钮，不重复报两遍。 */}
      <div
        aria-hidden="true"
        onClick={toggle}
        className="ca-source-clip-frame relative cursor-pointer overflow-hidden rounded-md border border-[var(--border-subtle)] bg-[var(--surface-stage)]"
      >
        <video
          ref={videoRef}
          src={`${media.data}#t=${(range.start / 1000).toFixed(2)}`}
          preload="metadata"
          playsInline
          disablePictureInPicture
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onError={() => setBroken(true)}
          className="block h-full w-full object-cover"
        />
        <span className="ca-source-clip-mark" aria-hidden="true">
          {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
        </span>
      </div>
      {/* 两行字是一个按钮：触屏上点按区要 44px 高，只把第一行撑高的话两行会离得很远。 */}
      <button
        type="button"
        aria-label={label}
        onClick={toggle}
        className="ca-touch-44 group flex flex-col items-start justify-center gap-0.5 text-left"
      >
        <span className="text-xs text-[var(--text-muted)] group-hover:text-[var(--text-strong)] group-hover:underline">
          {label}
        </span>
        <span className="font-mono text-[length:var(--fs-2xs)] text-[var(--text-faint)]">
          {formatMs(range.start)} – {formatMs(range.end)}
        </span>
      </button>
    </div>
  );
}
