/** 设置分类：路由参数 `/settings/$category` 的取值即这里的键。 */

export type SettingsCategory =
  | "appearance"
  | "study"
  | "shortcuts"
  | "storage"
  | "network"
  | "sync"
  | "asr"
  | "llm"
  | "assistant"
  | "prompts"
  | "semantic"
  | "obsidian"
  | "courseware"
  | "about";

export const CATEGORY_META: Record<
  SettingsCategory,
  { i18nKey: string }
> = {
  appearance: { i18nKey: "settings.categories.appearance" },
  study: { i18nKey: "settings.categories.study" },
  shortcuts: { i18nKey: "settings.categories.shortcuts" },
  storage: { i18nKey: "settings.categories.storage" },
  network: { i18nKey: "settings.categories.network" },
  sync: { i18nKey: "settings.categories.sync" },
  asr: { i18nKey: "settings.categories.asr" },
  llm: { i18nKey: "settings.categories.llm" },
  assistant: { i18nKey: "settings.categories.assistant" },
  prompts: { i18nKey: "settings.categories.prompts" },
  semantic: { i18nKey: "settings.categories.semantic" },
  obsidian: { i18nKey: "settings.categories.obsidian" },
  courseware: { i18nKey: "settings.categories.courseware" },
  about: { i18nKey: "settings.categories.about" },
};

/** 分类的展示顺序。 */
export const SETTINGS_CATEGORIES: SettingsCategory[] = [
  "appearance",
  "study",
  "shortcuts",
  "storage",
  "network",
  "sync",
  "asr",
  "llm",
  "assistant",
  "prompts",
  "semantic",
  "obsidian",
  "courseware",
  "about",
];

/**
 * 侧栏分组：同一类挨在一起、上面一行淡色小字。最后一组（关于）不写标题。
 * 顺序和 SETTINGS_CATEGORIES 一致。
 */
export const SETTINGS_SECTIONS: { labelKey: string | null; categories: SettingsCategory[] }[] = [
  { labelKey: "settings.sections.general", categories: ["appearance", "study", "shortcuts"] },
  { labelKey: "settings.sections.data", categories: ["storage", "network", "sync"] },
  { labelKey: "settings.sections.ai", categories: ["asr", "llm", "assistant", "prompts", "semantic"] },
  { labelKey: "settings.sections.library", categories: ["obsidian", "courseware"] },
  { labelKey: null, categories: ["about"] },
];

export function isSettingsCategory(value: unknown): value is SettingsCategory {
  return typeof value === "string" && (SETTINGS_CATEGORIES as string[]).includes(value);
}
