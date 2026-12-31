import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/ui/button";
import { humanizeError } from "@/lib/errors";
import { isImeComposing } from "@/lib/ime";

/** 和后端 `assistant_memory::CONTENT_MAX_CHARS` 一致：勾了「以后都这样」时，这句话原样记成一条记忆。 */
const RETELL_MAX_CHARS = 200;

const PRESETS = ["direct", "why", "example", "short"] as const;

/** 这句要求管多久：只管这一次重讲；记成只在这门课用的记忆；记成所有课程都用的记忆。 */
export type RetellKeep = "once" | "course" | "all";

/**
 * 「换个讲法」：说一句刚才那段哪里不合适、想怎么讲，马上照着重讲一遍。
 *
 * 默认只管这一次——一时嫌长不等于永远要短；要以后都这样得自己选，存下的就是框里这句原话，
 * 在设置 → 助手记忆里看得见、改得掉。
 */
export function RetellForm({
  id,
  hasCourse,
  canKeep,
  disabled,
  onSubmit,
  onClose,
}: {
  id: string;
  /** 这一问在一门课里：才有「这门课都这样」。 */
  hasCourse: boolean;
  /** 助手记忆开着：才谈得上以后都这样。 */
  canKeep: boolean;
  disabled: boolean;
  /** 存记忆失败时抛错，留在表单里说明，不发出去。 */
  onSubmit: (text: string, keep: RetellKeep) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const [keep, setKeep] = useState<RetellKeep>("once");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const keeps: RetellKeep[] = hasCourse ? ["once", "course", "all"] : ["once", "all"];

  function addPreset(preset: string) {
    setText((current) => {
      const trimmed = current.trim();
      if (!trimmed) return preset;
      if (trimmed.includes(preset)) return current;
      return `${trimmed.replace(/[，,；;。.\s]+$/u, "")}${t("assistant.retell.join")}${preset}`.slice(
        0,
        RETELL_MAX_CHARS,
      );
    });
    inputRef.current?.focus();
  }

  async function submit() {
    const wanted = text.trim();
    if (!wanted || sending || disabled) return;
    setSending(true);
    setError("");
    try {
      await onSubmit(wanted, canKeep ? keep : "once");
    } catch (cause) {
      setError(humanizeError(cause));
      setSending(false);
    }
  }

  return (
    <form
      id={id}
      aria-label={t("assistant.retell.label")}
      className="mt-1 flex flex-col gap-2 border-l-2 border-[var(--border-faint)] pl-2"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        // 只收起这张小表单，不让外面的面板跟着收起来。
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <input
        ref={inputRef}
        type="text"
        autoFocus
        value={text}
        maxLength={RETELL_MAX_CHARS}
        aria-label={t("assistant.retell.inputLabel")}
        placeholder={t("assistant.retell.placeholder")}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          // 输入法上屏的回车不是提交。
          if (event.key === "Enter" && isImeComposing(event)) event.preventDefault();
        }}
        className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-2.5 py-1.5 text-sm text-[var(--text-strong)] outline-none transition-colors placeholder:text-[var(--text-faint)] hover:border-[var(--border-strong)] focus-visible:border-[var(--focus-ring)]"
      />
      <div role="group" aria-label={t("assistant.retell.presets")} className="flex flex-wrap gap-1.5">
        {PRESETS.map((key) => {
          const preset = t(`assistant.retell.preset.${key}`);
          return (
            <button
              key={key}
              type="button"
              onClick={() => addPreset(preset)}
              className="max-w-full truncate rounded-md border border-[var(--border-subtle)] px-2 py-0.5 text-xs text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] pointer-coarse:min-h-7 motion-reduce:transition-none"
            >
              {preset}
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {canKeep && (
          <div
            role="radiogroup"
            aria-label={t("assistant.retell.keepLabel")}
            className="inline-flex max-w-full rounded-md border border-[var(--border-subtle)] p-0.5"
          >
            {keeps.map((option) => (
              <button
                key={option}
                type="button"
                role="radio"
                aria-checked={keep === option}
                title={t(`assistant.retell.keepHint.${option}`)}
                onClick={() => setKeep(option)}
                className={`rounded-[var(--r-sm)] px-2 py-0.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] pointer-coarse:min-h-7 motion-reduce:transition-none ${
                  keep === option
                    ? "bg-[var(--surface-card-hover)] font-medium text-[var(--text-strong)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-strong)]"
                }`}
              >
                {t(`assistant.retell.keep.${option}`)}
              </button>
            ))}
          </div>
        )}
        {/* 不另放「取消」：再点一下上面那个钮、按 Esc 都能收起来，窄面板上这行也才放得下。 */}
        <Button type="submit" size="sm" variant="outline" className="ml-auto" disabled={!text.trim() || sending || disabled}>
          {t("assistant.retell.submit")}
        </Button>
      </div>
      {error && (
        <p role="alert" className="ca-t-2xs text-[var(--status-err)]">
          {error}
        </p>
      )}
    </form>
  );
}
