import type { ProviderKind } from "@/lib/types";

/**
 * 新增配置时的预设。只放「地址 + 协议 + 一个能用的模型名」，用户点「获取模型」
 * 之后可以换成任何自己有权限的模型；模型名只是给一个不空的起点。
 *
 * 默认取各家「中档、省钱」的那一档（2026-11 核对过）：讲稿要过章节、摘要、笔记、出题好几遍，
 * 旗舰模型贵几倍、对这些任务提升不大。DeepSeek 官方现在的名字是 deepseek-flash（deepseek-chat
 * 已不在文档里）；OpenRouter 的 Anthropic 模型名用点号（claude-sonnet-5.5），与 Anthropic 官方不同。
 *
 * 价格与上下文不写死在这里：那由后端目录 + 接口返回决定，避免两处数据打架。
 */
export interface LlmPreset {
  key: string;
  name: string;
  kind: ProviderKind;
  base_url: string;
  model: string;
  api_version?: string;
  /** false = 该协议不需要 Key（本地 Ollama）。 */
  keyRequired?: boolean;
  custom?: boolean;
  /** 只有电脑上能用（本机小模型）：手机、平板上不列。 */
  desktopOnly?: boolean;
}

/**
 * 本机小模型配置的 Base URL：不是真地址，只用来认出这份配置（后端 `llm/local.rs`），
 * 请求发给应用自己起的 llama-server。
 */
export const LOCAL_LLM_BASE_URL = "http://127.0.0.1/coursepilot-local";

/** 这份配置是不是本机小模型：和后端 `local::is_local_profile` 同一个判断。 */
export function isLocalLlm(profile: { kind: ProviderKind; base_url: string }): boolean {
  return profile.kind === "openai" && profile.base_url.trim().replace(/\/+$/, "") === LOCAL_LLM_BASE_URL;
}

/** WorkBuddy 配置的 Base URL。只用来认出这份配置，请求地址在后端写死。 */
export const WORKBUDDY_BASE_URL = "https://copilot.tencent.com/v2";

/** ChatGPT 套餐配置的 Base URL。只用来认出这份配置，请求只发往 api.openai.com（后端写死）。 */
export const CHATGPT_BASE_URL = "https://chatgpt.com";

/** 这份配置是不是 ChatGPT 套餐：和后端 `chatgpt::is_chatgpt` 同一个判断，只认主机。 */
export function isChatGpt(profile: { kind: ProviderKind; base_url: string }): boolean {
  if (profile.kind !== "openai") return false;
  try {
    const host = new URL(profile.base_url.trim()).hostname.toLowerCase();
    return host === "chatgpt.com" || host === "www.chatgpt.com";
  } catch {
    return false;
  }
}

/** 主机是 `host`（只认 https）：和后端按主机认配置同一个判断。 */
function httpsHost(profile: { kind: ProviderKind; base_url: string }, host: string): boolean {
  if (profile.kind !== "openai") return false;
  try {
    const url = new URL(profile.base_url.trim());
    return url.protocol === "https:" && url.hostname.toLowerCase() === host;
  } catch {
    return false;
  }
}

/** Hugging Face 推理服务的地址（OpenAI 兼容）。 */
export const HUGGINGFACE_BASE_URL = "https://router.huggingface.co/v1";
/** Hugging Face 的账单页：用量、余额、充值都在这里。 */
export const HUGGINGFACE_BILLING_URL = "https://huggingface.co/settings/billing";

/**
 * 这份配置是不是 Hugging Face 推理服务：和后端 `huggingface::is_huggingface` 同一个判断。
 * 是的话可以在配置上用 Hugging Face 账号登录（登录了就不用填 Access Token）。
 */
export function isHuggingFace(profile: { kind: ProviderKind; base_url: string }): boolean {
  return httpsHost(profile, "router.huggingface.co");
}

/** 这份配置是不是直连 OpenRouter：是的话可以在浏览器里授权拿 Key（后端 `openrouter.rs`）。 */
export function isOpenRouter(profile: { kind: ProviderKind; base_url: string }): boolean {
  return httpsHost(profile, "openrouter.ai");
}

/** 这份配置是不是 WorkBuddy：和后端 `workbuddy::is_workbuddy` 同一个判断，只认主机。 */
export function isWorkBuddy(profile: { kind: ProviderKind; base_url: string }): boolean {
  if (profile.kind !== "openai") return false;
  try {
    return new URL(profile.base_url.trim()).hostname.toLowerCase() === "copilot.tencent.com";
  } catch {
    return false;
  }
}

/** 这份配置是不是 Qoder：和后端 `qoder::is_qoder` 同一个判断，只认两个站点主机。 */
export function isQoder(profile: { kind: ProviderKind; base_url: string }): boolean {
  if (profile.kind !== "openai") return false;
  try {
    const host = new URL(profile.base_url.trim()).hostname.toLowerCase();
    return ["qoder.com", "www.qoder.com", "qoder.com.cn", "www.qoder.com.cn"].includes(host);
  } catch {
    return false;
  }
}

/** 这份配置是不是 Trae：和后端 `trae::is_trae` 同一个判断。 */
export function isTrae(profile: { kind: ProviderKind; base_url: string }): boolean {
  if (profile.kind !== "openai") return false;
  try {
    const host = new URL(profile.base_url.trim()).hostname.toLowerCase();
    return ["trae.cn", "www.trae.cn", "trae.com.cn", "www.trae.com.cn", "trae.ai", "www.trae.ai"].includes(host);
  } catch {
    return false;
  }
}

export const LLM_PRESETS: LlmPreset[] = [
  {
    key: "openai",
    name: "OpenAI",
    kind: "openai",
    base_url: "https://api.openai.com/v1",
    model: "gpt-5.4-mini",
  },
  {
    key: "deepseek",
    name: "DeepSeek",
    kind: "openai",
    base_url: "https://api.deepseek.com",
    model: "deepseek-flash",
  },
  {
    key: "anthropic",
    name: "Anthropic",
    kind: "anthropic",
    base_url: "https://api.anthropic.com",
    model: "claude-sonnet-5-5",
  },
  {
    key: "gemini",
    name: "Google Gemini",
    kind: "gemini",
    base_url: "https://generativelanguage.googleapis.com",
    model: "gemini-3.8-flash",
  },
  {
    key: "ollama",
    name: "Ollama",
    kind: "ollama",
    base_url: "http://127.0.0.1:11434",
    model: "llama3.1:8b",
    keyRequired: false,
  },
  {
    key: "azure",
    name: "Azure OpenAI",
    kind: "azure_openai",
    base_url: "https://YOUR-RESOURCE.openai.azure.com",
    model: "gpt-5.4-mini",
    api_version: "2024-10-21",
  },
  {
    key: "openrouter",
    name: "OpenRouter",
    kind: "openai",
    base_url: "https://openrouter.ai/api/v1",
    model: "openai/gpt-5.4-mini",
  },
  // Hugging Face 推理服务（Inference Providers）：可以在配置上用 Hugging Face 账号登录
  // （官方的 Sign in with HF，后端 `llm/huggingface.rs`），也可以照旧填 Access Token。
  {
    key: "huggingface",
    name: "Hugging Face",
    kind: "openai",
    base_url: HUGGINGFACE_BASE_URL,
    model: "deepseek-ai/DeepSeek-V4.1-Flash",
  },
  // OpenCode 按量付费（控制台的 API Key）。每个文本模型都能走 OpenAI 的 chat/completions，
  // 它自己转换；免费模型只能在 OpenCode 里用，列模型时不列。OpenCode Go 订阅是给编程助手的，
  // 官方要求「典型的编程助手流量」，这里不做预设。
  {
    key: "opencode",
    name: "OpenCode",
    kind: "openai",
    base_url: "https://opencode.ai/inference/openai/v1",
    model: "glm-5.3-flash",
  },
  {
    key: "moonshot",
    name: "Moonshot Kimi",
    kind: "openai",
    base_url: "https://api.moonshot.cn/v1",
    model: "kimi-k2.6",
  },
  {
    key: "zhipu",
    name: "智谱 GLM",
    kind: "openai",
    base_url: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-5.3",
  },
  {
    key: "qwen",
    name: "通义千问（百炼）",
    kind: "openai",
    base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen3.5-plus",
  },
  // 百炼 / 千问AI平台的 Token Plan（订阅套餐，Key 以 sk-sp- 开头）有自己的地址，按量的 Key
  // 和地址在这里都用不了。这两个接口不提供模型列表，「获取模型」会给出官方文档里的已知
  // 模型（含百炼托管的 DeepSeek）。
  {
    key: "bailian-token-plan",
    name: "阿里云百炼 Token Plan",
    kind: "openai",
    base_url: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    model: "deepseek-v4.1-flash",
  },
  {
    key: "qianwen",
    name: "千问AI平台（qianwenai.com）",
    kind: "openai",
    base_url: "https://maas.qianwenaiapi.com/compatible-mode/v1",
    model: "qwen3.8-flash",
  },
  {
    key: "qianwen-token-plan",
    name: "千问AI平台 Token Plan",
    kind: "openai",
    base_url: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
    model: "deepseek-v4.1-flash",
  },
  {
    key: "siliconflow",
    name: "SiliconFlow",
    kind: "openai",
    base_url: "https://api.siliconflow.cn/v1",
    model: "deepseek-ai/DeepSeek-V4.1-Flash",
  },
  // 本机小模型：下一个 1～3GB 的 Qwen3.5，用安装包里带的 llama.cpp 在这台电脑上跑，不联网不花钱；
  // 只接章节、摘要、脑图这几样（后端 `local::supports`），别的步骤交给在线模型或跳过。
  // 模型按内存推荐的那一档填（`LlmSettingsPanel` 的 `addPreset`），这里写轻的那档。
  {
    key: "local",
    name: "本机小模型",
    kind: "openai",
    base_url: LOCAL_LLM_BASE_URL,
    model: "local:qwen3.5-2b",
    keyRequired: false,
    desktopOnly: true,
  },
  // OpenAI 官方的「使用 ChatGPT 登录」：不填 Key，在配置卡上用浏览器登录，扣 ChatGPT 套餐额度
  // （后端 `llm/chatgpt.rs`）。模型名照 OpenAI 接入说明里的例子，获取模型后可换。
  {
    key: "chatgpt",
    name: "ChatGPT 套餐",
    kind: "openai",
    base_url: CHATGPT_BASE_URL,
    model: "gpt-6.1-sol",
    keyRequired: false,
  },
  // 非官方接口：WorkBuddy（腾讯 CodeBuddy 个人版）没有公开 API，用的是登录后的积分。
  // 后端按这个主机认出它（`llm/workbuddy.rs`），不填 Key，在配置卡上登录；卡上先写风险。
  {
    key: "workbuddy",
    name: "WorkBuddy 积分（非官方）",
    kind: "openai",
    base_url: WORKBUDDY_BASE_URL,
    model: "deepseek-v4.1-flash",
    keyRequired: false,
  },
  // Qoder / Trae 同样没有公开 API，用登录态换额度；具体协议与风险见后端 `llm/qoder.rs`、`llm/trae.rs`。
  {
    key: "qoder",
    name: "Qoder 积分（非官方）",
    kind: "openai",
    base_url: "https://qoder.com.cn",
    model: "auto",
    keyRequired: false,
  },
  {
    key: "trae",
    name: "Trae 积分（非官方）",
    kind: "openai",
    base_url: "https://www.trae.cn",
    model: "glm-5.2",
    keyRequired: false,
  },
  {
    key: "custom",
    name: "自定义",
    kind: "openai",
    base_url: "https://api.openai.com/v1",
    model: "",
    custom: true,
  },
];

export function presetFor(key: string): LlmPreset {
  return LLM_PRESETS.find((preset) => preset.key === key) ?? LLM_PRESETS[LLM_PRESETS.length - 1];
}
