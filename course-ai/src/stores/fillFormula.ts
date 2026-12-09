import { create } from "zustand";

/** 填空题用公式输入框作答（按设备记住：用过一次，以后像式子的空都直接给公式框）。 */
const KEY = "course-ai-fill-formula";

function read(): boolean {
  try {
    return window.localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

export const useFillFormula = create<{ on: boolean; setOn: (on: boolean) => void }>((set) => ({
  on: typeof window === "undefined" ? false : read(),
  setOn: (on) => {
    try {
      if (on) window.localStorage.setItem(KEY, "1");
      else window.localStorage.removeItem(KEY);
    } catch {
      // 存不下就只在这次会话里生效。
    }
    set({ on });
  },
}));
