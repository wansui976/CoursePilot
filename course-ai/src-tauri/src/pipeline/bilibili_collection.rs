//! 读 B 站的合集：里面有哪几集、各叫什么、多长。
//!
//! 只发 HTTP 请求，不用 yt-dlp——手机上没有它，导入和订阅合集都靠这里。认四种链接：
//! 合集（season）、视频列表（series）、有好几 P 的视频，和在合集里的一个视频（B 站 App
//! 分享出来的多半是这种，`view` 的应答里就带着整个合集）；指向它们的 b23.tv 短链也认。

use crate::commands::online_study::{canonical_url, short_link_target};
use crate::error::{AppError, AppResult};
use crate::pipeline::bilibili_extra::{api_data, cookie_header_for_setting, http_get, view_data};
use crate::pipeline::download::{PlaylistEpisode, PlaylistInfo};
use crate::pipeline::request_pacing::{pace, Platform};
use serde_json::Value;

/// 一页要几集（B 站网页自己也是这个数）。
const PAGE_SIZE: usize = 30;
/// 最多翻几页。到了还没完就报错，不拿半份清单当整份——订阅会把没列出来的当成新的。
const MAX_PAGES: usize = 100;

#[derive(Debug, PartialEq, Eq)]
enum Source {
    Video { bvid: String },
    Season { mid: String, id: String },
    Series { mid: String, id: String },
}

/// 链接指的是哪一种；认不出（UP 主的投稿页、别的网站）是 `None`。
fn source_of(link: &str) -> Option<Source> {
    if let Some((_, bvid, _)) = canonical_url(link) {
        return Some(Source::Video { bvid });
    }
    let url = reqwest::Url::parse(link.trim()).ok()?;
    let query = |name: &str| {
        url.query_pairs()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
    };
    let number = |text: &str| {
        ((1..=20).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit()))
            .then(|| text.to_string())
    };
    let path: Vec<&str> = url
        .path_segments()?
        .filter(|part| !part.is_empty())
        .collect();
    match (url.host_str()?, path.as_slice()) {
        ("space.bilibili.com", [mid, "lists", id]) => {
            let (mid, id) = (number(mid)?, number(id)?);
            Some(if query("type").as_deref() == Some("series") {
                Source::Series { mid, id }
            } else {
                Source::Season { mid, id }
            })
        }
        ("space.bilibili.com", [mid, "channel", kind]) => {
            let (mid, id) = (number(mid)?, number(&query("sid")?)?);
            match *kind {
                "collectiondetail" => Some(Source::Season { mid, id }),
                "seriesdetail" => Some(Source::Series { mid, id }),
                _ => None,
            }
        }
        // 在合集里点开播放的那种页面：带着正在放的那个视频。
        ("www.bilibili.com" | "bilibili.com" | "m.bilibili.com", ["list", _]) => {
            let video = format!("https://www.bilibili.com/video/{}", query("bvid")?);
            canonical_url(&video).map(|(_, bvid, _)| Source::Video { bvid })
        }
        _ => None,
    }
}

/// 列出各集。`cookies` 是设置里存的那份（文件路径）。
pub async fn list(link: &str, cookies: Option<&str>) -> AppResult<PlaylistInfo> {
    let target = match short_code(link) {
        Some(code) => short_link_target(&code).await,
        None => None,
    };
    let source = source_of(target.as_deref().unwrap_or(link)).ok_or_else(|| {
        AppError::Config(
            "没认出是哪个 B 站合集。手机上能读 B 站的合集、视频列表，和有好几 P 的视频；UP 主的投稿页和别的网站要在电脑上导入"
                .into(),
        )
    })?;
    let cookies = cookie_header_for_setting(cookies.map(str::to_owned)).await;
    let cookies = cookies.as_deref();
    match source {
        Source::Video { bvid } => {
            pace(Platform::Bilibili).await;
            Ok(from_view(&view_data(&bvid, cookies).await?, &bvid))
        }
        Source::Season { mid, id } => {
            pages(cookies, |page| {
                format!(
                    "https://api.bilibili.com/x/polymer/web-space/seasons_archives_list\
                     ?mid={mid}&season_id={id}&page_num={page}&page_size={PAGE_SIZE}"
                )
            })
            .await
        }
        Source::Series { mid, id } => {
            let mut info = pages(cookies, |page| {
                format!(
                    "https://api.bilibili.com/x/series/archives\
                     ?mid={mid}&series_id={id}&pn={page}&ps={PAGE_SIZE}"
                )
            })
            .await?;
            // 列表的名字要另问一次；问不到不耽误导入。
            let url = format!("https://api.bilibili.com/x/series/series?series_id={id}");
            if let Ok(data) = ask("series", &url, cookies).await {
                info.title = text(&data["meta"]["name"]);
            }
            Ok(info)
        }
    }
}

/// b23.tv 短链最后那一截。
fn short_code(link: &str) -> Option<String> {
    let url = reqwest::Url::parse(link.trim()).ok()?;
    (url.host_str()? == "b23.tv").then(|| url.path().trim_matches('/').to_string())
}

async fn ask(what: &str, url: &str, cookies: Option<&str>) -> AppResult<Value> {
    pace(Platform::Bilibili).await;
    let (status, body) = http_get(url, cookies).await?;
    api_data(what, status, &body, "（请检查合集是否公开可见）")
}

/// 一页一页翻完。
async fn pages(cookies: Option<&str>, url: impl Fn(usize) -> String) -> AppResult<PlaylistInfo> {
    let mut info = PlaylistInfo {
        title: String::new(),
        episodes: Vec::new(),
    };
    for page in 1..=MAX_PAGES {
        let data = ask("合集", &url(page), cookies).await?;
        if page == 1 {
            info.title = text(&data["meta"]["name"]);
        }
        let found = data["archives"].as_array().map_or(0, Vec::len);
        info.episodes.extend(archives(&data));
        let total = data["page"]["total"].as_u64().unwrap_or(0) as usize;
        if found == 0 || page * PAGE_SIZE >= total {
            return Ok(info);
        }
    }
    Err(AppError::Pipeline(format!(
        "这个合集超过 {} 集，读不完整",
        MAX_PAGES * PAGE_SIZE
    )))
}

/// 合集、视频列表一页里的各集。失效的视频没有标题，不列。
fn archives(data: &Value) -> Vec<PlaylistEpisode> {
    let empty = Vec::new();
    data["archives"]
        .as_array()
        .unwrap_or(&empty)
        .iter()
        .filter_map(|entry| episode(entry, &entry["duration"]))
        .collect()
}

fn episode(entry: &Value, seconds: &Value) -> Option<PlaylistEpisode> {
    let bvid = entry["bvid"].as_str()?;
    let (url, _, _) = canonical_url(&format!("https://www.bilibili.com/video/{bvid}"))?;
    let title = text(&entry["title"]);
    (!title.is_empty()).then(|| PlaylistEpisode {
        url,
        title,
        duration_ms: milliseconds(seconds),
    })
}

/// `view` 的应答：好几 P 的一 P 一集；只有一 P、又在合集里的给整个合集；都不是就这一个。
fn from_view(data: &Value, bvid: &str) -> PlaylistInfo {
    let empty = Vec::new();
    let title = text(&data["title"]);
    let link = |part: u64| {
        let query = if part > 1 {
            format!("?p={part}")
        } else {
            String::new()
        };
        format!("https://www.bilibili.com/video/{bvid}{query}")
    };
    let parts = data["pages"].as_array().unwrap_or(&empty);
    if parts.len() > 1 {
        let episodes = parts
            .iter()
            .filter_map(|page| {
                let part = page["page"].as_u64()?;
                let name = text(&page["part"]);
                Some(PlaylistEpisode {
                    url: link(part),
                    title: if name.is_empty() {
                        format!("{title} P{part}")
                    } else {
                        name
                    },
                    duration_ms: milliseconds(&page["duration"]),
                })
            })
            .collect();
        return PlaylistInfo { title, episodes };
    }
    let season = &data["ugc_season"];
    let episodes: Vec<PlaylistEpisode> = season["sections"]
        .as_array()
        .unwrap_or(&empty)
        .iter()
        .flat_map(|section| section["episodes"].as_array().unwrap_or(&empty))
        .filter_map(|entry| episode(entry, &entry["arc"]["duration"]))
        .collect();
    if !episodes.is_empty() {
        return PlaylistInfo {
            title: text(&season["title"]),
            episodes,
        };
    }
    PlaylistInfo {
        episodes: vec![PlaylistEpisode {
            url: link(1),
            title: title.clone(),
            duration_ms: milliseconds(&data["duration"]),
        }],
        title,
    }
}

fn text(value: &Value) -> String {
    value.as_str().unwrap_or("").trim().to_string()
}

fn milliseconds(seconds: &Value) -> Option<i64> {
    seconds
        .as_i64()
        .filter(|seconds| *seconds > 0)
        .map(|seconds| seconds * 1000)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SEASON: &str = "https://space.bilibili.com/2142762/lists/3662502?type=season";
    const SERIES: &str = "https://space.bilibili.com/1958703906/lists/547718?type=series";

    fn titles(info: &PlaylistInfo) -> Vec<(&str, &str, Option<i64>)> {
        info.episodes
            .iter()
            .map(|e| (e.title.as_str(), e.url.as_str(), e.duration_ms))
            .collect()
    }

    #[test]
    fn collection_links_are_told_apart() {
        let season = |mid: &str, id: &str| Source::Season {
            mid: mid.into(),
            id: id.into(),
        };
        let series = |mid: &str, id: &str| Source::Series {
            mid: mid.into(),
            id: id.into(),
        };
        let video = Source::Video {
            bvid: "BV1DU4y1r7tz".into(),
        };
        for (link, expected) in [
            (SEASON, Some(season("2142762", "3662502"))),
            (
                "https://space.bilibili.com/2142762/lists/3662502",
                Some(season("2142762", "3662502")),
            ),
            (
                "https://space.bilibili.com/2142762/channel/collectiondetail?sid=57445",
                Some(season("2142762", "57445")),
            ),
            (SERIES, Some(series("1958703906", "547718"))),
            (
                "https://space.bilibili.com/1958703906/channel/seriesdetail?sid=547718&ctype=0",
                Some(series("1958703906", "547718")),
            ),
            (
                "https://www.bilibili.com/list/1958703906?sid=547718&oid=687146339&bvid=BV1DU4y1r7tz",
                Some(video),
            ),
            // 投稿页要签名，读不了；没写是哪个合集的、别的网站，都不猜。
            ("https://space.bilibili.com/2142762/upload/video", None),
            ("https://space.bilibili.com/2142762/channel/collectiondetail", None),
            ("https://space.bilibili.com/2142762/lists/abc", None),
            ("https://www.bilibili.com/list/1958703906?sid=547718", None),
            ("https://www.youtube.com/playlist?list=PL1", None),
            ("不是链接", None),
        ] {
            assert_eq!(source_of(link), expected, "{link}");
        }
    }

    #[test]
    fn a_page_of_a_collection_lists_its_videos() {
        let data = json!({
            "archives": [
                { "bvid": "BV1DU4y1r7tz", "title": " 第一讲 ", "duration": 600 },
                { "bvid": "BV1ys411472E", "title": "", "duration": 0 },
                { "title": "没有 BV 号" },
            ],
        });
        assert_eq!(
            archives(&data),
            [PlaylistEpisode {
                url: "https://www.bilibili.com/video/BV1DU4y1r7tz".into(),
                title: "第一讲".into(),
                duration_ms: Some(600_000),
            }]
        );
        assert!(archives(&json!({ "archives": null })).is_empty());
    }

    #[test]
    fn a_video_gives_its_parts_or_the_collection_it_is_in() {
        const BVID: &str = "BV1DU4y1r7tz";
        let mut view = json!({
            "title": "线性代数",
            "duration": 900,
            "pages": [
                { "page": 1, "part": "行列式", "duration": 600 },
                { "page": 2, "part": "", "duration": 300 },
            ],
            "ugc_season": {
                "title": "数学合集",
                "sections": [
                    { "episodes": [{ "bvid": BVID, "title": "线性代数", "arc": { "duration": 900 } }] },
                    { "episodes": [{ "bvid": "BV1ys411472E", "title": "微积分", "arc": { "duration": 60 } }] },
                ],
            },
        });
        let parts = from_view(&view, BVID);
        assert_eq!(parts.title, "线性代数");
        assert_eq!(
            titles(&parts),
            [
                (
                    "行列式",
                    "https://www.bilibili.com/video/BV1DU4y1r7tz",
                    Some(600_000)
                ),
                (
                    "线性代数 P2",
                    "https://www.bilibili.com/video/BV1DU4y1r7tz?p=2",
                    Some(300_000)
                ),
            ]
        );

        view["pages"] = json!([{ "page": 1, "part": "线性代数", "duration": 900 }]);
        let season = from_view(&view, BVID);
        assert_eq!(season.title, "数学合集");
        assert_eq!(
            titles(&season),
            [
                (
                    "线性代数",
                    "https://www.bilibili.com/video/BV1DU4y1r7tz",
                    Some(900_000)
                ),
                (
                    "微积分",
                    "https://www.bilibili.com/video/BV1ys411472E",
                    Some(60_000)
                ),
            ]
        );

        view["ugc_season"] = Value::Null;
        let single = from_view(&view, BVID);
        assert_eq!(
            titles(&single),
            [(
                "线性代数",
                "https://www.bilibili.com/video/BV1DU4y1r7tz",
                Some(900_000)
            )]
        );
    }

    /// 联网冒烟（默认不跑）：手机上导入、订阅合集靠的三个接口还认不认。
    #[tokio::test]
    #[ignore = "联网：B 站接口冒烟"]
    async fn live_bilibili_collections_still_list_their_videos() {
        let season = list(SEASON, None)
            .await
            .unwrap_or_else(|error| panic!("合集：{error}"));
        eprintln!("合集「{}」{} 集", season.title, season.episodes.len());
        assert!(!season.title.is_empty());
        // 不止一页：翻页也得对。
        assert!(season.episodes.len() > PAGE_SIZE);
        assert!(season.episodes.iter().all(|e| e.duration_ms.is_some()));

        let first = &season.episodes[0];
        let around = list(&first.url, None)
            .await
            .unwrap_or_else(|error| panic!("合集里的一个视频：{error}"));
        eprintln!(
            "从「{}」认出「{}」{} 集",
            first.title,
            around.title,
            around.episodes.len()
        );
        assert!(around.episodes.iter().any(|e| e.url == first.url));
        assert!(around.episodes.len() > 1);

        let series = list(SERIES, None)
            .await
            .unwrap_or_else(|error| panic!("视频列表：{error}"));
        eprintln!("视频列表「{}」{} 集", series.title, series.episodes.len());
        assert!(!series.title.is_empty() && series.episodes.len() > PAGE_SIZE);
    }
}
