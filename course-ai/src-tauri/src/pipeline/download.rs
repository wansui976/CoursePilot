//! B 站 / URL 视频下载（yt-dlp sidecar）。
//!
//! 运行时需要 `yt-dlp`。当前沙箱未安装，故 download 在缺二进制时返回明确错误；
//! arg 构造为纯函数，单测覆盖。仅供个人学习使用。

use crate::error::{AppError, AppResult};
use crate::sidecar::{resolve, FFMPEG, YTDLP};
use reqwest::Url;
use serde::Serialize;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const BILIBILI_REFERER: &str = "https://www.bilibili.com/";
const BROWSER_USER_AGENT: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 \
     (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

fn is_mobile_os(os: &str) -> bool {
    os == "android" || os == "ios"
}

/// 构造 yt-dlp 参数（只下音视频）：输出 mp4，可选 cookies、清晰度上限。
///
/// 字幕不在这里一起下，见 [`build_subtitle_args`]：字幕和视频放在同一次 yt-dlp 里时，
/// 字幕那一步一出错（YouTube 自动字幕常被限流，HTTP 429）整个下载就判失败，
/// 已经下好的视频也跟着作废。
pub fn build_ytdlp_args(
    url: &str,
    out_template: &str,
    cookies: Option<&str>,
    max_height: Option<u32>,
) -> Vec<String> {
    let mut args = vec![
        "-o".to_string(),
        out_template.to_string(),
        "--merge-output-format".to_string(),
        "mp4".to_string(),
        "--no-playlist".to_string(),
    ];
    // 末尾兜底纯音频：播客等没有视频流的来源，「音视频合并 / 带音轨的单文件」都选不到。
    // 指定了高度时，选不到该高度先退回最佳画质，最后才退到纯音频。
    args.push("-f".to_string());
    args.push(match max_height {
        Some(h) => format!("bv*[height<={h}]+ba/b[height<={h}]/bv*+ba/b/ba"),
        None => "bv*+ba/b/ba".to_string(),
    });
    // 同一分辨率里优先 H.264：B 站 1080p 常同时提供 AV1 / HEVC / AVC，yt-dlp 默认挑 AV1，
    // 而老款 iPhone / iPad 的 WKWebView 没有 AV1 解码器（M4 之前的 iPad、A17 Pro 之前的
    // iPhone），同步过去就是一块黑屏。分辨率排在编码前面：只在同分辨率里换编码，
    // 不会为了 H.264 把 4K（只有 VP9 / AV1）降成 1080p，也不会挑到更低清的 AVC。
    args.push("-S".to_string());
    args.push("res,+vcodec:avc".to_string());
    // 顺手把解析结果存下来：下字幕时直接读它，不再请求一遍页面（YouTube 解析一次要
    // 十几二十秒，也少一次被限流的机会）。
    args.push("--write-info-json".to_string());
    // 仅在站点提供真正的分片流时并发拉取；普通 HTTP 直链沿用续传。
    if is_bilibili_url(url) {
        args.extend([
            "--concurrent-fragments".into(),
            "3".into(),
            "--abort-on-unavailable-fragments".into(),
        ]);
    }
    push_site_args(&mut args, url, cookies);
    args
}

/// 构造只下字幕的 yt-dlp 参数（视频下完后单独跑一次，失败不影响视频）。
/// 给了 `info_json`（下视频时存下的解析结果）就从它读，不再按链接重新解析页面。
pub fn build_subtitle_args(
    url: &str,
    out_template: &str,
    cookies: Option<&str>,
    sub_lang: &str,
    info_json: Option<&Path>,
) -> Vec<String> {
    let mut args = vec![
        "-o".to_string(),
        out_template.to_string(),
        "--skip-download".to_string(),
        "--no-playlist".to_string(),
        // B站 AI 字幕（ai-zh）在 yt-dlp 里需 --write-auto-subs 才会拉取；
        // 普通 CC 字幕走 --write-subs。两者都带，覆盖不同视频；同一语言两种都有时
        // yt-dlp 优先取手打的。
        "--write-subs".to_string(),
        "--write-auto-subs".to_string(),
        "--sub-langs".to_string(),
        sub_lang.to_string(),
        "--convert-subs".to_string(),
        "srt".to_string(),
        // 转出 SRT 的同时留着原文件：YouTube 的 VTT 带逐词时间，按句重新分段时
        // 句子的起止就是准的（SRT 里已经没了，只能按字数估）。
        "-k".to_string(),
    ];
    match info_json {
        Some(info) => {
            push_site_headers(&mut args, url, cookies);
            args.push("--load-info-json".to_string());
            args.push(info.to_string_lossy().into_owned());
        }
        None => push_site_args(&mut args, url, cookies),
    }
    args
}

/// 站点相关的请求头与 cookies，最后放上链接本身。
fn push_site_args(args: &mut Vec<String>, url: &str, cookies: Option<&str>) {
    push_site_headers(args, url, cookies);
    args.push(url.to_string());
}

/// 站点相关的请求头与 cookies（不带链接）。
fn push_site_headers(args: &mut Vec<String>, url: &str, cookies: Option<&str>) {
    if is_bilibili_url(url) {
        args.push("--user-agent".to_string());
        args.push(BROWSER_USER_AGENT.to_string());
        args.push("--referer".to_string());
        args.push(BILIBILI_REFERER.to_string());
    }
    if let Some(c) = cookies {
        if !c.trim().is_empty() {
            args.push("--cookies".to_string());
            args.push(c.to_string());
        }
    }
    // 设置 → 网络里的代理（跟随系统时不加，yt-dlp 自己读系统代理）。
    args.extend(crate::net_proxy::ytdlp_args(url));
}

/// 字幕被限流（HTTP 429）时，重试前各等几秒。YouTube 的限流通常几十秒内就松开。
const SUBTITLE_BACKOFF_SECS: [u64; 2] = [10, 30];
/// 一次字幕请求最多等多久（字幕只有几十 KB，大部分时间花在解析页面上）。超时就不要了，
/// 不重试：一个卡住的字幕请求不该把队列占着好几分钟。
const SUBTITLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(90);

/// 字幕这一步的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubtitleOutcome {
    /// yt-dlp 正常结束（有没有这一语言的轨由落地的 .srt 说了算）。
    Finished,
    /// 一直被限流，重试后仍拿不到。
    RateLimited,
    /// 别的原因失败（登录、网络、格式转换、超时……）。
    Failed,
}

/// stderr 里是不是被限流了：YouTube 的 timedtext 接口回 429 Too Many Requests。
pub fn is_rate_limited(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("http error 429") || lower.contains("too many requests")
}

/// 单独下字幕：被限流就等一会儿重试，还不行就放弃。不管成败都不影响已经下好的视频，
/// 没有字幕时导入流程会照常用语音识别生成文稿。
async fn fetch_subtitles(
    ytdlp: &Path,
    url: &str,
    out_template: &str,
    cookies: Option<&str>,
    sub_lang: &str,
    info_json: Option<&Path>,
    on_event: &(dyn Fn(DownloadEvent) + Send + Sync),
) -> SubtitleOutcome {
    on_event(DownloadEvent::Subtitles);
    // 先读下视频时存下的解析结果；读它失败（不是被限流）再按链接试一次。
    if let Some(info) = info_json {
        let args = build_subtitle_args(url, out_template, cookies, sub_lang, Some(info));
        match fetch_subtitles_with(ytdlp, &args, on_event).await {
            SubtitleOutcome::Failed => {
                tracing::info!("从解析结果读字幕失败，改按链接重新解析");
            }
            outcome => return outcome,
        }
    }
    let args = build_subtitle_args(url, out_template, cookies, sub_lang, None);
    fetch_subtitles_with(ytdlp, &args, on_event).await
}

/// 跑一次只下字幕的 yt-dlp；被限流就等一会儿重试。
async fn fetch_subtitles_with(
    ytdlp: &Path,
    args: &[String],
    on_event: &(dyn Fn(DownloadEvent) + Send + Sync),
) -> SubtitleOutcome {
    let mut attempt = 0;
    loop {
        crate::pipeline::request_pacing::pace_args(args).await;
        let run = crate::sidecar::command(ytdlp)
            .args(ffmpeg_location_args())
            .args(args)
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true)
            .output();
        let stderr = match tokio::time::timeout(SUBTITLE_TIMEOUT, run).await {
            Ok(Ok(output)) if output.status.success() => return SubtitleOutcome::Finished,
            Ok(Ok(output)) => String::from_utf8_lossy(&output.stderr).into_owned(),
            Ok(Err(error)) => {
                tracing::warn!(%error, "字幕下载启动失败");
                return SubtitleOutcome::Failed;
            }
            Err(_) => {
                tracing::warn!("字幕下载超时，放弃");
                return SubtitleOutcome::Failed;
            }
        };
        if !is_rate_limited(&stderr) {
            tracing::warn!(stderr = %stderr_tail(&stderr), "字幕下载失败");
            return SubtitleOutcome::Failed;
        }
        let Some(&wait) = SUBTITLE_BACKOFF_SECS.get(attempt) else {
            tracing::warn!(stderr = %stderr_tail(&stderr), "字幕一直被限流，放弃");
            return SubtitleOutcome::RateLimited;
        };
        attempt += 1;
        on_event(DownloadEvent::SubtitlesWaiting { seconds: wait });
        tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
        on_event(DownloadEvent::Subtitles);
    }
}

/// 解析 ffmpeg sidecar 路径，供 yt-dlp 合并 DASH 流 / 转字幕用（尽力而为）。
/// B站只提供分离的 video-only + audio 流，必须靠 ffmpeg 合并；打包后 yt-dlp 是
/// sidecar，不会自动找到同样是 sidecar 的 ffmpeg，故须显式用 --ffmpeg-location 指给它。
fn ffmpeg_location_args() -> Vec<String> {
    match resolve(&FFMPEG, None) {
        Ok(path) => vec![
            "--ffmpeg-location".to_string(),
            path.to_string_lossy().to_string(),
        ],
        Err(_) => Vec::new(),
    }
}

pub(crate) fn is_bilibili_url(url: &str) -> bool {
    Url::parse(url)
        .ok()
        .and_then(|url| url.host_str().map(|host| host.to_ascii_lowercase()))
        .map(|host| host == "b23.tv" || host == "bilibili.com" || host.ends_with(".bilibili.com"))
        .unwrap_or(false)
}

// 确认清晰度时 yt-dlp 已经解析过完整的 DASH 地址和字幕。短时间内把原始
// -J 输出交给下载进程，让它按用户最后选的画质重新选流，省掉再访问一遍页面。
// 签名地址只在内存中短暂复用一次，不写入任务、日志或额外的缓存文件。
const PROBE_TTL: Duration = Duration::from_secs(5 * 60);
const MAX_PROBES: usize = 24;
const MAX_PROBE_BYTES: usize = 512 * 1024;

struct CachedProbe {
    key: [u8; 32],
    at: Instant,
    json: Vec<u8>,
}

static PROBES: Mutex<VecDeque<CachedProbe>> = Mutex::new(VecDeque::new());

async fn probe_key(url: &str, cookies: Option<&str>) -> Option<[u8; 32]> {
    use sha2::{Digest, Sha256};
    if !is_bilibili_url(url) {
        return None;
    }
    let mut hash = Sha256::new();
    hash.update(url.as_bytes());
    // 换账号时 cookies 文件路径可能不变。读取失败就走正常解析。
    if let Some(path) = cookies.filter(|path| !path.trim().is_empty()) {
        let meta = tokio::fs::metadata(path).await.ok()?;
        if !meta.is_file() || meta.len() > 1024 * 1024 {
            return None;
        }
        hash.update([0]);
        hash.update(tokio::fs::read(path).await.ok()?);
    }
    Some(hash.finalize().into())
}

fn cache_probe(key: [u8; 32], json: Vec<u8>, info: &serde_json::Value) {
    if json.len() > MAX_PROBE_BYTES
        || info["extractor_key"] != "BiliBili"
        || info["_type"] != "video"
        || info["is_live"] == true
        || !info["formats"]
            .as_array()
            .is_some_and(|formats| !formats.is_empty())
    {
        return;
    }
    let mut cache = PROBES.lock().unwrap_or_else(|e| e.into_inner());
    cache.retain(|entry| entry.at.elapsed() < PROBE_TTL && entry.key != key);
    if cache.len() >= MAX_PROBES {
        cache.pop_front();
    }
    cache.push_back(CachedProbe {
        key,
        at: Instant::now(),
        json,
    });
}

fn take_probe(key: [u8; 32]) -> Option<Vec<u8>> {
    let mut cache = PROBES.lock().unwrap_or_else(|e| e.into_inner());
    cache.retain(|entry| entry.at.elapsed() < PROBE_TTL);
    let index = cache.iter().position(|entry| entry.key == key)?;
    Some(cache.remove(index)?.json)
}

/// 下载结果：mp4 路径 + （若请求了字幕且落地）SRT 路径。
pub struct DownloadResult {
    pub video: PathBuf,
    pub subtitle: Option<PathBuf>,
    /// 请求了字幕却没拿到的原因（skipped / rateLimited / failed），写进 videos.subtitle_missing。
    pub subtitle_missing: Option<&'static str>,
}

/// 下载前确认课程目录可写：外置盘没接上时给出真正的原因，再建目录。
pub(crate) fn prepare_out_dir(out_dir: &Path) -> AppResult<()> {
    if let Some(volume) = unmounted_volume(out_dir).or_else(|| missing_drive(out_dir)) {
        return Err(AppError::Other(format!(
            "课程目录所在的外置硬盘「{volume}」未接入：{}。请接上硬盘后重试。",
            out_dir.display()
        )));
    }
    std::fs::create_dir_all(out_dir)?;
    Ok(())
}

/// 下载到 out_dir。max_height=None 取最高可用；sub_lang=Some 时一并下字幕。
///
/// `staging` 由调用方给出（每个任务一个固定目录），取消任务时按它清理半成品。
/// `begin_import` 在下完、往课程目录里挪文件之前调一次：返回 false 表示任务已被取消，
/// 此时清掉暂存目录直接返回，课程目录与库里都不留东西；返回 true 之后就不能再取消了。
#[allow(clippy::too_many_arguments)]
pub async fn download(
    url: &str,
    out_dir: &Path,
    staging: &Path,
    cookies: Option<&str>,
    max_height: Option<u32>,
    sub_lang: Option<&str>,
    on_event: &(dyn Fn(DownloadEvent) + Send + Sync),
    begin_import: &(dyn Fn() -> bool + Send + Sync),
) -> AppResult<DownloadResult> {
    if is_mobile_os(std::env::consts::OS) {
        return Err(AppError::Config(
            "移动端暂不支持网络视频下载，请先在桌面端导入".into(),
        ));
    }
    // 课程目录在没接上的外置硬盘上时，create_dir_all 会去 root 所有的 /Volumes 下建
    // 挂载点，报的是 Permission denied，前端就只能说「没有文件访问权限」，让人去查一个
    // 根本没问题的目录权限。先把真正的原因说出来。
    prepare_out_dir(out_dir)?;
    // 先下到本次导入专用的空目录，再挪进课程目录。
    //
    // 原来是直接下进课程目录，然后按「目录里最新的 .mp4 / .srt」认领成果。字幕那条会
    // **认错人**：yt-dlp 拿不到所请求的字幕轨时只是警告一句、照样成功退出（同一个合集里
    // 只有部分集数有 CC 是常事），于是「最新的 .srt」就是上一集留下的那份——第二集的
    // 文稿变成了第一集的内容，而且没有任何提示。下载下来的 .srt 一直躺在课程目录里，
    // 从来没人清，所以这块「上一集的残留」一直都在。
    //
    // 在一个空目录里认领，就不可能认到别人头上。顺带也不再往用户的课程目录里散落文件。
    std::fs::create_dir_all(staging)?;
    let template = staging.join("%(title).80s.%(ext)s");
    let ytdlp = resolve(&YTDLP, None)?;
    // B 站 CDN 时常在传输中途掐断某一档清晰度的视频流（yt-dlp 报 `512 bytes read,
    // 109722057 more expected`，重试 10 次也续不上），链接本身没问题，换一档清晰度通常
    // 就能下完。所以断流时自动降一档重下，而不是直接失败。
    let mut height = max_height;
    let mut fallbacks = 0;
    let mut cached = probe_key(url, cookies).await.and_then(take_probe);
    loop {
        let mut args = build_ytdlp_args(url, &template.to_string_lossy(), cookies, height);
        let info = cached.take();
        if info.is_some() {
            // build_ytdlp_args 的最后一项是链接。保留 Referer、代理和限速逻辑。
            args.pop();
            args.extend(["--load-info-json".into(), "-".into()]);
        }
        let from_probe = info.is_some();
        let stderr = match run_ytdlp(&ytdlp, &args, info, on_event).await {
            Ok(None) => break,
            Ok(Some(ref stderr)) if from_probe && !is_rate_limited(stderr) => {
                // 签名已过期或下载器不兼容：先按原画质重新解析一次。
                continue;
            }
            Ok(Some(stderr)) => stderr,
            Err(error) => {
                let _ = std::fs::remove_dir_all(staging);
                return Err(error);
            }
        };
        if is_stream_interrupted(&stderr) {
            if let Some(lower) = lower_height(height).filter(|_| fallbacks < MAX_QUALITY_FALLBACKS)
            {
                fallbacks += 1;
                height = Some(lower);
                on_event(DownloadEvent::Retrying { max_height: lower });
                continue;
            }
            let _ = std::fs::remove_dir_all(staging);
            return Err(AppError::Pipeline(format!(
                "{STREAM_INTERRUPTED_MESSAGE}\n{}",
                stderr_tail(&stderr)
            )));
        }
        let _ = std::fs::remove_dir_all(staging);
        return Err(AppError::Pipeline(format!("yt-dlp failed: {stderr}")));
    }
    // 视频已经下好，再单独拿字幕。拿不到就不要了：导入后照常用语音识别生成文稿。
    let mut subtitle_missing = None;
    if let Some(lang) = sub_lang.filter(|lang| !lang.trim().is_empty()) {
        let info_json = newest_info_json(staging);
        let outcome = fetch_subtitles(
            &ytdlp,
            url,
            &template.to_string_lossy(),
            cookies,
            lang,
            info_json.as_deref(),
            on_event,
        )
        .await;
        let landed = newest_subtitle(staging).ok().flatten().is_some();
        if !landed {
            subtitle_missing = Some(match outcome {
                SubtitleOutcome::RateLimited => "rateLimited",
                SubtitleOutcome::Failed => "failed",
                SubtitleOutcome::Finished => "skipped",
            });
            on_event(DownloadEvent::SubtitlesSkipped {
                rate_limited: outcome == SubtitleOutcome::RateLimited,
                failed: outcome == SubtitleOutcome::Failed,
            });
        }
    }
    if !begin_import() {
        let _ = std::fs::remove_dir_all(staging);
        return Err(AppError::Pipeline(DOWNLOAD_CANCELED_MESSAGE.into()));
    }
    let claimed = claim_downloaded(staging, out_dir, sub_lang);
    let _ = std::fs::remove_dir_all(staging);
    claimed.map(|result| DownloadResult {
        subtitle_missing,
        ..result
    })
}

/// 下完但入库前发现任务已被取消时的错误。
pub const DOWNLOAD_CANCELED_MESSAGE: &str = "下载已取消";

/// 断流时最多降几档清晰度重下。
const MAX_QUALITY_FALLBACKS: usize = 3;
/// 降档的阶梯；没指定清晰度（取最高）时从 1080P 开始降。
const HEIGHT_LADDER: [u32; 6] = [2160, 1440, 1080, 720, 480, 360];
/// 断流最终失败时的提示。前端按其中的「中途被服务器断开」认出这类错误，
/// 不再笼统地让用户去检查链接。
const STREAM_INTERRUPTED_MESSAGE: &str =
    "视频流在传输中途被服务器断开（已自动降低清晰度重试），链接本身没有问题。请稍后重试，或换低一档清晰度。";
/// yt-dlp 进度行的前缀；用自定义模板输出机器可读的进度，避免解析给人看的进度条。
const PROGRESS_PREFIX: &str = "courseai-progress";
/// 开始下载前 yt-dlp 报一次「这次要下的所有流加起来多大」的行前缀（见 `run_ytdlp`）。
const PLANNED_TOTAL_PREFIX: &str = "courseai-total";

/// 把 yt-dlp 分流报的进度折成一条总进度。
///
/// B 站 / YouTube 的 DASH 把视频流、音频流分开下，各自 0→100%。只靠「下完的流折进
/// base」是不够的：下视频流时还不知道后面有音频流，视频流一下满就报了 100%，音频流
/// 一开始又退回九十几。所以开下之前先让 yt-dlp 报出所有流的总大小（`planned`），
/// 总量取它与已知各流之和的较大者，进度从头到尾只进不退。拿不到预估时退回按流累加。
#[derive(Default)]
struct ProgressFolder {
    planned: Option<u64>,
    base_downloaded: u64,
    base_total: u64,
    stream_downloaded: u64,
    stream_total: Option<u64>,
}

impl ProgressFolder {
    fn plan(&mut self, total: u64) {
        if total > 0 {
            self.planned = Some(total);
        }
    }

    /// 开始下下一路流。
    fn next_stream(&mut self) {
        self.base_downloaded += self.stream_downloaded;
        self.base_total += self.stream_total.unwrap_or(self.stream_downloaded);
        self.stream_downloaded = 0;
        self.stream_total = None;
    }

    fn fold(&mut self, downloaded: u64, total: Option<u64>) -> (u64, Option<u64>) {
        self.stream_downloaded = downloaded;
        self.stream_total = total;
        let downloaded = self.base_downloaded + downloaded;
        let known = total.map(|total| self.base_total + total);
        let total = match (known, self.planned) {
            (Some(known), Some(planned)) => Some(known.max(planned)),
            (None, Some(planned)) => Some(planned.max(downloaded)),
            (known, None) => known,
        };
        (downloaded, total)
    }
}

/// 下载过程中的事件，经 `url-import:<request_id>` 推给前端。
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum DownloadEvent {
    /// 当前这一路流的进度。B 站是视频流、音频流分开下的，每路各走一遍 0→100%。
    Progress {
        downloaded: u64,
        total: Option<u64>,
        /// 字节/秒
        speed: Option<f64>,
        /// 剩余秒数
        eta: Option<u64>,
    },
    /// 下完了，正在用 ffmpeg 合并音视频。
    Merging,
    /// 视频流中途断开，正在降到这一档清晰度重下。
    #[serde(rename_all = "camelCase")]
    Retrying { max_height: u32 },
    /// 视频下完了，正在单独下字幕。
    Subtitles,
    /// 字幕被限流（HTTP 429），等这么多秒再试。
    SubtitlesWaiting { seconds: u64 },
    /// 没拿到字幕，改用语音识别生成文稿。`rate_limited`：一直被限流；`failed`：别的原因
    /// 没下成（登录失效、网络、超时……）；都不是就是这一集没有该语言的轨。
    #[serde(rename_all = "camelCase")]
    SubtitlesSkipped { rate_limited: bool, failed: bool },
}

/// 跑一次 yt-dlp，边跑边把进度推出去。返回 `Some(stderr)` 表示 yt-dlp 失败退出。
async fn run_ytdlp(
    ytdlp: &Path,
    args: &[String],
    info: Option<Vec<u8>>,
    on_event: &(dyn Fn(DownloadEvent) + Send + Sync),
) -> AppResult<Option<String>> {
    use std::process::Stdio;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};

    crate::pipeline::request_pacing::pace_args(args).await;
    let mut child = crate::sidecar::command(ytdlp)
        .args(ffmpeg_location_args())
        .args([
            "--newline",
            "--progress",
            "--progress-template",
            &format!(
                "download:{PROGRESS_PREFIX} %(progress.downloaded_bytes)s \
                 %(progress.total_bytes)s %(progress.total_bytes_estimate)s \
                 %(progress.speed)s %(progress.eta)s"
            ),
            // 开下之前报一次本次所有流（视频+音频）的总大小，见 ProgressFolder。
            // --print 默认会顺带打开 --simulate 与 --quiet：前者不下载，后者把
            // Destination / [Merger] 行也吞掉，这两样都要显式关回去。
            "--print",
            &format!("before_dl:{PLANNED_TOTAL_PREFIX} %(filesize,filesize_approx)s"),
            "--no-simulate",
            "--no-quiet",
        ])
        .args(args)
        .stdin(if info.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| AppError::Pipeline(format!("yt-dlp spawn: {e}")))?;
    if let Some(json) = info {
        use tokio::io::AsyncWriteExt;
        let mut stdin = child.stdin.take().expect("stdin is piped");
        // 读写并行，子进程提前退出时由退出码触发按链接重试。
        tokio::spawn(async move {
            let _ = stdin.write_all(&json).await;
        });
    }
    // stderr 另起任务读完，免得管道写满把 yt-dlp 卡住。
    let mut stderr = child.stderr.take().expect("stderr is piped");
    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let _ = stderr.read_to_end(&mut buf).await;
        buf
    });
    // 不用 lines()：Windows 上 yt-dlp 按系统代码页输出文件名，不一定是合法 UTF-8。
    let mut lines = BufReader::new(child.stdout.take().expect("stdout is piped")).split(b'\n');
    // yt-dlp 每读一块就报一次进度，一秒能有几十行；限一下频率再推给前端。
    let mut last_progress: Option<std::time::Instant> = None;
    // B 站/YouTube 的 DASH 会把视频流、音频流分开下，各自 0→100%；报出去的始终是
    // 一条总进度（见 ProgressFolder）。
    let mut folder = ProgressFolder::default();
    while let Some(line) = lines
        .next_segment()
        .await
        .map_err(|e| AppError::Pipeline(format!("yt-dlp output: {e}")))?
    {
        let text = String::from_utf8_lossy(&line);
        if let Some(planned) = text.trim().strip_prefix(PLANNED_TOTAL_PREFIX) {
            // 拿不到大小时 yt-dlp 输出 "NA"，就当没有预估。
            if let Ok(total) = planned.trim().parse::<u64>() {
                folder.plan(total);
            }
            continue;
        }
        // 每开始一路新的下载，yt-dlp 会先打一行 Destination。
        if text.trim_start().starts_with("[download] Destination:") {
            folder.next_stream();
            continue;
        }
        let Some(event) = parse_progress_line(&text) else {
            continue;
        };
        let event = match event {
            DownloadEvent::Progress {
                downloaded,
                total,
                speed,
                eta,
            } => {
                let (downloaded, total) = folder.fold(downloaded, total);
                DownloadEvent::Progress {
                    downloaded,
                    total,
                    speed,
                    eta,
                }
            }
            other => other,
        };
        if let DownloadEvent::Progress {
            downloaded, total, ..
        } = &event
        {
            let finished = total.is_some_and(|total| *downloaded >= total);
            if !finished
                && last_progress
                    .is_some_and(|at| at.elapsed() < std::time::Duration::from_millis(250))
            {
                continue;
            }
            last_progress = Some(std::time::Instant::now());
        }
        on_event(event);
    }
    let status = child
        .wait()
        .await
        .map_err(|e| AppError::Pipeline(format!("yt-dlp wait: {e}")))?;
    let stderr = stderr_task.await.unwrap_or_default();
    if status.success() {
        Ok(None)
    } else {
        Ok(Some(String::from_utf8_lossy(&stderr).into_owned()))
    }
}

/// 解析 yt-dlp 的一行输出；不是进度 / 合并的行返回 None。
fn parse_progress_line(line: &str) -> Option<DownloadEvent> {
    let line = line.trim();
    if line.starts_with("[Merger]") {
        return Some(DownloadEvent::Merging);
    }
    let mut fields = line.strip_prefix(PROGRESS_PREFIX)?.split_whitespace();
    // 拿不到的字段 yt-dlp 输出 "NA"。
    let mut next = || {
        fields
            .next()
            .and_then(|field| field.parse::<f64>().ok())
            .filter(|value| value.is_finite() && *value >= 0.0)
    };
    let downloaded = next()? as u64;
    let total = next();
    let estimate = next();
    let speed = next();
    let eta = next();
    Some(DownloadEvent::Progress {
        downloaded,
        total: total.or(estimate).map(|value| value as u64),
        speed,
        eta: eta.map(|value| value as u64),
    })
}

/// 是不是「流在传输中途断开」——服务器掐了连接，而不是链接 / 权限 / 格式的问题。
fn is_stream_interrupted(stderr: &str) -> bool {
    let s = stderr.to_ascii_lowercase();
    s.contains("more expected")
        || s.contains("incompleteread")
        || s.contains("contenttooshorterror")
        || s.contains("connection reset")
        || s.contains("connectionreseterror")
}

/// 比当前上限低一档的清晰度；已经是最低档时返回 None。
fn lower_height(current: Option<u32>) -> Option<u32> {
    match current {
        None => Some(1080),
        Some(current) => HEIGHT_LADDER.into_iter().find(|h| *h < current),
    }
}

/// yt-dlp 报错只留最后几行：前面是一长串重试日志，真正的原因在末尾。
fn stderr_tail(stderr: &str) -> String {
    let lines: Vec<&str> = stderr.lines().filter(|l| !l.trim().is_empty()).collect();
    lines[lines.len().saturating_sub(3)..].join("\n")
}

/// `/Volumes/<卷名>` 是否真的挂着一个卷。
///
/// 只判断目录存在不够：外置硬盘拔掉后，macOS 有时会在 `/Volumes` 下留一个 root 所有的
/// 空占位目录（`d--x--x--x`）。但也不能只比较 `f_mntonname` 和传入路径的字节：
///
/// - `/Volumes/Macintosh HD` 可能是指向 `/` 的符号链接；
/// - 卷名大小写、Unicode 规范化写法可能和实际目录不一致；
/// - 网络盘偶尔取不到挂载信息。
///
/// 所以这里比较 `path` 与 `f_mntonname` 的 (dev, inode)：同一个目录就算同一个挂载点，
/// 查不到（statfs/metadata 失败）返回 None，交给调用方按「未知」处理，避免误报。
#[cfg(target_os = "macos")]
fn is_mount_point(path: &Path) -> Option<bool> {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;

    let cpath = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut info: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(cpath.as_ptr(), &mut info) } != 0 {
        return None;
    }
    let mounted = unsafe { std::ffi::CStr::from_ptr(info.f_mntonname.as_ptr()) };
    let mount_root = Path::new(std::ffi::OsStr::from_bytes(mounted.to_bytes()));

    let here = std::fs::metadata(path).ok()?;
    let root = std::fs::metadata(mount_root).ok()?;
    Some(here.dev() == root.dev() && here.ino() == root.ino())
}

#[cfg(not(target_os = "macos"))]
fn is_mount_point(_path: &Path) -> Option<bool> {
    Some(true)
}

/// `dir` 位于 macOS `/Volumes/<卷名>` 下而该卷没有挂载时，返回卷名。
fn unmounted_volume(dir: &Path) -> Option<String> {
    let mut parts = dir.components();
    if parts.next() != Some(std::path::Component::RootDir) {
        return None;
    }
    if parts.next()?.as_os_str() != "Volumes" {
        return None;
    }
    let name = parts.next()?.as_os_str();
    let mount = Path::new("/Volumes").join(name);
    match is_mount_point(&mount) {
        Some(true) => None,
        Some(false) => Some(name.to_string_lossy().into_owned()),
        // 挂载信息查不到（网络盘、权限受限）：宁可不报，也不能把正常盘说成没接。
        None if mount.exists() => None,
        None => Some(name.to_string_lossy().into_owned()),
    }
}

/// Windows 上 `dir` 所在的盘符（外置硬盘拔掉后的 E: 之类）不存在时，返回盘符。
/// 其他平台的路径没有盘符，总是 None。
fn missing_drive(dir: &Path) -> Option<String> {
    use std::path::{Component, Prefix};
    let Some(Component::Prefix(prefix)) = dir.components().next() else {
        return None;
    };
    let (Prefix::Disk(letter) | Prefix::VerbatimDisk(letter)) = prefix.kind() else {
        return None;
    };
    let drive = format!("{}:", letter as char);
    (!Path::new(&format!("{drive}\\")).exists()).then_some(drive)
}

/// 下视频时存下的解析结果（`<标题>.info.json`）。
fn newest_info_json(staging: &Path) -> Option<PathBuf> {
    std::fs::read_dir(staging)
        .ok()?
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with(".info.json"))
        })
        .max_by_key(|path| {
            path.metadata()
                .and_then(|meta| meta.modified())
                .unwrap_or(std::time::UNIX_EPOCH)
        })
}

/// 下到的字幕：有原始 VTT 就用它（YouTube 的带逐词时间），否则用转好的 SRT（B 站等）。
fn newest_subtitle(staging: &Path) -> AppResult<Option<PathBuf>> {
    Ok(match newest_with_ext(staging, "vtt")? {
        Some(vtt) => Some(vtt),
        None => newest_with_ext(staging, "srt")?,
    })
}

/// 把这一次下到的东西从暂存目录挪进课程目录。
pub(crate) fn claim_downloaded(
    staging: &Path,
    out_dir: &Path,
    sub_lang: Option<&str>,
) -> AppResult<DownloadResult> {
    // 一般是合并好的 mp4；纯音频来源（播客）则是 m4a / mp3 / opus 等，原样收下。
    let video = match newest_with_ext(staging, "mp4")? {
        Some(path) => path,
        None => newest_media(staging)?
            .ok_or_else(|| AppError::Pipeline("yt-dlp 没有下载到音视频文件".into()))?,
    };
    // 请求了字幕却没下到（这一集没有该语言的轨）就是没有，不去别处找。
    let subtitle = if sub_lang.map(|l| !l.trim().is_empty()).unwrap_or(false) {
        newest_subtitle(staging)?
    } else {
        None
    };
    Ok(DownloadResult {
        video: move_into(out_dir, &video)?,
        subtitle: subtitle.map(|path| move_into(out_dir, &path)).transpose()?,
        subtitle_missing: None,
    })
}

/// 把文件挪到目标目录，重名时在文件名后加序号。
///
/// 不能直接覆盖：课程目录里同名的那个文件很可能是**上一次导入的视频**，库里还有一行
/// 指着它。覆盖掉之后那一行就指向了另一个视频的内容，而列表上看不出任何区别。
fn move_into(dir: &Path, file: &Path) -> AppResult<PathBuf> {
    let name = file
        .file_name()
        .ok_or_else(|| AppError::Pipeline(format!("下载结果没有文件名: {}", file.display())))?;
    let target = vacant_path(dir, Path::new(name));
    std::fs::rename(file, &target)?;
    Ok(target)
}

/// 目标目录里一个尚未被占用的文件名：`名字.mp4`、`名字 (2).mp4`、`名字 (3).mp4`……
fn vacant_path(dir: &Path, name: &Path) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let stem = name.file_stem().unwrap_or_default().to_string_lossy();
    let ext = name.extension().map(|e| e.to_string_lossy());
    for n in 2..1000 {
        let candidate = match &ext {
            Some(ext) => dir.join(format!("{stem} ({n}).{ext}")),
            None => dir.join(format!("{stem} ({n})")),
        };
        if !candidate.exists() {
            return candidate;
        }
    }
    first
}

/// 返回暂存目录里最新的音视频文件（任意可导入的扩展名）。
fn newest_media(out_dir: &Path) -> AppResult<Option<PathBuf>> {
    let mut newest: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in std::fs::read_dir(out_dir)? {
        let path = entry?.path();
        let is_media = path
            .extension()
            .and_then(|e| e.to_str())
            .map(crate::pipeline::media_kind::is_media_ext)
            .unwrap_or(false);
        if !is_media {
            continue;
        }
        let mtime = path
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        if newest.as_ref().map(|(t, _)| mtime > *t).unwrap_or(true) {
            newest = Some((mtime, path));
        }
    }
    Ok(newest.map(|(_, p)| p))
}

/// 返回 out_dir 里扩展名为 ext 的最新文件。
fn newest_with_ext(out_dir: &Path, ext: &str) -> AppResult<Option<PathBuf>> {
    let mut newest: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in std::fs::read_dir(out_dir)? {
        let path = entry?.path();
        if path.extension().map(|e| e == ext).unwrap_or(false) {
            let mtime = path
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            if newest.as_ref().map(|(t, _)| mtime > *t).unwrap_or(true) {
                newest = Some((mtime, path));
            }
        }
    }
    Ok(newest.map(|(_, p)| p))
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SubtitleTrack {
    pub lang: String,
    pub name: String,
    pub auto: bool, // ai-zh 等 AI 自动字幕为 true
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ProbeResult {
    pub title: String,
    pub tracks: Vec<SubtitleTrack>,
    pub qualities: Vec<u32>, // 可选清晰度高度，降序去重
}

/// 常见语言码 → 友好显示名；未知码原样返回。
fn friendly_lang_name(lang: &str) -> String {
    match lang {
        "ai-zh" => "AI 中文",
        "zh-Hans" | "zh-CN" | "zh" => "中文（简体）",
        "zh-Hant" | "zh-TW" | "zh-HK" => "中文（繁体）",
        "en" | "en-US" | "en-GB" => "English",
        other => other,
    }
    .to_string()
}

/// 从 subtitles / automatic_captions map 收集字幕轨。
/// 跳过 danmaku（弹幕，非字幕）与已收过的 lang；automatic_captions 一律标记 auto。
fn collect_tracks(map: Option<&serde_json::Value>, from_auto: bool, out: &mut Vec<SubtitleTrack>) {
    let Some(obj) = map.and_then(|m| m.as_object()) else {
        return;
    };
    for (lang, entries) in obj {
        if lang == "danmaku" || out.iter().any(|t| t.lang == *lang) {
            continue;
        }
        // YouTube 的自动字幕会附带一百多条「机器翻译」轨（地址里带 tlang=）：列表被淹没，
        // 而且翻译轨是 YouTube 限流最狠的（HTTP 429），选了就常常拿不到。只留原语言的
        // 那条（yt-dlp 记作 xx-orig）；要中文对照用应用自己的翻译。
        if from_auto && is_translated_caption(entries) {
            continue;
        }
        let auto = from_auto || lang.starts_with("ai-");
        let name = entries
            .as_array()
            .and_then(|a| a.first())
            .and_then(|e| e.get("name"))
            .and_then(|n| n.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| friendly_lang_name(lang));
        out.push(SubtitleTrack {
            lang: lang.clone(),
            name,
            auto,
        });
    }
}

/// YouTube 自动字幕里的机器翻译轨：各个格式的地址都带 `tlang=` 参数。
fn is_translated_caption(entries: &serde_json::Value) -> bool {
    entries
        .as_array()
        .map(|formats| {
            !formats.is_empty()
                && formats.iter().all(|format| {
                    format
                        .get("url")
                        .and_then(|url| url.as_str())
                        .is_some_and(|url| url.contains("tlang="))
                })
        })
        .unwrap_or(false)
}

/// 解析 `yt-dlp -J` 输出：标题、字幕轨（subtitles + automatic_captions）、清晰度（formats.height）。
pub fn parse_probe_json(json: &str) -> AppResult<ProbeResult> {
    let v: serde_json::Value = serde_json::from_str(json).map_err(AppError::Json)?;
    Ok(probe_result(&v))
}

fn probe_result(v: &serde_json::Value) -> ProbeResult {
    let title = v
        .get("title")
        .and_then(|t| t.as_str())
        .unwrap_or("video")
        .to_string();

    let mut tracks = Vec::new();
    // B站 AI 字幕可能落在 subtitles 或 automatic_captions，两者都收。
    collect_tracks(v.get("subtitles"), false, &mut tracks);
    collect_tracks(v.get("automatic_captions"), true, &mut tracks);
    tracks.sort_by(|a, b| a.lang.cmp(&b.lang));

    let mut qualities: Vec<u32> = Vec::new();
    if let Some(formats) = v.get("formats").and_then(|f| f.as_array()) {
        for f in formats {
            if let Some(h) = f.get("height").and_then(|h| h.as_u64()) {
                if h > 0 {
                    qualities.push(h as u32);
                }
            }
        }
    }
    qualities.sort_unstable();
    qualities.dedup();
    qualities.reverse();

    ProbeResult {
        title,
        tracks,
        qualities,
    }
}

/// 播放列表/合集里的一集：可导入的 URL + 标题 + 可选时长。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PlaylistEpisode {
    pub url: String,
    pub title: String,
    pub duration_ms: Option<i64>,
}

/// 播放列表/合集探测结果：标题（预填课程名用）+ 各集清单。
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PlaylistInfo {
    pub title: String,
    pub episodes: Vec<PlaylistEpisode>,
}

fn entry_to_episode(entry: &serde_json::Value, index: usize) -> Option<PlaylistEpisode> {
    // 可导入的 URL：完整解析时用 webpage_url（页面地址），扁平模式下用 url。
    let url = entry
        .get("webpage_url")
        .or_else(|| entry.get("url"))
        .and_then(|u| u.as_str())?
        .to_string();
    if url.is_empty() {
        return None;
    }
    // 标题优先用真实 title，其次 id，最后按序号兜底（绝不显示成一堆「video」）。
    let title = entry
        .get("title")
        .and_then(|t| t.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .or_else(|| entry.get("id").and_then(|t| t.as_str()).map(str::to_string))
        .unwrap_or_else(|| format!("第 {} 个", index + 1));
    let duration_ms = entry
        .get("duration")
        .and_then(|d| d.as_f64())
        .filter(|d| *d > 0.0)
        .map(|d| (d * 1000.0) as i64);
    Some(PlaylistEpisode {
        url,
        title,
        duration_ms,
    })
}

/// 解析 `yt-dlp -J` 输出（完整解析，含各集真实标题/时长）：合集标题 + 各集清单。
/// 若不是播放列表（无 entries），当作单集（用顶层 webpage_url）。
pub fn parse_playlist_json(json: &str) -> AppResult<PlaylistInfo> {
    let v: serde_json::Value = serde_json::from_str(json).map_err(AppError::Json)?;
    let title = v
        .get("title")
        .and_then(|t| t.as_str())
        .unwrap_or("playlist")
        .to_string();
    let episodes: Vec<PlaylistEpisode> = match v.get("entries").and_then(|e| e.as_array()) {
        Some(entries) => entries
            .iter()
            .enumerate()
            .filter_map(|(i, e)| entry_to_episode(e, i))
            .collect(),
        // 非播放列表：把它当单集（顶层就是这条视频）。
        None => entry_to_episode(&v, 0).into_iter().collect(),
    };
    Ok(PlaylistInfo { title, episodes })
}

/// 用 yt-dlp 枚举播放列表/合集（不下载正片）得到各集清单。
/// 用**完整解析**（非 --flat-playlist）以拿到每集真实标题与时长——B站合集扁平模式常缺标题。
/// 代价是较大合集枚举更慢。手机上没有 yt-dlp，直接问 B 站的接口（只认 B 站的合集）。
pub async fn probe_playlist(url: &str, cookies: Option<&str>) -> AppResult<PlaylistInfo> {
    if is_mobile_os(std::env::consts::OS) {
        return crate::pipeline::bilibili_collection::list(url, cookies).await;
    }
    let ytdlp = resolve(&YTDLP, None)?;
    let mut cmd = crate::sidecar::command(&ytdlp);
    cmd.args(["-J", "--skip-download", "--no-warnings"]);
    if is_bilibili_url(url) {
        cmd.args([
            "--user-agent",
            BROWSER_USER_AGENT,
            "--referer",
            BILIBILI_REFERER,
        ]);
    }
    if let Some(c) = cookies {
        if !c.trim().is_empty() {
            cmd.args(["--cookies", c]);
        }
    }
    cmd.args(crate::net_proxy::ytdlp_args(url));
    cmd.arg(url);
    crate::pipeline::request_pacing::pace_url(url).await;
    let output = cmd
        .output()
        .await
        .map_err(|e| AppError::Pipeline(format!("yt-dlp spawn: {e}")))?;
    if !output.status.success() {
        return Err(AppError::Pipeline(format!(
            "yt-dlp playlist probe failed: {}",
            String::from_utf8_lossy(&output.stderr)
        )));
    }
    parse_playlist_json(&String::from_utf8_lossy(&output.stdout))
}

/// 优选默认字幕轨：手打中文 CC > AI 中文 > 第一条。
pub fn pick_default_track(tracks: &[SubtitleTrack]) -> Option<&SubtitleTrack> {
    let manual_zh = tracks.iter().find(|t| !t.auto && t.lang.starts_with("zh"));
    if manual_zh.is_some() {
        return manual_zh;
    }
    let ai_zh = tracks
        .iter()
        .find(|t| t.lang == "ai-zh" || (t.auto && t.lang.contains("zh")));
    ai_zh.or_else(|| tracks.first())
}

/// 用 yt-dlp 探测视频元信息（字幕轨 + 清晰度）。
pub async fn probe(url: &str, cookies: Option<&str>) -> AppResult<ProbeResult> {
    let ytdlp = resolve(&YTDLP, None)?;
    let mut cmd = crate::sidecar::command(&ytdlp);
    // 关键：B站 extractor 只在请求写字幕时才去拉字幕列表；不带这些 flag 时
    // subtitles/automatic_captions 会是空的（这正是「有字幕却检测不到」的根因）。
    // -J 隐含 --simulate，不会真的把字幕写到磁盘。
    cmd.args([
        "-J",
        "--skip-download",
        "--no-playlist",
        "--write-subs",
        "--write-auto-subs",
        "--sub-langs",
        "all",
    ]);
    if is_bilibili_url(url) {
        cmd.args([
            "--user-agent",
            BROWSER_USER_AGENT,
            "--referer",
            BILIBILI_REFERER,
        ]);
    }
    if let Some(c) = cookies {
        if !c.trim().is_empty() {
            cmd.args(["--cookies", c]);
        }
    }
    cmd.args(crate::net_proxy::ytdlp_args(url));
    cmd.arg(url);
    crate::pipeline::request_pacing::pace_url(url).await;
    let key = probe_key(url, cookies).await;
    let output = cmd
        .output()
        .await
        .map_err(|e| AppError::Pipeline(format!("yt-dlp spawn: {e}")))?;
    if !output.status.success() {
        return Err(AppError::Pipeline(format!(
            "yt-dlp probe failed: {}",
            String::from_utf8_lossy(&output.stderr)
        )));
    }
    let info: serde_json::Value = serde_json::from_str(&String::from_utf8_lossy(&output.stdout))?;
    let result = probe_result(&info);
    if let Some(key) = key {
        cache_probe(key, output.stdout, &info);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn dash_progress_never_hits_100_before_the_audio_stream() {
        // 实测：B 站 360P 视频流约 15.3 MB、音频流约 12.3 MB，开下前 yt-dlp 报总计 27.66 MB。
        let mut folder = ProgressFolder::default();
        folder.plan(27_662_033);
        folder.next_stream();
        let (downloaded, total) = folder.fold(15_317_730, Some(15_317_730));
        assert_eq!(downloaded, 15_317_730);
        assert_eq!(total, Some(27_662_033));
        // 换到音频流：进度接着往上走，不回退。
        folder.next_stream();
        let (downloaded, total) = folder.fold(1_024, Some(12_343_454));
        assert_eq!(downloaded, 15_318_754);
        assert_eq!(total, Some(27_662_033));
        let (downloaded, total) = folder.fold(12_343_454, Some(12_343_454));
        // 预估比实际少一点时，以实际为准，进度停在 100% 而不是超过。
        assert_eq!(downloaded, 27_661_184);
        assert_eq!(total, Some(27_662_033));
    }

    #[test]
    fn dash_progress_falls_back_to_per_stream_sums_without_a_plan() {
        let mut folder = ProgressFolder::default();
        folder.next_stream();
        assert_eq!(folder.fold(100, Some(100)), (100, Some(100)));
        folder.next_stream();
        assert_eq!(folder.fold(10, Some(40)), (110, Some(140)));
        // 某一路报不出大小：总量也报不出，前端按已下字节显示。
        folder.next_stream();
        assert_eq!(folder.fold(5, None), (115, None));
    }

    #[test]
    fn paths_without_a_drive_letter_never_count_as_a_missing_drive() {
        assert_eq!(missing_drive(Path::new("/Users/me/网课")), None);
        assert_eq!(missing_drive(Path::new("relative/dir")), None);
    }

    #[cfg(windows)]
    #[test]
    fn a_course_on_a_missing_drive_letter_is_reported_as_such() {
        let letter = ('D'..='Z')
            .rev()
            .find(|l| !Path::new(&format!("{l}:\\")).exists())
            .expect("an unused drive letter");
        assert_eq!(
            missing_drive(Path::new(&format!("{letter}:\\网课\\第一章"))),
            Some(format!("{letter}:"))
        );
        assert_eq!(missing_drive(Path::new("C:\\Windows")), None);
    }

    #[test]
    fn parses_ytdlp_progress_lines() {
        assert_eq!(
            parse_progress_line("courseai-progress 1048576 4194304 NA 524288.5 6\r"),
            Some(DownloadEvent::Progress {
                downloaded: 1_048_576,
                total: Some(4_194_304),
                speed: Some(524_288.5),
                eta: Some(6),
            })
        );
        // 没有准确大小时退回估计值；速度、剩余时间拿不到是 NA。
        assert_eq!(
            parse_progress_line("courseai-progress 1024 NA 2048.0 NA NA"),
            Some(DownloadEvent::Progress {
                downloaded: 1024,
                total: Some(2048),
                speed: None,
                eta: None,
            })
        );
        assert_eq!(
            parse_progress_line("[Merger] Merging formats into \"a.mp4\""),
            Some(DownloadEvent::Merging)
        );
        assert_eq!(parse_progress_line("[download] Destination: a.m4s"), None);
        assert_eq!(
            parse_progress_line("courseai-progress NA NA NA NA NA"),
            None
        );
    }

    #[test]
    fn a_stream_cut_off_midway_is_recognised() {
        assert!(is_stream_interrupted(
            "ERROR: [download] Got error: 512 bytes read, 109722057 more expected. Giving up after 10 retries"
        ));
        assert!(!is_stream_interrupted(
            "ERROR: [BiliBili] BV1xx: HTTP Error 412: Precondition Failed"
        ));
        assert!(!is_stream_interrupted(
            "ERROR: Unsupported URL: https://example.com"
        ));
    }

    #[test]
    fn quality_fallback_steps_down_one_rung_at_a_time() {
        assert_eq!(lower_height(None), Some(1080));
        assert_eq!(lower_height(Some(1080)), Some(720));
        assert_eq!(lower_height(Some(1000)), Some(720));
        assert_eq!(lower_height(Some(4320)), Some(2160));
        assert_eq!(lower_height(Some(360)), None);
    }

    #[test]
    fn download_event_is_serialized_for_the_frontend() {
        assert_eq!(
            serde_json::to_value(DownloadEvent::Retrying { max_height: 720 }).unwrap(),
            serde_json::json!({ "type": "retrying", "maxHeight": 720 })
        );
        assert_eq!(
            serde_json::to_value(DownloadEvent::Merging).unwrap(),
            serde_json::json!({ "type": "merging" })
        );
    }

    #[test]
    fn a_course_on_an_unplugged_drive_is_reported_as_such() {
        // `/Volumes/<卷名>` 是 macOS 的外置盘挂载方式；别的平台上这条检查不报（Windows 看盘符，
        // 见 missing_drive）。这条断言只在 macOS 上成立——Windows CI 上跑出来过。
        #[cfg(target_os = "macos")]
        assert_eq!(
            unmounted_volume(Path::new("/Volumes/courseai-no-such-drive/网课")),
            Some("courseai-no-such-drive".into())
        );
        #[cfg(not(target_os = "macos"))]
        assert_eq!(
            unmounted_volume(Path::new("/Volumes/courseai-no-such-drive/网课")),
            None
        );
        assert_eq!(unmounted_volume(Path::new("/Users/someone/网课")), None);
        assert_eq!(unmounted_volume(Path::new("/Volumes")), None);
        assert_eq!(unmounted_volume(Path::new("Volumes/x/y")), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_mount_stub_is_not_mistaken_for_a_mounted_volume() {
        // 根目录是真正的挂载点；普通目录不是。外置盘拔掉后留下的
        // /Volumes/<卷名> 空占位目录与普通目录一样，不会被当成已挂载。
        assert_eq!(is_mount_point(Path::new("/")), Some(true));
        let dir = tempdir().unwrap();
        assert_eq!(is_mount_point(dir.path()), Some(false));
        // 指向系统盘的符号链接（/Volumes/Macintosh HD 就长这样）必须算已挂载。
        let link = dir.path().join("system");
        std::os::unix::fs::symlink("/", &link).unwrap();
        assert_eq!(is_mount_point(&link), Some(true));
        // 查不到就不下结论，避免把网络盘/权限受限误报成未接入。
        assert_eq!(is_mount_point(&dir.path().join("missing")), None);
    }

    #[test]
    fn a_missing_subtitle_never_picks_up_the_previous_episode_s() {
        // 真实场景：同一个合集里只有部分集数带 CC。yt-dlp 拿不到所请求的字幕轨时
        // 只是警告一句、照样成功退出。原来按「课程目录里最新的 .srt」认领成果，
        // 认到的就是上一集留下的那份——第二集的文稿变成第一集的内容，毫无提示。
        let dir = tempdir().unwrap();
        let course = dir.path();
        std::fs::write(course.join("第一讲.srt"), "上一集的字幕").unwrap();
        // 这一次只下到了视频，没有字幕。
        let staging = course.join("staging");
        std::fs::create_dir_all(&staging).unwrap();
        std::fs::write(staging.join("第二讲.mp4"), b"mp4").unwrap();

        let result = claim_downloaded(&staging, course, Some("zh-Hans")).unwrap();

        assert_eq!(result.subtitle, None, "没下到就是没有，不去别处找");
        assert_eq!(result.video, course.join("第二讲.mp4"));
    }

    #[test]
    fn a_downloaded_subtitle_comes_along() {
        let dir = tempdir().unwrap();
        let course = dir.path();
        let staging = course.join("staging");
        std::fs::create_dir_all(&staging).unwrap();
        std::fs::write(staging.join("第三讲.mp4"), b"mp4").unwrap();
        std::fs::write(staging.join("第三讲.srt"), "字幕").unwrap();

        let result = claim_downloaded(&staging, course, Some("zh-Hans")).unwrap();

        assert_eq!(result.subtitle, Some(course.join("第三讲.srt")));
        assert!(course.join("第三讲.mp4").is_file());
    }

    #[test]
    fn the_original_vtt_wins_over_the_converted_srt() {
        // YouTube 的 VTT 带逐词时间，转出来的 SRT 没有：两份都在时用 VTT。
        let dir = tempdir().unwrap();
        let course = dir.path();
        let staging = course.join("staging");
        std::fs::create_dir_all(&staging).unwrap();
        std::fs::write(staging.join("第三讲.mp4"), b"mp4").unwrap();
        std::fs::write(staging.join("第三讲.en.srt"), "字幕").unwrap();
        std::fs::write(staging.join("第三讲.en.vtt"), "WEBVTT").unwrap();

        let result = claim_downloaded(&staging, course, Some("en")).unwrap();

        assert_eq!(result.subtitle, Some(course.join("第三讲.en.vtt")));
    }

    #[test]
    fn importing_the_same_title_twice_does_not_overwrite_the_first_one() {
        // 课程目录里同名的那个文件很可能是上一次导入的视频，库里还有一行指着它。
        // 覆盖掉之后那一行就指向了另一个视频的内容，而列表上看不出任何区别。
        let dir = tempdir().unwrap();
        let course = dir.path();
        std::fs::write(course.join("同名.mp4"), "第一次导入的").unwrap();
        let staging = course.join("staging");
        std::fs::create_dir_all(&staging).unwrap();
        std::fs::write(staging.join("同名.mp4"), "第二次导入的").unwrap();

        let result = claim_downloaded(&staging, course, None).unwrap();

        assert_eq!(result.video, course.join("同名 (2).mp4"));
        assert_eq!(
            std::fs::read_to_string(course.join("同名.mp4")).unwrap(),
            "第一次导入的"
        );
    }

    #[test]
    fn an_audio_only_download_is_claimed_as_is() {
        let dir = tempdir().unwrap();
        let course = dir.path();
        let staging = course.join("staging");
        std::fs::create_dir_all(&staging).unwrap();
        std::fs::write(staging.join("第 12 期播客.m4a"), b"m4a").unwrap();
        std::fs::write(staging.join("第 12 期播客.info.json"), b"{}").unwrap();

        let result = claim_downloaded(&staging, course, None).unwrap();

        assert_eq!(result.video, course.join("第 12 期播客.m4a"));
        assert_eq!(result.subtitle, None);
    }

    #[test]
    fn a_download_with_no_media_file_is_an_error() {
        let dir = tempdir().unwrap();
        let staging = dir.path().join("staging");
        std::fs::create_dir_all(&staging).unwrap();
        std::fs::write(staging.join("x.part"), b"partial").unwrap();
        assert!(claim_downloaded(&staging, dir.path(), None).is_err());
    }

    #[test]
    fn quality_cap_falls_back_to_audio_only_sources() {
        let args = build_ytdlp_args(
            "https://www.youtube.com/watch?v=x",
            "/out/%(title)s.%(ext)s",
            None,
            Some(720),
        );
        let format = &args[args.iter().position(|a| a == "-f").unwrap() + 1];
        assert_eq!(format, "bv*[height<=720]+ba/b[height<=720]/bv*+ba/b/ba");
        // 非 B 站链接不带 B 站的 referer。
        assert!(!args.contains(&"--referer".to_string()));
    }

    #[test]
    fn ytdlp_args_basic() {
        let args = build_ytdlp_args("https://b23.tv/x", "/out/%(title)s.%(ext)s", None, None);
        assert!(args.contains(&"--merge-output-format".to_string()));
        assert!(args.contains(&"mp4".to_string()));
        let f = args.iter().position(|a| a == "-f").unwrap();
        assert_eq!(args[f + 1], "bv*+ba/b/ba");
        assert_eq!(args.last().unwrap(), "https://b23.tv/x");
        assert!(!args.contains(&"--cookies".to_string()));
    }

    #[test]
    fn downloads_prefer_h264_only_within_the_same_resolution() {
        // B 站同一条片同时有 AV1 / HEVC / AVC；老款 iPad 的 WKWebView 没有 AV1 解码器，
        // 下到 AV1 同步过去就是黑屏。但不能为此降画质：排序先比分辨率，再比编码。
        let args = build_ytdlp_args("https://www.bilibili.com/video/BV1", "t", None, None);
        let sort = &args[args.iter().position(|a| a == "-S").unwrap() + 1];
        assert_eq!(sort, "res,+vcodec:avc");
        let format = &args[args.iter().position(|a| a == "-f").unwrap() + 1];
        assert_eq!(format, "bv*+ba/b/ba", "末尾仍要能退到纯音频");
    }

    #[test]
    fn source_domain_detection_distinguishes_bilibili_from_generic_urls() {
        assert!(is_bilibili_url("https://www.bilibili.com/video/BV1"));
        assert!(is_bilibili_url("https://b23.tv/x"));
        assert!(!is_bilibili_url("https://www.youtube.com/watch?v=x"));
        assert!(!is_bilibili_url("https://bilibili.com.example/video"));
    }

    #[test]
    fn ytdlp_args_with_cookies() {
        let args = build_ytdlp_args("u", "t", Some("/path/cookies.txt"), None);
        let pos = args.iter().position(|a| a == "--cookies").unwrap();
        assert_eq!(args[pos + 1], "/path/cookies.txt");
    }

    #[test]
    fn parse_playlist_json_reads_entries() {
        let json = r#"{
            "_type":"playlist","title":"我的合集",
            "entries":[
                {"id":"BV1","title":"第一讲","url":"https://www.bilibili.com/video/BV1","duration":600},
                {"id":"BV2","title":"第二讲","url":"https://www.bilibili.com/video/BV2"},
                {"id":"BV3","title":"无链接"}
            ]
        }"#;
        let info = parse_playlist_json(json).unwrap();
        assert_eq!(info.title, "我的合集");
        // 无 url 的一集被跳过。
        assert_eq!(info.episodes.len(), 2);
        assert_eq!(info.episodes[0].title, "第一讲");
        assert_eq!(info.episodes[0].url, "https://www.bilibili.com/video/BV1");
        assert_eq!(info.episodes[0].duration_ms, Some(600_000));
        assert_eq!(info.episodes[1].duration_ms, None);
    }

    #[test]
    fn parse_playlist_json_full_mode_uses_webpage_url_and_index_fallback() {
        // 完整解析：各集用 webpage_url；缺 title/id 的按序号兜底，不再显示成「video」。
        let json = r#"{
            "title":"合集X",
            "entries":[
                {"webpage_url":"https://www.bilibili.com/video/BVa","title":"讲一","duration":60},
                {"webpage_url":"https://www.bilibili.com/video/BVb"}
            ]
        }"#;
        let info = parse_playlist_json(json).unwrap();
        assert_eq!(info.episodes.len(), 2);
        assert_eq!(info.episodes[0].url, "https://www.bilibili.com/video/BVa");
        assert_eq!(info.episodes[0].title, "讲一");
        assert_eq!(info.episodes[1].url, "https://www.bilibili.com/video/BVb");
        assert_eq!(info.episodes[1].title, "第 2 个");
    }

    #[test]
    fn parse_playlist_json_single_video_becomes_one_episode() {
        let json = r#"{"title":"单个视频","webpage_url":"https://www.bilibili.com/video/BVX","duration":120}"#;
        let info = parse_playlist_json(json).unwrap();
        assert_eq!(info.title, "单个视频");
        assert_eq!(info.episodes.len(), 1);
        assert_eq!(info.episodes[0].url, "https://www.bilibili.com/video/BVX");
        assert_eq!(info.episodes[0].duration_ms, Some(120_000));
    }

    #[test]
    fn ytdlp_args_ignore_blank_cookies() {
        let args = build_ytdlp_args("u", "t", Some("   "), None);
        assert!(!args.contains(&"--cookies".to_string()));
    }

    #[tokio::test]
    async fn bili_probe_reuse_is_single_use_and_scoped_to_url_and_cookie_contents() {
        let url = "https://www.bilibili.com/video/BV1test?p=2";
        let dir = tempdir().unwrap();
        let file = dir.path().join("cookies.txt");
        let cookies = file.to_str();
        std::fs::write(&file, b"login1").unwrap();
        let key = probe_key(url, cookies).await.unwrap();
        let info = serde_json::json!({"extractor_key":"BiliBili","_type":"video","formats":[{"height":720}]});
        cache_probe(key, vec![1], &info);
        assert_ne!(
            probe_key("https://www.bilibili.com/video/BV1test?p=1", cookies).await,
            Some(key)
        );
        std::fs::write(&file, b"login2").unwrap();
        assert_ne!(probe_key(url, cookies).await, Some(key));
        assert_eq!(probe_key("https://example.com/", None).await, None);
        assert_eq!(take_probe(key), Some(vec![1]));
        assert_eq!(take_probe(key), None);
        cache_probe(key, vec![2], &info);
        PROBES
            .lock()
            .unwrap()
            .iter_mut()
            .find(|e| e.key == key)
            .unwrap()
            .at -= PROBE_TTL;
        assert_eq!(take_probe(key), None);
    }

    #[test]
    fn ytdlp_args_add_bilibili_headers() {
        let args = build_ytdlp_args(
            "https://www.bilibili.com/video/BV1Gp5u6JEpc/?p=3",
            "t",
            None,
            None,
        );
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--concurrent-fragments", "3"]));
        let ua_pos = args.iter().position(|a| a == "--user-agent").unwrap();
        assert!(args[ua_pos + 1].contains("Mozilla/5.0"));
        let referer_pos = args.iter().position(|a| a == "--referer").unwrap();
        assert_eq!(args[referer_pos + 1], "https://www.bilibili.com/");
    }

    #[test]
    fn ytdlp_args_with_quality_and_subs() {
        let args = build_ytdlp_args("https://www.bilibili.com/video/BV1x", "t", None, Some(720));
        let f = args.iter().position(|a| a == "-f").unwrap();
        assert_eq!(
            args[f + 1],
            "bv*[height<=720]+ba/b[height<=720]/bv*+ba/b/ba"
        );
        // 视频这一步不再带字幕参数：字幕单独下，失败不连累视频。
        assert!(!args.contains(&"--write-subs".to_string()));
        assert!(!args.contains(&"--write-auto-subs".to_string()));
    }

    #[test]
    fn subtitle_args_skip_the_video_and_keep_site_headers() {
        let args = build_subtitle_args(
            "https://www.bilibili.com/video/BV1x",
            "t",
            Some("/c.txt"),
            "ai-zh",
            None,
        );
        assert!(args.contains(&"--skip-download".to_string()));
        assert!(args.contains(&"--write-subs".to_string()));
        assert!(args.contains(&"--write-auto-subs".to_string()));
        let sl = args.iter().position(|a| a == "--sub-langs").unwrap();
        assert_eq!(args[sl + 1], "ai-zh");
        let conv = args.iter().position(|a| a == "--convert-subs").unwrap();
        assert_eq!(args[conv + 1], "srt");
        assert!(args.contains(&"-k".to_string()), "留着原始 VTT（逐词时间）");
        assert!(args.contains(&"--referer".to_string()));
        assert!(args.contains(&"--cookies".to_string()));
        assert_eq!(args.last().unwrap(), "https://www.bilibili.com/video/BV1x");
        assert!(!args.contains(&"-f".to_string()), "只下字幕不选格式");
    }

    #[test]
    fn subtitles_reuse_the_saved_info_json_instead_of_the_link() {
        let video = build_ytdlp_args("https://www.youtube.com/watch?v=x", "t", None, None);
        assert!(video.contains(&"--write-info-json".to_string()));

        let args = build_subtitle_args(
            "https://www.bilibili.com/video/BV1x",
            "t",
            Some("/c.txt"),
            "ai-zh",
            Some(Path::new("/s/第三讲.info.json")),
        );
        let load = args.iter().position(|a| a == "--load-info-json").unwrap();
        assert_eq!(args[load + 1], "/s/第三讲.info.json");
        // 不再带链接，但 B 站的请求头和 cookies 照样要（下字幕本身也要登录态）。
        assert!(!args.contains(&"https://www.bilibili.com/video/BV1x".to_string()));
        assert!(args.contains(&"--referer".to_string()));
        assert!(args.contains(&"--cookies".to_string()));
    }

    #[test]
    fn finds_the_info_json_written_next_to_the_video() {
        let dir = tempdir().unwrap();
        assert_eq!(newest_info_json(dir.path()), None);
        std::fs::write(dir.path().join("第三讲.mp4"), b"mp4").unwrap();
        std::fs::write(dir.path().join("第三讲.info.json"), "{}").unwrap();
        assert_eq!(
            newest_info_json(dir.path()),
            Some(dir.path().join("第三讲.info.json"))
        );
    }

    #[test]
    fn probe_drops_youtube_machine_translated_captions() {
        let json = r#"{
            "title": "Lecture",
            "subtitles": {},
            "automatic_captions": {
                "en-orig": [{"ext":"vtt","name":"English (Original)","url":"https://www.youtube.com/api/timedtext?v=x&lang=en&kind=asr"}],
                "en": [{"ext":"vtt","name":"English","url":"https://www.youtube.com/api/timedtext?v=x&lang=en&kind=asr&tlang=en"}],
                "zh-Hans": [{"ext":"vtt","name":"Chinese (Simplified)","url":"https://www.youtube.com/api/timedtext?v=x&lang=en&kind=asr&tlang=zh-Hans"}]
            }
        }"#;
        let probe = parse_probe_json(json).unwrap();
        let langs: Vec<&str> = probe.tracks.iter().map(|t| t.lang.as_str()).collect();
        assert_eq!(langs, vec!["en-orig"]);
        assert_eq!(pick_default_track(&probe.tracks).unwrap().lang, "en-orig");
    }

    #[test]
    fn recognizes_youtube_subtitle_rate_limits() {
        assert!(is_rate_limited(
            "ERROR: Unable to download video subtitles for 'en': HTTP Error 429: Too Many Requests"
        ));
        assert!(is_rate_limited("WARNING: too many requests, slow down"));
        assert!(!is_rate_limited("ERROR: Requested format is not available"));
    }

    #[test]
    fn ytdlp_args_no_quality_no_subs() {
        let args = build_ytdlp_args("https://b23.tv/x", "t", None, None);
        // 不限清晰度时仍要给格式：默认的 bv*+ba/b 在纯音频来源上选不到东西。
        let f = args.iter().position(|a| a == "-f").unwrap();
        assert!(!args[f + 1].contains("height"));
        assert!(!args.contains(&"--write-subs".to_string()));
    }

    #[test]
    fn parse_probe_extracts_tracks_and_qualities() {
        let json = r#"{
            "title": "示例课程",
            "subtitles": {
                "ai-zh": [{"ext":"srt","name":"AI 中文"}],
                "zh-Hans": [{"ext":"srt","name":"中文（简体）"}]
            },
            "formats": [
                {"height": 360}, {"height": 720}, {"height": 720}, {"height": 1080}, {"height": 0}
            ]
        }"#;
        let r = parse_probe_json(json).unwrap();
        assert_eq!(r.title, "示例课程");
        assert_eq!(r.qualities, vec![1080, 720, 360]);
        assert_eq!(r.tracks.len(), 2);
        assert!(r.tracks.iter().any(|t| t.lang == "ai-zh" && t.auto));
        assert!(r.tracks.iter().any(|t| t.lang == "zh-Hans" && !t.auto));
    }

    #[test]
    fn parse_probe_no_subs() {
        let json = r#"{"title":"x","formats":[{"height":480}]}"#;
        let r = parse_probe_json(json).unwrap();
        assert!(r.tracks.is_empty());
        assert_eq!(r.qualities, vec![480]);
    }

    // 真实 B站响应：ai-zh 落在 subtitles、还混了 danmaku 弹幕轨；
    // 另有视频把 AI 字幕放在 automatic_captions。两者都要收，danmaku 要滤掉。
    #[test]
    fn parse_probe_filters_danmaku_and_merges_auto_captions() {
        let json = r#"{
            "title": "t",
            "subtitles": { "danmaku": [{"ext":"xml"}], "ai-zh": [{"ext":"srt"}] },
            "automatic_captions": { "en": [{"ext":"srt"}] },
            "formats": [{"height": 720}]
        }"#;
        let r = parse_probe_json(json).unwrap();
        let langs: Vec<&str> = r.tracks.iter().map(|t| t.lang.as_str()).collect();
        assert!(!langs.contains(&"danmaku"), "danmaku 应被过滤");
        assert!(langs.contains(&"ai-zh"));
        assert!(langs.contains(&"en"));
        let ai = r.tracks.iter().find(|t| t.lang == "ai-zh").unwrap();
        assert!(ai.auto);
        assert_eq!(ai.name, "AI 中文"); // 无 name 字段时用友好名
        assert!(r.tracks.iter().find(|t| t.lang == "en").unwrap().auto); // 来自 automatic_captions
    }

    #[test]
    fn pick_default_prefers_manual_zh_then_ai() {
        let tracks = vec![
            SubtitleTrack {
                lang: "en".into(),
                name: "EN".into(),
                auto: false,
            },
            SubtitleTrack {
                lang: "ai-zh".into(),
                name: "AI".into(),
                auto: true,
            },
            SubtitleTrack {
                lang: "zh-Hans".into(),
                name: "CC".into(),
                auto: false,
            },
        ];
        assert_eq!(pick_default_track(&tracks).unwrap().lang, "zh-Hans");

        let tracks2 = vec![
            SubtitleTrack {
                lang: "en".into(),
                name: "EN".into(),
                auto: false,
            },
            SubtitleTrack {
                lang: "ai-zh".into(),
                name: "AI".into(),
                auto: true,
            },
        ];
        assert_eq!(pick_default_track(&tracks2).unwrap().lang, "ai-zh");
    }
}

/// B 站搜索的一条结果。
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct BilibiliHit {
    pub title: String,
    pub url: String,
    pub uploader: Option<String>,
    pub duration_secs: Option<u64>,
}

/// 去掉搜索结果标题里的高亮标签，并还原 HTML 实体。
///
/// 接口返回的标题长这样：`<em class="keyword">双曲线</em>的标准方程`。原样交给用户
/// 就是一串标签，交给模型则会让它以为标题里真有尖括号，转头拼进别的地方。
pub fn strip_highlight(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_tag = false;
    for ch in raw.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .trim()
        .to_string()
}

/// 把 "20:47" / "1:02:30" 这样的时长换算成秒。认不出来就返回 None——
/// 时长只是给用户挑片子时参考，缺了不该让整条结果作废。
pub fn parse_duration(raw: &str) -> Option<u64> {
    let parts: Vec<u64> = raw
        .split(':')
        .map(|piece| piece.trim().parse::<u64>().ok())
        .collect::<Option<Vec<_>>>()?;
    match parts.as_slice() {
        [m, s] => Some(m * 60 + s),
        [h, m, s] => Some(h * 3600 + m * 60 + s),
        _ => None,
    }
}

/// 解析 B 站搜索接口的响应。
pub fn parse_search_response(json: &str) -> AppResult<Vec<BilibiliHit>> {
    let v: serde_json::Value = serde_json::from_str(json)
        .map_err(|e| AppError::Pipeline(format!("B 站搜索返回的不是 JSON: {e}")))?;
    // code 非 0 是接口层面的失败（限流、参数变更）。它和「搜过了但没有结果」是两回事，
    // 混为一谈会让助手把一次失败说成「B 站上没有这个」。
    match v.get("code").and_then(serde_json::Value::as_i64) {
        Some(0) => {}
        Some(code) => {
            let message = v
                .get("message")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("未知错误");
            return Err(AppError::Pipeline(format!(
                "B 站搜索接口返回 code={code}：{message}"
            )));
        }
        None => return Err(AppError::Pipeline("B 站搜索响应缺少 code".into())),
    }
    // data 整个缺失说明响应结构不是我们认识的那个——那是接口变了，不是没搜到。
    // 这两者必须分开，否则接口一改版，助手会一直说「B 站上没有这个」。
    let data = v
        .get("data")
        .ok_or_else(|| AppError::Pipeline("B 站搜索响应缺少 data，接口可能已变更".into()))?;
    let Some(items) = data.get("result").and_then(serde_json::Value::as_array) else {
        // result 为 null 才是真的「这一页没有结果」。
        return Ok(Vec::new());
    };
    let total = items.len();
    let hits: Vec<BilibiliHit> = items
        .iter()
        .filter_map(|item| {
            // 用 bvid 拼链接，不用接口给的 arcurl：后者是 http 的 av 号旧地址。
            // 没有 bvid 的多半是付费课程（/cheese/），下不下来，列出来只会让人白点一次。
            let bvid = item.get("bvid").and_then(serde_json::Value::as_str)?;
            if bvid.is_empty() {
                return None;
            }
            let title = strip_highlight(item.get("title").and_then(serde_json::Value::as_str)?);
            if title.is_empty() {
                return None;
            }
            Some(BilibiliHit {
                title,
                url: format!("https://www.bilibili.com/video/{bvid}"),
                uploader: item
                    .get("author")
                    .and_then(serde_json::Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                duration_secs: item
                    .get("duration")
                    .and_then(serde_json::Value::as_str)
                    .and_then(parse_duration),
            })
        })
        .collect();
    // 拿到了一堆结果却一条都留不下，多半是字段变了（上一版就是这么静默失灵的：
    // 二十条结果全被「没有标题」滤掉，表现成「搜不到任何东西」）。
    // 付费课程确实会被正常滤掉，所以只在**一条都不剩**时才当异常。
    if total > 0 && hits.is_empty() {
        return Err(AppError::Pipeline(format!(
            "B 站返回了 {total} 条结果，但没有一条能用（可能全是付费课程，也可能接口字段变了）"
        )));
    }
    Ok(hits)
}

/// 在 B 站搜索视频。
///
/// 直接调它的搜索接口，**不走 yt-dlp**。原因是 yt-dlp 的搜索提取器拿到完整结果后
/// 只保留 url 和 id，标题、作者、时长全部丢弃（见其 `url_result` 调用）——
/// 而候选列表没有标题就等于没有。逐条再解析也不行：单视频元数据接口会返回 412。
///
/// 搜索接口本身只需要一个 buvid3 cookie，没有 wbi 签名那套东西。下载仍然走 yt-dlp，
/// 那部分才真正需要它跟着站点变化走。
pub async fn search_bilibili(query: &str, limit: usize) -> AppResult<Vec<BilibiliHit>> {
    let query = query.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let client = crate::net_proxy::client_builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| AppError::Pipeline(format!("构造 HTTP 客户端失败: {e}")))?;
    crate::pipeline::request_pacing::pace(crate::pipeline::request_pacing::Platform::Bilibili)
        .await;
    let response = client
        .get("https://api.bilibili.com/x/web-interface/search/type")
        .query(&[
            ("keyword", query),
            ("search_type", "video"),
            ("page", "1"),
            ("__refresh__", "true"),
        ])
        .header(reqwest::header::USER_AGENT, BROWSER_USER_AGENT)
        .header(reqwest::header::REFERER, BILIBILI_REFERER)
        // 没有 buvid3 时接口直接拒答。值本身不校验，随机一个即可。
        .header(
            reqwest::header::COOKIE,
            format!("buvid3={}infoc", uuid::Uuid::new_v4()),
        )
        .send()
        .await
        .map_err(|e| AppError::Pipeline(format!("B 站搜索请求失败: {e}")))?;
    if !response.status().is_success() {
        return Err(AppError::Pipeline(format!(
            "B 站搜索 HTTP {}",
            response.status()
        )));
    }
    let body = response
        .text()
        .await
        .map_err(|e| AppError::Pipeline(format!("B 站搜索读取响应失败: {e}")))?;
    let mut hits = parse_search_response(&body)?;
    hits.truncate(limit.clamp(1, 20));
    Ok(hits)
}

#[cfg(test)]
mod search_tests {
    use super::*;

    /// 照抄真实响应的形状（已裁剪字段）。
    ///
    /// 上一版的测试用的是我**凭空编的**样例——每条都带 title，于是「没标题就丢掉」
    /// 这条逻辑看起来完全正确。真实的扁平搜索输出里一条标题都没有，
    /// 那条逻辑把结果全滤没了，表现成「B 站搜不到任何东西」。
    /// 教训：夹具要照着真东西写，编出来的夹具只会把测试变成自我确认。
    const REAL: &str = r#"{
      "code": 0,
      "data": {"result": [
        {"title": "<em class=\"keyword\">双曲线</em>的标准方程【基础】",
         "author": "一数", "duration": "20:47", "bvid": "BV1Et411j72N",
         "arcurl": "http://www.bilibili.com/video/av60669492"},
        {"title": "<em class=\"keyword\">双曲线</em>小题题型总结",
         "author": "高中数学小竹老师", "duration": "", "bvid": "",
         "arcurl": "https://www.bilibili.com/cheese/play/ss726229932"},
        {"title": "圆锥曲线 &amp; 定义", "author": "某老师",
         "duration": "1:02:30", "bvid": "BV1j23r6GENs", "arcurl": "http://x"}
      ]}
    }"#;

    #[test]
    fn a_real_response_yields_usable_candidates() {
        let hits = parse_search_response(REAL).unwrap();
        // 付费课程那条没有 bvid，下不下来，不该出现在候选里。
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].title, "双曲线的标准方程【基础】");
        assert_eq!(hits[0].url, "https://www.bilibili.com/video/BV1Et411j72N");
        assert_eq!(hits[0].uploader.as_deref(), Some("一数"));
        assert_eq!(hits[0].duration_secs, Some(20 * 60 + 47));
        // 实体要还原，否则标题里带着 &amp; 交给用户和模型。
        assert_eq!(hits[1].title, "圆锥曲线 & 定义");
        assert_eq!(hits[1].duration_secs, Some(3750));
    }

    #[test]
    fn highlight_tags_never_reach_the_user() {
        assert_eq!(
            strip_highlight(r#"<em class="keyword">双曲线</em>入门"#),
            "双曲线入门"
        );
        assert_eq!(strip_highlight("纯文本"), "纯文本");
    }

    #[test]
    fn odd_durations_do_not_discard_the_whole_hit() {
        // 时长只是挑片子时的参考，认不出来不该让整条结果作废。
        assert_eq!(parse_duration("20:47"), Some(1247));
        assert_eq!(parse_duration("1:02:30"), Some(3750));
        assert_eq!(parse_duration(""), None);
        assert_eq!(parse_duration("直播中"), None);
    }

    #[test]
    fn results_that_all_get_filtered_out_are_reported_not_silently_empty() {
        // 上一版就是这么静默失灵的：二十条结果全被「没有标题」滤掉，
        // 表现成「B 站上搜不到任何东西」。有结果却一条都留不下，必须说出来。
        let all_paid = r#"{"code":0,"data":{"result":[
            {"title":"付费课 A","author":"x","duration":"","bvid":"","arcurl":"y"},
            {"title":"付费课 B","author":"x","duration":"","bvid":"","arcurl":"y"}
        ]}}"#;
        let err = parse_search_response(all_paid).unwrap_err();
        assert!(format!("{err}").contains("2 条"));
    }

    #[test]
    fn a_response_without_data_is_a_schema_change_not_an_empty_result() {
        let err = parse_search_response(r#"{"code":0}"#).unwrap_err();
        assert!(format!("{err}").contains("接口可能已变更"));
    }

    #[test]
    fn an_api_level_failure_is_an_error_not_an_empty_list() {
        // 空表示「搜过了没有」，报错表示「没搜成」。混为一谈会让助手把一次失败
        // 说成「B 站上没有这个」——这正是这次真实踩到的坑。
        let err = parse_search_response(r#"{"code":-412,"message":"请求被拦截"}"#).unwrap_err();
        assert!(format!("{err}").contains("-412"));
        assert!(
            parse_search_response(r#"{"code":0,"data":{"result":null}}"#)
                .unwrap()
                .is_empty()
        );
    }
}
