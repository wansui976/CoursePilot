import { createContext, useContext } from "react";
import type { ConceptNavigationState } from "@/features/knowledge/ConceptsPanel";
import type { ProcessingQueue } from "@/features/library/useProcessingQueue";
import type { Recorrection } from "@/features/library/useRecorrection";
import type { DueCard } from "@/lib/ipc";
import type { Course, Video } from "@/lib/types";

export type KnowledgeReturnState = {
  courseId: string;
  navigationState: ConceptNavigationState;
};

/**
 * 外壳（Home）交给各路由视图的共享状态与导航动作。
 *
 * 跨视图的导航要先过「未保存设置 / 打开的菜单与模态」这道关（runAfterWorkspaceTransient），
 * 还牵涉播放器的 pendingSeek 与知识点回跳——这些只有外壳知道，所以动作都由外壳实现，
 * 视图只管调用。视图自己的数据仍由各自的 query 获取。
 */
export interface Shell {
  isPhoneDevice: boolean;
  /**
   * 菜单、对话框改成贴底弹层：只在手机上（窄屏，或横屏矮到放不下浮层）。
   * iPad 竖屏虽然也走底部 Tab（isPhoneDevice），但 800 多宽的屏上铺满整宽的弹层像放大的手机，
   * 菜单贴着按钮弹、对话框居中更合适。
   */
  compactOverlays: boolean;
  shellWide: boolean;
  /** 桌面侧栏收起成只有图标的 rail：工作台在视频标题左边补一个返回。 */
  sidebarCollapsed: boolean;
  workbenchAvailableWidth: number;
  /** 窄屏「课程」Tab 根层：整屏课程列表代替课程库。 */
  showCourseListScreen: boolean;

  courseVideos: Video[];
  selectedCourse: Course | undefined;
  selectedVideo: Video | undefined;
  knowledgeReturn: KnowledgeReturnState | null;

  queue: ProcessingQueue;
  recorrection: Recorrection;
  videoQuery: string;
  setVideoQuery: (query: string) => void;

  /** 打开课程（folderId 缺省 = 根目录）。 */
  selectCourse: (courseId: string, folderId?: string | null) => void;
  clearCourseSelection: () => void;
  openVideo: (videoId: string) => void;
  openQueuedVideo: (video: Video) => void;
  openMainView: (view: "settings" | "recycle" | "dashboard") => void;
  /** 打开某个视频并跳到某一刻（当前视频直接 seek）；`autoplay`：打开就接着放。 */
  openVideoAt: (
    videoId: string,
    ms: number,
    options?: { keepClipQueue?: boolean; autoplay?: boolean },
  ) => void;
  /** 直接打开设置里的某个分类（报错旁的「去设置」）。 */
  openSettingsCategory: (category: string) => void;
  closeToLibrary: () => void;
  resumeStudy: (courseId: string, videoId: string, positionSec: number) => void;
  reviewJump: (card: DueCard) => void;
  conceptJump: (videoId: string, startMs: number, navigationState?: ConceptNavigationState) => void;
  /** 打开课程知识页，展开某个知识点并滚过去（笔记里的 [[知识点]]）。 */
  openConcept: (courseId: string, conceptId: string, conceptName: string) => void;
  /** 打开某门课的课程知识页。 */
  openKnowledge: (courseId: string) => void;
  closeConcepts: () => void;
  returnToKnowledge: () => void;
  returnFromVideo: () => void;
  goBackOneLevel: () => boolean;
  /**
   * 整页（设置、回收站、学习、队列）叠在视频会话上时，回到那个视频的入口；
   * 其余时候为 null。ViewHeader 据此在标题上方画一行面包屑。
   */
  videoReturn: { title: string; courseName: string | null; onReturn: () => void } | null;
  forgetQueuedVideo: (videoId: string) => void;
  setVideoFullscreen: (fullscreen: boolean) => void;

  registerTransientClose: (close: (() => HTMLElement | null | void) | null) => void;
  registerSettingsExitRequest: (request: ((continuation: () => void) => void) | null) => void;
  registerSettingsBackRequest: (request: (() => void) | null) => void;
}

export const ShellContext = createContext<Shell | null>(null);

/** 不在外壳里（单测、独立浮层）时返回 null，调用方据此隐藏依赖导航的入口。 */
export function useOptionalShell(): Shell | null {
  return useContext(ShellContext);
}

export function useShell(): Shell {
  const shell = useContext(ShellContext);
  if (!shell) throw new Error("useShell 只能在 Home 外壳内使用");
  return shell;
}
