//! 手动导入习题和复习卡：用户从别处（试卷、讲义、Anki）粘贴过来的文字。
//!
//! 习题认两种写法：
//! - 常见的试卷写法，一题一块（题号开头；没有题号时答案后面空一行再写下一题）：
//!   ```text
//!   1. 牛顿第二定律的表达式是？
//!   A. F=ma   B. F=mv
//!   答案：A
//!   解析：力等于质量乘加速度。
//!   ```
//!   字段有「答案」「解析」「要点」（简答 / 改错的判分要点，用「；」分开）「题型」「时间」（mm:ss，
//!   出处）。题型不写时按样子猜：有选项看答案几个字母定单选 / 多选；答案是对 / 错的是判断；
//!   题干里有 `____`（两道以上下划线）的是填空（几个空就用「；」或「|」隔几组答案）；其余是简答。
//!   「一、单选题」这样的大题标题会让下面的题默认是这个题型，题号也从头数。
//! - JSON 数组：和题库里存的同一个形状（`type`、`stem`、`options`、`answer`…）。
//!
//! 每题最后都过一遍出题时的同一套校验（[`crate::pipeline::ai::validate_question`]）：
//! 导入的题和 AI 出的题一样能作答、判分、加进复习。过不了的题不导，告诉用户是第几行那题、为什么。
//!
//! 复习卡认 `问题::答案`（Obsidian Spaced Repetition 写法，和「从 Obsidian 导入」同一套）、
//! 问题和答案之间单独一行 `?`、「问：… / 答：…」，以及 Anki 导出的纯文本（制表符分隔，
//! 第一列正面、第二列背面，`#` 开头的头部行跳过，HTML 去掉）。

use std::collections::HashMap;

use serde::Serialize;
use serde_json::{json, Value};

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::pipeline::ai::{validate_question, QuizQuestion};

/// 一次最多导这么多字节（约 25 万汉字）。
pub const MAX_TEXT_BYTES: usize = 768 * 1024;
/// 一次最多导这么多题 / 张卡。
pub const MAX_QUESTIONS: usize = 300;
pub const MAX_CARDS: usize = 2000;
/// 一张卡的一面、一道题的题干最多这么多字。
const MAX_FIELD_CHARS: usize = 4000;
/// 导入的这套题在题库里的「风格」：前端据此把套名写成「自己导入的」。
pub const IMPORTED_STYLE: &str = "imported";
/// 导入的复习卡的卡种。
pub const IMPORTED_CARD_KIND: &str = "imported";

/// 没导进去的一题：从第几行开始（从 1 数；JSON 导入时为 0，题号写在 message 里），为什么。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ImportProblem {
    pub line: usize,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct QuizImportPreview {
    pub questions: Vec<QuizQuestion>,
    pub problems: Vec<ImportProblem>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CardDraft {
    pub front: String,
    pub back: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CardImportPreview {
    pub cards: Vec<CardDraft>,
    pub problems: Vec<ImportProblem>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportResult {
    pub added: usize,
    /// 复习卡：这一讲里已经有同一题面的（重复导入），跳过。
    pub skipped: usize,
    pub problems: Vec<ImportProblem>,
}

fn check_size(text: &str) -> AppResult<()> {
    if text.len() > MAX_TEXT_BYTES {
        return Err(AppError::Other(format!(
            "一次最多导入 {} KB 的文字，请分几次导",
            MAX_TEXT_BYTES / 1024
        )));
    }
    Ok(())
}

fn problem(line: usize, message: impl Into<String>) -> ImportProblem {
    ImportProblem {
        line,
        message: message.into(),
    }
}

fn too_long(text: &str) -> bool {
    text.chars().count() > MAX_FIELD_CHARS
}

// ───────────────────────────── 习题 ─────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq)]
enum Field {
    Answer,
    Explanation,
    KeyPoints,
    Kind,
    Time,
}

/// 「答案：」「【解析】」「Answer:」这类字段行：返回字段和后面的内容。
fn field_of(line: &str) -> Option<(Field, String)> {
    const NAMES: &[(&str, Field)] = &[
        ("正确答案", Field::Answer),
        ("参考答案", Field::Answer),
        ("标准答案", Field::Answer),
        ("答案解析", Field::Explanation),
        ("答案", Field::Answer),
        ("answer", Field::Answer),
        ("解析", Field::Explanation),
        ("解释", Field::Explanation),
        ("explanation", Field::Explanation),
        ("评分要点", Field::KeyPoints),
        ("得分点", Field::KeyPoints),
        ("要点", Field::KeyPoints),
        ("题型", Field::Kind),
        ("type", Field::Kind),
        ("时间", Field::Time),
        ("出处", Field::Time),
    ];
    let line = line.trim();
    for (name, field) in NAMES {
        let Some(head) = line.get(..name.len()) else {
            continue;
        };
        if !head.eq_ignore_ascii_case(name) {
            continue;
        }
        let rest = &line[name.len()..];
        // 「答案：A」「答案: A」「【答案】A」：名字前可以有【，后面要有冒号或】。
        let value = rest
            .trim_start()
            .strip_prefix(['：', ':'])
            .map(str::to_string);
        if let Some(value) = value {
            return Some((*field, value.trim().to_string()));
        }
    }
    // 【答案】A
    if let Some(inner) = line.strip_prefix('【') {
        let (name, value) = inner.split_once('】')?;
        let (field, _) = field_of(&format!("{name}："))?;
        return Some((field, value.trim().to_string()));
    }
    None
}

/// 「1.」「1、」「(1)」「（1）」「第1题」「1）」开头：返回题号和后面的字。
/// 「1.5 是多少」这种小数不算题号。
fn strip_number(line: &str) -> Option<(u32, &str)> {
    let line = line.trim_start();
    let (inner, wrapped) = if let Some(rest) = line.strip_prefix(['(', '（']) {
        (rest, true)
    } else {
        (line.strip_prefix('第').unwrap_or(line), false)
    };
    let digits: String = inner.chars().take_while(char::is_ascii_digit).collect();
    if digits.is_empty() || digits.len() > 3 {
        return None;
    }
    let number: u32 = digits.parse().ok()?;
    let mut rest = &inner[digits.len()..];
    if wrapped {
        rest = rest.strip_prefix([')', '）'])?;
    } else {
        let had_ti = rest.starts_with('题');
        rest = rest.strip_prefix('题').unwrap_or(rest);
        let separated = rest.strip_prefix(['.', '．', '、', ')', '）', '：', ':']);
        rest = match separated {
            Some(after) => {
                if after.starts_with(|c: char| c.is_ascii_digit()) {
                    return None;
                }
                after
            }
            None if had_ti => rest,
            None => return None,
        };
    }
    Some((number, rest.trim()))
}

/// 「一、单选题」「二．判断题（每题 2 分）」这类大题标题：返回它说的题型（可能没有）。
fn section_header(line: &str) -> Option<Option<&'static str>> {
    let line = line.trim();
    let first = line.chars().next()?;
    if !"一二三四五六七八九十".contains(first) {
        return None;
    }
    let after: String = line
        .chars()
        .skip_while(|c| "一二三四五六七八九十".contains(*c))
        .collect();
    if !after.starts_with(['、', '.', '．']) || !line.contains('题') {
        return None;
    }
    Some(kind_from_label(line))
}

fn kind_from_label(label: &str) -> Option<&'static str> {
    let label = label.to_lowercase();
    let table: &[(&[&str], &str)] = &[
        (&["多选", "多项选择", "multi"], "multi"),
        (&["单选", "单项选择", "single"], "single"),
        (&["选择"], "choice"),
        (&["判断", "是非", "judge"], "judge"),
        (&["填空", "fill"], "fill"),
        (&["改错", "找错", "correct"], "correct"),
        (&["简答", "问答", "论述", "解答", "short"], "short"),
    ];
    table
        .iter()
        .find(|(names, _)| names.iter().any(|name| label.contains(name)))
        .map(|(_, kind)| *kind)
}

fn is_option_separator(c: char) -> bool {
    matches!(c, '.' | '．' | '、' | ')' | '）' | ':' | '：')
}

/// 第 `index` 个选项的字母（A、B…）开头：返回后面的字。
fn strip_option(line: &str, index: usize) -> Option<&str> {
    if index >= 8 {
        return None;
    }
    let letter = (b'A' + index as u8) as char;
    let line = line.trim_start();
    let line = line.strip_prefix(['(', '（']).unwrap_or(line);
    let mut chars = line.chars();
    let first = chars.next()?;
    if first.to_ascii_uppercase() != letter {
        return None;
    }
    let rest = chars.as_str();
    let rest = rest.strip_prefix(is_option_separator)?;
    Some(rest.trim_start())
}

/// 一行里写了几个选项（「A. x   B. y   C. z」）：按下一个该出现的字母切开。
fn split_inline_options(text: &str, start_index: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    let mut index = start_index;
    loop {
        let next = (b'A' + (index + 1) as u8) as char;
        let cut = rest.char_indices().find_map(|(at, c)| {
            if !c.is_whitespace() {
                return None;
            }
            let after = rest[at..].trim_start();
            let mut chars = after.chars();
            let letter = chars.next()?;
            let sep = chars.next()?;
            (letter.to_ascii_uppercase() == next && is_option_separator(sep))
                .then(|| rest.len() - after.len())
        });
        match cut {
            Some(at) if index + 1 < 8 => {
                out.push(rest[..at].trim().to_string());
                rest = &rest[at..];
                rest = strip_option(rest, index + 1).unwrap_or(rest);
                index += 1;
            }
            _ => {
                out.push(rest.trim().to_string());
                return out;
            }
        }
    }
}

#[derive(Debug, Default)]
struct Block {
    line: usize,
    section_kind: Option<&'static str>,
    stem: Vec<String>,
    options: Vec<String>,
    answer: Option<Vec<String>>,
    explanation: Vec<String>,
    key_points: Vec<String>,
    kind: Option<String>,
    time: Option<String>,
    last: Option<Field>,
}

fn split_blocks(text: &str) -> (Vec<Block>, Vec<ImportProblem>) {
    let mut blocks = Vec::new();
    let mut problems = Vec::new();
    let mut current: Option<Block> = None;
    let mut last_number = 0u32;
    let mut section_kind: Option<&'static str> = None;
    let mut previous_blank = false;
    for (index, raw) in text.lines().enumerate() {
        let line_no = index + 1;
        let line = raw.trim().trim_start_matches('\u{feff}').trim();
        if line.is_empty() {
            previous_blank = true;
            continue;
        }
        let blank_before = std::mem::take(&mut previous_blank);
        if let Some(kind) = section_header(line) {
            blocks.extend(current.take());
            section_kind = kind;
            last_number = 0;
            continue;
        }
        if let Some((field, value)) = field_of(line) {
            let Some(block) = current.as_mut() else {
                problems.push(problem(line_no, "这一行前面没有题干"));
                continue;
            };
            match field {
                Field::Answer => block.answer = Some(vec![value]),
                Field::Explanation => block.explanation.push(value),
                Field::KeyPoints => block.key_points.push(value),
                Field::Kind => block.kind = Some(value),
                Field::Time => block.time = Some(value),
            }
            block.last = Some(field);
            continue;
        }
        if let Some(block) = current.as_mut() {
            if !block.stem.is_empty() && block.answer.is_none() {
                if let Some(rest) = strip_option(line, block.options.len()) {
                    let start = block.options.len();
                    block.options.extend(split_inline_options(rest, start));
                    block.last = None;
                    continue;
                }
            }
        }
        let numbered = strip_number(line);
        let starts_new = match current.as_ref() {
            None => true,
            Some(block) => {
                // 题号接得上就是下一题；答完以后空一行也是。解析里常有「1. 2.」的小列表，
                // 题号接不上的不算新题。
                numbered.is_some_and(|(n, _)| n == last_number + 1)
                    || (block.answer.is_some()
                        && (blank_before
                            || (numbered.is_some() && block.last != Some(Field::Explanation))))
            }
        };
        if starts_new {
            blocks.extend(current.take());
            let stem = match numbered {
                Some((n, rest)) => {
                    last_number = n;
                    rest
                }
                None => line,
            };
            current = Some(Block {
                line: line_no,
                section_kind,
                stem: if stem.is_empty() {
                    Vec::new()
                } else {
                    vec![stem.to_string()]
                },
                ..Block::default()
            });
            continue;
        }
        // 接着上一行写的：题干、选项、答案、解析都可能折行。
        let block = current.as_mut().expect("starts_new covers None");
        match block.last {
            Some(Field::Answer) => {
                if let Some(answer) = block.answer.as_mut() {
                    answer.push(line.to_string());
                }
            }
            Some(Field::Explanation) => block.explanation.push(line.to_string()),
            Some(Field::KeyPoints) => block.key_points.push(line.to_string()),
            Some(Field::Kind | Field::Time) | None => {
                if let Some(option) = block.options.last_mut().filter(|_| block.answer.is_none()) {
                    option.push(' ');
                    option.push_str(line);
                } else {
                    block.stem.push(line.to_string());
                }
            }
        }
    }
    blocks.extend(current);
    (blocks, problems)
}

fn judge_value(text: &str) -> Option<bool> {
    let text = text
        .trim()
        .trim_matches(|c: char| c.is_whitespace() || "。.！!（）()".contains(c))
        .to_lowercase();
    match text.as_str() {
        "对" | "正确" | "是" | "√" | "✓" | "✔" | "t" | "true" | "yes" | "y" => Some(true),
        "错" | "错误" | "否" | "×" | "✗" | "✘" | "x" | "f" | "false" | "no" | "n" => {
            Some(false)
        }
        _ => None,
    }
}

/// 答案写的是选项字母（「A」「AC」「A,C」「A、C」）：返回下标。
fn option_letters(answer: &str, count: usize) -> Option<Vec<usize>> {
    let letters: Vec<char> = answer
        .chars()
        .filter(|c| !(c.is_whitespace() || ",，、;；/".contains(*c)))
        .collect();
    if letters.is_empty() || !letters.iter().all(|c| c.is_ascii_alphabetic()) {
        return None;
    }
    let mut out: Vec<usize> = Vec::new();
    for c in letters {
        let index = (c.to_ascii_uppercase() as u8).checked_sub(b'A')? as usize;
        if index >= 8 {
            return None;
        }
        if index >= count {
            return Some(vec![index]); // 让调用方报「不在选项里」
        }
        if !out.contains(&index) {
            out.push(index);
        }
    }
    Some(out)
}

/// 「12:30」「1:02:03」「90」（秒）→ 毫秒。
fn parse_clock(text: &str) -> Option<i64> {
    let text = text.trim().trim_start_matches('[').trim_end_matches(']');
    let parts: Vec<&str> = text.split([':', '：']).collect();
    if parts.is_empty() || parts.len() > 3 {
        return None;
    }
    let mut seconds = 0i64;
    for (i, part) in parts.iter().enumerate() {
        let value: i64 = part.trim().parse().ok()?;
        if value < 0 || (i > 0 && value >= 60) {
            return None;
        }
        seconds = seconds * 60 + value;
    }
    Some(seconds * 1000)
}

/// 题干里两道以上连着的下划线统一成四道（存的题库按 `____` 数空）。
fn normalize_blanks(stem: &str) -> String {
    let mut out = String::with_capacity(stem.len());
    let mut run = 0;
    for c in stem.chars() {
        if c == '_' || c == '＿' {
            run += 1;
            continue;
        }
        flush_run(&mut out, run);
        run = 0;
        out.push(c);
    }
    flush_run(&mut out, run);
    out
}

fn flush_run(out: &mut String, run: usize) {
    match run {
        0 => {}
        1 => out.push('_'),
        _ => out.push_str("____"),
    }
}

/// 判断题常在题干末尾留「（ ）」给人填，导入时去掉。
fn strip_empty_parens(stem: &str) -> String {
    let mut text = stem.trim_end().to_string();
    for (open, close) in [('（', '）'), ('(', ')')] {
        if text.ends_with(close) {
            if let Some(at) = text.rfind(open) {
                if text[at + open.len_utf8()..text.len() - close.len_utf8()]
                    .trim()
                    .is_empty()
                {
                    text.truncate(at);
                    return text.trim_end().to_string();
                }
            }
        }
    }
    text
}

/// 把一块文字拼成题库里那种 JSON；拼不出来时说清楚为什么。
fn block_to_json(block: &Block) -> Result<Value, String> {
    let stem = block.stem.join("\n");
    if stem.trim().is_empty() {
        return Err("没有题干".into());
    }
    if too_long(&stem) {
        return Err(format!("题干超过 {MAX_FIELD_CHARS} 字"));
    }
    let Some(answer_lines) = block.answer.as_ref() else {
        return Err("没找到「答案：」".into());
    };
    let answer = answer_lines.join("\n").trim().to_string();
    if answer.is_empty() {
        return Err("答案是空的".into());
    }
    let declared = block
        .kind
        .as_deref()
        .map(|label| kind_from_label(label).ok_or_else(|| format!("不认识的题型「{label}」")))
        .transpose()?
        .or(block.section_kind);

    let ref_ms = match block.time.as_deref() {
        Some(time) => Some(parse_clock(time).ok_or("时间要写成 mm:ss 或 hh:mm:ss")?),
        None => None,
    };
    let explanation = block.explanation.join("\n").trim().to_string();
    let key_points: Vec<String> = block
        .key_points
        .join("；")
        .split(['；', ';', '\n'])
        .map(str::trim)
        .filter(|point| !point.is_empty())
        .map(str::to_string)
        .collect();

    let mut item = json!({ "stem": stem });
    let has_options = !block.options.is_empty();
    let kind: &str = if has_options {
        if block.options.len() < 2 {
            return Err("选项少于两个".into());
        }
        if block.options.iter().any(|option| option.trim().is_empty()) {
            return Err("有选项是空的".into());
        }
        let picked = match option_letters(&answer, block.options.len()) {
            Some(indices) => indices,
            // 答案直接写了选项的字。
            None => match block
                .options
                .iter()
                .position(|option| option.trim() == answer)
            {
                Some(index) => vec![index],
                None => {
                    return Err(format!(
                        "答案「{answer}」不是选项字母，也不是哪个选项的原文"
                    ))
                }
            },
        };
        if let Some(bad) = picked.iter().find(|index| **index >= block.options.len()) {
            return Err(format!(
                "答案 {} 不在选项里（只有 A–{}）",
                (b'A' + *bad as u8) as char,
                (b'A' + block.options.len() as u8 - 1) as char
            ));
        }
        // 大题标题（「一、单选题」）只是默认：带选项的题按答案几个字母定单选 / 多选；
        // 只有这题自己写了「题型：」才按它来。
        let explicit = block.kind.as_ref().and(declared);
        let kind = match explicit {
            Some("multi") => "multi",
            Some("single") => "single",
            Some("judge") | Some("fill") | Some("correct") | Some("short") => {
                return Err("这题带选项，题型却写的不是选择题".into())
            }
            _ if picked.len() > 1 => "multi",
            _ => "single",
        };
        if kind == "single" && picked.len() != 1 {
            return Err("单选题只能有一个答案".into());
        }
        if kind == "multi" && picked.len() < 2 {
            return Err("多选题至少要有两个答案".into());
        }
        let options: Vec<String> = block.options.iter().map(|o| o.trim().to_string()).collect();
        let chosen: Vec<String> = picked.iter().map(|i| options[*i].clone()).collect();
        item["options"] = json!(options);
        item["answer"] = if kind == "single" {
            json!(chosen[0])
        } else {
            json!(chosen)
        };
        kind
    } else {
        let judge = judge_value(&answer);
        let blanks_stem = normalize_blanks(&stem);
        let blanks = blanks_stem.matches("____").count();
        let kind = match declared {
            Some("single" | "multi" | "choice") => return Err("选择题没有选项（A. B. …）".into()),
            Some(kind) => kind,
            None if judge.is_some() => "judge",
            None if blanks > 0 => "fill",
            None => "short",
        };
        match kind {
            "judge" => {
                let value = judge.ok_or("判断题的答案要写「对」或「错」")?;
                item["stem"] = json!(strip_empty_parens(&stem));
                item["answer"] = json!(value);
            }
            "fill" => {
                if blanks == 0 {
                    return Err("填空题的题干里要用 ____ 标出空位".into());
                }
                if blanks > 3 {
                    return Err("一道填空题最多 3 个空".into());
                }
                let groups = answer
                    .split(['；', ';', '|', '｜', '\n'])
                    .filter(|part| !part.trim().is_empty())
                    .count();
                if groups != blanks {
                    return Err(format!(
                        "有 {blanks} 个空，答案却有 {groups} 组（每个空的答案用「；」或「|」隔开）"
                    ));
                }
                item["stem"] = json!(blanks_stem);
                item["answer"] = json!(answer);
            }
            _ => {
                item["answer"] = json!(answer);
                if !key_points.is_empty() {
                    item["key_points"] = json!(key_points);
                }
            }
        }
        kind
    };
    item["type"] = json!(kind);
    if !explanation.is_empty() {
        item["explanation"] = json!(explanation);
    }
    if let Some(ms) = ref_ms {
        item["ref_ms"] = json!(ms);
    }
    Ok(item)
}

/// 读出能导的题和导不了的题。`duration_ms` 用来挡出处时间超过视频长度的题。
pub fn preview_quiz(text: &str, duration_ms: Option<i64>) -> AppResult<QuizImportPreview> {
    check_size(text)?;
    let trimmed = text.trim().trim_start_matches('\u{feff}');
    let mut candidates: Vec<(usize, String, Result<Value, String>)> = Vec::new();
    let mut problems = Vec::new();
    if trimmed.starts_with('[') || trimmed.starts_with('{') {
        let value: Value = serde_json::from_str(trimmed)
            .map_err(|error| AppError::Other(format!("JSON 读不出来：{error}")))?;
        let items = match value {
            Value::Array(items) => items,
            Value::Object(mut object) => match object.remove("questions") {
                Some(Value::Array(items)) => items,
                _ => return Err(AppError::Other("JSON 要是一个题目数组".into())),
            },
            _ => return Err(AppError::Other("JSON 要是一个题目数组".into())),
        };
        for (index, item) in items.into_iter().enumerate() {
            candidates.push((0, format!("第 {} 题", index + 1), Ok(item)));
        }
    } else {
        let (blocks, early) = split_blocks(text);
        problems.extend(early);
        for block in &blocks {
            candidates.push((block.line, String::new(), block_to_json(block)));
        }
    }

    let mut questions: Vec<QuizQuestion> = Vec::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    for (line, label, candidate) in candidates {
        let prefix = if label.is_empty() {
            String::new()
        } else {
            format!("{label}：")
        };
        let item = match candidate {
            Ok(item) => item,
            Err(message) => {
                problems.push(problem(line, format!("{prefix}{message}")));
                continue;
            }
        };
        let Some(question) = validate_question(&item, duration_ms) else {
            let message =
                if item.get("ref_ms").and_then(Value::as_i64).is_some() && duration_ms.is_some() {
                    "格式不对，或者出处时间超过了视频长度"
                } else {
                    "格式不对，导不进来"
                };
            problems.push(problem(line, format!("{prefix}{message}")));
            continue;
        };
        if let Some(first) = seen.get(&question.stem) {
            let at = if *first > 0 {
                format!("第 {first} 行")
            } else {
                "前面".to_string()
            };
            problems.push(problem(line, format!("{prefix}和{at}那题的题干一样")));
            continue;
        }
        if questions.len() >= MAX_QUESTIONS {
            problems.push(problem(
                line,
                format!("一次最多导入 {MAX_QUESTIONS} 道题，从这题起没导"),
            ));
            break;
        }
        seen.insert(question.stem.clone(), line);
        questions.push(question);
    }
    Ok(QuizImportPreview {
        questions,
        problems,
    })
}

async fn video_duration(db: &Db, video_id: &str) -> AppResult<Option<i64>> {
    let row: Option<(Option<i64>,)> =
        sqlx::query_as("SELECT duration_ms FROM videos WHERE id=? AND deleted_at IS NULL")
            .bind(video_id)
            .fetch_optional(&db.pool)
            .await?;
    row.map(|(duration,)| duration)
        .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))
}

pub async fn preview_quiz_for_video(
    db: &Db,
    video_id: &str,
    text: &str,
) -> AppResult<QuizImportPreview> {
    let duration = video_duration(db, video_id).await?;
    preview_quiz(text, duration)
}

/// 导成这一讲题库里新的一套（接在已有的几套后面），套别风格记为 `imported`。
pub async fn import_quiz(db: &Db, video_id: &str, text: &str) -> AppResult<ImportResult> {
    let preview = preview_quiz_for_video(db, video_id, text).await?;
    if preview.questions.is_empty() {
        return Err(AppError::Other("没有能导入的题".into()));
    }
    let added = preview.questions.len();
    let now = chrono::Utc::now().timestamp_millis();
    let mut tx = db.begin_write().await?;
    let existing: Option<String> =
        sqlx::query_scalar("SELECT questions_json FROM quizzes WHERE video_id=?")
            .bind(video_id)
            .fetch_optional(&mut *tx)
            .await?;
    let json = crate::pipeline::quiz::merge_set_as(
        existing.as_deref(),
        preview.questions,
        IMPORTED_STYLE,
        now,
        true,
    )?;
    sqlx::query(
        "INSERT INTO quizzes(video_id,questions_json,generated_at) VALUES (?,?,?)
         ON CONFLICT(video_id) DO UPDATE SET questions_json=excluded.questions_json, generated_at=excluded.generated_at",
    )
    .bind(video_id)
    .bind(json)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(ImportResult {
        added,
        skipped: 0,
        problems: preview.problems,
    })
}

// ───────────────────────────── 复习卡 ─────────────────────────────

/// Anki 纯文本导出的一格：去掉外层引号、HTML 标签，换行标签换成真换行。
fn clean_anki_field(field: &str) -> String {
    let mut text = field.trim().to_string();
    if text.len() >= 2 && text.starts_with('"') && text.ends_with('"') {
        text = text[1..text.len() - 1].replace("\"\"", "\"");
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text.as_str();
    while let Some(open) = rest.find('<') {
        out.push_str(&rest[..open]);
        let Some(close) = rest[open..].find('>') else {
            out.push_str(&rest[open..]);
            rest = "";
            break;
        };
        let tag = rest[open + 1..open + close].trim().to_lowercase();
        let name = tag.trim_start_matches('/');
        let breaks = name.starts_with("br") || name.starts_with("div") || name == "p";
        if breaks && !out.ends_with('\n') && !out.is_empty() {
            out.push('\n');
        }
        rest = &rest[open + close + 1..];
    }
    out.push_str(rest);
    let out = out
        .replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&");
    out.lines()
        .map(str::trim_end)
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

fn qa_prefix(line: &str, names: &[&str]) -> Option<String> {
    for name in names {
        if let Some(head) = line.get(..name.len()) {
            if head.eq_ignore_ascii_case(name) {
                let rest = line[name.len()..].trim_start();
                if let Some(value) = rest.strip_prefix(['：', ':']) {
                    return Some(value.trim().to_string());
                }
            }
        }
    }
    None
}

const QUESTION_NAMES: &[&str] = &["问题", "问", "q", "正面", "front"];
const ANSWER_NAMES: &[&str] = &["答案", "答", "a", "背面", "back"];

pub fn preview_cards(text: &str) -> AppResult<CardImportPreview> {
    check_size(text)?;
    let mut drafts: Vec<(usize, String, String)> = Vec::new();
    let mut problems = Vec::new();
    // 认出来的行留空，剩下的交给 `问题::答案` / `?` 的解析（保留行号对齐）。
    let mut rest: Vec<String> = Vec::new();
    let lines: Vec<&str> = text.lines().collect();
    let mut index = 0;
    while index < lines.len() {
        let line_no = index + 1;
        let line = lines[index].trim_start_matches('\u{feff}');
        let trimmed = line.trim();
        // Anki 导出的头部：#separator:tab、#html:true、#tags column:3……
        if trimmed.starts_with('#')
            && trimmed[1..].split_once(':').is_some_and(|(key, _)| {
                (!key.is_empty() && !key.contains(' ')) || key.ends_with("column")
            })
        {
            rest.push(String::new());
            index += 1;
            continue;
        }
        if line.contains('\t') {
            let mut columns = line.split('\t');
            let front = clean_anki_field(columns.next().unwrap_or(""));
            let back = clean_anki_field(columns.next().unwrap_or(""));
            if front.is_empty() || back.is_empty() {
                problems.push(problem(line_no, "这一行的正面或背面是空的"));
            } else {
                drafts.push((line_no, front, back));
            }
            rest.push(String::new());
            index += 1;
            continue;
        }
        let qa = (!trimmed.contains("::"))
            .then(|| qa_prefix(trimmed, QUESTION_NAMES))
            .flatten();
        if let Some(front) = qa {
            let mut front_lines = vec![front];
            let mut back_lines: Option<Vec<String>> = None;
            let mut j = index + 1;
            while j < lines.len() {
                let next = lines[j].trim();
                if next.is_empty() || qa_prefix(next, QUESTION_NAMES).is_some() {
                    break;
                }
                match (&mut back_lines, qa_prefix(next, ANSWER_NAMES)) {
                    (None, Some(answer)) => back_lines = Some(vec![answer]),
                    (Some(back), _) => back.push(next.to_string()),
                    (None, None) => front_lines.push(next.to_string()),
                }
                j += 1;
            }
            let front = front_lines.join("\n").trim().to_string();
            match back_lines.map(|back| back.join("\n").trim().to_string()) {
                Some(back) if !back.is_empty() && !front.is_empty() => {
                    drafts.push((line_no, front, back))
                }
                _ => problems.push(problem(line_no, "这张卡没有「答：」")),
            }
            for _ in index..j {
                rest.push(String::new());
            }
            index = j;
            continue;
        }
        rest.push(line.to_string());
        index += 1;
    }
    // `问题::答案` 和 `?` 写法：复用 Obsidian 导入那一套。行号按题面在原文里第一次出现的那行。
    let remaining = rest.join("\n");
    for card in crate::obsidian::cards::parse_flashcards(&remaining) {
        let line_no = rest
            .iter()
            .position(|line| line.contains(card.front.lines().next().unwrap_or("")))
            .map_or(0, |at| at + 1);
        drafts.push((line_no, card.front, card.back));
    }
    drafts.sort_by_key(|(line, _, _)| *line);

    let mut cards: Vec<CardDraft> = Vec::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    for (line, front, back) in drafts {
        if too_long(&front) || too_long(&back) {
            problems.push(problem(line, format!("一面超过 {MAX_FIELD_CHARS} 字")));
            continue;
        }
        if let Some(first) = seen.get(&front) {
            problems.push(problem(line, format!("和第 {first} 行那张的正面一样")));
            continue;
        }
        if cards.len() >= MAX_CARDS {
            problems.push(problem(
                line,
                format!("一次最多导入 {MAX_CARDS} 张，从这张起没导"),
            ));
            break;
        }
        seen.insert(front.clone(), line);
        cards.push(CardDraft { front, back });
    }
    problems.sort_by_key(|p| p.line);
    Ok(CardImportPreview { cards, problems })
}

/// 导入复习卡的 id：按「这一讲 + 正面」算，同一份反复导入不会多出重复卡，也不覆盖已有进度。
pub fn imported_card_id(video_id: &str, front: &str) -> String {
    format!(
        "i:{}",
        &crate::obsidian::format::sha256_hex(&format!("{video_id}\n{front}"))[..24]
    )
}

/// 导进这一讲的复习卡，立刻到期。
pub async fn import_cards(db: &Db, video_id: &str, text: &str) -> AppResult<ImportResult> {
    let preview = preview_cards(text)?;
    if preview.cards.is_empty() {
        return Err(AppError::Other("没有能导入的复习卡".into()));
    }
    let mut tx = db.begin_write().await?;
    let course_id: Option<String> =
        sqlx::query_scalar("SELECT course_id FROM videos WHERE id=? AND deleted_at IS NULL")
            .bind(video_id)
            .fetch_optional(&mut *tx)
            .await?;
    let Some(course_id) = course_id else {
        return Err(AppError::NotFound(format!("video {video_id}")));
    };
    let now = chrono::Utc::now().timestamp_millis();
    let mut added = 0;
    let mut skipped = 0;
    for card in &preview.cards {
        let id = imported_card_id(video_id, &card.front);
        let inserted = sqlx::query(
            "INSERT OR IGNORE INTO cards(id,video_id,course_id,kind,front,back,source_ms,created_at)
             VALUES (?,?,?,?,?,?,NULL,?)",
        )
        .bind(&id)
        .bind(video_id)
        .bind(&course_id)
        .bind(IMPORTED_CARD_KIND)
        .bind(&card.front)
        .bind(&card.back)
        .bind(now)
        .execute(&mut *tx)
        .await?
        .rows_affected()
            > 0;
        if inserted {
            sqlx::query(
                "INSERT OR IGNORE INTO card_schedule(card_id,due_at,ease,interval_days,reps,lapses,last_reviewed,stability,difficulty)
                 VALUES (?,?,0,0,0,0,NULL,0,0)",
            )
            .bind(&id)
            .bind(now)
            .execute(&mut *tx)
            .await?;
            added += 1;
        } else {
            skipped += 1;
        }
    }
    tx.commit().await?;
    Ok(ImportResult {
        added,
        skipped,
        problems: preview.problems,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline::ai::{QuizAnswer, QuizKind};

    fn quiz(text: &str) -> QuizImportPreview {
        preview_quiz(text, None).unwrap()
    }

    #[test]
    fn exam_paper_layout_is_read_question_by_question() {
        let preview = quiz(
            "一、单选题\n\
             1. 牛顿第二定律的表达式是？\n\
             A. F=ma   B. F=mv\n\
             C. E=mc²\n\
             答案：A\n\
             解析：力等于质量乘加速度。\n\
             2、下列哪些是矢量？\n\
             A．速度\nB．质量\nC．力\n\
             【答案】A C\n\
             二、判断题\n\
             1. 地球绕太阳转。（ ）\n\
             答案：√\n\
             (2) 光速可以被超越\n\
             答案：错\n\
             三、综合题\n\
             3. 速度的单位是____，加速度的单位是____。\n\
             答案：m/s；m/s^2\n\
             4. 简述动量守恒的条件。\n\
             答案：系统不受外力，\n或所受合外力为零。\n\
             要点：不受外力；合外力为零\n\
             时间：12:05\n",
        );
        assert_eq!(preview.problems, vec![], "{:?}", preview.problems);
        let q = &preview.questions;
        assert_eq!(q.len(), 6);
        assert!(matches!(q[0].kind, QuizKind::Single));
        assert_eq!(q[0].options.as_ref().unwrap().len(), 3);
        assert!(matches!(&q[0].answer, QuizAnswer::One(a) if a == "F=ma"));
        assert_eq!(q[0].explanation.as_deref(), Some("力等于质量乘加速度。"));
        assert!(matches!(q[1].kind, QuizKind::Multi));
        assert!(matches!(&q[1].answer, QuizAnswer::Many(a) if a == &["速度", "力"]));
        assert!(matches!(q[2].kind, QuizKind::Judge));
        assert_eq!(q[2].stem, "地球绕太阳转。");
        assert!(matches!(q[2].answer, QuizAnswer::Judge(true)));
        assert!(matches!(q[3].answer, QuizAnswer::Judge(false)));
        assert!(matches!(q[4].kind, QuizKind::Fill));
        assert!(matches!(&q[4].answer, QuizAnswer::One(a) if a == "m/s | m/s^2"));
        assert!(matches!(q[5].kind, QuizKind::Short));
        assert!(matches!(&q[5].answer, QuizAnswer::One(a) if a.contains("合外力为零")));
        assert_eq!(
            q[5].key_points.as_deref(),
            Some(&["不受外力".to_string(), "合外力为零".to_string()][..])
        );
        assert_eq!(q[5].ref_ms, Some(725_000));
    }

    #[test]
    fn unnumbered_questions_are_split_by_blank_lines_after_the_answer() {
        let preview = quiz(
            "梯度下降每步沿哪个方向走？\n\nA. 梯度方向\nB. 负梯度方向\n答案：B\n\n\
             学习率太大会怎样？\n答案：来回震荡，不收敛\n",
        );
        assert_eq!(preview.problems, vec![]);
        assert_eq!(preview.questions.len(), 2);
        assert!(matches!(preview.questions[1].kind, QuizKind::Short));
    }

    #[test]
    fn broken_questions_are_reported_with_their_line_and_the_rest_still_import() {
        let preview = quiz(
            "1. 没有答案的题\nA. 甲\nB. 乙\n\
             2. 答案越界\nA. 甲\nB. 乙\n答案：D\n\
             3. 空数不对 ____ 和 ____\n答案：一\n\
             4. 好题\n答案：对\n\
             5. 好题\n答案：错\n\
             6. 题型写错\n题型：单选\n答案：甲\n",
        );
        assert_eq!(preview.questions.len(), 1);
        let lines: Vec<usize> = preview.problems.iter().map(|p| p.line).collect();
        assert_eq!(lines, vec![1, 4, 8, 12, 14]);
        assert!(preview.problems[0].message.contains("答案"));
        assert!(preview.problems[1].message.contains("D"));
        assert!(preview.problems[2].message.contains("2 个空"));
        assert!(preview.problems[3].message.contains("题干一样"));
        assert!(preview.problems[4].message.contains("没有选项"));
    }

    #[test]
    fn decimals_and_explanation_lists_do_not_start_new_questions() {
        let preview = quiz(
            "1. 0.5 写成分数是 ____\n答案：1/2\n解析：两种写法：\n1. 约分\n\
             2. 1.5 是整数吗？\n答案：否\n",
        );
        assert_eq!(preview.problems, vec![]);
        assert_eq!(preview.questions.len(), 2);
        assert_eq!(
            preview.questions[0].explanation.as_deref(),
            Some("两种写法：\n1. 约分")
        );
        assert_eq!(preview.questions[1].stem, "1.5 是整数吗？");
    }

    #[test]
    fn json_in_the_stored_shape_imports_too() {
        let preview = quiz(
            r#"[{"type":"single","stem":"1+1=?","options":["1","2"],"answer":"2"},
               {"type":"judge","stem":"x","answer":"maybe"}]"#,
        );
        assert_eq!(preview.questions.len(), 1);
        assert_eq!(preview.problems[0].line, 0);
        assert!(preview.problems[0].message.starts_with("第 2 题"));
        assert!(preview_quiz("[oops", None).is_err());
    }

    #[test]
    fn reference_times_past_the_end_of_the_video_are_refused() {
        let preview = preview_quiz("1. 题\n答案：对\n时间：10:00\n", Some(60_000)).unwrap();
        assert!(preview.questions.is_empty());
        assert!(preview.problems[0].message.contains("视频长度"));
        let preview = preview_quiz("1. 题\n答案：对\n时间：半小时\n", None).unwrap();
        assert!(preview.problems[0].message.contains("mm:ss"));
    }

    #[test]
    fn card_formats_are_all_recognized() {
        let preview = preview_cards(
            "#separator:tab\n#html:true\n\
             <b>梯度</b>\t函数增长最快的方向<br>是一个向量\ttag1\n\
             问：学习率是什么？\n答：每步走多远\n\n\
             动量::让更新带惯性\n\
             什么是过拟合\n?\n训练集好、测试集差\n\n\
             坏行\t\n",
        )
        .unwrap();
        let fronts: Vec<&str> = preview.cards.iter().map(|c| c.front.as_str()).collect();
        assert_eq!(
            fronts,
            vec!["梯度", "学习率是什么？", "动量", "什么是过拟合"]
        );
        assert_eq!(preview.cards[0].back, "函数增长最快的方向\n是一个向量");
        assert_eq!(preview.problems.len(), 1);
        assert_eq!(preview.problems[0].line, 12);
    }

    #[test]
    fn duplicate_card_fronts_are_reported() {
        let preview = preview_cards("甲\t一\n甲\t二\n").unwrap();
        assert_eq!(preview.cards.len(), 1);
        assert!(preview.problems[0].message.contains("第 1 行"));
    }

    async fn seed_video() -> (Db, String) {
        let db = Db::connect_and_migrate(&crate::db::test_db_path("manual_import"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            std::env::temp_dir().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let vid = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,source_type,file_path,data_dir,created_at,duration_ms)
             VALUES (?,?,?,?,?,?,?,?)",
        )
        .bind(&vid)
        .bind(&course.id)
        .bind("v")
        .bind("local")
        .bind("/x.mp4")
        .bind("/x")
        .bind(0i64)
        .bind(3_600_000i64)
        .execute(&db.pool)
        .await
        .unwrap();
        (db, vid)
    }

    #[tokio::test]
    async fn imported_questions_become_a_new_set_after_the_existing_ones() {
        let (db, vid) = seed_video().await;
        sqlx::query("INSERT INTO quizzes(video_id,questions_json,generated_at) VALUES (?,?,0)")
            .bind(&vid)
            .bind(
                r#"[{"type":"judge","stem":"旧题","answer":true,"set_id":"s1","style":"recall"}]"#,
            )
            .execute(&db.pool)
            .await
            .unwrap();
        let result = import_quiz(&db, &vid, "1. 新题\n答案：对\n2. 坏题\n")
            .await
            .unwrap();
        assert_eq!(result.added, 1);
        assert_eq!(result.problems.len(), 1);
        let raw: String = sqlx::query_scalar("SELECT questions_json FROM quizzes WHERE video_id=?")
            .bind(&vid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        let items: Vec<Value> = serde_json::from_str(&raw).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["stem"], "旧题");
        assert_eq!(items[1]["style"], IMPORTED_STYLE);
        assert!(items[1]["set_id"].as_str().is_some_and(|id| id != "s1"));

        assert!(import_quiz(&db, &vid, "什么都不是").await.is_err());
        assert!(import_quiz(&db, "missing", "1. 题\n答案：对")
            .await
            .is_err());
    }

    #[tokio::test]
    async fn imported_cards_are_due_now_and_reimporting_skips_them() {
        let (db, vid) = seed_video().await;
        let first = import_cards(&db, &vid, "甲::一\n乙::二\n").await.unwrap();
        assert_eq!((first.added, first.skipped), (2, 0));
        let again = import_cards(&db, &vid, "甲::改过的\n丙::三\n")
            .await
            .unwrap();
        assert_eq!((again.added, again.skipped), (1, 1));
        let back: String = sqlx::query_scalar("SELECT back FROM cards WHERE id=?")
            .bind(imported_card_id(&vid, "甲"))
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(back, "一", "重复导入不覆盖已有的卡");
        let due = crate::commands::srs::due_cards(&db, chrono::Utc::now().timestamp_millis(), 10)
            .await
            .unwrap();
        assert_eq!(due.len(), 3);
        assert!(import_cards(&db, &vid, "没有卡").await.is_err());
    }
}
