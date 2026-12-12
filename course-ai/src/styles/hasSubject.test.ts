// @vitest-environment node
import { describe, expect, it } from "vitest";
import { selectors, sheets } from "./cssSources.testutil";

/** 选择器最右边那一段（最后一个顶层组合符之后），括号和方括号里的不算。 */
function rightmostCompound(selector: string): string {
  let depth = 0;
  let start = 0;
  for (let index = 0; index < selector.length; index++) {
    const char = selector[index];
    if (char === "(" || char === "[") depth++;
    else if (char === ")" || char === "]") depth--;
    else if (depth === 0 && (char === " " || char === ">" || char === "+" || char === "~")) start = index + 1;
  }
  return selector.slice(start);
}

/** 去掉括号里的内容：`.a:is(:hover, :has(x))` → `.a:is`。 */
function outsideParens(compound: string): string {
  let depth = 0;
  let out = "";
  for (const char of compound) {
    if (char === "(") depth++;
    if (depth === 0) out += char;
    if (char === ")") depth--;
  }
  return out;
}

describe(":has 规则最右边要有类名、标签或属性", () => {
  // 浏览器从右往左匹配。最右边只有 :has(…)（或包着它的 :is）时，规则落进「每个元素都试」的那一桶，
  // 每次重算样式都要对整页每个元素先跑一遍 :has、往下搜整棵子树。
  // 课程页的 `.ca-grid > :has(…)` 这样写时，打开 400 讲的课程那一帧光这两条就要 2ms 上下。
  it("没有裸的 :has", () => {
    const offenders: string[] = [];
    for (const [file, css] of Object.entries(sheets)) {
      for (const selector of selectors(css)) {
        const last = rightmostCompound(selector.trim());
        if (!last.includes(":has(")) continue;
        const bare = outsideParens(last);
        if (!/^[a-z]/i.test(bare) && !/[.#[]/.test(bare)) offenders.push(`${file}: ${selector}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("认得出裸的写法", () => {
    const bare = (selector: string) => {
      const last = outsideParens(rightmostCompound(selector));
      return !/^[a-z]/i.test(last) && !/[.#[]/.test(last);
    };
    expect(bare('.ca-grid > :has([role="menu"])')).toBe(true);
    expect(bare(".ca-grid > :is(:hover, :has(.x))")).toBe(true);
    expect(bare('.ca-grid > .ca-cell:has([role="menu"])')).toBe(false);
    expect(bare("li:has(> input)")).toBe(false);
  });
});
