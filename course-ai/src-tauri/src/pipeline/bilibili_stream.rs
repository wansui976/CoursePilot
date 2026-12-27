//! 在线看的 B 站讲次，在应用自己的播放器里放。
//!
//! B 站的外链播放器登不了录，清晰度停在 360P / 480P。这里带上用户在应用里登录过的 B 站账号，
//! 向 B 站要这个视频的地址（和网页播放器是同一个接口）：1080P 只有画面和声音分开的两路
//! （DASH），前端用 MSE 把它们拼起来放。
//!
//! 画面和声音由这边一段一段取（[`read`]）：B 站的服务器要看 Referer，地址过两小时左右作废，
//! 这两样都不让前端操心。地址只记在内存里，不存盘；取数据时不带登录凭证（地址自己带着签名）。

use crate::error::{error_chain, AppError, AppResult};
use crate::pipeline::bilibili_extra::{api_data, http_get, BILIBILI_REFERER, BROWSER_USER_AGENT};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// 1080P（不要大会员的最高一档）在 B 站的编号。
const FULL_HD: i64 = 80;
/// AVC：每种 WebView 都解得了。HEVC、AV1 只在没有它的时候用。
const CODEC_ORDER: [i64; 3] = [7, 12, 13];
/// 一次最多取这么多：4K 的一段也就十来兆。
const MAX_CHUNK: u64 = 64 * 1024 * 1024;
/// 刚问过地址还是取不到，就不是地址过期了，别反复去问。
const FRESH: Duration = Duration::from_secs(60);
/// 记着最近几讲的地址：视频页和角落里的小窗可能各放各的。
const KEEP: usize = 4;

/// 画面或声音的一路。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct StreamTrack {
    /// 取数据时报回来的名字。同一个视频重新问一次地址，它不变。
    pub id: String,
    /// B 站的编号：画面 80 是 1080P、64 是 720P，声音是音质。
    #[cfg_attr(test, ts(type = "number"))]
    pub quality: i64,
    pub mime: String,
    pub codecs: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub bandwidth: i64,
    #[cfg_attr(test, ts(type = "number"))]
    pub width: i64,
    #[cfg_attr(test, ts(type = "number"))]
    pub height: i64,
    /// 文件头和索引在哪几个字节，写成「0-937」。
    pub init_range: String,
    pub index_range: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct OnlineStream {
    #[cfg_attr(test, ts(type = "number"))]
    pub duration_ms: i64,
    /// 能放的画面，清晰的在前，一档一条。
    pub video: Vec<StreamTrack>,
    /// 有的视频没有声音。
    pub audio: Option<StreamTrack>,
    /// 登录 B 站才给的最高一档（最多到 1080P）；已经拿到了就是 None。
    #[cfg_attr(test, ts(type = "number | null"))]
    pub login_quality: Option<i64>,
}

/// 问来的一份：给前端看的那些，加上每一路的几个地址。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub stream: OnlineStream,
    urls: HashMap<String, Vec<String>>,
}

/// 向 B 站问这个视频（这一 P）的画面和声音在哪。`duration_ms` 是视频的真实时长，
/// 用来认出「只给试看一段」。
pub async fn resolve(
    bvid: &str,
    cid: &str,
    duration_ms: Option<i64>,
    cookies: Option<&str>,
) -> AppResult<Resolved> {
    let url = format!(
        "https://api.bilibili.com/x/player/playurl?bvid={bvid}&cid={cid}&qn=127&fnval=16&fnver=0&fourk=1"
    );
    let (status, body) = http_get(&url, cookies).await?;
    parse(&api_data("playurl", status, &body, "")?, duration_ms)
}

fn parse(data: &Value, duration_ms: Option<i64>) -> AppResult<Resolved> {
    let dash = &data["dash"];
    let given = data["timelength"]
        .as_i64()
        .filter(|ms| *ms > 0)
        .or_else(|| dash["duration"].as_i64().map(|seconds| seconds * 1000))
        .unwrap_or(0);
    if duration_ms.is_some_and(|full| given + 5_000 < full * 9 / 10) {
        return Err(AppError::Pipeline(
            "B 站只给了这个视频的试看片段（要购买或充电）".into(),
        ));
    }

    let empty = Vec::new();
    let listed = dash["video"].as_array().unwrap_or(&empty);
    // 只用一种编码：几种混在一张清单里，播放器会自己挑一种、把别的清晰度丢掉。
    let codec = CODEC_ORDER.into_iter().find(|codec| {
        listed
            .iter()
            .any(|item| item["codecid"].as_i64() == Some(*codec))
    });
    let mut urls = HashMap::new();
    let mut video: Vec<StreamTrack> = Vec::new();
    for item in listed {
        if item["codecid"].as_i64() != codec {
            continue;
        }
        let Some((track, addresses)) = track("v", item) else {
            continue;
        };
        if video.iter().any(|known| known.quality == track.quality) {
            continue;
        }
        urls.insert(track.id.clone(), addresses);
        video.push(track);
    }
    video.sort_by_key(|track| std::cmp::Reverse(track.quality));
    if video.is_empty() {
        return Err(AppError::Pipeline(
            "B 站没有给出能直接放的画面地址".into(),
        ));
    }
    let audio = dash["audio"]
        .as_array()
        .unwrap_or(&empty)
        .iter()
        .filter(|item| {
            item["codecs"]
                .as_str()
                .is_some_and(|codecs| codecs.starts_with("mp4a"))
        })
        .filter_map(|item| track("a", item))
        .max_by_key(|(track, _)| track.bandwidth)
        .map(|(track, addresses)| {
            urls.insert(track.id.clone(), addresses);
            track
        });

    // 有哪些清晰度是列全的，没登录时高的那几档只列名字、不给地址。
    let best = |values: &mut dyn Iterator<Item = i64>| values.filter(|q| *q <= FULL_HD).max();
    let offered = best(
        &mut data["accept_quality"]
            .as_array()
            .unwrap_or(&empty)
            .iter()
            .filter_map(Value::as_i64),
    );
    let got = best(&mut listed.iter().filter_map(|item| item["id"].as_i64()));
    Ok(Resolved {
        stream: OnlineStream {
            duration_ms: given,
            video,
            audio,
            login_quality: offered.filter(|offered| got.is_none_or(|got| got < *offered)),
        },
        urls,
    })
}

/// 清单里的一条。缺地址、缺索引位置的放不了，不要。
fn track(kind: &str, item: &Value) -> Option<(StreamTrack, Vec<String>)> {
    let quality = item["id"].as_i64()?;
    let codecs = item["codecs"].as_str().filter(|text| !text.is_empty())?;
    let base = &item["segment_base"];
    let range = |key: &str| {
        base[key]
            .as_str()
            .filter(|text| parse_range(text).is_some())
            .map(str::to_string)
    };
    let init_range = range("initialization")?;
    let index_range = range("index_range")?;
    let mut addresses: Vec<String> = std::iter::once(&item["base_url"])
        .chain(item["backup_url"].as_array().into_iter().flatten())
        .filter_map(Value::as_str)
        .filter(|url| url.starts_with("https://") || url.starts_with("http://"))
        .map(str::to_string)
        .collect();
    addresses.sort_by_key(|url| !is_steady_host(url));
    if addresses.is_empty() {
        return None;
    }
    Some((
        StreamTrack {
            id: format!("{kind}{quality}"),
            quality,
            mime: item["mime_type"].as_str().unwrap_or("video/mp4").into(),
            codecs: codecs.into(),
            bandwidth: item["bandwidth"].as_i64().unwrap_or(0),
            width: item["width"].as_i64().unwrap_or(0),
            height: item["height"].as_i64().unwrap_or(0),
            init_range,
            index_range,
        },
        addresses,
    ))
}

/// B 站自己的机房。别的多是借用户家里带宽的 P2P 节点（mcdn 这些），时快时慢，排在后面。
fn is_steady_host(url: &str) -> bool {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_ascii_lowercase))
        .is_some_and(|host| {
            !host.contains("mcdn")
                && (host.ends_with(".bilivideo.com") || host.ends_with(".akamaized.net"))
        })
}

/// 「0-937」。
fn parse_range(text: &str) -> Option<(u64, u64)> {
    let (start, end) = text.split_once('-')?;
    let range = (start.trim().parse().ok()?, end.trim().parse().ok()?);
    (range.0 <= range.1).then_some(range)
}

/// 正在放的一讲。
struct Playing {
    resolved: Resolved,
    at: Instant,
    client: reqwest::Client,
    /// 每一路现在用的是第几个地址：换过一次就接着用换到的那个，不每段都先撞一次坏的。
    using: Mutex<HashMap<String, usize>>,
}

impl Playing {
    fn new(resolved: Resolved) -> AppResult<Self> {
        let client = crate::net_proxy::client_builder()
            .connect_timeout(Duration::from_secs(8))
            .read_timeout(Duration::from_secs(20))
            .user_agent(BROWSER_USER_AGENT)
            .build()
            .map_err(|error| AppError::Other(error.to_string()))?;
        Ok(Self {
            resolved,
            at: Instant::now(),
            client,
            using: Mutex::default(),
        })
    }

    /// 取一段，几个地址轮着试。都不行时返回最后一个的原因。
    async fn fetch(&self, track: &str, start: u64, end: u64) -> Result<Vec<u8>, String> {
        let Some(urls) = self.resolved.urls.get(track) else {
            return Err("B 站不再给这一档清晰度了".into());
        };
        let first = self.using.lock().unwrap().get(track).copied().unwrap_or(0);
        let mut problem = String::new();
        for step in 0..urls.len() {
            let index = (first + step) % urls.len();
            match self.fetch_from(&urls[index], start, end).await {
                Ok(bytes) => {
                    self.using.lock().unwrap().insert(track.into(), index);
                    return Ok(bytes);
                }
                Err(error) => problem = error,
            }
        }
        Err(problem)
    }

    async fn fetch_from(&self, url: &str, start: u64, end: u64) -> Result<Vec<u8>, String> {
        // 只报主机名：地址的查询串里是签名。
        let host = reqwest::Url::parse(url)
            .ok()
            .and_then(|url| url.host_str().map(str::to_string))
            .unwrap_or_default();
        let broken = |error: reqwest::Error| {
            format!(
                "从 {host} 取视频没成功（{}）",
                error_chain(&error.without_url())
            )
        };
        let response = self
            .client
            .get(url)
            .header("Referer", BILIBILI_REFERER)
            .header("Range", format!("bytes={start}-{end}"))
            .send()
            .await
            .map_err(broken)?;
        let status = response.status();
        // 不认 Range 的会把整个文件发过来，不能当成这一段。
        if status != reqwest::StatusCode::PARTIAL_CONTENT {
            return Err(format!("{host} 回了 {status}"));
        }
        let bytes = response.bytes().await.map_err(broken)?;
        // 要到文件末尾以后的，会短一点；给多了就是没照着要的给。
        if bytes.is_empty() || bytes.len() as u64 > end - start + 1 {
            return Err(format!("{host} 给的数据长度不对"));
        }
        Ok(bytes.to_vec())
    }
}

fn playing() -> &'static Mutex<HashMap<String, Arc<Playing>>> {
    static PLAYING: OnceLock<Mutex<HashMap<String, Arc<Playing>>>> = OnceLock::new();
    PLAYING.get_or_init(Mutex::default)
}

/// 记下一讲的地址，之后 [`read`] 照它取。
pub fn remember(video_id: &str, resolved: Resolved) -> AppResult<()> {
    let entry = Arc::new(Playing::new(resolved)?);
    let mut playing = playing().lock().unwrap();
    playing.insert(video_id.into(), entry);
    while playing.len() > KEEP {
        let Some(oldest) = playing
            .iter()
            .min_by_key(|(_, entry)| entry.at)
            .map(|(id, _)| id.clone())
        else {
            break;
        };
        playing.remove(&oldest);
    }
    Ok(())
}

/// 取某一路的一段（两头都含）。地址过期了、或者还没问过，就用 `ask` 重新问一次再取。
pub async fn read<F, Fut>(
    video_id: &str,
    track: &str,
    start: u64,
    end: u64,
    ask: F,
) -> AppResult<Vec<u8>>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = AppResult<Resolved>>,
{
    if end < start || end - start >= MAX_CHUNK {
        return Err(AppError::Other(format!("取不了 {start}-{end} 这一段")));
    }
    let current = || playing().lock().unwrap().get(video_id).cloned();
    let before = current();
    if let Some(entry) = &before {
        match entry.fetch(track, start, end).await {
            Ok(bytes) => return Ok(bytes),
            Err(problem) if entry.at.elapsed() < FRESH => return Err(AppError::Pipeline(problem)),
            Err(problem) => tracing::info!(%problem, "B 站的视频地址不能用了，重新问一次"),
        }
    }
    // 画面和声音常常同时过期：只问一次，后到的用前一个问来的。
    static ASKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let entry = {
        let _asking = ASKING.lock().await;
        let renewed = current().filter(|now| {
            before
                .as_ref()
                .is_none_or(|before| !Arc::ptr_eq(now, before))
        });
        match renewed {
            Some(entry) => entry,
            None => {
                remember(video_id, ask().await?)?;
                current().ok_or_else(|| AppError::Other("视频地址没记下来".into()))?
            }
        }
    };
    entry
        .fetch(track, start, end)
        .await
        .map_err(AppError::Pipeline)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn item(id: i64, codecid: i64, codecs: &str, bandwidth: i64) -> Value {
        json!({
            "id": id, "codecid": codecid, "codecs": codecs, "bandwidth": bandwidth,
            "mime_type": if codecid == 0 { "audio/mp4" } else { "video/mp4" },
            "width": 1920, "height": 1080,
            "base_url": format!("https://xy1.mcdn.bilivideo.cn:4483/{id}.m4s?sign=1"),
            "backup_url": [format!("https://upos-sz-mirrorcosov.bilivideo.com/{id}.m4s?sign=1")],
            "segment_base": { "initialization": "0-937", "index_range": "938-1949" },
        })
    }

    fn answer(video: Vec<Value>) -> Value {
        json!({
            "timelength": 402_867,
            "accept_quality": [116, 80, 64, 32, 16],
            "dash": {
                "duration": 403,
                "video": video,
                "audio": [item(30216, 0, "mp4a.40.2", 66_000), item(30280, 0, "mp4a.40.2", 190_000),
                          item(30251, 0, "fLaC", 900_000)],
            },
        })
    }

    #[test]
    fn logged_in_takes_1080p_in_one_codec_with_the_best_sound() {
        let data = answer(vec![
            item(64, 7, "avc1.640028", 700),
            item(80, 12, "hev1.1.6.L120.90", 900),
            item(80, 7, "avc1.640032", 1500),
            item(32, 7, "avc1.64001F", 400),
        ]);
        let resolved = parse(&data, Some(403_000)).unwrap();
        let stream = &resolved.stream;
        assert_eq!(stream.duration_ms, 402_867);
        let video: Vec<_> = stream
            .video
            .iter()
            .map(|track| (track.id.as_str(), track.codecs.as_str()))
            .collect();
        assert_eq!(
            video,
            [
                ("v80", "avc1.640032"),
                ("v64", "avc1.640028"),
                ("v32", "avc1.64001F")
            ]
        );
        let audio = stream.audio.as_ref().unwrap();
        assert_eq!((audio.id.as_str(), audio.bandwidth), ("a30280", 190_000));
        assert_eq!(audio.mime, "audio/mp4");
        // 1080P 拿到了；1080P60 要大会员，不拿它劝人登录。
        assert_eq!(stream.login_quality, None);
        // B 站自己的机房排在 P2P 节点前面。
        assert!(resolved.urls["v80"][0].starts_with("https://upos-"));
    }

    #[test]
    fn logged_out_says_which_quality_needs_a_login() {
        let data = answer(vec![item(32, 7, "avc1.640033", 100), item(16, 7, "avc1.640033", 60)]);
        let stream = parse(&data, None).unwrap().stream;
        assert_eq!(stream.video[0].quality, 32);
        assert_eq!(stream.login_quality, Some(80));
    }

    #[test]
    fn previews_and_unusable_answers_are_refused() {
        let data = answer(vec![item(32, 7, "avc1.640033", 100)]);
        let error = parse(&data, Some(3_600_000)).unwrap_err().to_string();
        assert!(error.contains("试看"), "{error}");
        assert!(parse(&json!({ "durl": [{ "url": "https://x/1.mp4" }] }), None).is_err());
        // 没有索引位置的一路放不了。
        let mut broken = item(80, 7, "avc1.640032", 1500);
        broken["segment_base"]["index_range"] = json!("");
        assert!(parse(&answer(vec![broken]), None).is_err());
    }

    /// 一个只会按 Range 给字节的小服务器：`status` 是 206 时给 `body` 里的那一段。
    async fn serve(status: u16, body: &'static [u8]) -> (String, Arc<AtomicUsize>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/a.m4s", listener.local_addr().unwrap());
        let hits = Arc::new(AtomicUsize::new(0));
        let count = hits.clone();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                count.fetch_add(1, Ordering::SeqCst);
                let mut head = vec![0; 4096];
                let read = stream.read(&mut head).await.unwrap();
                let head = String::from_utf8_lossy(&head[..read]).to_ascii_lowercase();
                assert!(
                    head.contains("referer: https://www.bilibili.com/"),
                    "{head}"
                );
                assert!(!head.contains("cookie:"), "取画面不带登录凭证：{head}");
                let range = head.split("range: bytes=").nth(1).unwrap();
                let (start, end) = parse_range(range.lines().next().unwrap()).unwrap();
                let part = match status {
                    206 => &body[start as usize..=(end as usize).min(body.len() - 1)],
                    _ => b"",
                };
                let answer = format!(
                    "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    part.len()
                );
                stream.write_all(answer.as_bytes()).await.unwrap();
                stream.write_all(part).await.unwrap();
            }
        });
        (url, hits)
    }

    fn resolved(urls: &[&str]) -> Resolved {
        let mut resolved = parse(&answer(vec![item(80, 7, "avc1.640032", 1500)]), None).unwrap();
        resolved.urls.insert(
            "v80".into(),
            urls.iter().map(|url| url.to_string()).collect(),
        );
        resolved
    }

    async fn never() -> AppResult<Resolved> {
        panic!("不该再去问地址")
    }

    #[tokio::test]
    async fn a_dead_mirror_is_skipped_and_not_tried_again() {
        let (dead, dead_hits) = serve(403, b"").await;
        let (good, _) = serve(206, b"0123456789").await;
        remember("mirror", resolved(&[&dead, &good])).unwrap();
        assert_eq!(read("mirror", "v80", 2, 4, never).await.unwrap(), b"234");
        assert_eq!(read("mirror", "v80", 8, 20, never).await.unwrap(), b"89");
        assert_eq!(dead_hits.load(Ordering::SeqCst), 1);
        assert!(read("mirror", "v80", 4, 2, never).await.is_err());
    }

    #[tokio::test]
    async fn expired_addresses_are_asked_for_once_and_fresh_failures_are_reported() {
        let (dead, _) = serve(403, b"").await;
        let (good, _) = serve(206, b"0123456789").await;
        remember("expired", resolved(&[&dead])).unwrap();
        // 刚问来的就取不到：不是过期，说原因，不反复去问。
        let error = read("expired", "v80", 0, 1, never).await.unwrap_err();
        assert!(error.to_string().contains("403"), "{error}");

        let old = Instant::now().checked_sub(FRESH * 2).unwrap();
        let mut entry = Playing::new(resolved(&[&dead])).unwrap();
        entry.at = old;
        playing()
            .lock()
            .unwrap()
            .insert("expired".into(), Arc::new(entry));
        let asked = AtomicUsize::new(0);
        let ask = || async {
            asked.fetch_add(1, Ordering::SeqCst);
            Ok(resolved(&[&good]))
        };
        let (left, right) = tokio::join!(
            read("expired", "v80", 0, 1, ask),
            read("expired", "v80", 5, 6, ask)
        );
        assert_eq!(
            (left.unwrap(), right.unwrap()),
            (b"01".to_vec(), b"56".to_vec())
        );
        assert_eq!(asked.load(Ordering::SeqCst), 1);
    }

    /// 联网冒烟（默认不跑）：没登录时还给不给分开的画面和声音；设了
    /// COURSEPILOT_BILIBILI_COOKIES 再看登录后有没有 1080P。
    #[tokio::test]
    #[ignore = "联网：B 站接口冒烟"]
    async fn live_bilibili_playurl_still_gives_separate_tracks() {
        let bvid =
            std::env::var("COURSEPILOT_BILIBILI_BVID").unwrap_or_else(|_| "BV1ys411472E".into());
        let page = crate::pipeline::bilibili_subtitle::page_info(&bvid, 2, None)
            .await
            .unwrap();
        let ask = |cookies: Option<String>| {
            let (bvid, cid) = (bvid.clone(), page.cid.to_string());
            async move { resolve(&bvid, &cid, page.duration_ms, cookies.as_deref()).await }
        };
        let resolved = ask(None).await.unwrap_or_else(|error| panic!("{error}"));
        assert!(resolved.stream.audio.is_some());
        eprintln!(
            "没登录：{:?}，登录后有 {:?}",
            resolved.stream.video[0], resolved.stream.login_quality
        );
        let Ok(path) = std::env::var("COURSEPILOT_BILIBILI_COOKIES") else {
            return;
        };
        let cookies =
            crate::pipeline::bilibili_extra::cookie_header_from_setting(Some(&path)).unwrap();
        let resolved = ask(Some(cookies)).await.unwrap();
        assert_eq!(resolved.stream.login_quality, None);
        let best = &resolved.stream.video[0];
        remember("live", resolved.clone()).unwrap();
        let head = read("live", &best.id, 0, 99, never).await.unwrap();
        assert_eq!(&head[4..8], b"ftyp");
    }
}
