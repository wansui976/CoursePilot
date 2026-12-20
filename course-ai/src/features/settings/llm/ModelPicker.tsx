import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ChevronDown, LoaderCircle, RefreshCw } from "lucide-react";
import { FIELD } from "@/features/settings/primitives";
import { useAnchoredPosition } from "@/ui/anchoredPosition";
import { formatPricePerMillion } from "@/lib/aiUsageFormat";
import type { ModelInfo } from "@/lib/types";
import { formatTokens } from "./profiles";
import { isImeComposing } from "@/lib/ime";

/** 一份配置的模型列表 / 拉取状态。拉列表不算「未保存修改」。 */
export interface ModelState {
  models: ModelInfo[];
  fetchedAt?: number;
  note?: string;
  error?: string;
  loading?: boolean;
}

/**
 * 模型名：可以直接打，也可以从服务商给的列表里挑。列表第一次展开时才去拉（要 Key、要联网），
 * 每个模型一行，右边写上下文和参考价。不用原生 datalist：各平台长得不一样，WebKit 上也放不下这些。
 */
export function ModelPicker({
  id,
  label,
  value,
  onChange,
  state,
  onLoad,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (model: string) => void;
  state: ModelState | undefined;
  /** 拉列表；refresh 绕过缓存。 */
  onLoad: (refresh: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  // 打字时按打的字筛；点箭头展开时显示全部（null）。
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const position = useAnchoredPosition(open, wrapRef, panelRef, { gap: 4 });

  const models = state?.models ?? [];
  const needle = query?.trim().toLowerCase() ?? "";
  const shown = needle ? models.filter((model) => model.id.toLowerCase().includes(needle)) : models;

  function show(filter: string | null) {
    setQuery(filter);
    setActive(0);
    setOpen(true);
    if (!state || (!state.fetchedAt && !state.loading && !state.error)) onLoad(false);
  }

  function pick(model: string) {
    onChange(model);
    setOpen(false);
    setQuery(null);
  }

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (wrapRef.current?.contains(target) || panelRef.current?.contains(target))) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) show(null);
      else setActive((index) => Math.min(index + 1, Math.max(0, shown.length - 1)));
    } else if (event.key === "ArrowUp" && open) {
      event.preventDefault();
      setActive((index) => Math.max(0, index - 1));
    } else if (event.key === "Enter" && open && shown[active] && !isImeComposing(event)) {
      // 用拼音输入法打英文时，回车是上屏，不是选中高亮的那个模型。
      event.preventDefault();
      pick(shown[active].id);
    } else if (event.key === "Escape" && open) {
      // 只收列表，不让 Esc 再去关掉整个设置页。
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    }
  }

  const meta = (model: ModelInfo) =>
    [
      formatTokens(model.context_window),
      model.credit_multiplier != null ? `×${model.credit_multiplier}` : null,
      model.input_price != null || model.output_price != null
        ? `${formatPricePerMillion(model.input_price, i18n.language) ?? "—"} / ${
            formatPricePerMillion(model.output_price, i18n.language) ?? "—"
          }`
        : null,
    ]
      .filter(Boolean)
      .join(" · ");

  return (
    <div ref={wrapRef} className="relative">
      <input
        id={id}
        aria-label={label}
        role="combobox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        // 方向键挪高亮时读屏要跟着念当前那个模型。
        aria-activedescendant={open && shown[active] ? `${listId}-${active}` : undefined}
        aria-autocomplete="list"
        autoComplete="off"
        spellCheck={false}
        className={`${FIELD} pr-9 font-[family-name:var(--font-mono)] text-[length:var(--fs-sm)]`}
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
          show(event.target.value);
        }}
        onKeyDown={onKeyDown}
        onBlur={(event) => {
          // Tab 走开就收起列表（点列表里的项不会让输入框失焦）。
          const next = event.relatedTarget as Node | null;
          if (next && (wrapRef.current?.contains(next) || panelRef.current?.contains(next))) return;
          setOpen(false);
        }}
      />
      <button
        type="button"
        tabIndex={-1}
        aria-label={t("llmSettings.modelList")}
        onClick={() => (open ? setOpen(false) : show(null))}
        className="absolute right-1 top-1/2 grid h-8 w-8 -translate-y-1/2 place-items-center rounded text-[var(--text-muted)] transition hover:text-[var(--text-strong)]"
      >
        <ChevronDown aria-hidden="true" className="h-4 w-4" />
      </button>
      {open &&
        createPortal(
          <div
            ref={panelRef}
            style={{ ...position, width: wrapRef.current?.offsetWidth, zIndex: 60 }}
            className="max-h-72 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-panel)] p-1 text-sm shadow-[var(--shadow-pop)]"
          >
            {state?.loading ? (
              <p role="status" className="flex items-center gap-2 px-2.5 py-2 text-[var(--text-muted)]">
                <LoaderCircle aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
                {t("llmSettings.modelsLoading")}
              </p>
            ) : state?.error ? (
              <div className="flex items-start gap-2 px-2.5 py-2">
                <p role="alert" className="min-w-0 flex-1 break-words text-xs text-[var(--status-err)]">
                  {state.error}
                </p>
                <button
                  type="button"
                  onClick={() => onLoad(true)}
                  className="flex-none text-xs text-[var(--text-muted)] hover:text-[var(--text-strong)]"
                >
                  {t("llmSettings.retry")}
                </button>
              </div>
            ) : (
              <>
                <div id={listId} role="listbox" aria-label={label}>
                  {shown.map((model, index) => (
                    <div
                      key={model.id}
                      id={`${listId}-${index}`}
                      ref={index === active ? (el) => el?.scrollIntoView?.({ block: "nearest" }) : undefined}
                      role="option"
                      aria-selected={model.id === value.trim()}
                      onPointerMove={() => setActive(index)}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => pick(model.id)}
                      className={`flex cursor-pointer items-baseline gap-3 rounded-md px-2.5 py-1.5 ${
                        index === active ? "bg-[var(--surface-card-hover)]" : ""
                      }`}
                    >
                      <span className="min-w-0 truncate font-[family-name:var(--font-mono)] text-[length:var(--fs-sm)] text-[var(--text-strong)]">
                        {model.id}
                      </span>
                      <span className="ml-auto flex-none text-xs tabular-nums text-[var(--text-muted)]">
                        {meta(model)}
                      </span>
                    </div>
                  ))}
                </div>
                {shown.length === 0 && (
                  <p className="px-2.5 py-2 text-[var(--text-muted)]">{t("llmSettings.modelsEmpty")}</p>
                )}
                {state?.note && (
                  <p className="px-2.5 py-1.5 text-xs leading-relaxed text-[var(--text-muted)]">{state.note}</p>
                )}
                {state?.fetchedAt != null && (
                  <div className="mt-1 border-t border-[var(--border-faint)] px-1 pt-1">
                    <button
                      type="button"
                      onClick={() => onLoad(true)}
                      className="flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-[var(--text-muted)] hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
                    >
                      <RefreshCw aria-hidden="true" className="h-3 w-3" />
                      {t("llmSettings.refreshModels")}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
