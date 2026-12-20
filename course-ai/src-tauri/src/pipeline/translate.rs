//! 字幕翻译：把讲稿逐句翻成目标语言，供播放器显示双语 / 译文字幕。
//!
//! 三步（借 VideoLingo 的「翻译 → 检查 → 润色」）：
//!
//! 1. **术语表**：这一讲第一次翻时，AI 从讲稿里挑术语和译法补进课程的术语表（`pipeline/glossary.rs`）；
//! 2. **翻译**：一批约 40 句，每句带编号送给模型，按编号对回分句；同时带上前几句的原文和译文
//!    当上文、这批句子里出现的术语当硬约束。模型偶尔会合并或拆开句子——编号对不齐的那一批改成逐句翻，
//!    绝不让一处错位把后面所有字幕都挤歪；
//! 3. **检查和润色**：本地逐句查——空着的、没译成目标语言的、术语没照用的、按这句的时长读不过来的——
//!    只把有问题的句子连同问题交给模型改一次。之前翻好的句子只查术语（改了术语表再点翻译就会跟着改）。

use crate::commands::transcripts::{list_segments, TranscriptSegment};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::{ChatMessage, ChatRequest, Provider};
use crate::pipeline::glossary::{self, script_counts, terms_in, GlossaryTerm};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};

const BATCH: usize = 40;
/// 润色一批最多这么多句（每句带原文、现译和问题，比翻译的一批长）。
const POLISH_BATCH: usize = 20;
/// 翻译时带上前面几句当上文。
const CONTEXT_LINES: usize = 3;
/// 一批提示词里最多带这么多条术语。
const BATCH_TERMS: usize = 60;
/// 时长算出的字数上限再放宽这么多：讲课的句子要译全，只拦明显啰嗦的。
const BUDGET_SLACK: f64 = 1.3;

/// 支持的目标语言：代码 → 提示词里的语言名。
pub fn language_name(lang: &str) -> Option<&'static str> {
    match lang {
        "zh" => Some("简体中文"),
        "en" => Some("English"),
        "ja" => Some("日本語"),
        "ko" => Some("한국어"),
        _ => None,
    }
}

/// 每秒读得过来的字数（常见字幕规范：中文 9、日文 7、韩文 12、英文 17 字符 / 秒）。
fn reading_rate(lang: &str) -> f64 {
    match lang {
        "zh" => 9.0,
        "ja" => 7.0,
        "ko" => 12.0,
        _ => 17.0,
    }
}

/// 再短的句子也给这么多字。
fn min_budget(lang: &str) -> usize {
    match lang {
        "zh" | "ja" => 12,
        "ko" => 16,
        _ => 32,
    }
}

/// 字幕上的长度：英文按字符（连续空白算一个），中日韩不算空白。
pub fn display_len(lang: &str, text: &str) -> usize {
    if lang == "en" {
        text.split_whitespace()
            .map(|w| w.chars().count() + 1)
            .sum::<usize>()
            .saturating_sub(1)
    } else {
        text.chars().filter(|c| !c.is_whitespace()).count()
    }
}

/// 这句字幕在屏幕上停多久就给多少字（放宽 `BUDGET_SLACK`，至少 `min_budget`）。
pub fn length_budget(lang: &str, duration_ms: i64) -> usize {
    let seconds = duration_ms.max(0) as f64 / 1000.0;
    ((seconds * reading_rate(lang) * BUDGET_SLACK).ceil() as usize).max(min_budget(lang))
}

/// 本地检查查出来的问题。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Problem {
    Empty,
    Untranslated,
    Term { source: String, target: String },
    TooLong { limit: usize },
}

impl Problem {
    fn describe(&self, lang: &str, language: &str) -> String {
        match self {
            Problem::Empty => "没有译文，补上".into(),
            Problem::Untranslated => format!("没译成{language}"),
            Problem::Term { source, target } => format!("术语「{source}」要译成「{target}」"),
            Problem::TooLong { limit } if lang == "en" => {
                format!("太长读不过来，压到 {limit} 个字符以内，意思不丢")
            }
            Problem::TooLong { limit } => format!("太长读不过来，压到 {limit} 字以内，意思不丢"),
        }
    }
}

/// 查一句译文。`full` 为假时（之前翻好的句子）只查术语。
pub fn check_line(
    lang: &str,
    source: &str,
    translation: &str,
    duration_ms: i64,
    terms: &[GlossaryTerm],
    full: bool,
) -> Vec<Problem> {
    let translation = translation.trim();
    if full && translation.is_empty() {
        return vec![Problem::Empty];
    }
    let mut problems = Vec::new();
    if full {
        let (target, letters) = script_counts(lang, translation);
        if letters >= 4 && target == 0 {
            problems.push(Problem::Untranslated);
        }
    }
    let lowered = translation.to_lowercase();
    for term in terms_in(source, terms) {
        if !lowered.contains(&term.target.trim().to_lowercase()) {
            problems.push(Problem::Term {
                source: term.source.clone(),
                target: term.target.clone(),
            });
        }
    }
    if full {
        let limit = length_budget(lang, duration_ms);
        if display_len(lang, translation) > limit {
            problems.push(Problem::TooLong { limit });
        }
    }
    problems
}

pub fn batch_request(
    model: &str,
    language: &str,
    lines: &[&str],
    terms: &[&GlossaryTerm],
    context: &[(&str, &str)],
) -> ChatRequest {
    let mut content = String::new();
    if !terms.is_empty() {
        content.push_str("【术语表】（照这个译法）\n");
        for term in terms {
            content.push_str(&format!("{} → {}\n", term.source, term.target));
        }
        content.push('\n');
    }
    if !context.is_empty() {
        content.push_str("【上文】（只供理解，不要翻译、不要输出）\n");
        for (source, translation) in context {
            content.push_str(&format!("{} → {}\n", source.trim(), translation.trim()));
        }
        content.push('\n');
    }
    if !content.is_empty() {
        content.push_str("【待翻译】\n");
    }
    for (i, line) in lines.iter().enumerate() {
        content.push_str(&format!("{}. {}\n", i + 1, line.trim()));
    }
    let terms_rule = if terms.is_empty() {
        ""
    } else {
        "术语表里的词一律照表翻译。"
    };
    ChatRequest {
        model: model.to_string(),
        system: Some(format!(
            "你是课程字幕翻译。把每一行翻译成{language}，语气自然、术语准确，像字幕一样简洁（观众要边看边读）。\
             {terms_rule}输入多少行就输出多少行，保留行首编号「N. 」，一行对一行，不合并、不拆分、不解释。\
             原文已是{language}的行原样输出。"
        )),
        cacheable_context: None,
        messages: vec![ChatMessage::user(content)],
        temperature: 0.2,
        tools: Vec::new(),
        label: "translate",
    }
}

/// 一句待润色的译文：原文、现译、问题。
pub struct Flagged<'a> {
    pub segment: &'a TranscriptSegment,
    pub translation: String,
    pub problems: Vec<Problem>,
}

pub fn polish_request(model: &str, lang: &str, language: &str, items: &[Flagged]) -> ChatRequest {
    let mut content = String::new();
    for (i, item) in items.iter().enumerate() {
        let problems: Vec<String> = item
            .problems
            .iter()
            .map(|p| p.describe(lang, language))
            .collect();
        content.push_str(&format!(
            "{}. 原文：{}\n   现译：{}\n   要改：{}\n",
            i + 1,
            item.segment.text.trim(),
            item.translation.trim(),
            problems.join("；")
        ));
    }
    ChatRequest {
        model: model.to_string(),
        system: Some(format!(
            "你是课程字幕校对。每一条给出原文、现在的{language}译文和要改的地方，照要求改好译文。\
             只改指出的问题，别的保持原样。每条输出一行「N. 改好的译文」，编号和输入一致，不输出原文，不解释。"
        )),
        cacheable_context: None,
        messages: vec![ChatMessage::user(content)],
        temperature: 0.2,
        tools: Vec::new(),
        label: "translate_polish",
    }
}

/// 模型有时在改好的译文前面带上「译文：」之类的标签，去掉。
fn strip_label(text: &str) -> &str {
    let text = text.trim();
    for label in ["改好的译文", "改后", "译文", "现译"] {
        if let Some(rest) = text.strip_prefix(label) {
            if let Some(rest) = rest.strip_prefix(['：', ':']) {
                return rest.trim();
            }
        }
    }
    text
}

/// 按编号解析模型输出。编号必须恰好是 1..=expected 各一次，否则返回 None（交给逐句兜底）。
pub fn parse_numbered(content: &str, expected: usize) -> Option<Vec<String>> {
    let mut out: Vec<Option<String>> = vec![None; expected];
    for line in content.lines() {
        let line = line.trim();
        let Some((num, rest)) = line.split_once(['.', '、', '．']) else {
            continue;
        };
        let Ok(n) = num.trim().parse::<usize>() else {
            continue;
        };
        if n == 0 || n > expected || out[n - 1].is_some() {
            return None;
        }
        out[n - 1] = Some(rest.trim().to_string());
    }
    out.into_iter().collect()
}

async fn translate_one(
    provider: &Provider,
    model: &str,
    language: &str,
    line: &str,
    terms: &[GlossaryTerm],
    cancel: &AtomicBool,
) -> AppResult<String> {
    let line_terms = terms_in(line, terms);
    let content = complete_unless_canceled(
        provider,
        &batch_request(model, language, &[line], &line_terms, &[]),
        cancel,
    )
    .await?;
    Ok(parse_numbered(&content, 1)
        .and_then(|mut v| v.pop())
        .unwrap_or_else(|| content.trim().to_string()))
}

/// 请求模型，等的时候按了停止就立刻放弃这次请求、按「已取消」收场。
///
/// 一批 40 句的翻译要等几十秒：以前只在批与批之间看停止，按了停止，这一批照样等完、
/// 照样计费，还会写进库里。
async fn complete_unless_canceled(
    provider: &Provider,
    req: &crate::llm::ChatRequest,
    cancel: &AtomicBool,
) -> AppResult<String> {
    match crate::llm::complete_or_cancel(provider, req, cancel).await? {
        Some(content) => Ok(content),
        None => Err(AppError::Other("已取消".into())),
    }
}

async fn store(
    db: &Db,
    video_id: &str,
    lang: &str,
    rows: &[(&TranscriptSegment, String)],
) -> AppResult<()> {
    if rows.is_empty() {
        return Ok(());
    }
    let mut tx = db.begin_write().await?;
    for (segment, text) in rows {
        sqlx::query(
            "INSERT INTO transcript_translations(video_id,segment_idx,lang,source_text,text) VALUES (?,?,?,?,?)
             ON CONFLICT(video_id,segment_idx,lang) DO UPDATE SET source_text=excluded.source_text, text=excluded.text",
        )
        .bind(video_id)
        .bind(segment.segment_idx)
        .bind(lang)
        .bind(&segment.text)
        .bind(text)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

fn check_cancel(cancel: &AtomicBool) -> AppResult<()> {
    if cancel.load(Ordering::SeqCst) {
        return Err(AppError::Other("已取消".into()));
    }
    Ok(())
}

/// 进行到哪一步。
#[derive(serde::Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TranslatePhase {
    Glossary,
    Translate,
    Polish,
}

#[derive(serde::Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TranslateOutcome {
    /// 本次新翻的句数。
    pub translated: usize,
    /// 检查后改过的句数。
    pub polished: usize,
    /// 术语表新加了几条。
    pub terms_added: usize,
}

// 播放时先交付当前句和紧邻的几句，再向后翻译，最后补齐前面。切分处不跨片拼接上下文。
fn translation_batches<T>(todo: &[T], start: Option<usize>) -> impl Iterator<Item = &[T]> {
    let (before, after) = todo.split_at(start.unwrap_or(0).min(todo.len()));
    let first = if start.is_some() {
        after.len().min(4)
    } else {
        0
    };
    after[..first]
        .chunks(BATCH)
        .chain(after[first..].chunks(BATCH))
        .chain(before.chunks(BATCH))
}

/// 翻译整段讲稿。已有、且原文没变的译文跳过（断点续跑 / 只补改过的句子），但仍按术语表检查。
#[allow(clippy::too_many_arguments)]
pub async fn translate_video(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    lang: &str,
    caption_start_ms: Option<i64>,
    cancel: &AtomicBool,
    on_progress: &mut (dyn FnMut(TranslatePhase, usize, usize) + Send),
) -> AppResult<TranslateOutcome> {
    let language = language_name(lang)
        .ok_or_else(|| AppError::Other(format!("unsupported language {lang}")))?;
    let segments = list_segments(db, video_id).await?;
    if segments.is_empty() {
        return Err(AppError::NotFound("no transcript to translate".into()));
    }
    let done: Vec<(i64, String, String)> = sqlx::query_as(
        "SELECT segment_idx, source_text, text FROM transcript_translations WHERE video_id=? AND lang=?",
    )
    .bind(video_id)
    .bind(lang)
    .fetch_all(&db.pool)
    .await?;
    let source_of: HashMap<i64, &str> = segments
        .iter()
        .map(|s| (s.segment_idx, s.text.as_str()))
        .collect();
    // 原文没变的现有译文。
    let mut current: HashMap<i64, String> = done
        .into_iter()
        .filter(|(idx, source, text)| {
            !text.trim().is_empty() && source_of.get(idx) == Some(&source.as_str())
        })
        .map(|(idx, _, text)| (idx, text))
        .collect();
    let mut outcome = TranslateOutcome::default();

    // 1. 术语表：这一讲还没挑过就挑一次。
    let course_id = glossary::course_of_video(db, video_id).await?;
    let mut terms = glossary::load(db, &course_id, lang).await?;
    // 播放器直接复用课程术语表，不为首屏字幕另发一轮全文术语提取请求。
    if caption_start_ms.is_none() && !terms.extracted.iter().any(|v| v == video_id) {
        check_cancel(cancel)?;
        let lines: Vec<&str> = segments
            .iter()
            .map(|s| s.text.trim())
            .filter(|t| !t.is_empty())
            .collect();
        let whole = lines.join("\n");
        if !glossary::already_in(lang, &whole) {
            on_progress(TranslatePhase::Glossary, 0, 1);
            let resp = provider
                .complete(&glossary::extraction_request(
                    model,
                    language,
                    &lines,
                    &terms.terms,
                ))
                .await?;
            outcome.terms_added = glossary::merge_extracted(
                &mut terms,
                glossary::parse_extracted(&resp.content),
                &whole,
            );
            on_progress(TranslatePhase::Glossary, 1, 1);
        }
        terms.extracted.push(video_id.to_string());
        glossary::store(db, &terms).await?;
    }
    let terms = terms.terms;

    // 2. 翻译还没有译文的句子。
    let todo: Vec<(usize, &TranscriptSegment)> = segments
        .iter()
        .enumerate()
        .filter(|(_, s)| !s.text.trim().is_empty() && !current.contains_key(&s.segment_idx))
        .collect();
    let total = todo.len();
    let mut fresh: HashSet<i64> = HashSet::new();
    on_progress(TranslatePhase::Translate, 0, total);
    let start =
        caption_start_ms.map(|ms| todo.iter().position(|(_, s)| s.end_ms > ms).unwrap_or(0));
    for batch in translation_batches(&todo, start) {
        check_cancel(cancel)?;
        let lines: Vec<&str> = batch.iter().map(|(_, s)| s.text.as_str()).collect();
        let mut batch_terms: Vec<&GlossaryTerm> = Vec::new();
        for line in &lines {
            for term in terms_in(line, &terms) {
                if batch_terms.len() < BATCH_TERMS && !batch_terms.contains(&term) {
                    batch_terms.push(term);
                }
            }
        }
        let first = batch[0].0;
        let context: Vec<(&str, &str)> = segments[..first]
            .iter()
            .rev()
            .filter_map(|s| {
                current
                    .get(&s.segment_idx)
                    .map(|t| (s.text.as_str(), t.as_str()))
            })
            .take(CONTEXT_LINES)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        let content = complete_unless_canceled(
            provider,
            &batch_request(model, language, &lines, &batch_terms, &context),
            cancel,
        )
        .await?;
        let texts = match parse_numbered(&content, lines.len()) {
            Some(texts) => texts,
            None => {
                let mut texts = Vec::with_capacity(lines.len());
                for line in &lines {
                    check_cancel(cancel)?;
                    texts.push(
                        translate_one(provider, model, language, line, &terms, cancel).await?,
                    );
                }
                texts
            }
        };
        let rows: Vec<(&TranscriptSegment, String)> =
            batch.iter().map(|(_, s)| *s).zip(texts).collect();
        store(db, video_id, lang, &rows).await?;
        for (segment, text) in rows {
            fresh.insert(segment.segment_idx);
            current.insert(segment.segment_idx, text);
        }
        outcome.translated += batch.len();
        on_progress(TranslatePhase::Translate, outcome.translated, total);
    }

    // 3. 检查，有问题的句子交给模型改一次。
    let flagged: Vec<Flagged> = segments
        .iter()
        .filter_map(|s| {
            if caption_start_ms.is_some() && !fresh.contains(&s.segment_idx) {
                return None;
            }
            let translation = current.get(&s.segment_idx)?;
            let problems = check_line(
                lang,
                &s.text,
                translation,
                s.end_ms - s.start_ms,
                &terms,
                fresh.contains(&s.segment_idx),
            );
            (!problems.is_empty()).then(|| Flagged {
                segment: s,
                translation: translation.clone(),
                problems,
            })
        })
        .collect();
    let total = flagged.len();
    let mut checked = 0;
    for batch in flagged.chunks(POLISH_BATCH) {
        check_cancel(cancel)?;
        on_progress(TranslatePhase::Polish, checked, total);
        let content = complete_unless_canceled(
            provider,
            &polish_request(model, lang, language, batch),
            cancel,
        )
        .await?;
        // 编号对不齐就不改这一批：第一遍的译文照留。
        if let Some(texts) = parse_numbered(&content, batch.len()) {
            let rows: Vec<(&TranscriptSegment, String)> = batch
                .iter()
                .zip(texts)
                .filter_map(|(item, text)| {
                    let text = strip_label(&text).to_string();
                    (!text.is_empty() && text != item.translation).then_some((item.segment, text))
                })
                .collect();
            store(db, video_id, lang, &rows).await?;
            outcome.polished += rows.len();
        }
        checked += batch.len();
        on_progress(TranslatePhase::Polish, checked, total);
    }
    Ok(outcome)
}

#[derive(serde::Serialize, sqlx::FromRow, Debug, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TranslationRow {
    pub segment_idx: i64,
    pub text: String,
}

/// 读取某语言的译文，只返回原文仍与当前字幕一致的那些。
pub async fn current_translations(
    db: &Db,
    video_id: &str,
    lang: &str,
) -> AppResult<Vec<TranslationRow>> {
    Ok(sqlx::query_as(
        "SELECT t.segment_idx, t.text FROM transcript_translations t
         JOIN transcripts s ON s.video_id=t.video_id AND s.segment_idx=t.segment_idx AND s.text=t.source_text
         WHERE t.video_id=? AND t.lang=? ORDER BY t.segment_idx",
    )
    .bind(video_id)
    .bind(lang)
    .fetch_all(&db.pool)
    .await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::ChatResponse;

    fn reply(content: &str) -> ChatResponse {
        ChatResponse {
            content: content.into(),
            tool_calls: Vec::new(),
            usage: None,
            truncated: false,
        }
    }

    #[test]
    fn player_prioritizes_now_without_skipping_or_repeating_segments() {
        let items: Vec<_> = (0..100).collect();
        let batches: Vec<_> = translation_batches(&items, Some(51)).collect();
        assert_eq!(batches[0], &[51, 52, 53, 54]);
        assert_eq!(batches[1][0], 55);
        let mut all: Vec<_> = batches.into_iter().flatten().copied().collect();
        all.sort_unstable();
        assert_eq!(all, items);
        assert_eq!(
            translation_batches(&items, None).next().unwrap().len(),
            BATCH
        );
    }

    #[test]
    fn parses_numbered_lines_in_any_order() {
        assert_eq!(
            parse_numbered("2. world\n1、hello\n\n", 2),
            Some(vec!["hello".to_string(), "world".to_string()])
        );
    }

    #[test]
    fn rejects_missing_duplicate_or_extra_numbers() {
        assert_eq!(parse_numbered("1. a", 2), None);
        assert_eq!(parse_numbered("1. a\n1. b", 2), None);
        assert_eq!(parse_numbered("1. a\n2. b\n3. c", 2), None);
    }

    #[test]
    fn prompt_numbers_every_line() {
        let req = batch_request(
            "m",
            "简体中文",
            &["Gradient descent", " step size "],
            &[],
            &[],
        );
        assert_eq!(
            req.messages[0].content,
            "1. Gradient descent\n2. step size\n"
        );
    }

    fn term(source: &str, target: &str) -> GlossaryTerm {
        GlossaryTerm {
            source: source.into(),
            target: target.into(),
            origin: crate::pipeline::glossary::TermOrigin::User,
        }
    }

    #[test]
    fn prompt_carries_terms_and_previous_lines_before_the_numbered_ones() {
        let gd = term("gradient descent", "梯度下降");
        let req = batch_request(
            "m",
            "简体中文",
            &["Gradient descent again"],
            &[&gd],
            &[("Hello", "你好")],
        );
        let content = &req.messages[0].content;
        assert!(content.starts_with("【术语表】"));
        assert!(content.contains("gradient descent → 梯度下降\n"));
        assert!(content.contains("【上文】"));
        assert!(content.contains("Hello → 你好\n"));
        assert!(content.ends_with("【待翻译】\n1. Gradient descent again\n"));
        assert!(req.system.unwrap().contains("照表翻译"));
        // 模型把上文抄回来也不影响按编号对齐。
        assert_eq!(
            parse_numbered("Hello → 你好\n1. 又是梯度下降", 1),
            Some(vec!["又是梯度下降".to_string()])
        );
    }

    #[test]
    fn length_budget_follows_how_long_the_line_stays_on_screen() {
        // 中文 9 字/秒，放宽 1.3 倍：4 秒 → 47 字；再短也给 12 字。
        assert_eq!(length_budget("zh", 4000), 47);
        assert_eq!(length_budget("zh", 300), 12);
        assert_eq!(length_budget("en", 0), 32);
        assert_eq!(display_len("en", "two  words "), 9);
        assert_eq!(display_len("zh", "梯度 下降。"), 5);
    }

    #[test]
    fn checks_flag_empty_untranslated_term_and_overlong_lines() {
        let terms = vec![term("gradient descent", "梯度下降")];
        assert_eq!(
            check_line("zh", "Hi", " ", 2000, &terms, true),
            vec![Problem::Empty]
        );
        assert_eq!(
            check_line(
                "zh",
                "Use gradient descent",
                "Use gradient descent",
                2000,
                &terms,
                true
            ),
            vec![
                Problem::Untranslated,
                Problem::Term {
                    source: "gradient descent".into(),
                    target: "梯度下降".into()
                }
            ]
        );
        assert_eq!(
            check_line(
                "zh",
                "Use gradient descent",
                "用梯度下降",
                2000,
                &terms,
                true
            ),
            vec![]
        );
        let long = "这".repeat(30);
        assert_eq!(
            check_line("zh", "Short", &long, 1000, &terms, true),
            vec![Problem::TooLong { limit: 12 }]
        );
        // 之前翻好的句子只查术语。
        assert_eq!(
            check_line("zh", "Short", &long, 1000, &terms, false),
            vec![]
        );
        // 代码、公式这类没几个字母的不算没译。
        assert_eq!(check_line("zh", "x = 1", "x = 1", 1000, &[], true), vec![]);
    }

    #[test]
    fn polish_prompt_lists_source_translation_and_what_to_fix() {
        let segment = TranscriptSegment {
            id: 1,
            video_id: "v".into(),
            segment_idx: 0,
            start_ms: 0,
            end_ms: 1000,
            text: "Use gradient descent".into(),
        };
        let req = polish_request(
            "m",
            "zh",
            "简体中文",
            &[Flagged {
                segment: &segment,
                translation: "用梯度法".into(),
                problems: vec![
                    Problem::Term {
                        source: "gradient descent".into(),
                        target: "梯度下降".into(),
                    },
                    Problem::TooLong { limit: 12 },
                ],
            }],
        );
        assert_eq!(
            req.messages[0].content,
            "1. 原文：Use gradient descent\n   现译：用梯度法\n   要改：术语「gradient descent」要译成「梯度下降」；太长读不过来，压到 12 字以内，意思不丢\n"
        );
        assert_eq!(strip_label("译文：用梯度下降"), "用梯度下降");
        assert_eq!(strip_label("用梯度下降"), "用梯度下降");
    }

    async fn seeded() -> (Db, String) {
        seeded_with(&["Hello", "World", "Bye"]).await
    }

    async fn seeded_with(lines: &[&str]) -> (Db, String) {
        let db = Db::connect_and_migrate(&crate::db::test_db_path("translate"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(&db, "c".into(), "/tmp/c".into())
            .await
            .unwrap();
        let vid = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,source_type,file_path,data_dir,created_at,order_index)
             VALUES (?,?,?,?,?,?,?,?)",
        )
        .bind(&vid)
        .bind(&course.id)
        .bind("v")
        .bind("local")
        .bind("/tmp/v.mp4")
        .bind("/tmp/data")
        .bind(0i64)
        .bind(0i64)
        .execute(&db.pool)
        .await
        .unwrap();
        for (i, text) in lines.iter().enumerate() {
            sqlx::query("INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,?,?,?,?)")
                .bind(&vid)
                .bind(i as i64)
                .bind(i as i64 * 1000)
                .bind(i as i64 * 1000 + 900)
                .bind(*text)
                .execute(&db.pool)
                .await
                .unwrap();
        }
        (db, vid)
    }

    #[tokio::test]
    async fn player_starts_at_playhead_and_uses_cached_english_on_replay() {
        let (db, vid) = seeded_with(&["早上好", "中午好", "晚上好"]).await;
        let provider = Provider::Scripted {
            steps: std::sync::Mutex::new(vec![reply("1. Noon\n2. Evening"), reply("1. Morning")]),
        };
        for count in [3, 0] {
            let outcome = translate_video(
                &db,
                &provider,
                "m",
                &vid,
                "en",
                Some(1050),
                &AtomicBool::new(false),
                &mut |_, _, _| {},
            )
            .await
            .unwrap();
            assert_eq!(outcome.translated, count);
        }
        let rows = current_translations(&db, &vid, "en").await.unwrap();
        assert_eq!(rows[0].text, "Morning");
        assert_eq!(rows[1].text, "Noon");
        assert_eq!(rows[2].text, "Evening");
    }

    #[tokio::test]
    async fn translates_in_a_batch_and_falls_back_to_single_lines_on_mismatch() {
        let (db, vid) = seeded().await;
        // 先挑术语（没有）；第一次批量回答少了一行 → 逐句兜底三次。
        let provider = Provider::Scripted {
            steps: std::sync::Mutex::new(vec![
                reply("无"),
                reply("1. 你好\n2. 世界"),
                reply("1. 你好"),
                reply("1. 世界"),
                reply("再见"),
            ]),
        };
        let mut seen = Vec::new();
        let outcome = translate_video(
            &db,
            &provider,
            "m",
            &vid,
            "zh",
            None,
            &AtomicBool::new(false),
            &mut |phase, d, t| seen.push((phase, d, t)),
        )
        .await
        .unwrap();
        assert_eq!(
            outcome,
            TranslateOutcome {
                translated: 3,
                polished: 0,
                terms_added: 0
            }
        );
        assert_eq!(
            seen,
            vec![
                (TranslatePhase::Glossary, 0, 1),
                (TranslatePhase::Glossary, 1, 1),
                (TranslatePhase::Translate, 0, 3),
                (TranslatePhase::Translate, 3, 3)
            ]
        );
        let rows = current_translations(&db, &vid, "zh").await.unwrap();
        let texts: Vec<&str> = rows.iter().map(|r| r.text.as_str()).collect();
        assert_eq!(texts, vec!["你好", "世界", "再见"]);

        // 改了一句字幕：旧译文不再返回，重跑只补这一句（术语这一讲已经挑过，不再挑）。
        sqlx::query("UPDATE transcripts SET text='Goodbye' WHERE video_id=? AND segment_idx=2")
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(
            current_translations(&db, &vid, "zh").await.unwrap().len(),
            2
        );
        let provider = Provider::Scripted {
            steps: std::sync::Mutex::new(vec![reply("1. 再会")]),
        };
        let outcome = translate_video(
            &db,
            &provider,
            "m",
            &vid,
            "zh",
            None,
            &AtomicBool::new(false),
            &mut |_, _, _| {},
        )
        .await
        .unwrap();
        assert_eq!(outcome.translated, 1);
        assert_eq!(
            current_translations(&db, &vid, "zh").await.unwrap()[2].text,
            "再会"
        );
    }

    #[tokio::test]
    async fn glossary_terms_are_checked_and_broken_lines_polished() {
        let (db, vid) = seeded_with(&[
            "Today: gradient descent.",
            "Gradient descent needs a learning rate.",
            "That is all.",
        ])
        .await;
        let provider = Provider::Scripted {
            steps: std::sync::Mutex::new(vec![
                reply(
                    "gradient descent => 梯度下降\nlearning rate => 学习率\ntransformer => 变换器",
                ),
                reply("1. 今天讲梯度下降。\n2. 梯度法需要学习率。\n3. 就这些。"),
                reply("1. 梯度下降需要学习率。"),
            ]),
        };
        let outcome = translate_video(
            &db,
            &provider,
            "m",
            &vid,
            "zh",
            None,
            &AtomicBool::new(false),
            &mut |_, _, _| {},
        )
        .await
        .unwrap();
        assert_eq!(
            outcome,
            TranslateOutcome {
                translated: 3,
                polished: 1,
                terms_added: 2
            }
        );
        let texts =
            |rows: Vec<TranslationRow>| rows.into_iter().map(|r| r.text).collect::<Vec<_>>();
        assert_eq!(
            texts(current_translations(&db, &vid, "zh").await.unwrap()),
            vec!["今天讲梯度下降。", "梯度下降需要学习率。", "就这些。"]
        );
        let course = glossary::course_of_video(&db, &vid).await.unwrap();
        let saved = glossary::load(&db, &course, "zh").await.unwrap();
        assert_eq!(saved.terms.len(), 2);
        assert_eq!(saved.extracted, vec![vid.clone()]);

        // 用户把译法改成「梯度下降法」：再点翻译，不重翻，只把不合新术语的句子改掉。
        let mut terms = saved.terms.clone();
        terms[0].target = "梯度下降法".into();
        terms[0].origin = crate::pipeline::glossary::TermOrigin::User;
        glossary::save_terms(&db, &course, "zh", terms)
            .await
            .unwrap();
        let provider = Provider::Scripted {
            steps: std::sync::Mutex::new(vec![reply(
                "1. 今天讲梯度下降法。\n2. 改好的译文：梯度下降法需要学习率。",
            )]),
        };
        let outcome = translate_video(
            &db,
            &provider,
            "m",
            &vid,
            "zh",
            None,
            &AtomicBool::new(false),
            &mut |_, _, _| {},
        )
        .await
        .unwrap();
        assert_eq!(
            outcome,
            TranslateOutcome {
                translated: 0,
                polished: 2,
                terms_added: 0
            }
        );
        assert_eq!(
            texts(current_translations(&db, &vid, "zh").await.unwrap()),
            vec!["今天讲梯度下降法。", "梯度下降法需要学习率。", "就这些。"]
        );
    }

    #[tokio::test]
    async fn transcripts_already_in_the_target_language_skip_term_picking() {
        let (db, vid) = seeded_with(&["今天讲梯度下降", "就这些"]).await;
        let provider = Provider::Scripted {
            steps: std::sync::Mutex::new(vec![reply("1. 今天讲梯度下降\n2. 就这些")]),
        };
        let outcome = translate_video(
            &db,
            &provider,
            "m",
            &vid,
            "zh",
            None,
            &AtomicBool::new(false),
            &mut |_, _, _| {},
        )
        .await
        .unwrap();
        assert_eq!(outcome.translated, 2);
        assert_eq!(outcome.terms_added, 0);
    }

    #[tokio::test]
    async fn rejects_unknown_languages() {
        let (db, vid) = seeded().await;
        let provider = Provider::Mock {
            canned: String::new(),
        };
        assert!(translate_video(
            &db,
            &provider,
            "m",
            &vid,
            "xx",
            None,
            &AtomicBool::new(false),
            &mut |_, _, _| {}
        )
        .await
        .is_err());
    }
}
