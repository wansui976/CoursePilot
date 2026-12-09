// @vitest-environment node
import { describe, expect, it } from "vitest";
import { selectors, sheets } from "./cssSources.testutil";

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
