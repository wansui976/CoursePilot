import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import katex from "katex";
import { Button } from "@/ui/button";
import { clampLeft } from "@/lib/safeInsets";
import { isImeComposing } from "@/lib/ime";

const GAP = 6;
const MARGIN = 8;

export interface MathDraft {
  latex: string;
  display: boolean;
  /** 改的是哪个公式节点（新插的为 null）。 */
  pos: number | null;
  /** 贴在哪：光标或那个公式的位置。 */
  rect: DOMRect | null;
}

/**
 * 写 / 改一个公式：上面打 LaTeX，下面跟着画出来（KaTeX），可选「单独一行」。
 * 回车插入（Shift+回车换行），Esc 取消。`/公式` 打开，双击笔记里的公式（或选中后回车）改它。
 */
export function MathEditor({
  draft,
  onSubmit,
  onCancel,
}: {
  draft: MathDraft;
  onSubmit: (latex: string, display: boolean) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLFormElement>(null);
  const [latex, setLatex] = useState(draft.latex);
  const [display, setDisplay] = useState(draft.display);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const box = ref.current;
    const rect = draft.rect;
    if (!box) return;
    const viewport = window.visualViewport;
    const viewTop = viewport?.offsetTop ?? 0;
    const viewHeight = viewport?.height ?? window.innerHeight;
    const width = box.offsetWidth;
    const height = box.offsetHeight;
    if (!rect) {
      setPosition({ left: clampLeft((window.innerWidth - width) / 2, width, MARGIN), top: viewTop + viewHeight / 3 });
      return;
    }
    const left = clampLeft(rect.left, width, MARGIN);
    const below = rect.bottom + GAP;
    const fitsBelow = below + height <= viewTop + viewHeight - MARGIN;
    setPosition({ left, top: fitsBelow ? below : Math.max(viewTop + MARGIN, rect.top - GAP - height) });
  }, [draft.rect]);

  const preview = useMemo(() => {
    if (!latex.trim()) return null;
    try {
      return katex.renderToString(latex, { displayMode: display, throwOnError: true, output: "html" });
    } catch {
      return "";
    }
  }, [latex, display]);

  const submit = () => {
    if (latex.trim()) onSubmit(latex.trim(), display);
    else onCancel();
  };

  return createPortal(
    <form
      ref={ref}
      className="ca-math-editor"
      aria-label={t("notes.math.label")}
      style={position ? { left: position.left, top: position.top } : { visibility: "hidden", left: 0, top: 0 }}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <textarea
        autoFocus
        rows={2}
        spellCheck={false}
        aria-label={t("notes.math.source")}
        placeholder={t("notes.math.placeholder")}
        value={latex}
        onChange={(event) => setLatex(event.target.value)}
        onKeyDown={(event) => {
          if (isImeComposing(event)) return;
          if (event.key === "Escape") {
            event.preventDefault();
            onCancel();
          } else if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            submit();
          }
        }}
        className="ca-math-editor-source"
      />
      <div className="ca-math-editor-preview" aria-live="polite">
        {preview === null ? (
          <span className="ca-math-editor-hint">{t("notes.math.empty")}</span>
        ) : preview === "" ? (
          <span className="ca-math-editor-hint">{t("notes.math.invalid")}</span>
        ) : (
          <span dangerouslySetInnerHTML={{ __html: preview }} />
        )}
      </div>
      <div className="ca-math-editor-actions">
        <label className="ca-math-editor-display">
          <input type="checkbox" checked={display} onChange={(event) => setDisplay(event.target.checked)} />
          {t("notes.math.display")}
        </label>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" variant="primary" size="sm" disabled={!latex.trim()}>
          {draft.pos == null ? t("notes.math.insert") : t("notes.math.update")}
        </Button>
      </div>
    </form>,
    document.body,
  );
}
