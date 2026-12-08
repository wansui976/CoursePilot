import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import zhCN from "./locales/zh-CN.json";
import en from "./locales/en.json";

const STORAGE_KEY = "course-ai-lang";

type SupportedLanguage = "zh-CN" | "en";

function normalizeLanguage(language: string | undefined): SupportedLanguage {
  return language?.toLowerCase().startsWith("en") ? "en" : "zh-CN";
}

/** Keep browser/embedded-document metadata in step with the active translation. */
function syncDocumentMetadata(language: string) {
  if (typeof document === "undefined") return;
  const normalized = normalizeLanguage(language);
  document.documentElement.lang = normalized;
  document.title = i18n.t("app.title", { lng: normalized });
}

function savedLanguage(): string {
  try {
    return localStorage.getItem(STORAGE_KEY) || "zh-CN";
  } catch {
    return "zh-CN";
  }
}

const initialization = i18n.use(initReactI18next).init({
  resources: {
    "zh-CN": { translation: zhCN },
    en: { translation: en },
  },
  lng: savedLanguage(),
  fallbackLng: "zh-CN",
  interpolation: { escapeValue: false },
});

/**
 * i18next 每调一次 t() 都按当前语言重新推一遍回退链，推的时候每次都拿 Intl.getCanonicalLocales
 * 规范化语言代码、从不缓存：课程页几百张卡、每张好几个 t()，一次渲染光这一步就几毫秒。
 * 规范化只看代码本身（相关选项初始化后不再变），记下来，t() 快一倍。
 */
function memoizeLanguageCodes() {
  const utils = i18n.services.languageUtils as { formatLanguageCode?: (code: unknown) => unknown } | undefined;
  const format = utils?.formatLanguageCode;
  if (!utils || typeof format !== "function") return;
  const cache = new Map<string, unknown>();
  utils.formatLanguageCode = (code: unknown) => {
    if (typeof code !== "string") return format.call(utils, code);
    if (!cache.has(code)) cache.set(code, format.call(utils, code));
    return cache.get(code);
  };
}
memoizeLanguageCodes();

i18n.on("languageChanged", syncDocumentMetadata);
void initialization.then(() => syncDocumentMetadata(i18n.language));

export async function changeLanguage(lng: string): Promise<void> {
  await i18n.changeLanguage(normalizeLanguage(lng));
  try {
    localStorage.setItem(STORAGE_KEY, normalizeLanguage(lng));
  } catch {
    // storage unavailable
  }
}

export default i18n;
