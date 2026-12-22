import { describe, expect, it } from "vitest";
import { cardState } from "@/lib/collection";
import type { ConceptMastery } from "@/lib/ipc";

function mastery(cards: number, reviewed: number, retention: number | null): ConceptMastery {
  return {
    concept_id: "k",
    cards,
    reviewed,
    retention,
    last_reviewed: null,
    open_mistakes: 0,
    feynman: null,
    guessed_right: 0,
    sure_wrong: 0,
    variants: 0,
    variants_right: 0,
  };
}

describe("collection card state", () => {
  it("is a silhouette until the concept has cards", () => {
    expect(cardState(undefined)).toBe("locked");
    expect(cardState(mastery(0, 0, null))).toBe("locked");
  });

  it("waits to light up until a card has been reviewed", () => {
    expect(cardState(mastery(2, 0, null))).toBe("pending");
  });

  it("is lit while remembered and fades below the review threshold", () => {
    expect(cardState(mastery(2, 2, 0.93))).toBe("lit");
    expect(cardState(mastery(2, 2, 0.6))).toBe("fading");
  });
});
