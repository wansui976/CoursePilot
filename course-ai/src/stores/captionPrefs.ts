import { useMemo } from "react";
import { create } from "zustand";

/** 字幕显示：只看原文、原文+译文、只看译文。 */
export type CaptionMode = "original" | "bilingual" | "translation";
/** 可选的翻译目标语言。 */
export const TRANSLATION_LANGS = ["zh", "en", "ja", "ko"] as const;
export type TranslationLang = (typeof TRANSLATION_LANGS)[number];
/** 字幕字号档位：在按字幕框自适应出的字号上再乘一个系数。 */
export const CAPTION_SIZES = ["small", "medium", "large", "xlarge"] as const;
export type CaptionSize = (typeof CAPTION_SIZES)[number];
export const CAPTION_SIZE_SCALE: Record<CaptionSize, number> = {
  small: 0.8,
  medium: 1,
  large: 1.2,
  xlarge: 1.4,
};
/** 字幕底：无底只描边（B 站默认）、半透明逐行底（YouTube 默认）、深色逐行底。 */
export const CAPTION_BACKGROUNDS = ["none", "translucent", "solid"] as const;
export type CaptionBackground = (typeof CAPTION_BACKGROUNDS)[number];

const POSITION_KEY = "course-ai-caption-position";
const MODE_KEY = "course-ai-caption-mode";
const LANG_KEY = "course-ai-translation-lang";
const SIZE_KEY = "course-ai-caption-size";
const BACKGROUND_KEY = "course-ai-caption-background";
const MODES: CaptionMode[] = ["original", "bilingual", "translation"];

function read<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  if (typeof window === "undefined") return fallback;
  const value = window.localStorage.getItem(key);
  return allowed.includes(value as T) ? (value as T) : fallback;
}

function write(key: string, value: string) {
  if (typeof window !== "undefined") window.localStorage.setItem(key, value);
}

interface CaptionPrefsState {
  /** 全局、持久：外语课一般整门课都要看双语。 */
  below: boolean;
  toggleBelow: () => void;
  mode: CaptionMode;
  lang: TranslationLang;
  /** 用户亲手选过翻译目标语言。没选过时按文稿语言自动定（见 useTranslationLang）。 */
  langChosen: boolean;
  size: CaptionSize;
  background: CaptionBackground;
  /** 原文 → 双语 → 译文 → 原文。 */
  cycleMode: () => void;
  setMode: (mode: CaptionMode) => void;
  setLang: (lang: TranslationLang) => void;
  setSize: (size: CaptionSize) => void;
  setBackground: (background: CaptionBackground) => void;
}

export const useCaptionPrefs = create<CaptionPrefsState>((set, get) => ({
  below: read(POSITION_KEY, ["below", "overlay"], "below") === "below",
  toggleBelow: () => {
    const below = !get().below;
    write(POSITION_KEY, below ? "below" : "overlay");
    set({ below });
  },
  mode: read(MODE_KEY, MODES, "original"),
  lang: read(LANG_KEY, TRANSLATION_LANGS, "zh"),
  langChosen: typeof window !== "undefined" && window.localStorage.getItem(LANG_KEY) !== null,
  size: read(SIZE_KEY, CAPTION_SIZES, "medium"),
  background: read(BACKGROUND_KEY, CAPTION_BACKGROUNDS, "translucent"),
  cycleMode: () => get().setMode(MODES[(MODES.indexOf(get().mode) + 1) % MODES.length]),
  setMode: (mode) => {
    write(MODE_KEY, mode);
    set({ mode });
  },
  setLang: (lang) => {
    write(LANG_KEY, lang);
    set({ lang, langChosen: true });
  },
  setSize: (size) => {
    write(SIZE_KEY, size);
    set({ size });
  },
  setBackground: (background) => {
    write(BACKGROUND_KEY, background);
    set({ background });
  },
}));

/**
 * 没选过目标语言时的默认值：中文文稿译成英文，其余（英文、日文、韩文…）译成中文。
 * 原先一律默认中文，中文课点「翻译」就是把中文译成中文。
 * 日文也有汉字，所以看到假名、谚文就不算中文。
 */
export function defaultTranslationLang(texts: readonly string[]): TranslationLang {
  const sample = texts.slice(0, 30).join("");
  if (!sample) return "zh";
  if (/[\u3040-\u30ff\uac00-\ud7af]/.test(sample)) return "zh";
  const han = sample.match(/[\u4e00-\u9fff]/g)?.length ?? 0;
  const letters = sample.match(/[\p{L}]/gu)?.length ?? 0;
  return letters > 0 && han / letters > 0.5 ? "en" : "zh";
}

/** 文稿与播放器字幕共用的翻译目标语言：用户选过就用选的，没选过按文稿语言定。 */
export function useTranslationLang(segments: readonly { text: string }[]): TranslationLang {
  const lang = useCaptionPrefs((s) => s.lang);
  const chosen = useCaptionPrefs((s) => s.langChosen);
  const auto = useMemo(() => defaultTranslationLang(segments.map((segment) => segment.text)), [segments]);
  return chosen ? lang : auto;
}
