import { isChatGpt, isLocalLlm, isQoder, isTrae, isWorkBuddy } from "@/lib/llmPresets";
import type { LlmProfile } from "@/lib/types";

/**
 * 「默认模型」用路由实现：保存时把这些任务全部指到选中的那份配置。
 * 讲稿提要不在列表里：它没有独立路由，后端固定让它跟随默认模型。
 * 字幕纠错和全局助手也在里面：原来它们不走路由，选的模型对它们不生效。
 */
export const ROUTING_TASKS = [
  "notes",
  "chapters",
  "summary",
  "quiz",
  "mindmap",
  "rag",
  "correction",
  "assistant",
] as const;

export function newProfileId(): string {
  return Math.random().toString(36).slice(2, 10);
}

/** 非官方的积分通道（WorkBuddy / Qoder / Trae）：地址、协议定死，在配置里登录，不填 Key。 */
export function isAccountChannel(profile: Pick<LlmProfile, "kind" | "base_url">): boolean {
  return isChatGpt(profile) || isUnofficialChannel(profile);
}

/** 没有公开接口、按客户端协议接的积分通道（列表上挂「非官方」小签）。ChatGPT 套餐是官方接法，不算。 */
export function isUnofficialChannel(profile: Pick<LlmProfile, "kind" | "base_url">): boolean {
  return isWorkBuddy(profile) || isQoder(profile) || isTrae(profile);
}

/** 列表里显示的名字：旁边已经挂着「非官方」小签的，名字末尾那个「（非官方）」不再写一遍，给模型名让地方。 */
export function rowName(profile: Pick<LlmProfile, "kind" | "base_url" | "name">): string {
  if (!isUnofficialChannel(profile)) return profile.name;
  return profile.name.replace(/\s*[（(]非官方[)）]\s*$/, "") || profile.name;
}

/** 和后端 `requires_key` 一致：Ollama、本机小模型没有鉴权通道，积分通道在配置里登录。 */
export function requiresKey(profile: LlmProfile): boolean {
  if (profile.kind === "ollama") return false;
  if (isAccountChannel(profile) || isLocalLlm(profile)) return false;
  return profile.key_required ?? true;
}

/** 是否会向同一个地址、按同一种协议发请求；与后端 `models::same_connection` 对齐。 */
export function sameConnection(a: LlmProfile, b: LlmProfile): boolean {
  const url = (value: string) => value.trim().replace(/\/+$/, "");
  const opt = (value?: string | null) => (value ?? "").trim();
  return (
    a.kind === b.kind &&
    url(a.base_url) === url(b.base_url) &&
    opt(a.api_version) === opt(b.api_version) &&
    opt(a.deployment) === opt(b.deployment) &&
    opt(a.models_path) === opt(b.models_path)
  );
}

/** 直连 DeepSeek 官方（和后端 is_deepseek_official 同一个判断：只认这个主机）。 */
export function isDeepSeekOfficial(baseUrl: string): boolean {
  try {
    return new URL(baseUrl.trim()).hostname.toLowerCase() === "api.deepseek.com";
  } catch {
    return false;
  }
}

/** 128000 → 128K，1048576 → 1M。 */
export function formatTokens(value?: number | null): string | null {
  if (value == null || value <= 0) return null;
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
  return String(value);
}

/** 两份配置的内容是否一样（编辑区有没有改动）。空值和没写当成一样，不看键的先后。 */
export function sameProfile(a: LlmProfile, b: LlmProfile): boolean {
  const normalize = (profile: LlmProfile) =>
    JSON.stringify(
      Object.entries(profile)
        .filter(([, value]) => value != null && value !== "")
        .sort(([x], [y]) => x.localeCompare(y)),
    );
  return normalize(a) === normalize(b);
}
