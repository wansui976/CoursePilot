import { Editor, type JSONContent } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { notesExtensions } from "./extensions";
import {
  FindReplace,
  clearFindTransaction,
  findMatches,
  readFind,
  replaceAllTransaction,
  replaceTransaction,
  searchTransaction,
  stepTransaction,
} from "./findReplace";
import { tiptapToMarkdown } from "@/lib/tiptapToMarkdown";

vi.mock("@/lib/ipc", () => ({ ipc: { ai: { readNoteImage: () => new Promise(() => {}) } } }));

let editor: Editor | null = null;
afterEach(() => {
  editor?.destroy();
  editor = null;
});

function mount(content: JSONContent[], onOpen = vi.fn()) {
  editor = new Editor({
    element: document.createElement("div"),
    extensions: [...notesExtensions(), FindReplace.configure({ onOpen })],
    content: { type: "doc", content },
  });
  return editor;
}

const para = (...content: JSONContent[]): JSONContent => ({ type: "paragraph", content });
const text = (value: string, marks?: JSONContent["marks"]): JSONContent => ({ type: "text", text: value, ...(marks ? { marks } : {}) });

describe("findMatches", () => {
  it("finds across marks inside a block, case-insensitively by default, but not across blocks or atoms", () => {
    const doc = mount([
      para(text("梯度"), text("下降", [{ type: "bold" }]), text("和 Gradient descent")),
      para(text("梯度")),
      para(text("下降 "), { type: "timestamp", attrs: { ms: 1000 } }, text("梯度下降")),
    ]).state.doc;
    const matches = findMatches(doc, "梯度下降");
    expect(matches).toHaveLength(2);
    expect(doc.textBetween(matches[0].from, matches[0].to)).toBe("梯度下降");
    expect(doc.textBetween(matches[1].from, matches[1].to)).toBe("梯度下降");
    expect(findMatches(doc, "gradient")).toHaveLength(1);
    expect(findMatches(doc, "gradient", true)).toHaveLength(0);
    expect(findMatches(doc, "")).toEqual([]);
  });
});

describe("查找 / 替换", () => {
  it("highlights every match, marks and selects the current one, and steps around", () => {
    const ed = mount([para(text("a b a")), para(text("a"))]);
    ed.commands.setTextSelection(3);
    ed.view.dispatch(searchTransaction(ed.state, "a"));
    let find = readFind(ed.state);
    expect(find.matches).toHaveLength(3);
    // 从光标往后找第一处。
    expect(find.current).toBe(1);
    expect(ed.state.selection.from).toBe(find.matches[1].from);
    expect(ed.view.dom.querySelectorAll(".ca-find-match")).toHaveLength(3);
    expect(ed.view.dom.querySelectorAll(".ca-find-current")).toHaveLength(1);

    ed.view.dispatch(stepTransaction(ed.state, 1)!);
    ed.view.dispatch(stepTransaction(ed.state, 1)!);
    expect(readFind(ed.state).current).toBe(0);
    ed.view.dispatch(stepTransaction(ed.state, -1)!);
    find = readFind(ed.state);
    expect(find.current).toBe(2);

    ed.view.dispatch(clearFindTransaction(ed.state));
    expect(readFind(ed.state).matches).toEqual([]);
    expect(ed.view.dom.querySelectorAll(".ca-find-match")).toHaveLength(0);
  });

  it("re-finds as the note is edited", () => {
    const ed = mount([para(text("cat"))]);
    ed.view.dispatch(searchTransaction(ed.state, "cat"));
    ed.commands.insertContentAt(ed.state.doc.content.size - 1, " cat");
    expect(readFind(ed.state).matches).toHaveLength(2);
  });

  it("replaces one at a time, keeping the formatting, then moves on", () => {
    const ed = mount([para(text("学习率", [{ type: "bold" }]), text("，学习率"))]);
    ed.commands.setTextSelection(1);
    ed.view.dispatch(searchTransaction(ed.state, "学习率"));
    ed.view.dispatch(replaceTransaction(ed.state, "步长")!);
    expect(tiptapToMarkdown(ed.getJSON())).toBe("**步长**，学习率");
    const find = readFind(ed.state);
    expect(find.matches).toHaveLength(1);
    expect(find.current).toBe(0);
    expect(ed.state.doc.textBetween(ed.state.selection.from, ed.state.selection.to)).toBe("学习率");
  });

  it("replaces all in one undo step", () => {
    const ed = mount([para(text("a-a")), para(text("A"))]);
    ed.view.dispatch(searchTransaction(ed.state, "a"));
    const result = replaceAllTransaction(ed.state, "bb")!;
    expect(result.count).toBe(3);
    ed.view.dispatch(result.tr);
    expect(tiptapToMarkdown(ed.getJSON())).toBe("bb-bb\n\nbb");
    ed.commands.undo();
    expect(tiptapToMarkdown(ed.getJSON())).toBe("a-a\n\nA");
  });

  // jsdom 不是 mac：Mod 就是 Ctrl。
  it("opens from the keyboard: Mod-f to find, Mod-h / Mod-Alt-f to replace", () => {
    const onOpen = vi.fn();
    const ed = mount([para(text("x"))], onOpen);
    const press = (key: string, init: KeyboardEventInit) =>
      ed.view.someProp("handleKeyDown", (handler) => handler(ed.view, new KeyboardEvent("keydown", { key, ...init })));
    press("f", { ctrlKey: true });
    expect(onOpen).toHaveBeenLastCalledWith(false);
    press("h", { ctrlKey: true });
    expect(onOpen).toHaveBeenLastCalledWith(true);
    onOpen.mockClear();
    press("f", { ctrlKey: true, altKey: true });
    expect(onOpen).toHaveBeenLastCalledWith(true);
  });
});
