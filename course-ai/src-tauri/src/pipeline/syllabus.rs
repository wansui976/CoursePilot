//! 考纲对照第一步：把用户粘进来的考试大纲拆成一条一条（全在本机，不花钱）。
//!
//! 认编号的层级当小节，「考试要求 / 考核要求」下面的才算条目，「考试内容」只是说明；
//! 一条里几个要求动词的拆开，每条认出要求程度（了解 / 理解 / 掌握 / 会）。
//! 对到知识点、到讲稿里找，在 `syllabus_map`。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// 导入的原文最多这么多字：考研数学一整份大纲两三万字。
pub const MAX_SOURCE_CHARS: usize = 60_000;
/// 一份考纲最多这么多条，一条最多这么多字。
pub const MAX_ITEMS: usize = 400;
const MAX_ITEM_CHARS: usize = 120;
/// 比这长的不会是小节名。
const MAX_HEADING_CHARS: usize = 40;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum SyllabusLevel {
    /// 了解、知道、识记
    Know,
    /// 理解、领会、熟悉
    Understand,
    /// 掌握
    Master,
    /// 会、能、运用
    Apply,
}

/// 考纲里的一条。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SyllabusItem {
    /// 按小节和文字算的：改了原文重新导入，没动过的条目还是同一个 id，对好的结果留着。
    pub id: String,
    /// 所在小节（「高等数学 · 函数、极限、连续」），没有小节是空串。
    pub section: String,
    pub text: String,
    pub level: Option<SyllabusLevel>,
}

/// 拆出来的结果，给导入对话框预览。
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SyllabusPreview {
    pub items: Vec<SyllabusItem>,
    /// 当说明跳过了几行（考试内容、试卷结构、参考书这些）。
    pub skipped: usize,
    /// 超过上限，后面的没收。
    pub truncated: bool,
}

/// 要求动词和它的程度。长的在前，「熟练掌握」不会先认成别的。
const VERBS: &[(&str, SyllabusLevel)] = &[
    ("理解并掌握", SyllabusLevel::Master),
    ("了解并掌握", SyllabusLevel::Master),
    ("熟练掌握", SyllabusLevel::Master),
    ("重点掌握", SyllabusLevel::Master),
    ("牢固掌握", SyllabusLevel::Master),
    ("基本掌握", SyllabusLevel::Master),
    ("掌握", SyllabusLevel::Master),
    ("熟练运用", SyllabusLevel::Apply),
    ("灵活运用", SyllabusLevel::Apply),
    ("综合运用", SyllabusLevel::Apply),
    ("综合应用", SyllabusLevel::Apply),
    ("简单应用", SyllabusLevel::Apply),
    ("能够", SyllabusLevel::Apply),
    ("学会", SyllabusLevel::Apply),
    ("运用", SyllabusLevel::Apply),
    ("会", SyllabusLevel::Apply),
    ("能", SyllabusLevel::Apply),
    ("深入理解", SyllabusLevel::Understand),
    ("正确理解", SyllabusLevel::Understand),
    ("理解", SyllabusLevel::Understand),
    ("领会", SyllabusLevel::Understand),
    ("熟悉", SyllabusLevel::Understand),
    ("了解", SyllabusLevel::Know),
    ("知道", SyllabusLevel::Know),
    ("识记", SyllabusLevel::Know),
];

/// 「会」「能」打头却不是要求的词：会计、能量……（「会计算」除外，见 `level_at_start`）。
const NOT_APPLY: &[&str] = &[
    "会计",
    "会议",
    "会员",
    "会展",
    "会话",
    "会诊",
    "会阴",
    "会谈",
    "会厌",
    "能量",
    "能源",
    "能级",
    "能带",
    "能耗",
    "能力",
    "能动",
    "能斯特",
    "能值",
    "能谱",
];

/// 动词前面可以有的话：「并会」「要求考生掌握」。
const LEAD_INS: &[&str] = &[
    "要求考生",
    "要求学生",
    "考生应",
    "学生应",
    "并且",
    "同时",
    "要求",
    "应当",
    "应该",
    "需要",
    "考生",
    "学生",
    "并",
    "且",
    "应",
    "需",
    "要",
    "也",
    "还",
];

/// 小节里这几类下面才是条目。
const REQUIREMENT_MARKS: &[&str] = &[
    "考试要求",
    "考核要求",
    "考查要求",
    "考试基本要求",
    "基本要求",
    "复习要求",
    "具体要求",
    "能力要求",
    "考核知识点与考核要求",
    "考核知识点及考核要求",
    "考核知识点和考核要求",
    "考试内容与要求",
    "考试内容及要求",
    "考试内容和要求",
    "考试内容和考试要求",
    "考核内容与要求",
    "考核内容及要求",
    "考核内容和要求",
];
/// 这几类是对这一节的说明；整份考纲都没有「要求」时才拿来当条目。
const CONTENT_MARKS: &[&str] = &[
    "考试内容",
    "考核内容",
    "考查内容",
    "课程内容",
    "教学内容",
    "考试范围",
    "考核知识点",
    "考查知识点",
    "学习目的与要求",
    "学习目的和要求",
];
/// 和知识点无关的部分，整节跳过。
const SKIP_HEADINGS: &[&str] = &[
    "试卷结构",
    "试卷满分",
    "试卷内容结构",
    "试卷题型",
    "题型结构",
    "题型示例",
    "考试形式",
    "考试时间",
    "考试性质",
    "考试科目",
    "考试方式",
    "考试目标",
    "考查目标",
    "考核目标",
    "答题方式",
    "参考书",
    "参考教材",
    "参考文献",
    "参考资料",
    "指定教材",
    "推荐教材",
    "样题",
    "样卷",
    "内容比例",
    "大纲说明",
    "关于大纲的说明",
    "目录",
];

/// 编号的层级，越小越靠上。没有编号的行是 None。
const RANK_PART: u16 = 10;
const RANK_CHAPTER: u16 = 20;
const RANK_SECTION: u16 = 30;
const RANK_CN: u16 = 40;
const RANK_CN_PAREN: u16 = 50;
const RANK_NUM: u16 = 60;
const RANK_NUM_DEEP: u16 = 70;
const RANK_PAREN: u16 = 80;
const RANK_CIRCLED: u16 = 90;
const RANK_BULLET: u16 = 100;

const CN_DIGITS: &str = "零〇一二三四五六七八九十百";

/// 剥掉行首编号：返回（层级, 剩下的字）。
fn strip_marker(line: &str) -> (Option<u16>, &str) {
    let line = line.trim();
    // Markdown 标题（Word 读出来的标题也写成这样）；后面自己带的编号一并去掉。
    let hashes = line.bytes().take_while(|b| *b == b'#').count();
    if (1..=6).contains(&hashes) && line[hashes..].starts_with([' ', '　', '\t']) {
        let rank = [RANK_PART, RANK_CHAPTER, RANK_SECTION, RANK_SECTION + 5][hashes.min(4) - 1];
        return (Some(rank), strip_marker(&line[hashes..]).1);
    }
    if let Some(rest) = line.strip_prefix('第') {
        let digits: usize = rest
            .chars()
            .take_while(|c| CN_DIGITS.contains(*c) || c.is_ascii_digit() || *c == ' ')
            .map(char::len_utf8)
            .sum();
        if digits > 0 {
            let after = &rest[digits..];
            for (unit, rank) in [
                ("部分", RANK_PART),
                ("篇", RANK_PART),
                ("编", RANK_PART),
                ("单元", RANK_CHAPTER),
                ("章", RANK_CHAPTER),
                ("节", RANK_SECTION),
            ] {
                if let Some(tail) = after.strip_prefix(unit) {
                    return (Some(rank), trim_separator(tail));
                }
            }
        }
    }
    for bullet in [
        '●', '•', '·', '■', '◆', '○', '▪', '★', '◇', '□', '※', '➢', '✓',
    ] {
        if let Some(rest) = line.strip_prefix(bullet) {
            return (Some(RANK_BULLET), rest.trim());
        }
    }
    for dash in ["- ", "— ", "– ", "* "] {
        if let Some(rest) = line.strip_prefix(dash) {
            return (Some(RANK_BULLET), rest.trim());
        }
    }
    let first = line.chars().next().unwrap_or(' ');
    if ('①'..='⑳').contains(&first) {
        return (Some(RANK_CIRCLED), line[first.len_utf8()..].trim());
    }
    if ('⑴'..='⒇').contains(&first) {
        return (Some(RANK_PAREN), line[first.len_utf8()..].trim());
    }
    if ('Ⅰ'..='Ⅻ').contains(&first) {
        return (Some(RANK_PART), trim_separator(&line[first.len_utf8()..]));
    }
    // （一） / (1)
    if first == '（' || first == '(' {
        let inner = &line[first.len_utf8()..];
        if let Some(end) = inner.find(['）', ')']) {
            let number = inner[..end].trim();
            let tail = inner[end..].trim_start_matches(['）', ')']);
            if !number.is_empty() && number.chars().all(|c| CN_DIGITS.contains(c)) {
                return (Some(RANK_CN_PAREN), trim_separator(tail));
            }
            if !number.is_empty() && number.len() <= 3 && number.bytes().all(|b| b.is_ascii_digit())
            {
                return (Some(RANK_PAREN), trim_separator(tail));
            }
        }
        return (None, line);
    }
    // 一、
    let cn: usize = line
        .chars()
        .take_while(|c| CN_DIGITS.contains(*c))
        .map(char::len_utf8)
        .sum();
    if cn > 0 {
        let after = &line[cn..];
        if after.starts_with(['、', '．', '.']) {
            return (Some(RANK_CN), trim_separator(after));
        }
        return (None, line);
    }
    // 1. / 1.1 / 1.1.2 / 1、 / 1)
    let digits = line.bytes().take_while(u8::is_ascii_digit).count();
    if digits > 0 && digits <= 3 {
        let mut at = digits;
        let mut deep = false;
        while let Some(after) = line[at..].strip_prefix(['.', '．']) {
            let more = after.bytes().take_while(u8::is_ascii_digit).count();
            if more == 0 || more > 2 {
                break;
            }
            at = line.len() - after.len() + more;
            deep = true;
        }
        let tail = &line[at..];
        if tail.starts_with([')', '）']) {
            return (
                Some(RANK_PAREN),
                trim_separator(&tail[tail.chars().next().map_or(0, char::len_utf8)..]),
            );
        }
        if tail.starts_with(['.', '．', '、', ' ', '\t', '　']) || deep {
            let rank = if deep { RANK_NUM_DEEP } else { RANK_NUM };
            return (Some(rank), trim_separator(tail));
        }
    }
    (None, line)
}

fn trim_separator(text: &str) -> &str {
    text.trim_start_matches(['、', '．', '.', '：', ':', ' ', '\t', '　'])
        .trim()
}

/// 去掉【】、冒号和空格，用来认「【考试要求】」「考试要求：」。
fn bare(text: &str) -> String {
    text.chars()
        .filter(|c| {
            !matches!(
                c,
                '【' | '】' | '[' | ']' | '：' | ':' | ' ' | '　' | '*' | '#'
            )
        })
        .collect()
}

/// 这一条开头就写着要求（「理解…」「会用…」）：界面上不用再另挂一个程度。
pub(crate) fn says_level(text: &str) -> bool {
    level_at_start(text).is_some()
}

/// 行首是不是要求动词：返回（程度, 动词后面的字）。
fn level_at_start(text: &str) -> Option<(SyllabusLevel, &str)> {
    let mut text = text.trim_start_matches(['【', '[', ' ', '　']);
    loop {
        let stripped = LEAD_INS.iter().find_map(|lead| text.strip_prefix(lead));
        match stripped {
            // 「要素」「应力」「学生成绩」不是引子：引子后面得真接着一个要求动词或另一个引子。
            Some(rest)
                if verb_at(rest).is_some() || LEAD_INS.iter().any(|l| rest.starts_with(l)) =>
            {
                text = rest;
            }
            _ => break,
        }
    }
    verb_at(text)
}

fn verb_at(text: &str) -> Option<(SyllabusLevel, &str)> {
    if NOT_APPLY.iter().any(|word| text.starts_with(word)) && !text.starts_with("会计算") {
        return None;
    }
    VERBS
        .iter()
        .find_map(|(verb, level)| text.strip_prefix(verb).map(|rest| (*level, rest)))
}

/// 「函数的概念（理解）」「函数的概念 | 掌握」这种写在后面的程度：返回（程度, 前面的字）。
fn level_at_end(text: &str) -> Option<(SyllabusLevel, String)> {
    let trimmed = text.trim_end_matches(['。', '；', ';', ' ', '　', '|']);
    let (body, tail) = if let Some(open) = trimmed.rfind(['（', '(']) {
        let inner = trimmed[open..].trim_start_matches(['（', '(']);
        (&trimmed[..open], inner.strip_suffix(['）', ')'])?)
    } else {
        let bar = trimmed.rfind('|')?;
        (&trimmed[..bar], &trimmed[bar + 1..])
    };
    let tail = tail.trim();
    let (_, level) = VERBS
        .iter()
        .find(|(verb, _)| *verb == tail && !matches!(tail, "会" | "能"))?;
    let body = body.trim().trim_end_matches('|').trim();
    (!body.is_empty()).then(|| (*level, body.to_string()))
}

/// 一行里几条要求拆开：先按句号、分号，再在「，掌握…」「、会…」这种动词前面断开。
fn split_clauses(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut depth = 0usize;
    let mut current = String::new();
    let mut flush = |current: &mut String| {
        let clause = current
            .trim()
            .trim_matches(['，', ',', '、', '；', ';', '。', '．'])
            // 从图里认出来的句号常变成「 .」「 -」。
            .trim_end_matches([' ', '.', '-'])
            .trim();
        // 「并会求…」拆开以后，开头的「并」没用了。
        let clause = ["并且", "并", "且"]
            .iter()
            .find_map(|lead| {
                clause
                    .strip_prefix(lead)
                    .filter(|rest| verb_at(rest).is_some())
            })
            .unwrap_or(clause)
            .to_string();
        current.clear();
        if !clause.is_empty() {
            out.push(clause);
        }
    };
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    for (index, &(at, c)) in chars.iter().enumerate() {
        match c {
            '（' | '(' | '《' | '“' | '[' => depth += 1,
            '）' | ')' | '》' | '”' | ']' => depth = depth.saturating_sub(1),
            _ => {}
        }
        let rest = &text[at + c.len_utf8()..];
        let ends = depth == 0
            && match c {
                '。' | '；' | ';' => true,
                // 数学类大纲用全角句点当句号；「2．1」这种编号里的不算。
                '．' => !rest.starts_with(|c: char| c.is_ascii_digit()),
                '，' | ',' | '、' => level_at_start(rest).is_some(),
                // 一行里用几个空格隔开的几条（「函数的概念　函数的性质」）。
                '　' | '\t' => !rest.trim().is_empty(),
                ' ' => {
                    chars.get(index + 1).is_some_and(|(_, next)| *next == ' ')
                        && !rest.trim().is_empty()
                }
                _ => false,
            };
        if ends {
            flush(&mut current);
        } else {
            current.push(c);
        }
    }
    flush(&mut current);
    out
}

/// PDF 和网页粘来的一句话常断在行中间：上一行没说完、这一行又没编号，就接上。
fn join_wrapped(text: &str) -> Vec<String> {
    let raw: Vec<&str> = text.lines().map(str::trim).collect();
    let mut lines: Vec<String> = Vec::new();
    for (index, line) in raw.iter().copied().enumerate() {
        if line.is_empty() {
            // 空行断开，不跨段接。
            lines.push(String::new());
            continue;
        }
        // 下面紧跟着「一、…」或「考试要求」的短行是小节名（「线性代数」），不是上一句的尾巴；
        // 带着句号的不是名字，是尾巴。
        let titles_next = !line.ends_with(['。', '．', '.', '；', ';'])
            && raw[index + 1..]
                .iter()
                .find(|next| !next.is_empty())
                .is_some_and(|next| {
                    let (rank, body) = strip_marker(next);
                    rank.is_some_and(|rank| rank <= RANK_CN_PAREN) || mark_of(body).is_some()
                });
        let continues = strip_marker(line).0.is_none()
            && !line.starts_with(['【', '['])
            && !(titles_next && line.chars().count() <= 20)
            && level_at_start(line).is_none()
            && mark_of(line).is_none()
            && lines.last().is_some_and(|last| unfinished(last));
        if continues {
            let last = lines.last_mut().expect("上面看过有");
            if last.ends_with(|c: char| c.is_ascii_alphanumeric())
                && line.starts_with(|c: char| c.is_ascii_alphanumeric())
            {
                last.push(' ');
            }
            last.push_str(line);
        } else {
            lines.push(line.to_string());
        }
    }
    lines.retain(|line| !line.is_empty());
    lines
}

/// 这一行像是写到行尾被折断的：够长、没有收尾的标点，而且是一条要求或带编号的条目。
/// 没有要求动词的要更长才算，免得把两条短条目接到一起。
fn unfinished(line: &str) -> bool {
    if line.ends_with(['。', '．', '.', '；', ';', '：', ':', '！', '？', '】', '|']) {
        return false;
    }
    let (rank, body) = strip_marker(line);
    let long = line.chars().count();
    if level_at_start(body).is_some() {
        long >= 18
    } else {
        rank.is_some_and(|rank| rank >= RANK_NUM) && long >= 28
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mark {
    Requirement,
    Content,
    Skip,
}

/// 这一行是不是「考试要求」「考试内容」「试卷结构」这类栏目名。
fn mark_of(text: &str) -> Option<Mark> {
    let name = bare(text);
    if name.chars().count() > 24 {
        return None;
    }
    if REQUIREMENT_MARKS.contains(&name.as_str()) {
        return Some(Mark::Requirement);
    }
    if CONTENT_MARKS.contains(&name.as_str()) {
        return Some(Mark::Content);
    }
    SKIP_HEADINGS
        .iter()
        .any(|word| name.contains(word))
        .then_some(Mark::Skip)
}

/// 「考试要求：理解…」这种写在一行里的：拆成栏目和后面的字。
fn inline_mark(text: &str) -> Option<(Mark, &str)> {
    let (head, tail) = text
        .split_once(['：', ':'])
        .or_else(|| text.split_once('】'))?;
    let mark = mark_of(head).filter(|mark| *mark != Mark::Skip)?;
    let tail = tail.trim_start_matches(['】', '：', ':']).trim();
    (!tail.is_empty()).then_some((mark, tail))
}

/// 收下一批条目（导入对话框里改过的，或别的设备同步来的）：去空白、限长、去重、限条数。
/// `fresh_ids` 时按字重新算 id：改过字的条目就是新的一条，要重新对。
pub fn clean_items(items: Vec<SyllabusItem>, fresh_ids: bool) -> Vec<SyllabusItem> {
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<SyllabusItem> = Vec::new();
    for item in items {
        let text = clip_line(&item.text, MAX_ITEM_CHARS);
        let section = clip_line(&item.section, MAX_ITEM_CHARS);
        if text.is_empty() {
            continue;
        }
        let id = if fresh_ids || item.id.is_empty() || item.id.len() > 64 {
            item_id(&section, &text)
        } else {
            item.id
        };
        if seen.insert(id.clone()) {
            out.push(SyllabusItem {
                id,
                section,
                text,
                level: item.level,
            });
        }
        if out.len() == MAX_ITEMS {
            break;
        }
    }
    out
}

/// 空白折成一个空格，太长截断加「…」。
fn clip_line(text: &str, max: usize) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= max {
        return line;
    }
    let cut: String = line.chars().take(max - 1).collect();
    format!("{cut}…")
}

fn item_id(section: &str, text: &str) -> String {
    let digest = Sha256::digest(format!("{section}\n{text}"));
    digest[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

struct Collector {
    preview: SyllabusPreview,
    seen: std::collections::HashSet<String>,
}

impl Collector {
    fn push(&mut self, section: &str, text: &str, fallback: Option<SyllabusLevel>) {
        for clause in split_clauses(text) {
            // 一行里的「（1）…；（2）…」：编号不进条目。
            let clause = match strip_marker(&clause) {
                (Some(rank), body) if rank >= RANK_NUM => body.to_string(),
                _ => clause,
            };
            let (level, body) = match level_at_start(&clause) {
                Some((level, rest)) if !rest.trim().is_empty() => (Some(level), clause.clone()),
                _ => match level_at_end(&clause) {
                    Some((level, body)) => (Some(level), body),
                    None => (fallback, clause.clone()),
                },
            };
            let body = clip_line(&body, MAX_ITEM_CHARS);
            // 一个字、纯数字、纯标点不是条目。
            if body.chars().filter(|c| c.is_alphabetic()).count() < 2 {
                continue;
            }
            let id = item_id(section, &body);
            if !self.seen.insert(id.clone()) {
                continue;
            }
            if self.preview.items.len() >= MAX_ITEMS {
                self.preview.truncated = true;
                return;
            }
            self.preview.items.push(SyllabusItem {
                id,
                section: section.to_string(),
                text: body,
                level,
            });
        }
    }
}

/// 把一份考纲拆成条目。
pub fn parse_syllabus(source: &str) -> SyllabusPreview {
    let mut truncated_source = false;
    let source: String = {
        let mut chars = source.chars();
        let head: String = chars.by_ref().take(MAX_SOURCE_CHARS).collect();
        truncated_source |= chars.next().is_some();
        head.replace('\u{feff}', "")
            .replace("\r\n", "\n")
            .replace('\r', "\n")
    };
    let lines = join_wrapped(&source);
    let parsed: Vec<(Option<u16>, &str)> = lines.iter().map(|line| strip_marker(line)).collect();
    // 有「要求」栏目的考纲，只收那几栏里的。
    let only_requirements = parsed.iter().any(|(_, body)| {
        mark_of(body) == Some(Mark::Requirement)
            || inline_mark(body).is_some_and(|(mark, _)| mark == Mark::Requirement)
    });

    let mut out = Collector {
        preview: SyllabusPreview {
            truncated: truncated_source,
            ..SyllabusPreview::default()
        },
        seen: std::collections::HashSet::new(),
    };
    let mut headings: Vec<(u16, String)> = Vec::new();
    // 现在在哪一栏里，和这一栏是哪一层开的：同层或更上层的小节出现就出了这一栏。
    let mut column: Option<(Mark, u16)> = None;
    // 「识记：」「【掌握】」单独一行时，管着它下面的条目。
    let mut carried: Option<(SyllabusLevel, u16)> = None;
    let titles = parsed.iter().filter(|(_, body)| is_title(body)).count();

    for (index, &(rank, body)) in parsed.iter().enumerate() {
        if body.is_empty() {
            continue;
        }
        if let Some(mark) = mark_of(body) {
            // 没编号的栏目名挂在「一、」这层下面，「1.」还在栏里。
            let at = rank.unwrap_or(RANK_CN_PAREN - 1);
            if rank.is_some_and(|rank| mark == Mark::Skip && rank <= RANK_CN_PAREN) {
                headings.retain(|(level, _)| *level < at);
            }
            column = Some((mark, at));
            carried = None;
            continue;
        }
        if let Some((mark, tail)) = inline_mark(body) {
            column = Some((mark, rank.unwrap_or(RANK_CN_PAREN - 1)));
            carried = None;
            if mark == Mark::Requirement || !only_requirements {
                let section = section_name(&headings);
                out.push(&section, tail, None);
            } else {
                out.preview.skipped += 1;
            }
            continue;
        }
        // 「掌握：」单独一行，或者「识记：市场的概念；…」。
        if let Some((level, rest)) = level_label(body) {
            let at = rank.unwrap_or(RANK_BULLET);
            carried = Some((level, at));
            if collecting(column, only_requirements) {
                if !rest.is_empty() {
                    let section = section_name(&headings);
                    out.push(&section, rest, Some(level));
                }
            } else {
                out.preview.skipped += 1;
            }
            continue;
        }

        let in_content = matches!(column, Some((Mark::Content | Mark::Skip, _)));
        let heading = heading_rank(&parsed, index, in_content);
        if let Some(rank) = heading {
            if column.is_some_and(|(_, at)| rank <= at) {
                column = None;
            }
            carried = None;
            // 整份的标题不当成一章；有好几份（一门课一份）时留着，好分清是哪门课的。
            if is_title(body) && titles == 1 {
                continue;
            }
            headings.retain(|(level, _)| *level < rank);
            headings.push((rank, body.trim_end_matches(['：', ':', '。']).to_string()));
            continue;
        }
        if carried.is_some_and(|(_, at)| rank.is_some_and(|rank| rank <= at && at != RANK_BULLET)) {
            carried = None;
        }
        if collecting(column, only_requirements) {
            let section = section_name(&headings);
            out.push(&section, body, carried.map(|(level, _)| level));
        } else {
            out.preview.skipped += 1;
        }
    }
    out.preview
}

/// 「《高等数学》期末考试大纲」。
fn is_title(body: &str) -> bool {
    body.ends_with("大纲") && body.chars().count() <= 40
}

fn collecting(column: Option<(Mark, u16)>, only_requirements: bool) -> bool {
    match column.map(|(mark, _)| mark) {
        Some(Mark::Requirement) => true,
        Some(Mark::Skip) => false,
        Some(Mark::Content) | None => !only_requirements,
    }
}

/// 「识记：…」「【掌握】…」：返回（程度, 后面的字）。
fn level_label(text: &str) -> Option<(SyllabusLevel, &str)> {
    let open = text.trim_start_matches(['【', '[']);
    let (level, rest) = verb_at(open)?;
    let bracketed = open.len() < text.len();
    let rest = if bracketed {
        rest.strip_prefix(['】', ']'])?
    } else if rest.trim().is_empty() {
        // 光一个「会」「能」字不当标签。
        return (open.chars().count() >= 2).then_some((level, ""));
    } else {
        rest.strip_prefix(['：', ':'])?
    };
    Some((level, rest.trim_start_matches(['：', ':']).trim()))
}

/// 这一行是不是小节名，是的话在哪一层。
/// `in_content`：正在「考试内容」这类说明里，那里没编号的短行是一条条内容，不是小节名。
fn heading_rank(parsed: &[(Option<u16>, &str)], index: usize, in_content: bool) -> Option<u16> {
    let (rank, body) = parsed[index];
    if body.chars().count() > MAX_HEADING_CHARS
        || level_at_start(body).is_some()
        || level_at_end(body).is_some()
        || body.contains(['。', '；', ';', '|'])
    {
        return None;
    }
    let next = parsed[index + 1..]
        .iter()
        .find(|(_, body)| !body.is_empty());
    match rank {
        // 部分 / 章 / 节：后面有东西就是小节。
        Some(rank) if rank <= RANK_SECTION => next.map(|_| rank),
        // 有编号的：下一行比它低一层，或者是栏目名、没编号的内容。
        Some(rank) => {
            let (next_rank, next_body) = *next?;
            let deeper = match next_rank {
                Some(next_rank) => next_rank > rank,
                None => rank <= RANK_CN_PAREN || level_at_start(next_body).is_some(),
            };
            let labelled = mark_of(next_body).is_some_and(|mark| mark != Mark::Skip)
                || level_label(next_body).is_some();
            (deeper || labelled).then_some(rank)
        }
        // 没编号的短行（「高等数学」）：下面紧接着一节或一栏才算。
        None => {
            let (next_rank, next_body) = *next?;
            if body.chars().count() > 20 || body.contains(['，', ',', '、']) {
                return None;
            }
            if mark_of(next_body).is_some_and(|mark| mark != Mark::Skip) {
                return (!in_content).then_some(RANK_CN - 5);
            }
            next_rank
                .filter(|rank| *rank <= if in_content { RANK_CN } else { RANK_NUM })
                .map(|rank| rank - 5)
        }
    }
}

/// 最里面两层小节名连起来。
fn section_name(headings: &[(u16, String)]) -> String {
    let names: Vec<&str> = headings
        .iter()
        .map(|(_, name)| name.as_str())
        .filter(|name| !name.is_empty())
        .collect();
    names[names.len().saturating_sub(2)..].join(" · ")
}

/// 条目的主干：去掉要求动词和「概念」「性质」这类哪儿都有的词，按「、和与及」拆开。
/// 「理解极限的概念」→ ["极限"]；「掌握复合函数、反函数的概念」→ ["复合函数", "反函数"]。
pub fn core_phrases(text: &str) -> Vec<String> {
    const GENERIC: &[&str] = &[
        "基本概念",
        "基本性质",
        "基本方法",
        "基本理论",
        "基本原理",
        "基本公式",
        "基本思想",
        "基本内容",
        "基本运算",
        "概念",
        "定义",
        "性质",
        "含义",
        "意义",
        "内涵",
        "特点",
        "特征",
        "方法",
        "公式",
        "定理",
        "原理",
        "内容",
        "作用",
        "应用",
        "计算",
        "求法",
        "表示法",
        "运算",
        "类型",
        "分类",
        "步骤",
        "条件",
        "图形",
        "图像",
        "思想",
    ];
    let mut body = text;
    while let Some((_, rest)) = level_at_start(body) {
        body = rest;
    }
    let mut phrases: Vec<String> = Vec::new();
    for part in body.split([
        '、', '，', ',', '；', ';', '。', '和', '与', '及', '（', '）', '(', ')',
    ]) {
        let mut part = part.trim().trim_start_matches(['其', '的']).trim();
        loop {
            let before = part;
            for word in GENERIC {
                // 「牛顿定理」这类剥掉「定理」就只剩人名：只剥「的定理」「的概念」。
                if let Some(rest) = part.strip_suffix(word) {
                    if rest.is_empty() || rest.ends_with('的') {
                        part = rest.trim_end_matches('的').trim();
                    }
                }
            }
            if part == before {
                break;
            }
        }
        if part.chars().count() >= 2 {
            phrases.push(part.to_string());
        }
    }
    phrases
}

#[cfg(test)]
mod tests {
    use super::*;
    use SyllabusLevel::{Apply, Know, Master, Understand};

    fn texts(preview: &SyllabusPreview) -> Vec<&str> {
        preview
            .items
            .iter()
            .map(|item| item.text.as_str())
            .collect()
    }

    fn rows(preview: &SyllabusPreview) -> Vec<(&str, &str, Option<SyllabusLevel>)> {
        preview
            .items
            .iter()
            .map(|item| (item.section.as_str(), item.text.as_str(), item.level))
            .collect()
    }

    /// 仿考研数学大纲的样子写的（不是原文）。
    const MATH: &str = "考试形式和试卷结构\n一、试卷满分及考试时间\n试卷满分为150分\n\
        高等数学\n一、函数、极限、连续\n考试内容\n函数的概念及表示法　函数的有界性\n数列极限的定义\n\
        考试要求\n1．理解函数的概念，掌握函数的表示法，会建立应用问题的函数\n关系．\n\
        2．了解函数的有界性、单调性和奇偶性．\n二、一元函数微分学\n考试内容\n导数的概念\n考试要求\n\
        1．理解导数的概念，并会求平面曲线的切线方程．\n线性代数\n一、行列式\n考试要求\n\
        1．了解行列式的概念，掌握行列式的性质．\n";

    #[test]
    fn a_maths_syllabus_keeps_only_the_requirements_and_splits_each_verb() {
        let preview = parse_syllabus(MATH);
        assert_eq!(
            rows(&preview),
            [
                (
                    "高等数学 · 函数、极限、连续",
                    "理解函数的概念",
                    Some(Understand)
                ),
                (
                    "高等数学 · 函数、极限、连续",
                    "掌握函数的表示法",
                    Some(Master)
                ),
                (
                    "高等数学 · 函数、极限、连续",
                    "会建立应用问题的函数关系",
                    Some(Apply)
                ),
                (
                    "高等数学 · 函数、极限、连续",
                    "了解函数的有界性、单调性和奇偶性",
                    Some(Know)
                ),
                (
                    "高等数学 · 一元函数微分学",
                    "理解导数的概念",
                    Some(Understand)
                ),
                (
                    "高等数学 · 一元函数微分学",
                    "会求平面曲线的切线方程",
                    Some(Apply)
                ),
                ("线性代数 · 行列式", "了解行列式的概念", Some(Know)),
                ("线性代数 · 行列式", "掌握行列式的性质", Some(Master)),
            ]
        );
        assert!(preview.skipped > 0, "考试内容和试卷结构算跳过的");
        assert!(!preview.truncated);
    }

    #[test]
    fn numbered_outlines_without_verbs_use_their_nesting() {
        let preview = parse_syllabus(
            "第一章 绪论\n（一）数据结构的基本概念\n1. 数据与数据元素\n2. 逻辑结构\n（二）算法\n1. 时间复杂度\n\
             第二章 线性表\n2.1 顺序表\n2.2 链表\n参考书目\n1. 严蔚敏《数据结构》\n",
        );
        assert_eq!(
            rows(&preview),
            [
                ("绪论 · 数据结构的基本概念", "数据与数据元素", None),
                ("绪论 · 数据结构的基本概念", "逻辑结构", None),
                ("绪论 · 算法", "时间复杂度", None),
                ("线性表", "顺序表", None),
                ("线性表", "链表", None),
            ]
        );
    }

    #[test]
    fn level_labels_apply_to_what_follows_them() {
        let preview = parse_syllabus(
            "第一章 市场\n一、学习目的与要求\n认识市场在经济里的位置。\n二、考核知识点与考核要求\n\
             1．识记：（1）市场的概念；（2）市场的类型。\n2．领会：市场机制\n3．简单应用：\n（1）供求分析\n（2）价格分析\n",
        );
        assert_eq!(
            rows(&preview),
            [
                ("市场", "市场的概念", Some(Know)),
                ("市场", "市场的类型", Some(Know)),
                ("市场", "市场机制", Some(Understand)),
                ("市场", "供求分析", Some(Apply)),
                ("市场", "价格分析", Some(Apply)),
            ]
            .map(|(section, text, level)| (section, text, level))
        );
    }

    #[test]
    fn plain_paragraphs_and_trailing_levels_work_too() {
        let preview = parse_syllabus(
            "掌握心力衰竭的分型。熟悉其诊断标准；了解流行病学。\n\n细胞膜的结构（掌握）\n酶促反应 | 理解 |\n",
        );
        assert_eq!(
            rows(&preview),
            [
                ("", "掌握心力衰竭的分型", Some(Master)),
                ("", "熟悉其诊断标准", Some(Understand)),
                ("", "了解流行病学", Some(Know)),
                ("", "细胞膜的结构", Some(Master)),
                ("", "酶促反应", Some(Understand)),
            ]
        );
    }

    #[test]
    fn words_that_only_look_like_requirements_do_not_split_a_line() {
        let preview = parse_syllabus(
            "1. 了解能量守恒、能级跃迁、会计要素和应力分析\n2. 会计算利息，能力分析、能源转换\n3. 学生应掌握供求关系",
        );
        assert_eq!(
            rows(&preview),
            [
                ("", "了解能量守恒、能级跃迁、会计要素和应力分析", Some(Know)),
                ("", "会计算利息，能力分析、能源转换", Some(Apply)),
                ("", "学生应掌握供求关系", Some(Master)),
            ]
        );
    }

    #[test]
    fn markdown_and_word_headings_make_sections() {
        let preview = parse_syllabus(
            "# 第一章 极限\n## 考试要求\n1. 理解极限的概念\n# 第二章 导数\n## 考试要求\n理解导数的概念\n",
        );
        assert_eq!(
            rows(&preview),
            [
                ("极限", "理解极限的概念", Some(Understand)),
                ("导数", "理解导数的概念", Some(Understand)),
            ]
        );
    }

    #[test]
    fn edited_items_are_tidied_and_get_a_new_id() {
        let mut items = parse_syllabus("理解极限\n了解连续\n掌握导数").items;
        let old = items[0].id.clone();
        items[0].text = "  理解　函数的 极限 ".into();
        items[1].text = "掌握导数".into();
        let cleaned = clean_items(items.clone(), true);
        assert_eq!(
            cleaned
                .iter()
                .map(|item| item.text.as_str())
                .collect::<Vec<_>>(),
            ["理解 函数的 极限", "掌握导数"]
        );
        assert_ne!(cleaned[0].id, old);
        assert_eq!(
            clean_items(items, false)[0].id,
            old,
            "同步来的沿用原来的 id"
        );
    }

    #[test]
    fn a_syllabus_read_from_a_pdf_page_by_page_splits_cleanly() {
        // 前端 extractPdfLines 从一份 A5 PDF 里读出来的样子。
        let preview = parse_syllabus(
            "机器学习导论 考试大纲\n考试形式：闭卷，120 分钟，满分 100 分。\n一、优化方法\n考试内容\n\
             梯度 学习率 随机梯度下降 牛顿法 动量法\n考试要求\n1．理解梯度的概念，掌握梯度下降法的迭代公式。\n\
             2．掌握学习率的选取与学习率衰减。\n二、模型与泛化\n考试要求\n\
             1．理解交叉验证的作用，会用 k 折交叉验证选择超参数，并能说明为什么\n测试集不能参与选择。\n2．了解早停法。",
        );
        let got: Vec<(&str, &str)> = preview
            .items
            .iter()
            .map(|item| (item.section.as_str(), item.text.as_str()))
            .collect();
        assert_eq!(
            got,
            [
                ("优化方法", "理解梯度的概念"),
                ("优化方法", "掌握梯度下降法的迭代公式"),
                ("优化方法", "掌握学习率的选取与学习率衰减"),
                ("模型与泛化", "理解交叉验证的作用"),
                ("模型与泛化", "会用 k 折交叉验证选择超参数"),
                ("模型与泛化", "能说明为什么测试集不能参与选择"),
                ("模型与泛化", "了解早停法"),
            ]
        );
    }

    #[test]
    fn a_syllabus_read_from_a_photo_splits_cleanly() {
        // Tesseract 从一张拍歪的照片里认出来的样子：编号和句号前面多了空格。
        let preview = parse_syllabus(
            "《高等数学 (上) 》期末考试大纲\n一、函数、极限、连续\n考试要求\n\
             1. 理解函数的概念，掌握函数的表示法 ， 会建立应用问题的函数关系 .\n\
             4 . 掌握极限存在的两个准则，并会利用它们求极限 ， 掌握利用两个重要极限求\n\
             极限的方法 .\n二、一元函数微分学\n考试要求\n\
             2 . 掌握导数的四则运算法则和复合函数的求导法则 -\n三、试卷结构\n满分 100 分，考试时间 120 分钟 .",
        );
        let got: Vec<(&str, &str)> = preview
            .items
            .iter()
            .map(|item| (item.section.as_str(), item.text.as_str()))
            .collect();
        assert_eq!(
            got,
            [
                ("函数、极限、连续", "理解函数的概念"),
                ("函数、极限、连续", "掌握函数的表示法"),
                ("函数、极限、连续", "会建立应用问题的函数关系"),
                ("函数、极限、连续", "掌握极限存在的两个准则"),
                ("函数、极限、连续", "会利用它们求极限"),
                ("函数、极限、连续", "掌握利用两个重要极限求极限的方法"),
                (
                    "一元函数微分学",
                    "掌握导数的四则运算法则和复合函数的求导法则"
                ),
            ]
        );
        // 几门课的大纲贴在一起：标题留着，分得清是哪门课。
        let preview = parse_syllabus(
            "高等数学考试大纲\n一、极限\n1. 理解极限\n线性代数考试大纲\n一、行列式\n1. 掌握行列式的性质",
        );
        assert_eq!(preview.items[1].section, "线性代数考试大纲 · 行列式");
    }

    #[test]
    fn lines_broken_by_the_page_width_are_put_back_together() {
        let preview = parse_syllabus(
            "第三章 树\n1. 二叉树的顺序存储结构和链式存储结构，遍历以及线索二叉树的基本概念\n和构造方法\n2. 哈夫曼树\n\
             线性代数\n一、行列式\n1. 掌握用行列式的性质和按行展开定理计算行列式\n二、矩阵\n1. 理解矩阵的概念\n",
        );
        assert_eq!(
            texts(&preview),
            [
                "二叉树的顺序存储结构和链式存储结构，遍历以及线索二叉树的基本概念和构造方法",
                "哈夫曼树",
                "掌握用行列式的性质和按行展开定理计算行列式",
                "理解矩阵的概念",
            ]
        );
        assert_eq!(preview.items[2].section, "线性代数 · 行列式");
        // 没标点的一行后面跟着科目名：不接到上一条后面。
        let preview = parse_syllabus(
            "高等数学\n一、极限\n1. 掌握利用两个重要极限求极限的方法并会灵活运用\n线性代数\n一、行列式\n1. 了解行列式的概念\n",
        );
        assert_eq!(preview.items.last().unwrap().section, "线性代数 · 行列式");
    }

    #[test]
    fn brackets_hold_a_clause_together() {
        assert_eq!(
            split_clauses("掌握求导法则（四则运算；复合函数，会用链式法则），会求高阶导数"),
            [
                "掌握求导法则（四则运算；复合函数，会用链式法则）",
                "会求高阶导数"
            ]
        );
    }

    #[test]
    fn limits_are_kept_and_reported() {
        let many: String = (0..MAX_ITEMS + 5)
            .map(|i| format!("{}. 了解第{i}种方法的来历\n", i % 90 + 1))
            .collect();
        let preview = parse_syllabus(&many);
        assert_eq!(preview.items.len(), MAX_ITEMS);
        assert!(preview.truncated);

        let long = parse_syllabus(&format!("掌握{}", "很长的一条".repeat(60)));
        assert_eq!(long.items[0].text.chars().count(), MAX_ITEM_CHARS);
        assert!(parse_syllabus("   \n\n").items.is_empty());
    }

    #[test]
    fn unchanged_items_keep_their_id_when_the_text_is_edited() {
        let before = parse_syllabus("一、极限\n考试要求\n1. 理解极限的概念\n2. 了解连续\n");
        let after = parse_syllabus("一、极限\n考试要求\n1. 掌握夹逼准则\n2. 理解极限的概念\n");
        assert_eq!(before.items[0].id, after.items[1].id);
        assert_eq!(texts(&after), ["掌握夹逼准则", "理解极限的概念"]);
        // 同一节里写了两遍的只留一条。
        assert_eq!(parse_syllabus("理解极限\n理解极限\n").items.len(), 1);
    }

    #[test]
    fn the_core_of_an_item_drops_the_verb_and_generic_words() {
        assert_eq!(core_phrases("理解极限的概念"), ["极限"]);
        assert_eq!(
            core_phrases("掌握复合函数、反函数的概念与性质"),
            ["复合函数", "反函数"]
        );
        assert_eq!(core_phrases("了解连续函数的性质"), ["连续函数"]);
        assert_eq!(core_phrases("掌握牛顿第二定律及其应用"), ["牛顿第二定律"]);
        assert_eq!(core_phrases("了解拉格朗日中值定理"), ["拉格朗日中值定理"]);
        assert!(core_phrases("掌握基本概念").is_empty());
    }
}
