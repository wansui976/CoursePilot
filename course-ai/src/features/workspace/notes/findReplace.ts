import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export interface FindMatch {
  from: number;
  to: number;
}

export interface FindState {
  query: string;
  caseSensitive: boolean;
  matches: FindMatch[];
  /** 当前那一处（-1：没有）。 */
  current: number;
}

const EMPTY: FindState = { query: "", caseSensitive: false, matches: [], current: -1 };

/** 行内的公式、时间戳、链接这些整体节点在比对文字里占一个占位符，查找时跨不过去。 */
const ATOM = "￼";

/**
 * 在文档里找 `query`：逐个文字块（段落、标题、表格单元格里的段……）把字拼起来再找，
 * 所以一个词被加粗了一半也找得到；不跨块。默认不分大小写。
 */
export function findMatches(doc: PMNode, query: string, caseSensitive = false): FindMatch[] {
  if (!query) return [];
  const found: FindMatch[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    let text = "";
    const offsets: number[] = [];
    node.forEach((child, offset) => {
      const start = pos + 1 + offset;
      if (child.isText) {
        const value = child.text ?? "";
        for (let i = 0; i < value.length; i += 1) offsets.push(start + i);
        text += value;
      } else {
        offsets.push(start);
        text += ATOM;
      }
    });
    offsets.push(pos + 1 + node.content.size);
    let haystack = text;
    let needle = query;
    if (!caseSensitive) {
      const lower = text.toLowerCase();
      // 个别字符变小写后长度会变（土耳其语的 İ）：那样位置就对不上了，只好分大小写找。
      if (lower.length === text.length) {
        haystack = lower;
        needle = query.toLowerCase();
      }
    }
    let at = haystack.indexOf(needle);
    while (at >= 0) {
      found.push({ from: offsets[at], to: offsets[at + needle.length] });
      at = haystack.indexOf(needle, at + Math.max(needle.length, 1));
    }
    return false;
  });
  return found;
}

/** 光标之后（含光标处）的第一处，没有就绕回第一处。 */
function nearest(matches: FindMatch[], pos: number): number {
  if (!matches.length) return -1;
  const index = matches.findIndex((match) => match.from >= pos);
  return index < 0 ? 0 : index;
}

export const findPluginKey = new PluginKey<FindState>("notesFind");

type FindMeta =
  | { type: "search"; query: string; caseSensitive?: boolean }
  | { type: "goto"; index: number }
  | { type: "clear" };

function decorations(state: FindState, doc: PMNode): DecorationSet {
  if (!state.matches.length) return DecorationSet.empty;
  return DecorationSet.create(
    doc,
    state.matches.map((match, index) =>
      Decoration.inline(match.from, match.to, {
        class: index === state.current ? "ca-find-match ca-find-current" : "ca-find-match",
      }),
    ),
  );
}

/** 当前那处选中并滚进视野（焦点留在查找框里）。 */
function selectCurrent(tr: Transaction, state: FindState): Transaction {
  const match = state.matches[state.current];
  if (!match) return tr;
  return tr.setSelection(TextSelection.create(tr.doc, match.from, match.to)).scrollIntoView();
}

export function readFind(state: EditorState): FindState {
  return findPluginKey.getState(state) ?? EMPTY;
}

/** 开始 / 改查找词：从光标处往后找第一处，选中它。 */
export function searchTransaction(state: EditorState, query: string, caseSensitive = false): Transaction {
  const tr = state.tr.setMeta(findPluginKey, { type: "search", query, caseSensitive } satisfies FindMeta);
  const matches = findMatches(state.doc, query, caseSensitive);
  const current = nearest(matches, state.selection.from);
  return selectCurrent(tr, { query, caseSensitive, matches, current });
}

/** 下一处 / 上一处（绕圈）。 */
export function stepTransaction(state: EditorState, direction: 1 | -1): Transaction | null {
  const find = readFind(state);
  if (!find.matches.length) return null;
  const index = (find.current + direction + find.matches.length) % find.matches.length;
  const tr = state.tr.setMeta(findPluginKey, { type: "goto", index } satisfies FindMeta);
  return selectCurrent(tr, { ...find, current: index });
}

/** 把当前那处换掉，再跳到后面一处。 */
export function replaceTransaction(state: EditorState, replacement: string): Transaction | null {
  const find = readFind(state);
  const match = find.matches[find.current];
  if (!match) return null;
  const tr = replacement
    ? state.tr.insertText(replacement, match.from, match.to)
    : state.tr.delete(match.from, match.to);
  const after = tr.mapping.map(match.to);
  const matches = findMatches(tr.doc, find.query, find.caseSensitive);
  const next = { ...find, matches, current: nearest(matches, after) };
  tr.setMeta(findPluginKey, { type: "search", query: find.query, caseSensitive: find.caseSensitive } satisfies FindMeta);
  return selectCurrent(tr, next);
}

/** 全部换掉（一次撤销就全退回去）。返回换了几处。 */
export function replaceAllTransaction(state: EditorState, replacement: string): { tr: Transaction; count: number } | null {
  const find = readFind(state);
  if (!find.matches.length) return null;
  const tr = state.tr;
  for (const match of [...find.matches].reverse()) {
    if (replacement) tr.insertText(replacement, match.from, match.to);
    else tr.delete(match.from, match.to);
  }
  tr.setMeta(findPluginKey, { type: "search", query: find.query, caseSensitive: find.caseSensitive } satisfies FindMeta);
  return { tr, count: find.matches.length };
}

export function clearFindTransaction(state: EditorState): Transaction {
  return state.tr.setMeta(findPluginKey, { type: "clear" } satisfies FindMeta);
}

/**
 * 笔记里查找 / 替换（借鉴 Vditor、MarkText 的查找替换栏）：找到的每处画一层中性淡底，
 * 当前那处深一档并选中、滚进视野。正文改了就重新找。界面在 NotesPanel 的 FindBar 里。
 */
export const FindReplace = Extension.create<{ onOpen: (replace: boolean) => void }>({
  name: "findReplace",

  addOptions() {
    return { onOpen: () => {} };
  },

  addKeyboardShortcuts() {
    return {
      "Mod-f": () => {
        this.options.onOpen(false);
        return true;
      },
      // macOS 上 ⌘H 是「隐藏应用」，替换用 ⌘⌥F；其余系统 Ctrl+H。
      "Mod-h": () => {
        this.options.onOpen(true);
        return true;
      },
      "Mod-Alt-f": () => {
        this.options.onOpen(true);
        return true;
      },
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin<FindState>({
        key: findPluginKey,
        state: {
          init: () => EMPTY,
          apply(tr, value, _old, next) {
            const meta = tr.getMeta(findPluginKey) as FindMeta | undefined;
            if (meta?.type === "clear") return EMPTY;
            if (meta?.type === "search") {
              const matches = findMatches(next.doc, meta.query, meta.caseSensitive ?? false);
              const selected = matches.findIndex(
                (match) => match.from === next.selection.from && match.to === next.selection.to,
              );
              return {
                query: meta.query,
                caseSensitive: meta.caseSensitive ?? false,
                matches,
                current: selected >= 0 ? selected : nearest(matches, next.selection.from),
              };
            }
            if (meta?.type === "goto") return { ...value, current: meta.index };
            if (!value.query || !tr.docChanged) return value;
            // 正文改了：重新找，当前那处尽量留在原来附近。
            const matches = findMatches(next.doc, value.query, value.caseSensitive);
            const anchor = value.matches[value.current];
            const current = anchor ? nearest(matches, tr.mapping.map(anchor.from)) : nearest(matches, 0);
            return { ...value, matches, current };
          },
        },
        props: {
          decorations(state) {
            return decorations(readFind(state), state.doc);
          },
        },
      }),
    ];
  },
});
