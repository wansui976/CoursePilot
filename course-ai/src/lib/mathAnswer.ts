/**
 * 填空题的数学答案：判断一空值不值得用公式输入 / 问计算引擎，以及把公式输入框（MathLive）
 * 写出来的 ASCII 写法收拾得像人写的（`(1)/(2)` → `1/2`），后端 `math/fill.rs` 两种都认。
 */

/** 像个数或式子（带数字或运算符、没有汉字）：字符串对不上时值得问一下计算引擎。 */
export function looksMathematical(value: string): boolean {
  const text = value.trim();
  return /[0-9０-９+\-*/^×÷√π²³%（）()]/.test(text) && !/[一-鿿]/.test(text) && text.length <= 80;
}

/** 单个数或名字外面多余的括号去掉：`(1)/(2)` → `1/2`、`-(3)/(4)` → `-3/4`；`sqrt(2)` 这类函数的括号、指数的括号留着。 */
export function tidyAsciiMath(ascii: string): string {
  let text = ascii.trim();
  for (;;) {
    const next = text.replace(/(^|[^A-Za-z0-9_)^])\((-?[A-Za-z0-9.]+)\)(?!\()/g, "$1$2");
    if (next === text) return text;
    text = next;
  }
}
