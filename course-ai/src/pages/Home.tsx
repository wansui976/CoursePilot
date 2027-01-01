import { lazy, Suspense } from "react";
import { useAndroidLauncher } from "@/app/useAndroidLauncher";
import { useQuery } from "@tanstack/react-query";
import { queries } from "@/lib/queries";
import { useTranslation } from "react-i18next";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { AppSidebar } from "@/features/shell/AppSidebar";
import { AppRail } from "@/features/shell/AppRail";
import type { ShellNav } from "@/features/shell/shellNav";
import type { ConceptNavigationState } from "@/features/knowledge/ConceptsPanel";
import { useReviewReturn } from "@/stores/reviewReturn";
import { useAutoClassifyCovers } from "@/lib/useCourseCover";
import { useProcessingQueue } from "@/features/library/useProcessingQueue";
import { useDownloadsSync } from "@/features/library/useDownloads";
import { useRecorrection } from "@/features/library/useRecorrection";
import { BottomTabBar, type CompactTab } from "@/features/shell/BottomTabBar";
import {
  coarsePointer,
  useContainerPixelWidth,
  useContainerWidth,
  useIsPortrait,
} from "@/lib/useContainerWidth";
import { ipc, type DueCard } from "@/lib/ipc";
import type { AssistantAction, Video } from "@/lib/types";
import {
  buildAssistantContext,
  dispatchAssistantNavigation,
  reconcileAssistantAction,
} from "@/lib/assistantHome";
import {
  WATCHED_RATIO,
  readPlaybackProgress,
  usePlaybackRevision,
  writeLastVideoId,
} from "@/lib/playback";
import { useStudyReminder } from "@/lib/useStudyReminder";
import { isAndroid, isTablet } from "@/lib/platform";
import { usePlayer } from "@/stores/player";
import { selectDownloadCount, useDownloads } from "@/stores/downloads";
import { AssistantPanelAtPlayback } from "@/features/assistant/AssistantPanelAtPlayback";
import { AppTours } from "@/features/shell/AppTours";
import { SetupWizard } from "@/features/shell/SetupWizard";
import { MiniPlayer } from "@/features/player/MiniPlayer";
import { useMiniPlayer, type MiniPlayerSession } from "@/stores/miniPlayer";
import { setupWizardSeen } from "@/lib/setupWizard";
import { accentVars, useTheme } from "@/stores/theme";
import { transitionToLibrary, transitionToVideo } from "@/lib/viewTransition";
import { observeMainWidth } from "@/lib/mainWidth";
import { studyTargetFor, type TaskMeta } from "@/lib/backgroundTasks";
import { noticeBottom } from "@/lib/floatingBottom";
import { useStudyNav } from "@/stores/studyNav";
import { useFindExplanation } from "@/stores/findExplanation";
import { useClipQueue } from "@/stores/clipQueue";
import { useInlineAsk } from "@/stores/inlineAsk";
import { useFeynman } from "@/stores/feynman";
import { BackgroundTasksButton, TaskCompletionNotices } from "@/features/shell/BackgroundTasks";
import { useAssistantUi } from "@/stores/assistant";
import { useHomeRoute } from "@/app/homeRoute";
import { ShellContext, type KnowledgeReturnState, type Shell } from "@/app/shell";
import { viewStep, type ViewStep } from "@/app/viewDepth";
import { MAIN_VIEW_COMPONENTS } from "@/app/mainViews";
import { ErrorBoundary } from "@/ui/ErrorBoundary";
import { useAndroidBack, useTransientDismissal } from "@/features/shell/systemBack";
import { useDeepLinks } from "@/lib/deepLinks";
import { useDailyLogSync } from "@/lib/useObsidian";
import { CommandPalette } from "@/features/shell/CommandPalette";
import { ShortcutHelp } from "@/features/shell/ShortcutHelp";
import { useFocusTicker } from "@/features/shell/useFocusTicker";
import { isDocumentMs } from "@/lib/documents";

const SIDEBAR_COLLAPSED_KEY = "course-ai-sidebar-collapsed";

type SidebarCollapsed = { library: boolean; workbench: boolean };




// 首次默认：课程库展开（选课要概览）、工作台折叠（看视频省空间）。
function readSidebarCollapsed(): SidebarCollapsed {
  const fallback: SidebarCollapsed = { library: false, workbench: true };
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<SidebarCollapsed>;
    return {
      library: parsed.library === true,
      workbench: parsed.workbench !== false,
    };
  } catch {
    return fallback;
  }
}


const SharedLesson = lazy(() => import("@/features/library/SharedLesson"));
// 这两个对话框点了才开：按需加载，不进首屏的包。
const FindExplanationDialog = lazy(() =>
  import("@/features/library/FindExplanationDialog").then((m) => ({ default: m.FindExplanationDialog })),
);
const FeynmanDialog = lazy(() =>
  import("@/features/knowledge/FeynmanDialog").then((m) => ({ default: m.FeynmanDialog })),
);
export function Home() {
  // 进度从库里回填（换设备、同步下来）后重新渲染：进度是渲染期直接读本地缓存的。
  usePlaybackRevision((state) => state.revision);
  // 主区视图与课程/视频选择都由路由承载（见 app/homeRoute）；视图互斥由路径天然保证。
  const {
    view: mainView,
    courseId: selectedCourseId,
    folderId: selectedFolderId,
    videoId: selectedVideoId,
    go,
    peek,
  } = useHomeRoute();
  const showSettings = mainView === "settings";
  const showRecycleBin = mainView === "recycle";
  const showDashboard = mainView === "dashboard";
  const showConcepts = mainView === "concepts";
  const queueOpen = mainView === "queue";
  const [knowledgeReturn, setKnowledgeReturn] = useState<KnowledgeReturnState | null>(null);
  const { t } = useTranslation();
  // 应用打开时的学习提醒（开启且今天有到期卡才发，每天至多一次）。
  useStudyReminder();
  // 番茄钟：在任何视图下都接着倒数，到点发通知。
  useFocusTicker();
  const theme = useTheme((s) => s.effective);
  const accent = useTheme((s) => s.accent);
  const customAccent = useTheme((s) => s.customAccent);
  const toggleTheme = useTheme((s) => s.toggle);
  // 强调色同时写到 <html>：经 Portal 挂到 body 的浮层（对话框、复习会话、菜单）不在
  // .ca-app 里，只写 .ca-app 的话浮层里的 --accent 是未定义。
  useEffect(() => {
    const root = document.documentElement;
    const vars = accentVars(accent, theme, customAccent);
    for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
    return () => {
      for (const name of Object.keys(vars)) root.style.removeProperty(name);
    };
  }, [accent, theme, customAccent]);
  // 助手只有浮动一种形态，盖在内容上方，不占主区宽度；rail 按钮就是开/关。
  const assistantOpen = useAssistantUi((s) => s.open);
  const toggleAssistant = useAssistantUi((s) => s.toggle);
  const assistantSide = useAssistantUi((s) => s.side);
  const assistantWidth = useAssistantUi((s) => s.width);
  const miniPlayerActive = useMiniPlayer((s) => s.session !== null);
  // 库内标题过滤（前端过滤，不落存储；切课程时清空）。
  const [videoQuery, setVideoQuery] = useState("");
  // 统一侧栏折叠状态：分视图记忆（课程库 / 工作台）。
  const [sidebarCollapsed, setSidebarCollapsed] = useState<SidebarCollapsed>(readSidebarCollapsed);
  const queue = useProcessingQueue({ selectedCourseId });
  const { queuedVideos, forgetQueuedVideo } = queue;
  useDownloadsSync();
  const downloadCount = useDownloads(selectDownloadCount);
  const setVideo = usePlayer((s) => s.setVideo);
  const appRef = useRef<HTMLDivElement>(null);
  // 主区宽度记在 lib/mainWidth：课程页估首屏放几张卡时直接取，不为量它触发排版。
  const mainRef = useCallback((element: HTMLElement | null) => (element ? observeMainWidth(element) : undefined), []);
  const settingsExitRequestRef = useRef<
    ((continuation: () => void) => void) | null
  >(null);
  const settingsBackRequestRef = useRef<(() => void) | null>(null);
  const [videoFullscreen, setVideoFullscreen] = useState(false);
  // 返回 / 显式导航前先关掉最上层的临时态（菜单、模态、全屏播放器……），见 shell/systemBack。
  const { dismissVisibleTransient, registerTransientClose } = useTransientDismissal({
    videoFullscreen,
  });
  const registerSettingsExitRequest = useCallback(
    (request: ((continuation: () => void) => void) | null) => {
      settingsExitRequestRef.current = request;
    },
    [],
  );
  const registerSettingsBackRequest = useCallback((request: (() => void) | null) => {
    settingsBackRequestRef.current = request;
  }, []);
  const runAfterSettingsExit = useCallback(
    (continuation: () => void) => {
      if (showSettings && settingsExitRequestRef.current) {
        settingsExitRequestRef.current(continuation);
        return;
      }
      continuation();
    },
    [showSettings],
  );
  const runAfterWorkspaceTransient = useCallback(
    (continuation: () => void) => {
      runAfterSettingsExit(() => {
        if (
          selectedVideoId &&
          dismissVisibleTransient(continuation)
        ) {
          return;
        }
        continuation();
      });
    },
    [dismissVisibleTransient, runAfterSettingsExit, selectedVideoId],
  );
  const [shared, setShared] = useState("");
  useAndroidLauncher((route) => runAfterWorkspaceTransient(() => go(route)), setShared);
  const widthBucket = useContainerWidth(appRef);
  // 外壳横屏时有让开挖孔的左右内边距：选外壳看整宽（bucket），工作台排版看扣掉内边距的宽度。
  const appPixelWidth = useContainerPixelWidth(appRef, { contentBox: true });
  const isLightTheme = theme === "light";
  const themeToggleLabel = isLightTheme ? t("home.themeLightLabel") : t("home.themeDarkLabel");
  const tabletDevice = isTablet();
  const portrait = useIsPortrait();
  // 触控优先：iOS/iPad 竖屏一律走底部 Tab / 上下叠放布局；只有横屏才保留桌面式左右分栏。
  // 方向必须单独判断:12.9" iPad 竖屏宽 1024 会落入 wide 档,只看 bucket 仍会被当宽屏左右布局。
  // 横屏手机（矮于 500、触屏）也走叠放：Android 手机横屏常有 900 多宽，会落进 wide 档，
  // 结果 256px 的侧栏塞进 400 高的屏幕、视频缩成一小块。iPhone 横屏 844 宽本来就不到 wide。
  const shortTouchLandscape =
    !portrait && !tabletDevice && coarsePointer() && typeof window !== "undefined" && window.innerHeight < 500;
  const stackedPortrait = (portrait && (tabletDevice || coarsePointer())) || shortTouchLandscape;
  // 横屏手机一律按 medium 排：和 iPhone 横屏一样视频、学习面板左右并排（并排规则只写在 medium 档）。
  const bucket = shortTouchLandscape && widthBucket === "wide" ? "medium" : widthBucket;
  const shellWide = bucket === "wide" && !stackedPortrait;
  const tabletWide = tabletDevice && shellWide;
  const isPhoneDevice = !shellWide;
  const compactOverlays =
    isPhoneDevice && (bucket === "compact" || (typeof window !== "undefined" && window.innerHeight < 600));
  // 侧栏展开占 256px（导航与课程列表在同一列），收起后换成 56px 的图标 rail。
  // 宽度喂给工作台布局。
  const sidebarWidth = shellWide
    ? sidebarCollapsed[selectedVideoId ? "workbench" : "library"]
      ? 56
      : 256
    : 0;
  const workbenchAvailableWidth = Math.max(0, appPixelWidth - sidebarWidth);
  const androidBackGuard = useRef(0);
  const returnToLibrary = useCallback(() => {
    setKnowledgeReturn(null);
    // 舞台缩回这个视频在课程页上的封面。
    transitionToLibrary(selectedVideoId, () => go({ view: "library", videoId: null }));
  }, [go, selectedVideoId]);

  const { data: videos = [], isSuccess: videosLoaded } = useQuery(queries.videos(selectedCourseId));
  const { data: courses = [], isSuccess: coursesLoaded } = useQuery(queries.courses());

  // 首次使用向导：课程库空着、这台设备还没配过大模型、也没看过向导时出现一次。
  // 先于新手引导：向导开着时引导不出；看过向导，引导就不再带着去配大模型和识别。
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupSeen, setSetupSeen] = useState(() => setupWizardSeen());
  useEffect(() => {
    if (setupSeen || !coursesLoaded || courses.length > 0) return;
    let alive = true;
    ipc.ai
      .getProfiles()
      .then((profiles) => {
        if (alive && profiles.length === 0) setSetupOpen(true);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [setupSeen, coursesLoaded, courses.length]);
  // 新课程的黑板封面：后台请 AI 判断学科（没配模型时什么都不做，封面按关键词猜）。
  useAutoClassifyCovers(courses.map((course) => course.id));
  const recorrection = useRecorrection({ selectedCourseId, selectedVideoId, videos });
  // 顶栏副标「已看完 N 个」：本地按播放进度聚合，零后端改动。
  // 不 memo：看完一集从工作台返回时 videos 引用不变（react-query 结构共享），
  // memo 会停在旧值，而卡片 ov-bar 是渲染期直读 localStorage 反而是新的——同屏打架。
  // 直接渲染期算（几十集的规模，localStorage 读几十次无开销），与卡片进度同源同步。
  const watchedCount = videos.filter(
    (video) => readPlaybackProgress(video.id).ratio >= WATCHED_RATIO,
  ).length;
  const selectedCourse = courses.find(
    (course) => course.id === selectedCourseId,
  );


  /**
   * 一步进到某个视频。`courseId` 给了就连课程一起换，`atMs` 给了就从那一刻开始放。
   * 别先切课程、再开视频：那样中间会闪一下还空着的课程页，封面放大的过渡也认不到刚才点的那张封面。
   */
  function enterVideo(videoId: string, { courseId, atMs }: { courseId?: string | null; atMs?: number } = {}) {
    // 记录「该课程最近打开的视频」，回到课程库时给「继续上次」横幅。
    // 用视频自己的 course_id（队列打开跨课程视频时 selectedCourseId 还是旧值）。
    const ownCourseId =
      courseId ??
      (videos.find((video) => video.id === videoId) ?? queuedVideos.find((video) => video.id === videoId))
        ?.course_id;
    if (ownCourseId) writeLastVideoId(ownCourseId, videoId);
    // 打开视频即回到工作台：合上可能叠在主区的设置/回收站/控制台/队列整页。
    const navigate = () => {
      go({ view: "library", videoId, ...(courseId ? { courseId } : {}) });
      if (atMs != null) usePlayer.getState().requestOpenAt(videoId, atMs);
    };
    // 点的那张封面放大成播放器；工作台里换视频不做过渡（播放器本来就在）。
    if (selectedVideoId) navigate();
    else transitionToVideo(videoId, navigate);
  }

  function openVideo(videoId: string, options?: { keepClipQueue?: boolean }) {
    // 手动打开一个视频 = 结束「依次播放这几段」：否则顶上那条「第 1/3 段」会跟着跑到无关的视频里。
    // 队列自己的「下一段」跨视频时也走 openVideo，必须由调用方明确要求保留队列。
    if (!options?.keepClipQueue) useClipQueue.getState().clear();
    runAfterWorkspaceTransient(() => enterVideo(videoId));
  }

  /** 从别处（首页、学习面板、复习卡、链接……）跳进某门课的某个视频的某一刻。 */
  function jumpIntoVideo(courseId: string | null, videoId: string, atMs: number) {
    runAfterWorkspaceTransient(() => {
      useClipQueue.getState().clear();
      setKnowledgeReturn(null);
      enterVideo(videoId, { courseId, atMs });
    });
  }

  // coursepilot:// 链接（在 Obsidian 里点了笔记的时间戳）：切到那门课、打开那一讲、跳到那一秒。
  // 视频已经删了就说一声，不要悄悄没反应。
  // 开了「每天写进日记」：后台定时把今天的学习记录写进 Obsidian。
  useDailyLogSync();
  const [missingLink, setMissingLink] = useState(false);
  useEffect(() => {
    if (!missingLink) return;
    const timer = window.setTimeout(() => setMissingLink(false), 5000);
    return () => window.clearTimeout(timer);
  }, [missingLink]);
  useDeepLinks((target) => {
    if (!target.course_id) {
      setMissingLink(true);
      return;
    }
    setMissingLink(false);
    if (target.video_id === selectedVideoId) {
      openVideoAt(target.video_id, target.ms);
      return;
    }
    jumpIntoVideo(target.course_id, target.video_id, target.ms);
  });

  // 复习卡「回看出处」：关掉仪表盘，进到出处那个视频的那一刻；没有出处就只到卡所属课程。
  function reviewJump(card: DueCard) {
    if (card.video_id && card.source_ms != null) {
      jumpIntoVideo(card.course_id, card.video_id, card.source_ms);
      return;
    }
    runAfterWorkspaceTransient(() => {
      setKnowledgeReturn(null);
      go(card.course_id ? { view: "library", courseId: card.course_id } : { view: "library" });
    });
  }

  // 助手的导航动作。只有这里知道播放器和当前选中项，所以由 Home 执行。
  function assistantNavigate(action: AssistantAction) {
    const opensAnother = action.kind === "open_video" && action.video_id !== selectedVideoId;
    const navigate = () => {
      setKnowledgeReturn(null);
      // 打开别的视频是一步到位的（enterVideo 自己会合上整页），先合上会闪一下底下那页。
      if (!opensAnother) closeMainOverlays();
      dispatchAssistantNavigation(action, selectedVideoId, {
        selectCourse: (courseId) => go({ courseId }),
        openAt: (videoId, atMs, courseId) => {
          useClipQueue.getState().clear();
          enterVideo(videoId, { courseId, atMs });
        },
        seek: usePlayer.getState().requestSeek,
        clearPendingOpen: usePlayer.getState().clearPendingSeek,
      });
    };
    if (opensAnother) {
      runAfterWorkspaceTransient(navigate);
    } else {
      // 当前视频内 seek 不会卸载编辑器，可安全执行；仍保留设置页的未保存退出保护。
      runAfterSettingsExit(navigate);
    }
  }

  function assistantActionApplied(action: AssistantAction) {
    reconcileAssistantAction(action, selectedVideoId, {
      removeQueuedVideo: forgetQueuedVideo,
      clearCurrentVideo: () => go({ videoId: null }),
      clearPendingOpen: (videoId) => {
        const player = usePlayer.getState();
        if (player.pendingSeek?.videoId === videoId) player.clearPendingSeek();
      },
    });
  }

  // 「继续学习」（首页、课桌、学习面板）：打开上次的视频并跳到上次进度（秒→毫秒）。
  function resumeStudy(courseId: string, videoId: string, positionSec: number) {
    jumpIntoVideo(courseId, videoId, Math.round(positionSec * 1000));
  }

  // 「知识点」出处点击：关面板、跳到该视频对应位置（同课程）。
  function conceptJump(
    videoId: string,
    startMs: number,
    navigationState?: ConceptNavigationState,
  ) {
    if (selectedCourseId && navigationState) {
      setKnowledgeReturn({ courseId: selectedCourseId, navigationState });
    } else {
      setKnowledgeReturn(null);
    }
    useClipQueue.getState().clear();
    enterVideo(videoId, { atMs: startMs });
  }

  // 笔记里的 [[知识点]]：打开课程知识页，展开那个知识点并滚过去。
  function openConcept(courseId: string, conceptId: string, conceptName: string) {
    runAfterWorkspaceTransient(() => {
      usePlayer.getState().clearPendingSeek();
      setKnowledgeReturn({
        courseId,
        navigationState: {
          conceptId,
          conceptName,
          search: "",
          expandedConceptId: conceptId,
          scrollTop: 0,
          focus: true,
        },
      });
      go({ view: "concepts", courseId, videoId: null });
    });
  }

  function openKnowledge(courseId: string) {
    runAfterWorkspaceTransient(() => {
      setKnowledgeReturn(null);
      go({ view: "concepts", courseId, videoId: null });
    });
  }

  const performReturnToKnowledge = useCallback(() => {
    if (!knowledgeReturn) return;
    usePlayer.getState().clearPendingSeek();
    go({ view: "concepts", courseId: knowledgeReturn.courseId, videoId: null });
  }, [go, knowledgeReturn]);

  const returnToKnowledge = useCallback(() => {
    runAfterWorkspaceTransient(performReturnToKnowledge);
  }, [performReturnToKnowledge, runAfterWorkspaceTransient]);

  const returnFromVideo = useCallback(() => {
    runAfterWorkspaceTransient(() => {
      const review = useReviewReturn.getState();
      if (review.pending && review.pending.videoId === selectedVideoId) {
        // 复习卡「回看出处」进来的：回到学习面板接着复习。
        review.markResume();
        usePlayer.getState().clearPendingSeek();
        go({ view: "dashboard", videoId: null });
      } else if (knowledgeReturn) {
        performReturnToKnowledge();
      } else {
        returnToLibrary();
      }
    });
  }, [
    go,
    knowledgeReturn,
    performReturnToKnowledge,
    returnToLibrary,
    runAfterWorkspaceTransient,
    selectedVideoId,
  ]);

  const selectedVideo =
    videos.find((video) => video.id === selectedVideoId) ??
    queuedVideos.find((video) => video.id === selectedVideoId);


  // 启动时按已保存的偏好同步主题与强调色（auto 解析系统明暗）。
  useEffect(() => {
    useTheme.getState().sync();
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    setVideo(selectedVideoId);
    // 打开的视频还在排队等处理：把它挪到队首，前面的做完就先处理它（字幕、笔记来得早一点）。
    // 没在排队（已经在处理、处理完了、根本没点处理）时后端什么都不做。
    if (selectedVideoId) void ipc.pipeline.prioritize(selectedVideoId).catch(() => {});
  }, [selectedVideoId, setVideo]);

  // 跨视频跳转（课程级搜索点到本课程其它视频）：打开目标视频，
  // 具体 seek 由目标播放器加载完成后消费 pendingSeek。
  const pendingSeek = usePlayer((s) => s.pendingSeek);
  const findRequest = useFindExplanation((state) => state.request);
  const feynmanRequest = useFeynman((state) => state.request);
  // 助手要知道「播到哪儿了」，「跳到刚才那句」这类话才落得下去。播放进度由
  // AssistantPanelAtPlayback 自己订阅：放在这里的话，整个首页会跟着进度每秒重渲染好几次。
  const assistantContext = buildAssistantContext(selectedCourseId, selectedVideo, 0);
  useEffect(() => {
    // 和路由器此刻的位置比，不和渲染到的 selectedVideoId 比：enterVideo 导航完紧接着留下跳转位置，
    // 这时界面可能还没跟上，会以为没打开又开一遍，把正在播的封面过渡打断。
    if (pendingSeek && pendingSeek.videoId !== peek().videoId) {
      openVideo(pendingSeek.videoId, { keepClipQueue: pendingSeek.keepClipQueue });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingSeek]);


  const goBackOneLevel = useCallback((): boolean => {
    const now = Date.now();
    if (now - androidBackGuard.current < 250) return true;
    androidBackGuard.current = now;

    if (dismissVisibleTransient()) return true;

    if (showConcepts) {
      go({ view: "library" });
      setKnowledgeReturn(null);
      return true;
    }
    if (showSettings) {
      if (settingsBackRequestRef.current) settingsBackRequestRef.current();
      else runAfterSettingsExit(() => go({ view: "library" }));
      return true;
    }
    if (showRecycleBin || showDashboard) {
      go({ view: "library" });
      return true;
    }
    if (queueOpen) {
      go({ view: "library" });
      return true;
    }
    if (selectedVideoId) {
      returnFromVideo();
      return true;
    }
    // 窄屏「课程」Tab:选了课程→退回课程列表；已在列表根层则由调用方结束 Activity。
    if (selectedCourseId) {
      go({ courseId: null });
      return true;
    }
    return false;
  }, [
    go,
    queueOpen,
    selectedCourseId,
    selectedVideoId,
    showRecycleBin,
    showSettings,
    showDashboard,
    showConcepts,
    runAfterSettingsExit,
    returnFromVideo,
    dismissVisibleTransient,
  ]);
  useAndroidBack(goBackOneLevel);



  // 设置 / 回收站作为主区域整页，与处理队列一致；互斥切换。保留当前选中的视频，
  // 这样从控制台打开设置、点「返回」能回到原来的视频工作台，而不是退回首页。
  // 收起主区所有整页浮层（设置/回收站/控制台/队列）。新增浮层态时只改这一处，
  // 避免在各处手写「四个 setXxx(false)」漏改而出现两页同显。
  function closeMainOverlays() {
    go({ view: "library" });
  }

  // 后台任务列表 / 完成提示里点一项：视频任务打开那个视频并落在结果所在的页签，
  // 知识点任务去这门课的知识点页。
  function openTask(task: TaskMeta) {
    if (task.kind === "local-rewrite") {
      openSettingsCategory("llm");
      return;
    }
    const target = studyTargetFor(task.kind);
    if (task.videoId) {
      if (target) useStudyNav.getState().open(task.videoId, target);
      openVideo(task.videoId);
      return;
    }
    if (task.courseId) {
      const courseId = task.courseId;
      runAfterWorkspaceTransient(() => go({ view: "concepts", courseId, videoId: null }));
    }
  }

  /** 用户此刻已经看着这项任务的结果：在那个视频的工作台里，或在那门课的知识点页。 */
  function isWatchingTask(task: TaskMeta) {
    if (task.kind === "local-rewrite") return mainView === "settings";
    if (task.videoId) return task.videoId === selectedVideoId && mainView === "library";
    return mainView === "concepts" && task.courseId === selectedCourseId;
  }

  // 打开视频并跳到某一刻：当前视频直接 seek（pendingSeek 只在加载时消费），别的视频走 pendingSeek。
  function openVideoAt(
    videoId: string,
    ms: number,
    options?: { keepClipQueue?: boolean; autoplay?: boolean },
  ) {
    runAfterWorkspaceTransient(() => {
      setKnowledgeReturn(null);
      const target = Math.max(0, ms);
      if (videoId === selectedVideoId) {
        go({ view: "library" });
        usePlayer.getState().clearPendingSeek();
        usePlayer.getState().requestSeek(target);
      } else {
        usePlayer.getState().requestOpenAt(videoId, target, options);
      }
    });
  }

  // 拍题找讲解：结果里点一段从它开头往前 3 秒播起，给一点上下文。
  function openExplanationAt(videoId: string, ms: number) {
    useClipQueue.getState().clear();
    // 教材按页翻，不往前倒（倒 3 秒会落到上一页底）。
    openVideoAt(videoId, isDocumentMs(ms) ? ms : ms - 3000);
  }

  function openSettingsCategory(category: string) {
    runAfterWorkspaceTransient(() => go({ view: "settings", settingsCategory: category }));
  }

  function openMainView(view: "settings" | "recycle" | "dashboard") {
    runAfterWorkspaceTransient(() => go({ view }));
  }


  function openQueuedVideo(video: Video) {
    useClipQueue.getState().clear();
    runAfterWorkspaceTransient(() => enterVideo(video.id, { courseId: video.course_id }));
  }

  // 点课程 = 回到它的根目录（哪怕已经在这门课的某个文件夹里）；侧栏文件夹树会带上 folderId。
  function selectCourse(id: string, folderId: string | null = null) {
    runAfterWorkspaceTransient(() => {
      setKnowledgeReturn(null);
      go({ view: "library", courseId: id, folderId, videoId: null });
      setVideoQuery("");
    });
  }

  function clearCourseSelection() {
    runAfterWorkspaceTransient(() => {
      setKnowledgeReturn(null);
      go({ view: "library", courseId: null, videoId: null });
      setVideoQuery("");
    });
  }

  // rail logo（library 态）回课程库首页：与「清除课程选择」同义，直接复用 clearCourseSelection。

  function toggleQueue() {
    // 用当前渲染的 queueOpen 求反，保留「再点收起」的切换语义。
    // 和设置一样保留当前视频：从视频里看一眼队列，收起来应当回到那个视频，而不是被清掉。
    const willOpen = !queueOpen;
    runAfterWorkspaceTransient(() => {
      if (willOpen) setKnowledgeReturn(null);
      go({ view: willOpen ? "queue" : "library" });
    });
  }

  // 整页（设置、回收站、学习、控制台、队列）叠在视频会话上时，回到那个视频。
  // 设置里有没存的改动时照样先问（runAfterSettingsExit）。
  function returnToVideo() {
    runAfterWorkspaceTransient(() => go({ view: "library" }));
  }

  // 点迷你播放器：回到它在放的那个视频。工作台的播放器挂上后从小窗放到的地方接着放
  // （接管逻辑在播放器里，面包屑、课程页重新打开同一个视频也走同一条）。
  function returnFromMiniPlayer(session: MiniPlayerSession) {
    useMiniPlayer.getState().update({ ms: session.ms, playing: session.playing });
    if (session.videoId === selectedVideoId) {
      returnToVideo();
      return;
    }
    runAfterWorkspaceTransient(() => {
      setKnowledgeReturn(null);
      go({
        view: "library",
        ...(session.courseId ? { courseId: session.courseId } : {}),
        videoId: session.videoId,
      });
    });
  }

  // 窄屏底部 Tab 切换：课程回到当前课程层级；学习/队列/设置打开对应整页。
  function selectCompactTab(tab: CompactTab) {
    if (tab === "settings" && showSettings) return;
    runAfterWorkspaceTransient(() => {
      go({
        view:
          tab === "study"
            ? "dashboard"
            : tab === "queue"
              ? "queue"
              : tab === "settings"
                ? "settings"
                : "library",
      });
    });
  }




  const isWorkbenchView = !!selectedVideo && !showSettings && !showRecycleBin && !showDashboard && !queueOpen;
  // 桌面：进入某个视频的工作台会话后，即便在主区叠开设置/回收站/控制台/队列整页，
  // 左侧仍保持窄工具栏（rail），不回退成首页的宽侧栏——设置只是覆盖主区，会话仍在。
  const inVideoSession = !!selectedVideo;
  const sidebarView: "library" | "workbench" = inVideoSession ? "workbench" : "library";
  const sidebarIsCollapsed = sidebarCollapsed[sidebarView];
  function toggleSidebarCollapsed() {
    setSidebarCollapsed((prev) => {
      const next = { ...prev, [sidebarView]: !prev[sidebarView] };
      window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, JSON.stringify(next));
      return next;
    });
  }
  // 窄屏底部 Tab 仅在「非工作台」时显示(工作台全屏沉浸)。
  const showBottomTab = isPhoneDevice && !isWorkbenchView;
  // 底栏选中项由当前顶层视图派生，返回或由其它入口切页后不会保留旧高亮。
  const activeCompactTab: CompactTab = showSettings
    ? "settings"
    : showDashboard
      ? "study"
      : queueOpen
        ? "queue"
        : "courses";
  // 窄屏「课程」Tab 根层(未选课程、未开队列/设置/回收/控制台)→ 整屏课程列表。
  const showCourseListScreen =
    isPhoneDevice &&
    activeCompactTab === "courses" &&
    !selectedCourseId &&
    !queueOpen &&
    !showSettings &&
    !showRecycleBin;

  // 主区当前视图的「类型」标识，作为入场动画的重挂 key（顺序须与下方主区条件渲染一致）。
  // 注意：工作台统一为 "workbench"，不含视频 id —— 切换视频不重挂、播放器状态保留。
  const mainViewKey = showSettings
    ? "settings"
    : showRecycleBin
      ? "recycle"
      : showDashboard
        ? "dashboard"
        : queueOpen
          ? "queue"
          : selectedVideo
            ? "workbench"
            : showConcepts && selectedCourseId
              ? "concepts"
              : showCourseListScreen
                ? "courselist"
                : "library";

  // 窄屏上往里走 / 往回退时，新页面从对应的一边进来。渲染期跟着视图改（换 key 的那一次就得带上）。
  const [entered, setEntered] = useState<{ key: string; step?: ViewStep }>({ key: mainViewKey });
  if (entered.key !== mainViewKey) {
    setEntered({ key: mainViewKey, step: isPhoneDevice ? viewStep(entered.key, mainViewKey) : undefined });
  }

  const MainViewComponent = MAIN_VIEW_COMPONENTS[mainView];
  const shellNav: ShellNav = {
    view: sidebarView,
    libraryHomeActive: mainViewKey === "library" && !selectedCourseId,
    queueOpen,
    queueCount: queuedVideos.length + downloadCount,
    onToggleQueue: toggleQueue,
    dashboardOpen: showDashboard,
    onOpenDashboard: () => openMainView("dashboard"),
    assistantActive: assistantOpen,
    onToggleAssistant: toggleAssistant,
    theme,
    themeToggleLabel,
    onToggleTheme: toggleTheme,
    recycleOpen: showRecycleBin,
    onOpenRecycleBin: () => openMainView("recycle"),
    settingsOpen: showSettings,
    onOpenSettings: () => openMainView("settings"),
    onBackToLibrary: returnFromVideo,
    onGoLibraryHome: clearCourseSelection,
    onOpenTask: openTask,
  };
  const shell: Shell = {
    isPhoneDevice,
    compactOverlays,
    shellWide,
    sidebarCollapsed: !isPhoneDevice && sidebarIsCollapsed,
    workbenchAvailableWidth,
    showCourseListScreen,
    courseVideos: videos,
    selectedCourse,
    selectedVideo,
    knowledgeReturn,
    queue,
    recorrection,
    videoQuery,
    setVideoQuery,
    selectCourse,
    clearCourseSelection,
    openVideo,
    openQueuedVideo,
    openMainView,
    openSettingsCategory,
    openVideoAt,
    closeToLibrary: closeMainOverlays,
    resumeStudy,
    reviewJump,
    conceptJump,
    openConcept,
    openKnowledge,
    closeConcepts: () => {
      go({ view: "library" });
      setKnowledgeReturn(null);
    },
    returnToKnowledge,
    returnFromVideo,
    goBackOneLevel,
    videoReturn:
      selectedVideo && !isWorkbenchView
        ? {
            title: selectedVideo.title,
            courseName: selectedCourse?.name ?? null,
            onReturn: returnToVideo,
          }
        : null,
    forgetQueuedVideo,
    setVideoFullscreen,
    registerTransientClose,
    registerSettingsExitRequest,
    registerSettingsBackRequest,
  };

  return (
    <ShellContext.Provider value={shell}>
    <div
      ref={appRef}
      data-theme={theme}
      data-bucket={bucket}
      data-android={isAndroid() ? "" : undefined}
      data-device={tabletWide ? "tablet" : "phone-or-desktop"}
      data-shell={isPhoneDevice ? "stacked" : "sidebar"}
      data-view={isWorkbenchView || (!isPhoneDevice && inVideoSession) ? "workbench" : "library"}
      data-sidebar={isPhoneDevice ? undefined : sidebarIsCollapsed ? "collapsed" : "expanded"}
      data-mini-player={
        miniPlayerActive && !isWorkbenchView ? (isPhoneDevice ? "bar" : "card") : undefined
      }
      style={accentVars(accent, theme, customAccent) as CSSProperties}
      className="ca-app"
    >
      {isPhoneDevice ? null : sidebarIsCollapsed ? (
        <AppRail nav={shellNav} onExpandSidebar={() => toggleSidebarCollapsed()} />
      ) : (
        <AppSidebar
              nav={shellNav}
              onToggleCollapsed={() => toggleSidebarCollapsed()}
              selectedCourseId={selectedCourseId}
              selectedFolderId={selectedFolderId}
              selectedCourseWatchedRatio={
                selectedCourseId && videos.length > 0
                  ? watchedCount / videos.length
                  : null
              }
              onSelectCourse={selectCourse}
              onClearCourseSelection={clearCourseSelection}
              videos={videos}
              selectedVideoId={selectedVideoId}
              onOpenVideo={openVideo}
            />
      )}
      <main ref={mainRef} className="ca-main">
        {/* key=视图类型(而非视频 id):切换顶层视图时重挂以重播入场动画;在工作台内
            切换视频时 key 不变,播放器与面板状态保留、不被打断。 */}
        <div key={mainViewKey} className="ca-view" data-enter={entered.step}>
          {/* 主区出错只换掉主区：侧栏、底栏、助手照常能用；换个视频就自动再试。 */}
          <ErrorBoundary scope="main-view" resetKey={selectedVideoId}>
            <MainViewComponent />
          </ErrorBoundary>
        </div>
      </main>
      {/* 手机没有侧栏：后台任务的入口浮在底栏上方。 */}
      {isPhoneDevice && !isWorkbenchView && (
        <BackgroundTasksButton variant="floating" onOpenTask={openTask} />
      )}
      {findRequest && (
        <Suspense fallback={null}>
          <FindExplanationDialog
            key={findRequest.nonce}
            courseId={findRequest.courseId}
            initialImage={findRequest.image}
            onClose={() => useFindExplanation.getState().close()}
            onOpenAt={openExplanationAt}
            onPlayInOrder={(hits) => {
              const items = hits.map((hit) => ({
                videoId: hit.video_id,
                videoTitle: hit.video_title,
                startMs: Math.max(0, hit.start_ms - 3000),
              }));
              useClipQueue.getState().start(items);
              // 跨视频的第一段也要保留刚启动的队列，否则「下一段」会立刻消失。
              openVideoAt(items[0].videoId, items[0].startMs, { keepClipQueue: true });
            }}
            onSolveWithGuide={(text, image) =>
              useInlineAsk.getState().askAbout(text, null, "socratic", {
                template: "problem",
                ...(image ? { images: [image] } : {}),
              })
            }
            onAskAssistant={(text, image) =>
              useInlineAsk.getState().askAbout(text, null, undefined, {
                template: "problem",
                ...(image ? { images: [image] } : {}),
              })
            }
          />
        </Suspense>
      )}
      {feynmanRequest && (
        <Suspense fallback={null}>
          <FeynmanDialog
            key={feynmanRequest.nonce}
            topic={feynmanRequest.topic}
            title={feynmanRequest.title}
            cardVideoId={feynmanRequest.cardVideoId}
            startWith={feynmanRequest.how}
            onClose={() => useFeynman.getState().close()}
            onOpenAt={openVideoAt}
            onGuide={(text) => useInlineAsk.getState().askAbout(text, null, "socratic")}
          />
        </Suspense>
      )}
      {missingLink && (
        <div
          role="status"
          style={{ bottom: noticeBottom(showBottomTab) }}
          className="fixed left-1/2 z-[60] -translate-x-1/2 rounded-[var(--r-md)] bg-[var(--surface-panel)] px-3 py-2 text-[length:var(--fs-sm)] text-[var(--text-strong)] shadow-[var(--shadow-pop)]"
        >
          {t("deepLink.missing")}
        </div>
      )}
      {!isPhoneDevice && <CommandPalette nav={shellNav} />}
      {!isPhoneDevice && <ShortcutHelp />}
      <TaskCompletionNotices
        isWatching={isWatchingTask}
        onOpenTask={openTask}
        overBottomTab={showBottomTab}
      />
      {showBottomTab && (
        <BottomTabBar
          active={activeCompactTab}
          queueCount={queuedVideos.length + downloadCount}
          onSelect={selectCompactTab}
        />
      )}
      {/* 助手面板浮在别的界面上：出错时先收起，不挡住其余界面；换个视频再试。 */}
      <ErrorBoundary scope="assistant" resetKey={selectedVideoId} fallback={() => null}>
        <AssistantPanelAtPlayback
          context={assistantContext}
          onNavigate={assistantNavigate}
          onActionApplied={assistantActionApplied}
          compact={isPhoneDevice}
          bottomNavigationVisible={showBottomTab}
          // 桌面布局左侧工具栏里有助手按钮（⌘J 也能呼出），不再另外浮一个圆球；
          // 只有窄屏（没有工具栏）才需要这个入口。
          launcherVisible={
            isPhoneDevice && !showSettings && !showRecycleBin && !showDashboard
          }
        />
      </ErrorBoundary>
      {/* 新手引导：课程库空着、课程里还没视频、课程页有了视频、第一次进工作台，各出现一次。 */}
      {/* 迷你播放器：离开视频页时正在放的视频在这里接着放；回到视频页由工作台接手。 */}
      {!isWorkbenchView && (
        <MiniPlayer
          layout={isPhoneDevice ? "bar" : "card"}
          onReturn={returnFromMiniPlayer}
          rightInset={!isPhoneDevice && assistantOpen && assistantSide === "right" ? assistantWidth : 0}
        />
      )}
      <SetupWizard
        open={setupOpen}
        onClose={() => {
          setSetupOpen(false);
          setSetupSeen(true);
        }}
        onOpenSettings={(category) => {
          setSetupOpen(false);
          setSetupSeen(true);
          openSettingsCategory(category);
        }}
      />
      <AppTours
        library={
          mainView === "library" &&
          !selectedCourseId &&
          coursesLoaded &&
          courses.length === 0 &&
          !setupOpen
        }
        setupDone={setupSeen}
        course={
          mainView === "library" &&
          !!selectedCourseId &&
          !isWorkbenchView &&
          videosLoaded &&
          videos.length === 0 &&
          downloadCount === 0
        }
        courseFeatures={
          mainView === "library" &&
          !!selectedCourseId &&
          !isWorkbenchView &&
          videosLoaded &&
          videos.length > 0 &&
          downloadCount === 0
        }
        workbench={isWorkbenchView}
        navigate={(patch) => runAfterSettingsExit(() => go(patch))}
      />
    </div>
    {shared && <Suspense fallback={null}><SharedLesson key={shared} text={shared} courses={courses} openCourse={selectCourse} close={() => setShared("")} /></Suspense>}
    </ShellContext.Provider>
  );
}
