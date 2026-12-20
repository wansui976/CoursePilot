//! 小鹅通 HLS 直链下载。
//!
//! 小鹅通课程页要登录和 JS 渲染，yt-dlp 解析不了；但播放时页面会请求带签名的 m3u8。
//! 用户从浏览器网络面板复制直链、Cookie / Referer / userId 后，这里自己下分片：
//! 支持明文与 AES-128-CBC，以及小鹅通特有的「key 与 userId 逐字节 XOR」。
//!
//! 只处理单码率 MPEG-TS。fMP4、BYTERANGE、直播、多 key 都明确报错，让用户改用
//! 外部工具下载后本地导入。

use crate::error::{AppError, AppResult};
use crate::pipeline::download::{
    DownloadEvent, DownloadResult, ProbeResult, DOWNLOAD_CANCELED_MESSAGE,
};
use crate::sidecar::{resolve, FFMPEG};
use aes::Aes128;
use cbc::cipher::{block_padding::NoPadding, BlockDecryptMut, KeyIvInit};
use reqwest::header::{HeaderMap, HeaderValue, COOKIE, REFERER, USER_AGENT};
use reqwest::{Client, StatusCode, Url};
use serde::Deserialize;
use std::io::Write;
use std::path::Path;
use std::time::{Duration, Instant};

const BROWSER_USER_AGENT: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 \
     (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
/// 分片请求最多试几次（连接错误、5xx、429）。
const SEGMENT_ATTEMPTS: usize = 3;
/// 单个请求的超时。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// 用户从浏览器复制来的请求头。字段都可能为空。
#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
// 只由前端传进来：缺省的字段前端可以不传。
#[cfg_attr(test, derive(ts_rs::TS), ts(export, optional_fields = nullable))]
pub struct RequestHeaders {
    #[serde(default)]
    pub cookie: Option<String>,
    #[serde(default)]
    pub referer: Option<String>,
}

impl RequestHeaders {
    pub fn cookie_value(&self) -> Option<&str> {
        header_value(self.cookie.as_deref(), "cookie")
    }

    pub fn referer_value(&self) -> Option<&str> {
        header_value(self.referer.as_deref(), "referer")
    }

    fn has_any(&self) -> bool {
        self.cookie_value().is_some() || self.referer_value().is_some()
    }
}

/// 用户可能把 DevTools 里的整行 `Cookie: ...` / `Referer: ...` 一起复制进来。
fn header_value<'a>(value: Option<&'a str>, name: &str) -> Option<&'a str> {
    let value = value?.trim();
    if value.is_empty() {
        return None;
    }
    let prefix = format!("{name}:");
    let stripped = value
        .get(..prefix.len())
        .filter(|head| head.eq_ignore_ascii_case(prefix.as_str()))
        .map(|_| value[prefix.len()..].trim())
        .unwrap_or(value);
    (!stripped.is_empty()).then_some(stripped)
}

/// 是不是小鹅通的地址：店铺域名，或 CDN 直链里 `whref` 指向小鹅通。
pub fn is_xiaoe_url(url: &str) -> bool {
    let Ok(url) = Url::parse(url) else {
        return false;
    };
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    if is_xiaoe_host(&host) {
        return true;
    }
    url.query_pairs().any(|(key, value)| {
        key == "whref"
            && (value.contains("xiaoeknow")
                || value.contains("xiaoe-tech")
                || value.contains("xet.citv.cn"))
    })
}

fn is_xiaoe_host(host: &str) -> bool {
    let matches = |domain: &str| host == domain || host.ends_with(&format!(".{domain}"));
    matches("xiaoeknow.com") || matches("xet.citv.cn") || matches("xiaoe-tech.com")
}

/// 链接本身是不是 HLS 播放列表。
pub fn is_m3u8_url(url: &str) -> bool {
    Url::parse(url)
        .map(|url| url.path().to_ascii_lowercase().ends_with(".m3u8"))
        .unwrap_or(false)
}

/// 这次导入要不要走小鹅通下载器。
///
/// 小鹅通域名下的 m3u8 直接接管；其他 CDN 上的 m3u8 如果用户填了 userId 或
/// Cookie / Referer，也按同样的方式下（用户显式给了凭证，说明需要防盗链处理）。
pub fn should_use(url: &str, headers: Option<&RequestHeaders>, user_id: Option<&str>) -> bool {
    if !is_m3u8_url(url) {
        return false;
    }
    is_xiaoe_url(url)
        || user_id.is_some_and(|value| !value.trim().is_empty())
        || headers.is_some_and(RequestHeaders::has_any)
}

/// 小鹅通课程页不能直接解析时给一句能照着做的提示。
pub fn page_link_error() -> AppError {
    AppError::Pipeline(
        "这是小鹅通课程页，不能直接解析。请在浏览器里播放这节课，按 F12 → 网络 → \
         筛选 m3u8，复制 m3u8 直链后再导入。"
            .into(),
    )
}

/// 小鹅通页面链接（不是可以直接下载的媒体地址）。
pub fn is_page_url(url: &str) -> bool {
    is_xiaoe_url(url) && !is_media_file_url(url)
}

fn is_media_file_url(url: &str) -> bool {
    let Ok(url) = Url::parse(url) else {
        return false;
    };
    let path = url.path().to_ascii_lowercase();
    [
        ".m3u8", ".mp4", ".m4v", ".mov", ".mkv", ".webm", ".mp3", ".m4a", ".aac", ".flac",
    ]
    .iter()
    .any(|extension| path.ends_with(extension))
}

/// 签名和 uid 会随视频记录参与多设备同步，入库时只留 origin + path。
pub fn redacted_url(url: &str) -> String {
    match Url::parse(url) {
        Ok(mut url) => {
            url.set_query(None);
            url.set_fragment(None);
            url.to_string()
        }
        Err(_) => url.to_string(),
    }
}

/// 只探测 m3u8 能不能读，不下载分片。标题先用文件名，用户可在导入框里改。
pub async fn probe(url: &str, headers: Option<&RequestHeaders>) -> AppResult<ProbeResult> {
    let client = build_client(url, headers)?;
    let (text, mut final_url) = fetch_playlist(&client, url).await?;
    reject_separate_audio(&text)?;
    if let Some(variant) = master_variant(&text, &final_url) {
        let (variant_text, variant_url) = fetch_playlist(&client, variant.as_str()).await?;
        final_url = variant_url;
        reject_separate_audio(&variant_text)?;
        parse_media_playlist(&variant_text, &final_url)?;
    } else {
        parse_media_playlist(&text, &final_url)?;
    }
    Ok(ProbeResult {
        title: title_from_url(&final_url),
        tracks: Vec::new(),
        qualities: Vec::new(),
    })
}

/// 独立音频轨（EXT-X-MEDIA:TYPE=AUDIO）只下视频会没声音，这里明确拒绝。
fn reject_separate_audio(text: &str) -> AppResult<()> {
    let has_audio_group = text.lines().any(|line| {
        line.trim()
            .to_ascii_uppercase()
            .starts_with("#EXT-X-MEDIA:TYPE=AUDIO")
    });
    if has_audio_group {
        return Err(AppError::Pipeline(
            "这条 m3u8 带独立音频轨，当前版本暂不支持；请用外部下载工具下载后再本地导入。".into(),
        ));
    }
    Ok(())
}

/// 下载一集：下分片到 staging，合并成 mp4，再交给调用方挪进课程目录。
#[allow(clippy::too_many_arguments)]
pub async fn download(
    url: &str,
    out_dir: &Path,
    staging: &Path,
    headers: Option<&RequestHeaders>,
    user_id: Option<&str>,
    title: &str,
    on_event: &(dyn Fn(DownloadEvent) + Send + Sync),
    begin_import: &(dyn Fn() -> bool + Send + Sync),
) -> AppResult<DownloadResult> {
    let client = build_client(url, headers)?;
    crate::pipeline::download::prepare_out_dir(out_dir)?;
    std::fs::create_dir_all(staging)?;

    let result = download_into(&client, url, staging, user_id, title, on_event).await;
    let ts_path = match result {
        Ok(path) => path,
        Err(error) => {
            let _ = std::fs::remove_dir_all(staging);
            return Err(error);
        }
    };

    let mp4 = ts_path.with_extension("mp4");
    if let Err(error) = remux(&ts_path, &mp4).await {
        let _ = std::fs::remove_dir_all(staging);
        return Err(error);
    }
    let _ = std::fs::remove_file(&ts_path);

    if !begin_import() {
        let _ = std::fs::remove_dir_all(staging);
        return Err(AppError::Pipeline(DOWNLOAD_CANCELED_MESSAGE.into()));
    }
    let claimed = crate::pipeline::download::claim_downloaded(staging, out_dir, None);
    let _ = std::fs::remove_dir_all(staging);
    claimed
}

async fn download_into(
    client: &Client,
    url: &str,
    staging: &Path,
    user_id: Option<&str>,
    title: &str,
    on_event: &(dyn Fn(DownloadEvent) + Send + Sync),
) -> AppResult<std::path::PathBuf> {
    let (text, mut final_url) = fetch_playlist(client, url).await?;
    reject_separate_audio(&text)?;
    if let Some(variant) = master_variant(&text, &final_url) {
        let (variant_text, variant_url) = fetch_playlist(client, variant.as_str()).await?;
        final_url = variant_url;
        reject_separate_audio(&variant_text)?;
        return download_playlist(
            client,
            &variant_text,
            &final_url,
            staging,
            user_id,
            title,
            on_event,
        )
        .await;
    }
    download_playlist(client, &text, &final_url, staging, user_id, title, on_event).await
}

async fn download_playlist(
    client: &Client,
    text: &str,
    base: &Url,
    staging: &Path,
    user_id: Option<&str>,
    title: &str,
    on_event: &(dyn Fn(DownloadEvent) + Send + Sync),
) -> AppResult<std::path::PathBuf> {
    let playlist = parse_media_playlist(text, base)?;
    if !playlist.end_list {
        return Err(AppError::Pipeline(
            "这是直播流（m3u8 没有 ENDLIST），暂不支持导入。".into(),
        ));
    }
    if playlist.has_map {
        return Err(AppError::Pipeline(
            "这条 m3u8 用的是 fMP4 分片（EXT-X-MAP），当前版本暂不支持；\
             请用外部下载工具下载成 MP4 后再本地导入。"
                .into(),
        ));
    }
    if playlist.has_byterange {
        return Err(AppError::Pipeline(
            "这条 m3u8 用了 BYTERANGE 分片，当前版本暂不支持；请用外部下载工具下载后再本地导入。"
                .into(),
        ));
    }

    let mut key_state = match playlist.key.as_ref() {
        Some(key) => Some(fetch_key_state(client, key, user_id).await?),
        None => None,
    };

    let file_name = format!("{}.ts", safe_title(title, base));
    let ts_path = staging.join(&file_name);
    let mut file = std::fs::File::create(&ts_path)?;
    let started = Instant::now();
    let mut downloaded = 0u64;

    for (index, segment) in playlist.segments.iter().enumerate() {
        let raw = get_bytes(client, segment.url.as_str()).await?;
        let bytes = match playlist.key.as_ref() {
            None => normalize_ts(&raw).ok_or_else(|| segment_error(index, "不是 MPEG-TS 分片"))?,
            Some(spec) => {
                let key = key_state
                    .as_mut()
                    .ok_or_else(|| AppError::Pipeline("m3u8 的密钥状态丢失".into()))?;
                let iv = segment_iv(spec, segment.sequence);
                decrypt_segment(key, iv, &raw).ok_or_else(|| {
                    segment_error(index, "解密失败，请确认 userId 正确、Cookie 没有过期")
                })?
            }
        };
        file.write_all(&bytes)?;
        downloaded += raw.len() as u64;
        let elapsed = started.elapsed().as_secs_f64().max(0.001);
        let speed = downloaded as f64 / elapsed;
        let total = estimated_total(downloaded, index + 1, playlist.segments.len());
        on_event(DownloadEvent::Progress {
            downloaded,
            // m3u8 不给文件大小：按已下分片的平均大小估总量，队列里才有百分比和剩余时间。
            total: Some(total),
            speed: Some(speed),
            eta: Some((total.saturating_sub(downloaded) as f64 / speed.max(1.0)).round() as u64),
        });
    }
    file.flush()?;
    drop(file);
    on_event(DownloadEvent::Merging);
    Ok(ts_path)
}

/// 按已下分片的平均大小估总字节数；最后一片下完时正好等于已下的量。
fn estimated_total(downloaded: u64, done: usize, count: usize) -> u64 {
    if done == 0 || count == 0 {
        return downloaded;
    }
    if done >= count {
        return downloaded;
    }
    (downloaded as f64 / done as f64 * count as f64).round() as u64
}

fn segment_error(index: usize, reason: &str) -> AppError {
    AppError::Pipeline(format!("第 {} 个分片处理失败：{reason}", index + 1))
}

/// 一次 m3u8 的解析结果。目前只支持一个 key；出现第二个不同的 key 直接报错。
struct MediaPlaylist {
    segments: Vec<Segment>,
    key: Option<KeySpec>,
    end_list: bool,
    has_map: bool,
    has_byterange: bool,
}

#[derive(Clone, PartialEq, Eq)]
struct KeySpec {
    uri: Url,
    iv: Option<[u8; 16]>,
}

struct Segment {
    url: Url,
    sequence: u64,
}

fn parse_media_playlist(text: &str, base: &Url) -> AppResult<MediaPlaylist> {
    if !text.trim_start().starts_with("#EXTM3U") {
        return Err(AppError::Pipeline(
            "这个链接返回的不是 m3u8。请确认复制的是 F12 → 网络 → m3u8 的请求地址。".into(),
        ));
    }
    let mut segments = Vec::new();
    let mut key: Option<KeySpec> = None;
    let mut media_sequence = 0u64;
    let mut end_list = false;
    let mut has_map = false;
    let mut has_byterange = false;
    let mut index = 0u64;

    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            media_sequence = rest.trim().parse().unwrap_or(0);
            continue;
        }
        if line.starts_with("#EXT-X-MAP:") {
            has_map = true;
            continue;
        }
        if line.starts_with("#EXT-X-BYTERANGE:") {
            has_byterange = true;
            continue;
        }
        if line == "#EXT-X-ENDLIST" {
            end_list = true;
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-KEY:") {
            let parsed = parse_key(rest, base)?;
            if let (Some(existing), Some(next)) = (key.as_ref(), parsed.as_ref()) {
                if existing != next {
                    return Err(AppError::Pipeline(
                        "这条 m3u8 中途换了密钥（多 key），当前版本暂不支持。".into(),
                    ));
                }
            }
            key = parsed;
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        let url = resolve_segment_url(base, line)?;
        segments.push(Segment {
            url,
            sequence: media_sequence + index,
        });
        index += 1;
    }

    if segments.is_empty() {
        return Err(AppError::Pipeline("m3u8 里没有找到可下载的分片。".into()));
    }
    Ok(MediaPlaylist {
        segments,
        key,
        end_list,
        has_map,
        has_byterange,
    })
}

fn parse_key(attributes: &str, base: &Url) -> AppResult<Option<KeySpec>> {
    let method = attribute_value(attributes, "METHOD").unwrap_or_default();
    if method.eq_ignore_ascii_case("NONE") {
        return Ok(None);
    }
    if !method.eq_ignore_ascii_case("AES-128") {
        return Err(AppError::Pipeline(format!(
            "暂不支持这种 HLS 加密方式：{method}。请用外部下载工具下载后再本地导入。"
        )));
    }
    let uri = attribute_value(attributes, "URI")
        .ok_or_else(|| AppError::Pipeline("m3u8 的 AES-128 密钥缺少 URI。".into()))?;
    let uri = resolve_segment_url(base, &uri)?;
    let iv = attribute_value(attributes, "IV").and_then(|value| parse_iv(&value));
    Ok(Some(KeySpec { uri, iv }))
}

/// 取 `KEY=value`，value 允许带引号；逗号分隔时忽略引号内的逗号（CODECS 常见）。
fn attribute_value(attributes: &str, name: &str) -> Option<String> {
    for (key, value) in split_attributes(attributes) {
        if key.eq_ignore_ascii_case(name) {
            return Some(value.trim_matches('"').to_string());
        }
    }
    None
}

fn split_attributes(attributes: &str) -> Vec<(String, String)> {
    let mut pairs = Vec::new();
    let mut start = 0usize;
    let mut quoted = false;
    for (index, ch) in attributes.char_indices() {
        match ch {
            '"' => quoted = !quoted,
            ',' if !quoted => {
                push_attribute(&mut pairs, &attributes[start..index]);
                start = index + 1;
            }
            _ => {}
        }
    }
    push_attribute(&mut pairs, &attributes[start..]);
    pairs
}

fn push_attribute(pairs: &mut Vec<(String, String)>, raw: &str) {
    if let Some((key, value)) = raw.split_once('=') {
        pairs.push((key.trim().to_string(), value.trim().to_string()));
    }
}

fn parse_iv(value: &str) -> Option<[u8; 16]> {
    let value = value.trim();
    let hex = value
        .strip_prefix("0x")
        .or_else(|| value.strip_prefix("0X"))
        .unwrap_or(value);
    if hex.len() > 32 || hex.is_empty() {
        return None;
    }
    let padded = format!("{hex:0>32}");
    let mut iv = [0u8; 16];
    for (index, slot) in iv.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&padded[index * 2..index * 2 + 2], 16).ok()?;
    }
    Some(iv)
}

/// master playlist 里码率最高的一路。
fn master_variant(text: &str, base: &Url) -> Option<Url> {
    let mut best: Option<(u64, Url)> = None;
    let mut lines = text.lines();
    while let Some(line) = lines.next() {
        let line = line.trim();
        let Some(attributes) = line.strip_prefix("#EXT-X-STREAM-INF:") else {
            continue;
        };
        let bandwidth = attribute_value(attributes, "BANDWIDTH")
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0);
        for next in lines.by_ref() {
            let next = next.trim();
            if next.is_empty() || next.starts_with('#') {
                continue;
            }
            if let Ok(url) = resolve_segment_url(base, next) {
                if best.as_ref().is_none_or(|(known, _)| bandwidth > *known) {
                    best = Some((bandwidth, url));
                }
            }
            break;
        }
    }
    best.map(|(_, url)| url)
}

/// 分片地址按 m3u8 地址解析；m3u8 的签名 query 要带到没有 query 的分片上。
fn resolve_segment_url(base: &Url, raw: &str) -> AppResult<Url> {
    let mut url = base
        .join(raw)
        .map_err(|_| AppError::Pipeline("m3u8 里的地址无法解析。请确认链接没有被截断。".into()))?;
    let Some(base_query) = base.query() else {
        return Ok(url);
    };
    match url.query() {
        None => url.set_query(Some(base_query)),
        Some(existing) => {
            let missing = missing_query_pairs(existing, base_query);
            if !missing.is_empty() {
                url.set_query(Some(&format!("{existing}&{}", missing.join("&"))));
            }
        }
    }
    Ok(url)
}

fn missing_query_pairs(existing: &str, base_query: &str) -> Vec<String> {
    let existing_keys: Vec<&str> = existing
        .split('&')
        .filter_map(|pair| pair.split('=').next())
        .collect();
    base_query
        .split('&')
        .filter(|pair| {
            let key = pair.split('=').next().unwrap_or_default();
            !key.is_empty() && !existing_keys.contains(&key)
        })
        .map(str::to_string)
        .collect()
}

fn build_client(url: &str, headers: Option<&RequestHeaders>) -> AppResult<Client> {
    let mut map = HeaderMap::new();
    map.insert(USER_AGENT, HeaderValue::from_static(BROWSER_USER_AGENT));
    if let Some(cookie) = headers.and_then(RequestHeaders::cookie_value) {
        map.insert(
            COOKIE,
            HeaderValue::from_str(cookie).map_err(|_| {
                AppError::Pipeline("Cookie 里有不合法的字符，无法放进请求头。".into())
            })?,
        );
    }
    let referer = headers
        .and_then(RequestHeaders::referer_value)
        .map(str::to_string)
        .or_else(|| auto_referer(url));
    if let Some(referer) = referer {
        map.insert(
            REFERER,
            HeaderValue::from_str(&referer)
                .map_err(|_| AppError::Pipeline("Referer 里有不合法的字符。".into()))?,
        );
    }
    crate::net_proxy::client_builder()
        .default_headers(map)
        .timeout(REQUEST_TIMEOUT)
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|error| AppError::Pipeline(format!("HTTP 客户端创建失败：{error}")))
}

/// m3u8 的 `whref` 参数允许来自哪些站点；没填 Referer 时用它拼一个。
fn auto_referer(url: &str) -> Option<String> {
    let url = Url::parse(url).ok()?;
    let whref = url
        .query_pairs()
        .find(|(key, _)| key == "whref")
        .map(|(_, value)| value.to_string())?;
    let first = whref.split(',').next()?.trim();
    let domain = first
        .strip_prefix("https://")
        .or_else(|| first.strip_prefix("http://"))
        .unwrap_or(first)
        .trim_end_matches('/');
    if domain.is_empty() {
        return None;
    }
    let host = domain.strip_prefix("*.").unwrap_or(domain);
    Some(format!("https://app.{host}/"))
}

async fn fetch_playlist(client: &Client, url: &str) -> AppResult<(String, Url)> {
    let response = get_response(client, url).await?;
    let final_url = response.url().clone();
    let text = response
        .text()
        .await
        .map_err(|error| AppError::Pipeline(format!("读取 m3u8 失败：{error}")))?;
    Ok((text, final_url))
}

/// 下一个分片（或密钥）的全部字节。读正文时断掉也算一次失败、整个请求重来：
/// 以前只重试「发请求」那一步，一小时的课几百个分片里只要有一个读到一半断了，整节就白下了。
async fn get_bytes(client: &Client, url: &str) -> AppResult<Vec<u8>> {
    let mut last_error = None;
    for attempt in 0..SEGMENT_ATTEMPTS {
        let response = get_response(client, url).await?;
        match response.bytes().await {
            Ok(bytes) => return Ok(bytes.to_vec()),
            Err(error) => last_error = Some(error),
        }
        if attempt + 1 < SEGMENT_ATTEMPTS {
            tokio::time::sleep(Duration::from_millis(500 * (attempt as u64 + 1))).await;
        }
    }
    Err(AppError::Pipeline(format!(
        "读取分片失败（{}）。网络不稳定时可以稍后在处理队列里重试。",
        last_error
            .map(|error| error.to_string())
            .unwrap_or_default()
    )))
}

async fn get_response(client: &Client, url: &str) -> AppResult<reqwest::Response> {
    let mut last_error = String::new();
    for attempt in 0..SEGMENT_ATTEMPTS {
        match client.get(url).send().await {
            Ok(response) if response.status().is_success() => return Ok(response),
            Ok(response) => {
                let status = response.status();
                if !retryable(status) {
                    return Err(http_error(status));
                }
                last_error = format!("HTTP {}", status.as_u16());
            }
            Err(_) => last_error = "网络错误".to_string(),
        }
        if attempt + 1 < SEGMENT_ATTEMPTS {
            tokio::time::sleep(Duration::from_millis(500 * (attempt as u64 + 1))).await;
        }
    }
    Err(AppError::Pipeline(format!(
        "请求小鹅通失败（{last_error}）。链接可能已过期，请在浏览器重新复制 m3u8 直链。"
    )))
}

fn retryable(status: StatusCode) -> bool {
    status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS
}

fn http_error(status: StatusCode) -> AppError {
    let hint = match status.as_u16() {
        401 | 403 => "Cookie / Referer 可能已过期，或这条链接已失效",
        404 | 410 => "链接已失效",
        _ => "请求被拒绝",
    };
    AppError::Pipeline(format!(
        "小鹅通返回 HTTP {}：{hint}。请在浏览器重新复制 m3u8 直链。",
        status.as_u16()
    ))
}

struct KeyState {
    raw: Vec<u8>,
    xor: Option<Vec<u8>>,
    mode: Option<KeyMode>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum KeyMode {
    Raw,
    Xor,
}

async fn fetch_key_state(
    client: &Client,
    key: &KeySpec,
    user_id: Option<&str>,
) -> AppResult<KeyState> {
    let user_id = user_id.map(str::trim).filter(|value| !value.is_empty());
    let first = get_bytes(client, key.uri.as_str()).await;
    let mut raw = match first {
        Ok(bytes) => bytes,
        // 有些店铺的密钥接口只在带 uid 时才返回内容，第一次失败先别放弃。
        Err(error) if user_id.is_none() => return Err(error),
        Err(_) => Vec::new(),
    };
    if raw.len() != 16 {
        let Some(user_id) = user_id else {
            return Err(AppError::Pipeline(
                "拿到的 AES 密钥长度不对。若这是小鹅通课程，请填上抓包得到的 userId 再试。".into(),
            ));
        };
        let separator = if key.uri.query().is_some() { '&' } else { '?' };
        let url = format!("{}{separator}uid={user_id}", key.uri);
        raw = get_bytes(client, &url).await?;
        if raw.len() != 16 {
            return Err(AppError::Pipeline(
                "拿到的 AES 密钥长度不对。请确认 userId 和 Cookie 是否正确、链接是否已过期。"
                    .into(),
            ));
        }
    }
    let xor = user_id.map(|user_id| xor_key(&raw, user_id));
    Ok(KeyState {
        raw,
        xor,
        mode: None,
    })
}

fn xor_key(key: &[u8], user_id: &str) -> Vec<u8> {
    let user_id = user_id.as_bytes();
    key.iter()
        .enumerate()
        .map(|(index, byte)| byte ^ user_id.get(index).copied().unwrap_or(0))
        .collect()
}

fn segment_iv(key: &KeySpec, sequence: u64) -> [u8; 16] {
    key.iv.unwrap_or_else(|| {
        let mut iv = [0u8; 16];
        iv[8..].copy_from_slice(&sequence.to_be_bytes());
        iv
    })
}

fn decrypt_segment(state: &mut KeyState, iv: [u8; 16], data: &[u8]) -> Option<Vec<u8>> {
    let candidates: [(KeyMode, &[u8]); 2] = match (&state.xor, state.mode) {
        (Some(xor), Some(KeyMode::Xor)) => [(KeyMode::Xor, xor), (KeyMode::Raw, &state.raw)],
        (Some(xor), _) => [(KeyMode::Raw, &state.raw), (KeyMode::Xor, xor)],
        (None, _) => [(KeyMode::Raw, &state.raw), (KeyMode::Raw, &state.raw)],
    };
    for (mode, key) in candidates {
        if let Some(bytes) = decrypt_aes_128(key, iv, data).and_then(|plain| normalize_ts(&plain)) {
            state.mode = Some(mode);
            return Some(bytes);
        }
    }
    None
}

fn decrypt_aes_128(key: &[u8], iv: [u8; 16], data: &[u8]) -> Option<Vec<u8>> {
    if key.len() != 16 || data.is_empty() || data.len() % 16 != 0 {
        return None;
    }
    let mut buffer = data.to_vec();
    let plain = cbc::Decryptor::<Aes128>::new_from_slices(key, &iv)
        .ok()?
        .decrypt_padded_mut::<NoPadding>(&mut buffer)
        .ok()?;
    Some(plain.to_vec())
}

/// MPEG-TS 每包 188 字节、以 0x47 开头；分片前面可能有多余字节，找到后裁齐。
fn normalize_ts(data: &[u8]) -> Option<Vec<u8>> {
    let offset = (0..188)
        .find(|offset| (0..3).all(|packet| data.get(offset + packet * 188) == Some(&0x47)))?;
    let usable = data.len().checked_sub(offset)?;
    let length = usable - usable % 188;
    if length < 188 {
        return None;
    }
    Some(data[offset..offset + length].to_vec())
}

async fn remux(ts: &Path, mp4: &Path) -> AppResult<()> {
    let ffmpeg = resolve(&FFMPEG, None)?;
    let output = crate::sidecar::command(&ffmpeg)
        .args([
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-fflags",
            "+genpts+discardcorrupt",
            "-f",
            "mpegts",
            "-i",
        ])
        .arg(ts)
        .args([
            "-c",
            "copy",
            "-avoid_negative_ts",
            "make_zero",
            "-movflags",
            "+faststart",
            "-f",
            "mp4",
        ])
        .arg(mp4)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|error| AppError::Pipeline(format!("ffmpeg 启动失败：{error}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let lines: Vec<&str> = stderr
            .lines()
            .filter(|line| !line.trim().is_empty())
            .collect();
        let tail = lines[lines.len().saturating_sub(3)..].join("\n");
        return Err(AppError::Pipeline(format!("ffmpeg 合并失败：{tail}")));
    }
    if mp4.metadata().map(|meta| meta.len()).unwrap_or(0) == 0 {
        return Err(AppError::Pipeline("ffmpeg 没有生成可用的 mp4。".into()));
    }
    Ok(())
}

fn title_from_url(url: &Url) -> String {
    safe_title("", url)
}

/// 从 m3u8 路径里挑一个像标题的目录名。
///
/// 小鹅通的媒体地址常常是 `.../appxxx/video/b_u_.../m4txcx2f0551/drm/main.m3u8`：
/// 文件名是固定的 `main`，其余全是店铺 / 资源 ID。直接取最后一段会得到一堆 `main`，
/// 所以跳过通用名和 ID，找不到就用「小鹅通视频」兜底。
fn meaningful_title_from_url(url: &Url) -> String {
    let Some(segments) = url.path_segments() else {
        return "小鹅通视频".into();
    };
    for segment in segments.rev() {
        let name = percent_encoding::percent_decode_str(segment).decode_utf8_lossy();
        let name = name.trim();
        let stem = strip_media_extension(name);
        if stem.chars().count() < 2 || is_generic_title(stem) || looks_like_id(stem) {
            continue;
        }
        return stem.to_string();
    }
    "小鹅通视频".into()
}

fn strip_media_extension(name: &str) -> &str {
    let lower = name.to_ascii_lowercase();
    for extension in [
        ".m3u8", ".mp4", ".m4v", ".mov", ".mkv", ".webm", ".ts", ".mp3", ".m4a", ".aac",
    ] {
        if lower.ends_with(extension) {
            return &name[..name.len() - extension.len()];
        }
    }
    name
}

const GENERIC_TITLE_SEGMENTS: &[&str] = &[
    "main",
    "index",
    "master",
    "playlist",
    "media",
    "video",
    "videos",
    "drm",
    "hls",
    "dash",
    "stream",
    "streams",
    "default",
    "source",
    "chunklist",
    "prog_index",
    "manifest",
    "output",
];

fn is_generic_title(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    GENERIC_TITLE_SEGMENTS.contains(&lower.as_str())
}

fn looks_like_id(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if ["v_", "a_", "p_", "l_", "b_", "u_", "c_", "m_"]
        .iter()
        .any(|prefix| lower.starts_with(prefix))
    {
        return true;
    }
    if lower.starts_with("app") && lower["app".len()..].chars().any(|ch| ch.is_ascii_digit()) {
        return true;
    }
    if name.chars().count() >= 8 && name.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return true;
    }
    // 长串无分隔的字母数字（资源 ID）；带空格 / 汉字 / 连字符的标题保留。
    if name.chars().count() >= 12
        && name.chars().all(|ch| ch.is_ascii_alphanumeric())
        && name.chars().any(|ch| ch.is_ascii_digit())
        && name.chars().any(|ch| ch.is_ascii_alphabetic())
    {
        return true;
    }
    // UUID / 长十六进制串。
    let hexish = name
        .chars()
        .filter(|ch| ch.is_ascii_hexdigit() || *ch == '-')
        .count();
    name.chars().count() >= 16 && hexish * 10 >= name.chars().count() * 9
}

fn safe_title(title: &str, url: &Url) -> String {
    let raw = if title.trim().is_empty() {
        meaningful_title_from_url(url)
    } else {
        title.trim().to_string()
    };
    let raw = raw.strip_suffix(".m3u8").unwrap_or(&raw);
    let cleaned: String = raw
        .chars()
        .map(|ch| {
            if ch.is_control() || ['/', '\\', ':', '*', '?', '"', '<', '>', '|'].contains(&ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').to_string();
    let cleaned: String = cleaned.chars().take(80).collect();
    if cleaned.is_empty() {
        "小鹅通视频".into()
    } else {
        cleaned
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn total_is_estimated_from_the_average_segment() {
        use super::estimated_total;
        assert_eq!(estimated_total(2_000, 2, 10), 10_000);
        // 最后一片下完：总量就是实际下到的量，进度正好 100%。
        assert_eq!(estimated_total(9_876, 10, 10), 9_876);
        assert_eq!(estimated_total(0, 0, 10), 0);
    }

    use super::*;

    fn url(base: &str) -> Url {
        Url::parse(base).unwrap()
    }

    #[test]
    fn detects_xiaoe_hosts_and_whref_cdns() {
        assert!(is_xiaoe_url(
            "https://app8ydmwl262114.xet.citv.cn/p/course/video/v_1"
        ));
        assert!(is_xiaoe_url("https://app.xiaoeknow.com/a.m3u8"));
        assert!(is_xiaoe_url(
            "https://cdn.example.com/a.m3u8?whref=*.xiaoe-tech.com,*.xiaoeknow.com"
        ));
        assert!(!is_xiaoe_url("https://www.bilibili.com/video/BV1"));
        assert!(!is_xiaoe_url("https://xiaoe-tech.com.example.com/a.m3u8"));
    }

    #[test]
    fn tells_pages_apart_from_media_files() {
        assert!(is_page_url("https://app.xet.citv.cn/p/course/video/v_1"));
        assert!(!is_page_url("https://cdn.xiaoeknow.com/a.m3u8?sign=x"));
        assert!(!is_page_url("https://cdn.xiaoeknow.com/a.mp4"));
    }

    #[test]
    fn decides_when_to_take_over() {
        let headers = RequestHeaders {
            cookie: Some("a=b".into()),
            referer: None,
        };
        assert!(should_use("https://cdn.example.com/a.m3u8", None, None) == false);
        assert!(should_use(
            "https://cdn.example.com/a.m3u8",
            Some(&headers),
            None
        ));
        assert!(should_use(
            "https://cdn.example.com/a.m3u8",
            None,
            Some("u1")
        ));
        assert!(should_use("https://app.xiaoeknow.com/a.m3u8", None, None));
        assert!(!should_use(
            "https://app.xiaoeknow.com/course/v_1",
            None,
            None
        ));
        assert!(!should_use(
            "https://cdn.example.com/a.mp4",
            Some(&headers),
            None
        ));
    }

    #[test]
    fn strips_header_prefixes_users_paste() {
        let headers = RequestHeaders {
            cookie: Some("  Cookie: a=b; c=d  ".into()),
            referer: Some("Referer: https://x.test/".into()),
        };
        assert_eq!(headers.cookie_value(), Some("a=b; c=d"));
        assert_eq!(headers.referer_value(), Some("https://x.test/"));
        assert_eq!(RequestHeaders::default().cookie_value(), None);
    }

    #[test]
    fn parses_media_playlist_with_relative_urls_and_base_query() {
        let base =
            url("https://cdn.example.com/v/1.m3u8?sign=abc%2Fdef&t=1&whref=*.xiaoe-tech.com");
        let text = r#"#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:10
#EXT-X-MEDIA-SEQUENCE:7
#EXT-X-KEY:METHOD=AES-128,URI="../key?k=1",IV=0x000102030405060708090a0b0c0d0e0f
#EXTINF:10,
a.ts
#EXTINF:10,
b.ts?sign=own
#EXT-X-ENDLIST
"#;
        let playlist = parse_media_playlist(text, &base).unwrap();
        assert_eq!(playlist.segments.len(), 2);
        assert!(playlist.end_list);
        assert!(!playlist.has_map);
        assert!(!playlist.has_byterange);
        let first = playlist.segments[0].url.as_str();
        assert!(first.contains("a.ts?sign=abc%2Fdef"), "{first}");
        assert!(first.contains("&t=1"), "{first}");
        let second = playlist.segments[1].url.as_str();
        assert!(second.contains("b.ts?sign=own"), "{second}");
        assert!(second.contains("&t=1"), "{second}");
        assert!(!second.contains("sign=abc"), "{second}");
        let key = playlist.key.unwrap();
        assert!(key.uri.as_str().contains("/key?"));
        assert!(key.uri.as_str().contains("k=1"));
        assert_eq!(key.iv.unwrap()[15], 0x0f);
        assert_eq!(playlist.segments[0].sequence, 7);
    }

    #[test]
    fn picks_the_highest_bandwidth_variant() {
        let base = url("https://cdn.example.com/master.m3u8?sign=x");
        let text = r#"#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS="avc1.4d401f,mp4a.40.2"
low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,CODECS="avc1.4d401f,mp4a.40.2"
high.m3u8
"#;
        let variant = master_variant(text, &base).unwrap();
        assert!(variant
            .as_str()
            .starts_with("https://cdn.example.com/high.m3u8"));
        assert!(variant.as_str().contains("sign=x"));
    }

    #[test]
    fn rejects_live_fmp4_byterange_and_multiple_keys() {
        let base = url("https://cdn.example.com/a.m3u8");
        let live = "#EXTM3U\n#EXTINF:10,\na.ts\n";
        assert!(!parse_media_playlist(live, &base).unwrap().end_list);

        let fmp4 = "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:10,\na.m4s\n#EXT-X-ENDLIST\n";
        assert!(parse_media_playlist(fmp4, &base).unwrap().has_map);

        let byterange = "#EXTM3U\n#EXT-X-BYTERANGE:100@0\n#EXTINF:10,\na.ts\n#EXT-X-ENDLIST\n";
        assert!(
            parse_media_playlist(byterange, &base)
                .unwrap()
                .has_byterange
        );

        let two_keys = r#"#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI="k1"
#EXTINF:10,
a.ts
#EXT-X-KEY:METHOD=AES-128,URI="k2"
#EXTINF:10,
b.ts
#EXT-X-ENDLIST
"#;
        assert!(parse_media_playlist(two_keys, &base).is_err());

        let separate_audio = "#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\"\n";
        assert!(reject_separate_audio(separate_audio).is_err());
    }

    #[test]
    fn derives_referer_from_whref() {
        assert_eq!(
            auto_referer("https://cdn.example.com/a.m3u8?whref=*.xiaoe-tech.com,*.xiaoeknow.com")
                .as_deref(),
            Some("https://app.xiaoe-tech.com/")
        );
        assert_eq!(auto_referer("https://cdn.example.com/a.m3u8?sign=x"), None);
    }

    #[test]
    fn xors_key_with_user_id() {
        let key = [1u8; 16];
        let xor = xor_key(&key, "abc");
        assert_eq!(&xor[..3], &[1 ^ b'a', 1 ^ b'b', 1 ^ b'c']);
        assert_eq!(&xor[3..], &[1u8; 13]);
    }

    #[test]
    fn normalizes_ts_with_leading_garbage_and_tail() {
        let mut data = vec![0xAA; 3];
        for _ in 0..5 {
            let mut packet = vec![0x47u8; 188];
            packet[1] = 0x01;
            data.extend(packet);
        }
        data.extend([0u8; 17]);
        let normalized = normalize_ts(&data).unwrap();
        assert_eq!(normalized.len(), 5 * 188);
        assert_eq!(normalized[0], 0x47);
        assert_eq!(normalized[188], 0x47);
    }

    #[test]
    fn skips_generic_file_names_and_resource_ids() {
        let real = url(
            "https://v-vod-k.xiaoeknow.com/a8307e36f7a64aeeae086cc157bb356b/appqyjjqmo79566/\
             video/b_u_613b190d7bdf6_CLZFuYDV/m4txcx2f0551/drm/main.m3u8?sign=x",
        );
        assert_eq!(title_from_url(&real), "小鹅通视频");
        assert_eq!(
            title_from_url(&url("https://cdn.example.com/第1讲/main.m3u8")),
            "第1讲"
        );
        assert_eq!(
            title_from_url(&url("https://cdn.example.com/Chapter-01/index.m3u8")),
            "Chapter-01"
        );
        assert_eq!(
            title_from_url(&url("https://cdn.example.com/Introduction/master.m3u8")),
            "Introduction"
        );
    }

    #[test]
    fn safe_titles_replace_path_characters_and_fall_back() {
        let base = url("https://cdn.example.com/path/%E7%AC%AC1%E8%AE%B2.m3u8?sign=x");
        assert_eq!(
            safe_title("第 1 讲: 集合/逻辑", &base),
            "第 1 讲_ 集合_逻辑"
        );
        assert_eq!(title_from_url(&base), "第1讲");
        assert_eq!(
            safe_title("", &url("https://cdn.example.com/a/")),
            "小鹅通视频"
        );
    }

    #[test]
    fn redacted_url_drops_signature() {
        assert_eq!(
            redacted_url("https://cdn.example.com/a/b.m3u8?sign=secret&uid=u1"),
            "https://cdn.example.com/a/b.m3u8"
        );
    }
}
