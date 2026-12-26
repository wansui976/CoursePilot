import * as Dialog from "@radix-ui/react-dialog";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
  BookOpen,
  Clock,
  ExternalLink,
  Keyboard,
  NotebookPen,
  ClipboardList,
  CornerDownLeft,
  LayoutDashboard,
  Library,
  MessageSquareText,
  Moon,
  PlayCircle,
  Search,
  Settings,
  SlidersHorizontal,
  Sun,
  Timer,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useOptionalShell } from "@/app/shell";
import { CATEGORY_META, SETTINGS_CATEGORIES } from "@/features/settings/categories";
import { isPaletteShortcut, parseTimeQuery, rankEntries, splitHighlight, type PaletteEntry, type PaletteGroup } from "@/lib/commandPalette";
import { humanizeError } from "@/lib/errors";
import { ipc } from "@/lib/ipc";
import { queries } from "@/lib/queries";
import { formatMs } from "@/lib/time";
import { displayTitle } from "@/lib/videoTitle";
import type { Video } from "@/lib/types";
import { useFocusTimer } from "@/stores/focusTimer";
import { useStudyNav } from "@/stores/studyNav";
import type { StudyTarget } from "@/lib/backgroundTasks";
import type { ShellNav } from "./shellNav";
import { SHORTCUT_HELP_EVENT } from "./ShortcutHelp";
import { qk } from "@/lib/queryKeys";
import { isImeComposing } from "@/lib/ime";

type Entry = PaletteEntry & {
  icon: LucideIcon;
  run: () => void;
  /** 内容命中：标签是摘录，把查询词用荧光笔标出来。 */
  highlight?: boolean;
};

/** 打字停这么久再去全文搜，免得每个键都翻一遍所有课程的文稿。 */
const CONTENT_SEARCH_DELAY_MS = 220;

const STUDY_TABS: { id: string; target: StudyTarget; i18nKey: string }[] = [
  { id: "overview", target: { tab: "overview" }, i18nKey: "palette.tab.overview" },
  { id: "transcript", target: { tab: "transcript" }, i18nKey: "palette.tab.transcript" },
  { id: "notes", target: { tab: "notes" }, i18nKey: "palette.tab.notes" },
  { id: "quiz", target: { tab: "more", moreView: "quiz" }, i18nKey: "palette.tab.quiz" },
  { id: "slides", target: { tab: "more", moreView: "slides" }, i18nKey: "palette.tab.slides" },
  { id: "mindmap", target: { tab: "more", moreView: "mindmap" }, i18nKey: "palette.tab.mindmap" },
];

/**
 * 命令面板：一个输入框找课程、视频、页面和设置分类；当前开着视频时，输入「12:30」直接跳过去。
 * 只在桌面上用快捷键叫出来（手机没有键盘，入口已经在底栏和课程列表里）。
 */
export function CommandPalette({ nav }: { nav: ShellNav }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isPaletteShortcut(event)) return;
      event.preventDefault();
      setOpen((value) => !value);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  if (!open) return null;
  return <PaletteDialog nav={nav} onClose={() => setOpen(false)} />;
}

function PaletteDialog({ nav, onClose }: { nav: ShellNav; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const shell = useOptionalShell();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const { data: courses = [] } = useQuery(queries.courses());
  const videoLists = useQueries({
    queries: courses.map((course) => queries.videos(course.id)),
  });
  const focusRunning = useFocusTimer((s) => s.phase !== "idle");
  // 全文搜索（所有课程的笔记和文稿）：两个字以上、停下打字一会儿再搜。
  const [contentQuery, setContentQuery] = useState("");
  useEffect(() => {
    const trimmed = query.trim();
    const timer = window.setTimeout(
      () => setContentQuery(trimmed.length >= 2 && parseTimeQuery(trimmed) == null ? trimmed : ""),
      CONTENT_SEARCH_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [query]);
  const {
    data: contentHits = [],
    isFetching: contentSearching,
    isError: contentFailed,
    error: contentError,
    refetch: searchAgain,
  } = useQuery({
    queryKey: qk.palette.contentSearch(contentQuery),
    queryFn: () => ipc.folders.searchAll(contentQuery),
    enabled: contentQuery.length >= 2,
    staleTime: 30_000,
  });
  // B 站在线学习里记的笔记：视频不在本机，点了在 B 站从那一秒打开。
  const { data: onlineHits = [], isFetching: onlineSearching } = useQuery({
    queryKey: qk.palette.onlineSearch(contentQuery),
    queryFn: () => ipc.onlineStudy.search(contentQuery),
    enabled: contentQuery.length >= 2,
    staleTime: 30_000,
  });

  const run = useCallback(
    (action: () => void) => {
      onClose();
      // 先让对话框收起、焦点还回去，再导航：否则 Radix 还焦点会把刚打开的页面的焦点抢走。
      window.setTimeout(action, 0);
    },
    [onClose],
  );

  const entries = useMemo<Entry[]>(() => {
    const out: Entry[] = [];
    const video = shell?.selectedVideo;
    const timeMs = parseTimeQuery(query);
    if (video && timeMs != null) {
      out.push({
        id: "time",
        group: "time",
        icon: Clock,
        label: t("palette.jumpTo", { time: formatMs(timeMs) }),
        detail: displayTitle(video.title),
        keywords: [query],
        run: () => shell.openVideoAt(video.id, timeMs),
      });
    }
    const page = (id: string, icon: LucideIcon, label: string, action: () => void, keywords: string[] = []) =>
      out.push({ id: `page:${id}`, group: "page", icon, label, keywords, run: action });
    if (video) {
      for (const tab of STUDY_TABS) {
        page(`tab-${tab.id}`, BookOpen, t(tab.i18nKey), () => {
          useStudyNav.getState().open(video.id, tab.target);
          shell?.videoReturn?.onReturn();
        }, [t("palette.tab.prefix")]);
      }
    }
    page("library", Library, t("palette.page.library"), nav.onGoLibraryHome, ["home", "library"]);
    page("dashboard", LayoutDashboard, t("palette.page.dashboard"), nav.onOpenDashboard, ["dashboard", "study", "review"]);
    page("queue", ClipboardList, t("palette.page.queue"), () => {
      if (!nav.queueOpen) nav.onToggleQueue();
    }, ["queue"]);
    page("assistant", MessageSquareText, t("palette.page.assistant"), nav.onToggleAssistant, ["assistant", "ai", "chat"]);
    page(
      "theme",
      nav.theme === "dark" ? Sun : Moon,
      nav.theme === "dark" ? t("palette.page.themeLight") : t("palette.page.themeDark"),
      nav.onToggleTheme,
      ["theme", "dark", "light"],
    );
    page(
      "focus",
      Timer,
      focusRunning ? t("palette.page.focusStop") : t("palette.page.focusStart"),
      () => {
        const timer = useFocusTimer.getState();
        if (focusRunning) timer.stop();
        else timer.start();
      },
      ["pomodoro", "focus", "番茄"],
    );
    page("shortcuts", Keyboard, t("palette.page.shortcuts"), () => {
      window.dispatchEvent(new Event(SHORTCUT_HELP_EVENT));
    }, ["keyboard", "shortcuts", "hotkeys", "?"]);
    page("recycle", Trash2, t("palette.page.recycle"), nav.onOpenRecycleBin, ["trash"]);
    page("settings", Settings, t("palette.page.settings"), nav.onOpenSettings, ["settings", "preferences"]);

    courses.forEach((course) => {
      out.push({
        id: `course:${course.id}`,
        group: "course",
        icon: Library,
        label: course.name,
        detail: t("palette.videoCount", { count: course.video_count }),
        run: () => shell?.selectCourse(course.id),
      });
    });

    // 当前课程的视频排在前面：空查询时看到的就是手边这门课。
    const currentCourseId = shell?.selectedCourse?.id ?? video?.course_id ?? null;
    const lists = courses.map((course, index) => ({ course, videos: videoLists[index]?.data ?? [] }));
    lists.sort((a, b) => Number(b.course.id === currentCourseId) - Number(a.course.id === currentCourseId));
    for (const { course, videos } of lists) {
      for (const item of videos as Video[]) {
        out.push({
          id: `video:${item.id}`,
          group: "video",
          icon: PlayCircle,
          label: displayTitle(item.title),
          detail: course.name,
          run: () => shell?.openQueuedVideo(item),
        });
      }
    }

    // 内容命中：文稿每处一条（点了跳到那一秒），笔记一条（打开那讲的笔记）。
    if (contentQuery && query.trim() === contentQuery) {
      for (const hit of contentHits) {
        // 时间和「笔记」放最前：细节太长被截断时，截掉的是课程名，不是要跳去的那一秒。
        const where = `${displayTitle(hit.title)} · ${hit.course_name}`;
        for (const line of hit.transcript_hits.slice(0, 2)) {
          out.push({
            id: `content:${hit.video_id}:t${line.start_ms}`,
            group: "content",
            icon: Clock,
            label: line.snippet,
            detail: `${formatMs(line.start_ms)} · ${where}`,
            keywords: [contentQuery],
            highlight: true,
            run: () => shell?.openVideoAt(hit.video_id, Math.max(0, line.start_ms - 1500)),
          });
        }
        if (hit.note_snippet) {
          out.push({
            id: `content:${hit.video_id}:note`,
            group: "content",
            icon: NotebookPen,
            label: hit.note_snippet,
            detail: `${t("palette.inNotes")} · ${where}`,
            keywords: [contentQuery],
            highlight: true,
            run: () => {
              useStudyNav.getState().open(hit.video_id, { tab: "notes" });
              const target = videoLists
                .flatMap((list) => (list.data ?? []) as Video[])
                .find((item) => item.id === hit.video_id);
              if (target) shell?.openQueuedVideo(target);
            },
          });
        }
      }
    }

    if (contentQuery && query.trim() === contentQuery) {
      for (const hit of onlineHits) {
        out.push({
          id: `online:${hit.id}:${hit.ms}`,
          group: "content",
          icon: ExternalLink,
          label: hit.snippet,
          detail: `${formatMs(hit.ms)} · ${t("palette.inOnline")} · ${hit.title} · ${hit.course_name}`,
          keywords: [contentQuery],
          highlight: true,
          run: () => {
            const url = new URL(hit.url);
            url.searchParams.set("t", String(Math.floor(hit.ms / 1000)));
            void openUrl(url.href).catch(() => undefined);
          },
        });
      }
    }

    for (const category of SETTINGS_CATEGORIES) {
      out.push({
        id: `setting:${category}`,
        group: "setting",
        icon: SlidersHorizontal,
        label: t(CATEGORY_META[category].i18nKey),
        detail: t("palette.page.settings"),
        keywords: [category],
        run: () => shell?.openSettingsCategory(category),
      });
    }
    return out;
  }, [courses, videoLists, nav, query, shell, t, focusRunning, contentHits, onlineHits, contentQuery]);

  const results = useMemo(() => rankEntries(entries, query, query ? 8 : 5), [entries, query]);
  useEffect(() => setActive(0), [query]);
  const safeActive = Math.min(active, Math.max(0, results.length - 1));

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${safeActive}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [safeActive]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((safeActive + 1) % Math.max(1, results.length));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((safeActive - 1 + results.length) % Math.max(1, results.length));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const entry = results[safeActive];
      if (entry) run(entry.run);
    }
  };

  let lastGroup: PaletteGroup | null = null;
  return (
    <Dialog.Root open onOpenChange={(next) => !next && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="ca-dialog-overlay fixed inset-0 z-[60] flex items-start justify-center bg-[var(--surface-scrim)] px-4 pt-[12vh]">
          <Dialog.Content
            aria-modal="true"
            aria-describedby={undefined}
            data-testid="command-palette"
            className="ca-palette flex max-h-[min(560px,76vh)] w-full max-w-[560px] flex-col overflow-hidden rounded-xl bg-[var(--surface-panel)] text-[var(--text-normal)] shadow-[var(--shadow-pop)]"
          >
            <Dialog.Title className="sr-only">{t("palette.title")}</Dialog.Title>
            <div className="flex items-center gap-2 border-b border-[var(--border-faint)] px-4">
              <Search className="h-4 w-4 flex-none text-[var(--text-muted)]" aria-hidden="true" />
              <input
                autoFocus
                role="combobox"
                aria-expanded="true"
                aria-controls={listId}
                aria-activedescendant={results[safeActive] ? `${listId}-${safeActive}` : undefined}
                aria-label={t("palette.title")}
                placeholder={
                  shell?.selectedVideo ? t("palette.placeholderVideo") : t("palette.placeholder")
                }
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={onKeyDown}
                className="ca-inner-input h-[52px] min-w-0 flex-1 bg-transparent font-[family-name:var(--font-app)] text-[length:var(--fs-md)] text-[var(--text-strong)] outline-none placeholder:text-[var(--text-faint)]"
              />
              <kbd className="ca-kbd">Esc</kbd>
            </div>
            <div
              ref={listRef}
              id={listId}
              role="listbox"
              aria-label={t("palette.results")}
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
            >
              {results.length === 0 && (contentSearching || onlineSearching) && (
                <p className="px-3 py-6 text-center text-[length:var(--fs-sm)] text-[var(--text-muted)]">
                  {t("palette.searching")}
                </p>
              )}
              {results.length === 0 && !(contentSearching || onlineSearching) && !contentFailed && (
                <p className="px-3 py-6 text-center text-[length:var(--fs-sm)] text-[var(--text-muted)]">
                  {t("palette.empty")}
                </p>
              )}
              {results.map((entry, index) => {
                const header = entry.group !== lastGroup;
                lastGroup = entry.group;
                const Icon = entry.icon;
                const selected = index === safeActive;
                return (
                  <div key={entry.id}>
                    {header && (
                      <div
                        role="presentation"
                        className="px-2.5 pb-1 pt-2.5 font-[family-name:var(--font-display)] text-[length:var(--fs-xs)] font-medium text-[var(--text-muted)]"
                      >
                        {t(`palette.group.${entry.group}`)}
                      </div>
                    )}
                    <div
                      id={`${listId}-${index}`}
                      role="option"
                      aria-selected={selected}
                      data-index={index}
                      onPointerMove={() => setActive(index)}
                      onClick={() => run(entry.run)}
                      className={`flex min-h-9 cursor-pointer items-center gap-2.5 rounded-[var(--r-xs)] px-2.5 py-1.5 text-[length:var(--fs-sm)] ${
                        selected
                          ? "bg-[var(--surface-card-active)] text-[var(--text-strong)]"
                          : "text-[var(--text-normal)]"
                      }`}
                    >
                      <Icon
                        aria-hidden="true"
                        className={`h-4 w-4 flex-none ${entry.group === "time" ? "text-[var(--accent-text)]" : "text-[var(--text-muted)]"}`}
                      />
                      <span className="min-w-0 truncate">
                        {entry.highlight
                          ? splitHighlight(entry.label, query).map((part, i) =>
                              part.hit ? (
                                <mark key={i} className="bg-transparent font-semibold text-[var(--text-strong)] underline decoration-[var(--border-control)] underline-offset-2">
                                  {part.text}
                                </mark>
                              ) : (
                                <span key={i}>{part.text}</span>
                              ),
                            )
                          : entry.label}
                      </span>
                      {entry.detail && (
                        <span className="ml-auto min-w-0 flex-none truncate pl-3 text-[length:var(--fs-xs)] text-[var(--text-faint)] max-w-[40%]">
                          {entry.detail}
                        </span>
                      )}
                      {selected && (
                        <CornerDownLeft
                          aria-hidden="true"
                          className={`h-3.5 w-3.5 flex-none text-[var(--text-faint)] ${entry.detail ? "" : "ml-auto"}`}
                        />
                      )}
                    </div>
                  </div>
                );
              })}
              {/* 课程、视频照样搜得到，只是笔记和文稿那一半没搜成：在最后说一句，别当成没有。 */}
              {contentFailed && !contentSearching && (
                <p
                  role="status"
                  className="flex flex-wrap items-center gap-x-2 px-2.5 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]"
                >
                  {t("palette.contentFailed", { error: humanizeError(contentError, i18n.language) })}
                  <button
                    type="button"
                    className="ca-hit-expand relative font-medium text-[var(--text-strong)] underline underline-offset-2"
                    onClick={() => void searchAgain()}
                  >
                    {t("common.retry")}
                  </button>
                </p>
              )}
            </div>
            <div className="flex items-center gap-3 border-t border-[var(--border-faint)] px-4 py-2 text-[length:var(--fs-xs)] text-[var(--text-faint)]">
              <span className="flex items-center gap-1">
                <kbd className="ca-kbd">↑</kbd>
                <kbd className="ca-kbd">↓</kbd>
                {t("palette.hintMove")}
              </span>
              <span className="flex items-center gap-1">
                <kbd className="ca-kbd">↵</kbd>
                {t("palette.hintOpen")}
              </span>
              {shell?.selectedVideo && <span className="ml-auto">{t("palette.hintTime")}</span>}
            </div>
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
