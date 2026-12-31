//! 错题变式：给一道错题出一道同类题——同一个道理，换了数字、情境或问法。
//!
//! 同一道题看到第三遍，记住的往往是「这题选 C」。所以错题连对三次之后，再做对一道变式才算赢回来
//! （规则和存取在 `commands/mistake_variants.rs`）。这里只管出题和校验：
//!
//! - 过练习出题同一套 `validate_question`；本机能判分的题（单选、多选、判断、填空）还出本机能判的，
//!   改错、简答出要写出来的，交给模型判（`quiz::grade_answer`）；
//! - 不能和原题太像，答案不能和原题一样（判断题除外）；
//! - 答案是数的题要带一个算式（`check`），用计算引擎算出来和答案比：模型换了数字却没重算答案，
//!   是这类题最常见的错。算式里还用着原题的旧数也算没过；
//! - 改错、简答的参考答案是一段话，没法重算，所以不出要算数的：参考答案里冒出讲稿和题目都没有的数就不要。
//!
//! 过不了就把原因告诉模型重出一次，再不行就不出：不因为出题失败为难用户。

use crate::error::AppResult;
use crate::llm::{prompts::FORMULA_RULE, ChatMessage, ChatRequest, Provider};
use crate::math::fill;
use crate::pipeline::ai::{
    parse_lenient_json, validate_question, without_option_labels, QuizAnswer, QuizKind,
    QuizQuestion,
};
use serde_json::Value;
use std::collections::BTreeSet;

/// 变式相对原题换了什么。
pub const CHANGES: [&str; 4] = ["number", "context", "reverse", "wording"];

/// 题干的字符二元组 Dice 超过它就算照搬（换了数字的除外）。
const MAX_SIMILARITY: f64 = 0.8;
const ATTEMPTS: usize = 2;
/// 公式里常见的常数：算式里有它们不算「还用着原题的数」。
const FORMULA_CONSTANTS: [&str; 7] = ["0.5", "1", "2", "3", "4", "10", "100"];

/// 出一道变式要用的材料。
pub struct VariantInput {
    pub original: QuizQuestion,
    /// 用户上次答错时写的 / 选的。
    pub wrong_answer: Option<String>,
    /// 出处前后的讲稿。
    pub excerpt: String,
    /// 这道题对上的知识点。
    pub concept: Option<String>,
}

#[derive(Debug)]
pub struct Variant {
    pub question: QuizQuestion,
    pub changed: String,
}

/// 要写出来、交给模型判分的题型；其余的本机就能判。
fn is_written(kind: QuizKind) -> bool {
    matches!(kind, QuizKind::Correct | QuizKind::Short)
}

/// 写代码的题不出变式：换出来的题要重新在本机验，也没有「换数字」这种小改。
pub(crate) fn has_variants(kind: QuizKind) -> bool {
    kind != QuizKind::Code
}

/// 出一道变式。两次都没过校验返回 None。
pub async fn generate(
    provider: &Provider,
    model: &str,
    input: &VariantInput,
) -> AppResult<Option<Variant>> {
    let mut rejected: Option<String> = None;
    for _ in 0..ATTEMPTS {
        let request = request(model, input, rejected.as_deref());
        let content = provider.complete(&request).await?.content;
        match accept(&content, input) {
            Ok(variant) => return Ok(Some(variant)),
            Err(reason) => {
                tracing::info!(%reason, "变式题没过校验");
                rejected = Some(reason);
            }
        }
    }
    Ok(None)
}

fn request(model: &str, input: &VariantInput, rejected: Option<&str>) -> ChatRequest {
    let original = &input.original;
    let mut material = format!(
        "原题（{}）：{}\n",
        kind_name(original.kind),
        original.stem.trim()
    );
    for (index, option) in original.options.iter().flatten().enumerate() {
        material.push_str(&format!("{}. {option}\n", (b'A' + index as u8) as char));
    }
    material.push_str(&format!("正确答案：{}\n", answer_line(&original.answer)));
    for point in original.key_points.iter().flatten() {
        material.push_str(&format!("判分要点：{point}\n"));
    }
    if let Some(explanation) = &original.explanation {
        material.push_str(&format!("解析：{explanation}\n"));
    }
    if let Some(skill) = original.skill.as_deref().and_then(skill_name) {
        material.push_str(&format!("考的推理：{skill}\n"));
    }
    if let Some(concept) = &input.concept {
        material.push_str(&format!("对应的知识点：{concept}\n"));
    }
    if let Some(wrong) = &input.wrong_answer {
        material.push_str(&format!("学生做错时答的是：{wrong}\n"));
    }
    if !input.excerpt.trim().is_empty() {
        material.push_str(&format!(
            "\n课程原文（这道题的出处前后）：\n{}\n",
            input.excerpt
        ));
    }
    let retry = rejected
        .map(|reason| format!("\n\n上一次出的题不能用：{reason}。换一道，把这个问题改掉。"))
        .unwrap_or_default();
    let rules = if is_written(original.kind) {
        written_rules(input.wrong_answer.is_some())
    } else {
        local_rules(input.wrong_answer.is_some())
    };
    let task = format!(
        "{material}\n\
         学生做错过这道题，现在已经能答对了。出一道变式题，看他懂的是道理，还是只记住了这道题的答案。\n\n\
         {rules}{retry}"
    );
    ChatRequest {
        model: model.to_string(),
        system: Some("你是出题老师。只输出 JSON，不要解释和代码围栏。".into()),
        cacheable_context: None,
        messages: vec![ChatMessage::user(task)],
        temperature: 0.5,
        tools: Vec::new(),
        label: "quiz_variant",
    }
}

/// 单选、多选、判断、填空的变式：还是本机能判分的题。
fn local_rules(has_wrong_answer: bool) -> String {
    let trap = if has_wrong_answer {
        "有选项的话，放一个对应学生当时那种想错的干扰项，看他改过来没有。"
    } else {
        "有选项的话，干扰项对应常见的想错，不凑数。"
    };
    format!(
        "要求：\n\
         1. 只出一道，考同一个道理。题型只能是 single（单选）、multi（多选）、judge（判断）、fill（填空），\
         优先和原题一样；原题是判断题时可以改成单选。\n\
         2. 换法四选一，写进 changed：number 换了数字重算，context 换一个情境或例子，\
         reverse 反过来问（已知结果问条件），wording 换个角度问。只改几个字不算。\n\
         3. 正确答案不能和原题一样，否则记住答案就能蒙对。\n\
         4. 只考课程原文讲过的道理，不考课上没讲的。题目自己要说得清，不写「原题」「刚才那道题」。\n\
         5. {trap}\n\
         6. 答案是数的（填空填的是数，或单选的选项都是数），必须给 check：把新题里的数代进去、算出答案的算式，\
         只能有数字、+ - * / ^ ( ) 和 sqrt、ln、exp、sin、cos、tan、pi，不写字母、单位和等号；\
         先列式再算，答案要和它正好相等，除不尽就把答案写成分数。几个空就给几个（数组），不是数的空写空字符串。\
         答案不是数时 check 写 null。\n\
         7. {FORMULA_RULE}\n\n\
         输出一个 JSON 对象：{{\"type\":\"single\",\"stem\":\"题干，填空的空写成 ____（最多三个）\",\
         \"options\":[\"只有单选、多选要，4 个\"],\
         \"answer\":\"单选是选项原文，多选是选项原文的数组，判断是 true / false，填空几个空就给几个答案的数组\",\
         \"explanation\":\"一两句，说清道理\",\"option_notes\":[\"和选项一一对应，各一句为什么对 / 错\"],\
         \"changed\":\"number\",\"check\":\"20/4\"}}"
    )
}

/// 改错、简答的变式：答案是写出来的一段话，按判分要点交给模型判。
fn written_rules(has_wrong_answer: bool) -> String {
    let trap = if has_wrong_answer {
        "题目要碰到学生当时想错、漏掉的那一点，看他改过来没有。"
    } else {
        "题目要碰到这个道理最容易想错的那一点。"
    };
    format!(
        "要求：\n\
         1. 只出一道，考同一个道理，题型和原题一样：correct 是改错，题干写一小段看着有道理、\
         其实只错了一处的说法，学生要指出错在哪、改成什么；short 是简答，两三句话能答完的一个问题。\
         题干里不漏答案。\n\
         2. 换法三选一，写进 changed：context 换一个情境或例子，reverse 反过来问（已知结果问原因或条件），\
         wording 换个角度问。只改几个字不算。不出要算数的题。\n\
         3. 参考答案不能照抄原题的，否则背下原题的答案就能过关。\n\
         4. 只考课程原文讲过的道理，不考课上没讲的。题目自己要说得清，不写「原题」「刚才那道题」。\n\
         5. {trap}\n\
         6. answer 写参考答案（改错写改正后的完整说法）；key_points 写 1～3 条判分要点，每条只说一件事\
         （改错写错在哪、应改成什么）。\n\
         7. {FORMULA_RULE}\n\n\
         输出一个 JSON 对象：{{\"type\":\"short\",\"stem\":\"题干\",\"answer\":\"参考答案\",\
         \"key_points\":[\"判分要点\"],\"explanation\":\"一两句，说清道理\",\"changed\":\"context\"}}"
    )
}

fn kind_name(kind: QuizKind) -> &'static str {
    match kind {
        QuizKind::Single => "单选",
        QuizKind::Multi => "多选",
        QuizKind::Judge => "判断",
        QuizKind::Fill => "填空",
        QuizKind::Correct => "改错",
        QuizKind::Short => "简答",
        QuizKind::Code => "写代码",
    }
}

fn skill_name(skill: &str) -> Option<&'static str> {
    Some(match skill {
        "compare" => "比较",
        "counterfactual" => "反事实",
        "diagnose" => "诊断",
        "predict" => "预测",
        "gap" => "找缺口",
        _ => return None,
    })
}

fn answer_line(answer: &QuizAnswer) -> String {
    match answer {
        QuizAnswer::Judge(true) => "正确".into(),
        QuizAnswer::Judge(false) => "错误".into(),
        QuizAnswer::One(text) => text.clone(),
        QuizAnswer::Many(items) => items.join("；"),
    }
}

/// 校验模型出的变式；不能用时说明原因（会原样告诉模型）。
fn accept(content: &str, input: &VariantInput) -> Result<Variant, String> {
    let original = &input.original;
    let written = is_written(original.kind);
    let mut raw: Value =
        parse_lenient_json(content).map_err(|_| "输出不是合法的 JSON 对象".to_string())?;
    // 有的模型习惯套一层数组。
    if let Value::Array(items) = &mut raw {
        if items.is_empty() {
            return Err("没有出题".into());
        }
        raw = items.swap_remove(0);
    }
    let Some(fields) = raw.as_object_mut() else {
        return Err("输出不是 JSON 对象".into());
    };
    // 考的是同一个道理，出处就是原题的出处，不用模型写。
    match original.ref_ms {
        Some(ms) => fields.insert("ref_ms".into(), ms.into()),
        None => fields.remove("ref_ms"),
    };
    let changed = fields
        .get("changed")
        .and_then(Value::as_str)
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| CHANGES.contains(&value.as_str()))
        .ok_or("changed 只能是 number / context / reverse / wording 之一")?;
    let question = validate_question(&raw, None)
        .ok_or("题目的结构不对（题型、选项、答案对不上，或填空的空数和答案组数不一致）")?;
    if is_written(question.kind) != written {
        return Err(if written {
            "题型只能是 correct / short".into()
        } else {
            "题型只能是 single / multi / judge / fill".into()
        });
    }

    let (old_numbers, new_numbers) = (numbers(&original.stem), numbers(&all_text(&question)));
    let stem_numbers = numbers(&question.stem);
    let same_text = squash(&original.stem) == squash(&question.stem);
    if same_text
        || (stem_numbers == old_numbers
            && crate::pipeline::pptx::similarity(&original.stem, &question.stem) > MAX_SIMILARITY)
    {
        return Err("和原题几乎一样，换一个情境、数字或问法".into());
    }
    // 「B. 5 m/s^2」认不出是数，也比不出和原题的「5 m/s^2」是同一个答案：去掉标号再核对。
    let plain = without_option_labels(&question);
    if question.kind != QuizKind::Judge
        && same_answer(&without_option_labels(original).answer, &plain.answer)
    {
        return Err("答案和原题一样，学生靠记住原题的答案就能蒙对".into());
    }
    if written {
        check_written(&question, &changed, input)?;
    } else {
        check_numbers(&raw, &plain, &old_numbers, &new_numbers)?;
    }
    Ok(Variant { question, changed })
}

/// 改错、简答的参考答案没法重算，只查看得出来的几样。
fn check_written(
    question: &QuizQuestion,
    changed: &str,
    input: &VariantInput,
) -> Result<(), String> {
    if changed == "number" {
        return Err("改错、简答不换数字重算，changed 只能是 context / reverse / wording".into());
    }
    if question.key_points.is_none() {
        return Err("没有写判分要点 key_points".into());
    }
    let (old, new) = (
        answer_line(&input.original.answer),
        answer_line(&question.answer),
    );
    if crate::pipeline::pptx::similarity(&old, &new) > MAX_SIMILARITY {
        return Err("参考答案和原题几乎一样，学生背下原题的答案就能过关".into());
    }
    if question.kind == QuizKind::Correct && squash(&question.stem).contains(&squash(&new)) {
        return Err("题干里的说法已经是参考答案，没有错可改".into());
    }
    // 参考答案里冒出一个哪儿都没有的数，多半是模型自己算的，没法核对。十以内的多是「两个原因」。
    let known = numbers(&format!(
        "{}\n{}\n{old}\n{}\n{}",
        question.stem,
        input.original.stem,
        input.original.explanation.as_deref().unwrap_or_default(),
        input.excerpt
    ));
    if let Some(made_up) = numbers(&new).iter().find(|number| {
        !known.contains(*number)
            && !number
                .parse::<f64>()
                .is_ok_and(|n| n <= 10.0 && n.fract() == 0.0)
    }) {
        return Err(format!(
            "参考答案里的 {made_up} 在课程原文和题目里都没有，别出要算数的题"
        ));
    }
    Ok(())
}

/// 答案是数的题：用 `check` 里的算式重算一遍。
fn check_numbers(
    raw: &Value,
    question: &QuizQuestion,
    old_numbers: &BTreeSet<String>,
    new_numbers: &BTreeSet<String>,
) -> Result<(), String> {
    // 每个要验的答案：它的几种等价写法里是数的那些。
    let expected: Vec<Vec<String>> = match (&question.kind, &question.answer) {
        (QuizKind::Fill, QuizAnswer::One(answer)) => answer
            .split('|')
            .map(|blank| blank.split(" / ").filter_map(numeric_value).collect())
            .collect(),
        (QuizKind::Single, QuizAnswer::One(answer)) => {
            let options = question.options.as_deref().unwrap_or_default();
            // 选项全是数才是计算题；「3 层」「归一化」混着的不是。
            if options.iter().all(|option| numeric_value(option).is_some()) {
                vec![numeric_value(answer).into_iter().collect()]
            } else {
                Vec::new()
            }
        }
        _ => Vec::new(),
    };
    if expected.iter().all(Vec::is_empty) {
        return Ok(());
    }
    let checks: Vec<String> = match raw.get("check") {
        Some(Value::Array(items)) => items.iter().map(text_of).collect(),
        Some(Value::Null) | None => Vec::new(),
        Some(one) => vec![text_of(one)],
    };
    // 只有一个数要验时，check 可以只给一个。
    let numeric_blanks = expected.iter().filter(|values| !values.is_empty()).count();
    for (index, values) in expected.iter().enumerate() {
        if values.is_empty() {
            continue;
        }
        let check = if numeric_blanks == 1 && checks.len() == 1 {
            checks.first()
        } else {
            checks.get(index)
        }
        .map(|check| check.trim())
        .filter(|check| !check.is_empty())
        .ok_or("答案是数，但没有在 check 里给出算出它的算式")?;
        let expression = pure_number(check)
            .filter(|normalized| has_operation(normalized))
            .ok_or_else(|| {
                format!("check「{check}」不是只含数字和运算的算式（不能有字母、单位、等号）")
            })?;
        if let Some(stale) = numbers(check).iter().find(|n| {
            old_numbers.contains(*n)
                && !new_numbers.contains(*n)
                && !FORMULA_CONSTANTS.contains(&n.as_str())
        }) {
            return Err(format!("check 里的 {stale} 是原题的数，新题里没有"));
        }
        if !values
            .iter()
            .any(|value| fill::equivalent(&expression, value) == Some(true))
        {
            return Err(format!(
                "check「{check}」算出来和答案「{}」不相等（除不尽时答案写成分数）",
                values[0]
            ));
        }
    }
    Ok(())
}

fn text_of(value: &Value) -> String {
    value
        .as_str()
        .map_or_else(|| value.to_string(), str::to_string)
}

fn all_text(question: &QuizQuestion) -> String {
    let mut text = question.stem.clone();
    for option in question.options.iter().flatten() {
        text.push('\n');
        text.push_str(option);
    }
    text
}

fn squash(text: &str) -> String {
    text.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn same_answer(a: &QuizAnswer, b: &QuizAnswer) -> bool {
    let tidy = |text: &str| {
        text.trim()
            .trim_end_matches(['。', '.', '；', ';'])
            .to_lowercase()
    };
    let list = |answer: &QuizAnswer| -> Vec<String> {
        match answer {
            QuizAnswer::Judge(value) => vec![value.to_string()],
            // 填空：每个空只看第一种写法。
            QuizAnswer::One(text) => text
                .split('|')
                .map(|blank| blank.split(" / ").next().unwrap_or_default().trim().into())
                .collect(),
            QuizAnswer::Many(items) => {
                let mut items = items.clone();
                items.sort();
                items
            }
        }
    };
    let (a, b) = (list(a), list(b));
    a.len() == b.len()
        && a.iter().zip(&b).all(|(x, y)| {
            tidy(x) == tidy(y)
                || matches!(
                    (numeric_value(x), numeric_value(y)),
                    (Some(nx), Some(ny)) if unit_of(x) == unit_of(y)
                        && fill::equivalent(&nx, &ny) == Some(true)
                )
        })
}

/// 文字里出现过的数，写法归一（`2.0` 和 `2` 是一个数）。
fn numbers(text: &str) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let mut current = String::new();
    for c in text.chars().chain(std::iter::once(' ')) {
        let c = match c {
            '０'..='９' => char::from_u32(c as u32 - 0xfee0).unwrap_or(c),
            other => other,
        };
        if c.is_ascii_digit() || (c == '.' && !current.is_empty()) {
            current.push(c);
        } else if !current.is_empty() {
            let digits = current.trim_end_matches('.');
            let value = digits
                .parse::<f64>()
                .map_or_else(|_| digits.to_string(), |n| n.to_string());
            out.insert(value);
            current.clear();
        }
    }
    out
}

/// 常见的 LaTeX 写法换成普通算式：`$\frac{1}{2}$` → `((1)/(2))`。认不全就返回 None。
fn plain_math(text: &str) -> Option<String> {
    let mut out = text
        .trim()
        .trim_matches('$')
        .trim_start_matches("\\(")
        .trim_end_matches("\\)")
        .trim()
        .to_string();
    for (from, to) in [
        ("\\dfrac", "\\frac"),
        ("\\tfrac", "\\frac"),
        ("\\left", ""),
        ("\\right", ""),
        ("\\times", "*"),
        ("\\cdot", "*"),
        ("\\div", "/"),
        ("\\pi", "π"),
        ("\\%", "%"),
        ("\\,", " "),
        ("\\ ", " "),
        ("\\sqrt", "sqrt"),
        ("\\ln", "ln"),
        ("\\exp", "exp"),
    ] {
        out = out.replace(from, to);
    }
    while let Some(at) = out.find("\\frac") {
        let rest = &out[at + 5..];
        let top = braced(rest)?;
        let bottom = braced(&rest[top..])?;
        let replaced = format!(
            "(({})/({}))",
            &rest[1..top - 1],
            &rest[top + 1..top + bottom - 1]
        );
        out = format!("{}{replaced}{}", &out[..at], &rest[top + bottom..]);
    }
    let out = out.replace('{', "(").replace('}', ")");
    (!out.contains('\\')).then_some(out)
}

/// 开头的 `{…}` 有多长（含括号）。
fn braced(text: &str) -> Option<usize> {
    let mut depth = 0usize;
    for (at, c) in text.char_indices() {
        match c {
            '{' => depth += 1,
            '}' => {
                depth = depth.checked_sub(1)?;
                if depth == 0 {
                    return Some(at + 1);
                }
            }
            _ if depth == 0 => return None,
            _ => {}
        }
    }
    None
}

/// 只由数、运算和常见函数组成的算式（没有未知数、单位、汉字），返回计算引擎认的写法。
fn pure_number(text: &str) -> Option<String> {
    let normalized = fill::normalize(&plain_math(text)?)?;
    let mut word = String::new();
    for c in normalized.chars().chain(std::iter::once(' ')) {
        if c.is_ascii_alphabetic() {
            word.push(c);
        } else if !word.is_empty() {
            if !matches!(
                word.as_str(),
                "pi" | "e" | "sqrt" | "ln" | "log" | "exp" | "sin" | "cos" | "tan" | "abs"
            ) {
                return None;
            }
            word.clear();
        }
    }
    normalized
        .chars()
        .any(|c| c.is_ascii_digit())
        .then_some(normalized)
}

fn has_operation(normalized: &str) -> bool {
    normalized
        .trim_start_matches(['-', '+', '('])
        .contains(['+', '-', '*', '/', '^', '('])
}

/// 开头是数、后面最多跟个单位：拆成（数, 单位）。「约 12 米」「2x」「2^n」「2 到 3」都不是。
fn split_unit(text: &str) -> Option<(String, String)> {
    let plain = plain_math(text)?;
    if let Some(number) = pure_number(&plain) {
        return Some((number, String::new()));
    }
    let end = plain
        .char_indices()
        .find(|(at, c)| {
            !(c.is_ascii_digit() || ".%/".contains(*c) || (*at == 0 && "+-".contains(*c)))
        })
        .map(|(at, _)| at)?;
    let number = pure_number(plain[..end].trim_end_matches(['/', '.']))?;
    let unit = plain[end..].trim();
    let starts_like_unit = unit
        .chars()
        .next()
        .is_some_and(|c| c.is_alphabetic() || "°℃Ω¥$".contains(c));
    // 单个字母更像未知数（2x、3n），不像单位；单位里的数只会是次方（m/s^2）。
    let variable = matches!(
        unit,
        "x" | "y" | "z" | "n" | "k" | "a" | "b" | "c" | "i" | "j"
    );
    let chars: Vec<char> = unit.chars().collect();
    let stray_digit = chars
        .iter()
        .enumerate()
        .any(|(i, c)| c.is_ascii_digit() && !(i > 0 && matches!(chars[i - 1], '^' | '-')));
    (starts_like_unit && !variable && !stray_digit && !unit.contains(['+', '=', '(']))
        .then(|| (number, unit.to_string()))
}

fn numeric_value(text: &str) -> Option<String> {
    split_unit(text).map(|(number, _)| number)
}

fn unit_of(text: &str) -> String {
    split_unit(text).map(|(_, unit)| unit).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn question(raw: Value) -> QuizQuestion {
        validate_question(&raw, None).unwrap()
    }

    fn material(original: QuizQuestion, excerpt: &str) -> VariantInput {
        VariantInput {
            original,
            wrong_answer: None,
            excerpt: excerpt.into(),
            concept: None,
        }
    }

    fn accepted(content: &str, original: &QuizQuestion) -> Result<Variant, String> {
        accept(content, &material(original.clone(), ""))
    }

    fn force() -> QuizQuestion {
        question(json!({
            "type": "single",
            "stem": "质量 6 kg 的物体受到 12 N 的合力，加速度是多少？",
            "options": ["2 m/s^2", "0.5 m/s^2", "72 m/s^2", "18 m/s^2"],
            "answer": "2 m/s^2",
            "ref_ms": 61000
        }))
    }

    fn concept() -> QuizQuestion {
        question(json!({
            "type": "single",
            "stem": "训练误差一直降、验证误差却开始上升，说明模型出现了什么问题？",
            "options": ["过拟合", "欠拟合", "梯度消失", "学习率太小"],
            "answer": "过拟合"
        }))
    }

    #[test]
    fn numbers_are_recomputed_before_a_variant_is_accepted() {
        let variant = |answer: &str, check: Value| {
            json!({
                "type": "single",
                "stem": "质量 4 kg 的物体受到 20 N 的合力，加速度是多少？",
                "options": ["5 m/s^2", "0.2 m/s^2", "80 m/s^2", "2 m/s^2"],
                "answer": answer, "changed": "number", "check": check
            })
            .to_string()
        };
        let variant_ok = accepted(&variant("5 m/s^2", json!("20/4")), &force()).unwrap();
        assert_eq!(variant_ok.changed, "number");
        assert_eq!(variant_ok.question.ref_ms, Some(61000), "出处跟原题");

        // 换了数字却没重算答案。
        let wrong = accepted(&variant("80 m/s^2", json!("20/4")), &force()).unwrap_err();
        assert!(wrong.contains("不相等"), "{wrong}");
        // 答案照抄原题的。
        assert!(accepted(&variant("2 m/s^2", json!("20/4")), &force()).is_err());
        for (check, why) in [
            (Value::Null, "没有在 check"),
            (json!("5"), "算式"),
            (json!("F/m"), "算式"),
            (json!("__import__('os')"), "算式"),
            (json!("12/6 * 5/2"), "原题的数"),
        ] {
            let reason = accepted(&variant("5 m/s^2", check.clone()), &force()).unwrap_err();
            assert!(reason.contains(why), "{check} → {reason}");
        }
    }

    #[test]
    fn labelled_options_do_not_skip_the_recomputation() {
        // 给模型看的原题选项写成「A. …」，它常照着写，答案也只写字母。
        let variant = |answer: &str| {
            json!({
                "type": "single",
                "stem": "质量 4 kg 的物体受到 20 N 的合力，加速度是多少？",
                "options": ["A. 5 m/s^2", "B. 0.2 m/s^2", "C. 80 m/s^2", "D. 2 m/s^2"],
                "answer": answer, "changed": "number", "check": "20/4"
            })
            .to_string()
        };
        assert!(accepted(&variant("A"), &force()).is_ok());
        for wrong in ["C", "C. 80 m/s^2"] {
            let reason = accepted(&variant(wrong), &force()).unwrap_err();
            assert!(reason.contains("不相等"), "{wrong}：{reason}");
        }
        // 和原题的答案一样，只是多了标号。
        let same = accepted(&variant("D"), &force()).unwrap_err();
        assert!(same.contains("答案和原题一样"), "{same}");
    }

    #[test]
    fn fill_blanks_are_checked_one_by_one() {
        let original = question(json!({
            "type": "fill", "stem": "sigmoid 在 0 处的值是 ____，它的导数最大是 ____。", "answer": "0.5 | 0.25"
        }));
        let raw = |check: Value| {
            json!({
                "type": "fill",
                "stem": "抛两枚均匀的硬币，两枚都是正面的概率是 ____，恰好一枚正面的概率是 ____，这叫 ____ 分布。",
                "answer": "1/4 / 0.25 | $\\frac{1}{2}$ | 二项",
                "changed": "context", "check": check
            })
            .to_string()
        };
        assert!(accepted(&raw(json!(["(1/2)^2", "2*(1/2)^2", ""])), &original).is_ok());
        assert!(accepted(&raw(json!(["(1/2)^2", "(1/2)^2", ""])), &original).is_err());
        assert!(
            accepted(&raw(json!("(1/2)^2")), &original).is_err(),
            "两个数只给了一个算式"
        );
    }

    #[test]
    fn copies_of_the_original_are_rejected() {
        let copy = |stem: &str, answer: &str| {
            json!({
                "type": "single", "stem": stem,
                "options": ["过拟合", "欠拟合", "梯度爆炸", "数据太少"],
                "answer": answer, "changed": "wording"
            })
            .to_string()
        };
        // 只改了一两个字。
        assert!(accepted(
            &copy(
                "训练误差一直降、验证误差却开始上升，说明模型出了什么问题？",
                "欠拟合"
            ),
            &concept()
        )
        .unwrap_err()
        .contains("几乎一样"));
        // 情境换了，答案还是那个词。
        assert!(accepted(
            &copy(
                "小明把模拟卷背得滚瓜烂熟，一到真题就不会，这像模型的哪种毛病？",
                "过拟合"
            ),
            &concept()
        )
        .unwrap_err()
        .contains("答案和原题一样"));
        assert!(accepted(
            &copy(
                "模型在训练集和验证集上误差都很高，最可能是哪种毛病？",
                "欠拟合"
            ),
            &concept()
        )
        .is_ok());
    }

    #[test]
    fn malformed_or_ungradable_variants_are_rejected() {
        let judge = json!({
            "type": "judge", "stem": "只要训练轮数足够多，验证误差就会一直下降。",
            "answer": false, "changed": "reverse"
        });
        assert!(accepted(&judge.to_string(), &concept()).is_ok());
        assert!(
            accepted(&json!([judge]).to_string(), &concept()).is_ok(),
            "套了一层数组也认"
        );
        let mut bad = judge.clone();
        bad["changed"] = json!("whatever");
        assert!(accepted(&bad.to_string(), &concept()).is_err());
        let mut short = judge.clone();
        short["type"] = json!("short");
        short["answer"] = json!("会过拟合");
        assert!(accepted(&short.to_string(), &concept()).is_err());
        assert!(accepted("抱歉，我不能", &concept()).is_err());
        assert!(accepted("[]", &concept()).is_err());
    }

    #[test]
    fn written_questions_get_written_variants() {
        let original = question(json!({
            "type": "correct",
            "stem": "只要训练轮数足够多，模型在新数据上的表现就会越来越好。",
            "answer": "训练轮数太多会过拟合，新数据上的表现反而变差。",
            "key_points": ["错在认为越练越好", "应改成会过拟合"]
        }));
        let input = material(
            original,
            "[03:10] 练到第 40 轮之后，验证误差开始上升，这就是过拟合",
        );
        let raw = |change: &dyn Fn(&mut Value)| {
            let mut raw = json!({
                "type": "correct",
                "stem": "小林把同一套模拟卷做了很多遍，次次满分，所以换一套新卷也一定能考好。",
                "answer": "反复做同一套卷只是记住了答案，换一套新卷未必考得好，这和过拟合是一回事。",
                "key_points": ["错在把记住答案当成学会", "新卷未必考得好"],
                "changed": "context"
            });
            change(&mut raw);
            accept(&raw.to_string(), &input)
        };
        assert_eq!(raw(&|_| ()).unwrap().question.kind, QuizKind::Correct);
        // 讲稿里有的数可以用，自己算出来的不行。
        assert!(raw(&|q| q["answer"] = json!("练到第 40 轮以后就开始过拟合了。")).is_ok());
        for (change, why) in [
            (
                (&|q: &mut Value| q["answer"] = json!("准确率会从 95 掉到 61.5，因为过拟合。"))
                    as &dyn Fn(&mut Value),
                "61.5",
            ),
            (&|q| q["changed"] = json!("number"), "不换数字"),
            (&|q| q["key_points"] = json!([]), "key_points"),
            (
                &|q| q["answer"] = json!("训练轮数太多会过拟合，在新数据上的表现反而变差。"),
                "几乎一样",
            ),
            (
                &|q| q["answer"] = json!("换一套新卷也一定能考好"),
                "没有错可改",
            ),
            (
                &|q| {
                    q["type"] = json!("judge");
                    q["answer"] = json!(false);
                },
                "correct / short",
            ),
        ] {
            let reason = raw(change).unwrap_err();
            assert!(reason.contains(why), "{why}：{reason}");
        }
    }

    #[test]
    fn only_numbers_with_units_count_as_numeric_answers() {
        for (text, value) in [
            ("5 m/s^2", "5"),
            ("3 层", "3"),
            ("12kg", "12"),
            ("-1.5", "-1.5"),
            ("50%", "(50/100)"),
            ("$\\frac{1}{2}$", "((1)/(2))"),
            ("2π", "2pi"),
        ] {
            assert_eq!(numeric_value(text).as_deref(), Some(value), "{text}");
        }
        for text in [
            "约 12 米",
            "2x",
            "2^n",
            "2 到 3",
            "O(n^2)",
            "过拟合",
            "x+1",
            "3D 卷积和 2D 卷积",
        ] {
            assert_eq!(numeric_value(text), None, "{text}");
        }
    }
}
