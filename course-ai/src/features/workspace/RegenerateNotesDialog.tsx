import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Modal } from "@/ui/dialog";
import { Button } from "@/ui/button";
import { readRecentNoteInstructions } from "./regenerateNotesInstructions";
import { isImeComposing } from "@/lib/ime";

/** 和后端 `NOTES_INSTRUCTION_MAX_CHARS` 一致：一两句口头要求，不是第二份提示词。 */
export const NOTES_INSTRUCTION_MAX_CHARS = 300;

const SUGGESTION_KEYS = ["concise", "examples", "tables", "pitfalls"] as const;

/**
 * 重新生成笔记：顺手写一句这次的要求（「更简洁」「多加例题」），只影响这一次。
 * 已有笔记时同时说清楚会替换、旧的留在历史里——替代原来的系统确认框，少点一次。
 */
export function RegenerateNotesDialog({
  open,
  onOpenChange,
  replacing,
  initialInstruction,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 已有笔记（或有没存的编辑）：说明会替换。 */
  replacing: boolean;
  /** 打开时预填（失败后重试时带上次写的）。 */
  initialInstruction: string;
  onConfirm: (instruction: string) => void;
}) {
  const { t } = useTranslation();
  const [instruction, setInstruction] = useState(initialInstruction);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // 每次打开都从预填值重来，不留上次没发出去的半句。
  useEffect(() => {
    if (open) setInstruction(initialInstruction);
  }, [open, initialInstruction]);

  const recent = open ? readRecentNoteInstructions() : [];
  const defaults = SUGGESTION_KEYS.map((key) => t(`notes.regenerate.suggestions.${key}`));
  const chips = [...recent, ...defaults.filter((text) => !recent.includes(text))].slice(0, 6);

  function addChip(text: string) {
    setInstruction((current) => {
      const trimmed = current.trim();
      if (!trimmed) return text;
      if (trimmed.includes(text)) return current;
      return `${trimmed.replace(/[，,；;。.\s]+$/u, "")}，${text}`.slice(0, NOTES_INSTRUCTION_MAX_CHARS);
    });
    inputRef.current?.focus();
  }

  function submit() {
    onConfirm(instruction.trim());
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={replacing ? t("notes.regenerate.titleReplace") : t("notes.regenerate.titleNew")}
      description={replacing ? t("notes.regenerateConfirm") : undefined}
      tone={replacing ? "warning" : "default"}
      size="lg"
      initialFocusRef={inputRef}
    >
      <form
        className="mt-4 flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <label className="flex flex-col gap-1.5">
          <span className="text-xs text-[var(--text-muted)]">{t("notes.regenerate.label")}</span>
          <textarea
            ref={inputRef}
            value={instruction}
            rows={3}
            maxLength={NOTES_INSTRUCTION_MAX_CHARS}
            placeholder={t("notes.regenerate.placeholder")}
            onChange={(event) => setInstruction(event.target.value)}
            onKeyDown={(event) => {
              // ⌘/Ctrl + Enter 直接生成；单独 Enter 照常换行（输入法上屏也用 Enter）。
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !isImeComposing(event)) {
                event.preventDefault();
                submit();
              }
            }}
            className="w-full resize-y rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm text-[var(--text-strong)] outline-none focus:border-[var(--focus-ring)]"
          />
        </label>
        <div
          role="group"
          aria-label={t("notes.regenerate.suggestionsLabel")}
          className="flex flex-wrap gap-1.5"
        >
          {/* 一排挨着的小签不用 .ca-hit-expand：按钮没定位时伪元素会按对话框外层铺满，
              点哪里都成了点最后一个签；触屏上靠自身高度撑够 28px。 */}
          {chips.map((text) => (
            <button
              key={text}
              type="button"
              onClick={() => addChip(text)}
              className="max-w-full truncate rounded-md pointer-coarse:min-h-7 border border-[var(--border-subtle)] px-2 py-0.5 text-xs text-[var(--text-muted)] hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
            >
              {text}
            </button>
          ))}
        </div>
        <p className="text-xs leading-5 text-[var(--text-faint)]">{t("notes.regenerate.hint")}</p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            {t("notes.cancel")}
          </Button>
          <Button type="submit" variant="primary">
            {replacing ? t("notes.regenerateConfirmAction") : t("notes.generateNotes")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
