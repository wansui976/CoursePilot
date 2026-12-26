import type { ReactNode } from "react";
import { HintButton } from "@/features/settings/primitives";

/**
 * 模型编辑区里的一行：和设置里别的行一样「左标签、右控件」，说明收进 ⓘ。
 * 左边让出单选点那一列，和上面那行的名字对齐；放不下时控件换到下一行占满。
 */
export function EditorRow({
  label,
  hint,
  htmlFor,
  wide = false,
  children,
}: {
  label: string;
  hint?: ReactNode;
  htmlFor?: string;
  /** 输入框、下拉框这类要宽度的控件。 */
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-[48px] flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-4 py-2 sm:pl-11">
      <div className="flex min-w-[6em] items-center gap-1">
        <label htmlFor={htmlFor} className="text-sm font-medium text-[var(--text-strong)]">
          {label}
        </label>
        {hint && <HintButton label={label} hint={hint} />}
      </div>
      {/* 不写 flex-none：账号名很长时要能缩成省略号，不然整页被横着撑开。 */}
      <div className={wide ? "w-full sm:w-[min(320px,60%)] sm:flex-none" : "flex min-w-0 max-w-full items-center gap-2"}>
        {children}
      </div>
    </div>
  );
}
