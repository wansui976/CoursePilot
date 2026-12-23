import { ImportRepair } from "./ImportRepair";
import type { RepairTask } from "./repairImport";
import type { PickPersistedFileResult } from "@/lib/mobileFiles";
import { importDefaults, ImportStageContext } from "./importStages";
import type { ImportStages } from "@/lib/ipc/types";
import {
  AlertCircle,
  Bookmark,
  BookOpen,
  Cable,
  Check,
  ChevronDown,
  SlidersHorizontal,
  Download,
  FileVideo,
  FolderInput,
  FolderPlus,
  HardDriveDownload,
  GraduationCap,
  ListVideo,
  Play,
  Plus,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useAnchoredPosition } from "@/ui/anchoredPosition";
import { qk } from "@/lib/queryKeys";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/ui/button";
import { humanizeError } from "@/lib/errors";
import { ipc, type FolderVideo } from "@/lib/ipc";
import { cableImportAvailable, pickDirectoryPath, pickPersistedFile } from "@/lib/mobileFiles";
import { isMobile } from "@/lib/platform";

// 按需懒加载：下载向导只在用户点击时才需要，避免把它（及 plugin-dialog 等）压进首屏 eager 包。
const CableImportDialog = lazy(() =>
  import("./CableImportDialog").then((m) => ({ default: m.CableImportDialog })),
);
const BilibiliImportDialog = lazy(() =>
  import("./BilibiliImportDialog").then((m) => ({ default: m.BilibiliImportDialog })),
);
const BilibiliOnlineDialog = lazy(() =>
  import("./BilibiliOnlineDialog").then((m) => ({ default: m.BilibiliOnlineDialog })),
);
const FolderImportDialog = lazy(() =>
  import("./FolderImportDialog").then((m) => ({ default: m.FolderImportDialog })),
);
const WebDavImportDialog = lazy(() =>
  import("./WebDavImportDialog").then((m) => ({ default: m.WebDavImportDialog })),
);
const ChaoxingImportDialog = lazy(() =>
  import("./ChaoxingImportDialog").then((m) => ({ default: m.ChaoxingImportDialog })),
);
const PlaylistImportDialog = lazy(() =>
  import("./PlaylistImportDialog").then((m) => ({ default: m.PlaylistImportDialog })),
);
const ImportDocumentDialog = lazy(() =>
  import("./ImportDocumentDialog").then((m) => ({ default: m.ImportDocumentDialog })),
);
const BilibiliFavoritesImportDialog = lazy(() =>
  import("./BilibiliFavoritesImportDialog").then((m) => ({ default: m.BilibiliFavoritesImportDialog })),
);

/** 单一「导入」入口：点开后可选「上传本地视频」或「下载网络视频（B 站 / 链接）」。 */
export function ImportVideoButton({
  courseId,
  onCreateFolder,
}: {
  courseId: string;
  /** 给了就在菜单最后加一项「新建文件夹」：往课程里「添加」的入口都收在这一个按钮里。 */
  onCreateFolder?: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [menuOpen, setMenuOpen] = useState(false);
  const [showStages, setShowStages] = useState(false);
  const [defaults, setDefaults] = useState<ImportStages>();
  const [chosen, setChosen] = useState<ImportStages>();
  const stages = chosen ?? defaults;
  const selected = chosen && { ...chosen, slidesOcr: chosen.slides && chosen.slidesOcr };
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  // 菜单挂到 body 上、按窗口里剩下的空间选方向：课程页顶部的按钮靠左、空状态里的按钮靠下，
  // 原来固定「右对齐、往下弹」，一个被内容区左缘裁掉，一个伸出窗口底部。
  const menuStyle = useAnchoredPosition(menuOpen, triggerRef, menuRef);
  // 导入失败的提示和菜单同一侧展开：按钮靠左时往右伸。
  const [alignLeft, setAlignLeft] = useState(false);
  const [showBili, setShowBili] = useState(false);
  const [showOnline, setShowOnline] = useState(false);
  const [downloadUrl, setDownloadUrl] = useState("");
  const [showPlaylist, setShowPlaylist] = useState(false);
  const [showFavorites, setShowFavorites] = useState(false);
  const [showChaoxing, setShowChaoxing] = useState(false);
  const [showDrive, setShowDrive] = useState(false);
  const [showCable, setShowCable] = useState(false);
  const [folderVideos, setFolderVideos] = useState<FolderVideo[] | null>(null);
  // 选好的教材文件（PDF / Word）：开着拆讲预览。
  const [documentPath, setDocumentPath] = useState<string | null>(null);
  const [importError, setImportError] = useState<(RepairTask & { courseId: string }) | null>(null);
  const resumeLocal = useRef<(() => Promise<PickPersistedFileResult>) | undefined>(undefined);
  // 移动端无 yt-dlp sidecar / 无法扫描任意文件夹，隐藏「下载网络视频」「导入整个文件夹」入口。
  const mobile = isMobile();
  // 数据线导入只在手机 / 平板上有：iOS 用 Finder / Apple 设备往 App「文稿」里拖，
  // Android 用 USB「文件传输」往 App 媒体目录的「导入」文件夹里拖。
  const cable = cableImportAvailable();
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: qk.videos.list(courseId) });

  const menuItems = useCallback(
    () =>
      Array.from(menuRef.current?.querySelectorAll<HTMLElement>("[role='menuitem'], [role='menuitemcheckbox']:not(:disabled)") ?? []),
    [],
  );

  const closeMenuAndRestoreFocus = useCallback(() => {
    setMenuOpen(false);
    triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!menuOpen) return;

    menuItems()[0]?.focus();
    let active = true;
    void importDefaults().then((value) => { if (active) setDefaults(value); });

    const handleOutsideClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      closeMenuAndRestoreFocus();
    };

    document.addEventListener("click", handleOutsideClick);
    return () => {
      active = false;
      document.removeEventListener("click", handleOutsideClick);
    };
  }, [closeMenuAndRestoreFocus, menuItems, menuOpen]);

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = menuItems();
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenuAndRestoreFocus();
      return;
    }
    if (event.key === "Tab") {
      setMenuOpen(false);
      return;
    }
    if (!items.length) return;

    const activeIndex = items.indexOf(document.activeElement as HTMLElement);
    let nextIndex: number | null = null;
    if (event.key === "ArrowDown") nextIndex = (activeIndex + 1) % items.length;
    if (event.key === "ArrowUp") nextIndex = (activeIndex - 1 + items.length) % items.length;
    if (event.key === "Home") nextIndex = 0;
    if (event.key === "End") nextIndex = items.length - 1;
    if (nextIndex == null) return;

    event.preventDefault();
    items[nextIndex]?.focus();
  };

  // 选一个文件夹 → 扫描其中的视频 → 打开勾选清单批量导入。
  const folder = useMutation({
    mutationFn: async () => {
      setImportError(null);
      const dir = await pickDirectoryPath();
      if (!dir) return null;
      return ipc.videos.scanFolder(dir);
    },
    onSuccess: (videos) => {
      if (videos == null) return; // 用户取消了选目录
      if (videos.length === 0) {
        setImportError({ courseId, source: "folder", error: t("import.noVideosInFolder"), retry: (): void => folder.mutate() });
        return;
      }
      setFolderVideos(videos);
    },
    onError: (error) => setImportError({ courseId, source: "folder", error, retry: (): void => folder.mutate() }),
  });

  const local = useMutation({
    mutationFn: async ({ resume, stages }: {
      resume?: () => Promise<PickPersistedFileResult>;
      stages?: ImportStages;
    }) => {
      setImportError(null);
      resumeLocal.current = resume;
      const persisted = await (resume ? resume() : pickPersistedFile({
        onPersistStart: (persist) => { resumeLocal.current = persist; },
        category: "videos",
        fallbackName: "video.mp4",
        filters: [
          {
            name: "Video / Audio",
            extensions: ["mp4", "mkv", "mov", "webm", "m4v", "mp3", "m4a", "aac", "wav", "flac", "ogg", "opus"],
          },
        ],
        prompt: t("import.selectLocalVideo"),
      }));
      if (!persisted) return null;
      // 复制完成后只重试入库。大视频不重新打开、不再占一份空间。
      resumeLocal.current = async () => persisted;
      return stages
        ? ipc.videos.addLocal(courseId, persisted.path, persisted.durationMs, stages)
        : ipc.videos.addLocal(courseId, persisted.path, persisted.durationMs);
    },
    onSuccess: () => {
      resumeLocal.current = undefined;
      setImportError(null);
      invalidate();
    },
    onError: (error, { stages }) => {
      const resume = resumeLocal.current;
      resumeLocal.current = undefined;
      setImportError({
        courseId, source: "local", error,
        retry: () => local.mutate({ resume, stages }),
        repick: () => local.mutate({ stages }),
      });
    },
  });

  // 文字教材：先选文件，再在预览里挑怎么拆成几讲。
  const pickDocument = useMutation({
    mutationFn: async () => {
      setImportError(null);
      const persisted = await pickPersistedFile({
        category: "documents",
        fallbackName: "textbook.pdf",
        filters: [{ name: "PDF / Word", extensions: ["pdf", "docx"] }],
        prompt: t("import.selectDocument"),
      });
      return persisted?.path ?? null;
    },
    onSuccess: (path) => {
      if (path) setDocumentPath(path);
    },
    onError: (error) => setImportError({ courseId, source: "document", error, retry: (): void => pickDocument.mutate() }),
  });

  return (
    <div className="ca-course-import relative flex-none">
      <Button
        ref={triggerRef}
        size="sm"
        data-tour="import"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        disabled={local.isPending || folder.isPending || pickDocument.isPending}
        aria-controls={menuOpen ? menuId : undefined}
        onClick={() => {
          const rect = triggerRef.current?.getBoundingClientRect();
          if (rect) setAlignLeft(rect.left + rect.width / 2 < window.innerWidth / 2);
          if (!menuOpen) {
            setImportError(null);
            setShowStages(false);
            setChosen(undefined);
            setDefaults(undefined);
          }
          setMenuOpen((o) => !o);
        }}
      >
        <Plus className="h-4 w-4" />
        {t("import.title")}
        <ChevronDown className="h-3.5 w-3.5 opacity-70" />
      </Button>
      {menuOpen && typeof document !== "undefined" && createPortal(
        <>
          <div className="fixed inset-0 z-40" aria-hidden="true" />
          <div
            ref={menuRef}
            id={menuId}
            role="menu"
            aria-label={t("import.title")}
            onKeyDown={handleMenuKeyDown}
            style={menuStyle}
            className="z-50 w-[21rem] max-w-[calc(100vw-1rem)] text-pretty overflow-y-auto overscroll-contain rounded-[var(--r-md)] border border-[var(--border-subtle)] bg-[var(--surface-panel)] p-1.5 shadow-[var(--shadow-pop)]"
          >
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              aria-expanded={showStages}
              onClick={() => setShowStages((shown) => !shown)}
              className="ca-touch-44 flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium hover:bg-[var(--surface-card-hover)]"
            >
              <SlidersHorizontal className="h-4 w-4 flex-none text-[var(--text-muted)]" />
              {t("import.chooseStages")}
              <ChevronDown className={`ml-auto h-4 w-4 ${showStages ? "rotate-180" : ""}`} />
            </button>
            {showStages && (
              <div role="group" aria-label={t("import.chooseStages")} className="rounded-lg bg-[var(--surface-card-hover)] px-2 py-1">
                {(["slides", "slidesOcr", "chapters"] as const).map((key) => {
                  const needsSlides = key === "slidesOcr" && !stages?.slides;
                  const checked = !needsSlides && !!stages?.[key];
                  return (
                    <button
                      key={key}
                      type="button"
                      role="menuitemcheckbox"
                      tabIndex={-1}
                      aria-checked={checked}
                      disabled={!stages || needsSlides}
                      onClick={() => stages && setChosen({ ...stages, [key]: !checked })}
                      className="ca-touch-44 flex min-h-11 w-full items-center gap-2 rounded-md px-1 text-left text-sm disabled:opacity-50"
                    >
                      <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${checked ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]" : "border-[var(--border-strong)]"}`}>
                        {checked && <Check aria-hidden="true" className="h-3.5 w-3.5" />}
                      </span>
                      {t(`pipelineProgress.stages.${key}`)}
                    </button>
                  );
                })}
                <p className="px-1 pb-2 text-xs text-[var(--text-muted)]">{t("import.stagesHint")}</p>
              </div>
            )}
            <div className="my-1 border-t border-[var(--border-faint)]" />
            <button
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                setMenuOpen(false);
                local.mutate({ stages: selected });
              }}
              className="ca-touch-44 flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--surface-card-hover)]"
            >
              <FileVideo className="mt-0.5 h-4 w-4 flex-none text-[var(--text-muted)]" />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-[var(--text-strong)]">
                  {t("import.uploadLocal")}
                </span>
                <span className="block text-xs text-[var(--text-muted)]">
                  {t(mobile ? "import.uploadHintMobile" : "import.uploadHint")}
                </span>
              </span>
            </button>

            <button
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                setMenuOpen(false);
                pickDocument.mutate();
              }}
              className="ca-touch-44 flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--surface-card-hover)]"
            >
              <BookOpen className="mt-0.5 h-4 w-4 flex-none text-[var(--text-muted)]" />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-[var(--text-strong)]">
                  {t("import.importDocument")}
                </span>
                <span className="block text-xs text-[var(--text-muted)]">
                  {t("import.importDocumentHint")}
                </span>
              </span>
            </button>

            <button
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                setMenuOpen(false);
                setShowOnline(true);
              }}
              className="ca-touch-44 flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--surface-card-hover)]"
            >
              <Play className="mt-0.5 h-4 w-4 flex-none text-[var(--text-muted)]" />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-[var(--text-strong)]">
                  {t("bilibiliOnline.title")}
                </span>
                <span className="block text-xs text-[var(--text-muted)]">
                  {t("bilibiliOnline.menuHint")}
                </span>
              </span>
            </button>

            {cable && (
              <button
                role="menuitem"
                tabIndex={-1}
                onClick={() => {
                  setMenuOpen(false);
                  setShowCable(true);
                }}
                className="ca-touch-44 flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--surface-card-hover)]"
              >
                <Cable className="mt-0.5 h-4 w-4 flex-none text-[var(--text-muted)]" />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-[var(--text-strong)]">
                    {t("import.fromComputer")}
                  </span>
                  <span className="block text-xs text-[var(--text-muted)]">
                    {t("import.fromComputerHint")}
                  </span>
                </span>
              </button>
            )}

            {!mobile && (
              <button
                role="menuitem"
                tabIndex={-1}
                onClick={() => {
                  setMenuOpen(false);
                  folder.mutate();
                }}
                className="ca-touch-44 flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--surface-card-hover)]"
              >
                <FolderInput className="mt-0.5 h-4 w-4 flex-none text-[var(--text-muted)]" />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-[var(--text-strong)]">
                    {t("import.importFolder")}
                  </span>
                  <span className="block text-xs text-[var(--text-muted)]">
                    {t("import.importFolderHint")}
                  </span>
                </span>
              </button>
            )}

            {/* 网盘导入：纯 HTTP，手机上也能用（在线看不占手机空间）。 */}
            <button
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                setMenuOpen(false);
                setShowDrive(true);
              }}
              className="ca-touch-44 flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--surface-card-hover)]"
            >
              <HardDriveDownload className="mt-0.5 h-4 w-4 flex-none text-[var(--text-muted)]" />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-[var(--text-strong)]">{t("import.fromDrive")}</span>
                <span className="block text-xs text-[var(--text-muted)]">{t("import.fromDriveHint")}</span>
              </span>
            </button>

            {!mobile && (
              <>
                <div className="my-1 border-t border-[var(--border-faint)]" />
                <button
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => {
                    setMenuOpen(false);
                    setShowBili(true);
                  }}
                  className="ca-touch-44 flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--surface-card-hover)]"
                >
                  <Download className="mt-0.5 h-4 w-4 flex-none text-[var(--text-muted)]" />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-[var(--text-strong)]">
                      {t("import.downloadOnline")}
                    </span>
                    <span className="block text-xs text-[var(--text-muted)]">
                      {t("import.downloadOnlineHint")}
                    </span>
                  </span>
                </button>
                <button
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => {
                    setMenuOpen(false);
                    setShowPlaylist(true);
                  }}
                  className="ca-touch-44 flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--surface-card-hover)]"
                >
                  <ListVideo className="mt-0.5 h-4 w-4 flex-none text-[var(--text-muted)]" />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-[var(--text-strong)]">
                      {t("import.importPlaylist")}
                    </span>
                    <span className="block text-xs text-[var(--text-muted)]">
                      {t("import.importPlaylistHint")}
                    </span>
                  </span>
                </button>

                <button
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => {
                    setMenuOpen(false);
                    setShowChaoxing(true);
                  }}
                  className="ca-touch-44 flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--surface-card-hover)]"
                >
                  <GraduationCap className="mt-0.5 h-4 w-4 flex-none text-[var(--text-muted)]" />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-[var(--text-strong)]">
                      {t("import.fromChaoxing")}
                    </span>
                    <span className="block text-xs text-[var(--text-muted)]">
                      {t("import.fromChaoxingHint")}
                    </span>
                  </span>
                </button>
              </>
            )}
            <button
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                setMenuOpen(false);
                setShowFavorites(true);
              }}
              className="ca-touch-44 flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--surface-card-hover)]"
            >
              <Bookmark className="mt-0.5 h-4 w-4 flex-none text-[var(--text-muted)]" />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-[var(--text-strong)]">
                  {t("import.importFavorites")}
                </span>
                <span className="block text-xs text-[var(--text-muted)]">
                  {t(mobile ? "import.importFavoritesOnlineHint" : "import.importFavoritesHint")}
                </span>
              </span>
            </button>
            {onCreateFolder && (
              <>
                <div className="my-1 border-t border-[var(--border-faint)]" />
                <button
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => {
                    setMenuOpen(false);
                    onCreateFolder();
                  }}
                  className="ca-touch-44 flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--surface-card-hover)]"
                >
                  <FolderPlus className="mt-0.5 h-4 w-4 flex-none text-[var(--text-muted)]" />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-[var(--text-strong)]">
                      {t("folders.newFolder")}
                    </span>
                    <span className="block text-xs text-[var(--text-muted)]">
                      {t("folders.newFolderHint")}
                    </span>
                  </span>
                </button>
              </>
            )}
          </div>
        </>,
        document.body,
      )}
      <ImportStageContext.Provider value={selected}>
        {showCable && (
          <Suspense fallback={null}>
            <CableImportDialog
              courseId={courseId}
              onClose={() => setShowCable(false)}
              returnFocusRef={triggerRef}
            />
          </Suspense>
        )}
        {showOnline && (
          <Suspense fallback={null}>
            <BilibiliOnlineDialog
              courseId={courseId}
              onClose={() => setShowOnline(false)}
              returnFocusRef={triggerRef}
              onDownload={mobile ? undefined : (url) => {
                setShowOnline(false);
                setDownloadUrl(url);
                setShowBili(true);
              }}
            />
          </Suspense>
        )}
        {showBili && (
          <Suspense fallback={null}>
            <BilibiliImportDialog
              courseId={courseId}
              initialUrl={downloadUrl}
              onClose={() => {
                setShowBili(false);
                setDownloadUrl("");
              }}
              returnFocusRef={triggerRef}
            />
          </Suspense>
        )}
        {folderVideos && (
          <Suspense fallback={null}>
            <FolderImportDialog
              courseId={courseId}
              videos={folderVideos}
              onClose={() => setFolderVideos(null)}
              returnFocusRef={triggerRef}
            />
          </Suspense>
        )}
        {documentPath && (
          <Suspense fallback={null}>
            <ImportDocumentDialog
              courseId={courseId}
              path={documentPath}
              onClose={() => setDocumentPath(null)}
              returnFocusRef={triggerRef}
            />
          </Suspense>
        )}
        {showDrive && (
          <Suspense fallback={null}>
            <WebDavImportDialog
              courseId={courseId}
              onClose={() => setShowDrive(false)}
              returnFocusRef={triggerRef}
            />
          </Suspense>
        )}
        {showChaoxing && (
          <Suspense fallback={null}>
            <ChaoxingImportDialog
              courseId={courseId}
              onClose={() => setShowChaoxing(false)}
              returnFocusRef={triggerRef}
            />
          </Suspense>
        )}
        {showPlaylist && (
          <Suspense fallback={null}>
            <PlaylistImportDialog
              courseId={courseId}
              onClose={() => setShowPlaylist(false)}
              returnFocusRef={triggerRef}
            />
          </Suspense>
        )}
        {showFavorites && (
          <Suspense fallback={null}>
            <BilibiliFavoritesImportDialog
              courseId={courseId}
              onClose={() => setShowFavorites(false)}
              returnFocusRef={triggerRef}
              onlineOnly={mobile}
              onOpenOnline={() => { setShowFavorites(false); setShowOnline(true); }}
            />
          </Suspense>
        )}
      </ImportStageContext.Provider>
      {importError && importError.courseId === courseId && (
        <div
          className={`absolute ${alignLeft ? "left-0" : "right-0"} top-full z-20 mt-2 flex w-72 max-w-[calc(100vw-2rem)] items-start gap-2 rounded-lg bg-[var(--status-err-bg)] px-3 py-2 text-xs leading-relaxed text-[var(--status-err)] shadow-[var(--shadow-pop)]`}
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 flex-none" />
          <div className="min-w-0 break-words">
            <span role="alert">{t("import.importFailed", { error: humanizeError(importError.error) })}</span>
            <ImportRepair {...importError} />
          </div>
        </div>
      )}
    </div>
  );
}
