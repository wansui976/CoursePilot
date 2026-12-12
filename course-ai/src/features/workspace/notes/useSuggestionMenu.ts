import { useRef, useState } from "react";
import type { SuggestionMenuHandlers, SuggestionMenuState } from "./suggestionMenu";

/**
 * 候选弹层的状态：扩展经 `handlersRef` 要候选、报状态、交方向键；组件读 `state` / `index` 画弹层。
 * 状态同时记在 ref 里：按键处理在编辑器的事件里同步跑，等不到 React 重画。
 */
export function useSuggestionMenu<T>(items: (query: string) => T[]) {
  const [state, setState] = useState<SuggestionMenuState<T> | null>(null);
  const [index, setIndex] = useState(0);
  const current = useRef<{ state: SuggestionMenuState<T> | null; index: number }>({ state: null, index: 0 });
  const handlersRef = useRef<SuggestionMenuHandlers<T> | null>(null);

  const select = (next: number) => {
    current.current = { ...current.current, index: next };
    setIndex(next);
  };

  handlersRef.current = {
    items,
    onState: (next) => {
      const previous = current.current;
      const keep = next && previous.state && previous.state.query === next.query ? previous.index : 0;
      current.current = { state: next, index: next ? Math.min(keep, Math.max(0, next.items.length - 1)) : 0 };
      setState(next);
      setIndex(current.current.index);
    },
    onKeyDown: (event) => {
      const { state: open, index: at } = current.current;
      if (!open || open.items.length === 0) return false;
      // 输入法还在拼字时，回车、方向键是给输入法的（上屏、选字），不是选候选。
      if (event.isComposing || event.keyCode === 229) return false;
      const count = open.items.length;
      if (event.key === "ArrowDown") return select((at + 1) % count), true;
      if (event.key === "ArrowUp") return select((at - 1 + count) % count), true;
      if (event.key === "Enter" || event.key === "Tab") {
        open.choose(open.items[at]);
        return true;
      }
      return false;
    },
  };

  return {
    state,
    index,
    handlersRef,
    hover: select,
    choose: (at: number) => {
      const open = current.current.state;
      if (open?.items[at]) open.choose(open.items[at]);
    },
  };
}
