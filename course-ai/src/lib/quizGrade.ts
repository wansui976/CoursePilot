/**
 * 练习题的清洗和判分：练习面板和模拟考共用同一套，判法一致。
 */
import { ipc } from "@/lib/ipc";
import type { CodeCheckResult, CodeLang, CodeStatus, CodeTask, CodeTest } from "@/lib/ipc";
import { looksMathematical } from "@/lib/mathAnswer";
import { QUIZ_SKILLS, SET_STYLES } from "@/lib/quizStyles";
import type { QuizQuestion } from "@/lib/types";

const TYPES = ["single", "multi", "judge", "fill", "correct", "short", "code"] as const;
const CODE_LANGS: CodeLang[] = ["python", "js", "sql"];

export type GradedOutcome = "correct" | "partial" | "wrong";

export function canonicalFillAnswer(value: string): string {
  return value
    .toLowerCase()
    .replace(/[！-～]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ")
    .replace(/[\s,.;:!?，。；：！？、'"’“”‘’()（）\x5B\x5D{}<>《》*=]+/g, "");
}

/** 填空题答案「F=ma / F = ma | kg」拆成每空的等价答案组。 */
export function fillGroups(answer: QuizQuestion["answer"]): string[][] {
  if (typeof answer !== "string") return [];
  // 等价答案按两边带空白的「 / 」切（和后端 split_fill_alternatives 一致）：答案本身可以是 1/2、km/h。
  return answer.split("|").map((group) =>
    group
      .split(/\s\/\s/)
      .map((one) => one.trim())
      .filter(Boolean),
  );
}

export function answerText(answer: QuizQuestion["answer"], t: (key: string) => string): string {
  if (Array.isArray(answer)) return answer.join("、");
  if (typeof answer === "boolean") return answer ? t("quiz.correct") : t("quiz.incorrect");
  return answer;
}

const LETTERS = "ABCDEFGH";

/** 选项前的字母：第 0 个是 A。 */
export function optionLetter(index: number): string {
  return LETTERS[index] ?? String(index + 1);
}

/** 用户答的是什么，写成一行字：选项带字母，填空逐空用「；」隔开。没答是空串。 */
export function givenAnswer(
  question: QuizQuestion,
  given: { picked?: number[]; judged?: boolean; blanks?: string[]; text?: string; grade?: { read?: string | null } },
  t: (key: string) => string,
): string {
  if (question.type === "judge") {
    return given.judged === undefined ? "" : given.judged ? t("quiz.correct") : t("quiz.incorrect");
  }
  if (question.type === "fill") {
    const blanks = (given.blanks ?? []).map((one) => one.trim());
    return blanks.some(Boolean) ? blanks.map((one) => one || "—").join("；") : "";
  }
  if (question.type === "correct" || question.type === "short" || question.type === "code") {
    return given.text?.trim() || given.grade?.read?.trim() || "";
  }
  return (given.picked ?? []).map((j) => `${optionLetter(j)}. ${question.options?.[j] ?? ""}`).join("；");
}

/** 正确答案写成一行字：选项带字母，填空每空取第一种写法。 */
export function correctAnswer(question: QuizQuestion, t: (key: string) => string): string {
  if (question.type === "fill") return fillGroups(question.answer).map((group) => group[0] ?? "").join("；");
  if (question.type === "single" || question.type === "multi") {
    const answers = Array.isArray(question.answer) ? question.answer : [String(question.answer)];
    return answers
      .map((answer) => {
        const j = (question.options ?? []).indexOf(answer);
        return j >= 0 ? `${optionLetter(j)}. ${answer}` : answer;
      })
      .join("；");
  }
  return answerText(question.answer, t);
}

const stringList = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((one) => typeof one === "string") ? (value as string[]) : undefined;

/** 编程题的测试、起点、建表语句；缺了判不了分的那几样就不要这道题。 */
function sanitizeTask(raw: unknown): CodeTask | null {
  if (!raw || typeof raw !== "object") return null;
  const task = raw as Record<string, unknown>;
  const lang = CODE_LANGS.find((one) => one === task.lang);
  if (!lang) return null;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const tests = (Array.isArray(task.tests) ? task.tests : []).flatMap((one): CodeTest[] => {
    const test = (one ?? {}) as Record<string, unknown>;
    if (typeof test.expect !== "string") return [];
    if (typeof test.call === "string") return [{ call: test.call, expect: test.expect }];
    return typeof test.input === "string" ? [{ input: test.input, expect: test.expect }] : [];
  });
  if (lang === "sql" ? !text(task.setup).trim() : tests.length === 0) return null;
  return { lang, starter: text(task.starter), setup: text(task.setup), tests: lang === "sql" ? [] : tests };
}

/**
 * 把库里存的一条题目收敛成能安全渲染的形状；不合格返回 null。
 *
 * 后端现在逐题校验了，但**已经存在库里的**题库是在那之前生成的，里面可能有
 * `{}`、`stem: null`、options 写成字符串这些东西。渲染时 `options.map` 撞上字符串
 * 就是 TypeError，整个面板白屏——一道坏题不该毁掉整套题。
 */
export function sanitizeQuestion(raw: unknown): QuizQuestion | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const stem = typeof item.stem === "string" ? item.stem.trim() : "";
  if (!stem) return null;

  const answer = item.answer;
  const answerOk =
    typeof answer === "string" ||
    typeof answer === "boolean" ||
    (Array.isArray(answer) && answer.every((one) => typeof one === "string"));
  if (!answerOk) return null;

  // 没有 options 是正常的（判断、改错、简答就没有）；有但不是字符串数组，说明这道题本身坏了：
  // 渲染出来是一道选不了的选择题，不如不显示。
  const hasOptions = item.options !== undefined && item.options !== null;
  const options = stringList(item.options);
  if (hasOptions && !options) return null;
  const type = TYPES.find((one) => one === item.type) ?? "single";
  // 填空题答案必须是「答案组 | 答案组」字符串，否则画不出空位。
  if (type === "fill" && (typeof answer !== "string" || !answer.trim())) return null;
  const notes = stringList(item.option_notes);
  const code = type === "code" ? sanitizeTask(item.code) : undefined;
  if (code === null || (code && typeof answer !== "string")) return null;

  return {
    type,
    stem,
    options,
    answer: answer as QuizQuestion["answer"],
    explanation: typeof item.explanation === "string" ? item.explanation : undefined,
    ref_ms: typeof item.ref_ms === "number" && item.ref_ms >= 0 ? item.ref_ms : undefined,
    option_notes: options && notes && notes.length === options.length ? notes : undefined,
    key_points: stringList(item.key_points),
    set_id: typeof item.set_id === "string" ? item.set_id : undefined,
    code,
    style: SET_STYLES.find((one) => one === item.style),
    skill: QUIZ_SKILLS.find((one) => one === item.skill),
    set_at: typeof item.set_at === "number" ? item.set_at : undefined,
  };
}

export function sameSet(a: string[], b: string[]) {
  return a.length === b.length && a.every((one) => b.includes(one));
}

/**
 * 填空逐空判：先按字符串（全角半角、大小写、空白和标点不计）；对不上、两边又都像数学式的空
 * 问计算引擎是不是同一个数 / 式子（「0.5」和「1/2」）。计算引擎出错就照字符串规则判。
 */
export async function gradeFillBlanks(
  blanks: string[],
  groups: string[][],
): Promise<{ results: boolean[]; outcome: GradedOutcome }> {
  const results = groups.map((alternatives, index) => {
    const answer = canonicalFillAnswer(blanks[index] ?? "");
    return Boolean(answer) && alternatives.map(canonicalFillAnswer).includes(answer);
  });
  const unsure = results
    .map((ok, index) =>
      !ok && looksMathematical(blanks[index] ?? "") && groups[index].some(looksMathematical) ? index : -1,
    )
    .filter((index) => index >= 0);
  if (unsure.length > 0) {
    try {
      const equal = await ipc.ai.fillEquivalent(
        unsure.map((index) => blanks[index] ?? ""),
        unsure.map((index) => groups[index]),
      );
      unsure.forEach((index, k) => {
        if (equal[k]) results[index] = true;
      });
    } catch {
      // 计算引擎出错：照字符串规则判。
    }
  }
  const correct = results.filter(Boolean).length;
  return {
    results,
    outcome: correct === results.length ? "correct" : correct > 0 ? "partial" : "wrong",
  };
}

/** 单选 / 多选：选中的选项文字和答案一致才算对。 */
export function gradeChoice(question: QuizQuestion, picked: number[]): GradedOutcome {
  const options = question.options ?? [];
  const chosen = picked.map((index) => options[index]).filter((one): one is string => one != null);
  if (question.type === "multi") {
    const expected = Array.isArray(question.answer) ? question.answer : [String(question.answer)];
    return sameSet(chosen, expected) ? "correct" : "wrong";
  }
  return chosen.length === 1 && chosen[0] === question.answer ? "correct" : "wrong";
}

/**
 * 编程题：测试全过算对，过了几条算对一部分。语法错、没定义的名字这类代码自己没跑起来的
 * （一条测试都没轮到）不算交卷，返回 null。
 */
export function gradeCode(total: number, checks: CodeCheckResult[], status: CodeStatus): GradedOutcome | null {
  if (checks.length === 0 && (status === "error" || status === "full")) return null;
  const passed = checks.filter((one) => one.ok).length;
  return passed === total ? "correct" : passed > 0 ? "partial" : "wrong";
}

/** 判断题。 */
export function gradeJudge(question: QuizQuestion, value: boolean): GradedOutcome {
  return value === question.answer ? "correct" : "wrong";
}
