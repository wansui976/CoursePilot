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
      <div role="note" className="ca-callout warn">
        <TriangleAlert aria-hidden="true" className="ca-callout-icon" />
        <p>
          <span className="font-medium text-[var(--text-strong)]">{title}</span> {body}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <label className="flex min-h-[28px] cursor-pointer items-center gap-2 text-sm text-[var(--text-normal)]">
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(event) => onAcknowledgedChange(event.target.checked)}
          />
          {acknowledge}
        </label>
        {action}
      </div>
    </div>
  );
}
