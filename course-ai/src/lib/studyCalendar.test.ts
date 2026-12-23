import { beforeAll, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import {
  addDays,
  buildStudyCalendar,
  countStudyEvents,
  escapeText,
  foldLine,
  localDayBoundaries,
  type CalendarExam,
} from "./studyCalendar";

const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, options) as string;
const now = new Date(Date.UTC(2026, 11, 12, 3, 4, 5));

function exam(overrides: Partial<CalendarExam> = {}): CalendarExam {
  return {
    id: "e1",
    courseIds: ["ml"],
    courseName: "机器学习导论",
    name: "期中考试",
    date: "2026-12-26",
    remaining: 9,
    ...overrides,
  };
}

/** 去掉折行，按事件拆开。 */
function events(ics: string): string[][] {
  const lines = ics.replace(/\r\n /g, "").split("\r\n");
  const out: string[][] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") current = [];
    else if (line === "END:VEVENT" && current) {
      out.push(current);
      current = null;
    } else current?.push(line);
  }
  return out;
}

const field = (event: string[], name: string) =>
  event.find((line) => line.startsWith(`${name}:`) || line.startsWith(`${name};`))?.replace(/^[^:]*:/, "");

describe("studyCalendar", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  it("adds days across months and years", () => {
    expect(addDays("2026-12-30", 3)).toBe("2027-01-02");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("gives local midnights as day boundaries", () => {
    const bounds = localDayBoundaries("2026-12-12", 2);
    expect(bounds).toHaveLength(3);
    expect(new Date(bounds[0]).getHours()).toBe(0);
    expect(new Date(bounds[2]).getDate()).toBe(14);
  });

  it("escapes text and folds long lines without splitting characters", () => {
    expect(escapeText("a,b;c\\d\ne")).toBe("a\\,b\\;c\\\\d\\ne");
    const long = `SUMMARY:${"复".repeat(40)}`;
    const folded = foldLine(long);
    const parts = folded.split("\r\n");
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(new TextEncoder().encode(part).length).toBeLessThanOrEqual(75);
    expect(parts.slice(1).every((part) => part.startsWith(" "))).toBe(true);
    expect(folded.replace(/\r\n /g, "")).toBe(long);
  });

  it("puts the exam, the daily lectures and the review days into the calendar", () => {
    const ics = buildStudyCalendar({ today: "2026-12-12", now, exams: [exam()], forecast: null, t });
    expect(ics.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n")).toBe(true);
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(ics).toContain("X-WR-CALNAME:CoursePilot 学习日程");
    const [examDay, learn, review] = events(ics);

    expect(field(examDay, "UID")).toBe("exam-e1@coursepilot.app");
    expect(field(examDay, "DTSTAMP")).toBe("20261212T030405Z");
    expect(field(examDay, "DTSTART")).toBe("20261226");
    expect(field(examDay, "DTEND")).toBe("20261227");
    expect(field(examDay, "SUMMARY")).toBe("期中考试 · 机器学习导论");
    expect(examDay).toContain("TRIGGER:-PT15H");
    expect(examDay).toContain("TRANSP:TRANSPARENT");

    // 14 天，留 2 天复习：9 讲摊到 12 天，每天 1 讲，从今天到 24 号之前。
    expect(field(learn, "SUMMARY")).toBe("每天看 1 讲 · 机器学习导论");
    expect(field(learn, "DTSTART")).toBe("20261212");
    expect(field(learn, "DTEND")).toBe("20261224");
    expect(field(learn, "DESCRIPTION")).toBe("期中考试前还有 9 讲没看完，平均摊到这几天。");

    expect(field(review, "SUMMARY")).toBe("考前复习 · 机器学习导论");
    expect(field(review, "DTSTART")).toBe("20261224");
    expect(field(review, "DTEND")).toBe("20261226");
  });

  it("reviews from today when every lecture is watched, and skips past exams", () => {
    const ics = buildStudyCalendar({
      today: "2026-12-12",
      now,
      exams: [exam({ remaining: 0 }), exam({ id: "old", date: "2026-11-01" })],
      forecast: null,
      t,
    });
    const list = events(ics);
    expect(list).toHaveLength(2);
    expect(field(list[1], "UID")).toBe("exam-e1-review@coursepilot.app");
    expect(field(list[1], "DTSTART")).toBe("20261212");
    expect(ics).not.toContain("exam-old");
  });

  it("writes one event per day with cards due, broken down by course", () => {
    const forecast = [
      { total: 23, courses: [{ name: "机器学习导论", count: 15 }, { name: "线性代数", count: 8 }] },
      { total: 0, courses: [] },
      { total: 1, courses: [{ name: "", count: 1 }] },
    ];
    const ics = buildStudyCalendar({ today: "2026-12-31", now, exams: [], forecast, t });
    const list = events(ics);
    expect(list).toHaveLength(2);
    expect(field(list[0], "UID")).toBe("review-2026-12-31@coursepilot.app");
    expect(field(list[0], "SUMMARY")).toBe("复习 23 张卡");
    expect(field(list[0], "DESCRIPTION")).toBe(
      "机器学习导论 15 张\\n线性代数 8 张\\n\\n按 12 月 12 日导出时的排期；复习之后会变，再导出一次就更新。",
    );
    expect(field(list[1], "DTSTART")).toBe("20270102");
    expect(field(list[1], "DESCRIPTION")).toContain("没归到课程的卡 1 张");
  });

  it("counts the events it will add", () => {
    expect(
      countStudyEvents({
        today: "2026-12-12",
        exams: [exam()],
        forecast: [{ total: 3, courses: [] }, { total: 0, courses: [] }],
        t,
      }),
    ).toBe(4);
  });
});
