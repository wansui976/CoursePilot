import type { ConceptMastery, SyllabusEntry } from "@/lib/ipc";
import { isPracticed, isSolid } from "@/lib/mastery";

/** 一条考纲写在行尾的状态。 */
export type SyllabusStatus =
  | "mastered"
  | "practiced"
  | "untouched"
  | "mentioned"
  | "gap"
  /** 还没对照，或者当时对上的现在找不到了。 */
  | "unmapped";

export type SyllabusFilter = "all" | "open" | "gap";

/**
 * 只看事实、不合成分数。对上的知识点都掌握了、而且把这一条讲全了才算「掌握了」：
 * 只讲到一部分的，学会了那几个也答不全。
 */
export function syllabusStatus(
  entry: SyllabusEntry,
  masteryById: ReadonlyMap<string, ConceptMastery>,
): SyllabusStatus {
  switch (entry.state) {
    case "pending":
    case "lost":
      return "unmapped";
    case "gap":
      return "gap";
    case "mentioned":
      return "mentioned";
    case "concepts": {
      const records = entry.concepts.map((concept) => masteryById.get(concept.id));
      if (!entry.partial && records.every(isSolid)) return "mastered";
      return records.some(isPracticed) ? "practiced" : "untouched";
    }
  }
}

export interface SyllabusCounts {
  total: number;
  /** 课里讲到的：对上了知识点，或者讲稿里提到过。 */
  covered: number;
  mastered: number;
  gap: number;
  /** 课里讲到、还没掌握。 */
  open: number;
}

export function countSyllabus(statuses: readonly SyllabusStatus[]): SyllabusCounts {
  const of = (...wanted: SyllabusStatus[]) =>
    statuses.filter((status) => wanted.includes(status)).length;
  const open = of("practiced", "untouched", "mentioned");
  const mastered = of("mastered");
  return { total: statuses.length, covered: open + mastered, mastered, gap: of("gap"), open };
}

export function matchesFilter(status: SyllabusStatus, filter: SyllabusFilter): boolean {
  if (filter === "all") return true;
  if (filter === "gap") return status === "gap";
  return status === "practiced" || status === "untouched" || status === "mentioned";
}

/** 按小节分组，保持考纲原来的先后；同名小节隔开出现的各算各的。 */
export function groupBySection<T extends { section: string }>(
  items: readonly T[],
): { section: string; items: T[] }[] {
  const groups: { section: string; items: T[] }[] = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (last && last.section === item.section) last.items.push(item);
    else groups.push({ section: item.section, items: [item] });
  }
  return groups;
}

/** 在 B 站搜这一条的网址。带上课程名，免得搜「极限」出来一堆极限运动。 */
export function bilibiliSearchUrl(courseName: string, topic: string): string {
  const keyword = `${courseName} ${topic}`.trim();
  return `https://search.bilibili.com/all?keyword=${encodeURIComponent(keyword)}`;
}
