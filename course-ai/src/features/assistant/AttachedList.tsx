import { useTranslation } from "react-i18next";
import { useOptionalShell } from "@/app/shell";
import type { AttachedItem } from "@/lib/types";
import { displayTitle } from "@/lib/videoTitle";

/**
 * 「这一问带上的资料」：讲稿、记忆、学习记录、Obsidian 笔记、前面的对话，照后端拼的顺序列出来。
 *
 * 只写事实、不解释，也不参与重答：回答偏了时翻开看一眼是哪一条带偏的，记忆那行直接能去改。
 */
export function AttachedList({ id, items }: { id: string; items: AttachedItem[] }) {
  const { t } = useTranslation();
  const shell = useOptionalShell();
  // 所有课程的和这门课的各一项，都去同一个地方改：入口只给第一项。
  const firstMemory = items.findIndex((item) => item.kind === "memory");
  return (
    <ul
      id={id}
      aria-label={t("assistant.attached.label")}
      className="mt-1 space-y-2 border-l-2 border-[var(--border-faint)] pl-2 ca-t-xs leading-relaxed text-[var(--text-muted)]"
    >
      {items.map((item, index) => (
        <li key={index} data-kind={item.kind} className="min-w-0">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="min-w-0 break-words text-[var(--text-normal)]">{title(item, t)}</span>
            {item.kind !== "history" && item.count != null && (
              <span className="ca-t-2xs tabular-nums text-[var(--text-faint)]">
                {t("assistant.attached.chars", { chars: item.count.toLocaleString() })}
              </span>
            )}
            {item.earlier && (
              <span className="ca-t-2xs text-[var(--text-faint)]">{t("assistant.attached.earlier")}</span>
            )}
            {index === firstMemory && shell && (
              <button
                type="button"
                onClick={() => shell.openSettingsCategory("assistant")}
                className="ca-t-2xs text-[var(--text-muted)] underline decoration-[var(--text-faint)] underline-offset-2 transition-colors hover:text-[var(--text-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] pointer-coarse:min-h-7 motion-reduce:transition-none"
              >
                {t("assistant.attached.manage")}
              </button>
            )}
          </div>
          {item.lines.length > 0 && (
            <ul>
              {item.lines.map((line, lineIndex) => (
                <li key={lineIndex} className="break-words">
                  {line}
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}

function title(item: AttachedItem, t: ReturnType<typeof useTranslation>["t"]): string {
  if (item.kind === "history") return t("assistant.attached.history", { count: item.count ?? 0 });
  const lecture = item.kind === "lecture" || item.kind === "lecture_digest";
  return item.name
    ? t(`assistant.attached.${item.kind}Of`, { name: lecture ? displayTitle(item.name) : item.name })
    : t(`assistant.attached.${item.kind}`);
}
