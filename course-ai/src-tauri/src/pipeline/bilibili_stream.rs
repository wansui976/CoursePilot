//! 在线看的 B 站讲次，在应用自己的播放器里放。
//!
//! B 站的外链播放器登不了录，清晰度停在 360P / 480P。这里带上用户在应用里登录过的 B 站账号，
//! 向 B 站要这个视频的地址（和网页播放器是同一个接口）：1080P 只有画面和声音分开的两路
//! （DASH），前端用 MSE 把它们拼起来放。
//!
//! 画面和声音由这边一段一段取（[`read`]）：B 站的服务器要看 Referer，地址过两小时左右作废，
//! 这两样都不让前端操心。地址只记在内存里，不存盘；取数据时不带登录凭证（地址自己带着签名）。
//!
//! 没有整个文件也能截某一刻的画面（[`clip_at`]，只取那几秒）；把最小的一路声音存下来就能识别，
//! 最小的一路画面存下来就能找课件在哪翻页（[`save`]）。哪一刻在哪几个字节，照文件头里的
//! 索引（sidx）算。

use crate::error::{error_chain, AppError, AppResult};
use crate::pipeline::bilibili_extra::{api_data, http_get, BILIBILI_REFERER, BROWSER_USER_AGENT};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// 1080P（不要大会员的最高一档）在 B 站的编号。
const FULL_HD: i64 = 80;
/// AVC：每种 WebView 都解得了。HEVC、AV1 只在没有它的时候用。
const CODEC_ORDER: [i64; 3] = [7, 12, 13];
/// 找翻页时用得上的编码：AV1 解起来慢，不为省那一点流量用它。
const SKIM_CODECS: [i64; 2] = [7, 12];
/// 一次最多取这么多：4K 的一段也就十来兆。
const MAX_CHUNK: u64 = 64 * 1024 * 1024;
/// 刚问过地址还是取不到，就不是地址过期了，别反复去问。
const FRESH: Duration = Duration::from_secs(60);
/// 记着最近几讲的地址：视频页和角落里的小窗可能各放各的。
const KEEP: usize = 8;
/// 存声音、存小画面时一次取这么多：一小时三四十 MB，进度走得动，断了也只重来这一点。
const SAVE_CHUNK: u64 = 2 * 1024 * 1024;
/// 一块取不下来，隔一会儿再试，一共试几次。
const SAVE_ATTEMPTS: u32 = 3;
/// 截图离这一段的结尾至少这么远：最后一帧之后没有画面可截。
const CLIP_TAIL_MS: i64 = 250;

/// 画面或声音的一路。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
    /// 识别用的声音：最小的一路就够听清说话，省流量。
    speech: Option<StreamTrack>,
    /// 找翻页用的画面：最小的一路就看得出换没换页，一小时约 40 MB。
    skim: Option<StreamTrack>,
    urls: HashMap<String, Vec<String>>,
    /// 已经存在本机的几路：从文件里读，不联网。
    files: HashMap<String, PathBuf>,
}

impl Resolved {
    /// 存到本机的一份：每一路都在文件里。
    pub fn kept(stream: OnlineStream, files: HashMap<String, PathBuf>) -> Self {
        Self {
            speech: stream.audio.clone(),
            skim: stream.video.last().cloned(),
            urls: HashMap::new(),
            stream,
            files,
        }
    }

    /// 这一路在不在本机。
    pub fn has_file(&self, track: &str) -> bool {
        self.files.contains_key(track)
    }

    /// 不超过 `wanted` 那一档里最清晰的画面；都超过就给最低的。
    pub fn pick(&self, wanted: i64) -> Option<&StreamTrack> {
        let video = &self.stream.video;
        video
            .iter()
            .find(|track| track.quality <= wanted)
            .or(video.last())
    }
}

/// 存下来的是哪一路（见 [`save`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Saved {
    /// 识别用的声音。
    Speech,
    /// 找翻页用的小画面。
    Skim,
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
        return Err(AppError::Pipeline("B 站没有给出能直接放的画面地址".into()));
    }
    let skim = listed
        .iter()
        .filter(|item| {
            item["codecid"]
                .as_i64()
                .is_some_and(|codec| SKIM_CODECS.contains(&codec))
        })
        .filter_map(|item| track("s", item))
        .min_by_key(|(track, _)| track.bandwidth)
        .map(|(track, addresses)| {
            urls.insert(track.id.clone(), addresses);
            track
        });
    let mut sounds: Vec<StreamTrack> = Vec::new();
    for item in dash["audio"].as_array().unwrap_or(&empty) {
        if !item["codecs"]
            .as_str()
            .is_some_and(|codecs| codecs.starts_with("mp4a"))
        {
            continue;
        }
        if let Some((track, addresses)) = track("a", item) {
            urls.insert(track.id.clone(), addresses);
            sounds.push(track);
        }
    }
    let audio = sounds.iter().max_by_key(|track| track.bandwidth).cloned();
    let speech = sounds.into_iter().min_by_key(|track| track.bandwidth);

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
        speech,
        skim,
        urls,
        files: HashMap::new(),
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
    /// 每一路的文件头和索引：一讲几十页课件都从同一路里截，只取一次。
    heads: Mutex<HashMap<String, Arc<Head>>>,
}

struct Head {
    init: Vec<u8>,
    pieces: Vec<Piece>,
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
            heads: Mutex::default(),
        })
    }

    /// 取一段，几个地址轮着试。都不行时返回最后一个的原因。
    async fn fetch(&self, track: &str, start: u64, end: u64) -> Result<Vec<u8>, String> {
        if let Some(path) = self.resolved.files.get(track) {
            return read_file(path, start, end)
                .await
                .map_err(|error| format!("存到本机的视频读不出来（{error}）"));
        }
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

/// 本机文件的一段（两头都含）；要到文件末尾以后的，短一点。
async fn read_file(path: &Path, start: u64, end: u64) -> std::io::Result<Vec<u8>> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    let mut file = tokio::fs::File::open(path).await?;
    file.seek(std::io::SeekFrom::Start(start)).await?;
    let mut bytes = Vec::new();
    file.take(end - start + 1).read_to_end(&mut bytes).await?;
    if bytes.is_empty() {
        return Err(std::io::ErrorKind::UnexpectedEof.into());
    }
    Ok(bytes)
}

fn playing() -> &'static Mutex<HashMap<String, Arc<Playing>>> {
    static PLAYING: OnceLock<Mutex<HashMap<String, Arc<Playing>>>> = OnceLock::new();
    PLAYING.get_or_init(Mutex::default)
}

fn current(video_id: &str) -> Option<Arc<Playing>> {
    playing().lock().unwrap().get(video_id).cloned()
}

/// 画面和声音常常同时要、同时过期：只问一次，后到的用前一个问来的。
static ASKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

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

/// 不再记着这一讲的地址。
pub fn forget(video_id: &str) {
    playing().lock().unwrap().remove(video_id);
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
    let current = || current(video_id);
    let before = current();
    if let Some(entry) = &before {
        match entry.fetch(track, start, end).await {
            Ok(bytes) => return Ok(bytes),
            Err(problem) if entry.at.elapsed() < FRESH => return Err(AppError::Pipeline(problem)),
            Err(problem) => tracing::info!(%problem, "B 站的视频地址不能用了，重新问一次"),
        }
    }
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

/// 这一讲有哪几路：在放的就用记着的，没有才去问。
async fn tracks_of<F, Fut>(video_id: &str, ask: &F) -> AppResult<Resolved>
where
    F: Fn() -> Fut,
    Fut: Future<Output = AppResult<Resolved>>,
{
    let _asking = ASKING.lock().await;
    if let Some(entry) = current(video_id) {
        return Ok(entry.resolved.clone());
    }
    let resolved = ask().await?;
    remember(video_id, resolved.clone())?;
    Ok(resolved)
}

/// 一路里能单独解码的一段（几秒）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Piece {
    start_ms: i64,
    end_ms: i64,
    /// 在文件里的位置，两头都含。
    bytes: (u64, u64),
}

/// 从 `at` 起的 `width` 个字节，当一个大端整数读。
fn be(bytes: &[u8], at: usize, width: usize) -> Option<u64> {
    let bytes = bytes.get(at..at + width)?;
    Some(
        bytes
            .iter()
            .fold(0, |sum, byte| sum << 8 | u64::from(*byte)),
    )
}

/// 读索引（sidx）：每一段从什么时候到什么时候、在哪几个字节。`at` 是索引自己在文件里的位置。
fn read_index(index: &[u8], at: u64) -> Option<Vec<Piece>> {
    let u32_at = |from: usize| be(index, from, 4);
    let u64_at = |from: usize| be(index, from, 8);
    if index.get(4..8)? != b"sidx" {
        return None;
    }
    let timescale = u32_at(16).filter(|scale| *scale > 0)?;
    let (mut time, first_offset, mut cursor) = match index[8] {
        0 => (u32_at(20)?, u32_at(24)?, 28),
        _ => (u64_at(20)?, u64_at(28)?, 36),
    };
    let count = u32_at(cursor)? & 0xffff;
    cursor += 4;
    let ms = |time: u64| i64::try_from(u128::from(time) * 1000 / u128::from(timescale)).ok();
    let mut byte = at + u32_at(0)? + first_offset;
    let mut pieces = Vec::new();
    for _ in 0..count {
        let size = u32_at(cursor)?;
        // 最高位是 1 说明指的还是一份索引：B 站没有这样的，不猜。
        if size == 0 || size >> 31 == 1 {
            return None;
        }
        let end = time + u32_at(cursor + 4)?;
        pieces.push(Piece {
            start_ms: ms(time)?,
            end_ms: ms(end)?,
            bytes: (byte, byte + size - 1),
        });
        (time, byte, cursor) = (end, byte + size, cursor + 12);
    }
    (!pieces.is_empty()).then_some(pieces)
}

/// 取一路的文件头和索引。
async fn read_head<F, Fut>(video_id: &str, track: &StreamTrack, ask: &F) -> AppResult<Arc<Head>>
where
    F: Fn() -> Fut,
    Fut: Future<Output = AppResult<Resolved>>,
{
    let known =
        current(video_id).and_then(|entry| entry.heads.lock().unwrap().get(&track.id).cloned());
    if let Some(head) = known {
        return Ok(head);
    }
    let broken = || AppError::Pipeline("B 站这一路的索引读不懂".into());
    let init = parse_range(&track.init_range).ok_or_else(broken)?;
    let index = parse_range(&track.index_range).ok_or_else(broken)?;
    let (init, table) = tokio::try_join!(
        read(video_id, &track.id, init.0, init.1, ask),
        read(video_id, &track.id, index.0, index.1, ask),
    )?;
    let pieces = read_index(&table, index.0).ok_or_else(broken)?;
    let head = Arc::new(Head { init, pieces });
    if let Some(entry) = current(video_id) {
        let mut heads = entry.heads.lock().unwrap();
        heads.insert(track.id.clone(), head.clone());
    }
    Ok(head)
}

/// 这一段里写着它在整个视频里的开头时刻（每个 `moof/traf/tfdt`）：改成从 0 开始，单独拿出来
/// 就是一个从头放的短片，手机系统自带的截图接口才按我们给的位置找。认不出的不动。
fn start_from_zero(piece: &mut [u8]) {
    /// 这一层里叫这个名字的盒子，内容在哪。
    fn inside(bytes: &[u8], within: (usize, usize), name: &[u8; 4]) -> Vec<(usize, usize)> {
        let (mut at, end) = within;
        let mut found = Vec::new();
        while let Some(size) = be(bytes, at, 4).filter(|_| at + 8 <= end) {
            let next = at + size as usize;
            if size < 8 || next > end {
                break;
            }
            if &bytes[at + 4..at + 8] == name {
                found.push((at + 8, next));
            }
            at = next;
        }
        found
    }
    let mut base = None;
    for moof in inside(piece, (0, piece.len()), b"moof") {
        for traf in inside(piece, moof, b"traf") {
            for (at, end) in inside(piece, traf, b"tfdt") {
                // 版本 1 的时间占 8 个字节，版本 0 占 4 个。
                let width = if be(piece, at, 1) == Some(1) { 8 } else { 4 };
                let Some(time) = be(piece, at + 4, width).filter(|_| at + 4 + width <= end) else {
                    continue;
                };
                let moved = time.saturating_sub(*base.get_or_insert(time));
                piece[at + 4..at + 4 + width].copy_from_slice(&moved.to_be_bytes()[8 - width..]);
            }
        }
    }
}

/// 某一刻附近的几秒画面：单独就能解码的一小段 MP4，和那一刻在这一段里是第几毫秒。
pub async fn clip_at<F, Fut>(video_id: &str, at_ms: i64, ask: F) -> AppResult<(Vec<u8>, i64)>
where
    F: Fn() -> Fut,
    Fut: Future<Output = AppResult<Resolved>>,
{
    let tracks = tracks_of(video_id, &ask).await?.stream.video;
    // 登录着大会员会有 4K：截图用 1080P 就够，不多取十几兆。
    let track = tracks
        .iter()
        .find(|track| track.quality <= FULL_HD)
        .or(tracks.last())
        .ok_or_else(|| AppError::Pipeline("B 站没有给出能直接放的画面地址".into()))?;
    let head = read_head(video_id, track, &ask).await?;
    let piece = head
        .pieces
        .iter()
        .rev()
        .find(|piece| piece.start_ms <= at_ms)
        .unwrap_or(&head.pieces[0]);
    let mut clip = head.init.clone();
    let mut bytes = read(video_id, &track.id, piece.bytes.0, piece.bytes.1, &ask).await?;
    start_from_zero(&mut bytes);
    clip.extend(bytes);
    let last = piece.end_ms - piece.start_ms - CLIP_TAIL_MS;
    Ok((clip, (at_ms - piece.start_ms).min(last).max(0)))
}

/// 把一整路存成文件。每取一块报一次已经取了多少、一共多少（字节），`on_progress` 回错误就停。
pub async fn save<F, Fut>(
    video_id: &str,
    what: Saved,
    out: &Path,
    ask: F,
    mut on_progress: impl FnMut(u64, u64) -> AppResult<()>,
) -> AppResult<()>
where
    F: Fn() -> Fut,
    Fut: Future<Output = AppResult<Resolved>>,
{
    let known = tracks_of(video_id, &ask).await?;
    let (track, missing) = match what {
        Saved::Speech => (known.speech, "这个视频没有声音，识别不了"),
        Saved::Skim => (known.skim, "B 站没有给出能解开的画面"),
    };
    let track = track.ok_or_else(|| AppError::Pipeline(missing.into()))?;
    let _ = tokio::fs::remove_file(out).await;
    save_track(video_id, &track, out, &ask, &mut on_progress).await
}

/// 一整路有多少字节。
pub async fn size_of<F, Fut>(video_id: &str, track: &StreamTrack, ask: &F) -> AppResult<u64>
where
    F: Fn() -> Fut,
    Fut: Future<Output = AppResult<Resolved>>,
{
    let head = read_head(video_id, track, ask).await?;
    Ok(head.pieces[head.pieces.len() - 1].bytes.1 + 1)
}

/// 把某一路存成文件。`out` 里已经有一截的，从那儿接着存。
pub async fn save_track<F, Fut>(
    video_id: &str,
    track: &StreamTrack,
    out: &Path,
    ask: &F,
    on_progress: &mut impl FnMut(u64, u64) -> AppResult<()>,
) -> AppResult<()>
where
    F: Fn() -> Fut,
    Fut: Future<Output = AppResult<Resolved>>,
{
    use tokio::io::AsyncWriteExt;
    let total = size_of(video_id, track, ask).await?;
    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(out)
        .await?;
    let mut done = file.metadata().await?.len();
    if done > total {
        file.set_len(0).await?;
        done = 0;
    }
    while done < total {
        let end = (done + SAVE_CHUNK).min(total) - 1;
        let mut attempt = 1;
        let bytes = loop {
            match read(video_id, &track.id, done, end, ask).await {
                Ok(bytes) => break bytes,
                Err(error) if attempt >= SAVE_ATTEMPTS => return Err(error),
                Err(error) => {
                    tracing::info!(%error, attempt, track = %track.id, "这一块没取下来，再试")
                }
            }
            tokio::time::sleep(Duration::from_secs(u64::from(attempt) * 2)).await;
            attempt += 1;
        };
        file.write_all(&bytes).await?;
        // 真写完了再报：叫停以后调用处马上会删掉它。
        file.flush().await?;
        done += bytes.len() as u64;
        on_progress(done, total)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Db;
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
            item(16, 13, "av01.0.00M.10", 60),
            item(16, 12, "hev1.1.6.L120.90", 90),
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
        let speech = resolved.speech.as_ref().unwrap();
        assert_eq!(speech.id, "a30216", "识别用最小的一路");
        // 找翻页也用最小的一路，不管是哪种编码；和播放用的那几档不混。
        let skim = resolved.skim.as_ref().unwrap();
        assert_eq!((skim.id.as_str(), skim.bandwidth), ("s16", 90));
        assert!(resolved.urls.contains_key("s16"));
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
        let data = answer(vec![
            item(32, 7, "avc1.640033", 100),
            item(16, 7, "avc1.640033", 60),
        ]);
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

    /// 一份索引：从 `first` 开始，每一段（字节数、时长）挨着排，时间单位是毫秒。
    fn index(version: u8, first: u64, pieces: &[(u32, u32)]) -> Vec<u8> {
        let mut body = vec![version, 0, 0, 0];
        body.extend(1u32.to_be_bytes());
        body.extend(1000u32.to_be_bytes());
        if version == 0 {
            body.extend((first as u32).to_be_bytes());
            body.extend(0u32.to_be_bytes());
        } else {
            body.extend(first.to_be_bytes());
            body.extend(0u64.to_be_bytes());
        }
        body.extend((pieces.len() as u32).to_be_bytes());
        for (size, duration) in pieces {
            body.extend(size.to_be_bytes());
            body.extend(duration.to_be_bytes());
            body.extend(0x9000_0000u32.to_be_bytes());
        }
        let mut whole = ((body.len() + 8) as u32).to_be_bytes().to_vec();
        whole.extend(b"sidx");
        whole.extend(body);
        whole
    }

    #[test]
    fn the_index_says_where_each_piece_is() {
        for version in [0, 1] {
            let bytes = index(version, 80, &[(100, 5000), (50, 4000)]);
            let pieces = read_index(&bytes, 200).unwrap();
            let after = 200 + bytes.len() as u64;
            let expected = [
                (80, 5080, (after, after + 99)),
                (5080, 9080, (after + 100, after + 149)),
            ];
            let got = pieces
                .iter()
                .map(|one| (one.start_ms, one.end_ms, one.bytes));
            assert!(got.eq(expected), "{pieces:?}");
            let cut = &bytes[..bytes.len() - 5];
            assert!(read_index(cut, 0).is_none(), "缺了一截");
        }
        let nested = index(0, 0, &[(1 << 31, 5000)]);
        assert!(read_index(&nested, 0).is_none(), "指向下一级索引");
        assert!(read_index(&index(0, 0, &[]), 0).is_none());
        assert!(read_index(b"\0\0\0\x08free", 0).is_none());
    }

    /// 一路只有这些字节的画面或声音：文件头、索引、几段。
    async fn fake(pieces: &[&[u8]]) -> (StreamTrack, String, &'static [u8]) {
        let sizes: Vec<_> = pieces.iter().map(|one| (one.len() as u32, 5000)).collect();
        let table = index(0, 0, &sizes);
        let mut file = b"HEAD".to_vec();
        file.extend(&table);
        pieces.iter().for_each(|one| file.extend(*one));
        let body: &'static [u8] = file.leak();
        let (url, _) = serve(206, body).await;
        let mut data = item(80, 7, "avc1.640032", 1500);
        data["segment_base"] = json!({
            "initialization": "0-3", "index_range": format!("4-{}", 3 + table.len()),
        });
        (track("v", &data).unwrap().0, url, body)
    }

    #[tokio::test]
    async fn a_moment_needs_only_the_head_and_its_own_piece() {
        let (track, url, _) = fake(&[b"first", b"second", b"third"]).await;
        let mut known = resolved(&[&url]);
        known.stream.video = vec![track];
        remember("clip", known).unwrap();
        let clip = |at_ms| async move { clip_at("clip", at_ms, never).await.unwrap() };
        assert_eq!(clip(0).await, (b"HEADfirst".to_vec(), 0));
        assert_eq!(clip(6200).await, (b"HEADsecond".to_vec(), 1200));
        // 最后一帧之后没有画面：退回来一点。
        assert_eq!(clip(9999).await, (b"HEADsecond".to_vec(), 4750));
        assert_eq!(clip(99_000).await, (b"HEADthird".to_vec(), 4750));
    }

    #[tokio::test]
    async fn the_sound_is_saved_whole_without_asking_for_the_picture() {
        let long = vec![7u8; SAVE_CHUNK as usize + 9];
        let (mut track, url, body) = fake(&[&long, b"end"]).await;
        track.id = "a30216".into();
        let mut known = resolved(&[]);
        known.urls.insert("a30216".into(), vec![url]);
        known.speech = Some(track);
        let ask = || async { Ok(known.clone()) };
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("speech.m4a");
        let seen = Mutex::new(Vec::new());
        save("speech", Saved::Speech, &out, ask, |done, total| {
            seen.lock().unwrap().push((done, total));
            Ok(())
        })
        .await
        .unwrap();
        assert!(std::fs::read(&out).unwrap() == body);
        let total = body.len() as u64;
        assert_eq!(*seen.lock().unwrap(), [(SAVE_CHUNK, total), (total, total)]);
        // 中途叫停：取完手上这一块就不再往下取。
        let stopped = save("speech", Saved::Speech, &out, ask, |_, _| {
            Err(AppError::Other("停".into()))
        });
        assert_eq!(stopped.await.unwrap_err().to_string(), "停");
        assert_eq!(std::fs::metadata(&out).unwrap().len(), SAVE_CHUNK);

        // 没有声音的视频：说清楚，不留文件。
        known.speech = None;
        let silent = || async { Ok(known.clone()) };
        let out = dir.path().join("silent.m4a");
        let error = save("silent", Saved::Speech, &out, silent, |_, _| Ok(()))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("没有声音"), "{error}");
        assert!(!out.exists());
    }

    /// 用 ffmpeg 现做一路分片 MP4（带索引，和 B 站给的一样）。没有 ffmpeg 返回 None。
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    fn film(out: &Path, input: &[&str], encoder: &[&str]) -> Option<&'static [u8]> {
        let made = std::process::Command::new("ffmpeg")
            .args(["-hide_banner", "-loglevel", "error", "-y"])
            .args(input)
            .args(encoder)
            .args(["-g", "100", "-movflags"])
            .arg("+frag_keyframe+empty_moov+default_base_moof+global_sidx")
            .arg(out)
            .status();
        if !made.is_ok_and(|status| status.success()) {
            eprintln!("没有 ffmpeg，跳过");
            return None;
        }
        Some(std::fs::read(out).unwrap().leak())
    }

    /// 把做好的一路摆到小服务器上，照它自己的索引位置填好清单里的那一条。
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    async fn screen(
        known: &mut Resolved,
        mut track: StreamTrack,
        file: &'static [u8],
    ) -> StreamTrack {
        let (mut at, mut size) = (0, 0);
        while file.get(at + 4..at + 8).expect("ffmpeg 没写索引") != b"sidx" {
            at += u32::from_be_bytes(file[at..at + 4].try_into().unwrap()) as usize;
            size = u32::from_be_bytes(file[at..at + 4].try_into().unwrap()) as usize;
        }
        track.init_range = format!("0-{}", at - 1);
        track.index_range = format!("{at}-{}", at + size - 1);
        let (url, _) = serve(206, file).await;
        known.urls.insert(track.id.clone(), vec![url]);
        track
    }

    /// 真的截一张：从一段分片 MP4 里只取几秒，截出来的和直接从整个文件截的是同一帧。
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[tokio::test]
    async fn the_frame_from_a_piece_matches_the_whole_file() {
        let dir = tempfile::tempdir().unwrap();
        let whole = dir.path().join("whole.mp4");
        let input = ["-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=12"];
        let encoder = ["-c:v", "libx264", "-sc_threshold", "0"];
        let Some(file) = film(&whole, &input, &encoder) else {
            return;
        };
        let mut known = resolved(&[]);
        let track = known.stream.video[0].clone();
        known.stream.video[0] = screen(&mut known, track, file).await;
        remember("frame", known).unwrap();

        let (bytes, offset) = clip_at("frame", 6480, never).await.unwrap();
        assert!(bytes.len() < file.len() / 2, "只取一段：{}", bytes.len());
        assert_eq!(offset, 2480);
        // 取出来的这一段自己从 0 开始。
        let time = |file: &[u8], nth: usize| {
            let mut found = file
                .windows(4)
                .enumerate()
                .filter(|(_, name)| *name == b"tfdt");
            be(file, found.nth(nth).unwrap().0 + 8, 8).unwrap()
        };
        assert_eq!(
            file[file.windows(4).position(|name| name == b"tfdt").unwrap() + 4],
            1
        );
        assert_eq!((time(&bytes, 0), time(file, 0)), (0, 0));
        assert!(time(file, 1) > 0);
        let clip = dir.path().join("clip.mp4");
        std::fs::write(&clip, bytes).unwrap();
        let shoot = |video, name: &str, at_ms| {
            let out = dir.path().join(name);
            async move {
                let shot = crate::pipeline::slides::capture_frame(video, &out, at_ms).await;
                std::fs::read(shot.unwrap()).unwrap()
            }
        };
        let from_clip = shoot(&clip, "a", offset).await;
        assert!(from_clip == shoot(&whole, "b", 6480).await, "不是同一帧");
        assert!(from_clip != shoot(&whole, "c", 6600).await);
    }

    /// 在线看的讲次提取课件：换页从最小的一路里找，图从清楚的那一路里各取几秒来截；
    /// 别的设备同步到这些页（没带图）时，照着再截一张同样的。
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[tokio::test]
    async fn slides_come_from_the_small_picture_but_are_shot_in_full_size() {
        use crate::commands::online_lecture;
        use crate::pipeline::slides;
        let dir = tempfile::tempdir().unwrap();
        // 三页，每页 8 秒，白块的位置不一样；上下有黑边。
        let page = |x: u32| {
            format!("color=c=black:s=1280x720:r=25:d=8,drawbox=y=90:h=540:color=navy:t=fill,drawbox=x={x}:y=150:w=400:h=420:color=white:t=fill")
        };
        let pages = [page(40), page(440), page(840)];
        let mut input = Vec::new();
        for one in &pages {
            input.extend(["-f", "lavfi", "-i", one]);
        }
        input.extend([
            "-filter_complex",
            "[0][1][2]concat=n=3:v=1:a=0[out]",
            "-map",
            "[out]",
        ]);
        let sharp = film(&dir.path().join("hd.mp4"), &input, &["-c:v", "libx264"]);
        let encoder = [
            "-s",
            "256x144",
            "-c:v",
            "libx265",
            "-x265-params",
            "log-level=error",
        ];
        let small = film(&dir.path().join("sd.mp4"), &input, &encoder);
        let (Some(sharp), Some(small)) = (sharp, small) else {
            return;
        };

        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let root = dir.path().to_string_lossy().into_owned();
        let course = crate::commands::courses::create_course(&db, "c".into(), root)
            .await
            .unwrap();
        let file = dir.path().join("hd.mp4");
        let id = crate::commands::videos::add_local_video(&db, &course.id, file, None)
            .await
            .unwrap()
            .id;
        sqlx::query("UPDATE videos SET file_path='', source_type='bilibili' WHERE id=?")
            .bind(&id)
            .execute(&db.pool)
            .await
            .unwrap();
        let video = crate::commands::videos::get_video(&db, &id).await.unwrap();
        let mut known = resolved(&[]);
        let track = known.stream.video[0].clone();
        known.stream.video[0] = screen(&mut known, track.clone(), sharp).await;
        let track = StreamTrack {
            id: "s16".into(),
            ..track
        };
        known.skim = Some(screen(&mut known, track, small).await);
        remember(&id, known).unwrap();

        let skim = dir.path().join("skim.mp4");
        online_lecture::save(&db, &video, Saved::Skim, &skim, |_, _| Ok(()))
            .await
            .unwrap();
        // ffmpeg 在最后多写了一份索引，不在哪一段里，不取。
        assert!(small.starts_with(&std::fs::read(&skim).unwrap()));
        let mut video = video;
        crate::commands::videos::apply_detected_crop(&db, &mut video, skim.clone()).await;
        assert!(
            (video.crop_top.unwrap() - 0.125).abs() < 0.02,
            "{:?}",
            video.crop_top
        );
        let crop = crate::pipeline::crop_detect::CropInsets {
            top: video.crop_top.unwrap(),
            right: video.crop_right.unwrap(),
            bottom: video.crop_bottom.unwrap(),
            left: video.crop_left.unwrap(),
        };
        let clips = |at_ms: i64| -> futures_util::future::BoxFuture<'_, _> {
            Box::pin(online_lecture::clip_at(&db, &video, at_ms))
        };
        let frames = slides::extract_slides(
            &skim,
            dir.path(),
            slides::ExtractOptions {
                crop: Some(crop),
                ..Default::default()
            },
            Some(&clips),
            &std::sync::atomic::AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .unwrap();
        let starts: Vec<_> = frames.iter().map(|frame| frame.start_ms).collect();
        assert_eq!(starts, [0, 8000, 16_000]);
        // 白块在哪一格，就是哪一页；图是清楚的那一路裁掉黑边的样子。
        let shown = |path: &str| {
            let image = image::open(path).unwrap().to_luma8();
            assert_eq!(image.width(), 1280);
            assert!((530..=560).contains(&image.height()), "{}", image.height());
            [240, 640, 1040].map(|x| image.get_pixel(x, image.height() / 2).0[0] > 200)
        };
        let expected = [
            [true, false, false],
            [false, true, false],
            [false, false, true],
        ];
        let got: Vec<_> = frames
            .iter()
            .map(|frame| shown(&frame.image_path))
            .collect();
        assert_eq!(got, expected);

        slides::store_slides(&db, &id, &frames, Some(crop))
            .await
            .unwrap();
        sqlx::query("UPDATE slides SET image_path=''")
            .execute(&db.pool)
            .await
            .unwrap();
        let filled = crate::sync::slide_images::ensure(&db, None, &id, &|_, _| {})
            .await
            .unwrap();
        assert_eq!((filled.missing, filled.capture_error), (0, None));
        let again: Vec<String> =
            sqlx::query_scalar("SELECT image_path FROM slides ORDER BY page_no")
                .fetch_all(&db.pool)
                .await
                .unwrap();
        let again: Vec<_> = again.iter().map(|path| shown(path)).collect();
        assert_eq!(again, expected);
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

    /// 联网冒烟（默认不跑，要连得上 B 站放视频的那些域名）：真的索引读得懂，截得了一张图、
    /// 取得到识别用的声音。没登录就行。
    #[tokio::test]
    #[ignore = "联网：B 站接口冒烟"]
    async fn live_bilibili_media_can_be_read_in_pieces() {
        let page = crate::pipeline::bilibili_subtitle::page_info("BV1ys411472E", 2, None)
            .await
            .unwrap();
        let cid = page.cid.to_string();
        let ask = || resolve("BV1ys411472E", &cid, page.duration_ms, None);
        let (clip, at_ms) = clip_at("live-pieces", 60_000, ask).await.unwrap();
        eprintln!("一张截图取了 {} KB", clip.len() / 1024);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("clip.mp4");
        std::fs::write(&path, clip).unwrap();
        crate::pipeline::slides::capture_frame(&path, dir.path(), at_ms)
            .await
            .unwrap();
        let out = dir.path().join("speech.m4a");
        for what in [Saved::Speech, Saved::Skim] {
            save("live-pieces", what, &out, ask, |_, _| Ok(()))
                .await
                .unwrap();
            eprintln!(
                "{:?} 毫秒的 {what:?}：{} KB",
                page.duration_ms,
                std::fs::metadata(&out).unwrap().len() / 1024
            );
        }
    }
}
