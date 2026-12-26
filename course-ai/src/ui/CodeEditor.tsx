import { useMemo, useRef, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRightToLine } from "lucide-react";
import {
  backspaceEdit,
  CODE_SYMBOLS,
  enterEdit,
  indentUnit,
  symbolEdit,
  tabEdit,
  type CodeEdit,
} from "@/lib/codeEditing";
import { isMobile } from "@/lib/platform";

/** 改动走浏览器自己的编辑命令，撤销才接得上；没有这个命令的地方直接改。 */
function apply(field: HTMLTextAreaElement, edit: CodeEdit) {
  field.focus();
  field.setSelectionRange(edit.from, edit.to);
  const done =
    typeof document.execCommand === "function" &&
    document.execCommand(edit.insert ? "insertText" : "delete", false, edit.insert);
  if (!done) {
    field.setRangeText(edit.insert, edit.from, edit.to, "end");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }
  field.setSelectionRange(edit.start, edit.end);
}

/**
 * 写代码的框：等宽、带行号、不折行，Tab 缩进、回车跟着上一行缩进。没有补全也没有高亮——
 * 「跟着敲」就是要自己敲。按 Esc 之后的那次 Tab 才是换到下一个控件。
 * `readOnly` 时用来摆老师写的那段；`marks` 是要标出来的行（中性淡底，不分对错）。
 */
export function CodeEditor({
  value,
  onChange,
  onRun,
  lang,
  label,
  placeholder,
  marks,
  readOnly = false,
  minLines = 1,
}: {
  value: string;
  onChange?: (value: string) => void;
  /** Ctrl/⌘+回车。 */
  onRun?: () => void;
  lang: string;
  label: string;
  placeholder?: string;
  marks?: readonly number[];
  readOnly?: boolean;
  minLines?: number;
}) {
  const { t } = useTranslation();
  const field = useRef<HTMLTextAreaElement>(null);
  const leaving = useRef(false);
  const written = useMemo(() => value.split("\n").length, [value]);
  const lines = Math.max(minLines, written);
  const unit = indentUnit(lang);

  function edit(make: (text: string, start: number, end: number) => CodeEdit | null): boolean {
    const target = field.current;
    const next = target && make(target.value, target.selectionStart, target.selectionEnd);
    if (next) apply(target, next);
    return next != null;
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (readOnly || event.nativeEvent.isComposing) return;
    const left = leaving.current;
    leaving.current = event.key === "Escape";
    if (event.key === "Escape") return event.stopPropagation();
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      return onRun?.();
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Tab" && !left) {
      event.preventDefault();
      edit((text, start, end) => tabEdit(text, start, end, unit, event.shiftKey));
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      edit((text, start, end) => enterEdit(text, start, end, unit));
    } else if (event.key === "Backspace" && edit((text, start, end) => backspaceEdit(text, start, end, unit))) {
      event.preventDefault();
    }
  }

  return (
    <div className="ca-code-editor" data-readonly={readOnly || undefined}>
      {!readOnly && isMobile() && (
        // 按下时不收键盘：焦点留在编辑框里。
        <div className="ca-code-symbols" role="group" aria-label={t("codeEditor.symbols")} onPointerDown={(event) => event.preventDefault()}>
          <button type="button" aria-label={t("codeEditor.indent")} onClick={() => edit((text, start, end) => tabEdit(text, start, end, unit, false))}>
            <ArrowRightToLine className="h-4 w-4" aria-hidden="true" />
          </button>
          {CODE_SYMBOLS.map((symbol) => (
            <button key={symbol} type="button" onClick={() => edit((text, start, end) => symbolEdit(text, start, end, symbol))}>
              {symbol}
            </button>
          ))}
        </div>
      )}
      <div className="ca-code-editor-body">
        <div className="ca-code-gutter" aria-hidden="true">
          {Array.from({ length: lines }, (_, index) => (
            <span key={index} data-mark={marks?.includes(index) || undefined}>
              {/* 只给写到的行标号，下面空着的只占地方。 */}
              {index < written ? index + 1 : null}
            </span>
          ))}
        </div>
        <textarea
          ref={field}
          aria-label={label}
          value={value}
          readOnly={readOnly}
          onChange={(event) => onChange?.(event.target.value)}
          onKeyDown={onKeyDown}
          rows={lines}
          wrap="off"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          placeholder={placeholder}
        />
      </div>
    </div>
  );
}
