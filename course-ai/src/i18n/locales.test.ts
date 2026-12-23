import { describe, expect, it } from "vitest";
import en from "./locales/en.json";
import zh from "./locales/zh-CN.json";

type Tree = { [key: string]: string | Tree };

function keys(tree: Tree, prefix = ""): string[] {
  return Object.entries(tree).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return typeof value === "string" ? [path] : keys(value, path);
  });
}

function entries(tree: Tree, prefix = ""): [string, string][] {
  return Object.entries(tree).flatMap(([key, value]): [string, string][] => {
    const path = prefix ? `${prefix}.${key}` : key;
    return typeof value === "string" ? [[path, value]] : entries(value, path);
  });
}

const PLURAL = /_(zero|one|two|few|many|other)$/;
const base = (key: string) => key.replace(PLURAL, "");

// 只在中文里用的键：英文走 Intl.DateTimeFormat，不查这两条（见 lib/time.ts）。
const ZH_ONLY = new Set(["time.dateSameYear", "time.dateWithYear"]);

// 数字是固定的上限、门槛或总数，不会是 1。
const NEVER_ONE = new Set([
  "ragSearch.truncatedNote",
  "settings.remoteSync.e2ee.tooShort",
  "settings.mcp.hint",
  "assistant.conversationLimitReached",
  "documentImport.chars",
  "setupWizard.llm.basisHistory",
]);

describe("语言包", () => {
  const zhKeys = new Set(keys(zh as Tree).map(base));
  const enKeys = new Set(keys(en as Tree).map(base));

  it("中文有的文案英文也有（不然英文界面里冒出中文）", () => {
    const missing = [...zhKeys].filter((key) => !enKeys.has(key) && !ZH_ONLY.has(key));
    expect(missing).toEqual([]);
  });

  it("英文带数量的文案都有单数写法（不然界面上写「1 videos」）", () => {
    const messages = new Map(entries(en as Tree));
    const missing = [...messages]
      .filter(([key, text]) => !PLURAL.test(key) && /\{\{count\}\} ([a-z-]+ )?[a-z]+s\b/.test(text))
      .map(([key]) => key)
      .filter((key) => !messages.has(`${key}_one`) && !NEVER_ONE.has(key));
    expect(missing).toEqual([]);
  });

  it("英文有的文案中文也有", () => {
    expect([...enKeys].filter((key) => !zhKeys.has(key))).toEqual([]);
  });
});
