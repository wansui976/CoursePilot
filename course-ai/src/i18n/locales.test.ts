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

const PLURAL = /_(zero|one|two|few|many|other)$/;
const base = (key: string) => key.replace(PLURAL, "");

// 只在中文里用的键：英文走 Intl.DateTimeFormat，不查这两条（见 lib/time.ts）。
const ZH_ONLY = new Set(["time.dateSameYear", "time.dateWithYear"]);

describe("语言包", () => {
  const zhKeys = new Set(keys(zh as Tree).map(base));
  const enKeys = new Set(keys(en as Tree).map(base));

  it("中文有的文案英文也有（不然英文界面里冒出中文）", () => {
    const missing = [...zhKeys].filter((key) => !enKeys.has(key) && !ZH_ONLY.has(key));
    expect(missing).toEqual([]);
  });

  it("英文有的文案中文也有", () => {
    expect([...enKeys].filter((key) => !zhKeys.has(key))).toEqual([]);
  });
});
