//! 教材里的公式和插图：让看得懂图的模型读一遍。
//!
//! 导入时把图存进这一讲 data_dir 下的 `doc_images/`：
//! - PDF：排了公式、插图的页整页画成 JPEG（前端用 pdf.js 画，`page-0012.jpg`，页码是原书页码）；
//! - Word、电子书：里面的图取出来（`figure-0012-01.jpg`：第 12 页的第 1 张图）。
//!
//! 处理时（「看图」这一步，占流水线里 slides_ocr 的位置）：
//! - 整页图连同 pdf.js 取出的文字给模型，照页面把这一页重写一遍：公式写成 LaTeX，图写成「【图】说明」；
//! - Word、电子书的图连同这一页的文字给模型，写一两句说明，替掉文稿里那块「【图】替代文字」。
//!
//! 模型的回答存在图旁边（`.md`），再跑不重复花钱；文稿每次都从导入时的原文
//! （第一次看图前存在图旁边的 `original.json`）重新拼，看图这一步可以放心重跑。

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::{ChatMessage, ChatRequest, Provider};
use crate::pipeline::asr::StoredSegment;
use crate::pipeline::document::{
    heading_of, normalize_block_text, page_of_ms, page_segments, DraftBlock, FIGURE_MARK,
};
use base64::Engine;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub const IMAGE_DIR: &str = "doc_images";
/// 第一次看图前存下的原文。
const ORIGINAL_FILE: &str = "original.json";
/// 存图和送去给模型看的图，长边不超过这么多像素：公式里的上下标还看得清，一页约 200～400KB。
const MAX_SIDE: u32 = 1600;
/// 一张图最大多少字节（前端画好传来的整页图、从 Word、电子书里取出的图都一样）。
pub const MAX_IMAGE_BYTES: usize = 6 * 1024 * 1024;
/// 同时看几张：模型接口大多限并发，太多了排队还容易超时。
const CONCURRENCY: usize = 3;
/// 一讲最多看这么多张图（按页先后），多出来的照旧用取出的文字：一本书一讲几百页满是公式时别一次花太多。
pub const MAX_IMAGES_PER_LECTURE: usize = 200;

/// 一张图是哪一页的整页图，还是哪一页的第几张插图。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ImageKey {
    Page(u32),
    Figure(u32, u32),
}

impl ImageKey {
    pub fn page(self) -> u32 {
        match self {
            ImageKey::Page(page) | ImageKey::Figure(page, _) => page,
        }
    }

    fn file_stem(self) -> String {
        match self {
            ImageKey::Page(page) => format!("page-{page:04}"),
            ImageKey::Figure(page, ordinal) => format!("figure-{page:04}-{ordinal:02}"),
        }
    }

    fn parse(stem: &str) -> Option<ImageKey> {
        if let Some(page) = stem.strip_prefix("page-") {
            return page.parse().ok().filter(|p| *p > 0).map(ImageKey::Page);
        }
        let rest = stem.strip_prefix("figure-")?;
        let (page, ordinal) = rest.split_once('-')?;
        let page: u32 = page.parse().ok().filter(|p| *p > 0)?;
        let ordinal: u32 = ordinal.parse().ok().filter(|o| *o > 0)?;
        Some(ImageKey::Figure(page, ordinal))
    }

    pub fn image_path(self, data_dir: &Path) -> PathBuf {
        image_dir(data_dir).join(format!("{}.jpg", self.file_stem()))
    }

    fn result_path(self, data_dir: &Path) -> PathBuf {
        image_dir(data_dir).join(format!("{}.md", self.file_stem()))
    }
}

pub fn image_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(IMAGE_DIR)
}

/// 这一讲存了哪些图，按页先后。
pub fn list_images(data_dir: &Path) -> Vec<ImageKey> {
    let Ok(entries) = std::fs::read_dir(image_dir(data_dir)) else {
        return Vec::new();
    };
    let mut keys: Vec<ImageKey> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let name = name.to_str()?;
            ImageKey::parse(name.strip_suffix(".jpg")?)
        })
        .collect();
    keys.sort_by_key(|key| (key.page(), *key));
    keys
}

// ---------------------------------------------------------------------------
// 存图

/// 存一张整页图（前端画好的 JPEG）。
pub fn write_page_image(data_dir: &Path, page: u32, jpeg: &[u8]) -> AppResult<()> {
    if jpeg.len() > MAX_IMAGE_BYTES || !jpeg.starts_with(&[0xFF, 0xD8]) {
        return Err(AppError::Other("页面图不是 JPEG，或者太大".into()));
    }
    let key = ImageKey::Page(page);
    std::fs::create_dir_all(image_dir(data_dir))?;
    std::fs::write(key.image_path(data_dir), jpeg)?;
    // 图换了，上次看图的结果作废。
    let _ = std::fs::remove_file(key.result_path(data_dir));
    Ok(())
}

/// Word、电子书里的一张图：存成第几页第几张。
#[derive(Debug, Clone, PartialEq)]
pub struct FigureSource {
    pub page: u32,
    pub ordinal: u32,
    /// 压缩包里的路径（`word/media/image3.png`）。
    pub media: String,
}

/// 一讲里的图按页编号：每页里以「【图】」开头的块依次是第 1、2… 张（看图之后按同一个次序换回去）。
pub fn figure_sources(blocks_by_page: &[(u32, &[DraftBlock])]) -> Vec<FigureSource> {
    let mut out = Vec::new();
    for (page, blocks) in blocks_by_page {
        let mut ordinal = 0u32;
        for block in blocks.iter() {
            if !block.text.starts_with(FIGURE_MARK) {
                continue;
            }
            ordinal += 1;
            if let Some(media) = &block.figure {
                out.push(FigureSource {
                    page: *page,
                    ordinal,
                    media: media.clone(),
                });
            }
        }
    }
    out
}

/// 把 Word、电子书里的图取出来存好；认不出的格式（EMF / WMF / TIFF……）、太大的图跳过。返回存下几张。
pub fn extract_figures(zip_bytes: &[u8], data_dir: &Path, figures: &[FigureSource]) -> usize {
    use std::io::Read;
    if figures.is_empty() {
        return 0;
    }
    let Ok(mut archive) = zip::ZipArchive::new(std::io::Cursor::new(zip_bytes)) else {
        return 0;
    };
    if std::fs::create_dir_all(image_dir(data_dir)).is_err() {
        return 0;
    }
    let mut saved = 0;
    for figure in figures.iter().take(MAX_IMAGES_PER_LECTURE) {
        let Ok(file) = archive.by_name(&figure.media) else {
            continue;
        };
        if file.size() > (4 * MAX_IMAGE_BYTES) as u64 {
            continue;
        }
        let mut bytes = Vec::with_capacity(file.size() as usize);
        if file
            .take((4 * MAX_IMAGE_BYTES) as u64)
            .read_to_end(&mut bytes)
            .is_err()
        {
            continue;
        }
        let Some(jpeg) = to_jpeg(&bytes) else {
            continue;
        };
        let key = ImageKey::Figure(figure.page, figure.ordinal);
        if std::fs::write(key.image_path(data_dir), &jpeg).is_ok() {
            saved += 1;
        }
    }
    saved
}

/// 认得出的图（PNG / JPEG / GIF / WebP）压成长边不超过 MAX_SIDE 的 JPEG；透明处垫白底。
pub(crate) fn to_jpeg(bytes: &[u8]) -> Option<Vec<u8>> {
    let image = image::load_from_memory(bytes).ok()?;
    let image = if image.width().max(image.height()) > MAX_SIDE {
        image.resize(MAX_SIDE, MAX_SIDE, image::imageops::FilterType::Triangle)
    } else {
        image
    };
    let rgba = image.to_rgba8();
    let mut rgb = image::RgbImage::new(rgba.width(), rgba.height());
    for (x, y, pixel) in rgba.enumerate_pixels() {
        let [r, g, b, a] = pixel.0;
        let alpha = a as u32;
        let blend = |c: u8| ((c as u32 * alpha + 255 * (255 - alpha)) / 255) as u8;
        rgb.put_pixel(x, y, image::Rgb([blend(r), blend(g), blend(b)]));
    }
    let mut out = Vec::new();
    let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85);
    rgb.write_with_encoder(encoder).ok()?;
    (out.len() <= MAX_IMAGE_BYTES).then_some(out)
}

// ---------------------------------------------------------------------------
// 看图

#[derive(Debug, Default, Clone, PartialEq)]
pub struct Outcome {
    /// 这一讲一共有几张图（整页图 + 插图）。
    pub total: usize,
    /// 看过的（含以前看过、这次直接用结果的）。
    pub read: usize,
    pub pages: usize,
    pub figures: usize,
    /// 这次请求失败或回答不能用的。
    pub failed: usize,
    /// 第一张就失败了（多半是模型看不了图、Key 不对）：没再往下试，这是原因。
    pub stopped: Option<String>,
}

/// 看这一讲的图，把结果拼回文稿。`on_progress(看完几张, 一共几张)`。
pub async fn read_lecture_images(
    db: &Db,
    video_id: &str,
    data_dir: &Path,
    title: &str,
    provider: &Provider,
    model: &str,
    mut on_progress: impl FnMut(usize, usize),
) -> AppResult<Outcome> {
    use futures_util::StreamExt;
    let keys: Vec<ImageKey> = list_images(data_dir)
        .into_iter()
        .take(MAX_IMAGES_PER_LECTURE)
        .collect();
    let mut outcome = Outcome {
        total: keys.len(),
        ..Outcome::default()
    };
    if keys.is_empty() {
        return Ok(outcome);
    }
    let original = original_segments(db, video_id, data_dir).await?;
    let pending: Vec<ImageKey> = keys
        .iter()
        .copied()
        .filter(|key| !key.result_path(data_dir).is_file())
        .collect();
    let mut done = keys.len() - pending.len();
    on_progress(done, keys.len());

    let ask = |key: ImageKey| {
        let original = &original;
        async move {
            let result = read_one(key, data_dir, title, original, provider, model).await;
            (key, result)
        }
    };
    let mut queue = pending.into_iter();
    // 先看一张：模型看不了图、Key 不对时，别把同一个错误打到后面几十张上。
    if let Some(first) = queue.next() {
        let (_, result) = ask(first).await;
        done += 1;
        on_progress(done, keys.len());
        if let Err(error) = result {
            outcome.failed += 1;
            outcome.stopped = Some(error.to_string());
        }
    }
    if outcome.stopped.is_none() {
        let mut stream = futures_util::stream::iter(queue.map(ask)).buffer_unordered(CONCURRENCY);
        while let Some((key, result)) = stream.next().await {
            done += 1;
            on_progress(done, keys.len());
            if let Err(error) = result {
                tracing::warn!(%error, ?key, "教材看图失败，这张保留原文字");
                outcome.failed += 1;
            }
        }
    }

    // 拼文稿：用所有看过的结果（以前看过的也算）。
    let mut pages = BTreeMap::new();
    let mut figures = BTreeMap::new();
    for key in &keys {
        let Ok(answer) = std::fs::read_to_string(key.result_path(data_dir)) else {
            continue;
        };
        match *key {
            ImageKey::Page(page) => {
                let reference = page_reference(&original, page);
                if let Some(blocks) = page_blocks_from_markdown(&answer, &reference) {
                    pages.insert(page, blocks);
                }
            }
            ImageKey::Figure(page, ordinal) => {
                if let Some(note) = clean_figure_note(&answer) {
                    figures.insert((page, ordinal), note);
                }
            }
        }
    }
    outcome.pages = pages.len();
    outcome.figures = figures.len();
    outcome.read = outcome.pages + outcome.figures;
    let rebuilt = rebuild_segments(&original, &pages, &figures);
    if !rebuilt.is_empty() && !same_text(&rebuilt, &current_segments(db, video_id).await?) {
        crate::pipeline::asr::store_segments(db, video_id, &rebuilt).await?;
    }
    Ok(outcome)
}

/// 看一张图，能用的回答存到图旁边。
async fn read_one(
    key: ImageKey,
    data_dir: &Path,
    title: &str,
    original: &[StoredSegment],
    provider: &Provider,
    model: &str,
) -> AppResult<()> {
    let image = tokio::fs::read(key.image_path(data_dir)).await?;
    let data_url = format!(
        "data:image/jpeg;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&image)
    );
    let (system, prompt) = match key {
        ImageKey::Page(page) => (
            PAGE_SYSTEM,
            page_prompt(title, page, &page_text(original, page)),
        ),
        ImageKey::Figure(page, ordinal) => (
            FIGURE_SYSTEM,
            figure_prompt(title, page, &figure_context(original, page, ordinal)),
        ),
    };
    let mut request = ChatRequest::text(
        model,
        Some(system.to_string()),
        vec![ChatMessage::user_with_images(prompt, vec![data_url])],
    );
    request.label = "document_images";
    let answer = provider.complete(&request).await?.content;
    let usable = match key {
        ImageKey::Page(page) => {
            page_blocks_from_markdown(&answer, &page_reference(original, page)).is_some()
        }
        ImageKey::Figure(..) => clean_figure_note(&answer).is_some(),
    };
    if !usable {
        return Err(AppError::Other("模型的回答不能用".into()));
    }
    tokio::fs::write(key.result_path(data_dir), answer.trim()).await?;
    Ok(())
}

const PAGE_SYSTEM: &str = "你把教材的一页图片整理成文字。只输出整理好的 Markdown 正文。";
const FIGURE_SYSTEM: &str = "你给教材里的插图写简短的文字说明。只输出说明本身。";

fn page_prompt(title: &str, page: u32, reference: &str) -> String {
    let reference = if reference.trim().is_empty() {
        "从 PDF 里没有取出文字（可能是扫描页或整页插图）。".to_string()
    } else {
        format!(
            "从 PDF 里直接取出的这一页文字附在下面，公式和图里的字在里面常常缺失或乱序，只作对照：\n<<<\n{reference}\n>>>"
        )
    };
    format!(
        "这是《{title}》第 {page} 页的图片。\n\n{reference}\n\n\
         照图片把整页按从上到下的顺序重写：\n\
         1. 只写这一页上有的内容，不补充、不总结、不解释，原文的字句不改。\n\
         2. 标题写成一行「## 标题」，和对照文字里 ## 开头的标题一字不差。\n\
         3. 公式一律写成 LaTeX：行内用 $…$，单独成行的用 $$…$$。\n\
         4. 插图、示意图、函数图像、照片各写成单独一行：「{FIGURE_MARK}」后面用一两句话说清画的是什么、关键的数据和标注；图题照常写成正文。\n\
         5. 表格写成 Markdown 表格。\n\
         6. 不写页眉、页脚和页码。\n\
         7. 不加代码围栏，不加任何说明。"
    )
}

fn figure_prompt(title: &str, page: u32, context: &str) -> String {
    format!(
        "这是《{title}》第 {page} 页的一张插图。这一页的文字（「{FIGURE_MARK}」那一行就是这张图的位置）：\n<<<\n{context}\n>>>\n\n\
         用一两句话（不超过 100 字）说清这张图：画的是什么、关键的数据和标注、想说明什么。\
         图里有公式写成 LaTeX（$…$）。只输出说明本身，用陈述句，不加「这张图」之类的开头。"
    )
}

// ---------------------------------------------------------------------------
// 文稿

/// 导入时的原文：第一次看图前把文稿存一份在图旁边（`original.json`），之后总从它拼。
/// 图只存在这台设备上，原文跟着图放，换设备、删图都不留尾巴。
async fn original_segments(
    db: &Db,
    video_id: &str,
    data_dir: &Path,
) -> AppResult<Vec<StoredSegment>> {
    #[derive(serde::Serialize, serde::Deserialize)]
    struct Saved {
        start_ms: i64,
        end_ms: i64,
        text: String,
    }
    let path = image_dir(data_dir).join(ORIGINAL_FILE);
    if let Ok(json) = tokio::fs::read_to_string(&path).await {
        if let Ok(rows) = serde_json::from_str::<Vec<Saved>>(&json) {
            if !rows.is_empty() {
                return Ok(rows
                    .into_iter()
                    .map(|row| StoredSegment {
                        start_ms: row.start_ms,
                        end_ms: row.end_ms,
                        text: row.text,
                        words_json: "[]".into(),
                    })
                    .collect());
            }
        }
    }
    let current = current_segments(db, video_id).await?;
    if current.is_empty() {
        return Err(AppError::Other("这一讲教材的文字不见了，请重新导入".into()));
    }
    let saved: Vec<Saved> = current
        .iter()
        .map(|segment| Saved {
            start_ms: segment.start_ms,
            end_ms: segment.end_ms,
            text: segment.text.clone(),
        })
        .collect();
    tokio::fs::write(&path, serde_json::to_vec(&saved)?).await?;
    Ok(current)
}

async fn current_segments(db: &Db, video_id: &str) -> AppResult<Vec<StoredSegment>> {
    let rows: Vec<(i64, i64, String, Option<String>)> = sqlx::query_as(
        "SELECT start_ms,end_ms,text,words_json FROM transcripts WHERE video_id=? ORDER BY segment_idx",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(start_ms, end_ms, text, words_json)| StoredSegment {
            start_ms,
            end_ms,
            text,
            words_json: words_json.unwrap_or_else(|| "[]".into()),
        })
        .collect())
}

fn same_text(a: &[StoredSegment], b: &[StoredSegment]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(x, y)| {
            x.start_ms == y.start_ms && x.end_ms == y.end_ms && x.text.trim() == y.text.trim()
        })
}

fn segments_on_page(original: &[StoredSegment], page: u32) -> impl Iterator<Item = &StoredSegment> {
    original
        .iter()
        .filter(move |segment| page_of_ms(segment.start_ms) == Some(page))
}

/// 这一页原来的文字，一块一行（标题带 ##）。
fn page_text(original: &[StoredSegment], page: u32) -> String {
    segments_on_page(original, page)
        .map(|segment| segment.text.trim())
        .collect::<Vec<_>>()
        .join("\n")
}

/// 单张插图的上下文：这一页的文字，这张图那一行只留记号（替代文字也留着，有时就是图题）。
fn figure_context(original: &[StoredSegment], page: u32, ordinal: u32) -> String {
    let mut seen = 0u32;
    let lines: Vec<String> = segments_on_page(original, page)
        .map(|segment| {
            let text = segment.text.trim();
            if text.starts_with(FIGURE_MARK) {
                seen += 1;
                if seen != ordinal {
                    return format!("（另一张图）{}", &text[FIGURE_MARK.len()..]);
                }
            }
            text.to_string()
        })
        .collect();
    let text = lines.join("\n");
    // 一页文字一般一两千字；太长（表格页）截一截，模型只需要知道图在讲什么。
    text.chars().take(3000).collect()
}

/// 这一页原来的标题（级别、原文），给模型的回答对齐用。
fn page_reference(original: &[StoredSegment], page: u32) -> PageReference {
    let mut reference = PageReference::default();
    for segment in segments_on_page(original, page) {
        match heading_of(segment.text.trim()) {
            Some((level, title)) => reference.headings.push((level, title.to_string())),
            None => reference.body_chars += segment.text.trim().chars().count(),
        }
    }
    reference
}

#[derive(Debug, Default, Clone, PartialEq)]
pub struct PageReference {
    pub headings: Vec<(u8, String)>,
    pub body_chars: usize,
}

/// 原文 + 看图的结果 → 新文稿。看过的页整页换成模型重写的块；单张的插图把那一块换成「【图】说明」。
pub fn rebuild_segments(
    original: &[StoredSegment],
    pages: &BTreeMap<u32, Vec<DraftBlock>>,
    figures: &BTreeMap<(u32, u32), String>,
) -> Vec<StoredSegment> {
    let mut by_page: BTreeMap<u32, Vec<&StoredSegment>> = BTreeMap::new();
    for segment in original {
        if let Some(page) = page_of_ms(segment.start_ms) {
            by_page.entry(page).or_default().push(segment);
        }
    }
    for page in pages.keys() {
        by_page.entry(*page).or_default();
    }
    let mut out = Vec::with_capacity(original.len());
    for (page, segments) in by_page {
        if let Some(blocks) = pages.get(&page) {
            out.extend(
                page_segments(page, blocks)
                    .into_iter()
                    .map(|row| StoredSegment {
                        start_ms: row.start_ms,
                        end_ms: row.end_ms,
                        text: row.text,
                        words_json: "[]".into(),
                    }),
            );
            continue;
        }
        let mut ordinal = 0u32;
        for segment in segments {
            let mut segment = segment.clone();
            if segment.text.trim_start().starts_with(FIGURE_MARK) {
                ordinal += 1;
                if let Some(note) = figures.get(&(page, ordinal)) {
                    segment.text = format!("{FIGURE_MARK}{note}");
                }
            }
            out.push(segment);
        }
    }
    out
}

/// 模型重写的一页 → 文字块。不能用（空的、比原文少太多、长得离谱）就返回 None，这一页保留原文。
///
/// 标题只认原文里有的（文字对得上就用原文的写法和级别），模型自己加的 `#` 当正文；
/// 原文有、模型漏掉的标题补在这一页开头，免得按标题分的章节对不上。
pub fn page_blocks_from_markdown(
    answer: &str,
    reference: &PageReference,
) -> Option<Vec<DraftBlock>> {
    let answer = strip_fence(answer);
    let mut blocks: Vec<DraftBlock> = Vec::new();
    let mut paragraph: Vec<&str> = Vec::new();
    let mut display: Option<Vec<&str>> = None;
    let flush = |paragraph: &mut Vec<&str>, blocks: &mut Vec<DraftBlock>| {
        if !paragraph.is_empty() {
            let text = normalize_block_text(&paragraph.join("\n"));
            paragraph.clear();
            if !text.is_empty() {
                blocks.push(body(text));
            }
        }
    };
    for line in answer.lines() {
        let trimmed = line.trim();
        // 跨行的 $$…$$：收到结尾再成一块。
        if let Some(lines) = display.as_mut() {
            lines.push(trimmed);
            if trimmed.ends_with("$$") {
                let text = normalize_block_text(&lines.join(" "));
                display = None;
                blocks.push(body(text));
            }
            continue;
        }
        if trimmed.is_empty() {
            flush(&mut paragraph, &mut blocks);
            continue;
        }
        if trimmed.starts_with("$$") && !(trimmed.len() > 2 && trimmed[2..].contains("$$")) {
            flush(&mut paragraph, &mut blocks);
            display = Some(vec![trimmed]);
            continue;
        }
        let is_heading = trimmed.starts_with('#');
        let is_table = trimmed.starts_with('|');
        let starts_block = is_heading
            || is_table
            || trimmed.starts_with(FIGURE_MARK)
            || trimmed.starts_with("$$")
            || is_list_item(trimmed);
        if !starts_block {
            paragraph.push(trimmed);
            continue;
        }
        flush(&mut paragraph, &mut blocks);
        if is_heading {
            let title = normalize_block_text(trimmed.trim_start_matches('#'));
            if title.is_empty() {
                continue;
            }
            let matched = reference
                .headings
                .iter()
                .find(|(_, original)| same_words(original, &title));
            blocks.push(match matched {
                Some((level, original)) => DraftBlock {
                    text: original.clone(),
                    heading: Some(*level),
                    figure: None,
                },
                None => body(title),
            });
        } else if is_table {
            if let Some(row) = table_row(trimmed) {
                blocks.push(body(row));
            }
        } else {
            blocks.push(body(normalize_block_text(trimmed)));
        }
    }
    if let Some(lines) = display {
        blocks.push(body(normalize_block_text(&lines.join(" "))));
    }
    flush(&mut paragraph, &mut blocks);

    let body_chars: usize = blocks
        .iter()
        .filter(|block| block.heading.is_none())
        .map(|block| block.text.chars().count())
        .sum();
    if body_chars == 0 {
        return None;
    }
    // 原文有不少字、回答却只剩零头：多半没照着页面写（拒答、只写了摘要），不用。
    if reference.body_chars >= 80 && body_chars * 10 < reference.body_chars * 3 {
        return None;
    }
    // 长得离谱（编了一堆、或者重复刷屏）也不用。
    if body_chars > reference.body_chars * 4 + 3000 {
        return None;
    }
    let missing: Vec<DraftBlock> = reference
        .headings
        .iter()
        .filter(|(_, original)| {
            !blocks
                .iter()
                .any(|block| block.heading.is_some() && block.text == *original)
        })
        .map(|(level, original)| DraftBlock {
            text: original.clone(),
            heading: Some(*level),
            figure: None,
        })
        .collect();
    if !missing.is_empty() {
        blocks.splice(0..0, missing);
    }
    Some(blocks)
}

/// 单张插图的说明：去掉围栏、记号和换行；空的、问句不要；太长截到句末。
pub fn clean_figure_note(answer: &str) -> Option<String> {
    let text = normalize_block_text(strip_fence(answer));
    let text = text
        .trim_start_matches(FIGURE_MARK)
        .trim_start_matches("图：")
        .trim_start_matches("说明：")
        .trim();
    if text.is_empty() || text.contains('？') || text.contains('?') {
        return None;
    }
    const MAX_CHARS: usize = 200;
    if text.chars().count() <= MAX_CHARS {
        return Some(text.to_string());
    }
    let cut: String = text.chars().take(MAX_CHARS).collect();
    let end = cut
        .char_indices()
        .filter(|(_, c)| matches!(c, '。' | '；' | '.'))
        .map(|(index, c)| index + c.len_utf8())
        .last()
        .unwrap_or(cut.len());
    Some(cut[..end].to_string())
}

fn body(text: String) -> DraftBlock {
    DraftBlock {
        text,
        heading: None,
        figure: None,
    }
}

fn strip_fence(answer: &str) -> &str {
    let trimmed = answer.trim();
    let Some(rest) = trimmed.strip_prefix("```") else {
        return trimmed;
    };
    let rest = rest.split_once('\n').map(|(_, body)| body).unwrap_or("");
    rest.trim_end().strip_suffix("```").unwrap_or(rest).trim()
}

fn is_list_item(line: &str) -> bool {
    if line.starts_with("- ") || line.starts_with("* ") || line.starts_with("• ") {
        return true;
    }
    let digits = line.chars().take_while(|c| c.is_ascii_digit()).count();
    digits > 0 && digits <= 3 && line[digits..].starts_with(". ")
}

/// Markdown 表格的一行 → 「a | b | c」（和 Word 表格的写法一样）；分隔行（|---|---|）不要。
fn table_row(line: &str) -> Option<String> {
    let inner = line.trim().trim_start_matches('|').trim_end_matches('|');
    let cells: Vec<String> = inner
        .split('|')
        .map(|cell| normalize_block_text(cell))
        .collect();
    if cells
        .iter()
        .all(|cell| cell.chars().all(|c| matches!(c, '-' | ':' | ' ')))
    {
        return None;
    }
    let cells: Vec<String> = cells.into_iter().filter(|cell| !cell.is_empty()).collect();
    (!cells.is_empty()).then(|| cells.join(" | "))
}

/// 两个标题是不是同一个：只比字母、数字和汉字。
fn same_words(a: &str, b: &str) -> bool {
    let key = |s: &str| -> String { s.chars().filter(|c| c.is_alphanumeric()).collect() };
    let (a, b) = (key(a), key(b));
    !a.is_empty() && a == b
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline::document::page_start_ms;

    fn segment(page: u32, offset: i64, text: &str) -> StoredSegment {
        StoredSegment {
            start_ms: page_start_ms(page) + offset,
            end_ms: page_start_ms(page) + offset + 10_000,
            text: text.into(),
            words_json: String::new(),
        }
    }

    #[test]
    fn image_names_round_trip() {
        for key in [ImageKey::Page(12), ImageKey::Figure(3, 2)] {
            assert_eq!(ImageKey::parse(&key.file_stem()), Some(key));
        }
        assert_eq!(ImageKey::parse("page-0000"), None);
        assert_eq!(ImageKey::parse("cover"), None);
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(image_dir(dir.path())).unwrap();
        for name in [
            "page-0012.jpg",
            "figure-0003-02.jpg",
            "page-0002.jpg",
            "page-0002.md",
            "x.jpg",
        ] {
            std::fs::write(image_dir(dir.path()).join(name), b"").unwrap();
        }
        assert_eq!(
            list_images(dir.path()),
            vec![
                ImageKey::Page(2),
                ImageKey::Figure(3, 2),
                ImageKey::Page(12)
            ]
        );
    }

    #[test]
    fn rewritten_page_keeps_original_headings_and_parses_math_tables_and_figures() {
        let reference = PageReference {
            headings: vec![(2, "第二节 导数的定义".into()), (3, "一、切线问题".into())],
            body_chars: 120,
        };
        let answer = "```markdown\n## 第二节　导数的定义\n\n设函数 $y=f(x)$ 在点 $x_0$ 的某个邻域内有定义，\n若极限存在，则称\n$$\nf'(x_0)=\\lim_{\\Delta x\\to 0}\\frac{\\Delta y}{\\Delta x}\n$$\n### 例 1\n【图】曲线 $y=x^2$ 在点 (1,1) 处的切线，斜率为 2。\n\n| 函数 | 导数 |\n|---|---|\n| $x^n$ | $nx^{n-1}$ |\n1. 求导数。\n2. 求切线方程，这一步需要用到点斜式并写出完整的直线方程。\n```";
        let blocks = page_blocks_from_markdown(answer, &reference).unwrap();
        let texts: Vec<(&str, Option<u8>)> = blocks
            .iter()
            .map(|b| (b.text.as_str(), b.heading))
            .collect();
        assert_eq!(
            texts,
            vec![
                ("一、切线问题", Some(3)),
                ("第二节 导数的定义", Some(2)),
                (
                    "设函数 $y=f(x)$ 在点 $x_0$ 的某个邻域内有定义，若极限存在，则称",
                    None
                ),
                (
                    "$$ f'(x_0)=\\lim_{\\Delta x\\to 0}\\frac{\\Delta y}{\\Delta x} $$",
                    None
                ),
                ("例 1", None),
                ("【图】曲线 $y=x^2$ 在点 (1,1) 处的切线，斜率为 2。", None),
                ("函数 | 导数", None),
                ("$x^n$ | $nx^{n-1}$", None),
                ("1. 求导数。", None),
                (
                    "2. 求切线方程，这一步需要用到点斜式并写出完整的直线方程。",
                    None
                ),
            ]
        );
    }

    #[test]
    fn unusable_page_answers_are_refused() {
        let long = PageReference {
            headings: vec![],
            body_chars: 600,
        };
        assert_eq!(page_blocks_from_markdown("", &long), None);
        assert_eq!(page_blocks_from_markdown("## 只有标题", &long), None);
        assert_eq!(page_blocks_from_markdown("这一页讲导数。", &long), None);
        // 扫描页没有原文：有字就收。
        let scanned = PageReference::default();
        assert!(page_blocks_from_markdown("【图】一张电路图。", &scanned).is_some());
        assert_eq!(
            page_blocks_from_markdown(&"重复".repeat(4000), &scanned),
            None
        );
    }

    #[test]
    fn figure_notes_are_cleaned() {
        assert_eq!(
            clean_figure_note("【图】一条开口向上的抛物线\n顶点在原点。"),
            Some("一条开口向上的抛物线顶点在原点。".into())
        );
        assert_eq!(clean_figure_note("这是什么图？"), None);
        assert_eq!(clean_figure_note("  "), None);
        let long = format!("{}。{}", "甲".repeat(150), "乙".repeat(100));
        assert_eq!(
            clean_figure_note(&long),
            Some(format!("{}。", "甲".repeat(150)))
        );
    }

    #[test]
    fn rebuild_replaces_read_pages_and_figures_only() {
        let original = vec![
            segment(1, 0, "## 第一章 函数"),
            segment(1, 20_000, "函数的定义。"),
            segment(2, 0, "设 f(x)=x2+1，则"),
            segment(3, 0, "如图所示。"),
            segment(3, 20_000, "【图】函数图像"),
            segment(3, 40_000, "【图】"),
        ];
        let mut pages = BTreeMap::new();
        pages.insert(
            2,
            vec![
                body("设 $f(x)=x^2+1$，则".into()),
                body("【图】抛物线。".into()),
            ],
        );
        // 原文里没有字的扫描页也能补进来。
        pages.insert(4, vec![body("【图】整页电路图。".into())]);
        let mut figures = BTreeMap::new();
        figures.insert((3, 2), "电路中电流的方向。".to_string());
        let rebuilt = rebuild_segments(&original, &pages, &figures);
        let texts: Vec<(u32, &str)> = rebuilt
            .iter()
            .map(|s| (page_of_ms(s.start_ms).unwrap(), s.text.as_str()))
            .collect();
        assert_eq!(
            texts,
            vec![
                (1, "## 第一章 函数"),
                (1, "函数的定义。"),
                (2, "设 $f(x)=x^2+1$，则"),
                (2, "【图】抛物线。"),
                (3, "如图所示。"),
                (3, "【图】函数图像"),
                (3, "【图】电路中电流的方向。"),
                (4, "【图】整页电路图。"),
            ]
        );
        assert!(rebuilt.windows(2).all(|w| w[0].start_ms < w[1].start_ms));
    }

    #[test]
    fn figures_are_numbered_per_page_and_extracted_as_jpeg() {
        let blocks_page_1 = vec![
            DraftBlock {
                text: "正文".into(),
                heading: None,
                figure: None,
            },
            DraftBlock {
                text: "【图】外链".into(),
                heading: None,
                figure: None,
            },
            DraftBlock {
                text: "【图】函数图像".into(),
                heading: None,
                figure: Some("word/media/image1.png".into()),
            },
        ];
        let blocks_page_2 = vec![DraftBlock {
            text: "【图】".into(),
            heading: None,
            figure: Some("word/media/missing.png".into()),
        }];
        let sources =
            figure_sources(&[(1, blocks_page_1.as_slice()), (2, blocks_page_2.as_slice())]);
        assert_eq!(
            sources,
            vec![
                FigureSource {
                    page: 1,
                    ordinal: 2,
                    media: "word/media/image1.png".into()
                },
                FigureSource {
                    page: 2,
                    ordinal: 1,
                    media: "word/media/missing.png".into()
                },
            ]
        );
        let mut png = Vec::new();
        image::RgbaImage::from_pixel(2400, 1200, image::Rgba([10, 20, 30, 128]))
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let docx = crate::pipeline::document::tests::docx_with_files(
            "<w:p/>",
            None,
            None,
            &[("word/media/image1.png", &png)],
        );
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(extract_figures(&docx, dir.path(), &sources), 1);
        let saved = std::fs::read(ImageKey::Figure(1, 2).image_path(dir.path())).unwrap();
        let image = image::load_from_memory(&saved).unwrap();
        assert_eq!((image.width(), image.height()), (1600, 800));
    }
}
