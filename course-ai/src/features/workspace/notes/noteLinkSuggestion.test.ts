import { describe, expect, it } from "vitest";
import { noteLinkCandidates } from "./noteLinkSuggestion";

const videos = [
  { id: "v1", title: "绪论" },
  { id: "v2", title: "梯度下降" },
  { id: "v3", title: "随机梯度下降与动量" },
];
const concepts = [
  { id: "c1", name: "反向传播", aliases: ["BP", "Backpropagation"] },
  { id: "c2", name: "梯度", aliases: [] },
];
const lecture = (index: number) => `第 ${index} 讲`;

describe("noteLinkCandidates", () => {
  it("lists the other lectures first, then concepts, when nothing is typed", () => {
    const items = noteLinkCandidates("", videos, concepts, "v1", lecture, "知识点");
    expect(items.map((item) => item.id)).toEqual(["v2", "v3", "c1", "c2"]);
    // 讲的序号按这门课里的位置算，不因为排除了当前这讲而错位。
    expect(items[0].hint).toBe("第 2 讲");
    expect(items[2].hint).toBe("知识点 · BP、Backpropagation");
  });

  it("puts exact names before prefixes and prefixes before substrings", () => {
    const items = noteLinkCandidates("梯度", videos, concepts, null, lecture, "知识点");
    expect(items.map((item) => item.id)).toEqual(["c2", "v2", "v3"]);
  });

  it("matches aliases ignoring case and spaces", () => {
    const items = noteLinkCandidates("back propagation", videos, concepts, null, lecture, "知识点");
    expect(items.map((item) => item.id)).toEqual(["c1"]);
    expect(items[0].label).toBe("反向传播");
  });

  it("shows lecture names without the file suffix, but still finds them by it", () => {
    const files = [{ id: "v1", title: "05 过拟合.mp4" }];
    const [item] = noteLinkCandidates("05 过拟合.mp4", files, [], null, lecture, "知识点");
    expect(item.label).toBe("05 过拟合");
    expect(noteLinkCandidates("mp4", files, [], null, lecture, "知识点")).toHaveLength(1);
  });

  it("caps the list at eight", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `x${i}`, title: `第${i}讲 优化` }));
    expect(noteLinkCandidates("优化", many, [], null, lecture, "知识点")).toHaveLength(8);
    expect(noteLinkCandidates("", many, [], null, lecture, "知识点")).toHaveLength(8);
  });
});
