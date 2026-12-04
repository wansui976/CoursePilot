import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** src 下所有 .tsx（不含测试）。 */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return path.endsWith(".tsx") && !path.endsWith(".test.tsx") ? [path] : [];
  });
}

describe("字体类名", () => {
  // Tailwind 4 把 font-[var(--x)] 当成 font-weight：字体变量被写进字重、浏览器丢掉，
  // 衬线标题、等宽时间都悄悄退回默认字体。字体族要写 font-[family-name:var(--x)]。
  it("不用 font-[var(...)] 指定字体族", () => {
    const offenders = sources(resolve("src")).flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .map((line, index) => ({ line, index }))
        .filter(({ line }) => /font-\[var\(--(font-|mono)/.test(line))
        .map(({ index }) => `${file}:${index + 1}`),
    );
    expect(offenders).toEqual([]);
  });
});
