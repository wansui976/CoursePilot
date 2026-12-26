import { describe, expect, it } from "vitest";
import { noteDocForDocx } from "./noteDocx";

describe("noteDocForDocx", () => {
  it("adds Word formulas and timestamp labels without touching the original", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "math", attrs: { latex: "x^2", display: false } },
            { type: "math", attrs: { latex: "\\frac{", display: false } },
            { type: "timestamp", attrs: { ms: 3_725_000 } },
          ],
        },
      ],
    };
    const before = JSON.stringify(doc);
    const [good, bad, stamp] = noteDocForDocx(doc).content![0].content!;
    expect(good.attrs?.omml).toContain("<m:sSup>");
    expect(bad.attrs?.omml).toBeNull();
    expect(stamp.attrs?.label).toBe("01:02:05");
    expect(JSON.stringify(doc)).toBe(before);
  });

  it("writes lecture links the way the editor shows them, without the file suffix", () => {
    const link = (kind: string, label: string) => ({ type: "noteLink", attrs: { kind, id: "x", label } });
    const out = noteDocForDocx({
      type: "doc",
      content: [{ type: "paragraph", content: [link("video", "05 过拟合.mp4"), link("concept", "剪辑.mp4")] }],
    });
    expect(out.content![0].content!.map((node) => node.attrs)).toEqual([
      { kind: "video", id: "x", label: "05 过拟合" },
      { kind: "concept", id: "x", label: "剪辑.mp4" },
    ]);
  });

  it("writes a diagram as an outline and keeps other code blocks", () => {
    const code = (language: string, text: string) => ({
      type: "codeBlock",
      attrs: { language },
      content: [{ type: "text", text }],
    });
    const diagram = JSON.stringify({
      kind: "flow",
      title: "训练一步",
      nodes: [
        { id: "a", label: "算梯度" },
        { id: "b", label: "更新参数" },
      ],
      edges: [{ from: "a", to: "b" }],
    });
    const out = noteDocForDocx({
      type: "doc",
      content: [code("diagram", diagram), code("diagram", "{坏的"), code("python", "print(1)")],
    });
    expect(out.content!.map((node) => node.type)).toEqual(["paragraph", "bulletList", "codeBlock", "codeBlock"]);
    expect(JSON.stringify(out)).toContain("算梯度 → 更新参数");
  });
});
