import "@/i18n";
import { Editor } from "@tiptap/core";
import { waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { notesExtensions } from "./extensions";
import { markdownToTiptap } from "@/lib/markdownToTiptap";
import { tiptapToMarkdown } from "@/lib/tiptapToMarkdown";

vi.mock("@/lib/ipc", () => ({ ipc: { ai: { readNoteImage: vi.fn() } } }));

const DIAGRAM = JSON.stringify({
  kind: "flow",
  nodes: [
    { id: "a", label: "算梯度" },
    { id: "b", label: "更新参数" },
  ],
  edges: [{ from: "a", to: "b" }],
});

let editor: Editor | null = null;
afterEach(() => {
  editor?.destroy();
  editor = null;
});

function mount(markdown: string) {
  editor = new Editor({
    element: document.createElement("div"),
    extensions: notesExtensions(),
    content: markdownToTiptap(markdown),
  });
  return editor;
}

describe("笔记里的示意图块", () => {
  it("draws the diagram above its source, which only shows while the caret is inside", async () => {
    const current = mount(`开头一段。\n\n\`\`\`diagram\n${DIAGRAM}\n\`\`\`\n\n后面一段。`);
    const block = current.view.dom.querySelector<HTMLElement>(".ca-note-diagram")!;
    expect(block).not.toBeNull();
    await waitFor(() => expect(block.querySelector("figure[data-kind='flow']")).not.toBeNull());
    expect(block.querySelector("pre > code")?.className).toBe("language-diagram");
    expect(block.hasAttribute("data-editing")).toBe(false);

    let codePos = -1;
    current.state.doc.descendants((node, pos) => {
      if (node.type.name === "codeBlock") codePos = pos;
    });
    current.commands.setTextSelection(codePos + 2);
    expect(block.hasAttribute("data-editing")).toBe(true);
    current.commands.setTextSelection(1);
    expect(block.hasAttribute("data-editing")).toBe(false);
  });

  it("marks a diagram it cannot draw so the source stays visible", async () => {
    const current = mount('```diagram\n{"kind":"pie"}\n```');
    const block = current.view.dom.querySelector<HTMLElement>(".ca-note-diagram")!;
    expect(block.hasAttribute("data-invalid")).toBe(true);
    await waitFor(() => expect(block.textContent).toContain("这段示意图的格式不对"));
  });

  it("leaves other code blocks as plain pre/code and round-trips both as Markdown", () => {
    const markdown = `\`\`\`python\nprint(1)\n\`\`\`\n\n\`\`\`diagram\n${DIAGRAM}\n\`\`\``;
    const current = mount(markdown);
    const pres = current.view.dom.querySelectorAll("pre");
    expect(pres).toHaveLength(2);
    expect(pres[0].parentElement).toBe(current.view.dom);
    expect(pres[0].querySelector("code")?.className).toBe("language-python");
    expect(tiptapToMarkdown(current.getJSON())).toBe(markdown);
  });
});
