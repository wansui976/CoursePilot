import type { JSONContent } from "@tiptap/core";
import type { OnlineVideo } from "@/lib/ipc";
import { markdownToTiptap } from "@/lib/markdownToTiptap";
import { bilibiliVideoUrl } from "@/lib/sourceUrl";
import { formatMs } from "@/lib/time";
import type { BilibiliFavoriteMedia } from "@/lib/types";

/** B 站在线学习的列表在 React Query 里的键（对话框、收藏夹导入、笔记页的并入提示共用）。 */
export const onlineStudyQuery = (courseId: string) => ["onlineStudy", courseId] as const;

export const favoritePageCount = (item: BilibiliFavoriteMedia) =>
  Math.max(1, Math.min(1000, Math.trunc(item.page_count || 1)));

/** 收藏夹里选中的视频展开成一 P 一条链接；多 P 的名字后面写「· P2」。不是 B 站视频的丢掉。 */
export function favoriteOnlineLinks(items: BilibiliFavoriteMedia[]) {
  const links: { url: string; title: string }[] = [];
  for (const item of items) {
    const count = favoritePageCount(item);
    for (let page = 1; page <= count; page += 1) {
      const url = bilibiliVideoUrl(item.url);
      if (!url) continue;
      if (page === 1) url.searchParams.delete("p");
      else url.searchParams.set("p", String(page));
      links.push({ url: url.href, title: count > 1 ? `${item.title} · P${page}` : item.title });
    }
  }
  return links;
}

/** 同一个 B 站视频（分 P）的比较键：BV 号 + 分 P。用来认出「在线学习里存过、后来下载了」的那一讲。 */
export function bilibiliVideoKey(value: string | null | undefined): string | null {
  if (!value) return null;
  const url = bilibiliVideoUrl(value);
  if (!url) return null;
  const bv = url.pathname.slice("/video/".length);
  return `${bv}:${url.searchParams.get("p") ?? "1"}`;
}

const noteLine = (text: string) => text.replace(/\s*\n\s*/g, " ");

/** 并进笔记时写在这一讲笔记末尾的一节。时间写成 [mm:ss]：下载下来的就是同一个视频（同一 P），点了跳到同一秒。 */
export function onlineNotesMarkdown(heading: string, entry: Pick<OnlineVideo, "notes">): string {
  const lines = entry.notes.map((note) => `- [${formatMs(note.ms)}] ${noteLine(note.text)}`);
  return `## ${heading}\n\n${lines.join("\n")}\n`;
}

/** 文档里的字连成一串、去掉空白（时间戳、公式这类原子节点不算字，两边一样就能比）。 */
function compactText(node: { text?: string; content?: unknown[] }): string {
  let out = node.text?.replace(/\s+/g, "") ?? "";
  for (const child of node.content ?? []) out += compactText(child as JSONContent);
  return out;
}

/**
 * 这一讲笔记里还没有的那几条在线笔记写成的一节；都已经在了返回 null。
 * 并进笔记（手动点或自动复制）都走这个：另一台设备、同一台上重复触发，都不会把同几条再接一遍。
 * 按这条笔记的字在不在笔记里认（先按笔记的写法转一遍，加粗、链接这些记号不碍事），不看时间。
 */
export function onlineNotesToAppend(
  heading: string,
  entry: Pick<OnlineVideo, "notes">,
  document: JSONContent,
): string | null {
  const existing = compactText(document);
  const missing = entry.notes.filter((note) => {
    const text = compactText(markdownToTiptap(noteLine(note.text)) as JSONContent);
    return text !== "" && !existing.includes(text);
  });
  return missing.length > 0 ? onlineNotesMarkdown(heading, { notes: missing }) : null;
}
