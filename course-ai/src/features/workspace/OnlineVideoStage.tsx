import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Play } from "lucide-react";
import { LectureCover } from "@/features/library/LectureCover";
import {
  bilibiliEmbedUrl,
  bilibiliWatchUrl,
  markOnlinePosition,
  openBilibili,
} from "@/lib/onlineLecture";
import {
  readPlaybackProgress,
  syncPlaybackProgress,
  writePlaybackDuration,
} from "@/lib/playback";
import { isMobile } from "@/lib/platform";
import { formatMs } from "@/lib/time";
import type { Course, Video } from "@/lib/types";
import { useWatchLogger } from "@/lib/useWatchLogger";
import { displayTitle } from "@/lib/videoTitle";
import { usePlayer } from "@/stores/player";
import { ErrorNote } from "@/ui/ErrorNote";

/**
 * 在线看的 B 站讲次的舞台：电脑上点了才载入 B 站官方的外链播放器（没点之前不连 B 站），
 * 手机上打开 B 站 App。外链播放器是别家的页面，读不到它放到哪了，所以：点时间戳就从那一刻
 * 重新载入；自己在播放器里拖过以后，用上面那一条的「现在看到」对一下（OnlineLectureBar）。
 */
export function OnlineVideoStage({ video, course }: { video: Video; course: Course | undefined }) {
  const { t } = useTranslation();
  const embeddable = !isMobile();
  const [embed, setEmbed] = useState<{ ms: number; nonce: number } | null>(null);
  const [error, setError] = useState<unknown>(null);
  // 外壳换视频时会把播放位置清零（晚于这里挂上），等它换到这一讲再落位。
  const ready = usePlayer((state) => state.videoId === video.id);
  const currentMs = usePlayer((state) => (state.videoId === video.id ? Math.floor(state.currentMs / 1000) * 1000 : 0));
  const seekRequest = usePlayer((state) => state.seekRequest);
  const pauseRequest = usePlayer((state) => state.pauseRequest);

  const start = (ms: number) => {
    setError(null);
    markOnlinePosition(video.id, ms);
    if (embeddable) setEmbed((current) => ({ ms, nonce: (current?.nonce ?? 0) + 1 }));
  };

  // 打开时落到哪：别处点来的跳转 > 上次看到的地方 > 开头。
  const restored = useRef(false);
  useEffect(() => {
    if (!ready || restored.current) return;
    restored.current = true;
    const player = usePlayer.getState();
    if (video.duration_ms) {
      player.setDurationMs(video.duration_ms);
      writePlaybackDuration(video.id, video.duration_ms / 1000);
    }
    const pending = player.pendingSeek?.videoId === video.id ? player.pendingSeek : null;
    if (pending) player.clearPendingSeek();
    const saved = readPlaybackProgress(video.id).positionSec * 1000;
    const ms = pending?.ms ?? (saved > 2000 ? saved : 0);
    if (ms > 0) markOnlinePosition(video.id, ms);
    if (pending?.autoplay && embeddable) setEmbed({ ms, nonce: 0 });
  }, [ready, video.id, video.duration_ms, embeddable]);

  // 点了时间戳：电脑上从那一刻放，手机上把按钮换成从那一刻打开（不自己跳出应用）。
  // 打开前就有的跳转请求是上一个视频的，不归这一讲。
  const handledSeek = useRef(usePlayer.getState().seekRequest?.nonce ?? null);
  useEffect(() => {
    if (!seekRequest || seekRequest.nonce === handledSeek.current) return;
    handledSeek.current = seekRequest.nonce;
    start(seekRequest.ms);
    // start 每次渲染都是新的，只认新的跳转请求。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seekRequest]);

  // 要录音（费曼复述）时让声音停下来：外链播放器没法叫它暂停，只能收起来。
  const handledPause = useRef(pauseRequest);
  useEffect(() => {
    if (pauseRequest === handledPause.current) return;
    handledPause.current = pauseRequest;
    setEmbed(null);
  }, [pauseRequest]);

  // 学习时长：读不到它是不是暂停着，从这一刻放到片尾为止，再多就不算了；窗口藏起来时也不算。
  const [watching, setWatching] = useState(false);
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
  useEffect(() => {
    if (!embed) {
      setWatching(false);
      return;
    }
    const left = (video.duration_ms ?? 0) - embed.ms;
    setWatching(left > 0);
    if (left <= 0) return;
    const timer = window.setTimeout(() => setWatching(false), left);
    return () => window.clearTimeout(timer);
  }, [embed, video.duration_ms]);
  useWatchLogger(video.id, watching && visible);

  // 离开这一讲、切到后台时把位置同步进库。
  useEffect(() => {
    const id = video.id;
    const onVisibility = () => {
      const hidden = document.visibilityState === "hidden";
      setVisible(!hidden);
      if (hidden) syncPlaybackProgress(id);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      syncPlaybackProgress(id);
    };
  }, [video.id]);

  const src = embed && bilibiliEmbedUrl(video, embed.ms);
  if (src) {
    return (
      <div className="ca-online-stage" data-vt-stage="">
        <p className="ca-online-loading" role="status">{t("onlineLecture.embedLoading")}</p>
        {/* 只给它跑起来要的权限：不许跳转整个窗口、不许弹新窗口。 */}
        <iframe
          key={embed.nonce}
          src={src}
          title={t("onlineLecture.embedTitle", { title: displayTitle(video.title) })}
          sandbox="allow-scripts allow-same-origin allow-presentation"
          allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
          allowFullScreen
          referrerPolicy="no-referrer"
        />
      </div>
    );
  }

  const open = () => {
    if (embeddable) {
      start(currentMs);
      return;
    }
    const href = bilibiliWatchUrl(video.source_uri, currentMs);
    if (!href) return;
    setError(null);
    markOnlinePosition(video.id, currentMs);
    void openBilibili(href).catch(setError);
  };
  const label = embeddable
    ? currentMs >= 1000
      ? t("onlineLecture.playFrom", { time: formatMs(currentMs) })
      : t("onlineLecture.play")
    : currentMs >= 1000
      ? t("bilibiliOnline.playAt", { time: formatMs(currentMs) })
      : t("bilibiliOnline.play");
  return (
    <div className="ca-online-stage" data-vt-stage="">
      <button type="button" className="ca-online-cover" onClick={open}>
        <LectureCover videoId={video.id} title={video.title} course={course} className="ca-online-picture" />
        <span className="ca-online-play">
          <span className="ca-online-disc" aria-hidden="true">
            <Play className="h-7 w-7 translate-x-0.5 fill-current" />
          </span>
          <span className="ca-online-label">{label}</span>
        </span>
      </button>
      {error != null && <ErrorNote className="absolute inset-x-3 bottom-3" error={error} onRetry={open} />}
    </div>
  );
}
