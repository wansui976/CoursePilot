import { type Editor, useEditorState } from "@tiptap/react";
import { CaseSensitive, ChevronDown, ChevronUp, Replace, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import {
  clearFindTransaction,
  readFind,
  replaceAllTransaction,
  replaceTransaction,
  searchTransaction,
  stepTransaction,
} from "./findReplace";
import { isImeComposing } from "@/lib/ime";

const iconButton =
  "flex h-7 w-7 flex-none items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)] disabled:opacity-40 aria-pressed:bg-[var(--surface-card-active)] aria-pressed:text-[var(--text-strong)]";
const textButton =
  "flex h-7 flex-none items-center rounded-md px-2 text-[length:var(--fs-sm)] text-[var(--text-normal)] hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)] disabled:opacity-40";

/**
 * 笔记的查找 / 替换栏（Ctrl/⌘+F 查找，Ctrl+H 或 ⌘⌥F 替换；格式条「更多」里也有）。
 * 回车下一处、Shift+回车上一处、Esc 关上（光标停在当前那处）。全部替换一次撤销就退回。
 */
export function FindBar({
  editor,
  initialQuery,
  withReplace,
  nonce,
  onClose,
}: {
  editor: Editor;
  initialQuery: string;
  withReplace: boolean;
  /** 每次按 Ctrl+F 加一：已经开着时再按一次，换成选中的字、把查找框选中。 */
  nonce: number;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const queryRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(initialQuery);
  const [replacement, setReplacement] = useState("");
  const [showReplace, setShowReplace] = useState(withReplace);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [replaced, setReplaced] = useState<number | null>(null);
  const found = useEditorState({
    editor,
    selector: ({ editor: current }) => {
      const state = readFind(current.state);
      return { count: state.matches.length, current: state.current };
    },
  });

  // 打开（或再按一次 Ctrl+F）时用选中的字、把查找框选中，接着打的字直接换掉旧词。
  useEffect(() => {
    setQuery(initialQuery);
    setShowReplace((open) => open || withReplace);
    const input = queryRef.current;
    input?.focus();
    input?.select();
    // 只跟着「又按了一次」走，不跟着 initialQuery 本身变。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nonce]);

  useEffect(() => {
    if (editor.isDestroyed) return;
    editor.view.dispatch(searchTransaction(editor.state, query, caseSensitive));
    setReplaced(null);
  }, [editor, query, caseSensitive]);

  // 关掉时去掉高亮。
  useEffect(
    () => () => {
      if (!editor.isDestroyed) editor.view.dispatch(clearFindTransaction(editor.state));
    },
    [editor],
  );

  const step = (direction: 1 | -1) => {
    const tr = stepTransaction(editor.state, direction);
    if (tr) editor.view.dispatch(tr);
  };
  const close = () => {
    onClose();
    editor.commands.focus();
  };
  const replaceOne = () => {
    const tr = replaceTransaction(editor.state, replacement);
    if (tr) editor.view.dispatch(tr);
  };
  const replaceAll = () => {
    const result = replaceAllTransaction(editor.state, replacement);
    if (!result) return;
    editor.view.dispatch(result.tr);
    setReplaced(result.count);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>, enter: () => void) => {
    if (isImeComposing(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (event.key === "Enter") {
      event.preventDefault();
      enter();
    } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
      event.preventDefault();
      queryRef.current?.select();
    }
  };

  const status =
    replaced != null
      ? t("notes.find.replaced", { count: replaced })
      : !query
        ? ""
        : found.count === 0
          ? t("notes.find.none")
          : `${found.current + 1}/${found.count}`;

  return (
    <div className="ca-find-bar" role="search" aria-label={t("notes.find.label")}>
      <div className="ca-find-row">
        <button
          type="button"
          aria-label={t("notes.find.toggleReplace")}
          aria-expanded={showReplace}
          title={t("notes.find.toggleReplace")}
          onClick={() => setShowReplace((open) => !open)}
          className={iconButton}
        >
          <Replace className="h-4 w-4" />
        </button>
        <input
          ref={queryRef}
          type="search"
          enterKeyHint="search"
          aria-label={t("notes.find.query")}
          placeholder={t("notes.find.query")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => onKeyDown(event, () => step(event.shiftKey ? -1 : 1))}
          className="ca-find-input"
        />
        <span
          className={cn("ca-find-count", query && found.count === 0 && replaced == null && "is-none")}
          data-kind={replaced == null && found.count > 0 ? "count" : undefined}
          aria-live="polite"
        >
          {status}
        </span>
        <button
          type="button"
          aria-pressed={caseSensitive}
          aria-label={t("notes.find.caseSensitive")}
          title={t("notes.find.caseSensitive")}
          onClick={() => setCaseSensitive((value) => !value)}
          className={iconButton}
        >
          <CaseSensitive className="h-4 w-4" />
        </button>
        <button
          type="button"
          aria-label={t("notes.find.previous")}
          title={t("notes.find.previous")}
          disabled={found.count === 0}
          onClick={() => step(-1)}
          className={iconButton}
        >
          <ChevronUp className="h-4 w-4" />
        </button>
        <button
          type="button"
          aria-label={t("notes.find.next")}
          title={t("notes.find.next")}
          disabled={found.count === 0}
          onClick={() => step(1)}
          className={iconButton}
        >
          <ChevronDown className="h-4 w-4" />
        </button>
        <button type="button" aria-label={t("notes.find.close")} title={t("notes.find.close")} onClick={close} className={iconButton}>
          <X className="h-4 w-4" />
        </button>
      </div>
      {showReplace && (
        <div className="ca-find-row ca-find-replace-row">
          <input
            type="text"
            aria-label={t("notes.find.replacement")}
            placeholder={t("notes.find.replacement")}
            value={replacement}
            onChange={(event) => setReplacement(event.target.value)}
            onKeyDown={(event) => onKeyDown(event, replaceOne)}
            className="ca-find-input"
          />
          <button type="button" disabled={found.count === 0} onClick={replaceOne} className={textButton}>
            {t("notes.find.replace")}
          </button>
          <button type="button" disabled={found.count === 0} onClick={replaceAll} className={textButton}>
            {t("notes.find.replaceAll")}
          </button>
        </div>
      )}
    </div>
  );
}
