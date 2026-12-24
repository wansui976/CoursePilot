//! 「跟着敲」：把课上出现过的代码从课件里拿出来。
//!
//! 1. 本机先挑：课件识别出的文字里有几行像代码的那些页（[`code_pages`]，不花钱）。
//! 2. 老师边讲边敲，同一段代码会截成好几页，只有后面多了几行：并成一处，只留写得最全的那页。
//! 3. 每处请能看图的模型照着截图抄一遍（[`transcribe`]）——本地 OCR 会把缩进丢掉。没配能看图的
//!    模型、或那一页没抄成，退回识别出的文字，标成「缩进可能不对」。
//! 4. 抄回来的再对一遍：后一段包住前一段的只留后一段，滚动屏幕截成两截的接起来（[`join`]）。

use std::path::Path;

use base64::{engine::general_purpose, Engine as _};

use crate::error::{AppError, AppResult};
use crate::llm::{ChatMessage, ChatRequest, Provider};

/// 一段代码最长这么多字；再长多半是模型停不下来。
const MAX_CHARS: usize = 12_000;
/// 至少两行才值得跟着敲。
const MIN_LINES: usize = 2;
/// 往回看几处：中间插了一页讲解，回来接着写的还是那一段。
const LOOK_BACK: usize = 3;
/// 短的那段里有这么多行在长的那段里，就是同一段代码。识别出的字会错，比抄回来的松。
const SAME_PAGE: f64 = 0.7;
const SAME_CODE: f64 = 0.9;
/// 前一段的末尾和后一段的开头有这么多行一样，就是滚动屏幕截成了两截。
const MIN_OVERLAP: usize = 3;

/// 识别过文字的一页课件。
#[derive(Debug, Clone, PartialEq, sqlx::FromRow)]
pub struct Page {
    pub start_ms: i64,
    pub end_ms: Option<i64>,
    pub image_path: String,
    pub ocr_text: String,
}

/// 一段代码。
#[derive(Debug, Clone, PartialEq)]
pub struct Snippet {
    pub start_ms: i64,
    pub end_ms: i64,
    /// Markdown 围栏上的语言名，认不出是空的。
    pub lang: String,
    pub code: String,
    /// 能看图的模型照着抄的；否则是识别出的文字，缩进可能不对。
    pub vision: bool,
}

// ---------- 哪几页有代码 ----------

#[derive(Debug, Clone, Copy, PartialEq)]
enum LineKind {
    /// 一看就是代码：`def f(x):`、`#include <stdio.h>`、`SELECT * FROM t`。
    Strong,
    /// 像代码，但公式、英文句子也可能长这样：`x = f(1)`、`return x`、`}`。
    Weak,
    Other,
}

fn is_cjk(ch: char) -> bool {
    ('\u{3400}'..='\u{9FFF}').contains(&ch)
}

/// 命令行里一句 SQL 接着写的那几行：前面的 `->` 常被认成一横。
fn sql_continues(text: &str) -> Option<&str> {
    let rest = ["->", "—>", "—", "一"]
        .iter()
        .find_map(|arrow| text.strip_prefix(arrow))?
        .trim_start();
    let word = rest
        .split(|ch: char| !ch.is_ascii_alphabetic())
        .next()?
        .to_ascii_lowercase();
    [
        "from", "where", "group", "order", "having", "limit", "join", "left", "inner", "on", "and",
        "set", "values",
    ]
    .contains(&word.as_str())
    .then_some(rest)
}

/// 交互式命令行里敲的那一行：`>>> f(1)`、`mysql> SELECT …`；返回提示符后面的。
fn typed_at_prompt(text: &str) -> Option<&str> {
    let text = text.trim_start();
    [">>>", "mysql>", "sqlite>"]
        .iter()
        .find_map(|prompt| text.strip_prefix(prompt))
        .map(str::trim_start)
}

/// 识别出的一行收拾一下：全角标点换半角，去掉编辑器的行号和 `>>>` 这类提示符。
fn tidy(line: &str) -> String {
    let half: String = line
        .chars()
        .map(|ch| match ch {
            '（' => '(',
            '）' => ')',
            '：' => ':',
            '；' => ';',
            '，' => ',',
            '｛' => '{',
            '｝' => '}',
            '［' => '[',
            '］' => ']',
            '＝' => '=',
            '“' | '”' => '"',
            '‘' | '’' => '\'',
            other => other,
        })
        .collect();
    let text = half.trim();
    let text = typed_at_prompt(text)
        .or_else(|| sql_continues(text))
        .unwrap_or(text);
    let rest = text.trim_start_matches(|ch: char| ch.is_ascii_digit());
    let digits = text.len() - rest.len();
    // 「12  def f(x):」去掉 12；「1. 导入模块」「3 + 4」不动。
    if (1..=4).contains(&digits) && rest.starts_with([' ', '\t', '|']) {
        let code = rest.trim_start_matches([' ', '\t', '|']);
        let tag = code.strip_prefix('<').is_some_and(|rest| {
            rest.starts_with(|ch: char| ch.is_ascii_alphabetic() || "/!".contains(ch))
        });
        if tag
            || code.starts_with(|ch: char| ch.is_ascii_alphabetic() || "_#/@}{)]\"'".contains(ch))
        {
            return code.to_string();
        }
    }
    text.to_string()
}

/// 去掉字符串里的内容和注释：里面写中文很平常，不能因此说这行不是代码。
fn bare(line: &str) -> String {
    let mut out = String::new();
    let mut quote: Option<char> = None;
    let mut chars = line.chars().peekable();
    while let Some(ch) = chars.next() {
        match quote {
            Some(open) => {
                if ch == '\\' {
                    chars.next();
                } else if ch == open {
                    quote = None;
                    out.push(ch);
                }
            }
            None => match ch {
                '"' | '\'' => {
                    quote = Some(ch);
                    out.push(ch);
                }
                '#' if !line.trim_start().starts_with("#include")
                    && !line.trim_start().starts_with("#define") =>
                {
                    break;
                }
                '/' if matches!(chars.peek(), Some('/') | Some('*')) => break,
                '-' if chars.peek() == Some(&'-') && out.ends_with(' ') => break,
                _ => out.push(ch),
            },
        }
    }
    out.trim().to_string()
}

fn is_comment(line: &str) -> bool {
    ["#", "//", "/*", "*", "--"]
        .iter()
        .any(|mark| line.starts_with(mark))
}

/// `a.b.c`、`xs[0]`：能放在等号左边的东西。
fn is_target(text: &str) -> bool {
    let text = text.trim();
    text.starts_with(|ch: char| ch.is_ascii_alphabetic() || ch == '_')
        && text
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || "_.[]'\", *&<>:".contains(ch))
        && text.split_whitespace().count() <= 3
}

fn is_call(text: &str) -> bool {
    let text = text.trim_end_matches(';').trim_end();
    let Some(open) = text.find('(') else {
        return false;
    };
    open > 0
        && text.ends_with(')')
        && text[..open]
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || "_.:".contains(ch))
        && text.starts_with(|ch: char| ch.is_ascii_alphabetic() || ch == '_')
}

fn starts_with_any(text: &str, heads: &[&str]) -> bool {
    heads.iter().any(|head| text.starts_with(head))
}

/// `return x`、单独一个 `break`：英文句子也会用这几个词开头，后面得像代码。
fn is_jump(code: &str) -> bool {
    let line = code.trim_end_matches(';').trim_end();
    if ["return", "break", "continue", "pass"].contains(&line) {
        return true;
    }
    ["return ", "yield ", "raise "]
        .iter()
        .find_map(|word| line.strip_prefix(word))
        .is_some_and(|rest| {
            !rest.trim().contains(' ') || rest.contains(|ch: char| "()[]{}<>=+*/%_\"'".contains(ch))
        })
}

/// `<div class="box">你好</div>`：整行是标签。只有开头或收尾一个标签的算「像」。
fn markup_kind(code: &str) -> Option<LineKind> {
    let inner = code.strip_prefix('<')?.strip_suffix('>')?;
    if !inner.starts_with(|ch: char| ch.is_ascii_alphabetic() || ch == '/' || ch == '!') {
        return None;
    }
    let sure = inner.to_ascii_lowercase().starts_with("!doctype")
        || inner.contains("</")
        || inner.contains("=\"")
        || inner.contains("='");
    Some(if sure {
        LineKind::Strong
    } else {
        LineKind::Weak
    })
}

fn line_kind(line: &str) -> LineKind {
    let code = bare(&tidy(line));
    if let Some(kind) = markup_kind(&code) {
        return kind;
    }
    if code.is_empty() || code.chars().any(is_cjk) {
        return LineKind::Other;
    }
    if typed_at_prompt(line).is_some() {
        return LineKind::Strong;
    }
    let lower = code.to_ascii_lowercase();
    let words = code.split_whitespace().count();
    let continued = sql_continues(line.trim()).is_some();
    // 光一句 `import os`：讲贸易的课也写 import quotas，只能算「像」。
    let bare_import = code.starts_with("import ") && words == 2 && !code.contains(['.', '/', ';']);

    let block_head = code.ends_with(':') && !code.ends_with("::");
    let python = (starts_with_any(&code, &["def ", "async def ", "class "])
        && (code.contains('(') || block_head))
        || (block_head
            && (code.starts_with("for ") && code.contains(" in ")
                || starts_with_any(&code, &["while ", "if ", "elif ", "with ", "except"])
                    && code.contains(|ch: char| "=<>()._[]".contains(ch))
                || ["else:", "try:", "finally:"].contains(&code.as_str())))
        || (code.starts_with("import ") && words <= 4 && !code.ends_with('.') && !bare_import)
        || (code.starts_with("from ") && code.contains(" import "));
    let braces = starts_with_any(
        &code,
        &["for (", "for(", "while (", "while(", "if (", "if("],
    ) && (code.ends_with('{') || code.ends_with(';') || code.ends_with(')'))
        || starts_with_any(&code, &["} else", "}else", "do {", "#include", "#define"])
        || starts_with_any(
            &code,
            &[
                "public ",
                "private ",
                "protected ",
                "static ",
                "void ",
                "int main",
            ],
        ) && code.contains(|ch: char| "(;{=".contains(ch))
        || starts_with_any(
            &code,
            &["function ", "async function ", "func ", "fn ", "export "],
        ) && code.contains(|ch: char| "({".contains(ch))
        || starts_with_any(&code, &["const ", "let ", "var "]) && code.contains('=')
        || code.starts_with("using namespace ")
        || code.contains("=> {");
    let prints = [
        "print(",
        "print (",
        "printf(",
        "console.log(",
        "System.out.",
        "cout <<",
        "println!(",
    ]
    .iter()
    .any(|call| code.contains(call));
    // 小写的 select … from … 英文句子也有：得有逗号、星号这类，或者短得只剩列名和表名。
    let sql = (lower.starts_with("select ")
        && (code.starts_with("SELECT") && words >= 2
            || lower.contains(" from ")
                && (words <= 4 || code.contains(|ch: char| "*,()=;".contains(ch)))))
        || starts_with_any(
            &lower,
            &[
                "insert into ",
                "delete from ",
                "create table ",
                "alter table ",
                "drop table ",
            ],
        )
        || (lower.starts_with("update ") && lower.contains(" set "));
    if python || braces || prints || sql {
        return LineKind::Strong;
    }

    let assigns = code.split_once('=').is_some_and(|(left, right)| {
        !right.starts_with('=')
            && is_target(left.trim_end_matches(['+', '-', '*', '/', '%', ':', '!']))
    });
    let sql_part = code.starts_with(|ch: char| ch.is_ascii_uppercase())
        && starts_with_any(
            &code,
            &[
                "FROM ",
                "WHERE ",
                "GROUP BY",
                "ORDER BY",
                "HAVING ",
                "LIMIT ",
                "VALUES",
                "SET ",
                "JOIN ",
                "LEFT JOIN",
                "INNER JOIN",
            ],
        );
    let weak = code.ends_with([';', '{', '}'])
        || code.ends_with("):")
        || code.chars().all(|ch| "(){}[];,".contains(ch))
        || is_jump(&code)
        || code.starts_with('@')
        || bare_import
        || continued
        || assigns
        || is_call(&code)
        || sql_part;
    if weak {
        LineKind::Weak
    } else {
        LineKind::Other
    }
}

/// 识别出的文字里有没有一段代码。
pub fn looks_like_code(text: &str) -> bool {
    let (mut strong, mut weak) = (0, 0);
    // 样式表、没有框架的 C 片段：一句「一看就是」的都没有，但几行都以分号、花括号收尾。
    let (mut closed, mut braces) = (0, 0);
    for line in text.lines() {
        match line_kind(line) {
            LineKind::Strong => strong += 1,
            LineKind::Weak => weak += 1,
            LineKind::Other => continue,
        }
        let end = line.trim_end();
        braces += usize::from(end.ends_with(['{', '}']));
        closed += usize::from(end.ends_with([';', '{', '}']));
    }
    strong >= 1 && strong + weak >= 2 || closed >= 4 && braces >= 1
}

/// 一行去掉空白、统一大小写，拿来比是不是同一行。
fn key(line: &str) -> String {
    line.chars()
        .filter(|ch| !ch.is_whitespace())
        .flat_map(char::to_lowercase)
        .collect()
}

/// 识别出的两行是不是同一行：认错一两个字也算。
fn same_line(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
    let (short, long) = (a.len().min(b.len()), a.len().max(b.len()));
    if short < 5 || long - short > long / 5 {
        return false;
    }
    crate::pipeline::hard_subtitle::edit_distance(&a, &b) * 5 <= long
}

fn code_keys(text: &str) -> Vec<String> {
    text.lines()
        .filter(|line| line_kind(line) != LineKind::Other)
        .map(|line| key(&tidy(line)))
        .collect()
}

/// 一处代码：老师边讲边敲截出来的几页。
#[derive(Debug, Clone, PartialEq)]
pub struct Spot {
    pub start_ms: i64,
    pub end_ms: i64,
    /// 写得最全的那页。
    pub page: Page,
}

/// 从课件页里挑出有代码的那些处，按时间排。
pub fn code_pages(pages: &[Page]) -> Vec<Spot> {
    let mut spots: Vec<(Spot, Vec<String>)> = Vec::new();
    for page in pages.iter().filter(|page| looks_like_code(&page.ocr_text)) {
        let keys = code_keys(&page.ocr_text);
        let end_ms = page.end_ms.unwrap_or(page.start_ms).max(page.start_ms);
        let known = spots.iter_mut().rev().take(LOOK_BACK).find(|(_, seen)| {
            let (short, long) = if seen.len() <= keys.len() {
                (&*seen, &keys)
            } else {
                (&keys, &*seen)
            };
            let same = short
                .iter()
                .filter(|line| long.iter().any(|other| same_line(line, other)))
                .count();
            same as f64 >= short.len() as f64 * SAME_PAGE
        });
        match known {
            Some((spot, seen)) => {
                spot.end_ms = spot.end_ms.max(end_ms);
                // 一样长时要后面那页：写错的地方多半改过了。
                if keys.len() >= seen.len() {
                    spot.page = page.clone();
                    *seen = keys;
                }
            }
            None => spots.push((
                Spot {
                    start_ms: page.start_ms,
                    end_ms,
                    page: page.clone(),
                },
                keys,
            )),
        }
    }
    spots.into_iter().map(|(spot, _)| spot).collect()
}

// ---------- 照着抄 ----------

const SYSTEM: &str = "你把截图里的源代码逐字抄下来，只输出代码块。";
const NOTHING: &str = "没有";

fn request(model: &str, image: String) -> ChatRequest {
    ChatRequest {
        model: model.to_string(),
        system: Some(SYSTEM.into()),
        cacheable_context: None,
        messages: vec![ChatMessage::user_with_images(
            format!(
                "这是编程课上的一页截图。把图里的源代码照原样抄下来：\n\
                 1. 每段代码放进一个 Markdown 代码块，围栏后面写语言（```python、```java、```sql……）。\
                 图里有几段互不相干的代码，就写几个代码块。\n\
                 2. 缩进、空行、大小写、符号、注释都照图里的来，一个字也不改：不补全、不改错、不加注释。\n\
                 3. 编辑器的行号、提示符（>>>、mysql>、$）、菜单、文件名、运行出来的结果和报错不抄。\n\
                 4. 被挡住、看不清的行跳过，不要猜。\n\
                 5. 图里没有源代码，就只输出「{NOTHING}」。"
            ),
            vec![image],
        )],
        temperature: 0.0,
        tools: Vec::new(),
        label: "code_snippets",
    }
}

/// 围栏上的语言名统一成一种写法；`None` 是运行结果这类不要的。
fn fence_lang(tag: &str) -> Option<String> {
    let tag = tag.trim().to_ascii_lowercase();
    let tag = tag
        .split(|ch: char| ch.is_whitespace() || ch == '{')
        .next()
        .unwrap_or("");
    Some(
        match tag {
            "text" | "plaintext" | "txt" | "output" | "console" | "log" | "markdown" | "md" => {
                return None
            }
            "py" | "python3" => "python",
            "js" | "node" | "mjs" => "javascript",
            "ts" => "typescript",
            "c++" | "cc" | "cxx" => "cpp",
            "c#" | "cs" => "csharp",
            "golang" => "go",
            "rs" => "rust",
            "sh" | "shell" | "zsh" => "bash",
            "mysql" | "sqlite" | "postgresql" | "tsql" => "sql",
            other => other,
        }
        .to_string(),
    )
}

/// 没写语言时按写法猜一个；猜不出是空的。
fn guess_lang(code: &str) -> &'static str {
    let mut votes = [
        ("python", 0),
        ("javascript", 0),
        ("java", 0),
        ("cpp", 0),
        ("c", 0),
        ("sql", 0),
        ("go", 0),
        ("rust", 0),
        ("html", 0),
    ];
    let mut vote = |lang: &str, weight: i32| {
        if let Some(entry) = votes.iter_mut().find(|(name, _)| *name == lang) {
            entry.1 += weight;
        }
    };
    for line in code.lines() {
        let line = bare(&tidy(line));
        let lower = line.to_ascii_lowercase();
        if starts_with_any(&line, &["def ", "elif ", "from ", "import "]) && !line.ends_with(';')
            || line.ends_with(':')
                && starts_with_any(
                    &line,
                    &["for ", "if ", "while ", "class ", "else", "try", "with "],
                )
        {
            vote("python", 2);
        }
        if line.starts_with("print(") && !line.ends_with(';') {
            vote("python", 1);
        }
        if starts_with_any(&line, &["const ", "let ", "var ", "function "])
            || line.contains("console.")
            || line.contains("=>")
        {
            vote("javascript", 2);
        }
        if line.contains("System.out")
            || line.starts_with("import java")
            || starts_with_any(&line, &["public class", "public static", "private "])
        {
            vote("java", 3);
        }
        if line.contains("cout <<")
            || line.contains("std::")
            || line.starts_with("using namespace")
            || line.starts_with("#include <iostream")
        {
            vote("cpp", 3);
        }
        if line.starts_with("#include") || line.contains("printf(") || line.contains("scanf(") {
            vote("c", 1);
            vote("cpp", 1);
        }
        if line.contains("printf(") || line.contains(".h>") {
            vote("c", 1);
        }
        if starts_with_any(
            &lower,
            &[
                "select ",
                "insert into ",
                "create table ",
                "delete from ",
                "update ",
                "alter table ",
            ],
        ) {
            vote("sql", 3);
        }
        if starts_with_any(&line, &["func ", "package "])
            || line.contains(":=")
            || line.contains("fmt.")
        {
            vote("go", 2);
        }
        if starts_with_any(&line, &["fn ", "let mut ", "impl "]) || line.contains("println!") {
            vote("rust", 3);
        }
        if markup_kind(&line).is_some() {
            vote("html", 2);
        }
    }
    // 一样多时取排在前面的。
    let mut best = ("", 0);
    for (lang, count) in votes {
        if count > best.1 {
            best = (lang, count);
        }
    }
    best.0
}

/// 抄回来的每行前面都带着连续的行号，就去掉。
fn drop_line_numbers(code: &str) -> String {
    let numbered: Option<Vec<(u32, &str)>> = code
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| {
            let text = line.trim_start();
            let rest = text.trim_start_matches(|ch: char| ch.is_ascii_digit());
            let number = text[..text.len() - rest.len()].parse().ok()?;
            Some((number, rest))
        })
        .collect();
    let Some(rows) = numbered.filter(|rows| rows.len() >= 3) else {
        return code.to_string();
    };
    if !rows
        .windows(2)
        .all(|pair| pair[1].0 > pair[0].0 && pair[1].0 - pair[0].0 <= 3)
    {
        return code.to_string();
    }
    // 行号后面跟的那一格（或竖线）不算缩进。
    let gap = rows
        .iter()
        .filter(|(_, rest)| !rest.trim().is_empty())
        .map(|(_, rest)| rest.len() - rest.trim_start_matches([' ', '|']).len())
        .min()
        .unwrap_or(0);
    let mut rows = rows.into_iter();
    code.lines()
        .map(|line| {
            if line.trim().is_empty() {
                return "";
            }
            let rest = rows.next().map_or("", |(_, rest)| rest);
            rest.get(gap..).unwrap_or("")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 去掉首尾空行、行尾空白和整段共有的缩进。
fn clean(code: &str) -> String {
    let code = drop_line_numbers(&code.replace('\t', "    ").replace('\r', ""));
    let lines: Vec<&str> = code.lines().map(str::trim_end).collect();
    let indent = lines
        .iter()
        .filter(|line| !line.is_empty())
        .map(|line| line.len() - line.trim_start_matches(' ').len())
        .min()
        .unwrap_or(0);
    lines
        .iter()
        .map(|line| line.get(indent..).unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n")
        .trim_matches('\n')
        .to_string()
}

fn worth_typing(code: &str) -> bool {
    code.lines().filter(|line| !line.trim().is_empty()).count() >= MIN_LINES
        && code.chars().count() <= MAX_CHARS
}

/// 模型的回答拆成一段段 `(语言, 代码)`。
fn parse(reply: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut open: Option<(Option<String>, Vec<&str>)> = None;
    let mut fenced = false;
    let mut finish = |lang: Option<String>, lines: Vec<&str>| {
        let Some(lang) = lang else { return };
        let code = clean(&lines.join("\n"));
        if worth_typing(&code) {
            let lang = if lang.is_empty() {
                guess_lang(&code).to_string()
            } else {
                lang
            };
            out.push((lang, code));
        }
    };
    for line in reply.lines() {
        let fence = line.trim_start().strip_prefix("```");
        match (&mut open, fence) {
            (None, Some(tag)) => {
                fenced = true;
                open = Some((fence_lang(tag), Vec::new()));
            }
            (Some(_), Some(tail)) if tail.trim().is_empty() => {
                if let Some((lang, lines)) = open.take() {
                    finish(lang, lines);
                }
            }
            (Some((_, lines)), _) => lines.push(line),
            (None, None) => {}
        }
    }
    // 回答断在半截，最后一块没收口：抄到哪算哪。
    if let Some((lang, lines)) = open.take() {
        finish(lang, lines);
    }
    // 没写围栏、直接把代码抄回来的也收。
    if !fenced && looks_like_code(reply) {
        finish(Some(String::new()), reply.lines().collect());
    }
    out
}

/// 请模型照着一页截图抄代码；这页其实没有代码时是空的。
pub async fn transcribe(
    provider: &Provider,
    model: &str,
    image: &Path,
) -> AppResult<Vec<(String, String)>> {
    let bytes = tokio::fs::read(image).await?;
    let mime = match image.extension().and_then(|ext| ext.to_str()) {
        Some(ext) if ext.eq_ignore_ascii_case("png") => "image/png",
        Some(ext) if ext.eq_ignore_ascii_case("webp") => "image/webp",
        _ => "image/jpeg",
    };
    let data_url = format!(
        "data:{mime};base64,{}",
        general_purpose::STANDARD.encode(bytes)
    );
    let reply = provider.complete(&request(model, data_url)).await?;
    Ok(parse(&reply.content))
}

/// 没有能看图的模型时，从识别出的文字里截出代码那一段：第一行像代码的到最后一行像代码的。
pub fn from_ocr(text: &str) -> Option<(String, String)> {
    let lines: Vec<&str> = text.lines().collect();
    let is_code = |line: &&str| line_kind(line) != LineKind::Other;
    let first = lines.iter().position(is_code)?;
    let last = lines.iter().rposition(is_code)?;
    let kept: Vec<String> = lines[first..=last]
        .iter()
        .filter(|line| {
            // 夹在中间的中文说明不是代码；注释留着。
            line_kind(line) != LineKind::Other
                || line.trim().is_empty()
                || is_comment(tidy(line).as_str())
                || !line.chars().any(is_cjk)
        })
        .map(|line| tidy(line))
        .collect();
    let code = kept.join("\n").trim_matches('\n').to_string();
    worth_typing(&code).then(|| (guess_lang(&code).to_string(), code))
}

// ---------- 并成一段 ----------

/// `small` 的行有多少按先后出现在 `big` 里。
fn lines_in_order(small: &[String], big: &[String]) -> usize {
    let mut row = vec![0usize; big.len() + 1];
    for line in small {
        let mut diagonal = 0;
        for (i, other) in big.iter().enumerate() {
            let above = row[i + 1];
            row[i + 1] = if line == other {
                diagonal + 1
            } else {
                above.max(row[i])
            };
            diagonal = above;
        }
    }
    row[big.len()]
}

fn solid_keys(code: &str) -> Vec<String> {
    code.lines()
        .map(key)
        .filter(|line| !line.is_empty())
        .collect()
}

/// 前一段的末尾就是后一段的开头（滚动屏幕截成了两截）时，把两段接起来。
fn stitch(first: &str, second: &str) -> Option<String> {
    let (a, b): (Vec<&str>, Vec<&str>) = (first.lines().collect(), second.lines().collect());
    (MIN_OVERLAP..=a.len().min(b.len())).rev().find_map(|n| {
        let (tail, head) = (&a[a.len() - n..], &b[..n]);
        let same = tail.iter().zip(head).all(|(x, y)| key(x) == key(y));
        // 几个右括号、空行凑出来的不算。
        let solid = tail
            .iter()
            .filter(|line| line.chars().filter(|ch| ch.is_alphanumeric()).count() >= 3)
            .count();
        (same && solid >= MIN_OVERLAP).then(|| {
            // 后一截滚上去以后，整段共有的缩进可能被去掉了：按重叠的第一行补回来。
            let pad = tail
                .iter()
                .zip(head)
                .find(|(line, _)| !line.trim().is_empty())
                .map_or(0, |(x, y)| indent_of(x).saturating_sub(indent_of(y)));
            a.iter()
                .map(|line| line.to_string())
                .chain(b[n..].iter().map(|line| {
                    if line.is_empty() {
                        String::new()
                    } else {
                        format!("{}{line}", " ".repeat(pad))
                    }
                }))
                .collect::<Vec<_>>()
                .join("\n")
        })
    })
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start_matches(' ').len()
}

/// 按时间排好的一段段代码里，同一段代码的几个版本只留最后写成的那个，滚动截成两截的接起来。
pub fn join(snippets: Vec<Snippet>) -> Vec<Snippet> {
    let mut out: Vec<Snippet> = Vec::new();
    for next in snippets {
        let keys = solid_keys(&next.code);
        let known = (0..out.len()).rev().take(LOOK_BACK).find_map(|i| {
            let seen = &out[i];
            if seen.lang != next.lang || seen.vision != next.vision {
                return None;
            }
            let seen_keys = solid_keys(&seen.code);
            let grew = keys.len() >= seen_keys.len();
            let (short, long) = if grew {
                (&seen_keys, &keys)
            } else {
                (&keys, &seen_keys)
            };
            let code = if lines_in_order(short, long) as f64 >= short.len() as f64 * SAME_CODE {
                if grew { &next.code } else { &seen.code }.clone()
            } else {
                stitch(&seen.code, &next.code)?
            };
            worth_typing(&code).then_some((i, code))
        });
        match known {
            Some((i, code)) => {
                out[i].code = code;
                out[i].end_ms = out[i].end_ms.max(next.end_ms);
            }
            None => out.push(next),
        }
    }
    out
}

/// 那一页识别出的文字当代码用。
pub fn ocr_snippet(spot: &Spot) -> Option<Snippet> {
    from_ocr(&spot.page.ocr_text).map(|(lang, code)| Snippet {
        start_ms: spot.start_ms,
        end_ms: spot.end_ms,
        lang,
        code,
        vision: false,
    })
}

/// 一处请模型抄一遍。
pub async fn vision_snippets(
    provider: &Provider,
    model: &str,
    spot: &Spot,
) -> AppResult<Vec<Snippet>> {
    let read = transcribe(provider, model, Path::new(&spot.page.image_path))
        .await
        .map_err(|error| match error {
            AppError::Io(_) => AppError::Pipeline("这页课件的截图读不出来".into()),
            other => other,
        })?;
    Ok(read
        .into_iter()
        .map(|(lang, code)| Snippet {
            start_ms: spot.start_ms,
            end_ms: spot.end_ms,
            lang,
            code,
            vision: true,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(start_s: i64, end_s: i64, text: &str) -> Page {
        Page {
            start_ms: start_s * 1000,
            end_ms: Some(end_s * 1000),
            image_path: format!("/x/{start_s}.jpg"),
            ocr_text: text.into(),
        }
    }

    fn snippet(start_ms: i64, code: &str) -> Snippet {
        Snippet {
            start_ms,
            end_ms: start_ms + 1000,
            lang: "python".into(),
            code: code.into(),
            vision: true,
        }
    }

    #[test]
    fn pages_with_code_are_told_apart_from_the_rest() {
        for code in [
            // OCR 丢了缩进、认出了行号和全角标点。
            "冒泡排序\n1 def bubble(xs)：\n2 for i in range(len(xs)):\n3 for j in range(len(xs)-1-i):\n4 if xs[j] > xs[j+1]:",
            "#include <stdio.h>\nint main() {\nprintf(\"你好\\n\"); // 打印\nreturn 0;\n}",
            "查询成绩\nSELECT name, score\nFROM student\nWHERE score >= 60\nORDER BY score DESC;",
            "public class Hello {\npublic static void main(String[] args) {\nSystem.out.println(\"hi\");\n}\n}",
            "const xs = [3, 1, 2];\nconsole.log(xs.sort((a, b) => a - b));",
            "import numpy as np\nx = np.linspace(0, 1, 100)\ny = np.sin(x)",
            "for i in range(10):\nprint(i)",
            // PPT 上只有两行的小段；命令行里敲的；`->` 被认成一横；网页和样式。
            "列表推导式\nsquares = [x * x for x in range(10)]\nprint(squares)\n可读性好",
            ">>> nums = [3, 1, 2]\n>>> sorted(nums)\n[1, 2, 3]",
            "mysql> select name, score from student\n一 where score > 80\n— order by score desc;\n| Alice | 92.5 |",
            "1 <!DOCTYPE html>\n2 <html>\n3 <head><title>你好</title></head>\n4 </html>",
            ".box {\ncolor: red;\npadding: 8px;\n}",
        ] {
            assert!(looks_like_code(code), "{code}");
        }
        for other in [
            "梯度下降\nw = w - n VL(w)\nL(w) = 1/n Y (y_i - w x_i)^2\nVL(w) = (2/n) X^T(Xw - y)",
            "for 循环的用法\n1. 先写 for 再写变量\n2. print() 函数用来打印\n3. import 语句放在最前面",
            "If the learning rate is too large, the loss will diverge.\nFor each epoch we return to the first batch.\nImport duties are taxes; they raise prices.",
            "第二章 概率论基础\n条件概率与独立性\nP(A|B) = P(AB) / P(B)\nP(AB) = P(A)P(B)",
            "Outline:\nClass of functions\nFrom theory to practice\nWith great power:",
            "select a topic from the list\nbreak for lunch (30 min)\nreturn to the main hall",
            "import quotas\nimport tariffs\nY = C + I + G",
            "[1] Deep Learning. MIT Press;\n[2] Gradient-based learning;\n[3] Attention;\n[4] BERT;",
            "一 从定义出发\n二 证明\n<重点>",
            "",
        ] {
            assert!(!looks_like_code(other), "{other}");
        }
    }

    #[test]
    fn code_typed_out_step_by_step_is_one_spot() {
        let pages = [
            page(0, 60, "这节课学冒泡排序\n比较相邻两个数"),
            page(60, 90, "def bubble(xs):\nfor i in range(len(xs)):"),
            page(90, 150, "def bubble(xs):\nfor i in range(1en(xs)):\nfor j in range(len(xs)-1-i):"),
            // 切回去讲了一页图，再回来接着写。
            page(150, 200, "一趟下来最大的沉到最后"),
            page(
                200,
                260,
                "def bubble(xs):\nfor i in range(len(xs)):\nfor j in range(len(xs)-1-i):\nif xs[j] > xs[j+1]:\nxs[j], xs[j+1] = xs[j+1], xs[j]",
            ),
            page(300, 330, "def quick(ys):\nif len(ys) <= 1:\nreturn ys\npivot = ys[0]"),
        ];
        let spots = code_pages(&pages);
        let seen: Vec<_> = spots
            .iter()
            .map(|spot| {
                (
                    spot.start_ms / 1000,
                    spot.end_ms / 1000,
                    spot.page.start_ms / 1000,
                )
            })
            .collect();
        // 从头一次出现算起，用写得最全的那页。
        assert_eq!(seen, [(60, 260, 200), (300, 330, 300)]);
    }

    #[test]
    fn the_copy_is_taken_out_of_the_fences() {
        let reply = "图里有两段：\n```py\ndef f(x):\n\treturn x + 1\n```\n```text\n3\n4\n```\n```C++\nint a = 1;\ncout << a;\n```";
        assert_eq!(
            parse(reply),
            [
                (
                    "python".to_string(),
                    "def f(x):\n    return x + 1".to_string()
                ),
                ("cpp".to_string(), "int a = 1;\ncout << a;".to_string()),
            ]
        );
        // 没写语言的按写法猜；断在半截的抄到哪算哪；没写围栏的也收。
        assert_eq!(
            parse("```\nSELECT *\nFROM t"),
            [("sql".to_string(), "SELECT *\nFROM t".to_string())]
        );
        assert_eq!(parse("def f():\n    pass\nprint(f())")[0].0, "python");
        // 没有代码、只有一行的不要。
        assert!(parse("没有").is_empty());
        assert!(parse("```python\nprint(1)\n```").is_empty());
        assert!(parse("这一页是目录，没有代码。").is_empty());
    }

    #[test]
    fn line_numbers_and_shared_indent_are_dropped() {
        assert_eq!(
            clean("1  def f(x):\n2      if x:\n\n3          return 1\n4  f(1)"),
            "def f(x):\n    if x:\n\n        return 1\nf(1)"
        );
        // 自己就是数的几行不当行号：不连着，或只有两行。
        assert_eq!(clean("3 + 4\n10 - 2\n1 * 5"), "3 + 4\n10 - 2\n1 * 5");
        assert_eq!(clean("\n    a = 1\n      b = 2\n\n"), "a = 1\n  b = 2");
    }

    #[test]
    fn without_a_model_the_recognized_text_is_used() {
        let (lang, code) = from_ocr(
            "冒泡排序\n1 def bubble(xs)：\n# 从头到尾比一遍\n2 for i in range(len(xs)):\n这里最慢\n3 print(xs)\n时间复杂度 O(n^2)",
        )
        .unwrap();
        assert_eq!(lang, "python");
        assert_eq!(
            code,
            "def bubble(xs):\n# 从头到尾比一遍\nfor i in range(len(xs)):\nprint(xs)"
        );
        assert_eq!(from_ocr("第二章 概率论"), None);
        assert_eq!(
            from_ocr(
                "mysql> select name from student\n一 where score > 80\n— order by score desc;"
            ),
            Some((
                "sql".to_string(),
                "select name from student\nwhere score > 80\norder by score desc;".to_string()
            ))
        );
    }

    #[test]
    fn versions_of_the_same_code_are_joined() {
        let long = "def f(x):\n    y = x + 1\n    return y\nprint(f(1))";
        // 后面写全了的换掉前面的；再翻回写了一半的，留全的。
        let joined = join(vec![
            snippet(1000, "def f(x):\n    y = x + 1"),
            snippet(5000, long),
            snippet(9000, "def f(x):\n    y = x + 1\n    return y"),
        ]);
        assert_eq!(joined.len(), 1);
        assert_eq!((joined[0].start_ms, joined[0].end_ms), (1000, 10_000));
        assert_eq!(joined[0].code, long);

        // 滚动屏幕截成两截：接起来，被去掉的缩进补回来。
        let top = "class Tree:\n    def add(self, x):\n        self.size += 1\n        node = Node(x)\n        self.root = node";
        let bottom = "self.size += 1\nnode = Node(x)\nself.root = node\nreturn node";
        let joined = join(vec![snippet(1000, top), snippet(5000, bottom)]);
        assert_eq!(joined.len(), 1);
        assert_eq!(joined[0].code, format!("{top}\n        return node"));

        // 两段不一样的各是各的；只有几个括号重叠的不算。
        let joined = join(vec![
            snippet(1000, "a = {\n  1: [\n  2\n]\n}\n)"),
            snippet(5000, "]\n}\n)\nb = other(3)\nc = b"),
        ]);
        assert_eq!(joined.len(), 2);
    }

    #[test]
    fn the_request_carries_the_picture_and_forbids_fixing() {
        let req = request("m", "data:image/jpeg;base64,AA==".into());
        assert_eq!(req.label, "code_snippets");
        assert_eq!(req.messages[0].images.len(), 1);
        assert!(req.messages[0].content.contains("不补全、不改错"));
    }
}
