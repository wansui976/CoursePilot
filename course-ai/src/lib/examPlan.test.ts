import { describe, expect, it } from "vitest";
import { daysBetween, parseExamPlans, planExam, reviewDaysFor } from "./examPlan";

describe("考试倒数", () => {
  it("按日历算天数，跨月跨年都对", () => {
    expect(daysBetween("2026-11-29", "2026-12-01")).toBe(2);
    expect(daysBetween("2026-12-31", "2027-01-01")).toBe(1);
    expect(daysBetween("2026-03-28", "2026-03-30")).toBe(2);
    expect(daysBetween("2026-11-29", "2026-11-28")).toBe(-1);
  });

  it("考前留复习的天数随剩余天数收缩", () => {
    expect(reviewDaysFor(14)).toBe(2);
    expect(reviewDaysFor(7)).toBe(2);
    expect(reviewDaysFor(6)).toBe(1);
    expect(reviewDaysFor(3)).toBe(1);
    expect(reviewDaysFor(2)).toBe(0);
  });

  it("剩下的讲摊到复习日之前，向上取整", () => {
    // 12 天，留 2 天复习，10 个学习日看 7 讲：每天 1 讲。
    expect(planExam("2026-12-11", "2026-11-29", 7)).toMatchObject({
      phase: "learn",
      daysLeft: 12,
      reviewDays: 2,
      perDay: 1,
    });
    // 5 天，留 1 天，4 个学习日看 9 讲：每天 3 讲。
    expect(planExam("2026-12-04", "2026-11-29", 9)).toMatchObject({ perDay: 3, reviewDays: 1 });
    // 明天就考、还有 3 讲没看：今天全看完。
    expect(planExam("2026-11-30", "2026-11-29", 3)).toMatchObject({ perDay: 3, reviewDays: 0 });
  });

  it("讲完了只剩复习；考试当天和考完以后各说各的", () => {
    expect(planExam("2026-12-11", "2026-11-29", 0).phase).toBe("review");
    expect(planExam("2026-11-29", "2026-11-29", 4).phase).toBe("today");
    expect(planExam("2026-11-20", "2026-11-29", 4).phase).toBe("past");
  });

  it("设置里的坏数据丢掉，其余按日期排", () => {
    const raw = JSON.stringify([
      { id: "b", courseId: "c2", name: "期末", date: "2027-01-10" },
      { id: "x", courseId: "c1", name: "坏日期", date: "下周" },
      "not an object",
      { id: "a", courseId: "c1", name: "期中", date: "2026-12-05" },
    ]);
    expect(parseExamPlans(raw).map((e) => e.id)).toEqual(["a", "b"]);
    expect(parseExamPlans("{")).toEqual([]);
    expect(parseExamPlans(null)).toEqual([]);
  });
});
