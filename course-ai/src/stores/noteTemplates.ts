import { create } from "zustand";
import { DEFAULT_FRAME_TEMPLATE, DEFAULT_STAMP_TEMPLATE, normalizeTemplate } from "@/lib/stampTemplate";

/** 「记一笔」和截图说明的模板（见 lib/stampTemplate）。按设备记住，和笔记纸张一样不同步。 */
const STAMP_KEY = "course-ai-stamp-template";
const FRAME_KEY = "course-ai-frame-template";

function read(key: string, fallback: string): string {
  try {
    const saved = window.localStorage.getItem(key);
    return saved ? normalizeTemplate(saved, fallback) : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: string, fallback: string) {
  try {
    if (value === fallback) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // 存不下就只在这次会话里生效。
  }
}

export const useNoteTemplates = create<{
  stamp: string;
  frame: string;
  setStamp: (template: string) => void;
  setFrame: (template: string) => void;
}>((set) => ({
  stamp: typeof window === "undefined" ? DEFAULT_STAMP_TEMPLATE : read(STAMP_KEY, DEFAULT_STAMP_TEMPLATE),
  frame: typeof window === "undefined" ? DEFAULT_FRAME_TEMPLATE : read(FRAME_KEY, DEFAULT_FRAME_TEMPLATE),
  setStamp: (template) => {
    const stamp = normalizeTemplate(template, DEFAULT_STAMP_TEMPLATE);
    write(STAMP_KEY, stamp, DEFAULT_STAMP_TEMPLATE);
    set({ stamp });
  },
  setFrame: (template) => {
    const frame = normalizeTemplate(template, DEFAULT_FRAME_TEMPLATE);
    write(FRAME_KEY, frame, DEFAULT_FRAME_TEMPLATE);
    set({ frame });
  },
}));
