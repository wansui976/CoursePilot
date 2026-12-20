//! 按意思重新断句。
//!
//! 语音识别和网上抓来的字幕是按停顿或画面切的：常在半句话中间断开（「我们今天来讲一下」/
//! 「梯度下降这个算法」），或者一口气不停的讲解整段成一行。逐句暂停、朗读、翻译分批、
//! 复习卡出处都按行走，断错了处处别扭。
//!
//! 借 VideoCaptioner 的思路（GPL-3.0，只借思路，没有抄代码和提示词）：让大模型按意思重新分行，
//! 但**不让它回文字**——只回每行（最后一行除外）末尾的几个字，程序在原文里按顺序找到这些字、
//! 在它后面断开。字一个不改；时间按词级时间戳（whisper / 云端识别给的 token）算，没有就在原来
//! 那一行里按字数均分；断点正好落在原来的行界上就用原来的时间。找不到的断点丢掉；一批里丢得
//! 太多、或者模型调用失败，这一批照原样留着。分完还超长的行退回原来的分法。

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::Provider;
use futures_util::stream::StreamExt;
use serde::{Deserialize, Serialize};

/// 一行的「长度」：一个汉字（或其他宽字符）算 1，一个英文词 / 一串数字算 1。
/// 分完的行超过这么长，退回原来的分法。
const HARD_MAX_WEIGHT: usize = 56;
/// 原来的行超过这么长（或者这么久），算「一行太长」。
const LONG_LINE_MS: i64 = 20_000;
/// 两行之间隔得比这近，算连着说的（前一行没说完就断了）。
const CONTINUOUS_GAP_MS: i64 = 1_500;
/// 一批大约多少「长度」：几分钟的讲课，一次往返。
const BATCH_WEIGHT: usize = 1_200;
/// 一批的最多尝试次数。
const MAX_ATTEMPTS: usize = 2;

/// 原来的一行文稿。
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct SourceLine {
    pub id: i64,
    pub segment_idx: i64,
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
    pub words_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct Word {
    text: String,
    from: i64,
    to: i64,
}

/// 重新分好的一行。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewLine {
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
    pub words_json: String,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", tag = "kind")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ResegmentOutcome {
    /// 原来的分行看着没问题，没请求模型。
    Skipped,
    /// 请求了，但分出来和原来一样。
    Unchanged,
    Applied {
        before: usize,
        after: usize,
    },
}

fn is_wide(c: char) -> bool {
    (c as u32) >= 0x2E80
}

fn is_sentence_end(c: char) -> bool {
    matches!(
        c,
        '。' | '！' | '？' | '!' | '?' | '；' | ';' | '…' | '」' | '』' | '”' | '）' | ')' | '.'
    )
}

/// 一段字的「长度」：宽字符一个算 1，英文词 / 数字串一串算 1。
fn weight(chars: impl IntoIterator<Item = char>) -> usize {
    let mut total = 0;
    let mut in_word = false;
    for c in chars {
        if c.is_ascii_alphanumeric() {
            if !in_word {
                total += 1;
                in_word = true;
            }
            continue;
        }
        in_word = false;
        if is_wide(c) && !c.is_whitespace() {
            total += 1;
        }
    }
    total
}

/// 原来的分行是不是断得不对：三成以上的行没说完就断了（下一行紧接着），
/// 或者一成以上的行太长。识别本来就按句切好的（带句号、一句一行）不再花钱。
pub fn needs_resegmenting(lines: &[SourceLine]) -> bool {
    if lines.len() < 4 {
        return false;
    }
    let mut fragments = 0usize;
    let mut long = 0usize;
    for (index, line) in lines.iter().enumerate() {
        let text = line.text.trim();
        if weight(text.chars()) > HARD_MAX_WEIGHT || line.end_ms - line.start_ms > LONG_LINE_MS {
            long += 1;
        }
        if let Some(next) = lines.get(index + 1) {
            let finished = text.chars().last().is_some_and(is_sentence_end);
            if !finished && next.start_ms - line.end_ms < CONTINUOUS_GAP_MS {
                fragments += 1;
            }
        }
    }
    fragments * 10 >= (lines.len() - 1) * 3 || long * 10 >= lines.len()
}

/// 整份文稿摊成一串字，每个字记着时间和原来在哪一行。
struct Stream {
    chars: Vec<char>,
    /// 每个字的起止时间（毫秒）。
    times: Vec<(i64, i64)>,
    /// 每个字属于原来的第几行（行间补的空格算下一行的）。
    line_of: Vec<usize>,
    /// 原来每行在 chars 里的范围（不含行间补的空格）。
    spans: Vec<(usize, usize)>,
    /// 词级时间戳：(这个词第一个字在 chars 里的位置, 词)。
    words: Vec<(usize, Word)>,
}

fn parse_words(words_json: &str) -> Vec<Word> {
    serde_json::from_str::<Vec<Word>>(words_json)
        .unwrap_or_default()
        .into_iter()
        .filter(|word| !crate::pipeline::asr::is_special_token(&word.text))
        .collect()
}

fn without_whitespace(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace()).collect()
}

fn build_stream(lines: &[SourceLine]) -> Stream {
    let mut stream = Stream {
        chars: Vec::new(),
        times: Vec::new(),
        line_of: Vec::new(),
        spans: Vec::with_capacity(lines.len()),
        words: Vec::new(),
    };
    for (index, line) in lines.iter().enumerate() {
        let text: Vec<char> = line.text.trim().chars().collect();
        // 两行接起来：两边都是汉字就直接接，否则（英文、数字）中间补个空格。
        if let (Some(&previous), Some(&first)) = (stream.chars.last(), text.first()) {
            if !(is_wide(previous) && is_wide(first)) {
                stream.chars.push(' ');
                stream.times.push((line.start_ms, line.start_ms));
                stream.line_of.push(index);
            }
        }
        let begin = stream.chars.len();
        let (start, end) = (line.start_ms, line.end_ms.max(line.start_ms));
        let words = parse_words(&line.words_json);
        let joined: String = words.iter().map(|word| word.text.as_str()).collect();
        let text_string: String = text.iter().collect();
        let timed =
            !words.is_empty() && without_whitespace(&joined) == without_whitespace(&text_string);
        if timed {
            // 按词的时间：每个词的字在词的起止之间均分。
            let mut word_index = 0usize;
            let mut used = 0usize;
            let mut last_end = start;
            for &c in &text {
                if c.is_whitespace() {
                    stream.chars.push(c);
                    stream.times.push((last_end, last_end));
                    stream.line_of.push(index);
                    continue;
                }
                while word_index < words.len() {
                    let count = words[word_index]
                        .text
                        .chars()
                        .filter(|c| !c.is_whitespace())
                        .count();
                    if used < count {
                        break;
                    }
                    word_index += 1;
                    used = 0;
                }
                let Some(word) = words.get(word_index) else {
                    break;
                };
                let count = word.text.chars().filter(|c| !c.is_whitespace()).count() as i64;
                if used == 0 {
                    stream.words.push((stream.chars.len(), word.clone()));
                }
                let span = (word.to - word.from).max(0);
                let from = word.from + span * used as i64 / count;
                let to = word.from + span * (used as i64 + 1) / count;
                stream.chars.push(c);
                stream.times.push((from, to));
                stream.line_of.push(index);
                last_end = to;
                used += 1;
            }
        } else {
            let count = text.len().max(1) as i64;
            for (k, &c) in text.iter().enumerate() {
                let k = k as i64;
                stream.chars.push(c);
                stream.times.push((
                    start + (end - start) * k / count,
                    start + (end - start) * (k + 1) / count,
                ));
                stream.line_of.push(index);
            }
        }
        stream.spans.push((begin, stream.chars.len()));
    }
    stream
}

/// 按原来的行把整份文稿分成几批，每批大约 `BATCH_WEIGHT` 长；批的边界一定在原来的行界上。
fn plan_batches(stream: &Stream) -> Vec<(usize, usize)> {
    let mut batches = Vec::new();
    let mut first = 0usize;
    let mut total = 0usize;
    for (index, &(a, b)) in stream.spans.iter().enumerate() {
        total += weight(stream.chars[a..b].iter().copied());
        if total >= BATCH_WEIGHT {
            batches.push((first, index + 1));
            first = index + 1;
            total = 0;
        }
    }
    if first < stream.spans.len() {
        batches.push((first, stream.spans.len()));
    }
    batches
}

/// 找断点时比的写法：去掉空白，全角字母数字标点换成半角，英文不分大小写。
fn normalize(c: char) -> Option<char> {
    if c.is_whitespace() {
        return None;
    }
    let c = match c as u32 {
        0xFF01..=0xFF5E => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
        _ => c,
    };
    Some(c.to_ascii_lowercase())
}

#[derive(Deserialize)]
struct EndsReply {
    ends: Vec<String>,
}

fn parse_ends(reply: &str) -> AppResult<Vec<String>> {
    let body = crate::pipeline::ai::strip_code_fence(reply);
    if let Ok(parsed) = serde_json::from_str::<EndsReply>(body) {
        return Ok(parsed.ends);
    }
    if let Ok(parsed) = serde_json::from_str::<Vec<String>>(body) {
        return Ok(parsed);
    }
    let repaired = crate::pipeline::ai::repair_json_backslashes(body);
    serde_json::from_str::<EndsReply>(&repaired)
        .map(|parsed| parsed.ends)
        .map_err(|error| AppError::Pipeline(format!("断句回复不是 JSON：{error}")))
}

/// 在 `chars[range]` 里按顺序找模型给的行尾，返回断点（断在这个位置之前）。
/// 找不到的丢掉；丢了三分之一以上（至少两个）就当这批没分成。
fn locate_breaks(chars: &[char], range: (usize, usize), ends: &[String]) -> Option<Vec<usize>> {
    let (from, to) = range;
    let normalized: Vec<(char, usize)> = (from..to)
        .filter_map(|index| normalize(chars[index]).map(|c| (c, index)))
        .collect();
    let mut breaks = Vec::new();
    let mut cursor = 0usize;
    let mut missed = 0usize;
    for end in ends {
        let needle: Vec<char> = end.chars().filter_map(normalize).collect();
        if needle.is_empty() {
            continue;
        }
        let found = (cursor..normalized.len().saturating_sub(needle.len() - 1)).find(|&start| {
            needle
                .iter()
                .enumerate()
                .all(|(offset, &c)| normalized[start + offset].0 == c)
        });
        let Some(start) = found else {
            missed += 1;
            continue;
        };
        cursor = start + needle.len();
        let mut at = normalized[cursor - 1].1 + 1;
        // 英文断在词中间时，挪到词尾。
        while at < to && chars[at].is_ascii_alphanumeric() && chars[at - 1].is_ascii_alphanumeric()
        {
            at += 1;
        }
        if at < to && breaks.last().is_none_or(|&last| at > last) {
            breaks.push(at);
        }
    }
    if missed >= 2 && missed * 3 >= ends.len() {
        return None;
    }
    Some(breaks)
}

/// 去掉一行两头的空白。全是空白时返回 None。
fn trim_range(chars: &[char], (mut a, mut b): (usize, usize)) -> Option<(usize, usize)> {
    while a < b && chars[a].is_whitespace() {
        a += 1;
    }
    while b > a && chars[b - 1].is_whitespace() {
        b -= 1;
    }
    (a < b).then_some((a, b))
}

/// 分完还超长的行：在它里面原来的行界处断开（退回原来的分法）。
fn split_overlong(stream: &Stream, lines: Vec<(usize, usize)>) -> Vec<(usize, usize)> {
    let mut out = Vec::with_capacity(lines.len());
    for (a, b) in lines {
        if weight(stream.chars[a..b].iter().copied()) <= HARD_MAX_WEIGHT {
            out.push((a, b));
            continue;
        }
        let mut start = a;
        for &(span_start, _) in &stream.spans {
            if span_start > start && span_start < b {
                out.push((start, span_start));
                start = span_start;
            }
        }
        out.push((start, b));
    }
    out
}

/// 把分好的范围变成文稿行：时间落在原来的行界上就用原来的时间，否则用字的时间。
fn to_lines(stream: &Stream, source: &[SourceLine], ranges: &[(usize, usize)]) -> Vec<NewLine> {
    let mut out: Vec<NewLine> = Vec::with_capacity(ranges.len());
    for &range in ranges {
        let Some((a, b)) = trim_range(&stream.chars, range) else {
            continue;
        };
        let first_line = stream.line_of[a];
        let last_line = stream.line_of[b - 1];
        let mut start_ms = if stream.spans[first_line].0 == a {
            source[first_line].start_ms
        } else {
            stream.times[a].0
        };
        let mut end_ms = if stream.spans[last_line].1 == b {
            source[last_line].end_ms
        } else {
            stream.times[b - 1].1
        };
        if let Some(previous) = out.last() {
            if start_ms < previous.end_ms && previous.end_ms <= end_ms {
                start_ms = previous.end_ms;
            }
        }
        end_ms = end_ms.max(start_ms);
        let words: Vec<&Word> = stream
            .words
            .iter()
            .filter(|(at, _)| (a..b).contains(at))
            .map(|(_, word)| word)
            .collect();
        let words_json = if words.is_empty() {
            "[]".to_string()
        } else {
            serde_json::to_string(&words).unwrap_or_else(|_| "[]".into())
        };
        out.push(NewLine {
            start_ms,
            end_ms,
            text: stream.chars[a..b].iter().collect(),
            words_json,
        });
    }
    out
}

/// 一批的结果：模型给的断点，或者 None（这批照原来的分法）。
type BatchBreaks = Option<Vec<usize>>;

/// 按每批的断点拼出整份的新分行。没分成的批照原来的行界断。
fn assemble(
    stream: &Stream,
    batches: &[(usize, usize)],
    results: &[BatchBreaks],
) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    for (&(first, last), breaks) in batches.iter().zip(results) {
        let from = stream.spans[first].0;
        let to = stream.spans[last - 1].1;
        let cuts: Vec<usize> = match breaks {
            Some(breaks) => breaks.clone(),
            None => stream.spans[first + 1..last]
                .iter()
                .map(|&(a, _)| a)
                .collect(),
        };
        let mut start = from;
        for cut in cuts {
            if cut > start && cut < to {
                ranges.push((start, cut));
                start = cut;
            }
        }
        ranges.push((start, to));
    }
    split_overlong(stream, ranges)
}

async fn resegment_batch(
    provider: &Provider,
    model: &str,
    video_id: &str,
    stream: &Stream,
    range: (usize, usize),
) -> AppResult<Vec<usize>> {
    let text: String = stream.chars[range.0..range.1].iter().collect();
    let request = crate::llm::prompts::transcript_resegment_request(model, &text);
    let mut last_error = None;
    for attempt in 1..=MAX_ATTEMPTS {
        let result = match provider.complete(&request).await {
            Ok(reply) => parse_ends(&reply.content).and_then(|ends| {
                locate_breaks(&stream.chars, range, &ends)
                    .ok_or_else(|| AppError::Pipeline("断句回复里的行尾大多在原文里找不到".into()))
            }),
            Err(error) => Err(error),
        };
        match result {
            Ok(breaks) => return Ok(breaks),
            Err(error) => {
                tracing::warn!(%video_id, attempt, %error, "按意思断句这一批没成");
                if error.is_permanent() || error.is_account_failure() {
                    return Err(error);
                }
                last_error = Some(error);
            }
        }
    }
    Err(last_error.unwrap_or_else(|| AppError::Pipeline("按意思断句失败".into())))
}

async fn load_lines(db: &Db, video_id: &str) -> AppResult<Vec<SourceLine>> {
    Ok(sqlx::query_as(
        "SELECT id,segment_idx,start_ms,end_ms,text,COALESCE(words_json,'[]') AS words_json
         FROM transcripts WHERE video_id=? ORDER BY segment_idx",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?)
}

/// 新分行写回去：和请求开始时的文稿逐行比，期间有人改过就不写（人工修订优先）。
/// 同时存一份快照，来源沿用最近那份（识别 / 导入的字幕）——「重新纠错」以最近的快照为原文，
/// 行数得和现在的文稿对得上。
async fn write_if_unchanged(
    db: &Db,
    video_id: &str,
    expected: &[SourceLine],
    lines: &[NewLine],
) -> AppResult<()> {
    let mut tx = db.begin_write().await?;
    let current: Vec<SourceLine> = sqlx::query_as(
        "SELECT id,segment_idx,start_ms,end_ms,text,COALESCE(words_json,'[]') AS words_json
         FROM transcripts WHERE video_id=? ORDER BY segment_idx",
    )
    .bind(video_id)
    .fetch_all(&mut *tx)
    .await?;
    if current != expected {
        return Err(AppError::Other(
            "文稿在断句期间改过了，已保留改动，需要的话再点一次「按意思重新断句」".into(),
        ));
    }
    let source: String = sqlx::query_scalar(
        "SELECT source FROM transcript_backups WHERE video_id=?
         ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .bind(video_id)
    .fetch_optional(&mut *tx)
    .await?
    .unwrap_or_else(|| "raw_asr".to_string());
    let stored: Vec<crate::pipeline::asr::StoredSegment> = lines
        .iter()
        .map(|line| crate::pipeline::asr::StoredSegment {
            start_ms: line.start_ms,
            end_ms: line.end_ms,
            text: line.text.clone(),
            words_json: line.words_json.clone(),
        })
        .collect();
    crate::pipeline::asr::replace_with_backup_on_connection(&mut tx, video_id, &source, &stored)
        .await?;
    tx.commit().await?;
    Ok(())
}

/// 分好的行和原来一模一样（起止和文字）。
fn same_as_before(source: &[SourceLine], lines: &[NewLine]) -> bool {
    source.len() == lines.len()
        && source.iter().zip(lines).all(|(old, new)| {
            old.start_ms == new.start_ms && old.end_ms == new.end_ms && old.text.trim() == new.text
        })
}

/// 按意思重新断句。`force` 为假时先看原来的分行是不是真断得不对（识别完自动跑），
/// 为真时直接做（用户在文稿页点的）。全部批都失败才报错；部分失败的批照原样留着。
pub async fn resegment_transcript(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    force: bool,
    progress: crate::pipeline::ai::Progress<'_>,
) -> AppResult<ResegmentOutcome> {
    let source = load_lines(db, video_id).await?;
    if source.is_empty() {
        return Err(AppError::NotFound(
            "这个视频还没有文稿，先「开始处理」生成字幕之后才能断句".into(),
        ));
    }
    if !force && !needs_resegmenting(&source) {
        return Ok(ResegmentOutcome::Skipped);
    }
    let stream = build_stream(&source);
    let batches = plan_batches(&stream);
    let total = batches.len();
    let concurrency = crate::pipeline::transcript_correction::correction_concurrency(db).await;
    let stream_ref = &stream;
    let mut pending = futures_util::stream::iter(batches.iter().copied().enumerate())
        .map(|(index, (first, last))| async move {
            let range = (stream_ref.spans[first].0, stream_ref.spans[last - 1].1);
            (
                index,
                resegment_batch(provider, model, video_id, stream_ref, range).await,
            )
        })
        .buffer_unordered(concurrency);
    let mut results: Vec<BatchBreaks> = vec![None; total];
    let mut first_error: Option<AppError> = None;
    let mut done = 0usize;
    while let Some((index, result)) = pending.next().await {
        done += 1;
        crate::pipeline::ai::report(
            progress,
            done as f64 / total as f64,
            &format!("按意思断句 {done}/{total} 批"),
        );
        match result {
            Ok(breaks) => results[index] = Some(breaks),
            Err(error) => {
                if error.is_account_failure() {
                    return Err(error);
                }
                first_error.get_or_insert(error);
            }
        }
    }
    drop(pending);
    if results.iter().all(Option::is_none) {
        return Err(first_error.unwrap_or_else(|| AppError::Pipeline("按意思断句失败".into())));
    }
    let ranges = assemble(&stream, &batches, &results);
    let lines = to_lines(&stream, &source, &ranges);
    if lines.is_empty() || same_as_before(&source, &lines) {
        return Ok(ResegmentOutcome::Unchanged);
    }
    write_if_unchanged(db, video_id, &source, &lines).await?;
    Ok(ResegmentOutcome::Applied {
        before: source.len(),
        after: lines.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(start_ms: i64, end_ms: i64, text: &str) -> SourceLine {
        SourceLine {
            id: start_ms,
            segment_idx: start_ms,
            start_ms,
            end_ms,
            text: text.into(),
            words_json: "[]".into(),
        }
    }

    fn texts(lines: &[NewLine]) -> Vec<&str> {
        lines.iter().map(|line| line.text.as_str()).collect()
    }

    #[test]
    fn lines_broken_mid_sentence_need_resegmenting_but_punctuated_sentences_do_not() {
        let broken = vec![
            line(0, 1_800, "我们今天来讲一下"),
            line(1_900, 3_500, "梯度下降这个算法"),
            line(3_600, 5_000, "它的核心思想就是"),
            line(5_100, 7_000, "沿着负梯度的方向走"),
            line(7_100, 8_000, "一小步"),
        ];
        assert!(needs_resegmenting(&broken));

        let sentences = vec![
            line(0, 2_000, "我们今天来讲一下梯度下降。"),
            line(2_100, 4_000, "它的核心思想是沿着负梯度走。"),
            line(4_100, 6_000, "每次只走一小步。"),
            line(6_100, 8_000, "步子太大会来回震荡。"),
        ];
        assert!(!needs_resegmenting(&sentences));

        // 一口气不停的讲解整段成一行：太长。
        let long = vec![
            line(0, 25_000, "第一段很长的话"),
            line(25_000, 26_000, "好。"),
            line(26_000, 27_000, "对。"),
            line(27_000, 28_000, "嗯。"),
        ];
        assert!(needs_resegmenting(&long));
    }

    #[test]
    fn breaks_follow_the_line_ends_the_model_quoted_and_keep_every_character() {
        let source = vec![
            line(0, 1_600, "我们今天来讲一下"),
            line(1_600, 3_200, "梯度下降这个算法它的"),
            line(3_200, 4_800, "核心思想就是沿着负梯度走"),
        ];
        let stream = build_stream(&source);
        let batches = plan_batches(&stream);
        assert_eq!(batches, vec![(0, 3)]);
        let range = (0, stream.chars.len());
        let breaks = locate_breaks(
            &stream.chars,
            range,
            &["讲一下梯度下降这个算法".into(), "它的核心思想".into()],
        )
        .unwrap();
        let ranges = assemble(&stream, &batches, &[Some(breaks)]);
        let lines = to_lines(&stream, &source, &ranges);
        assert_eq!(
            texts(&lines),
            vec![
                "我们今天来讲一下梯度下降这个算法",
                "它的核心思想",
                "就是沿着负梯度走"
            ]
        );
        // 第一行从原来第一行开头起，结束在原来第二行里倒数第二个字之前（按字数均分）。
        assert_eq!(lines[0].start_ms, 0);
        assert_eq!(lines[0].end_ms, 1_600 + 1_600 * 8 / 10);
        // 第二行跨进原来的第三行，最后一行结束在原来第三行的结尾。
        assert_eq!(lines[1].start_ms, lines[0].end_ms);
        assert_eq!(lines[2].end_ms, 4_800);
        let joined: String = lines.iter().map(|line| line.text.as_str()).collect();
        let original: String = source.iter().map(|line| line.text.as_str()).collect();
        assert_eq!(joined, original);
    }

    #[test]
    fn line_ends_are_matched_ignoring_spacing_width_and_case() {
        let source = vec![
            line(0, 2_000, "so today we talk about"),
            line(2_000, 4_000, "gradient descent which is"),
            line(4_000, 6_000, "an optimization method"),
        ];
        let stream = build_stream(&source);
        let range = (0, stream.chars.len());
        // 模型抄的时候大小写不一样、空格多了，还把半个词当成了行尾。
        let breaks = locate_breaks(&stream.chars, range, &["About  Gradient Desc".into()]).unwrap();
        let ranges = assemble(&stream, &plan_batches(&stream), &[Some(breaks)]);
        let lines = to_lines(&stream, &source, &ranges);
        assert_eq!(
            texts(&lines),
            vec![
                "so today we talk about gradient descent",
                "which is an optimization method"
            ]
        );
    }

    #[test]
    fn a_batch_whose_line_ends_mostly_cannot_be_found_keeps_the_old_lines() {
        let source = vec![
            line(0, 1_000, "第一行"),
            line(1_000, 2_000, "第二行"),
            line(2_000, 3_000, "第三行"),
        ];
        let stream = build_stream(&source);
        let range = (0, stream.chars.len());
        assert_eq!(
            locate_breaks(
                &stream.chars,
                range,
                &["根本没有".into(), "也没有".into(), "第一行".into()]
            ),
            None
        );
        let batches = plan_batches(&stream);
        let ranges = assemble(&stream, &batches, &[None]);
        let lines = to_lines(&stream, &source, &ranges);
        assert!(same_as_before(&source, &lines));
    }

    #[test]
    fn word_timestamps_give_the_time_of_a_break_inside_an_old_line() {
        let mut first = line(0, 4_000, "我们来讲梯度下降");
        first.words_json = serde_json::to_string(&vec![
            Word {
                text: "我们".into(),
                from: 0,
                to: 400,
            },
            Word {
                text: "来讲".into(),
                from: 400,
                to: 900,
            },
            Word {
                text: "[_TT_50]".into(),
                from: 900,
                to: 900,
            },
            Word {
                text: "梯度".into(),
                from: 2_500,
                to: 3_000,
            },
            Word {
                text: "下降".into(),
                from: 3_000,
                to: 4_000,
            },
        ])
        .unwrap();
        let source = vec![first, line(4_000, 5_000, "好")];
        let stream = build_stream(&source);
        let range = (0, stream.chars.len());
        let breaks = locate_breaks(&stream.chars, range, &["我们来讲".into()]).unwrap();
        let ranges = assemble(&stream, &plan_batches(&stream), &[Some(breaks)]);
        let lines = to_lines(&stream, &source, &ranges);
        assert_eq!(texts(&lines), vec!["我们来讲", "梯度下降好"]);
        // 停顿之后才开始说「梯度」：新行从词的时间起，不按字数均分。
        assert_eq!(lines[0].end_ms, 900);
        assert_eq!(lines[1].start_ms, 2_500);
        let words: Vec<Word> = serde_json::from_str(&lines[1].words_json).unwrap();
        assert_eq!(
            words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>(),
            vec!["梯度", "下降"]
        );
    }

    #[test]
    fn a_line_that_comes_out_too_long_falls_back_to_the_old_boundaries() {
        let source: Vec<SourceLine> = (0..4)
            .map(|i| line(i * 1_000, (i + 1) * 1_000, &"字".repeat(20)))
            .collect();
        let stream = build_stream(&source);
        // 模型一个断点都没给：整批成了一行 80 字，太长，退回原来的四行。
        let ranges = assemble(&stream, &plan_batches(&stream), &[Some(Vec::new())]);
        let lines = to_lines(&stream, &source, &ranges);
        assert_eq!(lines.len(), 4);
        assert!(same_as_before(&source, &lines));
    }

    #[test]
    fn long_transcripts_are_cut_into_batches_on_old_line_boundaries() {
        let source: Vec<SourceLine> = (0..100)
            .map(|i| line(i * 1_000, (i + 1) * 1_000, &"字".repeat(30)))
            .collect();
        let stream = build_stream(&source);
        let batches = plan_batches(&stream);
        assert_eq!(batches, vec![(0, 40), (40, 80), (80, 100)]);
    }

    #[test]
    fn the_reply_may_be_an_object_or_a_bare_array_inside_a_fence() {
        assert_eq!(
            parse_ends("```json\n{\"ends\":[\"甲\",\"乙\"]}\n```").unwrap(),
            vec!["甲", "乙"]
        );
        assert_eq!(parse_ends("[\"甲\"]").unwrap(), vec!["甲"]);
        assert!(parse_ends("不是 JSON").is_err());
    }

    #[test]
    fn weight_counts_chinese_characters_and_english_words() {
        assert_eq!(weight("梯度下降".chars()), 4);
        assert_eq!(weight("gradient descent".chars()), 2);
        assert_eq!(weight("学习率 0.01 很小".chars()), 7);
    }

    async fn seed(db: &Db, dir: &std::path::Path, lines: &[(i64, i64, &str)]) -> String {
        let course =
            crate::commands::courses::create_course(db, "c".into(), dir.to_string_lossy().into())
                .await
                .unwrap();
        let path = dir.join("v.mp4");
        std::fs::write(&path, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(db, &course.id, path, None)
            .await
            .unwrap();
        let segments: Vec<crate::pipeline::asr::StoredSegment> = lines
            .iter()
            .map(
                |&(start_ms, end_ms, text)| crate::pipeline::asr::StoredSegment {
                    start_ms,
                    end_ms,
                    text: text.into(),
                    words_json: "[]".into(),
                },
            )
            .collect();
        crate::pipeline::asr::store_segments_with_backup(db, &video.id, "raw_asr", &segments)
            .await
            .unwrap();
        video.id
    }

    #[tokio::test]
    async fn writing_back_refuses_when_the_transcript_changed_meanwhile_and_keeps_a_matching_backup(
    ) {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let video_id = seed(
            &db,
            dir.path(),
            &[(0, 1_000, "我们今天来讲"), (1_000, 2_000, "梯度下降")],
        )
        .await;
        let source = load_lines(&db, &video_id).await.unwrap();
        let merged = vec![NewLine {
            start_ms: 0,
            end_ms: 2_000,
            text: "我们今天来讲梯度下降".into(),
            words_json: "[]".into(),
        }];

        sqlx::query("UPDATE transcripts SET text='我们今天讲' WHERE video_id=? AND segment_idx=0")
            .bind(&video_id)
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(write_if_unchanged(&db, &video_id, &source, &merged)
            .await
            .is_err());

        let source = load_lines(&db, &video_id).await.unwrap();
        write_if_unchanged(&db, &video_id, &source, &merged)
            .await
            .unwrap();
        let rows = load_lines(&db, &video_id).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].text, "我们今天来讲梯度下降");
        // 最近那份快照和新分行一样多行，来源沿用识别。
        let (source, json): (String, String) = sqlx::query_as(
            "SELECT source, segments_json FROM transcript_backups WHERE video_id=?
             ORDER BY created_at DESC, id DESC LIMIT 1",
        )
        .bind(&video_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(source, "raw_asr");
        let backup: Vec<serde_json::Value> = serde_json::from_str(&json).unwrap();
        assert_eq!(backup.len(), 1);
    }

    #[tokio::test]
    async fn the_whole_run_merges_broken_lines_and_skips_well_split_transcripts() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let video_id = seed(
            &db,
            dir.path(),
            &[
                (0, 1_500, "我们今天来讲一下"),
                (1_600, 3_000, "梯度下降这个算法"),
                (3_100, 4_500, "它的核心思想就是"),
                (4_600, 6_000, "沿着负梯度的方向"),
                (6_100, 7_000, "走一小步"),
            ],
        )
        .await;
        let provider = Provider::Mock {
            canned: r#"{"ends":["梯度下降这个算法","它的核心思想就是沿着负梯度的方向走一小步"]}"#
                .into(),
        };
        let outcome = resegment_transcript(&db, &provider, "m", &video_id, false, None)
            .await
            .unwrap();
        assert_eq!(
            outcome,
            ResegmentOutcome::Applied {
                before: 5,
                after: 2
            }
        );
        let rows = load_lines(&db, &video_id).await.unwrap();
        let rows: Vec<(i64, i64, &str)> = rows
            .iter()
            .map(|row| (row.start_ms, row.end_ms, row.text.as_str()))
            .collect();
        assert_eq!(
            rows,
            vec![
                (0, 3_000, "我们今天来讲一下梯度下降这个算法"),
                (3_100, 7_000, "它的核心思想就是沿着负梯度的方向走一小步"),
            ]
        );

        // 分好之后看着就是一句一行了（虽然没有标点，但行数太少不再判断），再跑不花钱。
        let again = resegment_transcript(&db, &provider, "m", &video_id, false, None)
            .await
            .unwrap();
        assert_eq!(again, ResegmentOutcome::Skipped);
    }
}
