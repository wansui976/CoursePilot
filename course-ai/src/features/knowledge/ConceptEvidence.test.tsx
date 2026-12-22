import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import "@/i18n";
import { ConceptEvidence } from "./ConceptEvidence";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 9, 12);

describe("ConceptEvidence", () => {
  it("says how to build evidence when there is none", () => {
    render(<ConceptEvidence mastery={undefined} now={NOW} />);
    expect(screen.getByText(/还没有依据/)).toBeTruthy();
  });

  it("lists the latest explanation, card recall and open mistakes as plain facts", () => {
    render(
      <ConceptEvidence
        now={NOW}
        mastery={{
          concept_id: "k",
          cards: 3,
          reviewed: 2,
          retention: 0.864,
          last_reviewed: NOW - 2 * DAY,
          open_mistakes: 1,
          feynman: { covered: 3, total: 4, wrong: 1, clear: false, asked: 2, at: NOW - 3 * DAY },
          guessed_right: 2,
          sure_wrong: 1,
          variants: 4,
          variants_right: 3,
        }}
      />,
    );
    expect(screen.getByText("讲到 3/4 个要点 · 讲错 1 处 · 同学追问 2 次 · 3 天前")).toBeTruthy();
    expect(
      screen.getByText("3 张，复习过 2 张 · 现在平均还记得 86% · 上次复习 2 天前"),
    ).toBeTruthy();
    expect(screen.getByText("1 道还没赢回来")).toBeTruthy();
    expect(screen.getByText("做对 3 / 4 道")).toBeTruthy();
    // 练习里猜对的、有把握却答错的题单写一行。
    expect(screen.getByText("猜对 2 题 · 有把握却答错 1 题")).toBeTruthy();
  });

  it("leaves out the cards row when the concept only has an explanation", () => {
    render(
      <ConceptEvidence
        now={NOW}
        mastery={{
          concept_id: "k",
          cards: 0,
          reviewed: 0,
          retention: null,
          last_reviewed: null,
          open_mistakes: 0,
          feynman: { covered: 4, total: 4, wrong: 0, clear: true, asked: 0, at: NOW - 60_000 },
          guessed_right: 0,
          sure_wrong: 0,
          variants: 0,
          variants_right: 0,
        }}
      />,
    );
    expect(screen.getByText(/讲清了，讲到 4\/4 个要点/)).toBeTruthy();
    expect(screen.queryByText("复习卡")).toBeNull();
    expect(screen.queryByText("练习")).toBeNull();
    expect(screen.queryByText("变式题")).toBeNull();
  });
});
