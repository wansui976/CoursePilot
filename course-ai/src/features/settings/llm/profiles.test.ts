import { describe, expect, it } from "vitest";
import { rowName } from "./profiles";

describe("rowName", () => {
  const workbuddy = { kind: "openai", base_url: "https://copilot.tencent.com/v2" } as const;

  it("挂着「非官方」小签的，名字末尾不再写一遍", () => {
    expect(rowName({ ...workbuddy, name: "WorkBuddy 积分（非官方）" })).toBe("WorkBuddy 积分");
    expect(rowName({ ...workbuddy, name: "我的积分" })).toBe("我的积分");
  });

  it("名字只有这几个字时照原样写，别的服务商不动", () => {
    expect(rowName({ ...workbuddy, name: "（非官方）" })).toBe("（非官方）");
    expect(rowName({ kind: "openai", base_url: "https://api.example.com/v1", name: "中转（非官方）" })).toBe("中转（非官方）");
  });
});
