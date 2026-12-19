import { describe, expect, it } from "vitest";
import { CHATGPT_BASE_URL, isChatGpt, isHuggingFace, isOpenRouter, presetFor } from "./llmPresets";
import { isAccountChannel, isUnofficialChannel, requiresKey } from "@/features/settings/llm/profiles";
import type { LlmProfile } from "./types";

function profile(base_url: string, kind: LlmProfile["kind"] = "openai"): LlmProfile {
  return { id: "p", name: "p", kind, base_url, model: "m" } as LlmProfile;
}

describe("ChatGPT plan profile", () => {
  it("is recognised by host only, like the backend", () => {
    expect(isChatGpt(profile(CHATGPT_BASE_URL))).toBe(true);
    expect(isChatGpt(profile(" HTTPS://ChatGPT.com/ "))).toBe(true);
    expect(isChatGpt(profile("https://www.chatgpt.com/x"))).toBe(true);
    expect(isChatGpt(profile("https://api.openai.com/v1"))).toBe(false);
    expect(isChatGpt(profile("https://chatgpt.com.evil.example"))).toBe(false);
    expect(isChatGpt(profile(CHATGPT_BASE_URL, "anthropic"))).toBe(false);
  });

  it("signs in instead of taking a key and is not marked unofficial", () => {
    const chatgpt = profile(presetFor("chatgpt").base_url);
    expect(presetFor("chatgpt").keyRequired).toBe(false);
    expect(isAccountChannel(chatgpt)).toBe(true);
    expect(requiresKey(chatgpt)).toBe(false);
    expect(isUnofficialChannel(chatgpt)).toBe(false);
    expect(isUnofficialChannel(profile("https://copilot.tencent.com/v2"))).toBe(true);
  });
});

describe("official sign-in on key-based profiles", () => {
  it("recognises Hugging Face and OpenRouter by https host only, like the backend", () => {
    expect(isHuggingFace(profile(presetFor("huggingface").base_url))).toBe(true);
    expect(isHuggingFace(profile("HTTPS://Router.HuggingFace.co/v1/"))).toBe(true);
    expect(isHuggingFace(profile("http://router.huggingface.co/v1"))).toBe(false);
    expect(isHuggingFace(profile("https://router.huggingface.co.evil.example/v1"))).toBe(false);
    expect(isHuggingFace(profile("https://router.huggingface.co/v1", "anthropic"))).toBe(false);
    expect(isOpenRouter(profile(presetFor("openrouter").base_url))).toBe(true);
    expect(isOpenRouter(profile("http://openrouter.ai/api/v1"))).toBe(false);
    expect(isOpenRouter(profile("https://api.openrouter.ai.example/v1"))).toBe(false);
  });

  it("still takes a key: signing in is optional, not an account channel", () => {
    const hf = profile(presetFor("huggingface").base_url);
    expect(isAccountChannel(hf)).toBe(false);
    expect(requiresKey(hf)).toBe(true);
    expect(isAccountChannel(profile(presetFor("openrouter").base_url))).toBe(false);
  });
});
