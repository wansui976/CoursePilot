/**
 * 示意图块（```diagram，借鉴 archify 的「用 JSON 描述、校验过再画」）：助手讲流程、先后、层级、
 * 对比、几方来回时写一段 JSON，界面校验后画成图；不插原始 SVG，也不引入 Mermaid。
 *
 * 五种（系统提示第 13 条）：
 * - flow：流程。nodes [{id,label}]，edges [{from,to,label?}]。
 * - timeline：先后。items [{when?,label,note?}]。
 * - tree：层级。root {label,children?}。
 * - compare：对比。columns [比较的几样]，rows [{label,cells}]。
 * - sequence：几方来回。actors [名字]，steps [{from,to,label}]。
 *
 * 校验宽松处：多余字段忽略，字太长截断加「…」，对比表少的格子补空；
 * 严格处：种类、结构、数量上下限、引用的 id / 角色必须存在。不合格就按原文显示。
 */

export interface FlowDiagram {
  kind: "flow";
  title?: string;
  nodes: { id: string; label: string }[];
  edges: { from: string; to: string; label?: string }[];
}

export interface TimelineDiagram {
  kind: "timeline";
  title?: string;
  items: { when?: string; label: string; note?: string }[];
}

export interface TreeNode {
  label: string;
  children: TreeNode[];
}

export interface TreeDiagram {
  kind: "tree";
  title?: string;
  root: TreeNode;
}

export interface CompareDiagram {
  kind: "compare";
  title?: string;
  columns: string[];
  rows: { label: string; cells: string[] }[];
}

export interface SequenceDiagram {
  kind: "sequence";
  title?: string;
  actors: string[];
  steps: { from: string; to: string; label: string }[];
}

export type Diagram = FlowDiagram | TimelineDiagram | TreeDiagram | CompareDiagram | SequenceDiagram;

export type DiagramParse = { ok: true; diagram: Diagram } | { ok: false; reason: string };

export const DIAGRAM_LIMITS = {
  label: 40,
  note: 80,
  flowNodes: [2, 12],
  flowEdges: [1, 24],
  timelineItems: [2, 12],
  treeDepth: 4,
  treeNodes: 30,
  compareColumns: [2, 4],
  compareRows: [1, 10],
  sequenceActors: [2, 5],
  sequenceSteps: [1, 16],
} as const;

function text(value: unknown, max: number = DIAGRAM_LIMITS.label): string | null {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  const chars = [...trimmed];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : trimmed;
}

function optionalText(value: unknown, max?: number): string | undefined {
  return text(value, max) ?? undefined;
}

function within(count: number, [min, max]: readonly [number, number]) {
  return count >= min && count <= max;
}

class Invalid extends Error {}

function fail(reason: string): never {
  throw new Invalid(reason);
}

function list(value: unknown, name: string): unknown[] {
  if (!Array.isArray(value)) fail(`${name} 不是数组`);
  return value;
}

function parseFlow(raw: Record<string, unknown>): FlowDiagram {
  const nodes: FlowDiagram["nodes"] = [];
  for (const item of list(raw.nodes, "nodes")) {
    const node = (item ?? {}) as Record<string, unknown>;
    const id = text(node.id, 40);
    const label = text(node.label ?? node.id);
    if (!id || !label) fail("节点缺 id 或 label");
    if (nodes.some((one) => one.id === id)) fail(`节点 id 重复：${id}`);
    nodes.push({ id, label });
  }
  if (!within(nodes.length, DIAGRAM_LIMITS.flowNodes)) fail("节点数不对");
  const ids = new Set(nodes.map((node) => node.id));
  const edges: FlowDiagram["edges"] = [];
  for (const item of list(raw.edges, "edges")) {
    const edge = (item ?? {}) as Record<string, unknown>;
    const from = text(edge.from, 40);
    const to = text(edge.to, 40);
    if (!from || !to || !ids.has(from) || !ids.has(to)) fail("连线指向不存在的节点");
    if (from === to) continue;
    if (edges.some((one) => one.from === from && one.to === to)) continue;
    edges.push({ from, to, ...(optionalText(edge.label, 16) ? { label: optionalText(edge.label, 16) } : {}) });
  }
  if (!within(edges.length, DIAGRAM_LIMITS.flowEdges)) fail("连线数不对");
  return { kind: "flow", nodes, edges };
}

function parseTimeline(raw: Record<string, unknown>): TimelineDiagram {
  const items = list(raw.items, "items").map((item) => {
    const entry = (item ?? {}) as Record<string, unknown>;
    const label = text(entry.label);
    if (!label) fail("时间线条目缺 label");
    const when = optionalText(entry.when, 16);
    const note = optionalText(entry.note, DIAGRAM_LIMITS.note);
    return { label, ...(when ? { when } : {}), ...(note ? { note } : {}) };
  });
  if (!within(items.length, DIAGRAM_LIMITS.timelineItems)) fail("时间线条目数不对");
  return { kind: "timeline", items };
}

function parseTree(raw: Record<string, unknown>): TreeDiagram {
  let count = 0;
  const walk = (value: unknown, depth: number): TreeNode => {
    if (depth > DIAGRAM_LIMITS.treeDepth) fail("树太深");
    const node = (value ?? {}) as Record<string, unknown>;
    const label = text(node.label);
    if (!label) fail("树节点缺 label");
    count += 1;
    if (count > DIAGRAM_LIMITS.treeNodes) fail("树节点太多");
    const children = node.children == null ? [] : list(node.children, "children").map((child) => walk(child, depth + 1));
    return { label, children };
  };
  const root = walk(raw.root, 1);
  if (root.children.length === 0) fail("树只有根");
  return { kind: "tree", root };
}

function parseCompare(raw: Record<string, unknown>): CompareDiagram {
  const columns = list(raw.columns, "columns").map((value) => text(value) ?? fail("对比列名为空"));
  if (!within(columns.length, DIAGRAM_LIMITS.compareColumns)) fail("对比列数不对");
  const rows = list(raw.rows, "rows").map((item) => {
    const row = (item ?? {}) as Record<string, unknown>;
    const label = text(row.label);
    if (!label) fail("对比行缺 label");
    const cells = list(row.cells, "cells").map((value) => text(value, DIAGRAM_LIMITS.note) ?? "");
    if (cells.length > columns.length) fail("对比行的格子比列多");
    while (cells.length < columns.length) cells.push("");
    return { label, cells };
  });
  if (!within(rows.length, DIAGRAM_LIMITS.compareRows)) fail("对比行数不对");
  return { kind: "compare", columns, rows };
}

function parseSequence(raw: Record<string, unknown>): SequenceDiagram {
  const actors = list(raw.actors, "actors").map((value) => text(value, 16) ?? fail("角色名为空"));
  if (new Set(actors).size !== actors.length) fail("角色重复");
  if (!within(actors.length, DIAGRAM_LIMITS.sequenceActors)) fail("角色数不对");
  const steps = list(raw.steps, "steps").map((item) => {
    const step = (item ?? {}) as Record<string, unknown>;
    const from = text(step.from, 16);
    const to = text(step.to, 16);
    const label = text(step.label);
    if (!from || !to || !actors.includes(from) || !actors.includes(to)) fail("步骤指向不存在的角色");
    if (!label) fail("步骤缺 label");
    return { from, to, label };
  });
  if (!within(steps.length, DIAGRAM_LIMITS.sequenceSteps)) fail("步骤数不对");
  return { kind: "sequence", actors, steps };
}

export function parseDiagram(body: string): DiagramParse {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return { ok: false, reason: "不是合法的 JSON" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "不是对象" };
  const record = raw as Record<string, unknown>;
  try {
    const diagram: Diagram = (() => {
      switch (record.kind) {
        case "flow":
          return parseFlow(record);
        case "timeline":
          return parseTimeline(record);
        case "tree":
          return parseTree(record);
        case "compare":
          return parseCompare(record);
        case "sequence":
          return parseSequence(record);
        default:
          return fail(`不认识的种类：${String(record.kind)}`);
      }
    })();
    const title = optionalText(record.title);
    return { ok: true, diagram: title ? { ...diagram, title } : diagram };
  } catch (error) {
    if (error instanceof Invalid) return { ok: false, reason: error.message };
    throw error;
  }
}

/** 示意图写成能读的 Markdown：复制到别处、导出时用。 */
export function diagramOutline(diagram: Diagram): string {
  const lines: string[] = [];
  if (diagram.title) lines.push(`**${diagram.title}**`, "");
  switch (diagram.kind) {
    case "flow": {
      const label = new Map(diagram.nodes.map((node) => [node.id, node.label]));
      for (const edge of diagram.edges) {
        lines.push(`- ${label.get(edge.from)} → ${label.get(edge.to)}${edge.label ? `（${edge.label}）` : ""}`);
      }
      break;
    }
    case "timeline":
      for (const item of diagram.items) {
        lines.push(`- ${item.when ? `${item.when}：` : ""}${item.label}${item.note ? ` —— ${item.note}` : ""}`);
      }
      break;
    case "tree": {
      const walk = (node: TreeNode, depth: number) => {
        lines.push(`${"  ".repeat(depth)}- ${node.label}`);
        node.children.forEach((child) => walk(child, depth + 1));
      };
      walk(diagram.root, 0);
      break;
    }
    case "compare":
      lines.push(`| | ${diagram.columns.join(" | ")} |`, `|---|${diagram.columns.map(() => "---").join("|")}|`);
      for (const row of diagram.rows) lines.push(`| ${row.label} | ${row.cells.join(" | ")} |`);
      break;
    case "sequence":
      diagram.steps.forEach((step, index) => {
        lines.push(`${index + 1}. ${step.from} → ${step.to}：${step.label}`);
      });
      break;
  }
  return lines.join("\n");
}

/** 读屏念的一句：大纲去掉标题（图的名字已经念过）和列表记号，逐条用分号接起来。 */
export function diagramSpeech(diagram: Diagram): string {
  return diagramOutline({ ...diagram, title: undefined })
    .split("\n")
    .map((line) => line.replace(/^\s*(?:- |\d+\. )/, "").trim())
    .filter(Boolean)
    .join("；");
}

/** 回答里的 ```diagram 块换成文字大纲；画不出来的块原样留着。 */
export function diagramsToMarkdown(answer: string): string {
  return answer.replace(/```diagram[^\n]*\n([\s\S]*?)```/g, (whole, body: string) => {
    const parsed = parseDiagram(body.trim());
    return parsed.ok ? diagramOutline(parsed.diagram) : whole;
  });
}

/** 估算一段字的宽度（像素）：中日韩、全角按一个字宽，其余按 0.58 个字宽。 */
export function textWidth(value: string, size: number): number {
  let width = 0;
  for (const char of value) {
    width += /[⺀-鿿가-힯豈-﫿＀-￯]/.test(char) ? size : size * 0.58;
  }
  return width;
}

/** 按宽度折行，最多 maxLines 行，超出的最后一行截断加「…」。 */
export function wrapText(value: string, size: number, maxWidth: number, maxLines = 2): string[] {
  const lines: string[] = [];
  let line = "";
  for (const char of value) {
    if (line && textWidth(line + char, size) > maxWidth) {
      lines.push(line);
      line = "";
      if (lines.length === maxLines) break;
    }
    line += char;
  }
  if (lines.length < maxLines && line) lines.push(line);
  else if (lines.length === maxLines && [...lines.join("")].length < [...value].length) {
    const last = [...lines[maxLines - 1]];
    lines[maxLines - 1] = `${last.slice(0, Math.max(1, last.length - 1)).join("")}…`;
  }
  return lines;
}

export interface FlowLayout {
  width: number;
  height: number;
  nodes: { id: string; label: string; lines: string[]; x: number; y: number; w: number; h: number }[];
  edges: { from: string; to: string; label?: string; back: boolean }[];
}

const FLOW = { font: 13, lineH: 18, padX: 12, padY: 9, minW: 64, maxW: 168, gapX: 28, gapY: 46, margin: 8 };

/**
 * 流程图从上往下分层：先去掉成环的回边（深度优先遇到的），每个节点放在它最长前驱链的下一层；
 * 同层按前驱的平均位置排一遍减少交叉；各层居中。回边照样画，标成 back 绕到右侧。
 */
export function layoutFlow(diagram: FlowDiagram): FlowLayout {
  const ids = diagram.nodes.map((node) => node.id);
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const edge of diagram.edges) out.get(edge.from)!.push(edge.to);
  const back = new Set<string>();
  const state = new Map<string, 1 | 2>();
  const visit = (id: string) => {
    state.set(id, 1);
    for (const next of out.get(id)!) {
      if (state.get(next) === 1) back.add(`${id}->${next}`);
      else if (!state.has(next)) visit(next);
    }
    state.set(id, 2);
  };
  ids.forEach((id) => !state.has(id) && visit(id));
  const forward = diagram.edges.filter((edge) => !back.has(`${edge.from}->${edge.to}`));

  const layer = new Map<string, number>();
  const layerOf = (id: string, seen = new Set<string>()): number => {
    if (layer.has(id)) return layer.get(id)!;
    seen.add(id);
    const preds = forward.filter((edge) => edge.to === id && !seen.has(edge.from));
    const value = preds.length === 0 ? 0 : Math.max(...preds.map((edge) => layerOf(edge.from, seen) + 1));
    layer.set(id, value);
    return value;
  };
  ids.forEach((id) => layerOf(id));

  const sized = diagram.nodes.map((node) => {
    const lines = wrapText(node.label, FLOW.font, FLOW.maxW - FLOW.padX * 2, 2);
    const w = Math.min(
      FLOW.maxW,
      Math.max(FLOW.minW, Math.max(...lines.map((line) => textWidth(line, FLOW.font))) + FLOW.padX * 2),
    );
    return { ...node, lines, w, h: lines.length * FLOW.lineH + FLOW.padY * 2 };
  });
  const rows: (typeof sized)[] = [];
  for (const node of sized) {
    const index = layer.get(node.id)!;
    (rows[index] ??= []).push(node);
  }
  const placed = new Map<string, { x: number; y: number; w: number; h: number }>();
  const rowWidth = (row: typeof sized) => row.reduce((sum, node) => sum + node.w, 0) + FLOW.gapX * (row.length - 1);
  // 同层按前驱中心的平均横坐标排（先按原顺序排一遍算出上一层的位置）。
  const width = Math.max(...rows.filter(Boolean).map(rowWidth)) + FLOW.margin * 2;
  let y = FLOW.margin;
  rows.forEach((row, index) => {
    if (!row) return;
    if (index > 0) {
      const centre = (id: string) => {
        const preds = forward.filter((edge) => edge.to === id).map((edge) => placed.get(edge.from)).filter(Boolean);
        return preds.length ? preds.reduce((sum, p) => sum + p!.x + p!.w / 2, 0) / preds.length : Number.MAX_SAFE_INTEGER;
      };
      row.sort((a, b) => centre(a.id) - centre(b.id));
    }
    const h = Math.max(...row.map((node) => node.h));
    let x = (width - rowWidth(row)) / 2;
    for (const node of row) {
      placed.set(node.id, { x, y: y + (h - node.h) / 2, w: node.w, h: node.h });
      x += node.w + FLOW.gapX;
    }
    y += h + FLOW.gapY;
  });
  return {
    width,
    height: y - FLOW.gapY + FLOW.margin,
    nodes: sized.map((node) => ({ id: node.id, label: node.label, lines: node.lines, ...placed.get(node.id)! })),
    edges: diagram.edges.map((edge) => ({ ...edge, back: back.has(`${edge.from}->${edge.to}`) })),
  };
}

export const FLOW_STYLE = FLOW;
