//! 导入 PPT（.pptx）：读出每页的文字和演讲者备注，对上视频里提取出的课件页。
//!
//! 课件页的文字原来只能靠 OCR 从画面上认：公式、小字、背景花哨的页认不准，
//! 而老师手里往往就有原始的 .pptx。导入后：
//!
//! - 每页 PPT 按文字和已认出的课件页比对（字符二元组的 Dice 系数），对上的那页课件
//!   `ocr_text` 换成 PPT 原文（连同演讲者备注），`deck_page` 记下是第几页 PPT，
//!   之后「重新识别」不再盖掉它；
//! - 还没认过字的课件页对不上：PPT 存着（`slide_decks`），等课件页认完字再对一遍；
//! - 没对上任何课件页的 PPT 页（没提取课件的视频就是全部）照样进生成笔记 / 出题的上下文，
//!   排在前一页对上的 PPT 出现的时刻（见 `ai::lecture_lines`）。
//!
//! 只认 .pptx（Office 2007 起的 zip + XML），老的二进制 .ppt 请先另存为 .pptx。

use std::collections::HashMap;
use std::io::{Cursor, Read};

use quick_xml::events::Event;
use quick_xml::Reader;
use serde::{Deserialize, Serialize};

use crate::db::Db;
use crate::error::{AppError, AppResult};

/// 一份 .pptx 最多读多少页：再多就不像一讲课的课件了。
const MAX_PAGES: usize = 1000;
/// 单个 XML 部件解压后的上限：正常一页几十 KB，防 zip 炸弹。
const MAX_PART_BYTES: u64 = 8 * 1024 * 1024;
/// 两边去掉空白、标点后至少这么多字才参与比对：太短（「谢谢」「Q&A」）对哪页都像。
const MIN_MATCH_CHARS: usize = 4;
/// Dice 系数至少这么高才算同一页。OCR 认错一两成字、漏掉小字时同一页一般在 0.5 以上，
/// 同一套模板的不同页（只共享页眉页脚）一般在 0.2 以下。
const MATCH_THRESHOLD: f64 = 0.35;
/// 紧接着上一页对上的 PPT 页（同一页或下一页）稍微加点分：分数接近时按顺序走。
const SEQUENCE_BONUS: f64 = 0.05;
/// 备注前的标记：写进课件页文字时和正文分开。
pub const NOTES_LABEL: &str = "讲者备注：";

/// PPT 里的一页。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DeckPage {
    /// 第几页（从 1 起，和 PowerPoint 里一致）。
    pub page: usize,
    pub title: String,
    /// 这一页上的全部文字（标题在最前面），一段一行，表格一行一排、格子之间「 | 」。
    pub text: String,
    /// 演讲者备注。
    pub notes: String,
    /// 放映时隐藏的页：不放进上下文（老师没讲）。
    pub hidden: bool,
}

impl DeckPage {
    /// 写进课件页 / 上下文的文字：正文，有备注时空一行接「讲者备注：…」。
    pub fn content(&self) -> String {
        let text = self.text.trim();
        let notes = self.notes.trim();
        match (text.is_empty(), notes.is_empty()) {
            (_, true) => text.to_string(),
            (true, false) => format!("{NOTES_LABEL}{notes}"),
            (false, false) => format!("{text}\n\n{NOTES_LABEL}{notes}"),
        }
    }

    fn is_blank(&self) -> bool {
        self.text.trim().is_empty() && self.notes.trim().is_empty()
    }
}

fn bad_file(detail: impl std::fmt::Display) -> AppError {
    AppError::Permanent(format!(
        "读不出这个 PPT：{detail}。只支持 .pptx；老的 .ppt 请在 PowerPoint / WPS 里另存为 .pptx 再导入"
    ))
}

// ---------------------------------------------------------------------------
// 解析 .pptx
// ---------------------------------------------------------------------------

/// 读出一份 .pptx 的每一页（按放映顺序）。
pub fn parse_pptx(bytes: &[u8]) -> AppResult<Vec<DeckPage>> {
    if bytes.starts_with(&[0xD0, 0xCF, 0x11, 0xE0]) {
        return Err(bad_file("这是老的 .ppt 格式"));
    }
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(bad_file)?;
    let presentation = read_part(&mut zip, "ppt/presentation.xml")?
        .ok_or_else(|| bad_file("里面没有 ppt/presentation.xml，不像 PowerPoint 文件"))?;
    let rels = read_part(&mut zip, "ppt/_rels/presentation.xml.rels")?.unwrap_or_default();
    let targets = parse_rels(&rels, "ppt/presentation.xml")?;
    let order = slide_order(&presentation)?;

    let mut pages = Vec::new();
    for rel_id in order.iter().take(MAX_PAGES) {
        let Some(path) = targets.get(rel_id) else {
            continue;
        };
        let Some(xml) = read_part(&mut zip, path)? else {
            continue;
        };
        let slide = parse_slide(&xml)?;
        let notes = match notes_path(&mut zip, path)? {
            Some(notes_path) => match read_part(&mut zip, &notes_path)? {
                Some(notes_xml) => parse_notes(&notes_xml)?,
                None => String::new(),
            },
            None => String::new(),
        };
        pages.push(DeckPage {
            page: pages.len() + 1,
            title: slide.title,
            text: slide.text,
            notes,
            hidden: slide.hidden,
        });
    }
    if pages.is_empty() {
        return Err(bad_file("里面一页幻灯片都没有"));
    }
    Ok(pages)
}

fn read_part(zip: &mut zip::ZipArchive<Cursor<&[u8]>>, name: &str) -> AppResult<Option<String>> {
    let file = match zip.by_name(name) {
        Ok(file) => file,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(e) => return Err(bad_file(e)),
    };
    let mut buf = Vec::new();
    file.take(MAX_PART_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(bad_file)?;
    if buf.len() as u64 > MAX_PART_BYTES {
        return Err(bad_file(format!("{name} 太大")));
    }
    Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
}

/// 部件 `part` 的关系文件路径：`ppt/slides/slide1.xml` → `ppt/slides/_rels/slide1.xml.rels`。
fn rels_path(part: &str) -> String {
    match part.rsplit_once('/') {
        Some((dir, file)) => format!("{dir}/_rels/{file}.rels"),
        None => format!("_rels/{part}.rels"),
    }
}

/// 把关系里的 Target 换成包内的绝对路径（相对 `base` 部件所在的目录；`/` 开头的是从包根算）。
fn resolve_target(base: &str, target: &str) -> String {
    let mut parts: Vec<&str> = if let Some(abs) = target.strip_prefix('/') {
        return normalize(abs.split('/').collect());
    } else {
        base.rsplit_once('/')
            .map(|(dir, _)| dir.split('/').collect())
            .unwrap_or_default()
    };
    parts.extend(target.split('/'));
    normalize(parts)
}

fn normalize(parts: Vec<&str>) -> String {
    let mut out: Vec<&str> = Vec::new();
    for part in parts {
        match part {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out.join("/")
}

fn attr(e: &quick_xml::events::BytesStart<'_>, local: &[u8]) -> Option<String> {
    e.attributes().flatten().find_map(|a| {
        (a.key.local_name().as_ref() == local)
            .then(|| a.unescape_value().ok().map(|v| v.into_owned()))
            .flatten()
    })
}

/// 关系文件里 Id → 包内路径（跳过指向包外的 External 关系）。
fn parse_rels(xml: &str, base: &str) -> AppResult<HashMap<String, String>> {
    Ok(parse_rels_typed(xml, base)?
        .into_iter()
        .map(|(id, (_, path))| (id, path))
        .collect())
}

/// 关系文件里 Id → (Type, 包内路径)。
fn parse_rels_typed(xml: &str, base: &str) -> AppResult<HashMap<String, (String, String)>> {
    let mut reader = Reader::from_str(xml);
    let mut out = HashMap::new();
    loop {
        match reader.read_event().map_err(bad_file)? {
            Event::Start(e) | Event::Empty(e) if e.local_name().as_ref() == b"Relationship" => {
                if attr(&e, b"TargetMode").as_deref() == Some("External") {
                    continue;
                }
                if let (Some(id), Some(target)) = (attr(&e, b"Id"), attr(&e, b"Target")) {
                    let kind = attr(&e, b"Type").unwrap_or_default();
                    out.insert(id, (kind, resolve_target(base, &target)));
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(out)
}

/// presentation.xml 里 `p:sldIdLst` 的顺序就是放映顺序（文件名的编号不一定是）。
fn slide_order(xml: &str) -> AppResult<Vec<String>> {
    let mut reader = Reader::from_str(xml);
    let mut out = Vec::new();
    loop {
        match reader.read_event().map_err(bad_file)? {
            Event::Start(e) | Event::Empty(e) if e.local_name().as_ref() == b"sldId" => {
                if let Some(id) = rel_id(&e) {
                    out.push(id);
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(out)
}

/// `r:id` 属性（关系命名空间里的 id，和 `sldId` 自己的数字 `id` 区分开）。
fn rel_id(e: &quick_xml::events::BytesStart<'_>) -> Option<String> {
    e.attributes().flatten().find_map(|a| {
        let key = a.key.as_ref();
        (key != b"id" && a.key.local_name().as_ref() == b"id")
            .then(|| a.unescape_value().ok().map(|v| v.into_owned()))
            .flatten()
    })
}

fn notes_path(
    zip: &mut zip::ZipArchive<Cursor<&[u8]>>,
    slide_path: &str,
) -> AppResult<Option<String>> {
    let Some(rels) = read_part(zip, &rels_path(slide_path))? else {
        return Ok(None);
    };
    Ok(parse_rels_typed(&rels, slide_path)?
        .into_values()
        .find(|(kind, _)| kind.ends_with("/notesSlide"))
        .map(|(_, path)| path))
}

#[derive(Debug, Default)]
struct SlideText {
    title: String,
    text: String,
    hidden: bool,
}

/// 一个形状（文本框、占位符、表格）里读出的文字。
#[derive(Debug, Default)]
struct Shape {
    placeholder: Option<String>,
    lines: Vec<String>,
}

/// 逐个形状读出文字。`a:p` 一段一行，`a:br` 换行；表格一排一行、格子之间「 | 」。
/// `mc:Fallback` 里是给老版本看的同一份内容，跳过免得重复。
fn read_shapes(xml: &str) -> AppResult<(Vec<Shape>, bool)> {
    let mut reader = Reader::from_str(xml);
    let mut shapes: Vec<Shape> = Vec::new();
    let mut current: Option<Shape> = None;
    let mut paragraph = String::new();
    let mut in_text = false;
    let mut fallback_depth = 0usize;
    let mut row: Option<Vec<String>> = None;
    let mut cell: Option<Vec<String>> = None;
    let mut hidden = false;

    loop {
        let event = reader.read_event().map_err(bad_file)?;
        match &event {
            Event::Start(e) | Event::Empty(e) => {
                let empty = matches!(event, Event::Empty(_));
                let name = e.local_name();
                let name = name.as_ref();
                if fallback_depth > 0 {
                    if name == b"Fallback" && !empty {
                        fallback_depth += 1;
                    }
                    continue;
                }
                match name {
                    b"sld" => hidden = attr(e, b"show").as_deref() == Some("0"),
                    b"Fallback" if !empty => fallback_depth = 1,
                    b"sp" | b"graphicFrame" if !empty => current = Some(Shape::default()),
                    b"ph" => {
                        if let Some(shape) = current.as_mut() {
                            // 没写 type 的占位符是正文（body）。
                            shape.placeholder =
                                Some(attr(e, b"type").unwrap_or_else(|| "body".into()));
                        }
                    }
                    b"tr" if !empty => row = Some(Vec::new()),
                    b"tc" if !empty => cell = Some(Vec::new()),
                    b"p" if !empty => paragraph.clear(),
                    b"t" if !empty => in_text = true,
                    b"br" => paragraph.push('\n'),
                    b"tab" => paragraph.push(' '),
                    _ => {}
                }
            }
            Event::End(e) => {
                let name = e.local_name();
                let name = name.as_ref();
                if fallback_depth > 0 {
                    if name == b"Fallback" {
                        fallback_depth -= 1;
                    }
                    continue;
                }
                match name {
                    b"t" => in_text = false,
                    b"p" => {
                        let line = tidy(&paragraph);
                        paragraph.clear();
                        if line.is_empty() {
                            continue;
                        }
                        if let Some(cell) = cell.as_mut() {
                            cell.push(line);
                        } else if let Some(shape) = current.as_mut() {
                            shape.lines.push(line);
                        }
                    }
                    b"tc" => {
                        if let (Some(done), Some(row)) = (cell.take(), row.as_mut()) {
                            row.push(done.join(" "));
                        }
                    }
                    b"tr" => {
                        if let Some(done) = row.take() {
                            let cells: Vec<String> =
                                done.into_iter().filter(|c| !c.is_empty()).collect();
                            if let (false, Some(shape)) = (cells.is_empty(), current.as_mut()) {
                                shape.lines.push(cells.join(" | "));
                            }
                        }
                    }
                    b"sp" | b"graphicFrame" => {
                        if let Some(shape) = current.take() {
                            shapes.push(shape);
                        }
                    }
                    _ => {}
                }
            }
            Event::Text(t) if in_text && fallback_depth == 0 => {
                paragraph.push_str(&t.decode().map_err(bad_file)?);
            }
            Event::CData(t) if in_text && fallback_depth == 0 => {
                paragraph.push_str(&t.decode().map_err(bad_file)?);
            }
            Event::GeneralRef(r) if in_text && fallback_depth == 0 => {
                if let Some(c) = r.resolve_char_ref().map_err(bad_file)? {
                    paragraph.push(c);
                } else {
                    let name = r.decode().map_err(bad_file)?;
                    if let Some(s) = quick_xml::escape::resolve_predefined_entity(&name) {
                        paragraph.push_str(s);
                    }
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    Ok((shapes, hidden))
}

/// 一段里的空白收成一个空格（`a:br` 留下的换行保留），去掉首尾。
fn tidy(paragraph: &str) -> String {
    paragraph
        .split('\n')
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// 页脚、页码、日期这些占位符不是内容。
fn is_chrome(placeholder: Option<&str>) -> bool {
    matches!(
        placeholder,
        Some("sldNum" | "ftr" | "dt" | "hdr" | "sldImg")
    )
}

fn is_title(placeholder: Option<&str>) -> bool {
    matches!(placeholder, Some("title" | "ctrTitle"))
}

fn parse_slide(xml: &str) -> AppResult<SlideText> {
    let (shapes, hidden) = read_shapes(xml)?;
    let mut title_lines: Vec<String> = Vec::new();
    let mut body_lines: Vec<String> = Vec::new();
    for shape in shapes {
        let ph = shape.placeholder.as_deref();
        if is_chrome(ph) {
            continue;
        }
        if is_title(ph) {
            title_lines.extend(shape.lines);
        } else {
            body_lines.extend(shape.lines);
        }
    }
    let title = title_lines.join(" ").replace('\n', " ");
    let mut lines = title_lines;
    lines.extend(body_lines);
    Ok(SlideText {
        title,
        text: lines.join("\n"),
        hidden,
    })
}

/// 备注页：只要正文占位符（备注本身）；没有正文占位符的老文件就取除了页码、缩略图之外的全部。
fn parse_notes(xml: &str) -> AppResult<String> {
    let (shapes, _) = read_shapes(xml)?;
    let has_body = shapes
        .iter()
        .any(|s| s.placeholder.as_deref() == Some("body"));
    let lines: Vec<String> = shapes
        .into_iter()
        .filter(|s| {
            let ph = s.placeholder.as_deref();
            if has_body {
                ph == Some("body")
            } else {
                !is_chrome(ph)
            }
        })
        .flat_map(|s| s.lines)
        .collect();
    Ok(lines.join("\n"))
}

// ---------------------------------------------------------------------------
// 和课件页比对
// ---------------------------------------------------------------------------

/// 只留字母、数字、汉字等，统一小写：OCR 和 PPT 原文在空白、标点、全半角上的差别都不算。
fn normalize_for_match(text: &str) -> Vec<char> {
    text.chars()
        .flat_map(char::to_lowercase)
        .map(|c| match c {
            // 全角字母数字 → 半角
            '\u{FF10}'..='\u{FF19}' | '\u{FF41}'..='\u{FF5A}' => {
                char::from_u32(c as u32 - 0xFEE0).unwrap_or(c)
            }
            other => other,
        })
        .filter(|c| c.is_alphanumeric())
        .collect()
}

fn bigrams(chars: &[char]) -> HashMap<(char, char), usize> {
    let mut out = HashMap::new();
    for pair in chars.windows(2) {
        *out.entry((pair[0], pair[1])).or_insert(0) += 1;
    }
    out
}

/// 两段文字的相似度：字符二元组（多重集）的 Dice 系数，0～1。任一边太短时为 0。
pub fn similarity(a: &str, b: &str) -> f64 {
    let (a, b) = (normalize_for_match(a), normalize_for_match(b));
    if a.len() < MIN_MATCH_CHARS || b.len() < MIN_MATCH_CHARS {
        return 0.0;
    }
    let (ga, gb) = (bigrams(&a), bigrams(&b));
    let common: usize = ga
        .iter()
        .map(|(k, n)| (*n).min(*gb.get(k).unwrap_or(&0)))
        .sum();
    2.0 * common as f64 / ((a.len() - 1) + (b.len() - 1)) as f64
}

/// 给每张课件页（按页序，`(id, 认出的文字)`）挑最像的那页 PPT，返回 `(课件页 id, PPT 页下标)`。
///
/// 一页 PPT 可以对上好几张课件页（老师翻回去讲、动画一步步出来）。只比正文不比备注：
/// 画面上只有正文。分数接近时偏向上一张对上的同一页或下一页（课件按顺序翻的居多）。
pub fn match_pages(deck: &[DeckPage], slides: &[(i64, String)]) -> Vec<(i64, usize)> {
    let mut out = Vec::new();
    let mut previous: Option<usize> = None;
    for (id, ocr) in slides {
        let mut best: Option<(f64, usize)> = None;
        for (index, page) in deck.iter().enumerate() {
            let score = similarity(ocr, &page.text);
            if score < MATCH_THRESHOLD {
                continue;
            }
            let bonus = match previous {
                Some(p) if index == p || index == p + 1 => SEQUENCE_BONUS,
                _ => 0.0,
            };
            let ranked = score + bonus;
            if best.is_none_or(|(b, _)| ranked > b) {
                best = Some((ranked, index));
            }
        }
        if let Some((_, index)) = best {
            out.push((*id, index));
            previous = Some(index);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// 存库
// ---------------------------------------------------------------------------

/// 这一讲导入的 PPT 现在的情况（课件面板上那一行）。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeckStatus {
    pub file_name: String,
    /// PPT 一共几页。
    pub pages: usize,
    /// 有几页 PPT 对上了课件页。
    pub matched_pages: usize,
    /// 有几张课件页的文字换成了 PPT 原文。
    pub matched_slides: usize,
    /// 还没认过字、所以还对不上的课件页。
    pub slides_waiting_ocr: usize,
    /// 这一讲一共提取了几张课件页。
    pub total_slides: usize,
}

async fn load_pages(db: &Db, video_id: &str) -> AppResult<Option<(String, Vec<DeckPage>)>> {
    let row: Option<(String, String)> =
        sqlx::query_as("SELECT file_name, pages FROM slide_decks WHERE video_id=?")
            .bind(video_id)
            .fetch_optional(&db.pool)
            .await?;
    Ok(match row {
        Some((name, json)) => Some((name, serde_json::from_str(&json)?)),
        None => None,
    })
}

/// 存下这一讲的 PPT（替换以前导入的那份）并和课件页对一遍。
pub async fn import_deck(
    db: &Db,
    video_id: &str,
    file_name: &str,
    bytes: &[u8],
) -> AppResult<DeckStatus> {
    let pages = parse_pptx(bytes)?;
    if pages.iter().all(DeckPage::is_blank) {
        return Err(AppError::Permanent(
            "这个 PPT 里没有文字（可能每页都是图片），导入了也用不上".into(),
        ));
    }
    let exists: Option<(String,)> = sqlx::query_as("SELECT id FROM videos WHERE id=?")
        .bind(video_id)
        .fetch_optional(&db.pool)
        .await?;
    if exists.is_none() {
        return Err(AppError::NotFound(format!("video {video_id}")));
    }
    let mut tx = db.pool.begin().await?;
    // 换了一份 PPT：上一份写进去的文字作废，那些课件页回到「没认过」，下次识别时重认。
    sqlx::query("UPDATE slides SET ocr_text=NULL, deck_page=NULL WHERE video_id=? AND deck_page IS NOT NULL")
        .bind(video_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO slide_decks(video_id, file_name, pages, imported_at) VALUES (?,?,?,?)
         ON CONFLICT(video_id) DO UPDATE SET file_name=excluded.file_name, pages=excluded.pages,
           imported_at=excluded.imported_at",
    )
    .bind(video_id)
    .bind(file_name)
    .bind(serde_json::to_string(&pages)?)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    apply_deck(db, video_id).await?;
    deck_status(db, video_id)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("slide deck {video_id}")))
}

/// 把这一讲的 PPT 和还没对上的、已认过字的课件页对一遍；返回这次新对上几张。
/// 没导入过 PPT 时什么都不做。课件页认完字后调一次（新提取的页那时才有文字可比）。
pub async fn apply_deck(db: &Db, video_id: &str) -> AppResult<usize> {
    let Some((_, pages)) = load_pages(db, video_id).await? else {
        return Ok(0);
    };
    let slides: Vec<(i64, String)> = sqlx::query_as(
        "SELECT id, ocr_text FROM slides
         WHERE video_id=? AND deck_page IS NULL AND ocr_text IS NOT NULL AND TRIM(ocr_text)<>''
         ORDER BY page_no",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?;
    let matches = match_pages(&pages, &slides);
    if matches.is_empty() {
        return Ok(0);
    }
    let mut tx = db.pool.begin().await?;
    for (id, index) in &matches {
        let page = &pages[*index];
        sqlx::query("UPDATE slides SET ocr_text=?, deck_page=? WHERE id=?")
            .bind(page.content())
            .bind(page.page as i64)
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(matches.len())
}

pub async fn deck_status(db: &Db, video_id: &str) -> AppResult<Option<DeckStatus>> {
    let Some((file_name, pages)) = load_pages(db, video_id).await? else {
        return Ok(None);
    };
    let (total, matched_slides, matched_pages, waiting): (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT COUNT(*),
                COUNT(deck_page),
                COUNT(DISTINCT deck_page),
                COALESCE(SUM(CASE WHEN ocr_text IS NULL THEN 1 ELSE 0 END), 0)
         FROM slides WHERE video_id=?",
    )
    .bind(video_id)
    .fetch_one(&db.pool)
    .await?;
    Ok(Some(DeckStatus {
        file_name,
        pages: pages.len(),
        matched_pages: matched_pages as usize,
        matched_slides: matched_slides as usize,
        slides_waiting_ocr: waiting as usize,
        total_slides: total as usize,
    }))
}

/// 去掉这一讲的 PPT：写进课件页的 PPT 文字一并清掉，那些页回到「没认过」。
pub async fn remove_deck(db: &Db, video_id: &str) -> AppResult<()> {
    let mut tx = db.pool.begin().await?;
    sqlx::query("UPDATE slides SET ocr_text=NULL, deck_page=NULL WHERE video_id=? AND deck_page IS NOT NULL")
        .bind(video_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM slide_decks WHERE video_id=?")
        .bind(video_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

/// 没对上任何课件页、也没隐藏的 PPT 页，配上放进上下文的时刻：前一页对上的 PPT
/// 第一次出现的时刻；前面没有就用后面最近一页对上的；一页都没对上（没提取课件）就是 0。
pub async fn unplaced_pages(db: &Db, video_id: &str) -> AppResult<Vec<(i64, String)>> {
    let Some((_, pages)) = load_pages(db, video_id).await? else {
        return Ok(Vec::new());
    };
    let placed: Vec<(i64, i64)> = sqlx::query_as(
        "SELECT deck_page, MIN(start_ms) FROM slides
         WHERE video_id=? AND deck_page IS NOT NULL GROUP BY deck_page ORDER BY deck_page",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?;
    Ok(place_unmatched(&pages, &placed))
}

/// [`unplaced_pages`] 的纯逻辑部分。`placed` 是 (PPT 页码, 出现时刻)，按页码排好。
fn place_unmatched(pages: &[DeckPage], placed: &[(i64, i64)]) -> Vec<(i64, String)> {
    pages
        .iter()
        .filter(|p| !p.hidden && !p.is_blank())
        .filter(|p| !placed.iter().any(|(n, _)| *n == p.page as i64))
        .map(|p| {
            let n = p.page as i64;
            let at = placed
                .iter()
                .rev()
                .find(|(m, _)| *m < n)
                .or_else(|| placed.iter().find(|(m, _)| *m > n))
                .map(|(_, ms)| *ms)
                .unwrap_or(0);
            (at, p.content())
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const CT: &str = r#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>"#;

    fn slide_xml(body: &str, show: Option<&str>) -> String {
        let show = show.map(|s| format!(r#" show="{s}""#)).unwrap_or_default();
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"{show}>
<p:cSld><p:spTree>{body}</p:spTree></p:cSld></p:sld>"#
        )
    }

    fn sp(ph: Option<&str>, paragraphs: &[&str]) -> String {
        let ph = match ph {
            Some("") => "<p:ph/>".to_string(),
            Some(t) => format!(r#"<p:ph type="{t}"/>"#),
            None => String::new(),
        };
        let paras: String = paragraphs
            .iter()
            .map(|p| format!("<a:p><a:r><a:rPr lang=\"zh-CN\"/><a:t>{p}</a:t></a:r></a:p>"))
            .collect();
        format!(
            "<p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"x\"/><p:cNvSpPr/><p:nvPr>{ph}</p:nvPr></p:nvSpPr><p:txBody><a:bodyPr/>{paras}</p:txBody></p:sp>"
        )
    }

    /// 拼一份最小的 .pptx：`slides` 按文件名 slide1、slide2…，放映顺序由 `order` 给（下标）。
    fn build_pptx(slides: &[(String, Option<String>)], order: &[usize]) -> Vec<u8> {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            let mut put = |name: &str, body: &str| {
                zip.start_file(name, opts).unwrap();
                zip.write_all(body.as_bytes()).unwrap();
            };
            put("[Content_Types].xml", CT);
            let ids: String = order
                .iter()
                .enumerate()
                .map(|(i, s)| format!(r#"<p:sldId id="{}" r:id="rId{}"/>"#, 256 + i, s + 10))
                .collect();
            put(
                "ppt/presentation.xml",
                &format!(
                    r#"<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>{ids}</p:sldIdLst></p:presentation>"#
                ),
            );
            let rels: String = (0..slides.len())
                .map(|i| format!(r#"<Relationship Id="rId{}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide{}.xml"/>"#, i + 10, i + 1))
                .collect();
            put(
                "ppt/_rels/presentation.xml.rels",
                &format!(
                    r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{rels}<Relationship Id="rId99" Type="x/hyperlink" Target="https://example.com" TargetMode="External"/></Relationships>"#
                ),
            );
            for (i, (slide, notes)) in slides.iter().enumerate() {
                put(&format!("ppt/slides/slide{}.xml", i + 1), slide);
                if let Some(notes) = notes {
                    put(
                        &format!("ppt/slides/_rels/slide{}.xml.rels", i + 1),
                        &format!(
                            r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide{}.xml"/></Relationships>"#,
                            i + 1
                        ),
                    );
                    put(&format!("ppt/notesSlides/notesSlide{}.xml", i + 1), notes);
                }
            }
            zip.finish().unwrap();
        }
        buf.into_inner()
    }

    fn notes_xml(text: &str) -> String {
        format!(
            r#"<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>{}{}{}</p:spTree></p:cSld></p:notes>"#,
            sp(Some("sldImg"), &[]),
            sp(Some("body"), &[text]),
            sp(Some("sldNum"), &["3"]),
        )
    }

    #[test]
    fn reads_titles_text_notes_in_show_order() {
        let s1 = slide_xml(
            &format!(
                "{}{}{}",
                sp(Some("title"), &["贝叶斯定理"]),
                sp(Some(""), &["P(A|B) = P(B|A)P(A) / P(B)", "先验 &amp; 后验"]),
                sp(Some("sldNum"), &["1"]),
            ),
            None,
        );
        let s2 = slide_xml(&sp(Some("ctrTitle"), &["第二章 概率"]), Some("0"));
        let pptx = build_pptx(
            &[(s1, Some(notes_xml("这里强调分母是全概率"))), (s2, None)],
            &[1, 0],
        );
        let pages = parse_pptx(&pptx).unwrap();
        assert_eq!(pages.len(), 2);
        assert_eq!(pages[0].page, 1);
        assert_eq!(pages[0].title, "第二章 概率");
        assert!(pages[0].hidden);
        assert_eq!(pages[1].title, "贝叶斯定理");
        assert_eq!(
            pages[1].text,
            "贝叶斯定理\nP(A|B) = P(B|A)P(A) / P(B)\n先验 & 后验"
        );
        assert_eq!(pages[1].notes, "这里强调分母是全概率");
        assert!(!pages[1].hidden);
        assert_eq!(
            pages[1].content(),
            "贝叶斯定理\nP(A|B) = P(B|A)P(A) / P(B)\n先验 & 后验\n\n讲者备注：这里强调分母是全概率"
        );
    }

    #[test]
    fn reads_tables_line_breaks_and_skips_fallback() {
        let table = r#"<p:graphicFrame><a:graphic><a:graphicData><a:tbl>
            <a:tr><a:tc><a:txBody><a:p><a:r><a:t>方法</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>复杂度</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
            <a:tr><a:tc><a:txBody><a:p><a:r><a:t>快排</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>O(n log n)</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
            </a:tbl></a:graphicData></a:graphic></p:graphicFrame>"#;
        let alt = r#"<mc:AlternateContent xmlns:mc="x"><mc:Choice Requires="a14">
            <p:sp><p:txBody><a:p><a:r><a:t>新版公式</a:t></a:r></a:p></p:txBody></p:sp></mc:Choice>
            <mc:Fallback><p:sp><p:txBody><a:p><a:r><a:t>新版公式</a:t></a:r></a:p></p:txBody></p:sp></mc:Fallback></mc:AlternateContent>"#;
        let br = "<p:sp><p:txBody><a:p><a:r><a:t>第一行</a:t></a:r><a:br/><a:r><a:t>  第二行 </a:t></a:r></a:p><a:p></a:p></p:txBody></p:sp>";
        let xml = slide_xml(&format!("{table}{alt}{br}"), None);
        let slide = parse_slide(&xml).unwrap();
        assert_eq!(
            slide.text,
            "方法 | 复杂度\n快排 | O(n log n)\n新版公式\n第一行\n第二行"
        );
        assert_eq!(slide.title, "");
    }

    #[test]
    fn rejects_old_ppt_and_garbage() {
        let err = parse_pptx(&[0xD0, 0xCF, 0x11, 0xE0, 0, 0])
            .unwrap_err()
            .to_string();
        assert!(err.contains(".ppt"), "{err}");
        assert!(parse_pptx(b"not a zip").is_err());
    }

    #[test]
    fn resolves_relative_targets() {
        assert_eq!(
            resolve_target("ppt/presentation.xml", "slides/slide1.xml"),
            "ppt/slides/slide1.xml"
        );
        assert_eq!(
            resolve_target("ppt/slides/slide1.xml", "../notesSlides/notesSlide1.xml"),
            "ppt/notesSlides/notesSlide1.xml"
        );
        assert_eq!(
            resolve_target("ppt/presentation.xml", "/ppt/slides/s.xml"),
            "ppt/slides/s.xml"
        );
        assert_eq!(
            rels_path("ppt/slides/slide3.xml"),
            "ppt/slides/_rels/slide3.xml.rels"
        );
    }

    fn page(n: usize, text: &str) -> DeckPage {
        DeckPage {
            page: n,
            title: String::new(),
            text: text.into(),
            notes: String::new(),
            hidden: false,
        }
    }

    #[test]
    fn similarity_tolerates_ocr_noise() {
        let original = "梯度下降法\n沿负梯度方向更新参数 θ ← θ − η∇L(θ)\n学习率 η 太大会发散";
        let ocr = "梯度下降法 沿负梯度方向更新参数 0←0-n∨L(0)\n学习率n太大会发散";
        assert!(
            similarity(original, ocr) > 0.5,
            "{}",
            similarity(original, ocr)
        );
        assert!(similarity(original, "随机森林\n多棵决策树投票，降低方差") < 0.2);
        assert_eq!(similarity("谢谢", "谢谢"), 0.0);
        assert!(similarity("ＡＢＣＤ　ｅｆ", "abcd ef") > 0.99);
    }

    #[test]
    fn matches_pages_with_repeats_and_misses() {
        let deck = vec![
            page(1, "第三章 线性回归"),
            page(2, "最小二乘法\n最小化残差平方和"),
            page(3, "正规方程\n令梯度为零得到闭式解\nθ = (XᵀX)⁻¹Xᵀy"),
        ];
        let slides = vec![
            (10, "第三章 线性回归".to_string()),
            (11, "最小二乘法 最小化残羞平方和".to_string()),
            (12, "正规方程 令梯度为零得到闭式解 0=(XTX)-1XTy".to_string()),
            (13, "最小二乘法\n最小化残差平方和".to_string()),
            (14, "课间休息".to_string()),
        ];
        assert_eq!(
            match_pages(&deck, &slides),
            vec![(10, 0), (11, 1), (12, 2), (13, 1)]
        );
    }

    #[test]
    fn places_unmatched_pages_after_previous_match() {
        let mut hidden = page(5, "隐藏页");
        hidden.hidden = true;
        let deck = vec![
            page(1, "封面"),
            page(2, "对上了"),
            page(3, "没对上"),
            page(4, "也对上了"),
            hidden,
            page(6, ""),
        ];
        let placed = vec![(2, 60_000), (4, 300_000)];
        assert_eq!(
            place_unmatched(&deck, &placed),
            vec![(60_000, "封面".to_string()), (60_000, "没对上".to_string())]
        );
        assert_eq!(
            place_unmatched(&deck, &[]),
            vec![
                (0, "封面".to_string()),
                (0, "对上了".to_string()),
                (0, "没对上".to_string()),
                (0, "也对上了".to_string()),
            ]
        );
    }

    #[tokio::test]
    async fn import_matches_slides_survives_reocr_and_feeds_context() {
        use crate::commands::courses::create_course;
        use crate::commands::videos::add_local_video;
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let vpath = dir.path().join("v.mp4");
        std::fs::write(&vpath, b"x").unwrap();
        let vid = add_local_video(&db, &course.id, vpath, None)
            .await
            .unwrap()
            .id;
        sqlx::query(
            "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,0,0,5000,'开场')",
        )
        .bind(&vid)
        .execute(&db.pool)
        .await
        .unwrap();
        // 第 0 张课件页认得半对，第 1 张还没认。
        for (page, start, ocr) in [
            (0_i64, 10_000_i64, Some("梯度下降法 沿负梯度方向更新参数")),
            (1, 60_000, None),
        ] {
            sqlx::query(
                "INSERT INTO slides(video_id,image_path,start_ms,end_ms,page_no,ocr_text) VALUES (?,?,?,NULL,?,?)",
            )
            .bind(&vid)
            .bind(format!("/tmp/{page}.jpg"))
            .bind(start)
            .bind(page)
            .bind(ocr)
            .execute(&db.pool)
            .await
            .unwrap();
        }
        let s1 = slide_xml(
            &format!(
                "{}{}",
                sp(Some("title"), &["梯度下降法"]),
                sp(Some("body"), &["沿负梯度方向更新参数 θ ← θ − η∇L"])
            ),
            None,
        );
        let s2 = slide_xml(&sp(Some("title"), &["学习率的选择"]), None);
        let pptx = build_pptx(
            &[(s1, Some(notes_xml("学习率太大会发散"))), (s2, None)],
            &[0, 1],
        );

        let status = import_deck(&db, &vid, "第三讲.pptx", &pptx).await.unwrap();
        assert_eq!(
            status,
            DeckStatus {
                file_name: "第三讲.pptx".into(),
                pages: 2,
                matched_pages: 1,
                matched_slides: 1,
                slides_waiting_ocr: 1,
                total_slides: 2,
            }
        );
        let (text, deck_page): (Option<String>, Option<i64>) =
            sqlx::query_as("SELECT ocr_text, deck_page FROM slides WHERE video_id=? AND page_no=0")
                .bind(&vid)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(deck_page, Some(1));
        assert_eq!(
            text.as_deref(),
            Some("梯度下降法\n沿负梯度方向更新参数 θ ← θ − η∇L\n\n讲者备注：学习率太大会发散")
        );

        // 没对上的第 2 页 PPT 排在第 1 页出现的时刻，进生成笔记的上下文。
        let context = crate::pipeline::ai::lecture_context(&db, &vid)
            .await
            .unwrap();
        assert!(context.contains("[00:10] (板书) 学习率的选择"), "{context}");
        assert!(context.contains("讲者备注：学习率太大会发散"), "{context}");

        // 第 1 张课件页认出字后再对一遍：对上第 2 页 PPT，它就不再算「没对上」。
        sqlx::query("UPDATE slides SET ocr_text='学习率的选择' WHERE video_id=? AND page_no=1")
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(apply_deck(&db, &vid).await.unwrap(), 1);
        assert!(unplaced_pages(&db, &vid).await.unwrap().is_empty());
        let status = deck_status(&db, &vid).await.unwrap().unwrap();
        assert_eq!((status.matched_pages, status.slides_waiting_ocr), (2, 0));

        // 移除后课件页回到「没认过」，等下次识别。
        remove_deck(&db, &vid).await.unwrap();
        assert!(deck_status(&db, &vid).await.unwrap().is_none());
        let left: Vec<(Option<String>, Option<i64>)> = sqlx::query_as(
            "SELECT ocr_text, deck_page FROM slides WHERE video_id=? ORDER BY page_no",
        )
        .bind(&vid)
        .fetch_all(&db.pool)
        .await
        .unwrap();
        assert_eq!(left, vec![(None, None), (None, None)]);
    }
}
