//! 视频问答 + 文稿关键词搜索（不依赖向量/嵌入）。
//!
//! - 问答：先用关键词检索出相关片段，只把这些片段交给 LLM 作答（不再整篇喂）。
//! - 搜索：本地在字幕段里做关键词匹配，结果可点击跳转。
//!
//! 两条路都同时看字幕和课件 OCR：术语常常只写在片子上、老师一句没念，只读字幕会把
//! 「讲过」误判成「没讲过」。

use crate::commands::transcripts::{list_segments, TranscriptSegment};
use crate::db::Db;
use crate::error::AppResult;
use crate::llm::{ChatMessage, ChatRequest, Provider, StreamPiece};
// 中文问句切词元与课程问答那边共用同一套：两处对「什么算命中」的理解必须一致。
use crate::pipeline::search_terms::{asks_about_a_topic, best_coverage, query_terms, TermWeights};
use crate::pipeline::semantic;
use serde::Serialize;
use std::sync::atomic::AtomicBool;

/// 问答流式推送给前端的事件。tag="type"，字段 lowercase：status/token/done。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum AskEvent {
    /// 阶段提示，如「正在通读各段…」。
    Status { text: String },
    /// 推理模型的「思考」增量（流式展示，不计入最终答案）。
    Reasoning { delta: String },
    /// 增量文本。
    Token { delta: String },
    /// 跨视频（课程级）问答的来源引用，供前端渲染可点击跳转的出处列表。单视频问答不发。
    Citations { citations: Vec<Citation> },
    /// 最终（已清洗）完整答案。
    Done { answer: String },
    /// 出错（后台任务里失败，命令已提前返回，只能靠事件通知前端）。
    Error { message: String },
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Chunk {
    pub text: String,
    pub start_ms: i64,
    pub end_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Citation {
    pub index: usize,
    pub text: String,
    pub start_ms: i64,
    pub end_ms: i64,
    /// 跨视频（课程级/全部）搜索时带来源；单视频搜索为 None。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_title: Option<String>,
    /// 命中来自课件页时带页图路径与页号，供前端显示缩略图；字幕命中为 None。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slide_image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slide_page: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RagAnswer {
    pub answer: String,
    pub citations: Vec<Citation>,
}

// 课程级问答：喂给 LLM 的跨视频命中片段上限，控制上下文量与延迟。
const COURSE_CONTEXT_LIMIT: usize = 40;
// 两段式第一段：每个视频最多贡献多少命中片段，保证跨视频覆盖。
const PER_VIDEO_TOPK: usize = 8;

/// 按累计字符数把相邻字幕段聚成 chunk；相邻 chunk 间保留 `overlap` 段重叠。
pub fn chunk_transcript(
    segments: &[TranscriptSegment],
    target_chars: usize,
    overlap_segments: usize,
) -> Vec<Chunk> {
    if segments.is_empty() {
        return Vec::new();
    }
    let mut chunks = Vec::new();
    let mut i = 0;
    while i < segments.len() {
        let mut text = String::new();
        let start_ms = segments[i].start_ms;
        let mut end_ms = segments[i].end_ms;
        let mut j = i;
        while j < segments.len() {
            let piece = segments[j].text.trim();
            if !text.is_empty() {
                text.push(' ');
            }
            text.push_str(piece);
            end_ms = segments[j].end_ms;
            j += 1;
            if text.chars().count() >= target_chars {
                break;
            }
        }
        chunks.push(Chunk {
            text,
            start_ms,
            end_ms,
        });
        if j >= segments.len() {
            break;
        }
        i = j.saturating_sub(overlap_segments).max(i + 1);
    }
    chunks
}

// ---------- 问答（整篇上下文，超长 map-reduce） ----------

fn ask_request(
    model: &str,
    system: &str,
    context: Option<String>,
    messages: Vec<ChatMessage>,
) -> ChatRequest {
    ChatRequest {
        model: model.to_string(),
        system: Some(system.to_string()),
        cacheable_context: context,
        messages,
        temperature: 0.2,
        tools: Vec::new(),
        label: "ask",
    }
}

pub fn build_chat_messages(history: &[ChatMessage], query: &str) -> Vec<ChatMessage> {
    let mut messages = Vec::with_capacity(history.len() + 1);
    messages.extend(history.iter().cloned());
    messages.push(ChatMessage::user(query.to_string()));
    messages
}

/// 按行把长文本切成不超过 `limit` 字符的块（不切断行）。
/// 课程知识分析与长讲稿提要都用它分块。
pub(crate) fn split_by_chars(text: &str, limit: usize) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    for line in text.lines() {
        if !cur.is_empty() && cur.chars().count() + line.chars().count() > limit {
            parts.push(std::mem::take(&mut cur));
        }
        cur.push_str(line);
        cur.push('\n');
    }
    if !cur.trim().is_empty() {
        parts.push(cur);
    }
    parts
}

fn strip_timestamp_arrays(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '[' {
            if let Some(mut end) = match_timestamp_array(&chars, i) {
                // 命中：丢掉整个方括号，并去掉紧邻的一个空格（优先前导，否则后随），
                // 避免留下多余空格。end 指向 ']' 之后。
                if out.ends_with([' ', '\t']) {
                    out.pop();
                } else if end < chars.len() && matches!(chars[end], ' ' | '\t') {
                    end += 1;
                }
                i = end;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// 分隔时间戳的字符（逗号、顿号、分号、空白）。
fn is_ts_separator(c: char) -> bool {
    matches!(c, ' ' | '\t' | ',' | '，' | '、' | '；' | ';')
}

/// 若 `chars[start] == '['` 且括号内是「≥2 个时间点、以分隔符相连」，返回 `']'` 之后的下标。
fn match_timestamp_array(chars: &[char], start: usize) -> Option<usize> {
    let mut i = start + 1;
    let mut count = 0;
    loop {
        while i < chars.len() && is_ts_separator(chars[i]) {
            i += 1;
        }
        match match_timestamp(chars, i) {
            Some(next) => {
                count += 1;
                i = next;
            }
            None => break,
        }
    }
    while i < chars.len() && is_ts_separator(chars[i]) {
        i += 1;
    }
    if count >= 2 && i < chars.len() && chars[i] == ']' {
        Some(i + 1)
    } else {
        None
    }
}

/// 匹配 mm:ss / h:mm:ss / hh:mm:ss，返回结束后的下标。
fn match_timestamp(chars: &[char], start: usize) -> Option<usize> {
    let mut i = take_digits(chars, start, 1, 3)?;
    if i >= chars.len() || chars[i] != ':' {
        return None;
    }
    i = take_digits(chars, i + 1, 2, 2)?;
    // 可选的 :ss
    if i < chars.len() && chars[i] == ':' {
        if let Some(next) = take_digits(chars, i + 1, 2, 2) {
            i = next;
        }
    }
    Some(i)
}

/// 从 `start` 起吞掉 `min..=max` 位数字，返回结束下标；不足 `min` 位则失败。
fn take_digits(chars: &[char], start: usize, min: usize, max: usize) -> Option<usize> {
    let mut i = start;
    let mut n = 0;
    while i < chars.len() && n < max && chars[i].is_ascii_digit() {
        i += 1;
        n += 1;
    }
    if n >= min {
        Some(i)
    } else {
        None
    }
}

// ---------- 检索式问答（单视频） ----------

/// 命中段前后各扩这么久，凑出一个能读懂的窗口。
const WINDOW_PAD_MS: i64 = 30_000;
/// 喂给模型的窗口总量上限（字符）。
const WINDOW_BUDGET_CHARS: usize = 4_000;
/// 本轮问题召不回时，往回带几轮用户提问参与检索。
const HISTORY_TURNS_FOR_RETRIEVAL: usize = 2;

/// 一个检索窗口：一段连续时间里的讲稿，加上它的最高命中分。
struct Window {
    score: f64,
    start_ms: i64,
    end_ms: i64,
    text: String,
}

/// 按这一次检索能看到的全部材料（讲稿段 + 课件页）统计词元稀有度。
///
/// 语料要取「这次搜的范围」：单视频问答就是这个视频，课程级就是整门课。同一个词在
/// 一节课里遍地都是、在另一节课里只出现一次，它在两处本来就该有不同的分量。
/// 讲稿和课件放进同一个语料，是因为搜索会把两种命中排进同一张列表——分开统计的话，
/// 段数上千的讲稿和只有几十页的课件会得出量级不同的权重，排在一起就没法比。
pub(crate) fn weigh_terms(
    query: &str,
    segments: &[TranscriptSegment],
    pages: &[SlidePage],
) -> TermWeights {
    let mut builder = TermWeights::builder(query_terms(query));
    for seg in segments {
        builder.add_document([seg.text.as_str()]);
    }
    for page in pages {
        builder.add_document([page.ocr_text.as_str()]);
    }
    builder.finish()
}

/// 最像的一处也只含问题里这么点比例的词元时，多半是没讲到。
///
/// 在 32 讲中文讲稿上量过：课上没讲过的问题九成以上低于它；讲过的只有几个百分点会误报。
/// 所以只用来提醒模型，不删结果、不拒答。
pub const WEAK_HIT_COVERAGE: f64 = 0.2;

/// 找出处时，命中的那一处至少要含有这么大比例的词元，低于它就当没找到。
///
/// 在 32 讲中文讲稿、900 个问答上量过：取 0.35 时 95% 的题能找到，其中 97% 落在正确位置
/// 前后 30 秒内；拿不相干的题去找，只有 1.1% 会误配上一个时间。
pub(crate) const LOCATE_MIN_COVERAGE: f64 = 0.35;
/// 课件页的得分要比讲稿里最像的一处高出这么多倍，才改用课件页的时间。
const LOCATE_SLIDE_ADVANTAGE: f64 = 1.5;

/// 给每段文字（一道题的题干 + 答案 + 解析）在这个视频里找出处，返回毫秒。
/// 没有一处足够像就是 None：宁可没有出处，也不给一个跳过去对不上的。
pub async fn locate_texts(
    db: &Db,
    video_id: &str,
    texts: &[String],
) -> AppResult<Vec<Option<i64>>> {
    let segments = list_segments(db, video_id).await?;
    let pages = list_slide_pages(db, video_id).await?;
    Ok(texts
        .iter()
        .map(|text| locate_text(&segments, &pages, text))
        .collect())
}

/// 一个问题在哪里像是直接讲到过。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mention {
    /// 正在看的这节课里。
    Here,
    /// 这节课没有，同一门课的别的视频里有。
    Elsewhere,
    /// 整门课都没有。
    Nowhere,
}

/// 从这节课到整门课，看讲稿和课件里有没有一处像是直接讲到了这个问题（判断办法见
/// `best_coverage`）。字面对不上、意思却相近的多半是换了说法，也算讲到（`close_in_meaning`，
/// 开了语义检索才有）。仍可能判错，所以只能拿来提醒，不能拿来拒答。
pub async fn find_mention(db: &Db, video_id: &str, question: &str) -> AppResult<Mention> {
    let texts: Vec<(String, String)> = sqlx::query_as(
        "SELECT v.id, m.text
         FROM (SELECT video_id, text FROM transcripts
               UNION ALL SELECT video_id, ocr_text FROM slides WHERE ocr_text IS NOT NULL) m
         JOIN videos v ON v.id = m.video_id
         WHERE v.id = ?1
            OR (v.deleted_at IS NULL AND v.course_id = (SELECT course_id FROM videos WHERE id = ?1))",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?;
    let (here, elsewhere): (Vec<_>, Vec<_>) = texts.iter().partition(|(id, _)| id == video_id);
    for (texts, found) in [(here, Mention::Here), (elsewhere, Mention::Elsewhere)] {
        if best_coverage(question, texts.iter().map(|(_, text)| text.as_str())) >= WEAK_HIT_COVERAGE
        {
            return Ok(found);
        }
        let mut videos: Vec<String> = texts.iter().map(|(id, _)| id.clone()).collect();
        videos.sort_unstable();
        videos.dedup();
        if semantic::close_in_meaning(db, &videos, question).await == Some(true) {
            return Ok(found);
        }
    }
    Ok(Mention::Nowhere)
}

/// 讲稿按「前一句 + 这一句 + 后一句」比对：一个说法常常拆在两三句里，单句比容易漏。
/// 选中窗口后再落到其中最像的那一句。一页课件要停留几十秒到几分钟，它的出现时间比字幕粗，
/// 所以只有明显更像（板书上有、嘴上没讲）时才用。纯函数，可单测。
fn locate_text(segments: &[TranscriptSegment], pages: &[SlidePage], text: &str) -> Option<i64> {
    let weights = weigh_terms(text, segments, pages);
    let enough = LOCATE_MIN_COVERAGE * weights.terms().len() as f64;
    let mut spoken = (0.0, 0);
    for (i, middle) in segments.iter().enumerate() {
        let window = &segments[i.saturating_sub(1)..(i + 2).min(segments.len())];
        let joined: String = window.iter().map(|seg| seg.text.as_str()).collect();
        let score = weights.score(&joined);
        if score > spoken.0 && weights.hit_count(&joined) as f64 >= enough {
            let line = window
                .iter()
                .map(|seg| (weights.score(&seg.text), seg.start_ms))
                .fold((0.0, middle.start_ms), |a, b| if b.0 > a.0 { b } else { a });
            spoken = (score, line.1);
        }
    }
    let mut shown = (0.0, 0);
    for page in pages {
        let score = weights.score(&page.ocr_text);
        if score > shown.0 && weights.hit_count(&page.ocr_text) as f64 >= enough {
            shown = (score, page.start_ms);
        }
    }
    let (score, at) = if shown.0 > spoken.0 * LOCATE_SLIDE_ADVANTAGE {
        shown
    } else {
        spoken
    };
    (score > 0.0).then_some(at)
}

/// 问答里一页课件最多放多少字。搜索列表只要 120 字够扫一眼，
/// 问答要的是板书上那条完整的公式或定义，砍太狠等于没喂。
const SLIDE_ASK_CHARS: usize = 300;
/// 单视频问答最多带几页课件；课程级每视频最多几页、全课程共几页。
/// 有上限是因为整份 OCR 会把讲稿窗口挤出预算，而讲稿才是老师真正讲过的部分。
const SLIDE_ASK_MAX_PAGES: usize = 4;
const COURSE_SLIDE_PER_VIDEO: usize = 2;
const COURSE_SLIDE_LIMIT: usize = 6;

/// 一页参与问答的课件。
struct SlideRef {
    score: f64,
    page_no: i64,
    start_ms: i64,
    end_ms: i64,
    text: String,
    image_path: String,
}

/// 一次检索的全部依据：讲稿窗口 + 命中的课件页。
///
/// 课件页必须进来。术语常常只写在片子上、老师一句没念，字幕里就是没有；
/// 搜索早就承认了这件事（见 [`list_slide_pages`] 的注释），问答却只读字幕，
/// 于是同一个术语「搜得到、问不出」——问答会一口咬定「视频里没有讲到这个内容」。
struct Retrieved {
    windows: Vec<Window>,
    slides: Vec<SlideRef>,
}

impl Retrieved {
    fn is_empty(&self) -> bool {
        self.windows.is_empty() && self.slides.is_empty()
    }
}

/// 用一句给定的检索文本召回讲稿窗口与课件页（不含历史回退）。
fn retrieve_once(segments: &[TranscriptSegment], pages: &[SlidePage], query: &str) -> Retrieved {
    retrieve_with(segments, pages, &weigh_terms(query, segments, pages))
}

/// 用**已经建好**的权重召回。
///
/// 拆出来是为了让扩写那条路把同一份权重用两次（筛词 + 检索），少扫一遍语料。
/// 实测一门八十小时的大课，扫一遍语料约 200ms，全花在几十万次子串查找上——
/// 换更快的查找只省得下一成（试过预建 searcher，12%），所以真正该省的是**遍数**。
fn retrieve_with(
    segments: &[TranscriptSegment],
    pages: &[SlidePage],
    weights: &TermWeights,
) -> Retrieved {
    let mut slides: Vec<SlideRef> = scored_slide_pages(pages, weights)
        .into_iter()
        .map(|(score, page)| slide_ref(score, page, weights))
        .collect();
    // 命中多的页优先，同分按出现时间；只留前几页。
    slides.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then(a.start_ms.cmp(&b.start_ms))
    });
    slides.truncate(SLIDE_ASK_MAX_PAGES);
    slides.sort_by_key(|slide| slide.start_ms);
    Retrieved {
        windows: windows_from_hits(segments, weights, WINDOW_BUDGET_CHARS),
        slides,
    }
}

fn slide_ref(score: f64, page: SlidePage, weights: &TermWeights) -> SlideRef {
    SlideRef {
        score,
        page_no: page.page_no,
        start_ms: page.start_ms,
        end_ms: page.end_ms.unwrap_or(page.start_ms),
        text: slide_snippet(&page.ocr_text, weights.terms(), SLIDE_ASK_CHARS),
        image_path: page.image_path,
    }
}

/// 追问带上最近几轮问过什么，凑出用于**检索**的文本。
///
/// 「那第二种情况呢」「为什么不行」这类省略主语的追问，本身几乎没有可检索的词——
/// 只看本轮问题会一个窗口都召不回，于是被判成「这节课没讲到」，而上一轮明明已经聊清楚
/// 主题了。这比旧的「整篇讲稿 + 历史」路径更容易丢掉视频依据，是检索式必须补的一课。
///
/// 只取用户那几轮（助手的回答里满是模型自己的措辞，掺进来会把检索带偏），
/// 且只在本轮问题**自己召不回**时才用——话题真的换了的时候，不该被上一轮的词拖回去。
fn retrieval_text_with_history(query: &str, history: &[ChatMessage]) -> String {
    let recent: Vec<&str> = history
        .iter()
        .rev()
        .filter(|message| message.role == "user")
        .take(HISTORY_TURNS_FOR_RETRIEVAL)
        .map(|message| message.content.as_str())
        .collect();
    let mut text = String::new();
    for earlier in recent.into_iter().rev() {
        text.push_str(earlier);
        text.push(' ');
    }
    text.push_str(query);
    text
}

/// 检索依据：先只用本轮问题；讲稿和课件都召不回，再带上最近几轮追问重试一次。
fn retrieve(
    segments: &[TranscriptSegment],
    pages: &[SlidePage],
    query: &str,
    history: &[ChatMessage],
) -> Retrieved {
    let direct = retrieve_once(segments, pages, query);
    if !direct.is_empty() || history.is_empty() {
        return direct;
    }
    retrieve_once(
        segments,
        pages,
        &retrieval_text_with_history(query, history),
    )
}

/// 机器扩写出来的词元，命中材料超过这个比例就丢掉。
///
/// 模型很爱回「公式」「定义」「方法」这种哪节课都有的词。它们本身不算错，但拿去检索
/// 只会把一堆不相干的段落变成「命中」，于是「这节课没讲到」被翻成一个有依据的错答案——
/// 那正是我不愿意为向量检索设相似度阈值的同一个理由。
///
/// 注意这是**词**的筛子，不是给答案设的阈值：只筛机器编的词，用户自己打出来的词
/// 一律保留（他既然打了，就说明它重要）。
const EXPANSION_MAX_DF_RATIO: f64 = 0.2;

/// 扩写这一步的进度通知。分两种是因为「正在试」和「试失败了」对用户是两件事：
/// 前者解释为什么要多等一会儿，后者说明接下来那句「没讲到」可能并不可信。
pub enum ExpandNote {
    Started,
    Failed,
}

/// 一个机器扩写出来的词，值不值得拿去检索。
fn expansion_term_is_useful(weights: &TermWeights, term: &str) -> bool {
    let hits = weights.document_count(term);
    if hits == 0 {
        // 材料里根本没有这个词，留着也只是白跑一趟检索。
        return false;
    }
    // 只出现在一处的词永远算数。按比例卡会误伤短视频：统共三段的课，
    // 「只讲了一次」在比例上就是 33%，反倒显得遍地都是。
    //
    // 注意这一条其实只在语料少于五篇时才起作用：再大一点，1/N 本来就已经低于
    // 比例闸了。也就是说**大语料下任何只出现一次的词都会放行**——这不是这个例外
    // 造成的，是比例闸本身的性质。挡住由此产生的假证据靠的是下面的「整词必须出现」，
    // 不是这里。
    hits == 1 || weights.document_ratio(term) <= EXPANSION_MAX_DF_RATIO
}

/// 扩写召回的材料里，至少要有一处**完整**出现模型给的某个术语，才算数。
///
/// 要挡的是：大语料下任何只出现一次的词都能过筛，而越稀有权重越高，于是模型随口编的
/// 词只要碰巧在某节无关的课里出现过一次，就能独力造出一个带出处、带时间戳的窗口——
/// 「这节课没讲到」变成一个看着很可信的错答案。
///
/// 判据是「模型给的那个术语整体出现过没有」，不是「命中了几个二字组」：
/// 「傅里叶变换」在「坐标变换一下」里只对上「变换」，整词没出现 → 不算数；
/// 而「卡顿」这种本身就两个字的合法术语，整词出现即算数。
///
/// 之前用的是「至少两个不同词元对上」。方向对，但对**恰好两个字**的术语是死判：
/// 它只切得出一个二字组，永远凑不满两个，于是真讲到了也救不回来。
/// 改成整词包含既没有这个盲区，也不需要任何阈值。
fn expansion_evidence_is_thin(retrieved: &Retrieved, phrases: &[String]) -> bool {
    let texts: Vec<String> = retrieved
        .windows
        .iter()
        .map(|window| window.text.to_lowercase())
        .chain(
            retrieved
                .slides
                .iter()
                .map(|slide| slide.text.to_lowercase()),
        )
        .collect();
    !phrases
        .iter()
        .any(|phrase| texts.iter().any(|text| text.contains(phrase.as_str())))
}

/// 把模型的改写结果切成一个个术语。
///
/// **不能只按空格切。** 提示词里写了「用空格分隔」，但中文模型照样经常回
/// 「局部极小值、梯度下降、收敛」。只按空格切的话整串会变成一个「术语」，
/// 它当然不会原样出现在讲稿里，于是佐证永远不成立——检索明明召回了正确的段落，
/// 却被这一步整个丢掉，而且一声不吭。
///
/// 所以凡是不构成词的字符（顿号、逗号、编号里的点、括号……）一律当分隔符，
/// 和切词元那边对「什么是词」的判断保持一致。
fn expansion_phrases(expansion: &str) -> Vec<String> {
    expansion
        .split(|ch: char| !ch.is_alphanumeric())
        .map(|piece| piece.trim().to_lowercase())
        // 单个字符（编号里的 "1"、残留的 "a"）不算术语，留着只会让佐证形同虚设。
        .filter(|piece| piece.chars().count() >= 2)
        .collect()
}

/// 模型的回复最多取这么长拿去当检索词。它偶尔会不听话写成一段话，
/// 截断能保证最坏情况也只是多几个没用的二字组，而不是几百个。
const EXPANSION_MAX_CHARS: usize = 100;

/// 最后一级兜底：讲稿和课件都一无所获时，请模型把问题改写成讲师可能用的术语，再检索一次。
///
/// 只在真的召不回时才走，所以常规提问不会因此多花一分钱、多等一次往返。
/// 扩写失败、被取消、或扩出来的词一个都不值得用，都原样返回空结果，让上层照旧说
/// 「这节课没讲到」——一个可选的增强不该把主流程带崩。
///
/// `on_expand` 在真要去调模型之前回调一次：这一步会多花一个来回，界面上不能干等着
/// 什么都不说。
#[allow(clippy::too_many_arguments)] // 检索入口：材料/问题/历史/取消/进度各有其义。
async fn retrieve_or_expand(
    provider: &Provider,
    chat_model: &str,
    segments: &[TranscriptSegment],
    pages: &[SlidePage],
    query: &str,
    history: &[ChatMessage],
    cancel: &AtomicBool,
    on_expand: &mut (dyn FnMut(ExpandNote) + Send),
) -> Retrieved {
    let direct = retrieve(segments, pages, query, history);
    if !direct.is_empty() {
        return direct;
    }
    on_expand(ExpandNote::Started);
    let req = crate::llm::prompts::query_expansion_request(chat_model, query);
    let reply = match crate::llm::complete_or_cancel(provider, &req, cancel).await {
        Ok(Some(reply)) => reply,
        // 取消是用户自己的意思，不用报告。
        Ok(None) => return direct,
        // 出错要说一声。原来这里也静默：端点抽风时用户看到的是「这节课没讲到」——
        // 一个把网络故障伪装成内容判断的答案，比直接说失败糟得多。
        Err(_) => {
            on_expand(ExpandNote::Failed);
            return direct;
        }
    };
    let trimmed: String = reply.trim().chars().take(EXPANSION_MAX_CHARS).collect();

    // 一趟扫描办两件事：按「原问题 + 扩写」的并集建权重，先用它筛掉没用的扩写词，
    // 再用剩下的词直接检索。df 与集合里有没有别的词无关，所以裁掉词不用重算 IDF，
    // 也就不用再扫一遍语料。
    let union = weigh_terms(&format!("{query} {trimmed}"), segments, pages);
    let from_query: std::collections::HashSet<String> = query_terms(query).into_iter().collect();
    let expansion: Vec<String> = query_terms(&trimmed)
        .into_iter()
        .filter(|term| !from_query.contains(term))
        .collect();
    let usable: std::collections::HashSet<&str> = expansion
        .iter()
        .filter(|term| expansion_term_is_useful(&union, term))
        .map(String::as_str)
        .collect();
    if usable.is_empty() {
        return direct;
    }
    // 原问题的词一起带上：用户自己的措辞始终参与打分，扩写只是补充。
    let weights = union.retaining(|term| from_query.contains(term) || usable.contains(term));

    let expanded = retrieve_with(segments, pages, &weights);
    if expansion_evidence_is_thin(&expanded, &expansion_phrases(&trimmed)) {
        // 没有一个术语完整出现——证据太薄，宁可维持「没讲到」，
        // 也不要造一个有出处、有时间戳的错答案。
        return direct;
    }
    expanded
}

/// 把命中段扩成窗口并合并重叠区间。
///
/// 为什么要扩窗：命中的那一句往往只是关键词出现的地方，答案在它前后。
/// 只喂命中句，模型会答得片面且频繁说「片段不足」。
///
/// 纯函数，可单测。
fn windows_from_hits(
    segments: &[TranscriptSegment],
    weights: &TermWeights,
    budget_chars: usize,
) -> Vec<Window> {
    if weights.is_empty() {
        return Vec::new();
    }
    let mut ranges: Vec<(f64, i64, i64)> = Vec::new();
    for seg in segments {
        let score = weights.score(&seg.text);
        // 权重恒为正，所以「等于 0」精确等于「一个词元都没命中」，不是一个要调的阈值。
        if score == 0.0 {
            continue;
        }
        ranges.push((
            score,
            seg.start_ms - WINDOW_PAD_MS,
            seg.end_ms + WINDOW_PAD_MS,
        ));
    }
    if ranges.is_empty() {
        return Vec::new();
    }
    // 按时间合并重叠/相邻区间，分数取区间内最高。
    ranges.sort_by_key(|(_, start, _)| *start);
    let mut merged: Vec<(f64, i64, i64)> = Vec::new();
    for (score, start, end) in ranges {
        match merged.last_mut() {
            Some(last) if start <= last.2 => {
                last.2 = last.2.max(end);
                last.0 = last.0.max(score);
            }
            _ => merged.push((score, start, end)),
        }
    }

    let mut windows: Vec<Window> = merged
        .into_iter()
        .map(|(score, start, end)| {
            let text = segments
                .iter()
                .filter(|seg| seg.end_ms > start && seg.start_ms < end)
                .map(|seg| format!("[{}] {}", mmss(seg.start_ms), seg.text.trim()))
                .collect::<Vec<_>>()
                .join("\n");
            let real_start = segments
                .iter()
                .find(|seg| seg.end_ms > start && seg.start_ms < end)
                .map(|seg| seg.start_ms)
                .unwrap_or(start.max(0));
            Window {
                score,
                start_ms: real_start,
                end_ms: end,
                text,
            }
        })
        .filter(|window| !window.text.is_empty())
        .collect();

    // 先按分数取（好的优先进预算），再按时间排序输出——读起来才是顺序的。
    windows.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then(a.start_ms.cmp(&b.start_ms))
    });
    let mut used = 0usize;
    windows.retain(|window| {
        let size = window.text.chars().count();
        if used + size > budget_chars && used > 0 {
            return false;
        }
        used += size;
        true
    });
    windows.sort_by_key(|window| window.start_ms);
    windows
}

const RETRIEVAL_ASK_SYSTEM: &str = "你是这节课的答疑助手。只根据给到的片段回答。严格遵守：\
1. 只用片段里的信息。片段之间是**不连续**的，不要假设它们前后相接，不要把两段拼成因果关系。\
2. 凡是来自课程的结论，都在该句话后面紧跟依据所在的 [mm:ss]，照抄片段里的时间，\
   只用单个时间点，不要输出时间段或时间戳数组。\
3. 片段不足以回答时，直说「这节课讲到的部分只够回答到这里」，再说明缺的是什么；\
   不要用你自己的知识补齐后混在一起讲。\
4. 可能会给到「课件」块：那是课件画面上认出来的文字，老师可能写了没念，同样算这节课讲过的内容；\
   但它是机器识别的，个别字符可能出错，明显不通时按上下文理解，不要照抄错字。引用它时用它行首的 [mm:ss]。\
5. 先给结论，再展开；不要复述问题，不要寒暄。";

const NOT_COVERED_SYSTEM: &str = "这节课的字幕和课件里都没有讲到用户的问题。\
请先用一句「视频里没有讲到这个内容。」开头，另起一段用你自己的知识尽量回答，\
并在该段开头标注「（以下回答来自大模型，非视频内容）」；不要编造时间戳。";

/// 检索到了片段、但没有一处像是直接讲到这个问题时，接在问题前面的提醒。
///
/// 二字组检索几乎总能凑出几条，零命中才说「没讲到」拦不住几个；小模型又常拿沾边的片段来答。
/// 只提醒、不拒答：换了说法的问题也会判成没有，片段里真写着答案时仍要照答。
const WEAK_VIDEO_NOTE: &str = "（程序核对过：这节课的讲稿和课件里没有一处直接讲到下面这个问题，\
给出的内容只是个别词相同。除非其中换了说法、确实写着答案，否则先用一句「视频里没有讲到这个内容。」说清楚，\
不要拿相近的内容来答，也不要自己编。）";
const WEAK_COURSE_NOTE: &str = "（程序核对过：本课程的讲稿和课件里没有一处直接讲到下面这个问题，\
给出的内容只是个别词相同。除非其中换了说法、确实写着答案，否则先用一句「本课程里没有讲到这个内容。」说清楚，\
不要拿相近的内容来答，也不要自己编。）";

/// 字面上像不像没讲到（规则与助手那边相同，见 `asks_about_a_topic` 和 `find_mention`）。
///
/// 只看字面不够提醒：换了说法的问题也会判成没有，而小模型见了提醒就照着拒答，片段里写着
/// 答案也不看（实测 6 题全拒，不提醒时都答对）。所以还要 `far_in_meaning` 才提醒。
///
/// `sees_all` 为假时模型只看得到检索出的片段：一个词都对不上还有片段，说明是换了说法或
/// 带上文才找到的，那些片段正是答案所在，不提醒。
fn weakly_covered<'a>(
    query: &str,
    history: &[ChatMessage],
    texts: impl IntoIterator<Item = &'a str>,
    sees_all: bool,
) -> bool {
    if !asks_about_a_topic(query, !history.is_empty()) {
        return false;
    }
    let coverage = best_coverage(query, texts);
    coverage < WEAK_HIT_COVERAGE && (sees_all || coverage > 0.0)
}

/// 意思上也离得远。没有语义检索可用时不算：宁可少提醒一句，模型自己本来也拦得住大半。
async fn far_in_meaning(db: &Db, videos: &[String], query: &str) -> bool {
    semantic::close_in_meaning(db, videos, query).await == Some(false)
}

fn spoken_and_shown<'a>(
    segments: &'a [TranscriptSegment],
    pages: &'a [SlidePage],
) -> impl Iterator<Item = &'a str> {
    segments
        .iter()
        .map(|seg| seg.text.as_str())
        .chain(pages.iter().map(|page| page.ocr_text.as_str()))
}

/// 提醒放在问题紧前面：放进系统提示里离问题太远，小模型不理会，还会打断前缀缓存。
fn with_note(query: &str, note: Option<&str>) -> String {
    match note {
        Some(note) => format!("{note}\n{query}"),
        None => query.to_string(),
    }
}

/// 带着整节讲稿提问时的系统提示。讲稿在 system 最前面（和产物生成共用的那段前缀），
/// 这段指令跟在它后面；检索出的精确片段放在用户这一问里，不放进 system——
/// system 一变，同一视频的追问就命不中缓存了。
const LECTURE_ASK_SYSTEM: &str = "你是这节课的答疑助手。上面是这节课的完整讲稿\
（很长的课给的是分段提要：每段要点加几句老师原话）。严格遵守：\
1. 只根据讲稿和课件回答，可以把分散在不同时间的内容串起来讲；不要用你自己的知识补齐后混在一起讲。\
2. 凡是来自课程的结论，都在该句话后面紧跟依据所在的 [mm:ss]，只用单个时间点，\
   不要输出时间段或时间戳数组。用户这一问里如果附了「精确片段」，那里的时间更准，优先照抄；\
   否则照抄讲稿行首的时间。\
3. 标了 (板书) 的行是课件画面上认出来的文字，老师可能写了没念，同样算这节课讲过的内容；\
   它是机器识别的，个别字符可能出错，明显不通时按上下文理解，不要照抄错字。\
4. 这节课确实没讲到时，先用一句「视频里没有讲到这个内容。」开头，另起一段用你自己的知识尽量回答，\
   并在该段开头标注「（以下回答来自大模型，非视频内容）」；这段不要编造时间戳。\
5. 先给结论，再展开；不要复述问题，不要寒暄。";

/// 这节课问答要不要带整节讲稿前缀。本机模型不带：免费，但两三万字的预填充在 CPU 上
/// 要几十秒，小窗口还会被截断——检索那几段对它正合适。取前缀出错也只是退回检索。
async fn lecture_prefix(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
) -> Option<String> {
    if provider.billing() == crate::usage_log::Billing::Local {
        return None;
    }
    crate::pipeline::ai::ask_lecture_prefix(db, model, video_id)
        .await
        .unwrap_or_else(|error| {
            tracing::warn!(%error, video_id, "读取问答用的讲稿前缀失败，退回检索");
            None
        })
}

/// 带讲稿前缀时的这一问：检索到的片段附在问题前面，供模型核对精确时间。
fn lecture_question(retrieved: &Retrieved, query: &str) -> String {
    if retrieved.is_empty() {
        return query.to_string();
    }
    let mut blocks: Vec<String> = Vec::new();
    if !retrieved.windows.is_empty() {
        let joined = retrieved
            .windows
            .iter()
            .map(|window| window.text.as_str())
            .collect::<Vec<_>>()
            .join("\n---\n");
        blocks.push(format!(
            "精确片段（按关键词从讲稿里检索出的原句，时间精确到几秒；段与段之间不连续）：\n{joined}"
        ));
    }
    if !retrieved.slides.is_empty() {
        let joined = retrieved
            .slides
            .iter()
            .map(|slide| {
                format!(
                    "[{}] 第 {} 页：{}",
                    mmss(slide.start_ms),
                    slide.page_no,
                    slide.text
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        blocks.push(format!("相关课件页（时间是这页出现的时刻）：\n{joined}"));
    }
    format!("{}\n\n问题：{query}", blocks.join("\n\n"))
}

fn lecture_ask_request(
    model: &str,
    prefix: String,
    history: &[ChatMessage],
    retrieved: &Retrieved,
    query: &str,
) -> ChatRequest {
    let mut messages = Vec::with_capacity(history.len() + 1);
    messages.extend(history.iter().cloned());
    messages.push(ChatMessage::user(lecture_question(retrieved, query)));
    ask_request(model, LECTURE_ASK_SYSTEM, Some(prefix), messages)
}

// ---------------------------------------------------------------------------
// 语义检索（按意思找）的补充。
//
// 关键词检索是主干，「这节课没讲到」也只由它判定：关键词一条都没召回时照旧走改写兜底、
// 最后说没讲到——向量永远能给出「最像的几段」，拿它来判断「讲没讲到」就等于设了一个
// 相似度阈值，这正是这里一直避免的事。所以向量只在关键词**已经召回了东西**时，
// 再补几段意思相近、但用词对不上的片段进来。

/// 单视频问答：最多补几段、补多少字。
const SEMANTIC_EXTRA_WINDOWS: usize = 3;
const SEMANTIC_EXTRA_CHARS: usize = 1_500;
/// 语义补充的窗口前后各多带这么久（关键词窗口是 30 秒；块本身已经有一百多字）。
const SEMANTIC_PAD_MS: i64 = 10_000;
/// 课程级问答：最多补几段。
const SEMANTIC_EXTRA_SCOPE_LINES: usize = 6;

/// 往单视频的检索结果里补语义命中的窗口（和已有窗口重叠的跳过），之后仍按时间排好。
fn augment_with_semantic(
    retrieved: &mut Retrieved,
    segments: &[TranscriptSegment],
    hits: &[semantic::SemanticHit],
) {
    if retrieved.is_empty() {
        return;
    }
    let mut added = 0usize;
    let mut used = 0usize;
    for hit in hits {
        if added >= SEMANTIC_EXTRA_WINDOWS {
            break;
        }
        let start = hit.chunk.start_ms - SEMANTIC_PAD_MS;
        let end = hit.chunk.end_ms + SEMANTIC_PAD_MS;
        let overlaps = retrieved
            .windows
            .iter()
            .any(|window| window.start_ms < hit.chunk.end_ms && window.end_ms > hit.chunk.start_ms);
        if overlaps {
            continue;
        }
        let inside: Vec<&TranscriptSegment> = segments
            .iter()
            .filter(|seg| seg.end_ms > start && seg.start_ms < end)
            .collect();
        let Some(first) = inside.first() else {
            continue;
        };
        let text = inside
            .iter()
            .map(|seg| format!("[{}] {}", mmss(seg.start_ms), seg.text.trim()))
            .collect::<Vec<_>>()
            .join("\n");
        let size = text.chars().count();
        if used + size > SEMANTIC_EXTRA_CHARS && used > 0 {
            break;
        }
        used += size;
        added += 1;
        retrieved.windows.push(Window {
            score: 0.0,
            start_ms: first.start_ms,
            end_ms: end,
            text,
        });
    }
    retrieved.windows.sort_by_key(|window| window.start_ms);
}

/// 课程级问答：往已经装配好的上下文里补几段语义命中（同一视频里已经有引用落在这一块里的跳过）。
fn augment_scope_with_semantic(
    context: &mut String,
    citations: &mut Vec<Citation>,
    titles: &std::collections::HashMap<String, String>,
    hits: &[semantic::SemanticHit],
) {
    if context.is_empty() {
        return;
    }
    let mut added = 0usize;
    for hit in hits {
        if added >= SEMANTIC_EXTRA_SCOPE_LINES {
            break;
        }
        let covered = citations.iter().any(|citation| {
            citation.video_id.as_deref() == Some(hit.video_id.as_str())
                && citation.start_ms >= hit.chunk.start_ms
                && citation.start_ms <= hit.chunk.end_ms
        });
        if covered {
            continue;
        }
        let Some(title) = titles.get(&hit.video_id) else {
            continue;
        };
        context.push_str(&format!(
            "\n〈{} {}〉{}",
            title,
            mmss(hit.chunk.start_ms),
            hit.chunk.text
        ));
        citations.push(Citation {
            index: 0,
            text: hit.chunk.text.clone(),
            start_ms: hit.chunk.start_ms,
            end_ms: hit.chunk.end_ms,
            video_id: Some(hit.video_id.clone()),
            video_title: Some(title.clone()),
            slide_image: None,
            slide_page: None,
        });
        added += 1;
    }
    let renumbered = renumber(std::mem::take(citations));
    *citations = renumbered;
}

/// 搜索结果里一条语义命中最多显示多少字。
const SEMANTIC_SNIPPET_CHARS: usize = 140;
/// RRF 的平滑常数（取通行的 60）。
const RRF_K: f64 = 60.0;

/// 课程级 / 全库搜索：关键词结果和语义结果按名次融合（RRF）。没开语义检索时等同关键词搜索。
///
/// 一条关键词命中如果落在某个语义命中的块里，两边的分合在一起、显示关键词那条（更精确）；
/// 只有语义命中的显示那一块讲稿。课件页只来自关键词那边。
///
/// `need_keyword_hit`：为 true 时关键词一条都没命中就直接返回空——调用方（助手的搜索工具）
/// 要靠「零命中」去走改写兜底、判断「没讲到」，不能让向量总能凑出几条把这个信号盖掉。
/// 搜索面板是给人浏览的，传 false：用词对不上也能按意思找到。
pub async fn hybrid_search_scope(
    db: &Db,
    videos: &[(String, String)],
    query: &str,
    limit: usize,
    need_keyword_hit: bool,
) -> AppResult<Vec<Citation>> {
    let keyword = keyword_search_scope_scored(db, videos, query, limit.max(50)).await?;
    if need_keyword_hit && keyword.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<String> = videos.iter().map(|(id, _)| id.clone()).collect();
    let semantic_hits = semantic::search_or_skip(db, &ids, query, limit.max(30)).await;
    if semantic_hits.is_empty() {
        return Ok(renumber(
            keyword
                .into_iter()
                .take(limit)
                .map(|(_, citation)| citation)
                .collect(),
        ));
    }
    let titles: std::collections::HashMap<&str, &str> = videos
        .iter()
        .map(|(id, title)| (id.as_str(), title.as_str()))
        .collect();
    let rrf = |rank: usize| 1.0 / (RRF_K + rank as f64 + 1.0);

    // (融合分, 引用, 关键词名次——同分时让关键词靠前的先出)
    let mut fused: Vec<(f64, Citation, usize)> = Vec::new();
    let mut semantic_used = vec![false; semantic_hits.len()];
    for (rank, (_, citation)) in keyword.into_iter().enumerate() {
        let mut score = rrf(rank);
        if citation.slide_page.is_none() {
            if let Some(position) = semantic_hits.iter().enumerate().position(|(i, hit)| {
                !semantic_used[i]
                    && citation.video_id.as_deref() == Some(hit.video_id.as_str())
                    && citation.start_ms >= hit.chunk.start_ms
                    && citation.start_ms <= hit.chunk.end_ms
            }) {
                semantic_used[position] = true;
                score += rrf(position);
            }
        }
        fused.push((score, citation, rank));
    }
    for (position, hit) in semantic_hits.iter().enumerate() {
        if semantic_used[position] {
            continue;
        }
        let text: String = hit
            .chunk
            .text
            .chars()
            .take(SEMANTIC_SNIPPET_CHARS)
            .collect();
        let text = if hit.chunk.text.chars().count() > SEMANTIC_SNIPPET_CHARS {
            format!("{text}…")
        } else {
            text
        };
        fused.push((
            rrf(position),
            Citation {
                index: 0,
                text,
                start_ms: hit.chunk.start_ms,
                end_ms: hit.chunk.end_ms,
                video_id: Some(hit.video_id.clone()),
                video_title: titles
                    .get(hit.video_id.as_str())
                    .map(|title| title.to_string()),
                slide_image: None,
                slide_page: None,
            },
            usize::MAX,
        ));
    }
    fused.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.2.cmp(&b.2)));
    Ok(renumber(
        fused
            .into_iter()
            .take(limit)
            .map(|(_, citation, _)| citation)
            .collect(),
    ))
}

/// 检索式问答（非流式）：召回相关讲稿窗口与课件页，只喂这些片段。
pub async fn answer(
    db: &Db,
    provider: &Provider,
    chat_model: &str,
    video_id: &str,
    query: &str,
    history: &[ChatMessage],
) -> AppResult<RagAnswer> {
    let segments = list_segments(db, video_id).await?;
    let pages = list_slide_pages(db, video_id).await?;
    let prefix = lecture_prefix(db, provider, chat_model, video_id).await;
    let mut retrieved = if prefix.is_some() {
        // 有整节讲稿就不用「换个说法再搜」兜底：那一步多花一个来回，而模型已经看得到全文。
        retrieve(&segments, &pages, query, history)
    } else {
        let never = AtomicBool::new(false);
        retrieve_or_expand(
            provider,
            chat_model,
            &segments,
            &pages,
            query,
            history,
            &never,
            &mut |_| {},
        )
        .await
    };
    if !retrieved.is_empty() {
        let hits = semantic::search_or_skip(
            db,
            &[video_id.to_string()],
            query,
            SEMANTIC_EXTRA_WINDOWS * 2,
        )
        .await;
        augment_with_semantic(&mut retrieved, &segments, &hits);
    }
    let weak = !(retrieved.is_empty() && prefix.is_none())
        && weakly_covered(
            query,
            history,
            spoken_and_shown(&segments, &pages),
            prefix.is_some(),
        )
        && far_in_meaning(db, &[video_id.to_string()], query).await;
    let asked = with_note(query, weak.then_some(WEAK_VIDEO_NOTE));
    let req = match &prefix {
        Some(prefix) => {
            lecture_ask_request(chat_model, prefix.clone(), history, &retrieved, &asked)
        }
        None => {
            let (system, context) = ask_context(&retrieved);
            ask_request(
                chat_model,
                system,
                context,
                build_chat_messages(history, &asked),
            )
        }
    };
    // 兜底清掉模型偶尔仍会输出的 [01:10, 01:15, ...] 时间戳数组。
    let answer = strip_timestamp_arrays(&provider.complete(&req).await?.content);

    Ok(RagAnswer {
        answer: settle_times(db, video_id, prefix.as_deref(), answer).await,
        citations: retrieved_citations(&retrieved),
    })
}

/// 带着整节讲稿作答时，把抄成下一行的时间改回来（见 `citation_times`）。检索片段逐句标时间，
/// 错一行只差几秒，不用改。
async fn settle_times(db: &Db, video_id: &str, lecture: Option<&str>, answer: String) -> String {
    let Some(lecture) = lecture else {
        return answer;
    };
    match crate::pipeline::citation_times::settle(db, video_id, lecture, &answer).await {
        Ok(settled) => settled.answer,
        Err(error) => {
            tracing::warn!(%error, video_id, "核对回答里的时间有没有抄错行失败");
            answer
        }
    }
}

/// 按检索结果选系统提示与上下文。零命中时不喂任何字幕——问题这节课没讲到，
/// 喂全文也只是让模型自己得出同一个结论，白花一份钱。
fn ask_context(retrieved: &Retrieved) -> (&'static str, Option<String>) {
    if retrieved.is_empty() {
        return (NOT_COVERED_SYSTEM, None);
    }
    let mut blocks: Vec<String> = Vec::new();
    if !retrieved.windows.is_empty() {
        let joined = retrieved
            .windows
            .iter()
            .map(|window| window.text.as_str())
            .collect::<Vec<_>>()
            .join("\n---\n");
        blocks.push(format!(
            "下面是从这节课讲稿里检索出的相关片段，段与段之间**不连续**（每行以 [mm:ss] 开头）：\n{joined}"
        ));
    }

    if !retrieved.slides.is_empty() {
        let joined = retrieved
            .slides
            .iter()
            .map(|slide| {
                format!(
                    "[{}] 第 {} 页：{}",
                    mmss(slide.start_ms),
                    slide.page_no,
                    slide.text
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        blocks.push(format!(
            "下面是课件画面上认出来的文字（时间是这页出现的时刻）：\n{joined}"
        ));
    }
    (RETRIEVAL_ASK_SYSTEM, Some(blocks.join("\n\n")))
}

/// 每个窗口、每页课件各一条引用，供前端渲染可点击的出处列表。
/// 课件那几条带上页图与页号，前端会连缩略图一起显示——出处是「片子上写的」还是
/// 「老师念的」，用户一眼要能看出来。
fn retrieved_citations(retrieved: &Retrieved) -> Vec<Citation> {
    let windows = retrieved.windows.iter().map(|window| Citation {
        index: 0,
        text: window.text.clone(),
        start_ms: window.start_ms,
        end_ms: window.end_ms,
        video_id: None,
        video_title: None,
        slide_image: None,
        slide_page: None,
    });
    let slides = retrieved.slides.iter().map(|slide| Citation {
        index: 0,
        text: slide.text.clone(),
        start_ms: slide.start_ms,
        end_ms: slide.end_ms,
        video_id: None,
        video_title: None,
        slide_image: Some(slide.image_path.clone()),
        slide_page: Some(slide.page_no),
    });
    renumber(windows.chain(slides).collect())
}

/// 文稿搜索框的结果。
#[derive(Debug, Clone, Serialize)]
pub struct TranscriptSearch {
    pub citations: Vec<Citation>,
    /// 字面上一处都没找到「整个查询」，下面给的是部分相符 / 意思相近的内容——界面要说清楚，
    /// 不能当成命中摆出来。
    pub related: bool,
    /// 写着这个词的地方比给出来的多（只列了前 `limit` 处）。
    pub truncated: bool,
}

/// 部分相符 / 意思相近的内容最多给几条；意思相近的还要和最像的那条差不多接近
/// （各个向量模型分数的尺度不一样，只能比相对值）。
const RELATED_LIMIT: usize = 5;
const RELATED_RELATIVE: f32 = 0.9;

/// 查询拆成要逐字出现的词：按空格和标点切开、转小写。「消沉？」「bias,」只认「消沉」「bias」。
fn literal_words(query: &str) -> Vec<String> {
    query
        .split(|c: char| !c.is_alphanumeric())
        .map(str::to_lowercase)
        .filter(|word| !word.is_empty())
        .collect()
}

/// 范围里所有写着这些词（每个词都在）的字幕句和课件页，按视频顺序、时间排。
/// 直接在 SQL 里按全文找，不从「按相关度取前 N 条」里挑：常见词出现几百次时也不漏后面几讲。
/// 课件页比对的是整页 OCR 文字（去掉换行，跨行的「反向\n传播」也算），显示时再截成片段。
async fn literal_hits(
    db: &Db,
    videos: &[(String, String)],
    words: &[String],
    limit: usize,
) -> AppResult<(Vec<Citation>, bool)> {
    if words.is_empty() || videos.is_empty() {
        return Ok((Vec::new(), false));
    }
    let scope = serde_json::to_string(&videos.iter().map(|(id, _)| id).collect::<Vec<_>>())
        .map_err(|error| crate::error::AppError::Other(error.to_string()))?;
    let order: std::collections::HashMap<&str, (usize, &str)> = videos
        .iter()
        .enumerate()
        .map(|(index, (id, title))| (id.as_str(), (index, title.as_str())))
        .collect();
    let all = |column: &str| {
        (0..words.len())
            .map(|i| format!("instr(lower({column}), ?{}) > 0", i + 2))
            .collect::<Vec<_>>()
            .join(" AND ")
    };
    const SCOPE: &str = "video_id IN (SELECT value FROM json_each(?1))";
    let segment_sql = format!(
        "SELECT video_id, start_ms, end_ms, text FROM transcripts WHERE {SCOPE} AND {}",
        all("text")
    );
    let mut segment_query =
        sqlx::query_as::<_, (String, i64, i64, String)>(&segment_sql).bind(&scope);
    for word in words {
        segment_query = segment_query.bind(word);
    }
    let flat = "replace(replace(ocr_text, char(10), ''), char(13), '')";
    let page_sql = format!(
        "SELECT video_id, page_no, start_ms, end_ms, image_path, ocr_text FROM slides
         WHERE {SCOPE} AND ocr_text IS NOT NULL AND {}",
        all(flat)
    );
    let mut page_query =
        sqlx::query_as::<_, (String, i64, i64, Option<i64>, String, String)>(&page_sql)
            .bind(&scope);
    for word in words {
        page_query = page_query.bind(word);
    }
    // (视频位置, 时间, 字幕在课件前)
    let mut keyed: Vec<((usize, i64, u8), Citation)> = Vec::new();
    for (vid, start_ms, end_ms, text) in segment_query.fetch_all(&db.pool).await? {
        let Some(&(index, title)) = order.get(vid.as_str()) else {
            continue;
        };
        keyed.push((
            (index, start_ms, 0),
            Citation {
                index: 0,
                text,
                start_ms,
                end_ms,
                video_title: Some(title.to_string()),
                video_id: Some(vid),
                slide_image: None,
                slide_page: None,
            },
        ));
    }
    for (vid, page_no, start_ms, end_ms, image_path, ocr_text) in
        page_query.fetch_all(&db.pool).await?
    {
        let Some(&(index, title)) = order.get(vid.as_str()) else {
            continue;
        };
        keyed.push((
            (index, start_ms, 1),
            Citation {
                index: 0,
                text: slide_snippet(&ocr_text, words, SLIDE_SNIPPET_CHARS),
                start_ms,
                end_ms: end_ms.unwrap_or(start_ms),
                video_title: Some(title.to_string()),
                video_id: Some(vid),
                slide_image: Some(image_path),
                slide_page: Some(page_no),
            },
        ));
    }
    keyed.sort_by_key(|(key, _)| *key);
    let truncated = keyed.len() > limit;
    Ok((
        keyed.into_iter().take(limit).map(|(_, citation)| citation).collect(),
        truncated,
    ))
}

/// 搜索框：用户输入一个词，想找的是**写着这个词**的地方。
///
/// 以前和助手共用「关键词 + 语义」融合：查「消沉」，真正写着「消沉」的只有一句，后面却跟着
/// 二十多段意思沾点边的长段落，看上去全是不相干的结果。现在：
/// 1. 有写着整个查询的句子 / 课件页：只给这些，按视频顺序和时间排，像在文稿里查找；
/// 2. 一处都没有：给最相关的几条部分相符的（中文按二字组切开后只沾到一部分），标成「相关」；
/// 3. 还没有：给意思最接近的几段，也标成「相关」。
pub async fn transcript_search(
    db: &Db,
    videos: &[(String, String)],
    query: &str,
    limit: usize,
) -> AppResult<TranscriptSearch> {
    let words = literal_words(query);
    let (exact, truncated) = literal_hits(db, videos, &words, limit).await?;
    if !exact.is_empty() {
        return Ok(TranscriptSearch {
            citations: renumber(exact),
            related: false,
            truncated,
        });
    }
    let partial = keyword_search_scope_scored(db, videos, query, RELATED_LIMIT).await?;
    if !partial.is_empty() {
        return Ok(TranscriptSearch {
            citations: renumber(partial.into_iter().map(|(_, citation)| citation).collect()),
            related: true,
            truncated: false,
        });
    }
    let ids: Vec<String> = videos.iter().map(|(id, _)| id.clone()).collect();
    let hits = semantic::search_or_skip(db, &ids, query, RELATED_LIMIT * 2).await;
    let best = hits.iter().map(|hit| hit.score).fold(f32::MIN, f32::max);
    let titles: std::collections::HashMap<&str, &str> = videos
        .iter()
        .map(|(id, title)| (id.as_str(), title.as_str()))
        .collect();
    let citations: Vec<Citation> = hits
        .into_iter()
        .filter(|hit| hit.score >= best * RELATED_RELATIVE)
        .take(RELATED_LIMIT)
        .map(|hit| {
            let mut text: String = hit.chunk.text.chars().take(SEMANTIC_SNIPPET_CHARS).collect();
            if hit.chunk.text.chars().count() > SEMANTIC_SNIPPET_CHARS {
                text.push('…');
            }
            Citation {
                index: 0,
                text,
                start_ms: hit.chunk.start_ms,
                end_ms: hit.chunk.end_ms,
                video_title: titles.get(hit.video_id.as_str()).map(|title| title.to_string()),
                video_id: Some(hit.video_id),
                slide_image: None,
                slide_page: None,
            }
        })
        .collect();
    Ok(TranscriptSearch {
        related: !citations.is_empty(),
        citations: renumber(citations),
        truncated: false,
    })
}

/// 重排引用编号。讲稿与课件是两条独立的召回路径，各自从 1 开始编号，
/// 合起来会出现两条 index=1——前端拿 index 拼 key，重号就意味着列表项互相覆盖。
fn renumber(mut citations: Vec<Citation>) -> Vec<Citation> {
    for (i, citation) in citations.iter_mut().enumerate() {
        citation.index = i + 1;
    }
    citations
}

/// 流式问答：短视频直接流式；长视频先发状态提示，仅综合步流式。
/// 结束时对累积文本清洗时间戳数组，发 Done 并返回。
#[allow(clippy::too_many_arguments)] // 编排入口：db/provider/model/video/query/history/cancel/on_event 各有其义。
pub async fn answer_stream(
    db: &Db,
    provider: &Provider,
    chat_model: &str,
    video_id: &str,
    query: &str,
    history: &[ChatMessage],
    cancel: &AtomicBool,
    on_event: &mut (dyn FnMut(AskEvent) + Send),
) -> AppResult<RagAnswer> {
    on_event(AskEvent::Status {
        text: "正在检索相关片段…".into(),
    });
    let segments = list_segments(db, video_id).await?;
    let pages = list_slide_pages(db, video_id).await?;
    let prefix = lecture_prefix(db, provider, chat_model, video_id).await;
    let mut retrieved = if prefix.is_some() {
        // 有整节讲稿就不用「换个说法再搜」兜底：那一步多花一个来回，而模型已经看得到全文。
        retrieve(&segments, &pages, query, history)
    } else {
        // 改写要多花一个来回，界面上不能干等着什么都不说。
        let mut notify = |note: ExpandNote| {
            on_event(AskEvent::Status {
                text: match note {
                    ExpandNote::Started => "没直接找到，换个说法再找一遍…".into(),
                    // 端点抽风时，紧跟着那句「没讲到」并不可信，得说清楚。
                    ExpandNote::Failed => "换个说法这一步没成功，下面的结论仅供参考。".to_string(),
                },
            })
        };
        retrieve_or_expand(
            provider,
            chat_model,
            &segments,
            &pages,
            query,
            history,
            cancel,
            &mut notify,
        )
        .await
    };
    if !retrieved.is_empty() {
        let hits = semantic::search_or_skip(
            db,
            &[video_id.to_string()],
            query,
            SEMANTIC_EXTRA_WINDOWS * 2,
        )
        .await;
        augment_with_semantic(&mut retrieved, &segments, &hits);
    }
    let citations = retrieved_citations(&retrieved);
    if !citations.is_empty() {
        on_event(AskEvent::Citations {
            citations: citations.clone(),
        });
    }
    let weak = !(retrieved.is_empty() && prefix.is_none())
        && weakly_covered(
            query,
            history,
            spoken_and_shown(&segments, &pages),
            prefix.is_some(),
        )
        && far_in_meaning(db, &[video_id.to_string()], query).await;
    let asked = with_note(query, weak.then_some(WEAK_VIDEO_NOTE));
    let req = match &prefix {
        Some(prefix) => {
            lecture_ask_request(chat_model, prefix.clone(), history, &retrieved, &asked)
        }
        None => {
            let (system, context) = ask_context(&retrieved);
            ask_request(
                chat_model,
                system,
                context,
                build_chat_messages(history, &asked),
            )
        }
    };
    let raw = provider
        .complete_stream(&req, cancel, &mut |piece| match piece {
            StreamPiece::Content(d) => on_event(AskEvent::Token {
                delta: d.to_string(),
            }),
            StreamPiece::Reasoning(r) => on_event(AskEvent::Reasoning {
                delta: r.to_string(),
            }),
        })
        .await?;

    let answer = strip_timestamp_arrays(&raw.content);
    let answer = settle_times(db, video_id, prefix.as_deref(), answer).await;
    on_event(AskEvent::Done {
        answer: answer.clone(),
    });
    Ok(RagAnswer { answer, citations })
}

// 课程级问答系统提示：基于跨视频检索出的带来源标签片段作答，出处用 〈标题 mm:ss〉。
const COURSE_ASK_SYSTEM: &str = "你是基于整门课程字幕的问答助手，会收到从课程多个视频里检索出的相关片段，\
每行以「〈视频标题 时间〉」标注它来自哪节课的哪个时间点。严格遵守：\
1. 只依据这些片段回答，把分散在不同视频里的信息综合、串联起来；不要引入片段之外的知识。\
   如果这些片段完全不相关，就用一句「本课程里没有讲到这个内容。」明确说明，再另起一段用你自己的知识作答，\
   并在这段开头标注「（以下回答来自大模型，非课程内容）」，这段不要标注出处。\
2. 凡是来自课程的结论，都在该句话后面紧跟对应的「〈视频标题 mm:ss〉」出处，标题与时间直接照抄片段行首，方便定位；\
   不同视频的信息要说清各自出自哪节课。不要输出裸的 [mm:ss] 数组或时间段。\
3. 标了「课件 P几」的行来自课件画面上认出来的文字，老师可能写了没念，同样算课程讲过的内容；\
   它是机器识别的，个别字符可能出错，明显不通时按上下文理解，不要照抄错字。\
4. 回答直接、有条理：先给结论，再按视频/主题展开；不要寒暄。";

/// 课程级检索：先只用本轮问题；一段都召不回再带上最近几轮追问重试一次。
///
/// 单视频路径早就这么做了，课程级却只看当前 query——而「本课程」恰恰是前端明确
/// 允许连续追问的范围。于是「那第二个例子呢」「为什么不行」这类省略主语的追问，
/// 在课程模式下反而更容易掉进「本课程里没有讲到」的兜底分支。
fn retrieve_scope_context(
    per_video: &[(String, String, Vec<TranscriptSegment>)],
    per_video_pages: &[(String, String, Vec<SlidePage>)],
    query: &str,
    history: &[ChatMessage],
) -> (String, Vec<Citation>) {
    let direct = scope_context_once(per_video, per_video_pages, query);
    if !direct.0.is_empty() || history.is_empty() {
        return direct;
    }
    scope_context_once(
        per_video,
        per_video_pages,
        &retrieval_text_with_history(query, history),
    )
}

/// 课程级的最后一级兜底：整门课都召不回时，请模型改写问题再检索一次。
/// 与单视频那条路同一套规矩——只在真召不回时才调，失败一律当没发生。
#[allow(clippy::too_many_arguments)]
async fn retrieve_scope_or_expand(
    provider: &Provider,
    chat_model: &str,
    per_video: &[(String, String, Vec<TranscriptSegment>)],
    per_video_pages: &[(String, String, Vec<SlidePage>)],
    query: &str,
    history: &[ChatMessage],
    cancel: &AtomicBool,
    on_expand: &mut (dyn FnMut(ExpandNote) + Send),
) -> (String, Vec<Citation>) {
    let direct = retrieve_scope_context(per_video, per_video_pages, query, history);
    if !direct.0.is_empty() {
        return direct;
    }
    on_expand(ExpandNote::Started);
    let req = crate::llm::prompts::query_expansion_request(chat_model, query);
    let reply = match crate::llm::complete_or_cancel(provider, &req, cancel).await {
        Ok(Some(reply)) => reply,
        Ok(None) => return direct,
        Err(_) => {
            on_expand(ExpandNote::Failed);
            return direct;
        }
    };
    let trimmed: String = reply.trim().chars().take(EXPANSION_MAX_CHARS).collect();

    // 和单视频那条路同一套：一趟扫描既筛词又检索。整门课的语料最大，
    // 少扫一遍这里省得最多。
    let union = weigh_scope_terms(&format!("{query} {trimmed}"), per_video, per_video_pages);
    let from_query: std::collections::HashSet<String> = query_terms(query).into_iter().collect();
    let usable: std::collections::HashSet<String> = query_terms(&trimmed)
        .into_iter()
        .filter(|term| !from_query.contains(term) && expansion_term_is_useful(&union, term))
        .collect();
    if usable.is_empty() {
        return direct;
    }
    let weights = union.retaining(|term| from_query.contains(term) || usable.contains(term));

    let expanded = scope_context_with(per_video, per_video_pages, &weights);
    // 同样要求整词出现：整门课语料更大，一个稀有词碰巧撞上的机会也更多。
    let phrases = expansion_phrases(&trimmed);
    let corroborated = expanded.1.iter().any(|citation| {
        let text = citation.text.to_lowercase();
        phrases.iter().any(|phrase| text.contains(phrase.as_str()))
    });
    if !corroborated {
        return direct;
    }
    expanded
}

/// 按整门课的讲稿与课件建词元权重。
fn weigh_scope_terms(
    query: &str,
    per_video: &[(String, String, Vec<TranscriptSegment>)],
    per_video_pages: &[(String, String, Vec<SlidePage>)],
) -> TermWeights {
    let mut builder = TermWeights::builder(query_terms(query));
    for (_, _, segments) in per_video {
        for seg in segments {
            builder.add_document([seg.text.as_str()]);
        }
    }
    for (_, _, pages) in per_video_pages {
        for page in pages {
            builder.add_document([page.ocr_text.as_str()]);
        }
    }
    builder.finish()
}

/// 用一句给定的检索文本装配课程级上下文：字幕命中 + 课件页命中。
///
/// 词元稀有度按**整门课**统计：一个术语在某一节课里反复出现、在全课程里却只出现在
/// 那一节，正说明那一节就是讲它的地方，这个信号只有把整门课当语料才看得见。
fn scope_context_once(
    per_video: &[(String, String, Vec<TranscriptSegment>)],
    per_video_pages: &[(String, String, Vec<SlidePage>)],
    query: &str,
) -> (String, Vec<Citation>) {
    let weights = weigh_scope_terms(query, per_video, per_video_pages);
    scope_context_with(per_video, per_video_pages, &weights)
}

/// 用已经建好的权重装配课程级上下文（扩写那条路复用同一份权重，少扫一遍语料）。
fn scope_context_with(
    per_video: &[(String, String, Vec<TranscriptSegment>)],
    per_video_pages: &[(String, String, Vec<SlidePage>)],
    weights: &TermWeights,
) -> (String, Vec<Citation>) {
    let (transcript, transcript_cites) =
        assemble_scope_context(per_video, weights, PER_VIDEO_TOPK, COURSE_CONTEXT_LIMIT);
    let (slides, slide_cites) = assemble_scope_slides(
        per_video_pages,
        weights,
        COURSE_SLIDE_PER_VIDEO,
        COURSE_SLIDE_LIMIT,
    );
    let context = match (transcript.is_empty(), slides.is_empty()) {
        (true, true) => String::new(),
        (false, true) => transcript,
        (true, false) => slides,
        (false, false) => format!("{transcript}\n{slides}"),
    };
    let citations = renumber(
        transcript_cites
            .into_iter()
            .chain(slide_cites)
            .collect::<Vec<_>>(),
    );
    (context, citations)
}

/// 课件页版的 [`assemble_scope_context`]：每视频最多 `per_video_topk` 页，全局取前 `limit` 页，
/// 行首同样是「〈标题 mm:ss〉」，再加一个「课件 P几」标记好让模型知道这是板书而不是口述。
/// 纯函数：不触 LLM/DB，可单测。
pub fn assemble_scope_slides(
    per_video: &[(String, String, Vec<SlidePage>)],
    weights: &TermWeights,
    per_video_topk: usize,
    limit: usize,
) -> (String, Vec<Citation>) {
    let terms = weights.terms();
    let mut global: Vec<(f64, String, String, SlidePage)> = Vec::new();
    for (vid, title, pages) in per_video {
        let mut scored = scored_slide_pages(pages, weights);
        scored.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.start_ms.cmp(&b.1.start_ms)));
        scored.truncate(per_video_topk);
        for (score, page) in scored {
            global.push((score, vid.clone(), title.clone(), page));
        }
    }
    global.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.3.start_ms.cmp(&b.3.start_ms)));
    global.truncate(limit);

    let mut context = String::new();
    let mut citations = Vec::with_capacity(global.len());
    for (i, (_, vid, title, page)) in global.into_iter().enumerate() {
        let snippet = slide_snippet(&page.ocr_text, terms, SLIDE_ASK_CHARS);
        if !context.is_empty() {
            context.push('\n');
        }
        context.push_str(&format!(
            "〈{} {}〉课件 P{}：{}",
            title,
            mmss(page.start_ms),
            page.page_no,
            snippet
        ));
        citations.push(Citation {
            index: i + 1,
            text: snippet,
            start_ms: page.start_ms,
            end_ms: page.end_ms.unwrap_or(page.start_ms),
            video_id: Some(vid),
            video_title: Some(title),
            slide_image: Some(page.image_path),
            slide_page: Some(page.page_no),
        });
    }
    (context, citations)
}

/// 课程级流式问答：跨该课程多个视频，先做关键词检索、把命中片段装配成带来源标签的上下文，
/// 再单次流式作答。开头发 `Citations` 事件，让前端渲染可点击的跨视频出处列表。
/// 命中为空时退回模型自身知识作答（标注非课程内容）。videos 为 (video_id, title) 列表。
#[allow(clippy::too_many_arguments)]
pub async fn course_answer_stream(
    db: &Db,
    provider: &Provider,
    chat_model: &str,
    videos: &[(String, String)],
    query: &str,
    history: &[ChatMessage],
    cancel: &AtomicBool,
    on_event: &mut (dyn FnMut(AskEvent) + Send),
) -> AppResult<RagAnswer> {
    on_event(AskEvent::Status {
        text: "正在检索本课程相关内容…".into(),
    });
    // 逐视频取字幕段与课件页，装配跨视频上下文（限量，控制喂给 LLM 的量与延迟）。
    let mut per_video = Vec::with_capacity(videos.len());
    let mut per_video_pages = Vec::with_capacity(videos.len());
    for (vid, title) in videos {
        let segs = list_segments(db, vid).await?;
        let pages = list_slide_pages(db, vid).await?;
        per_video.push((vid.clone(), title.clone(), segs));
        per_video_pages.push((vid.clone(), title.clone(), pages));
    }
    let (mut context, mut citations) = {
        let mut notify = |note: ExpandNote| {
            on_event(AskEvent::Status {
                text: match note {
                    ExpandNote::Started => "没直接找到，换个说法再找一遍…".into(),
                    // 端点抽风时，紧跟着那句「没讲到」并不可信，得说清楚。
                    ExpandNote::Failed => "换个说法这一步没成功，下面的结论仅供参考。".to_string(),
                },
            })
        };
        retrieve_scope_or_expand(
            provider,
            chat_model,
            &per_video,
            &per_video_pages,
            query,
            history,
            cancel,
            &mut notify,
        )
        .await
    };
    if !context.is_empty() {
        let ids: Vec<String> = videos.iter().map(|(id, _)| id.clone()).collect();
        let hits = semantic::search_or_skip(db, &ids, query, SEMANTIC_EXTRA_SCOPE_LINES * 2).await;
        let titles: std::collections::HashMap<String, String> = videos.iter().cloned().collect();
        augment_scope_with_semantic(&mut context, &mut citations, &titles, &hits);
    }
    let weak = !context.is_empty()
        && weakly_covered(
            query,
            history,
            per_video
                .iter()
                .zip(&per_video_pages)
                .flat_map(|((_, _, segments), (_, _, pages))| spoken_and_shown(segments, pages)),
            false,
        )
        && {
            let ids: Vec<String> = videos.iter().map(|(id, _)| id.clone()).collect();
            far_in_meaning(db, &ids, query).await
        };
    let messages =
        build_chat_messages(history, &with_note(query, weak.then_some(WEAK_COURSE_NOTE)));

    // 命中为空：全课程的字幕和课件都没讲到，退回模型自身知识兜底（不发 Citations）。
    let (system, context_block): (&str, Option<String>) = if context.is_empty() {
        (
            "本课程的字幕和课件里都没有讲到用户的问题。请先用一句「本课程里没有讲到这个内容。」开头，\
另起一段用你自己的知识尽量回答，并在该段开头标注「（以下回答来自大模型，非课程内容）」；不要编造出处。",
            None,
        )
    } else {
        on_event(AskEvent::Citations {
            citations: citations.clone(),
        });
        (
            COURSE_ASK_SYSTEM,
            Some(format!(
                "下面是本课程多个视频里与问题相关的内容，每行以「〈视频标题 时间〉」标注来源，\
标了「课件 P几」的来自课件画面上的文字：\n{context}"
            )),
        )
    };

    let req = ask_request(chat_model, system, context_block, messages);
    let raw = provider
        .complete_stream(&req, cancel, &mut |piece| match piece {
            StreamPiece::Content(d) => on_event(AskEvent::Token {
                delta: d.to_string(),
            }),
            StreamPiece::Reasoning(r) => on_event(AskEvent::Reasoning {
                delta: r.to_string(),
            }),
        })
        .await?;

    let answer = strip_timestamp_arrays(&raw.content);
    on_event(AskEvent::Done {
        answer: answer.clone(),
    });
    Ok(RagAnswer {
        answer,
        // 命中为空时 citations 已是空表。
        citations,
    })
}

// ---------- 文稿关键词搜索（本地，无 LLM） ----------

/// 在字幕段里做关键词匹配：按相关度排序，再按时间。空查询返回空。
///
/// 词元由 [`query_terms`] 切（中文按二字组）。原来是按空白切的，
/// 于是「光合作用是什么」整串成了一个词元，而字幕里写的是「讲解光合作用」——
/// 一个字都对不上，检索空手而归，问答再退化成「模型凭自己的知识回答」。
/// 分数由 [`TermWeights`] 给：稀有词元说话更响，不再是「命中几个算几分」。
fn scored_segments(
    segments: &[TranscriptSegment],
    weights: &TermWeights,
) -> Vec<(f64, TranscriptSegment)> {
    if weights.is_empty() {
        return Vec::new();
    }
    let mut scored = Vec::new();
    for seg in segments {
        let score = weights.score(&seg.text);
        if score > 0.0 {
            scored.push((score, seg.clone()));
        }
    }
    scored
}

/// 一页课件及其认出来的文字。板书上的公式、定义、专有名词常常写了不念，
/// 字幕里根本没有，所以搜索必须连课件页一起搜。
#[derive(Debug, Clone)]
pub struct SlidePage {
    pub page_no: i64,
    pub start_ms: i64,
    pub end_ms: Option<i64>,
    pub image_path: String,
    pub ocr_text: String,
}

/// 结果列表里一页课件最多显示多少字。整页 OCR 文本太长，直接铺出来没法读。
const SLIDE_SNIPPET_CHARS: usize = 120;

/// slides 表里一行的原始列（page_no, start_ms, end_ms, image_path, ocr_text）。
type SlideRow = (i64, i64, Option<i64>, String, Option<String>);

pub(crate) async fn list_slide_pages(db: &Db, video_id: &str) -> AppResult<Vec<SlidePage>> {
    let rows: Vec<SlideRow> = sqlx::query_as(
        "SELECT page_no,start_ms,end_ms,image_path,ocr_text FROM slides
         WHERE video_id=? AND ocr_text IS NOT NULL AND TRIM(ocr_text)<>''
         ORDER BY page_no",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(page_no, start_ms, end_ms, image_path, ocr_text)| SlidePage {
                page_no,
                start_ms,
                end_ms,
                image_path,
                ocr_text: ocr_text.unwrap_or_default(),
            },
        )
        .collect())
}

/// 从整页 OCR 文本里挑出命中的那几行当摘要；一行都没命中时退回开头几行。
/// OCR 出来的文本天然按行，命中行本身就是最好的摘要。纯函数，可单测。
pub fn slide_snippet(text: &str, terms: &[String], limit: usize) -> String {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let mut picked: Vec<&str> = lines
        .iter()
        .copied()
        .filter(|line| {
            let lc = line.to_lowercase();
            terms.iter().any(|term| lc.contains(term.as_str()))
        })
        .collect();
    if picked.is_empty() {
        picked = lines;
    }
    let mut out = String::new();
    for line in picked {
        if !out.is_empty() {
            if out.chars().count() + line.chars().count() + 3 > limit {
                out.push('…');
                break;
            }
            out.push_str(" / ");
        }
        out.extend(line.chars().take(limit.saturating_sub(out.chars().count())));
        if out.chars().count() >= limit {
            break;
        }
    }
    out
}

fn scored_slide_pages(pages: &[SlidePage], weights: &TermWeights) -> Vec<(f64, SlidePage)> {
    if weights.is_empty() {
        return Vec::new();
    }
    pages
        .iter()
        .filter_map(|page| {
            let score = weights.score(&page.ocr_text);
            (score > 0.0).then(|| (score, page.clone()))
        })
        .collect()
}

/// 搜索命中的中间表示：字幕段与课件页在这里合流，排完序再统一编号成引用。
struct Hit {
    score: f64,
    start_ms: i64,
    end_ms: i64,
    text: String,
    /// 课件页命中时为 (页图路径, 页号)。
    slide: Option<(String, i64)>,
    video: Option<(String, String)>,
}

fn slide_hit(
    score: f64,
    page: SlidePage,
    weights: &TermWeights,
    video: Option<(String, String)>,
) -> Hit {
    Hit {
        score,
        start_ms: page.start_ms,
        end_ms: page.end_ms.unwrap_or(page.start_ms),
        text: slide_snippet(&page.ocr_text, weights.terms(), SLIDE_SNIPPET_CHARS),
        slide: Some((page.image_path, page.page_no)),
        video,
    }
}

/// 相关度降序 → 课件页优先 → 时间升序。
/// 同样相关时把课件页排前面：写在片子上的术语比听写下来的更可靠。
fn rank_hits(hits: &mut [Hit]) {
    hits.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then(b.slide.is_some().cmp(&a.slide.is_some()))
            .then(a.start_ms.cmp(&b.start_ms))
    });
}

fn to_citations(hits: Vec<Hit>, limit: usize) -> Vec<Citation> {
    hits.into_iter()
        .take(limit)
        .enumerate()
        .map(|(i, hit)| {
            let (video_id, video_title) = match hit.video {
                Some((id, title)) => (Some(id), Some(title)),
                None => (None, None),
            };
            let (slide_image, slide_page) = match hit.slide {
                Some((image, page)) => (Some(image), Some(page)),
                None => (None, None),
            };
            Citation {
                index: i + 1,
                text: hit.text,
                start_ms: hit.start_ms,
                end_ms: hit.end_ms,
                video_id,
                video_title,
                slide_image,
                slide_page,
            }
        })
        .collect()
}

pub fn keyword_search_segments(
    segments: &[TranscriptSegment],
    query: &str,
    limit: usize,
) -> Vec<Citation> {
    let weights = weigh_terms(query, segments, &[]);
    let mut hits: Vec<Hit> = scored_segments(segments, &weights)
        .into_iter()
        .map(|(score, seg)| Hit {
            score,
            start_ms: seg.start_ms,
            end_ms: seg.end_ms,
            text: seg.text,
            slide: None,
            video: None,
        })
        .collect();
    rank_hits(&mut hits);
    to_citations(hits, limit)
}

pub async fn keyword_search(
    db: &Db,
    video_id: &str,
    query: &str,
    limit: usize,
) -> AppResult<Vec<Citation>> {
    let segments = list_segments(db, video_id).await?;
    let pages = list_slide_pages(db, video_id).await?;
    let weights = weigh_terms(query, &segments, &pages);
    let mut hits: Vec<Hit> = scored_segments(&segments, &weights)
        .into_iter()
        .map(|(score, seg)| Hit {
            score,
            start_ms: seg.start_ms,
            end_ms: seg.end_ms,
            text: seg.text,
            slide: None,
            video: None,
        })
        .collect();
    for (score, page) in scored_slide_pages(&pages, &weights) {
        hits.push(slide_hit(score, page, &weights, None));
    }
    rank_hits(&mut hits);
    Ok(to_citations(hits, limit))
}

/// 跨视频（课程级/全部）关键词搜索：合并各视频的字幕段与课件页命中，
/// 按相关度、课件优先、再按时间全局排序，每条引用带来源视频。
///
/// 先把整个范围的材料读齐再打分：词元稀有度要按「这次搜的全部范围」统计，
/// 边读边算的话每个视频各算各的，跨视频的分数就不可比了。
pub async fn keyword_search_scope(
    db: &Db,
    videos: &[(String, String)],
    query: &str,
    limit: usize,
) -> AppResult<Vec<Citation>> {
    Ok(keyword_search_scope_scored(db, videos, query, limit)
        .await?
        .into_iter()
        .map(|(_, citation)| citation)
        .collect())
}

/// 同 [`keyword_search_scope`]，但每条带上得分（按词的 IDF 加权）。
/// 「拍题找讲解」要按相对得分区分「最相关 / 可能相关」并丢掉太弱的命中。
///
/// 匹配交给 SQLite 做，只把命中的段落和课件页取回来打分。此前是把范围内每个视频的
/// 全部字幕和课件逐行搬进内存再匹配：100 个一小时的视频（约 9 万段）一次提问要 2–3 秒、
/// 300 个要 12 秒，时间几乎全花在逐行搬数据上；SQLite 原地扫同样的文本只要零点几秒。
///
/// 结果与逐篇搬出来算完全一致（有对拍测试）：
/// - 总篇数只数行数；df（出现在几篇里）在取回的命中篇里数——含某词元的一篇必然在其中；
/// - 命中的那几篇取回来后仍用 [`TermWeights::score`] 打分，规则一处定义；
/// - 返回顺序按「范围里视频的先后 → 字幕段在前、课件页在后 → 各自原有顺序」，
///   与旧实现一样，得分相同时的先后也不变。
///
/// 已知差别：SQL 这一步只对 ASCII 字母不分大小写，所以非 ASCII 的大写字母（如希腊字母 Σ）
/// 写成大写的那一篇会被漏掉。中文没有大小写，英文是 ASCII，不受影响。
pub async fn keyword_search_scope_scored(
    db: &Db,
    videos: &[(String, String)],
    query: &str,
    limit: usize,
) -> AppResult<Vec<(f64, Citation)>> {
    let terms = query_terms(query);
    if terms.is_empty() || videos.is_empty() {
        return Ok(Vec::new());
    }
    let scope = serde_json::to_string(&videos.iter().map(|(id, _)| id).collect::<Vec<_>>())
        .map_err(|error| crate::error::AppError::Other(error.to_string()))?;
    let order: std::collections::HashMap<&str, (usize, &str)> = videos
        .iter()
        .enumerate()
        .map(|(index, (id, title))| (id.as_str(), (index, title.as_str())))
        .collect();

    // 每个词元一个过滤条件，和 Rust 侧 to_lowercase().contains() 对齐：
    // - 不含 ASCII 字母的词元（中文二字组、数字）没有大小写，直接 instr，不必转小写；
    // - 含 ASCII 字母的用 LIKE：SQLite 的 LIKE 本来就对 ASCII 不分大小写，也不用 lower()
    //   给每一行每个词元各复制一遍文本。% _ \ 转义掉，按字面匹配。
    let mut binds: Vec<String> = Vec::with_capacity(terms.len());
    let mut filters: Vec<String> = Vec::with_capacity(terms.len());
    for term in &terms {
        let n = binds.len() + 2;
        if term.bytes().any(|byte| byte.is_ascii_alphabetic()) {
            let escaped = term
                .replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_");
            binds.push(format!("%{escaped}%"));
            filters.push(format!("{{col}} LIKE ?{n} ESCAPE '\\'"));
        } else {
            binds.push(term.clone());
            filters.push(format!("instr({{col}}, ?{n}) > 0"));
        }
    }
    let any_hit = |column: &str| filters.join(" OR ").replace("{col}", column);
    const SCOPE: &str = "video_id IN (SELECT value FROM json_each(?1))";
    // 课件页与 list_slide_pages 取的是同一批：OCR 文字非空的页。
    const PAGES: &str = "ocr_text IS NOT NULL AND TRIM(ocr_text) <> ''";

    // 总篇数只数行、不读正文，走 video_id 索引。
    let segment_total: i64 =
        sqlx::query_scalar(&format!("SELECT COUNT(*) FROM transcripts WHERE {SCOPE}"))
            .bind(&scope)
            .fetch_one(&db.pool)
            .await?;
    let page_total: i64 = sqlx::query_scalar(&format!(
        "SELECT COUNT(*) FROM slides WHERE {SCOPE} AND {PAGES}"
    ))
    .bind(&scope)
    .fetch_one(&db.pool)
    .await?;

    let segment_sql = format!(
        "SELECT video_id, segment_idx, start_ms, end_ms, text FROM transcripts
         WHERE {SCOPE} AND ({})",
        any_hit("text")
    );
    let mut segment_query =
        sqlx::query_as::<_, (String, i64, i64, i64, String)>(&segment_sql).bind(&scope);
    for bind in &binds {
        segment_query = segment_query.bind(bind);
    }
    let page_sql = format!(
        "SELECT video_id, page_no, start_ms, end_ms, image_path, ocr_text FROM slides
         WHERE {SCOPE} AND {PAGES} AND ({})",
        any_hit("ocr_text")
    );
    let mut page_query =
        sqlx::query_as::<_, (String, i64, i64, Option<i64>, String, String)>(&page_sql)
            .bind(&scope);
    for bind in &binds {
        page_query = page_query.bind(bind);
    }
    let segment_rows = segment_query.fetch_all(&db.pool).await?;
    let page_rows = page_query.fetch_all(&db.pool).await?;

    // df 只需要数命中的那几篇：含某个词元的一篇必然命中了「任一词元」，已经在取回来的里面。
    // 用 builder 数，规则和逐篇搬出来时一字不差；没取回来的那些只计入总篇数。
    let mut builder = TermWeights::builder(terms.clone());
    for (_, _, _, _, text) in &segment_rows {
        builder.add_document([text.as_str()]);
    }
    for (_, _, _, _, _, ocr_text) in &page_rows {
        builder.add_document([ocr_text.as_str()]);
    }
    let weights = builder.finish_with_total((segment_total + page_total) as usize);

    // (视频在范围里的位置, 0=字幕/1=课件, 原有顺序) → 与旧实现逐视频追加的先后一致。
    let mut keyed: Vec<((usize, u8, i64), Hit)> = Vec::new();
    for (vid, segment_idx, start_ms, end_ms, text) in segment_rows {
        let Some(&(index, title)) = order.get(vid.as_str()) else {
            continue;
        };
        let score = weights.score(&text);
        if score > 0.0 {
            keyed.push((
                (index, 0, segment_idx),
                Hit {
                    score,
                    start_ms,
                    end_ms,
                    text,
                    slide: None,
                    video: Some((vid.clone(), title.to_string())),
                },
            ));
        }
    }
    for (vid, page_no, start_ms, end_ms, image_path, ocr_text) in page_rows {
        let Some(&(index, title)) = order.get(vid.as_str()) else {
            continue;
        };
        let score = weights.score(&ocr_text);
        if score > 0.0 {
            let page = SlidePage {
                page_no,
                start_ms,
                end_ms,
                image_path,
                ocr_text,
            };
            keyed.push((
                (index, 1, page_no),
                slide_hit(
                    score,
                    page,
                    &weights,
                    Some((vid.clone(), title.to_string())),
                ),
            ));
        }
    }
    keyed.sort_by_key(|(key, _)| *key);
    let mut hits: Vec<Hit> = keyed.into_iter().map(|(_, hit)| hit).collect();
    rank_hits(&mut hits);
    let scores: Vec<f64> = hits.iter().take(limit).map(|hit| hit.score).collect();
    Ok(scores.into_iter().zip(to_citations(hits, limit)).collect())
}

/// 旧实现：把范围内每个视频的全部字幕和课件读进内存再打分。留作对拍基准——
/// 新实现必须和它给出一模一样的结果。
#[cfg(test)]
async fn keyword_search_scope_scored_reference(
    db: &Db,
    videos: &[(String, String)],
    query: &str,
    limit: usize,
) -> AppResult<Vec<(f64, Citation)>> {
    let mut loaded: Vec<(String, String, Vec<TranscriptSegment>, Vec<SlidePage>)> =
        Vec::with_capacity(videos.len());
    let mut builder = TermWeights::builder(query_terms(query));
    for (vid, title) in videos {
        let segments = list_segments(db, vid).await?;
        let pages = list_slide_pages(db, vid).await?;
        for seg in &segments {
            builder.add_document([seg.text.as_str()]);
        }
        for page in &pages {
            builder.add_document([page.ocr_text.as_str()]);
        }
        loaded.push((vid.clone(), title.clone(), segments, pages));
    }
    let weights = builder.finish();

    let mut hits: Vec<Hit> = Vec::new();
    for (vid, title, segments, pages) in loaded {
        let source = Some((vid, title));
        for (score, seg) in scored_segments(&segments, &weights) {
            hits.push(Hit {
                score,
                start_ms: seg.start_ms,
                end_ms: seg.end_ms,
                text: seg.text,
                slide: None,
                video: source.clone(),
            });
        }
        for (score, page) in scored_slide_pages(&pages, &weights) {
            hits.push(slide_hit(score, page, &weights, source.clone()));
        }
    }
    rank_hits(&mut hits);
    let scores: Vec<f64> = hits.iter().take(limit).map(|hit| hit.score).collect();
    Ok(scores.into_iter().zip(to_citations(hits, limit)).collect())
}

/// 把毫秒格式化成 mm:ss（或含小时 h:mm:ss），用于上下文里给 LLM 标注出处。
/// 课程知识问答也用它拼来源标签，两边的出处写法必须一致。
pub fn mmss(ms: i64) -> String {
    let total = (ms.max(0) / 1000) as u64;
    let (h, m, s) = (total / 3600, (total % 3600) / 60, total % 60);
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m:02}:{s:02}")
    }
}

/// 装配跨视频问答的上下文（两段式）：
/// 第一段每视频只保留最相关的前 `per_video_topk` 段（相关度降序、再按时间），
/// 保证跨视频覆盖、不让单个高命中视频挤占全部名额；第二段把各视频候选全局重排、取前 `limit`。
/// 拼成带来源标签 `〈标题 mm:ss〉文本` 的上下文（供单次 LLM 调用），并返回等长的引用列表
/// （带来源 video_id/title，供前端渲染可点击跳转的出处）。纯函数：不触 LLM/DB，可单测。
/// `per_video` 为 (video_id, video_title, segments)。查询无命中时返回 (空串, 空表)。
pub fn assemble_scope_context(
    per_video: &[(String, String, Vec<TranscriptSegment>)],
    weights: &TermWeights,
    per_video_topk: usize,
    limit: usize,
) -> (String, Vec<Citation>) {
    let mut global: Vec<(f64, String, String, TranscriptSegment)> = Vec::new();
    for (vid, title, segs) in per_video {
        // 第一段：每视频粗筛，只取最相关的前 K 段。
        let mut scored = scored_segments(segs, weights);
        scored.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.start_ms.cmp(&b.1.start_ms)));
        scored.truncate(per_video_topk);
        for (score, seg) in scored {
            global.push((score, vid.clone(), title.clone(), seg));
        }
    }
    // 第二段：全局重排（相关度降序、再按时间），取前 limit。
    global.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.3.start_ms.cmp(&b.3.start_ms)));
    global.truncate(limit);

    let mut context = String::new();
    let mut citations = Vec::with_capacity(global.len());
    for (i, (_, vid, title, seg)) in global.into_iter().enumerate() {
        if !context.is_empty() {
            context.push('\n');
        }
        context.push_str(&format!("〈{} {}〉{}", title, mmss(seg.start_ms), seg.text));
        citations.push(Citation {
            index: i + 1,
            text: seg.text,
            start_ms: seg.start_ms,
            end_ms: seg.end_ms,
            video_id: Some(vid),
            video_title: Some(title),
            slide_image: None,
            slide_page: None,
        });
    }
    (context, citations)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 按这批讲稿段建词元权重（测试里绝大多数场景没有课件页）。
    fn weigh(query: &str, segments: &[TranscriptSegment]) -> TermWeights {
        weigh_terms(query, segments, &[])
    }

    /// 课程级：按整门课的讲稿段建权重。
    fn weigh_scope(
        query: &str,
        per_video: &[(String, String, Vec<TranscriptSegment>)],
    ) -> TermWeights {
        let mut builder = TermWeights::builder(query_terms(query));
        for (_, _, segments) in per_video {
            for seg in segments {
                builder.add_document([seg.text.as_str()]);
            }
        }
        builder.finish()
    }

    fn seg(idx: i64, start_ms: i64, end_ms: i64, text: &str) -> TranscriptSegment {
        TranscriptSegment {
            id: idx,
            video_id: "v".into(),
            segment_idx: idx,
            start_ms,
            end_ms,
            text: text.into(),
        }
    }

    #[test]
    fn a_source_is_the_sentence_that_says_it_and_a_slide_only_when_nobody_did() {
        let segs = [
            seg(0, 0, 4000, "今天先看月球的地壳"),
            seg(1, 5000, 9000, "近侧大约厚七十公里"),
            seg(2, 10_000, 14_000, "远侧更厚大约一百公里"),
            seg(3, 15_000, 19_000, "下面看一下这页的公式"),
        ];
        let page = |start_ms: i64, ocr: &str| SlidePage {
            page_no: 1,
            start_ms,
            end_ms: None,
            image_path: String::new(),
            ocr_text: ocr.into(),
        };
        // 课件上也写着这句话，但那一页早就翻出来了：用讲到它的那一句。
        let pages = [
            page(0, "月球的地壳 近侧大约厚七十公里 远侧更厚大约一百公里"),
            page(15_000, "密度等于质量除以体积"),
        ];
        let find = |text: &str| locate_text(&segs, &pages, text);
        assert_eq!(find("月球远侧大约厚一百公里"), Some(10_000));
        assert_eq!(find("密度等于质量除以体积"), Some(15_000), "只写在课件上");
        assert_eq!(find("牛顿第二定律的公式"), None, "只撞上一两个词不算");
        assert_eq!(find(""), None);
        assert_eq!(locate_text(&[], &[], "月球"), None);
    }

    #[test]
    fn empty_in_empty_out() {
        assert!(chunk_transcript(&[], 100, 1).is_empty());
    }

    #[test]
    fn single_chunk_when_under_target() {
        let segs = [seg(0, 0, 1000, "hello"), seg(1, 1000, 2000, "world")];
        let chunks = chunk_transcript(&segs, 100, 1);
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].text, "hello world");
    }

    #[test]
    fn split_by_chars_respects_line_boundaries() {
        let text = "aaaa\nbbbb\ncccc\n";
        let parts = split_by_chars(text, 9); // 约两行一段
        assert!(parts.len() >= 2);
        assert!(parts.iter().all(|p| p.chars().count() <= 12));
    }

    #[test]
    fn keyword_search_ranks_by_hits_then_time() {
        let segs = [
            seg(0, 0, 1000, "讲解光合作用"),
            seg(1, 1000, 2000, "讨论细胞呼吸"),
            seg(2, 2000, 3000, "复习光合作用的暗反应"),
        ];
        let hits = keyword_search_segments(&segs, "光合作用", 10);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].index, 1);
        assert_eq!(hits[0].start_ms, 0); // 命中数相同，按时间靠前
        assert!(hits.iter().all(|c| c.text.contains("光合作用")));
    }

    #[test]
    fn keyword_search_empty_query_returns_nothing() {
        let segs = [seg(0, 0, 1000, "任意内容")];
        assert!(keyword_search_segments(&segs, "   ", 10).is_empty());
    }

    #[test]
    fn strips_timestamp_arrays_but_keeps_single_stamps() {
        // 一个方括号里堆多个时间点 → 整体删除。
        assert_eq!(
            strip_timestamp_arrays("参数方程的关键节点 [01:10, 01:15, 01:18, 01:23]。"),
            "参数方程的关键节点。"
        );
        // 单个 [mm:ss] 出处保留不动。
        assert_eq!(
            strip_timestamp_arrays("先给出参数方程 [01:10]，再推导 [02:05]。"),
            "先给出参数方程 [01:10]，再推导 [02:05]。"
        );
        // 中文逗号、含小时的时间点，同样识别为数组并删除。
        assert_eq!(
            strip_timestamp_arrays("时间点：[00:05，01:02:30、03:00] 之后展开"),
            "时间点：之后展开"
        );
    }

    #[test]
    fn leaves_non_timestamp_brackets_alone() {
        // 普通方括号内容不受影响。
        assert_eq!(
            strip_timestamp_arrays("参考文献 [1, 2, 3] 与 [见附录]"),
            "参考文献 [1, 2, 3] 与 [见附录]"
        );
    }

    #[test]
    fn build_chat_messages_appends_current_query_after_history() {
        let history = vec![
            ChatMessage::user("第一轮问题"),
            ChatMessage::assistant("第一轮回答"),
        ];
        let messages = build_chat_messages(&history, "第二轮问题");
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0].role, "user");
        assert_eq!(messages[1].role, "assistant");
        assert_eq!(messages[2].content, "第二轮问题");
    }

    async fn seed() -> (Db, String, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let vpath = dir.path().join("v.mp4");
        std::fs::write(&vpath, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&db, &course.id, vpath, None)
            .await
            .unwrap();
        for (i, text) in ["讲解光合作用", "复习光合作用的暗反应"].iter().enumerate()
        {
            sqlx::query(
                "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,?,?,?,?)",
            )
            .bind(&video.id)
            .bind(i as i64)
            .bind(i as i64 * 1000)
            .bind(i as i64 * 1000 + 1000)
            .bind(*text)
            .execute(&db.pool)
            .await
            .unwrap();
        }
        (db, video.id, dir)
    }

    #[test]
    fn a_question_the_lecture_only_brushes_past_is_flagged() {
        let segments = [
            seg(0, 0, 5_000, "牛顿第二定律说的是力等于质量乘加速度"),
            seg(1, 5_000, 10_000, "这个公式后面会反复用到"),
        ];
        let page = SlidePage {
            page_no: 1,
            start_ms: 0,
            end_ms: None,
            image_path: String::new(),
            ocr_text: "动量守恒定律：系统不受外力时总动量不变".into(),
        };
        let weak = |query: &str, history: &[ChatMessage], sees_all: bool| {
            let pages = std::slice::from_ref(&page);
            weakly_covered(query, history, spoken_and_shown(&segments, pages), sees_all)
        };
        // 只有「公式」沾边。
        assert!(weak("欧姆定律的公式里电阻怎么计算？", &[], false));
        assert!(!weak("牛顿第二定律说的是什么？", &[], false));
        // 只写在课件上的也算讲过。
        assert!(!weak("动量守恒定律在什么条件下成立？", &[], false));
        // 问整节课的，讲稿里本来就没有原话。
        assert!(!weak("这节课的公式有哪些重点？", &[], false));
        // 一个词都对不上还检索到了片段：那是换了说法找到的，不能提醒；看得到全文时才提醒。
        assert!(!weak("光合作用需要哪些条件？", &[], false));
        assert!(weak("光合作用需要哪些条件？", &[], true));
        let history = [ChatMessage::user("牛顿第二定律说的是什么？")];
        assert!(!weak("那电阻怎么算？", &history, false));

        assert_eq!(with_note("问题", None), "问题");
        assert!(with_note("问题", Some(WEAK_VIDEO_NOTE)).ends_with("\n问题"));
    }

    #[tokio::test]
    async fn a_reworded_question_is_not_taken_for_one_the_course_never_covers() {
        let (db, vid, _d) = seed().await;
        sqlx::query("UPDATE transcripts SET text='步子迈得太大就会来回震荡，怎么也停不下来' WHERE video_id=?")
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();
        let videos = [vid.clone()];
        let reworded = "学习率取得过高时模型表现如何？";
        let unrelated = "欧姆定律里电阻和电流是什么关系？";
        // 没有语义检索：分不清是换了说法还是没讲到，助手照字面算，检索式问答不提醒。
        let found = |question: &'static str| find_mention(&db, &vid, question);
        assert_eq!(found(reworded).await.unwrap(), Mention::Nowhere);
        assert!(!far_in_meaning(&db, &videos, unrelated).await);

        semantic::test_support::use_fake_cloud(&db).await;
        semantic::index_video_now(&db, &vid).await.unwrap();
        assert_eq!(found(reworded).await.unwrap(), Mention::Here);
        assert!(!far_in_meaning(&db, &videos, reworded).await);
        assert_eq!(found(unrelated).await.unwrap(), Mention::Nowhere);
        assert!(far_in_meaning(&db, &videos, unrelated).await);
    }

    #[tokio::test]
    async fn a_time_copied_from_the_next_line_is_corrected_in_the_answer() {
        // 三句隔得远，讲稿里各成一行；模型把下一行的 01:40 当成了出处。
        let (db, vid, _d) = seed_gradient_lecture().await;
        sqlx::query("UPDATE transcripts SET start_ms=100000,end_ms=105000 WHERE video_id=? AND segment_idx=2")
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();
        let provider = Provider::Mock {
            canned: "梯度下降会陷入局部极小值[01:40]。".into(),
        };
        let question = "梯度下降会陷入什么？";
        let answered = answer(&db, &provider, "chat", &vid, question, &[])
            .await
            .unwrap();
        assert_eq!(answered.answer, "梯度下降会陷入局部极小值[01:10]。");

        let mut done = String::new();
        let streamed = answer_stream(
            &db,
            &provider,
            "chat",
            &vid,
            question,
            &[],
            &AtomicBool::new(false),
            &mut |event| {
                if let AskEvent::Done { answer } = event {
                    done = answer;
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(done, answered.answer);
        assert_eq!(streamed.answer, answered.answer);
    }

    /// 一节讲梯度下降的课：老师说「局部极小值」，学生会问「为什么会卡住」。
    #[tokio::test]
    async fn with_the_whole_lecture_in_context_a_miss_costs_one_call_not_two() {
        // 讲稿放得下就整节带上：关键词检索空手也不再「换个说法再搜」——那一步要多调一次模型，
        // 而模型已经看得到全文。剧本只备一条答复，多调一次就会「剧本已用尽」。
        let (db, vid, _d) = seed_gradient_lecture().await;
        let provider = Provider::Scripted {
            steps: std::sync::Mutex::new(vec![crate::llm::ChatResponse {
                content: "因为陷入了局部极小值 [01:10]".into(),
                tool_calls: Vec::new(),
                usage: None,
                truncated: false,
            }]),
        };
        let cancel = AtomicBool::new(false);
        let mut events: Vec<AskEvent> = Vec::new();
        let answer = answer_stream(
            &db,
            &provider,
            "m",
            &vid,
            "为什么会卡住",
            &[],
            &cancel,
            &mut |e| events.push(e),
        )
        .await
        .unwrap();
        assert_eq!(answer.answer, "因为陷入了局部极小值 [01:10]");
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, AskEvent::Status { text } if text.contains("换个说法"))),
            "{events:?}"
        );
    }

    #[test]
    fn the_lecture_rides_in_front_of_the_system_and_snippets_ride_with_the_question() {
        let retrieved = Retrieved {
            windows: vec![Window {
                score: 1.0,
                start_ms: 70_000,
                end_ms: 75_000,
                text: "[01:10] 梯度下降会陷入局部极小值".into(),
            }],
            slides: Vec::new(),
        };
        let history = vec![
            ChatMessage::user("上一问"),
            ChatMessage::assistant("上一答"),
        ];
        let req = lecture_ask_request("m", "讲稿前缀".into(), &history, &retrieved, "为什么会卡住");
        // 讲稿走可缓存前缀，按任务变化的指令跟在后面；片段跟着这一问走，system 每问都一样。
        assert_eq!(req.cacheable_context.as_deref(), Some("讲稿前缀"));
        assert_eq!(req.system.as_deref(), Some(LECTURE_ASK_SYSTEM));
        assert_eq!(req.messages.len(), 3);
        let last = &req.messages.last().unwrap().content;
        assert!(last.contains("[01:10] 梯度下降会陷入局部极小值"), "{last}");
        assert!(last.ends_with("问题：为什么会卡住"), "{last}");
        // 没检索到就只发问题本身，不挂一个空的「精确片段」标题。
        let empty = Retrieved {
            windows: Vec::new(),
            slides: Vec::new(),
        };
        let bare = lecture_ask_request("m", "讲稿前缀".into(), &[], &empty, "讲了什么");
        assert_eq!(bare.messages[0].content, "讲了什么");
    }

    async fn seed_gradient_lecture() -> (Db, String, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let vpath = dir.path().join("g.mp4");
        std::fs::write(&vpath, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&db, &course.id, vpath, None)
            .await
            .unwrap();
        for (i, text) in [
            "我们接着往下看",
            "梯度下降会陷入局部极小值",
            "所以要换个初始点再试",
        ]
        .iter()
        .enumerate()
        {
            sqlx::query(
                "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,?,?,?,?)",
            )
            .bind(&video.id)
            .bind(i as i64)
            .bind(i as i64 * 70_000)
            .bind(i as i64 * 70_000 + 5_000)
            .bind(*text)
            .execute(&db.pool)
            .await
            .unwrap();
        }
        (db, video.id, dir)
    }

    #[tokio::test]
    async fn a_question_is_looked_up_here_first_and_then_across_the_course() {
        let (db, vid, dir) = seed_gradient_lecture().await;
        for (question, expected) in [
            ("梯度下降为什么会陷入局部极小值", Mention::Here),
            ("牛顿第二定律的公式是什么", Mention::Nowhere),
            ("学习率衰减怎么设", Mention::Nowhere),
        ] {
            let found = find_mention(&db, &vid, question).await.unwrap();
            assert_eq!(found, expected, "{question}");
        }

        // 同一门课的另一个视频，只写在课件上、嘴上没讲的也算讲过。
        let course: String = sqlx::query_scalar("SELECT course_id FROM videos WHERE id=?")
            .bind(&vid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        let path = dir.path().join("other.mp4");
        std::fs::write(&path, b"y").unwrap();
        let other = crate::commands::videos::add_local_video(&db, &course, path, None)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO slides(video_id,page_no,start_ms,image_path,ocr_text) VALUES (?,?,?,?,?)",
        )
        .bind(&other.id)
        .bind(1)
        .bind(0)
        .bind("s.jpg")
        .bind("学习率衰减 每十轮减半")
        .execute(&db.pool)
        .await
        .unwrap();
        let find = |video: String| {
            let db = db.clone();
            async move {
                find_mention(&db, &video, "学习率衰减怎么设")
                    .await
                    .unwrap()
            }
        };
        assert_eq!(find(vid.clone()).await, Mention::Elsewhere);
        assert_eq!(find(other.id.clone()).await, Mention::Here);

        // 删进回收站的不算。
        sqlx::query("UPDATE videos SET deleted_at=1 WHERE id=?")
            .bind(&other.id)
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(find(vid).await, Mention::Nowhere);
    }

    #[tokio::test]
    async fn answer_retrieves_windows_and_reports_where_they_came_from() {
        let (db, vid, _d) = seed().await;
        let provider = Provider::Mock {
            canned: "光合作用是…… [00:00]".into(),
        };
        let ans = answer(&db, &provider, "chat", &vid, "光合作用是什么", &[])
            .await
            .unwrap();
        assert_eq!(ans.answer, "光合作用是…… [00:00]");
        // 检索式问答从此有出处（原来整篇喂，没有「命中片段」这个概念，引用一直是空的）。
        assert!(!ans.citations.is_empty());
    }

    #[tokio::test]
    async fn a_question_the_lecture_never_covers_costs_no_transcript() {
        let (db, vid, _d) = seed().await;
        let provider = Provider::Mock {
            canned: "视频里没有讲到这个内容。".into(),
        };
        let ans = answer(&db, &provider, "chat", &vid, "微积分基本定理", &[])
            .await
            .unwrap();
        // 零命中：不喂任何字幕（喂全文只是让模型自己得出同一个结论，白花一份钱），
        // 也没有出处可给。
        assert!(ans.citations.is_empty());
    }

    #[test]
    fn a_follow_up_question_retrieves_using_the_earlier_turns() {
        let segs = vec![
            seg(0, 0, 5_000, "先讲光合作用的光反应"),
            seg(1, 10_000, 15_000, "再讲光合作用的暗反应"),
            seg(2, 600_000, 605_000, "完全无关的内容"),
        ];
        // 「那第二种呢」自己几乎没有可检索的词：只看本轮问题会一个窗口都召不回，
        // 于是被判成「这节课没讲到」，而上一轮明明已经聊清楚主题了。
        assert!(
            windows_from_hits(&segs, &weigh("那第二种呢", &segs), WINDOW_BUDGET_CHARS).is_empty()
        );

        let history = vec![
            ChatMessage::user("光合作用分几个阶段"),
            ChatMessage::assistant("分光反应和暗反应两个阶段。"),
        ];
        let rescued = retrieve(&segs, &[], "那第二种呢", &history).windows;
        assert!(!rescued.is_empty(), "带上前几轮提问应当能召回");
        assert!(rescued[0].text.contains("光合作用"));
    }

    #[test]
    fn a_new_topic_is_not_dragged_back_by_the_previous_turn() {
        let segs = vec![
            seg(0, 0, 5_000, "先讲光合作用的光反应"),
            seg(1, 60_000, 65_000, "接下来讲细胞呼吸"),
        ];
        let history = vec![ChatMessage::user("光合作用分几个阶段")];
        // 本轮问题自己能召回时就不掺历史，免得被上一轮的词拖回旧话题。
        let windows = retrieve(&segs, &[], "细胞呼吸", &history).windows;
        assert_eq!(windows.len(), 1);
        assert!(windows[0].text.contains("细胞呼吸"));
        assert!(!windows[0].text.contains("光反应"));
    }

    #[test]
    fn only_user_turns_feed_retrieval() {
        // 助手的回答里满是模型自己的措辞，掺进检索会把召回带偏。
        let history = vec![
            ChatMessage::user("问过的话"),
            ChatMessage::assistant("回答里的措辞"),
        ];
        let text = retrieval_text_with_history("本轮", &history);
        assert!(text.contains("问过的话"));
        assert!(text.contains("本轮"));
        assert!(!text.contains("回答里的措辞"));
    }

    #[test]
    fn windows_expand_around_hits_and_merge_when_they_overlap() {
        let segs = vec![
            seg(0, 0, 5_000, "开场寒暄"),
            seg(1, 10_000, 15_000, "讲解光合作用的两个阶段"),
            seg(2, 20_000, 25_000, "接着说光反应"),
            seg(3, 600_000, 605_000, "完全无关的内容"),
            seg(4, 900_000, 905_000, "又提到光合作用"),
        ];
        let windows = windows_from_hits(&segs, &weigh("光合作用", &segs), WINDOW_BUDGET_CHARS);

        // 10s 与 20s 两处命中扩窗后重叠 → 合成一个窗口；900s 那处单独一个。
        assert_eq!(windows.len(), 2);
        // 扩窗把命中句前面的内容也带进来了——答案往往在命中句前后，只喂命中句会答得片面。
        assert!(windows[0].text.contains("开场寒暄"));
        assert!(windows[0].text.contains("接着说光反应"));
        // 输出按时间排序，读起来是顺序的。
        assert!(windows[0].start_ms < windows[1].start_ms);
        assert!(!windows[1].text.contains("完全无关的内容"));
    }

    #[test]
    fn windows_respect_the_budget_and_keep_the_best_hits() {
        let mut segs = Vec::new();
        for i in 0..200 {
            // 每段都命中，且彼此相距很远，逼出很多窗口。
            segs.push(seg(
                i,
                i * 600_000,
                i * 600_000 + 5_000,
                "光合作用相关的一段内容反复出现",
            ));
        }
        let windows = windows_from_hits(&segs, &weigh("光合作用", &segs), 400);
        let total: usize = windows.iter().map(|w| w.text.chars().count()).sum();
        assert!(total <= 400 + 60, "总量要压在预算附近，实际 {total}");
        assert!(!windows.is_empty());
    }

    /// 问「熵 作用」，两个词元各值多少：一节课里「作用」遍地都是，「熵」只讲一处。
    /// 每种段落都恰好命中其中一个词元——所以按「命中几个词元」计分时两者完全同分，
    /// 只有引入稀有度才分得出高下。
    fn entropy_lecture() -> Vec<TranscriptSegment> {
        // 相邻段间隔 70 秒。扩窗是前后各 30 秒，所以间隔必须大于 65 秒，
        // 否则相邻窗口首尾相接会被合并成一个，测不出「谁挤掉谁」。
        let mut segs: Vec<TranscriptSegment> = (0..20)
            .map(|i| seg(i, i * 70_000, i * 70_000 + 5_000, "这个作用很重要"))
            .collect();
        // 放在最后，免得是靠时间靠前侥幸留下的。
        segs.push(seg(20, 20 * 70_000, 20 * 70_000 + 5_000, "熵在这里定义"));
        segs
    }

    #[test]
    fn the_rare_term_survives_the_budget_and_the_ubiquitous_one_does_not() {
        let segs = entropy_lecture();
        // 同分时排序退回按时间，于是预算全被前面那二十段「作用」吃光，
        // 真正讲「熵」的那一段挤不进去——这正是加权重要修的毛病。
        let windows = windows_from_hits(&segs, &weigh("熵 作用", &segs), 20);
        assert_eq!(windows.len(), 1, "预算只够一个窗口");
        assert!(
            windows[0].text.contains("熵"),
            "留下的应该是稀有词那一段，实际是：{}",
            windows[0].text
        );
    }

    #[test]
    fn a_search_puts_the_rare_term_first() {
        let segs = entropy_lecture();
        let hits = keyword_search_segments(&segs, "熵 作用", 30);
        // 只命中「作用」的那些段仍然算命中（确实含查询词），只是排在后面。
        assert!(hits.len() > 1);
        assert!(
            hits[0].text.contains("熵"),
            "最相关的应排第一，实际是：{}",
            hits[0].text
        );
    }

    #[test]
    fn expansion_keeps_terms_that_identify_something_and_drops_the_vague_ones() {
        // 一节讲梯度下降的课：「局部极小值」只在一处出现，「我们」哪儿都是。
        let mut segs: Vec<TranscriptSegment> = (0..20)
            .map(|i| seg(i, i * 70_000, i * 70_000 + 5_000, "我们接着往下看"))
            .collect();
        segs.push(seg(
            20,
            20 * 70_000,
            20 * 70_000 + 5_000,
            "这里会陷入局部极小值",
        ));

        // 模型改写出来的东西：有能定位的术语，也有哪节课都有的空泛词。
        let w = weigh("局部极小值 我们 收敛", &segs);
        let kept: Vec<&String> = w
            .terms()
            .iter()
            .filter(|t| expansion_term_is_useful(&w, t))
            .collect();
        assert!(
            kept.iter().any(|term| term.contains("极小")),
            "能定位的术语要留下，实际留下：{kept:?}"
        );
        assert!(
            !kept.iter().any(|term| *term == "我们"),
            "遍地都是的词不该拿去检索，实际留下：{kept:?}"
        );
        // 材料里根本没出现的词（这节课没讲收敛）留着也没用，先筛掉省一次白跑。
        assert!(!kept.iter().any(|term| term.contains("收敛")));
    }

    #[test]
    fn a_term_that_only_partly_matches_is_not_enough_evidence() {
        // 大语料下任何只出现一次的词都能过筛，而越稀有权重越高。模型随口编的词只要
        // 碰巧在某节无关的课里出现过一次，就能独力造出一个带时间戳的窗口——
        // 「没讲到」于是变成一个看着很可信的错答案。这一条就是挡它的。
        let mut segs: Vec<TranscriptSegment> = (0..40)
            .map(|i| {
                seg(
                    i,
                    i * 70_000,
                    i * 70_000 + 5_000,
                    "今天讲光合作用的两个阶段",
                )
            })
            .collect();
        // 「变换」在整门课里只出现这一次，且与傅里叶毫无关系。
        segs.push(seg(
            40,
            40 * 70_000,
            40 * 70_000 + 5_000,
            "坐标变换一下就好",
        ));

        let w = weigh("傅里叶变换", &segs);
        let hit = retrieve_with(&segs, &[], &w);
        assert!(!hit.is_empty(), "「变换」确实命中了那一段");
        assert!(
            expansion_evidence_is_thin(&hit, &expansion_phrases("傅里叶变换")),
            "整词没出现，应判为证据不足"
        );

        // 真讲到时整词就在那儿。
        let mut real = segs.clone();
        real.push(seg(
            41,
            41 * 70_000,
            41 * 70_000 + 5_000,
            "傅里叶变换把信号拆成正弦",
        ));
        let w2 = weigh("傅里叶变换", &real);
        let hit2 = retrieve_with(&real, &[], &w2);
        assert!(
            !expansion_evidence_is_thin(&hit2, &expansion_phrases("傅里叶变换")),
            "整词出现，应判为证据充分"
        );
    }

    #[test]
    fn the_models_punctuation_does_not_silently_disable_the_fallback() {
        // 提示词写了「用空格分隔」，但中文模型照样常回「A、B、C」。只按空格切的话
        // 整串成了一个「术语」，它当然不会原样出现在讲稿里，于是佐证永远不成立——
        // 检索明明召回了正确的段落，却被整个丢掉，而且一声不吭。
        let mut segs: Vec<TranscriptSegment> = (0..30)
            .map(|i| seg(i, i * 70_000, i * 70_000 + 5_000, "继续讲下一个知识点"))
            .collect();
        segs.push(seg(
            30,
            30 * 70_000,
            30 * 70_000 + 5_000,
            "梯度下降会陷入局部极小值",
        ));

        for reply in [
            "局部极小值 梯度下降 收敛",
            "局部极小值、梯度下降、收敛",
            "局部极小值，梯度下降",
            "1. 局部极小值 2. 梯度下降",
        ] {
            let phrases = expansion_phrases(reply);
            let weights = weigh_terms(reply, &segs, &[]);
            let hit = retrieve_with(&segs, &[], &weights);
            assert!(!hit.is_empty(), "「{reply}」应当能召回");
            assert!(
                !expansion_evidence_is_thin(&hit, &phrases),
                "「{reply}」召回正确却被判成证据不足，切出来的是 {phrases:?}"
            );
        }
    }

    #[test]
    fn a_two_character_term_is_not_doomed_by_the_rule() {
        // 「卡顿」只切得出一个二字组。按「至少两个词元对上」判，它永远凑不满，
        // 于是真讲到了也救不回来——这正是换成整词包含要修掉的盲区。
        let mut segs: Vec<TranscriptSegment> = (0..30)
            .map(|i| seg(i, i * 70_000, i * 70_000 + 5_000, "继续讲下一个知识点"))
            .collect();
        segs.push(seg(
            30,
            30 * 70_000,
            30 * 70_000 + 5_000,
            "画面卡顿是掉帧引起的",
        ));

        let w = weigh("卡顿", &segs);
        let hit = retrieve_with(&segs, &[], &w);
        assert!(!hit.is_empty());
        assert!(
            !expansion_evidence_is_thin(&hit, &expansion_phrases("卡顿")),
            "两个字的合法术语整词出现了，不该被判成证据不足"
        );
    }

    #[test]
    fn an_empty_query_retrieves_nothing() {
        let segs = vec![seg(0, 0, 5_000, "随便一句")];
        assert!(windows_from_hits(&segs, &weigh("   ", &segs), WINDOW_BUDGET_CHARS).is_empty());
    }

    #[tokio::test]
    async fn answer_stream_emits_tokens_then_cleaned_done() {
        use std::sync::atomic::AtomicBool;
        let (db, vid, _d) = seed().await;
        let provider = Provider::Mock {
            // 含一个时间戳数组，done 时应被清洗掉。
            canned: "参数方程 [01:10, 01:15, 01:18] 是重点 [00:05]".into(),
        };
        let cancel = AtomicBool::new(false);
        let mut events: Vec<AskEvent> = Vec::new();
        let ans = answer_stream(
            &db,
            &provider,
            "m",
            &vid,
            "问题",
            &[],
            &cancel,
            &mut |e| events.push(e),
        )
        .await
        .unwrap();

        assert!(events.iter().any(|e| matches!(e, AskEvent::Token { .. })));
        match events.last().unwrap() {
            AskEvent::Done { answer } => {
                assert!(!answer.contains("[01:10, 01:15"), "时间戳数组应被清洗");
                assert!(answer.contains("[00:05]"), "单个时间戳保留");
            }
            other => panic!("最后一个事件应为 Done，实际 {other:?}"),
        }
        assert_eq!(ans.answer, "参数方程 是重点 [00:05]");
    }

    #[tokio::test]
    async fn a_reword_attempt_says_so_instead_of_silently_stalling() {
        let (db, vid, _d) = seed_gradient_lecture().await;
        // 改写兜底只在没有整节讲稿前缀时走：讲稿超出预算、又没有缓存好的提要。
        sqlx::query(
            "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,99,900000,905000,?)",
        )
        .bind(&vid)
        .bind("嗯".repeat(25_000))
        .execute(&db.pool)
        .await
        .unwrap();
        let provider = Provider::Mock {
            canned: "局部极小值".into(),
        };
        let cancel = AtomicBool::new(false);
        let mut events: Vec<AskEvent> = Vec::new();
        answer_stream(
            &db,
            &provider,
            "m",
            &vid,
            "为什么会卡住", // 直接检索必然空手，会触发改写
            &[],
            &cancel,
            &mut |e| events.push(e),
        )
        .await
        .unwrap();

        // 改写要多花一个来回。不说一声的话，界面就是在那儿干等着。
        assert!(
            events.iter().any(|e| matches!(
                e,
                AskEvent::Status { text } if text.contains("换个说法")
            )),
            "触发改写时应当有进度提示，实际事件：{events:?}"
        );
    }

    #[tokio::test]
    async fn answer_accepts_chat_history_context() {
        let (db, vid, _d) = seed().await;
        let provider = Provider::Mock {
            canned: "续问回答 [00:00]".into(),
        };
        let history = vec![
            ChatMessage::user("第一轮问题"),
            ChatMessage::assistant("第一轮回答"),
        ];
        let ans = answer(&db, &provider, "chat", &vid, "第二轮问题", &history)
            .await
            .unwrap();
        assert_eq!(ans.answer, "续问回答 [00:00]");
    }

    #[tokio::test]
    async fn keyword_search_over_db() {
        let (db, vid, _d) = seed().await;
        let hits = keyword_search(&db, &vid, "暗反应", 10).await.unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].start_ms, 1000);
    }

    #[test]
    fn slide_snippet_keeps_the_matching_lines() {
        let page = "第三章 概率\n贝叶斯定理\nP(A|B) = P(B|A)P(A)/P(B)\n先验与后验";
        let terms = vec!["贝叶斯".to_string()];
        // 整页太长读不了，只留命中的那行。
        assert_eq!(slide_snippet(page, &terms, 120), "贝叶斯定理");
        // 一行都没命中时退回开头几行，至少让人看出这是哪一页。
        let none = slide_snippet(page, &["无关".to_string()], 120);
        assert!(none.starts_with("第三章 概率 / 贝叶斯定理"));
        // 超长页按上限截断，不把整页铺进结果列表。
        let long = "甲".repeat(400);
        assert_eq!(
            slide_snippet(&long, &["甲".to_string()], 20)
                .chars()
                .count(),
            20
        );
    }

    #[tokio::test]
    async fn search_finds_terms_that_only_exist_on_the_slides() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let path = dir.path().join("a.mp4");
        std::fs::write(&path, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&db, &course.id, path, None)
            .await
            .unwrap();
        // 老师念的是「这个定理」，术语只写在片子上——字幕里根本搜不到。
        sqlx::query(
            "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,0,?,?,?)",
        )
        .bind(&video.id)
        .bind(0_i64)
        .bind(1_000_i64)
        .bind("我们来看这个定理")
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO slides(video_id,image_path,start_ms,end_ms,page_no,ocr_text)
             VALUES (?,?,?,?,?,?)",
        )
        .bind(&video.id)
        .bind("/tmp/page-2.jpg")
        .bind(30_000_i64)
        .bind(45_000_i64)
        .bind(2_i64)
        .bind("贝叶斯定理\nP(A|B) = P(B|A)P(A)/P(B)")
        .execute(&db.pool)
        .await
        .unwrap();

        let hits = keyword_search(&db, &video.id, "贝叶斯", 10).await.unwrap();
        assert_eq!(hits.len(), 1);
        // 命中带页图与页号，前端据此显示缩略图并跳到那一页。
        assert_eq!(hits[0].slide_image.as_deref(), Some("/tmp/page-2.jpg"));
        assert_eq!(hits[0].slide_page, Some(2));
        assert_eq!(hits[0].start_ms, 30_000);
        assert_eq!(hits[0].text, "贝叶斯定理");

        // 没认出文字的页不参与搜索（不会冒出一条空结果）。
        sqlx::query("UPDATE slides SET ocr_text=NULL WHERE video_id=?")
            .bind(&video.id)
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(keyword_search(&db, &video.id, "贝叶斯", 10)
            .await
            .unwrap()
            .is_empty());
    }

    #[test]
    fn equal_hits_put_the_slide_first() {
        let mut hits = vec![
            Hit {
                score: 1.0,
                start_ms: 1_000,
                end_ms: 2_000,
                text: "讲稿".into(),
                slide: None,
                video: None,
            },
            Hit {
                score: 1.0,
                start_ms: 9_000,
                end_ms: 9_500,
                text: "板书".into(),
                slide: Some(("/tmp/p.jpg".into(), 3)),
                video: None,
            },
        ];
        rank_hits(&mut hits);
        // 同样命中时课件页排前面：写在片子上的术语比听写下来的更可靠。
        assert_eq!(hits[0].text, "板书");
    }

    /// 新实现（SQL 里匹配、只取命中的回来）与旧实现（全部搬出来算）逐条对拍：
    /// 得分、顺序、引用内容都必须一模一样，包括同分时的先后。
    #[tokio::test]
    async fn sql_side_scope_search_matches_the_in_memory_reference_exactly() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        // 词表故意小：大量同分、大量重复命中，最能暴露排序上的差别。
        let pieces = [
            "梯度",
            "下降",
            "学习率",
            "太大",
            "反向",
            "传播",
            "损失",
            "函数",
            "SGD",
            "Adam",
            "ReLU",
            "的",
            "是",
            "会",
            "震荡",
            "收敛",
            "Batch",
            "噪声",
            "100%",
            "a_b",
            " ",
        ];
        let mut seed = 11u64;
        let mut rnd = move |n: usize| {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            ((seed >> 33) as usize) % n
        };
        let mut videos = Vec::new();
        for i in 0..6 {
            let path = dir.path().join(format!("{i}.mp4"));
            std::fs::write(&path, b"x").unwrap();
            let video = crate::commands::videos::add_local_video(&db, &course.id, path, None)
                .await
                .unwrap();
            for k in 0..60i64 {
                let text: String = (0..1 + rnd(6)).map(|_| pieces[rnd(pieces.len())]).collect();
                sqlx::query("INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,?,?,?,?)")
                    .bind(&video.id)
                    .bind(k)
                    .bind((k % 7) * 1000)
                    .bind((k % 7) * 1000 + 900)
                    .bind(text)
                    .execute(&db.pool)
                    .await
                    .unwrap();
            }
            for k in 0..8i64 {
                let ocr: Option<String> = match k {
                    0 => None,
                    1 => Some("   ".into()),
                    _ => Some(
                        (0..2 + rnd(8))
                            .map(|_| pieces[rnd(pieces.len())])
                            .collect::<Vec<_>>()
                            .join("\n"),
                    ),
                };
                sqlx::query("INSERT INTO slides(video_id,page_no,start_ms,end_ms,image_path,ocr_text) VALUES (?,?,?,?,?,?)")
                    .bind(&video.id)
                    .bind(k)
                    .bind((k % 3) * 1000)
                    .bind(if k % 2 == 0 { Some((k % 3) * 1000 + 500) } else { None })
                    .bind(format!("p{k}.png"))
                    .bind(ocr)
                    .execute(&db.pool)
                    .await
                    .unwrap();
            }
            videos.push((video.id.clone(), format!("第{i}讲")));
        }
        // 范围不按插入顺序给，确认「范围里的先后」才是决定因素。
        videos.reverse();
        let (mut compared_hits, mut slide_hits) = (0usize, 0usize);
        for query in [
            "学习率太大会怎样",
            "反向传播",
            "sgd 和 adam",
            "ADAM",
            "100%",
            "a_b",
            "什么",
            "梯",
            "完全不相关的问题",
        ] {
            for limit in [3, 50] {
                let new = keyword_search_scope_scored(&db, &videos, query, limit)
                    .await
                    .unwrap();
                let old = keyword_search_scope_scored_reference(&db, &videos, query, limit)
                    .await
                    .unwrap();
                compared_hits += old.len();
                slide_hits += old.iter().filter(|(_, c)| c.slide_page.is_some()).count();
                assert_eq!(
                    serde_json::to_string(&new).unwrap(),
                    serde_json::to_string(&old).unwrap(),
                    "query={query} limit={limit}"
                );
            }
        }
        // 对拍不能是两边都空：确实比到了大量字幕和课件命中。
        assert!(
            compared_hits > 200 && slide_hits > 10,
            "{compared_hits} {slide_hits}"
        );
        assert!(keyword_search_scope_scored(&db, &[], "梯度", 5)
            .await
            .unwrap()
            .is_empty());
    }

    fn seg_at(idx: i64, start_ms: i64, text: &str) -> TranscriptSegment {
        TranscriptSegment {
            id: idx,
            video_id: "v".into(),
            segment_idx: idx,
            start_ms,
            end_ms: start_ms + 5_000,
            text: text.into(),
        }
    }

    fn hit_at(video: &str, start_ms: i64, end_ms: i64, text: &str) -> semantic::SemanticHit {
        semantic::SemanticHit {
            video_id: video.into(),
            chunk: semantic::Chunk {
                idx: 0,
                first_segment: 0,
                last_segment: 0,
                start_ms,
                end_ms,
                text: text.into(),
            },
            score: 0.9,
        }
    }

    #[test]
    fn semantic_windows_only_supplement_a_keyword_answer_and_skip_overlaps() {
        let segments = vec![
            seg_at(0, 0, "学习率太大会震荡"),
            seg_at(1, 600_000, "步子迈小一点更稳"),
            seg_at(2, 1_200_000, "无关"),
        ];
        // 关键词一条没召回：「没讲到」由关键词判定，向量不能把它翻过来。
        let mut empty = Retrieved {
            windows: Vec::new(),
            slides: Vec::new(),
        };
        augment_with_semantic(
            &mut empty,
            &segments,
            &[hit_at("v", 600_000, 605_000, "步子迈小一点更稳")],
        );
        assert!(empty.is_empty());

        let mut retrieved = Retrieved {
            windows: vec![Window {
                score: 1.0,
                start_ms: 0,
                end_ms: 35_000,
                text: "[00:00] 学习率太大会震荡".into(),
            }],
            slides: Vec::new(),
        };
        augment_with_semantic(
            &mut retrieved,
            &segments,
            &[
                hit_at("v", 0, 5_000, "学习率太大会震荡"),
                hit_at("v", 600_000, 605_000, "步子迈小一点更稳"),
            ],
        );
        assert_eq!(retrieved.windows.len(), 2, "重叠的那块跳过，不重叠的补进来");
        assert!(retrieved.windows[1].text.contains("步子迈小一点更稳"));
        assert!(
            retrieved.windows[0].start_ms < retrieved.windows[1].start_ms,
            "补完仍按时间排"
        );
    }

    #[test]
    fn semantic_lines_supplement_course_context_without_repeating_cited_spots() {
        let titles: std::collections::HashMap<String, String> =
            [("v".to_string(), "第3讲".to_string())].into();
        let mut context = String::new();
        let mut citations = Vec::new();
        augment_scope_with_semantic(
            &mut context,
            &mut citations,
            &titles,
            &[hit_at("v", 0, 5_000, "x")],
        );
        assert!(
            context.is_empty() && citations.is_empty(),
            "课程里关键词没命中时不补"
        );

        let mut context = "〈第3讲 00:01〉学习率".to_string();
        let mut citations = vec![Citation {
            index: 1,
            text: "学习率".into(),
            start_ms: 1_000,
            end_ms: 2_000,
            video_id: Some("v".into()),
            video_title: Some("第3讲".into()),
            slide_image: None,
            slide_page: None,
        }];
        augment_scope_with_semantic(
            &mut context,
            &mut citations,
            &titles,
            &[
                hit_at("v", 0, 5_000, "已经引用过的一块"),
                hit_at("v", 60_000, 65_000, "步子迈小一点"),
            ],
        );
        assert_eq!(citations.len(), 2);
        assert_eq!(citations[1].text, "步子迈小一点");
        assert_eq!(
            citations.iter().map(|c| c.index).collect::<Vec<_>>(),
            [1, 2]
        );
        assert!(context.contains("〈第3讲 01:00〉步子迈小一点"));
    }

    #[tokio::test]
    async fn hybrid_search_finds_by_meaning_but_the_assistant_still_sees_zero_keyword_hits() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        semantic::test_support::use_fake_cloud(&db).await;
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let path = dir.path().join("a.mp4");
        std::fs::write(&path, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&db, &course.id, path, None)
            .await
            .unwrap();
        let pad = "。".repeat(semantic::CHUNK_MIN_CHARS);
        for (i, line) in ["学习率设得太大，参数会来回震荡", "模型在训练集上死记硬背"]
            .iter()
            .enumerate()
        {
            sqlx::query("INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,?,?,?,?)")
                .bind(&video.id)
                .bind(i as i64)
                .bind(i as i64 * 60_000)
                .bind(i as i64 * 60_000 + 50_000)
                .bind(format!("{line}{pad}"))
                .execute(&db.pool)
                .await
                .unwrap();
        }
        semantic::index_video_now(&db, &video.id).await.unwrap();
        let videos = vec![(video.id.clone(), "第1讲".to_string())];

        // 「泛化」一个字都没在讲稿里出现过：关键词零命中，按意思能找到第二段。
        // 向量检索没有阈值，两块都会列出来；意思对上的那块排第一。
        let found = hybrid_search_scope(&db, &videos, "泛化能力差怎么办", 5, false)
            .await
            .unwrap();
        assert_eq!(found.len(), 2);
        assert!(found[0].text.starts_with("模型在训练集上死记硬背"));
        assert_eq!(found[0].video_title.as_deref(), Some("第1讲"));
        assert!(
            hybrid_search_scope(&db, &videos, "泛化能力差怎么办", 5, true)
                .await
                .unwrap()
                .is_empty()
        );

        // 关键词命中时：命中的那条在前，意思相近的另一段补在后面。
        let mixed = hybrid_search_scope(&db, &videos, "学习率和泛化", 5, true)
            .await
            .unwrap();
        assert_eq!(mixed.len(), 2);
        assert!(mixed[0].text.contains("学习率"));
        assert!(mixed[1].text.contains("死记硬背"));
        assert_eq!(mixed.iter().map(|c| c.index).collect::<Vec<_>>(), [1, 2]);
    }

    /// 搜索框查一个词：只给写着这个词的句子，不再跟一串意思沾边的段落。
    #[tokio::test]
    async fn the_search_box_shows_only_sentences_with_the_word_and_labels_fallbacks() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        semantic::test_support::use_fake_cloud(&db).await;
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let path = dir.path().join("a.mp4");
        std::fs::write(&path, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&db, &course.id, path, None)
            .await
            .unwrap();
        let pad = "。".repeat(semantic::CHUNK_MIN_CHARS);
        for (i, line) in [
            "可不能就他的新篇章，再加一个反向的词消解民生火气",
            "最后鸡汤的环节你可以消沉",
            "以什么开篇谱写新华章",
            "后面还会消沉一会儿",
        ]
        .iter()
        .enumerate()
        {
            sqlx::query("INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,?,?,?,?)")
                .bind(&video.id)
                .bind(i as i64)
                .bind(i as i64 * 60_000)
                .bind(i as i64 * 60_000 + 50_000)
                .bind(format!("{line}{pad}"))
                .execute(&db.pool)
                .await
                .unwrap();
        }
        semantic::index_video_now(&db, &video.id).await.unwrap();
        let videos = vec![(video.id.clone(), "第1讲".to_string())];

        // 课件上「消沉」跨了一行：也算写着这个词。
        sqlx::query(
            "INSERT INTO slides(video_id,image_path,start_ms,end_ms,page_no,ocr_text) VALUES (?,?,?,?,?,?)",
        )
        .bind(&video.id)
        .bind("/tmp/p.jpg")
        .bind(120_000_i64)
        .bind(130_000_i64)
        .bind(3_i64)
        .bind("鸡汤环节可以消\n沉一会儿")
        .execute(&db.pool)
        .await
        .unwrap();

        let found = transcript_search(&db, &videos, "消沉", 30).await.unwrap();
        assert!(!found.related && !found.truncated);
        assert_eq!(
            found.citations.iter().map(|c| c.start_ms).collect::<Vec<_>>(),
            [60_000, 120_000, 180_000],
            "只有写着「消沉」的两句和那页课件，按时间排"
        );
        assert_eq!(found.citations[1].slide_page, Some(3));
        assert_eq!(found.citations.iter().map(|c| c.index).collect::<Vec<_>>(), [1, 2, 3]);

        // 查询里带了标点：照样算字面命中。
        let punctuated = transcript_search(&db, &videos, "消沉？", 30).await.unwrap();
        assert!(!punctuated.related);
        assert_eq!(punctuated.citations.len(), 3);

        // 比上限多：只列前几处，并说明还有。
        let capped = transcript_search(&db, &videos, "消沉", 2).await.unwrap();
        assert_eq!(capped.citations.len(), 2);
        assert!(capped.truncated);

        // 字面上一处都没有：给最相关的几条部分相符的，标成「相关」，不再铺满一屏。
        let partial = transcript_search(&db, &videos, "消沉民生", 30).await.unwrap();
        assert!(partial.related);
        assert!(!partial.citations.is_empty());
        assert!(partial.citations.len() <= RELATED_LIMIT);

        // 连部分相符都没有：给意思最近的几段，也标成「相关」，而且不会把整篇都列出来。
        let meaning = transcript_search(&db, &videos, "泛化能力", 30).await.unwrap();
        assert!(meaning.related || meaning.citations.is_empty());
        assert!(meaning.citations.len() <= RELATED_LIMIT);
    }

    #[tokio::test]
    async fn keyword_search_scope_spans_videos_with_source() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let mk = |name: &str| {
            let p = dir.path().join(name);
            std::fs::write(&p, b"x").unwrap();
            p
        };
        let v1 = crate::commands::videos::add_local_video(&db, &course.id, mk("a.mp4"), None)
            .await
            .unwrap();
        let v2 = crate::commands::videos::add_local_video(&db, &course.id, mk("b.mp4"), None)
            .await
            .unwrap();
        for (vid, start, text) in [
            (&v1.id, 0i64, "第一课讲光合作用"),
            (&v2.id, 500i64, "第二课复习光合作用"),
        ] {
            sqlx::query(
                "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,0,?,?,?)",
            )
            .bind(vid)
            .bind(start)
            .bind(start + 1000)
            .bind(text)
            .execute(&db.pool)
            .await
            .unwrap();
        }

        let videos = vec![
            (v1.id.clone(), v1.title.clone()),
            (v2.id.clone(), v2.title.clone()),
        ];
        let hits = keyword_search_scope(&db, &videos, "光合作用", 10)
            .await
            .unwrap();

        assert_eq!(hits.len(), 2);
        assert!(hits
            .iter()
            .all(|c| c.video_id.is_some() && c.video_title.is_some()));
        let ids: std::collections::HashSet<String> =
            hits.iter().filter_map(|c| c.video_id.clone()).collect();
        assert!(ids.contains(&v1.id) && ids.contains(&v2.id));
        // 引用重新编号从 1 开始。
        assert_eq!(hits[0].index, 1);
        assert_eq!(hits[1].index, 2);
    }

    #[test]
    fn assemble_scope_context_labels_sources_and_ranks() {
        let per_video = vec![
            (
                "v1".to_string(),
                "第一讲".to_string(),
                vec![seg(0, 0, 1000, "只提一次光合作用")],
            ),
            (
                "v2".to_string(),
                "第二讲".to_string(),
                vec![
                    seg(0, 5000, 6000, "无关内容"),
                    seg(1, 65_000, 66_000, "光合作用与光合作用暗反应"),
                ],
            ),
        ];
        let (context, citations) = assemble_scope_context(
            &per_video,
            &weigh_scope("光合作用 暗反应", &per_video),
            10,
            10,
        );

        // v2 那段两个词都命中（score=2）应排在 v1 之前。
        assert_eq!(citations.len(), 2);
        assert_eq!(citations[0].video_id.as_deref(), Some("v2"));
        assert_eq!(citations[1].video_id.as_deref(), Some("v1"));
        // 上下文带来源标签与 mm:ss（65s → 01:05），供 LLM 引用。
        assert!(context.contains("〈第二讲 01:05〉光合作用与光合作用暗反应"));
        assert!(context.contains("〈第一讲 00:00〉只提一次光合作用"));
        // 引用连续编号，且带来源视频。
        assert_eq!(citations[0].index, 1);
        assert!(citations.iter().all(|c| c.video_title.is_some()));
    }

    #[test]
    fn assemble_scope_context_empty_when_no_hits() {
        let per_video = vec![(
            "v1".to_string(),
            "第一讲".to_string(),
            vec![seg(0, 0, 1000, "别的话题")],
        )];
        let (context, citations) =
            assemble_scope_context(&per_video, &weigh_scope("光合作用", &per_video), 10, 10);
        assert!(context.is_empty());
        assert!(citations.is_empty());
    }

    #[test]
    fn assemble_scope_context_caps_per_video_so_others_stay_covered() {
        // A 视频命中很多段（同分），B 只命中一段。两段式应把 A 截到前 K，保证 B 仍进上下文。
        let a_segs: Vec<TranscriptSegment> = (0..5)
            .map(|i| seg(i, i * 1000, i * 1000 + 500, "命中x"))
            .collect();
        let b_segs = vec![seg(0, 500, 1000, "命中x")];
        let per_video = vec![
            ("A".to_string(), "视频A".to_string(), a_segs),
            ("B".to_string(), "视频B".to_string(), b_segs),
        ];

        let (_ctx, cites) =
            assemble_scope_context(&per_video, &weigh_scope("x", &per_video), 2, 10);

        // A 被截到前 2 段（同分按时间靠前：0、1000），2000/3000/4000 落选。
        let a_times: Vec<i64> = cites
            .iter()
            .filter(|c| c.video_id.as_deref() == Some("A"))
            .map(|c| c.start_ms)
            .collect();
        assert_eq!(a_times, vec![0, 1000]);
        // B 的唯一命中未被高命中的 A 挤掉。
        assert!(cites
            .iter()
            .any(|c| c.video_id.as_deref() == Some("B") && c.start_ms == 500));
        assert_eq!(cites.len(), 3);
    }

    fn slide(page_no: i64, start_ms: i64, ocr: &str) -> SlidePage {
        SlidePage {
            page_no,
            start_ms,
            end_ms: Some(start_ms + 15_000),
            image_path: format!("/tmp/page-{page_no}.jpg"),
            ocr_text: ocr.into(),
        }
    }

    #[test]
    fn a_term_only_written_on_the_slides_is_still_answerable() {
        // 与 search_finds_terms_that_only_exist_on_the_slides 同一种数据：老师念的是
        // 「这个定理」，术语只写在片子上。搜索早就能命中，问答却会说「视频里没有讲到」。
        let segs = vec![seg(0, 0, 1_000, "我们来看这个定理")];
        let pages = vec![slide(2, 30_000, "贝叶斯定理\nP(A|B) = P(B|A)P(A)/P(B)")];

        let retrieved = retrieve(&segs, &pages, "贝叶斯", &[]);
        assert!(retrieved.windows.is_empty(), "字幕里确实没有这个词");
        assert!(!retrieved.is_empty(), "课件命中就算这节课讲过");

        let (system, context) = ask_context(&retrieved);
        assert_ne!(system, NOT_COVERED_SYSTEM, "不该再退回「没有讲到」");
        let context = context.expect("有依据就要喂给模型");
        assert!(context.contains("贝叶斯定理"));
        assert!(context.contains("第 2 页"));
        // 出处带页图与页号，前端才能显示缩略图并跳到那一页。
        let cites = retrieved_citations(&retrieved);
        assert_eq!(cites.len(), 1);
        assert_eq!(cites[0].slide_image.as_deref(), Some("/tmp/page-2.jpg"));
        assert_eq!(cites[0].slide_page, Some(2));
        assert_eq!(cites[0].start_ms, 30_000);
    }

    #[test]
    fn transcript_and_slide_sources_are_numbered_without_collision() {
        let segs = vec![seg(0, 0, 5_000, "先讲光合作用的光反应")];
        let pages = vec![slide(1, 0, "光合作用：光反应 / 暗反应")];
        let cites = retrieved_citations(&retrieve(&segs, &pages, "光合作用", &[]));
        // 两条召回路径各自从 1 开始编号，合起来必须重排——否则前端拿 index 拼 key 会撞。
        assert_eq!(cites.len(), 2);
        assert_eq!(
            cites.iter().map(|c| c.index).collect::<Vec<_>>(),
            vec![1, 2]
        );
    }

    #[test]
    fn slides_do_not_crowd_out_the_lecture() {
        let segs = vec![seg(0, 0, 5_000, "讲光合作用")];
        let pages: Vec<SlidePage> = (0..20)
            .map(|i| slide(i, i * 60_000, "光合作用相关的板书"))
            .collect();
        let retrieved = retrieve(&segs, &pages, "光合作用", &[]);
        assert!(!retrieved.windows.is_empty());
        assert!(
            retrieved.slides.len() <= SLIDE_ASK_MAX_PAGES,
            "课件页要限量，否则整份 OCR 会把讲稿挤出预算"
        );
        // 限量后仍按时间输出，读起来是顺序的。
        assert!(retrieved
            .slides
            .windows(2)
            .all(|w| w[0].start_ms <= w[1].start_ms));
    }

    #[test]
    fn a_course_level_follow_up_retrieves_using_the_earlier_turns() {
        let per_video = vec![
            (
                "v1".to_string(),
                "第一讲".to_string(),
                vec![seg(0, 0, 5_000, "光合作用的光反应在类囊体膜上")],
            ),
            (
                "v2".to_string(),
                "第二讲".to_string(),
                vec![seg(0, 0, 5_000, "光合作用的暗反应在叶绿体基质")],
            ),
        ];
        let no_pages: Vec<(String, String, Vec<SlidePage>)> = per_video
            .iter()
            .map(|(vid, title, _)| (vid.clone(), title.clone(), Vec::new()))
            .collect();

        // 「那第二个呢」自己召不回，单看本轮问题会掉进「本课程里没有讲到」。
        let (alone, _) = scope_context_once(&per_video, &no_pages, "那第二个呢");
        assert!(alone.is_empty());

        let history = vec![
            ChatMessage::user("光合作用分几个阶段"),
            ChatMessage::assistant("分光反应和暗反应。"),
        ];
        let (rescued, cites) =
            retrieve_scope_context(&per_video, &no_pages, "那第二个呢", &history);
        assert!(!rescued.is_empty(), "带上前几轮提问应当能召回");
        assert!(!cites.is_empty());
    }

    #[test]
    fn a_new_course_level_topic_is_not_dragged_back_by_the_previous_turn() {
        let per_video = vec![(
            "v1".to_string(),
            "第一讲".to_string(),
            vec![
                seg(0, 0, 5_000, "光合作用的光反应"),
                seg(1, 60_000, 65_000, "接下来讲细胞呼吸"),
            ],
        )];
        let no_pages = vec![("v1".to_string(), "第一讲".to_string(), Vec::new())];
        let history = vec![ChatMessage::user("光合作用分几个阶段")];
        let (context, _) = retrieve_scope_context(&per_video, &no_pages, "细胞呼吸", &history);
        assert!(context.contains("细胞呼吸"));
        assert!(!context.contains("光反应"), "本轮能召回就不该掺历史");
    }

    #[test]
    fn course_level_answers_can_come_from_the_slides_alone() {
        let per_video = vec![(
            "v1".to_string(),
            "第一讲".to_string(),
            vec![seg(0, 0, 1_000, "我们来看这个定理")],
        )];
        let pages = vec![(
            "v1".to_string(),
            "第一讲".to_string(),
            vec![slide(2, 30_000, "贝叶斯定理\nP(A|B) = P(B|A)P(A)/P(B)")],
        )];
        let (context, cites) = retrieve_scope_context(&per_video, &pages, "贝叶斯", &[]);
        assert!(!context.is_empty(), "课件命中就算本课程讲过");
        // 行首照旧是「〈标题 时间〉」，再标明这是课件，好让模型说清出处。
        assert!(context.contains("〈第一讲 00:30〉课件 P2："));
        assert_eq!(cites.len(), 1);
        assert_eq!(cites[0].slide_page, Some(2));
        assert_eq!(cites[0].video_id.as_deref(), Some("v1"));
    }
}

#[cfg(test)]
#[path = "retrieval_eval.rs"]
mod retrieval_eval;
