import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { FIELD, Group, StackRow } from "@/features/settings/primitives";
import {
  DEFAULT_FRAME_TEMPLATE,
  DEFAULT_STAMP_TEMPLATE,
  MAX_TEMPLATE_CHARS,
  STAMP_VARIABLES,
  localDate,
  renderStampTemplate,
} from "@/lib/stampTemplate";
import { formatMs } from "@/lib/time";
import { useNoteTemplates } from "@/stores/noteTemplates";

/** 设置 → 学习 → 记笔记：「记一笔」和截图说明的模板（借鉴 Obsidian Media Extended）。 */
export function NoteStampGroup() {
  const { t } = useTranslation();
  const stamp = useNoteTemplates((s) => s.stamp);
  const frame = useNoteTemplates((s) => s.frame);
  const setStamp = useNoteTemplates((s) => s.setStamp);
  const setFrame = useNoteTemplates((s) => s.setFrame);
  return (
    <Group header={t("settings.noteStamp.title")} footnote={t("settings.noteStamp.footnote")}>
      <TemplateRow
        id="stamp-template"
        label={t("settings.noteStamp.stamp")}
        value={stamp}
        fallback={DEFAULT_STAMP_TEMPLATE}
        onSave={setStamp}
      />
      <TemplateRow
        id="frame-template"
        label={t("settings.noteStamp.frame")}
        value={frame}
        fallback={DEFAULT_FRAME_TEMPLATE}
        onSave={setFrame}
      />
      {/* 窄屏一行放不下就换行：每一项自己不断开，项与项之间可以断。 */}
      <ul className="flex flex-wrap gap-x-4 gap-y-1 px-4 py-3 text-xs leading-relaxed text-[var(--text-muted)]">
        {STAMP_VARIABLES.map((name) => (
          <li key={name} className="whitespace-nowrap">
            <code className="font-mono text-[var(--text-normal)]">{`{{${name}}}`}</code>{" "}
            {t(`settings.noteStamp.vars.${name}`)}
          </li>
        ))}
      </ul>
    </Group>
  );
}

function TemplateRow({
  id,
  label,
  value,
  fallback,
  onSave,
}: {
  id: string;
  label: string;
  value: string;
  fallback: string;
  onSave: (template: string) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  // 效果按一段示例内容写出来，时间戳和笔记里的一个样子。
  const sample = renderStampTemplate(draft, {
    ms: 452_000,
    title: t("settings.noteStamp.sample.title"),
    chapter: t("settings.noteStamp.sample.chapter"),
    sentence: t("settings.noteStamp.sample.sentence"),
    date: localDate(),
  });
  return (
    <StackRow label={label} htmlFor={id}>
      <div className="flex items-center gap-2">
        <input
          id={id}
          type="text"
          spellCheck={false}
          maxLength={MAX_TEMPLATE_CHARS}
          className={`${FIELD} font-mono`}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => onSave(draft)}
          onKeyDown={(event) => {
            if (event.key === "Enter") onSave(draft);
          }}
        />
        {value !== fallback && (
          <button
            type="button"
            onClick={() => onSave(fallback)}
            className="ca-touch-44 flex-none text-xs text-[var(--text-muted)] hover:text-[var(--text-strong)] hover:underline"
          >
            {t("settings.noteStamp.reset")}
          </button>
        )}
      </div>
      <p className="mt-1.5 truncate text-xs text-[var(--text-muted)]" data-testid={`${id}-preview`}>
        <span className="mr-1.5">{t("settings.noteStamp.preview")}</span>
        <span className="ca-reading text-[var(--text-normal)]">
          {sample.map((part, i) =>
            part.type === "timestamp" ? (
              <span key={i} className="ca-time align-middle">
                {`▶ ${formatMs(part.attrs.ms)}`}
              </span>
            ) : (
              <span key={i}>{part.text}</span>
            ),
          )}
        </span>
      </p>
    </StackRow>
  );
}
