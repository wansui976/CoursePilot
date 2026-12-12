/** 重新生成笔记时写过的要求，只存本机，最近的在前，最多几条，下次点一下就能再用。 */
const KEY = "ca.notes.regenerateInstructions";
const MAX = 3;

export function readRecentNoteInstructions(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(list)) return [];
    return list.filter((item): item is string => typeof item === "string" && item.trim() !== "").slice(0, MAX);
  } catch {
    return [];
  }
}

export function rememberNoteInstruction(instruction: string) {
  const text = instruction.trim();
  if (!text) return;
  const next = [text, ...readRecentNoteInstructions().filter((item) => item !== text)].slice(0, MAX);
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // 存不下（隐私模式等）就算了，不影响生成。
  }
}
