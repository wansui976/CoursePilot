/** 重新生成笔记时「这次的额外要求」的小工具：常用要求的开关、上次写的存在本机。 */

/** 和后端 `prompts::NOTES_EXTRA_MAX_CHARS` 一致：一两句话的偏好，不是另一份提示词。 */
export const NOTES_EXTRA_MAX = 300;
const LAST_EXTRA_KEY = "notes_regenerate_extra";
export const PRESETS = ["concise", "examples", "derivations", "exam", "pitfalls", "terms"] as const;

export function readLastExtra(): string {
  try {
    return localStorage.getItem(LAST_EXTRA_KEY) ?? "";
  } catch {
    return "";
  }
}

export function rememberExtra(extra: string) {
  try {
    if (extra) localStorage.setItem(LAST_EXTRA_KEY, extra);
    else localStorage.removeItem(LAST_EXTRA_KEY);
  } catch {
    // 存不下就算了：下次不预填而已。
  }
}

/** 点一个常用要求：没写过就另起一行加上，写过了就拿掉。 */
export function togglePreset(text: string, phrase: string): string {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const next = lines.includes(phrase) ? lines.filter((line) => line !== phrase) : [...lines, phrase];
  return next.join("\n").slice(0, NOTES_EXTRA_MAX);
}
