//! 填空题的数学等价判分：字符串对不上时，看两边是不是同一个数 / 同一个式子。
//!
//! 「1/2」和「0.5」、「(x+1)^2」和「x^2+2x+1」、「√2/2」和「1/√2」都算对。只认得出来才算：
//! 有一边不像数学式（带汉字、太长、指数太大）、解析不了、或者计算引擎判断不了，都返回 None，
//! 交回原来的字符串规则——宁可漏判对，也不错判对。小数按精确值比：0.333 不等于 1/3。

use symplex::prelude::Context;

/// 太长的不当成数学式（填空的答案是一个数或一个短式子）。
const MAX_CHARS: usize = 80;
/// 数字最多这么多位、指数最多这么大：防止「2^99999999」这种把计算引擎拖死。
const MAX_DIGITS: usize = 15;
const MAX_EXPONENT_CHARS: usize = 3;

/// 把常见的手写记号换成计算引擎认的写法；不像数学式就返回 None。
pub fn normalize(input: &str) -> Option<String> {
    let mut out = String::new();
    let chars: Vec<char> = input.trim().chars().collect();
    if chars.is_empty() || chars.len() > MAX_CHARS {
        return None;
    }
    let mut index = 0;
    while index < chars.len() {
        let c = chars[index];
        // 全角转半角（１／２、（ｘ＋１））。
        let c = if ('！'..='～').contains(&c) {
            char::from_u32(c as u32 - 0xfee0).unwrap_or(c)
        } else {
            c
        };
        match c {
            '×' | '·' | '∙' | '⋅' => out.push('*'),
            '÷' => out.push('/'),
            '−' | '–' | '—' => out.push('-'),
            '²' => out.push_str("^2"),
            '³' => out.push_str("^3"),
            'π' => {
                out.push_str("pi");
                // πr²：π 后面紧跟的字母或数是乘上去的，不能和 pi 粘成一个名字。
                if chars
                    .get(index + 1)
                    .is_some_and(|next| next.is_ascii_alphanumeric())
                {
                    out.push('*');
                }
            }
            '　' => out.push(' '),
            '√' => {
                // √2、√x、√(x+1)：根号管到后面紧跟的一个数 / 字母串 / 括号。
                out.push_str("sqrt");
                let next = chars.get(index + 1).copied();
                if next == Some('(') || next == Some('（') {
                    index += 1;
                    continue;
                }
                out.push('(');
                index += 1;
                while index < chars.len()
                    && (chars[index].is_ascii_alphanumeric() || chars[index] == '.')
                {
                    out.push(chars[index]);
                    index += 1;
                }
                out.push(')');
                continue;
            }
            '%' => {
                // 50% → (50)/100：只跟在数后面才有意义。
                if !out.ends_with(|c: char| c.is_ascii_digit()) {
                    return None;
                }
                let start = out
                    .rfind(|c: char| !(c.is_ascii_digit() || c == '.'))
                    .map_or(0, |at| at + 1);
                let number = out.split_off(start);
                out.push_str(&format!("({number}/100)"));
            }
            c if c.is_ascii_alphanumeric() || " +-*/^().".contains(c) => out.push(c),
            _ => return None,
        }
        index += 1;
    }
    let out = implicit_products(&rewrite_roots(out.trim())?);
    if !looks_mathematical(&out) {
        return None;
    }
    Some(out)
}

/// 计算引擎认得的函数名：后面隔一个空格跟着的数 / 字母是它的参数（`ln 2` 是 ln(2)）。
const FUNCTIONS: [&str; 15] = [
    "sin", "cos", "tan", "asin", "acos", "atan", "sinh", "cosh", "tanh", "ln", "log", "exp",
    "sqrt", "abs", "sec",
];

/// 公式输入框（MathLive）写出来的 n 次根 `root(n)(x)` 换成 `((x)^(1/(n)))`。括号不配对返回 None。
fn rewrite_roots(text: &str) -> Option<String> {
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = rest.find("root(") {
        let preceded_by_name = rest[..at]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_ascii_alphanumeric());
        out.push_str(&rest[..at]);
        if preceded_by_name {
            out.push_str("root(");
            rest = &rest[at + 5..];
            continue;
        }
        let after = &rest[at + 4..];
        let degree_end = balanced(after)?;
        let radicand = after[degree_end..].trim_start();
        if !radicand.starts_with('(') {
            return None;
        }
        let radicand_end = balanced(radicand)?;
        let degree = &after[1..degree_end - 1];
        out.push_str(&format!(
            "(({})^(1/({degree})))",
            &radicand[1..radicand_end - 1]
        ));
        rest = &radicand[radicand_end..];
    }
    out.push_str(rest);
    Some(out)
}

/// 从开括号起找到配对的闭括号，返回闭括号之后的位置。
fn balanced(text: &str) -> Option<usize> {
    let mut depth = 0usize;
    for (at, c) in text.char_indices() {
        match c {
            '(' => depth += 1,
            ')' => {
                depth = depth.checked_sub(1)?;
                if depth == 0 {
                    return Some(at + 1);
                }
            }
            _ => {}
        }
    }
    None
}

/// 两个量之间只隔空格就是相乘（`pi r^2`、`2 x`）；函数名后隔空格跟一个数 / 字母是它的参数（`ln 2`）。
fn implicit_products(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::new();
    let mut index = 0;
    while index < chars.len() {
        let c = chars[index];
        if c != ' ' {
            out.push(c);
            index += 1;
            continue;
        }
        let mut next = index;
        while next < chars.len() && chars[next] == ' ' {
            next += 1;
        }
        let before = out.chars().next_back();
        let after = chars.get(next).copied();
        let operand_before = before.is_some_and(|c| c.is_ascii_alphanumeric() || c == ')');
        let operand_after = after.is_some_and(|c| c.is_ascii_alphanumeric() || c == '(');
        if !(operand_before && operand_after) {
            index = next;
            continue;
        }
        let word: String = out
            .chars()
            .rev()
            .take_while(char::is_ascii_alphabetic)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        let starts_word = out.len() == word.len()
            || !out[..out.len() - word.len()].ends_with(|c: char| c.is_ascii_alphanumeric());
        if starts_word && FUNCTIONS.contains(&word.as_str()) {
            if after == Some('(') {
                index = next;
                continue;
            }
            // 函数名后面的一个数或一个名字当参数。
            let mut end = next;
            while end < chars.len() && (chars[end].is_ascii_alphanumeric() || chars[end] == '.') {
                end += 1;
            }
            out.push('(');
            out.extend(&chars[next..end]);
            out.push(')');
            index = end;
        } else {
            out.push('*');
            index = next;
        }
    }
    out
}

/// 至少有一个数字或运算符，才当数学式比。纯字母（「relu」「eta」）交给字符串规则。
fn looks_mathematical(text: &str) -> bool {
    let has_math = text
        .chars()
        .any(|c| c.is_ascii_digit() || "+-*/^()".contains(c));
    if !has_math {
        return false;
    }
    // 数字太长、指数太大：不算。
    let mut digits = 0;
    for c in text.chars() {
        if c.is_ascii_digit() {
            digits += 1;
            if digits > MAX_DIGITS {
                return false;
            }
        } else if c != '.' {
            digits = 0;
        }
    }
    for (at, _) in text.match_indices('^') {
        let exponent: String = text[at + 1..]
            .trim_start_matches(['(', '-', ' '])
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if exponent.len() > MAX_EXPONENT_CHARS {
            return false;
        }
    }
    true
}

/// 学生写的和标准答案是不是同一个数 / 式子。Some(true) 才算对；None 表示判断不了。
pub fn equivalent(given: &str, expected: &str) -> Option<bool> {
    let given = normalize(given)?;
    let expected = normalize(expected)?;
    let context = Context::new();
    let left = context.parse(&given).ok()?;
    let right = context.parse(&expected).ok()?;
    left.equals(&right)
}

/// 一道填空题逐空判：每一空只要和任一等价答案数学上相等就算对。
pub fn grade_blanks(given: &[String], expected: &[Vec<String>]) -> Vec<bool> {
    given
        .iter()
        .enumerate()
        .map(|(index, answer)| {
            expected.get(index).is_some_and(|alternatives| {
                alternatives
                    .iter()
                    .any(|alternative| equivalent(answer, alternative) == Some(true))
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handwritten_notation_is_normalized() {
        assert_eq!(normalize("１／２").as_deref(), Some("1/2"));
        assert_eq!(normalize("2×3÷4").as_deref(), Some("2*3/4"));
        assert_eq!(normalize("x²−1").as_deref(), Some("x^2-1"));
        assert_eq!(normalize("√2/2").as_deref(), Some("sqrt(2)/2"));
        assert_eq!(normalize("√(x+1)").as_deref(), Some("sqrt(x+1)"));
        assert_eq!(normalize("2π").as_deref(), Some("2pi"));
        assert_eq!(normalize("12.5%").as_deref(), Some("(12.5/100)"));
        assert_eq!(normalize("学习率"), None, "汉字不当数学式");
        assert_eq!(normalize("relu"), None, "纯字母交给字符串规则");
        assert_eq!(normalize("%5"), None);
        assert_eq!(normalize("2^99999999"), None, "指数太大");
        assert_eq!(normalize(&"9".repeat(20)), None, "数字太长");
        assert_eq!(normalize(&"1+".repeat(50)), None, "太长");
    }

    #[test]
    fn equal_values_and_expressions_count_as_correct() {
        for (given, expected) in [
            ("0.5", "1/2"),
            ("50%", "1/2"),
            ("2/4", "0.5"),
            ("1+2x", "2x+1"),
            ("x^2+2x+1", "(x+1)^2"),
            ("1/√2", "√2/2"),
            ("π/2", "0.5π"),
            ("3.0", "3"),
            ("1e3", "1000"),
        ] {
            assert_eq!(
                equivalent(given, expected),
                Some(true),
                "{given} = {expected}"
            );
        }
    }

    #[test]
    fn different_or_undecidable_answers_are_not_marked_correct() {
        assert_eq!(equivalent("0.333", "1/3"), Some(false), "小数按精确值比");
        assert_ne!(equivalent("3.14", "π"), Some(true), "近似值不算对");
        assert_ne!(equivalent("2x", "x^2"), Some(true));
        assert_eq!(equivalent("学习率", "η"), None);
        assert_eq!(
            equivalent("x", "y"),
            None,
            "不同的字母判断不了，交给字符串规则"
        );
        assert_eq!(equivalent("1/", "1"), None, "解析不了");
    }

    #[test]
    fn what_the_formula_field_writes_is_understood() {
        // 公式输入框（MathLive）的 ASCII 写法：分子分母都带括号、n 次根写成 root(n)(x)、空格表示相乘。
        for (given, expected) in [
            ("(1)/(2)", "0.5"),
            ("(sqrt(2))/(2)", "1/√2"),
            ("-(3)/(4)", "-0.75"),
            ("pi r^2", "πr²"),
            ("root(3)(8)", "2"),
            ("root(2)(x+1)", "sqrt(x+1)"),
            ("e^(-x)", "1/e^x"),
            ("2 * 3", "6"),
            ("ln 2", "ln(2)"),
            ("sin (x)", "sin(x)"),
        ] {
            assert_eq!(
                equivalent(given, expected),
                Some(true),
                "{given} 和 {expected}"
            );
        }
        assert_eq!(normalize("2 x").as_deref(), Some("2*x"));
        assert_eq!(normalize("root(3)(8").as_deref(), None, "括号不配对");
        assert_eq!(normalize("sqrt(2) / 2").as_deref(), Some("sqrt(2)/2"));
    }

    #[test]
    fn blanks_are_graded_one_by_one() {
        let expected = vec![
            vec!["1/2".to_string(), "一半".to_string()],
            vec!["学习率".to_string()],
            vec!["x^2".to_string()],
        ];
        let given = vec!["0.5".to_string(), "步长".to_string(), "x*x".to_string()];
        assert_eq!(grade_blanks(&given, &expected), vec![true, false, true]);
        assert_eq!(grade_blanks(&given[..1], &expected), vec![true]);
    }
}
