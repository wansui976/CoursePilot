/**
 * 考试倒数：给一门课设个考试日，按还没看完的讲数排出「每天看几讲」。
 *
 * 规则（纯函数，界面只管显示）：
 * - 离考试还有 N 天（考试当天不算进学习日）。
 * - 最后留几天只复习：7 天以上留 2 天，3～6 天留 1 天，再少就不留了。
 * - 剩下的讲平均摊到其余日子，向上取整：宁可每天多看一点，也别拖到最后。
 * - 讲完了就只剩复习；考试当天、考完以后各说各的。
 *
 * 考试日存在库里（exam_plans 表，多设备同步，见 `ipc.examPlans`；查询是 `queries.examPlans()`）。
 */

import type { ExamPlan } from "@/lib/ipc";

/** 本地日期 YYYY-MM-DD。 */
export function localDateOf(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export type ExamPlanEntry = ExamPlan;

export type ExamPhase =
  /** 还有讲没看完：按 perDay 往下看。 */
  | "learn"
  /** 讲都看完了，剩下的日子复习。 */
  | "review"
  /** 今天考试。 */
  | "today"
  /** 已经考完了。 */
  | "past";

export interface ExamDailyPlan {
  phase: ExamPhase;
  daysLeft: number;
  remaining: number;
  /** 每天要看几讲（learn 阶段才有意义）。 */
  perDay: number;
  /** 考前留几天只复习。 */
  reviewDays: number;
}

/** 两个本地日期之间差几天（按日历算，不受夏令时影响）。 */
export function daysBetween(from: string, to: string): number {
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
}

export function reviewDaysFor(daysLeft: number): number {
  if (daysLeft >= 7) return 2;
  if (daysLeft >= 3) return 1;
  return 0;
}

export function planExam(examDate: string, today: string, remaining: number): ExamDailyPlan {
  const daysLeft = daysBetween(today, examDate);
  const reviewDays = daysLeft > 0 ? reviewDaysFor(daysLeft) : 0;
  const base = { daysLeft, remaining, reviewDays, perDay: 0 };
  if (daysLeft < 0) return { ...base, phase: "past" };
  if (daysLeft === 0) return { ...base, phase: "today" };
  if (remaining <= 0) return { ...base, phase: "review" };
  const studyDays = Math.max(1, daysLeft - reviewDays);
  return { ...base, phase: "learn", perDay: Math.ceil(remaining / studyDays) };
}
