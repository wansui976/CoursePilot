import type { QualityOption } from "./useQualityPresets";

/** 导入对话框里选清晰度的一行：左边写名字，右边一排分段，选中是中性底（和设置里的分段一样）。 */
export function QualityField({
  label,
  name,
  options,
  value,
  onChange,
}: {
  label: string;
  /** 单选组的 name：同一页里不能重名。 */
  name: string;
  options: QualityOption[];
  value: number | undefined;
  onChange: (value: number | undefined) => void;
}) {
  return (
    <fieldset className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      <legend className="sr-only">{label}</legend>
      <span aria-hidden="true" className="flex-none text-[var(--text-normal)]">{label}</span>
      <div className="inline-flex max-w-full flex-wrap rounded-md border border-[var(--border-subtle)] p-0.5">
        {options.map((option) => (
          <label
            key={option.label}
            className={`ca-touch-44 inline-flex cursor-pointer items-center rounded-[var(--r-sm)] px-2.5 py-1 tabular-nums transition-colors focus-within:ring-2 focus-within:ring-[var(--focus-ring)] ${
              value === option.value
                ? "bg-[var(--surface-card-hover)] font-medium text-[var(--text-strong)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-strong)]"
            }`}
          >
            <input
              type="radio"
              name={name}
              value={option.value ?? "best"}
              checked={value === option.value}
              onChange={() => onChange(option.value)}
              className="sr-only"
            />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
