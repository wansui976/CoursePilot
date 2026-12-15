// 只给测试用：测试环境不处理 CSS（?raw 导入拿到的是空串），直接从磁盘读 src 下的样式表。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("..", import.meta.url));

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return cssFiles(path);
    return name.endsWith(".css") ? [path] : [];
  });
}

/** src 下所有样式表：相对路径 → 内容。 */
export const sheets: Record<string, string> = Object.fromEntries(
  cssFiles(SRC).map((path) => [path.slice(SRC.length), readFileSync(path, "utf8")]),
);

/** 文件里所有选择器（去掉注释、@ 规则头），按逗号拆开。 */
export function selectors(css: string): string[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: string[] = [];
  for (const match of withoutComments.matchAll(/([^{}]+)\{/g)) {
    const head = match[1].trim();
    if (!head || head.startsWith("@")) continue;
    out.push(...splitTopLevel(head));
  }
  return out;
}

/** 按顶层逗号拆（`:is(a, b)` 里的逗号不拆）。 */
function splitTopLevel(head: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < head.length; i++) {
    const char = head[i];
    if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (char === "," && depth === 0) {
      parts.push(head.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(head.slice(start).trim());
  return parts.filter(Boolean);
}
