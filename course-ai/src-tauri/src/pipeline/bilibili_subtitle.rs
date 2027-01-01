//! B 站在线字幕：不下载视频，只取字幕。
//!
//! 「在线看」的讲次靠它拿文稿：先问 `view` 要 aid / cid / 时长 / 封面，再问播放器接口
//! （`x/player/wbi/v2`）要字幕轨，挑一条取回 JSON，换成 SRT 交给和「自带字幕」同一条路。
//!
//! 只发 HTTP 请求、不用 yt-dlp，所以手机上也能用。字幕文件只从 B 站自己的域名取，不带 Cookie。
//!
//! 已知的坑（社区里反复有人报）：
//! - 没登录时字幕列表是空的，`need_login_subtitle` 为 true；登录过期也是这样。
//! - AI 字幕偶尔给成别的视频的：地址里写着它属于哪个 aid + cid，对不上就再问一次。
//! - `subtitle_url` 偶尔是空串，再问一次就有了。
//! - 网络偶尔抖一下（代理首连慢、DNS 慢、CDN 回错误码）：播放器接口或字幕文件没连上，
//!   也整套再问一次，别让一次抖动把整次整理打断。

use crate::error::{AppError, AppResult};
use crate::pipeline::ai::ChapterDraft;
use crate::pipeline::bilibili_extra::{api_data, http_get, http_get_bytes, view_data};
use crate::pipeline::subtitle::{SubSegment, MAX_SUBTITLE_BYTES};
use serde::Serialize;
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// 字幕地址不对（空的、别的视频的）时，一共问几次。
const PLAYER_ATTEMPTS: usize = 3;
const PLAYER_RETRY_DELAY: Duration = Duration::from_millis(800);
/// `view` 的应答留多久。几 P 的视频一起导入时每一 P 都要问，答的是同一份。
const VIEW_FRESH: Duration = Duration::from_secs(10 * 60);
const VIEWS_KEPT: usize = 8;
/// 字幕最后一句比视频晚这么多还算正常（片尾、时长取整）。
const DURATION_SLACK_MS: i64 = 30_000;
/// 封面缩到这么大：和本机截的首帧一样的比例，够课程卡片和「在线看」的画面用。
const COVER_STYLE: &str = "@960w_540h_1c.jpg";
const MAX_COVER_BYTES: usize = 8 * 1024 * 1024;

/// 里面的「需要登录」是给前端认的（`lib/bilibiliCookies` 的 `looksLikeCookieError`）。
pub const NEED_LOGIN_MESSAGE: &str =
    "B 站的字幕需要登录才给：先登录 B 站（登录过的话，可能过期了）";
/// 没有字幕，语音识别也用不上：电脑上是还没配好，手机上不做这一步。
pub const NO_SUBTITLE_MESSAGE: &str = if cfg!(any(target_os = "android", target_os = "ios")) {
    "这个视频在 B 站上没有字幕：可以用自己的字幕文件，或者在电脑上导入（会用语音识别）"
} else {
    "这个视频在 B 站上没有字幕，语音识别也尚未配置：在 设置 → 语音识别 里配好再试，或者用自己的字幕文件"
};
const WRONG_SUBTITLE_MESSAGE: &str = "B 站这次给的字幕对不上这个视频，过一会儿再试";
const NETWORK_MESSAGE: &str = "B 站没连上（网络或代理不通），过一会儿再试";
const SUBTITLE_NETWORK_MESSAGE: &str = "B 站字幕没取到（网络连不上），过一会儿再试";

/// 视频的一 P：第几 P、叫什么。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct OnlinePart {
    pub part: u32,
    pub title: String,
}

/// 一个分 P：取字幕、建讲次要用的几样。
#[derive(Debug, Clone, PartialEq)]
pub struct PageInfo {
    pub aid: i64,
    pub cid: i64,
    /// 整个视频的标题。
    pub title: String,
    /// 这一 P 自己的名字；只有一 P 时和标题一样的多，不用它。
    pub part_title: String,
    /// 整个视频的各 P（只有一 P 时就一条）。
    pub parts: Vec<OnlinePart>,
    pub duration_ms: Option<i64>,
    /// 封面地址：几 P 的视频用这一 P 的首帧（封面都一样，分不出哪讲是哪讲），没有就用封面。
    pub covers: Vec<String>,
}

impl PageInfo {
    /// 没人给标题时用哪个：几 P 的视频用这一 P 的名字。
    pub fn lecture_title(&self) -> String {
        if self.parts.len() > 1 && !self.part_title.is_empty() {
            self.part_title.clone()
        } else {
            self.title.clone()
        }
    }
}

/// 问 `view` 接口要这一 P 的信息。
pub async fn page_info(bvid: &str, part: u32, cookies: Option<&str>) -> AppResult<PageInfo> {
    static VIEWS: Mutex<VecDeque<(String, Instant, Arc<Value>)>> = Mutex::new(VecDeque::new());
    let known = VIEWS
        .lock()
        .unwrap()
        .iter()
        .find(|(id, at, _)| id == bvid && at.elapsed() < VIEW_FRESH)
        .map(|(_, _, data)| data.clone());
    let data = match known {
        Some(data) => data,
        None => {
            let data = Arc::new(view_data(bvid, cookies).await?);
            let mut views = VIEWS.lock().unwrap();
            views.retain(|(id, _, _)| id != bvid);
            views.push_front((bvid.into(), Instant::now(), data.clone()));
            views.truncate(VIEWS_KEPT);
            data
        }
    };
    parse_page_info(&data, part)
}

fn parse_page_info(data: &Value, part: u32) -> AppResult<PageInfo> {
    let text = |value: &Value| value.as_str().unwrap_or("").trim().to_string();
    let empty = Vec::new();
    let pages = data["pages"].as_array().unwrap_or(&empty);
    let page = pages
        .iter()
        .find(|page| page["page"].as_u64() == Some(u64::from(part)));
    // 指定了第几 P 却没有：别悄悄拿第一 P 的字幕充数。
    if page.is_none() && part != 1 {
        return Err(AppError::Pipeline(format!("这个视频没有第 {part} P")));
    }
    let seconds = page
        .and_then(|page| page["duration"].as_i64())
        .or_else(|| data["duration"].as_i64())
        .filter(|seconds| *seconds > 0);
    let aid = data["aid"].as_i64().unwrap_or(0);
    let cid = page
        .and_then(|page| page["cid"].as_i64())
        .or_else(|| data["cid"].as_i64())
        .unwrap_or(0);
    if aid == 0 || cid == 0 {
        return Err(AppError::Pipeline(
            "bilibili view 响应缺少 aid / cid".into(),
        ));
    }
    let mut covers = Vec::new();
    if pages.len() > 1 {
        covers.extend(page.map(|page| text(&page["first_frame"])));
    }
    covers.push(text(&data["pic"]));
    covers.retain(|url| !url.is_empty());
    Ok(PageInfo {
        aid,
        cid,
        title: text(&data["title"]),
        part_title: page.map(|page| text(&page["part"])).unwrap_or_default(),
        parts: pages
            .iter()
            .filter_map(|page| {
                Some(OnlinePart {
                    part: u32::try_from(page["page"].as_u64()?).ok()?,
                    title: text(&page["part"]),
                })
            })
            .collect(),
        duration_ms: seconds.map(|seconds| seconds * 1000),
        covers,
    })
}

/// 播放器接口里的一条字幕轨。
#[derive(Debug, Clone, PartialEq)]
pub struct Track {
    /// B 站的语言代码（`zh-CN`、`ai-zh`、`en-US`…），和 yt-dlp 列出来的一样。
    pub lang: String,
    pub ai: bool,
    /// 可能是空串（B 站偶尔这样，再问一次就有）。
    pub url: String,
}

/// 字幕取到了，或者为什么没有。
#[derive(Debug, Clone, PartialEq)]
pub enum Lookup {
    Found(Fetched),
    /// 要登录才给（没登录，或登录过期了）。
    NeedLogin,
    /// 这个视频没有字幕。
    Missing,
}

/// 播放器接口答的两样：字幕，和 UP 主自己分好的章节（没分、分得太粗就是空的）。
#[derive(Debug)]
pub struct Answer {
    pub subtitle: Lookup,
    pub chapters: Vec<ChapterDraft>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Fetched {
    pub lang: String,
    pub segments: Vec<SubSegment>,
}

fn parse_tracks(data: &Value) -> Vec<Track> {
    data["subtitle"]["subtitles"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .filter_map(|row| {
                    let lang = row["lan"].as_str()?.trim().to_string();
                    let url = row["subtitle_url"].as_str().unwrap_or("").trim();
                    Some(Track {
                        ai: lang.starts_with("ai-") || row["type"].as_i64() == Some(1),
                        lang,
                        url: if url.starts_with("//") {
                            format!("https:{url}")
                        } else {
                            url.to_string()
                        },
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 少于这么多章的不算分过：标一两处「看点」的多，当章节太粗。
const MIN_CHAPTERS: usize = 3;
/// 几章加起来至少占视频的几成；比赛录像里标的「看点」是零星几段。
const CHAPTERS_COVER: f64 = 0.8;

/// UP 主分好的章节（进度条上那几段）：`view_points` 里一段一条，只有名字和起止秒数。
/// 第一章从头算起，每章到下一章开头为止。
fn parse_chapters(data: &Value, duration_ms: Option<i64>) -> Vec<ChapterDraft> {
    let ms = |value: &Value| value.as_f64().map(|seconds| (seconds * 1000.0) as i64);
    let mut chapters: Vec<ChapterDraft> = data["view_points"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let title: String = row["content"].as_str()?.trim().chars().take(40).collect();
            let (start_ms, end_ms) = (ms(&row["from"])?, ms(&row["to"])?);
            (!title.is_empty() && start_ms >= 0 && end_ms > start_ms).then_some(ChapterDraft {
                title,
                summary: String::new(),
                start_ms,
                end_ms,
            })
        })
        .collect();
    chapters.sort_by_key(|chapter| chapter.start_ms);
    chapters.dedup_by_key(|chapter| chapter.start_ms);
    let end = duration_ms.or_else(|| chapters.last().map(|last| last.end_ms));
    let Some(end) = end.filter(|end| chapters.last().is_some_and(|last| last.start_ms < *end))
    else {
        return Vec::new();
    };
    let covered: i64 = chapters
        .iter()
        .map(|chapter| chapter.end_ms.min(end) - chapter.start_ms)
        .sum();
    if chapters.len() < MIN_CHAPTERS || (covered as f64) < end as f64 * CHAPTERS_COVER {
        return Vec::new();
    }
    chapters[0].start_ms = 0;
    for index in 0..chapters.len() {
        chapters[index].end_ms = chapters.get(index + 1).map_or(end, |next| next.start_ms);
    }
    chapters
}

/// 挑哪一条：点名要的语言 > UP 主传的中文 > AI 中文 > 别的语言（UP 主传的优先）。
fn pick<'a>(tracks: &'a [Track], prefer: Option<&str>) -> Option<&'a Track> {
    let rank = |track: &Track| {
        let chinese = track.lang.trim_start_matches("ai-").starts_with("zh");
        match (prefer == Some(track.lang.as_str()), chinese, track.ai) {
            (true, _, _) => 0,
            (_, true, false) => 1,
            (_, true, true) => 2,
            (_, false, false) => 3,
            (_, false, true) => 4,
        }
    };
    tracks.iter().min_by_key(|track| rank(track))
}

/// AI 字幕的文件名是「aid + cid + 32 位十六进制」。认得出这个写法、写的却是别的视频时返回 true；
/// 认不出（UP 主传的字幕、B 站换了写法）不乱猜。
fn belongs_to_another_video(url: &str, aid: i64, cid: i64) -> bool {
    let Some((_, name)) = url
        .split(['?', '#'])
        .next()
        .and_then(|path| path.split_once("/ai_subtitle/"))
    else {
        return false;
    };
    let name = name.rsplit('/').next().unwrap_or(name);
    if name.len() <= 32 || !name.is_ascii() {
        return false;
    }
    let (ids, hash) = name.split_at(name.len() - 32);
    ids.bytes().all(|b| b.is_ascii_digit())
        && hash.bytes().all(|b| b.is_ascii_hexdigit())
        && ids != format!("{aid}{cid}")
}

/// 字幕、封面只从 B 站自己的域名取。
fn bilibili_asset(url: &str) -> Option<String> {
    let mut url = reqwest::Url::parse(url).ok()?;
    if url.scheme() == "http" {
        url.set_scheme("https").ok()?;
    }
    let host = url.host_str()?;
    let known = ["hdslb.com", "bilibili.com", "biliimg.com"]
        .iter()
        .any(|site| host == *site || host.ends_with(&format!(".{site}")));
    (url.scheme() == "https" && known && url.port().is_none() && url.username().is_empty())
        .then(|| url.to_string())
}

/// 取这一 P 的字幕和 UP 主分的章节。没连上、风控、B 站报错走 `Err`；没登录、没有字幕是正常的答复。
/// 连不上或字幕文件回了错误码时重问几次（每次都重新要字幕地址），还不行才报错。
pub async fn fetch(
    page: &PageInfo,
    cookies: Option<&str>,
    prefer: Option<&str>,
) -> AppResult<Answer> {
    let mut last_error = None;
    for attempt in 0..PLAYER_ATTEMPTS {
        if attempt > 0 {
            tokio::time::sleep(PLAYER_RETRY_DELAY).await;
        }
        let url = format!(
            "https://api.bilibili.com/x/player/wbi/v2?aid={}&cid={}",
            page.aid, page.cid
        );
        let (status, body) = match http_get(&url, cookies).await {
            Ok(reply) => reply,
            Err(error) => {
                tracing::warn!(%error, attempt, "B 站播放器接口没连上，重试");
                last_error = Some(AppError::Pipeline(NETWORK_MESSAGE.into()));
                continue;
            }
        };
        let data = api_data("player", status, &body, "")?;
        let answer = |subtitle| Answer {
            subtitle,
            chapters: parse_chapters(&data, page.duration_ms),
        };
        let tracks = parse_tracks(&data);
        let Some(track) = pick(&tracks, prefer) else {
            return Ok(answer(
                if data["need_login_subtitle"].as_bool() == Some(true) {
                    Lookup::NeedLogin
                } else {
                    Lookup::Missing
                },
            ));
        };
        if track.url.is_empty() || belongs_to_another_video(&track.url, page.aid, page.cid) {
            last_error = Some(AppError::Pipeline(WRONG_SUBTITLE_MESSAGE.into()));
            continue;
        }
        let url = bilibili_asset(&track.url)
            .ok_or_else(|| AppError::Pipeline("字幕地址不是 B 站的，没有取".into()))?;
        let (status, body) = match http_get_bytes(&url, None).await {
            Ok(reply) => reply,
            Err(error) => {
                tracing::warn!(%error, attempt, "B 站字幕文件没连上，重试");
                last_error = Some(AppError::Pipeline(SUBTITLE_NETWORK_MESSAGE.into()));
                continue;
            }
        };
        if !status.is_success() {
            tracing::warn!(status = status.as_u16(), attempt, "B 站字幕文件没取到，重试");
            last_error = Some(AppError::Pipeline(format!(
                "B 站字幕没取到（HTTP {status}），过一会儿再试"
            )));
            continue;
        }
        if body.len() > MAX_SUBTITLE_BYTES {
            return Err(AppError::Pipeline("B 站给的字幕太大，没有取".into()));
        }
        let segments = parse_body(&body)?;
        if segments.is_empty() {
            return Ok(answer(Lookup::Missing));
        }
        if !fits_duration(&segments, page.duration_ms) {
            last_error = Some(AppError::Pipeline(WRONG_SUBTITLE_MESSAGE.into()));
            continue;
        }
        return Ok(answer(Lookup::Found(Fetched {
            lang: track.lang.clone(),
            segments,
        })));
    }
    Err(last_error.unwrap_or_else(|| AppError::Pipeline(WRONG_SUBTITLE_MESSAGE.into())))
}

/// 字幕 JSON：`{"body":[{"from":秒,"to":秒,"content":"…"}]}`。用户自己从 B 站存下来的也是这种。
pub(crate) fn parse_body(bytes: &[u8]) -> AppResult<Vec<SubSegment>> {
    let value: Value = serde_json::from_slice(bytes)
        .map_err(|error| AppError::Pipeline(format!("B 站字幕读不懂：{error}")))?;
    let ms = |value: &Value| {
        value
            .as_f64()
            .filter(|seconds| seconds.is_finite() && *seconds >= 0.0)
            .map(|seconds| (seconds * 1000.0).round() as i64)
    };
    let mut segments: Vec<SubSegment> = value["body"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .filter_map(|row| {
                    let start_ms = ms(&row["from"])?;
                    let end_ms = ms(&row["to"])?.max(start_ms);
                    // 一条里的换行只是排版（两行字幕），合成一行。
                    let text = row["content"]
                        .as_str()?
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ");
                    (!text.is_empty()).then_some(SubSegment {
                        start_ms,
                        end_ms,
                        text,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    segments.sort_by_key(|segment| segment.start_ms);
    Ok(segments)
}

/// 字幕和视频是不是一样长：最后一句开始得比视频结束还晚，就是别的视频的。
pub fn fits_duration(segments: &[SubSegment], duration_ms: Option<i64>) -> bool {
    match (segments.last(), duration_ms) {
        (Some(last), Some(duration)) => last.start_ms <= duration + DURATION_SLACK_MS,
        _ => true,
    }
}

/// 写成 SRT：之后和下载来的「自带字幕」走同一条路。
pub fn to_srt(segments: &[SubSegment]) -> String {
    let clock = |ms: i64| {
        format!(
            "{:02}:{:02}:{:02},{:03}",
            ms / 3_600_000,
            ms / 60_000 % 60,
            ms / 1000 % 60,
            ms % 1000
        )
    };
    segments
        .iter()
        .enumerate()
        .map(|(index, segment)| {
            format!(
                "{}\n{} --> {}\n{}\n",
                index + 1,
                clock(segment.start_ms),
                clock(segment.end_ms),
                segment.text
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 封面图（JPEG）。取不到就没有，不算失败：课程里照样有块黑板。
pub async fn cover_jpeg(page: &PageInfo) -> Option<Vec<u8>> {
    for url in &page.covers {
        let Some(url) = bilibili_asset(url) else {
            continue;
        };
        // 先要 B 站裁好的 16:9 JPEG，图床不认这个后缀时再取原图自己转。
        for candidate in [format!("{url}{COVER_STYLE}"), url.clone()] {
            let Ok((status, bytes)) = http_get_bytes(&candidate, None).await else {
                continue;
            };
            if !status.is_success() || bytes.len() > MAX_COVER_BYTES {
                continue;
            }
            if let Some(jpeg) = crate::pipeline::document_images::to_jpeg(&bytes) {
                return Some(jpeg);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn view() -> Value {
        json!({
            "aid": 101, "cid": 11, "title": "线性代数的本质", "duration": 900,
            "pic": "http://i0.hdslb.com/bfs/archive/cover.jpg",
            "pages": [
                {"cid": 11, "page": 1, "part": "00 序言", "duration": 300,
                 "first_frame": "http://i0.hdslb.com/bfs/storyff/a.jpg"},
                {"cid": 12, "page": 2, "part": "01 向量究竟是什么", "duration": 600}
            ]
        })
    }

    #[test]
    fn the_uploaders_own_chapters_are_used_when_they_cover_the_video() {
        let point = |from: f64, to: f64, name: &str| json!({"type": 2, "from": from, "to": to, "content": name});
        let of = |points: Vec<Value>, duration| {
            parse_chapters(&json!({ "view_points": points }), duration)
                .into_iter()
                .map(|chapter| (chapter.title, chapter.start_ms, chapter.end_ms))
                .collect::<Vec<_>>()
        };
        // 顺序不对的排好；第一章从头算起，中间不留空，最后一章到片尾。
        assert_eq!(
            of(
                vec![
                    point(300.0, 590.0, "例题"),
                    point(3.0, 60.0, " 引入 "),
                    point(61.0, 300.0, "定义"),
                ],
                Some(600_000)
            ),
            [
                ("引入".to_string(), 0, 61_000),
                ("定义".to_string(), 61_000, 300_000),
                ("例题".to_string(), 300_000, 600_000),
            ]
        );
        // 只标了一两处、零星几段看点、没分过、章节比视频还长：都不算。
        let short = vec![point(0.0, 300.0, "上"), point(300.0, 600.0, "下")];
        assert!(of(short, Some(600_000)).is_empty());
        let highlights = (0..4)
            .map(|n| point(n as f64 * 100.0, n as f64 * 100.0 + 5.0, "看点"))
            .collect();
        assert!(of(highlights, Some(600_000)).is_empty());
        assert!(of(Vec::new(), Some(600_000)).is_empty());
        let another = (0..4)
            .map(|n| point(n as f64 * 100.0, n as f64 * 100.0 + 100.0, "别的视频"))
            .collect();
        assert!(of(another, Some(200_000)).is_empty());
    }

    #[test]
    fn a_part_brings_its_own_name_length_and_first_frame() {
        let second = parse_page_info(&view(), 2).unwrap();
        assert_eq!((second.aid, second.cid), (101, 12));
        assert_eq!(second.lecture_title(), "01 向量究竟是什么");
        assert_eq!(second.duration_ms, Some(600_000));
        let names: Vec<_> = second
            .parts
            .iter()
            .map(|one| (one.part, one.title.as_str()))
            .collect();
        assert_eq!(names, [(1, "00 序言"), (2, "01 向量究竟是什么")]);
        assert_eq!(
            second.covers,
            ["http://i0.hdslb.com/bfs/archive/cover.jpg"],
            "这一 P 没有首帧就用封面"
        );
        let first = parse_page_info(&view(), 1).unwrap();
        assert_eq!(first.covers[0], "http://i0.hdslb.com/bfs/storyff/a.jpg");
        assert!(
            parse_page_info(&view(), 3).is_err(),
            "没有的分 P 不拿第一 P 充数"
        );
    }

    #[test]
    fn a_single_part_video_is_named_after_the_video() {
        let data = json!({
            "aid": 7, "cid": 8, "title": "一小时讲完极限", "duration": 3600,
            "pic": "https://i1.hdslb.com/c.jpg",
            "pages": [{"cid": 8, "page": 1, "part": "final_v2", "duration": 3600,
                       "first_frame": "https://i1.hdslb.com/f.jpg"}]
        });
        let page = parse_page_info(&data, 1).unwrap();
        assert_eq!(page.lecture_title(), "一小时讲完极限");
        assert_eq!(page.covers, ["https://i1.hdslb.com/c.jpg"]);
    }

    fn track(lang: &str) -> Track {
        Track {
            lang: lang.into(),
            ai: lang.starts_with("ai-"),
            url: String::new(),
        }
    }

    #[test]
    fn chinese_written_by_people_comes_first_unless_a_language_is_asked_for() {
        let tracks = [
            track("ai-en"),
            track("en-US"),
            track("ai-zh"),
            track("zh-Hans"),
        ];
        assert_eq!(pick(&tracks, None).unwrap().lang, "zh-Hans");
        assert_eq!(pick(&tracks[..3], None).unwrap().lang, "ai-zh");
        assert_eq!(pick(&tracks[..2], None).unwrap().lang, "en-US");
        assert_eq!(pick(&tracks, Some("ai-en")).unwrap().lang, "ai-en");
        assert_eq!(pick(&tracks, Some("ja")).unwrap().lang, "zh-Hans");
        assert!(pick(&[], None).is_none());
    }

    #[test]
    fn tracks_keep_empty_addresses_and_fill_in_the_scheme() {
        let data = json!({"subtitle": {"subtitles": [
            {"lan": "ai-zh", "type": 1, "subtitle_url": "//aisubtitle.hdslb.com/bfs/x?auth_key=1"},
            {"lan": "zh-CN", "type": 0, "subtitle_url": ""}
        ]}});
        let tracks = parse_tracks(&data);
        assert_eq!(
            tracks[0].url,
            "https://aisubtitle.hdslb.com/bfs/x?auth_key=1"
        );
        assert!(tracks[0].ai);
        assert!(!tracks[1].ai && tracks[1].url.is_empty());
        assert!(parse_tracks(&json!({})).is_empty());
    }

    #[test]
    fn an_ai_subtitle_naming_another_video_is_caught() {
        let hash = "0123456789abcdef0123456789abcdef";
        let url = |ids: &str| {
            format!("https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/{ids}{hash}?auth_key=9")
        };
        assert!(!belongs_to_another_video(&url("10112"), 101, 12));
        assert!(belongs_to_another_video(&url("99912"), 101, 12));
        // 认不出的写法不乱猜。
        assert!(!belongs_to_another_video(
            "https://i0.hdslb.com/bfs/subtitle/abc.json",
            101,
            12
        ));
        assert!(!belongs_to_another_video(
            "https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/新写法",
            101,
            12
        ));
    }

    #[test]
    fn only_bilibili_hosts_over_https_are_fetched() {
        assert_eq!(
            bilibili_asset("http://i0.hdslb.com/a.jpg").as_deref(),
            Some("https://i0.hdslb.com/a.jpg")
        );
        for url in [
            "https://hdslb.com.evil.example/a",
            "https://evilhdslb.com/a",
            "https://127.0.0.1/a",
            "file:///etc/passwd",
            "https://i0.hdslb.com:8443/a",
            "https://user@i0.hdslb.com/a",
        ] {
            assert!(bilibili_asset(url).is_none(), "{url}");
        }
    }

    #[test]
    fn the_body_becomes_srt_that_reads_back_the_same() {
        let body = json!({"body": [
            {"from": 3661.5, "to": 3663.25, "content": "第二句\n换行"},
            {"from": 0.4, "to": 2.0, "content": "第一句"},
            {"from": 5, "to": 6, "content": "  "},
            {"to": 6, "content": "没有开始时间"}
        ]});
        let segments = parse_body(body.to_string().as_bytes()).unwrap();
        assert_eq!(segments.len(), 2);
        assert_eq!(segments[0].text, "第一句");
        assert_eq!(segments[1].text, "第二句 换行");
        assert_eq!(
            crate::pipeline::subtitle::parse_subtitle(&to_srt(&segments)),
            segments
        );
        assert!(parse_body(b"<html>").is_err());
    }

    #[test]
    fn a_subtitle_longer_than_the_video_is_not_its_own() {
        let at = |start_ms| {
            [SubSegment {
                start_ms,
                end_ms: start_ms + 1000,
                text: "句".into(),
            }]
        };
        assert!(fits_duration(&at(610_000), Some(600_000)));
        assert!(!fits_duration(&at(700_000), Some(600_000)));
        assert!(fits_duration(&at(700_000), None));
    }

    /// 联网冒烟（默认不跑）：接口还认不认、没登录时说不说得清「要登录」。设了
    /// COURSEPILOT_BILIBILI_COOKIES 再真的取一份字幕。
    #[tokio::test]
    #[ignore = "联网：B 站接口冒烟"]
    async fn live_bilibili_player_still_answers_about_subtitles() {
        let bvid =
            std::env::var("COURSEPILOT_BILIBILI_BVID").unwrap_or_else(|_| "BV1ys411472E".into());
        let page = page_info(&bvid, 2, None)
            .await
            .unwrap_or_else(|error| panic!("view：{error}"));
        assert!(page.duration_ms.is_some() && !page.covers.is_empty());
        let lookup = fetch(&page, None, None)
            .await
            .unwrap_or_else(|error| panic!("player：{error}"))
            .subtitle;
        assert!(
            matches!(lookup, Lookup::NeedLogin | Lookup::Missing),
            "没登录也给字幕了：{lookup:?}"
        );
        // 这个视频 UP 主分过章节，没登录也给。
        let split = page_info("BV1vL411G7N7", 1, None).await.unwrap();
        let chapters = fetch(&split, None, None).await.unwrap().chapters;
        eprintln!("{} 分了 {} 章：{chapters:?}", split.title, chapters.len());
        assert!(!chapters.is_empty(), "章节的格式变了");
        let Ok(path) = std::env::var("COURSEPILOT_BILIBILI_COOKIES") else {
            eprintln!("{}：{lookup:?}", page.lecture_title());
            return;
        };
        let cookies =
            crate::pipeline::bilibili_extra::cookie_header_from_setting(Some(&path)).unwrap();
        match fetch(&page, Some(&cookies), None).await.unwrap().subtitle {
            Lookup::Found(found) => eprintln!("{} {} 句", found.lang, found.segments.len()),
            other => panic!("登录了还是没有字幕：{other:?}"),
        }
    }
}
