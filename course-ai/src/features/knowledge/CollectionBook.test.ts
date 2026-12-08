import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import type { ConceptMastery } from "@/lib/ipc";
import { cardState, evidenceParts, masteryTitle } from "@/lib/collection";

const none = {
  reviews: 0,
  reviews_good: 0,
  quiz: 0,
  quiz_correct: 0,
  explains: 0,
  explains_clear: 0,
  retests: 0,
  retests_passed: 0,
};

function info(over: Partial<ConceptMastery> = {}): ConceptMastery {
  return {
    concept_id: "k",
    cards: 2,
    reviewed: 0,
    retention: null,
    mastery: null,
    confidence: null,
    evidence: none,
    last_evidence_at: null,
    retest_due_at: null,
    ...over,
  };
}

describe("collection card state", () => {
  it("is a silhouette until the concept has cards or any evidence", () => {
    expect(cardState(undefined)).toBe("locked");
    expect(cardState(info({ cards: 0 }))).toBe("locked");
    // 没有卡，但讲过一遍 / 做过题：有依据就不是剪影。
    expect(cardState(info({ cards: 0, mastery: 0.8, confidence: "low" }))).toBe("lit");
  });

  it("waits to light up until there is evidence", () => {
    expect(cardState(info())).toBe("pending");
  });

  it("lights up only when mastery is high and memory is not fading", () => {
    expect(cardState(info({ reviewed: 2, retention: 0.93, mastery: 0.86, confidence: "medium" }))).toBe("lit");
    // 记忆在褪：哪怕以前掌握得好，也该复习了。
    expect(cardState(info({ reviewed: 2, retention: 0.6, mastery: 0.86, confidence: "medium" }))).toBe("fading");
    // 刚复习过、记得，但做题总错：还不牢。
    expect(cardState(info({ reviewed: 1, retention: 0.99, mastery: 0.4, confidence: "medium" }))).toBe("fading");
  });

  it("says what the mastery is based on", () => {
    const t = i18n.getFixedT("zh-CN");
    const item = info({
      mastery: 0.72,
      confidence: "low",
      evidence: { ...none, reviews: 3, reviews_good: 2, explains: 1, explains_clear: 1 },
    });
    expect(evidenceParts(item, t)).toEqual(["复习 3 次，2 次记得", "讲过 1 次，讲清 1 次"]);
    expect(masteryTitle(item, t)).toBe("掌握 72%（依据少）\n复习 3 次，2 次记得 · 讲过 1 次，讲清 1 次");
    expect(masteryTitle(info(), t)).toBeUndefined();
  });
});
