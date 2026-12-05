import { describe, expect, it } from "vitest";
import { previewNotePath } from "./obsidianPath";

const vars = { course: "线性代数", lecture: "03 特征值/特征向量", title: "特征值: 速查", date: "2026-12-04" };

describe("previewNotePath", () => {
  it("renders like the backend", () => {
    expect(previewNotePath("CoursePilot/{course}/{title}.md", vars)).toBe("CoursePilot/线性代数/特征值 速查.md");
    expect(previewNotePath("课/{course}/{lecture} - {title}", vars)).toBe("课/线性代数/03 特征值 特征向量 - 特征值 速查.md");
    expect(previewNotePath("CoursePilot/{course}/{title}", { ...vars, course: "" })).toBe("CoursePilot/特征值 速查.md");
    expect(previewNotePath("{course}.md", vars)).toBeNull();
  });
});
