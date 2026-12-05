import { bilibiliVideoUrl } from "@/lib/sourceUrl";
import type { BilibiliFavoriteMedia } from "@/lib/types";

export const onlineStudySetting = (courseId: string) => `bilibili_online_course_${courseId}`;
export const onlineStudyQuery = (courseId: string) => ["bilibiliOnline", courseId] as const;
export const favoritePageCount = (item: BilibiliFavoriteMedia) =>
  Math.max(1, Math.min(1000, Math.trunc(item.page_count || 1)));

/** Append online links only. Existing entries, including notes and unknown fields, stay intact. */
export function mergeFavoriteOnlineVideos(raw: string | null, items: BilibiliFavoriteMedia[]) {
  const parsed: unknown = raw == null || raw === "" ? [] : JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("INVALID_ONLINE_STUDY_DATA");
  const next: unknown[] = [...parsed];
  const known = new Set<string>();
  for (const entry of next) {
    if (entry && typeof entry === "object" && "url" in entry && typeof entry.url === "string") {
      const url = bilibiliVideoUrl(entry.url);
      if (url) known.add(url.href);
    }
  }
  let added = 0, skipped = 0;
  for (const item of items) {
    const count = favoritePageCount(item);
    for (let page = 1; page <= count; page += 1) {
      const url = bilibiliVideoUrl(item.url);
      if (!url) { skipped += 1; continue; }
      if (page === 1) url.searchParams.delete("p");
      else url.searchParams.set("p", String(page));
      if (known.has(url.href)) { skipped += 1; continue; }
      known.add(url.href);
      next.push({ url: url.href, title: count > 1 ? `${item.title} · P${page}` : item.title, notes: [] });
      added += 1;
    }
  }
  return { next, added, skipped };
}
