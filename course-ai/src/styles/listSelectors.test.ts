// @vitest-environment node
import { describe, expect, it } from "vitest";
import { selectors, sheets } from "./cssSources.testutil";

describe("长列表（课程页网格 / 列表）的子元素不挂按位置匹配的规则", () => {
  // 子元素一被 :nth-child / :nth-of-type 或 `~` 匹配过，父元素就记下「子元素受位置影响」：
  // 往中间插一张、删一张，后面所有兄弟连同整棵子树都要重算样式、重建排版对象。
  // 几百讲的课分批补卡时，每批因此白花 10ms 上下。错峰入场改由 lib/useStaggerEntrance 标记。
  it(".ca-grid / .ca-list 的规则里没有 :nth-* 和 ~", () => {
    expect(Object.keys(sheets).length).toBeGreaterThan(5);
    const offenders: string[] = [];
    for (const [file, css] of Object.entries(sheets)) {
      for (const selector of selectors(css)) {
        if (!/\.ca-(grid|list)(?![\w-])/.test(selector)) continue;
        if (/:nth-|~(?!=)/.test(selector)) offenders.push(`${file}: ${selector}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
