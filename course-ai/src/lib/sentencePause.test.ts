import { describe, expect, it } from "vitest";
import { crossedSentenceEnd, sentenceAt } from "./sentencePause";

const sentences = [
  { start_ms: 0, end_ms: 4000 },
  { start_ms: 4000, end_ms: 9000 },
  { start_ms: 12_000, end_ms: 15_000 },
];

describe("逐句暂停", () => {
  it("一步播过某句结尾时报出那个结尾", () => {
    expect(crossedSentenceEnd(sentences, 3980, 4010)).toBe(4000);
    expect(crossedSentenceEnd(sentences, 8900, 9100)).toBe(9000);
    // 刚好停在结尾上也算播完了。
    expect(crossedSentenceEnd(sentences, 14_990, 15_000)).toBe(15_000);
  });

  it("没跨过、往回走、跳转过去的都不算", () => {
    expect(crossedSentenceEnd(sentences, 1000, 1016)).toBeNull();
    expect(crossedSentenceEnd(sentences, 4010, 4026)).toBeNull();
    expect(crossedSentenceEnd(sentences, 5000, 3000)).toBeNull();
    expect(crossedSentenceEnd(sentences, 1000, 13_000)).toBeNull();
    expect(crossedSentenceEnd([], 0, 16)).toBeNull();
  });

  it("出处所在的那句；落在空当里取紧接着的下一句", () => {
    expect(sentenceAt(sentences, 5000)).toEqual(sentences[1]);
    expect(sentenceAt(sentences, 4000)).toEqual(sentences[1]);
    expect(sentenceAt(sentences, 11_000)).toEqual(sentences[2]);
    expect(sentenceAt(sentences, 9500)).toBeNull();
    expect(sentenceAt(sentences, 60_000)).toBeNull();
  });
});
