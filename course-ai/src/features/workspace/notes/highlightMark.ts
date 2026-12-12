import { Mark, markInputRule, markPasteRule, mergeAttributes } from "@tiptap/core";
import { highlightColor, type HighlightColor } from "@/lib/highlightColors";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    noteHighlight: {
      /** 给选中的字划上某种颜色；已经是这种颜色就保持。 */
      setHighlight: (color?: HighlightColor) => ReturnType;
      /** 有高亮就去掉，没有就划默认的黄色。 */
      toggleHighlight: (color?: HighlightColor) => ReturnType;
      unsetHighlight: () => ReturnType;
    };
  }
}

// `==字==`：两侧等号贴着字，`a == b` 这种比较式不算。
const INPUT_RE = /(?:^|\s)(==(?!\s)([^=]+?)(?<!\s)==)$/;
const PASTE_RE = /(?:^|\s)(==(?!\s)([^=]+?)(?<!\s)==)/g;

/** 笔记里自己划的高亮（背景色），颜色见 `lib/highlightColors`。存成 `<mark data-color>`。 */
export const HighlightMark = Mark.create({
  name: "highlight",

  addAttributes() {
    return {
      color: {
        default: "yellow",
        parseHTML: (element) => highlightColor(element.getAttribute("data-color")),
        renderHTML: (attributes) => ({ "data-color": highlightColor(attributes.color) }),
      },
    };
  },

  parseHTML() {
    return [{ tag: "mark" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["mark", mergeAttributes(HTMLAttributes, { class: "ca-mark" }), 0];
  },

  addCommands() {
    return {
      setHighlight:
        (color = "yellow") =>
        ({ commands }) =>
          commands.setMark(this.name, { color }),
      toggleHighlight:
        (color = "yellow") =>
        ({ commands }) =>
          commands.toggleMark(this.name, { color }),
      unsetHighlight:
        () =>
        ({ commands }) =>
          commands.unsetMark(this.name, { extendEmptyMarkRange: true }),
    };
  },

  addKeyboardShortcuts() {
    return { "Mod-Shift-h": () => this.editor.commands.toggleHighlight() };
  },

  addInputRules() {
    return [markInputRule({ find: INPUT_RE, type: this.type })];
  },

  addPasteRules() {
    return [markPasteRule({ find: PASTE_RE, type: this.type })];
  },
});
