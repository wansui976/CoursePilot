import { create } from "zustand";
import { VIDEO_TONES, type VideoTone } from "@/lib/videoTone";

/**
 * 几处可换的样式，按设备记住（设置 → 外观）：
 * - 进度条：直尺（默认，章节长刻度、分钟短刻度、笔记处铅笔记号、摘录处荧光黄）或素色；
 * - 复习：单张卡（默认）或卡片盒（按下次到期分格，评完分卡片飞进对应的格子）；
 * - 视频画面：黑板主题下原样（默认）、自动（白底课件才变暗）或一直变暗，见 `lib/videoTone`。
 */
export type ProgressStyle = "ruler" | "plain";
export type ReviewStyle = "card" | "box";

const PROGRESS_KEY = "course-ai-progress-style";
const REVIEW_KEY = "course-ai-review-style";
const VIDEO_TONE_KEY = "course-ai-video-tone";

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // 存储不可用时只在本次会话里生效。
  }
}

interface LookPrefsState {
  progressStyle: ProgressStyle;
  reviewStyle: ReviewStyle;
  videoTone: VideoTone;
  setProgressStyle: (style: ProgressStyle) => void;
  setReviewStyle: (style: ReviewStyle) => void;
  setVideoTone: (tone: VideoTone) => void;
}

function readVideoTone(): VideoTone {
  if (typeof window === "undefined") return "original";
  const stored = read(VIDEO_TONE_KEY);
  return VIDEO_TONES.find((tone) => tone === stored) ?? "original";
}

export const useLookPrefs = create<LookPrefsState>((set) => ({
  progressStyle: typeof window !== "undefined" && read(PROGRESS_KEY) === "plain" ? "plain" : "ruler",
  reviewStyle: typeof window !== "undefined" && read(REVIEW_KEY) === "box" ? "box" : "card",
  videoTone: readVideoTone(),
  setProgressStyle: (progressStyle) => {
    write(PROGRESS_KEY, progressStyle);
    set({ progressStyle });
  },
  setReviewStyle: (reviewStyle) => {
    write(REVIEW_KEY, reviewStyle);
    set({ reviewStyle });
  },
  setVideoTone: (videoTone) => {
    write(VIDEO_TONE_KEY, videoTone);
    set({ videoTone });
  },
}));
