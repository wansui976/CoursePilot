import { suspendPicture } from "./listenMode";
import { invoke } from "@tauri-apps/api/core";
import { preferNative, readEngine } from "./androidEngine";
import { useQuery } from "@tanstack/react-query";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cropStyle } from "@/lib/blackBars";
import { useSilenceSkip } from "@/lib/useSilenceSkip";
import { useSmartRate } from "@/lib/useSmartRate";
import { ipc } from "@/lib/ipc";
import { useVideoCrop } from "./useVideoCrop";
import { mediaCrossOrigin, stageFilter, useVideoTone } from "./useVideoTone";
import { useInkPrefs } from "@/stores/inkPrefs";
import { useLookPrefs } from "@/stores/lookPrefs";
import {
  posKey,
  syncPlaybackProgress,
  writePlaybackDuration,
  writePlaybackPosition,
} from "@/lib/playback";
import { isAndroid, isIOS, isMobile } from "@/lib/platform";
import { stripHeight } from "./captionFit";
import { CaptionStrip } from "./CaptionStrip";
import { useCaptionTranslation } from "./useCaptionTranslation";
import { nextSegmentIndex } from "@/lib/transcript";
import type { Chapter, DanmakuEntry, TranscriptSegment } from "@/lib/types";
import { useVideoCoverUrl } from "@/lib/useVideoCoverUrl";
import { useWatchLogger } from "@/lib/useWatchLogger";
import { usePlayer } from "@/stores/player";
import { useNoteCapture } from "@/stores/noteCapture";
import { CaptionOverlay } from "./CaptionOverlay";
import { Controls } from "./Controls";
import { ChapterFeynmanPrompt } from "./ChapterFeynmanPrompt";
import { DanmakuOverlay } from "./DanmakuOverlay";
import { CAPTION_SIZE_SCALE, defaultTranslationLang, useCaptionPrefs, useTranslationLang } from "@/stores/captionPrefs";
import { MiniProgress, ProgressBar } from "./ProgressBar";
import { PauseBoard } from "./PauseBoard";
import { StageInk } from "./StageInk";
import { StageInkWriter } from "./StageInkWriter";
import { useMediaBoundary } from "./useMediaBoundary";
import {
  APPLE_MAX_PLAYBACK_RATE,
  loadCaptionsEnabled,
  loadDanmakuEnabled,
  loadMiniPlayerEnabled,
  loadPlaybackRate,
  persistCaptionsEnabled,
  persistDanmakuEnabled,
  persistPlaybackRate,
  usesApplePlaybackEngine,
  type GestureHint,
} from "./playerPrefs";
import { applyVolume, isBoosted, readCourseVolume, writeCourseVolume } from "./volume";
import { setPip, usePictureInPicture } from "./pictureInPicture";
import { useBackgroundPlayback, useBackgroundPlaybackEnabled } from "./useBackgroundPlayback";
import { useMiniPlayer } from "@/stores/miniPlayer";
import { usePlayerKeyboard } from "./usePlayerKeyboard";
import { NextLecture } from "./NextLecture";
import { useHighlights } from "./useHighlights";
import { usePlayerTools } from "./usePlayerTools";
import { useIosGestures, type TapState } from "./useIosGestures";
import { setNativeVideoFullscreen, wantsLandscapeFullscreen } from "./nativeFullscreen";
import {
  AudioStage,
  DecodeFailureCard,
  MISSING_VIDEO_FILE,
  StreamStalledCard,
  GestureHintOverlay,
  PipStage,
  PlayFlash,
  StageActionNotice,
  StageNotice,
  type TranscodeStatus,
} from "./StageOverlays";
import { isDocumentMs } from "@/lib/documents";
import { isStreamSource } from "@/lib/onlineStream";
import { useStreamSource } from "./useStreamSource";

/**
 * 手机上还没播过的视频不画首帧：Android WebView 画一张自带的灰底大播放图标盖住画面，
 * iOS 则整块留白，看着像没加载出来。所以移动端用视频封面当 poster；封面还没取到时
 * 先用透明图，只露出舞台底色。一旦开始播放或跳到上次的进度，真实画面照常出现。
 */
const TRANSPARENT_POSTER =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

// 边看边传：开始加载后这么久还没拿到视频信息（时长、尺寸），就当卡住了，说出来。
const REMOTE_STALL_MS = 20_000;

// 距片尾 15s 内不再续播（视为看完），从头开始。
const RESUME_TAIL_GUARD = 15;
const TAP_DELAY_MS = 240;
// 桌面：鼠标在画面上停着不动这么久（且在播放）就收起控制栏和指针（YouTube 式）。
const DESKTOP_IDLE_HIDE_MS = 2500;
const EMPTY_TRANSCRIPT_SEGMENTS: TranscriptSegment[] = [];
const EMPTY_DANMAKU: DanmakuEntry[] = [];
const EMPTY_CHAPTERS: Chapter[] = [];

export function VideoPlayer({
  source,
  src,
  videoId,
  courseId = null,
  immersive = false,
  onFullscreenChange,
  onTranscoded,
  remote,
  title = "",
}: {
  source?: import("@/lib/types").Video;
  src: string;
  videoId: string;
  /** 视频标题：离开视频页时交给迷你播放器显示。 */
  title?: string;
  /** 所属课程：每门课记住自己的音量。 */
  courseId?: string | null;
  /** 手机 / 平板（iOS 和 Android）：单击切控制栏，不靠悬停。Android 双击左中右是快退 /
   *  播放暂停 / 快进，全屏走右下角按钮；以前 Android 按桌面走（单击暂停、双击全屏、控制栏
   *  靠悬停），触屏上点完控制栏收不起来（#59）。iOS 另有手势层（双击全屏、滑动调亮度音量、
   *  横滑拖进度、长按倍速）。 */
  immersive?: boolean;
  onFullscreenChange?: (fullscreen: boolean) => void;
  /** 本机转码完成：外层重新取一次 mediaUrl（此刻 data_dir 里已经有 playable.mp4）。 */
  onTranscoded?: () => void | Promise<unknown>;
  /** 本机没有文件、从局域网里的电脑、网盘或 B 站边看边传。卡住时给「重新连接」：
   * 外层重新找一遍来源（拿到新的转发地址），这里再重挂 <video>。`onGiveUp`：换用 B 站自己的播放器。 */
  remote?: {
    kind: "lan" | "drive" | "bilibili";
    onReconnect: () => void | Promise<unknown>;
    onGiveUp?: () => void;
  };
}) {
  const { t } = useTranslation();
  const regionRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLVideoElement>(null);
  // 控制栏实测高度：字幕据此在控制栏显示时上移，浮在其上方（控制栏悬浮遮住舞台底部）。
  const [controlsHeight, setControlsHeight] = useState(0);
  const [listen, setListen] = useState(false);
  const nativeBusy = useRef(false);
  const [failedNative, setFailedNative] = useState("");
  const fallbackVideo = useRef<HTMLVideoElement | null>(null);
  function openNative(video: HTMLVideoElement) {
    video.pause();
    if (nativeBusy.current) return;
    nativeBusy.current = true;
    const fallback = () => {
      if (ref.current !== video) return;
      fallbackVideo.current = video;
      setFailedNative(src);
      void video.play().catch(() => {});
    };
    void invoke<{ position: number; watched: number; failed: boolean; listen: boolean }>("plugin:mobile-files|play_native", {
      title, listen, background: backgroundPlayback, volume: video.muted ? 0 : video.volume,
      url: src, position: Math.round(video.currentTime * 1000), speed: video.playbackRate,
    }).then(({ position, watched, failed, listen: nativeListen }) => {
      if (ref.current === video) setListen(nativeListen);
      if (watched >= 1000) void ipc.stats.logWatch(videoId, watched).catch(() => {});
      if (position > 0) {
        writePlaybackPosition(videoId, position / 1000);
        syncPlaybackProgress(videoId);
        // 放完了回来：落到最末尾才算「播完」，差几毫秒浏览器不认。
        const end = position / 1000 > video.duration - 0.5;
        if (ref.current === video) video.currentTime = end ? video.duration : position / 1000;
      }
      if (failed) fallback();
    }).catch(fallback).finally(() => { nativeBusy.current = false; });
  }
  const lastSavedRef = useRef(0);
  const [playing, setPlaying] = useState(false);
  // 纯音频源（播客、本地音频导入）：没有画面，舞台换成音频卡片而不是一整块空白。
  const [audioOnly, setAudioOnly] = useState(false);
  // 解码不了时把原因说出来。以前这里什么都不做：AV1 之类 WKWebView 解不了的编码
  // （老款 iPad / iPhone）就是一块黑屏，用户不知道是文件坏了还是设备不行。
  const [decodeFailure, setDecodeFailure] = useState<string | null>(null);
  // 边看边传卡住了（一直没数据、转发断了）：null = 没事；字符串 = 最近一次转发的问题（可能为空）。
  // 以前这种情况什么都不显示，画面停在封面、时间 00:00 / 00:00，用户不知道是哪一头的问题。
  const [streamProblem, setStreamProblem] = useState<string | null>(null);
  const stallTimerRef = useRef(0);
  // 端上转码进度（只 iOS 会真有这个状态）。解码失败后开始轮询：
  // 后端在 cmd_media_url 里已经点火，这里只负责显示进度和转完后的刷新。
  const [transcode, setTranscode] = useState<TranscodeStatus | null>(null);
  // 换源用的「代」：+1 让 <video> 重挂一次。只指望 src 变化不够——mediaUrl 的
  // `?v=` 取的是文件 mtime，URL 没变、或者元素还停在 0×0（AV1 在 WKWebView 上
  // 就是这样，不报 error）时，WebKit 不一定重新走一遍加载流程，卡片就会永远停在
  // 「转码完成，正在打开…」。新元素一定会重新请求。
  const [mediaEpoch, setMediaEpoch] = useState(0);
  // 这条视频是否已经为「转码完成」自动换过一次源：换过还打不开就不再自动重挂，
  // 否则会和 onError 形成一个每秒重载的循环。
  const autoReloadedRef = useRef(false);
  useEffect(() => {
    setAudioOnly(false);
    setDecodeFailure(null);
    setStreamProblem(null);
    setTranscode(null);
  }, [src]);
  useEffect(() => {
    autoReloadedRef.current = false;
    setTranscode(null);
  }, [videoId]);
  // 把「播放中时长」记入学习事件日志（供仪表盘统计 / 间隔重复排期）。
  useWatchLogger(videoId, playing);
  // 「记一笔」（快捷键或笔记面板的按钮）：先暂停，写字时视频别往前跑。
  useEffect(
    () =>
      useNoteCapture.subscribe((state, previous) => {
        const request = state.request;
        if (!request || request === previous.request || request.videoId !== videoId) return;
        ref.current?.pause();
      }),
    [videoId],
  );
  // 离开/切换视频时把进度同步进库（暂停时也同步一次，见 onPause）。
  useEffect(() => {
    if (!videoId) return;
    return () => syncPlaybackProgress(videoId);
  }, [videoId]);
  // 费曼复述要录音：打开对话框时先暂停，免得麦克风把正在讲的课录进去。
  // 以挂载时的值为基准：对话框是在别的页面打开的（播放器没挂载）时，不该等视频一打开就暂停。
  const pauseRequest = usePlayer((s) => s.pauseRequest);
  const handledPauseRef = useRef(pauseRequest);
  useEffect(() => {
    if (pauseRequest === handledPauseRef.current) return;
    handledPauseRef.current = pauseRequest;
    ref.current?.pause();
  }, [pauseRequest]);
  // 父组件每次渲染都传一个新的内联回调；放进 ref，免得轮询跟着父组件重渲染一遍遍重启。
  const onTranscodedRef = useRef(onTranscoded);
  onTranscodedRef.current = onTranscoded;
  // 换到转码产物：先让外层重新取一次 mediaUrl（后端会把媒体服务里这条视频的路径
  // 指向 playable.mp4），**取完之后**再重挂 <video>。重挂太早会在注册表更新前
  // 又请求到原件，白失败一轮。
  const reopenSource = useCallback(() => {
    setDecodeFailure(null);
    const pending = onTranscodedRef.current?.();
    void Promise.resolve(pending).finally(() => {
      setMediaEpoch((epoch) => epoch + 1);
    });
  }, []);
  const remoteRef = useRef(remote);
  remoteRef.current = remote;
  // 边看边传出了问题：问媒体服务最近一次转发出了什么错，连同说明一起摆出来。
  const reportStreamProblem = useCallback(() => {
    void ipc.lanShare
      .streamProblem(videoId)
      .catch(() => null)
      .then((problem) => setStreamProblem(problem ?? ""));
  }, [videoId]);
  const reconnect = useCallback(() => {
    setStreamProblem(null);
    setDecodeFailure(null);
    const pending = remoteRef.current?.onReconnect();
    void Promise.resolve(pending).finally(() => {
      setMediaEpoch((epoch) => epoch + 1);
    });
  }, []);
  // 开始加载（或者点了播放）后一直拿不到视频信息：多半是转发那头没有数据过来。
  // 没在加载的不算（preload 没要数据、用户还没点播放时 networkState 是 IDLE）。
  const watchRemoteLoad = useCallback(
    (video: HTMLVideoElement) => {
      if (!remoteRef.current || video.readyState >= HTMLMediaElement.HAVE_METADATA) return;
      window.clearTimeout(stallTimerRef.current);
      stallTimerRef.current = window.setTimeout(() => {
        if (
          video.isConnected &&
          video.readyState < HTMLMediaElement.HAVE_METADATA &&
          video.networkState === HTMLMediaElement.NETWORK_LOADING &&
          video.error == null
        ) {
          reportStreamProblem();
        }
      }, REMOTE_STALL_MS);
    },
    [reportStreamProblem],
  );
  useEffect(() => () => window.clearTimeout(stallTimerRef.current), [src, mediaEpoch]);
  useEffect(() => {
    // 文件找不到不是编码问题，不会有转码。
    if (decodeFailure === null || decodeFailure === MISSING_VIDEO_FILE) return;
    let cancelled = false;
    let timer = 0;
    const tick = async () => {
      try {
        const status = await ipc.videos.transcodeStatus(videoId);
        if (cancelled) return;
        setTranscode(status);
        if (status.state === "done") {
          if (!autoReloadedRef.current) {
            autoReloadedRef.current = true;
            reopenSource();
          } else {
            // 已经换过一次源还是打不开：给一个能点的出口，而不是永远「正在打开」。
            setTranscode({ state: "stuck", percent: 100 });
          }
          return;
        }
      } catch {
        // 转码状态拿不到就当没有转码，不影响播放本身。
      }
      if (!cancelled) timer = window.setTimeout(tick, 1000);
    };
    void tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [decodeFailure, videoId, reopenSource]);

  const [rate, setRate] = useState(() => loadPlaybackRate(courseId));
  // 换课时换成那门课上次的倍速（和音量一样）；同一门课里换视频倍速不变。
  const rateCourseRef = useRef(courseId);
  useEffect(() => {
    if (rateCourseRef.current === courseId) return;
    rateCourseRef.current = courseId;
    setRate(loadPlaybackRate(courseId));
  }, [courseId]);
  const silenceSkip = useSilenceSkip(videoId);
  const [volume, setVolume] = useState(() => readCourseVolume(courseId) ?? 1);
  // 换课时换成那门课上次的音量；同一门课里换视频音量不变。
  const volumeCourseRef = useRef(courseId);
  useEffect(() => {
    if (volumeCourseRef.current === courseId) return;
    volumeCourseRef.current = courseId;
    setVolume(readCourseVolume(courseId) ?? 1);
  }, [courseId]);
  useEffect(() => {
    // 0 不记：静音靠静音键，下次打开这门课不该是一片寂静。
    if (volume > 0) writeCourseVolume(volumeCourseRef.current, volume);
  }, [volume]);
  const [muted, setMuted] = useState(false);
  // 字幕开关跨视频记住（#59）：画面自带硬字幕的课关一次就够，不用每个视频再关。
  const [captionsOn, setCaptionsOn] = useState(loadCaptionsEnabled);
  useEffect(() => {
    persistCaptionsEnabled(captionsOn);
  }, [captionsOn]);
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    onFullscreenChange?.(fullscreen);
  }, [fullscreen, onFullscreenChange]);
  useEffect(
    () => () => {
      onFullscreenChange?.(false);
    },
    [onFullscreenChange],
  );
  // 全屏着离开视频页（返回、换页）：放开横屏、把系统栏还回来，别把整个应用留在横屏里。
  const fullscreenRef = useRef(false);
  useEffect(() => {
    fullscreenRef.current = fullscreen;
  }, [fullscreen]);
  useEffect(
    () => () => {
      if (fullscreenRef.current) setNativeVideoFullscreen(false, false);
    },
    [],
  );
  // 控制栏可见性：桌面默认收起、悬停视频后展开；沉浸式（手机）进入时先显示一下、
  // 随后自动隐藏，之后点视频切换。
  const [controlsVisible, setControlsVisible] = useState(true);
  const [desktopControlsVisible, setDesktopControlsVisible] = useState(false);
  const hideControlsTimer = useRef<number | undefined>(undefined);
  const desktopHideTimer = useRef<number | undefined>(undefined);
  // 去黑边：状态、后台探测、stageBox 几何全在 hook 里，播放器只管把结果套到 video 上。
  const {
    cropOn,
    cropInsets,
    cropNotice,
    effectiveCrop,
    stageBox,
    toggleCrop,
    markMetadata,
    markPlayable,
  } = useVideoCrop(videoId, regionRef);
  // 黑板主题下的「视频画面」：白底课件把明暗反过来（设置 → 外观，lib/videoTone）。
  // 「自动」要把画面画进 canvas 取样，得按 CORS 加载；加载方式变了就重挂元素。
  const videoTone = useLookPrefs((s) => s.videoTone);
  const mediaCors = mediaCrossOrigin(src, videoTone);
  const mediaKey = `${src}#${mediaEpoch}#${mediaCors ?? ""}`;
  /** 挂上（或重挂）以后从第几秒放起，0 是从头。 */
  const resumeSecond = (duration: number): number => {
    const live = usePlayer.getState();
    // 跨视频跳转优先：落在本视频的 pendingSeek（课程级搜索点来的）压过断点续播。
    if (live.pendingSeek?.videoId === videoId) return Math.max(0, live.pendingSeek.ms / 1000);
    const resumable = (second: number) => Boolean(duration) && second < duration - RESUME_TAIL_GUARD;
    // 重挂（转码完成）时播放器状态还在 store 里：先恢复当前进度，别退回几秒前的 localStorage 断点。
    if (live.videoId === videoId && live.currentMs > 2 && resumable(live.currentMs / 1000)) {
      return live.currentMs / 1000;
    }
    // 断点续播：恢复上次离开的位置。
    const saved = Number(localStorage.getItem(posKey(videoId)));
    return Number.isFinite(saved) && saved > 2 && resumable(saved) ? saved : 0;
  };
  // 在线看的 B 站讲次：画面和声音分开取，由播放引擎接到 <video> 上，不给它 src。
  const streamed = isStreamSource(src);
  const qualities = useStreamSource(ref, src, {
    mountKey: mediaKey,
    startAt: resumeSecond,
    onProblem: setStreamProblem,
  });
  const toneFilter = useVideoTone(ref, { mountKey: mediaKey, insets: effectiveCrop, disabled: audioOnly || listen });
  // 暂停画面上写：停在哪一刻。换源、重挂之后不作数，继续播放、跳转就收起。
  const [writingAt, setWritingAt] = useState<{ key: string; ms: number } | null>(null);
  // 播完停在片尾：给下一讲。换源、重播、往回拖就收起。
  const [endedKey, setEndedKey] = useState<string | null>(null);
  const streamStalled =
    remote && streamProblem !== null && decodeFailure === null
      ? { kind: remote.kind, problem: streamProblem, onGiveUp: remote.onGiveUp }
      : null;
  /** 画面放不出来（解码不了、文件不在、传不过来）：说明盖满舞台，控制栏和「板书」都收起。 */
  const failed = decodeFailure !== null || streamStalled !== null;
  const writing = writingAt?.key === mediaKey && stageBox && !audioOnly && !listen ? writingAt : null;
  // 工具那一条（画面下面，字幕条的位置），写字的那层把工具放进去。
  const [inkBar, setInkBar] = useState<HTMLElement | null>(null);
  const inkOnVideo = useInkPrefs((s) => s.onVideo);
  const { data: inkMarks } = useQuery({
    queryKey: qk.slideInkMarks(videoId),
    queryFn: () => ipc.slideInk.marks(videoId),
    staleTime: Infinity,
  });
  const hasInk = (inkMarks?.length ?? 0) > 0;
  // 沉浸式（手机）单/双击判定：单击切控制栏、双击左右两侧 ±10s（中间播放/暂停）。
  const tapRef = useRef<TapState>({ t: 0 });
  const setCurrentMs = usePlayer((s) => s.setCurrentMs);
  const mobile = isMobile();
  const coverUrl = useVideoCoverUrl(videoId, mobile);
  const setDurationMs = usePlayer((s) => s.setDurationMs);
  const seekRequest = usePlayer((s) => s.seekRequest);
  // 不在这里订阅 currentMs（否则播放时整个播放器每秒重渲染 4 次）。
  // 进度由 Controls 自己订阅；字幕只在「跨段」时更新。
  const [activeSegment, setActiveSegment] = useState<TranscriptSegment>();
  const below = useCaptionPrefs((s) => s.below);
  const captionSize = useCaptionPrefs((s) => s.size);
  const [brightness, setBrightness] = useState(1);
  const [gestureHint, setGestureHint] = useState<GestureHint | null>(null);
  const gestureHintTimerRef = useRef<number | undefined>(undefined);
  // 点画面 / 空格切换播放时，画面中央闪一下播放或暂停图标（YouTube 式），key 让动画每次重播。
  const [playFlash, setPlayFlash] = useState<{ kind: "play" | "pause"; key: number } | null>(null);
  const flashPlayState = (kind: "play" | "pause") =>
    setPlayFlash((prev) => ({ kind, key: (prev?.key ?? 0) + 1 }));
  const { data: queriedSegments } = useQuery(queries.transcripts(videoId));
  // 弹幕：B 站视频才有数据（其余源后端直接返回空）。库里没有时后端会先在线
  // 抓一次并缓存，首开可能慢几秒——抓到前开关不出现，不打扰本地视频。
  const { data: queriedDanmaku } = useQuery({
    queryKey: qk.danmaku(videoId),
    queryFn: () => ipc.danmaku.list(videoId),
    staleTime: Infinity,
  });
  const danmaku = queriedDanmaku ?? EMPTY_DANMAKU;
  // 章节：控制栏在时间后面显示当前章节名；与进度条、章节面板共用同一查询缓存。
  const { data: chapters } = useQuery(queries.chapters(videoId));
  // 字幕译文：本地库里读，翻过才有。原文模式下也读，用来决定要不要出「原文/双语/译文」切换。
  const captionMode = useCaptionPrefs((s) => s.mode);
  const translationLang = useTranslationLang(queriedSegments ?? EMPTY_TRANSCRIPT_SEGMENTS);
  const { data: translations } = useQuery({
    queryKey: qk.translations(videoId, translationLang),
    queryFn: () => ipc.translation.list(videoId, translationLang),
  });
  const translationByIdx = useMemo(
    () => new Map((translations ?? []).map((row) => [row.segment_idx, row.text])),
    [translations],
  );
  const [danmakuOn, setDanmakuOn] = useState(loadDanmakuEnabled);
  // 查询 pending 时保持同一个空数组引用，避免智能倍率计划被当作“新文稿”反复重建。
  const segments = queriedSegments ?? EMPTY_TRANSCRIPT_SEGMENTS;
  const applePlaybackEngine = useMemo(usesApplePlaybackEngine, []);
  const smartRate = useSmartRate(segments, {
    resetKey: videoId,
    maxEffectiveRate: applePlaybackEngine ? APPLE_MAX_PLAYBACK_RATE : undefined,
  });
  // 精华压缩版：水分段快放或跳过（优先级：跳过 > 快放 > 智能倍速）。
  // 传入有效倍速：基础倍速已经比快放档快时，快放档不能把它降下来。
  const highlights = useHighlights(videoId, {
    maxRate: applePlaybackEngine ? APPLE_MAX_PLAYBACK_RATE : undefined,
    baseRate: applePlaybackEngine
      ? Math.min(APPLE_MAX_PLAYBACK_RATE, rate * smartRate.multiplier)
      : rate * smartRate.multiplier,
  });
  const playbackTools = usePlayerTools(ref, videoId, segments, chapters ?? EMPTY_CHAPTERS);
  const { rateFor: highlightRateFor, mode: highlightMode, segments: highlightSegments } = highlights;
  const effectiveRate = applePlaybackEngine
    ? Math.min(APPLE_MAX_PLAYBACK_RATE, rate * smartRate.multiplier)
    : rate * smartRate.multiplier;
  // 字幕跳转用：始终持有按 start_ms 排好序的最新分句，供键盘处理器读取（避免闭包过期）。
  const sortedSegments = useMemo(
    () => [...segments].sort((a, b) => a.start_ms - b.start_ms),
    [segments],
  );
  const segmentsRef = useRef<typeof segments>([]);
  useEffect(() => {
    segmentsRef.current = sortedSegments;
  }, [sortedSegments]);

  const chinese = useMemo(
    () => defaultTranslationLang(segments.slice(0, 30).map((s) => s.text)) === "en",
    [segments],
  );
  const english = useCaptionTranslation(videoId, segments, captionsOn, () => setCaptionsOn(true));
  const captionVisible = captionsOn && segments.length > 0;
  const translated = activeSegment ? translationByIdx.get(activeSegment.segment_idx) : undefined;
  const mode = translationByIdx.size || english.enabled ? captionMode : "original";
  // 画面放不出来时没有字幕可看，条也收起：手机上舞台矮，说明和「重新连接」要用上那几十像素。
  const captionHeight = captionVisible && below && !failed ? stripHeight(CAPTION_SIZE_SCALE[captionSize], mode === "bilingual") : undefined;
  const caption = mode === "translation" ? translated ?? "" : activeSegment?.text ?? "";

  const syncCaption = useCallback(
    (ms: number) => {
      const next = nextSegmentIndex(sortedSegments, ms);
      const prev = sortedSegments[next - 1];
      const active = prev && ms < prev.end_ms ? prev : undefined;
      setActiveSegment(active);
      return Math.min(active?.end_ms ?? Infinity, sortedSegments[next]?.start_ms ?? Infinity);
    },
    [sortedSegments],
  );
  useMediaBoundary(ref, captionVisible ? syncCaption : null, mediaKey);

  useLayoutEffect(() => {
    // 转码完成 / 换视频会重挂 <video>，属性要重新补上。
    ref.current?.setAttribute("webkit-playsinline", "true");
  }, [mediaKey]);

  // 跟踪控制栏高度，供字幕避让（控制栏内容/换行时高度会变）。
  useEffect(() => {
    const el = controlsRef.current;
    if (!el) return;
    const update = () => setControlsHeight(el.offsetHeight);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const seekBeforeMount = useRef(seekRequest);
  useEffect(() => {
    if (!ref.current || !seekRequest) return;
    // 教材的页码（虚拟时间）不是这个视频的某一秒：别把视频拖到一万亿毫秒以后。
    if (isDocumentMs(seekRequest.ms)) return;
    ref.current.currentTime = seekRequest.ms / 1000;
    // 还没读到视频信息就又点了别处（边看边传时要等一两秒）：以后点的为准。
    const { pendingSeek } = usePlayer.getState();
    if (seekRequest !== seekBeforeMount.current && pendingSeek?.videoId === videoId) {
      usePlayer.setState({ pendingSeek: { ...pendingSeek, ms: seekRequest.ms } });
    }
  }, [seekRequest, videoId]);


  // 转码完成 / 换视频会按 key 重挂 <video>，新元素回到默认音量；这些状态变化也要
  // 重新应用，否则用户静音后会突然出声。
  useEffect(() => {
    if (!ref.current) return;
    applyVolume(ref.current, volume, muted);
  }, [muted, volume, mediaKey]);

  const isIosImmersive = immersive && isIOS();

  // 视频全屏：CSS 把播放器铺满视口（盖住应用其它 UI），同时让窗口铺满物理屏幕，
  // 视觉上就是纯视频全屏，而非「程序全屏」。WKWebView 不支持元素级全屏，所以走这套。
  // Android：WebView 里的 CSS 铺满只是竖着放大（像短视频），窗口全屏在手机上也不转屏。
  // 交给原生：横向的视频转成横屏，同时收起状态栏和导航栏；退出时放开方向、系统栏回来。
  const setVideoFullscreen = async (next: boolean) => {
    setFullscreen(next);
    const video = ref.current;
    const landscape = next && wantsLandscapeFullscreen(video?.videoWidth ?? 0, video?.videoHeight ?? 0);
    setNativeVideoFullscreen(next, landscape);
    try {
      await getCurrentWindow().setFullscreen(next);
    } catch {
      // 窗口全屏失败也无妨：CSS 覆盖已让视频铺满当前窗口。
    }
  };

  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") void setVideoFullscreen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
     
  }, [fullscreen]);

  const toggleFullscreen = () => void setVideoFullscreen(!fullscreen);

  // 画中画：视频弹成系统小窗，切去别的窗口 / App 也能接着看。纯音频没有画面，不出。
  const pip = usePictureInPicture(ref, mediaKey);
  const pipAvailable = pip.supported && !audioOnly;
  const [pipError, setPipError] = useState(false);
  useEffect(() => {
    if (!pipError) return;
    const timer = window.setTimeout(() => setPipError(false), 4000);
    return () => window.clearTimeout(timer);
  }, [pipError]);
  const togglePip = () => {
    const video = ref.current;
    if (!video || !pipAvailable) return;
    // 全屏铺满时先退出来：小窗弹出去以后，留一块全屏黑底没有意义。
    if (!pip.active && fullscreen) void setVideoFullscreen(false);
    setPip(video, !pip.active).catch(() => setPipError(true));
  };

  // 迷你播放器：正在放的时候离开视频页（播放器被卸掉），交给角落的小窗接着放；
  // 回到这个视频时（点小窗、点面包屑、从课程页重新打开都算）从小窗放到的地方接着放。
  // 交接只看「卸掉那一刻在不在放」：暂停着离开就是不想听了。
  const handoffRef = useRef({ playing, rate: effectiveRate, volume, muted, src, videoId, courseId, title });
  useEffect(() => {
    handoffRef.current = { playing, rate: effectiveRate, volume, muted, src, videoId, courseId, title };
  });
  const lastMsRef = useRef(0);
  useEffect(
    () =>
      usePlayer.subscribe((state) => {
        lastMsRef.current = state.currentMs;
      }),
    [],
  );
  useEffect(() => {
    const mini = useMiniPlayer.getState();
    const session = mini.session;
    if (!session) return;
    if (session.videoId === videoId) {
      usePlayer.getState().requestOpenAt(videoId, session.ms, { autoplay: session.playing });
    }
    mini.close();
  }, [videoId]);
  useEffect(
    () => () => {
      const live = handoffRef.current;
      if (!live.playing || !live.src || !loadMiniPlayerEnabled()) return;
      useMiniPlayer.getState().open({
        videoId: live.videoId,
        courseId: live.courseId,
        title: live.title,
        src: live.src,
        ms: lastMsRef.current,
        playing: true,
        rate: live.rate,
        volume: Math.min(1, live.volume),
        muted: live.muted,
      });
    },
    [],
  );

  // 后台播放（设置 → 学习 → 播放）：切到别的 App、熄屏时接着放。Android 要原生撑着
  // WebView、起媒体通知，这里报在不在放（lib/backgroundPlayback）。
  useBackgroundPlayback(ref, title, playing, listen);
  useEffect(() => {
    if (!listen || !ref.current) return;
    return suspendPicture(ref.current);
  }, [listen, mediaKey]);
  const backgroundPlayback = useBackgroundPlaybackEnabled();

  // iPhone / iPad 为了让画中画小窗在回到主屏后继续放，App 声明了后台播放；代价是切走时
  // 视频也不再被系统停掉。没进小窗的视频在切走时照旧暂停，免得揣着手机还在出声。
  // 纯音频课（播客、录音）本来就是拿来「边走边听」的，留着接着放；开了「后台播放」也不停。
  useEffect(() => {
    if (!isIOS()) return;
    const onVisibility = () => {
      const video = ref.current;
      if (document.visibilityState !== "hidden" || !video || video.paused) return;
      if (pip.active || audioOnly || backgroundPlayback) return;
      video.pause();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [pip.active, audioOnly, backgroundPlayback]);

  // 沉浸式（手机）控制栏：默认显示，播放 3 秒后自动隐藏；点视频切换显隐；暂停时常显。
  // 倍速 / 设置菜单开着时不收控制栏（窄屏的设置面板挂在 body 上，不在 controlsRef 里）。
  function playerMenuOpen() {
    return document.querySelector("[data-player-menu]") != null;
  }
  function clearHideTimer() {
    if (hideControlsTimer.current) window.clearTimeout(hideControlsTimer.current);
  }
  function clearDesktopHideTimer() {
    if (desktopHideTimer.current) window.clearTimeout(desktopHideTimer.current);
  }
  function scheduleHideControls() {
    clearHideTimer();
    if (!immersive) return;
    hideControlsTimer.current = window.setTimeout(() => {
      if (
        ref.current &&
        !ref.current.paused &&
        !controlsRef.current?.contains(document.activeElement) &&
        !playerMenuOpen()
      ) {
        setControlsVisible(false);
      }
    }, 3000);
  }
  function revealControls() {
    setControlsVisible(true);
    scheduleHideControls();
  }
  function toggleControls() {
    if (controlsVisible) {
      clearHideTimer();
      setControlsVisible(false);
    } else {
      revealControls();
    }
  }
  function clearTapTimer() {
    if (tapRef.current.timer) window.clearTimeout(tapRef.current.timer);
    tapRef.current = { t: 0 };
  }
  function revealGestureHint(kind: "brightness" | "volume" | "scrub", value: number) {
    setGestureHint({ kind, value });
    if (gestureHintTimerRef.current) window.clearTimeout(gestureHintTimerRef.current);
    gestureHintTimerRef.current = window.setTimeout(() => setGestureHint(null), 650);
  }
  // 沉浸式（手机）点视频：区分单/双击。单击延后 240ms 才切控制栏，期间若来第二击则
  // 判为双击——按落点在视频左/中/右执行 后退10s / 播放暂停 / 前进10s。桌面不走这套。
  function handleStageTap(event: React.MouseEvent<HTMLDivElement>) {
    if (!immersive) return;
    const now = Date.now();
    const prev = tapRef.current;
    if (now - prev.t < TAP_DELAY_MS) {
      if (prev.timer) window.clearTimeout(prev.timer);
      tapRef.current = { t: 0 };
      const video = ref.current;
      if (!video) return;
      const rect = regionRef.current?.getBoundingClientRect();
      const zone = rect && rect.width ? (event.clientX - rect.left) / rect.width : 0.5;
      if (zone < 0.4) {
        video.currentTime = Math.max(0, video.currentTime - 10);
        revealControls();
      } else if (zone > 0.6) {
        video.currentTime = video.currentTime + 10;
        revealControls();
      } else if (video.paused) {
        void video.play();
        flashPlayState("play");
      } else {
        video.pause();
        flashPlayState("pause");
      }
      return;
    }
    const timer = window.setTimeout(() => {
      tapRef.current = { t: 0 };
      toggleControls();
    }, TAP_DELAY_MS);
    tapRef.current = { t: now, timer };
  }
  // 菜单开着、焦点在控制栏里、指针停在控制栏上时都不收：用户正在操作它。
  function desktopControlsBusy() {
    const controls = controlsRef.current;
    if (!controls) return false;
    return (
      controls.contains(document.activeElement) ||
      playerMenuOpen() ||
      controls.matches(":hover")
    );
  }
  function revealDesktopControls() {
    if (immersive) return;
    clearDesktopHideTimer();
    setDesktopControlsVisible(true);
    // 播放中鼠标停住不动一会儿就收起；暂停时只要鼠标还在画面上就一直显示。
    desktopHideTimer.current = window.setTimeout(() => {
      if (ref.current && !ref.current.paused && !desktopControlsBusy()) {
        setDesktopControlsVisible(false);
      }
    }, DESKTOP_IDLE_HIDE_MS);
  }
  function scheduleDesktopHideControls() {
    if (immersive) return;
    clearDesktopHideTimer();
    desktopHideTimer.current = window.setTimeout(() => {
      if (!controlsRef.current?.contains(document.activeElement) && !playerMenuOpen()) {
        setDesktopControlsVisible(false);
      }
    }, 80);
  }
  // 桌面点画面：单击播放 / 暂停，双击全屏（两次单击一来一回抵消，和 YouTube 一样）。
  // 字幕框、弹幕高峰点等自己就是按钮，点它们不算点画面。
  function isStageSurface(target: EventTarget | null) {
    const el = target as HTMLElement | null;
    return !el?.closest("button, input, [role='menu'], a, .ca-pause-board");
  }
  function handleDesktopStageClick(event: React.MouseEvent<HTMLDivElement>) {
    if (!isStageSurface(event.target)) return;
    const video = ref.current;
    if (!video) return;
    if (video.paused) {
      void video.play();
      flashPlayState("play");
    } else {
      video.pause();
      flashPlayState("pause");
    }
  }
  function handleDesktopStageDoubleClick(event: React.MouseEvent<HTMLDivElement>) {
    if (!isStageSurface(event.target)) return;
    toggleFullscreen();
  }

  function revealControlsForKeyboard() {
    clearHideTimer();
    clearDesktopHideTimer();
    if (immersive) setControlsVisible(true);
    else setDesktopControlsVisible(true);
  }

  function handleControlsBlur(event: React.FocusEvent<HTMLDivElement>) {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    if (immersive) scheduleHideControls();
    else scheduleDesktopHideControls();
  }

  useEffect(() => {
    if (!immersive) {
      setDesktopControlsVisible(false);
      clearHideTimer();
      clearDesktopHideTimer();
      return;
    }
    // 沉浸式：进入时先显示一下让用户知道有控制栏，2.5s 后自动收起（无论是否在播放）。
    setControlsVisible(true);
    clearHideTimer();
    hideControlsTimer.current = window.setTimeout(
      () => setControlsVisible(false),
      2500,
    );
    return clearHideTimer;
     
  }, [immersive]);

  useEffect(
    () => () => {
      clearHideTimer();
      clearDesktopHideTimer();
      clearTapTimer();
      if (gestureHintTimerRef.current) window.clearTimeout(gestureHintTimerRef.current);
    },
    [],
  );

  const iosGestures = useIosGestures({
    enabled: isIosImmersive,
    videoRef: ref,
    tapRef,
    rate,
    volume,
    brightness,
    setBrightness,
    setVolume,
    setMuted,
    setGestureHint,
    revealGestureHint,
    revealControls,
    toggleControls,
    toggleFullscreen,
  });
  const gestureRef = iosGestures.gestureRef;

  useEffect(() => {
    // 智能倍速是在用户选的倍速之上叠加的倍率，所以这里生效的是两者之积。
    const video = ref.current;
    if (!video || gestureRef.current?.longPressActive) return;
    // 正在快放水分段：倍速由 onTimeUpdate 按段决定，这里不去改回来。
    const override = highlightRateFor(video.currentTime * 1000);
    // 媒体资源加载会把 playbackRate 还原为 defaultPlaybackRate；两者一起更新，
    // 切到目标倍速相同的新视频时也不会悄悄掉回 1x。
    video.defaultPlaybackRate = effectiveRate;
    // 任何倍速（含长按 2x）都保持变速不变调，否则音调会明显升高。
    video.preservesPitch = true;
    const target = override ?? effectiveRate;
    if (video.playbackRate !== target) video.playbackRate = target;
    // highlightRateFor 读的是 ref，档位 / 段落变化时跟着 mode、segments 重新套一次。
  }, [effectiveRate, gestureRef, src, highlightMode, highlightSegments, highlightRateFor]);

  const keyScanRef = usePlayerKeyboard(ref, segmentsRef, {
    videoId,
    flashPlayState,
    setGestureHint,
    setMuted,
    setVolume,
    volume,
    revealVolumeHint: (value) => revealGestureHint("volume", value),
    setCaptionsOn,
    toggleFullscreen,
    stepLoop: () => playbackTools.applyLoop("step"),
    togglePip,
  });

  const playbackControlsVisible = !writing && (immersive ? controlsVisible : desktopControlsVisible);
  // 桌面播放中控制栏因鼠标静止收起后，指针也一起藏起来，别在画面中间晃。
  const hideCursor = !immersive && playing && !desktopControlsVisible;

  return (
    <div
      data-video-player=""
      data-video-fullscreen={fullscreen ? "" : undefined}
      data-strip={captionHeight && !writing ? "" : undefined}
      // iPadOS / WKWebView：长按视频会弹系统「复制 / 存储到照片」菜单并给画面套蓝框。
      // CSS 已把播放器表面设为不可选，这里再拦掉 contextmenu 兜一层；只作用于播放器，
      // 文稿、输入框等正文区不受影响。
      onContextMenu={(event) => event.preventDefault()}
      className={`flex flex-col ${
        fullscreen
          ? "fixed inset-0 z-50 bg-black"
          : "relative h-full min-h-0 bg-transparent"
      }`}
    >
      <div
        ref={regionRef}
        data-vt-stage=""
        data-tour="player-stage"
        aria-label={t("videoPlayer.stage")}
        tabIndex={0}
        onFocus={revealControlsForKeyboard}
        onClick={
          immersive ? (!isIosImmersive ? handleStageTap : undefined) : handleDesktopStageClick
        }
        onDoubleClick={!immersive ? handleDesktopStageDoubleClick : undefined}
        onMouseEnter={!immersive ? revealDesktopControls : undefined}
        onMouseMove={!immersive ? revealDesktopControls : undefined}
        onMouseLeave={!immersive ? scheduleDesktopHideControls : undefined}
        className={`relative flex min-h-0 w-full min-w-0 flex-1 items-center justify-center overflow-hidden ${
          fullscreen ? "bg-black" : audioOnly ? "bg-[var(--surface-stage)]" : "bg-[var(--surface-stage)]"
        } ${hideCursor ? "cursor-none" : ""}`}
      >
        <div
          className="relative overflow-hidden"
          style={
            stageBox
              ? { width: stageBox.width, height: stageBox.height }
              : { width: "100%", height: "100%" }
          }
        >
          <video
            // 转码完成 / 换视频时整块重挂：同一个元素在失败状态上只改 src，WKWebView
            // 有时不会重新走加载流程（见 mediaEpoch 的注释）。
            key={mediaKey}
            ref={ref}
            // 本地媒体服务带 CORS 头：以 CORS 方式加载，音量调过 100% 时才能接进 Web Audio 放大，
            // 「视频画面：自动」才能取样（见 useVideoTone）。
            crossOrigin={mediaCors}
            aria-label={t("videoPlayer.player")}
            data-theme-heavy=""
            src={streamed ? undefined : src}
            poster={mobile ? (coverUrl ?? TRANSPARENT_POSTER) : undefined}
            playsInline
            disablePictureInPicture
            // 套了变暗滤镜时元素自己不铺底：滤镜连底色一起反，黑底会变成两条亮边；
            // 后面的舞台本来就是这个底色。
            className={`h-full w-full object-contain ${
              toneFilter
                ? "bg-transparent"
                : fullscreen
                  ? "bg-black"
                  : "bg-[var(--surface-stage)]"
            } ${isIosImmersive ? "pointer-events-none" : ""}`}
            // 提升到独立 GPU 合成层：暂停后让这一帧留在自己的层上，减少回退到
            // 「栅格化再缩放」的软化；backface-visibility 进一步固定层、避免半像素抖动。
            style={{
              ...(stageBox ? cropStyle(stageBox, effectiveCrop) : {}),
              transform: "translateZ(0)",
              willChange: "transform",
              backfaceVisibility: "hidden",
              // A no-op filter still creates extra compositing work for video frames.
              visibility: listen ? "hidden" : undefined,
              filter: stageFilter(toneFilter, brightness),
            }}
            // 一开始跳转就把时间改成目标位置，不等跳转完成：没缓冲到的位置要先拉一段数据，
            // Android 上常要一两秒，这期间进度条会弹回原处、时间还是旧的，此时点「标记起点」
            // 记下的也是旧时间。所有跳转（拖进度条、快进快退、点章节 / 文稿）都经过这里。
            onSeeking={(event) => {
              setWritingAt(null);
              setEndedKey(null);
              setCurrentMs(Math.floor(event.currentTarget.currentTime * 1000));
              // 用户自己选了位置：跳过档这一帧不要把他弹走（连按后退才退得回去）。
              highlights.noteSeek();
            }}
            // 停着的时候拖到片尾、系统播放器放完了回来，都没有 ended 事件。
            onSeeked={(event) => {
              if (event.currentTarget.ended) setEndedKey(mediaKey);
            }}
            onTimeUpdate={(event) => {
              // 精华版跳过档、跳停顿：落在要跳的区间里就直接跃过去，跳完这一轮不再按旧位置记进度。
              if (highlights.handleTimeUpdate(event.currentTarget)) return;
              if (silenceSkip.handleTimeUpdate(event.currentTarget)) return;
              // 区间复读：越过终点就回到起点（定时「本章结束」也在这里判）。
              if (playbackTools.handleTimeUpdate(event.currentTarget)) return;
              const t = event.currentTarget.currentTime;
              // 长按快进时播放器的 playbackRate 由手势直接改，这时别去抢。
              if (!keyScanRef.current?.engaged && !gestureRef.current?.longPressActive) {
                smartRate.update(t * 1000, rate);
                // 精华版快放档：进出水分段时切倍速（只改播放器的有效倍速，不动用户选的基础倍速）。
                const target = highlights.rateFor(t * 1000) ?? effectiveRate;
                if (Math.abs(event.currentTarget.playbackRate - target) > 0.01) {
                  event.currentTarget.playbackRate = target;
                }
              }
              setCurrentMs(Math.floor(t * 1000));
              // 每 5 秒（或回退时）记录一次进度，避免频繁写 localStorage。
              if (Math.abs(t - lastSavedRef.current) >= 5) {
                lastSavedRef.current = t;
                const dur = event.currentTarget.duration;
                if (dur && t > dur - RESUME_TAIL_GUARD) {
                  // 看到尾部：记成整段时长（= 已看完）。以前是删掉记录，于是「已看完」
                  // 角标和仪表盘完成度反而永远不出现——看完一讲把它算成没看。
                  // 续播那边本来就会跳过尾部附近的位置，不会再从末尾开始播。
                  writePlaybackPosition(videoId, dur);
                } else if (t > 2) {
                  writePlaybackPosition(videoId, t);
                }
              }
            }}
            onLoadStart={(event) => watchRemoteLoad(event.currentTarget)}
            onEnded={(event) => {
              if (!playbackTools.handleEnded(event.currentTarget)) setEndedKey(mediaKey);
            }}
            onError={(event) => {
              window.clearTimeout(stallTimerRef.current);
              // 播放引擎自己会报（useStreamSource），也没有文件可以查编码。
              if (streamed) return;
              // code 4 = MEDIA_ERR_SRC_NOT_SUPPORTED：这类失败九成是编码问题，
              // 问一下后端这条片到底是什么编码，好让提示能落地。文件不在了（媒体服务回 404）
              // WebView 也报 code 4，后端会答 MISSING_VIDEO_FILE，卡片改说「找不到文件」。
              const code = event.currentTarget.error?.code;
              if (remote && code !== 1 /* MEDIA_ERR_ABORTED */) {
                // 边看边传：先看转发有没有出过错（连不上电脑、对方回了错误码）。有的话是连接的问题，
                // 不是编码；网络错误（code 2）也一样。都不是再按解码失败处理（会请电脑转一份 H.264）。
                void ipc.lanShare
                  .streamProblem(videoId)
                  .catch(() => null)
                  .then((problem) => {
                    if (problem || code === 2 /* MEDIA_ERR_NETWORK */) {
                      setStreamProblem(problem ?? "");
                      return;
                    }
                    setDecodeFailure("");
                    void ipc.videos
                      .codec(videoId)
                      // 边看边传本来就没有本机文件，「文件不在」在这里不算数。
                      .then((codec) => setDecodeFailure(codec && codec !== MISSING_VIDEO_FILE ? codec : "unknown"))
                      .catch(() => setDecodeFailure("unknown"));
                  });
                return;
              }
              if (code !== 4 && event.currentTarget.error != null) return;
              setDecodeFailure("");
              void ipc.videos
                .codec(videoId)
                .then((codec) => setDecodeFailure(codec ?? "unknown"))
                .catch(() => setDecodeFailure("unknown"));
            }}
            onLoadedMetadata={(event) => {
              const video = event.currentTarget;
              window.clearTimeout(stallTimerRef.current);
              setStreamProblem(null);
              // 记录视频固有比例，去黑边的 stageBox 要靠它做等比缩放。
              markMetadata(video.videoWidth, video.videoHeight);
              setAudioOnly(video.videoWidth === 0 && video.videoHeight === 0);
              // 有画面轨却解出来 0×0：WKWebView 遇到不支持的编码（AV1、hev1 封装的 HEVC）
              // 就是这样，不是纯音频。问一下编码把原因说出来，别退化成「音频」卡片。
              if (video.videoWidth === 0 && video.videoHeight === 0) {
                void ipc.videos
                  .codec(videoId)
                  .then((codec) => {
                    if (codec) setDecodeFailure(codec);
                  })
                  .catch(() => undefined);
              }
              // 某些 WebKit 版本在资源加载后才重置速率；metadata 到达时再兜底应用一次。
              video.defaultPlaybackRate = effectiveRate;
              video.playbackRate = effectiveRate;
              // 重挂后的元素可能已经把音量重置成默认值，metadata 到了再兜一次。
              applyVolume(video, volume, muted);
              setDurationMs(Math.floor(video.duration * 1000));
              // 记录总时长，供首页显示「时长 + 进度条」（DB 里 duration_ms 常为空）。
              if (Number.isFinite(video.duration) && video.duration > 0) {
                writePlaybackDuration(videoId, video.duration);
              }
              const pending = usePlayer.getState().pendingSeek;
              const start = resumeSecond(video.duration);
              if (start > 0 || pending?.videoId === videoId) video.currentTime = start;
              if (pending?.videoId === videoId) {
                usePlayer.getState().clearPendingSeek();
                if (pending.autoplay) void video.play().catch(() => undefined);
              } else if (start > 0) {
                lastSavedRef.current = start;
              }
            }}
            // 缓冲够起播了才放黑边探测进场：那一趟解码不该和首帧抢磁盘。
            onCanPlay={markPlayable}
            onPlay={(event) => {
              if (isAndroid() && fallbackVideo.current !== event.currentTarget && preferNative(readEngine(), source)) {
                openNative(event.currentTarget);
                return;
              }
              setPlaying(true);
              setWritingAt(null);
              setEndedKey(null);
              scheduleHideControls();
              watchRemoteLoad(event.currentTarget);
            }}
            onPause={(event) => {
              setPlaying(false);
              setControlsVisible(true);
              clearHideTimer();
              const t = event.currentTarget.currentTime;
              const dur = event.currentTarget.duration;
              if (t > 2) {
                // 尾部附近按「看完」记（同 onTimeUpdate）。
                const saved = dur && t > dur - RESUME_TAIL_GUARD ? dur : t;
                writePlaybackPosition(videoId, saved);
                lastSavedRef.current = saved;
              }
              // 暂停是同步进库的好时机：完成度以库里那份为准。
              syncPlaybackProgress(videoId);
            }}
            onVolumeChange={(event) => {
              // 放大时元素音量是 1、真正的倍数在 Web Audio 里：别拿元素的 1 盖掉 150%。
              if (!isBoosted(event.currentTarget)) setVolume(event.currentTarget.volume);
              setMuted(event.currentTarget.muted);
            }}
          />
          {(audioOnly || listen) && <AudioStage playing={playing} />}
          {/* 笔迹叠在画面上，字幕、弹幕、按钮都在它上面。画中画弹出去时画面不在这里。 */}
          {hasInk && inkOnVideo && stageBox && !writing && !audioOnly && !listen && !pip.active && (
            <StageInk
              videoRef={ref}
              videoId={videoId}
              mountKey={mediaKey}
              box={stageBox}
              crop={effectiveCrop}
              filter={stageFilter(toneFilter, brightness)}
            />
          )}
          {writing && stageBox && (
            <StageInkWriter
              key={writing.ms}
              videoRef={ref}
              videoId={videoId}
              atMs={writing.ms}
              box={stageBox}
              crop={effectiveCrop}
              filter={stageFilter(toneFilter, brightness)}
              bar={inkBar}
              onLeave={() => {
                setWritingAt(null);
                if (fullscreen) void setVideoFullscreen(false);
              }}
              onDone={() => {
                setWritingAt(null);
                regionRef.current?.focus({ preventScroll: true });
              }}
            />
          )}
          {pip.active && <PipStage onReturn={togglePip} />}
          {pipError && <StageNotice align="center">{t("videoPlayer.pipFailed")}</StageNotice>}
          {!listen && !writing && danmakuOn && danmaku.length > 0 && (
            <DanmakuOverlay entries={danmaku} videoRef={ref} />
          )}
          {isIosImmersive && (
            <div
              aria-label={t("videoPlayer.gestureLayer")}
              className="absolute inset-0 z-10"
              {...iosGestures.handlers}
              style={{ touchAction: "none" }}
            />
          )}
          {smartRate.notice && <StageNotice align="right">{smartRate.notice}</StageNotice>}
          {playbackTools.notice && !silenceSkip.notice && !highlights.notice && (
            <StageNotice align="center">{playbackTools.notice}</StageNotice>
          )}
          {silenceSkip.notice && !highlights.notice && (
            <StageNotice align="center">{silenceSkip.notice}</StageNotice>
          )}
          {highlights.notice && (
            <StageActionNotice
              text={highlights.notice.text}
              actionLabel={highlights.notice.actionLabel}
              onAction={highlights.notice.onAction}
              onDismiss={highlights.dismissNotice}
            />
          )}
          {gestureHint && <GestureHintOverlay hint={gestureHint} />}
          {playFlash && (
            <PlayFlash key={playFlash.key} kind={playFlash.kind} onDone={() => setPlayFlash(null)} />
          )}
          {cropNotice && (
            <div className="pointer-events-none absolute inset-x-4 top-6 z-20 mx-auto w-fit max-w-full whitespace-pre-line rounded-lg bg-[var(--surface-stage-overlay)] px-3 py-1.5 text-center text-xs font-medium leading-relaxed text-white">
              {cropNotice}
            </div>
          )}
          <ChapterFeynmanPrompt videoId={videoId} chapters={chapters} />
        </div>
        {decodeFailure !== null ? (
          <DecodeFailureCard
            codec={decodeFailure}
            transcode={transcode}
            onRetryTranscode={() => {
              void ipc.videos.startTranscode(videoId).then(setTranscode).catch(() => undefined);
            }}
            onReopen={reopenSource}
            onOpenNative={
              isAndroid() && decodeFailure && decodeFailure !== MISSING_VIDEO_FILE && preferNative(readEngine(), source)
                ? () => {
                    if (ref.current) openNative(ref.current);
                  }
                : undefined
            }
          />
        ) : streamStalled ? (
          <StreamStalledCard {...streamStalled} onReconnect={reconnect} />
        ) : null}
        {/* 「板书」按钮和小黑板贴着画面的右上角，但不放进上面那个框里：框裁掉超出画面的东西（去黑边要用），
            而窄窗口里画面矮、下面空着一大片黑边，黑板得能往下长。 */}
        {!writing && !failed && (
          <div
            className="ca-pause-layer"
            style={
              stageBox
                ? ({
                    top: `calc(50% - ${stageBox.height / 2}px)`,
                    left: `calc(50% - ${stageBox.width / 2}px)`,
                    width: stageBox.width,
                    "--frame-h": `${stageBox.height}px`,
                  } as React.CSSProperties)
                : undefined
            }
          >
            <PauseBoard
              videoId={videoId}
              playing={playing}
              onWrite={
                audioOnly || listen || pip.active
                  ? undefined
                  : () => {
                      const video = ref.current;
                      if (video?.paused) setWritingAt({ key: mediaKey, ms: Math.floor(video.currentTime * 1000) });
                    }
              }
            />
          </div>
        )}
        {endedKey === mediaKey && !writing && !failed && !pip.active && (
          <NextLecture videoId={videoId} bottom={controlsHeight + 8} />
        )}
        {/* 字幕定位相对「舞台」区域（含黑边），因此可拖到整个舞台内任意处，不限于视频画面框。
            控制栏悬浮遮住舞台底部 controlsHeight 像素：字幕**常年**避开该占位区，
            而不是等控制栏可见才躲——否则每次唤出控制栏都先盖住字幕、等过渡完才让开，
            字幕还会随控制栏出没上下跳。 */}
        {/* 只按 captionsOn 挂载（不按 caption），换句时不卸载重挂——避免重挂时先以 0 高度
            算出最小字号、量到真实高度后再瞬间变大的跳变。空文本时组件内部返回 null。 */}
        {captionVisible && !below && !writing && (
          <CaptionOverlay
            text={caption}
            translation={translated}
            mode={mode}
            containerRef={regionRef}
            bottomInset={controlsHeight}
          />
        )}
      </div>
      <div
        ref={controlsRef}
        style={{ bottom: captionHeight && `calc(${captionHeight} + var(--strip-safe-bottom, 0px))` }}
        // 写字时整块拿掉：收起来的控制栏也占着画面下沿，那里就写不上字。
        // 放不出来时也拿掉，把地方让给说明；全屏时留着，不然退不出来。
        // 菜单打开时抬高一层，免得被画面上的「板书」按钮压住。
        className={writing || (failed && !fullscreen) ? "hidden" : "absolute inset-x-0 bottom-0 z-10 has-[[data-player-menu]]:z-30 has-[[data-player-tip]]:z-30"}
        onMouseEnter={!immersive ? revealDesktopControls : undefined}
        onMouseLeave={!immersive ? scheduleDesktopHideControls : undefined}
        onPointerDown={immersive ? () => revealControls() : undefined}
      >
        {/* 托底渐变：只在控制栏唤出时出现，保证白色按钮在任何画面上都读得清（功能性，不是装饰）。 */}
        <div
          aria-hidden="true"
          data-allow-gradient=""
          className={`ca-player-scrim pointer-events-none transition-opacity duration-200 ${
            playbackControlsVisible ? "opacity-100" : "opacity-0"
          }`}
        />
        {/* 进度条在上、按钮行在下（YouTube / B 站布局）：桌面悬停浮现，沉浸式随点按显隐。 */}
        <div
          aria-label={t("videoPlayer.controls")}
          aria-hidden={!playbackControlsVisible}
          inert={playbackControlsVisible ? undefined : true}
          onFocusCapture={revealControlsForKeyboard}
          onBlurCapture={handleControlsBlur}
          onClick={immersive ? (e) => e.stopPropagation() : undefined}
          className={`relative transition-opacity duration-200 ${
            playbackControlsVisible ? "opacity-100" : "pointer-events-none opacity-0"
          }`}
        >
          {isAndroid() && failedNative === src && <div role="status" className="text-center text-xs text-white">{t("videoPlayer.nativeFailed")}</div>}
          <ProgressBar
            videoId={videoId}
            skipRanges={silenceSkip.ranges}
            highlightSegments={highlights.mode === "off" ? undefined : highlights.segments}
            danmaku={danmakuOn ? danmaku : undefined}
            loop={playbackTools.loop}
            onSeek={(ms) => {
              if (ref.current) ref.current.currentTime = ms / 1000;
            }}
          />
          <div className="ca-player-controls-shell">
            <Controls
              playing={playing}
              rate={rate}
              effectiveRate={effectiveRate}
              volume={volume}
              muted={muted}
              captionsOn={captionsOn}
              smartRate={smartRate.enabled}
              smartRateAvailable={smartRate.available}
              skipSilence={silenceSkip.enabled}
              skipSilenceAvailable={silenceSkip.available}
              skipSilenceLoading={silenceSkip.loading}
              skipRanges={silenceSkip.ranges}
              // 还没有文稿就没什么可标的：整节不显示，别让用户点了生成才收到一条失败提示。
              highlights={
                segments.length > 0
                  ? {
                      available: highlights.available,
                      generating: highlights.generating,
                      generateError: highlights.generateError,
                      mode: highlights.mode,
                      strength: highlights.strength,
                      savedMs: highlights.savedMs(effectiveRate),
                      onGenerate: highlights.generate,
                    }
                  : undefined
              }
              cropOn={cropOn}
              cropInsets={cropInsets}
              fullscreen={fullscreen}
              pipAvailable={pipAvailable}
              pip={pip.active}
              danmakuAvailable={danmaku.length > 0}
              danmakuOn={danmakuOn}
              hasInk={hasInk}
              qualities={qualities}
              translationAvailable={translationByIdx.size > 0 || english.enabled}
              chineseEnglish={chinese && translationLang === "en"}
              english={chinese ? english : undefined}
              chapters={chapters}
              hasSentences={segments.length > 0}
              loop={playbackTools.loop}
              sleep={playbackTools.sleep}
              sentencePause={playbackTools.sentencePause}
              onLoop={playbackTools.applyLoop}
              onSleep={playbackTools.applySleep}
              onToggleSentencePause={playbackTools.toggleSentencePause}
              onToggleCrop={toggleCrop}
              onToggleCaptions={() => setCaptionsOn((on) => !on)}
              onToggleDanmaku={() => {
                const next = !danmakuOn;
                setDanmakuOn(next);
                persistDanmakuEnabled(next);
              }}
              onToggleSmartRate={smartRate.toggle}
              onToggleSkipSilence={silenceSkip.toggle}
              onPreviewSkip={(ms) => {
                // 试跳要「看得到跳」：暂停着不会触发跳过判定，所以顺手接着播。
                const video = ref.current;
                if (!video) return;
                video.currentTime = ms / 1000;
                if (video.paused) void video.play();
              }}
              onPlayPause={() => {
                const video = ref.current;
                if (!video) return;
                if (video.paused) {
                  void video.play();
                } else {
                  video.pause();
                }
              }}
              onRate={(nextRate) => {
                setRate(nextRate);
                persistPlaybackRate(nextRate, courseId);
              }}
              onVolume={(value) => {
                setVolume(value);
                setMuted(value === 0);
              }}
              onMuteToggle={() => setMuted((value) => !value)}
              onFullscreenToggle={toggleFullscreen}
              onPipToggle={togglePip}
              listen={listen}
              onListenToggle={isAndroid() ? () => setListen(!listen) : undefined}
            />
          </div>
        </div>
        {/* 控制栏收起时：画面最底边留一条 2px 进度细线（B 站式）。 */}
        <div
          className={`pointer-events-none absolute inset-x-0 bottom-0 transition-opacity duration-200 ${
            playbackControlsVisible ? "opacity-0" : "opacity-100"
          }`}
        >
          <MiniProgress />
        </div>
      </div>
      {writing && <div ref={setInkBar} data-ink-bar="" className="ca-stage-ink-bar" />}
      {captionHeight && !writing && (
        <CaptionStrip height={captionHeight} text={caption} translation={translated} bilingual={mode === "bilingual"} />
      )}
    </div>
  );
}
