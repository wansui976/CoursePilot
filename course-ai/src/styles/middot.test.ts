import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("衬线标题里的中点", () => {
  it("只换「·」这一个字符，并且排在 Newsreader 后面", () => {
    // 同名字体的 unicode-range 重叠时后声明的优先：顺序反了，中点又会掉到汉字半腰以下。
    const main = readFileSync(resolve("src/main.tsx"), "utf8");
    const serif = main.indexOf('import "@fontsource-variable/newsreader/opsz.css"');
    const middot = main.indexOf('import "./styles/middot.css"');
    expect(serif).toBeGreaterThan(-1);
    expect(middot).toBeGreaterThan(serif);

    const css = readFileSync(resolve("src/styles/middot.css"), "utf8");
    expect(css).toContain('font-family: "Newsreader Variable";');
    expect(css).toContain("unicode-range: U+00B7;");
    // 描述要和 Newsreader 那份一字不差，不然浏览器当成另一款字重，不会盖过去。
    const original = readFileSync(resolve("node_modules/@fontsource-variable/newsreader/opsz.css"), "utf8");
    const weight = original.match(/font-weight:\s*([^;]+);/)?.[1];
    expect(css).toContain(`font-weight: ${weight};`);
  });
});
