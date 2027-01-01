use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::profiles::AiTask;
use crate::llm::Provider;
use serde::Serialize;
use sha2::{Digest, Sha256};

/// "[mm:ss]" 时间前缀；教材的位置写成 "[p.12]"。
fn stamp(start_ms: i64) -> String {
    if let Some(label) = crate::pipeline::document::page_label(start_ms) {
        return format!("[{label}]");
    }
    let total = start_ms.max(0) / 1000;
    format!("[{:02}:{:02}]", total / 60, total % 60)
}

/// 相邻讲稿行合并成一块的时间窗上限与字数上限。
/// 45 秒足够定位长讲座（产物里的时间戳是给人点击跳转的），200 字避免把一整段挤成一行。
const MERGE_WINDOW_MS: i64 = 45_000;
const MERGE_MAX_CHARS: usize = 200;
/// 合并窗口的下限：短视频按比例缩小窗口，但不细到逐句。
const MIN_MERGE_WINDOW_MS: i64 = 5_000;

/// 合并窗口随讲稿时长缩放：讲稿跨度的 1/60，夹在 5～45 秒之间。
///
/// 45 分钟以上的长讲座照旧 45 秒（省前缀开销的初衷不变，讲稿口径也跟以前一模一样）。
/// 短视频原来也用 45 秒，一分钟内的内容整篇并成 `[00:00]` 一块，模型只见得到这一个
/// 时间——章节全是 00:00，摘要和笔记里的出处也全指向开头。
fn merge_window_ms(lines: &[ContextLine]) -> i64 {
    let span = lines.iter().map(|line| line.start_ms).max().unwrap_or(0);
    (span / 60).clamp(MIN_MERGE_WINDOW_MS, MERGE_WINDOW_MS)
}

/// 一行上下文：讲稿或板书。
#[derive(Clone)]
struct ContextLine {
    start_ms: i64,
    /// 板书行排在同一时刻的讲稿前面：先看见写了什么，再看讲解。
    is_slide: bool,
    text: String,
}

/// 把一页 OCR 文本切成行，并去掉与上一页重复的行。
///
/// 递进式动画（bullet 一条条出现）会让相邻页共享绝大部分文字，逐页原样拼进上下文
/// 会让板书内容的字数超过讲稿本身、且几乎全是重复，把真正的信息淹掉。只保留新增行，
/// 顺带把「逐条出现」还原成一次完整的要点列表。纯函数，可单测。
///
/// OCR 认出来的碎渣也在这里丢掉：页码、坐标轴刻度这类只有数字的行，单个字，只有符号的行
/// （箭头、分隔线、项目符号、认错的边框）。它们对模型没有信息量，长课里攒起来却不少。
pub fn new_slide_lines(previous: &[String], current: &str) -> Vec<String> {
    current
        .lines()
        .map(str::trim)
        .filter(|line| is_informative_slide_line(line))
        .filter(|line| !previous.iter().any(|seen| seen == line))
        .map(str::to_string)
        .collect()
}

/// 至少两个字、且至少有一个字母或汉字（`is_alphabetic` 含汉字）。
/// 只看形状不看内容：水印、「关注点赞」这类按词过滤容易误杀正文，不做。
fn is_informative_slide_line(line: &str) -> bool {
    line.chars().count() >= 2 && line.chars().any(char::is_alphabetic)
}

/// 从 transcripts 表拼出 "[mm:ss] text" 多行文本。
pub async fn transcript_text(db: &Db, video_id: &str) -> AppResult<String> {
    lecture_context(db, video_id).await
}

/// 喂给 AI 的这一讲的全部可读信息：讲稿 + 课件页上认出来的文字，按时间交织。
///
/// 板书行标 `(板书)`：定义、公式、专有名词通常写在片子上而老师念的时候会省略或口误，
/// 讲稿则承载理解和例子——两类信息可信度不同，模型需要能区分。没有课件 OCR 时
/// 输出与从前完全一致（纯讲稿），所以对未提取课件的视频没有任何行为变化。
pub async fn lecture_context(db: &Db, video_id: &str) -> AppResult<String> {
    let lines = lecture_lines(db, video_id).await?;
    if is_document_lines(&lines) {
        return Ok(format_document_lines(&lines));
    }
    Ok(format_lines(&merge_speech(&lines, merge_window_ms(&lines))))
}

/// 文稿时间落在教材的页码区间里：这一讲是文字教材（见 [`crate::pipeline::document`]）。
fn is_document_lines(lines: &[ContextLine]) -> bool {
    lines
        .first()
        .is_some_and(|line| crate::pipeline::document::page_of_ms(line.start_ms).is_some())
}

/// 上下文是不是按教材格式写的（行首 `[p.页码]`）。提要稿的格式不一定，判断要在原文上做。
pub fn is_document_context(full_context: &str) -> bool {
    full_context.starts_with("[p.")
}

/// 教材一行最多并多少字：同一页相邻的段落并成一行，省掉重复的页码前缀。
const DOCUMENT_LINE_MAX_CHARS: usize = 600;

/// 教材的上下文：`[p.12] 文字`。标题单独占一行（模型靠它看出书的层次），代码块也自成一条、留着换行，
/// 同一页相邻的正文段落并成一行，不跨页并。
fn format_document_lines(lines: &[ContextLine]) -> String {
    use crate::pipeline::document::{code_of, heading_of, page_of_ms};
    let mut out = String::new();
    let mut current: Option<(u32, bool, String)> = None;
    let flush = |out: &mut String, current: &mut Option<(u32, bool, String)>| {
        if let Some((page, _, text)) = current.take() {
            out.push_str(&format!("[p.{page}] {text}\n"));
        }
    };
    for line in lines {
        let text = line.text.trim();
        let Some(page) = page_of_ms(line.start_ms).filter(|_| !text.is_empty()) else {
            continue;
        };
        let heading = heading_of(text).is_some() || code_of(text).is_some();
        let merge = current.as_ref().is_some_and(|(p, was_heading, buffer)| {
            *p == page
                && !*was_heading
                && !heading
                && buffer.chars().count() + 1 + text.chars().count() <= DOCUMENT_LINE_MAX_CHARS
        });
        if merge {
            let (_, _, buffer) = current.as_mut().expect("merge 保证非空");
            buffer.push(' ');
            buffer.push_str(text);
        } else {
            flush(&mut out, &mut current);
            current = Some((page, heading, text.to_string()));
        }
    }
    flush(&mut out, &mut current);
    out
}

/// 讲稿 + 板书，按时间排好序的原始行（未合并）。
async fn lecture_lines(db: &Db, video_id: &str) -> AppResult<Vec<ContextLine>> {
    let spoken: Vec<(i64, String)> =
        sqlx::query_as("SELECT start_ms, text FROM transcripts WHERE video_id=? ORDER BY start_ms")
            .bind(video_id)
            .fetch_all(&db.pool)
            .await?;
    if spoken.is_empty() {
        return Err(AppError::NotFound(format!("no transcript for {video_id}")));
    }
    let mut slides: Vec<(i64, Option<String>)> = sqlx::query_as(
        "SELECT start_ms, ocr_text FROM slides WHERE video_id=? ORDER BY page_no, start_ms",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?;
    // 导入的 PPT 里没对上任何课件页的页（没提取课件时就是整份），排在前一页对上的 PPT
    // 出现的时刻。对上了的页文字已经写进课件页，上面那条查询就有。
    slides.extend(
        crate::pipeline::pptx::unplaced_pages(db, video_id)
            .await?
            .into_iter()
            .map(|(start_ms, text)| (start_ms, Some(text))),
    );

    let mut lines: Vec<ContextLine> = spoken
        .into_iter()
        .map(|(start_ms, text)| ContextLine {
            start_ms,
            is_slide: false,
            text: text.trim().to_string(),
        })
        .collect();

    let mut seen: Vec<String> = Vec::new();
    for (start_ms, ocr_text) in slides {
        let Some(text) = ocr_text.as_deref().map(str::trim).filter(|t| !t.is_empty()) else {
            continue;
        };
        let fresh = new_slide_lines(&seen, text);
        if fresh.is_empty() {
            continue;
        }
        seen.extend(fresh.iter().cloned());
        lines.push(ContextLine {
            start_ms,
            is_slide: true,
            text: fresh.join(" / "),
        });
    }
    // 同一时刻先板书后讲稿；其余按时间。
    lines.sort_by(|a, b| {
        a.start_ms
            .cmp(&b.start_ms)
            .then(b.is_slide.cmp(&a.is_slide))
    });
    Ok(lines)
}

/// 合并讲稿的碎段。板书行不参与合并。
///
/// ASR 大约每 5 秒切一段，一节 90 分钟的课就有上千行，每行都带一个 `[mm:ss] ` 前缀——
/// 光前缀就占掉整份输入的四分之一，而笔记/出题/脑图根本不需要 5 秒粒度的时间锚点
/// （产物里的时间戳是给人点击跳转用的，几十秒完全够）。合并后前缀开销降到约七分之一。
///
/// 必须是纯函数且**结果确定**：五个 AI 任务共用同一份上下文才能命中前缀缓存，
/// 这里一旦引入任何随机/时间/迭代顺序相关的东西，缓存就废了。
fn merge_speech(lines: &[ContextLine], window_ms: i64) -> Vec<ContextLine> {
    let mut out: Vec<ContextLine> = Vec::with_capacity(lines.len());
    for line in lines {
        if line.text.is_empty() {
            continue;
        }
        // 板书行原样保留：它们本来就稀疏，且 (板书) 标记要留在自己那一行上。
        if line.is_slide {
            out.push(line.clone());
            continue;
        }
        let can_extend = out.last().is_some_and(|last| {
            !last.is_slide
                && line.start_ms - last.start_ms < window_ms
                && last.text.chars().count() + 1 + line.text.chars().count() <= MERGE_MAX_CHARS
        });
        if can_extend {
            let last = out.last_mut().expect("can_extend 保证非空");
            last.text.push(' ');
            last.text.push_str(&line.text);
        } else {
            out.push(line.clone());
        }
    }
    out
}

fn format_lines(lines: &[ContextLine]) -> String {
    let mut out = String::new();
    for line in lines {
        if line.text.is_empty() {
            continue;
        }
        let marker = if line.is_slide { " (板书)" } else { "" };
        out.push_str(&format!(
            "{}{} {}\n",
            stamp(line.start_ms),
            marker,
            line.text
        ));
    }
    out
}

/// LLM 偶尔会包代码围栏；剥掉再解析。
pub fn strip_code_fence(s: &str) -> &str {
    let t = s.trim();
    let t = t
        .strip_prefix("```json")
        .or_else(|| t.strip_prefix("```"))
        .unwrap_or(t);
    t.trim().strip_suffix("```").unwrap_or(t).trim()
}

/// 模型把 LaTeX（\(、\sqrt 等）放进 JSON 字符串时，常常没按 JSON 规则把反斜杠
/// 写成 \\，导致「invalid escape」。这里只把字符串内的「非法单反斜杠」补成 \\，
/// 合法转义（\" \\ \/ \b \f \n \r \t \u）原样保留——除非它其实是 LaTeX 命令的开头
/// （`\frac`、`\times`、`\nabla`、`\underline`…，见 [`is_unescaped_latex`]）。仅在严格解析失败后兜底调用。
pub fn repair_json_backslashes(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len() + 16);
    let mut in_string = false;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match c {
            '"' => {
                in_string = !in_string;
                out.push('"');
            }
            '\\' if in_string => match chars.get(i + 1) {
                Some(_) if is_unescaped_latex(&chars, i) => out.push_str("\\\\"),
                Some(&next @ ('"' | '\\' | '/' | 'b' | 'f' | 'n' | 'r' | 't' | 'u')) => {
                    out.push('\\');
                    out.push(next);
                    i += 1;
                }
                _ => out.push_str("\\\\"),
            },
            _ => out.push(c),
        }
        i += 1;
    }
    out
}

/// 以 n / r / t 开头、写进 JSON 又没转义时会被当成换行、回车、制表符的常见 LaTeX 命令。
/// 只收后面紧跟着不是字母才算（`\nabla x`、`\times4`），所以「换行 + 普通英文单词」
/// 不会误伤；太短、容易和正文撞上的（`\ne`、`\ni`）不收。
const LATEX_COMMANDS_NRT: &[&str] = &[
    "nabla",
    "neq",
    "nu",
    "neg",
    "notin",
    "nleq",
    "ngeq",
    "nmid",
    "nexists",
    "newline",
    "nonumber",
    "nolimits",
    "rho",
    "right",
    "rightarrow",
    "rangle",
    "rceil",
    "rfloor",
    "rbrace",
    "rbrack",
    "rvert",
    "rVert",
    "rm",
    "theta",
    "tau",
    "times",
    "text",
    "textbf",
    "textit",
    "textrm",
    "texttt",
    "textsf",
    "tan",
    "tanh",
    "to",
    "top",
    "tilde",
    "triangle",
    "therefore",
    "tfrac",
    "tbinom",
];

/// `chars[at]` 是字符串里的反斜杠：它后面那个「合法 JSON 转义」是不是其实是没转义的
/// LaTeX 命令。不当成 LaTeX 的话，`\frac` 会被解析成换页符加「rac」，`\times` 成了
/// 制表符加「imes」——严格解析还能成功，坏得悄无声息。
/// - `\b` / `\f` 后面跟字母：退格符、换页符不会出现在正常文字里，一定是 `\beta`、`\frac` 这类。
/// - `\n` / `\r` / `\t`：只认 [`LATEX_COMMANDS_NRT`] 里的整词。
/// - `\u` 后面不是 4 位十六进制（`\underline`、`\uparrow`）：本来就不是合法转义。
pub fn is_unescaped_latex(chars: &[char], at: usize) -> bool {
    let Some(&kind) = chars.get(at + 1) else {
        return false;
    };
    match kind {
        'b' | 'f' => chars.get(at + 2).is_some_and(|c| c.is_ascii_alphabetic()),
        'n' | 'r' | 't' => {
            let word: String = chars[at + 1..]
                .iter()
                .take_while(|c| c.is_ascii_alphabetic())
                .collect();
            LATEX_COMMANDS_NRT.contains(&word.as_str())
        }
        'u' => !(2..6).all(|k| chars.get(at + k).is_some_and(|c| c.is_ascii_hexdigit())),
        _ => false,
    }
}

/// 严格解析之前先过一遍：字符串里看着是合法转义、其实是没转义的 LaTeX 命令的反斜杠补成 `\\`。
/// 别的一概不动；没有要改的就原样返回。
pub fn escape_latex_commands(input: &str) -> std::borrow::Cow<'_, str> {
    let chars: Vec<char> = input.chars().collect();
    let mut out: Option<String> = None;
    let mut in_string = false;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '"' {
            in_string = !in_string;
        } else if c == '\\' && in_string {
            if is_unescaped_latex(&chars, i) {
                let buf = out.get_or_insert_with(|| chars[..i].iter().collect());
                buf.push_str("\\\\");
                i += 1;
                continue;
            }
            // 别的转义成对跳过，`\\`、`\"` 后面那个字符不能再当成起点。
            if let Some(buf) = out.as_mut() {
                buf.push('\\');
                if let Some(&next) = chars.get(i + 1) {
                    buf.push(next);
                }
            }
            i += 2;
            continue;
        }
        if let Some(buf) = out.as_mut() {
            buf.push(c);
        }
        i += 1;
    }
    match out {
        Some(fixed) => std::borrow::Cow::Owned(fixed),
        None => std::borrow::Cow::Borrowed(input),
    }
}

/// 修模型写坏的数字（只动字符串外面的值）：前导零 `012000`、`+3000`、全角数字、
/// 结尾多个点 `12.`、缺整数部分 `.5`。`*_ms` 字段写成 `mm:ss` / `hh:mm:ss` 的换算成毫秒
/// （章节的讲稿里只有 [mm:ss]，模型要自己换算成毫秒，最容易在这里写坏）；别的键下的
/// 时间写法加上引号当字符串。千分位 `1,000` 跟数组里的逗号分不开，不修。仅在严格解析失败后兜底调用。
pub fn repair_json_numbers(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len() + 16);
    let mut i = 0;
    let mut in_string = false;
    let mut string_buf = String::new();
    let mut last_string = String::new();
    let mut key = String::new();
    let fold = |c: char| match c {
        '０'..='９' => char::from_u32(c as u32 - '０' as u32 + '0' as u32).unwrap_or(c),
        '：' => ':',
        '．' => '.',
        '＋' => '+',
        '－' => '-',
        _ => c,
    };
    while i < chars.len() {
        let c = chars[i];
        if in_string {
            out.push(c);
            match c {
                '\\' => {
                    if let Some(&next) = chars.get(i + 1) {
                        out.push(next);
                        string_buf.push(next);
                        i += 1;
                    }
                }
                '"' => {
                    in_string = false;
                    last_string = std::mem::take(&mut string_buf);
                }
                _ => string_buf.push(c),
            }
            i += 1;
            continue;
        }
        let starts_number = matches!(fold(c), '0'..='9' | '+' | '-' | '.');
        if !starts_number {
            match c {
                '"' => {
                    in_string = true;
                    string_buf.clear();
                }
                ':' => key = last_string.clone(),
                _ => {}
            }
            out.push(c);
            i += 1;
            continue;
        }
        let start = i;
        while i < chars.len()
            && matches!(
                fold(chars[i]),
                '0'..='9' | '+' | '-' | '.' | ':' | 'e' | 'E'
            )
        {
            i += 1;
        }
        let token: String = chars[start..i].iter().map(|&c| fold(c)).collect();
        out.push_str(&fix_number_token(&token, key.ends_with("_ms")));
    }
    out
}

fn fix_number_token(token: &str, millis_key: bool) -> String {
    if token.contains(':') {
        let parts: Vec<&str> = token.split(':').collect();
        let clock = (2..=3).contains(&parts.len())
            && parts
                .iter()
                .all(|p| !p.is_empty() && p.len() <= 2 && p.bytes().all(|b| b.is_ascii_digit()));
        if clock && millis_key {
            let seconds = parts
                .iter()
                .fold(0i64, |acc, p| acc * 60 + p.parse::<i64>().unwrap_or(0));
            return (seconds * 1000).to_string();
        }
        return format!("\"{token}\"");
    }
    let (sign, body) = match token.strip_prefix('-') {
        Some(rest) => ("-", rest),
        None => ("", token.strip_prefix('+').unwrap_or(token)),
    };
    // 整数部分 / 其余（小数、指数）分开处理；指数里的前导零 JSON 本来就允许。
    let split = body.find(['.', 'e', 'E']).unwrap_or(body.len());
    let (int_part, rest) = body.split_at(split);
    if !int_part.bytes().all(|b| b.is_ascii_digit()) {
        return token.to_string();
    }
    let trimmed = int_part.trim_start_matches('0');
    let int_part = if trimmed.is_empty() { "0" } else { trimmed };
    let rest = rest.strip_suffix('.').unwrap_or(rest);
    format!("{sign}{int_part}{rest}")
}

/// 小模型常漏写最外层收尾的那个括号，里面每一项都是全的：补上再读。只补一个，
/// 写到一半断掉的补不成。
pub(crate) fn from_unclosed<T: serde::de::DeserializeOwned>(text: &str) -> Option<T> {
    [']', '}']
        .iter()
        .find_map(|end| serde_json::from_str(&format!("{text}{end}")).ok())
}

/// 宽松解析 LLM 返回的 JSON：先严格解析；失败再修 LaTeX 反斜杠转义和写坏的数字；
/// 还不行，就当 JSON 前后夹着说明文字（「以下是章节划分：[…] 希望有帮助」），从每个
/// `{` / `[` 起试着读出**一个**完整的值、后面的文字不管。适用于章节/出题等结构化输出。
pub fn parse_lenient_json<T: serde::de::DeserializeOwned>(content: &str) -> AppResult<T> {
    let cleaned = escape_latex_commands(strip_code_fence(content));
    if let Ok(value) = serde_json::from_str(&cleaned) {
        return Ok(value);
    }
    let repaired = repair_json_numbers(&repair_json_backslashes(&cleaned));
    let repaired_error = match serde_json::from_str(&repaired) {
        Ok(value) => return Ok(value),
        Err(err) => err,
    };
    if let Some(value) = from_unclosed(&repaired) {
        return Ok(value);
    }
    // 起点最多试 32 个：LaTeX 里的花括号很多，逐个试到底在长文本上是平方级。
    for (index, _) in repaired.match_indices(['{', '[']).take(32) {
        let mut values = serde_json::Deserializer::from_str(&repaired[index..]).into_iter::<T>();
        if let Some(Ok(value)) = values.next() {
            return Ok(value);
        }
    }
    Err(AppError::Json(repaired_error))
}

/// 这个 JSON 值像不像一道题。选项列表、编程题的测试也是数组，靠这个和题目分开。
fn looks_like_question(item: &serde_json::Value) -> bool {
    ["type", "stem", "answer"]
        .iter()
        .any(|key| item.get(key).is_some())
}

/// 解析出题结果里的题目数组。模型偶尔在数组前后夹着说明文字，说明里的 `[0,1]`、
/// `[00:36]` 也可能被修成合法的 JSON 数组；逐个 `[` 试着读，只认里面有题目的，
/// 题目最多的那一份优先。只给了一个题目对象的，当成一道题。
///
/// JSON 写坏时报错里带上 serde 的原话：坏在第几行第几列，重问时模型才知道改哪儿。
pub(crate) fn parse_quiz_array(content: &str) -> AppResult<Vec<serde_json::Value>> {
    use serde_json::Value;

    let cleaned = escape_latex_commands(strip_code_fence(content));
    let repaired = repair_json_numbers(&repair_json_backslashes(&cleaned));
    let whole = serde_json::from_str::<Value>(&cleaned)
        .or_else(|_| serde_json::from_str(&repaired))
        .or_else(|error| from_unclosed(&repaired).ok_or(error));
    let broken = match whole {
        Ok(Value::Array(items)) => return Ok(items),
        Ok(value) if value.get("stem").is_some() => return Ok(vec![value]),
        Ok(_) => None,
        Err(error) => Some(error),
    };

    let mut best: Vec<Value> = Vec::new();
    let mut most = 0usize;
    // 起点最多试 64 个，理由同 [`parse_lenient_json`]。
    for (index, _) in repaired.match_indices('[').take(64) {
        let mut values =
            serde_json::Deserializer::from_str(&repaired[index..]).into_iter::<Value>();
        if let Some(Ok(Value::Array(items))) = values.next() {
            let questions = items
                .iter()
                .filter(|item| looks_like_question(item))
                .count();
            if questions > most {
                most = questions;
                best = items;
            }
        }
    }
    if most > 0 {
        return Ok(best);
    }
    Err(AppError::Other(match broken {
        Some(error) => format!("模型输出里找不到完整的题目 JSON 数组（{error}）"),
        None => "模型输出里找不到题目 JSON 数组".into(),
    }))
}

/// 请求模型并解析结构化输出。
///
/// - 输出撞上输出上限被截断：直接报错，不解析半截 JSON，也不重问（再问还是会截）。
/// - 解析不了：把它上一次的输出和解析错误一起发回去让它改一次（temperature 0.3，
///   再加上明确的错误提示，同样的坏写法很少连着出两次）。多花一次请求，总比整步失败、
///   等用户发现了手动点重试强。
pub(crate) async fn complete_parsed<T>(
    provider: &Provider,
    req: &crate::llm::ChatRequest,
    parse: impl Fn(&str) -> AppResult<T>,
) -> AppResult<T> {
    let resp = provider.complete(req).await?;
    ensure_not_truncated(&resp)?;
    let err = match parse(&resp.content) {
        Ok(value) => return Ok(value),
        Err(err) => err,
    };
    tracing::warn!(label = req.label, error = %err, "模型输出解析失败，带上错误重问一次");
    let mut retry = req.clone();
    retry
        .messages
        .push(crate::llm::ChatMessage::assistant(resp.content));
    retry.messages.push(crate::llm::ChatMessage::user(format!(
        "你上一次的输出没法按要求解析：{err}。请按原来的要求重新完整输出一遍：只输出 JSON，\
         不要任何解释、注释或代码围栏；数字直接写普通阿拉伯数字（不要前导零、不要写成 mm:ss）。"
    )));
    let resp = provider.complete(&retry).await?;
    ensure_not_truncated(&resp)?;
    parse(&resp.content).map_err(|second| {
        AppError::Pipeline(format!(
            "模型返回的结果格式不对，让它改了一次还是解析不了：{second}"
        ))
    })
}

fn ensure_not_truncated(resp: &crate::llm::ChatResponse) -> AppResult<()> {
    if resp.truncated {
        return Err(AppError::Permanent(
            "模型输出达到单次输出上限被截断，结果不完整。可在 设置 → 大模型 → 高级 里调大\
             「单次输出上限」，或换一个输出上限更大的模型。"
                .into(),
        ));
    }
    Ok(())
}

/// 剥掉 Markdown 代码围栏。允许模型标注 markdown / md / text 等语言名。
pub(crate) fn strip_markdown_fence(content: &str) -> &str {
    let trimmed = content.trim();
    let Some(after_open) = trimmed.strip_prefix("```") else {
        return trimmed;
    };
    let Some((language, body)) = after_open.split_once('\n') else {
        return trimmed;
    };
    let language = language.trim().to_ascii_lowercase();
    if !language.is_empty() && !matches!(language.as_str(), "markdown" | "md" | "text") {
        return trimmed;
    }
    body.trim().strip_suffix("```").unwrap_or(body).trim()
}

/// 检查 Markdown 产物是否包含实际内容。失败时调用方不得覆盖上一版结果。
fn normalize_markdown_output(content: &str, artifact: &str) -> AppResult<String> {
    let markdown = strip_markdown_fence(content);
    let meaningful_chars = markdown.chars().filter(|ch| ch.is_alphanumeric()).count();
    if meaningful_chars < 2 {
        return Err(AppError::Pipeline(format!(
            "模型返回的{artifact}为空或内容不足，已保留上一版结果"
        )));
    }
    Ok(markdown.to_string())
}

/// 统一处理摘要、笔记和脑图：截断检测与内容检查必须发生在任何数据库写入之前。
async fn complete_markdown(
    provider: &Provider,
    req: &crate::llm::ChatRequest,
    artifact: &str,
) -> AppResult<String> {
    let response = provider.complete(req).await?;
    ensure_not_truncated(&response)?;
    normalize_markdown_output(&response.content, artifact)
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct ChapterDraft {
    pub title: String,
    #[serde(default)]
    pub summary: String,
    pub start_ms: i64,
    pub end_ms: i64,
}

pub fn parse_chapters(content: &str) -> AppResult<Vec<ChapterDraft>> {
    parse_lenient_json(content)
}

/// 题型。模型偶尔会写成大写或带空格，统一按小写去空白匹配。
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum QuizKind {
    Single,
    Multi,
    Judge,
    /// 填空：answer 为按空位顺序排列的答案组，等价答案用 / 分隔。
    Fill,
    /// 找错改错：题干是一段带一处错误的陈述，作答要指出错处并改正；answer 是改正后的说法。
    Correct,
    /// 简答：answer 是参考答案，key_points 是判分要点。
    Short,
    /// 写代码：answer 是参考写法，`code` 里是起点和测试，在本机跑测试判对错（`code_quiz`）。
    Code,
}

/// 英文的 multiple choice 就是「选择题」，只有一个正确答案时也这么叫。
fn is_any_choice(raw_type: &str) -> bool {
    matches!(
        raw_type.trim().to_lowercase().as_str(),
        "multiple_choice" | "multiple-choice" | "multiple choice" | "multiplechoice"
    )
}

impl QuizKind {
    fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_lowercase().as_str() {
            "single" | "single_choice" | "singlechoice" | "single-choice" | "单选" | "单选题" => {
                Some(Self::Single)
            }
            "multi" | "multiple" | "multi_choice" | "multi-choice" | "多选" | "多选题" => {
                Some(Self::Multi)
            }
            // 单选还是多选要看答案有几个，见 [`is_any_choice`]。
            name if is_any_choice(name) => Some(Self::Multi),
            "judge" | "boolean" | "truefalse" | "true_false" | "true-false" | "judgement"
            | "judgment" | "tf" | "判断" | "判断题" => Some(Self::Judge),
            "fill" | "blank" | "cloze" | "fill_blank" | "fill_in_blank" | "fillinblank"
            | "填空" | "填空题" => Some(Self::Fill),
            "correct" | "fix" | "correction" | "error_correction" | "找错" | "改错"
            | "找错改错" => Some(Self::Correct),
            "short" | "short_answer" | "shortanswer" | "open" | "简答" | "简答题" => {
                Some(Self::Short)
            }
            "code" | "coding" | "programming" | "编程" | "写代码" => Some(Self::Code),
            _ => None,
        }
    }
}

/// 「考理解」出题风格的五种推理（借鉴 LogiNote）：比较、反事实、诊断、预测、找证据缺口。
/// 题上的 `skill` 只认这几个，模型写别的就当没写。
pub const QUIZ_SKILLS: [&str; 5] = ["compare", "counterfactual", "diagnose", "predict", "gap"];

/// `QUIZ_SKILLS` 给前端看的样子（只用来生成类型，测试保证两边一致）。
#[cfg(test)]
#[derive(ts_rs::TS, serde::Serialize)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum QuizSkill {
    Compare,
    Counterfactual,
    Diagnose,
    Predict,
    Gap,
}

/// 题库里一套题的来源：AI 按哪种风格（`QuizStyle`）出的，或者是用户自己导入的（只用来生成类型）。
#[cfg(test)]
#[derive(ts_rs::TS, serde::Serialize)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum QuizSetStyle {
    Recall,
    Apply,
    Correct,
    Contrast,
    Reason,
    Code,
    Imported,
}

/// 一道校验过的题。落库的就是这个结构序列化后的样子，前端拿到的字段形状因此有保证。
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct QuizQuestion {
    #[serde(rename = "type")]
    pub kind: QuizKind,
    pub stem: String,
    #[cfg_attr(test, ts(optional))]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    pub answer: QuizAnswer,
    #[cfg_attr(test, ts(optional))]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub explanation: Option<String>,
    #[cfg_attr(test, ts(optional))]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ref_ms: Option<i64>,
    /// 选择题每个选项各一句：对的为什么对，错的错在哪（对应哪种误解）。和 options 一一对应。
    #[cfg_attr(test, ts(optional))]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub option_notes: Option<Vec<String>>,
    /// 改错 / 简答题的判分要点。
    #[cfg_attr(test, ts(optional))]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_points: Option<Vec<String>>,
    /// 写代码的题：语言、起点、测试；别的题没有。
    #[cfg_attr(test, ts(optional))]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<crate::pipeline::code_quiz::CodeTask>,
    /// 属于哪一套题（「再出一套」时追加在后面，按它分组）。旧题库里没有这几个字段。
    #[cfg_attr(test, ts(optional))]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub set_id: Option<String>,
    /// 这套题的出题风格（recall / apply / correct / contrast / reason / code）。
    #[cfg_attr(test, ts(optional))]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(as = "Option<QuizSetStyle>"))]
    pub style: Option<String>,
    /// 「考理解」的题考哪种推理（见 [`QUIZ_SKILLS`]）；别的风格没有。
    #[cfg_attr(test, ts(optional))]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(as = "Option<QuizSkill>"))]
    pub skill: Option<String>,
    /// 这套题的生成时间（毫秒）。
    #[cfg_attr(test, ts(optional))]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub set_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum QuizAnswer {
    Judge(bool),
    One(String),
    Many(Vec<String>),
}

/// 将填空答案归一为「空1等价答案 / 同义项 | 空2」。
/// 支持字符串和嵌套数组；答案组数必须与题干空位数一致。
///
/// 等价答案只按**两边有空白**的「 / 」（或全角「／」）切：答案本身可以是 `1/2`、`km/h`。
fn normalize_fill_answer(value: &serde_json::Value, blank_count: usize) -> Option<String> {
    let groups: Vec<String> = match value {
        serde_json::Value::Array(items) => items
            .iter()
            .map(|item| match item {
                serde_json::Value::Array(alternatives) => alternatives
                    .iter()
                    .filter_map(|one| one.as_str().map(str::trim))
                    .filter(|one| !one.is_empty())
                    .collect::<Vec<_>>()
                    .join(" / "),
                serde_json::Value::String(text) => text.trim().to_string(),
                _ => String::new(),
            })
            .collect(),
        serde_json::Value::String(text) => text
            .replace(['；', ';', '\n', '\r', '｜'], "|")
            .split('|')
            .map(str::trim)
            .filter(|part| !part.is_empty())
            .map(|part| part.replace('／', " / "))
            .collect(),
        _ => return None,
    };
    if groups.len() != blank_count || groups.iter().any(|group| group.trim().is_empty()) {
        return None;
    }
    let groups: Vec<String> = groups
        .into_iter()
        .map(|group| {
            split_fill_alternatives(&group)
                .into_iter()
                .filter(|alt| !alt.is_empty())
                .collect::<Vec<_>>()
                .join(" / ")
        })
        .collect();
    if groups.iter().any(String::is_empty) {
        return None;
    }
    Some(groups.join(" | "))
}
/// 按两边带空白的斜杠切出等价答案（前端 `fillGroups` 同一规则）。
fn split_fill_alternatives(group: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let bytes = group.as_bytes();
    for (i, c) in group.char_indices() {
        let spaced = i > 0
            && i + 1 < group.len()
            && bytes[i - 1].is_ascii_whitespace()
            && bytes[i + 1].is_ascii_whitespace();
        if c == '/' && spaced {
            out.push(group[start..i].trim());
            start = i + 1;
        }
    }
    out.push(group[start..].trim());
    out
}

/// 判断题的答案模型经常写成中文/英文字面量而不是布尔。这些都认，其余的丢。
fn parse_judge_answer(value: &serde_json::Value) -> Option<bool> {
    if let Some(flag) = value.as_bool() {
        return Some(flag);
    }
    match value.as_str()?.trim().to_lowercase().as_str() {
        "true" | "正确" | "对" | "对的" | "是" | "yes" | "t" | "√" | "✓" | "✔" => {
            Some(true)
        }
        "false" | "错误" | "错" | "错的" | "否" | "no" | "f" | "×" | "✗" | "✘" | "✖" => {
            Some(false)
        }
        _ => None,
    }
}

/// `ref_ms` 模型可能写成整数、浮点数、字符串数字，或把讲稿行首的 `[mm:ss]` 原样抄下来
/// （`"[00:36]"`、`"00:36"`；没加引号的 `[00:36]` 会先被修成 `[36000]`）。这些都能换算成
/// 毫秒；实在认不出才判无效。
fn parse_ref_ms(value: &serde_json::Value) -> Option<i64> {
    match value {
        serde_json::Value::Number(number) => number
            .as_i64()
            .or_else(|| number.as_f64().and_then(bare_number_to_ms)),
        serde_json::Value::String(text) => parse_time_ms(text),
        serde_json::Value::Array(items) => match items.as_slice() {
            [only] => parse_ref_ms(only),
            _ => None,
        },
        _ => None,
    }
}

/// 没写单位的数是毫秒；带小数的只会是秒（`73.5`），毫秒不会有小数部分。
fn bare_number_to_ms(n: f64) -> Option<i64> {
    let ms = if n.fract() == 0.0 { n } else { n * 1000.0 };
    ms.is_finite().then(|| ms.round() as i64)
}

/// `"00:36"` / `"[00:36]"` / `"01:02:03"` / `"36000"` / `"73.5"` / `"36s"` / `"36秒"` → 毫秒。
fn parse_time_ms(text: &str) -> Option<i64> {
    let text = text
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim()
        .replace('：', ":");
    if text.is_empty() {
        return None;
    }
    let lower = text.to_ascii_lowercase();
    if let Some(rest) = lower.strip_suffix("ms") {
        let n: f64 = rest.trim().parse().ok()?;
        return n.is_finite().then(|| n.round() as i64);
    }
    for suffix in ["seconds", "second", "secs", "sec", "s", "秒"] {
        if let Some(rest) = lower.strip_suffix(suffix) {
            let n: f64 = rest.trim().parse().ok()?;
            return n.is_finite().then(|| (n * 1000.0).round() as i64);
        }
    }
    if text.contains(':') {
        let parts: Vec<&str> = text.split(':').collect();
        if !(2..=3).contains(&parts.len()) {
            return None;
        }
        let mut seconds = 0f64;
        for (index, part) in parts.iter().enumerate() {
            let part = part.trim();
            if part.is_empty() {
                return None;
            }
            let n: f64 = part.parse().ok()?;
            if !n.is_finite() || n < 0.0 {
                return None;
            }
            if index + 1 < parts.len() && n.fract() != 0.0 {
                return None;
            }
            seconds = seconds * 60.0 + n;
        }
        return Some((seconds * 1000.0).round() as i64);
    }
    bare_number_to_ms(text.parse().ok()?)
}

/// 一道题的出处时间：没写是 `Ok(None)`，认不出、或者落在视频外面是 `Err`。
fn read_ref_ms(
    raw: &serde_json::Value,
    duration_ms: Option<i64>,
) -> Result<Option<i64>, &'static str> {
    let Some(value) = raw.get("ref_ms").filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    let ms = parse_ref_ms(value).ok_or("ref_ms 不是合法的毫秒时间")?;
    let past_end = duration_ms
        .filter(|duration| *duration > 0)
        .is_some_and(|duration| ms > duration);
    if ms < 0 || past_end {
        return Err("ref_ms 超出视频时长");
    }
    Ok(Some(ms))
}

fn non_empty_string(value: Option<&serde_json::Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    (!text.is_empty()).then(|| text.to_string())
}

/// 解析字符串或字符串数组；数组里只要有空值/非字符串就整体拒绝。
fn strict_string_list(value: &serde_json::Value) -> Option<Vec<String>> {
    match value {
        serde_json::Value::String(text) => {
            let text = text.trim();
            (!text.is_empty()).then(|| vec![text.to_string()])
        }
        serde_json::Value::Array(items) if !items.is_empty() => items
            .iter()
            .map(|item| {
                let text = item.as_str()?.trim();
                (!text.is_empty()).then(|| text.to_string())
            })
            .collect(),
        _ => None,
    }
}

fn has_unique_strings(values: &[String]) -> bool {
    let mut seen = std::collections::HashSet::with_capacity(values.len());
    values.iter().all(|value| seen.insert(value.as_str()))
}

/// 开头像标号的那个字母，和去掉它之后的内容：`A. 甲`、`A、甲`、`A) 甲`、`(A) 甲`。
/// 只管写法像不像；是不是真标号要整组选项一起看（[`are_ordinals`]）。
fn split_option_label(text: &str) -> Option<(char, &str)> {
    let text = text.trim();
    let (letter, rest) = match text.strip_prefix(['(', '（']) {
        Some(inner) => {
            let letter = inner.chars().next()?;
            let rest = inner[letter.len_utf8()..].strip_prefix([')', '）'])?;
            (letter, rest)
        }
        None => {
            let letter = text.chars().next()?;
            let rest = text[letter.len_utf8()..]
                .trim_start()
                .strip_prefix(['.', '．', '、', ')', '）', ':', '：'])?;
            (letter, rest)
        }
    };
    letter
        .is_ascii_alphabetic()
        .then(|| (letter, rest.trim_start()))
}

/// 每个选项开头都有字母时，按先后列出（字母，去掉它的内容）；有一项没有就是 None。
fn option_labels(options: &[String]) -> Option<Vec<(char, &str)>> {
    options
        .iter()
        .map(|option| split_option_label(option))
        .collect()
}

/// 这些字母是不是正好 A、B、C……（先后可以打乱）。「C: 电容 / L: 电感」「p: 真 / p: 假」
/// 开头的字母是内容，不是标号，不能去掉。
fn are_ordinals(labels: &[(char, &str)]) -> bool {
    let mut letters: Vec<u8> = labels
        .iter()
        .map(|(letter, _)| letter.to_ascii_uppercase() as u8)
        .collect();
    letters.sort_unstable();
    letters.into_iter().eq((b'A'..=b'Z').take(labels.len()))
}

/// 文字里有没有单独出现过这个名字：「点 B」「A 型」有，「AB 型」里没有单独的 A。
fn mentions(text: &str, name: &str) -> bool {
    text.match_indices(name).any(|(at, _)| {
        let before = text[..at].chars().next_back();
        let after = text[at + name.len()..].chars().next();
        [before, after]
            .into_iter()
            .flatten()
            .all(|c| !c.is_ascii_alphanumeric())
    })
}

fn single_letter(text: &str) -> Option<char> {
    let mut chars = text.chars();
    let letter = chars.next().filter(char::is_ascii_alphabetic)?;
    chars.next().is_none().then_some(letter)
}

/// 满足条件的那一个下标；一个都没有、或者不止一个都是 None。
fn only_index<T>(items: &[T], matches: impl Fn(&T) -> bool) -> Option<usize> {
    let mut found = (0..items.len()).filter(|&at| matches(&items[at]));
    let first = found.next()?;
    found.next().is_none().then_some(first)
}

/// 答案只写了一个字母时指的是哪个选项。选项自己带着字母就按它找；没带才按先后数，
/// 而且这个字母不能是哪个选项的名字（「点 B、点 A、点 C」里的「A」说不准指哪个）。
fn option_by_letter(options: &[String], letter: char) -> Option<usize> {
    if let Some(labels) = option_labels(options) {
        return only_index(&labels, |(label, _)| *label == letter)
            .or_else(|| only_index(&labels, |(label, _)| label.eq_ignore_ascii_case(&letter)));
    }
    if !letter.is_ascii_uppercase() {
        return None;
    }
    let at = usize::from(letter as u8 - b'A');
    let name = letter.to_string();
    (at < options.len() && !options.iter().any(|option| mentions(option, &name))).then_some(at)
}

/// 把模型给的答案对到 `options` 里的原文：先精确匹配，再认单个字母，最后比内容——去掉
/// 两边的标号、压掉多余空白；答案自己写了标号的，标号也要对得上。说不准的一律不认。
fn match_option(options: &[String], answer: &str) -> Option<String> {
    if options.iter().any(|option| option == answer) {
        return Some(answer.to_string());
    }
    let answer = answer.trim();
    let labels = option_labels(options).filter(|labels| are_ordinals(labels));
    if let Some(letter) = single_letter(answer) {
        let at = option_by_letter(options, letter);
        // 标号里没有这个字母，才可能是内容（「B. O」里的 O）。
        if at.is_some() || labels.is_none() {
            return at.map(|at| options[at].clone());
        }
    }
    let squash = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let entries: Vec<(char, String)> = match &labels {
        Some(labels) => labels
            .iter()
            .map(|(letter, text)| (letter.to_ascii_uppercase(), squash(text)))
            .collect(),
        None => (b'A'..=b'Z')
            .zip(options)
            .map(|(letter, option)| (char::from(letter), squash(option)))
            .collect(),
    };
    let whole = squash(answer);
    let at = only_index(&entries, |(_, text)| *text == whole).or_else(|| {
        let (label, text) = split_option_label(answer)?;
        let (label, text) = (label.to_ascii_uppercase(), squash(text));
        only_index(&entries, |entry| entry.0 == label && entry.1 == text)
    })?;
    Some(options[at].clone())
}

/// 多选的答案写成了一整个字符串：「A、C」「AC」「甲、丙」拆成几项。整个就是某个选项的
/// （线段「BC」）不拆——那是只给了一个答案。
fn split_multi_answer(options: &[String], answer: &str) -> Vec<String> {
    let whole = || vec![answer.to_string()];
    if options.iter().any(|option| option == answer) {
        return whole();
    }
    let parts: Vec<&str> = answer
        .split(['，', ',', '、', ';', '；', '|'])
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect();
    let letters = parts.len() > 1 && parts.iter().all(|part| single_letter(part).is_some());
    if !letters && match_option(options, answer).is_some() {
        return whole();
    }
    if parts.len() > 1 {
        return parts.into_iter().map(str::to_string).collect();
    }
    let compact: String = answer.split_whitespace().collect();
    if compact.len() > 1
        && compact.chars().all(|c| c.is_ascii_alphabetic())
        && !options.iter().any(|option| mentions(option, &compact))
    {
        return compact.chars().map(String::from).collect();
    }
    whole()
}

/// 选择题答案对到选项原文上，得到选中的那几项；个数对不对由调用方按题型查。
fn picked_options(
    kind: QuizKind,
    options: &[String],
    answer_raw: &serde_json::Value,
) -> Result<Vec<String>, &'static str> {
    let mut answers = strict_string_list(answer_raw).ok_or("answer 缺失或格式不对")?;
    if kind == QuizKind::Multi {
        if let [only] = answers.as_slice() {
            answers = split_multi_answer(options, only);
        }
    }
    answers
        .iter()
        .map(|answer| match_option(options, answer))
        .collect::<Option<_>>()
        .ok_or("answer 与 options 原文不一致")
}

/// 选项去掉 A、B、C 标号的一份，答案跟着换；没带标号的原样。只拿来比较、核对。
pub(crate) fn without_option_labels(question: &QuizQuestion) -> QuizQuestion {
    let mut plain = question.clone();
    let Some(options) = &question.options else {
        return plain;
    };
    let Some(labels) = option_labels(options).filter(|labels| are_ordinals(labels)) else {
        return plain;
    };
    let strip = |answer: &String| {
        options
            .iter()
            .position(|option| option == answer)
            .map_or_else(|| answer.clone(), |at| labels[at].1.to_string())
    };
    plain.answer = match &question.answer {
        QuizAnswer::One(answer) => QuizAnswer::One(strip(answer)),
        QuizAnswer::Many(answers) => QuizAnswer::Many(answers.iter().map(strip).collect()),
        QuizAnswer::Judge(value) => QuizAnswer::Judge(*value),
    };
    plain.options = Some(labels.iter().map(|(_, text)| text.to_string()).collect());
    plain
}

/// 把一条原始 JSON 校验成一道题；形状或语义不一致时返回 None。
pub(crate) fn validate_question(
    raw: &serde_json::Value,
    duration_ms: Option<i64>,
) -> Option<QuizQuestion> {
    validate_question_detailed(raw, duration_ms).ok()
}

/// 同 [`validate_question`]，但失败时带回一条具体原因，供日志和重问提示使用。
fn validate_question_detailed(
    raw: &serde_json::Value,
    duration_ms: Option<i64>,
) -> Result<QuizQuestion, &'static str> {
    let raw_type = raw.get("type").and_then(serde_json::Value::as_str);
    let mut kind = raw_type
        .and_then(QuizKind::parse)
        .ok_or(if raw_type.is_some() {
            "type 不是认识的题型"
        } else {
            "缺 type 字段"
        })?;
    let stem = non_empty_string(raw.get("stem")).ok_or("stem 为空或不是字符串")?;
    let answer_raw = raw.get("answer").ok_or("缺 answer 字段")?;

    let ref_ms = read_ref_ms(raw, duration_ms)?;

    let (options, answer) = match kind {
        QuizKind::Judge => (
            None,
            QuizAnswer::Judge(parse_judge_answer(answer_raw).ok_or("判断题 answer 不是对/错")?),
        ),
        // 填空题：题干里要有 1-3 个 ____ 空位，答案组数与空位数严格对应；不该带选项。
        QuizKind::Fill => {
            let blanks = stem.match_indices("____").count();
            let has_options = raw
                .get("options")
                .and_then(serde_json::Value::as_array)
                .is_some_and(|options| !options.is_empty());
            if !(1..=3).contains(&blanks) {
                return Err("填空题题干要有 1-3 个 ____ 空位");
            }
            if has_options {
                return Err("填空题不应带 options");
            }
            (
                None,
                QuizAnswer::One(
                    normalize_fill_answer(answer_raw, blanks)
                        .ok_or("填空题答案组数与空位对不上")?,
                ),
            )
        }
        QuizKind::Single | QuizKind::Multi => {
            let options = raw
                .get("options")
                .and_then(strict_string_list)
                .ok_or("options 缺失或格式不对")?;
            if options.len() < 2 {
                return Err("options 少于 2 个");
            }
            if !has_unique_strings(&options) {
                return Err("options 有重复项");
            }
            let mut picked = picked_options(kind, &options, answer_raw)?;
            if picked.len() == 1 && raw_type.is_some_and(is_any_choice) {
                kind = QuizKind::Single;
            }
            let answer = if kind == QuizKind::Single {
                if picked.len() != 1 {
                    return Err("单选题 answer 不是单个答案");
                }
                QuizAnswer::One(picked.swap_remove(0))
            } else {
                if picked.len() < 2 {
                    return Err("多选题 answer 少于两项");
                }
                if !has_unique_strings(&picked) {
                    return Err("多选题 answer 有重复项");
                }
                QuizAnswer::Many(picked)
            };
            (Some(options), answer)
        }
        QuizKind::Correct | QuizKind::Short => (
            None,
            QuizAnswer::One(non_empty_string(Some(answer_raw)).ok_or("answer 为空或不是字符串")?),
        ),
        // 参考写法照原样留着：开头的空格是缩进。
        QuizKind::Code => (
            None,
            QuizAnswer::One(
                answer_raw
                    .as_str()
                    .ok_or("编程题 answer 不是字符串")?
                    .to_string(),
            ),
        ),
    };
    let code = match (kind, &answer) {
        (QuizKind::Code, QuizAnswer::One(solution)) => Some(
            crate::pipeline::code_quiz::parse_task(
                raw.get("code").ok_or("编程题缺 code 字段")?,
                solution,
            )
            .ok_or("编程题的 code 结构不合法")?,
        ),
        _ => None,
    };

    let option_notes = options.as_ref().and_then(|options| {
        raw.get("option_notes")
            .and_then(strict_string_list)
            .filter(|notes| notes.len() == options.len())
    });
    let key_points = matches!(kind, QuizKind::Correct | QuizKind::Short)
        .then(|| raw.get("key_points").and_then(strict_string_list))
        .flatten()
        .filter(|points| !points.is_empty());

    Ok(QuizQuestion {
        kind,
        stem,
        options,
        answer,
        explanation: non_empty_string(raw.get("explanation")),
        ref_ms,
        option_notes,
        key_points,
        code,
        set_id: None,
        style: None,
        skill: raw
            .get("skill")
            .and_then(serde_json::Value::as_str)
            .map(|skill| skill.trim().to_ascii_lowercase())
            .filter(|skill| QUIZ_SKILLS.contains(&skill.as_str())),
        set_at: None,
    })
}

/// 逐题校验过的一套：合格的题、模型一共给了几道、不合格的各是什么原因。
#[derive(Debug)]
struct CheckedQuiz {
    questions: Vec<QuizQuestion>,
    total: usize,
    rejected: Vec<String>,
}

/// 不合格的原因写成一句话，最多列三道。
fn rejection_summary(rejected: &[String]) -> String {
    let mut summary = rejected
        .iter()
        .take(3)
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join("；");
    if rejected.len() > 3 {
        summary.push_str(&format!("；等 {} 道", rejected.len()));
    }
    summary
}

/// 校验模型出的一套题。出处时间写坏的只去掉时间（没有跳转），题目留着：题面和答案都是好的，
/// 不该因为一个跳转整题作废（教材的页码在 `quiz_refs_to_ms` 里也是这样）。手动导入走
/// [`validate_question`]，时间不对照旧报错：那是用户自己写的，悄悄丢掉就看不出写错了。
fn parse_and_validate_quiz(content: &str, duration_ms: Option<i64>) -> AppResult<CheckedQuiz> {
    let mut items = parse_quiz_array(content)?;
    let total = items.len();
    let mut questions = Vec::with_capacity(total);
    let mut rejected: Vec<String> = Vec::new();
    let mut untimed: Vec<String> = Vec::new();
    for (index, item) in items.iter_mut().enumerate() {
        if let Err(reason) = read_ref_ms(item, duration_ms) {
            untimed.push(format!("第{}题：{reason}", index + 1));
            item["ref_ms"] = serde_json::Value::Null;
        }
        match validate_question_detailed(item, duration_ms) {
            Ok(question) => questions.push(question),
            Err(reason) => rejected.push(format!("第{}题：{reason}", index + 1)),
        }
    }
    if !untimed.is_empty() {
        tracing::warn!(total, ?untimed, "有题目的出处时间不对，去掉跳转、题目照留");
    }
    if !rejected.is_empty() {
        tracing::warn!(
            dropped = rejected.len(),
            total,
            ?rejected,
            "出题结果里有结构或语义不一致的题目，已丢弃"
        );
    }
    if questions.is_empty() {
        let detail = if rejected.is_empty() {
            "模型返回了空数组".to_string()
        } else {
            rejection_summary(&rejected)
        };
        return Err(AppError::Other(format!(
            "出题结果里没有一道结构和语义均合法的题目（{detail}）"
        )));
    }
    Ok(CheckedQuiz {
        questions,
        total,
        rejected,
    })
}

/// 通用校验入口，供题库合并与离线测试使用。
pub fn validate_quiz(content: &str) -> AppResult<Vec<QuizQuestion>> {
    parse_and_validate_quiz(content, None).map(|checked| checked.questions)
}

/// 生成题库时使用更严格的门槛：有效题不少于模型输出总数的一半。
fn validate_quiz_for_generation(
    content: &str,
    duration_ms: Option<i64>,
) -> AppResult<Vec<QuizQuestion>> {
    let CheckedQuiz {
        mut questions,
        total,
        rejected,
    } = parse_and_validate_quiz(content, duration_ms)?;
    // 写代码的题只从 `code_quiz` 来：在本机验过才算，模型在别的风格里自己冒出来的不要。
    questions.retain(|question| question.kind != QuizKind::Code);
    // 不卡最少题数：提示词要模型「宁可少出不凑数」，用户也可能只要两道、讲稿也可能很短。
    // 只看坏题是不是占了一半以上——那说明这一轮输出整体靠不住。
    if questions.is_empty() || questions.len() * 2 < total {
        // 逐题原因要带上：重问时模型靠它知道改哪个字段。
        let detail = if rejected.is_empty() {
            String::new()
        } else {
            format!("（{}）", rejection_summary(&rejected))
        };
        return Err(AppError::Pipeline(format!(
            "出题结果未达到质量门槛：{}/{} 道有效题{detail}；有效题比例不得低于 50%。已保留上一版题库",
            questions.len(),
            total
        )));
    }
    Ok(questions)
}

/// 逐题校验后序列化。坏题会被丢弃；生成入口另有最低数量和有效比例门槛。
pub fn validate_quiz_json(content: &str) -> AppResult<String> {
    serde_json::to_string(&validate_quiz(content)?).map_err(AppError::Json)
}

async fn load_video_duration_ms(db: &Db, video_id: &str) -> AppResult<Option<i64>> {
    let row: Option<(Option<i64>,)> = sqlx::query_as("SELECT duration_ms FROM videos WHERE id=?")
        .bind(video_id)
        .fetch_optional(&db.pool)
        .await?;
    row.map(|(duration_ms,)| duration_ms)
        .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))
}

/// 校验并按时间排序章节。无效结果在删除旧章节之前被拒绝。
fn validate_chapter_drafts(
    drafts: &[ChapterDraft],
    duration_ms: Option<i64>,
) -> AppResult<Vec<ChapterDraft>> {
    if drafts.is_empty() {
        return Err(AppError::Pipeline("章节结果为空，已保留上一版章节".into()));
    }
    if drafts.len() > 200 {
        return Err(AppError::Pipeline(
            "章节数量超过安全上限（200），已保留上一版章节".into(),
        ));
    }

    let duration_ms = duration_ms.filter(|duration| *duration > 0);
    let mut normalized: Vec<ChapterDraft> = drafts
        .iter()
        .map(|draft| ChapterDraft {
            title: draft.title.trim().to_string(),
            summary: draft.summary.trim().to_string(),
            start_ms: draft.start_ms,
            end_ms: draft.end_ms,
        })
        .collect();

    for (index, draft) in normalized.iter().enumerate() {
        if draft.title.is_empty() {
            return Err(AppError::Pipeline(format!(
                "第 {} 个章节标题为空",
                index + 1
            )));
        }
        if draft.start_ms < 0 || draft.end_ms <= draft.start_ms {
            return Err(AppError::Pipeline(format!(
                "章节「{}」的时间范围无效：{}–{} ms",
                draft.title, draft.start_ms, draft.end_ms
            )));
        }
        if duration_ms.is_some_and(|duration| draft.start_ms >= duration) {
            return Err(AppError::Pipeline(format!(
                "章节「{}」超出视频时长，已保留上一版章节",
                draft.title
            )));
        }
    }

    // 模型常差一点：最后一章的结束取自讲稿时间、比实际时长多几百毫秒，或者上一章结束比下一章
    // 开始晚一帧。这类小偏差就地修掉——结束截到视频时长、截到下一章开始；截完成了空区间
    // （两章开始时间相同、整章套在别章里）才算真错。
    if let Some(duration) = duration_ms {
        for draft in &mut normalized {
            draft.end_ms = draft.end_ms.min(duration);
        }
    }
    normalized.sort_by_key(|draft| draft.start_ms);
    for index in 1..normalized.len() {
        let next_start = normalized[index].start_ms;
        let previous = &mut normalized[index - 1];
        previous.end_ms = previous.end_ms.min(next_start);
        if previous.end_ms <= previous.start_ms {
            return Err(AppError::Pipeline(format!(
                "章节「{}」与「{}」时间重叠，已保留上一版章节",
                normalized[index - 1].title,
                normalized[index].title
            )));
        }
    }
    Ok(normalized)
}

pub async fn store_chapters(db: &Db, video_id: &str, drafts: &[ChapterDraft]) -> AppResult<usize> {
    let duration_ms = load_video_duration_ms(db, video_id).await?;
    let drafts = validate_chapter_drafts(drafts, duration_ms)?;
    let mut tx = db.begin_write().await?;
    sqlx::query("DELETE FROM chapters WHERE video_id=?")
        .bind(video_id)
        .execute(&mut *tx)
        .await?;
    for (idx, draft) in drafts.iter().enumerate() {
        sqlx::query(
            "INSERT INTO chapters(video_id,title,summary,start_ms,end_ms,order_index)
             VALUES (?,?,?,?,?,?)",
        )
        .bind(video_id)
        .bind(&draft.title)
        .bind(&draft.summary)
        .bind(draft.start_ms)
        .bind(draft.end_ms)
        .bind(idx as i64)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(drafts.len())
}

// ---------- 产物与讲稿的对应关系（用于标「已过期」） ----------

/// 有指纹记录的五种 AI 产物。
pub const TRACKED_ARTIFACTS: &[&str] = &["chapters", "summary", "notes", "quiz", "mindmap"];

/// 讲稿指纹。
///
/// 包一层而不是直接用 `String`：指纹和讲稿正文都是字符串，编译器不会拦住
/// 「把正文当指纹传进去」，而那个错误的后果是产物永远显示「已过期」——
/// 我自己就先踩了一次。
#[derive(Debug, Clone, PartialEq)]
pub struct Fingerprint(pub String);

/// 讲稿指纹：喂给模型的那份文本的 SHA-256 前 16 位。
///
/// 算的是**完整上下文**而不只是字幕表：课件页上认出来的板书文字本来就参与生成
/// （见 [`lecture_context`]），它变了产物同样该标过期。
pub fn context_fingerprint(context: &str) -> Fingerprint {
    let digest = format!("{:x}", Sha256::digest(context.as_bytes()));
    Fingerprint(digest[..16].to_string())
}

/// 记下这份产物是基于哪一版讲稿生成的。
///
/// 传的是**原始讲稿**的指纹，不是实际送进模型的那份：长视频送的是提要稿，
/// 但「已过期」判断要跟着字幕和课件文字走，不能跟着我们内部的压缩结果走。
///
/// `model` 是哪个模型写的，换成在线模型后按它提议重写（`commands::local_rewrite`）；
/// 不是模型写的（教材按小标题分的章）给 `None`。
pub async fn record_artifact_source(
    db: &Db,
    video_id: &str,
    artifact: &str,
    fingerprint: &Fingerprint,
    model: Option<&str>,
) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO ai_artifact_sources(video_id,artifact,fingerprint,generated_at,model)
         VALUES (?,?,?,?,?)
         ON CONFLICT(video_id,artifact) DO UPDATE SET
           fingerprint=excluded.fingerprint, generated_at=excluded.generated_at,
           model=excluded.model",
    )
    .bind(video_id)
    .bind(artifact)
    .bind(&fingerprint.0)
    .bind(chrono::Utc::now().timestamp_millis())
    .bind(model)
    .execute(&db.pool)
    .await?;
    Ok(())
}

/// 哪些产物是基于旧讲稿生成的。
///
/// 「已过期」只表示**内容来源变了**（字幕被改、课件补认了文字），不表示我们的 Prompt
/// 口径变了。曾经想把 Prompt 版本也算进指纹，让改过 Prompt 之后旧产物自动标过期，
/// 但那会让每次调 Prompt 都把所有视频的五个产物一次性标红——这个标记刚建立信任，
/// 一旦掺进「其实内容没问题、只是我们换了写法」的情形，用户就不会再认真看它了。
/// Prompt 口径变更属于版本说明该讲的事，不该挤进这个信号。
///
/// 没有指纹记录的产物**不算过期**：那是这套记录上线之前生成的，无从判断真伪，
/// 与其把所有人的历史产物一律标成过期，不如什么都不说。
pub async fn stale_artifacts(db: &Db, video_id: &str) -> AppResult<Vec<String>> {
    let current = match lecture_context(db, video_id).await {
        Ok(context) => context_fingerprint(&context),
        // 还没有字幕：没有可比对的基准，谈不上过期。
        Err(AppError::NotFound(_)) => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT artifact,fingerprint FROM ai_artifact_sources WHERE video_id=?")
            .bind(video_id)
            .fetch_all(&db.pool)
            .await?;
    let mut stale: Vec<String> = rows
        .into_iter()
        .filter(|(_, fingerprint)| fingerprint != &current.0)
        .map(|(artifact, _)| artifact)
        .collect();
    stale.sort();
    Ok(stale)
}

/// 讲稿口径版本。改变 `lecture_context` 输出（合并规则、板书格式…）时要加一，
/// 迁移逻辑据此判断是否需要改写已记录的指纹。
const CONTEXT_SCHEMA_VERSION: &str = "3";

const CONTEXT_SCHEMA_SETTING: &str = "ai_context_schema_version";

/// 以前各版口径下的讲稿。**只给指纹迁移用**，不要用于生成。
/// 第 1 版不合并；第 2 版不论长短一律按 45 秒合并。
async fn legacy_lecture_contexts(db: &Db, video_id: &str) -> AppResult<[String; 2]> {
    let lines = lecture_lines(db, video_id).await?;
    Ok([
        format_lines(&lines),
        format_lines(&merge_speech(&lines, MERGE_WINDOW_MS)),
    ])
}

/// 讲稿口径变了之后，把仍然对得上的产物指纹改写成新口径。
///
/// 不做这一步的话：规范化改变了讲稿文本 → 所有已记录的指纹都对不上 → 用户打开任何
/// 视频都看到五个产物全标「已过期」，而内容其实没问题。「已过期」这个标记刚建立信任，
/// 第一次上线就全屏泛红会让它失去意义。
///
/// 判断方式是精确的，不是「一律当成没过期」：用**旧口径**重算当前字幕的指纹，
/// 与记录值比对——相等说明字幕自生成以来没变过，改写成新口径；不相等说明是真过期，
/// 原样留着（它与新指纹同样对不上，继续显示过期）。
pub async fn migrate_context_fingerprints(db: &Db) -> AppResult<usize> {
    let current: Option<String> =
        crate::commands::settings::get_setting(db, CONTEXT_SCHEMA_SETTING).await?;
    if current.as_deref() == Some(CONTEXT_SCHEMA_VERSION) {
        return Ok(0);
    }

    let videos: Vec<String> =
        sqlx::query_scalar("SELECT DISTINCT video_id FROM ai_artifact_sources")
            .fetch_all(&db.pool)
            .await?;
    let mut rewritten = 0usize;
    for video_id in videos {
        let (Ok([v1, v2]), Ok(fresh)) = (
            legacy_lecture_contexts(db, &video_id).await,
            lecture_context(db, &video_id).await,
        ) else {
            continue; // 字幕已被删掉之类，跳过
        };
        let fresh_fingerprint = context_fingerprint(&fresh);
        let result = sqlx::query(
            "UPDATE ai_artifact_sources SET fingerprint=?
             WHERE video_id=? AND fingerprint IN (?, ?) AND fingerprint<>?",
        )
        .bind(&fresh_fingerprint.0)
        .bind(&video_id)
        .bind(&context_fingerprint(&v1).0)
        .bind(&context_fingerprint(&v2).0)
        .bind(&fresh_fingerprint.0)
        .execute(&db.pool)
        .await?;
        rewritten += result.rows_affected() as usize;
    }

    // 缓存的提要稿也按旧口径算过指纹，一律作废（内容会在下次需要时按新口径重做）。
    sqlx::query("DELETE FROM transcript_digests")
        .execute(&db.pool)
        .await?;
    crate::commands::settings::set_setting(db, CONTEXT_SCHEMA_SETTING, CONTEXT_SCHEMA_VERSION)
        .await?;
    Ok(rewritten)
}

// ---------- 输入预算 ----------

/// 模型目录里查不到上下文时的默认预算（字符）。保守值，避免把小窗口模型撑爆。
const CONTEXT_BUDGET_CHARS: usize = 20_000;
/// 预算上限（字符）：再大的窗口也只送这么多，避免单次请求过大、费用失控。
const MAX_CONTEXT_BUDGET_CHARS: usize = 400_000;
/// 预算下限（字符）：小窗口模型也至少留这么多。
const MIN_CONTEXT_BUDGET_CHARS: usize = 2_000;
/// 超预算时的分块上限（字符）；小窗口模型会按自己的预算缩小。
const DIGEST_CHUNK_CHARS: usize = 12_000;
/// 分块下限。
const MIN_DIGEST_CHUNK_CHARS: usize = 2_000;
/// 每一块提要允许重试多少次。网络抖动用重试兜，而不是放宽「每块都要成功」这条要求。
/// 每块的重试次数与退避（秒）。
///
/// 「缺一块整份作废」是刻意的——提要缺一段，五个产物都会静悄悄漏掉那一段，
/// 用户根本看不出来，比直接失败糟得多。但这也把失败面从「部分可用」变成了
/// 「整体失败」：块数多的长视频，只要端点持续抖动，整份就没了。
///
/// 所以退避得撑得住一次短暂的抖动。原来是 2s、4s，六秒就放弃，对分钟级波动毫无抵抗力。
/// 现在给到 2s、6s、15s。代价有限：分块是**串行**的，而且一块失败就立刻中止整份，
/// 所以最坏情况只多等这一块的重试预算（约 23 秒），不会按块数累乘。
///
/// 这个数字没有真实数据支撑，是个判断。上线后如果长视频仍然常常整份失败，
/// 该看的是端点的实际错误分布，而不是继续往上加。
#[cfg(not(test))]
const DIGEST_CHUNK_BACKOFF_SECS: &[u64] = &[2, 6, 15];
/// 测试里不真睡：**重试次数不变**（这才是被测的逻辑），只是不等。
/// 试过 tokio 的假时钟，但它会连带把 sqlx 连接池的获取超时也一起跳掉。
#[cfg(test)]
const DIGEST_CHUNK_BACKOFF_SECS: &[u64] = &[0, 0, 0];

/// 讲稿直接进 Prompt 的字符预算：跟随模型上下文。
///
/// 目录里查不到就退回 20K（保守，不会把小窗口模型撑爆）。上下文是 token；
/// 中英混排按 1 token ≈ 1 字符保守折算，只把窗口的 60% 给讲稿，其余留给系统提示、
/// 工具定义和输出。上限 400K 字符，避免超大窗口模型一次吞掉整份长讲座。
fn context_budget_chars(model: &str) -> usize {
    match crate::llm::catalog::lookup(model).and_then(|entry| entry.context) {
        Some(tokens) => {
            (tokens as usize * 3 / 5).clamp(MIN_CONTEXT_BUDGET_CHARS, MAX_CONTEXT_BUDGET_CHARS)
        }
        None => CONTEXT_BUDGET_CHARS,
    }
}

/// 服务自己有上下文上限、又和目录里同名模型对不上时，再压一道。WorkBuddy：
/// 同样叫 deepseek-v4.1-flash，目录里是 100 万 token，它实际 10 万就报「prompt is too long」。
fn capped_by_provider(provider: &Provider, budget: usize) -> usize {
    match provider {
        Provider::WorkBuddy { .. } => budget
            .min(crate::llm::workbuddy::CONTEXT_LIMIT_TOKENS as usize * 3 / 5)
            .max(MIN_CONTEXT_BUDGET_CHARS),
        // 本机小模型的窗口是我们自己开的（目录里查不到 `local:` 开头的名字）。
        Provider::Local { .. } => budget.min(crate::llm::local::context_budget_chars()),
        // Trae 的 v5 通道一次最多收 18 万 token（目录里标 100 万的模型也一样）。
        Provider::Trae { .. } => budget.min(crate::llm::trae_v5::LECTURE_LIMIT_CHARS),
        _ => budget,
    }
}

/// 提要缓存的键：讲稿指纹 + 模型 + 预算。只算讲稿会让大窗口模型生成的长提要被
/// 小窗口模型复用，压缩后的讲稿仍可能超上下文。
fn digest_cache_key(fingerprint: &str, model: &str, budget: usize) -> String {
    format!("{fingerprint}|{model}|{budget}")
}

/// 送进各生成任务的讲稿，以及它所基于的**原始讲稿**指纹。
///
/// 指纹始终算在原始讲稿上，不是提要稿上：产物的「已过期」判断要跟着字幕和课件文字走，
/// 而不是跟着我们内部的压缩结果走。
pub struct LectureInput {
    pub context: String,
    pub fingerprint: Fingerprint,
    /// 这一讲是文字教材：请求要换成教材的说法（[`crate::llm::prompts::for_document`]）。
    pub is_document: bool,
}

impl LectureInput {
    /// 按视频写好的请求，教材的话改成教材的说法。
    pub fn adapt(&self, req: crate::llm::ChatRequest) -> crate::llm::ChatRequest {
        if self.is_document {
            crate::llm::prompts::for_document(req)
        } else {
            req
        }
    }
}

/// 步骤内进度上报：(0..=1 的完成度, 给用户看的一句话)。None 表示调用方不关心。
///
/// 用共享引用的 `dyn Fn` 而不是 `FnMut`：它要跨多个 await 活着，可变借用会把调用方
/// 整段卡住；Send + Sync 是因为流水线整个跑在 tokio 任务里。
pub type Progress<'a> = Option<&'a (dyn Fn(f64, &str) + Send + Sync)>;

/// 报一次进度（没有回调就什么都不做）。
pub fn report(progress: Progress<'_>, at: f64, message: &str) {
    if let Some(sink) = progress {
        sink(at.clamp(0.0, 1.0), message);
    }
}

/// 把子步骤自己的 0..1 映射到父步骤进度条的 [from, to] 区间。
///
/// 长讲稿要先压提要，那是真正耗时的一段且有 N/M 可数；它占「准备讲稿」这半截，
/// 后面留给模型调用。没有这层映射，子步骤会把整条进度条走满再回退。
fn scoped<'a>(progress: Progress<'a>, from: f64, to: f64) -> impl Fn(f64, &str) + Send + Sync + 'a {
    move |fraction: f64, message: &str| {
        report(
            progress,
            from + (to - from) * fraction.clamp(0.0, 1.0),
            message,
        );
    }
}

/// 等一个报不出进度的调用时（云端整段识别：交上去就只能干等结果），按耗时往前爬，
/// `full_after` 爬满，免得进度条好几分钟纹丝不动、看着像死了。爬满就停在那儿接着等，
/// 不替它报完成。
///
/// 只给真没有进度可报的调用用。有真进度的步骤（Whisper、分段识别、纠错）再叠一层估算，
/// 估算一跑到真进度前头，下一条真进度一来，进度条就往回跳。
pub async fn creep_while<T>(
    work: impl std::future::Future<Output = T>,
    progress: Progress<'_>,
    full_after: std::time::Duration,
    message: &str,
) -> T {
    if progress.is_none() {
        return work.await;
    }
    tokio::pin!(work);
    let started = tokio::time::Instant::now();
    let step = full_after / CREEP_STEPS;
    let mut ticks = tokio::time::interval_at(started + step, step);
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            output = &mut work => return output,
            _ = ticks.tick() => {
                let at = started.elapsed().as_secs_f64() / full_after.as_secs_f64();
                report(progress, at, message);
                if at >= 1.0 {
                    return work.await;
                }
            }
        }
    }
}

/// 爬满分几步报：六分钟爬满就是三秒一报。
const CREEP_STEPS: u32 = 120;

// 单次模型调用切不出内部进度，只能给出阶段位置。数值本身不重要，重要的是
// 进度条在「开始→取到讲稿→发出请求→拿到回复→写库」之间确实动过几次——
// 一条长时间纹丝不动的进度条，用户读到的是「卡死了」。
const AT_CONTEXT: f64 = 0.05;
const AT_REQUEST: f64 = 0.55;
const AT_PARSE: f64 = 0.85;
const AT_STORE: f64 = 0.95;

/// 取一份送得进模型的讲稿。
///
/// 短片直接整篇；长片改用**提要稿**——原来五个任务各把整份讲稿发一遍且没有任何上限，
/// 三小时的长讲座正文六万字符以上，五个任务会依次撞上下文上限、连环失败。
///
/// 提要稿按讲稿指纹缓存：五个任务共用同一份，且字幕一变自动作废。不缓存的话五个任务
/// 各做一轮分块压缩，比原来更贵。
pub async fn budgeted_context(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    progress: Progress<'_>,
) -> AppResult<LectureInput> {
    let full = lecture_context(db, video_id).await?;
    let fingerprint = context_fingerprint(&full);
    let is_document = is_document_context(&full);
    let budget = capped_by_provider(provider, context_budget_chars(model));
    // 提要与模型/预算绑定：大窗口模型生成的长提要不能被小窗口模型复用，
    // 否则「压缩过」的讲稿仍然可能超上下文。指纹本身仍只算原始讲稿，供产物过期判断。
    let digest_key = digest_cache_key(&fingerprint.0, model, budget);
    if full.chars().count() <= budget {
        return Ok(LectureInput {
            context: full,
            fingerprint,
            is_document,
        });
    }

    if let Some(cached) = cached_digest(db, video_id, &digest_key).await? {
        return Ok(LectureInput {
            context: cached,
            fingerprint,
            is_document,
        });
    }

    let digest = build_digest(db, provider, model, &full, is_document, progress).await?;
    sqlx::query(
        "INSERT INTO transcript_digests(video_id,fingerprint,content,generated_at)
         VALUES (?,?,?,?)
         ON CONFLICT(video_id) DO UPDATE SET
           fingerprint=excluded.fingerprint, content=excluded.content,
           generated_at=excluded.generated_at",
    )
    .bind(video_id)
    .bind(&digest_key)
    .bind(&digest)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(&db.pool)
    .await?;

    Ok(LectureInput {
        context: digest,
        fingerprint,
        is_document,
    })
}

/// 问答里讲稿前缀的上限（字符），约三小时讲座合并后的讲稿。
///
/// 产物生成按模型窗口给预算（大窗口模型上限 40 万字），那是一次性的；问答每问一次、
/// 助手每转一轮都要带着它。前缀缓存命中时这点量几乎不花钱，可不是每家都缓存——
/// 不缓存的端点上每轮按全价算，超长讲座就该退回提要或检索。
const ASK_PREFIX_MAX_CHARS: usize = 60_000;

/// 问答带的讲稿前缀，和它是全文还是提要（界面「带上的资料」要照实说）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LecturePrefix {
    pub text: String,
    pub digest: bool,
}

/// 这节课问答要带的讲稿前缀：和摘要 / 笔记 / 出题生成时**逐字节相同**的那一段，
/// 好让提问直接命中它们已经热好的前缀缓存。
///
/// **只取不造**：讲稿放得下就用全文；放不下就用产物生成时已经缓存好的提要；
/// 都没有就返回 None，调用方退回纯检索。提问时绝不现场分块压缩——长课要好几分钟，
/// 用户不能对着一个问题干等。
pub async fn ask_lecture_prefix(
    db: &Db,
    model: &str,
    video_id: &str,
) -> AppResult<Option<LecturePrefix>> {
    // 还没有文稿（没识别完、或识别失败）很正常，不是错误：没有前缀，照常走检索。
    let full = match lecture_context(db, video_id).await {
        Ok(full) => full,
        Err(crate::error::AppError::NotFound(_)) => return Ok(None),
        Err(error) => return Err(error),
    };
    if full.trim().is_empty() {
        return Ok(None);
    }
    let artifact_budget = context_budget_chars(model);
    let ask_budget = artifact_budget.min(ASK_PREFIX_MAX_CHARS);
    let is_document = is_document_context(&full);
    if full.chars().count() <= ask_budget {
        return Ok(Some(LecturePrefix {
            text: crate::llm::prompts::cacheable_context_for(&full, is_document),
            digest: false,
        }));
    }
    // 提要按「讲稿指纹 + 模型 + 产物预算」缓存：换了模型、或字幕改过，都取不到，退回检索。
    let fingerprint = context_fingerprint(&full);
    let key = digest_cache_key(&fingerprint.0, model, artifact_budget);
    Ok(cached_digest(db, video_id, &key)
        .await?
        .filter(|digest| digest.chars().count() <= ask_budget)
        .map(|digest| LecturePrefix {
            text: crate::llm::prompts::cacheable_context_for(&digest, is_document),
            digest: true,
        }))
}

async fn cached_digest(db: &Db, video_id: &str, fingerprint: &str) -> AppResult<Option<String>> {
    let row: Option<(String, String)> =
        sqlx::query_as("SELECT fingerprint,content FROM transcript_digests WHERE video_id=?")
            .bind(video_id)
            .fetch_optional(&db.pool)
            .await?;
    Ok(row
        .filter(|(stored, _)| stored == fingerprint)
        .map(|(_, content)| content))
}

/// 分块压缩。提要必须和默认模型用同一份配置（`AiTask::Digest` 没有独立路由）：
/// 它只是压缩，但单独挂一份配置会让它在改模型后留在旧账号上，直到生成时才暴露。
/// 没配就退回调用方给的那个。
///
/// **每一块都必须成功**。提要稿是五个下游产物的唯一输入，缺一块就意味着摘要、笔记、
/// 出题、脑图、章节全都没看过那一段内容，而界面上完全看不出来。这里原来照抄了课程
/// 知识分析的「八成成品率」门槛，但那个场景不一样：那边的部分结果仍是一份可用的知识库，
/// 门槛防的是「用残缺结果替换完整旧数据」；这边没有任何「部分可用」的解释。
///
/// 网络抖动用**逐块重试**兜，而不是降低门槛：重试能救回偶发失败，真失败仍然拦住。
async fn build_digest(
    db: &Db,
    fallback_provider: &Provider,
    fallback_model: &str,
    full: &str,
    is_document: bool,
    progress: Progress<'_>,
) -> AppResult<String> {
    let routed = crate::commands::ai::resolved_provider_for_db(db, AiTask::Digest).await?;
    let (provider, model, profile_id) = match &routed {
        Some(resolved) => (
            &resolved.provider,
            resolved.model.as_str(),
            Some(resolved.profile_id.as_str()),
        ),
        None => (fallback_provider, fallback_model, None),
    };

    // 分块也跟随提要模型：小窗口模型不能塞 12K 字符的块。
    let chunk_chars = context_budget_chars(model)
        .min(DIGEST_CHUNK_CHARS)
        .max(MIN_DIGEST_CHUNK_CHARS);
    let chunks = crate::pipeline::rag::split_by_chars(full, chunk_chars);
    if chunks.is_empty() {
        return Err(AppError::Other("讲稿为空，无法生成提要".into()));
    }
    let total = chunks.len();
    let mut parts = Vec::with_capacity(total);
    for (index, chunk) in chunks.iter().enumerate() {
        let text = digest_one_chunk(provider, model, chunk, is_document)
            .await
            // rewrap 而不是 Other：这层只是加了句说明，「重试救不了」的判断得原样传上去，
            // 上层靠它决定后面四个任务还跑不跑。
            .map_err(|error| {
                error
                    .rewrap(format!(
                        "讲稿提要第 {}/{total} 块失败，整份作废（缺一块会让五个产物都漏掉那一段）：{error}",
                        index + 1
                    ))
                    .with_account_profile(profile_id)
            })?;
        parts.push(text);
        // 长讲座这里是真正的耗时大头，每块都报一次——用户看得见它在往前走。
        report(
            progress,
            (index + 1) as f64 / total as f64,
            &format!("压缩长讲稿 {}/{total} 块", index + 1),
        );
    }
    Ok(parts.join("\n\n"))
}

/// 压一块，失败重试。空回复也算失败——它和「跳过这一块」是一样的后果。
async fn digest_one_chunk(
    provider: &Provider,
    model: &str,
    chunk: &str,
    is_document: bool,
) -> AppResult<String> {
    let mut attempt = 0u32;
    loop {
        let outcome = provider
            .complete(&if is_document {
                crate::llm::prompts::document_digest_request(model, chunk)
            } else {
                crate::llm::prompts::digest_request(model, chunk)
            })
            .await
            .and_then(|response| {
                let text = response.content.trim().to_string();
                if text.is_empty() {
                    Err(AppError::Other("模型对这一块返回了空提要".into()))
                } else {
                    Ok(text)
                }
            });
        match outcome {
            Ok(text) => return Ok(text),
            // 余额不足、密钥不对这类错误再等三轮也是同一句话。退避是为抖动准备的，
            // 拿它去撞一个 402，只是让整份提要多花二十多秒才宣告失败。
            Err(error) if error.is_permanent() => return Err(error),
            Err(error) if (attempt as usize) < DIGEST_CHUNK_BACKOFF_SECS.len() => {
                let backoff =
                    std::time::Duration::from_secs(DIGEST_CHUNK_BACKOFF_SECS[attempt as usize]);
                tracing::warn!(
                    attempt = attempt + 1,
                    %error,
                    "讲稿分块提要失败，{backoff:?} 后重试"
                );
                tokio::time::sleep(backoff).await;
                attempt += 1;
            }
            Err(error) => return Err(error),
        }
    }
}

/// 读设置里改过的任务提示词。空串、损坏的 JSON 和没设置都回退到内置文案。
pub async fn load_prompt_override(db: &Db, id: &str) -> AppResult<Option<String>> {
    let raw = crate::commands::settings::get_setting(db, crate::llm::prompts::PROMPT_OVERRIDES_KEY)
        .await?;
    Ok(crate::llm::prompts::prompt_override_from_json(
        raw.as_deref(),
        id,
    ))
}

pub async fn generate_chapters(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    progress: Progress<'_>,
) -> AppResult<usize> {
    report(progress, AT_CONTEXT, "准备讲稿");
    // 教材先按书里自己的小标题分：分得准，还不花钱。
    if let Some(count) = store_document_heading_chapters(db, video_id).await? {
        return Ok(count);
    }
    // 提要占进度条的前半截；短讲稿不压提要，这一段会一闪而过。
    let prep = scoped(progress, AT_CONTEXT, AT_REQUEST);
    let input = budgeted_context(db, provider, model, video_id, Some(&prep)).await?;
    let transcript = &input.context;
    let drafts = if input.is_document {
        // 教材没有可分的小标题：请模型按页分，结果换成虚拟时间。
        let req = crate::llm::prompts::document_chapters_request(model, transcript);
        report(progress, AT_REQUEST, "正在请求模型划分章节");
        let reference = crate::pipeline::document::document_of(db, video_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("document {video_id}")))?;
        let end_ms = crate::pipeline::document::document_end_ms(db, video_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("no transcript for {video_id}")))?;
        complete_parsed(provider, &req, |content| {
            let parsed =
                crate::pipeline::document::parse_page_chapters(content, &reference, end_ms)?;
            validate_chapter_drafts(&parsed, Some(end_ms))
        })
        .await?
    } else {
        let custom = load_prompt_override(db, "chapters").await?;
        let req = crate::llm::prompts::chapters_request(model, transcript, custom.as_deref());
        report(progress, AT_REQUEST, "正在请求模型划分章节");
        let duration_ms = load_video_duration_ms(db, video_id).await?;
        complete_parsed(provider, &req, |content| {
            let parsed = parse_chapters(content)?;
            validate_chapter_drafts(&parsed, duration_ms)
        })
        .await?
    };
    report(progress, AT_PARSE, "解析章节");
    report(progress, AT_STORE, "写入章节");
    let count = store_chapters(db, video_id, &drafts).await?;
    record_artifact_source(db, video_id, "chapters", &input.fingerprint, Some(model)).await?;
    Ok(count)
}

/// 已经分好的章节（B 站 UP 主自己分的）照原样存下，只有名字和起止。
pub async fn store_given_chapters(
    db: &Db,
    video_id: &str,
    chapters: &[ChapterDraft],
) -> AppResult<()> {
    store_chapters(db, video_id, chapters).await?;
    let fingerprint = context_fingerprint(&lecture_context(db, video_id).await?);
    record_artifact_source(db, video_id, "chapters", &fingerprint, None).await
}

/// 给已经分好的章节各写一句讲了什么；名字和起止不动。
pub async fn describe_chapters(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    chapters: &[ChapterDraft],
    progress: Progress<'_>,
) -> AppResult<()> {
    report(progress, AT_CONTEXT, "准备讲稿");
    let prep = scoped(progress, AT_CONTEXT, AT_REQUEST);
    let input = budgeted_context(db, provider, model, video_id, Some(&prep)).await?;
    let req = crate::llm::prompts::describe_chapters_request(model, &input.context, chapters);
    report(progress, AT_REQUEST, "正在写每章讲了什么");
    let summaries = complete_parsed(provider, &req, |content| {
        let parsed: Vec<String> = parse_lenient_json(content)?;
        if parsed.len() == chapters.len() {
            Ok(parsed)
        } else {
            Err(AppError::Pipeline(format!(
                "一共 {} 章，只能一章一句，这次给了 {} 句",
                chapters.len(),
                parsed.len()
            )))
        }
    })
    .await?;
    let described: Vec<ChapterDraft> = chapters
        .iter()
        .zip(summaries)
        .map(|(chapter, summary)| ChapterDraft {
            summary: summary.trim().to_string(),
            ..chapter.clone()
        })
        .collect();
    report(progress, AT_STORE, "写入章节");
    store_chapters(db, video_id, &described).await?;
    record_artifact_source(db, video_id, "chapters", &input.fingerprint, Some(model)).await
}

/// 教材讲次按自己的小标题存章节；不是教材、或小标题不够分时返回 None（调用方再问模型）。
pub async fn store_document_heading_chapters(db: &Db, video_id: &str) -> AppResult<Option<usize>> {
    if crate::pipeline::document::document_of(db, video_id)
        .await?
        .is_none()
    {
        return Ok(None);
    }
    let Some(end_ms) = crate::pipeline::document::document_end_ms(db, video_id).await? else {
        return Ok(None);
    };
    let segments: Vec<(i64, i64, String)> = sqlx::query_as(
        "SELECT start_ms, end_ms, text FROM transcripts WHERE video_id=? ORDER BY start_ms, segment_idx",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?;
    let drafts = crate::pipeline::document::heading_chapters(&segments, end_ms);
    if drafts.is_empty() {
        return Ok(None);
    }
    let drafts = validate_chapter_drafts(&drafts, Some(end_ms))?;
    let count = store_chapters(db, video_id, &drafts).await?;
    let fingerprint = context_fingerprint(&lecture_context(db, video_id).await?);
    record_artifact_source(db, video_id, "chapters", &fingerprint, None).await?;
    Ok(Some(count))
}

pub async fn generate_quiz(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    progress: Progress<'_>,
) -> AppResult<()> {
    // 流水线自动出题：设置里的默认风格，替换掉旧题。
    generate_quiz_with(db, provider, model, video_id, None, false, progress).await
}

/// 出一套题。`style` 不传就用设置里的默认风格；`append` 为真时接在已有题目后面
/// （「再出一套」），否则替换掉全部。全局出题要求和本课程的要求都会带上。
pub async fn generate_quiz_with(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    style: Option<&str>,
    append: bool,
    progress: Progress<'_>,
) -> AppResult<()> {
    report(progress, AT_CONTEXT, "准备讲稿");
    let prefs = crate::pipeline::quiz::load_prefs(db, video_id, style).await?;
    // 提要占进度条的前半截；短讲稿不压提要，这一段会一闪而过。
    let prep = scoped(progress, AT_CONTEXT, AT_REQUEST);
    let input = budgeted_context(db, provider, model, video_id, Some(&prep)).await?;
    let transcript = &input.context;
    let prompt_id = format!("quiz_{}", prefs.style.id());
    let custom = load_prompt_override(db, &prompt_id).await?;
    let req = input.adapt(crate::llm::prompts::quiz_request(
        model,
        transcript,
        prefs.style.id(),
        &prefs.extra,
        custom.as_deref(),
    ));
    report(progress, AT_REQUEST, "正在请求模型出题");
    // 教材上模型填的是出处页码（ref_page），校验前换成虚拟时间；出处上界是这一讲最后一页。
    let document = if input.is_document {
        crate::pipeline::document::document_of(db, video_id).await?
    } else {
        None
    };
    let duration_ms = match &document {
        Some(_) => crate::pipeline::document::document_end_ms(db, video_id).await?,
        None => load_video_duration_ms(db, video_id).await?,
    };
    let fresh = complete_parsed(provider, &req, |content| match &document {
        Some(reference) => validate_quiz_for_generation(
            &crate::pipeline::document::quiz_refs_to_ms(content, reference),
            duration_ms,
        ),
        None => validate_quiz_for_generation(content, duration_ms),
    })
    .await?;
    report(progress, AT_PARSE, "校验题目");
    report(progress, AT_STORE, "写入题库");
    crate::pipeline::quiz::store_set(db, video_id, fresh, prefs.style.id(), append).await?;
    record_artifact_source(db, video_id, "quiz", &input.fingerprint, Some(model)).await?;
    Ok(())
}

/// 这张脑图是什么时候存的；还没有就是 `None`。
async fn mindmap_stamp(db: &Db, video_id: &str) -> AppResult<Option<i64>> {
    Ok(
        sqlx::query_scalar("SELECT generated_at FROM mindmaps WHERE video_id=?")
            .bind(video_id)
            .fetch_optional(&db.pool)
            .await?,
    )
}

/// 写入刚生成的脑图；等模型的这会儿用户存了自己改的（批量重写时他多半不知道这张在写），改过的留着。
async fn store_mindmap_if_unchanged(
    db: &Db,
    video_id: &str,
    markdown: &str,
    before: Option<i64>,
) -> AppResult<()> {
    let stored = sqlx::query(
        "INSERT INTO mindmaps(video_id,markmap_md,generated_at) VALUES (?,?,?)
         ON CONFLICT(video_id) DO UPDATE SET markmap_md=excluded.markmap_md, generated_at=excluded.generated_at
         WHERE mindmaps.generated_at=?",
    )
    .bind(video_id)
    .bind(markdown)
    .bind(chrono::Utc::now().timestamp_millis())
    .bind(before)
    .execute(&db.pool)
    .await?;
    if stored.rows_affected() == 0 {
        return Err(AppError::Other(
            "脑图在生成期间改过，已保留你改的，这次生成的没有写入".into(),
        ));
    }
    Ok(())
}

pub async fn generate_mindmap(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    progress: Progress<'_>,
) -> AppResult<()> {
    let before = mindmap_stamp(db, video_id).await?;
    report(progress, AT_CONTEXT, "准备讲稿");
    // 提要占进度条的前半截；短讲稿不压提要，这一段会一闪而过。
    let prep = scoped(progress, AT_CONTEXT, AT_REQUEST);
    let input = budgeted_context(db, provider, model, video_id, Some(&prep)).await?;
    let transcript = &input.context;
    let custom = load_prompt_override(db, "mindmap").await?;
    let req = input.adapt(crate::llm::prompts::mindmap_request(
        model,
        transcript,
        custom.as_deref(),
    ));
    report(progress, AT_REQUEST, "正在请求模型生成脑图");
    let md = complete_markdown(provider, &req, "脑图").await?;
    report(progress, AT_STORE, "写入脑图");
    store_mindmap_if_unchanged(db, video_id, &md, before).await?;
    record_artifact_source(db, video_id, "mindmap", &input.fingerprint, Some(model)).await?;
    Ok(())
}

pub async fn generate_summary(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    progress: Progress<'_>,
) -> AppResult<()> {
    report(progress, AT_CONTEXT, "准备讲稿");
    // 提要占进度条的前半截；短讲稿不压提要，这一段会一闪而过。
    let prep = scoped(progress, AT_CONTEXT, AT_REQUEST);
    let input = budgeted_context(db, provider, model, video_id, Some(&prep)).await?;
    let transcript = &input.context;
    let custom = load_prompt_override(db, "summary").await?;
    let req = input.adapt(crate::llm::prompts::summary_request(
        model,
        transcript,
        custom.as_deref(),
    ));
    report(progress, AT_REQUEST, "正在请求模型写摘要");
    let md = complete_markdown(provider, &req, "摘要").await?;
    report(progress, AT_STORE, "写入摘要");
    sqlx::query(
        "INSERT INTO summaries(video_id,content_md,generated_at) VALUES (?,?,?)
         ON CONFLICT(video_id) DO UPDATE SET content_md=excluded.content_md, generated_at=excluded.generated_at",
    )
    .bind(video_id)
    .bind(md)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(&db.pool)
    .await?;
    record_artifact_source(db, video_id, "summary", &input.fingerprint, Some(model)).await?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct NotesEditSnapshot {
    row_exists: bool,
    content_json: Option<String>,
    user_edited_at: Option<i64>,
}

fn notes_edit_snapshot_from_row(row: Option<(Option<String>, Option<i64>)>) -> NotesEditSnapshot {
    match row {
        Some((content_json, user_edited_at)) => NotesEditSnapshot {
            row_exists: true,
            content_json,
            user_edited_at,
        },
        None => NotesEditSnapshot {
            row_exists: false,
            content_json: None,
            user_edited_at: None,
        },
    }
}

async fn capture_notes_edit_snapshot(db: &Db, video_id: &str) -> AppResult<NotesEditSnapshot> {
    let row = sqlx::query_as("SELECT content_json,user_edited_at FROM notes WHERE video_id=?")
        .bind(video_id)
        .fetch_optional(&db.pool)
        .await?;
    Ok(notes_edit_snapshot_from_row(row))
}

async fn store_generated_notes_if_unchanged(
    db: &Db,
    video_id: &str,
    markdown: &str,
    expected: &NotesEditSnapshot,
    generated_at: i64,
) -> AppResult<()> {
    // The model can run for minutes. Take the SQLite write lock before the final
    // read so no manual save can slip between the comparison and replacement.
    let mut tx = db.begin_write().await?;
    let current = notes_edit_snapshot_from_row(
        sqlx::query_as("SELECT content_json,user_edited_at FROM notes WHERE video_id=?")
            .bind(video_id)
            .fetch_optional(&mut *tx)
            .await?,
    );
    if &current != expected {
        return Err(AppError::Other(
            "笔记在生成期间已被修改，已保留新的人工编辑；本次生成结果未覆盖笔记，请确认后重试"
                .into(),
        ));
    }

    let result = if current.row_exists {
        sqlx::query(
            "UPDATE notes
             SET content_md=?, ai_generated_at=?, content_json=NULL
             WHERE video_id=?",
        )
        .bind(markdown)
        .bind(generated_at)
        .bind(video_id)
        .execute(&mut *tx)
        .await?
    } else {
        sqlx::query("INSERT INTO notes(video_id,content_md,ai_generated_at) VALUES (?,?,?)")
            .bind(video_id)
            .bind(markdown)
            .bind(generated_at)
            .execute(&mut *tx)
            .await?
    };
    if result.rows_affected() != 1 {
        return Err(AppError::Other(
            "笔记在生成期间已变化，本次生成结果未写入".into(),
        ));
    }
    tx.commit().await?;
    Ok(())
}

pub async fn generate_notes(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    progress: Progress<'_>,
) -> AppResult<()> {
    generate_notes_with(db, provider, model, video_id, None, progress).await
}

/// 重新生成笔记，`instruction` 是用户这次另外写的要求（只影响这一次，不存）。
pub async fn generate_notes_with(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    instruction: Option<&str>,
    progress: Progress<'_>,
) -> AppResult<()> {
    // Capture only the user-owned fields. AI metadata may legitimately change in
    // parallel, but any manual note save during this request must win.
    let edit_snapshot = capture_notes_edit_snapshot(db, video_id).await?;
    report(progress, AT_CONTEXT, "准备讲稿");
    // 提要占进度条的前半截；短讲稿不压提要，这一段会一闪而过。
    let prep = scoped(progress, AT_CONTEXT, AT_REQUEST);
    let input = budgeted_context(db, provider, model, video_id, Some(&prep)).await?;
    let transcript = &input.context;
    let custom = load_prompt_override(db, "notes").await?;
    let req = input.adapt(crate::llm::prompts::notes_request_with(
        model,
        transcript,
        custom.as_deref(),
        instruction,
    ));
    report(progress, AT_REQUEST, "正在请求模型整理笔记");
    let md = complete_markdown(provider, &req, "笔记").await?;
    // 模型常把「5个」「用GPU」挤在一起：中英文之间补空格（设置里可关）。
    let md = crate::text_spacing::space_if_enabled(db, md).await?;
    report(progress, AT_STORE, "写入笔记");
    let now = chrono::Utc::now().timestamp_millis();
    // 重新生成时清掉用户编辑过的 content_json，否则它会盖住新生成的 content_md
    //（cmd_get_notes 优先返回 content_json），表现为「点了生成却没变化」。
    store_generated_notes_if_unchanged(db, video_id, &md, &edit_snapshot, now).await?;
    record_artifact_source(db, video_id, "notes", &input.fingerprint, Some(model)).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::courses::create_course;
    use crate::commands::videos::add_local_video;
    use tempfile::tempdir;

    async fn seed_video_with_transcript() -> (Db, String, tempfile::TempDir) {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let vpath = dir.path().join("v.mp4");
        std::fs::write(&vpath, b"x").unwrap();
        let video = add_local_video(&db, &course.id, vpath, None).await.unwrap();
        sqlx::query(
            "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,0,0,5000,?)",
        )
        .bind(&video.id)
        .bind("讲解第一部分")
        .execute(&db.pool)
        .await
        .unwrap();
        (db, video.id, dir)
    }

    #[test]
    fn new_slide_lines_drops_lines_already_seen() {
        // 递进式动画：第二页只是多出一条，重复的两行不该再进上下文。
        let previous = vec!["贝叶斯定理".to_string(), "先验与后验".to_string()];
        assert_eq!(
            new_slide_lines(&previous, "贝叶斯定理\n先验与后验\n似然函数\n\n  "),
            vec!["似然函数".to_string()]
        );
        assert!(new_slide_lines(&previous, "先验与后验").is_empty());
    }

    #[test]
    fn new_slide_lines_drop_ocr_debris_but_keep_short_real_text() {
        let page = "12\n0 10 20 30\n→\n———\n• •\n|\n梯度下降\nx = y + 1\nAI\n∑x\n第3章";
        assert_eq!(
            new_slide_lines(&[], page),
            vec!["梯度下降", "x = y + 1", "AI", "∑x", "第3章"],
            "页码、刻度、单字、纯符号行丢掉；两个字的词、公式留着"
        );
    }

    #[tokio::test]
    async fn document_context_uses_page_stamps_and_keeps_headings_apart() {
        use crate::pipeline::document::{page_start_ms, PAGE_MS};
        let (db, vid, _d) = seed_video_with_transcript().await;
        sqlx::query("DELETE FROM transcripts WHERE video_id=?")
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();
        let rows = [
            (page_start_ms(12), "# 第三章 积分"),
            (page_start_ms(12) + 10, "不定积分是求导的逆运算。"),
            (page_start_ms(12) + 20, "原函数不唯一。"),
            (page_start_ms(13), "## 一、换元法"),
            (page_start_ms(13) + PAGE_MS / 2, "第一类换元法。"),
            (page_start_ms(14), "第二类换元法。"),
        ];
        for (index, (start, text)) in rows.iter().enumerate() {
            sqlx::query(
                "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,?,?,?,?)",
            )
            .bind(&vid)
            .bind(index as i64)
            .bind(start)
            .bind(start + 1)
            .bind(text)
            .execute(&db.pool)
            .await
            .unwrap();
        }
        let context = lecture_context(&db, &vid).await.unwrap();
        assert_eq!(
            context,
            "[p.12] # 第三章 积分\n\
             [p.12] 不定积分是求导的逆运算。 原函数不唯一。\n\
             [p.13] ## 一、换元法\n\
             [p.13] 第一类换元法。\n\
             [p.14] 第二类换元法。\n"
        );
        assert!(is_document_context(&context));
        assert!(!is_document_context("[00:05] 讲稿"));
    }

    #[tokio::test]
    async fn lecture_context_interleaves_slide_text_with_speech() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        sqlx::query(
            "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,1,65000,70000,?)",
        )
        .bind(&vid)
        .bind("这里说到似然")
        .execute(&db.pool)
        .await
        .unwrap();
        for (page, start_ms, text) in [
            (0_i64, 0_i64, "贝叶斯定理\n先验与后验"),
            // 第二页含上一页重复行 + 新增行；重复的不应再出现。
            (1, 65_000, "先验与后验\n似然函数"),
            // 空 OCR（判废或没认过）的页直接跳过，不留空行。
            (2, 90_000, ""),
        ] {
            sqlx::query(
                "INSERT INTO slides(video_id,image_path,start_ms,end_ms,page_no,ocr_text)
                 VALUES (?,?,?,NULL,?,?)",
            )
            .bind(&vid)
            .bind(format!("/tmp/{page}.jpg"))
            .bind(start_ms)
            .bind(page)
            .bind(text)
            .execute(&db.pool)
            .await
            .unwrap();
        }

        let context = lecture_context(&db, &vid).await.unwrap();
        let lines: Vec<&str> = context.lines().collect();
        // 同一时刻先板书后讲稿：先看见写了什么，再看讲解。
        assert_eq!(lines[0], "[00:00] (板书) 贝叶斯定理 / 先验与后验");
        assert_eq!(lines[1], "[00:00] 讲解第一部分");
        assert_eq!(lines[2], "[01:05] (板书) 似然函数");
        assert_eq!(lines[3], "[01:05] 这里说到似然");
        assert_eq!(lines.len(), 4);
    }

    /// 造一份超出输入预算的讲稿（很多行，每行带时间戳）。
    async fn seed_long_transcript(db: &Db, video_id: &str, lines: usize) {
        for idx in 1..=lines {
            sqlx::query(
                "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,?,?,?,?)",
            )
            .bind(video_id)
            .bind(idx as i64)
            .bind((idx * 5_000) as i64)
            .bind((idx * 5_000 + 4_000) as i64)
            .bind("这一句是为了把讲稿撑到超过输入预算而反复出现的内容".repeat(3))
            .execute(&db.pool)
            .await
            .unwrap();
        }
    }

    #[tokio::test]
    async fn speech_lines_merge_into_blocks_but_slides_do_not() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        // 每 5 秒一句（ASR 的真实粒度），跨过 45 秒窗口；最后一句在 45 分钟处，
        // 让这节课够长、合并窗口取满 45 秒。
        for (idx, start) in [
            (1_i64, 5_000_i64),
            (2, 10_000),
            (3, 15_000),
            (4, 60_000),
            (5, 2_700_000),
        ] {
            sqlx::query(
                "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,?,?,?,?)",
            )
            .bind(&vid)
            .bind(idx)
            .bind(start)
            .bind(start + 4_000)
            .bind(format!("第{idx}句"))
            .execute(&db.pool)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO slides(video_id,image_path,start_ms,end_ms,page_no,ocr_text)
             VALUES (?,?,12000,NULL,0,?)",
        )
        .bind(&vid)
        .bind("/tmp/p0.jpg")
        .bind("板书内容")
        .execute(&db.pool)
        .await
        .unwrap();

        let lines: Vec<String> = lecture_context(&db, &vid)
            .await
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();

        // 0/5/10 秒三句并进一块（块首时间戳）；板书行自成一行、不被合并；
        // 12 秒之后的讲稿重新起块（板书打断了合并）；60 秒那句超出 45 秒窗口，另起一块。
        assert_eq!(lines[0], "[00:00] 讲解第一部分 第1句 第2句");
        assert_eq!(lines[1], "[00:12] (板书) 板书内容");
        assert_eq!(lines[2], "[00:15] 第3句");
        assert_eq!(lines[3], "[01:00] 第4句");
        assert_eq!(lines[4], "[45:00] 第5句");
        assert_eq!(lines.len(), 5);
    }

    #[tokio::test]
    async fn a_short_video_keeps_fine_grained_timestamps() {
        // 26 秒的短视频（真机上测出来的）：原来按 45 秒合并，整篇并成 [00:00] 一块，
        // 生成的章节全在 00:00，摘要和笔记的出处也都指向开头。
        let (db, vid, _d) = seed_video_with_transcript().await;
        for (idx, start) in [
            (1_i64, 3_000_i64),
            (2, 7_000),
            (3, 11_000),
            (4, 14_000),
            (5, 21_000),
        ] {
            sqlx::query(
                "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,?,?,?,?)",
            )
            .bind(&vid)
            .bind(idx)
            .bind(start)
            .bind(start + 3_000)
            .bind(format!("第{idx}句"))
            .execute(&db.pool)
            .await
            .unwrap();
        }

        let context = lecture_context(&db, &vid).await.unwrap();
        let stamps: Vec<&str> = context.lines().map(|line| &line[..7]).collect();

        // 窗口缩到 5 秒：相隔不到 5 秒的才并一块（0 与 3、7 与 11），其余各自保留时间。
        assert_eq!(stamps, ["[00:00]", "[00:07]", "[00:14]", "[00:21]"]);
    }

    #[tokio::test]
    async fn merging_is_deterministic() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        seed_long_transcript(&db, &vid, 40).await;
        // 前缀缓存的前提：同一份输入永远产出逐字节相同的上下文。
        let a = lecture_context(&db, &vid).await.unwrap();
        let b = lecture_context(&db, &vid).await.unwrap();
        assert_eq!(a, b);
        assert_eq!(context_fingerprint(&a), context_fingerprint(&b));
    }

    #[tokio::test]
    async fn the_schema_migration_keeps_unchanged_products_out_of_the_stale_list() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        // 每 2 秒一短句、共 80 秒：三版口径（不合并 / 一律 45 秒 / 按时长缩放的 5 秒）各不相同。
        for idx in 1..=40_i64 {
            sqlx::query(
                "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,?,?,?,?)",
            )
            .bind(&vid)
            .bind(idx)
            .bind(idx * 2_000)
            .bind(idx * 2_000 + 1_500)
            .bind(format!("第{idx}句"))
            .execute(&db.pool)
            .await
            .unwrap();
        }
        // 模拟升级前的记录：一份按第 1 版口径（未合并）算，一份按第 2 版（一律 45 秒合并）。
        let [v1, v2] = legacy_lecture_contexts(&db, &vid).await.unwrap();
        record_artifact_source(&db, &vid, "summary", &context_fingerprint(&v1), None)
            .await
            .unwrap();
        record_artifact_source(&db, &vid, "notes", &context_fingerprint(&v2), None)
            .await
            .unwrap();
        // 新口径下它们对不上，所以升级后本来会被标成过期。
        assert_eq!(
            stale_artifacts(&db, &vid).await.unwrap(),
            vec!["notes".to_string(), "summary".to_string()]
        );

        assert_eq!(migrate_context_fingerprints(&db).await.unwrap(), 2);
        assert!(
            stale_artifacts(&db, &vid).await.unwrap().is_empty(),
            "字幕没变过的产物不该因为我们换了讲稿口径而被标成过期"
        );
        // 只跑一次。
        assert_eq!(migrate_context_fingerprints(&db).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn the_schema_migration_leaves_genuinely_stale_products_alone() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        seed_long_transcript(&db, &vid, 20).await;
        // 记录一份「既不是旧口径也不是新口径」的指纹：代表产物生成之后字幕真的改过。
        record_artifact_source(
            &db,
            &vid,
            "notes",
            &Fingerprint("stale0000000000".into()),
            None,
        )
        .await
        .unwrap();

        migrate_context_fingerprints(&db).await.unwrap();

        assert_eq!(
            stale_artifacts(&db, &vid).await.unwrap(),
            vec!["notes".to_string()],
            "真过期的产物不该被迁移顺手洗白"
        );
    }

    #[tokio::test]
    async fn a_short_lecture_is_sent_whole() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let provider = Provider::Mock {
            canned: "不该被用到".into(),
        };
        let input = budgeted_context(&db, &provider, "m", &vid, None)
            .await
            .unwrap();
        // 短片不压缩：内容与讲稿逐字相同（这也是五个任务命中前缀缓存的前提）。
        assert_eq!(input.context, lecture_context(&db, &vid).await.unwrap());
    }

    #[test]
    fn transcript_budget_follows_the_model_context_window() {
        assert_eq!(context_budget_chars("m"), CONTEXT_BUDGET_CHARS);
        assert_eq!(context_budget_chars("gpt-4o"), 76_800);
        assert_eq!(
            context_budget_chars("claude-sonnet-4-6"),
            MAX_CONTEXT_BUDGET_CHARS,
            "超大窗口要封顶，避免一次请求过大"
        );
        // 4096 token 的老模型：不能被 4K 的下限反向撑爆。
        assert_eq!(context_budget_chars("llama2"), 2_457);
    }

    #[test]
    fn workbuddy_budget_is_capped_below_its_real_context() {
        let workbuddy = Provider::WorkBuddy {
            chat_url: String::new(),
            access_token: String::new(),
            client: reqwest::Client::new(),
            max_tokens: None,
        };
        // 目录里的大窗口模型给到 40 万字；WorkBuddy 实际 10 万 token 就报错。
        assert_eq!(
            capped_by_provider(&workbuddy, MAX_CONTEXT_BUDGET_CHARS),
            60_000
        );
        assert_eq!(capped_by_provider(&workbuddy, 2_457), 2_457, "小窗口照旧");
        let trae = Provider::Trae {
            session_json: String::new(),
            client: reqwest::Client::new(),
            max_tokens: None,
        };
        // 再长 v5 通道就要拦腰截断了：先压成提要。
        assert_eq!(capped_by_provider(&trae, MAX_CONTEXT_BUDGET_CHARS), 270_000);
        assert_eq!(capped_by_provider(&trae, 76_800), 76_800);
        let other = Provider::Mock {
            canned: String::new(),
        };
        assert_eq!(
            capped_by_provider(&other, MAX_CONTEXT_BUDGET_CHARS),
            MAX_CONTEXT_BUDGET_CHARS
        );
    }

    #[test]
    fn digest_cache_key_separates_models_and_budgets() {
        let key = digest_cache_key("fp", "m", 20_000);
        assert_eq!(key, digest_cache_key("fp", "m", 20_000));
        assert_ne!(key, digest_cache_key("fp", "gpt-4o", 76_800));
        assert_ne!(key, digest_cache_key("fp", "m", 4_000));
    }

    #[tokio::test]
    async fn a_large_context_model_skips_the_digest_for_a_medium_lecture() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        seed_long_transcript(&db, &vid, 500).await;
        let full = lecture_context(&db, &vid).await.unwrap();
        assert!(full.chars().count() > CONTEXT_BUDGET_CHARS);
        assert!(
            full.chars().count() <= context_budget_chars("gpt-4o"),
            "这份讲稿要在 128K 模型的预算以内才测得到「不压缩」"
        );
        let provider = Provider::Mock {
            canned: "不该被用到".into(),
        };
        let input = budgeted_context(&db, &provider, "gpt-4o", &vid, None)
            .await
            .unwrap();
        assert_eq!(input.context, full, "预算够大时整篇直送，不再压缩");
    }

    #[tokio::test]
    async fn the_ask_prefix_is_byte_for_byte_the_one_the_notes_were_generated_with() {
        // 问答要直接命中摘要 / 笔记 / 出题已经热好的前缀缓存，差一个字都不行。
        let (db, vid, _d) = seed_video_with_transcript().await;
        let full = lecture_context(&db, &vid).await.unwrap();
        let prefix = ask_lecture_prefix(&db, "m", &vid).await.unwrap().unwrap();
        let notes = crate::llm::prompts::notes_request("m", &full, None);
        assert!(!prefix.digest);
        assert_eq!(Some(prefix.text), notes.cacheable_context);
    }

    #[tokio::test]
    async fn a_long_lecture_rides_on_its_cached_digest_and_never_builds_one_at_question_time() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        seed_long_transcript(&db, &vid, 500).await;
        // 没有缓存好的提要：退回纯检索，而不是对着一个问题现场分块压缩好几分钟。
        assert!(ask_lecture_prefix(&db, "m", &vid).await.unwrap().is_none());
        let stored: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM transcript_digests WHERE video_id=?")
                .bind(&vid)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(stored, 0, "提问不该顺手生成提要");

        // 产物生成时压好了提要：问答就用它，前缀和产物用的一致。
        let provider = Provider::Mock {
            canned: "要点：这一块讲了什么。".into(),
        };
        let input = budgeted_context(&db, &provider, "m", &vid, None)
            .await
            .unwrap();
        let prefix = ask_lecture_prefix(&db, "m", &vid).await.unwrap().unwrap();
        assert!(prefix.digest, "带的是提要，得照实说");
        assert_eq!(
            prefix.text,
            crate::llm::prompts::lecture_cacheable_context(&input.context)
        );

        // 换成窗口更大的模型：全文放得下就用全文，不拿另一个模型压的提要凑数。
        let full = lecture_context(&db, &vid).await.unwrap();
        assert_eq!(
            ask_lecture_prefix(&db, "gpt-4o", &vid).await.unwrap(),
            Some(LecturePrefix {
                text: crate::llm::prompts::lecture_cacheable_context(&full),
                digest: false,
            })
        );
    }

    #[tokio::test]
    async fn a_huge_window_does_not_mean_every_question_carries_a_four_hour_lecture() {
        // 产物生成时 deepseek-flash 的预算有 40 万字，整篇照发（一次性的）；问答每问都带，
        // 有个更紧的上限，超过又没有提要就退回检索。
        let (db, vid, _d) = seed_video_with_transcript().await;
        seed_long_transcript(&db, &vid, 1_000).await;
        let full = lecture_context(&db, &vid).await.unwrap();
        assert!(full.chars().count() > ASK_PREFIX_MAX_CHARS);
        assert!(full.chars().count() <= context_budget_chars("deepseek-flash"));
        assert!(ask_lecture_prefix(&db, "deepseek-flash", &vid)
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn a_lecture_with_no_transcript_has_no_prefix() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        sqlx::query("DELETE FROM transcripts WHERE video_id=?")
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(ask_lecture_prefix(&db, "m", &vid).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn a_long_lecture_falls_back_to_a_cached_digest() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        seed_long_transcript(&db, &vid, 500).await;
        let full = lecture_context(&db, &vid).await.unwrap();
        assert!(
            full.chars().count() > CONTEXT_BUDGET_CHARS,
            "这份讲稿要超预算才测得到分块提要"
        );
        let provider = Provider::Mock {
            canned: "要点：这一块讲了什么。".into(),
        };

        let first = budgeted_context(&db, &provider, "m", &vid, None)
            .await
            .unwrap();
        assert!(first.context.chars().count() < full.chars().count());
        // 指纹算在**原始讲稿**上：产物过期要跟字幕走，不跟我们内部的压缩结果走。
        assert_eq!(first.fingerprint, context_fingerprint(&full));

        // 第二次必须命中缓存：不缓存的话五个任务各压一轮，比原来更贵。
        let stored: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM transcript_digests WHERE video_id=?")
                .bind(&vid)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(stored, 1);
        let second = budgeted_context(&db, &provider, "m", &vid, None)
            .await
            .unwrap();
        assert_eq!(second.context, first.context);
    }

    fn failing_provider(permanent: bool, message: &str) -> Provider {
        Provider::Failing {
            permanent,
            message: message.into(),
            calls: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    #[tokio::test]
    async fn a_permanent_failure_is_not_retried() {
        // 真实遇到的：402 Insufficient Balance。退避重试是为网络抖动准备的，
        // 拿它去撞一个余额不足，只是让用户白等三轮，最后拿到同一句话。
        let provider = failing_provider(true, "OpenAI 402 Payment Required: Insufficient Balance");

        let error = digest_one_chunk(&provider, "m", "一块讲稿", false)
            .await
            .unwrap_err();

        assert!(error.is_permanent());
        assert_eq!(provider.call_count(), 1, "余额不足不该重试");
    }

    #[tokio::test]
    async fn a_transient_failure_still_gets_its_full_retry_budget() {
        // 反过来也要守住：别为了「失败快」把抖动重试一并砍掉——
        // 那正是「缺一块整份作废」赖以成立的前提。
        let provider = failing_provider(false, "OpenAI 503: upstream unavailable");

        let error = digest_one_chunk(&provider, "m", "一块讲稿", false)
            .await
            .unwrap_err();

        assert!(!error.is_permanent());
        assert_eq!(
            provider.call_count(),
            1 + DIGEST_CHUNK_BACKOFF_SECS.len(),
            "首次加上每一档退避，一次都不能少"
        );
    }

    #[tokio::test]
    async fn a_permanent_failure_stays_permanent_after_being_wrapped() {
        // build_digest 会给错误加一句「第几块失败、整份作废」。这层包装如果把分类
        // 丢了，流水线就看不出这是账号问题，会接着把剩下四个任务各撞一遍同样的 402。
        let (db, vid, _d) = seed_video_with_transcript().await;
        seed_long_transcript(&db, &vid, 500).await;
        let provider = failing_provider(true, "OpenAI 402 Payment Required: Insufficient Balance");

        let error = match budgeted_context(&db, &provider, "m", &vid, None).await {
            Err(error) => error,
            Ok(_) => panic!("每一块都失败，不该交付提要"),
        };

        assert!(error.to_string().contains("整份作废"), "说明文字要保留");
        assert!(error.is_permanent(), "包装之后仍然是「重试没用」");
    }

    #[tokio::test]
    async fn a_digest_missing_even_one_chunk_is_not_delivered() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        seed_long_transcript(&db, &vid, 500).await;
        // Mock 一律回空串：每一块都算失败。原来门槛是「八成成功即交付」，
        // 于是缺一整段内容的提要仍会被五个下游产物复用，界面上看不出来。
        let provider = Provider::Mock { canned: " ".into() };

        let result = budgeted_context(&db, &provider, "m", &vid, None).await;

        assert!(result.is_err(), "有块失败就该整份作废");
        let stored: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM transcript_digests WHERE video_id=?")
                .bind(&vid)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(stored, 0, "失败的提要不该落库，否则下次直接读到残缺版本");
    }

    #[tokio::test]
    async fn a_changed_transcript_invalidates_the_cached_digest() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        seed_long_transcript(&db, &vid, 500).await;
        let provider = Provider::Mock {
            canned: "旧提要".into(),
        };
        let before = budgeted_context(&db, &provider, "m", &vid, None)
            .await
            .unwrap();

        sqlx::query("UPDATE transcripts SET text=? WHERE video_id=? AND segment_idx=1")
            .bind("改过的一句")
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();

        let provider = Provider::Mock {
            canned: "新提要".into(),
        };
        let after = budgeted_context(&db, &provider, "m", &vid, None)
            .await
            .unwrap();
        assert_ne!(after.fingerprint, before.fingerprint);
        assert!(after.context.contains("新提要"), "指纹不匹配就该重做提要");
    }

    #[tokio::test]
    async fn editing_the_transcript_marks_the_products_stale() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let context = lecture_context(&db, &vid).await.unwrap();
        record_artifact_source(&db, &vid, "summary", &context_fingerprint(&context), None)
            .await
            .unwrap();
        record_artifact_source(&db, &vid, "quiz", &context_fingerprint(&context), None)
            .await
            .unwrap();

        // 讲稿没动：两份产物都还算数。
        assert!(stale_artifacts(&db, &vid).await.unwrap().is_empty());

        // 人工改了一句字幕（或重跑了 AI 纠错）。摘要和题库讲的还是旧稿的内容，
        // 界面上却看不出来——这正是要标出来的情况。
        sqlx::query("UPDATE transcripts SET text=? WHERE video_id=?")
            .bind("改过的一句")
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(
            stale_artifacts(&db, &vid).await.unwrap(),
            vec!["quiz".to_string(), "summary".to_string()]
        );

        // 重新生成其中一份：它回到最新，另一份仍然过期。
        let fresh = lecture_context(&db, &vid).await.unwrap();
        record_artifact_source(&db, &vid, "summary", &context_fingerprint(&fresh), None)
            .await
            .unwrap();
        assert_eq!(
            stale_artifacts(&db, &vid).await.unwrap(),
            vec!["quiz".to_string()]
        );
    }

    #[tokio::test]
    async fn a_mindmap_edited_while_the_model_was_writing_is_kept() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        // 还没有脑图：直接写进去。
        let before = mindmap_stamp(&db, &vid).await.unwrap();
        store_mindmap_if_unchanged(&db, &vid, "# 第一版", before)
            .await
            .unwrap();
        // 没人动过：新的换掉旧的。
        sqlx::query("UPDATE mindmaps SET generated_at=5 WHERE video_id=?")
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();
        let before = mindmap_stamp(&db, &vid).await.unwrap();
        store_mindmap_if_unchanged(&db, &vid, "# 第二版", before)
            .await
            .unwrap();
        // 请求发出去以后用户存了自己改的：留着用户的，报出来。
        for stale in [Some(5), None] {
            crate::commands::ai::save_mindmap(&db, &vid, "# 我改的")
                .await
                .unwrap();
            let error = store_mindmap_if_unchanged(&db, &vid, "# 第三版", stale)
                .await
                .unwrap_err();
            assert!(error.to_string().contains("已保留你改的"), "{error}");
            let kept: String =
                sqlx::query_scalar("SELECT markmap_md FROM mindmaps WHERE video_id=?")
                    .bind(&vid)
                    .fetch_one(&db.pool)
                    .await
                    .unwrap();
            assert_eq!(kept, "# 我改的");
        }
    }

    #[tokio::test]
    async fn slide_text_changes_also_make_the_products_stale() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let context = lecture_context(&db, &vid).await.unwrap();
        record_artifact_source(&db, &vid, "notes", &context_fingerprint(&context), None)
            .await
            .unwrap();

        // 课件页上认出来的板书文字本来就参与生成，补认了文字就等于换了讲稿。
        sqlx::query(
            "INSERT INTO slides(video_id,image_path,start_ms,end_ms,page_no,ocr_text)
             VALUES (?,?,0,NULL,0,?)",
        )
        .bind(&vid)
        .bind("/tmp/p0.jpg")
        .bind("贝叶斯定理")
        .execute(&db.pool)
        .await
        .unwrap();

        assert_eq!(
            stale_artifacts(&db, &vid).await.unwrap(),
            vec!["notes".to_string()]
        );
    }

    #[tokio::test]
    async fn products_without_a_recorded_source_are_not_flagged() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        // 这套记录上线之前生成的产物没有指纹：无从判断，就什么都不说，
        // 而不是把所有人的历史产物一律标成过期。
        assert!(stale_artifacts(&db, &vid).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn lecture_context_without_slides_is_plain_transcript() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        // 没提取课件的视频，上下文与从前完全一致（不含任何板书标记）。
        let context = lecture_context(&db, &vid).await.unwrap();
        assert_eq!(context, "[00:00] 讲解第一部分\n");
    }

    #[test]
    fn strips_json_fence() {
        assert_eq!(strip_code_fence("```json\n[1,2]\n```"), "[1,2]");
        assert_eq!(strip_code_fence("[3]"), "[3]");
    }

    #[test]
    fn markdown_artifacts_strip_language_fences_and_reject_empty_content() {
        assert_eq!(
            normalize_markdown_output("```markdown\n# 主题\n- 子节点\n```", "脑图").unwrap(),
            "# 主题\n- 子节点"
        );
        let code_block = "```python\nprint(1 + 1)\n```";
        assert_eq!(
            normalize_markdown_output(code_block, "笔记").unwrap(),
            code_block
        );
        assert!(normalize_markdown_output(" ```markdown\n  \n``` ", "摘要").is_err());
        assert!(normalize_markdown_output("###", "笔记").is_err());
    }
    #[test]
    fn puts_back_a_missing_closing_bracket() {
        let value: serde_json::Value =
            parse_lenient_json("```json\n[{\"a\": 1}, {\"a\": 2}\n```").unwrap();
        assert_eq!(value, serde_json::json!([{"a": 1}, {"a": 2}]));
        let value: serde_json::Value = parse_lenient_json(r#"{"a": [1, 2]"#).unwrap();
        assert_eq!(value, serde_json::json!({"a": [1, 2]}));
        // 断在一项中间的不算。
        assert!(from_unclosed::<serde_json::Value>(r#"[{"a": 1}, {"a""#).is_none());
        assert!(from_unclosed::<serde_json::Value>(r#"[{"a": 1}, {"a": 2"#).is_none());
    }

    #[test]
    fn repairs_broken_numbers_outside_strings() {
        // 线上见过「json error: invalid number」：前导零、+号、全角、mm:ss 写进 *_ms。
        let raw = "[{\"title\":\"第012讲 12:30 开始\",\"summary\":\"s\",\"start_ms\":012000,\"end_ms\":+30000},\n\
                   {\"title\":\"B\",\"summary\":\"\",\"start_ms\":01:30,\"end_ms\":１:02:03}]";
        let drafts = parse_chapters(raw).unwrap();
        assert_eq!(drafts[0].title, "第012讲 12:30 开始", "字符串里的数字不动");
        assert_eq!((drafts[0].start_ms, drafts[0].end_ms), (12_000, 30_000));
        assert_eq!((drafts[1].start_ms, drafts[1].end_ms), (90_000, 3_723_000));

        let v: serde_json::Value =
            parse_lenient_json(r#"{"a":.5,"b":12.,"c":-007,"d":0,"e":1e05,"at":12:30}"#).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"a":0.5,"b":12,"c":-7,"d":0,"e":1e5,"at":"12:30"})
        );
    }

    #[test]
    fn number_repair_keeps_valid_json_and_escapes_intact() {
        let valid = r#"[{"stem":"x \"01\" \\ y","n":0,"m":-0.25,"k":[1,2,3],"t":true,"z":null}]"#;
        assert_eq!(repair_json_numbers(valid), valid);
    }

    #[test]
    fn finds_the_json_between_explanations() {
        let raw = "好的，按 \\frac{a}{b} 的思路划分如下：\n\
                   [{\"title\":\"开场\",\"start_ms\":0,\"end_ms\":5000}]\n以上共 1 章，希望有帮助 {如有需要}";
        let drafts = parse_chapters(raw).unwrap();
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].end_ms, 5000);
    }

    fn scripted(replies: Vec<crate::llm::ChatResponse>) -> Provider {
        Provider::Scripted {
            steps: std::sync::Mutex::new(replies),
        }
    }

    fn reply(content: &str) -> crate::llm::ChatResponse {
        crate::llm::ChatResponse {
            content: content.into(),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn chapters_ask_the_model_to_fix_unparseable_output_once() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let good = r#"[{"title":"开场","summary":"导论","start_ms":0,"end_ms":5000}]"#;
        let provider = scripted(vec![reply("不是 JSON"), reply(good)]);
        let n = generate_chapters(&db, &provider, "m", &vid, None)
            .await
            .unwrap();
        assert_eq!(n, 1);

        let provider = scripted(vec![reply("不是 JSON"), reply("还不是"), reply(good)]);
        let err = generate_chapters(&db, &provider, "m", &vid, None)
            .await
            .unwrap_err();
        assert!(
            err.to_string().contains("格式不对"),
            "只改一次，两次都坏才报错：{err}"
        );
    }

    #[tokio::test]
    async fn truncated_output_fails_at_once_with_a_clear_reason() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let cut = crate::llm::ChatResponse {
            content: r#"[{"title":"开场","summary":"导"#.into(),
            truncated: true,
            ..Default::default()
        };
        let good = reply(r#"[{"title":"开场","summary":"","start_ms":0,"end_ms":5000}]"#);
        let provider = scripted(vec![cut, good]);
        let err = generate_chapters(&db, &provider, "m", &vid, None)
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::Permanent(_)), "{err:?}");
        assert!(err.to_string().contains("单次输出上限"), "{err}");
        let Provider::Scripted { steps } = &provider else {
            unreachable!()
        };
        assert_eq!(steps.lock().unwrap().len(), 1, "截断了不重问");
    }

    #[tokio::test]
    async fn given_chapters_keep_their_names_and_times_and_gain_a_sentence_each() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let chapters: Vec<ChapterDraft> = [("引入", 0, 2000), ("例题", 2000, 5000)]
            .map(|(title, start_ms, end_ms)| ChapterDraft {
                title: title.into(),
                summary: String::new(),
                start_ms,
                end_ms,
            })
            .into();
        let stored = || async {
            sqlx::query_as::<_, (String, String, i64)>(
                "SELECT title,summary,start_ms FROM chapters WHERE video_id=? ORDER BY order_index",
            )
            .bind(&vid)
            .fetch_all(&db.pool)
            .await
            .unwrap()
        };
        let row = |title: &str, summary: &str, at| (title.to_string(), summary.to_string(), at);
        store_given_chapters(&db, &vid, &chapters).await.unwrap();
        let bare = [row("引入", "", 0), row("例题", "", 2000)];
        assert_eq!(stored().await, bare);

        // 少一句：让它改一次，还是不对就留着原来的。
        let short = || reply(r#"["只有一句"]"#);
        let provider = scripted(vec![short(), short()]);
        let failed = describe_chapters(&db, &provider, "m", &vid, &chapters, None).await;
        assert!(failed.is_err());
        assert_eq!(stored().await, bare);

        let provider = scripted(vec![short(), reply(r#"["讲为什么要学 ","算一道题"]"#)]);
        describe_chapters(&db, &provider, "m", &vid, &chapters, None)
            .await
            .unwrap();
        assert_eq!(
            stored().await,
            [
                row("引入", "讲为什么要学", 0),
                row("例题", "算一道题", 2000)
            ]
        );
    }

    #[tokio::test]
    async fn chapters_retry_semantic_time_errors_once() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let overlapping = r#"[{"title":"A","start_ms":0,"end_ms":4000},
                            {"title":"B","start_ms":3000,"end_ms":5000}]"#;
        let valid = r#"[{"title":"A","start_ms":0,"end_ms":3000},
                      {"title":"B","start_ms":3000,"end_ms":5000}]"#;
        let provider = scripted(vec![reply(overlapping), reply(valid)]);
        let count = generate_chapters(&db, &provider, "m", &vid, None)
            .await
            .unwrap();
        assert_eq!(count, 2);
        let titles: Vec<String> =
            sqlx::query_scalar("SELECT title FROM chapters WHERE video_id=? ORDER BY order_index")
                .bind(&vid)
                .fetch_all(&db.pool)
                .await
                .unwrap();
        assert_eq!(titles, vec!["A", "B"]);
    }
    #[test]
    fn parses_chapters_array() {
        let c = r#"[{"title":"A","summary":"s","start_ms":0,"end_ms":1000}]"#;
        let drafts = parse_chapters(c).unwrap();
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0].title, "A");
    }

    #[test]
    fn chapter_validation_sorts_and_rejects_invalid_time_ranges() {
        let unordered = vec![
            ChapterDraft {
                title: "后半段".into(),
                summary: String::new(),
                start_ms: 2_000,
                end_ms: 4_000,
            },
            ChapterDraft {
                title: "前半段".into(),
                summary: String::new(),
                start_ms: 0,
                end_ms: 2_000,
            },
        ];
        let sorted = validate_chapter_drafts(&unordered, Some(4_000)).unwrap();
        assert_eq!(
            sorted
                .iter()
                .map(|item| item.title.as_str())
                .collect::<Vec<_>>(),
            vec!["前半段", "后半段"]
        );

        let overlap = vec![
            ChapterDraft {
                title: "A".into(),
                summary: String::new(),
                start_ms: 0,
                end_ms: 2_500,
            },
            ChapterDraft {
                title: "B".into(),
                summary: String::new(),
                start_ms: 2_000,
                end_ms: 3_000,
            },
        ];
        // 小的重叠和略超时长就地修掉：上一章截到下一章开始，最后一章截到时长。
        let fixed = validate_chapter_drafts(&overlap, Some(2_900)).unwrap();
        assert_eq!(
            fixed
                .iter()
                .map(|item| (item.start_ms, item.end_ms))
                .collect::<Vec<_>>(),
            vec![(0, 2_000), (2_000, 2_900)]
        );
        // 两章开头一样：截完是空区间，才算真错。
        let same_start = vec![
            ChapterDraft {
                title: "A".into(),
                summary: String::new(),
                start_ms: 1_000,
                end_ms: 2_000,
            },
            ChapterDraft {
                title: "B".into(),
                summary: String::new(),
                start_ms: 1_000,
                end_ms: 3_000,
            },
        ];
        assert!(validate_chapter_drafts(&same_start, Some(4_000)).is_err());

        let invalid_range = vec![ChapterDraft {
            title: "反向时间".into(),
            summary: String::new(),
            start_ms: 3_000,
            end_ms: 2_000,
        }];
        assert!(validate_chapter_drafts(&invalid_range, None).is_err());

        let out_of_bounds = vec![ChapterDraft {
            title: "超出时长".into(),
            summary: String::new(),
            start_ms: 4_000,
            end_ms: 4_500,
        }];
        assert!(validate_chapter_drafts(&out_of_bounds, Some(4_000)).is_err());

        let blank_title = vec![ChapterDraft {
            title: "  ".into(),
            summary: String::new(),
            start_ms: 0,
            end_ms: 1_000,
        }];
        assert!(validate_chapter_drafts(&blank_title, None).is_err());
    }
    #[test]
    fn validates_quiz_array() {
        assert!(validate_quiz_json(r#"{"not":"array"}"#).is_err());
        // 以前这条是 ok 的：只看顶层是不是数组，缺字段的题照样落库，
        // 前端拿到它就崩在 options.map / 空题干上。
        assert!(validate_quiz_json(r#"[{"stem":"q"}]"#).is_err());
    }

    #[test]
    fn malformed_questions_are_dropped_instead_of_crashing_the_panel() {
        let raw = r#"[
            {},
            {"type":"single","stem":null,"options":["a","b"],"answer":"a"},
            {"type":"single","stem":"选项写成了字符串","options":"a、b","answer":"a"},
            {"type":"single","stem":"只有一个选项","options":["a"],"answer":"a"},
            {"type":"single","stem":"没有答案","options":["a","b"]},
            {"type":"魔法","stem":"题型不认识","options":["a","b"],"answer":"a"},
            {"type":"single","stem":"好题一","options":["a","b"],"answer":"a","ref_ms":1200},
            {"type":"single","stem":"好题二","options":["c","d"],"answer":"d","ref_ms":1300},
            {"type":"judge","stem":"好题三","answer":true}
        ]"#;
        let out = validate_quiz_json(raw).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        let items = parsed.as_array().unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["stem"], "好题一");
        assert_eq!(items[0]["ref_ms"], 1200);
    }
    #[test]
    fn correction_and_short_answer_questions_are_kept_with_their_key_points() {
        let raw = r#"[
            {"type":"correct","stem":"学习率越大收敛越快。","answer":"学习率过大会震荡甚至发散。","key_points":["指出「越大越快」是错的","说出过大会震荡"],"ref_ms":430000},
            {"type":"short","stem":"为什么要做特征缩放？","answer":"让各维梯度尺度一致","options":["不该有"]},
            {"type":"correct","stem":"没有答案"}
        ]"#;
        let questions = validate_quiz(raw).unwrap();
        assert_eq!(questions.len(), 2, "缺答案的改错题丢掉");
        assert_eq!(questions[0].kind, QuizKind::Correct);
        assert_eq!(questions[0].key_points.as_ref().unwrap().len(), 2);
        assert_eq!(questions[1].kind, QuizKind::Short);
        assert!(questions[1].options.is_none(), "简答题不带选项");
        assert!(questions[1].key_points.is_none());
    }

    #[test]
    fn fill_questions_reuse_bililearn_answer_normalization_and_validation() {
        let raw = r#"[
            {"type":"fill","stem":"牛顿第二定律为 ____。","answer":["F=ma / F = ma"]},
            {"type":"blank","stem":"第一空 ____，第二空 ____。","answer":[["速度","v"],["加速度","a"]]},
            {"type":"cloze","stem":"三个空 ____ ____ ____","answer":"甲；乙；丙"},
            {"type":"fill","stem":"两个空 ____ ____","answer":"只有一个答案组"},
            {"type":"fill","stem":"没有空位","answer":"答案"},
            {"type":"fill","stem":"选项不应存在 ____","options":["A","B"],"answer":"A"}
        ]"#;
        let questions = validate_quiz(raw).unwrap();
        assert_eq!(questions.len(), 3);
        assert!(questions.iter().all(|q| q.kind == QuizKind::Fill));
        assert!(questions.iter().all(|q| q.options.is_none()));
        let serialized = serde_json::to_value(&questions).unwrap();
        assert_eq!(serialized[0]["answer"], "F=ma / F = ma");
        assert_eq!(serialized[1]["answer"], "速度 / v | 加速度 / a");
        assert_eq!(serialized[2]["answer"], "甲 | 乙 | 丙");
    }

    #[test]
    fn fill_answers_may_contain_a_bare_slash() {
        let raw = r#"[
            {"type":"fill","stem":"一半写作 ____。","answer":[["1/2"]]},
            {"type":"fill","stem":"速度单位 ____，路程单位 ____。","answer":"km/h / 千米每小时 | km／千米"}
        ]"#;
        let serialized = serde_json::to_value(validate_quiz(raw).unwrap()).unwrap();
        assert_eq!(serialized[0]["answer"], "1/2");
        assert_eq!(serialized[1]["answer"], "km/h / 千米每小时 | km / 千米");
    }

    #[test]
    fn option_notes_are_kept_only_when_they_line_up_with_the_options() {
        let raw = r#"[
            {"type":"single","stem":"q1","options":["a","b"],"answer":"a","option_notes":["对：……","错：……"]},
            {"type":"single","stem":"q2","options":["a","b","c"],"answer":"a","option_notes":["只有一句"]}
        ]"#;
        let questions = validate_quiz(raw).unwrap();
        assert_eq!(questions[0].option_notes.as_ref().unwrap().len(), 2);
        assert!(
            questions[1].option_notes.is_none(),
            "对不上的逐项解析不要，免得张冠李戴"
        );
    }

    #[test]
    fn a_quiz_with_nothing_usable_is_an_error_not_an_empty_panel() {
        // 全是坏题时报错，让上层保留上一次的题库，而不是把空数组写进去。
        assert!(validate_quiz_json(r#"[{},{"stem":"只有题干"}]"#).is_err());
        assert!(validate_quiz_json("[]").is_err());
    }

    #[test]
    fn judge_answers_written_as_text_are_normalized_to_booleans() {
        // 模型写「正确」「错误」比写 true/false 更常见；一律丢掉会白扔大半判断题。
        let out = validate_quiz_json(r#"[{"type":"judge","stem":"地球是圆的","answer":"正确"}]"#)
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed[0]["answer"], serde_json::Value::Bool(true));
        // 判断题不该带选项。
        assert!(parsed[0].get("options").is_none());

        let out = validate_quiz_json(r#"[{"type":"judge","stem":"x","answer":false}]"#).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed[0]["answer"], serde_json::Value::Bool(false));

        // 归不成布尔的判断题丢掉，否则前端答案栏显示空白。
        assert!(validate_quiz_json(r#"[{"type":"judge","stem":"x","answer":"也许"}]"#).is_err());
    }

    #[test]
    fn multi_answers_are_always_a_list_and_single_always_one_string() {
        let out = validate_quiz_json(
            r#"[{"type":"multi","stem":"多选","options":["a","b","c"],"answer":["a","c"]},
                {"type":"single","stem":"单选","options":["a","b"],"answer":["b"]}]"#,
        )
        .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed[0]["answer"], serde_json::json!(["a", "c"]));
        assert_eq!(parsed[1]["answer"], "b");
    }
    #[test]
    fn selection_answers_must_match_unique_options() {
        let invalid = [
            r#"[{"type":"single","stem":"未知答案","options":["a","b"],"answer":"c"}]"#,
            r#"[{"type":"single","stem":"多个答案","options":["a","b"],"answer":["a","b"]}]"#,
            r#"[{"type":"single","stem":"重复选项","options":["a","a"],"answer":"a"}]"#,
            r#"[{"type":"multi","stem":"多选少于两项","options":["a","b"],"answer":["a"]}]"#,
            r#"[{"type":"multi","stem":"答案不在选项","options":["a","b","c"],"answer":["a","d"]}]"#,
            r#"[{"type":"multi","stem":"重复答案","options":["a","b","c"],"answer":["a","a"]}]"#,
        ];
        for raw in invalid {
            assert!(validate_quiz(raw).is_err(), "should reject: {raw}");
        }
        let valid =
            r#"[{"type":"multi","stem":"有效多选","options":["a","b","c"],"answer":["a","c"]}]"#;
        assert_eq!(validate_quiz(valid).unwrap().len(), 1);
    }

    #[test]
    fn generated_quiz_requires_a_valid_ratio_but_no_minimum_count() {
        let three_valid = r#"[{"type":"judge","stem":"a","answer":true},
                              {"type":"judge","stem":"b","answer":false},
                              {"type":"judge","stem":"c","answer":true}]"#;
        assert!(validate_quiz_for_generation(three_valid, None).is_ok());
        // 只要两道、讲稿很短：少但都有效，照收。
        assert!(validate_quiz_for_generation(
            r#"[{"type":"judge","stem":"a","answer":true},{"type":"judge","stem":"b","answer":false}]"#,
            None
        )
        .is_ok());
        assert!(validate_quiz_for_generation("[{}]", None).is_err());
        let too_many_dropped = r#"[{"type":"judge","stem":"a","answer":true},
                                   {"type":"judge","stem":"b","answer":false},
                                   {"type":"judge","stem":"c","answer":true},{},{},{},{}]"#;
        assert!(validate_quiz_for_generation(too_many_dropped, None).is_err());
    }

    #[test]
    fn reasoning_skill_is_kept_only_when_known() {
        let raw = r#"[{"type":"judge","stem":"a","answer":true,"skill":" Predict "},
                      {"type":"judge","stem":"b","answer":false,"skill":"guess"},
                      {"type":"judge","stem":"c","answer":true}]"#;
        let questions = validate_quiz(raw).unwrap();
        let skills: Vec<_> = questions.iter().map(|q| q.skill.as_deref()).collect();
        assert_eq!(skills, vec![Some("predict"), None, None]);
        // 没有 skill 的题落库时不多出这个字段：老题库读回来照旧。
        let json = serde_json::to_value(&questions[2]).unwrap();
        assert!(json.get("skill").is_none());
    }

    #[test]
    fn quiz_reference_timestamp_must_fit_known_video_duration() {
        let raw = r#"[{"type":"judge","stem":"有引用","answer":true,"ref_ms":1001}]"#;
        let refs =
            |duration_ms| parse_and_validate_quiz(raw, duration_ms).unwrap().questions[0].ref_ms;
        assert_eq!(refs(Some(1_000)), None, "超出视频的时间不留");
        assert_eq!(refs(None), Some(1_001), "未知视频时长时保留非负时间戳");
        let valid = r#"[{"type":"judge","stem":"时间有效","answer":true,"ref_ms":1000},
                       {"type":"judge","stem":"二","answer":true},
                       {"type":"judge","stem":"三","answer":false}]"#;
        assert!(validate_quiz_for_generation(valid, Some(1_000)).is_ok());
    }

    #[test]
    fn quiz_array_is_found_even_when_prose_contains_other_brackets() {
        // 说明文字里先出现 [0,1] 这样的数组，也不能被当成题目列表。
        let raw = "下面是题目（出处区间 [0,1]）：\n\
                   [{\"type\":\"judge\",\"stem\":\"隐函数能反解出 y\",\"answer\":false,\"ref_ms\":\"00:36\"}]";
        let questions = validate_quiz(raw).unwrap();
        assert_eq!(questions.len(), 1);
        assert_eq!(questions[0].ref_ms, Some(36_000));
    }

    #[test]
    fn reference_times_written_as_strings_or_floats_are_accepted() {
        let raw = r#"[
            {"type":"judge","stem":"a","answer":true,"ref_ms":"00:36"},
            {"type":"judge","stem":"b","answer":false,"ref_ms":"36000"},
            {"type":"judge","stem":"c","answer":true,"ref_ms":36.0},
            {"type":"judge","stem":"d","answer":false,"ref_ms":"1:02:03"},
            {"type":"judge","stem":"e","answer":true,"ref_ms":"36s"}
        ]"#;
        let refs: Vec<_> = validate_quiz(raw)
            .unwrap()
            .iter()
            .map(|q| q.ref_ms)
            .collect();
        assert_eq!(
            refs,
            vec![
                Some(36_000),
                Some(36_000),
                Some(36),
                Some(3_723_000),
                Some(36_000)
            ]
        );
    }

    #[test]
    fn a_bad_reference_time_only_costs_the_jump() {
        // 一整套的时间都不对：区间、认不出的字、超出视频、负数。题目一道不少，只是不能跳转。
        let refs = [r#""01:13-01:20""#, r#""开头""#, "660000", "-1"];
        let set: Vec<String> = refs
            .iter()
            .map(|written| {
                format!(
                    r#"{{"type":"single","stem":"{}","options":["甲","乙"],"answer":"乙","ref_ms":{written}}}"#,
                    written.replace('"', "")
                )
            })
            .collect();
        let questions =
            validate_quiz_for_generation(&format!("[{}]", set.join(",")), Some(600_000)).unwrap();
        assert_eq!(questions.len(), refs.len());
        assert!(questions.iter().all(|question| question.ref_ms.is_none()));

        // 时间放过了，别的错照样拦，而且说的是真正的原因。
        let raw =
            r#"[{"type":"single","stem":"s","options":["甲","乙"],"answer":"丙","ref_ms":"开头"}]"#;
        let reason = validate_quiz_for_generation(raw, None)
            .unwrap_err()
            .to_string();
        assert!(reason.contains("answer 与 options 原文不一致"), "{reason}");
        assert!(!reason.contains("ref_ms"), "{reason}");

        // 单独校验一道（手动导入走这里）还是严格的。
        let item = serde_json::json!({"type":"judge","stem":"a","answer":true,"ref_ms":660_000});
        assert!(validate_question(&item, Some(600_000)).is_none());
        assert!(validate_question(&item, None).is_some());
    }

    #[test]
    fn selection_answers_may_use_letters_or_label_prefixed_options() {
        let raw = r#"[
            {"type":"single","stem":"s1","options":["A. \\(x=e^y\\)","B. \\(y=x\\)"],"answer":"A"},
            {"type":"multi","stem":"m1","options":["甲","乙","丙"],"answer":"A、C"},
            {"type":"multi","stem":"m2","options":["甲","乙","丙"],"answer":["A","C"]},
            {"type":"single","stem":"s2","options":["甲","乙"],"answer":"B"}
        ]"#;
        let json = serde_json::to_value(validate_quiz(raw).unwrap()).unwrap();
        assert_eq!(json[0]["answer"], "A. \\(x=e^y\\)");
        assert_eq!(json[1]["answer"], serde_json::json!(["甲", "丙"]));
        assert_eq!(json[2]["answer"], serde_json::json!(["甲", "丙"]));
        assert_eq!(json[3]["answer"], "乙");
    }

    #[test]
    fn quiz_kind_and_judge_answer_aliases_are_accepted() {
        let raw = r#"[
            {"type":"single_choice","stem":"a","options":["甲","乙"],"answer":"甲"},
            {"type":"判断题","stem":"b","answer":"√"},
            {"type":"fill_blank","stem":"c ____","answer":"丙"},
            {"type":"short_answer","stem":"d","answer":"丁"}
        ]"#;
        let questions = validate_quiz(raw).unwrap();
        let kinds: Vec<_> = questions.iter().map(|q| q.kind).collect();
        assert_eq!(
            kinds,
            vec![
                QuizKind::Single,
                QuizKind::Judge,
                QuizKind::Fill,
                QuizKind::Short
            ]
        );
        let json = serde_json::to_value(&questions).unwrap();
        assert_eq!(json[1]["answer"], true);
    }

    #[test]
    fn all_invalid_quiz_error_names_the_reason() {
        let raw =
            r#"[{"type":"single","stem":"a","options":["甲","乙"],"answer":"丙","ref_ms":1}]"#;
        let err = parse_and_validate_quiz(raw, None).unwrap_err().to_string();
        assert!(err.contains("第1题"), "{err}");
        assert!(err.contains("options 原文不一致"), "{err}");
    }
    /// 出一道选择题过校验：通过时返回（题型, 答案），没过时返回原因。
    fn picked(
        kind: &str,
        options: serde_json::Value,
        answer: serde_json::Value,
    ) -> Result<(QuizKind, serde_json::Value), &'static str> {
        validate_question_detailed(
            &serde_json::json!({"type": kind, "stem": "题", "options": options, "answer": answer}),
            None,
        )
        .map(|question| {
            (
                question.kind,
                serde_json::to_value(question.answer).unwrap(),
            )
        })
    }

    #[test]
    fn letter_answers_follow_the_label_written_on_the_option() {
        use serde_json::json;
        for (options, answer, expected) in [
            // 标号 B 的那项，不是内容写着 B 的那项。
            (json!(["A. O", "B. A", "C. B", "D. AB"]), "B", "B. A"),
            // 标号里没有的字母才当内容看。
            (json!(["A. O", "B. A", "C. B", "D. AB"]), "O", "A. O"),
            // 字母是物理量的名字，不是第几个。
            (json!(["C: 电容", "L: 电感", "R: 电阻"]), "C", "C: 电容"),
            // 标号没按先后排。
            (json!(["B. 乙", "A. 甲", "C. 丙"]), "A", "A. 甲"),
            (json!(["(A) 甲", "(B) 乙"]), "b", "(B) 乙"),
            (json!(["A. 甲", "B. 乙"]), "乙", "B. 乙"),
            (json!(["A.甲", "B.乙"]), "B. 乙", "B.乙"),
            (json!(["甲", "乙"]), "B、乙", "乙"),
        ] {
            assert_eq!(
                picked("single", options.clone(), json!(answer)),
                Ok((QuizKind::Single, json!(expected))),
                "{options} ← {answer}"
            );
        }
    }

    #[test]
    fn ambiguous_answers_are_rejected_instead_of_guessed() {
        use serde_json::json;
        for (options, answer) in [
            // 「A」是第一项还是「点 A」说不准。
            (json!(["点 B", "点 A", "点 C"]), "A"),
            (json!(["O 型", "A 型", "B 型", "AB 型"]), "B"),
            // 小写字母多半是变量名。
            (json!(["i", "j", "k"]), "a"),
            // 单选给了两个答案。
            (json!(["A", "B", "C", "D"]), "A、C"),
            // 开头的字母是内容，去掉就成了另一个说法。
            (json!(["p: 真", "p: 假"]), "q: 假"),
            // 标号和内容指的不是同一项。
            (json!(["甲", "乙"]), "A. 乙"),
            (json!(["A. 甲", "B. 乙"]), "A. 乙"),
            (json!(["A. 甲", "B. 乙"]), "C"),
        ] {
            assert_eq!(
                picked("single", options.clone(), json!(answer)),
                Err("answer 与 options 原文不一致"),
                "{options} ← {answer}"
            );
        }
    }

    #[test]
    fn one_multi_answer_is_not_split_into_letters() {
        use serde_json::json;
        let segments = json!(["A. AB", "B. BC", "C. CD", "D. DA"]);
        assert_eq!(
            picked("multi", segments.clone(), json!("BC")),
            Err("多选题 answer 少于两项")
        );
        assert_eq!(
            picked(
                "multi",
                json!(["线段 AB", "线段 BC", "线段 CD"]),
                json!("BC")
            ),
            Err("answer 与 options 原文不一致")
        );
        // 真写了几个标号的照旧拆开。
        for answer in [json!("BC"), json!("B、C"), json!(["B,C"]), json!("B C")] {
            assert_eq!(
                picked("multi", json!(["A. 甲", "B. 乙", "C. 丙"]), answer.clone()),
                Ok((QuizKind::Multi, json!(["B. 乙", "C. 丙"]))),
                "{answer}"
            );
        }
        assert_eq!(
            picked("multi", json!(["A", "B", "C"]), json!("A、C")),
            Ok((QuizKind::Multi, json!(["A", "C"])))
        );
        assert_eq!(
            picked("multi", json!(["甲", "乙", "丙"]), json!("甲、丙")),
            Ok((QuizKind::Multi, json!(["甲", "丙"])))
        );
    }

    #[test]
    fn multiple_choice_is_single_or_multi_by_the_number_of_answers() {
        use serde_json::json;
        let options = json!(["甲", "乙", "丙", "丁"]);
        for name in ["multiple_choice", "MultipleChoice", "multiple-choice"] {
            assert_eq!(
                picked(name, options.clone(), json!("甲")),
                Ok((QuizKind::Single, json!("甲"))),
                "{name}"
            );
            assert_eq!(
                picked(name, options.clone(), json!(["甲", "丙"])),
                Ok((QuizKind::Multi, json!(["甲", "丙"]))),
                "{name}"
            );
        }
        // 明说是多选的，只有一个答案照旧不收。
        assert_eq!(
            picked("multi", options, json!("甲")),
            Err("多选题 answer 少于两项")
        );
    }

    #[test]
    fn reference_times_copied_with_brackets_or_written_in_seconds_are_converted() {
        for (written, expected) in [
            (r#""[01:13]""#, 73_000),
            (r#""01：13""#, 73_000),
            (r#""[1:02:03]""#, 3_723_000),
            // 没加引号，整份 JSON 要先修一遍。
            ("[01:13]", 73_000),
            // 毫秒不会带小数，带小数的是秒。
            ("73.5", 73_500),
            (r#""73.5""#, 73_500),
            ("36000.0", 36_000),
            (r#""36000.0""#, 36_000),
        ] {
            let raw =
                format!(r#"[{{"type":"judge","stem":"a","answer":true,"ref_ms":{written}}}]"#);
            let questions = validate_quiz(&raw).unwrap();
            assert_eq!(questions[0].ref_ms, Some(expected), "{written}");
        }
        for written in [r#""[]""#, "[1000, 2000]", r#""开头""#] {
            let raw =
                format!(r#"[{{"type":"judge","stem":"a","answer":true,"ref_ms":{written}}}]"#);
            assert_eq!(validate_quiz(&raw).unwrap()[0].ref_ms, None, "{written}");
        }
    }

    #[test]
    fn the_quality_gate_says_what_is_wrong_with_each_question() {
        let bad = r#"{"type":"single","stem":"s","options":["甲","乙"],"answer":"丙"}"#;
        let good = r#"{"type":"judge","stem":"j","answer":true}"#;
        let raw = format!("[{good},{good},{bad},{bad},{bad},{bad}]");
        let reason = validate_quiz_for_generation(&raw, None)
            .unwrap_err()
            .to_string();
        assert!(reason.contains("2/6"), "{reason}");
        assert!(
            reason.contains("第3题：answer 与 options 原文不一致"),
            "{reason}"
        );
        assert!(reason.contains("等 4 道"), "{reason}");
    }

    #[test]
    fn a_lone_question_object_is_one_question() {
        let raw = r#"{"type":"single","stem":"s","options":["甲","乙"],"answer":"甲"}"#;
        assert_eq!(validate_quiz(raw).unwrap().len(), 1);
        // 外面包了一层的，取里面那组题。
        let raw = r#"{"type":"quiz","questions":[{"type":"judge","stem":"a","answer":true}]}"#;
        assert_eq!(validate_quiz(raw).unwrap().len(), 1);
    }

    #[test]
    fn broken_json_reports_where_it_broke_instead_of_grading_an_option_list() {
        // 引号没转义；第一道题的 options 单独读得通，不能拿它当题目。
        let raw = r#"[{"type":"single","stem":"s","options":["甲","乙"],"answer":"甲"},
                      {"type":"judge","stem":"他说"对"吗","answer":true}]"#;
        let reason = validate_quiz(raw).unwrap_err().to_string();
        assert!(reason.contains("line 2 column"), "{reason}");
        assert!(!reason.contains("缺 type"), "{reason}");
        // 编程题的测试也是对象数组，同样不是题目。
        let raw =
            r#"[{"type":"code","stem":"说"对"","code":{"tests":[{"call":"f(1)","expect":"2"}]}}]"#;
        let reason = validate_quiz(raw).unwrap_err().to_string();
        assert!(reason.contains("line 1 column"), "{reason}");
        // JSON 没坏、只是没有题。
        let reason = validate_quiz(r#"{"error":"讲稿太短"}"#)
            .unwrap_err()
            .to_string();
        assert_eq!(reason, "模型输出里找不到题目 JSON 数组");
    }

    #[test]
    fn latex_commands_that_look_like_json_escapes_survive() {
        // 严格解析能过，但 \f、\t、\n、\r、\b 会被吃成控制字符。
        let raw = r#"{"stem":"计算 \(\frac{1}{2}\times 4\)，\theta 与 \nabla f、\rho、\beta、\underline{x}","note":"第一行\n第二行\t缩进","esc":"已转义 \\frac 和 \u4e2d"}"#;
        let value: serde_json::Value = parse_lenient_json(raw).unwrap();
        assert_eq!(
            value["stem"],
            r"计算 \(\frac{1}{2}\times 4\)，\theta 与 \nabla f、\rho、\beta、\underline{x}"
        );
        // 真正的换行、制表符、已经转义好的反斜杠和 \u 转义不受影响。
        assert_eq!(value["note"], "第一行\n第二行\t缩进");
        assert_eq!(value["esc"], r"已转义 \frac 和 中");
    }

    #[test]
    fn plain_newlines_before_words_are_not_mistaken_for_latex() {
        // 换行 / 制表符后面紧跟普通单词：不是 LaTeX，不改。
        let raw = r#"{"a":"one\ntwo\nto do\tfour\rest"}"#;
        assert!(matches!(
            escape_latex_commands(raw),
            std::borrow::Cow::Borrowed(_)
        ));
        let value: serde_json::Value = parse_lenient_json(raw).unwrap();
        assert_eq!(value["a"], "one\ntwo\nto do\tfour\rest");
        // 已经转义好的反斜杠和引号成对跳过，不会把后面的字母当成命令开头。
        assert!(matches!(
            escape_latex_commands(r#"{"a":"\\frac \\times \"q\""}"#),
            std::borrow::Cow::Borrowed(_)
        ));
    }

    #[test]
    fn quiz_and_chapters_tolerate_unescaped_latex_backslashes() {
        // 题干里含未转义的 LaTeX 反斜杠，严格 JSON 会失败，宽松解析应修复。
        let quiz =
            r#"[{"type":"single","stem":"求 \(v^2\) 的值","options":["1","2"],"answer":"1"}]"#;
        assert!(validate_quiz_json(quiz).is_ok());
        let chapters =
            r#"[{"title":"速度变换 \(v_x'\)","summary":"s","start_ms":0,"end_ms":1000}]"#;
        let drafts = parse_chapters(chapters).unwrap();
        assert_eq!(drafts.len(), 1);
        assert!(drafts[0].title.contains(r"\(v_x'\)"));
    }

    #[tokio::test]
    async fn transcript_text_formats_timestamps() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let t = transcript_text(&db, &vid).await.unwrap();
        assert!(t.starts_with("[00:00] 讲解第一部分"));
    }

    #[tokio::test]
    async fn generate_chapters_with_mock_stores_rows() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let provider = Provider::Mock {
            canned: r#"[{"title":"开场","summary":"导论","start_ms":0,"end_ms":5000}]"#.into(),
        };
        let n = generate_chapters(&db, &provider, "m", &vid, None)
            .await
            .unwrap();
        assert_eq!(n, 1);
        let count: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM chapters WHERE video_id=?")
            .bind(&vid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(count.0, 1);
    }

    #[tokio::test]
    async fn empty_chapter_result_keeps_existing_chapters() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let old = vec![ChapterDraft {
            title: "old".into(),
            summary: "kept".into(),
            start_ms: 0,
            end_ms: 1_000,
        }];
        store_chapters(&db, &vid, &old).await.unwrap();

        assert!(store_chapters(&db, &vid, &[]).await.is_err());

        let titles: Vec<String> =
            sqlx::query_scalar("SELECT title FROM chapters WHERE video_id=? ORDER BY order_index")
                .bind(&vid)
                .fetch_all(&db.pool)
                .await
                .unwrap();
        assert_eq!(titles, vec!["old"]);
    }

    #[tokio::test]
    async fn invalid_chapter_replacement_keeps_existing_chapters() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        sqlx::query("UPDATE videos SET duration_ms=5000 WHERE id=?")
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();
        let old = vec![ChapterDraft {
            title: "old".into(),
            summary: "kept".into(),
            start_ms: 0,
            end_ms: 1_000,
        }];
        store_chapters(&db, &vid, &old).await.unwrap();
        let invalid = vec![ChapterDraft {
            title: "整章都在视频之后".into(),
            summary: String::new(),
            start_ms: 5_000,
            end_ms: 6_000,
        }];
        assert!(store_chapters(&db, &vid, &invalid).await.is_err());
        let titles: Vec<String> =
            sqlx::query_scalar("SELECT title FROM chapters WHERE video_id=? ORDER BY order_index")
                .bind(&vid)
                .fetch_all(&db.pool)
                .await
                .unwrap();
        assert_eq!(titles, vec!["old"]);
    }
    #[tokio::test]
    async fn chapter_replacement_rolls_back_when_an_insert_fails() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let old = vec![ChapterDraft {
            title: "old".into(),
            summary: "kept".into(),
            start_ms: 0,
            end_ms: 1_000,
        }];
        store_chapters(&db, &vid, &old).await.unwrap();
        sqlx::query(
            "CREATE TRIGGER fail_second_chapter BEFORE INSERT ON chapters
             WHEN NEW.order_index=1 BEGIN SELECT RAISE(ABORT, 'test failure'); END",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        let replacement = vec![
            ChapterDraft {
                title: "new one".into(),
                summary: String::new(),
                start_ms: 0,
                end_ms: 1_000,
            },
            ChapterDraft {
                title: "new two".into(),
                summary: String::new(),
                start_ms: 1_000,
                end_ms: 2_000,
            },
        ];

        assert!(store_chapters(&db, &vid, &replacement).await.is_err());

        let titles: Vec<String> =
            sqlx::query_scalar("SELECT title FROM chapters WHERE video_id=? ORDER BY order_index")
                .bind(&vid)
                .fetch_all(&db.pool)
                .await
                .unwrap();
        assert_eq!(titles, vec!["old"]);
    }

    #[tokio::test]
    async fn generate_reports_phase_progress() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(f64, String)>::new()));
        let sink = {
            let seen = std::sync::Arc::clone(&seen);
            move |at: f64, message: &str| {
                seen.lock().unwrap().push((at, message.to_string()));
            }
        };

        generate_summary(
            &db,
            &Provider::Mock {
                canned: "# 摘要".into(),
            },
            "m",
            &vid,
            Some(&sink),
        )
        .await
        .unwrap();

        let seen = seen.lock().unwrap().clone();
        // 单次模型调用切不出内部进度，但进度条至少要在几个阶段之间动过——
        // 此前它整段停在 0.1「生成中」，长视频上和卡死无从分辨。
        assert!(seen.len() >= 3, "阶段太少，实际 {seen:?}");
        assert!(
            seen.windows(2).all(|pair| pair[0].0 <= pair[1].0),
            "进度不能倒退，实际 {seen:?}"
        );
        assert!(
            seen.iter().any(|(_, message)| message.contains("请求模型")),
            "要说清正在等模型，实际 {seen:?}"
        );
        assert!(
            seen.last().unwrap().0 > 0.5,
            "写库那一步该到后段，实际 {seen:?}"
        );
    }

    fn recording_sink() -> (
        std::sync::Arc<std::sync::Mutex<Vec<(f64, String)>>>,
        impl Fn(f64, &str) + Send + Sync,
    ) {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(f64, String)>::new()));
        let sink = {
            let seen = std::sync::Arc::clone(&seen);
            move |at: f64, message: &str| {
                seen.lock().unwrap().push((at, message.to_string()));
            }
        };
        (seen, sink)
    }

    #[tokio::test]
    async fn creep_while_inches_forward_until_the_work_returns() {
        let (seen, sink) = recording_sink();

        let output = creep_while(
            async {
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                "识别结果"
            },
            Some(&sink),
            std::time::Duration::from_secs(3),
            "云端识别中（阿里云 paraformer-v2）",
        )
        .await;
        let reported = seen.lock().unwrap().len();
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;

        assert_eq!(output, "识别结果");
        let seen = seen.lock().unwrap().clone();
        // 三秒爬满、等了 0.2 秒：该报过好几次，都是一小截，而且只进不退。
        assert!(seen.len() >= 3, "等的时候该一直往前爬，实际 {seen:?}");
        assert!(
            seen.windows(2).all(|pair| pair[0].0 < pair[1].0),
            "进度不能倒退，实际 {seen:?}"
        );
        assert!(
            seen.iter().all(|(at, _)| *at > 0.0 && *at < 0.2),
            "实际 {seen:?}"
        );
        assert!(seen
            .iter()
            .all(|(_, message)| message == "云端识别中（阿里云 paraformer-v2）"));
        assert_eq!(seen.len(), reported, "调用返回后不能再报");
    }

    #[tokio::test]
    async fn creep_while_stops_at_full_and_keeps_waiting() {
        let (seen, sink) = recording_sink();

        let output = creep_while(
            async {
                tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                7
            },
            Some(&sink),
            std::time::Duration::from_millis(120),
            "云端识别中（火山引擎）",
        )
        .await;

        // 调用还没回来，爬满就停：不越过 1，也不在满格上一直重复报。
        assert_eq!(output, 7);
        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen.last().map(|(at, _)| *at), Some(1.0), "实际 {seen:?}");
        assert_eq!(
            seen.iter().filter(|(at, _)| *at >= 1.0).count(),
            1,
            "实际 {seen:?}"
        );
    }

    #[tokio::test]
    async fn generate_quiz_and_mindmap_and_notes_persist() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        generate_quiz(
            &db,
            &Provider::Mock {
                canned: r#"[{"type":"judge","stem":"q1","answer":true},
                            {"type":"judge","stem":"q2","answer":false},
                            {"type":"judge","stem":"q3","answer":true}]"#
                    .into(),
            },
            "m",
            &vid,
            None,
        )
        .await
        .unwrap();
        generate_mindmap(
            &db,
            &Provider::Mock {
                canned: "# 主题\n- 点".into(),
            },
            "m",
            &vid,
            None,
        )
        .await
        .unwrap();
        generate_notes(
            &db,
            &Provider::Mock {
                canned: "# 笔记\n- 要点 [00:00]".into(),
            },
            "m",
            &vid,
            None,
        )
        .await
        .unwrap();
        let q: (String,) = sqlx::query_as("SELECT questions_json FROM quizzes WHERE video_id=?")
            .bind(&vid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert!(q.0.contains("judge"));
        let m: (String,) = sqlx::query_as("SELECT markmap_md FROM mindmaps WHERE video_id=?")
            .bind(&vid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert!(m.0.contains("主题"));
        let n: (String,) = sqlx::query_as("SELECT content_md FROM notes WHERE video_id=?")
            .bind(&vid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert!(n.0.contains("要点"));
    }

    #[tokio::test]
    async fn invalid_generated_quiz_keeps_the_previous_question_set() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let previous = r#"[{"type":"judge","stem":"旧题","answer":true}]"#;
        sqlx::query("INSERT INTO quizzes(video_id,questions_json,generated_at) VALUES (?,?,?)")
            .bind(&vid)
            .bind(previous)
            .bind(1_i64)
            .execute(&db.pool)
            .await
            .unwrap();

        let invalid = Provider::Mock {
            // 一道好题、两道坏题：坏题过半，整轮输出靠不住。
            canned: r#"[{"type":"judge","stem":"新题","answer":true},{},{"stem":"缺答案"}]"#.into(),
        };
        assert!(generate_quiz(&db, &invalid, "m", &vid, None).await.is_err());

        let stored: (String,) =
            sqlx::query_as("SELECT questions_json FROM quizzes WHERE video_id=?")
                .bind(&vid)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(stored.0, previous);
    }
    #[tokio::test]
    async fn invalid_markdown_generation_preserves_existing_artifacts() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        sqlx::query("INSERT INTO summaries(video_id,content_md,generated_at) VALUES (?,?,?)")
            .bind(&vid)
            .bind("# 旧摘要")
            .bind(1_i64)
            .execute(&db.pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO mindmaps(video_id,markmap_md,generated_at) VALUES (?,?,?)")
            .bind(&vid)
            .bind("# 旧脑图\n- 保留")
            .bind(1_i64)
            .execute(&db.pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO notes(video_id,content_md,ai_generated_at) VALUES (?,?,?)")
            .bind(&vid)
            .bind("# 旧笔记")
            .bind(1_i64)
            .execute(&db.pool)
            .await
            .unwrap();

        let truncated = crate::llm::ChatResponse {
            content: "# 新摘要".into(),
            truncated: true,
            ..Default::default()
        };
        let error = generate_summary(&db, &scripted(vec![truncated]), "m", &vid, None)
            .await
            .unwrap_err();
        assert!(matches!(error, AppError::Permanent(_)));

        let blank = Provider::Mock {
            canned: "```markdown\n  \n```".into(),
        };
        assert!(generate_mindmap(&db, &blank, "m", &vid, None)
            .await
            .is_err());
        assert!(generate_notes(&db, &blank, "m", &vid, None).await.is_err());

        let summary: (String,) =
            sqlx::query_as("SELECT content_md FROM summaries WHERE video_id=?")
                .bind(&vid)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        let mindmap: (String,) = sqlx::query_as("SELECT markmap_md FROM mindmaps WHERE video_id=?")
            .bind(&vid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        let notes: (String,) = sqlx::query_as("SELECT content_md FROM notes WHERE video_id=?")
            .bind(&vid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(summary.0, "# 旧摘要");
        assert_eq!(mindmap.0, "# 旧脑图\n- 保留");
        assert_eq!(notes.0, "# 旧笔记");
    }
    #[tokio::test]
    async fn regenerating_notes_clears_user_edited_json() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        // 模拟用户编辑（含「删空」）后保存的 content_json。
        sqlx::query("INSERT INTO notes(video_id,content_json,user_edited_at) VALUES (?,?,?)")
            .bind(&vid)
            .bind(r#"{"type":"doc","content":[{"type":"paragraph"}]}"#)
            .bind(1_000_i64)
            .execute(&db.pool)
            .await
            .unwrap();
        generate_notes(
            &db,
            &Provider::Mock {
                canned: "# 新笔记\n- 重新生成的要点".into(),
            },
            "m",
            &vid,
            None,
        )
        .await
        .unwrap();
        // 重新生成后 content_json 必须被清空，否则会盖住新的 content_md。
        let row: (Option<String>, Option<String>, Option<i64>) = sqlx::query_as(
            "SELECT content_json, content_md, user_edited_at FROM notes WHERE video_id=?",
        )
        .bind(&vid)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert!(
            row.0.is_none(),
            "content_json should be cleared on regenerate"
        );
        assert!(row.1.unwrap().contains("重新生成的要点"));
        assert_eq!(row.2, Some(1_000), "原有的人工编辑时钟不应被伪造成新编辑");
    }

    #[tokio::test]
    async fn concurrent_manual_note_edit_wins_over_a_stale_generation() {
        let (db, vid, _d) = seed_video_with_transcript().await;
        let original = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"请求开始前"}]}]}"#;
        let manual = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"生成期间的人工修改"}]}]}"#;
        sqlx::query(
            "INSERT INTO notes(video_id,content_json,content_md,user_edited_at) VALUES (?,?,?,?)",
        )
        .bind(&vid)
        .bind(original)
        .bind("# 上一版 AI 笔记")
        .bind(1_000_i64)
        .execute(&db.pool)
        .await
        .unwrap();
        let request_snapshot = capture_notes_edit_snapshot(&db, &vid).await.unwrap();

        // 模型请求在外部运行时，用户又保存了新文档。
        sqlx::query("UPDATE notes SET content_json=?,user_edited_at=? WHERE video_id=?")
            .bind(manual)
            .bind(2_000_i64)
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();

        let error = store_generated_notes_if_unchanged(
            &db,
            &vid,
            "# 已经过期的生成结果",
            &request_snapshot,
            3_000,
        )
        .await
        .unwrap_err();

        assert!(error.to_string().contains("已保留新的人工编辑"));
        let row: (Option<String>, Option<String>, Option<i64>) = sqlx::query_as(
            "SELECT content_json,content_md,user_edited_at FROM notes WHERE video_id=?",
        )
        .bind(&vid)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(row.0.as_deref(), Some(manual));
        assert_eq!(row.1.as_deref(), Some("# 上一版 AI 笔记"));
        assert_eq!(row.2, Some(2_000));
    }
}
