import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Editor } from "@tiptap/react";
import { countWords, readingMinutes } from "@/lib/wordCount";

/**
 * 保存状态旁边的字数（悬停看大约几分钟读完）。自己订阅编辑器的 update、停笔一会儿再数，
 * 不让整个笔记面板跟着每个按键重渲染。
 */
export function NoteWordCount({ editor }: { editor: Editor | null }) {
  const { t } = useTranslation();
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!editor) return;
    let timer = 0;
    const recount = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!editor.isDestroyed) setCount(countWords(editor.state?.doc.textContent ?? ""));
      }, 300);
    };
    recount();
    editor.on?.("update", recount);
    return () => {
      window.clearTimeout(timer);
      editor.off?.("update", recount);
    };
  }, [editor]);
  if (count === 0) return null;
  return (
    <span
      className="ca-notes-wordcount flex-none text-xs tabular-nums text-[var(--text-faint)]"
      title={t("notes.readingTime", { count: readingMinutes(count) })}
    >
      {t("notes.wordCount", { count, formatted: count.toLocaleString() })}
    </span>
  );
}
