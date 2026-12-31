import { isMobile } from "@/lib/platform";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { useTranslation } from "react-i18next";
import {
  Check,
  ChevronLeft,
  Download,
  HardDriveDownload,
  FolderPlus,
  LayoutGrid,
  Lightbulb,
  ScanSearch,
  List,
  ListOrdered,
  Loader2,
  MoreHorizontal,
  Play,
  Search,
  Shrink,
  X,
  ArrowDown,
  ArrowUp,
  CheckSquare,
  ChevronRight,
  FolderInput,
  Pencil,
  Trash2,
  Undo2,
  SpellCheck,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { firstScreenCount, firstScreenGridCount, type GridGeometry } from "@/lib/useProgressiveCount";
import { useStaggerEntrance } from "@/lib/useStaggerEntrance";
import { useMovable } from "@/lib/useMovable";
import { useBottomBar } from "@/lib/useBottomBar";
import { revealInScroller } from "@/lib/revealInScroller";
import { ProgressiveItems } from "@/ui/ProgressiveItems";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { useCreateCourse } from "@/features/library/CourseList";
import { ImportVideoButton } from "@/features/library/ImportVideoDialog";
import { SortableVideoItem } from "@/features/library/SortableVideos";
import { LectureCover } from "@/features/library/LectureCover";
import { Badge, type BadgeTone } from "@/ui/badge";
import { EmptyState } from "@/ui/empty-state";
import { ChalkboardEmpty } from "@/ui/ChalkboardEmpty";
import { ErrorNote } from "@/ui/ErrorNote";
import { LoadFailed } from "@/ui/LoadFailed";
import { IconButton } from "@/ui/icon-button";
import { Button } from "@/ui/button";
import { Skeleton } from "@/ui/skeleton";
import { Menu, MenuItem, MenuSeparator } from "@/ui/menu";
import { ipc } from "@/lib/ipc";
import { lectureOrder } from "@/lib/lectureOrder";
import { clearTasksForScope } from "@/lib/backgroundTasks";
import { useTaskNotices } from "@/lib/taskNotices";
import { stageMessage, waitingPosition } from "@/lib/pipelineProgress";
import { canRecorrect } from "@/lib/videoActions";
import type { CourseColor, Folder, ItemRef, Video, VideoListItem } from "@/lib/types";
import { formatMs } from "@/lib/time";
import { documentRangeLabel, resumePositionMs } from "@/lib/documents";
import { displayTitle } from "@/lib/videoTitle";
import { useFindExplanation } from "@/stores/findExplanation";
import { imageFilesFromClipboard, prepareAssistantImage } from "@/lib/assistantImages";
import {
  WATCHED_RATIO,
  readLastVideoId,
  readPlaybackProgress,
  usePlaybackRevision,
} from "@/lib/playback";
import { useJobs } from "@/stores/jobs";
import { isActiveDownload, isCancelableDownload, useDownloads } from "@/stores/downloads";
import { downloadBrief } from "@/lib/downloadProgress";
import type { DownloadJob } from "@/lib/ipc";
import type { ProcessingQueue } from "./useProcessingQueue";
import type { Recorrection } from "./useRecorrection";
import { LibraryOverview } from "./LibraryOverview";
import { canKeepOffline, keepOffline, useOfflineCopies } from "@/lib/offlineLecture";
import { FolderItem, SelectMark } from "./FolderItem";
import { RenameField } from "./RenameField";
import { MoveDialog, type MoveTarget } from "./MoveDialog";
import { DroppableCrumb, LibraryDnd } from "./LibraryDnd";
import { SearchResults, SearchSkeleton } from "./SearchResults";
import {
  childFolders,
  childVideos,
  containerOrder,
  crumbKey,
  folderKey,
  folderPath,
  nextFolderName,
  subtreeFolderIds,
  videoCountIn,
  videoKey,
} from "./folderTree";

const statusLabelKey = {
  pending: "home.statusPending",
  processing: "home.statusProcessing",
  done: "home.statusDone",
  failed: "home.statusFailed",
} as const;

const statusTone: Record<Video["processed_status"], BadgeTone> = {
  pending: "neutral",
  processing: "processing",
  done: "success",
  failed: "danger",
};

/** 首屏之后每批补挂几张卡片：一批的提交 + 排版压在一帧左右。 */
const PROGRESSIVE_STEP = 48;

/** 估首屏用的网格尺寸（library.css 的 .ca-grid）；卡片正文最矮约 70px（标题一行 + 信息行）。 */
const GRID_COMFORTABLE: GridGeometry = { minColumnWidth: 240, gap: 20, bodyHeight: 70, minColumns: 2 };
const GRID_COMPACT: GridGeometry = { minColumnWidth: 176, gap: 12, bodyHeight: 70, minColumns: 2 };
/** 网格顶在视口里最高到哪：页头最矮约 103px（窄了工具条折行更高）+ 网格上沿 16px。 */
const GRID_TOP_MIN_PX = 112;
/** 有「继续学习」时网格再往下让：卡 78px + 下沿留白，各尺寸实测 95～113px。 */
const RESUME_BANNER_MIN_PX = 92;

/** 「继续学习」要回到的那一讲：这门课最近打开、看了但没看完的。 */
function findResumeTarget(courseId: string, videos: readonly VideoListItem[]) {
  const lastId = readLastVideoId(courseId);
  if (!lastId) return null;
  const video = videos.find((item) => item.id === lastId);
  if (!video) return null;
  const progress = readPlaybackProgress(lastId);
  if (progress.ratio <= 0 || progress.ratio >= WATCHED_RATIO) return null;
  return { video, progress };
}

/** 还没挂上的卡片先占的空格（高度见 library.css 的 .ca-slot）。 */
function renderSlot(video: VideoListItem) {
  return <div key={video.id} className="ca-slot" aria-hidden="true" />;
}

function sameOrder(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

const VIEW_STORAGE_KEY = "course-ai-home-view";
const GRID_DENSITY_KEY = "course-ai-grid-density";

type GridDensity = "cozy" | "compact";

function readGridDensity(): GridDensity {
  if (typeof window === "undefined") return "cozy";
  return window.localStorage.getItem(GRID_DENSITY_KEY) === "compact"
    ? "compact"
    : "cozy";
}

type LibraryView = "grid" | "list";

function readInitialView(): LibraryView {
  if (typeof window === "undefined") return "grid";
  return window.localStorage.getItem(VIEW_STORAGE_KEY) === "list"
    ? "list"
    : "grid";
}

/** 与 Home 返回键逻辑同口径：最后一个真正可见的菜单。 */
function lastVisibleMenu() {
  const menus = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menu"]:not([hidden])'),
  ).filter(
    (menu) => !menu.closest('[hidden], [aria-hidden="true"], [data-state="inactive"]'),
  );
  return menus[menus.length - 1] ?? null;
}

/**
 * 课程库主区：未选课程时的空态 / 新建课程入口，选中课程后的顶栏（搜索、视图切换、
 * 知识点、导入）与视频网格/列表（拖拽排序、⋯ 菜单、就地改名、处理进度、续看横幅）。
 *
 * 菜单与改名框是本视图的临时层，经 onTransientCloseChange 注册给 Home 的系统返回。
 * 搜索词由 Home 持有：打开视频时本视图会卸载，返回后搜索应当还在。
 */
export function CourseLibraryView({
  courseId,
  folderId,
  onFolderChange,
  videoQuery,
  onVideoQueryChange,
  isPhoneDevice,
  queue,
  recorrection,
  openVideo,
  onBackToCourses,
  onOpenConcepts,
  onVideoDeleted,
  onSelectCourse,
  onResume,
  onTransientCloseChange,
  revealVideoId = null,
}: {
  courseId: string | null;
  /** 课程里当前打开的文件夹；null = 根目录。由路由持有：打开视频再返回、系统返回都能回到原层。 */
  folderId: string | null;
  onFolderChange: (folderId: string | null) => void;
  videoQuery: string;
  onVideoQueryChange: (query: string) => void;
  isPhoneDevice: boolean;
  queue: ProcessingQueue;
  recorrection: Recorrection;
  openVideo: (videoId: string) => void;
  onBackToCourses: () => void;
  onOpenConcepts: () => void;
  onVideoDeleted: (videoId: string) => void;
  onSelectCourse: (courseId: string) => void;
  onResume: (courseId: string, videoId: string, positionSec: number) => void;
  onTransientCloseChange?: (close: (() => HTMLElement | null) | null) => void;
  /** 刚从这个视频回来：先挂它前后的卡片，把它滚进视野（封面缩回的就是这张）。只在打开课程页时读一次。 */
  revealVideoId?: string | null;
}) {
  // 进度从库里回填（换设备、同步下来）后重新渲染：进度是渲染期直接读本地缓存的。
  usePlaybackRevision((state) => state.revision);
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const selectedCourseId = courseId;
  const setVideoQuery = onVideoQueryChange;
  const { startProcessing, activeJobFor, pipelineProgressFor, queuedVideos } = queue;
  const { recorrect, recorrectTarget, recorrectError, requestRecorrection } = recorrection;
  const jobsByVideo = useJobs((s) => s.byVideo);
  const queuedVideoIds = new Set(queuedVideos.map((video) => video.id));
  const downloadsById = useDownloads((s) => s.byId);
  const downloadOrder = useDownloads((s) => s.order);

  /**
   * 卡片上显示的处理状态。列表里的 processed_status 是查询缓存：后端在流水线真正
   * 跑起来时才把它改成 processing，而列表要等语音识别完成才会刷新——这段时间里
   * 卡片一直显示「待处理」（重试失败的视频时则一直显示「处理失败」）。
   * 所以有任务在跑的按「处理中」显示；排进队列的看当前阶段：失败了就是「处理失败」
   * （失败的视频会留在队列里显示原因，缓存却还停在「待处理」），其余都算「处理中」。
   * 已处理完的不改：之后续跑的 AI 步骤失败不代表视频处理失败。
   */
  function displayStatus(video: Video): Video["processed_status"] {
    const status = video.processed_status;
    if (status === "done") return status;
    const active = activeJobFor(video.id);
    if (active?.status === "running") return "processing";
    if (!queuedVideoIds.has(video.id)) return status;
    return active?.status === "failed" ? "failed" : "processing";
  }
  const {
    data: videos = [],
    isPending: videosPending,
    isLoadingError: videosError,
    error: videosErrorObj,
    refetch: refetchVideos,
  } = useQuery(queries.videos(selectedCourseId));
  // 整页只有一份「导入」：空课程时摆在黑板下面，有了视频就搬到页头。换位置不重挂，
  // 否则第一个视频一导进来、黑板撤掉，开着的导入对话框和失败提示会跟着没了。
  const importButton = useMovable();
  const coursesQuery = useQuery(queries.courses());
  const { data: courses = [] } = coursesQuery;
  const selectedCourse = courses.find((course) => course.id === selectedCourseId);
  const { data: folders = [], isPending: foldersPending } = useQuery(
    queries.folders(selectedCourseId),
  );
  // 当前文件夹已不在（被删了、或同步删掉了）：回到根目录。加载完之前先按路由里的算，不闪回根。
  const folderGone =
    folderId !== null && !foldersPending && !folders.some((folder) => folder.id === folderId);
  const currentFolderId = folderGone ? null : folderId;
  useEffect(() => {
    if (folderGone) onFolderChange(null);
  }, [folderGone, onFolderChange]);
  const currentPath = folderPath(folders, currentFolderId);
  const currentFolder = currentPath[currentPath.length - 1] ?? null;
  const levelFolders = childFolders(folders, currentFolderId);
  const levelVideos = childVideos(videos, currentFolderId);

  // 课程页上直接粘贴 / 拖进一张图片：当成「拍题找讲解」。输入框里粘贴、已经开着对话框时不接。
  useEffect(() => {
    if (!selectedCourseId) return;
    const courseId = selectedCourseId;
    const openWith = async (file: File) => {
      try {
        useFindExplanation.getState().open(courseId, await prepareAssistantImage(file));
      } catch {
        useFindExplanation.getState().open(courseId);
      }
    };
    const busy = (target: EventTarget | null) =>
      useFindExplanation.getState().request != null ||
      document.querySelector('[aria-modal="true"]') != null ||
      (target instanceof HTMLElement &&
        (target.isContentEditable || target.closest("input, textarea, [contenteditable]") != null));
    const onPaste = (event: ClipboardEvent) => {
      if (busy(event.target)) return;
      const file = imageFilesFromClipboard(event.clipboardData)[0];
      if (!file) return;
      event.preventDefault();
      void openWith(file);
    };
    const onDragOver = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    };
    const onDrop = (event: DragEvent) => {
      const file = Array.from(event.dataTransfer?.files ?? []).find((item) => item.type.startsWith("image/"));
      if (!file || busy(event.target)) return;
      event.preventDefault();
      void openWith(file);
    };
    window.addEventListener("paste", onPaste);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("paste", onPaste);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("drop", onDrop);
    };
  }, [selectedCourseId]);
  const [view, setView] = useState<LibraryView>(readInitialView);
  // 网格卡片密度（舒适/紧凑）：只影响网格列宽，切到列表视图无意义但保留记忆。
  const [gridDensity, setGridDensity] = useState<GridDensity>(readGridDensity);
  const [openMenuVideoId, setOpenMenuVideoId] = useState<string | null>(null);
  const [renamingVideoId, setRenamingVideoId] = useState<string | null>(null);
  const videoMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const renameOriginTriggerRef = useRef<HTMLButtonElement | null>(null);
  const renameBoxRef = useRef<HTMLDivElement | null>(null);
  const { createCourse, creatingCourse, createError } = useCreateCourse();

  // 顶栏副标「已看完 N 个」：本地按播放进度聚合，零后端改动。
  // 不 memo：看完一集从工作台返回时 videos 引用不变（react-query 结构共享），
  // memo 会停在旧值，而卡片 ov-bar 是渲染期直读 localStorage 反而是新的——同屏打架。
  // 直接渲染期算（几十集的规模，localStorage 读几十次无开销），与卡片进度同源同步。
  const watchedCount = videos.filter(
    (video) => readPlaybackProgress(video.id).ratio >= WATCHED_RATIO,
  ).length;
  // 顶栏搜索框：按 / 全局聚焦（只在搜索框确实渲染时挂监听）。
  const librarySearchRef = useRef<HTMLInputElement>(null);
  // 下载中的占位行也算内容：只有它们时（视频查询还没回来）搜索框与视图切换照样要有。
  const hasCourseDownloads = downloadOrder.some((id) => {
    const job = downloadsById[id];
    return (
      !!job && job.courseId === selectedCourseId && isActiveDownload(job.status)
    );
  });
  const librarySearchVisible = Boolean(
    selectedCourseId && (videos.length > 0 || hasCourseDownloads),
  );
  useEffect(() => {
    if (!librarySearchVisible) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      librarySearchRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [librarySearchVisible]);

  const normalizedQuery = videoQuery.trim().toLowerCase();
  // 搜索跨整门课（不分文件夹）；不搜时只看当前这一层。排序、上移 / 下移按这一层的全量计算。
  const visibleVideos = normalizedQuery
    ? videos.filter((video) =>
        displayTitle(video.title).toLowerCase().includes(normalizedQuery),
      )
    : levelVideos;
  const visibleFolders = normalizedQuery ? [] : levelFolders;
  // 「继续学习」hero：搜索过滤时（用户在找别的）、进了文件夹时不显示。
  const resume =
    selectedCourseId && !normalizedQuery && !currentFolderId
      ? findResumeTarget(selectedCourseId, videos)
      : null;
  // 几百讲的课：先挂首屏的卡片，其余分批补上（ProgressiveItems），打开 / 回到课程页不再一次卡住。
  // 网格按主区宽和卡片比例算（firstScreenGridCount），有「继续学习」时网格顶再往下让一截；
  // 列表一行约 56px 按 48 算，宁可多挂几行。
  const firstScreen =
    view === "list"
      ? firstScreenCount(Number.POSITIVE_INFINITY, 48)
      : firstScreenGridCount(
          gridDensity === "compact" ? GRID_COMPACT : GRID_COMFORTABLE,
          GRID_TOP_MIN_PX + (resume ? RESUME_BANNER_MIN_PX : 0),
        );
  // 从视频回来：要露出来的那张卡在这一层里的位置（只认打开课程页时那一个，换文件夹就不再管它）。
  const [revealOnMount] = useState(revealVideoId);
  const revealAnchor = revealOnMount ? visibleVideos.findIndex((video) => video.id === revealOnMount) : -1;
  const libraryScrollRef = useRef<HTMLDivElement>(null);
  // 进课程、换文件夹、切网格 / 列表时前几张卡片错峰入场。网格和列表在同一个位置上都是 div，
  // React 会复用同一个元素只换类名，所以视图也要算进 key，否则切过去不重播。
  const enterRef = useStaggerEntrance<HTMLDivElement>(`${selectedCourseId ?? ""}:${currentFolderId ?? ""}:${view}`);
  const revealedRef = useRef(false);
  const releaseRevealRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    // 视频列表到了之后只试一次：这张卡不在这一层、正在搜索（网格换成了搜索结果）就算了。
    if (revealedRef.current || !revealOnMount || videosPending) return;
    revealedRef.current = true;
    const scroller = libraryScrollRef.current;
    const card = scroller
      ? Array.from(scroller.querySelectorAll<HTMLElement>("[data-vt-video]")).find(
          (element) => element.dataset.vtVideo === revealOnMount,
        )
      : undefined;
    // 在提交里同步滚：封面缩回的过渡拍新画面时它已经在位。
    if (scroller && card) releaseRevealRef.current = revealInScroller(scroller, card);
  });
  useEffect(() => () => releaseRevealRef.current?.(), []);
  // 卡片上的讲次兜底要「在整门课里第几个」：先建好表，免得每张卡片各扫一遍整门课。
  const videoIndex = useMemo(() => new Map(videos.map((video, index) => [video.id, index])), [videos]);

  // 搜索走后端：标题 + 笔记，设置里打开「也搜文稿」时再加文稿。范围是当前这一层及其下所有子文件夹。
  // 停顿 200ms 再发，打字时不每个字都查一次；上一次的结果先留着，不闪空。
  const [searchTerm, setSearchTerm] = useState(normalizedQuery);
  useEffect(() => {
    const timer = window.setTimeout(() => setSearchTerm(videoQuery.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [videoQuery]);
  const search = useQuery({
    queryKey: qk.search.query(selectedCourseId, currentFolderId, searchTerm),
    queryFn: () => ipc.folders.search(selectedCourseId!, currentFolderId, searchTerm),
    enabled: !!selectedCourseId && searchTerm !== "" && normalizedQuery !== "",
    placeholderData: keepPreviousData,
  });
  const { data: searchTranscripts = false } = useQuery({
    queryKey: qk.searchTranscripts(),
    queryFn: async () => (await ipc.settings.get("search_transcripts")) === "true",
    enabled: !!selectedCourseId,
  });

  // 下载中的占位行：属于当前课程、仍在下载，摆在下完要放进的那个文件夹里（文件夹没了就放
  // 根目录，和后端一样），搜索时按标题匹配。完成后后端把视频登记进课程，占位行随之消失
  // （done/canceled 不再算 active）。
  const courseDownloads = useMemo(() => {
    if (!selectedCourseId) return [];
    return downloadOrder
      .map((id) => downloadsById[id])
      .filter((job): job is DownloadJob => {
        if (!job || job.courseId !== selectedCourseId) return false;
        if (!isActiveDownload(job.status)) return false;
        if (!normalizedQuery) {
          const home = folders.some((folder) => folder.id === job.folderId) ? job.folderId : null;
          return home === currentFolderId;
        }
        return job.title.toLowerCase().includes(normalizedQuery);
      });
  }, [currentFolderId, downloadOrder, downloadsById, folders, normalizedQuery, selectedCourseId]);

  const refreshCourse = useCallback(
    (courseIds: (string | null)[]) =>
      Promise.all(
        [...new Set(courseIds)].flatMap((id) => [
          queryClient.invalidateQueries({ queryKey: qk.folders(id) }),
          queryClient.invalidateQueries({ queryKey: qk.videos.list(id) }),
        ]),
      ),
    [queryClient],
  );

  // 这一层的排序：文件夹在前、视频在后，整层一起交给后端（它会整课重编号）。
  const reorderLevel = useMutation({
    mutationFn: ({ folderIds, videoIds }: { folderIds: string[]; videoIds: string[] }) =>
      ipc.folders.reorder(selectedCourseId!, currentFolderId, containerOrder(folderIds, videoIds)),
    // 乐观更新：松手就按新顺序渲染。视频在全课列表里各回各的槽位，文件夹沿用原来那几个号。
    onMutate: ({ folderIds, videoIds }) => {
      queryClient.setQueryData<VideoListItem[]>(qk.videos.list(selectedCourseId), (old) => {
        if (!old) return old;
        const byId = new Map(old.map((video) => [video.id, video]));
        const queue = videoIds.flatMap((id) => byId.get(id) ?? []);
        const moved = new Set(videoIds);
        return old.map((video) => (moved.has(video.id) ? (queue.shift() ?? video) : video));
      });
      queryClient.setQueryData<Folder[]>(qk.folders(selectedCourseId), (old) => {
        if (!old) return old;
        const slots = folderIds
          .map((id) => old.find((folder) => folder.id === id)?.order_index ?? 0)
          .sort((a, b) => a - b);
        return old.map((folder) => {
          const index = folderIds.indexOf(folder.id);
          return index < 0 ? folder : { ...folder, order_index: slots[index] };
        });
      });
    },
    onSettled: () => refreshCourse([selectedCourseId]),
  });

  // 按标题里的讲次（P03、第十二讲、Lecture 3、03 开头）重排这一层：一次性动作，之后照样能拖。
  // 顺序已经对了就不给这个按钮；排完给「撤销」，直到这一层的顺序又被改动。
  const levelVideoIds = levelVideos.map((video) => video.id);
  const lectureSorted = lectureOrder(
    levelVideos.map((video) => ({ id: video.id, title: displayTitle(video.title) })),
  );
  const [sortUndo, setSortUndo] = useState<{ before: string[]; after: string[] } | null>(null);
  const canSortByLecture = lectureSorted !== null && !sameOrder(lectureSorted, levelVideoIds);
  const canUndoSort = sortUndo !== null && sameOrder(sortUndo.after, levelVideoIds);
  // 手机上「知识点」「找讲解」放得下就写字；那一行还有排序、
  // 界面不是中文（字长一倍）、或屏幕很窄时只留图标。横屏手机工具条只排一行，窄的那种（SE）同样处理。
  const sortShown = canSortByLecture || canUndoSort;
  const longLabels = !i18n.language.startsWith("zh");
  const toolLabelClass =
    sortShown && longLabels
      ? "max-sm:sr-only [@media(max-height:500px)]:sr-only"
      : sortShown || longLabels
        ? "max-sm:sr-only [@media(max-height:500px)_and_(max-width:760px)]:sr-only"
        : "max-[369px]:sr-only";
  function sortByLecture() {
    if (!lectureSorted) return;
    setSortUndo({ before: levelVideoIds, after: lectureSorted });
    reorderLevel.mutate({ folderIds: levelFolders.map((folder) => folder.id), videoIds: lectureSorted });
  }
  function undoSort() {
    if (!sortUndo) return;
    setSortUndo(null);
    reorderLevel.mutate({ folderIds: levelFolders.map((folder) => folder.id), videoIds: sortUndo.before });
  }

  // 移动（拖到文件夹 / 面包屑，或「移动到…」）：可跨课程。
  const [moveRequest, setMoveRequest] = useState<ItemRef[] | null>(null);
  const moveItems = useMutation({
    mutationFn: ({ items, target }: { items: ItemRef[]; target: MoveTarget }) =>
      ipc.folders.move(target.courseId, target.folderId, items),
    onSuccess: async (_data, { target }) => {
      setMoveRequest(null);
      exitSelection();
      await refreshCourse([selectedCourseId, target.courseId]);
      await queryClient.invalidateQueries({ queryKey: qk.courses() });
    },
    onError: () => void refreshCourse([selectedCourseId]),
  });
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const createFolder = useMutation({
    mutationFn: () =>
      ipc.folders.create(
        selectedCourseId!,
        currentFolderId,
        nextFolderName(levelFolders, t("folders.newFolder")),
      ),
    // 像 Finder：新建后立刻进入改名。
    onSuccess: async (folder) => {
      await refreshCourse([selectedCourseId]);
      setRenamingFolderId(folder.id);
    },
  });
  // 没存成：原因写在页头下面，改名框还开着、字也还在。
  const renameVideo = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) => ipc.videos.updateTitle(id, title),
  });
  const folderEdit = useMutation({
    mutationFn: async (
      edit: { id: string; name: string } | { id: string; color: CourseColor | null },
    ) => {
      if ("name" in edit) await ipc.folders.rename(edit.id, edit.name);
      else await ipc.folders.setColor(edit.id, edit.color);
    },
    onSettled: () => refreshCourse([selectedCourseId]),
  });

  async function deleteFolder(folder: Folder) {
    const count = videoCountIn(folders, videos, folder.id);
    const ok = await confirmDialog(
      count > 0
        ? t("folders.deleteConfirmWithVideos", { name: folder.name, count })
        : t("folders.deleteConfirm", { name: folder.name }),
      {
        title: t("folders.delete"),
        kind: "warning",
        okLabel: t("home.deleteLabel"),
        cancelLabel: t("home.cancel"),
      },
    );
    if (!ok) return;
    const subtree = subtreeFolderIds(folders, folder.id);
    const videoIds = videos
      .filter((video) => video.folder_id && subtree.has(video.folder_id))
      .map((video) => video.id);
    await ipc.folders.delete(folder.id);
    for (const videoId of videoIds) {
      clearTasksForScope(queryClient, { videoId });
      useTaskNotices.getState().clearScope({ videoId });
      onVideoDeleted(videoId);
    }
    if (currentFolderId && subtree.has(currentFolderId)) onFolderChange(folder.parent_id);
    await refreshCourse([selectedCourseId]);
    await queryClient.invalidateQueries({ queryKey: qk.trash() });
  }

  // ---------- 批量选择 ----------
  // 键是拖放用的 f:/v: 前缀键，文件夹和视频同在一个集合里。换课程 / 换层时清空。
  const [selecting, setSelecting] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const selectionAnchor = useRef<string | null>(null);
  // 手机上存到本机的在线讲次：没网也能看，卡片和列表上标一下。
  const keptIds = new Set(useOfflineCopies()?.flatMap((copy) => (copy.complete ? copy.videoId : [])));
  const exitSelection = useCallback(() => {
    setSelecting(false);
    setSelectedKeys(new Set());
    selectionAnchor.current = null;
  }, []);
  useEffect(() => {
    exitSelection();
  }, [exitSelection, selectedCourseId, currentFolderId]);
  // 搜索时屏幕上是搜索结果（当前这一层及子文件夹），不是可勾选的卡片：留在选择模式的话，
  // 「全选」会按标题选中整门课里看不见的视频，一删就进了回收站。开始搜索就退出选择。
  useEffect(() => {
    if (normalizedQuery) exitSelection();
  }, [exitSelection, normalizedQuery]);
  useEffect(() => {
    if (!selecting) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      exitSelection();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [exitSelection, selecting]);
  // 手机 / 平板上多选时收起助手浮球（design.css）：它压着底部的操作条，「已选 N 项」会被挤没。
  useBottomBar(isPhoneDevice && selecting);

  /** 卡片点击：选择模式下、或按着 ⌘/Ctrl/Shift 时是勾选（Shift 选一段），否则执行默认动作。 */
  function clickItem(
    event: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; preventDefault: () => void },
    key: string,
    open: () => void,
  ) {
    const modified = event.metaKey || event.ctrlKey || event.shiftKey;
    if (!selecting && !modified) {
      open();
      return;
    }
    event.preventDefault();
    const order = [
      ...visibleFolders.map((folder) => folderKey(folder.id)),
      ...visibleVideos.map((video) => videoKey(video.id)),
    ];
    setSelecting(true);
    setSelectedKeys((current) => {
      const next = new Set(current);
      const anchor = selectionAnchor.current;
      if (event.shiftKey && anchor && order.includes(anchor)) {
        const [from, to] = [order.indexOf(anchor), order.indexOf(key)].sort((a, b) => a - b);
        for (const item of order.slice(from, to + 1)) next.add(item);
      } else if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
    if (!event.shiftKey) selectionAnchor.current = key;
  }

  const selectedItems: ItemRef[] = [...selectedKeys].flatMap((key): ItemRef[] => {
    if (key.startsWith("f:")) return [{ kind: "folder" as const, id: key.slice(2) }];
    if (key.startsWith("v:")) return [{ kind: "video" as const, id: key.slice(2) }];
    return [];
  });

  /** 所选的视频：直接选中的，加上选中文件夹（连同子文件夹）里的。 */
  function videosInSelection(): Video[] {
    const folderIds = selectedItems.filter((item) => item.kind === "folder").map((item) => item.id);
    const covered = new Set(folderIds.flatMap((id) => [...subtreeFolderIds(folders, id)]));
    const picked = new Set(selectedItems.filter((item) => item.kind === "video").map((item) => item.id));
    return videos.filter(
      (video) => picked.has(video.id) || (video.folder_id ? covered.has(video.folder_id) : false),
    );
  }

  /**
   * 所选里能「开始处理」的，去掉已处理完、正在处理 / 排队中的。一门课在第一层全选，就是整门课
   * 没处理的都排进去。后端按「同时处理的视频数」排队，一次点几十个也只会同时跑那几个。
   */
  function processableSelection(): Video[] {
    return videosInSelection().filter((video) => {
      const status = displayStatus(video);
      return status === "pending" || status === "failed";
    });
  }

  /** 所选里能存到本机的（手机上在线看的 B 站讲次），去掉已经存了的。 */
  function keepableSelection(): Video[] {
    return videosInSelection().filter((video) => canKeepOffline(video) && !keptIds.has(video.id));
  }

  function processSelected() {
    const targets = processableSelection();
    for (const video of targets) startProcessing(video);
    exitSelection();
  }

  async function deleteSelected() {
    const folderIds = selectedItems.filter((item) => item.kind === "folder").map((item) => item.id);
    // 选中的视频若本就在选中的文件夹里，删文件夹时已一并进回收站。
    const covered = new Set(folderIds.flatMap((id) => [...subtreeFolderIds(folders, id)]));
    const videoIds = selectedItems
      .filter((item) => item.kind === "video")
      .map((item) => item.id)
      .filter((id) => {
        const folderId = videos.find((video) => video.id === id)?.folder_id;
        return !(folderId && covered.has(folderId));
      });
    const trashed = videos
      .filter((video) =>
        videoIds.includes(video.id) || (video.folder_id ? covered.has(video.folder_id) : false),
      )
      .map((video) => video.id);
    const ok = await confirmDialog(
      t("library.deleteSelectedConfirm", { count: selectedItems.length, videos: trashed.length }),
      {
        title: t("library.deleteSelected"),
        kind: "warning",
        okLabel: t("home.deleteLabel"),
        cancelLabel: t("home.cancel"),
      },
    );
    if (!ok) return;
    try {
      for (const id of folderIds) {
        if (folders.some((folder) => folder.id === id)) await ipc.folders.delete(id);
      }
      for (const id of videoIds) await ipc.videos.delete(id);
    } finally {
      for (const videoId of trashed) {
        clearTasksForScope(queryClient, { videoId });
        useTaskNotices.getState().clearScope({ videoId });
        onVideoDeleted(videoId);
      }
      exitSelection();
      await refreshCourse([selectedCourseId]);
      await queryClient.invalidateQueries({ queryKey: qk.trash() });
    }
  }

  function openFolder(id: string | null) {
    setVideoQuery("");
    onFolderChange(id);
  }

  function changeView(next: LibraryView) {
    setView(next);
    window.localStorage.setItem(VIEW_STORAGE_KEY, next);
  }

  // 网格密度：舒适 ↔ 紧凑，只影响网格列宽。
  function toggleGridDensity() {
    setGridDensity((current) => {
      const next = current === "cozy" ? "compact" : "cozy";
      window.localStorage.setItem(GRID_DENSITY_KEY, next);
      return next;
    });
  }

  // 卡片「⋯」菜单:点菜单与触发按钮之外的任意位置即收起(都打了 data-video-menu)。
  useEffect(() => {
    if (!openMenuVideoId) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-video-menu]")) return;
      setOpenMenuVideoId(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [openMenuVideoId]);

  const restoreFocus = useCallback((target: HTMLElement | null) => {
    queueMicrotask(() => {
      if (target?.isConnected) target.focus();
    });
  }, []);

  const closeVideoMenuAndRestoreFocus = useCallback(() => {
    const trigger = videoMenuTriggerRef.current;
    setOpenMenuVideoId(null);
    restoreFocus(trigger);
  }, [restoreFocus]);

  const cancelVideoRename = useCallback(() => {
    const trigger = renameOriginTriggerRef.current;
    setRenamingVideoId(null);
    restoreFocus(trigger);
  }, [restoreFocus]);

  async function saveRenamedVideo(video: Video, title: string) {
    const originTrigger = renameOriginTriggerRef.current;
    if (title !== displayTitle(video.title)) await renameVideo.mutateAsync({ id: video.id, title });
    // 存的时候人已经去做别的了（焦点不在框里），不把焦点抢回来。
    const shouldRestoreFocus = renameBoxRef.current?.contains(document.activeElement) ?? false;
    setRenamingVideoId(null);
    if (shouldRestoreFocus) restoreFocus(originTrigger);
    if (title !== displayTitle(video.title))
      await queryClient.invalidateQueries({ queryKey: qk.videos.list(selectedCourseId) });
  }

  async function deleteVideo(videoId: string) {
    const ok = await confirmDialog(
      t("home.deleteConfirm"),
      { title: t("home.deleteTitle"), kind: "warning", okLabel: t("home.deleteLabel"), cancelLabel: t("home.cancel") },
    );
    if (!ok) return;
    await ipc.videos.delete(videoId);
    // 删掉的视频不该再出现在后台任务/完成提示里（「查看」会打开失败）。
    clearTasksForScope(queryClient, { videoId });
    useTaskNotices.getState().clearScope({ videoId });
    onVideoDeleted(videoId);
    await queryClient.invalidateQueries({ queryKey: qk.videos.list(selectedCourseId) });
    await queryClient.invalidateQueries({ queryKey: qk.trash() });
  }

  // 视频卡片上的「⋯」操作按钮（网格/列表共用）。
  function videoOptionsButton(video: Video) {
    return (
      <IconButton
        ref={(node) => {
          if (openMenuVideoId === video.id && node) videoMenuTriggerRef.current = node;
        }}
        type="button"
        aria-label={t("home.videoActions")}
        aria-haspopup="menu"
        aria-expanded={openMenuVideoId === video.id}
        data-video-menu
        className="ca-touch-44 ca-card-more absolute right-3 top-3 h-7 w-7 rounded-full"
        onClick={(event) => {
          videoMenuTriggerRef.current = event.currentTarget;
          setOpenMenuVideoId((id) => (id === video.id ? null : video.id));
        }}
      >
        <MoreHorizontal className="h-3.5 w-3.5" />
      </IconButton>
    );
  }

  // 菜单要按「有没有文稿」在「重新纠错」和「开始处理」之间选，所以收的是列表条目而不是裸 Video。
  function videoMenu(video: VideoListItem) {
    if (openMenuVideoId !== video.id) return null;
    const index = levelVideos.findIndex((item) => item.id === video.id);
    // 拖拽排序的键盘/无障碍替代：在这一层里与相邻视频交换位置，走同一个乐观更新 mutation。
    const moveTo = (targetIndex: number) => {
      setOpenMenuVideoId(null);
      const ids = levelVideos.map((item) => item.id);
      const [moved] = ids.splice(index, 1);
      ids.splice(targetIndex, 0, moved);
      reorderLevel.mutate({ folderIds: levelFolders.map((folder) => folder.id), videoIds: ids });
    };
    return (
      <Menu
        aria-label={t("home.videoActionsMenu")}
        data-video-menu
        className="absolute right-3 top-12 z-20 w-40"
        onClose={() => setOpenMenuVideoId(null)}
        triggerRef={videoMenuTriggerRef}
      >
        <MenuItem
          className="ca-touch-44 flex items-center gap-2"
          onClick={() => {
            renameOriginTriggerRef.current = videoMenuTriggerRef.current;
            setOpenMenuVideoId(null);
            setRenamingVideoId(video.id);
          }}
        >
          <Pencil aria-hidden="true" className="h-4 w-4 flex-none text-[var(--text-3)]" />
          {t("home.editTitle")}
        </MenuItem>
        {/* 过滤态下移动的是全量列表位置、界面上看不出效果，藏掉避免困惑。 */}
        {!normalizedQuery && index > 0 && (
          <MenuItem className="ca-touch-44 flex items-center gap-2" onClick={() => moveTo(index - 1)}>
            <ArrowUp aria-hidden="true" className="h-4 w-4 flex-none text-[var(--text-3)]" />
            {t("home.moveUp")}
          </MenuItem>
        )}
        {!normalizedQuery && index !== -1 && index < levelVideos.length - 1 && (
          <MenuItem className="ca-touch-44 flex items-center gap-2" onClick={() => moveTo(index + 1)}>
            <ArrowDown aria-hidden="true" className="h-4 w-4 flex-none text-[var(--text-3)]" />
            {t("home.moveDown")}
          </MenuItem>
        )}
        <MenuItem
          className="ca-touch-44 flex items-center gap-2"
          onClick={() => {
            setOpenMenuVideoId(null);
            moveItems.reset();
            setMoveRequest([{ kind: "video", id: video.id }]);
          }}
        >
          <FolderInput aria-hidden="true" className="h-4 w-4 flex-none text-[var(--text-3)]" />
          {t("folders.moveTo")}
        </MenuItem>
        <MenuItem
          className="ca-touch-44 flex items-center gap-2"
          disabled={canRecorrect(video) && recorrect.isPending}
          onClick={() => {
            setOpenMenuVideoId(null);
            if (canRecorrect(video)) {
              if (recorrect.isPending) return;
              void requestRecorrection(video);
            } else {
              startProcessing(video);
            }
          }}
        >
          {canRecorrect(video) ? (
            <SpellCheck aria-hidden="true" className="h-4 w-4 flex-none text-[var(--text-3)]" />
          ) : (
            <Play aria-hidden="true" className="h-4 w-4 flex-none text-[var(--text-3)]" />
          )}
          {canRecorrect(video)
            ? recorrect.isPending && recorrect.variables?.videoId === video.id
              ? t("home.correcting")
              : t("home.reCorrect")
            : t("home.startProcessing")}
        </MenuItem>
        {/* 危险操作放最后并用分隔线隔开，避免夹在常规操作中间被误点。 */}
        <MenuSeparator />
        <MenuItem
          tone="danger"
          className="ca-touch-44 flex items-center gap-2"
          onClick={() => {
            setOpenMenuVideoId(null);
            void deleteVideo(video.id);
          }}
        >
          <Trash2 aria-hidden="true" className="h-4 w-4 flex-none" />
          {t("home.delete")}
        </MenuItem>
      </Menu>
    );
  }

  function videoRenameBox(video: Video) {
    if (renamingVideoId !== video.id) return null;
    return (
      <RenameField
        ref={renameBoxRef}
        title={t("home.editTitle")}
        label={t("home.videoTitle")}
        initial={displayTitle(video.title)}
        onDone={(title) => (title ? saveRenamedVideo(video, title) : cancelVideoRename())}
      />
    );
  }

  /** 登记进了处理队列、还没轮到它。 */
  function isWaiting(video: VideoListItem) {
    return displayStatus(video) === "processing" && waitingPosition(activeJobFor(video.id)) != null;
  }

  function statusBadge(video: Video) {
    const status = displayStatus(video);
    return (
      <Badge
        data-testid="video-status-badge"
        tone={statusTone[status]}
      >
        {t(statusLabelKey[status])}
      </Badge>
    );
  }

  // 下载中占位卡：真实视频要等下载完成才登记，先用一张卡把进度摆出来。
  function renderDownloadGridCard(job: DownloadJob) {
    const { percent, text } = downloadBrief(job, t);
    return (
      <article
        key={job.id}
        className="ca-card relative"
        data-testid="download-placeholder"
      >
        <div className="ca-thumb">
          <span className="absolute inset-0 grid place-items-center bg-[var(--surface-card-hover)]">
            <Download
              className="h-6 w-6 text-[var(--text-faint)]"
              aria-hidden="true"
            />
          </span>
          {job.status !== "queued" && (
            <span className="st">
              <Badge tone="processing">{t("downloads.downloading")}</Badge>
            </span>
          )}
        </div>
        <div className="ca-card-body">
          <span className="ca-card-title">{displayTitle(job.title)}</span>
          {/* 右边让开取消钮；「下载中」封面角上已经写着。 */}
          <span className="ca-card-meta pr-7">
            {percent != null && (
              <span className="ca-meta-progress" aria-hidden="true">
                <i style={{ width: `${percent}%` }} />
              </span>
            )}
            <span
              className="ca-meta-text accent"
              aria-label={percent != null ? t("downloads.placeholder", { percent }) : undefined}
            >
              {text}
            </span>
          </span>
        </div>
        {isCancelableDownload(job.status) && (
          <button
            type="button"
            aria-label={t("downloads.cancel")}
            title={t("downloads.cancel")}
            onClick={() => {
              void ipc.downloads.cancel(job.id).catch(() => {});
            }}
            className="ca-touch-44 absolute bottom-2 right-2 pointer-coarse:bottom-0 pointer-coarse:right-0 z-10 flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-faint)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--status-err)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </article>
    );
  }

  // 列表占位行：与真实行同列宽，进度列显示「下载中 N%」；还在排队的不转圈。
  function renderDownloadListRow(job: DownloadJob) {
    const waiting = job.status === "queued";
    const { percent, text } = downloadBrief(job, t);
    return (
      <article
        key={job.id}
        className="ca-row relative"
        data-testid="download-placeholder"
      >
        <div className="row-button">
          <span className="row-main">
            <span className="row-thumb">
              <span className="absolute inset-0 grid place-items-center bg-[var(--surface-card-hover)]">
                <Download
                  className="h-4 w-4 text-[var(--text-faint)]"
                  aria-hidden="true"
                />
              </span>
            </span>
            <span className="row-name">
              <span className="t">{displayTitle(job.title)}</span>
              <span className="s">{t(waiting ? "downloads.queued" : "downloads.downloading")}</span>
            </span>
          </span>
          <span className={waiting ? "c-progress" : "c-progress processing"}>
            {!waiting && <Loader2 className="h-3 w-3 flex-none animate-spin" aria-hidden="true" />}
            <span className="min-w-0 truncate">
              {percent != null ? t("downloads.placeholder", { percent }) : text}
            </span>
          </span>
          <span className="c-dur">--:--</span>
        </div>
        {isCancelableDownload(job.status) && (
          <button
            type="button"
            aria-label={t("downloads.cancel")}
            title={t("downloads.cancel")}
            onClick={() => {
              void ipc.downloads.cancel(job.id).catch(() => {});
            }}
            className="ca-touch-44 absolute right-3 top-1/2 grid h-8 w-8 -translate-y-1/2 place-items-center rounded-md text-[var(--text-faint)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--status-err)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </article>
    );
  }

  function renderVideoGridCard(video: VideoListItem) {
    const progress = readPlaybackProgress(video.id);
    // 教材没有时长，写页码范围（本地记的「时长」是按页折算的，不是真时间）。
    const pageRange = documentRangeLabel(video);
    const durationMs = pageRange
      ? null
      : video.duration_ms ?? (progress.durationSec ? Math.round(progress.durationSec * 1000) : null);
    return (
      <article
        key={video.id}
        className="ca-card group relative"
        data-selected={selectedKeys.has(videoKey(video.id)) || undefined}
        data-renaming={renamingVideoId === video.id || undefined}
      >
        <button
          className="w-full text-left"
          aria-label={
            selecting
              ? t("library.selectItem", { name: displayTitle(video.title) })
              : t("home.openVideo", { title: displayTitle(video.title) })
          }
          aria-pressed={selecting ? selectedKeys.has(videoKey(video.id)) : undefined}
          onClick={(event) => clickItem(event, videoKey(video.id), () => openVideo(video.id))}
        >
          <span className="ca-thumb" data-vt-video={video.id}>
            <LectureCover
              videoId={video.id}
              title={video.title}
              course={selectedCourse}
              showCaption={false}
              index={videoIndex.get(video.id)}
              className="absolute inset-0 h-full w-full"
            />
            {/* 悬停快捷播放：整卡本就是一个可点按钮，这里只做视觉 affordance（装饰，不嵌套真按钮）。
                选择模式下点卡片是勾选，不画播放按钮。 */}
            {!selecting && (
              <span
                aria-hidden="true"
                className="ca-card-play pointer-events-none absolute inset-0 z-10 grid place-items-center"
              >
                <span className="ca-card-play-disc flex h-11 w-11 items-center justify-center rounded-full bg-black/55 text-white ring-1 ring-white/25">
                  <Play className="h-5 w-5 translate-x-px fill-current" />
                </span>
              </span>
            )}
            {/* 「已处理」是常态，不再每张卡都挂徽标；只有待处理/处理中/失败才提示。 */}
            {/* 排队的那几个在信息行里写排到第几位，封面上不再挂「处理中」。 */}
            {displayStatus(video) !== "done" && !isWaiting(video) && (
              <span className="st">{statusBadge(video)}</span>
            )}
            {/* 时长未知就不显示角标：假的「00:00」会让人以为视频是空的。 */}
            {pageRange ? (
              <span className="dur">{pageRange}</span>
            ) : durationMs != null ? (
              <span className="dur">
                {keptIds.has(video.id) && <KeptMark />}
                {formatMs(durationMs)}
              </span>
            ) : null}
            {/* 「已看完」只写在卡片下方的信息行里，封面上不再重复挂一枚徽标。 */}
            {progress.ratio > 0 && progress.ratio < WATCHED_RATIO && (
              <span
                className="ov-bar"
                aria-label={t("home.watchedPercent", { percent: Math.round(progress.ratio * 100) })}
              >
                <i style={{ width: `${progress.ratio * 100}%` }} />
              </span>
            )}
          </span>
          <span className="ca-card-body">
            <span className="ca-card-title">
              {displayTitle(video.title)}
            </span>
            {renderVideoMetaLine(video, progress)}
          </span>
        </button>
        {selecting ? (
          <SelectMark selected={selectedKeys.has(videoKey(video.id))} />
        ) : (
          videoOptionsButton(video)
        )}
        {videoMenu(video)}
        {videoRenameBox(video)}
      </article>
    );
  }

  /** 卡片 body 的学习信息行：看到哪 / ✓ 已看完 / 处理中实时进度 / 失败提示。
   *  时长（教材是页码范围）已经写在封面右下角，这里不再重复。 */
  function renderVideoMetaLine(
    video: VideoListItem,
    progress: ReturnType<typeof readPlaybackProgress>,
  ) {
    const jobs = jobsByVideo[video.id] ?? {};
    const hasJobs = Object.keys(jobs).length > 0;
    // 处理中：jobs 数据到了才接管 meta 行；没到退回静态「处理中」徽标，不显示空进度条。
    if (displayStatus(video) === "processing" && hasJobs) {
      const stage = activeJobFor(video.id);
      if (isWaiting(video)) {
        return (
          <span className="ca-card-meta">
            <span className="ca-meta-text">{stageMessage(stage, t)}</span>
          </span>
        );
      }
      return (
        <span className="ca-card-meta">
          <span className="ca-meta-progress" aria-hidden="true">
            <i style={{ width: `${Math.round(pipelineProgressFor(video.id) * 100)}%` }} />
          </span>
          {/* svg 默认是 block：不包成横向 flex，转圈图标会独占一行、把卡片撑高一截。 */}
          <span className="ca-meta-text accent flex flex-none items-center gap-1">
            <Loader2 className="h-3 w-3 flex-none animate-spin" aria-hidden="true" />
            <span className="max-w-[9em] truncate">{stageMessage(stage, t)}</span>
          </span>
        </span>
      );
    }
    if (displayStatus(video) === "failed") {
      return (
        <span className="ca-card-meta">
          <span className="ca-meta-text err truncate">{t("home.processingFailedMeta")}</span>
        </span>
      );
    }
    if (progress.ratio >= WATCHED_RATIO) {
      return (
        <span className="ca-card-meta">
          <span className="ca-meta-text ok">{`✓ ${t("home.watched")}`}</span>
        </span>
      );
    }
    if (progress.ratio > 0) {
      const percent = Math.round(progress.ratio * 100);
      return (
        <span className="ca-card-meta">
          <span className="ca-meta-text accent">
            {t("home.watchedPercentShort", { percent })}
          </span>
        </span>
      );
    }
    return (
      <span className="ca-card-meta">
        <span className="ca-meta-text idle">{t("home.notWatched")}</span>
      </span>
    );
  }

  function renderVideoListRow(video: VideoListItem) {
    const progress = readPlaybackProgress(video.id);
    const pageRange = documentRangeLabel(video);
    const durationMs = pageRange
      ? null
      : video.duration_ms ?? (progress.durationSec ? Math.round(progress.durationSec * 1000) : null);
    // 列表要保持列对齐，时长未知显示占位而不是假的 00:00；教材写页码范围。
    const durationText = pageRange ?? (durationMs ? formatMs(durationMs) : "--:--");
    return (
      <article
        key={video.id}
        className="ca-row group relative"
        data-selected={selectedKeys.has(videoKey(video.id)) || undefined}
        data-renaming={renamingVideoId === video.id || undefined}
      >
        <button
          className="row-button"
          aria-label={
            selecting
              ? t("library.selectItem", { name: displayTitle(video.title) })
              : t("home.openVideo", { title: displayTitle(video.title) })
          }
          aria-pressed={selecting ? selectedKeys.has(videoKey(video.id)) : undefined}
          onClick={(event) => clickItem(event, videoKey(video.id), () => openVideo(video.id))}
        >
          <span className="row-main">
            <span className="row-thumb" data-vt-video={video.id}>
              <LectureCover
              videoId={video.id}
              title={video.title}
              course={selectedCourse}
              showCaption={false}
              index={videoIndex.get(video.id)}
              className="absolute inset-0 h-full w-full"
            />
              {progress.ratio >= WATCHED_RATIO && (
                <span className="done" role="img" aria-label={t("home.watched")}>
                  <Check className="h-3 w-3" />
                </span>
              )}
              {progress.ratio > 0 && progress.ratio < WATCHED_RATIO && (
                <span
                  className="ov-bar"
                  aria-label={t("home.watchedPercent", { percent: Math.round(progress.ratio * 100) })}
                >
                  <i style={{ width: `${progress.ratio * 100}%` }} />
                </span>
              )}
            </span>
            <span className="row-name">
              <span className="t">{displayTitle(video.title)}</span>
              <span className="s">
                {keptIds.has(video.id) && <KeptMark />}
                {durationText}
              </span>
            </span>
          </span>
          {renderListProgressCell(video, progress)}
          <span className="c-dur">{durationText}</span>
        </button>
        {selecting ? (
          <SelectMark selected={selectedKeys.has(videoKey(video.id))} />
        ) : (
          videoOptionsButton(video)
        )}
        {videoMenu(video)}
        {videoRenameBox(video)}
      </article>
    );
  }

  /** 列表「进度」列：处理中/失败由文字承担（状态徽标不再单列），看完/已看/未看三态文字。 */
  function renderListProgressCell(
    video: VideoListItem,
    progress: ReturnType<typeof readPlaybackProgress>,
  ) {
    const jobs = jobsByVideo[video.id] ?? {};
    const hasJobs = Object.keys(jobs).length > 0;
    if (displayStatus(video) === "processing" && hasJobs) {
      const message = stageMessage(activeJobFor(video.id), t);
      // 还在排队的没有进度可说：只写排到第几位，不转圈、不写 0%。
      if (isWaiting(video)) return <span className="c-progress">{message}</span>;
      return (
        <span className="c-progress processing" title={message}>
          <Loader2 className="h-3 w-3 flex-none animate-spin" aria-hidden="true" />
          <span className="min-w-0 truncate">{message}</span>
          <span className="accent flex-none">{Math.round(pipelineProgressFor(video.id) * 100)}%</span>
        </span>
      );
    }
    if (displayStatus(video) === "failed") {
      return <span className="c-progress err">{t("home.processingFailedMeta")}</span>;
    }
    if (progress.ratio >= WATCHED_RATIO) {
      return <span className="c-progress ok">{`✓ ${t("home.watched")}`}</span>;
    }
    if (progress.ratio > 0) {
      return (
        <span className="c-progress accent">
          {t("home.watchedPercentShort", { percent: Math.round(progress.ratio * 100) })}
        </span>
      );
    }
    return <span className="c-progress">{t("home.notWatched")}</span>;
  }

  // 「继续学习」hero 卡：该课程最近打开、且看了但没看完的视频，一键回到工作台
  // （播放器自带断点续播）。显示条件见上面的 resume。
  function renderContinueBanner() {
    if (!resume) return null;
    const { video: lastVideo, progress } = resume;
    const lastId = lastVideo.id;
    // 教材存的是相对位置：换回页码再显示。
    const positionMs = resumePositionMs(lastVideo, Math.round(progress.positionSec * 1000));
    const percent = Math.round(progress.ratio * 100);
    return (
      <button
        type="button"
        className="ca-continue-hero group"
        aria-label={t("home.continueLearning", { title: displayTitle(lastVideo.title) })}
        onClick={() => openVideo(lastId)}
      >
        <span className="ca-continue-cover">
          <LectureCover
              videoId={lastVideo.id}
              title={lastVideo.title}
              course={selectedCourse}
              showCaption={false}
              index={videos.findIndex((v) => v.id === lastVideo.id)}
              className="absolute inset-0 h-full w-full"
            />
          <span className="ov-bar" aria-hidden="true">
            <i style={{ width: `${progress.ratio * 100}%` }} />
          </span>
        </span>
        <span className="min-w-0 flex-1 text-left">
          <span className="ca-continue-label">{t("home.continueLearningLabel")}</span>
          <span title={displayTitle(lastVideo.title)} className="ca-continue-title truncate">{displayTitle(lastVideo.title)}</span>
          <span className="ca-continue-pos truncate">
            {t("home.continueAtShort", { time: formatMs(positionMs) })}
            <span className="ca-continue-pct"> · {t("home.watchedPercentShort", { percent })}</span>
          </span>
        </span>
        <span className="ca-continue-play" aria-hidden="true">
          <Play className="h-4 w-4 translate-x-px fill-current" />
        </span>
      </button>
    );
  }

  function renderCourseVideoLibrary() {
    // 视频列表还没回来时的骨架：顶栏照常（课程名来自 courses 查询，不闪），
    // 正文按当前视图档位铺占位卡。条件必须带 selectedCourseId——
    // enabled:false 时 isPending 恒为 true，不判课程 id 会让「未选课程」永远停在骨架。
    function renderLibrarySkeleton() {
      if (view === "list") {
        return (
          <div className="ca-list" role="status" aria-label={t("home.loadingVideos")}>
            <div className="ca-list-head">
              <span>{t("home.colName")}</span>
              <span className="h-progress">{t("home.colProgress")}</span>
              <span className="h-dur">{t("home.colDuration")}</span>
            </div>
            {Array.from({ length: 6 }).map((_, index) => (
              <div key={index} className="ca-row" aria-hidden="true">
                <div className="row-button pointer-events-none">
                  <span className="row-main">
                    <span className="row-thumb">
                      <Skeleton className="absolute inset-0 h-full w-full rounded-none" />
                    </span>
                    <span className="row-name">
                      <Skeleton className="h-3 w-full" />
                      <Skeleton className="h-3 w-2/3" />
                    </span>
                  </span>
                  <span className="c-progress">
                    <Skeleton className="h-3 w-16" />
                  </span>
                  <span className="c-dur">
                    <Skeleton className="h-3 w-10" />
                  </span>
                </div>
              </div>
            ))}
          </div>
        );
      }
      return (
        <div className="ca-grid" role="status" aria-label={t("home.loadingVideos")}>
          {Array.from({ length: 8 }).map((_, index) => (
            <div key={index} className="ca-card pointer-events-none" aria-hidden="true">
              <div className="ca-thumb !bg-transparent">
                <Skeleton className="absolute inset-0 h-full w-full rounded-none" />
              </div>
              <div className="ca-card-body">
                <Skeleton className="h-3.5 w-full" />
                <Skeleton className="h-3.5 w-2/3" />
              </div>
            </div>
          ))}
        </div>
      );
    }

    const courseEmpty = videos.length === 0 && folders.length === 0 && !hasCourseDownloads;
    // 空课程正中摆黑板：「导入」就在黑板下面，页头不再放一份。
    const emptyBoard = Boolean(selectedCourseId) && !videosPending && !videosError && courseEmpty;
    const levelEmpty =
      !normalizedQuery &&
      visibleFolders.length === 0 &&
      visibleVideos.length === 0 &&
      courseDownloads.length === 0;
    const canSelect = !normalizedQuery && (visibleFolders.length > 0 || visibleVideos.length > 0);
    const dragDisabled =
      selecting || renamingVideoId !== null || renamingFolderId !== null || normalizedQuery !== "";

    // 文件夹卡的封面：它里面（含子文件夹）按教材顺序的前 4 个视频。
    function folderCovers(folderId: string) {
      const inside = subtreeFolderIds(folders, folderId);
      const ids: string[] = [];
      for (const video of videos) {
        if (video.folder_id && inside.has(video.folder_id)) ids.push(video.id);
        if (ids.length === 4) break;
      }
      return ids;
    }

    function renderFolder(folder: Folder) {
      return (
        <SortableVideoItem key={folder.id} id={folderKey(folder.id)}>
          <FolderItem
            folder={folder}
            count={videoCountIn(folders, videos, folder.id)}
            covers={folderCovers(folder.id)}
            layout={view}
            dropTarget={dropTarget === folderKey(folder.id)}
            renaming={renamingFolderId === folder.id}
            selecting={selecting}
            selected={selectedKeys.has(folderKey(folder.id))}
            actions={{
              onOpen: (event) => clickItem(event, folderKey(folder.id), () => openFolder(folder.id)),
              onStartRename: () => setRenamingFolderId(folder.id),
              onFinishRename: (name) => {
                setRenamingFolderId(null);
                if (name && name !== folder.name) folderEdit.mutate({ id: folder.id, name });
              },
              onColor: (color) => folderEdit.mutate({ id: folder.id, color }),
              onMove: () => {
                moveItems.reset();
                setMoveRequest([{ kind: "folder", id: folder.id }]);
              },
              onDelete: () => void deleteFolder(folder),
            }}
          />
        </SortableVideoItem>
      );
    }

    // 文件夹里的面包屑：课程名 › 第2章 › 2.1。上级各级可点、也能接住拖放（往上移）。
    function renderCrumbs() {
      if (!currentFolder || !selectedCourse) return null;
      const ancestors: { id: string | null; name: string }[] = [
        { id: null, name: selectedCourse.name },
        ...currentPath.slice(0, -1).map((folder) => ({ id: folder.id, name: folder.name })),
      ];
      return (
        <nav aria-label={t("folders.breadcrumb")} className="ca-crumbs">
          {ancestors.map((crumb, index) => (
            <span key={crumb.id ?? "root"} className="ca-crumb">
              <DroppableCrumb
                id={crumbKey(crumb.id)}
                highlighted={dropTarget === crumbKey(crumb.id)}
              >
                <button type="button" onClick={() => openFolder(crumb.id)}>
                  {crumb.name}
                </button>
              </DroppableCrumb>
              {index < ancestors.length - 1 && (
                <ChevronRight aria-hidden="true" className="h-3 w-3 flex-none" />
              )}
            </span>
          ))}
          {/* 当前文件夹的名字就是上面的标题，这里只念给读屏听。 */}
          <span aria-current="page" className="sr-only">
            {currentFolder.name}
          </span>
          <span aria-hidden="true" className="mr-0.5">·</span>
          <span>{t("folders.videoCount", { count: videoCountIn(folders, videos, currentFolder.id) })}</span>
        </nav>
      );
    }

    return (
      <LibraryDnd
        folderIds={visibleFolders.map((folder) => folder.id)}
        videoIds={visibleVideos.map((video) => video.id)}
        layout={view}
        disabled={dragDisabled}
        onReorder={(folderIds, videoIds) => reorderLevel.mutate({ folderIds, videoIds })}
        onMove={(item, target) => {
          if (target === currentFolderId || !selectedCourseId) return;
          moveItems.mutate({ items: [item], target: { courseId: selectedCourseId, folderId: target } });
        }}
        onTargetChange={setDropTarget}
      >
      <div className="ca-main-col">
        <header className="ca-topbar ca-course-topbar">
          <div className="tb-lead">
            {isPhoneDevice && (
              <button
                type="button"
                className="hamb"
                // 在文件夹里：返回上一级；在课程根目录：回课程列表。
                onClick={
                  currentFolder ? () => openFolder(currentFolder.parent_id) : onBackToCourses
                }
                title={currentFolder ? t("folders.up") : t("home.backToLibrary")}
                aria-label={currentFolder ? t("folders.up") : t("home.backToLibrary")}
              >
                <ChevronLeft className="h-5 w-5" />
              </button>
            )}
            <div className="tb-titles">
              {/* h1 给课程名（用户关心「我在哪个课程」），数量降为副标题。进了文件夹则是文件夹名，副标题换成面包屑。 */}
              <h1>
                {currentFolder
                  ? currentFolder.name
                  : selectedCourse
                    ? selectedCourse.name
                    : selectedCourseId
                      ? t("home.courseVideos")
                      : t("nav.courseLibrary")}
              </h1>
              <div className="sub">
                {currentFolder ? (
                  renderCrumbs()
                ) : selectedCourse && videosPending ? (
                  // 还没读出来，不写「0 个视频」。占住这一行的高，读完标题不跳。
                  <Skeleton className="my-1 h-3 w-24" />
                ) : selectedCourse && !videosError ? (
                  <span className="ca-sub-watched">
                    <span className="min-w-0 truncate">
                      {t("home.videoCount", { count: videos.length })}
                      {watchedCount > 0 && (
                        <>
                          <span aria-hidden="true"> · </span>
                          <span>{t("home.watchedCount", { count: watchedCount })}</span>
                        </>
                      )}
                    </span>
                    {watchedCount > 0 && (
                      <span className="ca-sub-progress" aria-hidden="true">
                        <i style={{ width: `${(watchedCount / videos.length) * 100}%` }} />
                      </span>
                    )}
                  </span>
                ) : null}
              </div>
            </div>
            {/* 手机：「选择」放在标题行右端（iOS 的习惯位置），选择中变成「取消」。 */}
            {isPhoneDevice && canSelect && (
              <button
                type="button"
                className="tb-lead-action"
                aria-pressed={selecting}
                onClick={() => (selecting ? exitSelection() : setSelecting(true))}
              >
                {selecting ? t("common.cancel") : t("library.select")}
              </button>
            )}
          </div>
          {selectedCourseId && !videosError && !emptyBoard && (
            <div className="tb-actions">
              {/* 还没读出来：搜索框和视图切换先占着位置，「导入」一开始就在它该在的地方。 */}
              {videosPending && !hasCourseDownloads && (
                <>
                  <div className="ca-course-search" aria-hidden="true">
                    <Skeleton className="tb-search h-9 rounded-md pointer-coarse:h-11" />
                  </div>
                  <div className="ca-seg" data-icons aria-hidden="true">
                    <Skeleton className="h-7 w-20 pointer-coarse:h-9" />
                  </div>
                </>
              )}
              {(videos.length > 0 || hasCourseDownloads) && (
                <div className="ca-course-search relative">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-faint)]"
                    aria-hidden="true"
                  />
                  <input
                    ref={librarySearchRef}
                    aria-label={t("home.searchVideos")}
                    placeholder={
                      currentFolder
                        ? t(searchTranscripts ? "search.placeholderInFolderAll" : "search.placeholderInFolder", {
                            name: currentFolder.name,
                          })
                        : t(searchTranscripts ? "search.placeholderAll" : "search.placeholder")
                    }
                    className="tb-search ca-touch-44 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] py-2 pl-9 pr-9 text-sm text-[var(--text-strong)] placeholder:text-[var(--text-faint)] focus:border-[var(--focus-ring)] [&::-webkit-search-cancel-button]:appearance-none"
                    value={videoQuery}
                    onChange={(event) => setVideoQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") setVideoQuery("");
                    }}
                  />
                  {videoQuery !== "" && (
                    <button
                      type="button"
                      aria-label={t("home.clearSearch")}
                      title={t("home.clearSearch")}
                      onClick={() => setVideoQuery("")}
                      className="ca-touch-44 absolute right-1 top-1/2 grid h-8 w-8 -translate-y-1/2 place-items-center rounded-md text-[var(--text-faint)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </div>
              )}
              {(videos.length > 0 || hasCourseDownloads) && (
                <div className="ca-seg" data-icons>
                  {(
                    [
                      ["grid", LayoutGrid, t("home.gridView")],
                      ["list", List, t("home.listView")],
                    ] as const
                  ).map(([key, Icon, label]) => (
                    <button
                      key={key}
                      aria-label={label}
                      aria-pressed={view === key}
                      onClick={() => changeView(key)}
                      className={view === key ? "on" : ""}
                    >
                      <Icon className="h-4 w-4" />
                    </button>
                  ))}
                  {/* 网格密度：仅网格视图下有意义。这是个开关（aria-pressed），名字必须固定是
                      「紧凑网格」——原先名字跟着状态变，紧凑时读成「舒适网格，已按下」，意思正好反了。 */}
                  {view === "grid" && (
                    <button
                      aria-label={t("home.switchToCompact")}
                      title={t("home.switchToCompact")}
                      aria-pressed={gridDensity === "compact"}
                      onClick={toggleGridDensity}
                      className={gridDensity === "compact" ? "on" : ""}
                    >
                      <Shrink className="h-4 w-4" />
                    </button>
                  )}
                </div>
              )}
              {!normalizedQuery && !selecting && (canUndoSort || canSortByLecture) && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={canUndoSort ? undoSort : sortByLecture}
                  disabled={reorderLevel.isPending}
                  title={canUndoSort ? t("library.undoSort") : t("library.sortByLectureHint")}
                  className="ca-touch-44"
                >
                  {canUndoSort ? <Undo2 className="h-4 w-4" /> : <ListOrdered className="h-4 w-4" />}
                  <span className="max-sm:sr-only">
                    {canUndoSort ? t("library.undoSort") : t("library.sortByLecture")}
                  </span>
                </Button>
              )}
              {videos.length > 0 && (
                // 次要入口：无边框的文字按钮。顶栏右侧只留「导入」一个描边按钮，不再是一排方框。
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={onOpenConcepts}
                  data-tour="concepts"
                  title={t("home.knowledgePoints")}
                  className="ca-touch-44"
                >
                  <Lightbulb className="h-4 w-4" />
                  <span className={toolLabelClass}>{t("home.knowledgePoints")}</span>
                </Button>
              )}
              {videos.length > 0 && selectedCourseId && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => useFindExplanation.getState().open(selectedCourseId)}
                  title={t("findExplanation.entryHint")}
                  data-tour="find-explain"
                  className="ca-touch-44"
                >
                  <ScanSearch className="h-4 w-4" />
                  <span className={toolLabelClass}>{t("findExplanation.entry")}</span>
                </Button>
              )}
              {!isPhoneDevice && canSelect && (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-pressed={selecting}
                  onClick={() => (selecting ? exitSelection() : setSelecting(true))}
                  title={t("library.select")}
                  className="ca-touch-44"
                >
                  <CheckSquare className="h-4 w-4" />
                  <span className="max-sm:sr-only">{t("library.select")}</span>
                </Button>
              )}
              <div ref={importButton.slot} className="ca-course-import-slot contents" />
            </div>
          )}
          {selectedCourseId &&
            importButton.render(
              <ImportVideoButton
                courseId={selectedCourseId}
                folderId={currentFolderId}
                onCreateFolder={() => createFolder.mutate()}
              />,
            )}
        </header>
        <div className="ca-scroll" ref={libraryScrollRef}>
          {recorrectError && (
            <ErrorNote
              error={recorrectError}
              onRetry={
                recorrectTarget
                  ? () => recorrect.mutate(recorrectTarget)
                  : undefined
              }
              className="mx-4 mt-3"
            />
          )}
          {!videosError && renderContinueBanner()}
          {!selectedCourseId && coursesQuery.isPending ? (
            // 课程还没读出来：先摆几张空卡，别让有课的人看见「把第一门课放上来」。
            <div className="ca-course-grid" role="status" aria-label={t("common.loading")}>
              {[0, 1, 2].map((index) => (
                <Skeleton key={index} className="h-52 w-full" />
              ))}
            </div>
          ) : !selectedCourseId && coursesQuery.isLoadingError ? (
            <LoadFailed
              className="min-h-full"
              title={t("courseList.loadFailed")}
              error={coursesQuery.error}
              onRetry={() => void coursesQuery.refetch()}
            />
          ) : selectedCourseId && videosPending ? (
            renderLibrarySkeleton()
          ) : selectedCourseId && videosError ? (
            // 加载失败不再静默留空：显示错误 + 重试，用户能看到问题也能自助恢复。
            <LoadFailed className="min-h-full" error={videosErrorObj} onRetry={() => void refetchVideos()} />
          ) : !selectedCourseId || courseEmpty ? (
            <div className="flex min-h-full items-center justify-center">
              <ChalkboardEmpty
                title={selectedCourseId ? t("home.noVideos") : t("onboarding.title")}
                hint={t(selectedCourseId ? (isMobile() ? "home.noVideosHintMobile" : "home.noVideosHint") : "onboarding.hint")}
                steps={
                  selectedCourseId
                    ? undefined
                    : [t("onboarding.step1"), t("onboarding.step2"), t("onboarding.step3")]
                }
                action={
                  selectedCourseId ? (
                    <div ref={importButton.slot} className="contents" />
                  ) : (
                    <div className="flex flex-col items-center gap-2">
                      <Button
                        type="button"
                        disabled={creatingCourse}
                        data-tour="add-course"
                        onClick={() => void createCourse()}
                      >
                        {creatingCourse ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <FolderPlus className="h-4 w-4" />
                        )}
                        {creatingCourse ? t("nav.addingCourse") : t("nav.addCourseFolder")}
                      </Button>
                      {createError && (
                        <ErrorNote className="max-w-sm" error={createError} />
                      )}
                    </div>
                  )
                }
              />
            </div>
          ) : normalizedQuery ? (
            search.isError ? (
              <ErrorNote className="mx-4 my-3" error={search.error} onRetry={() => void search.refetch()} />
            ) : !search.data ? (
              <SearchSkeleton />
            ) : search.data.hits.length === 0 ? (
              <div className="flex h-full min-h-[320px] items-center justify-center">
                <EmptyState
                  title={t("home.noMatch")}
                  description={
                    search.data.transcripts_included
                      ? t("search.noMatchAll", { query: videoQuery.trim() })
                      : t("search.noMatch", { query: videoQuery.trim() })
                  }
                />
              </div>
            ) : (
              <SearchResults
                hits={search.data.hits}
                query={searchTerm}
                folders={folders}
                currentFolderId={currentFolderId}
                onOpen={openVideo}
                onOpenAt={(videoId, ms) =>
                  selectedCourseId && onResume(selectedCourseId, videoId, ms / 1000)
                }
              />
            )
          ) : levelEmpty ? (
            <div className="flex h-full min-h-[320px] items-center justify-center">
              <EmptyState title={t("folders.empty")} description={t("folders.emptyHint")} />
            </div>
          ) : view === "list" ? (
            <div ref={enterRef} className="ca-list" data-selecting={selecting || undefined}>
              <div className="ca-list-head">
                <span>{t("home.colName")}</span>
                <span className="h-progress">{t("home.colProgress")}</span>
                <span className="h-dur">{t("home.colDuration")}</span>
              </div>
              {visibleFolders.map(renderFolder)}
              {courseDownloads.map(renderDownloadListRow)}
              <ProgressiveItems
                items={visibleVideos}
                initial={firstScreen}
                step={PROGRESSIVE_STEP}
                resetKey={currentFolderId ?? ""}
                anchor={revealAnchor}
                placeholder={renderSlot}
                render={(video) => (
                  <SortableVideoItem key={video.id} id={videoKey(video.id)}>
                    {renderVideoListRow(video)}
                  </SortableVideoItem>
                )}
              />
            </div>
          ) : (
            <div
              ref={enterRef}
              className="ca-grid"
              data-density={gridDensity}
              data-few={visibleFolders.length + courseDownloads.length + visibleVideos.length < 3 || undefined}
              data-selecting={selecting || undefined}
              aria-label={t("home.videoGrid")}
            >
              {visibleFolders.map(renderFolder)}
              {courseDownloads.map(renderDownloadGridCard)}
              <ProgressiveItems
                items={visibleVideos}
                initial={firstScreen}
                step={PROGRESSIVE_STEP}
                resetKey={currentFolderId ?? ""}
                anchor={revealAnchor}
                placeholder={renderSlot}
                render={(video) => (
                  <SortableVideoItem key={video.id} id={videoKey(video.id)}>
                    {renderVideoGridCard(video)}
                  </SortableVideoItem>
                )}
              />
            </div>
          )}
          {(moveItems.isError ||
            reorderLevel.isError ||
            folderEdit.isError ||
            createFolder.isError ||
            renameVideo.isError) &&
            !moveRequest && (
              <ErrorNote
                className="mx-4 my-3"
                error={
                  moveItems.error ??
                  reorderLevel.error ??
                  folderEdit.error ??
                  createFolder.error ??
                  renameVideo.error
                }
              />
            )}
        </div>
        {selecting && !normalizedQuery && (
          <div className="ca-select-bar" role="toolbar" aria-label={t("library.selectionActions")}>
            <span className="ca-select-count" aria-live="polite">
              {t("library.selectedCount", { count: selectedItems.length })}
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() =>
                setSelectedKeys(
                  new Set([
                    ...visibleFolders.map((folder) => folderKey(folder.id)),
                    ...visibleVideos.map((video) => videoKey(video.id)),
                  ]),
                )
              }
            >
              {t("library.selectAll")}
            </Button>
            {(() => {
              const processable = processableSelection().length;
              return (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={processable === 0}
                  title={
                    processable === 0 && selectedItems.length > 0
                      ? t("library.processSelectedNone")
                      : undefined
                  }
                  aria-label={t("library.processSelected", { count: processable })}
                  onClick={processSelected}
                >
                  <Play className="h-4 w-4" />
                  <span className="max-sm:sr-only">
                    {t("library.processSelected", { count: processable })}
                  </span>
                </Button>
              );
            })()}
            {videos.some(canKeepOffline) &&
              (() => {
                const keepable = keepableSelection();
                return (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={keepable.length === 0}
                    aria-label={t("library.keepOffline", { count: keepable.length })}
                    onClick={() => {
                      const ids = keepable.map((video) => video.id);
                      void keepOffline(queryClient, ids).then((started) => started && exitSelection());
                    }}
                  >
                    <HardDriveDownload className="h-4 w-4" />
                    <span className="max-sm:sr-only">{t("library.keepOffline", { count: keepable.length })}</span>
                  </Button>
                );
              })()}
            <Button
              variant="ghost"
              size="sm"
              disabled={selectedItems.length === 0}
              onClick={() => {
                moveItems.reset();
                setMoveRequest(selectedItems);
              }}
            >
              <FolderInput className="h-4 w-4" />
              <span className="max-sm:sr-only">{t("folders.moveTo")}</span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={selectedItems.length === 0}
              className="text-[var(--status-err)]"
              onClick={() => void deleteSelected()}
            >
              <Trash2 className="h-4 w-4" />
              <span className="max-sm:sr-only">{t("home.delete")}</span>
            </Button>
            {/* 手机 / 平板的标题行右端已经有「取消」退出选择；操作条再放一个「完成」只会把左边的
                「已选 N 项」挤成一字一行。 */}
            {!isPhoneDevice && (
              <Button size="sm" onClick={exitSelection}>
                {t("library.done")}
              </Button>
            )}
          </div>
        )}
      </div>
      {moveRequest && selectedCourseId && (
        <MoveDialog
          open
          items={moveRequest}
          from={{ courseId: selectedCourseId, folderId: currentFolderId }}
          pending={moveItems.isPending}
          error={moveItems.error}
          onCancel={() => setMoveRequest(null)}
          onConfirm={(target) => moveItems.mutate({ items: moveRequest, target })}
        />
      )}
      </LibraryDnd>
    );
  }

  const renaming = renamingVideoId !== null;
  useEffect(() => {
    if (!onTransientCloseChange) return;
    onTransientCloseChange(
      openMenuVideoId
        ? () => {
            const menu = lastVisibleMenu();
            closeVideoMenuAndRestoreFocus();
            return menu;
          }
        : renaming
          ? () => {
              const box = renameBoxRef.current;
              cancelVideoRename();
              return box;
            }
          : null,
    );
    return () => onTransientCloseChange(null);
  }, [
    cancelVideoRename,
    closeVideoMenuAndRestoreFocus,
    onTransientCloseChange,
    openMenuVideoId,
    renaming,
  ]);

  // 有课程但尚未选中：课程库首页（问候、继续学习、全部课程）。没有课程时才落到下面的空态。
  if (!selectedCourseId && courses.length > 0) {
    return (
      <LibraryOverview
        courses={courses}
        onSelectCourse={onSelectCourse}
        onResume={onResume}
        onCreateCourse={() => void createCourse()}
        creatingCourse={creatingCourse}
        createError={createError}
      />
    );
  }

  return renderCourseVideoLibrary();
}

/** 时长前面的小记号：这一讲存到了本机，没网也能看。 */
function KeptMark() {
  const { t } = useTranslation();
  return (
    <HardDriveDownload role="img" aria-label={t("onlineLecture.offline.saved")} className="mr-1 inline h-3 w-3 align-[-2px]" />
  );
}
