import { useTranslation } from "react-i18next";
import { Check, CircleDashed, Minus, X } from "lucide-react";

/** 对错标签：状态色配图标和字，不只靠颜色。模拟考的逐题对照、同学去考试共用。 */
export function OutcomeMark({ outcome }: { outcome: "correct" | "partial" | "wrong" | "blank" }) {
  const { t } = useTranslation();
  const look = {
    correct: { icon: Check, color: "text-[var(--status-ok)]" },
    partial: { icon: CircleDashed, color: "text-[var(--status-warn)]" },
    wrong: { icon: X, color: "text-[var(--status-err)]" },
    blank: { icon: Minus, color: "text-[var(--text-muted)]" },
  }[outcome];
  const Icon = look.icon;
  return (
    <span className={`inline-flex flex-none items-center gap-0.5 text-xs font-medium ${look.color}`}>
      <Icon aria-hidden="true" className="h-3.5 w-3.5" />
      {t(`mockExam.outcome.${outcome}`)}
    </span>
  );
}
