/**
 * 模拟考试界面用的纯函数：大题编号、作答状态、选项排几栏、计时、批改记号、成绩走势。
 * 判分本身在后端（`pipeline/mock_exam/grading.rs`），这里只管怎么摆、怎么显示。
 */
import type {
  ExamAnswer,
  ExamAttemptBrief,
  ExamAnswers,
  ExamGradeStatus,
  ExamHistoryPoint,
  ExamItem,
  ExamItemGrade,
  ExamItemKind,
  ExamPaper,
  ExamPlan,
  ExamSection,
  ExamSpec,
} from "./ipc/types";
import { fillGroups } from "./fillAnswer";
import { formatMs } from "./time";

export const EXAM_KINDS: readonly ExamItemKind[] = [
  "single",
  "multi",
  "judge",
  "fill",
  "correct",
  "short",
  "synthesis",
];

/** 出卷对话框的默认值：整门课、一小时、常规题型、多考薄弱处、AI 补题。 */
export const DEFAULT_EXAM_SPEC: ExamSpec = {
  title: "",
  video_ids: [],
  duration_min: 60,
  mix: "standard",
  focus_weak: true,
  ai_fill: true,
};

/** 出卷对话框里的几档时长（分钟）。 */
export const DURATION_CHOICES = [30, 45, 60, 90, 120] as const;
/** 剩这么多时间时计时变色提醒。 */
export const LOW_TIME_MS = 5 * 60_000;

const DIGITS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

/** 一、二……九十九（大题序号、卷名里的第几套）。 */
export function chineseNumber(n: number): string {
  if (!Number.isInteger(n) || n < 0) return String(n);
  if (n < 10) return DIGITS[n];
  if (n === 10) return "十";
  if (n < 20) return `十${DIGITS[n % 10]}`;
  if (n < 100) return `${DIGITS[Math.floor(n / 10)]}十${n % 10 === 0 ? "" : DIGITS[n % 10]}`;
  return String(n);
}

/** 分数：整数不带小数，半分写 .5。 */
export function formatPoints(points: number): string {
  const rounded = Math.round(points * 2) / 2;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** 没作答（只标记、只停留过不算作答）。和后端 `ItemAnswer::is_blank` 一致。 */
export function isBlankAnswer(answer: ExamAnswer | undefined): boolean {
  if (!answer) return true;
  return (
    (answer.choice?.length ?? 0) === 0 &&
    answer.judged === undefined &&
    !(answer.blanks ?? []).some((blank) => blank.trim()) &&
    !(answer.text ?? "").trim()
  );
}

/** 卷面题号：key → 第几题（跨大题连续编）。 */
export function itemNumbers(paper: ExamPaper): Map<string, number> {
  const out = new Map<string, number>();
  let n = 0;
  for (const section of paper.sections) for (const item of section.items) out.set(item.key, ++n);
  return out;
}

export function paperItems(paper: ExamPaper): ExamItem[] {
  return paper.sections.flatMap((section) => section.items);
}

export function answeredCount(paper: ExamPaper, answers: ExamAnswers): number {
  return paperItems(paper).filter((item) => !isBlankAnswer(answers[item.key])).length;
}

/** 大题标题后面的说明：「共 10 题，每题 2 分，共 20 分」；分值不一样时只说共几分。 */
export function sectionPoints(section: ExamSection): { count: number; each: number | null; total: number } {
  const total = section.items.reduce((sum, item) => sum + item.points, 0);
  const first = section.items[0]?.points ?? 0;
  const uniform = section.items.every((item) => Math.abs(item.points - first) < 1e-9);
  return { count: section.items.length, each: uniform ? first : null, total };
}

/** 填空题有几个空（按参考答案分组数；读不出来就当一个空）。 */
export function blankCount(item: ExamItem): number {
  return Math.max(1, fillGroups(item.question.answer).length);
}

/** 估一段选项文字占几个字宽：汉字算 2，公式按源码长度的一半。 */
function visualWidth(text: string): number {
  const plain = text.replace(/\$[^$]*\$/g, (math) => "x".repeat(Math.ceil(math.length / 2)));
  let width = 0;
  for (const ch of plain) width += /[⺀-鿿＀-￯]/.test(ch) ? 2 : 1;
  return width;
}

/**
 * 选项排几栏，像纸质试卷那样：都很短就一行四个，中等长度两两一行，长的一行一个。
 * 带块级公式的一律一行一个。
 */
export function optionColumns(options: readonly string[]): 1 | 2 | 4 {
  if (options.length === 0 || options.some((option) => option.includes("$$"))) return 1;
  const widest = Math.max(...options.map(visualWidth));
  if (options.length === 4 && widest <= 12) return 4;
  if (widest <= 30) return 2;
  return 1;
}

export function optionLetter(index: number): string {
  return String.fromCharCode(65 + index);
}

/** 改一道题的作答（不可变）。 */
export function patchAnswer(answers: ExamAnswers, key: string, patch: Partial<ExamAnswer>): ExamAnswers {
  return { ...answers, [key]: { ...answers[key], ...patch } };
}

/** 选择题点一个选项：单选换成这一项，多选加上或去掉这一项（按选项顺序排）。 */
export function toggleChoice(kind: ExamItemKind, current: readonly number[] | undefined, index: number): number[] {
  if (kind !== "multi") return [index];
  const set = new Set(current ?? []);
  if (set.has(index)) set.delete(index);
  else set.add(index);
  return [...set].sort((a, b) => a - b);
}

/** 在这道题上又停了一会儿。 */
export function addItemTime(answers: ExamAnswers, key: string, deltaMs: number): ExamAnswers {
  if (deltaMs <= 0) return answers;
  const current = answers[key]?.ms ?? 0;
  return patchAnswer(answers, key, { ms: current + Math.round(deltaMs) });
}

export function remainingMs(durationMin: number, elapsedMs: number): number {
  return Math.max(0, durationMin * 60_000 - elapsedMs);
}

/** 计时的颜色：正常 / 最后五分钟 / 到点。 */
export function timeTone(remaining: number): "normal" | "low" | "out" {
  if (remaining <= 0) return "out";
  if (remaining <= LOW_TIME_MS) return "low";
  return "normal";
}

/** 下一道还没答的题（从 `fromKey` 之后找，找到底再从头找）。全答了返回 null。 */
export function nextUnanswered(paper: ExamPaper, answers: ExamAnswers, fromKey: string | null): string | null {
  const items = paperItems(paper);
  const start = fromKey ? items.findIndex((item) => item.key === fromKey) + 1 : 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[(start + i) % items.length];
    if (isBlankAnswer(answers[item.key]) && item.key !== fromKey) return item.key;
  }
  return null;
}

/** 红笔记号：对勾、叉、半对（勾上加一撇），还没批完的不画。 */
export type GradeMark = "tick" | "cross" | "half" | null;

export function gradeMark(status: ExamGradeStatus | undefined): GradeMark {
  switch (status) {
    case "correct":
      return "tick";
    case "partial":
      return "half";
    case "wrong":
    case "blank":
      return "cross";
    default:
      return null;
  }
}

/** 各大题得分（卷首得分栏用）：还有题没批完的大题返回 null。 */
export function sectionScores(
  paper: ExamPaper,
  grading: Record<string, ExamItemGrade> | null,
): (number | null)[] {
  return paper.sections.map((section) => {
    if (!grading) return null;
    let sum = 0;
    for (const item of section.items) {
      const grade = grading[item.key];
      if (!grade || grade.status === "pending" || grade.status === "needs_self") return null;
      sum += grade.score;
    }
    return sum;
  });
}

/** 成绩走势的折线：按交卷先后，纵轴是得分率（0～1），给 SVG 的 path。少于两个点返回空串。 */
export function historyPath(points: readonly ExamHistoryPoint[], width: number, height: number, pad = 4): string {
  if (points.length < 2) return "";
  const step = (width - pad * 2) / (points.length - 1);
  return points
    .map((point, i) => {
      const rate = point.max > 0 ? Math.min(1, Math.max(0, point.score / point.max)) : 0;
      const x = pad + i * step;
      const y = pad + (1 - rate) * (height - pad * 2);
      return `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(" ");
}

/** 主观题自评：勾了几条要点按比例给分（向下取到 0.5 分），和后端一致。 */
export function scoreFromHits(max: number, hits: readonly boolean[]): number {
  if (hits.length === 0) return 0;
  const ratio = hits.filter(Boolean).length / hits.length;
  return Math.floor(max * ratio * 2 + 1e-9) / 2;
}

/** 卷面上该显示的参考答案文字（客观题）。 */
export function answerText(item: ExamItem): string {
  const { question } = item;
  const answer = question.answer;
  if (item.kind === "judge") return answer === true ? "√" : answer === false ? "×" : "";
  if (item.kind === "single" || item.kind === "multi") {
    const options = question.options ?? [];
    const wanted = Array.isArray(answer) ? answer.map(String) : [String(answer ?? "")];
    const letters = options
      .map((option, i) => (wanted.includes(option) ? optionLetter(i) : null))
      .filter((letter): letter is string => letter !== null);
    return letters.join("");
  }
  if (item.kind === "fill") return fillGroups(answer).map((group) => group[0] ?? "").join("；");
  return typeof answer === "string" ? answer : "";
}

const SUBJECTIVE_ORDER: readonly ExamItemKind[] = ["correct", "short", "synthesis"];

/**
 * 细目表脚注里一种题型每题几分：客观题一个数；主观题从 `subjective`（改错 → 简答 → 综合，
 * 和后端 `assign_points` 同一顺序）里切出这一种，分值不一样时写「8–12」。
 */
export function kindPointsLabel(plan: ExamPlan, kind: ExamItemKind): string {
  const each = plan.points.each[kind];
  if (each !== undefined) return formatPoints(each);
  if (!SUBJECTIVE_ORDER.includes(kind)) return "";
  let start = 0;
  for (const earlier of SUBJECTIVE_ORDER) {
    if (earlier === kind) break;
    start += plan.counts[earlier] ?? 0;
  }
  const slice = plan.points.subjective.slice(start, start + (plan.counts[kind] ?? 0));
  if (slice.length === 0) return "";
  const low = Math.min(...slice);
  const high = Math.max(...slice);
  return low === high ? formatPoints(low) : `${formatPoints(low)}–${formatPoints(high)}`;
}

/** 一张卷子最近一次的状态，写在行尾。 */
export function attemptLabel(
  latest: ExamAttemptBrief | null,
  total: number,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (!latest) return t("mockExam.notTaken");
  switch (latest.status) {
    case "in_progress":
      return t("mockExam.inProgress", { time: formatMs(latest.elapsed_ms) });
    case "grading":
      return t("mockExam.gradingShort");
    case "needs_self":
      return t("mockExam.needsSelfShort");
    default:
      return t("mockExam.scoreOf", { score: formatPoints(latest.score ?? 0), max: formatPoints(total) });
  }
}

/** 讲名本身已经带着序号（「03 梯度下降」「第三讲 …」「Lecture 3」）时，前面不再写「第 N 讲」。 */
export function titleCarriesNumber(title: string): boolean {
  return /^\s*(\d|第\s*[\d一二三四五六七八九十百]+\s*[讲章节课]|(lecture|lesson|chapter|week|part)\s*\d)/i.test(title);
}
