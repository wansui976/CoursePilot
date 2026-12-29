/** 设置页通用的行、分组与字段组件（仿系统设置的分组卡片风格）。 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Check, Info, X } from "lucide-react";
import { ErrorNote } from "@/ui/ErrorNote";
import { TextSkeleton } from "@/ui/skeleton";

export const FIELD =
  "w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm text-[var(--text-strong)] outline-none transition placeholder:text-[var(--text-faint)]";

/** 设置页的下拉框与其它表单共用 ui/select（去掉原生外观、自绘箭头）。 */
export { Select } from "@/ui/select";

/**
 * 一组设置。hint 是对整组的说明，收进标题旁的 ⓘ；footnote 只留给要一直看得见的反馈
 * （如「已保存」），说明文字不要再写成脚注。
 */
export function Group({
  header,
  hint,
  aside,
  footnote,
  children,
}: {
  header?: string;
  hint?: ReactNode;
  /** 标题那行最右边的小控件（比如「30 天」这种范围选择）。 */
  aside?: ReactNode;
  footnote?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="mb-9">
      {header && (
        // 衬线小节标题后一道发丝线拉到边：和课程知识页、学习面板同一种写法。
        <div className="mb-2.5 flex min-h-[28px] items-center gap-2">
          <h3 className="font-[family-name:var(--font-display)] ca-t-md font-medium text-[var(--text-strong)]">
            {header}
          </h3>
          {hint && <HintButton label={header} hint={hint} />}
          <span aria-hidden="true" className="h-px min-w-4 flex-1 bg-[var(--border-faint)]" />
          {aside}
        </div>
      )}
      <div className="divide-y divide-[var(--border-faint)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)]">
        {children}
      </div>
      {footnote && (
        <p className="mt-2 px-1 text-xs leading-relaxed text-[var(--text-muted)]">{footnote}</p>
      )}
    </div>
  );
}

/**
 * 设置项的说明：不再在标签下铺一段小字（满屏都是说明，真正的开关反而找不到），
 * 收成标签旁的一个 ⓘ，点开才弹出。
 *
 * 弹层挂到 body 上、按按钮的位置 fixed 定位：设置分组卡片是 overflow:hidden，放在行里会被裁掉。
 * 点外面、按 Esc、页面滚动都会收起（滚动后位置就对不上了，不如直接收）。
 */
export function HintButton({ label, hint }: { label: string; hint: ReactNode }) {
  const { t } = useTranslation();
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  // 按钮靠近屏幕底部时（手机上「识别模型」这类长说明），往下展开会伸出屏幕。
  // 先按默认位置渲染，再在绘制前量高度，放不下就翻到按钮上方；两边都放不下就贴顶并限高滚动。
  const [placement, setPlacement] = useState<{ top: number; maxHeight?: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const id = useId();
  const open = anchor !== null;
  const close = useCallback(() => {
    setAnchor(null);
    setPlacement(null);
  }, []);

  useLayoutEffect(() => {
    if (!anchor || !popRef.current) return;
    const height = popRef.current.offsetHeight;
    const viewport = window.innerHeight;
    const below = anchor.bottom + 6;
    if (below + height <= viewport - 8) {
      setPlacement({ top: below });
      return;
    }
    const above = anchor.top - height - 6;
    if (above >= 8) setPlacement({ top: above });
    else setPlacement({ top: 8, maxHeight: viewport - 16 });
  }, [anchor]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (popRef.current?.contains(target) || buttonRef.current?.contains(target))) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // 只收说明，不让 Esc 再冒泡去关掉整个设置页。
      event.preventDefault();
      event.stopPropagation();
      close();
      buttonRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    // 说明太长时弹层自己会滚(手机上常见)：滚它自己不算滚页面，不收起。
    const onScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && popRef.current?.contains(target)) return;
      close();
    };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [close, open]);

  // 弹层贴在按钮下方、左缘对齐；右边放不下就往左挪，始终留在视口里。
  const width = Math.min(320, (typeof window === "undefined" ? 1024 : window.innerWidth) - 24);
  const left = anchor
    ? Math.max(12, Math.min(anchor.left - 10, window.innerWidth - width - 12))
    : 0;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="ca-hint-button"
        aria-label={t("settings.hintFor", { label })}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={(event) => {
          if (open) {
            close();
          } else {
            setPlacement(null);
            setAnchor(event.currentTarget.getBoundingClientRect());
          }
        }}
      >
        <Info aria-hidden="true" className="h-3.5 w-3.5" />
      </button>
      {anchor &&
        createPortal(
          <div
            ref={popRef}
            id={id}
            role="note"
            aria-label={t("settings.hintFor", { label })}
            className="ca-hint-pop"
            style={{
              top: placement?.top ?? anchor.bottom + 6,
              left,
              width,
              maxHeight: placement?.maxHeight,
            }}
          >
            {hint}
          </div>,
          document.body,
        )}
    </>
  );
}

/**
 * 设置项的标签 + 可选的 ⓘ 说明 + 可选的状态。
 *
 * 说明（hint）是「这一项是干什么的」，收进 ⓘ；状态（status）是「现在怎么样」——密钥配没配、
 * 检查更新的结果、刚操作完的反馈——藏起来就等于没告诉用户，始终写在标签下。
 */
/** 标签旁的小标签：一两个字的状态（「已配置」「未配置」），比一行小字省地方、一眼能看到。 */
export type RowTag = { text: string; tone?: "ok" | "neutral" };

function RowLabel({
  label,
  hint,
  status,
  tag,
  htmlFor,
}: {
  label: string;
  hint?: ReactNode;
  status?: ReactNode;
  tag?: RowTag;
  htmlFor?: string;
}) {
  return (
    <>
      <div className="flex items-center gap-1">
        <label
          htmlFor={htmlFor}
          className="block text-sm font-medium tracking-[-0.01em] text-[var(--text-strong)]"
        >
          {label}
        </label>
        {hint && <HintButton label={label} hint={hint} />}
        {tag && (
          <span className="ca-row-tag" data-tone={tag.tone ?? "neutral"}>
            {tag.text}
          </span>
        )}
      </div>
      {status && <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-muted)]">{status}</p>}
    </>
  );
}

/**
 * 一行设置：标签在左、控件在右（紧凑）。hint 收在标签旁的 ⓘ 里，点开看；status 常显在标签下。
 *
 * 窄屏默认把控件换到下一行、占满整行——下拉框和输入框需要这个宽度。开关、按钮、
 * 一小段数值这类窄控件不该跟着换行（否则标签一行、控件孤零零一行，整页高度翻倍，
 * 也不像系统设置的列表），用 layout="inline" 保持左右排列。
 */
export function Row({
  label,
  hint,
  status,
  tag,
  htmlFor,
  layout = "stack",
  children,
}: {
  label: string;
  hint?: ReactNode;
  status?: ReactNode;
  tag?: RowTag;
  htmlFor?: string;
  layout?: "stack" | "inline";
  children: ReactNode;
}) {
  const inline = layout === "inline";
  // 标签下有一行状态时要更宽才读得顺：留不出 12 个字宽，控件就换到下一行。
  const labelWidth = status ? "min-w-[12em]" : "min-w-[7em]";
  return (
    <div
      className={
        inline
          ? // 窄屏（320 宽）放不下时控件换到下一行，而不是把标签挤成一字一行。
            "flex min-h-[44px] flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3"
          : "flex min-h-[44px] flex-col gap-1.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
      }
    >
      <div className={inline ? `${labelWidth} flex-1` : "min-w-0"}>
        <RowLabel label={label} hint={hint} status={status} tag={tag} htmlFor={htmlFor} />
      </div>
      <div className={inline ? "min-w-0 max-w-full" : "w-full sm:w-auto sm:flex-none"}>{children}</div>
    </div>
  );
}

/** 整行铺开的设置（控件较宽或多行时用）：标签在上、控件占满整行。 */
export function StackRow({
  label,
  hint,
  status,
  htmlFor,
  children,
}: {
  label?: string;
  hint?: ReactNode;
  status?: ReactNode;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <div className="px-4 py-3.5">
      {label ? (
        <RowLabel label={label} hint={hint} status={status} htmlFor={htmlFor} />
      ) : (
        // 没有标签的整行（极少）：没地方挂 ⓘ，说明照旧写在上面。
        hint && <p className="text-xs leading-relaxed text-[var(--text-muted)]">{hint}</p>
      )}
      <div className={label || hint ? "mt-2" : ""}>{children}</div>
    </div>
  );
}

/** 一组的内容还没读出来：几条骨架。不先按默认值画（开关、0、「还没有」都会被当成真的）。 */
export function GroupLoading({ label, lines = 3 }: { label?: string; lines?: number }) {
  return <TextSkeleton lines={lines} className="p-4" label={label} />;
}

/** 一组的内容没读出来、或这组里的操作没成：原因和重试，和别处的报错同一种写法。 */
export function GroupError({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="px-4 py-3">
      <ErrorNote error={error} onRetry={onRetry} />
    </div>
  );
}

export function SavedBadge({ text, isError = false }: { text: string; isError?: boolean }) {
  if (!text) return null;
  return (
    <span
      role={isError ? "alert" : "status"}
      aria-live={isError ? "assertive" : "polite"}
      aria-atomic="true"
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${
        isError
          ? "bg-[var(--status-err-bg)] text-[var(--status-err)]"
          : "bg-[var(--status-ok-bg)] text-[var(--status-ok)]"
      }`}
    >
      {isError ? <X className="h-3 w-3" /> : <Check className="h-3 w-3" />}
      {text}
    </span>
  );
}

/** 几档互斥选项的分段按钮（阅读字号、界面密度、代理方式）。 */
export function Segmented<K extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { key: K; label: string }[];
  value: K;
  onChange: (key: K) => void;
}) {
  return (
    <div role="group" aria-label={label} className="inline-flex rounded-md border border-[var(--border-subtle)] p-0.5">
      {options.map((option) => {
        const selected = value === option.key;
        return (
          <button
            key={option.key}
            type="button"
            aria-pressed={selected}
            onClick={() => onChange(option.key)}
            className={`ca-touch-44 rounded-[var(--r-sm)] px-3 py-1 text-xs transition-colors ${
              selected
                ? "bg-[var(--surface-card-hover)] font-medium text-[var(--text-strong)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-strong)]"
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
