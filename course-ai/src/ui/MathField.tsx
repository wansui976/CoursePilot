import { useEffect, useRef, useState } from "react";
import type { MathfieldElement } from "mathlive";
import { tidyAsciiMath } from "@/lib/mathAnswer";
import { loadMathlive } from "@/lib/mathlive";

interface MathFieldProps {
  /** ASCII 写法（`sqrt(2)/2`），和普通输入框存的是同一种东西，判分照旧。 */
  value: string;
  onChange: (ascii: string) => void;
  onEnter?: () => void;
  disabled?: boolean;
  label: string;
  /** 外框的样式（边框、底色、内边距），和普通输入框一样。 */
  className?: string;
}

/**
 * 公式输入框（借鉴 MathLive，就是用的它）：打 `/` 出分数、`sqrt` 出根号，触屏上点进来弹出公式键盘。
 * 加载不了时退回普通输入框。
 */
/** 最近的、真能滚的上层；都不能滚就是整页。 */
function scrollParent(element: Element): Element | Window {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight) return node;
  }
  return window;
}

export function MathField({ value, onChange, onEnter, disabled = false, label, className = "" }: MathFieldProps) {
  const host = useRef<HTMLDivElement>(null);
  const field = useRef<MathfieldElement | null>(null);
  const toLatex = useRef<(ascii: string) => string>((ascii) => ascii);
  const shown = useRef(value);
  const handlers = useRef({ onChange, onEnter });
  handlers.current = { onChange, onEnter };
  const initial = useRef({ value, disabled, label });
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let element: MathfieldElement | null = null;
    let stopWatching = () => {};
    loadMathlive()
      .then(({ MathfieldElement, convertAsciiMathToLatex }) => {
        if (cancelled || !host.current) return;
        toLatex.current = convertAsciiMathToLatex;
        const created = new MathfieldElement();
        element = created;
        created.className = "ca-math-field";
        created.dataset.blank = "";
        created.mathVirtualKeyboardPolicy = "auto";
        created.setAttribute("aria-label", initial.current.label);
        created.value = initial.current.value ? convertAsciiMathToLatex(initial.current.value) : "";
        created.readOnly = initial.current.disabled;
        created.addEventListener("input", () => {
          const ascii = tidyAsciiMath(created.getValue("ascii-math"));
          shown.current = ascii;
          handlers.current.onChange(ascii);
        });
        created.addEventListener("keydown", (event) => {
          if (event.key !== "Enter" || event.isComposing) return;
          event.preventDefault();
          handlers.current.onEnter?.();
        });
        host.current.appendChild(created);
        field.current = created;
        // 公式键盘从底下升起来时，把这一空推到键盘上面（只推它所在的那个滚动区）。
        const keyboard = window.mathVirtualKeyboard;
        const keepAboveKeyboard = () => {
          if (document.activeElement !== created || !keyboard.visible) return;
          const top = keyboard.boundingRect.top;
          if (!top) return;
          const overlap = created.getBoundingClientRect().bottom + 12 - top;
          if (overlap > 0) scrollParent(created).scrollBy({ top: overlap, behavior: "smooth" });
        };
        // 键盘是滑上来的：等它停稳再量（弹出、尺寸变化都量一次）。
        let timer = 0;
        const measureSoon = () => {
          window.clearTimeout(timer);
          timer = window.setTimeout(keepAboveKeyboard, 350);
        };
        keyboard.addEventListener("geometrychange", measureSoon);
        keyboard.addEventListener("virtual-keyboard-toggle", measureSoon);
        stopWatching = () => {
          window.clearTimeout(timer);
          keyboard.removeEventListener("geometrychange", measureSoon);
          keyboard.removeEventListener("virtual-keyboard-toggle", measureSoon);
        };
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      stopWatching();
      element?.remove();
      field.current = null;
    };
  }, []);

  useEffect(() => {
    const element = field.current;
    if (!element || value === shown.current) return;
    shown.current = value;
    element.value = value ? toLatex.current(value) : "";
  }, [value]);

  useEffect(() => {
    if (field.current) field.current.readOnly = disabled;
  }, [disabled]);

  useEffect(() => {
    field.current?.setAttribute("aria-label", label);
  }, [label]);

  if (failed) {
    return (
      <input
        type="text"
        data-blank=""
        aria-label={label}
        autoComplete="off"
        spellCheck={false}
        className={`${className} outline-none`}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          onEnter?.();
        }}
      />
    );
  }
  return <div ref={host} className={className} data-math-field="" />;
}
