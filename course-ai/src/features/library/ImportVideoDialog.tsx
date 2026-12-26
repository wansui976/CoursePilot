import { ImportRepair } from "./ImportRepair";
import type { RepairTask } from "./repairImport";
import type { PickPersistedFileResult } from "@/lib/mobileFiles";
import { importDefaults, ImportOptionsContext } from "./importStages";
import type { ImportOptions } from "@/lib/ipc/library";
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
  type LucideIcon,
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
import { useOptionalShell } from "@/app/shell";
import { Button } from "@/ui/button";
import { MenuItem, MenuSeparator } from "@/ui/menu";
import { cn } from "@/lib/utils";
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

/** 导入菜单里的一项：图标、名字，下面一行说明。 */
function ImportMenuItem({
  icon: Icon,
  title,
  hint,
  onClick,
}: {
  icon: LucideIcon;
  title: string;
  hint: string;
  onClick: () => void;
}) {
  return (
    <MenuItem onClick={onClick} className="ca-touch-44 flex items-start gap-2.5 px-2.5 py-2">
      <Icon className="mt-0.5 h-4 w-4 flex-none" />
      <span className="min-w-0">
        <span className="block font-medium text-[var(--text-strong)]">{title}</span>
        <span className="block text-xs text-[var(--text-muted)]">{hint}</span>
      </span>
    </MenuItem>
  );
}

/** 单一「导入」入口：点开后可选「上传本地视频」或「下载网络视频（B 站 / 链接）」。 */
export function ImportVideoButton({
  courseId,
  folderId,
  onCreateFolder,
}: {
  courseId: string;
  /** 现在开着的文件夹（null = 课程根目录）：导进来的都放这一层。 */
  folderId: string | null;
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
  const importOptions: ImportOptions = {
    importStages: chosen && { ...chosen, slidesOcr: chosen.slides && chosen.slidesOcr },
    folderId,
  };
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  // 菜单挂到 body 上、按窗口里剩下的空间选方向：课程页顶部的按钮靠左、空状态里的按钮靠下，
  // 原来固定「右对齐、往下弹」，一个被内容区左缘裁掉，一个伸出窗口底部。
  const menuStyle = useAnchoredPosition(menuOpen, triggerRef, menuRef);
  const sheet = Boolean(useOptionalShell()?.compactOverlays);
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

  /** 选了一项：先收起菜单再做事。 */
  const pick = (run: () => void) => {
    setMenuOpen(false);
    run();
  };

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
    mutationFn: async ({ resume, options }: {
      resume?: () => Promise<PickPersistedFileResult>;
      options: ImportOptions;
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
      return ipc.videos.addLocal(courseId, persisted.path, persisted.durationMs, options);
    },
    onSuccess: () => {
      resumeLocal.current = undefined;
      setImportError(null);
      invalidate();
    },
    onError: (error, { options }) => {
      const resume = resumeLocal.current;
      resumeLocal.current = undefined;
      setImportError({
        courseId, source: "local", error,
        retry: () => local.mutate({ resume, options }),
        repick: () => local.mutate({ options }),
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
          {/* 手机上和别的菜单一样从屏幕底部升起（贴着按钮展开会盖住半张黑板，横屏只露得出两项）。 */}
          <div
            className={sheet ? "ca-menu-scrim" : "fixed inset-0 z-40"}
            aria-hidden="true"
          />
          <div
            ref={menuRef}
            id={menuId}
            role="menu"
            aria-label={t("import.title")}
            onKeyDown={handleMenuKeyDown}
            style={sheet ? undefined : menuStyle}
            className={cn(
              "ca-menu ca-import-menu",
              sheet
                ? "ca-menu-sheet"
                : "z-50 w-[21rem] max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain text-pretty",
            )}
          >
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              aria-expanded={showStages}
              onClick={() => setShowStages((shown) => !shown)}
              className="ca-menu-item ca-touch-44 flex items-center gap-2.5 px-2.5 py-2 font-medium"
            >
              <SlidersHorizontal className="h-4 w-4 flex-none" />
              {t("import.chooseStages")}
              <ChevronDown className={`ml-auto h-4 w-4 ${showStages ? "rotate-180" : ""}`} />
            </button>
            {showStages && (
              <div role="group" aria-label={t("import.chooseStages")} className="ca-import-stages rounded-lg bg-[var(--surface-card-hover)] px-2 py-1">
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
                      <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${checked ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]" : "border-[var(--border-control)]"}`}>
                        {checked && <Check aria-hidden="true" className="h-3.5 w-3.5" />}
                      </span>
                      {t(`pipelineProgress.stages.${key}`)}
                    </button>
                  );
                })}
                <p className="px-1 pb-2 text-xs text-[var(--text-muted)]">{t("import.stagesHint")}</p>
              </div>
            )}
            <MenuSeparator />
            <ImportMenuItem
              icon={FileVideo}
              title={t("import.uploadLocal")}
              hint={t(mobile ? "import.uploadHintMobile" : "import.uploadHint")}
              onClick={() => pick(() => local.mutate({ options: importOptions }))}
            />
            <ImportMenuItem
              icon={BookOpen}
              title={t("import.importDocument")}
              hint={t("import.importDocumentHint")}
              onClick={() => pick(() => pickDocument.mutate())}
            />
            <ImportMenuItem
              icon={Play}
              title={t("bilibiliOnline.title")}
              hint={t("bilibiliOnline.menuHint")}
              onClick={() => pick(() => setShowOnline(true))}
            />
            {cable && (
              <ImportMenuItem
                icon={Cable}
                title={t("import.fromComputer")}
                hint={t("import.fromComputerHint")}
                onClick={() => pick(() => setShowCable(true))}
              />
            )}
            {!mobile && (
              <ImportMenuItem
                icon={FolderInput}
                title={t("import.importFolder")}
                hint={t("import.importFolderHint")}
                onClick={() => pick(() => folder.mutate())}
              />
            )}
            {/* 网盘导入：纯 HTTP，手机上也能用（在线看不占手机空间）。 */}
            <ImportMenuItem
              icon={HardDriveDownload}
              title={t("import.fromDrive")}
              hint={t("import.fromDriveHint")}
              onClick={() => pick(() => setShowDrive(true))}
            />
            {!mobile && (
              <>
                <MenuSeparator />
                <ImportMenuItem
                  icon={Download}
                  title={t("import.downloadOnline")}
                  hint={t("import.downloadOnlineHint")}
                  onClick={() => pick(() => setShowBili(true))}
                />
                <ImportMenuItem
                  icon={ListVideo}
                  title={t("import.importPlaylist")}
                  hint={t("import.importPlaylistHint")}
                  onClick={() => pick(() => setShowPlaylist(true))}
                />
                <ImportMenuItem
                  icon={GraduationCap}
                  title={t("import.fromChaoxing")}
                  hint={t("import.fromChaoxingHint")}
                  onClick={() => pick(() => setShowChaoxing(true))}
                />
              </>
            )}
            <ImportMenuItem
              icon={Bookmark}
              title={t("import.importFavorites")}
              hint={t(mobile ? "import.importFavoritesOnlineHint" : "import.importFavoritesHint")}
              onClick={() => pick(() => setShowFavorites(true))}
            />
            {onCreateFolder && (
              <>
                <MenuSeparator />
                <ImportMenuItem
                  icon={FolderPlus}
                  title={t("folders.newFolder")}
                  hint={t("folders.newFolderHint")}
                  onClick={() => pick(onCreateFolder)}
                />
              </>
            )}
          </div>
        </>,
        document.body,
      )}
      <ImportOptionsContext.Provider value={importOptions}>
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
      </ImportOptionsContext.Provider>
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
