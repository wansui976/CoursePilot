import { describe, expect, it } from "vitest";
import { viewStep } from "./viewDepth";

describe("viewStep", () => {
  it("课程列表 → 课程 → 知识点是往里走，反过来是往回退", () => {
    expect(viewStep("courselist", "library")).toBe("push");
    expect(viewStep("library", "concepts")).toBe("push");
    expect(viewStep("concepts", "library")).toBe("pop");
    expect(viewStep("library", "courselist")).toBe("pop");
  });

  it("平级页签和工作台没有方向", () => {
    expect(viewStep("dashboard", "library")).toBeUndefined();
    expect(viewStep("library", "settings")).toBeUndefined();
    expect(viewStep("library", "workbench")).toBeUndefined();
    expect(viewStep("library", "library")).toBeUndefined();
  });
});
