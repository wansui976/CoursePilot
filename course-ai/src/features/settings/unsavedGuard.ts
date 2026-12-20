import { createContext, useContext, useEffect, useId, useRef } from "react";

/** 设置里自带「保存」按钮的一块，没存的改动怎么存、怎么扔。 */
export type UnsavedActions = {
  /** 存好返回 true；存不了（报错已经写在那一块里）返回 false，设置页就不离开。 */
  save: () => Promise<boolean>;
  discard: () => void;
};

export type UnsavedEntry = { dirty: boolean; actions: () => UnsavedActions | null };

export type UnsavedRegistry = { set: (id: string, entry: UnsavedEntry | null) => void };

export const UnsavedGuardContext = createContext<UnsavedRegistry | null>(null);

/**
 * 有没存的改动时，换分类、关设置、系统返回都先问一句（和大模型那页同一个对话框）。
 * 在组件最上面调（早于任何提前 return），返回的 ref 在 save / discard 定义好之后赋值。
 */
export function useUnsavedGuard(dirty: boolean) {
  const registry = useContext(UnsavedGuardContext);
  const id = useId();
  const actionsRef = useRef<UnsavedActions | null>(null);
  useEffect(() => {
    registry?.set(id, { dirty, actions: () => actionsRef.current });
  }, [registry, id, dirty]);
  useEffect(() => () => registry?.set(id, null), [registry, id]);
  return actionsRef;
}
