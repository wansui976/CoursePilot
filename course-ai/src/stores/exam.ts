import { create } from "zustand";

/**
 * 考试倒计时（设置 → 学习）：一场考试的名字和日期，按设备记住。设了日期，课桌右栏就立一块小黑板，
 * 粉笔写「距期末 23 天」，每天擦掉重写；考完（日期过了）就不再摆。
 */
const KEY = "course-ai-exam";

export interface Exam {
  name: string;
  /** 本地日期 YYYY-MM-DD；null 表示没设。 */
  date: string | null;
}

function readExam(): Exam {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return { name: "", date: null };
    const parsed = JSON.parse(raw) as Partial<Exam>;
    const date = typeof parsed.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date) ? parsed.date : null;
    return { name: typeof parsed.name === "string" ? parsed.name : "", date };
  } catch {
    return { name: "", date: null };
  }
}

export const useExam = create<Exam & { setExam: (exam: Exam) => void }>((set) => ({
  ...(typeof window === "undefined" ? { name: "", date: null } : readExam()),
  setExam: (exam) => {
    try {
      window.localStorage.setItem(KEY, JSON.stringify(exam));
    } catch {
      // 存不下就只在这次会话里生效。
    }
    set(exam);
  },
}));

/** 从今天（本地日期）到考试那天还有几天：今天考是 0，已经过了是负数。 */
export function daysUntil(date: string, now: Date): number {
  const [y, m, d] = date.split("-").map(Number);
  const exam = new Date(y, m - 1, d);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((exam.getTime() - today.getTime()) / 86_400_000);
}
