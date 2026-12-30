//! 回答里的时间写成了相邻的一行时，按那句话的文字改回说到它的时间。
//!
//! 讲稿给模型看时几十秒并成一行，时间只标在行首；紧跟在依据后面的恰好是**下一行**的
//! 时间，小模型常把它当成出处抄下来。那个时间确实在讲稿里，引用校验拦不住，用户点过去
//! 却已经讲完了。原话在哪一句由程序找得更准，所以这一步不交给模型。
//!
//! 只在同一处附近往前改：行首时间原样抄错一行才算这种情况。离得远的、讲稿里根本没有的
//! 时间都不碰——把编造的时间「改对」，等于替它作证。

use crate::commands::transcripts::{list_segments, TranscriptSegment};
use crate::db::Db;
use crate::error::AppResult;
use crate::pipeline::assistant::evidence::bracketed_clocks;
use crate::pipeline::rag::{list_slide_pages, mmss, weigh_terms, SlidePage, LOCATE_MIN_COVERAGE};
use crate::pipeline::search_terms::TermWeights;

/// 往前最多找这么远：讲稿一行最长 45 秒，再留一点停顿。
///
/// 在 32 讲中文讲稿、2915 个问答上量过：写成下一行的，改完有 91% 落在正确位置；
/// 本来写对的只有 1.5% 被动过，其中绝大多数改完仍然对；离得远的错时间只动了 0.1%。
const REACH_MS: i64 = 60_000;
/// 从写着的时间播放，这么久以内能听到就算写对了。
const HEARD_WITHIN_MS: i64 = 60_000;
/// 一个说法常常拆在两三句里，连着这么多句一起比。
const WINDOW: usize = 3;

/// 改过时间的回答，以及改成了哪些时间（毫秒）。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Settled {
    pub answer: String,
    pub moved_to: Vec<i64>,
}

/// `lecture` 是这一轮交给模型的讲稿：只有它的行首时间才可能抄错行。
pub async fn settle(db: &Db, video_id: &str, lecture: &str, answer: &str) -> AppResult<Settled> {
    let cited = bracketed_clocks(answer);
    if cited.is_empty() {
        return Ok(Settled {
            answer: answer.to_string(),
            moved_to: Vec::new(),
        });
    }
    let segments = list_segments(db, video_id).await?;
    let pages = list_slide_pages(db, video_id).await?;
    let stamps: Vec<i64> = bracketed_clocks(lecture)
        .into_iter()
        .map(|(_, ms)| ms)
        .collect();
    Ok(settle_with(&segments, &pages, &stamps, answer))
}

fn settle_with(
    segments: &[TranscriptSegment],
    pages: &[SlidePage],
    stamps: &[i64],
    answer: &str,
) -> Settled {
    let mut settled = Settled::default();
    let mut copied = 0;
    for (range, at_ms) in bracketed_clocks(answer) {
        if !stamps.contains(&at_ms) {
            continue;
        }
        let (before, earlier) = claims_before(&answer[..range.start]);
        let after = claim_after(&answer[range.end..]);
        // 时间写在句首时它管的是后面那句，和再前面的话无关。
        let claims = [before, after, if after.is_empty() { earlier } else { "" }];
        let Some(ms) = claims
            .iter()
            .filter(|claim| !claim.is_empty())
            .find_map(|claim| said_at(segments, pages, claim, at_ms))
        else {
            continue;
        };
        if ms == at_ms {
            continue;
        }
        settled.answer.push_str(&answer[copied..range.start]);
        settled.answer.push_str(&format!("[{}]", mmss(ms)));
        copied = range.end;
        settled.moved_to.push(ms);
    }
    settled.answer.push_str(&answer[copied..]);
    settled
}

fn ends_claim(c: char) -> bool {
    matches!(c, '。' | '！' | '？' | '；' | '!' | '?' | ';' | '\n' | ']')
}

/// 时间前面紧挨着的那句话，和再往前一句。后者是给「……四氟化碳。具体时间为[38:34]」准备的：
/// 紧挨着的那句什么也没说，说的是它前面那句。
fn claims_before(text: &str) -> (&str, &str) {
    let last = claim_before(text);
    let earlier = text
        .rfind(last)
        .map_or("", |start| claim_before(&text[..start]));
    (last, earlier)
}

/// 时间前面紧挨着的那句话（「……四氟化碳。[38:34]」「……四氟化碳[38:34]。」「……四氟化碳。（[38:34]）」
/// 都算它前面那句；中间隔着另一个时间的不算）。
fn claim_before(text: &str) -> &str {
    let text = text.trim_end_matches(|c: char| {
        c.is_whitespace() || matches!(c, '（' | '(' | '【') || (ends_claim(c) && c != ']')
    });
    let start = text
        .char_indices()
        .rev()
        .find(|(_, c)| ends_claim(*c))
        .map_or(0, |(i, c)| i + c.len_utf8());
    text[start..].trim()
}

/// 时间写在前面时（「[38:34] 四氟化碳……」），跟在后面的那句话。
fn claim_after(text: &str) -> &str {
    let end = text
        .find(|c: char| ends_claim(c) || c == '[')
        .unwrap_or(text.len());
    text[..end].trim_matches(|c: char| c.is_whitespace() || matches!(c, '）' | ')' | '】'))
}

/// 这句话是什么时候说的：写着的时间往后能听到就照旧，紧挨着的前面更像才改过去。
/// 前后都不够像时是 None。
fn said_at(
    segments: &[TranscriptSegment],
    pages: &[SlidePage],
    claim: &str,
    at_ms: i64,
) -> Option<i64> {
    let weights = weigh_terms(claim, segments, pages);
    // 模型看到的时间只精确到秒，讲稿里的起点带毫秒，按秒比。
    let second = |ms: i64| ms.div_euclid(1000) * 1000;
    let within = |from: i64, to: i64| {
        let start = segments.partition_point(|seg| second(seg.start_ms) < from);
        let end = segments.partition_point(|seg| second(seg.start_ms) < to);
        &segments[start..end]
    };
    let before = most_alike(within(at_ms - REACH_MS, at_ms), &weights);
    let spoken = most_alike(within(at_ms, at_ms + HEARD_WITHIN_MS), &weights);
    let shown = pages
        .iter()
        .filter(|page| (at_ms..at_ms + HEARD_WITHIN_MS).contains(&second(page.start_ms)))
        .filter_map(|page| alike(&page.ocr_text, &weights))
        .fold(None, |best: Option<f64>, score| {
            Some(best.map_or(score, |b| b.max(score)))
        });
    let here = [spoken.map(|(score, _)| score), shown]
        .into_iter()
        .flatten()
        .reduce(f64::max);
    match (before, here) {
        (Some((score, start_ms)), here) if here.is_none_or(|here| score > here) => Some(start_ms),
        (_, Some(_)) => Some(at_ms),
        _ => None,
    }
}

/// 含有足够多的词元才算像，返回得分。
fn alike(text: &str, weights: &TermWeights) -> Option<f64> {
    let enough = LOCATE_MIN_COVERAGE * weights.terms().len() as f64;
    let score = weights.score(text);
    (score > 0.0 && weights.hit_count(text) as f64 >= enough).then_some(score)
}

/// 最像的一处：得分，以及其中最像的那一句从什么时候开始。
fn most_alike(segments: &[TranscriptSegment], weights: &TermWeights) -> Option<(f64, i64)> {
    let mut best: Option<(f64, i64)> = None;
    for start in 0..segments.len() {
        let window = &segments[start..(start + WINDOW).min(segments.len())];
        let joined: String = window.iter().map(|seg| seg.text.as_str()).collect();
        let Some(score) = alike(&joined, weights) else {
            continue;
        };
        if best.is_some_and(|(top, _)| score <= top) {
            continue;
        }
        let line = window
            .iter()
            .map(|seg| (weights.score(&seg.text), seg.start_ms))
            .fold(
                (0.0, window[0].start_ms),
                |a, b| if b.0 > a.0 { b } else { a },
            );
        best = Some((score, line.1));
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 每句 5 秒；模型看到的两行分别从 00:00 和 00:40 开始。
    fn lecture() -> Vec<TranscriptSegment> {
        [
            "今天继续讲优化方法",
            "先复习上一次的内容",
            "学习率控制每一步走多远",
            "学习率太大会在谷底两侧来回震荡",
            "学习率太小收敛很慢",
            "一般从百分之一开始试",
            "然后看损失曲线再调",
            "这一点大家记一下",
            "接下来讲动量法",
            "动量法会累积之前的梯度方向",
            "所以可以冲出鞍点",
            "这样收敛就更快",
        ]
        .iter()
        .enumerate()
        .map(|(i, text)| TranscriptSegment {
            id: i as i64,
            video_id: "v".into(),
            segment_idx: i as i64,
            start_ms: i as i64 * 5_000 + 240,
            end_ms: i as i64 * 5_000 + 4_900,
            text: (*text).into(),
        })
        .collect()
    }

    const STAMPS: [i64; 2] = [0, 40_000];

    fn settled(answer: &str) -> Settled {
        settle_with(&lecture(), &[], &STAMPS, answer)
    }

    #[test]
    fn a_time_copied_from_the_next_line_goes_back_to_the_sentence() {
        for (answer, expected) in [
            (
                "学习率太大时会在谷底两侧来回震荡[00:40]。动量法可以冲出鞍点[00:40]。",
                "学习率太大时会在谷底两侧来回震荡[00:15]。动量法可以冲出鞍点[00:40]。",
            ),
            (
                "学习率太大时会在谷底两侧来回震荡。[00:40]",
                "学习率太大时会在谷底两侧来回震荡。[00:15]",
            ),
            (
                "- [00:40] 学习率太大时会在谷底两侧来回震荡",
                "- [00:15] 学习率太大时会在谷底两侧来回震荡",
            ),
            (
                "学习率太大时会在谷底两侧来回震荡。（[00:40]）",
                "学习率太大时会在谷底两侧来回震荡。（[00:15]）",
            ),
            (
                "学习率太大时会在谷底两侧来回震荡（见[00:40]）。",
                "学习率太大时会在谷底两侧来回震荡（见[00:15]）。",
            ),
            (
                "学习率太大时会在谷底两侧来回震荡。这句话出现在[00:40]。",
                "学习率太大时会在谷底两侧来回震荡。这句话出现在[00:15]。",
            ),
        ] {
            let got = settled(answer);
            assert_eq!(got.answer, expected);
            assert_eq!(got.moved_to, [15_240]);
        }
    }

    #[test]
    fn times_that_are_right_or_cannot_be_judged_stay() {
        for answer in [
            // 从行首播放几秒就能听到。
            "学习率太大时会在谷底两侧来回震荡[00:00]。",
            "动量法会累积之前的梯度方向[00:40]。",
            // 这句话讲稿里没有，不知道该改到哪里。
            "牛顿第二定律描述力和加速度的关系[00:40]。",
            // 时间写在句首，管的是后面那句（讲稿里没有），不能拿上一句去改。
            "学习率太大时会在谷底两侧来回震荡。\n- [00:40] 牛顿第二定律描述力和加速度的关系",
            // 不是讲稿行首的时间：编的，或者工具读到的，都轮不到这里改。
            "学习率太大时会在谷底两侧来回震荡[00:41]。",
            "没有写时间的回答。",
            "[00:40]",
            "",
        ] {
            let got = settled(answer);
            assert_eq!(got.answer, answer);
            assert!(got.moved_to.is_empty(), "{answer}");
        }
    }

    #[test]
    fn a_slide_shown_at_that_time_keeps_it() {
        let page = SlidePage {
            page_no: 2,
            start_ms: 40_100,
            end_ms: Some(60_000),
            ocr_text: "学习率太大：在谷底两侧来回震荡，甚至发散".into(),
            image_path: String::new(),
        };
        let answer = "学习率太大时会在谷底两侧来回震荡，甚至发散[00:40]。";
        assert_eq!(
            settle_with(&lecture(), &[page], &STAMPS, answer).answer,
            answer
        );
    }

    #[test]
    fn a_time_far_from_the_sentence_is_left_alone() {
        let mut segments = lecture();
        for seg in segments.iter_mut().skip(8) {
            seg.start_ms += 300_000;
            seg.end_ms += 300_000;
        }
        let answer = "学习率太大时会在谷底两侧来回震荡[05:40]。";
        assert_eq!(
            settle_with(&segments, &[], &[0, 340_000], answer).answer,
            answer
        );
    }
}
