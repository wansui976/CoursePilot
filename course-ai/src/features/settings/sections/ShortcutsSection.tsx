import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/ui/button";
import {
  SHORTCUT_ACTIONS,
  keyLabel,
  useShortcuts,
  type ShortcutAction,
} from "@/stores/shortcuts";
import { Group, Row, StackRow } from "@/features/settings/primitives";

/** 快捷键：点按后录入下一次按键，Esc 取消。 */
export function ShortcutsSection() {
  const { t } = useTranslation();
  const bindings = useShortcuts((s) => s.bindings);
  const setBinding = useShortcuts((s) => s.setBinding);
  const resetBindings = useShortcuts((s) => s.resetBindings);
  // 正在为哪个动作录入新按键（null = 不在录入）。录入时下一次按键即写入；Esc 取消。
  const [capturing, setCapturing] = useState<ShortcutAction | null>(null);
  // 刚才那次改键顺带换掉了谁：说一声，免得用户以为另一个动作的键丢了。
  const [swapNote, setSwapNote] = useState<string | null>(null);
  const actionLabel = (action: ShortcutAction) =>
    t(SHORTCUT_ACTIONS.find((entry) => entry.action === action)?.i18nKey ?? action);

  useEffect(() => {
    if (!capturing) return;
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setCapturing(null);
        return;
      }
      // 单按修饰键不作为快捷键。
      if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) return;
      const swap = setBinding(capturing, event.key);
      setSwapNote(
        swap
          ? t(swap.key ? "settings.shortcuts.swapped" : "settings.shortcuts.swappedUnset", {
              key: keyLabel(event.key, t),
              action: actionLabel(capturing),
              other: actionLabel(swap.action),
              previous: keyLabel(swap.key, t),
            })
          : null,
      );
      setCapturing(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [capturing, setBinding]);

  return (
    <Group
      header={t("settings.shortcuts.title")}
    >
      {SHORTCUT_ACTIONS.map(({ action, i18nKey, i18nHint }) => (
        <Row
          key={action}
          label={t(i18nKey)}
          hint={i18nHint ? t(i18nHint) : undefined}
          layout="inline"
        >
          <button
            type="button"
            onClick={() => setCapturing(action)}
            aria-label={t("settings.shortcuts.setKey", { label: t(i18nKey) })}
            // 录键时它就是一个等着输入的框：和输入框聚焦同一种蓝边蓝晕（不用主题色），圆角也和输入框一样 6px。
            className={`min-h-9 min-w-[88px] rounded-md border bg-[var(--surface-input)] px-3 py-1.5 text-center text-sm font-medium transition pointer-coarse:min-h-11 ${
              capturing === action
                ? "border-[var(--focus-ring)] text-[var(--text-muted)] shadow-[0_0_0_3px_color-mix(in_srgb,var(--focus-ring)_28%,transparent)]"
                : "border-[var(--border-subtle)] text-[var(--text-strong)] hover:border-[var(--border-strong)]"
            }`}
          >
            {capturing === action ? t("settings.shortcuts.pressKey") : keyLabel(bindings[action], t)}
          </button>
        </Row>
      ))}
      {swapNote && (
        <p role="status" className="px-4 py-2 text-xs text-[var(--text-muted)]">
          {swapNote}
        </p>
      )}
      <StackRow>
        <Button
          size="sm"
          onClick={() => {
            resetBindings();
            setSwapNote(null);
          }}
        >
          {t("settings.shortcuts.restoreDefaults")}
        </Button>
      </StackRow>
    </Group>
  );
}
