import { describe, expect, it } from "vitest";
import type { ExamItem, ExamPaper, ExamPlan } from "./ipc/types";
import {
  addItemTime,
  attemptLabel,
  answerText,
  answeredCount,
  blankCount,
  chineseNumber,
  formatPoints,
  gradeMark,
  historyPath,
  isBlankAnswer,
  itemNumbers,
  kindPointsLabel,
  nextUnanswered,
  optionColumns,
  remainingMs,
  scoreFromHits,
  sectionPoints,
  sectionScores,
  timeTone,
  titleCarriesNumber,
  toggleChoice,
} from "./mockExam";

function item(key: string, kind: ExamItem["kind"], points: number, question: Partial<ExamItem["question"]> = {}): ExamItem {
  return {
    key,
    kind,
    points,
    question: { type: kind, stem: key, ...question },
    refs: [{ video_id: "v", ms: 0 }],
    origin: "bank",
  };
}

const paper: ExamPaper = {
  sections: [
    { kind: "single", items: [item("i1", "single", 2), item("i2", "single", 2)] },
    { kind: "short", items: [item("i3", "short", 8), item("i4", "short", 6)] },
  ],
  lectures: [],
  notes: [],
};

describe("mockExam", () => {
  it("写中文大题序号", () => {
    expect([1, 4, 10, 11, 20, 23].map(chineseNumber)).toEqual(["一", "四", "十", "十一", "二十", "二十三"]);
  });

  it("分数：整数不带小数，半分写 .5", () => {
    expect(formatPoints(7)).toBe("7");
    expect(formatPoints(7.5)).toBe("7.5");
    expect(formatPoints(7.24)).toBe("7");
  });

  it("只标记、只停留不算作答", () => {
    expect(isBlankAnswer(undefined)).toBe(true);
    expect(isBlankAnswer({ flagged: true, ms: 3000, blanks: [" "] })).toBe(true);
    expect(isBlankAnswer({ judged: false })).toBe(false);
    expect(isBlankAnswer({ choice: [0] })).toBe(false);
    expect(answeredCount(paper, { i1: { choice: [1] }, i3: { text: "  " } })).toBe(1);
  });

  it("题号跨大题连续编", () => {
    expect([...itemNumbers(paper)]).toEqual([
      ["i1", 1],
      ["i2", 2],
      ["i3", 3],
      ["i4", 4],
    ]);
  });

  it("大题说明：分值一样写每题几分，不一样只写共几分", () => {
    expect(sectionPoints(paper.sections[0])).toEqual({ count: 2, each: 2, total: 4 });
    expect(sectionPoints(paper.sections[1])).toEqual({ count: 2, each: null, total: 14 });
  });

  it("选项排几栏像纸质试卷", () => {
    expect(optionColumns(["1", "2", "3", "4"])).toBe(4);
    expect(optionColumns(["特征值都是实数", "特征向量正交", "可以对角化", "行列式为零"])).toBe(2);
    expect(optionColumns(["一个很长很长的选项，说明了一整段条件和结论，写满一行还不止"])).toBe(1);
    expect(optionColumns(["$$x^2$$", "b"])).toBe(1);
    expect(optionColumns(["$\\lambda_1$", "$\\lambda_2$", "$0$", "$1$"])).toBe(4);
  });

  it("单选换选项，多选加减并按顺序排", () => {
    expect(toggleChoice("single", [2], 0)).toEqual([0]);
    expect(toggleChoice("multi", [2], 0)).toEqual([0, 2]);
    expect(toggleChoice("multi", [0, 2], 2)).toEqual([0]);
  });

  it("填空按参考答案分组数出空", () => {
    expect(blankCount(item("f", "fill", 2, { answer: "特征值 | 特征向量" }))).toBe(2);
    expect(blankCount(item("f", "fill", 2, { answer: undefined }))).toBe(1);
  });

  it("计时：最后五分钟变色，到点为零", () => {
    expect(remainingMs(60, 10 * 60_000)).toBe(50 * 60_000);
    expect(remainingMs(1, 90_000)).toBe(0);
    expect(timeTone(50 * 60_000)).toBe("normal");
    expect(timeTone(4 * 60_000)).toBe("low");
    expect(timeTone(0)).toBe("out");
  });

  it("停留时间累加在那道题上", () => {
    const once = addItemTime({}, "i1", 1500);
    expect(addItemTime(once, "i1", 500).i1.ms).toBe(2000);
    expect(addItemTime(once, "i1", -5)).toBe(once);
  });

  it("下一道没答的从当前往后找，到底再从头", () => {
    const answers = { i2: { choice: [0] }, i3: { text: "写了" } };
    expect(nextUnanswered(paper, answers, "i2")).toBe("i4");
    expect(nextUnanswered(paper, answers, "i4")).toBe("i1");
    expect(nextUnanswered(paper, { ...answers, i1: { choice: [1] }, i4: { text: "x" } }, null)).toBeNull();
  });

  it("红笔记号：对勾、叉、半对；没批完不画", () => {
    expect(gradeMark("correct")).toBe("tick");
    expect(gradeMark("partial")).toBe("half");
    expect(gradeMark("blank")).toBe("cross");
    expect(gradeMark("pending")).toBeNull();
  });

  it("得分栏：有题没批完的大题先空着", () => {
    const g = (score: number, status: "correct" | "wrong" | "pending") => ({ score, max: 2, status });
    expect(sectionScores(paper, null)).toEqual([null, null]);
    expect(
      sectionScores(paper, { i1: g(2, "correct"), i2: g(0, "wrong"), i3: g(0, "pending"), i4: g(6, "correct") }),
    ).toEqual([2, null]);
  });

  it("成绩走势按得分率画", () => {
    const point = (score: number) => ({ exam_id: "e", attempt_id: "a", title: "t", submitted_at: 0, score, max: 100 });
    expect(historyPath([point(50)], 100, 40)).toBe("");
    expect(historyPath([point(0), point(100)], 100, 40)).toBe("M4.0 36.0 L96.0 4.0");
  });

  it("自评按勾的要点比例给分，向下取到半分", () => {
    expect(scoreFromHits(7, [true, false, false])).toBe(2);
    expect(scoreFromHits(8, [true, true])).toBe(8);
    expect(scoreFromHits(5, [])).toBe(0);
  });

  it("参考答案写成卷面上的样子", () => {
    expect(answerText(item("s", "multi", 2, { options: ["甲", "乙", "丙"], answer: ["甲", "丙"] }))).toBe("AC");
    expect(answerText(item("j", "judge", 1, { answer: false }))).toBe("×");
    expect(answerText(item("f", "fill", 2, { answer: "特征值 / 本征值 | 迹" }))).toBe("特征值；迹");
  });
});

describe("kindPointsLabel", () => {
  const plan: ExamPlan = {
    counts: { single: 10, correct: 2, short: 3, synthesis: 1 },
    cells: [],
    points: { each: { single: 2 }, subjective: [6, 6, 10, 10, 12, 20], total: 100 },
    minutes: 50,
  };
  it("gives objective points and slices subjective ones in correct → short → synthesis order", () => {
    expect(kindPointsLabel(plan, "single")).toBe("2");
    expect(kindPointsLabel(plan, "correct")).toBe("6");
    expect(kindPointsLabel(plan, "short")).toBe("10–12");
    expect(kindPointsLabel(plan, "synthesis")).toBe("20");
    expect(kindPointsLabel(plan, "judge")).toBe("");
  });
});

describe("attemptLabel", () => {
  const t = (key: string, options?: Record<string, unknown>) => `${key}${options ? JSON.stringify(options) : ""}`;
  const brief = (status: "in_progress" | "grading" | "needs_self" | "graded", score: number | null = null) => ({
    id: "a",
    status,
    score,
    started_at: 0,
    submitted_at: status === "in_progress" ? null : 1,
    elapsed_ms: 65_000,
  });
  it("says where the latest attempt stands", () => {
    expect(attemptLabel(null, 100, t)).toBe("mockExam.notTaken");
    expect(attemptLabel(brief("in_progress"), 100, t)).toBe('mockExam.inProgress{"time":"01:05"}');
    expect(attemptLabel(brief("grading"), 100, t)).toBe("mockExam.gradingShort");
    expect(attemptLabel(brief("needs_self"), 100, t)).toBe("mockExam.needsSelfShort");
    expect(attemptLabel(brief("graded", 82.5), 100, t)).toBe('mockExam.scoreOf{"score":"82.5","max":"100"}');
  });
});

describe("titleCarriesNumber", () => {
  it("spots lecture titles that already say which lecture they are", () => {
    expect(titleCarriesNumber("03 梯度下降的直觉")).toBe(true);
    expect(titleCarriesNumber("第三讲 矩阵")).toBe(true);
    expect(titleCarriesNumber("第 12 章 复习")).toBe(true);
    expect(titleCarriesNumber("Lecture 4: Eigenvalues")).toBe(true);
    expect(titleCarriesNumber("梯度下降的直觉")).toBe(false);
    expect(titleCarriesNumber("第一印象与偏见")).toBe(false);
  });
});
