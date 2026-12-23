import { useState } from "react";
import type { InkStroke, SlideInkPage } from "@/lib/ipc";
import { applyInkOp, MAX_PAGE_BYTES, pageBytes, strokeBytes, type InkOp } from "@/lib/ink";
import type { SlideInk } from "./useSlideInk";

/** 一处的撤销记录：开着时各处各记各的，关掉就没了。 */
interface History {
  undo: InkOp[];
  redo: InkOp[];
}

const NO_HISTORY: History = { undo: [], redo: [] };

/**
 * 在一处（一页课件、暂停的那一刻）写字、擦、撤销重做。课件大图和暂停的画面共用。
 * 事件里一律现取笔迹：一笔接一笔写得很快时，渲染时那份可能晚一拍。
 */
export function useInkEditor(
  ink: SlideInk,
  place: {
    /** 换一处，撤销记录和「写满了」都跟着换。 */
    key: string | number;
    /** 此刻在这里的几份笔迹（擦得到的）。 */
    pages: () => SlideInkPage[];
    /** 新写的那笔进哪一份；没有就照 `blank` 新建。 */
    target: (pages: SlideInkPage[]) => SlideInkPage | undefined;
    blank: () => Omit<SlideInkPage, "id" | "strokes"> | null;
  },
) {
  const { update } = ink;
  const [histories, setHistories] = useState<Map<string | number, History>>(() => new Map());
  const [fullAt, setFullAt] = useState<string | number | null>(null);
  const history = histories.get(place.key) ?? NO_HISTORY;

  function record(next: (history: History) => History) {
    setHistories((all) => new Map(all).set(place.key, next(all.get(place.key) ?? NO_HISTORY)));
  }

  function run(op: InkOp) {
    update((all) => applyInkOp(all, op));
    record((h) => ({ undo: [...h.undo, op], redo: [] }));
  }

  /** 收下一笔；写满了、还不知道写在哪就不收。 */
  function addStroke(stroke: InkStroke): boolean {
    const target = place.target(place.pages());
    if (pageBytes(target?.strokes ?? []) + strokeBytes(stroke) > MAX_PAGE_BYTES) {
      setFullAt(place.key);
      return false;
    }
    let pageId = target?.id;
    if (!pageId) {
      const blank = place.blank();
      if (!blank) return false;
      const fresh: SlideInkPage = { ...blank, id: crypto.randomUUID(), strokes: [] };
      pageId = fresh.id;
      update((all) => [...all, fresh]);
    }
    run({ added: [{ pageId, stroke }], removed: [] });
    return true;
  }

  function erase(ids: string[]) {
    const gone = new Set(ids);
    const removed: InkOp["removed"] = [];
    for (const page of place.pages()) {
      for (const stroke of page.strokes) if (gone.has(stroke.id)) removed.push({ pageId: page.id, stroke });
    }
    if (removed.length === 0) return;
    setFullAt(null);
    run({ added: [], removed });
  }

  function undo() {
    const op = history.undo[history.undo.length - 1];
    if (!op) return;
    update((all) => applyInkOp(all, op, true));
    record((h) => ({ undo: h.undo.slice(0, -1), redo: [...h.redo, op] }));
    setFullAt(null);
  }

  function redo() {
    const op = history.redo[history.redo.length - 1];
    if (!op) return;
    update((all) => applyInkOp(all, op));
    record((h) => ({ undo: [...h.undo, op], redo: h.redo.slice(0, -1) }));
  }

  /** Ctrl/⌘+Z 撤销、加 Shift 或 Ctrl+Y 重做；是这几个键就处理掉、回真。 */
  function onHistoryKey(event: React.KeyboardEvent): boolean {
    if (!event.metaKey && !event.ctrlKey) return false;
    const key = event.key.toLowerCase();
    if (key !== "z" && key !== "y") return false;
    event.preventDefault();
    if (key === "z" && !event.shiftKey) undo();
    else redo();
    return true;
  }

  return {
    addStroke,
    erase,
    undo,
    redo,
    onHistoryKey,
    canUndo: history.undo.length > 0,
    canRedo: history.redo.length > 0,
    /** 刚才那笔没收下：这里写满了。 */
    full: fullAt === place.key,
    clearFull: () => setFullAt(null),
  };
}
