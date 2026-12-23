import { describe, expect, it } from "vitest";
import type { ConceptMastery, SyllabusEntry } from "@/lib/ipc";
import {
  bilibiliSearchUrl,
  countSyllabus,
  groupBySection,
  matchesFilter,
  syllabusStatus,
} from "./syllabus";

const mastery = (id: string, patch: Partial<ConceptMastery>): ConceptMastery => ({
  concept_id: id,
  cards: 0,
  reviewed: 0,
  retention: null,
  last_reviewed: null,
  open_mistakes: 0,
  feynman: null,
  guessed_right: 0,
  sure_wrong: 0,
  variants: 0,
  variants_right: 0,
  ...patch,
});
const entry = (patch: Partial<SyllabusEntry>): SyllabusEntry => ({
  id: "s1",
  section: "",
  text: "理解极限的概念",
  level: "understand",
  level_in_text: true,
  topic: "极限",
  state: "concepts",
  partial: false,
  concepts: [{ id: "a", name: "极限" }],
  hits: [],
  ...patch,
});
const clear = { covered: 4, total: 4, wrong: 0, clear: true, asked: 0, at: 0 };

describe("考纲条目的状态", () => {
  const status = (one: SyllabusEntry, ...records: ConceptMastery[]) =>
    syllabusStatus(one, new Map(records.map((record) => [record.concept_id, record])));

  it("讲清过，或者卡平均记得七成以上，才算掌握了", () => {
    expect(status(entry({}), mastery("a", { feynman: clear }))).toBe("mastered");
    expect(status(entry({}), mastery("a", { reviewed: 3, retention: 0.7 }))).toBe("mastered");
    expect(status(entry({}), mastery("a", { reviewed: 3, retention: 0.69 }))).toBe("practiced");
    expect(status(entry({}), mastery("a", { cards: 3 }))).toBe("untouched");
    expect(status(entry({}))).toBe("untouched");
  });

  it("还有没赢回来的错题，讲清过也不算掌握", () => {
    expect(status(entry({}), mastery("a", { feynman: clear, open_mistakes: 1 }))).toBe("practiced");
  });

  it("对上几个知识点就要几个都掌握，只讲到一部分的不算掌握", () => {
    const two = entry({ concepts: [{ id: "a", name: "极限" }, { id: "b", name: "连续" }] });
    expect(status(two, mastery("a", { feynman: clear }))).toBe("practiced");
    expect(status(two, mastery("a", { feynman: clear }), mastery("b", { feynman: clear }))).toBe("mastered");
    expect(status(entry({ partial: true }), mastery("a", { feynman: clear }))).toBe("practiced");
  });

  it("没对上知识点的照后端给的写", () => {
    expect(status(entry({ state: "mentioned", concepts: [] }))).toBe("mentioned");
    expect(status(entry({ state: "gap", concepts: [] }))).toBe("gap");
    expect(status(entry({ state: "pending", concepts: [] }))).toBe("unmapped");
    expect(status(entry({ state: "lost", concepts: [] }))).toBe("unmapped");
  });
});

describe("考纲对照的统计和筛选", () => {
  it("还没对照的既不算讲到也不算没讲", () => {
    const counts = countSyllabus(["mastered", "practiced", "untouched", "mentioned", "gap", "unmapped"]);
    expect(counts).toEqual({ total: 6, covered: 4, mastered: 1, gap: 1, open: 3 });
  });

  it("「没掌握」只列讲到了、还没掌握的", () => {
    expect(matchesFilter("untouched", "open")).toBe(true);
    expect(matchesFilter("mentioned", "open")).toBe(true);
    expect(matchesFilter("gap", "open")).toBe(false);
    expect(matchesFilter("mastered", "open")).toBe(false);
    expect(matchesFilter("gap", "gap")).toBe(true);
  });

  it("按小节分组，保持原来的先后", () => {
    const items = [{ section: "一" }, { section: "一" }, { section: "二" }, { section: "一" }];
    expect(groupBySection(items).map((group) => [group.section, group.items.length])).toEqual([
      ["一", 2],
      ["二", 1],
      ["一", 1],
    ]);
  });

  it("B 站搜索带上课程名并转义", () => {
    expect(bilibiliSearchUrl("高等数学", "A&B 极限")).toBe(
      `https://search.bilibili.com/all?keyword=${encodeURIComponent("高等数学 A&B 极限")}`,
    );
  });
});
