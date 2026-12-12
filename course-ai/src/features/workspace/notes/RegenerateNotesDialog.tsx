import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Modal } from "@/ui/dialog";
import { Button } from "@/ui/button";
import { NOTES_EXTRA_MAX, PRESETS, readLastExtra, rememberExtra, togglePreset } from "./regenerateExtra";

/**
 * 重新生成笔记前问一句（借鉴 BiliNote 的「额外要求」）：说清楚会替换现在这份、旧的留在历史里，
 * 再给一格「这次的额外要求」——常用的点一下就加上，也可以自己写；不填照常生成。
 * 写过的要求记在本机，下次打开预填（改了结果不满意再生成时不用重打）。
 */
export function RegenerateNotesDialog({
  open,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  onCancel: () => void;
  onConfirm: (extra: string) => void;
}) {
  const { t } = useTranslation();
  const [extra, setExtra] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (open) setExtra(readLastExtra());
  }, [open]);

  const lines = extra.split("\n").map((line) => line.trim());

  function submit(event: FormEvent) {
    event.preventDefault();
    const text = extra.trim().slice(0, NOTES_EXTRA_MAX);
    rememberExtra(text);
    onConfirm(text);
  }

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
      title={t("notes.regenerateConfirmTitle")}
      description={t("notes.regenerateConfirm")}
      tone="warning"
      size="lg"
      initialFocusRef={inputRef}
    >
      <form onSubmit={submit} className="ca-regen-notes mt-2 flex flex-col gap-3">
        <label className="flex flex-col gap-1.5">
          <span className="flex items-baseline gap-2 text-[13px] text-[var(--text-strong)]">
            {t("notes.regenerate.extraLabel")}
            <span className="text-[12px] text-[var(--text-faint)]">{t("notes.regenerate.optional")}</span>
            <span className="ca-regen-count ml-auto" aria-hidden="true">
              {extra.length}/{NOTES_EXTRA_MAX}
            </span>
          </span>
          <textarea
            ref={inputRef}
            value={extra}
            maxLength={NOTES_EXTRA_MAX}
            rows={3}
            onChange={(event) => setExtra(event.target.value)}
            onKeyDown={(event) => {
              // ⌘/Ctrl+回车直接开始，和助手输入框一个习惯。
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder={t("notes.regenerate.placeholder")}
            className="w-full resize-y rounded-[var(--r-md)] border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm leading-6 text-[var(--text-strong)] outline-none focus:border-[var(--focus-ring)]"
          />
        </label>
        <div role="group" aria-label={t("notes.regenerate.presets")} className="ca-regen-presets flex flex-wrap gap-1.5">
          {PRESETS.map((key) => {
            const phrase = t(`notes.regenerate.preset.${key}`);
            return (
              <button
                key={key}
                type="button"
                aria-pressed={lines.includes(phrase)}
                onClick={() => setExtra((text) => togglePreset(text, phrase))}
              >
                {phrase}
              </button>
            );
          })}
        </div>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onCancel}>
            {t("notes.cancel")}
          </Button>
          <Button type="submit" variant="primary">
            {t("notes.regenerateConfirmAction")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
