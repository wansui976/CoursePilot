import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Search, TriangleAlert } from "lucide-react";
import { Modal } from "@/ui/dialog";
import { LLM_PRESETS, type LlmPreset } from "@/lib/llmPresets";
import { isMobile } from "@/lib/platform";
import { coarsePointer } from "@/lib/useContainerWidth";

/** 格子的先后：国内常用的在前，国际的其次，本机、自定义、非官方的放最后。 */
const ORDER = [
  "deepseek",
  "qwen",
  "moonshot",
  "zhipu",
  "siliconflow",
  "bailian-token-plan",
  "qianwen",
  "qianwen-token-plan",
  "openai",
  "chatgpt",
  "anthropic",
  "gemini",
  "openrouter",
  "huggingface",
  "opencode",
  "azure",
  "local",
  "ollama",
  "custom",
  "workbuddy",
  "qoder",
  "trae",
];

/** 非官方的积分通道：格子上只写名字，旁边一个警示图标。 */
const UNOFFICIAL = new Map([
  ["workbuddy", "WorkBuddy"],
  ["qoder", "Qoder"],
  ["trae", "Trae"],
]);

function rank(preset: LlmPreset): number {
  const index = ORDER.indexOf(preset.key);
  return index < 0 ? ORDER.length - 2 : index;
}

/** 粘进搜索框的是一个地址：按自定义配置建，地址先填好。 */
function pastedUrl(text: string): URL | null {
  const trimmed = text.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    return new URL(trimmed);
  } catch {
    return null;
  }
}

/**
 * 「添加模型」：一格一个服务商，只写名字。点了就关掉对话框，在列表里展开一份新配置填 Key。
 * 搜索框也收地址：粘一个 Base URL 进来就是自定义。
 */
export function AddModelDialog({
  open,
  onOpenChange,
  onPick,
  onPickUrl,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (presetKey: string) => void;
  onPickUrl: (baseUrl: string) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const startRef = useRef<HTMLDivElement>(null);

  // 本机小模型只在电脑上跑得动：手机、平板上不列。
  const presets = useMemo(
    () => LLM_PRESETS.filter((preset) => !(preset.desktopOnly && isMobile())).sort((a, b) => rank(a) - rank(b)),
    [],
  );
  const needle = query.trim().toLowerCase();
  const url = pastedUrl(query);
  const shown = url
    ? []
    : presets.filter((preset) => {
        if (!needle) return true;
        const name = presetLabel(preset, t).toLowerCase();
        return name.includes(needle) || preset.key.includes(needle);
      });

  function close() {
    setQuery("");
    onOpenChange(false);
  }

  const tile =
    "flex min-h-[44px] items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card)] px-3 py-2 text-left text-sm font-medium text-[var(--text-strong)] transition hover:border-[var(--border-strong)] hover:bg-[var(--surface-card-hover)]";

  return (
    <Modal
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
      size="lg"
      className="sm:max-w-[600px]"
      title={t("llmSettings.addTitle")}
      // 触屏上一打开就聚焦搜索框会直接弹键盘：先落在内容开头。
      initialFocusRef={coarsePointer() ? startRef : searchRef}
    >
      <div ref={startRef} tabIndex={-1} className="ca-focus-start mt-4 space-y-3">
        <label className="flex h-9 items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 text-sm focus-within:border-[var(--focus-ring)]">
          <Search aria-hidden="true" className="h-4 w-4 flex-none text-[var(--text-faint)]" />
          <input
            ref={searchRef}
            type="search"
            aria-label={t("llmSettings.search")}
            placeholder={t("llmSettings.search")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="min-w-0 flex-1 bg-transparent text-[var(--text-strong)] outline-none placeholder:text-[var(--text-faint)] ca-inner-input"
          />
        </label>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">
          {url && (
            <button
              type="button"
              className={`${tile} col-span-full`}
              onClick={() => {
                onPickUrl(query.trim());
                close();
              }}
            >
              {t("llmSettings.customUrl", { host: url.host })}
            </button>
          )}
          {shown.map((preset) => (
            <button
              key={preset.key}
              type="button"
              className={tile}
              onClick={() => {
                onPick(preset.key);
                close();
              }}
            >
              <span className="min-w-0">{presetLabel(preset, t)}</span>
              {UNOFFICIAL.has(preset.key) && (
                <TriangleAlert
                  aria-label={t("llmSettings.unofficial")}
                  className="h-3.5 w-3.5 flex-none text-[var(--status-warn)]"
                />
              )}
            </button>
          ))}
        </div>
        {!url && shown.length === 0 && (
          <p className="py-2 text-sm text-[var(--text-muted)]">{t("llmSettings.noMatch")}</p>
        )}
      </div>
    </Modal>
  );
}

/** 格子上的名字：自定义按界面语言写；积分通道的「非官方」由旁边的警示图标表示。 */
function presetLabel(preset: LlmPreset, t: (key: string) => string): string {
  if (preset.custom) return t("llmSettings.customPreset");
  return UNOFFICIAL.get(preset.key) ?? preset.name;
}
