import type { JSONContent } from "@tiptap/core";
import { describe, expect, it } from "vitest";
import { docToSource, sourceToDoc } from "./markdownSource";

const previous: JSONContent = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: "timestamp", attrs: { ms: 83_450 } },
        { type: "text", text: " 先看 " },
        { type: "noteLink", attrs: { kind: "concept", id: "c1", label: "反向传播" } },
      ],
    },
    { type: "image", attrs: { src: "note-image:abc", alt: null, width: 640, height: 360 } },
  ],
};

function find(doc: JSONContent, type: string): JSONContent[] {
  const found: JSONContent[] = [];
  const walk = (node: JSONContent) => {
    if (node.type === type) found.push(node);
    node.content?.forEach(walk);
  };
  walk(doc);
  return found;
}

describe("Markdown 源码来回转", () => {
  it("writes the note the same way export does", () => {
    expect(docToSource(previous)).toBe("[01:23] 先看 [[反向传播]]\n\n![](note-image:abc)");
  });

  it("puts back what Markdown can't hold: link targets, image sizes and sub-second timestamps", () => {
    const doc = sourceToDoc("[01:23] 先看 [[反向传播]]，再看 [[没链过的]]\n\n![](note-image:abc)\n\n[02:00]", previous);
    const links = find(doc, "noteLink");
    expect(links.map((link) => link.attrs)).toEqual([
      { kind: "concept", id: "c1", label: "反向传播" },
      { kind: "", id: null, label: "没链过的" },
    ]);
    expect(find(doc, "image")[0].attrs).toMatchObject({ src: "note-image:abc", width: 640, height: 360 });
    expect(find(doc, "timestamp").map((stamp) => stamp.attrs?.ms)).toEqual([83_450, 120_000]);
  });

  it("writes lecture links without the file suffix and still finds their target again", () => {
    const linked: JSONContent = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "noteLink", attrs: { kind: "video", id: "v5", label: "05 过拟合.mp4" } }] },
      ],
    };
    expect(docToSource(linked)).toBe("[[05 过拟合]]");
    expect(find(sourceToDoc("[[05 过拟合]]", linked), "noteLink")[0].attrs).toMatchObject({ kind: "video", id: "v5" });
  });
});
