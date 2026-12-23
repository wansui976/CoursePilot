import { parseTimestamp } from "@/lib/markdownToTiptap";
import { formatMs } from "@/lib/time";

/**
 * 导图节点末尾的 [mm:ss]：生成时让模型给叶子节点标上讲到这一点的时刻，
 * 显示时把它换成节点后面一枚可点的小时间，点了跳过去。老导图没有时间戳，照常显示。
 */

const TRAILING_STAMP = /\s*\[(\d{1,3}:[0-5]\d(?::[0-5]\d)?)\]\s*$/;

interface MindmapNode {
  content?: string;
  payload?: object;
  children?: MindmapNode[];
}

/** 把节点末尾的 [mm:ss] 换成带 data-seek-ms 的小标签（就地改写 markmap 的节点树）。 */
export function linkMindmapTimestamps<T extends MindmapNode>(root: T): T {
  const visit = (node: MindmapNode) => {
    const match = typeof node.content === "string" ? node.content.match(TRAILING_STAMP) : null;
    if (match && node.content) {
      const ms = parseTimestamp(match[1]);
      node.content = node.content.replace(
        TRAILING_STAMP,
        ` <span class="ca-mm-time" data-seek-ms="${ms}" role="button" tabindex="0">${formatMs(ms)}</span>`,
      );
    }
    node.children?.forEach(visit);
  };
  visit(root);
  return root;
}

/** 各一级分支的颜色：标签色板，次序和分享图（shareCard/render）一样。 */
const BRANCH_COLORS = ["green", "blue", "orange", "purple", "pink", "teal", "yellow", "red"];

/** 给每个节点记下它属于第几个一级分支（就地写进 markmap 的 payload），整枝同一种颜色。 */
export function markMindmapBranches<T extends MindmapNode>(root: T): T {
  const visit = (node: MindmapNode, branch: number) => {
    node.payload = { ...node.payload, branch };
    node.children?.forEach((child) => visit(child, branch));
  };
  root.children?.forEach((child, index) => visit(child, index));
  return root;
}

/** 节点的线色：根是墨色，其余按一级分支取标签色（纸和黑板各配一套，换主题自动跟着变）。 */
export function branchColor(payload: object | undefined): string {
  const branch = (payload as { branch?: unknown } | undefined)?.branch;
  if (typeof branch !== "number") return "var(--border-strong)";
  return `var(--tag-${BRANCH_COLORS[branch % BRANCH_COLORS.length]})`;
}

/** 去掉每行末尾的 [mm:ss]：分享图等纯展示场景用。 */
export function stripMindmapTimestamps(markdown: string): string {
  return markdown
    .split("\n")
    .map((line) => line.replace(TRAILING_STAMP, ""))
    .join("\n");
}

/** 点击落在某个时间标签上时返回它的毫秒数。 */
export function seekMsFromEvent(target: EventTarget | null): number | null {
  const element = (target as Element | null)?.closest?.("[data-seek-ms]");
  if (!element) return null;
  const ms = Number(element.getAttribute("data-seek-ms"));
  return Number.isFinite(ms) ? ms : null;
}
