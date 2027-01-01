//! 文字教材（PDF / Word / EPUB）：把一本书当成一讲或几讲「没有画面的课」，走和视频同一条流水线。
//!
//! 流水线里处处是时间：文稿每段有起止毫秒、章节有开始时间、题目有出处时间、笔记里的
//! `[mm:ss]` 能点。教材没有时间，只有页码。这里把**页码映射成一段虚拟时间**：
//! 第 N 页从 `DOC_BASE_MS + (N-1)·PAGE_MS` 开始，一页占一分钟。
//!
//! - 起点放在一万亿毫秒（约 31.7 年）之后：真实视频不可能这么长，所以任何一个时间
//!   一眼就分得出是「某一秒」还是「某一页」（[`page_of_ms`]），格式化时写成 `p.12`。
//! - 一页一分钟：「附近 75 秒的字幕」「45 秒合并一块」这类按时间开窗的地方，
//!   对教材自然变成「附近一两页」，不用逐处改。
//!
//! 页码用原书的物理页序（PDF 第几页、Word 按分页符数的第几页）。Word 没有排版信息、
//! 也没有分页记号时按字数估一页（[`DocumentDraft::estimated_pages`]），阅读器上画的
//! 页码和这里一致，笔记里的 `p.12` 点了就能翻到同一处。电子书本来就没有页，一律按字数估。
//!
//! PDF 的文字在前端用 pdf.js 取（它认得中文 PDF 常见的各种字体编码），整理成同一个
//! [`DocumentDraft`] 交过来；Word 在这里解析（[`parse_docx`]），电子书在 [`parse_epub`](super::epub::parse_epub)。

use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Read;

/// 第 1 页的虚拟起点。
pub const DOC_BASE_MS: i64 = 1_000_000_000_000;
/// 一页占的虚拟时长。
pub const PAGE_MS: i64 = 60_000;

/// 能导入的扩展名（不分大小写）。老的 .doc 是二进制格式，要先另存为 .docx。
pub const DOCUMENT_EXTS: &[&str] = &["pdf", "docx", "epub"];

/// 一份教材最多收多少页、多少字：再大的书也该按章分讲，这只是防一个坏文件把内存吃光。
const MAX_PAGES: usize = 5_000;
const MAX_CHARS: usize = 8_000_000;
/// 一次导入最多拆成几讲。
const MAX_SECTIONS: usize = 300;
/// Word 里 document.xml 解压后的上限：正常一本书几十 MB，过大多半是坏文件或压缩炸弹。
const MAX_DOCX_XML_BYTES: u64 = 256 * 1024 * 1024;
/// 没有分页记号的 Word 按字数估页：一页约 900 个汉字（西文按三个字母折一个汉字）。
pub(crate) const ESTIMATED_PAGE_WEIGHT: f64 = 900.0;
/// 标题样式下超过这么长的段落不当标题（有人整段套「标题」样式只为了加粗）。
pub(crate) const MAX_HEADING_CHARS: usize = 80;
/// 代码块的边（只有电子书读得出代码块）：文稿里它自己占一段，头尾各一行这个记号，中间留着换行和缩进。
pub const CODE_FENCE: &str = "```";

/// 第 `page` 页（从 1 起）的虚拟起点。
pub fn page_start_ms(page: u32) -> i64 {
    DOC_BASE_MS + (i64::from(page.max(1)) - 1) * PAGE_MS
}

/// 这个时间是不是教材里的位置；是的话落在第几页。
pub fn page_of_ms(ms: i64) -> Option<u32> {
    if ms < DOC_BASE_MS {
        return None;
    }
    u32::try_from((ms - DOC_BASE_MS) / PAGE_MS + 1).ok()
}

/// 教材位置的显示写法（`p.12`）；不是教材位置时返回 None，调用方照旧写 mm:ss。
pub fn page_label(ms: i64) -> Option<String> {
    page_of_ms(ms).map(|page| format!("p.{page}"))
}

/// 认模型写的页码引用：`p.12`、`[p.12]`、`P12`、`第12页`。认出来给那一页的起点。
pub fn parse_page_ref(text: &str) -> Option<i64> {
    let text = text
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim();
    let digits = if let Some(rest) = text.strip_prefix(['p', 'P']) {
        rest.trim_start_matches('.').trim()
    } else {
        text.strip_prefix('第')?.strip_suffix('页')?.trim()
    };
    let page: u32 = digits.parse().ok().filter(|page| *page >= 1)?;
    Some(page_start_ms(page))
}

/// 文件名看起来是不是能导入的教材。
pub fn is_document_path(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .is_some_and(|ext| DOCUMENT_EXTS.contains(&ext.as_str()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DocumentKind {
    Pdf,
    Docx,
    Epub,
}

impl DocumentKind {
    pub fn as_str(self) -> &'static str {
        match self {
            DocumentKind::Pdf => "pdf",
            DocumentKind::Docx => "docx",
            DocumentKind::Epub => "epub",
        }
    }

    pub fn from_path(path: &std::path::Path) -> Option<DocumentKind> {
        match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
            "pdf" => Some(DocumentKind::Pdf),
            "docx" => Some(DocumentKind::Docx),
            "epub" => Some(DocumentKind::Epub),
            _ => None,
        }
    }

    /// 给人看的叫法（处理队列里「来源：…」）。
    pub fn label(self) -> &'static str {
        match self {
            DocumentKind::Pdf => "PDF",
            DocumentKind::Docx => "Word",
            DocumentKind::Epub => "EPUB",
        }
    }
}

/// 一讲教材在视频表里的记号，写在 `source_uri` 上：`document:pdf:12-40:高等数学.pdf`。
///
/// 为什么不新开一种 `source_type`：视频表的 `source_type` 有 CHECK 约束（只认 local / url /
/// bilibili），改约束要重建整张表；更要紧的是同步——还没升级的设备收到一种它不认识的
/// `source_type` 会整条插入失败。`source_type` 照旧写 `local`，`source_uri` 随视频行一起同步，
/// 老版本那边看到的只是一讲没有文件的本地视频。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DocumentRef {
    pub kind: DocumentKind,
    pub first_page: u32,
    pub last_page: u32,
    pub file_name: String,
}

const URI_PREFIX: &str = "document:";

impl DocumentRef {
    pub fn uri(&self) -> String {
        format!(
            "{URI_PREFIX}{}:{}-{}:{}",
            self.kind.as_str(),
            self.first_page,
            self.last_page,
            self.file_name
        )
    }

    pub fn parse(uri: Option<&str>) -> Option<DocumentRef> {
        let rest = uri?.strip_prefix(URI_PREFIX)?;
        let mut parts = rest.splitn(3, ':');
        let kind = match parts.next()? {
            "pdf" => DocumentKind::Pdf,
            "docx" => DocumentKind::Docx,
            "epub" => DocumentKind::Epub,
            _ => return None,
        };
        let (first, last) = parts.next()?.split_once('-')?;
        let (first_page, last_page) = (first.parse().ok()?, last.parse().ok()?);
        if first_page == 0 || first_page > last_page {
            return None;
        }
        Some(DocumentRef {
            kind,
            first_page,
            last_page,
            file_name: parts.next().unwrap_or_default().to_string(),
        })
    }
}

/// 这一讲是不是教材；是的话给出它的记号。讲次不存在时报 NotFound。
pub async fn document_of(db: &crate::db::Db, video_id: &str) -> AppResult<Option<DocumentRef>> {
    let uri: Option<Option<String>> =
        sqlx::query_scalar("SELECT source_uri FROM videos WHERE id=?")
            .bind(video_id)
            .fetch_optional(&db.pool)
            .await?;
    let uri = uri.ok_or_else(|| AppError::NotFound(format!("video {video_id}")))?;
    Ok(DocumentRef::parse(uri.as_deref()))
}

/// 一讲教材文稿的虚拟终点（最后一段所在页的下一页起点）：章节收尾、题目出处的上界都用它。
pub async fn document_end_ms(db: &crate::db::Db, video_id: &str) -> AppResult<Option<i64>> {
    let last: Option<i64> =
        sqlx::query_scalar("SELECT MAX(start_ms) FROM transcripts WHERE video_id=?")
            .bind(video_id)
            .fetch_one(&db.pool)
            .await?;
    Ok(last
        .and_then(page_of_ms)
        .map(|page| page_start_ms(page.saturating_add(1))))
}

/// 整理好的一份教材：一页一页的文字块，加上目录。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DocumentDraft {
    pub kind: DocumentKind,
    pub title: String,
    pub pages: Vec<DraftPage>,
    /// 书签 / 标题样式排出来的目录，按页码先后。
    #[serde(default)]
    pub outline: Vec<OutlineEntry>,
    /// 页码是按字数估的（电子书，或没有分页记号的 Word），不是原书的真实页码。
    #[serde(default)]
    pub estimated_pages: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DraftPage {
    /// 从 1 起，严格递增；空白页也占一个号（只是没有文字块）。
    pub number: u32,
    #[serde(default)]
    pub blocks: Vec<DraftBlock>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DraftBlock {
    pub text: String,
    /// 标题级别（1 最大）；正文为 None。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heading: Option<u8>,
    /// Word、电子书里的一张图：图片在压缩包里的路径（`word/media/image3.png`、`OEBPS/Images/3-1.jpg`）。
    /// 这一块的文字是 `【图】` 加图的替代文字；导入时把图取出来，处理时让模型看图写说明。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub figure: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OutlineEntry {
    pub title: String,
    pub level: u8,
    pub page: u32,
}

/// 导入时拆出来的一讲：原书的第几页到第几页（含两端）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SectionPlan {
    pub title: String,
    pub first_page: u32,
    pub last_page: u32,
}

/// 写进 transcripts 表的一段。
#[derive(Debug, Clone, PartialEq)]
pub struct SegmentRow {
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
}

// ---------------------------------------------------------------------------
// 文字整理

/// 汉字、假名、韩文和全角标点：这些字之间换行不加空格。
fn is_cjk(c: char) -> bool {
    matches!(c,
        '\u{2E80}'..='\u{2FFF}'
        | '\u{3000}'..='\u{303F}'
        | '\u{3040}'..='\u{30FF}'
        | '\u{3100}'..='\u{31FF}'
        | '\u{3400}'..='\u{4DBF}'
        | '\u{4E00}'..='\u{9FFF}'
        | '\u{AC00}'..='\u{D7AF}'
        | '\u{F900}'..='\u{FAFF}'
        | '\u{FE30}'..='\u{FE4F}'
        | '\u{FF00}'..='\u{FFEF}')
}

/// 把一段里硬换行拼回去：中文之间直接接上，西文之间补一个空格，行尾连字符断开的词接回去。
fn join_lines(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for line in text.split('\n') {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if out.is_empty() {
            out.push_str(line);
            continue;
        }
        let last = out.chars().last().unwrap_or(' ');
        let first = line.chars().next().unwrap_or(' ');
        let before_last = out.chars().rev().nth(1).unwrap_or(' ');
        if last == '-' && before_last.is_ascii_alphabetic() && first.is_ascii_lowercase() {
            out.pop();
        } else if !(is_cjk(last) || is_cjk(first)) {
            out.push(' ');
        }
        out.push_str(line);
    }
    out
}

/// 一个文字块的最终写法：制表符当空格、硬换行接回、连续空白并成一个。
pub fn normalize_block_text(text: &str) -> String {
    let joined = join_lines(&text.replace(['\t', '\r', '\u{a0}'], " "));
    let mut out = String::with_capacity(joined.len());
    let mut space = false;
    for c in joined.chars() {
        if c == ' ' || (c == '\u{3000}' && out.is_empty()) {
            space = !out.is_empty();
            continue;
        }
        if space {
            out.push(' ');
            space = false;
        }
        out.push(c);
    }
    out
}

/// 稿子里一块的最终写法：代码块留着换行和缩进，别的照 [`normalize_block_text`]。
fn normalize_block(text: &str) -> String {
    match code_of(text) {
        Some(code) if code.trim().is_empty() => String::new(),
        Some(_) => text.trim().to_string(),
        None => normalize_block_text(text),
    }
}

/// 一段字的「版面重量」：汉字一个算一个，西文三个字母折一个汉字；代码一行少说也占大半行的地方。
pub(crate) fn text_weight(text: &str) -> f64 {
    const CODE_LINE: f64 = 20.0;
    let lines = code_of(text).map_or(0, |code| code.lines().count());
    let letters: f64 = text
        .chars()
        .map(|c| {
            if c.is_whitespace() {
                0.0
            } else if is_cjk(c) {
                1.0
            } else {
                1.0 / 3.0
            }
        })
        .sum();
    letters.max(lines as f64 * CODE_LINE)
}

// ---------------------------------------------------------------------------
// 校验与拆讲

impl DocumentDraft {
    /// 交过来的稿子是否能用：页码从 1 起严格递增、文字不超限、至少有一个字。
    /// 顺带把每块文字规整一遍、去掉空块，目录只留落在已有页上的条目。
    pub fn sanitized(mut self) -> AppResult<DocumentDraft> {
        if self.pages.len() > MAX_PAGES {
            return Err(AppError::Other(format!(
                "这份教材有 {} 页，超过一次导入的上限（{MAX_PAGES} 页）；请先拆成几份再导入",
                self.pages.len()
            )));
        }
        let mut previous = 0u32;
        let mut chars = 0usize;
        let kind = self.kind;
        for page in &mut self.pages {
            if page.number == 0 || page.number <= previous {
                return Err(AppError::Other("教材的页码顺序不对，导入已取消".into()));
            }
            previous = page.number;
            page.blocks = std::mem::take(&mut page.blocks)
                .into_iter()
                .filter_map(|block| {
                    let text = normalize_block(&block.text);
                    let figure = block.figure.filter(|path| match kind {
                        DocumentKind::Pdf => false,
                        DocumentKind::Docx => is_docx_media_path(path),
                        DocumentKind::Epub => is_epub_media_path(path),
                    });
                    (!text.is_empty()).then(|| DraftBlock {
                        text,
                        heading: block.heading.map(|level| level.clamp(1, 6)),
                        figure,
                    })
                })
                .collect();
            chars += page
                .blocks
                .iter()
                .map(|b| b.text.chars().count())
                .sum::<usize>();
        }
        if chars > MAX_CHARS {
            return Err(AppError::Other(format!(
                "这份教材的文字超过 {} 万字，超过一次导入的上限；请先拆成几份再导入",
                MAX_CHARS / 10_000
            )));
        }
        if chars == 0 {
            return Err(AppError::Other(match self.kind {
                DocumentKind::Pdf => {
                    "这份 PDF 里没有读到文字：多半是扫描件（每页是一张图），暂时认不出字".into()
                }
                DocumentKind::Docx => "这份 Word 文档里没有读到文字".into(),
                DocumentKind::Epub => {
                    "这本电子书里没有读到文字：多半每页是一张图（漫画、扫描版）".into()
                }
            }));
        }
        let last_page = previous;
        self.outline.retain(|entry| {
            entry.page >= 1 && entry.page <= last_page && !entry.title.trim().is_empty()
        });
        for entry in &mut self.outline {
            entry.title = normalize_block_text(&entry.title);
            entry.level = entry.level.clamp(1, 6);
        }
        self.title = normalize_block_text(&self.title);
        Ok(self)
    }

    pub fn first_page(&self) -> u32 {
        self.pages.first().map(|page| page.number).unwrap_or(1)
    }

    pub fn last_page(&self) -> u32 {
        self.pages.last().map(|page| page.number).unwrap_or(1)
    }

    fn has_text_in(&self, first: u32, last: u32) -> bool {
        self.pages
            .iter()
            .filter(|page| page.number >= first && page.number <= last)
            .any(|page| !page.blocks.is_empty())
    }
}

/// 检查要拆的几讲：页码落在书里、前后不颠倒、每讲至少有字。没写标题的补成「p.3–p.17」。
/// 整份都选空了才报错；某一讲恰好没字（比如只框住了几张插图页）就跳过它。
pub fn validate_sections(
    draft: &DocumentDraft,
    sections: &[SectionPlan],
) -> AppResult<Vec<SectionPlan>> {
    if sections.is_empty() {
        return Err(AppError::Other("没有选要导入的章节".into()));
    }
    if sections.len() > MAX_SECTIONS {
        return Err(AppError::Other(format!("一次最多拆成 {MAX_SECTIONS} 讲")));
    }
    let (first, last) = (draft.first_page(), draft.last_page());
    let mut out = Vec::with_capacity(sections.len());
    for section in sections {
        if section.first_page > section.last_page
            || section.first_page < first
            || section.last_page > last
        {
            return Err(AppError::Other(format!(
                "「{}」的页码范围（{}–{}）不在这份教材里",
                section.title, section.first_page, section.last_page
            )));
        }
        if !draft.has_text_in(section.first_page, section.last_page) {
            continue;
        }
        let title: String = normalize_block_text(&section.title)
            .chars()
            .take(120)
            .collect();
        let title = if title.is_empty() {
            format!("p.{}–p.{}", section.first_page, section.last_page)
        } else {
            title
        };
        out.push(SectionPlan {
            title,
            first_page: section.first_page,
            last_page: section.last_page,
        });
    }
    if out.is_empty() {
        return Err(AppError::Other("选中的页里没有文字".into()));
    }
    Ok(out)
}

/// 一讲的文稿：每个文字块一段，标题块写成 Markdown 标题（`## 第二节 …`）。
///
/// 同一页的几块在这一页的一分钟里均匀排开：页内顺序靠它保持，按时间开窗的地方也能分得开。
pub fn section_segments(draft: &DocumentDraft, first: u32, last: u32) -> Vec<SegmentRow> {
    draft
        .pages
        .iter()
        .filter(|page| page.number >= first && page.number <= last)
        .flat_map(|page| page_segments(page.number, &page.blocks))
        .collect()
}

/// 一页的几块排进这一页的一分钟。
pub fn page_segments(page: u32, blocks: &[DraftBlock]) -> Vec<SegmentRow> {
    let start = page_start_ms(page);
    let count = blocks.len() as i64;
    if count == 0 {
        return Vec::new();
    }
    let step = (PAGE_MS / count).max(1);
    blocks
        .iter()
        .enumerate()
        .map(|(index, block)| {
            let block_start = start + step * index as i64;
            let block_end = if index as i64 + 1 == count {
                start + PAGE_MS
            } else {
                block_start + step
            };
            let text = match block.heading {
                Some(level) => format!("{} {}", "#".repeat(level as usize), block.text),
                None => block.text.clone(),
            };
            SegmentRow {
                start_ms: block_start,
                end_ms: block_end,
                text,
            }
        })
        .collect()
}

/// 图在文稿里的记号：一段以它开头就是一张图（后面跟替代文字或模型写的说明）。
pub const FIGURE_MARK: &str = "【图】";

/// 前端交回来的图片路径只认 .docx 里 word/ 下的文件，别的（绝对路径、`..`）一律不要。
pub fn is_docx_media_path(path: &str) -> bool {
    path.starts_with("word/")
        && path.len() <= 200
        && !path.contains("..")
        && !path.contains('\\')
        && !path.contains(':')
}

/// 电子书里的图放在哪个文件夹都行，只认压缩包里的位图。
pub fn is_epub_media_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".gif", ".webp"]
        .iter()
        .any(|extension| lower.ends_with(extension))
        && path.len() <= 400
        && !path.starts_with('/')
        && !path.contains("..")
        && !path.contains('\\')
        && !path.contains(':')
}

/// 文稿里一段是不是代码块：是的话给出里面的代码（见 [`CODE_FENCE`]）。
pub fn code_of(text: &str) -> Option<&str> {
    text.trim()
        .strip_prefix(CODE_FENCE)?
        .strip_prefix('\n')?
        .strip_suffix(CODE_FENCE)?
        .strip_suffix('\n')
}

/// 文稿里一段是不是标题：`## 标题` 返回 (2, "标题")。
pub fn heading_of(text: &str) -> Option<(u8, &str)> {
    let hashes = text.chars().take_while(|c| *c == '#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    let rest = text[hashes..].strip_prefix(' ')?.trim();
    (!rest.is_empty()).then_some((hashes as u8, rest))
}

/// 去掉标题记号后的文字（给阅读器、搜索结果之外需要纯文字的地方）。
pub fn strip_heading(text: &str) -> &str {
    heading_of(text).map(|(_, rest)| rest).unwrap_or(text)
}

/// 按教材自己的小标题分章节，不花模型的钱：取最粗、且至少出现两次的那一级标题。
///
/// 第一章从这一讲开头算起（标题前面的几行导语并进去），最后一章到 `end_ms`。
/// 每章的一句话说明取标题后第一段的第一句。标题不够两个就返回空，调用方再决定要不要问模型。
pub fn heading_chapters(
    segments: &[(i64, i64, String)],
    end_ms: i64,
) -> Vec<crate::pipeline::ai::ChapterDraft> {
    let headings: Vec<(usize, u8, &str)> = segments
        .iter()
        .enumerate()
        .filter_map(|(index, (_, _, text))| {
            heading_of(text).map(|(level, title)| (index, level, title))
        })
        .collect();
    let Some(level) =
        (1..=6u8).find(|level| headings.iter().filter(|(_, l, _)| l == level).count() >= 2)
    else {
        return Vec::new();
    };
    let chosen: Vec<&(usize, u8, &str)> = headings.iter().filter(|(_, l, _)| *l == level).collect();
    let lecture_start = segments.first().map(|(start, _, _)| *start).unwrap_or(0);
    let mut chapters: Vec<crate::pipeline::ai::ChapterDraft> = Vec::with_capacity(chosen.len());
    for (position, (index, _, title)) in chosen.iter().enumerate() {
        let start = if position == 0 {
            lecture_start
        } else {
            segments[*index].0
        };
        let end = chosen
            .get(position + 1)
            .map(|(next, _, _)| segments[*next].0)
            .unwrap_or(end_ms);
        if end <= start {
            continue;
        }
        let summary = segments[index + 1..]
            .iter()
            .take_while(|(_, _, text)| heading_of(text).is_none_or(|(l, _)| l > level))
            .find(|(_, _, text)| heading_of(text).is_none())
            .map(|(_, _, text)| first_sentence(text, 60))
            .unwrap_or_default();
        chapters.push(crate::pipeline::ai::ChapterDraft {
            title: title.chars().take(40).collect(),
            summary,
            start_ms: start,
            end_ms: end,
        });
    }
    chapters
}

/// 模型按页分的章节（`{"title","summary","start_page"}`）换成章节草稿：开始取那一页的起点，
/// 结束取下一章开始（最后一章到 `end_ms`）。页码超出这一讲的，夹回这一讲的页码范围。
pub fn parse_page_chapters(
    content: &str,
    reference: &DocumentRef,
    end_ms: i64,
) -> AppResult<Vec<crate::pipeline::ai::ChapterDraft>> {
    #[derive(Deserialize)]
    struct PageChapter {
        title: String,
        #[serde(default)]
        summary: String,
        start_page: u32,
    }
    let mut parsed: Vec<PageChapter> = crate::pipeline::ai::parse_lenient_json(content)?;
    parsed.sort_by_key(|chapter| chapter.start_page);
    let mut starts: Vec<(i64, PageChapter)> = parsed
        .into_iter()
        .enumerate()
        .map(|(index, chapter)| {
            // 第一章从这一讲开头算；超出范围的页码夹回这一讲里。
            let page = if index == 0 {
                reference.first_page
            } else {
                chapter
                    .start_page
                    .clamp(reference.first_page, reference.last_page)
            };
            (page_start_ms(page), chapter)
        })
        .collect();
    // 同一页开始的几章只留第一章：一页一分钟，再细就分不出先后了。
    starts.dedup_by_key(|(start, _)| *start);
    let next_starts: Vec<i64> = starts.iter().skip(1).map(|(start, _)| *start).collect();
    Ok(starts
        .into_iter()
        .enumerate()
        .map(
            |(index, (start_ms, chapter))| crate::pipeline::ai::ChapterDraft {
                title: chapter.title,
                summary: chapter.summary,
                start_ms,
                end_ms: next_starts.get(index).copied().unwrap_or(end_ms),
            },
        )
        .collect())
}

/// 出题结果里的出处：教材上模型填的是页码（`ref_page`），换成那一页的虚拟时间（`ref_ms`）。
/// 页码不在这一讲里、或者照视频的格式填了个毫秒数的，只去掉出处，题目留着。
/// 取题目数组和校验时用同一个 `parse_quiz_array`：题目包在对象里、前后夹着说明文字时
/// 两边认的是同一份，页码才换得到。整体解析不了就原样交回，让后面的校验去报错、重问。
pub fn quiz_refs_to_ms(content: &str, reference: &DocumentRef) -> String {
    let Ok(mut items) = crate::pipeline::ai::parse_quiz_array(content) else {
        return content.to_string();
    };
    let in_range = |page: u64| {
        page >= u64::from(reference.first_page) && page <= u64::from(reference.last_page)
    };
    for item in items
        .iter_mut()
        .filter_map(serde_json::Value::as_object_mut)
    {
        let page = item
            .remove("ref_page")
            .and_then(|page| page.as_u64().or_else(|| page.as_str()?.trim().parse().ok()));
        match page {
            Some(page) if in_range(page) => {
                item.insert(
                    "ref_ms".into(),
                    serde_json::Value::from(page_start_ms(page as u32)),
                );
            }
            Some(_) => {
                item.remove("ref_ms");
            }
            None => {
                let keep = item
                    .get("ref_ms")
                    .and_then(serde_json::Value::as_i64)
                    .and_then(page_of_ms)
                    .is_some_and(|page| in_range(u64::from(page)));
                if !keep {
                    item.remove("ref_ms");
                }
            }
        }
    }
    serde_json::to_string(&items).unwrap_or_else(|_| content.to_string())
}

fn first_sentence(text: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for c in text.chars() {
        out.push(c);
        if matches!(c, '。' | '！' | '？' | '；' | '.' | '!' | '?' | ';')
            && out.chars().count() >= 6
        {
            break;
        }
        if out.chars().count() >= max_chars {
            out.push('…');
            break;
        }
    }
    out.trim().to_string()
}

// ---------------------------------------------------------------------------
// Word（.docx）

/// 读一份 .docx 整理成 [`DocumentDraft`]。`fallback_title` 是文件名（文档属性里没写标题时用）。
pub fn parse_docx(bytes: &[u8], fallback_title: &str) -> AppResult<DocumentDraft> {
    let not_docx = || {
        AppError::Other(
            "打不开这份文档：不是 .docx 格式，或者加了密码（老版 .doc 请先在 Word / WPS 里另存为 .docx）"
                .into(),
        )
    };
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|_| not_docx())?;
    let document_xml = read_zip_text(&mut archive, "word/document.xml")?.ok_or_else(not_docx)?;
    let styles = read_zip_text(&mut archive, "word/styles.xml")?
        .map(|xml| parse_styles(&xml))
        .unwrap_or_default();
    let core_title = read_zip_text(&mut archive, "docProps/core.xml")?
        .and_then(|xml| core_title(&xml))
        .unwrap_or_default();

    let mut parsed = parse_document_xml(&document_xml, &styles)?;
    // 图的关系 id 换成压缩包里的路径；对不上的（外链图、坏引用）只留「【图】替代文字」。
    let relations = read_zip_text(&mut archive, "word/_rels/document.xml.rels")?
        .map(|xml| parse_relations(&xml))
        .unwrap_or_default();
    for paragraph in &mut parsed.paragraphs {
        paragraph.figure = paragraph
            .figure
            .take()
            .and_then(|id| relations.get(&id).cloned());
    }
    let title = [
        core_title,
        parsed.title_text.clone(),
        fallback_title.to_string(),
    ]
    .into_iter()
    .map(|title| normalize_block_text(&title))
    .find(|title| !title.is_empty())
    .unwrap_or_else(|| "教材".into());
    let (pages, estimated) = paginate_docx(parsed.paragraphs, parsed.rendered_breaks);
    let outline = pages
        .iter()
        .flat_map(|page| {
            page.blocks.iter().filter_map(move |block| {
                block.heading.map(|level| OutlineEntry {
                    title: block.text.clone(),
                    level,
                    page: page.number,
                })
            })
        })
        .collect();
    DocumentDraft {
        kind: DocumentKind::Docx,
        title,
        pages,
        outline,
        estimated_pages: estimated,
    }
    .sanitized()
}

fn read_zip_text<R: std::io::Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
    name: &str,
) -> AppResult<Option<String>> {
    let file = match archive.by_name(name) {
        Ok(file) => file,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(error) => return Err(AppError::Other(format!("读取 {name} 失败：{error}"))),
    };
    if file.size() > MAX_DOCX_XML_BYTES {
        return Err(AppError::Other("这份文档太大，超过了导入上限".into()));
    }
    let mut text = String::new();
    file.take(MAX_DOCX_XML_BYTES)
        .read_to_string(&mut text)
        .map_err(|error| AppError::Other(format!("读取 {name} 失败：{error}")))?;
    Ok(Some(text))
}

/// document.xml.rels 里的图片关系：Id → 压缩包里的路径（`media/image1.png` → `word/media/image1.png`）。
fn parse_relations(xml: &str) -> HashMap<String, String> {
    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_str(xml);
    let mut out = HashMap::new();
    loop {
        match reader.read_event() {
            Ok(Event::Eof) | Err(_) => break,
            Ok(Event::Start(ref e) | Event::Empty(ref e))
                if e.local_name().as_ref() == b"Relationship" =>
            {
                if attr_value(e, b"TargetMode").is_some_and(|mode| mode == "External") {
                    continue;
                }
                let (Some(id), Some(target)) = (attr_value(e, b"Id"), attr_value(e, b"Target"))
                else {
                    continue;
                };
                let path = match target.strip_prefix('/') {
                    Some(absolute) => absolute.to_string(),
                    None => format!("word/{target}"),
                };
                if is_docx_media_path(&path) {
                    out.insert(id, path);
                }
            }
            _ => {}
        }
    }
    out
}

/// 段落样式：标题级别，或者是不是目录 / 文档标题。
#[derive(Debug, Clone, Default)]
struct StyleInfo {
    name: String,
    based_on: Option<String>,
    outline_level: Option<u8>,
}

#[derive(Debug, Default)]
struct Styles {
    by_id: std::collections::HashMap<String, StyleInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StyleRole {
    Body,
    Heading(u8),
    /// 文档标题（Title 样式）：拿来当书名，不进目录。
    Title,
    /// 目录页上的条目（TOC 1、TOC 2…）：和正文里的标题重复，丢掉。
    Toc,
}

impl Styles {
    fn role(&self, style_id: Option<&str>) -> StyleRole {
        let mut current = style_id.map(str::to_string);
        for _ in 0..8 {
            let Some(id) = current.take() else { break };
            let Some(style) = self.by_id.get(&id) else {
                return role_from_name(&id);
            };
            if let Some(level) = style.outline_level {
                return StyleRole::Heading(level);
            }
            match role_from_name(&style.name) {
                StyleRole::Body => current = style.based_on.clone(),
                role => return role,
            }
        }
        StyleRole::Body
    }
}

/// 从样式名认：Heading 2 / 标题 2 / heading2 / TOC 1 / Title。
fn role_from_name(name: &str) -> StyleRole {
    let lower = name.trim().to_lowercase();
    let compact: String = lower.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.starts_with("toc") || compact.starts_with("目录") {
        return StyleRole::Toc;
    }
    if compact == "title" || compact == "标题" {
        return StyleRole::Title;
    }
    for prefix in ["heading", "标题"] {
        if let Some(rest) = compact.strip_prefix(prefix) {
            if let Ok(level) = rest.parse::<u8>() {
                if (1..=9).contains(&level) {
                    return StyleRole::Heading(level.min(6));
                }
            }
        }
    }
    StyleRole::Body
}

fn attr_value(element: &quick_xml::events::BytesStart<'_>, local: &[u8]) -> Option<String> {
    element
        .attributes()
        .with_checks(false)
        .flatten()
        .find(|attr| attr.key.local_name().as_ref() == local)
        .and_then(|attr| attr.unescape_value().ok().map(|value| value.into_owned()))
}

fn parse_styles(xml: &str) -> Styles {
    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_str(xml);
    let mut styles = Styles::default();
    let mut current: Option<(String, StyleInfo)> = None;
    loop {
        let event = match reader.read_event() {
            Ok(Event::Eof) | Err(_) => break,
            Ok(event) => event,
        };
        match event {
            Event::Start(ref e) | Event::Empty(ref e) => {
                let is_start = matches!(event, Event::Start(_));
                match e.local_name().as_ref() {
                    b"style" => {
                        let paragraph = attr_value(e, b"type").as_deref() == Some("paragraph");
                        let id = attr_value(e, b"styleId");
                        current = match (paragraph && is_start, id) {
                            (true, Some(id)) => Some((id, StyleInfo::default())),
                            _ => None,
                        };
                    }
                    b"name" => {
                        if let Some((_, info)) = current.as_mut() {
                            info.name = attr_value(e, b"val").unwrap_or_default();
                        }
                    }
                    b"basedOn" => {
                        if let Some((_, info)) = current.as_mut() {
                            info.based_on = attr_value(e, b"val");
                        }
                    }
                    b"outlineLvl" => {
                        if let Some((_, info)) = current.as_mut() {
                            info.outline_level = attr_value(e, b"val")
                                .and_then(|v| v.parse::<u8>().ok())
                                .filter(|level| *level < 9)
                                .map(|level| (level + 1).min(6));
                        }
                    }
                    _ => {}
                }
            }
            Event::End(ref e) if e.local_name().as_ref() == b"style" => {
                if let Some((id, info)) = current.take() {
                    styles.by_id.insert(id, info);
                }
            }
            _ => {}
        }
    }
    styles
}

fn core_title(xml: &str) -> Option<String> {
    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_str(xml);
    let mut in_title = false;
    let mut title = String::new();
    loop {
        match reader.read_event() {
            Ok(Event::Eof) | Err(_) => break,
            Ok(Event::Start(e)) if e.local_name().as_ref() == b"title" => in_title = true,
            Ok(Event::End(e)) if e.local_name().as_ref() == b"title" => break,
            Ok(Event::Text(text)) if in_title => {
                title.push_str(&text.xml_content().unwrap_or_default());
            }
            Ok(Event::GeneralRef(reference)) if in_title => push_reference(&mut title, &reference),
            _ => {}
        }
    }
    let title = title.trim().to_string();
    (!title.is_empty()).then_some(title)
}

fn push_reference(out: &mut String, reference: &quick_xml::events::BytesRef<'_>) {
    if let Ok(Some(c)) = reference.resolve_char_ref() {
        out.push(c);
        return;
    }
    match reference.decode().as_deref() {
        Ok("amp") => out.push('&'),
        Ok("lt") => out.push('<'),
        Ok("gt") => out.push('>'),
        Ok("quot") => out.push('"'),
        Ok("apos") => out.push('\''),
        _ => {}
    }
}

/// document.xml 里读出来的一段（或表格的一行）。
#[derive(Debug, Clone, Default, PartialEq)]
struct DocxParagraph {
    text: String,
    heading: Option<u8>,
    /// 一张图（关系 id，读完整份文档再换成压缩包里的路径）。
    figure: Option<String>,
    /// 这一段从新的一页开始。
    break_before: bool,
    /// 这一段之后换页（分页符出现在段中间：段落算前一页的）。
    break_after: bool,
}

struct ParsedDocx {
    paragraphs: Vec<DocxParagraph>,
    /// Word 保存时记下的「上次排版在这里换页」的个数；有它，页码就是真页码。
    rendered_breaks: usize,
    title_text: String,
}

/// 正在读的一段。
#[derive(Default)]
struct OpenParagraph {
    text: String,
    style: Option<String>,
    outline_level: Option<u8>,
    /// 段里嵌的图，段落读完后各自成一块接在文字后面。
    figures: Vec<OpenFigure>,
    break_before: bool,
    break_after: bool,
}

/// 正在读的一张图：DrawingML 的 <w:drawing> 或老式 VML 的 <w:pict>。
#[derive(Default)]
struct OpenFigure {
    relation: Option<String>,
    alt: String,
    /// 显示尺寸（EMU；VML 换算过来）。小图标、项目符号图不算插图。
    width: i64,
    height: i64,
}

/// 显示尺寸两边都不到 1.5 厘米的图（图标、行内小符号）不当插图。
const MIN_FIGURE_EMU: i64 = 540_000;

impl OpenFigure {
    fn worth_keeping(&self) -> bool {
        self.relation.is_some()
            && (self.width == 0 && self.height == 0
                || self.width.max(self.height) >= MIN_FIGURE_EMU)
    }
}

/// VML 的 style 里的尺寸（`width:120pt;height:3cm`）换成 EMU；认不出就是 0。
fn vml_length_emu(style: &str, key: &str) -> i64 {
    style
        .split(';')
        .filter_map(|part| part.split_once(':'))
        .find(|(name, _)| name.trim().eq_ignore_ascii_case(key))
        .and_then(|(_, value)| {
            let value = value.trim();
            let split = value
                .find(|c: char| !(c.is_ascii_digit() || c == '.'))
                .unwrap_or(value.len());
            let number: f64 = value[..split].parse().ok()?;
            let per_unit = match value[split..].trim() {
                "pt" | "" => 12_700.0,
                "in" => 914_400.0,
                "cm" => 360_000.0,
                "mm" => 36_000.0,
                "px" => 9_525.0,
                _ => return None,
            };
            Some((number * per_unit) as i64)
        })
        .unwrap_or(0)
}

impl OpenParagraph {
    fn page_break(&mut self) {
        if self.text.trim().is_empty() {
            self.break_before = true;
        } else {
            self.break_after = true;
        }
    }
}

fn parse_document_xml(xml: &str, styles: &Styles) -> AppResult<ParsedDocx> {
    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_str(xml);
    let mut paragraphs: Vec<DocxParagraph> = Vec::new();
    let mut rendered_breaks = 0usize;
    let mut title_text = String::new();

    // 嵌套深度：文本框里的段落、表格里的表格都并进外层。
    let mut p_depth = 0usize;
    let mut table_depth = 0usize;
    let mut run_depth = 0usize;
    let mut ppr_depth = 0usize;
    // 不该出声的内容：修订删掉的字、域代码、兼容块里的重复版本。
    let mut skip_depth = 0usize;
    let mut in_text = false;
    let mut paragraph = OpenParagraph::default();
    // 表格：一行一块，单元格之间用「 | 」隔开。
    let mut row_cells: Vec<String> = Vec::new();
    let mut cell = String::new();
    let mut row_break_before = false;
    // 公式（OMML）：读到 <m:oMath> 就把整棵子树收起来，读完一次写成 LaTeX。
    // 在 <m:oMathPara> 里的是独立成行的公式（$$…$$），其余是行内公式（$…$）。
    let mut math_stack: Vec<crate::pipeline::omml::MathNode> = Vec::new();
    let mut math_para_depth = 0usize;
    // 图：<w:drawing> / <w:pict> 里读到图片的关系 id、替代文字和显示尺寸。
    // <w:object> 里的是 OLE 对象（老公式编辑器、MathType）的预览图，多是 WMF，看不了，不收。
    let mut figure: Option<OpenFigure> = None;
    let mut figure_depth = 0usize;
    let mut object_depth = 0usize;

    loop {
        let event = match reader.read_event() {
            Ok(Event::Eof) => break,
            Ok(event) => event,
            Err(error) => {
                return Err(AppError::Other(format!(
                    "文档内容读不懂（XML 损坏）：{error}"
                )));
            }
        };
        match event {
            Event::Start(ref e) | Event::Empty(ref e) => {
                let is_start = matches!(event, Event::Start(_));
                let name = e.local_name();
                let name = name.as_ref();
                if skip_depth > 0 {
                    if is_start {
                        skip_depth += 1;
                    }
                    continue;
                }
                if !math_stack.is_empty() {
                    let node = crate::pipeline::omml::MathNode::new(
                        &String::from_utf8_lossy(name),
                        attr_value(e, b"val"),
                    );
                    if is_start {
                        math_stack.push(node);
                    } else if let Some(parent) = math_stack.last_mut() {
                        parent.children.push(node);
                    }
                    continue;
                }
                match name {
                    b"oMathPara" if is_start => math_para_depth += 1,
                    b"oMath" if is_start => {
                        math_stack.push(crate::pipeline::omml::MathNode::new("oMath", None));
                    }
                    b"object" if is_start => object_depth += 1,
                    b"drawing" | b"pict" if is_start && object_depth == 0 && p_depth > 0 => {
                        figure_depth += 1;
                        if figure_depth == 1 {
                            figure = Some(OpenFigure::default());
                        }
                    }
                    b"extent" if figure_depth > 0 => {
                        if let Some(open) = figure.as_mut().filter(|open| open.width == 0) {
                            let read = |key: &[u8]| {
                                attr_value(e, key)
                                    .and_then(|v| v.parse::<i64>().ok())
                                    .unwrap_or(0)
                            };
                            open.width = read(b"cx");
                            open.height = read(b"cy");
                        }
                    }
                    b"docPr" if figure_depth > 0 => {
                        if let Some(open) = figure.as_mut() {
                            open.alt = attr_value(e, b"descr")
                                .filter(|alt| !alt.trim().is_empty())
                                .or_else(|| attr_value(e, b"title"))
                                .unwrap_or_default();
                        }
                    }
                    b"shape" if figure_depth > 0 => {
                        if let (Some(open), Some(style)) =
                            (figure.as_mut(), attr_value(e, b"style"))
                        {
                            if open.width == 0 {
                                open.width = vml_length_emu(&style, "width");
                                open.height = vml_length_emu(&style, "height");
                            }
                        }
                    }
                    b"blip" | b"imagedata" if figure_depth > 0 => {
                        if let Some(open) = figure.as_mut().filter(|open| open.relation.is_none()) {
                            open.relation =
                                attr_value(e, b"embed").or_else(|| attr_value(e, b"id"));
                            if open.alt.trim().is_empty() {
                                open.alt = attr_value(e, b"title").unwrap_or_default();
                            }
                        }
                    }
                    b"delText" | b"instrText" | b"Fallback" | b"footnoteReference" => {
                        if is_start {
                            skip_depth = 1;
                        }
                    }
                    b"tbl" if is_start => {
                        table_depth += 1;
                        if table_depth == 1 {
                            row_cells.clear();
                        }
                    }
                    b"tr" if is_start && table_depth == 1 => {
                        row_cells.clear();
                        row_break_before = false;
                    }
                    b"tc" if is_start && table_depth == 1 => cell.clear(),
                    b"p" if is_start => {
                        p_depth += 1;
                        if p_depth == 1 {
                            paragraph = OpenParagraph::default();
                        } else if !paragraph.text.ends_with(' ') {
                            paragraph.text.push(' ');
                        }
                    }
                    b"pPr" if is_start => ppr_depth += 1,
                    b"pStyle" if p_depth == 1 && ppr_depth > 0 => {
                        paragraph.style = attr_value(e, b"val");
                    }
                    b"outlineLvl" if p_depth == 1 && ppr_depth > 0 => {
                        paragraph.outline_level = attr_value(e, b"val")
                            .and_then(|v| v.parse::<u8>().ok())
                            .filter(|level| *level < 9)
                            .map(|level| (level + 1).min(6));
                    }
                    b"pageBreakBefore" if p_depth == 1 && ppr_depth > 0 => {
                        let off = matches!(
                            attr_value(e, b"val").as_deref(),
                            Some("0" | "false" | "off")
                        );
                        if !off {
                            paragraph.break_before = true;
                        }
                    }
                    b"r" if is_start => run_depth += 1,
                    b"t" if is_start && run_depth > 0 => in_text = true,
                    b"tab" if run_depth > 0 && ppr_depth == 0 => paragraph.text.push(' '),
                    b"br" | b"cr" if run_depth > 0 => {
                        if attr_value(e, b"type").as_deref() == Some("page") {
                            if table_depth == 0 {
                                paragraph.page_break();
                            } else {
                                row_break_before = true;
                            }
                        } else {
                            paragraph.text.push('\n');
                        }
                    }
                    b"lastRenderedPageBreak" => {
                        rendered_breaks += 1;
                        if table_depth == 0 {
                            paragraph.page_break();
                        } else {
                            row_break_before = true;
                        }
                    }
                    _ => {}
                }
            }
            Event::End(ref e) => {
                let name = e.local_name();
                let name = name.as_ref();
                if skip_depth > 0 {
                    skip_depth -= 1;
                    continue;
                }
                if let Some(node) = math_stack.pop() {
                    match math_stack.last_mut() {
                        Some(parent) => parent.children.push(node),
                        None => push_math(
                            &mut paragraph.text,
                            &crate::pipeline::omml::to_latex(&node),
                            math_para_depth > 0,
                        ),
                    }
                    continue;
                }
                match name {
                    b"object" => object_depth = object_depth.saturating_sub(1),
                    b"drawing" | b"pict" if figure_depth > 0 => {
                        figure_depth -= 1;
                        if figure_depth == 0 {
                            if let Some(open) = figure.take().filter(OpenFigure::worth_keeping) {
                                paragraph.figures.push(open);
                            }
                        }
                    }
                    b"oMathPara" => math_para_depth = math_para_depth.saturating_sub(1),
                    b"t" => in_text = false,
                    b"r" => run_depth = run_depth.saturating_sub(1),
                    b"pPr" => ppr_depth = ppr_depth.saturating_sub(1),
                    b"p" => {
                        p_depth = p_depth.saturating_sub(1);
                        if p_depth > 0 {
                            continue;
                        }
                        let finished = std::mem::take(&mut paragraph);
                        if table_depth > 0 {
                            if !cell.is_empty() && !finished.text.trim().is_empty() {
                                cell.push(' ');
                            }
                            cell.push_str(finished.text.trim());
                            continue;
                        }
                        let role = styles.role(finished.style.as_deref());
                        let text = normalize_block_text(&finished.text);
                        if role == StyleRole::Toc {
                            continue;
                        }
                        if role == StyleRole::Title && title_text.is_empty() {
                            title_text = text.clone();
                        }
                        let heading = finished
                            .outline_level
                            .or(match role {
                                StyleRole::Heading(level) => Some(level),
                                _ => None,
                            })
                            .filter(|_| {
                                !text.is_empty() && text.chars().count() <= MAX_HEADING_CHARS
                            });
                        let figures = finished.figures.len();
                        paragraphs.push(DocxParagraph {
                            text,
                            heading,
                            figure: None,
                            break_before: finished.break_before,
                            break_after: finished.break_after && figures == 0,
                        });
                        for (index, open) in finished.figures.into_iter().enumerate() {
                            let alt = normalize_block_text(&open.alt);
                            paragraphs.push(DocxParagraph {
                                text: if alt.is_empty() {
                                    FIGURE_MARK.to_string()
                                } else {
                                    format!("{FIGURE_MARK}{alt}")
                                },
                                heading: None,
                                figure: open.relation,
                                break_before: false,
                                break_after: finished.break_after && index + 1 == figures,
                            });
                        }
                    }
                    b"tc" if table_depth == 1 => {
                        row_cells.push(normalize_block_text(&cell));
                        cell.clear();
                    }
                    b"tr" if table_depth == 1 => {
                        let cells: Vec<&str> = row_cells
                            .iter()
                            .map(String::as_str)
                            .filter(|c| !c.is_empty())
                            .collect();
                        if !cells.is_empty() || row_break_before {
                            paragraphs.push(DocxParagraph {
                                text: cells.join(" | "),
                                heading: None,
                                figure: None,
                                break_before: row_break_before,
                                break_after: false,
                            });
                        }
                        row_cells.clear();
                    }
                    b"tbl" => table_depth = table_depth.saturating_sub(1),
                    _ => {}
                }
            }
            Event::Text(ref text) if !math_stack.is_empty() && skip_depth == 0 => {
                if let Some(node) = math_stack.last_mut() {
                    node.text.push_str(&text.xml_content().unwrap_or_default());
                }
            }
            Event::GeneralRef(ref reference) if !math_stack.is_empty() && skip_depth == 0 => {
                if let Some(node) = math_stack.last_mut() {
                    push_reference(&mut node.text, reference);
                }
            }
            Event::Text(ref text) if in_text && skip_depth == 0 => {
                paragraph
                    .text
                    .push_str(&text.xml_content().unwrap_or_default());
            }
            Event::GeneralRef(ref reference) if in_text && skip_depth == 0 => {
                push_reference(&mut paragraph.text, reference);
            }
            _ => {}
        }
    }
    Ok(ParsedDocx {
        paragraphs,
        rendered_breaks,
        title_text,
    })
}

/// 把一个公式接进段落：行内 `$…$`，独立成行的 `$$…$$` 前后断开（各成一段由调用方的换行处理）。
/// 公式两边挨着西文字母或数字时补一个空格，免得和正文粘在一起。
fn push_math(text: &mut String, latex: &str, display: bool) {
    if latex.trim().is_empty() {
        return;
    }
    if display {
        if !text.trim().is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(&format!("$${latex}$$"));
        return;
    }
    if text.ends_with(|c: char| c.is_ascii_alphanumeric()) {
        text.push(' ');
    }
    text.push_str(&format!("${latex}$"));
}

/// 段落分页。Word 存过排版记号（lastRenderedPageBreak）就按它和手动分页符分，页码就是
/// 真页码；没有就按手动分页符 + 字数估（[`ESTIMATED_PAGE_WEIGHT`]），只在段落之间换页。
fn paginate_docx(paragraphs: Vec<DocxParagraph>, rendered_breaks: usize) -> (Vec<DraftPage>, bool) {
    let estimate = rendered_breaks == 0;
    let mut pages: Vec<DraftPage> = vec![DraftPage {
        number: 1,
        blocks: Vec::new(),
    }];
    let mut weight = 0.0;
    let mut pending_break = false;
    for paragraph in paragraphs {
        let current = pages.last().expect("至少一页");
        let has_content = !current.blocks.is_empty();
        let paragraph_weight = text_weight(&paragraph.text);
        let overflow = estimate && has_content && weight + paragraph_weight > ESTIMATED_PAGE_WEIGHT;
        if (pending_break || paragraph.break_before || overflow) && (has_content || !estimate) {
            let number = current.number + 1;
            pages.push(DraftPage {
                number,
                blocks: Vec::new(),
            });
            weight = 0.0;
        }
        pending_break = paragraph.break_after;
        if paragraph.text.is_empty() {
            continue;
        }
        weight += paragraph_weight;
        pages.last_mut().expect("至少一页").blocks.push(DraftBlock {
            text: paragraph.text,
            heading: paragraph.heading,
            figure: paragraph.figure,
        });
    }
    // 末尾的空白页（文末一个分页符）去掉。
    while pages.len() > 1 && pages.last().is_some_and(|page| page.blocks.is_empty()) {
        pages.pop();
    }
    (pages, estimate)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Write;

    fn docx(document_body: &str, styles: Option<&str>, core: Option<&str>) -> Vec<u8> {
        docx_with_files(document_body, styles, core, &[])
    }

    pub(crate) fn docx_with_files(
        document_body: &str,
        styles: Option<&str>,
        core: Option<&str>,
        files: &[(&str, &[u8])],
    ) -> Vec<u8> {
        let mut buffer = std::io::Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut buffer);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            zip.start_file("word/document.xml", options).unwrap();
            write!(
                zip,
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"
  xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body>{document_body}</w:body></w:document>"#
            )
            .unwrap();
            if let Some(styles) = styles {
                zip.start_file("word/styles.xml", options).unwrap();
                write!(
                    zip,
                    r#"<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">{styles}</w:styles>"#
                )
                .unwrap();
            }
            if let Some(core) = core {
                zip.start_file("docProps/core.xml", options).unwrap();
                write!(
                    zip,
                    r#"<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>{core}</dc:title></cp:coreProperties>"#
                )
                .unwrap();
            }
            for (name, bytes) in files {
                zip.start_file(*name, options).unwrap();
                zip.write_all(bytes).unwrap();
            }
            zip.finish().unwrap();
        }
        buffer.into_inner()
    }

    fn para(style: Option<&str>, text: &str) -> String {
        let ppr = style
            .map(|s| format!(r#"<w:pPr><w:pStyle w:val="{s}"/></w:pPr>"#))
            .unwrap_or_default();
        format!(r#"<w:p>{ppr}<w:r><w:t xml:space="preserve">{text}</w:t></w:r></w:p>"#)
    }

    /// 中文 Word 的样式 id 常是数字，名字才是「heading 1」。
    const CN_STYLES: &str = r#"
        <w:style w:type="paragraph" w:styleId="1"><w:name w:val="heading 1"/></w:style>
        <w:style w:type="paragraph" w:styleId="2"><w:name w:val="heading 2"/><w:basedOn w:val="1"/></w:style>
        <w:style w:type="paragraph" w:styleId="a3"><w:name w:val="Title"/></w:style>
        <w:style w:type="paragraph" w:styleId="10"><w:name w:val="toc 1"/></w:style>
        <w:style w:type="paragraph" w:styleId="MyChapter"><w:name w:val="章标题"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
        <w:style w:type="character" w:styleId="2Char"><w:name w:val="标题 2 字符"/></w:style>"#;

    #[test]
    fn page_mapping_round_trips_and_never_collides_with_video_time() {
        assert_eq!(page_start_ms(1), DOC_BASE_MS);
        assert_eq!(page_of_ms(page_start_ms(12)), Some(12));
        assert_eq!(page_of_ms(page_start_ms(12) + PAGE_MS - 1), Some(12));
        assert_eq!(page_of_ms(page_start_ms(13)), Some(13));
        // 十小时的视频还是「秒」。
        assert_eq!(page_of_ms(36_000_000), None);
        assert_eq!(page_label(page_start_ms(7) + 500), Some("p.7".into()));
        assert_eq!(page_label(65_000), None);
    }

    #[test]
    fn page_refs_written_by_the_model_are_understood() {
        for text in ["p.12", "[p.12]", " P12 ", "第12页", "p. 12"] {
            assert_eq!(parse_page_ref(text), Some(page_start_ms(12)), "{text}");
        }
        for text in ["12:30", "p.", "p.0", "第页", "page 12", "12"] {
            assert_eq!(parse_page_ref(text), None, "{text}");
        }
    }

    #[test]
    fn document_uri_round_trips_and_rejects_other_uris() {
        let reference = DocumentRef {
            kind: DocumentKind::Pdf,
            first_page: 12,
            last_page: 40,
            file_name: "高数: 上册.pdf".into(),
        };
        assert_eq!(reference.uri(), "document:pdf:12-40:高数: 上册.pdf");
        assert_eq!(DocumentRef::parse(Some(&reference.uri())), Some(reference));
        for other in [
            None,
            Some("https://www.bilibili.com/video/BV1xx"),
            Some("document:mobi:1-2:a.mobi"),
            Some("document:pdf:9-3:a.pdf"),
            Some("document:pdf:0-3:a.pdf"),
            Some("document:docx:x-3:a.docx"),
        ] {
            assert_eq!(DocumentRef::parse(other), None, "{other:?}");
        }
    }

    #[test]
    fn line_joining_respects_cjk_and_hyphenation() {
        assert_eq!(
            normalize_block_text("函数的极限\n是微积分的基础"),
            "函数的极限是微积分的基础"
        );
        assert_eq!(
            normalize_block_text("The limit of a\nfunction is"),
            "The limit of a function is"
        );
        assert_eq!(
            normalize_block_text("differen-\ntiable map"),
            "differentiable map"
        );
        assert_eq!(normalize_block_text("  a \t b  \n\n c "), "a b c");
        assert_eq!(
            normalize_block_text("设 f(x)\n在 x0 处连续"),
            "设 f(x)在 x0 处连续"
        );
    }

    /// 一张 DrawingML 图（inline）：关系 id、替代文字、显示尺寸（EMU）。
    pub(crate) fn drawing(relation: &str, alt: &str, cx: i64, cy: i64) -> String {
        format!(
            r#"<w:r><w:drawing><wp:inline><wp:extent cx="{cx}" cy="{cy}"/><wp:docPr id="1" name="图片 1" descr="{alt}"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="{relation}"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>"#
        )
    }

    pub(crate) const RELS: &str = r#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/><Relationship Id="rId6" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/icon.png"/><Relationship Id="rId7" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="http://example.com/a.png" TargetMode="External"/></Relationships>"#;

    #[test]
    fn docx_figures_become_blocks_with_their_media_path() {
        let body = format!(
            r#"<w:p><w:r><w:t>如图所示，函数单调递增。</w:t></w:r>{}</w:p>
<w:p>{}<w:r><w:t>小图标不算</w:t></w:r></w:p>
<w:p>{}</w:p>
<w:p><w:r><w:object><v:shape style="width:40pt;height:20pt"><v:imagedata r:id="rId5"/></v:shape></w:object></w:r><w:r><w:t>公式对象不收</w:t></w:r></w:p>
<w:p><w:r><w:pict><v:shape style="width:200pt;height:120pt"><v:imagedata r:id="rId5" o:title="老式插图"/></v:shape></w:pict></w:r></w:p>"#,
            drawing("rId5", "函数图像", 3_000_000, 2_000_000),
            drawing("rId6", "", 200_000, 200_000),
            drawing("rId7", "外链图", 3_000_000, 2_000_000),
        );
        let bytes = docx_with_files(
            &body,
            None,
            None,
            &[("word/_rels/document.xml.rels", RELS.as_bytes())],
        );
        let draft = parse_docx(&bytes, "讲义").unwrap();
        let blocks: Vec<(&str, Option<&str>)> = draft.pages[0]
            .blocks
            .iter()
            .map(|b| (b.text.as_str(), b.figure.as_deref()))
            .collect();
        assert_eq!(
            blocks,
            vec![
                ("如图所示，函数单调递增。", None),
                ("【图】函数图像", Some("word/media/image1.png")),
                ("小图标不算", None),
                ("【图】外链图", None),
                ("公式对象不收", None),
                ("【图】老式插图", Some("word/media/image1.png")),
            ]
        );
        // 交回来的稿子里乱填的路径会被丢掉。
        let mut tampered = draft.clone();
        tampered.pages[0].blocks[1].figure = Some("/etc/passwd".into());
        let cleaned = tampered.sanitized().unwrap();
        assert_eq!(cleaned.pages[0].blocks[1].figure, None);
    }

    #[test]
    fn docx_formulas_become_latex() {
        let body = r#"
<w:p><w:r><w:t xml:space="preserve">泊松分布的概率为 </w:t></w:r><m:oMath><m:r><m:t>P</m:t></m:r><m:d><m:e><m:r><m:t>X=k</m:t></m:r></m:e></m:d><m:r><m:t>=</m:t></m:r><m:f><m:num><m:sSup><m:e><m:r><m:t>λ</m:t></m:r></m:e><m:sup><m:r><m:t>k</m:t></m:r></m:sup></m:sSup></m:num><m:den><m:r><m:t>k!</m:t></m:r></m:den></m:f></m:oMath><w:r><w:t>，其中 λ&gt;0。</w:t></w:r></w:p>
<w:p><m:oMathPara><m:oMath><m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr><m:sub><m:r><m:t>k=0</m:t></m:r></m:sub><m:sup><m:r><m:t>∞</m:t></m:r></m:sup><m:e><m:r><m:t>P</m:t></m:r><m:d><m:e><m:r><m:t>X=k</m:t></m:r></m:e></m:d></m:e></m:nary><m:r><m:t>=1</m:t></m:r></m:oMath></m:oMathPara></w:p>
"#;
        let draft = parse_docx(&docx(body, None, None), "讲义").unwrap();
        let texts: Vec<&str> = draft.pages[0]
            .blocks
            .iter()
            .map(|b| b.text.as_str())
            .collect();
        assert_eq!(
            texts,
            vec![
                "泊松分布的概率为 $P\\left(X=k\\right)=\\frac{\\lambda^{k}}{k!}$，其中 λ>0。",
                "$$\\sum_{k=0}^{\\infty}P\\left(X=k\\right)=1$$",
            ]
        );
    }

    #[test]
    fn docx_headings_tables_and_title_come_through() {
        let body = [
            para(Some("a3"), "高等数学讲义"),
            para(Some("10"), "第一章 函数与极限 ........ 1"),
            para(Some("1"), "第一章 函数与极限"),
            para(None, "函数是&lt;映射&gt;的一种 &amp; 特例。"),
            para(Some("2"), "第一节 映射与函数"),
            r#"<w:p><w:r><w:t>设 </w:t></w:r><w:r><w:tab/><w:t>X、Y 是</w:t></w:r><w:r><w:br/><w:t>两个非空集合</w:t></w:r></w:p>"#.into(),
            r#"<w:tbl><w:tr><w:tc><w:p><w:r><w:t>符号</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>含义</w:t></w:r></w:p></w:tc></w:tr>
               <w:tr><w:tc><w:p><w:r><w:t>ℝ</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>实数集</w:t></w:r></w:p><w:p><w:r><w:t>（全体实数）</w:t></w:r></w:p></w:tc></w:tr></w:tbl>"#.into(),
            para(Some("MyChapter"), "第二章 导数"),
            r#"<w:p><w:r><w:t>删掉前</w:t></w:r><w:del><w:r><w:delText>不该出现</w:delText></w:r></w:del><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGEREF _Toc1 </w:instrText></w:r><w:r><w:t>删掉后</w:t></w:r></w:p>"#.into(),
        ]
        .concat();
        let draft = parse_docx(&docx(&body, Some(CN_STYLES), None), "文件名").unwrap();
        assert_eq!(draft.kind, DocumentKind::Docx);
        assert_eq!(
            draft.title, "高等数学讲义",
            "没有文档属性标题时用 Title 样式那一段"
        );
        assert!(draft.estimated_pages);
        let blocks: Vec<(Option<u8>, &str)> = draft.pages[0]
            .blocks
            .iter()
            .map(|b| (b.heading, b.text.as_str()))
            .collect();
        assert_eq!(
            blocks,
            vec![
                (None, "高等数学讲义"),
                (Some(1), "第一章 函数与极限"),
                (None, "函数是<映射>的一种 & 特例。"),
                (Some(2), "第一节 映射与函数"),
                (None, "设 X、Y 是两个非空集合"),
                (None, "符号 | 含义"),
                (None, "ℝ | 实数集 （全体实数）"),
                (Some(1), "第二章 导数"),
                (None, "删掉前删掉后"),
            ],
            "目录条目、修订删除、域代码都不进正文；表格一行一块"
        );
        assert_eq!(
            draft.outline,
            vec![
                OutlineEntry {
                    title: "第一章 函数与极限".into(),
                    level: 1,
                    page: 1
                },
                OutlineEntry {
                    title: "第一节 映射与函数".into(),
                    level: 2,
                    page: 1
                },
                OutlineEntry {
                    title: "第二章 导数".into(),
                    level: 1,
                    page: 1
                },
            ]
        );
    }

    #[test]
    fn core_title_wins_and_file_name_is_last_resort() {
        let body = para(None, "正文");
        let titled = parse_docx(&docx(&body, None, Some("线性代数 &amp; 几何")), "f").unwrap();
        assert_eq!(titled.title, "线性代数 & 几何");
        let untitled = parse_docx(&docx(&body, None, None), "第三讲 讲义").unwrap();
        assert_eq!(untitled.title, "第三讲 讲义");
    }

    #[test]
    fn rendered_page_breaks_give_real_page_numbers() {
        let body = [
            para(Some("Heading1"), "第一章"),
            para(None, "第一页的字"),
            r#"<w:p><w:r><w:lastRenderedPageBreak/><w:t>第二页开头的一段</w:t></w:r></w:p>"#.into(),
            r#"<w:p><w:r><w:t>跨页的一段前半</w:t></w:r><w:r><w:lastRenderedPageBreak/><w:t>后半</w:t></w:r></w:p>"#.into(),
            para(None, "第三页"),
            r#"<w:p><w:r><w:br w:type="page"/></w:r></w:p>"#.into(),
            para(Some("Heading1"), "第二章"),
        ]
        .concat();
        let draft = parse_docx(&docx(&body, None, None), "f").unwrap();
        assert!(!draft.estimated_pages);
        let pages: Vec<(u32, Vec<&str>)> = draft
            .pages
            .iter()
            .map(|p| (p.number, p.blocks.iter().map(|b| b.text.as_str()).collect()))
            .collect();
        assert_eq!(
            pages,
            vec![
                (1, vec!["第一章", "第一页的字"]),
                (2, vec!["第二页开头的一段", "跨页的一段前半后半"]),
                (3, vec!["第三页"]),
                (4, vec!["第二章"]),
            ]
        );
        assert_eq!(draft.outline[1].page, 4);
    }

    #[test]
    fn long_documents_without_page_marks_are_paged_by_length() {
        let paragraph = "字".repeat(400);
        let body: String = (0..6).map(|_| para(None, &paragraph)).collect();
        let draft = parse_docx(&docx(&body, None, None), "f").unwrap();
        assert!(draft.estimated_pages);
        // 每页最多 900 字：两段一页。
        assert_eq!(draft.pages.len(), 3);
        assert!(draft.pages.iter().all(|p| p.blocks.len() == 2));
    }

    #[test]
    fn textbox_fallback_copies_are_not_read_twice() {
        let body = r#"<w:p><w:r><w:t>正文</w:t></w:r><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><w:txbxContent><w:p><w:r><w:t>框里的字</w:t></w:r></w:p></w:txbxContent></w:drawing></mc:Choice><mc:Fallback><w:pict><w:txbxContent><w:p><w:r><w:t>框里的字</w:t></w:r></w:p></w:txbxContent></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>"#;
        let draft = parse_docx(&docx(body, None, None), "f").unwrap();
        assert_eq!(draft.pages[0].blocks[0].text, "正文 框里的字");
    }

    #[test]
    fn not_a_docx_and_empty_documents_say_so() {
        let error = parse_docx(b"\xD0\xCF\x11\xE0 old doc", "f")
            .unwrap_err()
            .to_string();
        assert!(error.contains(".docx"), "{error}");
        let error = parse_docx(&docx("<w:p/>", None, None), "f")
            .unwrap_err()
            .to_string();
        assert!(error.contains("没有读到文字"), "{error}");
    }

    fn sample_draft() -> DocumentDraft {
        DocumentDraft {
            kind: DocumentKind::Pdf,
            title: "书".into(),
            pages: vec![
                DraftPage {
                    number: 1,
                    blocks: vec![],
                },
                DraftPage {
                    number: 2,
                    blocks: vec![
                        DraftBlock {
                            text: "第一章 极限".into(),
                            heading: Some(1),
                            figure: None,
                        },
                        DraftBlock {
                            text: "数列的极限。定义如下".into(),
                            heading: None,
                            figure: None,
                        },
                    ],
                },
                DraftPage {
                    number: 3,
                    blocks: vec![DraftBlock {
                        text: "收敛数列有界。".into(),
                        heading: None,
                        figure: None,
                    }],
                },
                DraftPage {
                    number: 4,
                    blocks: vec![
                        DraftBlock {
                            text: "第二章 导数".into(),
                            heading: Some(1),
                            figure: None,
                        },
                        DraftBlock {
                            text: "导数刻画变化率。".into(),
                            heading: None,
                            figure: None,
                        },
                    ],
                },
            ],
            outline: vec![
                OutlineEntry {
                    title: "第一章 极限".into(),
                    level: 1,
                    page: 2,
                },
                OutlineEntry {
                    title: "第九章 不存在".into(),
                    level: 1,
                    page: 40,
                },
            ],
            estimated_pages: false,
        }
    }

    #[test]
    fn sanitized_rejects_bad_page_order_and_drops_stray_outline() {
        let draft = sample_draft().sanitized().unwrap();
        assert_eq!(draft.outline.len(), 1, "落在书外的目录条目丢掉");
        let mut broken = sample_draft();
        broken.pages[2].number = 2;
        assert!(broken.sanitized().is_err());
        let mut scanned = sample_draft();
        for page in &mut scanned.pages {
            page.blocks.clear();
        }
        let error = scanned.sanitized().unwrap_err().to_string();
        assert!(error.contains("扫描件"), "{error}");
    }

    #[test]
    fn sections_are_checked_and_empty_ones_skipped() {
        let draft = sample_draft().sanitized().unwrap();
        let plans = validate_sections(
            &draft,
            &[
                SectionPlan {
                    title: "封面".into(),
                    first_page: 1,
                    last_page: 1,
                },
                SectionPlan {
                    title: "  第一章 极限 ".into(),
                    first_page: 2,
                    last_page: 3,
                },
                SectionPlan {
                    title: "".into(),
                    first_page: 4,
                    last_page: 4,
                },
            ],
        )
        .unwrap();
        assert_eq!(
            plans,
            vec![
                SectionPlan {
                    title: "第一章 极限".into(),
                    first_page: 2,
                    last_page: 3
                },
                SectionPlan {
                    title: "p.4–p.4".into(),
                    first_page: 4,
                    last_page: 4
                },
            ]
        );
        assert!(validate_sections(
            &draft,
            &[SectionPlan {
                title: "x".into(),
                first_page: 3,
                last_page: 9
            }]
        )
        .is_err());
    }

    #[test]
    fn segments_carry_page_time_and_markdown_headings() {
        let draft = sample_draft().sanitized().unwrap();
        let rows = section_segments(&draft, 2, 3);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].text, "# 第一章 极限");
        assert_eq!(rows[0].start_ms, page_start_ms(2));
        assert_eq!(rows[1].start_ms, page_start_ms(2) + PAGE_MS / 2);
        assert_eq!(rows[1].end_ms, page_start_ms(3));
        assert_eq!(page_of_ms(rows[2].start_ms), Some(3));
        assert!(rows.windows(2).all(|w| w[0].start_ms < w[1].start_ms));
    }

    fn reference(first_page: u32, last_page: u32) -> DocumentRef {
        DocumentRef {
            kind: DocumentKind::Pdf,
            first_page,
            last_page,
            file_name: "a.pdf".into(),
        }
    }

    #[test]
    fn quiz_page_refs_become_page_times_and_bad_refs_are_dropped() {
        let content = r#"[
            {"type":"judge","stem":"a","answer":true,"ref_page":12},
            {"type":"judge","stem":"b","answer":true,"ref_page":"13"},
            {"type":"judge","stem":"c","answer":true,"ref_page":99},
            {"type":"judge","stem":"d","answer":true,"ref_ms":65000},
            {"type":"judge","stem":"e","answer":true}
        ]"#;
        let converted: serde_json::Value =
            serde_json::from_str(&quiz_refs_to_ms(content, &reference(10, 20))).unwrap();
        let refs: Vec<Option<i64>> = converted
            .as_array()
            .unwrap()
            .iter()
            .map(|item| {
                assert!(item.get("ref_page").is_none());
                item.get("ref_ms").and_then(serde_json::Value::as_i64)
            })
            .collect();
        assert_eq!(
            refs,
            vec![
                Some(page_start_ms(12)),
                Some(page_start_ms(13)),
                None,
                None,
                None
            ]
        );
        assert_eq!(quiz_refs_to_ms("不是 JSON", &reference(1, 2)), "不是 JSON");
    }

    #[test]
    fn page_refs_survive_a_wrapper_object_and_surrounding_prose() {
        for content in [
            r#"{"questions":[{"type":"judge","stem":"a","answer":true,"ref_page":12}]}"#,
            "出处区间 [0,1]，题目如下：\n\
             [{\"type\":\"judge\",\"stem\":\"a\",\"answer\":true,\"ref_page\":12}]\n希望有帮助",
            r#"{"type":"judge","stem":"a","answer":true,"ref_page":12}"#,
        ] {
            let converted = quiz_refs_to_ms(content, &reference(10, 20));
            let questions = crate::pipeline::ai::validate_quiz(&converted).unwrap();
            assert_eq!(questions.len(), 1, "{content}");
            assert_eq!(questions[0].ref_ms, Some(page_start_ms(12)), "{content}");
        }
    }

    #[test]
    fn page_chapters_start_at_the_lecture_and_chain_to_the_end() {
        let content = r#"[
            {"title":"二","summary":"s2","start_page":15},
            {"title":"一","summary":"s1","start_page":11},
            {"title":"重复页","summary":"","start_page":15},
            {"title":"越界","summary":"","start_page":90},
            {"title":"也越界","summary":"","start_page":91}
        ]"#;
        let end = page_start_ms(21);
        let chapters = parse_page_chapters(content, &reference(10, 20), end).unwrap();
        let summary: Vec<(&str, i64, i64)> = chapters
            .iter()
            .map(|c| (c.title.as_str(), c.start_ms, c.end_ms))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("一", page_start_ms(10), page_start_ms(15)),
                ("二", page_start_ms(15), page_start_ms(20)),
                ("越界", page_start_ms(20), end),
            ]
        );
    }

    #[test]
    fn heading_parsing() {
        assert_eq!(heading_of("## 第二节 导数"), Some((2, "第二节 导数")));
        assert_eq!(heading_of("#没有空格"), None);
        assert_eq!(heading_of("####### 太深"), None);
        assert_eq!(heading_of("正文 # 不是"), None);
        assert_eq!(strip_heading("# 标题"), "标题");
        assert_eq!(strip_heading("正文"), "正文");
    }

    #[test]
    fn chapters_come_from_the_coarsest_repeated_heading_level() {
        let seg = |page: u32, offset: i64, text: &str| {
            (
                page_start_ms(page) + offset,
                page_start_ms(page) + offset + 1,
                text.to_string(),
            )
        };
        let segments = vec![
            seg(5, 0, "# 第三章 积分"),
            seg(5, 10, "本章讲定积分与不定积分。"),
            seg(5, 20, "## 第一节 不定积分"),
            seg(6, 0, "原函数的概念很重要。后面还会用到"),
            seg(7, 0, "## 第二节 定积分"),
            seg(7, 10, "### 一、定义"),
            seg(7, 20, "黎曼和的极限。"),
        ];
        let end = page_start_ms(8);
        let chapters = heading_chapters(&segments, end);
        let summary: Vec<(&str, &str, i64, i64)> = chapters
            .iter()
            .map(|c| (c.title.as_str(), c.summary.as_str(), c.start_ms, c.end_ms))
            .collect();
        assert_eq!(
            summary,
            vec![
                (
                    "第一节 不定积分",
                    "原函数的概念很重要。",
                    page_start_ms(5),
                    page_start_ms(7)
                ),
                ("第二节 定积分", "黎曼和的极限。", page_start_ms(7), end),
            ],
            "只有一个一级标题（这一讲本身）时按二级分；第一章从这一讲开头算"
        );
        assert!(heading_chapters(&segments[..2], end).is_empty());
    }
}
