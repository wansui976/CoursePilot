// @vitest-environment node
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sheets } from "./cssSources.testutil";

const SRC = fileURLToPath(new URL("..", import.meta.url));

function components(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return components(path);
    return name.endsWith(".tsx") && !name.endsWith(".test.tsx") ? [path] : [];
  });
}

/** 这几样是盖的章、烫印的书脊，不是标题，设计规范里就是 600。 */
const PRINTED = [".ca-stamp", ".ca-grade-stamp", ".ca-shelf-book-title", ".ca-shelf-book-count"];

describe("衬线标题一律 500", () => {
  // 层级靠字号、墨色和留白；中文衬线到了 600 就显得笨重。
  it("样式表里用标题字体的规则不加粗", () => {
    const offenders: string[] = [];
    for (const [file, css] of Object.entries(sheets)) {
      for (const [, head, body] of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!body.includes("var(--font-display)")) continue;
        const weight = /font-weight:\s*(\w+)/.exec(body)?.[1];
        if (!weight || !(weight === "bold" || Number(weight) >= 600)) continue;
        if (!PRINTED.includes(head.trim())) offenders.push(`${file}: ${head.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("组件里用标题字体的地方不加粗", () => {
    const offenders: string[] = [];
    for (const path of components(SRC)) {
      readFileSync(path, "utf8")
        .split("\n")
        .forEach((line, index) => {
          if (line.includes("var(--font-display)") && /\bfont-(semibold|bold|extrabold|black)\b/.test(line)) {
            offenders.push(`${path.slice(SRC.length)}:${index + 1}`);
          }
        });
    }
    expect(offenders).toEqual([]);
  });

  it("笔记里的标题不加粗", () => {
    const css = sheets["styles/notes-editor.css"].replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = /\.tiptap-notes h1,[^{]*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/font-weight:\s*500/);
  });
});
