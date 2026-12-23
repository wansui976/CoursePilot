import { describe, expect, it } from "vitest";
import { feynmanTopicKey } from "./study";

describe("feynmanTopicKey", () => {
  const at = { video_id: "v", end_ms: 200_000, title: "t" };

  it("和后端同一种写法", () => {
    expect(feynmanTopicKey({ kind: "concept", concept_id: "k1" })).toBe("concept:k1");
    expect(feynmanTopicKey({ kind: "range", start_ms: 5, ...at })).toBe("range:v:5");
  });

  it("暂停处那一小段按半分钟一格记，不和从头开始的那一章混", () => {
    expect(feynmanTopicKey({ kind: "passage", start_ms: 0, ...at })).toBe("passage:v:0");
    expect(feynmanTopicKey({ kind: "passage", start_ms: 88_000, ...at })).toBe("passage:v:2");
  });
});
