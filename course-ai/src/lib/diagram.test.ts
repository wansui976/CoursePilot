import { describe, expect, it } from "vitest";
import { diagramOutline, diagramsToMarkdown, layoutFlow, parseDiagram, wrapText, type FlowDiagram } from "./diagram";

const flow = (body: object) => parseDiagram(JSON.stringify({ kind: "flow", ...body }));

describe("parseDiagram", () => {
  it("accepts a flowchart and drops self-loops and duplicate edges", () => {
    const parsed = flow({
      title: "梯度下降",
      nodes: [
        { id: "a", label: "算梯度" },
        { id: "b", label: "更新参数" },
      ],
      edges: [
        { from: "a", to: "b", label: "乘学习率" },
        { from: "a", to: "b" },
        { from: "b", to: "b" },
        { from: "b", to: "a" },
      ],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.diagram).toEqual({
      kind: "flow",
      title: "梯度下降",
      nodes: [
        { id: "a", label: "算梯度" },
        { id: "b", label: "更新参数" },
      ],
      edges: [
        { from: "a", to: "b", label: "乘学习率" },
        { from: "b", to: "a" },
      ],
    });
  });

  it("rejects edges to unknown nodes, unknown kinds, broken JSON and out-of-range sizes", () => {
    expect(flow({ nodes: [{ id: "a", label: "A" }, { id: "b", label: "B" }], edges: [{ from: "a", to: "z" }] })).toMatchObject({
      ok: false,
    });
    expect(parseDiagram('{"kind":"pie"}')).toMatchObject({ ok: false });
    expect(parseDiagram('{"kind":"flow",')).toEqual({ ok: false, reason: "不是合法的 JSON" });
    expect(flow({ nodes: [{ id: "a", label: "A" }], edges: [] })).toMatchObject({ ok: false });
    const items = Array.from({ length: 13 }, (_, i) => ({ label: `第 ${i} 步` }));
    expect(parseDiagram(JSON.stringify({ kind: "timeline", items }))).toMatchObject({ ok: false });
  });

  it("truncates long labels and pads short comparison rows", () => {
    const parsed = parseDiagram(
      JSON.stringify({
        kind: "compare",
        columns: ["批量梯度下降", "随机梯度下降"],
        rows: [{ label: "每步用的样本", cells: ["全部"] }],
      }),
    );
    expect(parsed.ok && parsed.diagram.kind === "compare" && parsed.diagram.rows[0].cells).toEqual(["全部", ""]);
    const long = flow({
      nodes: [
        { id: "a", label: "很".repeat(60) },
        { id: "b", label: "B" },
      ],
      edges: [{ from: "a", to: "b" }],
    });
    expect(long.ok && (long.diagram as FlowDiagram).nodes[0].label).toBe(`${"很".repeat(39)}…`);
  });

  it("limits tree depth and needs at least one child", () => {
    const deep = { label: "1", children: [{ label: "2", children: [{ label: "3", children: [{ label: "4", children: [{ label: "5" }] }] }] }] };
    expect(parseDiagram(JSON.stringify({ kind: "tree", root: deep }))).toMatchObject({ ok: false, reason: "树太深" });
    expect(parseDiagram(JSON.stringify({ kind: "tree", root: { label: "只有根" } }))).toMatchObject({ ok: false });
    expect(parseDiagram(JSON.stringify({ kind: "tree", root: { label: "根", children: [{ label: "叶" }] } }))).toMatchObject({
      ok: true,
    });
  });

  it("checks that sequence steps name known actors", () => {
    const base = { kind: "sequence", actors: ["客户端", "服务器"] };
    expect(parseDiagram(JSON.stringify({ ...base, steps: [{ from: "客户端", to: "服务器", label: "SYN" }] }))).toMatchObject({
      ok: true,
    });
    expect(parseDiagram(JSON.stringify({ ...base, steps: [{ from: "客户端", to: "路由器", label: "SYN" }] }))).toMatchObject({
      ok: false,
    });
  });
});

describe("diagramOutline / diagramsToMarkdown", () => {
  it("turns each kind into readable Markdown for copying", () => {
    const answer = [
      "三次握手：",
      "",
      "```diagram",
      JSON.stringify({
        kind: "sequence",
        title: "TCP 三次握手",
        actors: ["客户端", "服务器"],
        steps: [
          { from: "客户端", to: "服务器", label: "SYN" },
          { from: "服务器", to: "客户端", label: "SYN+ACK" },
        ],
      }),
      "```",
      "",
      "之后就能传数据了。",
    ].join("\n");
    expect(diagramsToMarkdown(answer)).toBe(
      "三次握手：\n\n**TCP 三次握手**\n\n1. 客户端 → 服务器：SYN\n2. 服务器 → 客户端：SYN+ACK\n\n之后就能传数据了。",
    );
    const tree = parseDiagram(
      JSON.stringify({ kind: "tree", root: { label: "机器学习", children: [{ label: "监督", children: [{ label: "回归" }] }, { label: "无监督" }] } }),
    );
    expect(tree.ok && diagramOutline(tree.diagram)).toBe("- 机器学习\n  - 监督\n    - 回归\n  - 无监督");
  });

  it("leaves a diagram it cannot draw as it was", () => {
    const answer = "```diagram\n{\"kind\":\"pie\"}\n```";
    expect(diagramsToMarkdown(answer)).toBe(answer);
  });
});

describe("layoutFlow", () => {
  it("stacks nodes top to bottom by their longest chain and routes loops back on the side", () => {
    const parsed = flow({
      nodes: [
        { id: "a", label: "初始化" },
        { id: "b", label: "算损失" },
        { id: "c", label: "更新" },
        { id: "d", label: "结束" },
      ],
      edges: [
        { from: "a", to: "b" },
        { from: "b", to: "c" },
        { from: "c", to: "b", label: "没收敛" },
        { from: "c", to: "d" },
        { from: "a", to: "d" },
      ],
    });
    if (!parsed.ok || parsed.diagram.kind !== "flow") throw new Error("parse failed");
    const layout = layoutFlow(parsed.diagram);
    const y = Object.fromEntries(layout.nodes.map((node) => [node.id, node.y]));
    expect(y.a).toBeLessThan(y.b);
    expect(y.b).toBeLessThan(y.c);
    expect(y.c).toBeLessThan(y.d);
    expect(layout.edges.filter((edge) => edge.back)).toEqual([{ from: "c", to: "b", label: "没收敛", back: true }]);
    for (const node of layout.nodes) {
      expect(node.x).toBeGreaterThanOrEqual(0);
      expect(node.x + node.w).toBeLessThanOrEqual(layout.width);
    }
  });

  it("wraps long labels onto two lines and ellipsises the rest", () => {
    expect(wrapText("短", 13, 100)).toEqual(["短"]);
    const lines = wrapText("一".repeat(30), 13, 130, 2);
    expect(lines).toHaveLength(2);
    expect(lines[1].endsWith("…")).toBe(true);
  });
});
