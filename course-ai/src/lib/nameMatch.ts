/** 比名字时不看大小写和空白。 */
const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, "");

/**
 * 按名字挑候选（笔记 `[[` 链接、考纲对照改知识点共用）：整名对上的最前，再是开头对上的，
 * 再是包含的；同一档保持原来的先后。没打字时原样给前几个。
 */
export function rankByName<T>(
  query: string,
  items: readonly T[],
  namesOf: (item: T) => readonly string[],
  limit = 8,
): T[] {
  const wanted = normalize(query);
  if (!wanted) return items.slice(0, limit);
  const scoreOf = (item: T) => {
    const names = namesOf(item).map(normalize);
    if (names.some((name) => name === wanted)) return 0;
    if (names.some((name) => name.startsWith(wanted))) return 1;
    return names.some((name) => name.includes(wanted)) ? 2 : -1;
  };
  return items
    .map((item, order) => ({ item, order, score: scoreOf(item) }))
    .filter((one) => one.score >= 0)
    .sort((a, b) => a.score - b.score || a.order - b.order)
    .slice(0, limit)
    .map((one) => one.item);
}
