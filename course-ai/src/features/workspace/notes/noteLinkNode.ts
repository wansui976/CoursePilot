import { mergeAttributes, Node } from "@tiptap/core";
import { noteLinkText } from "@/lib/videoTitle";

export type NoteLinkKind = "video" | "concept";

export interface NoteLinkAttrs {
  /** video：这门课的另一讲；concept：这门课的一个知识点。从 Markdown 转来的为空，按名字认。 */
  kind: NoteLinkKind | "";
  /** 讲 / 知识点的 id。从 Markdown（`[[名字]]`）转来的没有，点的时候按名字找。 */
  id: string | null;
  /** 链接上显示的名字（插入时的讲名 / 知识点名）。 */
  label: string;
}

/**
 * 笔记互链（`[[`）：行内原子节点，显示成名字。存成 Markdown 是 Obsidian 式的 `[[名字]]`，
 * 发到 Obsidian 照样是双链。点击由 NotesPanel 委托处理（打开那一讲 / 知识点页上的那个知识点）。
 */
export const NoteLinkNode = Node.create({
  name: "noteLink",
  inline: true,
  group: "inline",
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      kind: { default: "" },
      id: { default: null },
      label: { default: "" },
    };
  },

  parseHTML() {
    return [
      {
        tag: "span[data-note-link]",
        getAttrs: (element) => ({
          kind: element.getAttribute("data-note-link") ?? "",
          id: element.getAttribute("data-id") || null,
          label: element.textContent ?? "",
        }),
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const { kind, id } = node.attrs as NoteLinkAttrs;
    return [
      "span",
      mergeAttributes(
        { class: HTMLAttributes.class },
        { "data-note-link": kind || "", "data-id": id ?? "", class: "ca-note-link" },
      ),
      noteLinkText(node.attrs),
    ];
  },

  renderText({ node }) {
    return noteLinkText(node.attrs);
  },
});
