import type { ReactNode } from "react";
import { TriangleAlert } from "lucide-react";

/**
 * 非官方积分通道（WorkBuddy / Qoder / Trae）登录前的那块：一段风险说明，底下「我了解」的勾，
 * 勾了才给登录。登录后不再出现（已经知道了，不必每次展开都占一大块）。
 */
export function RiskNote({
  title,
  body,
  acknowledge,
  acknowledged,
  onAcknowledgedChange,
  action,
}: {
  title: string;
  body: string;
  acknowledge: string;
  acknowledged: boolean;
  onAcknowledgedChange: (next: boolean) => void;
  /** 和勾挨着、靠右的操作（WorkBuddy 的「登录」）。 */
  action?: ReactNode;
}) {
  return (
    <div className="space-y-3 px-4 py-3 sm:pl-11">
      <div
        role="note"
        className="flex gap-2 rounded-md bg-[var(--status-warn-bg)] px-3 py-2.5 text-xs leading-relaxed text-[var(--text-normal)]"
      >
        <TriangleAlert aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 flex-none text-[var(--status-warn)]" />
        <p className="min-w-0">
          <span className="font-medium text-[var(--status-warn)]">{title}</span> {body}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <label className="flex min-h-[28px] cursor-pointer items-center gap-2 text-sm text-[var(--text-normal)]">
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(event) => onAcknowledgedChange(event.target.checked)}
            className="h-3.5 w-3.5 flex-none accent-[var(--text-strong)]"
          />
          {acknowledge}
        </label>
        {action}
      </div>
    </div>
  );
}
