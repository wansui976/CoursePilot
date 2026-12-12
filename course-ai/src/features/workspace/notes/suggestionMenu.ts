import type { Editor, Range } from "@tiptap/core";
import type { PluginKey } from "@tiptap/pm/state";
import { Suggestion, type SuggestionOptions, type SuggestionProps } from "@tiptap/suggestion";

export interface SuggestionMenuState<T> {
  items: T[];
  query: string;
  rect: DOMRect | null;
  choose: (item: T) => void;
}

/** 面板交给扩展的几样东西：候选从哪来、弹层状态往哪送、方向键回车交给谁。 */
export interface SuggestionMenuHandlers<T> {
  items: (query: string) => T[];
  onState: (state: SuggestionMenuState<T> | null) => void;
  onKeyDown: (event: KeyboardEvent) => boolean;
}

export type HandlersRef<T> = { current: SuggestionMenuHandlers<T> | null };

/**
 * 一个「打几个字弹候选」的插件（`[[` 链接、`/` 命令），候选和弹层由面板经 `handlers` 接上。
 * 弹层贴在哪：插件按它画的那个装饰量位置；量不到（装饰还没画出来）就按光标处算。
 */
export function menuSuggestion<T>(options: {
  editor: Editor;
  pluginKey: PluginKey;
  char: string;
  handlers: HandlersRef<T>;
  command: (props: { editor: Editor; range: Range; props: T }) => void;
  findSuggestionMatch?: SuggestionOptions<T, T>["findSuggestionMatch"];
  allow?: SuggestionOptions<T, T>["allow"];
  allowedPrefixes?: string[] | null;
}) {
  const { handlers } = options;
  const caretRect = (props: SuggestionProps<T, T>): DOMRect | null => {
    try {
      const at = props.editor.view.coordsAtPos(props.range.to);
      return new DOMRect(at.left, at.top, 0, at.bottom - at.top);
    } catch {
      return null;
    }
  };
  const toState = (props: SuggestionProps<T, T>): SuggestionMenuState<T> => ({
    items: props.items,
    query: props.query,
    rect: props.clientRect?.() ?? caretRect(props),
    choose: (item) => props.command(item),
  });
  return Suggestion<T, T>({
    editor: options.editor,
    pluginKey: options.pluginKey,
    char: options.char,
    allowedPrefixes: options.allowedPrefixes,
    findSuggestionMatch: options.findSuggestionMatch,
    allow: options.allow,
    items: ({ query }) => handlers.current?.items(query) ?? [],
    command: options.command,
    render: () => ({
      onStart: (props) => handlers.current?.onState(toState(props)),
      onUpdate: (props) => handlers.current?.onState(toState(props)),
      onExit: () => handlers.current?.onState(null),
      onKeyDown: ({ event }) => {
        if (event.key === "Escape") return false;
        return handlers.current?.onKeyDown(event) ?? false;
      },
    }),
  });
}
