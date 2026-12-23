import type { ReactNode } from "react";
import type { TFunction } from "i18next";
import type { CourseConcept, CourseKnowledgeGroup } from "@/lib/ipc";

/* 知识点面板的搜索：按关键词筛主题和知识点，并把命中的字高亮。 */

export function sourceStats(concept: CourseConcept, t: TFunction) {
  const videos = new Set(concept.occurrences.map((occurrence) => occurrence.video_id)).size;
  return [
    t("concepts.videoSpread", { count: videos }),
    t("concepts.occurrenceCount", { count: concept.occurrences.length }),
  ].join(" · ");
}

export function containsQuery(value: string | null | undefined, query: string) {
  return value?.toLocaleLowerCase().includes(query) ?? false;
}

/**
 * 把命中片段包成 <mark>：query 已是小写，按原文下标切片以保留原始大小写。
 * 大小写折叠会改变长度的极端场景（如 İ）下下标不再对齐，直接放弃高亮而不是切错字。
 */
export function highlightQuery(text: string, query: string): ReactNode {
  if (!query) return text;
  const lowered = text.toLocaleLowerCase();
  if (lowered.length !== text.length) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (let at = lowered.indexOf(query); at !== -1; at = lowered.indexOf(query, cursor)) {
    if (at > cursor) parts.push(text.slice(cursor, at));
    parts.push(
      <mark key={at} className="rounded-sm bg-[var(--surface-card-active)] text-[var(--text-strong)] shadow-[0_0_0_1px_var(--border-strong)]">
        {text.slice(at, at + query.length)}
      </mark>,
    );
    cursor = at + query.length;
  }
  if (cursor === 0) return text;
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

/** 主题 + 其在原始分组里的序号：主题色按原始序号取模轮换，搜索结果变化时颜色不漂。 */
export type IndexedGroup = { group: CourseKnowledgeGroup; colorIndex: number };

export function filterGroups(groups: CourseKnowledgeGroup[], query: string): IndexedGroup[] {
  const indexed = groups.map((group, colorIndex) => ({ group, colorIndex }));
  if (!query) return indexed;
  return indexed
    .map(({ group, colorIndex }) => {
      const groupMatches = containsQuery(group.title, query) || containsQuery(group.summary, query);
      const concepts = groupMatches
        ? group.concepts
        : group.concepts.filter(
            (concept) =>
              containsQuery(concept.name, query) ||
              (concept.aliases ?? []).some((alias) => containsQuery(alias, query)) ||
              containsQuery(concept.summary, query) ||
              containsQuery(concept.explanation, query) ||
              concept.occurrences.some(
                (occurrence) =>
                  containsQuery(occurrence.video_title, query) ||
                  containsQuery(occurrence.excerpt, query),
              ),
          );
      return { group: { ...group, concepts }, colorIndex };
    })
    .filter(({ group }) => group.concepts.length > 0);
}
