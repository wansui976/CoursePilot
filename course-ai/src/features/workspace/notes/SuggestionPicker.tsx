import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { clampLeft } from "@/lib/safeInsets";

const GAP = 6;
const MARGIN = 8;

export interface SuggestionPickerItem {
  key: string;
  icon: ReactNode;
  label: string;
  /** 第二行的小字（第几讲、别名……）。 */
  hint?: string;
  /** 右边淡淡写的对应写法（`/` 命令的 Markdown 快捷写法）。 */
  shortcut?: string;
}

/**
 * 跟着光标的候选弹层（`[[` 链接、`/` 命令共用）：贴在光标下面（下面放不下就放上面，
 * 软键盘升起时按可见区算），方向键挑、回车 / Tab 选，点一下也行。选中的那行用中性底色。
 */
export function SuggestionPicker({
  rect,
  items,
  activeIndex,
  onHover,
  onChoose,
  label,
  empty,
  variant,
}: {
  rect: DOMRect | null;
  items: SuggestionPickerItem[];
  activeIndex: number;
  onHover: (index: number) => void;
  onChoose: (index: number) => void;
  label: string;
  /** 一个候选都没有时写的话；不给就整个弹层不出现。 */
  empty?: string;
  variant?: "commands";
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const box = ref.current;
    if (!box || !rect) return;
    const viewport = window.visualViewport;
    const viewTop = viewport?.offsetTop ?? 0;
    const viewHeight = viewport?.height ?? window.innerHeight;
    const width = box.offsetWidth;
    const height = box.offsetHeight;
    const left = clampLeft(rect.left, width, MARGIN);
    const below = rect.bottom + GAP;
    const fitsBelow = below + height <= viewTop + viewHeight - MARGIN;
    const top = fitsBelow ? below : Math.max(viewTop + MARGIN, rect.top - GAP - height);
    setPosition({ left, top });
  }, [rect, items.length]);

  // 当前那一行在可滚动的列表里看得见。
  useLayoutEffect(() => {
    ref.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex]);

  if (items.length === 0 && !empty) return null;

  return createPortal(
    <div
      ref={ref}
      className="ca-suggest"
      data-variant={variant}
      style={position ? { left: position.left, top: position.top } : { visibility: "hidden", left: 0, top: 0 }}
    >
      {items.length === 0 ? (
        <p className="ca-suggest-empty">{empty}</p>
      ) : (
        <ul role="listbox" aria-label={label}>
          {items.map((item, index) => (
            <li
              key={item.key}
              role="option"
              aria-selected={index === activeIndex}
              data-index={index}
              className="ca-suggest-option"
              onMouseEnter={() => onHover(index)}
              // 按下就选：不让编辑器先失焦（失焦会关掉候选）。
              onMouseDown={(event) => {
                event.preventDefault();
                onChoose(index);
              }}
            >
              <span className="ca-suggest-option-icon">{item.icon}</span>
              <span className="min-w-0 flex-1">
                <span className="ca-suggest-option-label">{item.label}</span>
                {item.hint && <span className="ca-suggest-option-hint">{item.hint}</span>}
              </span>
              {item.shortcut && <span className="ca-suggest-option-shortcut">{item.shortcut}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>,
    document.body,
  );
}
