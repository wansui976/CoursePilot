import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Play } from "lucide-react";
import { LectureCover } from "@/features/library/LectureCover";
import { VideoPlayer } from "@/features/player";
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
import { useMiniPlayer } from "@/stores/miniPlayer";
import {
  forgetFailedPlayback,
  onlineMode,
  openOnline,
  switchToEmbed,
  useOnlinePlayback,
} from "@/stores/onlinePlayback";
import { usePlayer } from "@/stores/player";
import { ErrorNote } from "@/ui/ErrorNote";

/**
 * 在线看的 B 站讲次的舞台：没点之前是封面，不连 B 站。点了用应用自己的播放器放
 * （带着应用里登录过的 B 站账号，登录了有 1080P，文稿、「记一笔」都跟着它走）。
 *
 * 应用的播放器放不了时，电脑上换 B 站官方的外链播放器，手机上打开 B 站 App。那都是别家的，
 * 读不到它放到哪了，所以：点时间戳，外链播放器从那一刻重新载入，封面上的按钮换成从那一刻打开；
 * 自己拖过以后，用上面那一条的「现在看到」对一下（OnlineLectureBar）。
 */
export function OnlineVideoStage({
  video,
  course,
  onFullscreenChange,
}: {
  video: Video;
  course: Course | undefined;
  onFullscreenChange?: (fullscreen: boolean) => void;
}) {
  const { t } = useTranslation();
  const mobile = isMobile();
  const [started, setStarted] = useState<{ ms: number; nonce: number } | null>(null);
  const playback = useOnlinePlayback((state) => state.byId[video.id]);
  const mode = onlineMode(playback);
  // 手机上应用放不了：到 B 站 App 里看。
  const viaApp = mobile && mode === "embed";
  // 正用着外链播放器：它的位置、停没停、放了多久都读不到，要这边替它记。
  const embed = mode === "embed" && !mobile ? started : null;
  const [error, setError] = useState<unknown>(null);
  // 外壳换视频时会把播放位置清零（晚于这里挂上），等它换到这一讲再落位。
  const ready = usePlayer((state) => state.videoId === video.id);
  const currentMs = usePlayer((state) => (state.videoId === video.id ? Math.floor(state.currentMs / 1000) * 1000 : 0));
  const seekRequest = usePlayer((state) => state.seekRequest);
  const pauseRequest = usePlayer((state) => state.pauseRequest);

  const start = (ms: number, autoplay = true) => {
    setError(null);
    markOnlinePosition(video.id, ms);
    if (viaApp) return;
    setStarted((current) => ({ ms, nonce: (current?.nonce ?? 0) + 1 }));
    const known = useOnlinePlayback.getState().byId[video.id];
    if (onlineMode(known) === "embed") return;
    // 播放器挂上、读到视频信息以后照这个跳过去。
    usePlayer.getState().requestOpenAt(video.id, ms, { autoplay });
    // 要过的接着用；登录了会更清楚的再问一次，说不定已经登录了。
    if (!known || known.loginQuality != null) void openOnline(video.id);
  };

  const openApp = (ms: number) => {
    const href = bilibiliWatchUrl(video.source_uri, ms);
    if (!href) return;
    setError(null);
    markOnlinePosition(video.id, ms);
    void openBilibili(href).catch(setError);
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
    forgetFailedPlayback(video.id);
    const pending = player.pendingSeek?.videoId === video.id ? player.pendingSeek : null;
    if (pending) player.clearPendingSeek();
    // 从角落的小窗回来：接着放（或者停在）小窗放到的地方。
    const mini = useMiniPlayer.getState().session;
    if (!viaApp && mini?.videoId === video.id) {
      start(mini.ms, mini.playing);
      return;
    }
    const saved = readPlaybackProgress(video.id).positionSec * 1000;
    const ms = pending?.ms ?? (saved > 2000 ? saved : 0);
    if (ms > 0) markOnlinePosition(video.id, ms);
    if (pending?.autoplay && !viaApp) start(ms);
    // start 每次渲染都是新的；只在换到这一讲时落位一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, video.id, video.duration_ms, viaApp]);

  // 换成了 B 站的：给应用播放器留的跳转、从小窗接过来的那一段都用不上了。
  const gaveUp = started !== null && mode === "embed";
  useEffect(() => {
    if (!gaveUp) return;
    const player = usePlayer.getState();
    if (player.pendingSeek?.videoId === video.id) player.clearPendingSeek();
    const mini = useMiniPlayer.getState();
    if (mini.session?.videoId === video.id) mini.close();
  }, [gaveUp, video.id]);

  // 点了时间戳：从那一刻放；要到 B 站 App 里看的，只把按钮换成从那一刻打开（不自己跳出应用）。
  // 打开前就有的跳转请求是上一个视频的，不归这一讲。
  const handledSeek = useRef(usePlayer.getState().seekRequest?.nonce ?? null);
  useEffect(() => {
    if (!seekRequest || seekRequest.nonce === handledSeek.current) return;
    handledSeek.current = seekRequest.nonce;
    // 应用自己的播放器正放着：它自己会跳。
    if (started && mode === "own") return;
    start(seekRequest.ms);
    // start 每次渲染都是新的，只认新的跳转请求。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seekRequest]);

  // 要录音（费曼复述）时让声音停下来：外链播放器没法叫它暂停，只能收起来。
  const handledPause = useRef(pauseRequest);
  useEffect(() => {
    if (pauseRequest === handledPause.current) return;
    handledPause.current = pauseRequest;
    if (mode === "embed" && !mobile) setStarted(null);
  }, [pauseRequest, mode, mobile]);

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

  if (started && mode === "own" && playback?.src) {
    return (
      <VideoPlayer
        source={video}
        src={playback.src}
        videoId={video.id}
        title={displayTitle(video.title)}
        courseId={video.course_id}
        immersive={mobile}
        onFullscreenChange={onFullscreenChange}
        remote={{
          kind: "bilibili",
          onReconnect: () => openOnline(video.id, { keep: true }),
          onGiveUp: () => {
            const { currentMs: ms } = usePlayer.getState();
            switchToEmbed(video.id);
            if (mobile) openApp(ms);
            else setStarted({ ms, nonce: 0 });
          },
        }}
      />
    );
  }
  if (started && mode === "loading") {
    return (
      <div className="ca-online-stage" data-vt-stage="">
        <p className="ca-online-loading" role="status">{t("onlineLecture.loading")}</p>
      </div>
    );
  }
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

  const open = () => (viaApp ? openApp(currentMs) : start(currentMs));
  const label = viaApp
    ? currentMs >= 1000
      ? t("bilibiliOnline.playAt", { time: formatMs(currentMs) })
      : t("bilibiliOnline.play")
    : currentMs >= 1000
      ? t("onlineLecture.playFrom", { time: formatMs(currentMs) })
      : t("onlineLecture.play");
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
