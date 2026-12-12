import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

/**
 * 笔记的 Markdown 源码（借鉴 Vditor / MarkText 的源码模式）：等宽字、跟着内容长高，
 * 由外面的笔记滚动区来滚。Ctrl/⌘+/ 回到排版。
 */
export function MarkdownSourceView({
  value,
  onChange,
  onExit,
}: {
  value: string;
  onChange: (value: string) => void;
  onExit: () => void;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const area = ref.current;
    if (!area) return;
    area.style.height = "auto";
    area.style.height = `${area.scrollHeight}px`;
  }, [value]);

  useLayoutEffect(() => {
    ref.current?.focus({ preventScroll: true });
  }, []);

  return (
    <div className="ca-notes-source-wrap">
      <textarea
        ref={ref}
        className="ca-notes-source"
        aria-label={t("notes.source.label")}
        spellCheck={false}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "/") {
            event.preventDefault();
            onExit();
          }
        }}
      />
    </div>
  );
}
