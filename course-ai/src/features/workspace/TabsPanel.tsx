import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useContainerPixelWidth } from "@/lib/useContainerWidth";
import { SPLIT_NOTES_MIN_WIDTH } from "./workbenchLayout";
import { queries } from "@/lib/queries";
import type { SubtitleMissing } from "@/lib/types";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ui/tabs";
import { pendingStudyRequest, useStudyNav, type StudyNavRequest } from "@/stores/studyNav";
import { ErrorBoundary } from "@/ui/ErrorBoundary";
import { TextSkeleton } from "@/ui/skeleton";
import { useNoteCapture } from "@/stores/noteCapture";
import {
  readVideoResumeState,
  type StudyTab,
  writeVideoResumeState,
} from "@/lib/resumeState";

// 重组件（tiptap / markmap / katex）按需懒加载，缩小首屏主包体积。
const AiViewPanel = lazy(() =>
  import("./AiViewPanel").then((m) => ({ default: m.AiViewPanel })),
);
const NotesPanel = lazy(() =>
  import("./NotesPanel").then((m) => ({ default: m.NotesPanel })),
);
const TranscriptPanel = lazy(() =>
  import("./TranscriptPanel").then((m) => ({ default: m.TranscriptPanel })),
);
const MoreStudyPanel = lazy(() =>
  import("./MoreStudyPanel").then((m) => ({ default: m.MoreStudyPanel })),
);

// 练习收进「更多」后只剩 4 个一级 tab：面板拖到最窄（384px）也能全部放下，
// 「更多」不会再被挤出可视区。StudyTab 里的 "quiz" 只作为存量存储值被迁移读取。
const TAB_KEYS: Exclude<StudyTab, "quiz">[] = [
  "overview",
  "transcript",
  "notes",
  "more",
];
type Tab = Exclude<StudyTab, "quiz">;


function PanelFallback() {
  return <TextSkeleton lines={6} />;
}

/** tab 徽标：「更多」后面跟练习题数（灰色小数字）。概览 / 笔记不再挂圆点——
 *  有内容是常态，满排圆点只是噪音；反过来，查询回来确实是空的，就放一个
 *  data-tab-empty 标记让这个 tab 的文字变淡（见 .ca-study-tab:has([data-tab-empty])），
 *  不用挨个点开也看得出哪里什么都没有。
 *  独立成组件的原因：徽标查询状态更新只重渲染自己的 span，不带动整个面板
 *  （尤其已保活的文稿/笔记等重面板）重渲染。 */
function TabBadge({ tab, videoId }: { tab: Tab; videoId: string }) {
  const quiz = useQuery({ ...queries.quiz(videoId), staleTime: 60_000 });
  const notes = useQuery({ ...queries.notes(videoId), staleTime: 60_000 });
  const summary = useQuery({ ...queries.summary(videoId), staleTime: 60_000 });
  const chapters = useQuery({ ...queries.chapters(videoId), staleTime: 60_000 });

  // 徽标只数有效题：与 QuizPanel 的 sanitize 同口径的轻量近似（stem 非空即可）。
  const quizCount = useMemo(() => {
    if (tab !== "more") return 0;
    const raw = quiz.data;
    if (!raw) return 0;
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return 0;
      return parsed.filter(
        (item) =>
          item != null &&
          typeof item.stem === "string" &&
          item.stem.trim() !== "",
      ).length;
    } catch {
      return 0;
    }
  }, [tab, quiz.data]);

  if (tab === "more" && quizCount > 0) {
    const shown = quizCount > 999 ? "999+" : String(quizCount);
    return (
      <span className="ca-tab-count">{shown}</span>
    );
  }
  const overviewEmpty =
    tab === "overview" &&
    summary.isSuccess &&
    chapters.isSuccess &&
    !summary.data &&
    (chapters.data?.length ?? 0) === 0;
  const notesEmpty = tab === "notes" && notes.isSuccess && !notes.data?.trim();
  if (overviewEmpty || notesEmpty) return <span data-tab-empty="" hidden />;
  return null;
}

function VideoTabsPanel({
  videoId,
  subtitleMissing,
  split,
}: {
  videoId: string;
  subtitleMissing: SubtitleMissing | null;
  split: boolean;
}) {
  const { t } = useTranslation();
  // 存量恢复：练习已并入「更多」，读到旧值 "quiz" 时落到更多并直接定位练习视图。
  const [restored] = useState(() => readVideoResumeState(videoId));
  // 从后台任务点进来时，直接落在那项结果所在的页签。
  const [initialRequest] = useState<StudyNavRequest | null>(() => pendingStudyRequest(videoId));
  const [activeTab, setActiveTab] = useState<Tab>(() =>
    initialRequest
      ? initialRequest.target.tab
      : restored.activeTab === "quiz"
        ? "more"
        : (restored.activeTab as Tab | null) ?? "overview",
  );
  // 「更多」里的二级视图请求（题目 / 导图 / 课件）：面板可能是刚被这条请求拉起来的，
  // 那时 MoreStudyPanel 还没挂载、收不到事件，所以把落点当作 prop 传下去（nonce 用于重复请求）。
  const [moreViewRequest, setMoreViewRequest] = useState<{
    view: "quiz" | "slides" | "code" | "mindmap";
    nonce: number;
  } | null>(() =>
    initialRequest?.target.tab === "more"
      ? { view: initialRequest.target.moreView, nonce: initialRequest.nonce }
      : null,
  );
  const restoredQuizView = restored.activeTab === "quiz";
  // 保活：记录访问过的标签。访问过的面板用 forceMount 常驻 DOM（非活动时隐藏），
  // 再切回时不必重建重组件（tiptap/markmap）或上千行文稿 DOM —— 切换从此瞬时完成。
  // 未访问过的不渲染，保持懒加载、不拖累首屏。
  const [visited, setVisited] = useState<Set<Tab>>(() => new Set([activeTab]));
  // 分栏时笔记在右边常驻，不再是一个标签；记住的标签若是笔记，左边先显示概览。
  const tabKeys = useMemo(
    () => (split ? TAB_KEYS.filter((tab) => tab !== "notes") : TAB_KEYS),
    [split],
  );
  const shownTab: Tab = split && activeTab === "notes" ? "overview" : activeTab;

  const changeTab = useCallback(
    (tab: Tab) => {
      setVisited((prev) => {
        if (prev.has(tab)) return prev;
        const next = new Set(prev);
        next.add(tab);
        return next;
      });
      setActiveTab(tab);
      writeVideoResumeState(videoId, { activeTab: tab });
    },
    [videoId],
  );

  // 请求落地即消费：否则这个视频以后每次打开都会被钉在这次任务的页签上。
  useEffect(() => {
    if (initialRequest) useStudyNav.getState().consume(initialRequest.nonce);
  }, [initialRequest]);

  // 「记一笔」：切到笔记（分栏时笔记本来就常驻在右边，不用切）。
  useEffect(
    () =>
      useNoteCapture.subscribe((state, previous) => {
        const request = state.request;
        if (!request || request === previous.request || request.videoId !== videoId) return;
        if (!split) changeTab("notes");
      }),
    [videoId, split, changeTab],
  );

  // 面板开着时收到「去某一页」的请求：当场切过去，再把它消费掉。
  useEffect(
    () =>
      useStudyNav.subscribe((state, previous) => {
        const request = state.request;
        if (!request || request === previous.request || request.videoId !== videoId) return;
        if (request.target.tab === "more") {
          setMoreViewRequest({ view: request.target.moreView, nonce: request.nonce });
        }
        if (split && request.target.tab === "notes") {
          // 分栏时笔记常驻在右边，这条请求本来就已经满足。
          useStudyNav.getState().consume(request.nonce);
          return;
        }
        changeTab(request.target.tab);
        useStudyNav.getState().consume(request.nonce);
      }),
    [videoId, split, changeTab],
  );

  // 数字键 1-4 直接切 tab（播放器快捷键不占数字键，无冲突）。
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      // 上面盖着对话框（课件大图、模拟考……）时不在底下换页签：换了页签，从面板里开的大图会跟着关掉。
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        typeof target.closest === "function" &&
        target.closest("input, textarea, select, [contenteditable]")
      ) {
        return;
      }
      const digit = Number(event.key);
      if (!Number.isInteger(digit) || digit < 1 || digit > tabKeys.length) return;
      const tab = tabKeys[digit - 1];
      if (tab) changeTab(tab);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [changeTab, tabKeys]);

  // 滑动下划线：量出当前页签在页签条里的位置和宽度，交给 CSS 做位移 + 伸缩。
  // 页签文字会变（角标数字晚到、换语言、选中加粗），所以每个页签都挂 ResizeObserver。
  const tabStripRef = useRef<HTMLDivElement>(null);
  const [ink, setInk] = useState<{ x: number; w: number } | null>(null);
  const tabKeySignature = tabKeys.join(",");
  useLayoutEffect(() => {
    const strip = tabStripRef.current;
    if (!strip) return;
    const measure = () => {
      const active = strip.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
      // 量不到（面板被隐藏、测试环境没有布局）就保持原样，别把线收成 0 宽再长回来。
      if (!active || active.offsetWidth === 0) return;
      const next = { x: active.offsetLeft, w: active.offsetWidth };
      setInk((current) => (current && current.x === next.x && current.w === next.w ? current : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    for (const tab of strip.querySelectorAll('[role="tab"]')) observer.observe(tab);
    return () => observer.disconnect();
  }, [shownTab, tabKeySignature]);

  const panels: { tab: Tab; node: React.ReactNode }[] = [
    { tab: "overview", node: <AiViewPanel videoId={videoId} /> },
    {
      tab: "transcript",
      node: <TranscriptPanel videoId={videoId} subtitleMissing={subtitleMissing} />,
    },
    { tab: "notes", node: <NotesPanel videoId={videoId} /> },
    {
      tab: "more",
      node: (
        <MoreStudyPanel
          videoId={videoId}
          viewRequest={moreViewRequest}
          initialView={restoredQuizView ? "quiz" : undefined}
        />
      ),
    },
  ];

  const tabs = (
    <Tabs
      value={shownTab}
      onValueChange={(value) => changeTab(value as Tab)}
      data-study-tab={shownTab}
      className="flex h-full flex-col bg-[var(--surface-panel)] text-[var(--text-normal)]"
    >
      {/* 分段控件：macOS 式凹槽轨道 + 选中丸，取代下划线 tab。面板拖窄时轨道横向
          滚动；核心任务保持一级可见，低频资料统一收进「更多」。 */}
      <TabsList className="ca-study-tabs-band block">
        <div
          ref={tabStripRef}
          className="ca-study-tabs"
          data-tour="study-tabs"
          data-ink={ink ? "" : undefined}
          style={ink ? ({ "--ink-x": `${ink.x}px`, "--ink-w": ink.w } as React.CSSProperties) : undefined}
        >
          {tabKeys.map((tab) => {
            return (
              <TabsTrigger
                key={tab}
                value={tab}
                data-tour={`tab-${tab}`}
                onClick={() => changeTab(tab)}
                className="ca-study-tab ca-touch-44"
              >
                <span>{t(`studyTab.${tab}`)}</span>
                <TabBadge tab={tab} videoId={videoId} />
              </TabsTrigger>
            );
          })}
          {ink && <span aria-hidden="true" className="ca-study-tabs-ink" />}
        </div>
      </TabsList>
      {panels
        .filter(({ tab }) => tabKeys.includes(tab))
        .map(({ tab, node }) => {
          const mounted = visited.has(tab) || tab === shownTab;
          return (
            <TabsContent
              key={tab}
              value={tab}
              // 访问过即常驻：Radix 在非活动时不再卸载，由 data-[state=inactive]:hidden 隐藏。
              forceMount={mounted ? true : undefined}
              className="ca-tab-content min-h-0 flex-1 overflow-hidden data-[state=inactive]:hidden"
            >
              {mounted ? (
                // 一个标签页出错只影响它自己，别的标签和播放器照常用。
                <ErrorBoundary scope={`tab-${tab}`} resetKey={videoId}>
                  <Suspense fallback={<PanelFallback />}>{node}</Suspense>
                </ErrorBoundary>
              ) : null}
            </TabsContent>
          );
        })}
    </Tabs>
  );

  if (!split) return tabs;
  return (
    <div className="ca-study-split">
      {tabs}
      <section aria-label={t("studyTab.notes")} className="ca-study-split-notes">
        {/* 与左边标签条同一套结构（同高同底色），只有一个常亮的「笔记」。 */}
        <div className="ca-study-tabs-band">
          <div className="ca-study-tabs">
            <span className="ca-study-tab ca-touch-44" data-state="active" data-tour="tab-notes">
              <span>{t("studyTab.notes")}</span>
              <TabBadge tab="notes" videoId={videoId} />
            </span>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">
          <ErrorBoundary scope="tab-notes-split" resetKey={videoId}>
            <Suspense fallback={<PanelFallback />}>
              <NotesPanel videoId={videoId} />
            </Suspense>
          </ErrorBoundary>
        </div>
      </section>
    </div>
  );
}

export const TabsPanel = memo(function TabsPanel({
  videoId,
  subtitleMissing = null,
  allowSplit = false,
}: {
  videoId: string;
  /** 下载时没拿到字幕的原因：文稿页顶上说明文稿是语音识别生成的。 */
  subtitleMissing?: SubtitleMissing | null;
  /** 布局允许分栏（播放器不与面板并排）；真正分不分，看面板自身是否够宽。 */
  allowSplit?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const width = useContainerPixelWidth(rootRef);
  const split = allowSplit && width >= SPLIT_NOTES_MIN_WIDTH;
  // videoId 是学习现场的边界。换视频时重建内部状态，重新读取该视频保存的
  // activeTab，同时让 visited 只从当前标签开始，避免上一视频的重面板继续保活。
  return (
    <div ref={rootRef} className="h-full min-h-0">
      <VideoTabsPanel
        key={videoId}
        videoId={videoId}
        subtitleMissing={subtitleMissing}
        split={split}
      />
    </div>
  );
});
