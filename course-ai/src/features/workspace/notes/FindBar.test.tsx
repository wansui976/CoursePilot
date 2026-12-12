import "@/i18n";
import { Editor } from "@tiptap/core";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { notesExtensions } from "./extensions";
import { FindReplace, readFind } from "./findReplace";
import { FindBar } from "./FindBar";
import { tiptapToMarkdown } from "@/lib/tiptapToMarkdown";

vi.mock("@/lib/ipc", () => ({ ipc: { ai: { readNoteImage: () => new Promise(() => {}) } } }));

let editor: Editor | null = null;
afterEach(() => {
  editor?.destroy();
  editor = null;
});

function setup(withReplace = false, initialQuery = "") {
  editor = new Editor({
    element: document.createElement("div"),
    extensions: [...notesExtensions(), FindReplace],
    content: {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "偏差和方差，偏差" }] },
        { type: "paragraph", content: [{ type: "text", text: "方差" }] },
      ],
    },
  });
  const onClose = vi.fn();
  const view = render(
    <FindBar editor={editor} initialQuery={initialQuery} withReplace={withReplace} nonce={1} onClose={onClose} />,
  );
  return { editor, onClose, view };
}

describe("FindBar", () => {
  it("counts matches as you type, steps with Enter / Shift+Enter and closes with Esc", () => {
    const { editor, onClose } = setup();
    const input = screen.getByRole("searchbox", { name: "查找" });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "方差" } });
    expect(screen.getByText("1/2")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("2/2")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(screen.getByText("1/2")).toBeTruthy();
    fireEvent.change(input, { target: { value: "没有的词" } });
    expect(screen.getByText("没找到")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
    expect(readFind(editor.state).query).toBe("没有的词");
  });

  it("starts from the selected words and replaces all of them", () => {
    const { editor, view } = setup(true, "偏差");
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("偏差");
    fireEvent.change(screen.getByRole("textbox", { name: "替换为" }), { target: { value: "bias" } });
    fireEvent.click(screen.getByRole("button", { name: "全部替换" }));
    expect(tiptapToMarkdown(editor.getJSON())).toBe("bias和方差，bias\n\n方差");
    expect(screen.getByText("换了 2 处")).toBeTruthy();
    // 关掉以后去掉高亮。
    act(() => view.unmount());
    expect(readFind(editor.state).matches).toEqual([]);
  });

  it("hides replace until asked for", () => {
    setup();
    expect(screen.queryByRole("textbox", { name: "替换为" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "显示 / 收起替换" }));
    expect(screen.getByRole("textbox", { name: "替换为" })).toBeTruthy();
  });
});
