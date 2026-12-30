//! 引用校验的依据：模型这一轮**实际看得到**的时间点。
//!
//! 系统提示要求回答里的时间点照抄讲稿或工具结果，但提示只是约束，模型照样会写出材料里
//! 没有的时间。界面把 `[12:34]` 画成可点的跳转，等于替它担保「这里讲过」，所以得逐个核对：
//! 出现在依据里的才可点，对不上的只当普通文字。这里负责收集依据，核对在前端
//! （`lib/citations.ts`）边生成边做。
//!
//! 依据从**交给模型的文本**里取，而不是让每个工具各自上报：工具有二十来个，漏报一个，
//! 那个工具查到的真出处就会被判成编造。从文本里取，模型看得到的就一定收得到。
//! 反过来，模型自己给出的时间不能当依据——`seek_to` 会把模型填的 `at` 原样念回来，
//! 收了它就成了模型给自己作证。

use super::specs::{effective_call, tool_effect, ToolEffect, MORE_TOOLS};
use crate::db::Db;
use crate::error::AppResult;
use crate::llm::ToolCall;
use serde::Serialize;
use std::collections::{HashMap, HashSet};

/// 依据里的一处时间。单个时间点的 `end_ms` 等于 `start_ms`。
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
pub struct EvidenceSpan {
    /// 属于哪个视频；材料里没说清时为 None，界面不会拿它做跳转。
    pub video_id: Option<String>,
    pub start_ms: i64,
    pub end_ms: i64,
}

/// 依据涉及的视频。点了别的视频里的时间要能直接打开那个视频，所以课程和标题一起给。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EvidenceVideo {
    pub video_id: String,
    pub course_id: String,
    pub title: String,
}

/// 文本里的一个时间点：`12:34` 或 `1:02:03`。
struct Clock {
    start: usize,
    end: usize,
    ms: i64,
}

/// `mm:ss` / `h:mm:ss` → 毫秒。秒位必须两位且小于 60：`3:2` 是比分，`16:9` 是画面比例。
pub(crate) fn parse_clock(token: &str) -> Option<i64> {
    let parts: Vec<&str> = token.split(':').collect();
    let (hours, minutes, seconds) = match parts.as_slice() {
        [m, s] if (1..=3).contains(&m.len()) => ("0", *m, *s),
        [h, m, s] if (1..=2).contains(&h.len()) && m.len() == 2 => (*h, *m, *s),
        _ => return None,
    };
    if seconds.len() != 2 {
        return None;
    }
    let (h, m, s): (i64, i64, i64) = (
        hours.parse().ok()?,
        minutes.parse().ok()?,
        seconds.parse().ok()?,
    );
    if s > 59 || (parts.len() == 3 && m > 59) {
        return None;
    }
    Some((h * 3600 + m * 60 + s) * 1000)
}

/// 找出文本里的全部时间点。连续的数字与冒号当成一个整体判断，不从长串里截一段出来。
fn clocks(text: &str) -> Vec<Clock> {
    let bytes = text.as_bytes();
    let mut found = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if !bytes[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b':') {
            i += 1;
        }
        let token = text[start..i].trim_end_matches(':');
        if let Some(ms) = parse_clock(token) {
            found.push(Clock {
                start,
                end: start + token.len(),
                ms,
            });
        }
    }
    found
}

/// 单独写在方括号里的时间点：`[12:34]` 连同方括号在文本里的位置，和它的毫秒数。
pub(crate) fn bracketed_clocks(text: &str) -> Vec<(std::ops::Range<usize>, i64)> {
    let bytes = text.as_bytes();
    clocks(text)
        .into_iter()
        .filter(|clock| {
            clock.start > 0 && bytes[clock.start - 1] == b'[' && bytes.get(clock.end) == Some(&b']')
        })
        .map(|clock| (clock.start - 1..clock.end + 1, clock.ms))
        .collect()
}

/// 两个时间点之间只隔着这些，说明写的是一段区间（课件页停留多久、摘录的起止）。
fn is_range_separator(between: &str) -> bool {
    let core = between.trim_matches(|c: char| c.is_whitespace() || matches!(c, '[' | ']' | '，'));
    matches!(core, "–" | "-" | "—" | "~" | "至" | "到" | "停留到")
}

/// 一段文本里的时间点，成对的合成区间。
fn spans_in(text: &str, video_id: Option<&str>) -> Vec<EvidenceSpan> {
    let found = clocks(text);
    let mut spans = Vec::with_capacity(found.len());
    let mut i = 0;
    while i < found.len() {
        let start_ms = found[i].ms;
        let mut end_ms = start_ms;
        if let Some(next) = found.get(i + 1) {
            if next.ms >= start_ms && is_range_separator(&text[found[i].end..next.start]) {
                end_ms = next.ms;
                i += 1;
            }
        }
        spans.push(EvidenceSpan {
            video_id: video_id.map(str::to_string),
            start_ms,
            end_ms,
        });
        i += 1;
    }
    spans
}

/// 文本里写明的 `video_id=…`。
fn stated_video_id(text: &str) -> Option<&str> {
    let rest = &text[text.find("video_id=")? + "video_id=".len()..];
    let end = rest
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_'))
        .unwrap_or(rest.len());
    (end > 0).then(|| &rest[..end])
}

/// 顶格的 `- ` 或 `3. ` 开始新的一条。工具结果都按条列，视频 id 写在各条自己里面，
/// 而且可能在时间的后面、甚至下一行，所以要整条看。
fn starts_item(line: &str) -> bool {
    if line.starts_with("- ") {
        return true;
    }
    let digits = line.bytes().take_while(u8::is_ascii_digit).count();
    (1..=3).contains(&digits) && line[digits..].starts_with(". ")
}

fn spans_by_item(text: &str, default_video: Option<&str>) -> Vec<EvidenceSpan> {
    let mut items: Vec<String> = Vec::new();
    for line in text.lines() {
        match items.last_mut() {
            Some(current) if !starts_item(line) => {
                current.push('\n');
                current.push_str(line);
            }
            _ => items.push(line.to_string()),
        }
    }
    items
        .iter()
        .flat_map(|item| spans_in(item, stated_video_id(item).or(default_video)))
        .collect()
}

/// 当前视频的讲稿前缀：只认行首那种方括号时间，老师话里说的「三点二十」不算。
///
/// 每行给的是这一段的起点，模型不知道段内某句话具体在哪一秒，所以只收起点、不收整段——
/// 收整段的话相邻各段首尾相接，任何编出来的时间都会落进某一段，等于没有核对。
pub fn from_lecture(prefix: &str, video_id: &str) -> Vec<EvidenceSpan> {
    bracketed_clocks(prefix)
        .into_iter()
        .map(|(_, ms)| EvidenceSpan {
            video_id: Some(video_id.to_string()),
            start_ms: ms,
            end_ms: ms,
        })
        .collect()
}

/// 用户自己说的时间，以及界面报告的播放位置、附图比对结果。
pub fn from_text(text: &str, default_video: Option<&str>) -> Vec<EvidenceSpan> {
    spans_by_item(text, default_video)
}

/// 这个工具的结果算不算课程内容的依据。
///
/// 会生成动作的工具把模型给的时间原样写进结果，不算；`resume_learning` 的时间来自
/// 学习记录，是例外。B 站搜索结果里的时间是视频时长，也不算。
fn carries_evidence(name: &str) -> bool {
    match name {
        "resume_learning" => true,
        "search_bilibili" | MORE_TOOLS => false,
        _ => tool_effect(name) == Some(ToolEffect::ReadOnly),
    }
}

/// 一次工具调用的结果。`content` 要传交给模型的那一份（可能被截断过）：被截掉的它没看到。
pub fn from_tool(call: &ToolCall, content: &str, current_video: Option<&str>) -> Vec<EvidenceSpan> {
    let Ok(call) = effective_call(call) else {
        return Vec::new();
    };
    if !carries_evidence(&call.name) {
        return Vec::new();
    }
    let args: serde_json::Value = serde_json::from_str(&call.arguments).unwrap_or_default();
    let video = args["video_id"]
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .or(current_video);
    if call.name == "get_transcript_around" {
        return from_transcript_window(content, video);
    }
    spans_by_item(content, video)
}

/// 按时间点读的那段原文：读到的字幕从第一句到最后一句整段都算依据，课件页各算一处。
///
/// 第一行是标题，里面的时间是按模型给的 `at` 算出来的，不能算数——那附近没有字幕时，
/// 整个结果就只有这一行。
fn from_transcript_window(content: &str, video_id: Option<&str>) -> Vec<EvidenceSpan> {
    let span = |start_ms: i64, end_ms: i64| EvidenceSpan {
        video_id: video_id.map(str::to_string),
        start_ms,
        end_ms,
    };
    let mut subtitles: Option<(i64, i64)> = None;
    let mut spans = Vec::new();
    for line in content.lines().skip(1) {
        let line = line.trim_start_matches(['▶', ' ']);
        let Some(first) = clocks(line).into_iter().next() else {
            continue;
        };
        if first.start == 0 {
            let (from, to) = subtitles.unwrap_or((first.ms, first.ms));
            subtitles = Some((from.min(first.ms), to.max(first.ms)));
        } else if line.starts_with("第 ") {
            spans.push(span(first.ms, first.ms));
        }
    }
    if let Some((from, to)) = subtitles {
        spans.push(span(from, to));
    }
    spans
}

/// 一次提问里累计的依据。同一处时间常在讲稿、检索结果、历史里反复出现，只推送一次。
pub struct EvidenceLog {
    videos: HashMap<String, EvidenceVideo>,
    seen: HashSet<EvidenceSpan>,
}

impl EvidenceLog {
    /// 视频名册一次读好：核对发生在流式回调里，那里不能再等数据库。
    pub async fn load(db: &Db) -> AppResult<Self> {
        let rows: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT v.id, v.course_id, v.title FROM videos v
             JOIN courses c ON c.id = v.course_id
             WHERE v.deleted_at IS NULL AND c.deleted_at IS NULL",
        )
        .fetch_all(&db.pool)
        .await?;
        Ok(Self {
            videos: rows
                .into_iter()
                .map(|(video_id, course_id, title)| {
                    (
                        video_id.clone(),
                        EvidenceVideo {
                            video_id,
                            course_id,
                            title,
                        },
                    )
                })
                .collect(),
            seen: HashSet::new(),
        })
    }

    /// 记下新依据，返回还没推送过的那些和它们涉及的视频。
    pub fn add(&mut self, spans: Vec<EvidenceSpan>) -> (Vec<EvidenceSpan>, Vec<EvidenceVideo>) {
        let fresh: Vec<EvidenceSpan> = spans
            .into_iter()
            .filter(|span| self.seen.insert(span.clone()))
            .collect();
        let mut ids: Vec<&str> = fresh
            .iter()
            .filter_map(|span| span.video_id.as_deref())
            .collect();
        ids.sort_unstable();
        ids.dedup();
        let videos = ids
            .into_iter()
            .filter_map(|id| self.videos.get(id).cloned())
            .collect();
        (fresh, videos)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(name: &str, arguments: &str) -> ToolCall {
        ToolCall {
            id: "c1".into(),
            name: name.into(),
            arguments: arguments.into(),
        }
    }

    fn span(video: Option<&str>, start_s: i64, end_s: i64) -> EvidenceSpan {
        EvidenceSpan {
            video_id: video.map(str::to_string),
            start_ms: start_s * 1000,
            end_ms: end_s * 1000,
        }
    }

    #[test]
    fn only_real_clock_times_are_picked_up() {
        let ms: Vec<i64> = clocks("比例 16:9，比分 3:2，见 07:10、1:02:03，92:50 和 12:75、1:2:03")
            .iter()
            .map(|clock| clock.ms / 1000)
            .collect();
        assert_eq!(ms, vec![430, 3723, 5570]);
    }

    #[test]
    fn the_lecture_gives_line_starts_and_not_whole_stretches() {
        let prefix = "每行格式 [mm:ss] 文本：\n[00:05] 今天讲贝叶斯\n[00:50] (板书) 先验\n[01:30] 下午 3:20 有答疑";
        assert_eq!(
            from_lecture(prefix, "v1"),
            vec![
                span(Some("v1"), 5, 5),
                span(Some("v1"), 50, 50),
                span(Some("v1"), 90, 90),
            ]
        );
    }

    #[test]
    fn every_search_hit_belongs_to_the_video_it_names() {
        let content = "- 《第一讲》05:10 video_id=v1（字幕，这句开始说的时刻）：先验\n\
                       - 《第二讲》12:00 video_id=v2（课件第 3 页，画面上停留 12:00–13:30）：似然\n\
                       - 《当前视频》07:00 （字幕，这句开始说的时刻）：后验";
        let spans = from_tool(
            &call("search_content", r#"{"query":"贝叶斯"}"#),
            content,
            Some("cur"),
        );
        assert_eq!(
            spans,
            vec![
                span(Some("v1"), 310, 310),
                span(Some("v2"), 720, 720),
                span(Some("v2"), 720, 810),
                span(Some("cur"), 420, 420),
            ]
        );
    }

    #[test]
    fn a_video_id_on_the_next_line_still_counts_for_the_item() {
        let content = "当前共有 1 张到期复习卡：\n- 《课 / 第二讲》08:20：什么是似然\n  定位参数：video_id=v2";
        assert_eq!(
            from_tool(&call("list_due_reviews", "{}"), content, Some("cur")),
            vec![span(Some("v2"), 500, 500)]
        );
    }

    #[test]
    fn a_tool_that_echoes_the_models_own_time_is_not_evidence() {
        // 模型编一个时间去 seek_to，工具原样念回「已定位到 12:34」。收了它就是自己给自己作证。
        for name in ["seek_to", "open_video", "create_card"] {
            assert!(from_tool(
                &call(name, r#"{"at":"12:34"}"#),
                "已定位到 12:34。点击下方按钮后才会跳转。",
                Some("cur")
            )
            .is_empty());
        }
        // 读不到原文时，结果里只剩按模型给的时间拼出来的那一行。
        assert!(from_tool(
            &call("get_transcript_around", r#"{"at":"12:34"}"#),
            "《第一讲》在 12:34 附近没有字幕或课件文字，可能还没转写。",
            Some("cur")
        )
        .is_empty());
        assert!(from_tool(
            &call("search_bilibili", r#"{"query":"x"}"#),
            "- 贝叶斯讲解 12:34",
            Some("cur")
        )
        .is_empty());
    }

    #[test]
    fn a_transcript_window_covers_everything_that_was_read() {
        let content = "《第一讲》11:34–13:04 的原文，播放位置 12:34（▶ 标出当时那句）：\n\n\
                       字幕：\n12:20 先看定义\n▶ 12:31 这里有个 3:20 的比例\n12:45 再看例题\n\n\
                       课件：\n第 4 页（11:58 起）：贝叶斯公式\n";
        assert_eq!(
            from_tool(
                &call("get_transcript_around", r#"{"video_id":"v9"}"#),
                content,
                Some("cur")
            ),
            vec![span(Some("v9"), 718, 718), span(Some("v9"), 740, 765)]
        );
    }

    #[test]
    fn a_tool_reached_through_the_catalogue_counts_like_the_tool_itself() {
        let spans = from_tool(
            &call(
                "call_more_tool",
                r#"{"name":"list_clips","arguments":{"video_id":"v3"}}"#,
            ),
            "用户在《第三讲》里摘的片段：\n- [01:00]–[01:30] 备注：重点",
            Some("cur"),
        );
        assert_eq!(spans, vec![span(Some("v3"), 60, 90)]);
    }

    #[tokio::test]
    async fn evidence_is_pushed_once_and_carries_where_to_jump() {
        let db = Db::connect_and_migrate(&crate::db::test_db_path("evidence-log"))
            .await
            .unwrap();
        sqlx::query("INSERT INTO courses(id,name,root_path,created_at,updated_at) VALUES('c1','统计','/tmp/c1',0,0)")
            .execute(&db.pool)
            .await
            .unwrap();
        for (id, deleted) in [("v1", None), ("gone", Some(1_i64))] {
            sqlx::query(
                "INSERT INTO videos(id,course_id,title,source_type,file_path,data_dir,created_at,deleted_at)
                 VALUES(?,'c1','第一讲','local','/tmp/a.mp4','/tmp',0,?)",
            )
            .bind(id)
            .bind(deleted)
            .execute(&db.pool)
            .await
            .unwrap();
        }
        let mut log = EvidenceLog::load(&db).await.unwrap();
        let (spans, videos) = log.add(vec![span(Some("v1"), 5, 5), span(Some("gone"), 6, 6)]);
        assert_eq!(spans.len(), 2);
        // 进了回收站的视频打不开，不给跳转目标。
        assert_eq!(
            videos,
            vec![EvidenceVideo {
                video_id: "v1".into(),
                course_id: "c1".into(),
                title: "第一讲".into(),
            }]
        );
        let (again, videos) = log.add(vec![span(Some("v1"), 5, 5)]);
        assert!(again.is_empty() && videos.is_empty());
    }
}
