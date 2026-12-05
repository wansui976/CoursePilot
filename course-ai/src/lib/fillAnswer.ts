/**
 * 填空题的判法：练习面板当场判，模拟考交卷后由后端判（`pipeline/mock_exam/grading.rs`）。
 * 两边必须一模一样——同一个答案在练习里算对、在模拟考里算错是说不过去的。
 * 规则改了两边测试都会读 `fillAnswer.cases.json`。
 */

/** 比对前把写法归一：大小写、全角半角、空白和常见标点都不算。 */
export function canonicalFillAnswer(value: string): string {
  return value
    .toLowerCase()
    .replace(/[！-～]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ")
    .replace(/[\s,.;:!?，。；：！？、'"’“”‘’()（）\x5B\x5D{}<>《》*=]+/g, "");
}

/** 填空题答案「F=ma / F = ma | kg」拆成每空的等价答案组。 */
export function fillGroups(answer: unknown): string[][] {
  if (typeof answer !== "string") return [];
  // 等价答案按两边带空白的「 / 」切（和后端 split_fill_alternatives 一致）：答案本身可以是 1/2、km/h。
  return answer.split("|").map((group) =>
    group
      .split(/\s\/\s/)
      .map((one) => one.trim())
      .filter(Boolean),
  );
}

/** 逐空判对错：写了字、归一后等于这一空的某个等价答案才算对。 */
export function judgeBlanks(answer: unknown, blanks: readonly string[]): boolean[] {
  return fillGroups(answer).map((alternatives, index) => {
    const written = canonicalFillAnswer(blanks[index] ?? "");
    return Boolean(written) && alternatives.map(canonicalFillAnswer).includes(written);
  });
}
