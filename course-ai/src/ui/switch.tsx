import { cn } from "@/lib/utils";

/** 系统设置风格的开关：role="switch" + aria-checked。
 *  44px 触摸区由 .ca-switch 的透明伪元素补足，不能借用 ca-touch-44：那条规则用
 *  min-width/min-height 撑命中区，会把 32×18 的药丸拉成 44×44 的圆——触屏上开与关
 *  都成了一个带白点的圆球，像单选按钮而不是开关。 */
export function Switch({
  id,
  checked,
  onCheckedChange,
  className,
  disabled,
  "aria-label": ariaLabel,
}: {
  id?: string;
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  className?: string;
  /** 用不上时（没有可选的内容）灰掉、点不动。 */
  disabled?: boolean;
  "aria-label"?: string;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "ca-switch inline-flex h-[18px] w-[32px] flex-none items-center rounded-full transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-50",
        // 关着的轨道用控件描边色（--border-control，和白底 / 黑板底都过 3:1）：
        // 原来的 --border-strong 和卡片底只差 1.5:1，关着的开关几乎看不出是个开关。
        checked
          ? "bg-[var(--accent)]"
          : "bg-[var(--border-control)]",
        className,
      )}
    >
      <span
        className={cn(
          "block h-[14px] w-[14px] rounded-full bg-[var(--knob)] shadow-[var(--shadow-raise)]",
          checked ? "translate-x-[16px]" : "translate-x-[2px]",
        )}
      />
    </button>
  );
}
