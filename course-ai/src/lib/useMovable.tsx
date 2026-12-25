import { useCallback, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * 同一个组件按状态换到页面上的另一处，而不重挂：内部状态（开着的菜单、对话框、正在跑的导入）都留着。
 * 组件一直渲染进一个不变的容器里，`slot` 挂在哪个元素上，容器就搬到哪个元素里。
 */
export function useMovable() {
  const [host] = useState(() => {
    const element = document.createElement("div");
    element.style.display = "contents";
    return element;
  });
  const slot = useCallback(
    (place: HTMLElement | null) => {
      place?.appendChild(host);
    },
    [host],
  );
  const render = useCallback((children: ReactNode) => createPortal(children, host), [host]);
  return { slot, render };
}
