import { Extension, type Editor } from "@tiptap/core";
import { PluginKey } from "@tiptap/pm/state";
import { menuSuggestion, type HandlersRef } from "./suggestionMenu";

export type SlashCommandId =
  | "h1"
  | "h2"
  | "h3"
  | "bullet"
  | "ordered"
  | "task"
  | "quote"
  | "code"
  | "math"
  | "table"
  | "divider"
  | "stamp"
  | "frame"
  | "region"
  | "link";

export interface SlashCommand {
  id: SlashCommandId;
  label: string;
  /** 另外认的写法：英文名、拼音、拼音首字母。 */
  keywords: string[];
  /** 对应的 Markdown 快捷写法，菜单右边淡淡写一下。 */
  shortcut?: string;
  run: (editor: Editor) => void;
}

/** 每个命令另外认的写法（英文、拼音、拼音首字母），输入法没切过来也找得到。 */
export const SLASH_KEYWORDS: Record<SlashCommandId, string[]> = {
  h1: ["h1", "heading", "title", "biaoti", "bt"],
  h2: ["h2", "heading", "title", "biaoti", "bt"],
  h3: ["h3", "heading", "title", "biaoti", "bt"],
  bullet: ["ul", "bullet", "list", "liebiao", "lb", "wuxu", "wx"],
  ordered: ["ol", "ordered", "number", "list", "liebiao", "lb", "youxu", "yx"],
  task: ["todo", "task", "check", "daiban", "db"],
  quote: ["quote", "blockquote", "yinyong", "yy"],
  code: ["code", "daima", "dm"],
  math: ["math", "latex", "formula", "gongshi", "gs"],
  table: ["table", "biaoge", "bg"],
  divider: ["hr", "divider", "line", "fengexian", "fgx"],
  stamp: ["time", "timestamp", "stamp", "shijian", "sj", "jiyibi", "jyb"],
  frame: ["screenshot", "frame", "capture", "jietu", "jt"],
  region: ["crop", "region", "screenshot", "kuangxuan", "kx", "jietu", "jt"],
  link: ["link", "wiki", "lianjie", "lj", "zhishidian", "zsd"],
};

const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, "");

/**
 * 按打的字挑命令：名字开头对上 > 另外的写法开头对上 > 名字里包含。没打字时全列，按给的顺序。
 */
export function slashMatches(query: string, commands: SlashCommand[]): SlashCommand[] {
  const q = normalize(query);
  if (!q) return commands;
  return commands
    .map((command, order) => {
      const label = normalize(command.label);
      const score = label.startsWith(q)
        ? 0
        : command.keywords.some((word) => word.startsWith(q))
          ? 1
          : label.includes(q)
            ? 2
            : -1;
      return { command, score, order };
    })
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => a.score - b.score || a.order - b.order)
    .map((entry) => entry.command);
}

export const slashPluginKey = new PluginKey("slashCommands");

/**
 * 行首或空格后打 `/` 弹出命令菜单（借鉴 Vditor / MarkText / Notion）：标题、列表、引用、代码块、
 * 公式、表格、分割线、时间戳、截图、链到另一讲。选了先删掉「/字」再执行。代码块里不弹。
 * 命令由 NotesPanel 经 `handlers` 给（截图、时间戳要用到播放器和面板里的东西）。
 */
export const SlashCommands = Extension.create<{ handlers: HandlersRef<SlashCommand> }>({
  name: "slashCommands",

  addOptions() {
    return { handlers: { current: null } };
  },

  addProseMirrorPlugins() {
    return [
      menuSuggestion<SlashCommand>({
        editor: this.editor,
        pluginKey: slashPluginKey,
        handlers: this.options.handlers,
        char: "/",
        allow: ({ state, range }) => !state.doc.resolve(range.from).parent.type.spec.code,
        command: ({ editor, range, props }) => {
          editor.chain().focus().deleteRange(range).run();
          props.run(editor);
        },
      }),
    ];
  },
});
