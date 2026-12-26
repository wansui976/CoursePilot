import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { queries } from "@/lib/queries";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { notesCoordinator } from "@/lib/notesCoordinator";
import { formatMs } from "@/lib/time";
import { usePlayer } from "@/stores/player";
import type { SkipRange } from "@/lib/silenceSkip";
import type { HighlightSegment } from "@/lib/types";
import type { DanmakuEntry } from "@/lib/types";
import { danmakuHeat, heatAreaPath, heatPeaks } from "@/lib/danmakuHeat";
import { ipc } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { noteStampTimes, rulerStepMinutes } from "@/lib/noteStamps";
import { useLookPrefs } from "@/stores/lookPrefs";
import type { AbLoop } from "@/lib/abLoop";

const ARROW_SEEK_STEP_MS = 5_000;
const MIN_PAGE_SEEK_STEP_MS = 10_000;
const MAX_PAGE_SEEK_STEP_MS = 60_000;
const NO_DANMAKU: DanmakuEntry[] = [];
const NO_MARKS: number[] = [];
/** 指针离手写记号这么近（像素）就说一声这里写过字。 */
const INK_HOVER_PX = 5;

/**
 * 播放进度条（YouTube / B 站式）：浮在画面底部、控制按钮行之上。
 * 在原生 range（键盘/读屏/拖动免费）之上叠加：章节处断开成一段段（悬停显示章节名）、
 * 悬停时轨道加粗并露出拖动圆点、从头到指针处浅色预览、指针处始终显示时间；
 * 跳停顿段灰显（这部分播放时会直接跃过）。
 * 传入弹幕时在轨道上方画弹幕热度曲线，高峰处打点、可点击跳转，悬停显示该处弹幕数。
 *
 * 「直尺」样式（默认，设置 → 外观可换回素色）：轨道上沿一排刻度——章节处长刻度、分钟短刻度
 * （每 5 道稍长）；笔记里记过时间、课件上写过字的地方在轨道下沿划一道铅笔记号；用户的摘录在轨道上涂荧光黄。
 */
const NO_HIGHLIGHTS: HighlightSegment[] = [];

export function ProgressBar({
  videoId,
  skipRanges,
  highlightSegments = NO_HIGHLIGHTS,
  danmaku = NO_DANMAKU,
  loop = null,
  onSeek,
}: {
  videoId: string;
  skipRanges: SkipRange[];
  /** 精华版开着时传入：水分段画斜纹，悬停说明为什么可以快放 / 跳过。 */
  highlightSegments?: HighlightSegment[];
  /** 弹幕开着时传入；不足以成曲线（太少）时不画。 */
  danmaku?: DanmakuEntry[];
  /** 区间复读：起点 / 终点画两道竖线，中间一层浅色。 */
  loop?: AbLoop | null;
  onSeek: (ms: number) => void;
}) {
  const { t } = useTranslation();
  // 只让进度条订阅进度（每秒约 4 次重渲染），不波及整个播放器。
  const currentMs = usePlayer((s) => s.currentMs);
  const durationMs = usePlayer((s) => s.durationMs);
  const [hover, setHover] = useState<{ pct: number; width: number } | null>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  // 章节数据与章节面板共用同一查询键，缓存命中即零成本。
  const { data: chapters = [] } = useQuery(queries.chapters(videoId));
  const safeDuration = Math.max(0, durationMs);
  const safeCurrentMs = Math.min(safeDuration, Math.max(0, currentMs));
  const progressPercent =
    safeDuration > 0 ? (safeCurrentMs / safeDuration) * 100 : 0;
  const pct = (ms: number) =>
    safeDuration > 0 ? Math.min(100, Math.max(0, (ms / safeDuration) * 100)) : 0;
  const heat = useMemo(() => danmakuHeat(danmaku, safeDuration), [danmaku, safeDuration]);
  const heatPath = useMemo(() => (heat ? heatAreaPath(heat.levels) : ""), [heat]);
  const peaks = useMemo(() => (heat ? heatPeaks(heat) : []), [heat]);
  // 章节分界（不含片头 0 处）：轨道在这些位置断开 2px，看得出一共几段、现在在哪段。
  const chapterGaps = useMemo(
    () =>
      safeDuration > 0
        ? chapters
            .map((chapter) => (chapter.start_ms / safeDuration) * 100)
            .filter((p) => p > 0.2 && p < 99.8)
        : [],
    [chapters, safeDuration],
  );
  const trackMask = useMemo(() => chapterGapMask(chapterGaps), [chapterGaps]);
  const ruler = useLookPrefs((s) => s.progressStyle) === "ruler";
  const queryClient = useQueryClient();
  const { data: notes } = useQuery({
    queryKey: qk.noteStamps(videoId),
    queryFn: () => ipc.ai.getNotes(videoId),
    enabled: ruler,
  });
  // 「记一笔」、改笔记存好之后重读一次，铅笔记号跟着出现 / 消失。
  useEffect(() => {
    if (!ruler) return;
    return notesCoordinator.subscribe(videoId, (state) => {
      if (state.status === "saved") {
        void queryClient.invalidateQueries({ queryKey: qk.noteStamps(videoId) });
      }
    });
  }, [ruler, videoId, queryClient]);
  const { data: clips = [] } = useQuery({
    queryKey: qk.clips(videoId),
    queryFn: () => ipc.clips.list(videoId),
    enabled: ruler,
  });
  // 课件上写过字的时刻。改动时直接写这份缓存（useSlideInk），不用重读。
  const { data: inkTimes = NO_MARKS } = useQuery({
    queryKey: qk.slideInkMarks(videoId),
    queryFn: () => ipc.slideInk.marks(videoId),
    staleTime: Infinity,
    enabled: ruler,
  });
  // 笔记里记过时间的、课件上写过字的，都是「我在这儿动过笔」：同一种铅笔记号。
  const noteMarks = useMemo(
    () =>
      ruler && safeDuration > 0
        ? [...new Set([...noteStampTimes(notes), ...inkTimes])].filter((ms) => ms <= safeDuration)
        : [],
    [ruler, notes, inkTimes, safeDuration],
  );
  // 分钟刻度（不含 0 和片尾）：长视频放宽成 5 / 10 分钟一道，免得挤成一片灰。
  const minuteTicks = useMemo(() => {
    if (!ruler || safeDuration <= 0) return [];
    const step = rulerStepMinutes(safeDuration);
    const ticks: { ms: number; major: boolean }[] = [];
    for (let minute = step; minute * 60_000 < safeDuration; minute += step) {
      ticks.push({ ms: minute * 60_000, major: minute % (step * 5) === 0 });
    }
    return ticks;
  }, [ruler, safeDuration]);

  const hoverPct = hover?.pct ?? null;
  const hoverMs =
    hoverPct != null && safeDuration > 0 ? (hoverPct / 100) * safeDuration : null;
  const hoverChapter =
    hoverMs != null && chapters.length > 0
      ? (chapters.find((c) => c.start_ms <= hoverMs && hoverMs < c.end_ms) ??
        (hoverMs >= (chapters[chapters.length - 1]?.start_ms ?? 0)
          ? chapters[chapters.length - 1]
          : null))
      : null;
  const hoverHighlight =
    hoverMs != null
      ? highlightSegments.find((segment) => segment.start_ms <= hoverMs && hoverMs < segment.end_ms)
      : undefined;
  const hoverInk =
    ruler &&
    hover != null &&
    hoverMs != null &&
    inkTimes.some((ms) => (Math.abs(ms - hoverMs) / safeDuration) * hover.width <= INK_HOVER_PX);
  const hoverClip =
    ruler && hoverMs != null
      ? clips.find((clip) => clip.start_ms <= hoverMs && hoverMs < clip.end_ms)
      : undefined;
  const hoverDanmakuCount =
    heat && hoverMs != null
      ? heat.counts[Math.min(heat.counts.length - 1, Math.floor(hoverMs / heat.binMs))]
      : 0;

  // 悬停提示跟着指针走，但整块夹在进度条左右边界内——不能按百分比夹（提示宽窄不一）。
  useLayoutEffect(() => {
    const tip = tooltipRef.current;
    if (!tip || !hover) return;
    const x = (hover.pct / 100) * hover.width;
    const width = tip.offsetWidth;
    tip.style.left = `${Math.min(Math.max(0, hover.width - width), Math.max(0, x - width / 2))}px`;
  });

  function handlePointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    setHover({
      pct: Math.min(100, Math.max(0, ((event.clientX - rect.left) / rect.width) * 100)),
      width: rect.width,
    });
  }

  // 触屏拖动：iOS 的原生滑块只认按在滑块圆点上，点轨道、在轨道别处拖都不动，
  // 而这里的滑块是透明的，根本看不到圆点在哪。手指按下就跳到那里，拖着走就跟着走。
  const touchScrubRef = useRef<number | null>(null);

  function touchSeek(event: React.PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || safeDuration <= 0) return;
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    onSeek(Math.round(ratio * safeDuration));
  }

  function handleTouchDown(event: React.PointerEvent<HTMLDivElement>) {
    if (event.pointerType === "mouse") return;
    // 弹幕热度峰值这类按钮自己处理点击。
    if ((event.target as HTMLElement).closest("button")) return;
    touchScrubRef.current = event.pointerId;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 测试环境可能不支持，忽略即可。
    }
    touchSeek(event);
  }

  function handleTouchMove(event: React.PointerEvent<HTMLDivElement>) {
    handlePointerMove(event);
    if (touchScrubRef.current === event.pointerId) touchSeek(event);
  }

  function handleTouchEnd(event: React.PointerEvent<HTMLDivElement>) {
    if (touchScrubRef.current !== event.pointerId) return;
    touchScrubRef.current = null;
    setHover(null);
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    const pageStepMs = Math.min(
      safeDuration,
      Math.max(
        MIN_PAGE_SEEK_STEP_MS,
        Math.min(MAX_PAGE_SEEK_STEP_MS, safeDuration * 0.1),
      ),
    );
    let nextMs: number;

    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown":
        nextMs = safeCurrentMs - ARROW_SEEK_STEP_MS;
        break;
      case "ArrowRight":
      case "ArrowUp":
        nextMs = safeCurrentMs + ARROW_SEEK_STEP_MS;
        break;
      case "PageDown":
        nextMs = safeCurrentMs - pageStepMs;
        break;
      case "PageUp":
        nextMs = safeCurrentMs + pageStepMs;
        break;
      case "Home":
        nextMs = 0;
        break;
      case "End":
        nextMs = safeDuration;
        break;
      default:
        return;
    }

    event.preventDefault();
    onSeek(Math.min(safeDuration, Math.max(0, Math.round(nextMs))));
  }

  return (
    <div className="ca-progress-shell flex items-center">
      <div
        // 触屏上命中区上下各多 6px(凑够 28px)，不改变布局高度。
        className="group/progress relative h-4 flex-1 cursor-pointer touch-none pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-inset-y-1.5 pointer-coarse:before:content-['']"
        onPointerDown={handleTouchDown}
        onPointerMove={handleTouchMove}
        onPointerUp={handleTouchEnd}
        onPointerCancel={handleTouchEnd}
        onPointerLeave={() => {
          if (touchScrubRef.current == null) setHover(null);
        }}
      >
        {/* 原生 range：透明盖住整条命中区，键盘/读屏/拖动全交给它。 */}
        <input
          aria-label={t("videoPlayer.progress")}
          type="range"
          min={0}
          max={safeDuration}
          step={1}
          value={safeCurrentMs}
          aria-valuetext={`${formatMs(safeCurrentMs)} / ${formatMs(safeDuration)}`}
          onChange={(event) => {
            // 手指拖动时由外层统一换算，原生滑块(Android 会跟着动)不再重复跳。
            if (touchScrubRef.current != null) return;
            onSeek(Number(event.target.value));
          }}
          onKeyDown={handleKeyDown}
          className="peer absolute inset-0 h-full w-full cursor-pointer opacity-0"
        />
        {/* 弹幕热度：轨道上方一条面积曲线，平时淡、悬停清晰。 */}
        {heat && (
          <svg
            data-testid="danmaku-heat"
            aria-hidden="true"
            viewBox="0 0 1000 100"
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-x-0 bottom-[calc(50%+3px)] h-3 w-full text-white opacity-30 transition-opacity duration-150 group-hover/progress:opacity-50"
          >
            <path d={heatPath} fill="currentColor" />
          </svg>
        )}
        {/* 直尺刻度：贴在轨道上沿往上长，分钟短、每 5 道稍长、章节处最长。 */}
        {ruler && (
          <div
            aria-hidden="true"
            data-testid="progress-ruler"
            className="pointer-events-none absolute inset-x-0 bottom-[calc(50%+2px)] h-2"
          >
            {minuteTicks.map((tick) => (
              <span
                key={`m-${tick.ms}`}
                className={`ca-ruler-tick${tick.major ? " ca-ruler-tick--major" : ""}`}
                style={{ left: `${pct(tick.ms)}%` }}
              />
            ))}
            {chapters
              .filter((chapter) => chapter.start_ms > 0 && chapter.start_ms < safeDuration)
              .map((chapter) => (
                <span
                  key={`c-${chapter.start_ms}`}
                  className="ca-ruler-tick ca-ruler-tick--chapter"
                  style={{ left: `${pct(chapter.start_ms)}%` }}
                />
              ))}
          </div>
        )}
        {/* 铅笔记号：笔记里记过时间、课件上写过字的地方，在轨道下沿斜着划一道。 */}
        {noteMarks.length > 0 && (
          <div
            aria-hidden="true"
            data-testid="progress-note-marks"
            className="pointer-events-none absolute inset-x-0 top-[calc(50%+2px)] h-2"
          >
            {noteMarks.map((ms) => (
              <span key={`n-${ms}`} className="ca-ruler-pencil" style={{ left: `${pct(ms)}%` }} />
            ))}
          </div>
        )}
        {/* 视觉轨：3px 细线，悬停加粗成 5px；章节处用遮罩断开。 */}
        <div
          data-chapter-gaps={chapterGaps.length}
          className="pointer-events-none absolute inset-x-0 top-1/2 h-[3px] -translate-y-1/2 transition-[height] duration-150 group-hover/progress:h-[5px] peer-focus-visible:h-[5px]"
          style={trackMask}
        >
          <div className="absolute inset-0 rounded-full bg-white/25" />
          {/* 悬停预览：从头到指针处浅一层，看得出点下去会跳到哪。 */}
          {hoverPct != null && (
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-white/35"
              style={{ width: `${hoverPct}%` }}
            />
          )}
          <div
            className="ca-fill-video-grad absolute inset-y-0 left-0 rounded-full"
            style={{ width: `${progressPercent}%` }}
          />
          {/* 精华版的水分段：斜纹，和跳停顿的实心灰区分开。 */}
          {highlightSegments.map((segment) => (
            <div
              key={`hl-${segment.start_ms}`}
              data-testid="highlight-segment"
              // 斜纹是「这段会快放 / 跳过」的功能标记，不是装饰。
              data-allow-gradient=""
              className="ca-highlight-stripes absolute top-0 h-full"
              style={{
                left: `${pct(segment.start_ms)}%`,
                width: `${Math.max(0.5, pct(segment.end_ms) - pct(segment.start_ms))}%`,
              }}
            />
          ))}
          {/* 跳停顿段灰显：这部分播放时会直接跃过。 */}
          {skipRanges.map((range, index) => (
            <div
              key={`skip-${index}`}
              className="absolute top-0 h-full bg-white/55"
              style={{
                left: `${pct(range.start_ms)}%`,
                width: `${Math.max(0.5, pct(range.end_ms) - pct(range.start_ms))}%`,
              }}
            />
          ))}
        </div>
        {/* 摘录：用户自己划的段落，像荧光笔压着轨道涂一道（比轨道粗，播放过的部分也看得出）。 */}
        {ruler &&
          clips.map((clip) => (
            <div
              key={`clip-${clip.id}`}
              data-testid="progress-clip"
              className="ca-ruler-clip"
              style={{
                left: `${pct(clip.start_ms)}%`,
                width: `${Math.max(0.4, pct(clip.end_ms) - pct(clip.start_ms))}%`,
              }}
            />
          ))}
        {loop && (
          <div
            data-testid="ab-loop"
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 h-3 -translate-y-1/2 rounded-[2px] border-x-2 border-[var(--video-accent)] bg-white/15"
            style={{
              left: `${pct(loop.startMs)}%`,
              width: loop.endMs == null ? 0 : `${Math.max(0.5, pct(loop.endMs) - pct(loop.startMs))}%`,
            }}
          />
        )}
        {/* 拖动圆点：平时收起，悬停 / 键盘聚焦时弹出（触屏常显，见 .ca-progress-thumb）。 */}
        <div
          aria-hidden="true"
          className="ca-progress-thumb pointer-events-none absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 scale-0 rounded-full bg-[var(--video-accent)] shadow-[0_0_0_3px_rgb(0_0_0/0.18)] transition-transform duration-150 group-hover/progress:scale-100 peer-focus-visible:scale-100"
          style={{ left: `${progressPercent}%` }}
        />
        {/* 弹幕高峰：曲线顶上的小圆点，点击直接跳过去。 */}
        {peaks.map((peak) => (
          <button
            key={`peak-${peak.ms}`}
            type="button"
            aria-label={t("videoPlayer.danmakuPeak", { time: formatMs(peak.ms) })}
            title={`${formatMs(peak.ms)} · ${t("videoPlayer.danmakuCount", { count: peak.count })}`}
            onClick={() => onSeek(peak.ms)}
            className="ca-hit-expand absolute z-[1] h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white/90 ring-1 ring-black/30 transition-transform hover:scale-150"
            // 曲线占轨道上方 12px（顶边在命中区 -3px 处），圆点落在该处曲线高度上。
            style={{ left: `${pct(peak.ms)}%`, top: `${-3 + (1 - peak.level) * 12}px` }}
          />
        ))}
        {/* 悬停提示：章节名 + 指针处时间（+ 该处弹幕数），锚在指针 x 处，夹在进度条内。 */}
        {hoverMs != null && (
          <div
            ref={tooltipRef}
            data-player-tip
            className="pointer-events-none absolute bottom-full z-10 mb-2 flex max-w-[min(320px,100%)] flex-col items-center rounded-md bg-black/80 px-2 py-1 text-center text-white shadow-lg ring-1 ring-white/10 backdrop-blur-sm"
          >
            {hoverChapter && (
              <span className="max-w-full truncate text-xs font-medium">{hoverChapter.title}</span>
            )}
            {hoverClip && (
              <span className="max-w-full truncate text-xs text-[var(--marker-strong)]">
                {hoverClip.note.trim() || t("videoPlayer.clipHover")}
              </span>
            )}
            {hoverInk && (
              <span className="max-w-full truncate text-xs text-[var(--on-stage-muted)]">
                {t("slideInk.markHover")}
              </span>
            )}
            {/* AI 判的可跳过段落不是用户自己划的，不用荧光笔色（那只留给摘录和播放头）。 */}
            {hoverHighlight && (
              <span className="max-w-full truncate text-xs text-[var(--on-stage-muted)]">
                {t("highlights.hover", {
                  reason: hoverHighlight.reason || t(`highlights.kind.${hoverHighlight.kind}`),
                })}
              </span>
            )}
            <span className="text-xs tabular-nums text-white/85">
              {formatMs(hoverMs)}
              {hoverDanmakuCount > 0 &&
                ` · ${t("videoPlayer.danmakuCount", { count: hoverDanmakuCount })}`}
            </span>
          </div>
        )}
        {/* 焦点环：input 透明看不见，键盘聚焦时给整条命中区一个可见轮廓。 */}
        <div className="pointer-events-none absolute inset-0 rounded-full opacity-0 ring-2 ring-white/70 transition-opacity peer-focus-visible:opacity-100" />
      </div>
    </div>
  );
}

/** 章节分界处挖 2px 空隙的遮罩；没有章节时不加遮罩。 */
function chapterGapMask(gaps: number[]): CSSProperties | undefined {
  if (gaps.length === 0) return undefined;
  const stops = ["#000 0"];
  for (const p of gaps) {
    stops.push(
      `#000 calc(${p}% - 1px)`,
      `transparent calc(${p}% - 1px)`,
      `transparent calc(${p}% + 1px)`,
      `#000 calc(${p}% + 1px)`,
    );
  }
  stops.push("#000 100%");
  const mask = `linear-gradient(to right, ${stops.join(", ")})`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

/**
 * 控制栏收起时贴在画面最底边的 2px 进度细线（B 站式）：不挡画面，又随时看得到进度。
 */
export function MiniProgress() {
  const currentMs = usePlayer((s) => s.currentMs);
  const durationMs = usePlayer((s) => s.durationMs);
  const percent =
    durationMs > 0 ? Math.min(100, Math.max(0, (currentMs / durationMs) * 100)) : 0;
  return (
    <div aria-hidden="true" className="h-[2px] w-full bg-white/20">
      <div className="ca-fill-video-grad h-full" style={{ width: `${percent}%` }} />
    </div>
  );
}
