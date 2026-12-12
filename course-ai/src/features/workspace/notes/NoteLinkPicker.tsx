import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { FileText, Lightbulb } from "lucide-react";
import type { NoteLinkItem, NoteLinkPickerState } from "./noteLinkSuggestion";

const GAP = 6;
const MARGIN = 8;

/**
 * `[[` 的候选弹层：贴在光标下面（下面放不下就放上面，软键盘升起时按可见区算），
 * 方向键挑、回车 / Tab 选，点一下也行。选中的那行用中性底色。
 */
export function NoteLinkPicker({
  state,
  activeIndex,
  onHover,
}: {
  state: NoteLinkPickerState;
  activeIndex: number;
  onHover: (index: number) => void;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const box = ref.current;
    const rect = state.rect;
    if (!box || !rect) return;
    const viewport = window.visualViewport;
    const viewTop = viewport?.offsetTop ?? 0;
    const viewHeight = viewport?.height ?? window.innerHeight;
    const width = box.offsetWidth;
    const height = box.offsetHeight;
    const left = Math.max(MARGIN, Math.min(rect.left, window.innerWidth - width - MARGIN));
    const below = rect.bottom + GAP;
    const fitsBelow = below + height <= viewTop + viewHeight - MARGIN;
    const top = fitsBelow ? below : Math.max(viewTop + MARGIN, rect.top - GAP - height);
    setPosition({ left, top });
  }, [state.rect, state.items.length]);

  // 当前那一行在可滚动的列表里看得见。
  useLayoutEffect(() => {
    ref.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const icon = (item: NoteLinkItem) =>
    item.kind === "video" ? <FileText className="h-4 w-4" aria-hidden /> : <Lightbulb className="h-4 w-4" aria-hidden />;

  return createPortal(
    <div
      ref={ref}
      className="ca-note-link-picker"
      style={position ? { left: position.left, top: position.top } : { visibility: "hidden", left: 0, top: 0 }}
    >
      {state.items.length === 0 ? (
        <p className="ca-note-link-picker-empty">
          {state.query ? t("notes.links.noMatch", { query: state.query }) : t("notes.links.nothingYet")}
        </p>
      ) : (
        <ul role="listbox" aria-label={t("notes.links.pickerLabel")}>
          {state.items.map((item, index) => (
            <li
              key={`${item.kind}:${item.id}`}
              role="option"
              aria-selected={index === activeIndex}
              data-index={index}
              className="ca-note-link-option"
              onMouseEnter={() => onHover(index)}
              // 按下就选：不让编辑器先失焦（失焦会关掉候选）。
              onMouseDown={(event) => {
                event.preventDefault();
                state.choose(item);
              }}
            >
              <span className="ca-note-link-option-icon">{icon(item)}</span>
              <span className="min-w-0 flex-1">
                <span className="ca-note-link-option-label">{item.label}</span>
                <span className="ca-note-link-option-hint">{item.hint}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>,
    document.body,
  );
}
