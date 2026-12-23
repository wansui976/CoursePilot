import { Extension } from "@tiptap/core";
import { PluginKey } from "@tiptap/pm/state";
import type { CourseConcept } from "@/lib/ipc";
import type { Video } from "@/lib/types";
import { displayTitle } from "@/lib/videoTitle";
import type { NoteLinkKind } from "./noteLinkNode";
import { menuSuggestion, type HandlersRef, type SuggestionMenuHandlers, type SuggestionMenuState } from "./suggestionMenu";

export interface NoteLinkItem {
  kind: NoteLinkKind;
  id: string;
  label: string;
  /** 第几讲 / 别名，列表里的第二行。 */
  hint: string;
}

export type NoteLinkPickerState = SuggestionMenuState<NoteLinkItem>;
export type NoteLinkPickerHandlers = SuggestionMenuHandlers<NoteLinkItem>;

const MAX_ITEMS = 8;
/** `[[` 后面最多认多长的字：再长多半是写别的东西用到了方括号。 */
const MAX_QUERY = 40;

const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, "");

/**
 * 候选：这门课的其他讲（按讲的先后）和知识点（名字、别名都认）。打了字就按「开头就对上」优先、
 * 再按「包含」排；没打字时先列讲，再列知识点。最多 8 个。
 */
export function noteLinkCandidates(
  query: string,
  videos: Pick<Video, "id" | "title">[],
  concepts: Pick<CourseConcept, "id" | "name" | "aliases">[],
  currentVideoId: string | null,
  lectureHint: (index: number) => string,
  conceptHint: string,
): NoteLinkItem[] {
  const q = normalize(query);
  const lectures: (NoteLinkItem & { names: string[] })[] = videos
    .map((video, index) => ({
      kind: "video" as const,
      id: video.id,
      label: displayTitle(video.title),
      hint: lectureHint(index + 1),
      names: [displayTitle(video.title), video.title],
    }))
    .filter((item) => item.id !== currentVideoId);
  const ideas = concepts.map((concept) => ({
    kind: "concept" as const,
    id: concept.id,
    label: concept.name,
    hint: concept.aliases?.length ? `${conceptHint} · ${concept.aliases.slice(0, 2).join("、")}` : conceptHint,
    names: [concept.name, ...(concept.aliases ?? [])],
  }));
  const all = [...lectures, ...ideas];
  if (!q) return all.slice(0, MAX_ITEMS).map(({ names: _names, ...item }) => item);
  const scored = all
    .map((item, order) => {
      const names = item.names.map(normalize);
      const score = names.some((name) => name === q)
        ? 0
        : names.some((name) => name.startsWith(q))
          ? 1
          : names.some((name) => name.includes(q))
            ? 2
            : -1;
      return { item, score, order };
    })
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => a.score - b.score || a.order - b.order);
  return scored.slice(0, MAX_ITEMS).map(({ item: { names: _names, ...item } }) => item);
}

export const noteLinkPluginKey = new PluginKey("noteLinkSuggestion");

/**
 * 打 `[[` 弹出候选，选了插一个笔记互链节点（后面带一个空格，接着打字）。
 * 只在主编辑器里用（历史预览不需要）；候选和弹层由 NotesPanel 经 `handlers` 接上。
 */
export const NoteLinkSuggestion = Extension.create<{ handlers: HandlersRef<NoteLinkItem> }>({
  name: "noteLinkSuggestion",

  addOptions() {
    return { handlers: { current: null } };
  },

  addProseMirrorPlugins() {
    return [
      menuSuggestion<NoteLinkItem>({
        editor: this.editor,
        pluginKey: noteLinkPluginKey,
        handlers: this.options.handlers,
        char: "[[",
        allowedPrefixes: null,
        // 自己认：光标前面是 `[[` 加不含方括号、换行的一小段字。
        findSuggestionMatch: ({ $position }) => {
          const parent = $position.parent;
          if (parent.type.spec.code) return null;
          const offset = $position.parentOffset;
          const before = parent.textBetween(Math.max(0, offset - MAX_QUERY - 2), offset, undefined, "￼");
          const match = new RegExp(`\\[\\[([^[\\]\\n\\ufffc]{0,${MAX_QUERY}})$`).exec(before);
          if (!match) return null;
          return {
            range: { from: $position.pos - match[0].length, to: $position.pos },
            query: match[1],
            text: match[0],
          };
        },
        command: ({ editor, range, props }) => {
          editor
            .chain()
            .focus()
            .insertContentAt(range, [
              { type: "noteLink", attrs: { kind: props.kind, id: props.id, label: props.label } },
              { type: "text", text: " " },
            ])
            .run();
        },
      }),
    ];
  },
});
