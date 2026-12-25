import {
  confirm as confirmDialog,
  message as messageDialog,
  save as saveDialog,
} from "@tauri-apps/plugin-dialog";
import {
  closestCenter,
  DndContext,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { courseTone } from "@/lib/coverKind";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { FileDown, FolderOpen, Image, MoreHorizontal, Pencil, Rss, Trash2 } from "lucide-react";
import { CourseBoardCover } from "./CourseBoardCover";
import { SubscriptionsDialog } from "./SubscriptionsDialog";
import { CoverPickerDialog } from "./CoverPickerDialog";
import { nextOrder } from "./SortableVideos";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Fragment,
  useCallback,
  useEffect, useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ipc } from "@/lib/ipc";
import { clearTasksForScope } from "@/lib/backgroundTasks";
import { useTaskNotices } from "@/lib/taskNotices";
import type { Course, CourseColor, Video } from "@/lib/types";
import { ColorSwatches } from "./ColorSwatches";
import { CourseFolderTree, Disclosure } from "./CourseFolderTree";
import { useSidebarExpanded } from "./useSidebarExpanded";
import { folderPath } from "./folderTree";
import { colorStyle } from "./colorStyle";
import { ErrorNote } from "@/ui/ErrorNote";
import { Menu, MenuItem, MenuSeparator } from "@/ui/menu";
import { keepMenuOnScreen } from "@/ui/menuPosition";
import { useOptionalShell } from "@/app/shell";
import { Skeleton } from "@/ui/skeleton";
import { isIOS, isMobile, pickDirectoryPath, shareFile } from "@/lib/mobileFiles";
import { isAndroid } from "@/lib/platform";
import { humanizeError } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { isImeComposing } from "@/lib/ime";

/** 课程「…」菜单里可聚焦的条目：普通项和颜色格。 */
// 单个选择器而不是逗号列表：保证按文档顺序返回（方向键依赖这个顺序）。
const MENU_ITEMS = '[role^="menuitem"]:not(:disabled)';

/** 可拖动排序的课程行：直接挂在 `.ca-nav-item` 上，不多包一层，保住相邻分隔线的选择器。 */
function SortableCourseItem({
  id,
  className,
  style,
  children,
  ...rest
}: { id: string } & HTMLAttributes<HTMLDivElement>) {
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  return (
    <div
      ref={setNodeRef}
      {...rest}
      className={cn(className, isDragging && "z-10 opacity-60")}
      style={{ ...style, transform: CSS.Transform.toString(transform), transition }}
      {...listeners}
    >
      {children}
    </div>
  );
}

function nextCourseName(courses: { name: string }[], t: (key: string, opts?: Record<string, unknown>) => string) {
  const names = new Set(courses.map((course) => course.name));
  const baseName = t("courseList.newCourse");
  if (!names.has(baseName)) return baseName;
  let index = 2;
  while (names.has(t("courseList.newCourseN", { index }))) index += 1;
  return t("courseList.newCourseN", { index });
}

/** 「添加课程文件夹」逻辑:目录选择 → 创建 → 刷新;供各个课程入口复用。 */
export function useCreateCourse() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { data: courses = [] } = useQuery(queries.courses());
  const [creatingCourse, setCreatingCourse] = useState(false);
  const [createError, setCreateError] = useState<Error | null>(null);

  async function createCourse() {
    if (creatingCourse) return;
    const name = nextCourseName(courses, t);
    try {
      setCreateError(null);
      setCreatingCourse(true);
      const dir = await pickDirectoryPath(["courses", name]);
      if (!dir) return;
      await ipc.courses.create(name, dir);
      await queryClient.invalidateQueries({ queryKey: qk.courses() });
    } catch (error) {
      setCreateError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      setCreatingCourse(false);
    }
  }

  return { createCourse, creatingCourse, createError };
}

/** 课程列表:条目 + `…` 菜单(重命名/重选根目录/删除)+ iOS 左滑出菜单 + 空态。 */
export function CourseList({
  selectedCourseId,
  selectedFolderId = null,
  selectedCourseWatchedRatio,
  onSelect,
  onClearSelection,
  queueOpen = false,
  selectedCourseExtra,
  onTransientCloseChange,
  boardThumbs = false,
}: {
  selectedCourseId: string | null;
  /** 选中课程里当前打开的文件夹；null = 课程根目录。 */
  selectedFolderId?: string | null;
  /** 选中课程已看完比例（0-1）；null = 没有数据（仅显示集数）。 */
  selectedCourseWatchedRatio?: number | null;
  /** 选中课程（folderId 缺省 = 课程根目录），或直接打开它的某个文件夹。 */
  onSelect: (id: string, folderId?: string | null) => void;
  onClearSelection?: () => void;
  queueOpen?: boolean;
  /** 渲染在「选中课程」条目正下方(工作台内联视频列表插槽)。 */
  selectedCourseExtra?: ReactNode;
  /** 窄屏根页把临时菜单纳入系统返回层级；打开时注册关闭函数，收起时注销。 */
  onTransientCloseChange?: (close: (() => void) | null) => void;
  /** 手机 / 平板整屏课程列表：行首画一块小黑板封面、名字下写视频数，而不是一个文件夹图标。 */
  boardThumbs?: boolean;
}) {
  const { t, i18n } = useTranslation();
  // 手机、平板没有悬停：行尾「⋯」一直显示（iOS 之外安卓也是）。
  const touchMenu = isIOS() || isAndroid();
  const queryClient = useQueryClient();
  const {
    data: courses = [],
    isPending: coursesPending,
    isError: coursesError,
    error: coursesErrorObj,
    refetch: refetchCourses,
  } = useQuery(queries.courses());

  // 侧栏文件夹树：展开状态只记在本机。课程页里进了某个文件夹，就把通往它的各级展开。
  const { expanded, toggle: toggleExpanded, open: openExpanded } = useSidebarExpanded();
  const { data: selectedFolders = [] } = useQuery({
    ...queries.folders(selectedCourseId),
    enabled: !!selectedCourseId && !!selectedFolderId,
  });
  useEffect(() => {
    if (!selectedCourseId || !selectedFolderId || !selectedFolders.length) return;
    const ancestors = folderPath(selectedFolders, selectedFolderId).slice(0, -1);
    openExpanded([selectedCourseId, ...ancestors.map((folder) => folder.id)]);
  }, [openExpanded, selectedCourseId, selectedFolderId, selectedFolders]);
  const anyFolders = courses.some((course) => (course.folder_count ?? 0) > 0);

  const [menuFor, setMenuFor] = useState<string | null>(null);
  // 叠放布局（手机）用底部操作弹层，和应用里其它菜单一致。
  const menuSheet = Boolean(useOptionalShell()?.compactOverlays);
  const [subscriptionsFor, setSubscriptionsFor] = useState<{ id: string; name: string } | null>(null);
  const [coverFor, setCoverFor] = useState<Course | null>(null);
  // 打开时记录触发按钮的屏幕坐标：菜单 portal 到 body 用 fixed 定位，
  // 不再被 `.ca-nav`（overflow-y:auto）滚动容器裁掉。
  const [menuAnchor, setMenuAnchor] = useState<DOMRect | null>(null);
  const menuButtonRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const menuRef = useRef<HTMLDivElement | null>(null);
  const renameOriginRef = useRef<HTMLButtonElement | null>(null);
  const skipRenameBlurRef = useRef(false);
  const renamePendingRef = useRef(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [swipedCourseId, setSwipedCourseId] = useState<string | null>(null);
  const swipeStart = useRef<{ id: string; x: number; y: number } | null>(null);

  function openMenuFor(courseId: string, button?: HTMLButtonElement | null) {
    const el = button ?? menuButtonRefs.current.get(courseId);
    if (el) setMenuAnchor(el.getBoundingClientRect());
    setMenuFor(courseId);
  }

  /** 课程条目右侧只在选中课程上显示观看进度：看过一部分显示百分比，全部看完显示 ✓。
   *  不显示集数——删 / 加视频后侧栏数字容易和课程页对不上，课程页标题里已经写着几个视频。 */
  function renderCourseMeta(course: Course) {
    if (course.video_count <= 0) return null;
    if (course.id !== selectedCourseId || selectedCourseWatchedRatio == null) return null;
    if (selectedCourseWatchedRatio >= 1) {
      return (
        <span className="course-meta" aria-label={t("courseList.allWatched")}>
          <span className="pct">✓</span>
        </span>
      );
    }
    if (selectedCourseWatchedRatio > 0) {
      return (
        <span className="course-meta">
          <span className="pct">{Math.round(selectedCourseWatchedRatio * 100)}%</span>
        </span>
      );
    }
    return null;
  }

  useEffect(() => {
    if (menuFor && menuFor !== swipedCourseId) {
      setSwipedCourseId(menuFor);
    }
  }, [menuFor, swipedCourseId]);

  useEffect(() => {
    if (!isIOS()) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-course-menu]")) return;
      setSwipedCourseId(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, []);

  const closeMenu = useCallback(() => {
    setMenuFor(null);
    setMenuAnchor(null);
    setSwipedCourseId(null);
  }, []);

  const closeMenuAndRestoreFocus = useCallback(() => {
    const courseId = menuFor;
    closeMenu();
    if (courseId) {
      queueMicrotask(() => menuButtonRefs.current.get(courseId)?.focus());
    }
  }, [closeMenu, menuFor]);

  const cancelRenameAndRestoreFocus = useCallback(() => {
    if (renamePendingRef.current) return;
    const courseId = renamingId;
    skipRenameBlurRef.current = true;
    setRenamingId(null);
    setRenameDraft("");
    if (courseId) {
      queueMicrotask(() => {
        const origin = renameOriginRef.current;
        const target = origin?.isConnected
          ? origin
          : menuButtonRefs.current.get(courseId);
        target?.focus();
      });
    }
  }, [renamingId]);

  useLayoutEffect(() => {
    if (!menuFor || !menuAnchor) return;
    // 展开方向按估的高度选，实际高一些的（带颜色格）再往上挪到放得下。
    if (menuRef.current) keepMenuOnScreen(menuRef.current, { overTabs: true });
    menuRef.current
      ?.querySelector<HTMLButtonElement>(MENU_ITEMS)
      ?.focus();
  }, [menuAnchor, menuFor]);

  useEffect(() => {
    if (!onTransientCloseChange) return;
    onTransientCloseChange(
      menuFor
        ? closeMenuAndRestoreFocus
        : renamingId
          ? cancelRenameAndRestoreFocus
          : null,
    );
    return () => onTransientCloseChange(null);
  }, [
    cancelRenameAndRestoreFocus,
    closeMenuAndRestoreFocus,
    menuFor,
    onTransientCloseChange,
    renamingId,
  ]);

  const rename = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      ipc.courses.rename(id, name),
    onSuccess: async (_data, { id }) => {
      await queryClient.invalidateQueries({ queryKey: qk.courses() });
      setRenamingId(null);
      setRenameDraft("");
      queueMicrotask(() => menuButtonRefs.current.get(id)?.focus());
    },
  });
  renamePendingRef.current = rename.isPending;
  const remove = useMutation({
    mutationFn: (id: string) => ipc.courses.delete(id),
    onSuccess: (_data, id) => {
      const videos = queryClient.getQueryData<Video[]>(qk.videos.list(id)) ?? [];
      const videoIds = videos.map((video) => video.id);
      clearTasksForScope(queryClient, { courseId: id, videoIds });
      useTaskNotices.getState().clearScope({ courseId: id, videoIds });
      queryClient.invalidateQueries({ queryKey: qk.courses() });
      if (id === selectedCourseId) {
        const next = courses.find((course) => course.id !== id);
        if (next) onSelect(next.id);
        else onClearSelection?.();
      }
    },
  });
  const relink = useMutation({
    mutationFn: ({ id, root }: { id: string; root: string }) =>
      ipc.courses.relinkRoot(id, root),
    onSuccess: async (res, { id }) => {
      await queryClient.invalidateQueries({ queryKey: qk.courses() });
      await queryClient.invalidateQueries({ queryKey: qk.videos.list(id) });
      await queryClient.invalidateQueries({ queryKey: qk.mediaUrl.all() });
      const lines = [t("courseList.relinkResult", { relinked: res.relinked, total: res.total })];
      if (res.missing.length)
        lines.push(t("courseList.relinkMissing", { count: res.missing.length, names: res.missing.join(t("common.listSep")) }));
      if (res.ambiguous.length)
        lines.push(t("courseList.relinkAmbiguous", { count: res.ambiguous.length, names: res.ambiguous.join(t("common.listSep")) }));
      await messageDialog(lines.join("\n"), { title: t("courseList.relinkRoot") });
    },
  });

  // 拖动排序：鼠标位移 8px 才算拖，保住单击；触屏长按 250ms，不和滚动、iOS 左滑菜单抢手势。
  // 不用 PointerSensor——它把手指横滑也当成拖动，左滑出菜单就失灵了。
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
  );
  const reorder = useMutation({
    mutationFn: (orderedIds: string[]) => ipc.courses.reorder(orderedIds),
    // 乐观更新：松手就按新顺序渲染；后端失败时拉回真实顺序。
    onMutate: (orderedIds) => {
      queryClient.setQueryData<Course[]>(qk.courses(), (old) => {
        if (!old) return old;
        const byId = new Map(old.map((course) => [course.id, course]));
        const next = orderedIds.flatMap((id) => byId.get(id) ?? []);
        return next.length === old.length ? next : old;
      });
    },
    onError: () => void queryClient.invalidateQueries({ queryKey: qk.courses() }),
  });
  const recolor = useMutation({
    mutationFn: ({ id, color }: { id: string; color: CourseColor | null }) =>
      ipc.courses.setColor(id, color),
    onMutate: ({ id, color }) => {
      queryClient.setQueryData<Course[]>(qk.courses(), (old) =>
        old?.map((course) => (course.id === id ? { ...course, color } : course)),
      );
    },
    onError: () => void queryClient.invalidateQueries({ queryKey: qk.courses() }),
  });
  // 工作台里选中课程下面挂着视频列表，拖课程会连带拖乱它；改名时那一行是输入框。
  const sortDisabled = Boolean(selectedCourseExtra) || renamingId !== null || courses.length < 2;

  function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over) return;
    const ordered = nextOrder(
      courses.map((course) => course.id),
      String(active.id),
      String(over.id),
    );
    if (ordered) reorder.mutate(ordered);
  }

  function chooseColor(id: string, color: CourseColor | null) {
    closeMenuAndRestoreFocus();
    recolor.mutate({ id, color });
  }

  function startRename(id: string, name: string) {
    renameOriginRef.current = menuButtonRefs.current.get(id) ?? null;
    skipRenameBlurRef.current = false;
    closeMenu();
    rename.reset();
    setRenamingId(id);
    setRenameDraft(name);
  }
  function commitRename() {
    if (skipRenameBlurRef.current) {
      skipRenameBlurRef.current = false;
      return;
    }
    if (rename.isPending) return;
    const name = renameDraft.trim();
    if (renamingId && name) rename.mutate({ id: renamingId, name });
  }
  async function confirmDelete(course: Course) {
    closeMenu();
    const ok = await confirmDialog(
      t("courseList.deleteCourseConfirm", {
        name: course.name,
        path: course.root_path,
        count: course.video_count,
      }),
      { title: t("courseList.deleteCourseTitle"), kind: "warning", okLabel: t("courseList.delete"), cancelLabel: t("courseList.cancel") },
    );
    if (ok) remove.mutate(course.id);
  }

  async function handleRelinkRoot(id: string, name: string) {
    closeMenu();
    const dir = await pickDirectoryPath(["courses", name]);
    if (!dir) return;
    relink.mutate({ id, root: dir });
  }

  // 导出 Anki 牌组：桌面端先选存哪儿，手机上写进应用目录再交给系统分享（存到文件 / 发给 AnkiDroid）。
  async function handleExportAnki(course: Course) {
    closeMenu();
    const fileName = `${course.name.replace(/[\\/:*?"<>|]/g, "_").trim() || "CoursePilot"}.apkg`;
    try {
      if (isMobile()) {
        const path = await ipc.export.ankiDeck("course", course.id);
        await shareFile(path, "application/apkg");
        return;
      }
      const dest = await saveDialog({
        defaultPath: fileName,
        filters: [{ name: t("courseList.ankiFilterName"), extensions: ["apkg"] }],
      });
      if (!dest) return;
      const path = await ipc.export.ankiDeck("course", course.id, dest);
      const file = path.split(/[\\/]/).pop() || fileName;
      await messageDialog(t("courseList.ankiExported", { file }), { kind: "info" });
    } catch (error) {
      const raw = String(error instanceof Error ? error.message : error);
      const text = raw.includes("no cards to export")
        ? t("courseList.ankiEmpty")
        : t("courseList.ankiFailed", { error: humanizeError(error) });
      await messageDialog(text, { kind: raw.includes("no cards to export") ? "info" : "error" });
    }
  }

  function startSwipe(courseId: string, event: ReactPointerEvent<HTMLDivElement>) {
    if (!isIOS()) return;
    if (event.pointerType === "mouse") return;
    swipeStart.current = { id: courseId, x: event.clientX, y: event.clientY };
  }

  function trackSwipe(courseId: string, event: ReactPointerEvent<HTMLDivElement>) {
    const start = swipeStart.current;
    if (!start || start.id !== courseId) return;
    if (event.pointerType === "mouse") return;
    const dx = start.x - event.clientX;
    const dy = Math.abs(start.y - event.clientY);
    if (dx > 30 && dy < 18) {
      setSwipedCourseId(courseId);
      openMenuFor(courseId);
    }
  }

  function endSwipe() {
    swipeStart.current = null;
  }

  // 菜单项与视频 / 文件夹菜单同款：图标是次要灰，危险操作放最后并用分隔线隔开。
  function renderMenuItems(course: Course) {
    const icon = "h-4 w-4 flex-none text-[var(--text-3)]";
    return (
      <>
        <MenuItem
          className="ca-touch-44 flex items-center gap-2"
          onClick={() => startRename(course.id, course.name)}
        >
          <Pencil aria-hidden="true" className={icon} />
          {t("courseList.rename")}
        </MenuItem>
        <ColorSwatches value={course.color} onChange={(color) => chooseColor(course.id, color)} />
        <MenuItem
          className="ca-touch-44 flex items-center gap-2"
          onClick={() => {
            setCoverFor(course);
            closeMenu();
          }}
        >
          <Image aria-hidden="true" className={icon} />
          {t("cover.menu")}
        </MenuItem>
        <MenuItem
          className="ca-touch-44 flex items-center gap-2"
          onClick={() => void handleRelinkRoot(course.id, course.name)}
        >
          <FolderOpen aria-hidden="true" className={icon} />
          {t("courseList.relinkRoot")}
        </MenuItem>
        <MenuItem
          className="ca-touch-44 flex items-center gap-2"
          onClick={() => {
            setSubscriptionsFor({ id: course.id, name: course.name });
            closeMenu();
          }}
        >
          <Rss aria-hidden="true" className={icon} />
          {t("courseList.subscriptions")}
        </MenuItem>
        <MenuItem
          className="ca-touch-44 flex items-center gap-2"
          onClick={() => void handleExportAnki(course)}
        >
          <FileDown aria-hidden="true" className={icon} />
          {t("courseList.exportAnki")}
        </MenuItem>
        <MenuSeparator />
        <MenuItem
          tone="danger"
          className="ca-touch-44 flex items-center gap-2"
          onClick={() => void confirmDelete(course)}
        >
          <Trash2 aria-hidden="true" className="h-4 w-4 flex-none" />
          {t("courseList.delete")}
        </MenuItem>
      </>
    );
  }

  const openCourse = courses.find((course) => course.id === menuFor) ?? null;

  return (
    <>
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
        <SortableContext
          items={courses.map((course) => course.id)}
          strategy={verticalListSortingStrategy}
          disabled={sortDisabled}
        >
          {courses.map((course) => {
            // 队列是当前视图时，课程不再算「选中」，避免与队列项同时高亮。
            const selected = course.id === selectedCourseId && !queueOpen;
            const treeOpen = (course.folder_count ?? 0) > 0 && expanded.has(course.id);
            // 工作台里选中课程下面挂的是视频列表，就不再叠一棵文件夹树。
            const showTree = treeOpen && !(selected && selectedCourseExtra);
            // 进了某个文件夹且树是展开的：高亮落在文件夹那一行，课程行不再同时高亮。
            const rowActive = selected && !(selectedFolderId && showTree);
            if (renamingId === course.id) {
              return (
                <Fragment key={course.id}>
                  <input
                    aria-label={t("courseList.renameCourse")}
                    autoFocus
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onBlur={commitRename}
                    disabled={rename.isPending}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !isImeComposing(e)) commitRename();
                      if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        cancelRenameAndRestoreFocus();
                      }
                    }}
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-2.5 py-2 text-sm text-[var(--text-strong)] outline-none"
                  />
                  {rename.isError && rename.variables?.id === course.id && (
                    <ErrorNote className="mx-1 mt-1" error={rename.error} />
                  )}
                  {selected && selectedCourseExtra}
                </Fragment>
              );
            }
            return (
              <Fragment key={course.id}>
                <SortableCourseItem
                  id={course.id}
                  className={`ca-nav-item group relative ${rowActive ? "active" : ""}`}
                  style={{ touchAction: "pan-y" }}
                  onPointerDown={(event) => startSwipe(course.id, event)}
                  onPointerMove={(event) => trackSwipe(course.id, event)}
                  onPointerUp={endSwipe}
                  onPointerCancel={endSwipe}
                >
                  {anyFolders &&
                    ((course.folder_count ?? 0) > 0 ? (
                      <Disclosure
                        label={course.name}
                        expanded={treeOpen}
                        onToggle={() => toggleExpanded(course.id)}
                      />
                    ) : (
                      <span className="ca-nav-disclosure" aria-hidden="true" />
                    ))}
                  <button
                    onClick={() => onSelect(course.id)}
                    aria-current={rowActive ? "page" : undefined}
                    className="ca-nav-button"
                  >
                    {boardThumbs ? (
                      <>
                        <CourseBoardCover course={course} caption={course.name} className="ca-nav-thumb" />
                        <span className="ca-nav-two">
                          <span className="nm">{course.name}</span>
                          <span className="sub">{t("courseList.videoCount", { count: course.video_count })}</span>
                        </span>
                      </>
                    ) : (
                      <>
                        <span
                          className="ca-nav-swatch"
                          data-color={course.color ?? undefined}
                          style={colorStyle(courseTone(course.color, course.name))}
                          aria-hidden="true"
                        />
                        <span className="nm">{course.name}</span>
                      </>
                    )}
                    {renderCourseMeta(course)}
                  </button>
                  <button
                    aria-label={t("courseList.courseActions")}
                    aria-haspopup="menu"
                    aria-expanded={menuFor === course.id}
                    aria-controls={menuFor === course.id ? `course-actions-${course.id}` : undefined}
                    data-course-menu
                    // 常显（手机、平板没有悬停）时按钮仍占位；否则悬停时叠在集数上方，不挤占课程名的宽度。
                    data-persistent={touchMenu || undefined}
                    ref={(el) => {
                      if (el) menuButtonRefs.current.set(course.id, el);
                      else menuButtonRefs.current.delete(course.id);
                    }}
                    onPointerDown={(event) => event.stopPropagation()}
                    // 拖动传感器听的是 mousedown / touchstart：从「…」按钮起手不算拖课程。
                    onMouseDown={(event) => event.stopPropagation()}
                    onTouchStart={(event) => event.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (menuFor === course.id) closeMenu();
                      else openMenuFor(course.id, e.currentTarget);
                    }}
                    // 看上去是 28px 的小钮（中性底，不发白、不带阴影）；触屏上点按区靠 ::after 向外扩，
                    // 不再用 ca-touch-44 把整块撑成 44px——那样按下时是一块比这一行还高的白方块。
                    className={`ca-hit-expand relative mr-1 grid h-7 w-7 flex-none place-items-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[color-mix(in_srgb,var(--text-strong)_8%,transparent)] hover:text-[var(--text-strong)] aria-expanded:bg-[color-mix(in_srgb,var(--text-strong)_10%,transparent)] aria-expanded:text-[var(--text-strong)] ${
                      touchMenu || menuFor === course.id || swipedCourseId === course.id
                        ? "opacity-100"
                        : // 键盘聚焦本行时也显现（group-focus-within），否则 Tab 到的是不可见控件。
                          "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
                    }`}
                  >
                    <MoreHorizontal className="h-4 w-4" />
                  </button>
                </SortableCourseItem>
                {selected && selectedCourseExtra}
                {showTree && (
                  <CourseFolderTree
                    courseId={course.id}
                    selectedFolderId={selected ? selectedFolderId : null}
                    expanded={expanded}
                    onToggle={toggleExpanded}
                    onOpen={(folderId) => onSelect(course.id, folderId)}
                  />
                )}
              </Fragment>
            );
          })}
        </SortableContext>
      </DndContext>
      {courses.length === 0 &&
        (coursesError ? (
          // 课程加载失败：显示错误 + 重试，而不是伪装成「还没有课程」。
          // 侧栏只有两百来像素宽，红底的整块会比课程列表还抢眼：写成两行小字，主区里另有一份大的
          // （手机的课程屏自己在正中写，走不到这里）。
          <div role="alert" className="px-3 py-1.5 text-xs leading-5 text-[var(--text-muted)]">
            <p title={humanizeError(coursesErrorObj, i18n.language)} className="line-clamp-2 break-words">
              {humanizeError(coursesErrorObj, i18n.language)}
            </p>
            <button type="button" onClick={() => void refetchCourses()} className="ca-callout-act mt-1">
              {t("common.retry")}
            </button>
          </div>
        ) : coursesPending ? (
          // 首次加载（尚无课程）时摆骨架行，和真的行一样高，避免「暂无课程」闪跳。
          <div role="status" className="space-y-1 px-3 py-2" aria-label={t("common.loading")}>
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className={cn("w-full", boardThumbs ? "h-11" : "h-6")} />
            ))}
          </div>
        ) : (
          <div className="px-3 py-4 text-xs text-[var(--text-faint)]">
            {t("courseList.noCourses")}
          </div>
        ))}
      {(remove.isError || relink.isError || reorder.isError || recolor.isError) && (
        <ErrorNote
          className="mx-2 my-1"
          error={remove.error ?? relink.error ?? reorder.error ?? recolor.error}
        />
      )}
      {openCourse &&
        menuAnchor &&
        (menuSheet ? (
          // 手机：和视频 / 文件夹菜单一样，从底部弹出操作弹层。
          <Menu
            id={`course-actions-${openCourse.id}`}
            aria-label={t("courseList.courseActions")}
            data-course-menu
            onClose={closeMenuAndRestoreFocus}
            triggerRef={{ current: menuButtonRefs.current.get(openCourse.id) ?? null }}
          >
            {renderMenuItems(openCourse)}
          </Menu>
        ) : (
          createPortal(
            <>
              {/* 透明背板：点菜单外区域即关闭。z-[60]/[61] 明确高于侧栏(40)/底栏(45)/
                  全屏(50) 等所有 z token，避免 portal 到 body 后被它们盖住。 */}
              <div
                data-course-menu-backdrop
                className="fixed inset-0 z-[60]"
                onClick={closeMenu}
              />
              {/* 桌面：挂到 body 上、按「⋯」按钮的位置 fixed 定位（侧栏是滚动容器，会裁掉菜单），
                  外观用通用菜单的 ca-menu，与视频 / 文件夹菜单一致。 */}
              <div
                ref={menuRef}
                id={`course-actions-${openCourse.id}`}
                role="menu"
                aria-label={t("courseList.courseActions")}
                data-course-menu
                className="ca-menu fixed z-[61] w-48"
                style={menuPosition(menuAnchor)}
                onKeyDown={(event) => {
                  const items = Array.from(
                    event.currentTarget.querySelectorAll<HTMLButtonElement>(MENU_ITEMS),
                  );
                  const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
                  let nextIndex: number | null = null;

                  if (event.key === "Tab") {
                    closeMenu();
                    return;
                  } else if (event.key === "ArrowDown") {
                    nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
                  } else if (event.key === "ArrowUp") {
                    nextIndex = currentIndex < 0
                      ? items.length - 1
                      : (currentIndex - 1 + items.length) % items.length;
                  } else if (event.key === "Home") {
                    nextIndex = 0;
                  } else if (event.key === "End") {
                    nextIndex = items.length - 1;
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    closeMenuAndRestoreFocus();
                    return;
                  }

                  if (nextIndex != null && items[nextIndex]) {
                    event.preventDefault();
                    items[nextIndex].focus();
                  }
                }}
              >
                {renderMenuItems(openCourse)}
              </div>
            </>,
            document.body,
          )
        ))}
      {subscriptionsFor && (
        <SubscriptionsDialog
          courseId={subscriptionsFor.id}
          courseName={subscriptionsFor.name}
          onClose={() => setSubscriptionsFor(null)}
        />
      )}
      {coverFor && <CoverPickerDialog course={coverFor} onClose={() => setCoverFor(null)} />}
    </>
  );
}

// 菜单 fixed 定位：贴触发按钮右下角展开；下方空间不足则向上翻，并夹在视口内。
const MENU_WIDTH = 192;
const MENU_HEIGHT_EST = 224;
function menuPosition(anchor: DOMRect): { left: number; top: number } {
  const viewportH = typeof window !== "undefined" ? window.innerHeight : 768;
  const left = Math.max(8, anchor.right - MENU_WIDTH);
  const openUp = anchor.bottom + MENU_HEIGHT_EST > viewportH;
  const top = openUp
    ? Math.max(8, anchor.top - MENU_HEIGHT_EST)
    : anchor.bottom + 4;
  return { left, top };
}
