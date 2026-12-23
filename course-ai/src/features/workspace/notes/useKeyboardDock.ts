import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { useKeyboardInset } from "@/lib/useKeyboardInset";

export function useKeyboardDock(rootRef: RefObject<HTMLDivElement | null>) {
  // 软键盘弹出时把格式条贴到键盘上沿（iOS 的 WKWebView 里 bottom: 0 在键盘后面）。
  // 量下笔记面板的位置和格式条高度：格式条变成 position: fixed 后要按面板宽度落位，
  // 再用一个等高的占位块顶住正文，免得它离开文档流时内容整体上跳。
  const keyboard = useKeyboardInset();
  const docked = keyboard > 0;
  const barRef = useRef<HTMLDivElement>(null);
  const [dock, setDock] = useState<{ left: number; width: number; height: number } | null>(null);
  const measureDock = useCallback(() => {
    const root = rootRef.current;
    const bar = barRef.current;
    if (!root || !bar) return;
    const rect = root.getBoundingClientRect();
    const left = Math.round(rect.left);
    const width = Math.round(rect.width);
    const height = bar.offsetHeight;
    // 值没变就返回原对象：这个 effect 每次渲染后都跑，不能自己把自己再触发一遍。
    setDock((prev) =>
      prev && prev.left === left && prev.width === width && prev.height === height
        ? prev
        : { left, width, height },
    );
  }, [rootRef]);
  // 每次渲染后都重量一次（只在键盘弹着时）。格式条要等笔记装载完才出现，
  // 只在 docked 变化时量会漏掉「先弹键盘、后出格式条」这一步，之后就再也量不到。
  useLayoutEffect(() => {
    if (docked) measureDock();
  });
  // 旋转、分栏宽度变化不会触发重渲染，另开监听主动重量。
  useEffect(() => {
    if (!docked) {
      setDock(null);
      return;
    }
    const viewport = window.visualViewport;
    window.addEventListener("resize", measureDock);
    viewport?.addEventListener("resize", measureDock);
    return () => {
      window.removeEventListener("resize", measureDock);
      viewport?.removeEventListener("resize", measureDock);
    };
  }, [docked, measureDock]);
  const dockStyle: CSSProperties | undefined =
    docked && dock
      ? {
          position: "fixed",
          left: dock.left,
          width: dock.width,
          bottom: keyboard,
          zIndex: 20,
        }
      : undefined;
  return { docked, barRef, dock, dockStyle };
}
