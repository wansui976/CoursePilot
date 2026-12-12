import { Editor, type JSONContent } from "@tiptap/core";
import { waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { notesExtensions } from "./extensions";
import { SLASH_KEYWORDS, SlashCommands, slashMatches, type SlashCommand } from "./slashCommands";
import type { SuggestionMenuHandlers, SuggestionMenuState } from "./suggestionMenu";
import { tiptapToMarkdown } from "@/lib/tiptapToMarkdown";

vi.mock("@/lib/ipc", () => ({ ipc: { ai: { readNoteImage: vi.fn() } } }));

const last = <T,>(list: T[]): T | undefined => list[list.length - 1];

function commands(spy = vi.fn()): SlashCommand[] {
  const make = (id: SlashCommand["id"], label: string, run?: SlashCommand["run"]): SlashCommand => ({
    id,
    label,
    keywords: SLASH_KEYWORDS[id],
    run: run ?? ((editor) => spy(id, editor)),
  });
  return [
    make("h1", "一级标题", (editor) => editor.chain().focus().setHeading({ level: 1 }).run()),
    make("h2", "二级标题"),
    make("bullet", "无序列表"),
    make("math", "公式"),
    make("table", "插入表格"),
    make("divider", "分割线", (editor) => editor.chain().focus().setHorizontalRule().run()),
    make("stamp", "时间戳"),
  ];
}

describe("slashMatches", () => {
  it("lists everything before you type, in the given order", () => {
    expect(slashMatches("", commands()).map((command) => command.id)).toEqual([
      "h1",
      "h2",
      "bullet",
      "math",
      "table",
      "divider",
      "stamp",
    ]);
  });

  it("matches names first, then English / pinyin keywords, then names containing the text", () => {
    expect(slashMatches("二级", commands()).map((command) => command.id)).toEqual(["h2"]);
    expect(slashMatches("bt", commands()).map((command) => command.id)).toEqual(["h1", "h2"]);
    expect(slashMatches("gs", commands()).map((command) => command.id)).toEqual(["math"]);
    expect(slashMatches("Table", commands()).map((command) => command.id)).toEqual(["table"]);
    expect(slashMatches("表格", commands()).map((command) => command.id)).toEqual(["table"]);
    expect(slashMatches("标题", commands()).map((command) => command.id)).toEqual(["h1", "h2"]);
    expect(slashMatches("zzz", commands())).toEqual([]);
  });
});

describe("/ 命令菜单", () => {
  let editor: Editor | null = null;
  afterEach(() => {
    editor?.destroy();
    editor = null;
  });

  function mount(content: JSONContent[], spy = vi.fn()) {
    const states: (SuggestionMenuState<SlashCommand> | null)[] = [];
    const handlers: { current: SuggestionMenuHandlers<SlashCommand> | null } = {
      current: {
        items: (query) => slashMatches(query, commands(spy)),
        onState: (state) => states.push(state),
        onKeyDown: () => false,
      },
    };
    editor = new Editor({
      element: document.createElement("div"),
      extensions: [...notesExtensions(), SlashCommands.configure({ handlers })],
      content: { type: "doc", content },
    });
    return { editor, states, spy };
  }

  it("opens at the start of a line, filters as you type and runs the command in place of /text", async () => {
    const { editor, states } = mount([{ type: "paragraph" }]);
    editor.commands.focus("start");
    editor.commands.insertContent("/bt");
    await waitFor(() => expect(last(states)?.query).toBe("bt"));
    const state = last(states)!;
    expect(state.items.map((command) => command.id)).toEqual(["h1", "h2"]);
    state.choose(state.items[0]);
    expect(editor.getJSON().content?.[0]).toEqual({ type: "heading", attrs: { level: 1 } });
    expect(last(states)).toBeNull();
  });

  it("opens after a space but not in the middle of a word or a fraction", async () => {
    const { editor, states } = mount([{ type: "paragraph", content: [{ type: "text", text: "1" }] }]);
    editor.commands.focus("end");
    editor.commands.insertContent("/2");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(states.filter(Boolean)).toEqual([]);
    editor.commands.insertContent(" /fgx");
    await waitFor(() => expect(last(states)?.query).toBe("fgx"));
    last(states)!.choose(last(states)!.items[0]);
    // 「/fgx」前面那个空格是自己打的，留着。
    expect(tiptapToMarkdown(editor.getJSON())).toBe("1/2 \n\n---");
  });

  it("does not open inside a code block", async () => {
    const { editor, states } = mount([{ type: "codeBlock", content: [{ type: "text", text: "a" }] }]);
    editor.commands.setTextSelection(2);
    editor.commands.insertContent(" /usr");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(states.filter(Boolean)).toEqual([]);
  });

  it("hands the editor to commands the panel implements (timestamp, screenshot, formula)", async () => {
    const spy = vi.fn();
    const { editor, states } = mount([{ type: "paragraph" }], spy);
    editor.commands.focus("start");
    editor.commands.insertContent("/sj");
    await waitFor(() => expect(last(states)?.query).toBe("sj"));
    last(states)!.choose(last(states)!.items[0]);
    expect(spy).toHaveBeenCalledWith("stamp", editor);
    expect(editor.getText()).toBe("");
  });
});

describe("打 $…$ 变成公式", () => {
  let editor: Editor | null = null;
  afterEach(() => {
    editor?.destroy();
    editor = null;
  });

  function typeIn(text: string, start = "") {
    editor = new Editor({
      element: document.createElement("div"),
      extensions: notesExtensions(),
      content: { type: "doc", content: [{ type: "paragraph", content: start ? [{ type: "text", text: start }] : [] }] },
    });
    editor.commands.focus("end");
    // 逐字打，走真打字的那条路（handleTextInput，没规则接手才插进去）：输入规则只看刚打的
    // 那个字前面的文字。不用 insertContent 的 applyInputRules：那条模拟路径每个带输入规则的
    // 扩展各排一个定时器，公式规则把文档缩短后，其余定时器拿着旧位置会越界。
    const view = editor.view;
    for (const char of text) {
      const { from, to } = view.state.selection;
      const insert = () => view.state.tr.insertText(char, from, to);
      const handled = view.someProp("handleTextInput", (handle) => handle(view, from, to, char, insert));
      if (!handled) view.dispatch(insert());
    }
    return (editor.getJSON().content?.[0]?.content ?? []) as JSONContent[];
  }

  it("turns $x^2$ into an inline formula when the closing $ is typed", () => {
    const inline = typeIn("面积 $\\pi r^2$ 平方");
    expect(inline.map((node) => node.type)).toEqual(["text", "math", "text"]);
    expect(inline[1].attrs).toEqual({ latex: "\\pi r^2", display: false });
  });

  it("turns a line of $$…$$ into a display formula", () => {
    const inline = typeIn("$$E = mc^2$$");
    expect(inline).toEqual([{ type: "math", attrs: { latex: "E = mc^2", display: true } }]);
  });

  it("leaves prices, escaped dollars and US$ alone", () => {
    for (const text of ["$5 和 $10", "\\$5\\$", "US$5US$"]) {
      expect(typeIn(text).map((node) => node.type)).toEqual(["text"]);
      editor?.destroy();
    }
    editor = null;
  });
});
