// @vitest-environment node
// 测试环境不处理 CSS（?raw 导入拿到的是空串），所以直接从磁盘读。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("..", import.meta.url));

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return cssFiles(path);
    return name.endsWith(".css") ? [path] : [];
  });
}

const sheets = Object.fromEntries(cssFiles(SRC).map((path) => [path.slice(SRC.length), readFileSync(path, "utf8")]));

/** 文件里所有选择器（去掉注释、@ 规则头），按逗号拆开。 */
function selectors(css: string): string[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: string[] = [];
  for (const match of withoutComments.matchAll(/([^{}]+)\{/g)) {
    const head = match[1].trim();
    if (!head || head.startsWith("@")) continue;
    out.push(...head.split(",").map((part) => part.trim()));
  }
  return out;
}

describe("高亮伪元素（::selection / ::highlight）只挂在某个容器下面", () => {
  // 每个元素都匹配高亮伪元素时，Chromium 一重算 <html>（view transition 的开始和结束都会）
  // 就连带重算整页：打开视频那一下白算 1700 多个元素。写成 `body ::selection`、
  // `.ca-paper-sheet ::highlight(…)` 这样，<html> 自己不带高亮样式，就不会连带。
  it("没有裸的、挂在 html / :root / * 上的高亮规则", () => {
    expect(Object.keys(sheets).length).toBeGreaterThan(5);
    const offenders: string[] = [];
    for (const [file, css] of Object.entries(sheets)) {
      for (const selector of selectors(css)) {
        if (!/::(selection|highlight\()/.test(selector)) continue;
        const subject = selector.replace(/::(selection|highlight\([^)]*\))/, "").trim();
        if (subject === "" || /^(\*|html|:root)$/.test(subject)) {
          offenders.push(`${file}: ${selector}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
