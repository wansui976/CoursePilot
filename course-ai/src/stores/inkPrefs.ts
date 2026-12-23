import { create } from "zustand";
import { isMobile, isTablet } from "@/lib/platform";
import type { InkColor } from "@/lib/ipc";
import { MARKER_COLORS, PEN_COLORS, type InkSize } from "@/lib/ink";

/** 手写批注的工具：上次用的笔、颜色、粗细，下次打开还是它。按设备记住，不同步。 */
const KEY = "course-ai-ink";

export type InkPenColor = (typeof PEN_COLORS)[number];
export type InkMarkerColor = (typeof MARKER_COLORS)[number];

interface Saved {
  /** 圈一块（lasso）不留到下次：下次打开多半是要写字。 */
  tool: "pen" | "marker" | "eraser" | "lasso";
  penColor: InkPenColor;
  markerColor: InkMarkerColor;
  penSize: InkSize;
  markerSize: InkSize;
  /** 手指也落笔。平板上默认关：手指留给翻页、缩放，手掌搭在屏幕上也不会画出线来。 */
  finger: boolean;
  /** 用过触控笔：不用再提示「手指写要先打开」。 */
  penSeen: boolean;
  /** 放到写过的那一页、那一刻时，笔迹叠在视频画面上。 */
  onVideo: boolean;
}

function defaults(): Saved {
  return {
    tool: "pen",
    penColor: "red",
    markerColor: "yellow",
    penSize: 2,
    markerSize: 2,
    // 手机没有触控笔可用，手指就是笔。
    finger: isMobile() && !isTablet(),
    penSeen: false,
    onVideo: true,
  };
}

function oneOf<T>(value: unknown, options: readonly T[], fallback: T): T {
  return options.includes(value as T) ? (value as T) : fallback;
}

function load(): Saved {
  const base = defaults();
  try {
    const raw = JSON.parse(window.localStorage.getItem(KEY) ?? "null") as Partial<Saved> | null;
    if (!raw || typeof raw !== "object") return base;
    return {
      tool: oneOf(raw.tool, ["pen", "marker", "eraser"] as const, base.tool),
      penColor: oneOf(raw.penColor, PEN_COLORS, base.penColor),
      markerColor: oneOf(raw.markerColor, MARKER_COLORS, base.markerColor),
      penSize: oneOf(raw.penSize, [1, 2, 3] as const, base.penSize),
      markerSize: oneOf(raw.markerSize, [1, 2, 3] as const, base.markerSize),
      finger: typeof raw.finger === "boolean" ? raw.finger : base.finger,
      penSeen: raw.penSeen === true,
      onVideo: raw.onVideo !== false,
    };
  } catch {
    return base;
  }
}

export const useInkPrefs = create<Saved & { set: (patch: Partial<Saved>) => void }>((set, get) => ({
  ...load(),
  set: (patch) => {
    set(patch);
    const { set: _set, ...saved } = get();
    try {
      window.localStorage.setItem(KEY, JSON.stringify(saved));
    } catch {
      // 存不下就只在这次会话里生效。
    }
  },
}));

/** 手里拿着什么写。 */
export type StageTool =
  | { kind: "eraser" }
  | { kind: "lasso" }
  | { kind: "pen" | "marker"; color: InkColor; size: InkSize };

export function stageTool(prefs: Saved): StageTool {
  if (prefs.tool === "eraser" || prefs.tool === "lasso") return { kind: prefs.tool };
  return prefs.tool === "marker"
    ? { kind: "marker", color: prefs.markerColor, size: prefs.markerSize }
    : { kind: "pen", color: prefs.penColor, size: prefs.penSize };
}
