import { Extension } from "@tiptap/core";
import type { JSONContent } from "@tiptap/core";
import { formatMs } from "@/lib/time";
import { markdownToTiptap } from "@/lib/markdownToTiptap";
import { tiptapToMarkdown } from "@/lib/tiptapToMarkdown";
import { noteLinkText } from "@/lib/videoTitle";

/** 笔记的 Markdown 源码（和导出、发 Obsidian 同一种写法）。 */
export function docToSource(doc: JSONContent): string {
  return tiptapToMarkdown(doc);
}

function walk(node: JSONContent, visit: (node: JSONContent) => void) {
  visit(node);
  for (const child of node.content ?? []) walk(child, visit);
}

/**
 * 改过的源码转回编辑器文档。Markdown 记不下的几样按原来那篇补回去：
 * `[[名字]]` 补回链到的讲 / 知识点（按名字，原来那篇里有同名链接才补），
 * 图片补回原图尺寸（按地址，加载前好按比例占位），时间戳补回不到一秒的零头（按写出来的样子）。
 */
export function sourceToDoc(source: string, previous: JSONContent): JSONContent {
  const links = new Map<string, { kind: string; id: string }>();
  const images = new Map<string, { width: unknown; height: unknown }>();
  const stamps = new Map<string, number>();
  walk(previous, (node) => {
    const attrs = node.attrs ?? {};
    if (node.type === "noteLink" && attrs.id && !links.has(noteLinkText(attrs))) {
      links.set(noteLinkText(attrs), { kind: String(attrs.kind), id: String(attrs.id) });
    } else if (node.type === "image" && typeof attrs.src === "string" && !images.has(attrs.src)) {
      images.set(attrs.src, { width: attrs.width ?? null, height: attrs.height ?? null });
    } else if (node.type === "timestamp") {
      const ms = Number(attrs.ms ?? 0);
      const label = formatMs(ms);
      if (!stamps.has(label)) stamps.set(label, ms);
    }
  });
  const doc = markdownToTiptap(source) as JSONContent;
  walk(doc, (node) => {
    const attrs = node.attrs;
    if (!attrs) return;
    if (node.type === "noteLink" && !attrs.id) {
      const target = links.get(String(attrs.label));
      if (target) node.attrs = { ...attrs, ...target };
    } else if (node.type === "image" && typeof attrs.src === "string") {
      const size = images.get(attrs.src);
      if (size) node.attrs = { ...attrs, ...size };
    } else if (node.type === "timestamp") {
      const ms = stamps.get(formatMs(Number(attrs.ms ?? 0)));
      if (ms != null) node.attrs = { ...attrs, ms };
    }
  });
  return doc;
}

/** Ctrl/⌘+/ 切到源码（源码框里再按一次切回来，见 MarkdownSource）。 */
export const SourceModeShortcut = Extension.create<{ onToggle: () => void }>({
  name: "sourceModeShortcut",
  addOptions() {
    return { onToggle: () => {} };
  },
  addKeyboardShortcuts() {
    return {
      "Mod-/": () => {
        this.options.onToggle();
        return true;
      },
    };
  },
});
