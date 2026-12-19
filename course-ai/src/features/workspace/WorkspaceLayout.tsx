import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  isSideBySide,
  PLAYER_MIN_WIDTH,
  STACKED_PANEL_MIN_HEIGHT,
  STAGE_MIN_HEIGHT,
  STUDY_PANEL_MIN,
  STUDY_RESIZER_WIDTH,
} from "./workbenchLayout";
import { useStudyLayout } from "@/stores/studyLayout";
import { BookOpenText, ChevronLeft, ChevronRight, Minimize2 } from "lucide-react";
import { readVideoResumeState, writeVideoResumeState } from "@/lib/resumeState";

const PANEL_WIDTH_STORAGE_KEY = "course-ai-study-panel-width";
const STAGE_HEIGHT_STORAGE_KEY = "course-ai-stage-height";
const STUDY_PANEL_MAX = 720;
// 学习面板最小宽度：保证核心资料页签和正文都可正常阅读。
const STUDY_PANEL_DEFAULT = 480;
/** 分隔线拖到比最小宽度再窄这么多时松手，就收起面板（VS Code 式拖到底收起）。 */
const COLLAPSE_SNAP = 96;

function clampWidth(width: number, max = STUDY_PANEL_MAX) {
  return Math.min(max, Math.max(STUDY_PANEL_MIN, width));
}

function readGlobalPanelWidth() {
  if (typeof window === "undefined") return STUDY_PANEL_DEFAULT;
  // 没存过要走默认：Number(null) 是 0（有限数），不先判空会被夹成下限。
  const raw = window.localStorage.getItem(PANEL_WIDTH_STORAGE_KEY);
  if (!raw) return STUDY_PANEL_DEFAULT;
  const saved = Number(raw);
  return Number.isFinite(saved) ? clampWidth(saved) : STUDY_PANEL_DEFAULT;
}

function readGlobalStageHeight(): number | null {
  if (typeof window === "undefined") return null;
  const raw = window.localStorage.getItem(STAGE_HEIGHT_STORAGE_KEY);
  if (!raw) return null;
  const saved = Number(raw);
  return Number.isFinite(saved) ? Math.max(STAGE_MIN_HEIGHT, saved) : null;
}

/** 面板宽度、收起状态、叠放时的视频高度按视频记忆；该视频没存过时沿用全局最近一次的值。 */
function readVideoLayout(videoId: string) {
  const saved = readVideoResumeState(videoId);
  return {
    width: saved.studyPanelWidth != null ? clampWidth(saved.studyPanelWidth) : readGlobalPanelWidth(),
    collapsed: saved.studyPanelCollapsed ?? false,
    stageHeight:
      saved.stageHeight != null ? Math.max(STAGE_MIN_HEIGHT, saved.stageHeight) : readGlobalStageHeight(),
  };
}

/** 给定容器宽度下面板能拿到的上限：至少给播放器留 PLAYER_MIN_WIDTH。 */
function maxPanelWidthFor(containerWidth: number) {
  return containerWidth > 0
    ? clampWidth(containerWidth - PLAYER_MIN_WIDTH - STUDY_RESIZER_WIDTH)
    : STUDY_PANEL_MAX;
}

/**
 * 学习工作台的布局：播放器列和学习面板，中间可拖分隔条。
 *
 * 宽屏（左右能同时放下面板下限与播放器下限）且面板没放到下面时左右分栏（面板在右或在左，
 * 见设置 → 外观），可拖宽、可整列收起；否则上下叠放，分隔条拖的是视频画面的高度。
 * 宽度、高度、收起状态由本组件持有并持久化，外层只给内容和可用宽度。
 */
export function WorkspaceLayout({
  videoId,
  shellWide,
  availableWidth,
  player,
  panel,
}: {
  videoId: string;
  /** 外壳是否处于桌面式左右布局（触控竖屏等情况一律叠放）。 */
  shellWide: boolean;
  /** 工作台实际可用宽度（已扣除 rail / 侧栏）。 */
  availableWidth: number;
  player: ReactNode;
  panel: ReactNode;
}) {
  const { t } = useTranslation();
  const [layoutVideoId, setLayoutVideoId] = useState(videoId);
  const [panelWidth, setPanelWidth] = useState(() => readVideoLayout(videoId).width);
  // 面板整体收起：专注看片时把右栏整个藏掉（不是拖到下限）。
  const [collapsedPref, setCollapsedPref] = useState(() => readVideoLayout(videoId).collapsed);
  // 叠放时视频画面的高度上限；null 是默认（16:9 铺满宽度，面板放在下面时另有默认帽）。
  const [stageHeight, setStageHeight] = useState(() => readVideoLayout(videoId).stageHeight);
  const side = useStudyLayout((s) => s.side);
  const panelLeft = side === "left";
  const [isResizing, setIsResizing] = useState(false);
  const [isResizingStage, setIsResizingStage] = useState(false);
  // 拖动期间的实时宽度（用 ref，不触发重渲染；松手才提交到 state）。
  const liveWidthRef = useRef(panelWidth);
  // 拖拽 resize 的监听清理：中途卸载（快速切换视频/返回）时也要摘掉 window 上的监听，
  // 否则残留的 pointermove/pointerup 会引用已解绑的 DOM 节点。
  const resizeAbortRef = useRef<AbortController | null>(null);

  // 换视频：播放器不能重挂（不用 key），渲染期按新视频的记忆重置布局。
  if (layoutVideoId !== videoId) {
    const next = readVideoLayout(videoId);
    setLayoutVideoId(videoId);
    setPanelWidth(next.width);
    setCollapsedPref(next.collapsed);
    setStageHeight(next.stageHeight);
  }

  useEffect(() => () => resizeAbortRef.current?.abort(), []);

  // 专注阅读：播放器让位、学习面板占满工作台，正文居中（参考 Apple 图书的阅读视图）。
  // 播放器只是隐藏，不卸载——正在播放的课可以继续听。不存储，是一次性的阅读状态。
  const [readingFocusPref, setReadingFocus] = useState(false);
  const sideBySide = isSideBySide(shellWide, availableWidth, side);
  const readingFocus = sideBySide && readingFocusPref;
  useEffect(() => {
    if (!readingFocus) return;
    function onKeyDown(event: KeyboardEvent) {
      // 菜单、对话框等先处理过的 Esc 不再拿来退出。
      if (event.key === "Escape" && !event.defaultPrevented) setReadingFocus(false);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [readingFocus]);

  const maxWidthForLayout = maxPanelWidthFor(availableWidth);
  const isWide = sideBySide;
  const widthForLayout = isResizing
    ? liveWidthRef.current
    : Math.min(panelWidth, maxWidthForLayout);
  // 收起只在分栏时有意义：叠放布局下面板总是展示。
  // 专注阅读时面板必然展开（就是要读它）。
  const collapsed = isWide && collapsedPref && !readingFocus;

  function persistWidth(width: number) {
    window.localStorage.setItem(PANEL_WIDTH_STORAGE_KEY, String(width));
    writeVideoResumeState(videoId, { studyPanelWidth: width });
  }

  function beginResize(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault();
    // 拖动期间直接改 .ca-wb 上的样式（不触发 React 重渲染、不写 storage），
    // 松手时才提交一次 state + 持久化，避免每次 pointermove 重渲染整个工作台。
    const wb = event.currentTarget.parentElement as HTMLElement | null;
    const startX = event.clientX;
    const startWidth = widthForLayout;
    liveWidthRef.current = startWidth;
    // 冻结右侧面板内容宽度：拖动期间内容不随列宽连续 reflow（长文稿尤其卡），
    // 松手后（去掉 is-resizing-panel 类）再一次性回流到最终宽度。
    wb?.style.setProperty("--panel-frozen-width", `${startWidth}px`);
    setIsResizing(true);
    const maxPanel = maxPanelWidthFor(wb?.clientWidth ?? 0);
    // rAF 合帧：一帧内多次 pointermove 只写一次（即只触发一次网格重排）。
    let raf = 0;
    let pendingX = startX;
    let collapseOnRelease = false;
    const apply = () => {
      raf = 0;
      // 面板在右：往左拖变宽；面板在左：往右拖变宽。
      const raw = panelLeft ? startWidth + (pendingX - startX) : startWidth - (pendingX - startX);
      const next = clampWidth(raw, maxPanel);
      liveWidthRef.current = next;
      // 拖过收起阈值：面板变淡提示「松手就收起」，往回拖即恢复。
      collapseOnRelease = raw < STUDY_PANEL_MIN - COLLAPSE_SNAP;
      if (collapseOnRelease) wb?.setAttribute("data-collapse-pending", "");
      else wb?.removeAttribute("data-collapse-pending");
      // 内联写 grid-template-columns（须与 globals.css 的 .ca-wb 列定义一致），
      // 而不是每帧改 --study-panel-width：自定义属性向整棵工作台子树继承，每帧一写
      // 会让全量文稿 DOM（数千节点）做样式重算——文稿打开时拖动卡顿的来源；
      // contain 只隔离布局/绘制，挡不住继承失效。内联属性只失效 .ca-wb 自身样式。
      wb?.style.setProperty(
        "grid-template-columns",
        panelLeft ? `${next}px 1px minmax(0, 1fr)` : `minmax(0, 1fr) 1px ${next}px`,
      );
    };
    const onMove = (move: PointerEvent) => {
      pendingX = move.clientX;
      if (!raf) raf = requestAnimationFrame(apply);
    };
    const onUp = () => {
      if (raf) cancelAnimationFrame(raf);
      setIsResizing(false);
      wb?.removeAttribute("data-collapse-pending");
      if (collapseOnRelease) {
        // 收起时保留拖动前的宽度：再展开回到原来的样子。
        liveWidthRef.current = startWidth;
        wb?.style.removeProperty("grid-template-columns");
        setCollapsed(true);
        resizeAbortRef.current?.abort();
        resizeAbortRef.current = null;
        return;
      }
      const finalWidth = liveWidthRef.current;
      setPanelWidth(finalWidth);
      // 先把最终宽度写回稳态变量、再撤掉拖动期的内联覆盖：与 React 提交先后无关，
      // 计算宽度始终等于 finalWidth，不会闪动。
      wb?.style.setProperty("--study-panel-width", `${finalWidth}px`);
      wb?.style.removeProperty("grid-template-columns");
      persistWidth(finalWidth);
      // abort() 一并摘掉下面用同一 signal 注册的 pointermove/pointerup。
      resizeAbortRef.current?.abort();
      resizeAbortRef.current = null;
    };
    // 用 AbortController 统一管理监听：onUp 里 abort，组件卸载时的 effect 也 abort，
    // 两条路径都能确保监听不残留。
    resizeAbortRef.current?.abort();
    const controller = new AbortController();
    resizeAbortRef.current = controller;
    window.addEventListener("pointermove", onMove, { signal: controller.signal });
    window.addEventListener("pointerup", onUp, { signal: controller.signal });
    // 触屏上拖到一半被系统手势（下拉通知栏、返回手势）打断时只有 pointercancel、没有 pointerup：
    // 不收尾的话分隔条会一直跟着之后的手指走。按松手收尾，但不算「拖过阈值要收起」。
    window.addEventListener(
      "pointercancel",
      () => {
        collapseOnRelease = false;
        onUp();
      },
      { signal: controller.signal },
    );
  }

  function commitWidth(nextWidth: number, container: HTMLElement | null) {
    const next = clampWidth(nextWidth, maxPanelWidthFor(container?.clientWidth ?? 0));
    liveWidthRef.current = next;
    setPanelWidth(next);
    container?.style.setProperty("--study-panel-width", `${next}px`);
    persistWidth(next);
  }

  function resizeFromKeyboard(event: ReactKeyboardEvent<HTMLDivElement>) {
    const container = event.currentTarget.parentElement as HTMLElement | null;
    const step = event.shiftKey ? 72 : 24;
    let next: number | null = null;

    const grow = panelLeft ? "ArrowRight" : "ArrowLeft";
    const shrink = panelLeft ? "ArrowLeft" : "ArrowRight";
    if (event.key === grow) next = liveWidthRef.current + step;
    else if (event.key === shrink) next = liveWidthRef.current - step;
    else if (event.key === "Home") next = STUDY_PANEL_MIN;
    else if (event.key === "End") next = maxPanelWidthFor(container?.clientWidth ?? 0);
    else if (event.key === "Enter") next = STUDY_PANEL_DEFAULT;

    if (next == null) return;
    event.preventDefault();
    commitWidth(next, container);
  }

  function persistStageHeight(height: number | null) {
    try {
      if (height == null) window.localStorage.removeItem(STAGE_HEIGHT_STORAGE_KEY);
      else window.localStorage.setItem(STAGE_HEIGHT_STORAGE_KEY, String(height));
    } catch {
      // 存不下就只在这次会话里生效。
    }
    writeVideoResumeState(videoId, { stageHeight: height });
  }

  /** 叠放时视频画面能拖到的范围：最高是 16:9 铺满宽度，且给面板留下 STACKED_PANEL_MIN_HEIGHT。 */
  function stageBounds(wb: HTMLElement | null) {
    const stage = wb?.querySelector<HTMLElement>(".ca-player-col .ca-stage") ?? null;
    const playerCol = wb?.querySelector<HTMLElement>(".ca-player-col") ?? null;
    const current = stage?.getBoundingClientRect().height ?? 0;
    const natural = (stage?.clientWidth ?? 0) * (9 / 16);
    // 播放器列里画面以外的部分（标题行、下载条等）也占高度。
    const chrome = Math.max(0, (playerCol?.getBoundingClientRect().height ?? 0) - current);
    const room = (wb?.clientHeight ?? 0) - chrome - STACKED_PANEL_MIN_HEIGHT;
    const max = Math.max(STAGE_MIN_HEIGHT, Math.min(natural || Infinity, room > 0 ? room : Infinity));
    return { stage, current, max: Number.isFinite(max) ? max : Math.max(STAGE_MIN_HEIGHT, current) };
  }

  function commitStageHeight(height: number | null, wb: HTMLElement | null) {
    const next = height == null ? null : Math.round(height);
    setStageHeight(next);
    // 先写稳态变量再交给 React：和拖宽一样，提交先后无关、不闪。
    if (next == null) wb?.style.removeProperty("--stage-max-h");
    else wb?.style.setProperty("--stage-max-h", `${next}px`);
    persistStageHeight(next);
  }

  function beginStageResize(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault();
    const wb = event.currentTarget.parentElement as HTMLElement | null;
    const { stage, current, max } = stageBounds(wb);
    if (!stage) return;
    const startY = event.clientY;
    const startHeight = current;
    let live = startHeight;
    let raf = 0;
    let pendingY = startY;
    setIsResizingStage(true);
    // 拖动期间只改画面这一个元素的内联上限：不写继承型变量，不让整棵工作台重算样式。
    const apply = () => {
      raf = 0;
      live = Math.min(max, Math.max(STAGE_MIN_HEIGHT, startHeight + (pendingY - startY)));
      stage.style.maxHeight = `${live}px`;
    };
    const onMove = (move: PointerEvent) => {
      pendingY = move.clientY;
      if (!raf) raf = requestAnimationFrame(apply);
    };
    const onUp = () => {
      if (raf) cancelAnimationFrame(raf);
      setIsResizingStage(false);
      commitStageHeight(live, wb);
      stage.style.removeProperty("max-height");
      resizeAbortRef.current?.abort();
      resizeAbortRef.current = null;
    };
    resizeAbortRef.current?.abort();
    const controller = new AbortController();
    resizeAbortRef.current = controller;
    window.addEventListener("pointermove", onMove, { signal: controller.signal });
    window.addEventListener("pointerup", onUp, { signal: controller.signal });
    // 叠放布局多在手机、平板上：拖画面高度被系统手势打断时同样按松手收尾。
    window.addEventListener("pointercancel", onUp, { signal: controller.signal });
  }

  function resizeStageFromKeyboard(event: ReactKeyboardEvent<HTMLDivElement>) {
    const wb = event.currentTarget.parentElement as HTMLElement | null;
    const { current, max } = stageBounds(wb);
    const step = event.shiftKey ? 72 : 24;
    let next: number | null | undefined;
    if (event.key === "ArrowUp") next = current - step;
    else if (event.key === "ArrowDown") next = current + step;
    else if (event.key === "Home") next = STAGE_MIN_HEIGHT;
    else if (event.key === "End") next = max;
    else if (event.key === "Enter") next = null;
    if (next === undefined) return;
    event.preventDefault();
    commitStageHeight(next == null ? null : Math.min(max, Math.max(STAGE_MIN_HEIGHT, next)), wb);
  }

  // 面板收起/展开：收起时右栏整体隐藏（不占宽度），展开恢复上次宽度。
  function setCollapsed(next: boolean) {
    setCollapsedPref(next);
    writeVideoResumeState(videoId, { studyPanelCollapsed: next });
  }

  return (
    <div
      aria-label={t("home.workbenchLayout")}
      data-layout={isWide ? "wide" : "stacked"}
      data-panel-side={isWide ? (panelLeft ? "left" : undefined) : side === "bottom" ? "bottom" : undefined}
      data-stage-capped={!isWide && stageHeight != null ? "" : undefined}
      data-panel-collapsed={collapsed ? "" : undefined}
      data-reading-focus={readingFocus ? "" : undefined}
      className={`ca-wb ${isResizing ? "is-resizing-panel" : ""}`}
      style={
        isWide
          ? ({ "--study-panel-width": `${collapsed ? 0 : widthForLayout}px` } as CSSProperties)
          : stageHeight != null
            ? ({ "--stage-max-h": `${stageHeight}px` } as CSSProperties)
            : undefined
      }
    >
      {player}
      {!isWide && (
        <div
          role="separator"
          aria-label={t("home.resizeStage")}
          aria-orientation="horizontal"
          tabIndex={0}
          title={t("home.resizeStageHint")}
          className={`ca-resizer ca-resizer-row ${isResizingStage ? "is-resizing" : ""}`}
          onPointerDown={beginStageResize}
          // 双击：视频回到默认高度。
          onDoubleClick={(event) => commitStageHeight(null, event.currentTarget.parentElement)}
          onKeyDown={resizeStageFromKeyboard}
        />
      )}
      {isWide && !collapsed && (
        <div
          role="separator"
          aria-label={t("home.resizeStudy")}
          aria-orientation="vertical"
          aria-valuemin={STUDY_PANEL_MIN}
          aria-valuemax={Math.round(maxWidthForLayout)}
          aria-valuenow={Math.round(widthForLayout)}
          aria-valuetext={t("home.pixelValue", { width: Math.round(widthForLayout) })}
          tabIndex={0}
          title={t("home.resizeHint")}
          className={`ca-resizer ${isResizing ? "is-resizing" : ""}`}
          onPointerDown={beginResize}
          // 双击分隔条：把面板宽度复位到默认值，省去手动拖回。
          onDoubleClick={(event) =>
            commitWidth(STUDY_PANEL_DEFAULT, event.currentTarget.parentElement)
          }
          onKeyDown={resizeFromKeyboard}
        />
      )}
      {!collapsed && (
        <aside aria-label={t("home.studyPanel")} className="ca-panel-col">
          {panel}
        </aside>
      )}
      {isWide && (
        // 工作台工具：钉在标题行右端；专注阅读时移到面板右上角，只留「退出」。
        <div className="ca-wb-tools">
          {readingFocus ? (
            <button
              type="button"
              onClick={() => setReadingFocus(false)}
              aria-label={t("home.exitReadingFocus")}
              title={t("home.exitReadingFocus")}
              className="ca-wb-tool ca-touch-44"
            >
              <Minimize2 aria-hidden="true" className="h-[18px] w-[18px]" />
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => setReadingFocus(true)}
                data-tour="reading-focus"
                aria-label={t("home.readingFocus")}
                title={t("home.readingFocus")}
                className="ca-wb-tool ca-touch-44"
              >
                <BookOpenText aria-hidden="true" className="h-[18px] w-[18px]" />
              </button>
              <button
                type="button"
                onClick={() => setCollapsed(!collapsed)}
                aria-label={collapsed ? t("home.expandStudyPanel") : t("home.collapseStudyPanel")}
                aria-pressed={!collapsed}
                title={collapsed ? t("home.expandStudyPanel") : t("home.collapseStudyPanel")}
                className="ca-wb-tool ca-touch-44"
              >
                {/* 学习面板在右边：收起是往右推（>），展开是拉回来（<）。与左侧栏同一套箭头。
                    面板放在左边时反过来。 */}
                {collapsed !== panelLeft ? (
                  <ChevronLeft aria-hidden="true" className="h-[18px] w-[18px]" />
                ) : (
                  <ChevronRight aria-hidden="true" className="h-[18px] w-[18px]" />
                )}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
