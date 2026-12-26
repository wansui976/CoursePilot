import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useReviewReturn } from "@/stores/reviewReturn";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BadgeCheck,
  Check,
  Play,
  Share2,
  NotebookPen,
} from "lucide-react";
import { ipc, type DueCard } from "@/lib/ipc";
import { isWatchedThrough, resolvePlaybackProgress, usePlaybackRevision } from "@/lib/playback";
import { formatCountdown } from "@/lib/time";
import { displayTitle } from "@/lib/videoTitle";
import { ErrorNote } from "@/ui/ErrorNote";
import { ProgressRing } from "@/ui/ProgressRing";
import { Skeleton } from "@/ui/skeleton";
import { ViewHeader } from "@/ui/view-header";
import { Button } from "@/ui/button";
import { MoreMenu } from "@/ui/MoreMenu";
import { renderWeeklyCard } from "@/lib/shareCard/render";
import { buildWeeklyReport } from "@/lib/shareCard/weekly";
import { saveShareCard, useShareCardLabels } from "@/features/workspace/useShareCard";
import { DailyGoalDialog } from "./DailyGoalDialog";
import { ReviewSession } from "./ReviewSession";
import { useObsidianWritable } from "@/lib/useObsidian";
import { coarsePointer, useContainerWidth } from "@/lib/useContainerWidth";
import { localDay as focusLocalDay, useFocusTimer } from "@/stores/focusTimer";
import { MistakeDeck } from "./MistakeDeck";
import { QuizCalibration } from "./QuizCalibration";
import { ExamPlans } from "./ExamPlans";
import {
  computeStreak,
  dayMs,
  dayReviews,
  formatDuration,
  heatmapGrid,
  isStudiedDay,
  localDay,
  readDailyGoalMin,
  relativeDay,
  reviewTotals,
  recentStudiedDays,
  weeklyMs,
  writeDailyGoalMin,
  type HeatCell,
} from "@/lib/studyStats";
import { humanizeError } from "@/lib/errors";

const HEATMAP_WEEKS = {
  compact: 12,
  medium: 18,
  wide: 26,
} as const;
// 量得到容器宽度、窄得放不下 12 周时（344 宽的手机）按放得下的来，不横向滚：滚起来最近那一列会被裁掉。
const HEATMAP_MIN_FITTED_WEEKS = 8;
// 量得到容器宽度时铺满整行，最多一年（与 GitHub 贡献图同一尺度）。
const HEATMAP_MAX_WEEKS = 53;
// 每列 = 方块 w-3（12px）+ 列间 gap-1（4px）。
// 触屏上方块 20px、间距 8px（见 .ca-heat-*）：每格加上向外扩的 4px 正好 28px 见方，
// 手指点得准，又不和相邻格的点按区重叠。
const HEAT_COLUMN_PX = 16;
const HEAT_GAP_PX = 4;
const HEAT_TOUCH_COLUMN_PX = 28;
const HEAT_TOUCH_GAP_PX = 8;
// 覆盖热力图所需的历史范围（含今天所在周的补位），略放宽。
const LOOKBACK_DAYS = HEATMAP_MAX_WEEKS * 7 + 7;

// 热力图各强度等级的背景（level 0–4）：空白日是发丝线灰，有学习的日子用强调色的
// 不同透明度。整体压浅一档，热力图是背景信息，不该是整页最抢眼的东西。
const HEAT_LEVEL_BG = [
  "bg-[var(--border-faint)]",
  "bg-primary/20",
  "bg-primary/40",
  "bg-primary/65",
  "bg-primary/90",
];

// 平铺的列表与分区标题：不再每块装进一张带边框的白卡片，靠标题、留白和发丝线分组。
/** 小节标题：衬线标题 + 延伸到边的发丝线（设计规范的 section head，和知识点页、收集册同一种）。 */
function SectionHead({ id, children, more }: { id?: string; children: ReactNode; more?: ReactNode }) {
  return (
    <div className="ca-section-head">
      <h2 id={id}>{children}</h2>
      {more != null && <span className="ca-section-more">{more}</span>}
    </div>
  );
}
// 小节标题自带一道发丝线，列表就只在底下收口，不再在标题线下面紧跟一道顶线。
const FLAT_LIST = "divide-y divide-[var(--border-faint)] border-b border-[var(--border-faint)]";
const FLAT_ROW =
  "group -mx-3 flex w-[calc(100%+1.5rem)] items-center gap-3 rounded-md px-3 py-3 text-left transition hover:bg-[var(--surface-card-hover)]";
const ROW_ACTION =
  "flex-none text-xs font-medium text-[var(--text-muted)] transition group-hover:text-[var(--text-strong)]";

function weeksForViewport(width: number): number {
  if (width < 600) return HEATMAP_WEEKS.compact;
  if (width < 900) return HEATMAP_WEEKS.medium;
  return HEATMAP_WEEKS.wide;
}

function viewportWidth(): number {
  if (typeof window === "undefined") return 1024;
  return window.innerWidth || 1024;
}

/** 热力图周数：量得到容器宽度就按宽度铺满（不留右侧空白），量不到（jsdom、
 *  旧 WebView 无 ResizeObserver）退回按窗口宽度分档。 */
function useHeatmapWeeks(container: HTMLElement | null): number {
  const [fallback, setFallback] = useState(() => weeksForViewport(viewportWidth()));
  const [fitted, setFitted] = useState<number | null>(null);

  useEffect(() => {
    const update = () => setFallback(weeksForViewport(viewportWidth()));
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  useEffect(() => {
    if (!container || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const width = container.clientWidth;
      const touch = coarsePointer();
      const column = touch ? HEAT_TOUCH_COLUMN_PX : HEAT_COLUMN_PX;
      const gap = touch ? HEAT_TOUCH_GAP_PX : HEAT_GAP_PX;
      setFitted(width > 0 ? Math.floor((width + gap) / column) : null);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [container]);

  return fitted == null
    ? fallback
    : Math.min(HEATMAP_MAX_WEEKS, Math.max(HEATMAP_MIN_FITTED_WEEKS, fitted));
}

function heatCellLabel(cell: NonNullable<HeatCell>, reached: boolean, t: TFunction): string {
  const parts = [cell.day];
  if (cell.ms > 0) parts.push(t("dashboard.studyDuration", { duration: formatDuration(cell.ms) }));
  if (cell.reviews > 0) parts.push(t("dashboard.reviewCount", { count: cell.reviews }));
  if (parts.length === 1) parts.push(t("dashboard.noStudy"));
  if (reached) parts.push(t("dashboard.reached"));
  return parts.join(" · ");
}

/** 一段连续的周列 + 它们所属的月份，用来把月份标签摆在整段的中间。 */
type MonthSegment = { label: string; span: number };

function monthSegments(columns: HeatCell[][], t: (k: string) => string): MonthSegment[] {
  const segments: MonthSegment[] = [];
  for (const column of columns) {
    const monthStart = column.find(
      (cell): cell is NonNullable<HeatCell> => cell !== null && cell.day.endsWith("-01"),
    );
    const first = column.find((cell): cell is NonNullable<HeatCell> => cell !== null);
    const last = segments[segments.length - 1];
    // 只有跨月的那一列开新段；其余列（含整列都是补位的）并进当前段。
    if (last && !monthStart) {
      last.span += 1;
      continue;
    }
    const day = monthStart?.day ?? first?.day;
    if (!day) continue;
    const month = Number(day.slice(5, 7));
    segments.push({ label: t(`dashboard.month${month}`), span: 1 });
  }
  return segments;
}

/** 可聚焦的热力图格：今天保持描边，达标日描细边，方向键按时间矩阵移动。 */
function HeatSquare({
  cell,
  today,
  active,
  goalMs,
  onSelect,
  onNavigate,
  t,
}: {
  cell: HeatCell;
  today: string;
  active: boolean;
  goalMs: number;
  onSelect: (day: string) => void;
  onNavigate: (day: string, offsetDays: number) => void;
  t: TFunction;
}) {
  if (!cell) return <span className="ca-heat-cell h-3 w-3" aria-hidden="true" />;
  // 目标只存当前值、没有按天留存，所以过去的达标是按「今天的目标」回看的。
  const reached = goalMs > 0 && cell.ms >= goalMs;
  const label = heatCellLabel(cell, reached, t);
  const isToday = cell.day === today;

  return (
    <button
      type="button"
      data-heat-day={cell.day}
      aria-label={label}
      aria-current={isToday ? "date" : undefined}
      title={label}
      tabIndex={active ? 0 : -1}
      onClick={() => onSelect(cell.day)}
      onFocus={() => onSelect(cell.day)}
      onKeyDown={(event) => {
        const offsets: Partial<Record<string, number>> = {
          ArrowLeft: -7,
          ArrowRight: 7,
          ArrowUp: -1,
          ArrowDown: 1,
        };
        const offset = offsets[event.key];
        if (offset == null) return;
        event.preventDefault();
        onNavigate(cell.day, offset);
      }}
      // 达标与否写在格子的说明里（悬停 / 选中时下方显示），格子本身不再点小白点——
      // 大多数日子都达标时，满屏的小点比描边网格还吵。今天与选中格保留描边。
      className={`ca-heat-cell relative h-3 w-3 flex-none cursor-pointer rounded-[2px] ${HEAT_LEVEL_BG[cell.level]} transition-colors focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--surface-app)] ${
        isToday
          ? "outline outline-2 outline-offset-1 outline-[var(--text-strong)]"
          : active
            ? "outline outline-1 outline-offset-1 outline-[var(--text-muted)]"
            : ""
      }`}
    />
  );
}

/**
 * 热力图的点按：交给离落点最近的那一格。
 *
 * 触屏上每个格子的点按区往外扩到 36px（.ca-hit-expand），相邻格子只隔 4px，
 * 扩出去的区域彼此重叠，后画的格子会抢走点在前一格正中的手指。按几何距离挑最近的一格，
 * 点到哪格就是哪格。键盘回车触发的 click 没有坐标（detail 为 0），照常交给格子自己。
 */
function selectNearestHeatDay(event: MouseEvent<HTMLElement>, onSelect: (day: string) => void) {
  if (event.detail === 0) return;
  let best: { day: string; distance: number } | null = null;
  for (const cell of event.currentTarget.querySelectorAll<HTMLElement>("[data-heat-day]")) {
    const rect = cell.getBoundingClientRect();
    const dx = event.clientX - (rect.left + rect.width / 2);
    const dy = event.clientY - (rect.top + rect.height / 2);
    const distance = dx * dx + dy * dy;
    const day = cell.dataset.heatDay;
    if (day && (!best || distance < best.distance)) best = { day, distance };
  }
  if (!best) return;
  event.stopPropagation();
  onSelect(best.day);
  event.currentTarget.querySelector<HTMLElement>(`[data-heat-day="${best.day}"]`)?.focus();
}

/** 学习仪表盘：本周时长 + 连续天数 + 热力图 + 各课程已学时长/上次学习（点击进入课程）。 */
export function Dashboard({
  onClose,
  onOpenCourse,
  onResume,
  onJump,
}: {
  onClose: () => void;
  onOpenCourse: (courseId: string) => void;
  onResume: (courseId: string, videoId: string, positionSec: number) => void;
  onJump: (card: DueCard) => void;
}) {
  // 进度从库里回填（换设备、同步下来）后重新渲染：进度是渲染期直接读本地缓存的。
  usePlaybackRevision((state) => state.revision);
  const { t, i18n } = useTranslation();
  const today = localDay(new Date());
  const fromTs = Date.now() - LOOKBACK_DAYS * 86_400_000;
  const [heatmapBox, setHeatmapBox] = useState<HTMLDivElement | null>(null);
  const heatmapWeeks = useHeatmapWeeks(heatmapBox);
  const queryClient = useQueryClient();
  // 「写进今天的日记」：今天学了多久、看了哪几讲、复习几张，写进 Obsidian 当天的日记。
  const obsidianWritable = useObsidianWritable();
  const writeDaily = useMutation({ mutationFn: () => ipc.obsidian.writeDailyLog(false) });
  const [reviewing, setReviewing] = useState(false);
  const [reviewingMistakes, setReviewingMistakes] = useState(false);
  const [activeHeatDay, setActiveHeatDay] = useState(today);
  const heatmapRef = useRef<HTMLDivElement>(null);
  // 按薄弱概念复习的目标（打开概念作用域的 ReviewSession）。
  const [weakReview, setWeakReview] = useState<{
    courseId: string;
    conceptId: string;
    name: string;
  } | null>(null);

  const weakQuery = useQuery({
    queryKey: qk.weakConcepts(),
    queryFn: () => ipc.srs.weakConcepts(),
  });

  // 从「回看出处」的视频返回：接着刚才那种复习。
  useEffect(() => {
    const session = useReviewReturn.getState().take();
    if (!session) return;
    if (session.kind === "due") setReviewing(true);
    else if (session.kind === "mistakes") setReviewingMistakes(true);
    else setWeakReview({ courseId: session.courseId, conceptId: session.conceptId, name: session.name });
  }, []);

  // 概念复习结束：刷新薄弱榜与待复习计数。
  function closeWeakReview() {
    setWeakReview(null);
    queryClient.invalidateQueries({ queryKey: qk.weakConcepts() });
    queryClient.invalidateQueries({ queryKey: qk.srs.countDue() });
  }

  const dueCountQuery = useQuery({
    queryKey: qk.srs.countDue(),
    queryFn: () => ipc.srs.countDue(),
  });

  // 下一批到期时刻：没有到期卡时用它代替一个点不动的禁用按钮。
  const nextDueAtQuery = useQuery({
    queryKey: qk.srs.nextDue(),
    queryFn: () => ipc.stats.nextDueAt(),
  });

  const continueQuery = useQuery({
    queryKey: qk.stats.continue(),
    queryFn: () => ipc.stats.continueLearning(),
  });

  const dailyQuery = useQuery({
    queryKey: qk.stats.daily(today),
    queryFn: () => ipc.stats.dailyTotals(fromTs, Date.now()),
  });
  const courseTotalsQuery = useQuery({
    queryKey: qk.stats.courses(),
    queryFn: () => ipc.stats.courseTotals(),
  });
  const coursesQuery = useQuery(queries.courses());
  const courseVideoIdsQuery = useQuery({
    queryKey: qk.stats.courseVideoIds(),
    queryFn: () => ipc.stats.courseVideoIds(),
  });
  const dueByCourseQuery = useQuery({
    queryKey: qk.srs.dueByCourse(),
    queryFn: () => ipc.srs.dueByCourse(),
  });
  const masteryQuery = useQuery({
    queryKey: qk.feynman.masterySummary(),
    queryFn: () => ipc.feynman.masterySummary(),
    staleTime: 60_000,
  });
  const progressRowsQuery = useQuery({
    queryKey: qk.stats.videoProgress(),
    queryFn: () => ipc.stats.videoProgress(),
  });

  const weak = weakQuery.data ?? [];
  const dueCount = dueCountQuery.data ?? 0;
  const nextDueAt = nextDueAtQuery.data ?? null;
  const continueRows = continueQuery.data ?? [];
  const daily = useMemo(() => dailyQuery.data ?? [], [dailyQuery.data]);
  const courseTotals = courseTotalsQuery.data ?? [];
  const courses = useMemo(() => coursesQuery.data ?? [], [coursesQuery.data]);
  const courseVideoIds = useMemo(
    () => courseVideoIdsQuery.data ?? [],
    [courseVideoIdsQuery.data],
  );
  const dueByCourse = useMemo(
    () => dueByCourseQuery.data ?? [],
    [dueByCourseQuery.data],
  );
  const progressRows = useMemo(
    () => progressRowsQuery.data ?? [],
    [progressRowsQuery.data],
  );
  const progressByVideo = useMemo(
    () => new Map(progressRows.map((row) => [row.video_id, row])),
    [progressRows],
  );

  const courseStatsQueries = [
    courseTotalsQuery,
    coursesQuery,
    courseVideoIdsQuery,
    dueByCourseQuery,
    progressRowsQuery,
  ];
  const courseStatsFailed = courseStatsQueries.some((query) => query.isError);
  const courseStatsError = courseStatsQueries.find((query) => query.isError)?.error;
  const courseStatsPending = courseStatsQueries.some((query) => query.isPending);

  // 好几节都因为同一个原因没读出来（多半是资料库出了问题）：只在最上面说一次，
  // 不把同一句话在每节里各写一遍、铺满一屏红条。只有一节出错时照旧写在那一节里。
  const sectionErrors = [
    continueQuery.error,
    dueCountQuery.error ?? nextDueAtQuery.error,
    dailyQuery.error,
    weakQuery.error,
    courseStatsError,
  ].filter((error) => error != null);
  const sharedError =
    sectionErrors.length > 1 &&
    new Set(sectionErrors.map((error) => humanizeError(error, i18n.language))).size === 1
      ? sectionErrors[0]
      : null;
  const retryFailed = () =>
    void queryClient.refetchQueries({ type: "active", predicate: (query) => query.state.status === "error" });

  // 每门课的完成度（已看完/总数）。「已看完」优先看库里的播放进度，没有那条记录
  // 才回落到本地记录——清缓存/换设备后完成度不会再凭空归零。
  // 一次性算完：以前是每次渲染都为每个视频读两次 localStorage。
  const completion = useMemo(() => {
    const stored = new Map(progressRows.map((row) => [row.video_id, row]));
    const tally = new Map<string, { watched: number; total: number }>();
    for (const [courseId, videoId] of courseVideoIds) {
      const entry = tally.get(courseId) ?? { watched: 0, total: 0 };
      entry.total += 1;
      if (isWatchedThrough(videoId, stored.get(videoId))) entry.watched += 1;
      tally.set(courseId, entry);
    }
    return tally;
  }, [courseVideoIds, progressRows]);
  const completionOf = (courseId: string) =>
    completion.get(courseId) ?? { watched: 0, total: 0 };
  const dueOf = useMemo(() => new Map(dueByCourse), [dueByCourse]);

  const streak = useMemo(
    () => computeStreak(new Set(daily.filter(isStudiedDay).map((d) => d.day)), today),
    [daily, today],
  );
  const week = useMemo(() => weeklyMs(daily, today), [daily, today]);
  const lastWeekDays = useMemo(() => recentStudiedDays(daily, today, 7), [daily, today]);
  const heatmap = useMemo(
    () => heatmapGrid(daily, today, heatmapWeeks),
    [daily, heatmapWeeks, today],
  );
  const heatMonths = useMemo(() => monthSegments(heatmap, t), [heatmap, t]);
  const heatDays = useMemo(
    () =>
      new Set(
        heatmap
          .flat()
          .filter((cell): cell is NonNullable<HeatCell> => cell !== null)
          .map((cell) => cell.day),
      ),
    [heatmap],
  );
  const activeHeatCell = useMemo(
    () =>
      heatmap.flat().find((cell) => cell?.day === activeHeatDay) ??
      heatmap.flat().find((cell) => cell?.day === today) ??
      null,
    [activeHeatDay, heatmap, today],
  );

  useEffect(() => {
    if (!heatDays.has(activeHeatDay)) setActiveHeatDay(today);
  }, [activeHeatDay, heatDays, today]);

  function navigateHeatDay(day: string, offsetDays: number) {
    const target = new Date(`${day}T00:00:00`);
    target.setDate(target.getDate() + offsetDays);
    const targetDay = localDay(target);
    if (!heatDays.has(targetDay)) return;
    setActiveHeatDay(targetDay);
    const focusTarget = () => {
      heatmapRef.current
        ?.querySelector<HTMLButtonElement>(`[data-heat-day="${targetDay}"]`)
        ?.focus();
    };
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(focusTarget);
    } else {
      focusTarget();
    }
  }

  // 每日学习目标：今日已学分钟 vs 目标分钟（本地存储，可编辑）。
  const [goalMin, setGoalMin] = useState(() => readDailyGoalMin());
  const todayWatched = dayMs(daily, today);
  const todayReviews = dayReviews(daily, today);
  // 番茄钟今天完成的段数（只记本机）；跨过零点后按新的一天算。
  const focusDone = useFocusTimer((state) => state.doneToday);
  const focusToday = focusDone.day === focusLocalDay() ? focusDone : { count: 0 };
  const goalMs = goalMin * 60_000;
  const goalPercent = goalMs > 0 ? Math.min(100, Math.round((todayWatched / goalMs) * 100)) : 0;
  const goalReached = goalMs > 0 && todayWatched >= goalMs;
  const weekGoalMs = goalMin * 7 * 60_000;
  const weekGoalPercent = weekGoalMs > 0 ? Math.round((week / weekGoalMs) * 100) : 0;
  function saveGoal(value: number) {
    const n = Math.round(value);
    if (Number.isFinite(n) && n > 0) {
      writeDailyGoalMin(n);
      setGoalMin(n);
    }
  }

  // 复习产出：观看时长只说明投入，这行说明「有没有学会」。
  const recentReviews = useMemo(() => reviewTotals(daily, today), [daily, today]);
  const shareLabels = useShareCardLabels();
  // 学习周报分享图：最近 7 天的时长、复习、连续天数与薄弱主题。
  const shareWeekly = useMutation({
    mutationFn: () => {
      const report = buildWeeklyReport(daily, today, streak, weak, i18n.language);
      const canvas = renderWeeklyCard(report, {
        ...shareLabels,
        title: t("shareCard.weeklyTitle"),
        totalTime: t("shareCard.totalTime"),
        studiedDays: t("shareCard.studiedDays"),
        reviews: t("shareCard.reviews"),
        accuracy: t("shareCard.accuracy"),
        streak: t("shareCard.streak", { days: "{{days}}" }),
        minutesChart: t("shareCard.minutesChart"),
        weakTopics: t("shareCard.weakTopics"),
        noWeakTopics: t("shareCard.noWeakTopics"),
      });
      return saveShareCard(canvas, { videoId: null, fileName: `${t("shareCard.weeklyFile")}-${today}` });
    },
  });
  const goodRate =
    recentReviews.reviews > 0
      ? Math.round((recentReviews.good / recentReviews.reviews) * 100)
      : 0;
  const reviewOutputLine =
    dailyQuery.isPending || dailyQuery.isError
      ? null
      : recentReviews.reviews > 0
        ? t("dashboard.recentReviews", { reviews: recentReviews.reviews, rate: goodRate })
        : t("dashboard.srsIntro");
  const nameOf = useMemo(() => {
    const map = new Map(courses.map((c) => [c.id, c.name]));
    return (id: string) => map.get(id) ?? t("dashboard.deletedCourse");
  }, [courses, t]);

  const rootRef = useRef<HTMLDivElement>(null);
  const compact = useContainerWidth(rootRef) === "compact";
  const writeDailyLabel = writeDaily.isPending ? t("dashboard.writeDailyBusy") : t("dashboard.writeDaily");

  function retryCourseStats() {
    void Promise.all([
      courseTotalsQuery.refetch(),
      coursesQuery.refetch(),
      courseVideoIdsQuery.refetch(),
      dueByCourseQuery.refetch(),
      progressRowsQuery.refetch(),
    ]);
  }

  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-1 flex-col ca-page text-[var(--text-normal)]">
      <ViewHeader
        title={t("dashboard.title")}
        level="root"
        className="ca-view-header--column"
        onBack={onClose}
        backLabel={t("dashboard.back")}
        actions={
          <>
          {obsidianWritable && !compact && (
            <Button
              size="sm"
              variant="ghost"
              disabled={writeDaily.isPending}
              onClick={() => writeDaily.mutate()}
              title={t("dashboard.writeDailyTitle")}
            >
              <NotebookPen className="h-3.5 w-3.5" />
              {writeDailyLabel}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={shareWeekly.isPending || dailyQuery.isPending}
            onClick={() => shareWeekly.mutate()}
            title={t("dashboard.shareWeeklyTitle")}
          >
            <Share2 className="h-3.5 w-3.5" />
            {shareWeekly.isPending ? t("dashboard.shareWeeklyBusy") : t("dashboard.shareWeekly")}
          </Button>
          {/* 手机上两个带字的按钮会把标题挤成两行。 */}
          {obsidianWritable && compact && (
            <MoreMenu
              label={t("slides.more")}
              className="ca-icon-btn ca-touch-44"
              items={[
                {
                  icon: NotebookPen,
                  label: writeDailyLabel,
                  title: t("dashboard.writeDailyTitle"),
                  disabled: writeDaily.isPending,
                  onSelect: () => writeDaily.mutate(),
                },
              ]}
            />
          )}
          </>
        }
      />
      {(writeDaily.isSuccess || writeDaily.isError) && (
        <p role="status" className="mx-7 mt-3 flex-none text-[length:var(--fs-sm)] text-[var(--text-muted)]">
          {writeDaily.isError
            ? t("dashboard.writeDailyFailed", { error: humanizeError(writeDaily.error) })
            : writeDaily.data!.written
              ? t("dashboard.writeDailyDone", { path: writeDaily.data!.path })
              : t("dashboard.writeDailyNothing")}
        </p>
      )}
      {shareWeekly.isError && (
        <ErrorNote
          className="mx-7 mt-3 flex-none"
          error={shareWeekly.error}
          onRetry={() => shareWeekly.mutate()}
        />
      )}

      <div className="ca-column-body min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-9">
          {sharedError && <ErrorNote error={sharedError} onRetry={retryFailed} />}

          {continueQuery.isError ? (
            sharedError == null && (
              <section aria-labelledby="dashboard-continue-title">
                <SectionHead id="dashboard-continue-title">{t("dashboard.continueLearning")}</SectionHead>
                <ErrorNote
                  error={continueQuery.error}
                  onRetry={() => void continueQuery.refetch()}
                />
              </section>
            )
          ) : continueRows.length > 0 ? (
            <section aria-labelledby="dashboard-continue-title">
              <SectionHead id="dashboard-continue-title">{t("dashboard.continueLearning")}</SectionHead>
              <ul className={FLAT_LIST}>
                {continueRows.map((row) => {
                  const { positionSec, ratio } = resolvePlaybackProgress(
                    row.video_id,
                    progressByVideo.get(row.video_id),
                  );
                  return (
                    <li key={row.course_id}>
                      <button
                        onClick={() => onResume(row.course_id, row.video_id, positionSec)}
                        className={FLAT_ROW}
                      >
                        <Play className="h-4 w-4 flex-none text-[var(--text-muted)]" />
                        <div className="min-w-0 flex-1">
                          <div title={displayTitle(row.video_title)} className="ca-name truncate">
                            {displayTitle(row.video_title)}
                          </div>
                          <div className="mt-0.5 truncate text-xs text-[var(--text-muted)]">
                            {row.course_name}
                            {ratio > 0 && t("dashboard.watchedPercent", { percent: Math.round(ratio * 100) })}
                          </div>
                          {ratio > 0 && (
                            <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-[var(--surface-card-active)]">
                              <div
                                className="ca-fill-ink h-full rounded-full"
                                style={{ width: `${Math.round(ratio * 100)}%` }}
                              />
                            </div>
                          )}
                        </div>
                        {/* 行尾动作是灰字，悬停整行时才加深；整行是点击区。 */}
                        <span className={ROW_ACTION}>
                          {ratio > 0 ? t("dashboard.continue") : t("dashboard.start")}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}

          {dueCountQuery.isPending ? (
            <Skeleton aria-label={t("common.loading")} className="h-14 w-full rounded-xl" />
          ) : dueCountQuery.isError ? (
            sharedError == null && (
              <ErrorNote
                error={dueCountQuery.error}
                onRetry={() => void dueCountQuery.refetch()}
              />
            )
          ) : dueCount > 0 ? (
            // 整页唯一的实色主按钮：今天该复习了。
            <button
              onClick={() => setReviewing(true)}
              className="group flex w-full items-center gap-4 border-b border-[var(--border-faint)] py-4 text-left first:border-t"
            >
              <span className="min-w-0 flex-1">
                <span className="block font-[family-name:var(--font-display)] text-[length:var(--fs-xl)] font-medium leading-7 text-[var(--text-strong)]">
                  {t("dashboard.reviewDue", { count: dueCount })}
                </span>
                {reviewOutputLine && (
                  <span className="mt-0.5 block text-xs text-[var(--text-muted)]">
                    {reviewOutputLine}
                  </span>
                )}
              </span>
              <span className="flex-none rounded-md bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--on-accent)] transition group-hover:bg-[var(--accent-press)] group-hover:text-[var(--on-accent-press)]">
                {t("dashboard.startReview")}
              </span>
            </button>
          ) : nextDueAtQuery.isPending ? (
            <Skeleton aria-label={t("common.loading")} className="h-14 w-full rounded-xl" />
          ) : nextDueAtQuery.isError ? (
            sharedError == null && (
              <ErrorNote
                error={nextDueAtQuery.error}
                onRetry={() => void nextDueAtQuery.refetch()}
              />
            )
          ) : (
            // 没有到期卡时不摆一个点不动的禁用按钮（读屏也读不到它）：改成说明下一批什么时候来。
            <div className="flex w-full items-center gap-3 border-b border-[var(--border-faint)] py-4 first:border-t">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-[var(--text-strong)]">
                  {t("dashboard.noDueToday")}
                </div>
                <div className="text-xs text-[var(--text-muted)]">
                  {nextDueAt != null
                    ? t("dashboard.nextDue", { time: formatCountdown(nextDueAt) })
                    : t("dashboard.noScheduledCards")}
                </div>
                {reviewOutputLine && recentReviews.reviews > 0 && (
                  <div className="mt-0.5 text-xs text-[var(--text-faint)]">{reviewOutputLine}</div>
                )}
              </div>
            </div>
          )}

          <ExamPlans
            courses={courses}
            progressRows={progressRows}
            today={today}
            onResume={onResume}
            errorShownAbove={sharedError != null}
          />

          {dailyQuery.isPending ? (
            <Skeleton aria-label={t("common.loading")} className="h-28 w-full rounded-xl" />
          ) : dailyQuery.isError ? (
            sharedError == null && (
              <section aria-label={t("dashboard.stats")}>
                <ErrorNote
                  error={dailyQuery.error}
                  onRetry={() => void dailyQuery.refetch()}
                />
              </section>
            )
          ) : (
            <div
              role="group"
              aria-label={t("dashboard.stats")}
              className="ca-dashboard-stats grid grid-cols-2 min-[400px]:grid-cols-3"
            >
            <section
              aria-label={t("dashboard.todayStudy")}
              className="ca-dashboard-stat-today col-span-2 min-w-0 py-1 min-[400px]:col-span-1 min-[400px]:pr-4"
            >
              <div className="flex min-h-7 items-center justify-between gap-1">
                <span className="text-xs text-[var(--text-muted)]">{t("dashboard.todayStudy")}</span>
                <DailyGoalDialog value={goalMin} onSave={saveGoal} />
              </div>
              <div className="ca-dashboard-stat-value mt-1">
                {formatDuration(todayWatched)}
              </div>
              {goalReached ? (
                <div className="mt-1 flex items-center gap-1 text-xs font-medium text-[var(--text-normal)]">
                  <Check className="h-3.5 w-3.5 flex-none" />
                  {t("dashboard.goalReached", { min: goalMin })}
                </div>
              ) : (
                <div className="mt-1 text-xs text-[var(--text-muted)]">{t("dashboard.goalTarget", { min: goalMin })}</div>
              )}
              <div
                aria-hidden="true"
                className="mt-1.5 h-1 overflow-hidden rounded-full bg-[var(--surface-card-active)]"
              >
                <div
                  className="ca-fill-ink h-full rounded-full"
                  style={{ width: `${goalPercent}%` }}
                />
              </div>
            </section>

            <section
              aria-label={t("dashboard.weekStudy")}
              className="ca-dashboard-stat-week min-w-0 border-l border-[var(--border-faint)] px-4 py-1 max-[399px]:mt-3 max-[399px]:border-l-0 max-[399px]:border-t max-[399px]:px-0 max-[399px]:pt-3"
            >
              <div className="min-h-7 text-xs leading-7 text-[var(--text-muted)]">{t("dashboard.weekStudy")}</div>
              <div className="ca-dashboard-stat-value mt-1">
                {formatDuration(week)}
              </div>
              <div className="mt-1 text-xs text-[var(--text-muted)]">
                {t("dashboard.weekGoal", { duration: formatDuration(weekGoalMs), percent: weekGoalPercent })}
              </div>
              {/* 三块底下都有一条同高的指示：今日、本周是目标进度，连续学习是最近 7 天学没学。 */}
              <div
                aria-hidden="true"
                className="mt-1.5 h-1 overflow-hidden rounded-full bg-[var(--surface-card-active)]"
              >
                <div
                  className="ca-fill-ink h-full rounded-full"
                  style={{ width: `${Math.min(100, weekGoalPercent)}%` }}
                />
              </div>
            </section>

            <section
              aria-label={t("dashboard.streak")}
              className="ca-dashboard-stat-streak min-w-0 border-l border-[var(--border-faint)] py-1 pl-4 max-[399px]:mt-3 max-[399px]:border-t max-[399px]:pt-3"
            >
              <div className="min-h-7 text-xs leading-7 text-[var(--text-muted)]">{t("dashboard.streak")}</div>
              <div className="ca-dashboard-stat-value mt-1 flex items-center gap-1.5">
                {t("dashboard.streakDays", { count: streak })}
              </div>
              <div className="mt-1 text-xs text-[var(--text-muted)]">
                {todayWatched > 0 || todayReviews > 0 || focusToday.count > 0
                  ? t("dashboard.studiedToday")
                  : t("dashboard.notStudiedToday")}
                {focusToday.count > 0 && (
                  <span className="text-[var(--text-faint)]">
                    {" · "}
                    {t("dashboard.focusSessions", { count: focusToday.count })}
                  </span>
                )}
              </div>
              <div
                role="img"
                aria-label={t("dashboard.lastWeekDays", {
                  count: lastWeekDays.filter(Boolean).length,
                })}
                className="mt-1.5 flex h-1 gap-1"
              >
                {lastWeekDays.map((studied, index) => (
                  <span
                    key={index}
                    className={`h-full flex-1 rounded-full ${
                      studied ? "ca-fill-ink" : "bg-[var(--surface-card-active)]"
                    }`}
                  />
                ))}
              </div>
            </section>
            </div>
          )}

          {masteryQuery.data && masteryQuery.data[1] > 0 && (
            <section
              aria-label={t("dashboard.masteredTitle")}
              className="flex items-center gap-2 border-y border-[var(--border-faint)] py-3 text-sm text-[var(--text-normal)]"
            >
              <BadgeCheck className="h-4 w-4 flex-none text-[var(--status-ok)]" aria-hidden="true" />
              <span>
                {t("dashboard.masteredSummary", {
                  mastered: masteryQuery.data[0],
                  total: masteryQuery.data[1],
                })}
              </span>
            </section>
          )}

          <MistakeDeck onReview={() => setReviewingMistakes(true)} className="ca-mistakes--section" />

          {weakQuery.isError ? (
            sharedError == null && (
              <section aria-labelledby="dashboard-weak-title">
                <SectionHead id="dashboard-weak-title">{t("dashboard.weakTopics")}</SectionHead>
                <ErrorNote
                  error={weakQuery.error}
                  onRetry={() => void weakQuery.refetch()}
                />
              </section>
            )
          ) : weak.length > 0 ? (
            <section aria-labelledby="dashboard-weak-title">
              <SectionHead id="dashboard-weak-title">{t("dashboard.weakTopics")}</SectionHead>
              <ul className={FLAT_LIST}>
                {weak.map((w) => (
                  <li key={`${w.course_id}-${w.concept_id}`}>
                    <button
                      onClick={() =>
                        setWeakReview({
                          courseId: w.course_id,
                          conceptId: w.concept_id,
                          name: w.name,
                        })
                      }
                      className={FLAT_ROW}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="ca-name truncate" title={w.name}>
                          {w.name}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-[var(--text-muted)]">
                          {t("dashboard.weakDetail", {
                            course: w.course_name,
                            rate: Math.round(w.again_rate * 100),
                            fails: w.fails,
                            reviews: w.reviews,
                          })}
                        </div>
                      </div>
                      <span className={ROW_ACTION}>
                        {t("dashboard.reviewButton")}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <QuizCalibration />

          {!dailyQuery.isPending && !dailyQuery.isError && (
            // 热力图是数据图形，色阶本身就是信息：审计的「强调色用量」检查放行。
            <section aria-label={t("dashboard.heatmap")} data-allow-accent="">
            <SectionHead
              more={
              <span className="flex items-center gap-1 ca-t-2xs text-[var(--text-faint)]">
                <span>{t("dashboard.less")}</span>
                {HEAT_LEVEL_BG.map((bg, i) => (
                  <span key={i} className={`h-3 w-3 rounded-[2px] ${bg}`} />
                ))}
                <span>{t("dashboard.more")}</span>
              </span>
              }
            >
              {t("dashboard.heatmap")}
            </SectionHead>
            <div ref={setHeatmapBox} className="overflow-x-auto pb-1">
              <div className="grid min-w-max grid-cols-[auto] grid-rows-[1rem_auto] gap-y-1">
                <div aria-hidden="true" className="flex h-4 gap-1">
                  {heatMonths.map((segment, index) => (
                    <span
                      key={index}
                      className="relative h-4 flex-none"
                      // 段宽 = 列宽 w-3 × 列数 + 列间 gap-1
                      style={{
                        width: `calc(${segment.span} * 0.75rem + ${segment.span - 1} * 0.25rem)`,
                      }}
                    >
                      <span
                        // 首尾两段常只有一两列宽：居中标签会伸出容器被裁掉（热力图滚到最右后
                        // 第一段只剩半截「12月」），改为首段贴左、末段贴右，与边界对齐。
                        className={`absolute top-0 whitespace-nowrap ca-t-2xs leading-4 text-[var(--text-faint)] ${
                          index === 0
                            ? "left-0"
                            : index === heatMonths.length - 1
                              ? "right-0"
                              : "left-1/2 -translate-x-1/2"
                        }`}
                      >
                        {segment.label}
                      </span>
                    </span>
                  ))}
                </div>

                <div
                  ref={heatmapRef}
                  role="group"
                  onClickCapture={(event) => selectNearestHeatDay(event, setActiveHeatDay)}
                  aria-label={t("dashboard.heatmapAria", { weeks: heatmapWeeks })}
                  className="ca-heat-grid flex gap-1"
                >
                  {heatmap.map((column, columnIndex) => {
                    const startsMonth =
                      columnIndex > 0 && column.some((cell) => cell?.day.endsWith("-01"));
                    return (
                      <div key={columnIndex} className="ca-heat-col relative flex flex-col gap-1">
                        {startsMonth && (
                          <span
                            aria-hidden="true"
                            data-month-divider
                            className="pointer-events-none absolute inset-y-0 -left-0.5 border-l border-dashed border-[var(--border-strong)] opacity-60"
                          />
                        )}
                        {column.map((cell, rowIndex) => (
                          <HeatSquare
                            key={cell?.day ?? `future-${rowIndex}`}
                            cell={cell}
                            today={today}
                            goalMs={goalMs}
                            active={cell?.day === activeHeatDay}
                            onSelect={setActiveHeatDay}
                            onNavigate={navigateHeatDay}
                            t={t}
                          />
                        ))}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
            <div
              role="status"
              aria-live="polite"
              className="mt-2 min-h-4 text-xs text-[var(--text-muted)]"
            >
              {activeHeatCell
                ? heatCellLabel(activeHeatCell, goalMs > 0 && activeHeatCell.ms >= goalMs, t)
                : t("dashboard.noRecords")}
            </div>
            </section>
          )}

          {!(courseStatsFailed && sharedError) && (
            <div>
              <SectionHead>{t("dashboard.courses")}</SectionHead>
              {courseStatsFailed ? (
                <ErrorNote error={courseStatsError} onRetry={retryCourseStats} />
              ) : courseStatsPending ? (
                <Skeleton aria-label={t("common.loading")} className="h-16 w-full rounded-xl" />
              ) : courseTotals.length === 0 ? (
                <p className="border-b border-[var(--border-faint)] py-6 text-center text-sm text-[var(--text-muted)]">
                  {t("dashboard.noStudyRecords")}
                </p>
              ) : (
                <ul className={FLAT_LIST}>
                  {courseTotals.map((c) => {
                    const { watched, total } = completionOf(c.course_id);
                    const due = dueOf.get(c.course_id) ?? 0;
                    return (
                      <li key={c.course_id}>
                        <button
                          onClick={() => onOpenCourse(c.course_id)}
                          className={FLAT_ROW}
                        >
                          {total > 0 ? (
                            <ProgressRing value={watched / total}>
                              <span aria-hidden="true" className="ca-t-2xs font-semibold tabular-nums text-[var(--text-strong)]">
                                {watched}/{total}
                              </span>
                              <span className="sr-only">{t("dashboard.courseCompletion", { watched, total })}</span>
                            </ProgressRing>
                          ) : (
                            // 还数不出讲数的课也留出圆环的位置，课程名和上下几行对齐。
                            <span aria-hidden="true" className="h-10 w-10 flex-none" />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="ca-name truncate" title={nameOf(c.course_id)}>
                              {nameOf(c.course_id)}
                            </div>
                            <div className="mt-0.5 text-xs text-[var(--text-muted)]">
                              {t("dashboard.courseWatched", {
                                duration: formatDuration(c.watched_ms),
                                when: relativeDay(c.last_ts, today),
                              })}
                            </div>
                          </div>
                          {due > 0 && (
                            <span className={ROW_ACTION}>
                              {t("dashboard.courseDue", { count: due })}
                            </span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
      </div>

      {reviewing && (
        <ReviewSession
          onClose={() => setReviewing(false)}
          onJump={(card) => {
            if (card.video_id) useReviewReturn.getState().remember({ kind: "due" }, card.video_id);
            setReviewing(false);
            onJump(card);
          }}
        />
      )}

      {reviewingMistakes && (
        <ReviewSession
          mistakes={{ courseId: null }}
          onClose={() => setReviewingMistakes(false)}
          onJump={(card) => {
            if (card.video_id) useReviewReturn.getState().remember({ kind: "mistakes" }, card.video_id);
            setReviewingMistakes(false);
            onJump(card);
          }}
        />
      )}

      {weakReview && (
        <ReviewSession
          concept={weakReview}
          onClose={closeWeakReview}
          onJump={(card) => {
            if (card.video_id) {
              useReviewReturn.getState().remember({ kind: "concept", ...weakReview }, card.video_id);
            }
            closeWeakReview();
            onJump(card);
          }}
        />
      )}
    </div>
  );
}
