import { create } from "zustand";
import type { FeynmanMode } from "@/lib/feynman";
import type { FeynmanTopic } from "@/lib/types";

/** 「讲给我听」对话框的开关：入口在知识点页、章节列表和播放器的小黑板，对话框只在 Home 挂一份。 */
interface FeynmanRequest {
  topic: FeynmanTopic;
  title: string;
  cardVideoId: string | null;
  /** 指定怎么讲；不给就用上次选的。 */
  how?: FeynmanMode;
  nonce: number;
}

interface FeynmanState {
  request: FeynmanRequest | null;
  open: (topic: FeynmanTopic, title: string, cardVideoId: string | null, how?: FeynmanMode) => void;
  close: () => void;
}

export const useFeynman = create<FeynmanState>((set, get) => ({
  request: null,
  open: (topic, title, cardVideoId, how) =>
    set({ request: { topic, title, cardVideoId, how, nonce: (get().request?.nonce ?? 0) + 1 } }),
  close: () => set({ request: null }),
}));
