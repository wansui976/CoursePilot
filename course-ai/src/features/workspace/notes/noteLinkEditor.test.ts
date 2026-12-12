import "@/i18n";
import { Editor, type JSONContent } from "@tiptap/core";
import { waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { notesExtensions } from "./extensions";
import { NoteLinkSuggestion, type NoteLinkPickerHandlers, type NoteLinkPickerState } from "./noteLinkSuggestion";
import { tiptapToMarkdown } from "@/lib/tiptapToMarkdown";

vi.mock("@/lib/ipc", () => ({ ipc: { ai: { readNoteImage: vi.fn() } } }));

let editor: Editor | null = null;
const last = <T,>(list: T[]): T | undefined => list[list.length - 1];
afterEach(() => {
  editor?.destroy();
  editor = null;
});

function mount() {
  const states: (NoteLinkPickerState | null)[] = [];
  const handlers: { current: NoteLinkPickerHandlers | null } = {
    current: {
      items: (query) =>
        [
          { kind: "video" as const, id: "v2", label: "梯度下降", hint: "第 2 讲" },
          { kind: "concept" as const, id: "c1", label: "反向传播", hint: "知识点" },
        ].filter((item) => item.label.includes(query)),
      onState: (state) => states.push(state),
      onKeyDown: () => false,
    },
  };
  editor = new Editor({
    element: document.createElement("div"),
    extensions: [...notesExtensions(), NoteLinkSuggestion.configure({ handlers })],
    content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "先看" }] }] },
  });
  editor.commands.focus("end");
  return { editor, states };
}

describe("笔记互链：在编辑器里打 [[", () => {
  it("offers candidates as you type and inserts a link node followed by a space", async () => {
    const { editor, states } = mount();
    editor.commands.insertContent("[[梯");
    // 候选是异步取的（插件 await items）。
    await waitFor(() => expect(last(states)?.query).toBe("梯"));
    const state = last(states);
    expect(state?.query).toBe("梯");
    expect(state?.items.map((item: { id: string }) => item.id)).toEqual(["v2"]);

    state!.choose(state!.items[0]);
    const inline: JSONContent[] = editor.getJSON().content?.[0]?.content ?? [];
    expect(inline.map((node) => node.type)).toEqual(["text", "noteLink", "text"]);
    expect(inline[1].attrs).toEqual({ kind: "video", id: "v2", label: "梯度下降" });
    expect(inline[2].text).toBe(" ");
    expect(tiptapToMarkdown(editor.getJSON())).toBe("先看[[梯度下降]]");
    // 选完就收起。
    expect(last(states)).toBeNull();
  });

  it("renders the link as one clickable span that reads as its name", () => {
    const { editor } = mount();
    editor.commands.insertContent({ type: "noteLink", attrs: { kind: "concept", id: "c1", label: "反向传播" } });
    const span = editor.view.dom.querySelector<HTMLElement>("[data-note-link]")!;
    expect(span.dataset.noteLink).toBe("concept");
    expect(span.dataset.id).toBe("c1");
    expect(span.textContent).toBe("反向传播");
    expect(editor.getText()).toBe("先看反向传播");
  });

  it("does not open the picker inside a code block", async () => {
    const { editor, states } = mount();
    editor.commands.setContent({
      type: "doc",
      content: [{ type: "codeBlock", content: [{ type: "text", text: "a" }] }],
    });
    // 光标放在代码块里 "a" 后面（末尾还会自动补一个空段落，focus("end") 会落到那里）。
    editor.commands.setTextSelection(2);
    expect(editor.state.selection.$from.parent.type.name).toBe("codeBlock");
    editor.commands.insertContent("[[x");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(states.filter(Boolean)).toHaveLength(0);
  });
});
