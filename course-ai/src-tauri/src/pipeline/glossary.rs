//! 字幕翻译的术语表：按「课程 + 目标语言」一份（表 `translation_glossaries`）。
//!
//! 第一次翻某一讲时，AI 从讲稿里挑需要统一译法的术语补进来（只收讲稿里原样出现的词）；
//! 用户可以增删改，用户写的永远压过 AI 挑的。翻译时只把这批句子里出现的术语带进提示词，
//! 翻完逐句检查术语有没有照用（见 `pipeline/translate.rs`）。
//!
//! 进多设备同步：记录类型 `TranslationGlossary`，id 是「课程 id:语言」，整条后写胜。

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::{ChatMessage, ChatRequest};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// 一份术语表最多收这么多条（再多提示词里也带不下，用户也管不过来）。
pub const MAX_TERMS: usize = 300;
/// 每讲最多让 AI 挑这么多条。
pub const EXTRACT_MAX: usize = 30;
/// 术语原文 / 译法的长度上限（按字符）。
const TERM_MAX_CHARS: usize = 60;
/// 挑术语时送给模型的讲稿节选上限（按字符），太长就均匀截几段。
const EXCERPT_CHARS: usize = 12_000;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum TermOrigin {
    Ai,
    User,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct GlossaryTerm {
    pub source: String,
    pub target: String,
    pub origin: TermOrigin,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Glossary {
    pub course_id: String,
    pub lang: String,
    pub terms: Vec<GlossaryTerm>,
    /// 已经挑过术语的视频 id。
    #[serde(skip)]
    pub extracted: Vec<String>,
}

fn fold(text: &str) -> String {
    text.trim().to_lowercase()
}

/// 整理一份术语：去空白、去空项、截长度；同一原文（不分大小写）只留一条——
/// 用户写的压过 AI 挑的，同来源留先出现的那条。最多 `MAX_TERMS` 条。
pub fn normalize_terms(terms: Vec<GlossaryTerm>) -> Vec<GlossaryTerm> {
    let mut out: Vec<GlossaryTerm> = Vec::new();
    for term in terms {
        let source: String = term.source.trim().chars().take(TERM_MAX_CHARS).collect();
        let target: String = term.target.trim().chars().take(TERM_MAX_CHARS).collect();
        if source.is_empty() || target.is_empty() {
            continue;
        }
        let key = fold(&source);
        match out.iter_mut().find(|t| fold(&t.source) == key) {
            Some(existing) => {
                if existing.origin == TermOrigin::Ai && term.origin == TermOrigin::User {
                    *existing = GlossaryTerm {
                        source,
                        target,
                        origin: TermOrigin::User,
                    };
                }
            }
            None => out.push(GlossaryTerm {
                source,
                target,
                origin: term.origin,
            }),
        }
    }
    // 超出上限时先舍 AI 挑的。
    if out.len() > MAX_TERMS {
        let users = out.iter().filter(|t| t.origin == TermOrigin::User).count();
        let mut ai_room = MAX_TERMS.saturating_sub(users);
        out.retain(|t| {
            t.origin == TermOrigin::User || {
                let keep = ai_room > 0;
                ai_room = ai_room.saturating_sub(1);
                keep
            }
        });
        out.truncate(MAX_TERMS);
    }
    out
}

fn is_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `haystack` 里有没有 `needle`（不分大小写）。拉丁字母的词要整词出现：「rate」不算在「accurate」里。
pub fn contains_term(haystack: &str, needle: &str) -> bool {
    let needle = fold(needle);
    if needle.is_empty() {
        return false;
    }
    let haystack = haystack.to_lowercase();
    let starts_word = needle.chars().next().is_some_and(is_word_char);
    let ends_word = needle.chars().next_back().is_some_and(is_word_char);
    let mut from = 0;
    while let Some(pos) = haystack[from..].find(&needle) {
        let start = from + pos;
        let end = start + needle.len();
        let before_ok = !starts_word
            || !haystack[..start]
                .chars()
                .next_back()
                .is_some_and(is_word_char);
        let after_ok = !ends_word || !haystack[end..].chars().next().is_some_and(is_word_char);
        if before_ok && after_ok {
            return true;
        }
        from = start + haystack[start..].chars().next().map_or(1, char::len_utf8);
    }
    false
}

/// 一句原文里出现了哪些术语（长的在前，免得「gradient」先于「gradient descent」占位）。
pub fn terms_in<'a>(text: &str, terms: &'a [GlossaryTerm]) -> Vec<&'a GlossaryTerm> {
    let mut found: Vec<&GlossaryTerm> = terms
        .iter()
        .filter(|t| contains_term(text, &t.source))
        .collect();
    found.sort_by_key(|t| std::cmp::Reverse(t.source.chars().count()));
    // 被更长的术语整个包住的短术语不单独要求（「descent」在「gradient descent」里）。
    let mut kept: Vec<&GlossaryTerm> = Vec::new();
    for term in found {
        if !kept.iter().any(|k| contains_term(&k.source, &term.source)) {
            kept.push(term);
        }
    }
    kept
}

/// 文字里属于目标语言文字的字数和全部字母数：（目标文字, 字母）。
pub fn script_counts(lang: &str, text: &str) -> (usize, usize) {
    let mut target = 0;
    let mut letters = 0;
    for c in text.chars() {
        if !c.is_alphabetic() {
            continue;
        }
        letters += 1;
        let u = c as u32;
        let han = (0x4E00..=0x9FFF).contains(&u) || (0x3400..=0x4DBF).contains(&u);
        let kana = (0x3040..=0x30FF).contains(&u);
        let hangul = (0xAC00..=0xD7AF).contains(&u)
            || (0x1100..=0x11FF).contains(&u)
            || (0x3130..=0x318F).contains(&u);
        let hit = match lang {
            "zh" => han,
            "ja" => han || kana,
            "ko" => hangul,
            "en" => c.is_ascii_alphabetic(),
            _ => false,
        };
        if hit {
            target += 1;
        }
    }
    (target, letters)
}

/// 讲稿本来就是目标语言（目标文字占字母六成以上）：不用挑术语。
pub fn already_in(lang: &str, text: &str) -> bool {
    let (target, letters) = script_counts(lang, text);
    letters > 0 && target * 10 >= letters * 6
}

fn excerpt(lines: &[&str]) -> String {
    let whole = lines.join("\n");
    if whole.chars().count() <= EXCERPT_CHARS {
        return whole;
    }
    // 均匀取四段，每段从整行开始。
    const PIECES: usize = 4;
    let per = EXCERPT_CHARS / PIECES;
    let mut out = Vec::new();
    for i in 0..PIECES {
        let start = lines.len() * i / PIECES;
        let mut piece = String::new();
        for line in &lines[start..] {
            if piece.chars().count() + line.chars().count() > per && !piece.is_empty() {
                break;
            }
            piece.push_str(line);
            piece.push('\n');
        }
        out.push(piece.chars().take(per).collect::<String>());
    }
    out.join("……\n")
}

pub fn extraction_request(
    model: &str,
    language: &str,
    lines: &[&str],
    existing: &[GlossaryTerm],
) -> ChatRequest {
    let mut content = String::new();
    if !existing.is_empty() {
        content.push_str("【已有术语】\n");
        for term in existing {
            content.push_str(&format!("{} => {}\n", term.source, term.target));
        }
        content.push('\n');
    }
    content.push_str("【讲稿节选】\n");
    content.push_str(&excerpt(lines));
    ChatRequest {
        model: model.to_string(),
        system: Some(format!(
            "你在为课程字幕翻译整理术语表。从讲稿里挑出需要全课统一译法的专业术语、专有名词、人名和缩写\
             （最多 {EXTRACT_MAX} 个），给出它们在{language}里的标准译法。只挑讲稿里原样出现的词，\
             日常词不要，已有术语不要再列。每行一个，写成「原文 => 译法」，不编号、不解释。\
             一个也没有就只输出「无」。"
        )),
        cacheable_context: None,
        messages: vec![ChatMessage::user(content)],
        temperature: 0.1,
        tools: Vec::new(),
        label: "translate_glossary",
    }
}

/// 解析「原文 => 译法」，也认「->」「→」和制表符；行首的列表符号、编号去掉。
pub fn parse_extracted(content: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for line in content.lines() {
        let mut line = line.trim();
        line = line.trim_start_matches(['-', '*', '•', '·']).trim_start();
        if let Some((num, rest)) = line.split_once(['.', '、', ')']) {
            if !num.is_empty() && num.chars().all(|c| c.is_ascii_digit()) {
                line = rest.trim_start();
            }
        }
        let pair = ["=>", "->", "→", "\t"]
            .iter()
            .find_map(|sep| line.split_once(sep));
        let Some((source, target)) = pair else {
            continue;
        };
        let clean = |s: &str| {
            s.trim()
                .trim_matches(['`', '"', '“', '”', '「', '」', '*'])
                .trim()
                .to_string()
        };
        let (source, target) = (clean(source), clean(target));
        if !source.is_empty() && !target.is_empty() {
            out.push((source, target));
        }
    }
    out
}

/// 把模型挑的术语并进术语表：只收讲稿里原样出现、译法和原文不同、表里还没有的，最多 `EXTRACT_MAX` 条。
/// 返回加了几条。
pub fn merge_extracted(
    glossary: &mut Glossary,
    picked: Vec<(String, String)>,
    transcript: &str,
) -> usize {
    let mut added = 0;
    for (source, target) in picked {
        if added >= EXTRACT_MAX {
            break;
        }
        if source.chars().count() > TERM_MAX_CHARS
            || target.chars().count() > TERM_MAX_CHARS
            || fold(&source) == fold(&target)
            || !contains_term(transcript, &source)
            || glossary
                .terms
                .iter()
                .any(|t| fold(&t.source) == fold(&source))
        {
            continue;
        }
        glossary.terms.push(GlossaryTerm {
            source,
            target,
            origin: TermOrigin::Ai,
        });
        added += 1;
    }
    glossary.terms = normalize_terms(std::mem::take(&mut glossary.terms));
    added
}

pub async fn course_of_video(db: &Db, video_id: &str) -> AppResult<String> {
    sqlx::query_scalar("SELECT course_id FROM videos WHERE id=?")
        .bind(video_id)
        .fetch_optional(&db.pool)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))
}

fn parse_terms(json: &str) -> Vec<GlossaryTerm> {
    serde_json::from_str(json).unwrap_or_default()
}

fn parse_extracted_ids(json: &str) -> Vec<String> {
    serde_json::from_str(json).unwrap_or_default()
}

pub async fn load(db: &Db, course_id: &str, lang: &str) -> AppResult<Glossary> {
    let row: Option<(String, String)> = sqlx::query_as(
        "SELECT terms_json, extracted_json FROM translation_glossaries WHERE course_id=? AND lang=?",
    )
    .bind(course_id)
    .bind(lang)
    .fetch_optional(&db.pool)
    .await?;
    let (terms, extracted) = row.unwrap_or_else(|| ("[]".into(), "[]".into()));
    Ok(Glossary {
        course_id: course_id.to_string(),
        lang: lang.to_string(),
        terms: parse_terms(&terms),
        extracted: parse_extracted_ids(&extracted),
    })
}

pub async fn store(db: &Db, glossary: &Glossary) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO translation_glossaries(course_id,lang,terms_json,extracted_json,updated_at) VALUES (?,?,?,?,?)
         ON CONFLICT(course_id,lang) DO UPDATE SET terms_json=excluded.terms_json,
           extracted_json=excluded.extracted_json, updated_at=excluded.updated_at",
    )
    .bind(&glossary.course_id)
    .bind(&glossary.lang)
    .bind(serde_json::to_string(&glossary.terms)?)
    .bind(serde_json::to_string(&glossary.extracted)?)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(&db.pool)
    .await?;
    Ok(())
}

/// 用户在术语表里改完保存：整份替换（AI 挑过哪些讲照留）。
pub async fn save_terms(
    db: &Db,
    course_id: &str,
    lang: &str,
    terms: Vec<GlossaryTerm>,
) -> AppResult<Glossary> {
    let mut glossary = load(db, course_id, lang).await?;
    glossary.terms = normalize_terms(terms);
    store(db, &glossary).await?;
    Ok(glossary)
}

/// 同步记录 id「课程 id:语言」拆开。
pub fn record_key(id: &str) -> Option<(&str, &str)> {
    let (course, lang) = id.rsplit_once(':')?;
    let lang_ok = (2..=8).contains(&lang.len()) && lang.chars().all(|c| c.is_ascii_lowercase());
    (!course.is_empty() && lang_ok).then_some((course, lang))
}

/// 同步出件：这份术语表的整条内容；没有了就是 None，出件时转成删除。
pub async fn synced_payload(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    id: &str,
) -> AppResult<Option<Value>> {
    let Some((course, lang)) = record_key(id) else {
        return Ok(None);
    };
    let row: Option<(String, String)> = sqlx::query_as(
        "SELECT terms_json, extracted_json FROM translation_glossaries WHERE course_id=? AND lang=?",
    )
    .bind(course)
    .bind(lang)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(|(terms, extracted)| {
        json!({
            "courseID": course,
            "lang": lang,
            "terms": serde_json::from_str::<Value>(&terms).unwrap_or_else(|_| json!([])),
            "extracted": serde_json::from_str::<Value>(&extracted).unwrap_or_else(|_| json!([])),
        })
    }))
}

/// 对端送来的术语表：整理成（terms_json, extracted_json）；格式不对就不收。
pub fn validate_synced(payload: &Value) -> Option<(String, String)> {
    let terms: Vec<GlossaryTerm> = serde_json::from_value(payload.get("terms")?.clone()).ok()?;
    let extracted: Vec<String> = payload
        .get("extracted")
        .and_then(Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(Value::as_str)
                .filter(|id| !id.is_empty() && id.len() <= 64)
                .take(5000)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    Some((
        serde_json::to_string(&normalize_terms(terms)).ok()?,
        serde_json::to_string(&extracted).ok()?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn term(source: &str, target: &str, origin: TermOrigin) -> GlossaryTerm {
        GlossaryTerm {
            source: source.into(),
            target: target.into(),
            origin,
        }
    }

    #[test]
    fn whole_words_only_for_latin_terms() {
        assert!(contains_term(
            "We use Gradient Descent here",
            "gradient descent"
        ));
        assert!(!contains_term("an accurate estimate", "rate"));
        assert!(contains_term("learning rate, again", "rate"));
        assert!(contains_term("用梯度下降法", "梯度下降"));
        assert!(contains_term("the ReLU.", "ReLU"));
    }

    #[test]
    fn user_terms_beat_ai_terms_with_the_same_source() {
        let out = normalize_terms(vec![
            term("Loss", "损失", TermOrigin::Ai),
            term(" loss ", "代价", TermOrigin::User),
            term("loss", "误差", TermOrigin::Ai),
            term("", "空", TermOrigin::User),
        ]);
        assert_eq!(out, vec![term("loss", "代价", TermOrigin::User)]);
    }

    #[test]
    fn longer_terms_cover_the_shorter_ones_inside_them() {
        let terms = vec![
            term("descent", "下降", TermOrigin::Ai),
            term("gradient descent", "梯度下降", TermOrigin::Ai),
            term("step", "步长", TermOrigin::Ai),
        ];
        let found: Vec<&str> = terms_in("gradient descent takes a step", &terms)
            .iter()
            .map(|t| t.source.as_str())
            .collect();
        assert_eq!(found, vec!["gradient descent", "step"]);
    }

    #[test]
    fn parses_extracted_lines_and_keeps_only_terms_from_the_transcript() {
        let picked = parse_extracted(
            "1. gradient descent => 梯度下降\n- **ReLU** -> ReLU\n* Hessian → 黑塞矩阵\nbackprop\t反向传播\n无\n",
        );
        assert_eq!(picked.len(), 4);
        let mut glossary = Glossary {
            terms: vec![term("Hessian", "海森矩阵", TermOrigin::User)],
            ..Default::default()
        };
        let added = merge_extracted(
            &mut glossary,
            picked,
            "Gradient descent with ReLU; the Hessian. backprop!",
        );
        // ReLU 译法和原文一样、Hessian 用户已有：只加两条。
        assert_eq!(added, 2);
        assert_eq!(
            glossary.terms,
            vec![
                term("Hessian", "海森矩阵", TermOrigin::User),
                term("gradient descent", "梯度下降", TermOrigin::Ai),
                term("backprop", "反向传播", TermOrigin::Ai),
            ]
        );
        // 讲稿里没有的词不收。
        let added = merge_extracted(
            &mut glossary,
            vec![("transformer".into(), "变换器".into())],
            "nothing here",
        );
        assert_eq!(added, 0);
    }

    #[test]
    fn detects_transcripts_already_in_the_target_language() {
        assert!(already_in("zh", "这一讲讲梯度下降 SGD"));
        assert!(!already_in(
            "zh",
            "This lecture is about gradient descent 梯度"
        ));
        assert!(already_in("en", "gradient descent"));
        assert!(already_in("ja", "勾配降下法について"));
        assert!(!already_in("ko", "勾配降下法"));
    }

    #[test]
    fn long_transcripts_are_sampled_evenly() {
        let lines: Vec<String> = (0..2000)
            .map(|i| format!("line number {i:04} of the talk"))
            .collect();
        let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
        let text = excerpt(&refs);
        assert!(text.chars().count() <= EXCERPT_CHARS + 20);
        assert!(text.contains("line number 0000"));
        assert!(text.contains("line number 1500"));
    }

    #[test]
    fn synced_payload_is_validated() {
        assert!(validate_synced(&json!({"terms": "nope"})).is_none());
        let (terms, extracted) = validate_synced(&json!({
            "terms": [{"source": "loss", "target": "损失", "origin": "ai"}],
            "extracted": ["v1", 3, ""],
        }))
        .unwrap();
        assert_eq!(
            terms,
            r#"[{"source":"loss","target":"损失","origin":"ai"}]"#
        );
        assert_eq!(extracted, r#"["v1"]"#);
        assert_eq!(record_key("c1:zh"), Some(("c1", "zh")));
        assert_eq!(record_key("c1"), None);
        assert_eq!(record_key("c1:ZH"), None);
    }
}
