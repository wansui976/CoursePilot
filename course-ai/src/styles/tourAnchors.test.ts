// @vitest-environment node
import { describe, expect, it } from "vitest";
import { selectors, sheets } from "./cssSources.testutil";

describe("样式不按新手引导的锚点（data-tour）认元素", () => {
  // 同一个锚点挂在好几处：侧栏、侧轨和手机浮球都是 data-tour="assistant"。拿它写浮球的样式，
  // 打开课程问答时侧栏里「AI 助手」那一行也跟着藏掉了。要认哪个元素，给它一个类名。
  it("没有 data-tour 选择器", () => {
    const offenders: string[] = [];
    for (const [file, css] of Object.entries(sheets)) {
      for (const selector of selectors(css)) {
        if (selector.includes("[data-tour")) offenders.push(`${file}: ${selector.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
