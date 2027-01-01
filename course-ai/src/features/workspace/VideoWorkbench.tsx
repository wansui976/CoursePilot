import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import { VideoPlayer } from "@/features/player";
import { ipc } from "@/lib/ipc";
import { isMobile } from "@/lib/platform";
import { qk } from "@/lib/queryKeys";
import type { Course, Video } from "@/lib/types";
import { displayTitle } from "@/lib/videoTitle";
import { ErrorNote } from "@/ui/ErrorNote";
import { TabsPanel } from "./TabsPanel";
import { ClipQueueBar } from "./ClipQueueBar";
import { OnlineLectureBar } from "./OnlineLectureBar";
import { OnlineVideoStage } from "./OnlineVideoStage";
import { RemoteMediaStage } from "./RemoteMediaStage";
import { DocumentStage } from "./DocumentStage";
import { isDocumentVideo } from "@/lib/documents";
import { useOfflineCopies } from "@/lib/offlineLecture";
import { isOnlineLecture, OnlineLectureContext } from "@/lib/onlineLecture";
import { DriveDownloadBar } from "./DriveDownloadBar";
import { LanDownloadBar } from "./LanDownloadBar";
import { WorkspaceLayout } from "./WorkspaceLayout";
import { allowsNotesSplit } from "./workbenchLayout";
import { useStudyLayout } from "@/stores/studyLayout";
import { useSlideImages } from "./useSlideImages";

/** 单个视频的学习工作台：标题条 + 播放舞台 + 右侧（窄屏下方）学习面板。 */
export function VideoWorkbench({
  video,
  course,
  courseVideos,
  isPhoneDevice,
  shellWide,
  availableWidth,
  backToConceptName,
  showBackButton = false,
  onReturnToKnowledge,
  onReturnFromVideo,
  onFullscreenChange,
}: {
  video: Video;
  course: Course | undefined;
  /** 当前课程的视频列表，用来显示「第 N 讲 / 共 M 讲」。 */
  courseVideos: Video[];
  isPhoneDevice: boolean;
  shellWide: boolean;
  availableWidth: number;
  /** 从知识点跳进来时的知识点名：标题条多一个「回到知识点」。 */
  backToConceptName: string | null;
  /** 侧栏收起时为 true：rail 里没有返回，标题左边补一个。 */
  showBackButton?: boolean;
  onReturnToKnowledge: () => void;
  onReturnFromVideo: () => void;
  onFullscreenChange: (fullscreen: boolean) => void;
}) {
  const { t } = useTranslation();
  const studyPanelSide = useStudyLayout((s) => s.side);
  const hasLocalFile = video.file_path !== "";
  // 文字教材（PDF / Word）：舞台上是阅读器，不要播放地址、不找网盘和局域网。
  const isDocument = isDocumentVideo(video);
  // 在线看的 B 站讲次：没有文件是正常的，画面从 B 站来。
  const isOnline = isOnlineLecture(video);
  // 课件是从别的设备同步来的：一打开这一讲就把课件图取到这台设备上，看课件、在画面上写字时已经有了。
  useSlideImages(video.id, !isDocument);
  // asset 协议在 macOS WKWebView 下放大文件会「有画面没声音」；改用本地 HTTP
  // 媒体服务（带 Range）提供视频，拿到 http://127.0.0.1 的 URL 再播。
  const {
    data: mediaSrc,
    isError: mediaSrcError,
    error: mediaSrcErrorObj,
    refetch: refetchMediaSrc,
  } = useQuery({
    queryKey: qk.mediaUrl.video(video.id),
    queryFn: () => ipc.videos.mediaUrl(video.id),
    // 从别的设备同步过来、本机还没有文件：不去要播放地址，舞台上给「从网盘下载」。
    enabled: hasLocalFile && !isDocument,
  });
  // 库里记着本机文件，文件却不在了（搬了文件夹、删了、移动硬盘没接）：也去网盘和局域网里
  // 找一份能播的。找不到才落回本机播放器，由它说清楚「文件不见了」。
  const filePresent = useQuery({
    queryKey: qk.mediaUrl.present(video.id),
    queryFn: () => ipc.videos.filePresent(video.id),
    enabled: hasLocalFile && !isDocument,
    retry: false,
  });
  const localMissing = hasLocalFile && filePresent.data === false;
  // 本机没有文件：网盘导入的「在线看」视频从网盘边下边播；不是的话在局域网里找开着
  // 「局域网直连播放」的电脑。都找不到就给「从网盘下载」（RemoteMediaStage）。
  // 网盘那边出错（夸克 Cookie 失效、密码改了）时把原因留着：局域网也找不到的话，舞台上照实说，
  // 不笼统地说「这台设备没连上网盘」。
  const remoteStream = useQuery({
    queryKey: qk.mediaUrl.lan(video.id),
    queryFn: async (): Promise<{ stream: { src: string; kind: "drive" | "lan" } | null; driveError: unknown }> => {
      let driveError: unknown = null;
      const drive = await ipc.webdavImport.streamUrl(video.id).catch((error: unknown) => {
        driveError = error;
        return null;
      });
      if (drive) return { stream: { src: drive, kind: "drive" }, driveError: null };
      const lan = await ipc.lanShare.streamUrl(video.id);
      return { stream: lan ? { src: lan, kind: "lan" } : null, driveError };
    },
    enabled: (!hasLocalFile || localMissing) && !isDocument,
    retry: false,
    staleTime: 5 * 60_000,
  });
  // 在别的设备上下载过、又传到了网盘的：给「从网盘下载」，不走在线那套。
  const cloudCopy = useQuery({
    queryKey: qk.remoteMediaSize(video.id),
    queryFn: () => ipc.remoteSync.mediaSize(video.id),
    enabled: isOnline,
    retry: false,
    staleTime: 30_000,
  });
  // 手机上存到本机的，先放这一份：没网也能看。
  const kept = useOfflineCopies()?.some((copy) => copy.videoId === video.id && copy.complete);
  const watchOnline =
    isOnline && (kept || (remoteStream.data?.stream == null && typeof cloudCopy.data !== "number"));
  // 本机文件不在、网盘或局域网里有：直接播那一份。
  const missingFileStream = localMissing ? (remoteStream.data?.stream ?? null) : null;
  // 还在确认本机文件、或者文件不在而正在网盘和局域网里找：先别挂本机播放器，免得闪一下「文件不见了」。
  const checkingLocal =
    hasLocalFile && (filePresent.isPending || (localMissing && remoteStream.isPending));
  // 本集在课程中的位置（从 1 起）；队列打开的跨课程视频不在当前列表里时为 0，不显示。
  const videoPosition = courseVideos.findIndex((item) => item.id === video.id) + 1;
  const backLabel = backToConceptName
    ? t("home.backToConcept", { name: backToConceptName })
    : t("nav.back");

  return (
    <WorkspaceLayout
      videoId={video.id}
      shellWide={shellWide}
      availableWidth={availableWidth}
      panel={
        <OnlineLectureContext.Provider value={isOnline}>
          <TabsPanel
            videoId={video.id}
            subtitleMissing={video.subtitle_missing ?? null}
            allowSplit={allowsNotesSplit(shellWide, availableWidth, studyPanelSide)}
          />
        </OnlineLectureContext.Provider>
      }
      player={
        <section aria-label={t("home.workbench")} className="ca-player-col">
          {!isPhoneDevice && (
            <header className="ca-wb-head">
              <div className="wb-title-row">
                {/* 侧栏收起时这里放一个明确的返回：收起后的 rail 只剩图标，返回箭头混在一排
                    入口里、又紧挨着展开侧栏的箭头，不好找。侧栏展开时侧栏顶上已经有「返回课程库」。 */}
                {showBackButton && !backToConceptName && (
                  <button
                    type="button"
                    onClick={onReturnFromVideo}
                    aria-label={t("nav.backToLibrary")}
                    title={t("nav.backToLibrary")}
                    className="wb-back ca-icon-btn"
                  >
                    <ArrowLeft className="h-[18px] w-[18px]" />
                  </button>
                )}
                {backToConceptName && (
                  <button
                    type="button"
                    onClick={onReturnToKnowledge}
                    aria-label={t("home.backToConcept", { name: backToConceptName })}
                    title={t("home.backToConcept", { name: backToConceptName })}
                    className="ca-touch-44 inline-flex max-w-[45%] flex-none items-center gap-1 text-sm font-medium text-[var(--accent-text)] transition hover:opacity-80"
                  >
                    <ChevronLeft className="h-4 w-4 flex-none" />
                    <span className="truncate">{t("home.backToConcepts", { name: backToConceptName })}</span>
                  </button>
                )}
                <div className="min-w-0">
                  {course && (
                    <div className="wb-crumb">
                      <button
                        type="button"
                        onClick={onReturnFromVideo}
                        aria-label={t("home.backToCourse", { name: course.name })}
                        className="wb-crumb-course"
                      >
                        {course.name}
                      </button>
                      {videoPosition > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{t("home.episodeOf", { index: videoPosition, total: courseVideos.length })}</span>
                        </>
                      )}
                    </div>
                  )}
                  <h1 className="wb-title" title={displayTitle(video.title)}>
                    {displayTitle(video.title)}
                  </h1>
                </div>
              </div>
            </header>
          )}
          <ClipQueueBar />
          {/* 存到本机之后文件就有了，这条不用再留着（下载完成会立刻刷新 video.file_path）。 */}
          {!hasLocalFile && remoteStream.data?.stream?.kind === "drive" && <DriveDownloadBar video={video} />}
          {!hasLocalFile && remoteStream.data?.stream?.kind === "lan" && <LanDownloadBar video={video} />}
          {watchOnline && <OnlineLectureBar key={video.id} video={video} />}
          <div className="ca-stage-wrap">
            {isPhoneDevice && (
              <button
                type="button"
                className="ca-back-fab"
                onClick={onReturnFromVideo}
                title={backLabel}
                aria-label={backLabel}
              >
                <ChevronLeft className="h-5 w-5" />
              </button>
            )}
            <div className="ca-stage">
              {isDocument ? (
                <DocumentStage video={video} />
              ) : watchOnline ? (
                <OnlineVideoStage
                  key={video.id}
                  video={video}
                  course={course}
                  onFullscreenChange={onFullscreenChange}
                />
              ) : !hasLocalFile ? (
                remoteStream.data?.stream ? (
                  <VideoPlayer
                    source={video}
                    src={remoteStream.data.stream.src}
                    videoId={video.id}
                    title={displayTitle(video.title)}
                    courseId={video.course_id}
                    immersive={isMobile()}
                    onFullscreenChange={onFullscreenChange}
                    onTranscoded={() => remoteStream.refetch()}
                    remote={{ kind: remoteStream.data.stream.kind, onReconnect: () => remoteStream.refetch() }}
                  />
                ) : (
                  <RemoteMediaStage
                    video={video}
                    driveError={remoteStream.data?.driveError ?? null}
                    lanChecking={remoteStream.isFetching}
                    onRetryLan={() => void remoteStream.refetch()}
                  />
                )
              ) : missingFileStream ? (
                <VideoPlayer
                  source={video}
                  src={missingFileStream.src}
                  videoId={video.id}
                  title={displayTitle(video.title)}
                  courseId={video.course_id}
                  immersive={isMobile()}
                  onFullscreenChange={onFullscreenChange}
                  onTranscoded={() => remoteStream.refetch()}
                  remote={{ kind: missingFileStream.kind, onReconnect: () => remoteStream.refetch() }}
                />
              ) : checkingLocal ? (
                <div className="flex h-full items-center justify-center bg-black text-sm text-white/40">
                  {t("home.preparing")}
                </div>
              ) : mediaSrcError ? (
                <div className="flex h-full items-center justify-center bg-black p-4">
                  <ErrorNote
                    className="w-full max-w-md"
                    error={mediaSrcErrorObj}
                    onRetry={() => void refetchMediaSrc()}
                  />
                </div>
              ) : mediaSrc ? (
                // onTranscoded 把 refetch 的 Promise 交回去：播放器等它完成（媒体服务的
                // 注册表已指向 playable.mp4）再重挂 <video>，免得抢在更新前又请求到原件。
                <VideoPlayer
                  source={video}
                  src={mediaSrc}
                  videoId={video.id}
                  title={displayTitle(video.title)}
                  courseId={video.course_id}
                  immersive={isMobile()}
                  onFullscreenChange={onFullscreenChange}
                  onTranscoded={() => refetchMediaSrc()}
                />
              ) : (
                <div className="flex h-full items-center justify-center bg-black text-sm text-white/40">
                  {t("home.preparing")}
                </div>
              )}
            </div>
          </div>
        </section>
      }
    />
  );
}
