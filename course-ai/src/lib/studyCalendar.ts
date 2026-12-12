/**
 * 复习和考试日程导出成日历文件（iCalendar / .ics，RFC 5545）。
 *
 * 借鉴 DeepTutor 的「学习计划进日历」：系统日历（或 Google 日历、Outlook）打开这个文件就加进去了。
 * 都是全天事件、不占「忙碌」时间：
 * - 考试日：「期中考试 · 机器学习导论」，前一天早上 9 点提醒。
 * - 还有讲没看完：从今天到考前复习开始，一条跨几天的「每天看 2 讲 · 课程」。
 * - 考前复习：考前留出的那几天（讲都看完了就是从今天到考试前一天），「考前复习 · 课程」。
 * - 接下来每天要复习几张卡：「复习 23 张卡」，说明里按课程分开写（今天那条连过期的也算上）。
 *
 * 每条事件的 UID 固定（同一场考试、同一天），再导出一次导入同一个日历时是更新而不是重复。
 * 卡数是导出那一刻的排期，复习之后会变——说明里写明了。
 */
import { daysBetween, planExam, type ExamPlanEntry } from "@/lib/examPlan";

export interface CalendarExam extends ExamPlanEntry {
  courseName: string;
  /** 这门课还没看完的讲数。 */
  remaining: number;
}

export interface ForecastDay {
  total: number;
  courses: { name: string; count: number }[];
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

export interface StudyCalendarInput {
  /** 本地日期 YYYY-MM-DD。 */
  today: string;
  now: Date;
  exams: CalendarExam[];
  /** 从今天起每天要复习的卡；不导出卡数时为 null。 */
  forecast: ForecastDay[] | null;
  t: Translate;
}

/** 接下来排几天的复习卡。 */
export const FORECAST_DAYS = 14;

const UID_DOMAIN = "coursepilot.app";

/** YYYY-MM-DD 加几天。 */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + days));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
}

/** 从今天起 n 天的本地零点（n + 1 个边界），给后端按天分卡。 */
export function localDayBoundaries(today: string, days: number): number[] {
  const [y, m, d] = today.split("-").map(Number);
  return Array.from({ length: days + 1 }, (_, i) => new Date(y, m - 1, d + i).getTime());
}

/** 文本值转义：反斜杠、分号、逗号、换行。 */
export function escapeText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

/** 一行超过 75 个字节就折行（续行以一个空格开头），不把一个字拆成两半。 */
export function foldLine(line: string): string {
  const encoder = new TextEncoder();
  const parts: string[] = [];
  let current = "";
  let bytes = 0;
  for (const char of line) {
    const size = encoder.encode(char).length;
    // 续行开头那个空格也算字节。
    const limit = parts.length === 0 ? 75 : 74;
    if (bytes + size > limit) {
      parts.push(current);
      current = "";
      bytes = 0;
    }
    current += char;
    bytes += size;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

const dateValue = (date: string) => date.replace(/-/g, "");

function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

interface AllDayEvent {
  uid: string;
  /** 第一天（含）。 */
  start: string;
  /** 最后一天的下一天（不含）。 */
  end: string;
  summary: string;
  description?: string;
  /** 前一天早上 9 点提醒。 */
  remindDayBefore?: boolean;
}

function eventLines(event: AllDayEvent, dtstamp: string): string[] {
  const lines = [
    "BEGIN:VEVENT",
    `UID:${event.uid}@${UID_DOMAIN}`,
    `DTSTAMP:${dtstamp}`,
    `DTSTART;VALUE=DATE:${dateValue(event.start)}`,
    `DTEND;VALUE=DATE:${dateValue(event.end)}`,
    `SUMMARY:${escapeText(event.summary)}`,
  ];
  if (event.description) lines.push(`DESCRIPTION:${escapeText(event.description)}`);
  lines.push("TRANSP:TRANSPARENT");
  if (event.remindDayBefore) {
    lines.push(
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      // 全天事件从零点开始，往前 15 小时就是前一天早上 9 点。
      "TRIGGER:-PT15H",
      `DESCRIPTION:${escapeText(event.summary)}`,
      "END:VALARM",
    );
  }
  lines.push("END:VEVENT");
  return lines;
}

/** 一场考试的几条事件（考完的不出）。 */
export function examEvents(exam: CalendarExam, today: string, t: Translate): AllDayEvent[] {
  const daily = planExam(exam.date, today, exam.remaining);
  if (daily.phase === "past") return [];
  const course = exam.courseName;
  const events: AllDayEvent[] = [
    {
      uid: `exam-${exam.id}`,
      start: exam.date,
      end: addDays(exam.date, 1),
      summary: t("calendarExport.event.exam", { name: exam.name, course }),
      description: t("calendarExport.event.examDescription"),
      remindDayBefore: true,
    },
  ];
  if (daily.phase === "learn") {
    const reviewStart = addDays(exam.date, -daily.reviewDays);
    events.push({
      uid: `exam-${exam.id}-learn`,
      start: today,
      end: reviewStart,
      summary: t("calendarExport.event.learn", { count: daily.perDay, course }),
      description: t("calendarExport.event.learnDescription", {
        name: exam.name,
        count: daily.remaining,
      }),
    });
    if (daily.reviewDays > 0) {
      events.push({
        uid: `exam-${exam.id}-review`,
        start: reviewStart,
        end: exam.date,
        summary: t("calendarExport.event.review", { course }),
        description: t("calendarExport.event.reviewDescription", { name: exam.name }),
      });
    }
  } else if (daily.phase === "review" && daysBetween(today, exam.date) > 0) {
    events.push({
      uid: `exam-${exam.id}-review`,
      start: today,
      end: exam.date,
      summary: t("calendarExport.event.review", { course }),
      description: t("calendarExport.event.reviewDescription", { name: exam.name }),
    });
  }
  return events;
}

/** 每天要复习几张卡（没有卡的日子不出）。 */
export function reviewEvents(
  forecast: ForecastDay[],
  today: string,
  now: Date,
  t: Translate,
): AllDayEvent[] {
  const exported = { month: now.getMonth() + 1, day: now.getDate() };
  return forecast.flatMap((day, index) => {
    if (day.total <= 0) return [];
    const date = addDays(today, index);
    const lines = day.courses.map((course) =>
      t("calendarExport.event.cardsByCourse", {
        course: course.name || t("calendarExport.event.noCourse"),
        count: course.count,
      }),
    );
    lines.push("", t("calendarExport.event.cardsNote", exported));
    return [
      {
        uid: `review-${date}`,
        start: date,
        end: addDays(date, 1),
        summary: t("calendarExport.event.cards", { count: day.total }),
        description: lines.join("\n"),
      },
    ];
  });
}

/** 拼出整份日历文件（CRLF 换行）。 */
export function buildStudyCalendar({ today, now, exams, forecast, t }: StudyCalendarInput): string {
  const dtstamp = stamp(now);
  const events = [
    ...exams.flatMap((exam) => examEvents(exam, today, t)),
    ...(forecast ? reviewEvents(forecast, today, now, t) : []),
  ];
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//CoursePilot//Study Calendar//ZH",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(t("calendarExport.calendarName"))}`,
    ...events.flatMap((event) => eventLines(event, dtstamp)),
    "END:VCALENDAR",
  ];
  return lines.map(foldLine).join("\r\n") + "\r\n";
}

/** 会出几条事件（对话框上写「会加进 N 条」）。 */
export function countStudyEvents(input: Omit<StudyCalendarInput, "now">): number {
  return (
    input.exams.reduce((sum, exam) => sum + examEvents(exam, input.today, input.t).length, 0) +
    (input.forecast ? input.forecast.filter((day) => day.total > 0).length : 0)
  );
}
