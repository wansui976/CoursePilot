import { create } from "zustand";

/**
 * 学习面板（概览 / 文稿 / 笔记 / 更多）放在视频的哪一边：右（默认）、左、下。按设备记住。
 * 窗口窄到放不下左右两栏时，不管选哪边都叠在视频下面。
 */
export type StudyPanelSide = "right" | "left" | "bottom";
export const STUDY_PANEL_SIDES: StudyPanelSide[] = ["right", "left", "bottom"];

const KEY = "course-ai-study-panel-side";

function readSide(): StudyPanelSide {
  try {
    const saved = window.localStorage.getItem(KEY) as StudyPanelSide | null;
    return saved && STUDY_PANEL_SIDES.includes(saved) ? saved : "right";
  } catch {
    return "right";
  }
}

export const useStudyLayout = create<{
  side: StudyPanelSide;
  setSide: (side: StudyPanelSide) => void;
}>((set) => ({
  side: typeof window === "undefined" ? "right" : readSide(),
  setSide: (side) => {
    try {
      window.localStorage.setItem(KEY, side);
    } catch {
      // 存不下就只在这次会话里生效。
    }
    set({ side });
  },
}));
