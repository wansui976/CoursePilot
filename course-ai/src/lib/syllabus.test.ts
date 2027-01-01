import { describe, expect, it } from "vitest";
import type { ConceptMastery, SyllabusConcept, SyllabusEntry } from "@/lib/ipc";
import {
  bilibiliSearchUrl,
  countSyllabus,
  groupBySection,
  hasMatches,
  likelyCourse,
  matchesFilter,
  nextRequired,
  syllabusExam,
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
const concept = (id: string, ...twins: string[]): SyllabusConcept => ({
  id,
  course_id: "c1",
  name: id,
  twins: twins.map((twin) => ({ id: twin, course_id: "c2" })),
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
  concepts: [concept("a")],
  manual: false,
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
    const two = entry({ concepts: [concept("a"), concept("b")] });
    expect(status(two, mastery("a", { feynman: clear }))).toBe("practiced");
    expect(status(two, mastery("a", { feynman: clear }), mastery("b", { feynman: clear }))).toBe("mastered");
    expect(status(entry({ partial: true }), mastery("a", { feynman: clear }))).toBe("practiced");
  });

  it("几门课里都有的知识点，在哪门课里学会的都算", () => {
    const shared = entry({ concepts: [concept("a", "a2")] });
    const weak = mastery("a", { reviewed: 3, retention: 0.4 });
    expect(status(shared, weak, mastery("a2", { feynman: clear }))).toBe("mastered");
    expect(status(shared, mastery("a2", { reviewed: 1, retention: 0.4 }))).toBe("practiced");
    expect(status(shared, mastery("a", { cards: 2 }))).toBe("untouched");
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

  it("B 站搜索的网址转义过", () => {
    expect(bilibiliSearchUrl("高等数学 A&B 极限")).toBe(
      "https://search.bilibili.com/all?keyword=%E9%AB%98%E7%AD%89%E6%95%B0%E5%AD%A6%20A%26B%20%E6%9E%81%E9%99%90",
    );
  });

  it("考几门课时，课里没讲的那条跟着同一小节的走", () => {
    const entry = (section: string, ...courseIds: string[]) =>
      ({ section, hits: [], concepts: courseIds.map((course_id) => ({ course_id })) }) as unknown as SyllabusEntry;
    const items = [entry("一", "c1"), entry("二", "c2"), entry("二", "c2", "c1"), entry("二"), entry("三")];
    const courses = [{ id: "c1" }, { id: "c2" }];
    expect(likelyCourse(items, items[3], courses)).toBe("c2");
    // 这一节里一条都没对上：不猜，给第一门。
    expect(likelyCourse(items, items[4], courses)).toBe("c1");
  });
});

describe("照哪场考试的考纲", () => {
  const plan = (id: string, date: string, ...courseIds: string[]) => ({
    id,
    courseIds: courseIds.length > 0 ? courseIds : ["c1"],
    name: id,
    date,
  });
  const brief = (id: string) => ({ exam_plan_id: id, items: 3 });

  it("最近一场没考的、导入过考纲的", () => {
    const plans = [plan("past", "2026-01-01"), plan("bare", "2026-02-01"), plan("mid", "2026-02-10"), plan("final", "2026-06-01")];
    const briefs = [brief("past"), brief("mid"), brief("final")];
    expect(syllabusExam(plans, briefs, "c1", "2026-01-20")?.id).toBe("mid");
    // 考试当天还算没考。
    expect(syllabusExam(plans, briefs, "c1", "2026-02-10")?.id).toBe("mid");
    expect(syllabusExam(plans, briefs, "c1", "2026-07-01")).toBeUndefined();
    expect(syllabusExam(plans, briefs, "c2", "2026-01-20")).toBeUndefined();
    // 考几门课的，每门课都照它。
    const joint = [plan("joint", "2026-02-10", "c1", "c2")];
    expect(syllabusExam(joint, [brief("joint")], "c2", "2026-01-20")?.id).toBe("joint");
  });

  it("一条都没对上知识点，就没法照它抽题", () => {
    expect(hasMatches([entry({ state: "pending", concepts: [] })])).toBe(false);
    expect(hasMatches([entry({ state: "gap", concepts: [] }), entry({})])).toBe(true);
  });
});

describe("下一步先学考纲要求掌握的", () => {
  const must = (id: string, level: SyllabusEntry["level"] = "master") =>
    entry({ id: `s-${id}`, level, concepts: [concept(id)] });
  const plain = { canStudy: () => true, started: () => false, needs: new Map(), step: new Map() };

  it("照考纲的先后挑第一个还没学的，只看掌握和会用", () => {
    const items = [must("a", "know"), must("b", "understand"), must("c", "apply"), must("d")];
    expect(nextRequired(items, plain)).toEqual({ id: "c", target: "c" });
    expect(nextRequired(items, { ...plain, started: (id) => id === "c" })).toEqual({ id: "d", target: "d" });
    expect(nextRequired(items.slice(0, 2), plain)).toBeNull();
    // 没有出处的点了也没地方去，跳过。
    expect(nextRequired(items, { ...plain, canStudy: (id) => id !== "c" })?.id).toBe("d");
  });

  it("考几门课时只说眼前这门课里有的，在别的课里学过的也算学过", () => {
    const joint = entry({ level: "master", concepts: [concept("x", "here")] });
    const here = { ...plain, canStudy: (id: string) => id === "here" };
    expect(nextRequired([must("elsewhere"), joint], here)).toEqual({ id: "here", target: "here" });
    expect(nextRequired([joint], { ...here, started: (id) => id === "x" })).toBeNull();
  });

  it("它要先懂的还没学，就先学最靠前的那个", () => {
    const needs = new Map([
      ["c", ["b"]],
      ["b", ["a"]],
    ]);
    const step = new Map([["a", 1], ["b", 2], ["c", 3]]);
    expect(nextRequired([must("c")], { ...plain, needs, step })).toEqual({ id: "a", target: "c" });
    expect(nextRequired([must("c")], { ...plain, needs, step, started: (id) => id === "a" })).toEqual({
      id: "b",
      target: "c",
    });
    expect(nextRequired([must("c")], { ...plain, needs, step, started: (id) => id !== "c" })).toEqual({
      id: "c",
      target: "c",
    });
  });
});
