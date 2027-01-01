use crate::commands::online_lecture::Clip;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::pipeline::crop_detect::CropInsets;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use crate::sidecar::{resolve, FFMPEG};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tokio::io::AsyncReadExt;

#[derive(Debug, Clone, Serialize)]
pub struct SlideFrame {
    pub page_no: i64,
    pub image_path: String,
    pub start_ms: i64,
    /// 图截的是哪一刻（画面稳住以后，见 [`SlidePage::capture_index`]）。
    pub capture_ms: i64,
}

/// 提取参数。分开成一个结构而不是继续加参数，是因为这几项来源不同：门槛来自设置、
/// 时长与黑边来自视频表。
#[derive(Debug, Clone, Default)]
pub struct ExtractOptions {
    /// 单块亮度差门槛（0~255 量纲）；None 表示按画面噪声自估。
    pub block_delta: Option<f64>,
    /// 视频时长，用于安排采样分段和估计进度；末段始终读到文件结尾。
    pub duration_ms: Option<i64>,
    /// 导入时 cropdetect 探测的黑边四边占比；None 或全 0 表示不裁。
    pub crop: Option<CropInsets>,
}

/// 某一刻附近的几秒画面从哪来：在线看的讲次没有整个文件，每页的图各取一小段来截。
pub type Clips<'a> =
    &'a (dyn Fn(i64) -> futures_util::future::BoxFuture<'a, AppResult<Option<Clip>>> + Send + Sync);

/// 提取进度。`phase` 为 "fetch"（在线看的讲次先把最小的一路画面取下来，按字节数）、
/// "sample"（降采样通读整段视频，耗时大头）或 "capture"（逐页截全分辨率图）。
/// `total` 为 0 表示总量未知（拿不到时长）。
#[derive(Debug, Clone, Serialize)]
pub struct ExtractProgress {
    pub phase: String,
    pub done: usize,
    pub total: usize,
}

impl ExtractProgress {
    pub fn fetch(done: u64, total: u64) -> Self {
        Self {
            phase: "fetch".into(),
            done: done as usize,
            total: total as usize,
        }
    }

    fn sample(done: usize, total: usize) -> Self {
        Self {
            phase: "sample".into(),
            done,
            total,
        }
    }

    fn capture(done: usize, total: usize) -> Self {
        Self {
            phase: "capture".into(),
            done,
            total,
        }
    }
}

pub fn cancelled() -> AppError {
    AppError::Other("课件提取已取消".into())
}

/// 截图时真正裁掉的四边占比；不裁时返回 None。存进 slides 表，手写批注按它把
/// 「原视频画面上的坐标」换到课件图上。
///
/// 黑边既该从判定里去掉——永远不变的黑块会稀释「变化块比例」，让真正的换页显得没那么大——
/// 也该从存下来的课件图里去掉。占比之和接近或超过整幅（旧数据/探测异常）时宁可不裁，
/// 免得把画面裁没了。
pub fn applied_crop(insets: Option<CropInsets>) -> Option<CropInsets> {
    // 移动端的原生截帧没有滤镜链，图从来不裁。
    if cfg!(any(target_os = "android", target_os = "ios")) {
        return None;
    }
    let insets = insets?;
    let clamp = |value: f64| {
        if value.is_finite() {
            value.clamp(0.0, 1.0)
        } else {
            0.0
        }
    };
    let insets = CropInsets {
        top: clamp(insets.top),
        right: clamp(insets.right),
        bottom: clamp(insets.bottom),
        left: clamp(insets.left),
    };
    let width = 1.0 - insets.left - insets.right;
    let height = 1.0 - insets.top - insets.bottom;
    if width < 0.1 || height < 0.1 {
        return None;
    }
    if width > 0.999 && height > 0.999 {
        return None;
    }
    Some(insets)
}

/// 黑边裁剪滤镜（`crop=w:h:x:y`，用 iw/ih 表达式所以不必知道具体分辨率）。
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn crop_filter(insets: Option<CropInsets>) -> Option<String> {
    let CropInsets {
        top,
        right,
        bottom,
        left,
    } = applied_crop(insets)?;
    let (width, height) = (1.0 - left - right, 1.0 - top - bottom);
    Some(format!(
        "crop=iw*{width:.4}:ih*{height:.4}:iw*{left:.4}:ih*{top:.4}"
    ))
}

// 同时最多跑几个截图进程。逐页串行时几十页就是几十次串行的进程启动+定位，
// 而这些截图彼此独立；并发数压在个位数，免得把 CPU 全喂给 ffmpeg 卡住播放。
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const CAPTURE_CONCURRENCY: usize = 4;
// 采样阶段每读多少帧推一次进度（1 帧 = 1 秒视频，太密只是噪声）。
const SAMPLE_PROGRESS_EVERY: usize = 30;

// 抽帧分析参数。把视频降到很小的灰度帧来比对换页，既快又抗噪。
// 桌面端用 ffmpeg 生成低分辨率帧；Android 用原生 MediaMetadataRetriever 生成同尺寸亮度帧。
const SAMPLE_W: usize = 128;
const SAMPLE_H: usize = 72;
const SAMPLE_FPS: i64 = 1; // 每秒采 1 帧
const SAMPLE_INTERVAL_MS: i64 = 1000 / SAMPLE_FPS;

// 换页判定的分块参数：把采样帧切成 8×8 的块，只看块均值。
// 此前用整屏亮度 RMS，分不清「角落里的讲师摄像头/鼠标/进度条在动」和「换页」：
// 阈值调低会被局部动静刷出一堆重复页，调高又漏掉只换了标题和一行字的页。
const BLOCK: usize = 8;
const BLOCKS_X: usize = SAMPLE_W / BLOCK;
const BLOCKS_Y: usize = SAMPLE_H / BLOCK;
const BLOCK_COUNT: usize = BLOCKS_X * BLOCKS_Y;
// 至少这个比例的块变了才算换页：局部动静只影响少数块，换页动大半屏。
const CHANGE_RATIO: f64 = 0.2;
// 变化比例低于此值视为画面已稳定（用来挑动画结束后的那一帧）。比 CHANGE_RATIO 松，
// 讲师的小幅动作不至于让一页永远「不稳定」。
const SETTLED_RATIO: f64 = 0.1;
// 从换页点往后最多找几帧的稳定帧（1 帧 = 1 秒）。
const SETTLE_MAX_FRAMES: usize = 5;
// 停留不足这么多帧的页按转场/动画中间态丢掉。
const MIN_DWELL_FRAMES: usize = 2;
// 块均值极差小于此值的帧视为近纯色（黑屏片头、白场转场），不作为课件页。
const BLANK_SPREAD: f64 = 8.0;
// 静止的幻灯片上只换了标题和一两行字：变的块远不到 CHANGE_RATIO（白底黑字的页，
// 一次换页只动一成上下），但改的是这一页原有的字。原本有内容的块里至少改了这么多个
// 才算换页；鼠标挪一下只动一两块。
const TEXT_CHANGE_BLOCKS: usize = 3;
// 相邻两帧一块都没变的比例至少这么高，才算 PPT 录屏、导出的幻灯片这类「静止」视频，
// 才用上面那条小变化规则。讲师小窗、录屏操作这类一直有东西在动的视频达不到，仍只按
// CHANGE_RATIO 判，不会被局部动静刷出一堆页。
const STILL_SHARE: f64 = 0.7;
// 自动块阈值的上下限（0~255 量纲，作用在单个块的均值差上）。
const BLOCK_DELTA_MIN: f64 = 4.0;
const BLOCK_DELTA_MAX: f64 = 24.0;

/// RGB→Rec.709 亮度（与参考算法 video-to-ppt 一致）。
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn luminance_frame(rgb: &[u8]) -> Vec<u8> {
    rgb.chunks_exact(3)
        .map(|p| {
            let y = 0.2126 * p[0] as f64 + 0.7152 * p[1] as f64 + 0.0722 * p[2] as f64;
            y.round().clamp(0.0, 255.0) as u8
        })
        .collect()
}

/// 把一帧亮度图压成块均值（16×9）。换页判定全部基于块均值。
/// 帧尺寸不是采样尺寸（移动端异常返回等）时返回空表，调用方按「无变化」处理。
fn block_means(frame: &[u8]) -> Vec<f64> {
    if frame.len() != SAMPLE_W * SAMPLE_H {
        return Vec::new();
    }
    let mut means = Vec::with_capacity(BLOCK_COUNT);
    for by in 0..BLOCKS_Y {
        for bx in 0..BLOCKS_X {
            let mut sum = 0_u32;
            for y in 0..BLOCK {
                let row = (by * BLOCK + y) * SAMPLE_W + bx * BLOCK;
                for x in 0..BLOCK {
                    sum += u32::from(frame[row + x]);
                }
            }
            means.push(f64::from(sum) / (BLOCK * BLOCK) as f64);
        }
    }
    means
}

/// 两帧之间「均值变化超过 delta」的块占全部块的比例。
fn changed_ratio(a: &[f64], b: &[f64], delta: f64) -> f64 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let changed = a
        .iter()
        .zip(b.iter())
        .filter(|(x, y)| (*x - *y).abs() > delta)
        .count();
    changed as f64 / a.len() as f64
}

/// 近纯色帧：块均值极差很小。黑屏片头、白场转场都长这样，它们不该占一页
/// （此前第 0 帧无条件成为第一页，于是黑屏片头就是第一张课件）。
fn is_blank(blocks: &[f64]) -> bool {
    if blocks.is_empty() {
        return true;
    }
    let (mut lo, mut hi) = (f64::MAX, f64::MIN);
    for &value in blocks {
        lo = lo.min(value);
        hi = hi.max(value);
    }
    hi - lo < BLANK_SPREAD
}

fn median(mut values: Vec<f64>) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    values.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = values.len();
    if n % 2 == 1 {
        values[n / 2]
    } else {
        (values[n / 2 - 1] + values[n / 2]) / 2.0
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn short_stderr(stderr: &[u8]) -> String {
    let text = String::from_utf8_lossy(stderr);
    let lines: Vec<&str> = text.lines().rev().take(12).collect();
    lines.into_iter().rev().collect::<Vec<_>>().join("\n")
}

// 在时间线上分段，不切原文件。按采样帧定位，最后一段不设上限，片长估短也不会丢尾巴。
#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[derive(Clone, Copy, Default)]
struct SampleRange {
    start: usize,
    count: Option<usize>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn sample_luma_frames(
    video: &Path,
    hwaccel: bool,
    crop: Option<&str>,
    range: SampleRange,
    cancel: &AtomicBool,
    on_progress: &mut (dyn FnMut(usize) + Send),
) -> AppResult<Vec<Vec<f64>>> {
    if cancel.load(Ordering::SeqCst) {
        return Err(cancelled());
    }
    let ffmpeg = resolve(&FFMPEG, None)?;
    let mut command = crate::sidecar::command(&ffmpeg);
    command.args(["-hide_banner", "-nostdin"]);
    if hwaccel {
        command.args(["-hwaccel", "auto"]);
    }
    if range.start > 0 {
        // 输入侧 seek，从附近关键帧开始解码，不从片头重读。
        command.args([
            "-ss",
            &format!("{}ms", range.start as i64 * SAMPLE_INTERVAL_MS),
        ]);
    }
    command.arg("-i").arg(video);
    if let Some(count) = range.count {
        command.args(["-frames:v", &count.to_string()]);
    }
    // 先裁黑边再降采样：黑边不该占掉采样帧里的块。
    let filters = match crop {
        Some(crop) => format!("{crop},fps={SAMPLE_FPS},scale={SAMPLE_W}:{SAMPLE_H}"),
        None => format!("fps={SAMPLE_FPS},scale={SAMPLE_W}:{SAMPLE_H}"),
    };
    let mut child = command
        .kill_on_drop(true)
        .args([
            "-an", // 只要画面：别让音频白解一遍
            "-sn", "-vf", &filters, "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
        ])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|error| AppError::Pipeline(format!("ffmpeg spawn: {error}")))?;

    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::Pipeline("ffmpeg stdout unavailable".into()))?;
    let frame_size = SAMPLE_W * SAMPLE_H * 3;
    let mut buf = vec![0_u8; frame_size];
    let mut frames = Vec::new();
    loop {
        if cancel.load(Ordering::SeqCst) {
            let _ = child.kill().await;
            return Err(cancelled());
        }
        match stdout.read_exact(&mut buf).await {
            Ok(_) => {
                // 块均值足够估噪和判页。即读即算，每秒只保留 144 个数，丢掉原始像素。
                frames.push(block_means(&luminance_frame(&buf)));
                if frames.len() % SAMPLE_PROGRESS_EVERY == 0 {
                    on_progress(frames.len());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(AppError::Pipeline(format!("ffmpeg read: {e}"))),
        }
    }
    let status = child.wait().await;
    // 硬件解码失败时 ffmpeg 可能中途退出、只吐出一部分帧，静默用会漏掉后半段的换页。
    // 调用方据此回落软解，所以这里把「非正常退出」当错误报出去。
    if !matches!(&status, Ok(status) if status.success()) {
        return Err(AppError::Pipeline(format!(
            "ffmpeg sample exited abnormally: {status:?}"
        )));
    }
    if range.count.is_some_and(|expected| frames.len() != expected) {
        return Err(AppError::Pipeline("视频分段采样不完整".into()));
    }
    Ok(frames)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn sample_range(
    video: &Path,
    crop: Option<&str>,
    range: SampleRange,
    cancel: &AtomicBool,
    progress: &mut (dyn FnMut(usize) + Send),
) -> AppResult<Vec<Vec<f64>>> {
    match sample_luma_frames(video, true, crop, range, cancel, progress).await {
        Ok(frames) if !frames.is_empty() => Ok(frames),
        Ok(_) | Err(_) if !cancel.load(Ordering::SeqCst) => {
            // 硬解失败时只重试这一段。
            sample_luma_frames(video, false, crop, range, cancel, progress).await
        }
        other => other,
    }
}

/// 两段在途，按时间顺序合并后再统一估噪和判页，跨段停留的同一页不会被重复截取。
#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn sample_in_segments(
    video: &Path,
    crop: Option<&str>,
    total: usize,
    segment_len: usize,
    cancel: &AtomicBool,
    on_progress: &mut (dyn FnMut(ExtractProgress) + Send),
) -> AppResult<Vec<Vec<f64>>> {
    use futures_util::StreamExt;
    let segments = if total < 2 * segment_len {
        1
    } else {
        total.div_ceil(segment_len)
    };
    let mut blocks = Vec::new();
    let progress = std::sync::Mutex::new((0usize, on_progress));
    let mut pending = futures_util::stream::iter(0..segments)
        .map(|index| {
            let progress = &progress;
            async move {
                let range = SampleRange {
                    start: index * segment_len,
                    count: (index + 1 < segments).then_some(segment_len),
                };
                let mut reported = 0;
                let mut report = |done: usize| {
                    if done > reported {
                        let mut state = progress.lock().unwrap_or_else(|e| e.into_inner());
                        state.0 += done - reported;
                        reported = done;
                        let done = state.0;
                        (state.1)(ExtractProgress::sample(done, total.max(done)));
                    }
                };
                let part = sample_range(video, crop, range, cancel, &mut report).await?;
                report(part.len());
                Ok::<_, AppError>(part)
            }
        })
        .buffered(2);
    while let Some(part) = pending.next().await {
        blocks.extend(part?);
    }
    Ok(blocks)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn sample_video(
    video: &Path,
    crop: Option<&str>,
    mut total: usize,
    cancel: &AtomicBool,
    on_progress: &mut (dyn FnMut(ExtractProgress) + Send),
) -> AppResult<Vec<Vec<f64>>> {
    // 双核设备上并发解码会争抢资源，保留单路流式处理。
    if std::thread::available_parallelism().is_ok_and(|cores| cores.get() <= 2) {
        let frames = sample_range(video, crop, SampleRange::default(), cancel, &mut |done| {
            on_progress(ExtractProgress::sample(done, total))
        })
        .await?;
        on_progress(ExtractProgress::sample(frames.len(), frames.len()));
        return Ok(frames);
    }
    // 本地文件刚入库时常没有片长。只读文件头，不为探测时长解码整段。
    if total == 0 && !cancel.load(Ordering::SeqCst) {
        let ffmpeg = resolve(&FFMPEG, None)?;
        if let Ok(output) = crate::sidecar::command(&ffmpeg)
            .args(["-hide_banner", "-nostdin", "-i"])
            .arg(video)
            .kill_on_drop(true)
            .output()
            .await
        {
            if let Some(ms) = crate::pipeline::crop_detect::parse_duration_ms(
                &String::from_utf8_lossy(&output.stderr),
            ) {
                total = (ms / SAMPLE_INTERVAL_MS).max(0) as usize;
            }
        }
    }
    let segment_len = (600_000 / SAMPLE_INTERVAL_MS) as usize;
    let result = sample_in_segments(video, crop, total, segment_len, cancel, on_progress).await;
    let blocks = match result {
        Err(_) if total >= 2 * segment_len && !cancel.load(Ordering::SeqCst) => {
            // 某些容器不能准确 seek，或头部片长偏大。回退为从头连续解码，不能拼接残段。
            sample_range(video, crop, SampleRange::default(), cancel, &mut |done| {
                on_progress(ExtractProgress::sample(done, total.max(done)))
            })
            .await?
        }
        result => result?,
    };
    on_progress(ExtractProgress::sample(blocks.len(), blocks.len()));
    Ok(blocks)
}

/// 第 index 个采样帧对应的截图时刻：取这一秒的中间，不取开头。（移动端原生抽帧和截图
/// 都按精确时刻取，两边是同一帧，不需要这一步。）
///
/// fps 滤镜给第 i 帧挑的是 i 秒附近、通常略晚于 i 秒的那一帧；按 i.000 秒去截，换页正好
/// 发生在这一秒之内时截到的是上一页（实测：检测到 2:09 换页，截出来的图还是第一页）。
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn capture_at_ms(index: usize) -> i64 {
    index as i64 * SAMPLE_INTERVAL_MS + SAMPLE_INTERVAL_MS / 2
}

/// 一页课件在采样序列里的位置。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlidePage {
    /// 这一页出现的采样帧（决定 start_ms，即「讲到这一页」的时间）。
    pub start_index: usize,
    /// 画面稳定后用于截图的采样帧：换页那一刻常落在淡入/飞入动画中途，截出来是半张图。
    pub capture_index: usize,
}

/// 在 [start, 下一页起点) 内找画面稳住的第一帧，最多往后 SETTLE_MAX_FRAMES 帧。
/// 一直不稳定（长动画）就用能取到的最后一帧——总比停在动画刚开始那一瞬好。
fn settle_index(blocks: &[Vec<f64>], start: usize, end: usize, delta: f64) -> usize {
    let last = blocks.len().saturating_sub(1);
    let limit = (start + SETTLE_MAX_FRAMES)
        .min(end.saturating_sub(1))
        .min(last)
        .max(start);
    for j in start..limit {
        if changed_ratio(&blocks[j], &blocks[j + 1], delta) < SETTLED_RATIO {
            return j;
        }
    }
    limit
}

/// 大部分时间画面一动不动的视频（每秒一帧，相邻两帧没有一块变化）：PPT 录屏、导出的幻灯片。
fn is_still_slideshow(blocks: &[Vec<f64>], delta: f64) -> bool {
    let pairs = blocks.len().saturating_sub(1);
    let still = blocks
        .windows(2)
        .filter(|pair| changed_ratio(&pair[0], &pair[1], delta) == 0.0)
        .count();
    pairs > 0 && still as f64 >= STILL_SHARE * pairs as f64
}

/// 静止幻灯片上只换了字：画面已经停住（和下一帧一样，渐变、飞入做完了），而且这一页
/// 原本有内容（不是底色）的块里至少 TEXT_CHANGE_BLOCKS 个变了。只在空白处多出几行字
/// （逐行出现的动画）不算换页。
fn rewrites_page_text(page: &[f64], current: &[f64], next: Option<&[f64]>, delta: f64) -> bool {
    if page.is_empty() || page.len() != current.len() {
        return false;
    }
    if next.is_some_and(|next| changed_ratio(current, next, delta) > 0.0) {
        return false;
    }
    let background = median(page.to_vec());
    let rewritten = page
        .iter()
        .zip(current)
        .filter(|(before, after)| {
            (*before - background).abs() > delta && (*before - *after).abs() > delta
        })
        .count();
    rewritten >= TEXT_CHANGE_BLOCKS
}

/// 找出每一页课件：与前一帧、且与上一张已保存页都有足够比例的块发生变化，才算新的一页
/// （后者去掉渐变/动画回弹造成的重复页）；静止的幻灯片视频里，只改了这一页原有文字的
/// 小变化也算（见 [`rewrites_page_text`]）。近纯色帧不参与成页；停留过短的页按转场丢掉；
/// 每页再往后挑一帧稳定画面用于截图。`block_delta` 是单个块「算变了」的亮度差门槛。
pub fn detect_slide_pages(frames: &[Vec<u8>], block_delta: f64) -> Vec<SlidePage> {
    if frames.is_empty() {
        return Vec::new();
    }
    let blocks: Vec<Vec<f64>> = frames.iter().map(|frame| block_means(frame)).collect();
    detect_block_pages(&blocks, block_delta)
}

fn detect_block_pages(blocks: &[Vec<f64>], block_delta: f64) -> Vec<SlidePage> {
    let still_slideshow = is_still_slideshow(blocks, block_delta);

    let mut starts: Vec<usize> = Vec::new();
    for i in 0..blocks.len() {
        if is_blank(&blocks[i]) {
            continue;
        }
        match starts.last() {
            // 第一页 = 第一帧有内容的画面（跳过黑屏片头）。
            None => starts.push(i),
            Some(&page) => {
                let from_prev = changed_ratio(&blocks[i - 1], &blocks[i], block_delta);
                let from_page = changed_ratio(&blocks[page], &blocks[i], block_delta);
                let new_page = from_prev >= CHANGE_RATIO && from_page >= CHANGE_RATIO;
                let rewritten = still_slideshow
                    && rewrites_page_text(
                        &blocks[page],
                        &blocks[i],
                        blocks.get(i + 1).map(Vec::as_slice),
                        block_delta,
                    );
                if new_page || rewritten {
                    starts.push(i);
                }
            }
        }
    }
    // 整段都是纯色（全黑视频等）时仍给出一页，否则「提取成功但一页都没有」更让人困惑。
    if starts.is_empty() {
        starts.push(0);
    }

    // 停留不足 MIN_DWELL_FRAMES 的页是转场/动画中间态。末页的停留算到采样结束。
    let mut kept: Vec<usize> = Vec::with_capacity(starts.len());
    for (i, &start) in starts.iter().enumerate() {
        let end = starts.get(i + 1).copied().unwrap_or(blocks.len());
        if end - start >= MIN_DWELL_FRAMES {
            kept.push(start);
        }
    }
    // 全被过滤掉（视频短于最短停留等）时保留第一页。
    if kept.is_empty() {
        kept.push(starts[0]);
    }

    kept.iter()
        .enumerate()
        .map(|(i, &start)| {
            let end = kept.get(i + 1).copied().unwrap_or(blocks.len());
            SlidePage {
                start_index: start,
                capture_index: settle_index(blocks, start, end, block_delta),
            }
        })
        .collect()
}

/// 自动块阈值：先估画面噪声地板（每对相邻帧取各块均值差的中位数，再取全局中位数），
/// 抬高几倍作为「算变了」的门槛。此前的自适应阈值取整屏 RMS 差的中位数，那跟随的是
/// 「典型运动量」而不是噪声——动态内容多的视频会把门槛抬到漏页。
pub fn dynamic_block_delta(frames: &[Vec<u8>]) -> f64 {
    let blocks: Vec<Vec<f64>> = frames.iter().map(|frame| block_means(frame)).collect();
    noise_threshold(&blocks)
}

fn noise_threshold(blocks: &[Vec<f64>]) -> f64 {
    let per_pair: Vec<f64> = blocks
        .windows(2)
        .filter(|pair| pair[0].len() == pair[1].len() && !pair[0].is_empty())
        .map(|pair| {
            median(
                pair[0]
                    .iter()
                    .zip(pair[1].iter())
                    .map(|(a, b)| (a - b).abs())
                    .collect(),
            )
        })
        .collect();
    (median(per_pair) * 3.0 + BLOCK_DELTA_MIN).clamp(BLOCK_DELTA_MIN, BLOCK_DELTA_MAX)
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn decode_base64(input: &str) -> AppResult<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buffer = 0_u32;
    let mut bits = 0_u8;
    for byte in input.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            b'\r' | b'\n' | b'\t' | b' ' => continue,
            _ => {
                return Err(AppError::Pipeline(format!(
                    "mobile luma frame decode: invalid base64 byte {byte}"
                )))
            }
        };
        buffer = (buffer << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buffer >> bits) & 0xff) as u8);
            buffer &= (1 << bits) - 1;
        }
    }
    Ok(out)
}

#[cfg(any(target_os = "android", test))]
fn android_block_means(bytes: &[u8]) -> AppResult<Vec<f64>> {
    if bytes.len() != BLOCK_COUNT * 2 {
        return Err(AppError::Pipeline("Android 课件采样数据长度不符".into()));
    }
    Ok(bytes
        .chunks_exact(2)
        .map(|b| f64::from(u16::from_le_bytes([b[0], b[1]])) / (BLOCK * BLOCK) as f64)
        .collect())
}

/// Android 每段传块亮度和，iOS 一次传亮度图；统一在整条时间线上判断换页。
#[cfg(any(target_os = "android", target_os = "ios"))]
async fn sample_mobile_luma_frames(
    video: &Path,
    cancel: &AtomicBool,
    on_progress: &mut (dyn FnMut(ExtractProgress) + Send),
) -> AppResult<(Vec<Vec<f64>>, i64)> {
    let mut blocks = Vec::new();
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(cancelled());
        }
        let response = crate::mobile_files::export_luma_frames(
            video.to_string_lossy().to_string(),
            SAMPLE_W as i64,
            SAMPLE_H as i64,
            SAMPLE_INTERVAL_MS,
            blocks.len() as i64 * SAMPLE_INTERVAL_MS,
        )
        .await
        .map_err(AppError::Pipeline)?;
        if response.interval_ms <= 0
            || (cfg!(target_os = "android") && response.interval_ms != SAMPLE_INTERVAL_MS)
        {
            return Err(AppError::Pipeline("课件采样间隔不符".into()));
        }
        let total = ((response.duration_ms.max(1) - 1) / response.interval_ms + 1) as usize;
        if response.frames.is_empty() && blocks.len() < total && response.duration_ms > 0 {
            return Err(AppError::Pipeline("课件采样分段为空".into()));
        }
        for encoded in response.frames {
            let frame = decode_base64(&encoded)?;
            #[cfg(target_os = "android")]
            blocks.push(android_block_means(&frame)?);
            #[cfg(target_os = "ios")]
            {
                if frame.len() != SAMPLE_W * SAMPLE_H {
                    return Err(AppError::Pipeline("mobile luma frame size mismatch".into()));
                }
                blocks.push(block_means(&frame));
            }
        }
        on_progress(ExtractProgress::sample(
            blocks.len(),
            total.max(blocks.len()),
        ));
        if response.duration_ms <= 0 || blocks.len() >= total || cfg!(target_os = "ios") {
            return Ok((blocks, response.interval_ms));
        }
    }
}

/// 移动端原生截一帧落地 JPEG（无 ffmpeg）：
/// Android 走 MediaMetadataRetriever，iOS 走 AVAssetImageGenerator。
/// 原生截帧没有滤镜链，`_crop` 只为与桌面端同签名——移动端不做黑边裁剪。
#[cfg(any(target_os = "android", target_os = "ios"))]
async fn capture_jpeg_at(
    video: &Path,
    out: &Path,
    at_ms: i64,
    _crop: Option<&str>,
) -> AppResult<()> {
    crate::mobile_files::export_frame_jpeg(
        video.to_string_lossy().to_string(),
        at_ms,
        out.to_string_lossy().to_string(),
    )
    .await
    .map(|_| ())
    .map_err(AppError::Pipeline)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn capture_jpeg_at(
    video: &Path,
    out: &Path,
    at_ms: i64,
    crop: Option<&str>,
) -> AppResult<()> {
    let seconds = at_ms as f64 / 1000.0;
    let ffmpeg = resolve(&FFMPEG, None)?;
    let mut command = crate::sidecar::command(&ffmpeg);
    command
        .args([
            "-hide_banner",
            "-nostdin",
            "-y",
            "-ss",
            &format!("{seconds}"),
            "-i",
        ])
        .arg(video);
    if let Some(crop) = crop {
        command.args(["-vf", crop]);
    }
    let output = command
        .args(["-frames:v", "1", "-q:v", "2", "-update", "1"])
        .arg(out)
        .output()
        .await
        .map_err(|error| AppError::Pipeline(format!("ffmpeg spawn: {error}")))?;
    if !output.status.success() {
        return Err(AppError::Pipeline(format!(
            "ffmpeg capture failed: {}\n{}",
            output.status,
            short_stderr(&output.stderr)
        )));
    }
    Ok(())
}

/// 截一页课件的图。`clips` 给得出那一刻的一小段就从里面截，否则从 `video` 里截。
async fn capture_page(
    video: &Path,
    clips: Option<Clips<'_>>,
    out: &Path,
    at_ms: i64,
    crop: Option<&str>,
) -> AppResult<()> {
    let clip = match clips {
        Some(clips) => clips(at_ms).await?,
        None => None,
    };
    match &clip {
        Some(clip) => capture_jpeg_at(&clip.path, out, clip.at_ms, crop).await,
        None => capture_jpeg_at(video, out, at_ms, crop).await,
    }
}

/// 移动端（Android / iOS）：用原生低分辨率亮度抽帧 + 共享换页检测算法提取课件页，
/// 再为每页用原生截帧落地一张全分辨率图。无 ffmpeg。
/// Android 分段报告进度；黑边裁剪在移动端不生效。`clips` 见桌面端那一份。
#[cfg(any(target_os = "android", target_os = "ios"))]
pub async fn extract_slides(
    video: &Path,
    out_dir: &Path,
    options: ExtractOptions,
    clips: Option<Clips<'_>>,
    cancel: &AtomicBool,
    on_progress: &mut (dyn FnMut(ExtractProgress) + Send),
) -> AppResult<Vec<SlideFrame>> {
    let slides_dir = out_dir.join("slides");
    let _ = std::fs::remove_dir_all(&slides_dir);
    std::fs::create_dir_all(&slides_dir)?;

    let (blocks, interval_ms) = sample_mobile_luma_frames(video, cancel, on_progress).await?;
    if cancel.load(Ordering::SeqCst) {
        return Err(cancelled());
    }
    if blocks.is_empty() {
        let fallback = slides_dir.join("0001.jpg");
        capture_page(video, clips, &fallback, 0, None).await?;
        return Ok(vec![SlideFrame {
            page_no: 0,
            image_path: fallback.to_string_lossy().to_string(),
            start_ms: 0,
            capture_ms: 0,
        }]);
    }

    let block_delta = options
        .block_delta
        .unwrap_or_else(|| noise_threshold(&blocks));
    let pages = detect_block_pages(&blocks, block_delta);
    let total = pages.len();
    let mut captured = Vec::with_capacity(total);
    let mut first_error = None;
    for (page, spec) in pages.iter().enumerate() {
        if cancel.load(Ordering::SeqCst) {
            return Err(cancelled());
        }
        let start_ms = spec.start_index as i64 * interval_ms;
        let capture_ms = spec.capture_index as i64 * interval_ms;
        let image = slides_dir.join(format!("{:04}.jpg", page + 1));
        match capture_page(video, clips, &image, capture_ms, None).await {
            Ok(()) => captured.push(SlideFrame {
                page_no: page as i64,
                image_path: image.to_string_lossy().to_string(),
                start_ms,
                capture_ms,
            }),
            Err(error) => {
                tracing::warn!(page_no = page, %error, "移动端课件页截图失败，跳过这一页");
                if first_error.is_none() {
                    first_error = Some(error);
                }
            }
        }
        on_progress(ExtractProgress::capture(page + 1, total));
    }
    keep_captured(captured, total, first_error)
}

/// 抽课件页：降采样灰度帧 → 分块变化比例找换页点 → 为每页截一张全分辨率图。
/// 视频自带黑边（`options.crop`）会在采样与截图两处都先裁掉：黑块永远不变，
/// 留着既稀释换页判定、也让存下来的课件图带着黑边。
/// `clips` 给了就只从 `video` 里找换页，每页的图从它给的那一小段里截（在线看的讲次：`video` 是
/// 最小的一路，图要清楚的）。
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub async fn extract_slides(
    video: &Path,
    out_dir: &Path,
    options: ExtractOptions,
    clips: Option<Clips<'_>>,
    cancel: &AtomicBool,
    on_progress: &mut (dyn FnMut(ExtractProgress) + Send),
) -> AppResult<Vec<SlideFrame>> {
    let slides_dir = out_dir.join("slides");
    // 清掉旧图，避免页数变少时残留上次的多余图片。
    let _ = std::fs::remove_dir_all(&slides_dir);
    std::fs::create_dir_all(&slides_dir)?;

    let total_hint = options
        .duration_ms
        .filter(|ms| *ms > 0)
        .map(|ms| (ms / SAMPLE_INTERVAL_MS) as usize)
        .unwrap_or(0);
    let crop = crop_filter(options.crop);
    let blocks = sample_video(video, crop.as_deref(), total_hint, cancel, on_progress).await?;
    if blocks.is_empty() {
        let fallback = slides_dir.join("0001.jpg");
        capture_page(video, clips, &fallback, 0, crop.as_deref()).await?;
        return Ok(vec![SlideFrame {
            page_no: 0,
            image_path: fallback.to_string_lossy().to_string(),
            start_ms: 0,
            capture_ms: 0,
        }]);
    }

    let block_delta = options
        .block_delta
        .unwrap_or_else(|| noise_threshold(&blocks));
    let pages = detect_block_pages(&blocks, block_delta);

    // 页号/文件名/截图时间点先算好，截图本身只是各自独立的 I/O，因此可以并发而不动页序。
    // 截的是稳定后那一帧，而 start_ms 仍是这一页出现的时刻（点缩略图要跳到讲它的开头）。
    let planned: Vec<SlideFrame> = pages
        .iter()
        .enumerate()
        .map(|(page, spec)| {
            let image = slides_dir.join(format!("{:04}.jpg", page + 1));
            SlideFrame {
                page_no: page as i64,
                image_path: image.to_string_lossy().to_string(),
                start_ms: spec.start_index as i64 * SAMPLE_INTERVAL_MS,
                capture_ms: capture_at_ms(spec.capture_index),
            }
        })
        .collect();

    let total = planned.len();
    let mut done = 0;
    let mut captured: Vec<SlideFrame> = Vec::with_capacity(total);
    let mut first_error: Option<AppError> = None;
    for chunk in planned.chunks(CAPTURE_CONCURRENCY) {
        if cancel.load(Ordering::SeqCst) {
            return Err(cancelled());
        }
        let shots = chunk.iter().map(|frame| {
            capture_page(
                video,
                clips,
                Path::new(&frame.image_path),
                frame.capture_ms,
                crop.as_deref(),
            )
        });
        // 单页截失败不再让整次提取作废。走到这里，通读整段视频的采样已经跑完了——
        // 那是整个流程的时间大头，为了一帧坏图把它连同其余几十页一起扔掉，代价完全
        // 不成比例。缺页是看得见的：页号会断在那里，用户知道少了哪一张。
        for (result, frame) in futures_util::future::join_all(shots)
            .await
            .into_iter()
            .zip(chunk)
        {
            match result {
                Ok(()) => captured.push(frame.clone()),
                Err(error) => {
                    tracing::warn!(page_no = frame.page_no, %error, "课件页截图失败，跳过这一页");
                    if first_error.is_none() {
                        first_error = Some(error);
                    }
                }
            }
        }
        done += chunk.len();
        on_progress(ExtractProgress::capture(done, total));
        // 开头几页都取不到：多半是网断了、B 站不给了，不把几十页一张张试过去。
        if clips.is_some() && captured.is_empty() {
            break;
        }
    }
    keep_captured(captured, total, first_error)
}

/// 照着同步来的一页（从别的设备来，没带图）从本机的视频里再截一张同样的。
/// `crop` 是那台设备截图时裁掉的黑边：图要和记着的一样，手写批注才对得上。
pub async fn recapture_page(
    video: &Path,
    out: &Path,
    at_ms: i64,
    crop: Option<CropInsets>,
) -> AppResult<()> {
    // 先写临时名：截到一半的图不能被当成截好了。
    let partial = out.with_extension("part.jpg");
    let _ = std::fs::remove_file(&partial);
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let captured = capture_jpeg_at(video, &partial, at_ms, crop_filter(crop).as_deref()).await;
    // 移动端的原生截帧不裁黑边，截完自己裁。
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let captured = match capture_jpeg_at(video, &partial, at_ms, None).await {
        Ok(()) => crop_image_file(partial.clone(), crop).await,
        Err(error) => Err(error),
    };
    if let Err(error) = captured {
        let _ = std::fs::remove_file(&partial);
        return Err(error);
    }
    // 时刻落在片尾之后时 ffmpeg 不报错、也不出图。
    if !partial.is_file() {
        return Err(AppError::Pipeline(format!("{at_ms} 毫秒处截不到画面")));
    }
    std::fs::rename(&partial, out)?;
    Ok(())
}

/// 按四边占比裁一张 JPEG，写回原处。
#[cfg(any(target_os = "android", target_os = "ios", test))]
async fn crop_image_file(path: PathBuf, crop: Option<CropInsets>) -> AppResult<()> {
    let Some(crop) = crop else {
        return Ok(());
    };
    tokio::task::spawn_blocking(move || -> AppResult<()> {
        let failed = |error: image::ImageError| AppError::Pipeline(format!("裁课件图：{error}"));
        let picture = image::open(&path).map_err(failed)?;
        let (width, height) = (picture.width() as f64, picture.height() as f64);
        let x = (width * crop.left).round() as u32;
        let y = (height * crop.top).round() as u32;
        let w = (width * (1.0 - crop.left - crop.right)).round().max(1.0) as u32;
        let h = (height * (1.0 - crop.top - crop.bottom)).round().max(1.0) as u32;
        let mut bytes = Vec::new();
        picture
            .crop_imm(x, y, w, h)
            .write_with_encoder(image::codecs::jpeg::JpegEncoder::new_with_quality(
                &mut bytes, 92,
            ))
            .map_err(failed)?;
        std::fs::write(&path, bytes)?;
        Ok(())
    })
    .await
    .map_err(|error| AppError::Other(error.to_string()))?
}

/// 截图收尾：留下成功的页，大面积失败则整次作废。
///
/// 「零星缺页」和「基本上全废了」是两回事。少一两页是可以交付的——页号会断在那里，
/// 用户看得见。但过半都截不出来通常是系统性问题（磁盘满、文件损坏、ffmpeg 没了），
/// 这时候交一份残缺课件只会让人以为提取成功了。
fn keep_captured(
    captured: Vec<SlideFrame>,
    total: usize,
    first_error: Option<AppError>,
) -> AppResult<Vec<SlideFrame>> {
    if captured.len() * 2 >= total {
        return Ok(captured);
    }
    let cause = first_error
        .map(|error| error.to_string())
        .unwrap_or_else(|| "未知原因".into());
    Err(AppError::Pipeline(format!(
        "课件页截图大多失败：{total} 页里只成功 {}。首个错误：{cause}",
        captured.len()
    )))
}

/// `crop` 是截图时真正裁掉的黑边（见 [`applied_crop`]），一讲的课件页都是同一份。
pub async fn store_slides(
    db: &Db,
    video_id: &str,
    frames: &[SlideFrame],
    crop: Option<CropInsets>,
) -> AppResult<usize> {
    let mut tx = db.begin_write().await?;
    sqlx::query("DELETE FROM slides WHERE video_id=?")
        .bind(video_id)
        .execute(&mut *tx)
        .await?;
    for (idx, f) in frames.iter().enumerate() {
        let end_ms = frames.get(idx + 1).map(|n| n.start_ms);
        sqlx::query(
            "INSERT INTO slides(video_id,image_path,start_ms,end_ms,page_no,capture_ms,
                                crop_top,crop_right,crop_bottom,crop_left)
             VALUES (?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(video_id)
        .bind(&f.image_path)
        .bind(f.start_ms)
        .bind(end_ms)
        .bind(f.page_no)
        .bind(f.capture_ms)
        .bind(crop.map(|c| c.top))
        .bind(crop.map(|c| c.right))
        .bind(crop.map(|c| c.bottom))
        .bind(crop.map(|c| c.left))
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(frames.len())
}

/// 取视频首帧作为封面，缓存到 data_dir/cover.jpg；已存在则直接返回。
pub async fn ensure_cover(video: &Path, data_dir: &Path) -> AppResult<PathBuf> {
    std::fs::create_dir_all(data_dir)?;
    let cover = data_dir.join("cover.jpg");
    if cover.is_file() {
        return Ok(cover);
    }
    // 同一个视频的封面只截一次：课程页、课桌、工作台可能同时来要。
    let lock = cover_lock(&cover);
    let _same_video = lock.lock().await;
    if cover.is_file() {
        return Ok(cover);
    }
    // 截帧是一个 ffmpeg 进程。刚导入几百个视频的课程一打开，每张卡片都来要封面，
    // 不限流就是几百个进程同时起，整台机器卡住；排队一个个来，看得见的几张很快就有。
    let captured = async {
        let _slot = cover_slots().acquire().await;
        // 先截到临时文件再改名：另一个请求不会读到写了一半的图。
        let partial = data_dir.join("cover.part.jpg");
        // 取第 1 秒，避开纯黑片头；极短视频则回退到首帧。
        if capture_jpeg_at(video, &partial, 1000, None).await.is_err() {
            capture_jpeg_at(video, &partial, 0, None).await?;
        }
        std::fs::rename(&partial, &cover)?;
        AppResult::Ok(())
    }
    .await;
    forget_cover_lock(&cover);
    captured.map(|()| cover)
}

/// 同时截几张封面。
fn cover_slots() -> &'static tokio::sync::Semaphore {
    static SLOTS: std::sync::OnceLock<tokio::sync::Semaphore> = std::sync::OnceLock::new();
    SLOTS.get_or_init(|| {
        let cpus = std::thread::available_parallelism().map_or(2, |n| n.get());
        tokio::sync::Semaphore::new((cpus / 2).clamp(1, 4))
    })
}

type CoverLocks =
    std::sync::Mutex<std::collections::HashMap<PathBuf, std::sync::Arc<tokio::sync::Mutex<()>>>>;

fn cover_locks() -> &'static CoverLocks {
    static LOCKS: std::sync::OnceLock<CoverLocks> = std::sync::OnceLock::new();
    LOCKS.get_or_init(Default::default)
}

fn cover_lock(cover: &Path) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    let mut locks = cover_locks().lock().unwrap_or_else(|e| e.into_inner());
    locks.entry(cover.to_path_buf()).or_default().clone()
}

/// 截好了就不用再排队：等着的那几个会看到文件已经在了。
fn forget_cover_lock(cover: &Path) {
    let mut locks = cover_locks().lock().unwrap_or_else(|e| e.into_inner());
    locks.remove(cover);
}

/// 在 at_ms 处截一帧到 screenshots/，返回落地路径。
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub async fn capture_frame(video: &Path, out_dir: &Path, at_ms: i64) -> AppResult<PathBuf> {
    let shots_dir = out_dir.join("screenshots");
    std::fs::create_dir_all(&shots_dir)?;
    let out = shots_dir.join(format!("{at_ms}.jpg"));
    capture_jpeg_at(video, &out, at_ms, None).await?;
    Ok(out)
}

/// 移动端（Android / iOS）：用原生截帧落地截图，无 ffmpeg。
#[cfg(any(target_os = "android", target_os = "ios"))]
pub async fn capture_frame(video: &Path, out_dir: &Path, at_ms: i64) -> AppResult<PathBuf> {
    let shots_dir = out_dir.join("screenshots");
    std::fs::create_dir_all(&shots_dir)?;
    let out = shots_dir.join(format!("{at_ms}.jpg"));
    capture_jpeg_at(video, &out, at_ms, None).await?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[test]
    fn slide_screenshots_are_taken_mid_sample_not_at_its_start() {
        // 第 129 个采样帧（1 fps）已经是新的一页，但 129.000 秒那一帧可能还是旧页。
        assert_eq!(capture_at_ms(0), 500);
        assert_eq!(capture_at_ms(129), 129_500);
    }
    use crate::pipeline::crop_detect::NO_CROP;
    use std::process::Command as StdCommand;
    use tempfile::tempdir;

    fn solid(value: u8) -> Vec<u8> {
        vec![value; SAMPLE_W * SAMPLE_H]
    }

    /// 一张"有内容"的页：左半 base、右半 base+90，块均值极差够大，不会被当成纯色。
    fn page(base: u8) -> Vec<u8> {
        let mut frame = vec![base; SAMPLE_W * SAMPLE_H];
        for y in 0..SAMPLE_H {
            for x in SAMPLE_W / 2..SAMPLE_W {
                frame[y * SAMPLE_W + x] = base.saturating_add(90);
            }
        }
        frame
    }

    /// 在一页上改动左上角 bx×by 个块。2×2 用来模拟讲师摄像头/鼠标那种局部动静，
    /// 4×6（24/144 ≈ 17%）用来模拟"还在动但不算换页"的动画。
    fn with_blocks(frame: &[u8], bx: usize, by: usize, value: u8) -> Vec<u8> {
        let mut out = frame.to_vec();
        for y in 0..BLOCK * by {
            for x in 0..BLOCK * bx {
                out[y * SAMPLE_W + x] = value;
            }
        }
        out
    }

    fn with_corner(frame: &[u8], value: u8) -> Vec<u8> {
        with_blocks(frame, 2, 2, value)
    }

    fn starts_of(pages: &[SlidePage]) -> Vec<usize> {
        pages.iter().map(|p| p.start_index).collect()
    }

    #[test]
    fn android_sums_reproduce_the_same_block_means() {
        let pixels: Vec<u8> = (0..SAMPLE_W * SAMPLE_H).map(|i| (i % 251) as u8).collect();
        let expected = block_means(&pixels);
        let bytes: Vec<u8> = expected
            .iter()
            .flat_map(|v| ((v * 64.0) as u16).to_le_bytes())
            .collect();
        assert_eq!(bytes.len(), 288);
        assert_eq!(android_block_means(&bytes).unwrap(), expected);
        assert!(android_block_means(&bytes[1..]).is_err());
    }

    #[test]
    fn luminance_uses_rec709_weights() {
        // 纯绿权重最大。
        let green = luminance_frame(&[0, 255, 0]);
        assert_eq!(green[0], (0.7152_f64 * 255.0).round() as u8);
    }

    #[test]
    fn changed_ratio_counts_only_blocks_over_delta() {
        let a = block_means(&page(40));
        assert_eq!(a.len(), BLOCK_COUNT);
        assert_eq!(changed_ratio(&a, &a, 8.0), 0.0);
        // 左上 2×2 块变了：4/144，远低于换页所需比例。
        let corner = block_means(&with_corner(&page(40), 220));
        let ratio = changed_ratio(&a, &corner, 8.0);
        assert!(
            (ratio - 4.0 / BLOCK_COUNT as f64).abs() < 1e-9,
            "got {ratio}"
        );
        assert!(ratio < CHANGE_RATIO);
        // 整屏换页：所有块都变。
        assert_eq!(changed_ratio(&a, &block_means(&page(140)), 8.0), 1.0);
    }

    #[test]
    fn local_motion_does_not_make_a_new_page() {
        // 一页讲义 + 角落里有人在动：此前整屏 RMS 一超阈值就成新页，现在只动 4 块不算。
        let base = page(40);
        let frames = vec![
            base.clone(),
            with_corner(&base, 200),
            with_corner(&base, 60),
            base.clone(),
        ];
        assert_eq!(starts_of(&detect_slide_pages(&frames, 8.0)), vec![0]);
    }

    #[test]
    fn detects_each_distinct_page_once() {
        // 三张明显不同的页，中间各夹一张"稳定后的同页"——不应重复计数。
        let frames = vec![
            page(10),
            page(10),
            page(120),
            page(120),
            page(160),
            page(160),
        ];
        assert_eq!(starts_of(&detect_slide_pages(&frames, 8.0)), vec![0, 2, 4]);
    }

    #[test]
    fn skips_blank_intro_frames() {
        // 黑屏片头不该占第一页：第一页从有内容的那一帧开始。
        let frames = vec![solid(0), solid(0), page(90), page(90)];
        assert_eq!(starts_of(&detect_slide_pages(&frames, 8.0)), vec![2]);
    }

    #[test]
    fn drops_pages_that_do_not_stay_long_enough() {
        // 第 2 帧是转场中间态（只停留 1 帧），应被丢掉，只留前后两页。
        let frames = vec![page(20), page(20), page(200), page(90), page(90), page(90)];
        assert_eq!(starts_of(&detect_slide_pages(&frames, 8.0)), vec![0, 3]);
    }

    #[test]
    fn captures_the_frame_after_the_animation_settles() {
        // 换页后还有一帧在动（约 17% 的块，够"不稳定"但不够"新的一页"）：
        // 截图取稳定后的那一帧，start_index 仍是换页那一刻。
        let frames = vec![
            page(20),
            page(20),
            page(120),
            with_blocks(&page(120), 4, 6, 255),
            page(120),
            page(120),
        ];
        let pages = detect_slide_pages(&frames, 8.0);
        assert_eq!(starts_of(&pages), vec![0, 2]);
        assert_eq!(pages[1].start_index, 2);
        assert_eq!(pages[1].capture_index, 4);
    }

    /// 白底黑字的幻灯片：每行字是 (块行, 起始块列, 块数, 亮度)，其余是白底。
    fn text_slide(lines: &[(usize, usize, usize, u8)]) -> Vec<u8> {
        let mut frame = solid(250);
        for &(row, from, count, value) in lines {
            for y in row * BLOCK..(row + 1) * BLOCK {
                for x in from * BLOCK..(from + count) * BLOCK {
                    frame[y * SAMPLE_W + x] = value;
                }
            }
        }
        frame
    }

    fn held(frame: &[u8], seconds: usize) -> Vec<Vec<u8>> {
        vec![frame.to_vec(); seconds]
    }

    #[test]
    fn a_still_slide_that_only_changes_its_text_is_a_new_page() {
        // 「一、牛顿第一定律 / 惯性：…」换成「二、牛顿第二定律 / F = ma …」：标题里变了
        // 两个字，下一行整行换了。一共只动十来块（不到一成），此前一直被当成同一页。
        let first = text_slide(&[(3, 2, 8, 120), (5, 2, 10, 140)]);
        let second = text_slide(&[(3, 2, 2, 90), (3, 4, 6, 120), (5, 2, 7, 170)]);
        let frames = [held(&first, 6), held(&second, 6)].concat();
        assert!(changed_ratio(&block_means(&first), &block_means(&second), 8.0) < CHANGE_RATIO);
        assert_eq!(starts_of(&detect_slide_pages(&frames, 8.0)), vec![0, 6]);
    }

    #[test]
    fn lines_appearing_one_by_one_stay_on_one_page() {
        // 逐行出现的动画只是在空白处添字，原有的字一个没动：还是同一页。
        let title = text_slide(&[(3, 2, 8, 120)]);
        let one_line = text_slide(&[(3, 2, 8, 120), (5, 2, 10, 140)]);
        let two_lines = text_slide(&[(3, 2, 8, 120), (5, 2, 10, 140), (7, 2, 9, 140)]);
        let frames = [held(&title, 4), held(&one_line, 4), held(&two_lines, 4)].concat();
        assert_eq!(starts_of(&detect_slide_pages(&frames, 8.0)), vec![0]);
    }

    #[test]
    fn a_cursor_parked_over_the_text_is_not_a_new_page() {
        let slide = text_slide(&[(3, 2, 8, 120), (5, 2, 10, 140)]);
        let mut cursor = slide.clone();
        // 鼠标停在第一行字上：盖住两块。
        for y in 3 * BLOCK..4 * BLOCK {
            for x in 4 * BLOCK..6 * BLOCK {
                cursor[y * SAMPLE_W + x] = 0;
            }
        }
        let frames = [held(&slide, 5), held(&cursor, 5)].concat();
        assert_eq!(starts_of(&detect_slide_pages(&frames, 8.0)), vec![0]);
    }

    #[test]
    fn small_changes_count_only_in_a_still_video() {
        // 讲师小窗一直在动的视频：偶尔停住两秒、换了个姿势，也只是几块的变化，
        // 不能每停一下就截一页。这类视频仍只认大半屏的换页。
        let slide = text_slide(&[(3, 2, 8, 120), (5, 2, 10, 140)]);
        let presenter = |pose: u8| with_blocks(&slide, 3, 2, pose);
        let mut frames = Vec::new();
        for pose in [40, 90, 40, 90, 40, 90, 40, 90] {
            frames.push(presenter(pose));
        }
        frames.extend(held(&presenter(160), 2));
        for pose in [40, 90, 40, 90, 40, 90] {
            frames.push(presenter(pose));
        }
        assert_eq!(starts_of(&detect_slide_pages(&frames, 8.0)), vec![0]);
    }

    #[test]
    fn steady_content_yields_single_page() {
        let frames = vec![page(200), page(200), page(200)];
        let delta = dynamic_block_delta(&frames);
        assert_eq!(starts_of(&detect_slide_pages(&frames, delta)), vec![0]);
    }

    #[test]
    fn dynamic_block_delta_floors_for_static_video_and_rises_with_noise() {
        let still = vec![page(128), page(128), page(128)];
        assert_eq!(dynamic_block_delta(&still), BLOCK_DELTA_MIN);
        // 每帧整屏抖动 ±6 的噪声视频：门槛抬高，不再把噪声当换页。
        let noisy = vec![page(100), page(106), page(100), page(106)];
        assert!(dynamic_block_delta(&noisy) > BLOCK_DELTA_MIN);
        assert!(dynamic_block_delta(&noisy) <= BLOCK_DELTA_MAX);
    }

    #[test]
    fn applied_crop_records_only_what_the_filter_really_cuts() {
        assert_eq!(applied_crop(None), None);
        assert_eq!(applied_crop(Some(NO_CROP)), None);
        let bars = CropInsets {
            top: 0.12,
            right: 0.0,
            bottom: 0.12,
            left: 0.0,
        };
        assert_eq!(applied_crop(Some(bars)), Some(bars));
        let absurd = CropInsets { top: 0.95, ..bars };
        assert_eq!(applied_crop(Some(absurd)), None);
    }

    #[test]
    fn crop_filter_skips_no_crop_and_absurd_insets() {
        assert_eq!(crop_filter(None), None);
        assert_eq!(crop_filter(Some(NO_CROP)), None);
        // 上下各 10% 的信箱黑边。
        let letterbox = CropInsets {
            top: 0.1,
            right: 0.0,
            bottom: 0.1,
            left: 0.0,
        };
        assert_eq!(
            crop_filter(Some(letterbox)).unwrap(),
            "crop=iw*1.0000:ih*0.8000:iw*0.0000:ih*0.1000"
        );
        // 探测异常/脏数据把画面裁没了，宁可不裁。
        let absurd = CropInsets {
            top: 0.6,
            right: 0.0,
            bottom: 0.6,
            left: 0.0,
        };
        assert_eq!(crop_filter(Some(absurd)), None);
        let nan = CropInsets {
            top: f64::NAN,
            right: 0.0,
            bottom: 0.0,
            left: 0.0,
        };
        assert_eq!(crop_filter(Some(nan)), None);
    }

    fn frame_at(page_no: i64) -> SlideFrame {
        SlideFrame {
            page_no,
            image_path: format!("{page_no}.jpg"),
            start_ms: page_no * 1000,
            capture_ms: page_no * 1000 + 500,
        }
    }

    #[tokio::test]
    async fn a_phone_crops_the_black_bars_off_its_own_shot() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("shot.jpg");
        image::RgbImage::from_fn(200, 100, |x, _| {
            image::Rgb(if (50..150).contains(&x) {
                [250, 250, 250]
            } else {
                [0, 0, 0]
            })
        })
        .save(&path)
        .unwrap();
        let bars = CropInsets {
            top: 0.0,
            right: 0.25,
            bottom: 0.0,
            left: 0.25,
        };
        crop_image_file(path.clone(), Some(bars)).await.unwrap();
        let cropped = image::open(&path).unwrap().to_rgb8();
        assert_eq!(cropped.dimensions(), (100, 100));
        assert!(cropped.get_pixel(50, 50).0[0] > 200);
    }

    #[test]
    fn one_bad_frame_no_longer_throws_away_the_whole_extraction() {
        // 走到截图这一步时，通读整段视频的采样已经跑完了——那是整个流程的时间大头。
        // 为了一帧坏图把它连同其余几十页一起扔掉，代价完全不成比例。
        let kept: Vec<SlideFrame> = (0..39).map(frame_at).collect();
        let out = keep_captured(kept, 40, Some(AppError::Pipeline("坏帧".into()))).unwrap();

        assert_eq!(out.len(), 39);
        // 页号保持原样，不重新编号：断掉的那个号就是「这里少了一页」的告示。
        assert_eq!(out[38].page_no, 38);
    }

    #[test]
    fn a_mostly_failed_capture_is_still_a_failure() {
        // 过半截不出来多半是系统性问题（磁盘满、文件坏了）。这时候交半份课件出去，
        // 用户只会以为提取成功了。
        let kept: Vec<SlideFrame> = (0..4).map(frame_at).collect();
        let error = keep_captured(kept, 40, Some(AppError::Pipeline("磁盘已满".into())))
            .unwrap_err()
            .to_string();

        assert!(error.contains("40 页里只成功 4"));
        assert!(error.contains("磁盘已满"), "得说清是什么原因");
    }

    #[test]
    fn exactly_half_captured_is_still_delivered() {
        // 边界：一半算够。再往下才是「基本上全废了」。
        let kept: Vec<SlideFrame> = (0..5).map(frame_at).collect();
        assert_eq!(keep_captured(kept, 10, None).unwrap().len(), 5);
    }

    #[test]
    fn all_blank_video_still_yields_one_page() {
        let frames = vec![solid(0), solid(0), solid(0)];
        assert_eq!(starts_of(&detect_slide_pages(&frames, 8.0)), vec![0]);
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[tokio::test]
    async fn segmented_sampling_matches_continuous_sampling_across_boundaries() {
        if which::which("ffmpeg").is_err() {
            return;
        }
        let dir = tempdir().unwrap();
        let video = dir.path().join("segments.mp4");
        assert!(StdCommand::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=160x90:rate=25:duration=11",
                "-g",
                "47"
            ])
            .arg(&video)
            .status()
            .unwrap()
            .success());
        let cancel = AtomicBool::new(false);
        let full = sample_range(&video, None, SampleRange::default(), &cancel, &mut |_| {})
            .await
            .unwrap();
        let mut done = 0;
        // 片长少估一秒，且分段边界不在关键帧上。末段仍应完整。
        let parts = sample_in_segments(&video, None, 10, 4, &cancel, &mut |p| {
            assert!(p.done >= done);
            done = p.done;
        })
        .await
        .unwrap();
        assert_eq!(done, 11);
        assert_eq!(full.len(), parts.len());
        for (i, (a, b)) in full.iter().zip(&parts).enumerate() {
            assert_eq!(a, b, "frame {i}");
        }
    }

    #[tokio::test]
    async fn extracts_slides_from_color_changes() {
        if which::which("ffmpeg").is_err() {
            eprintln!("skipping: no ffmpeg");
            return;
        }
        let dir = tempdir().unwrap();
        let video = dir.path().join("in.mp4");
        // 每段左半边画成白块：纯色帧会被当作转场/黑屏跳过，讲义总是有明暗结构的。
        let gen = StdCommand::new("ffmpeg")
            .args([
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=red:s=160x90:d=2",
                "-f",
                "lavfi",
                "-i",
                "color=c=green:s=160x90:d=2",
                "-f",
                "lavfi",
                "-i",
                "color=c=blue:s=160x90:d=2",
                "-filter_complex",
                "[0:v]drawbox=w=80:h=90:color=white:t=fill[a];\
                 [1:v]drawbox=w=80:h=90:color=white:t=fill[b];\
                 [2:v]drawbox=w=80:h=90:color=white:t=fill[c];\
                 [a][b][c]concat=n=3:v=1:a=0",
            ])
            .arg(&video)
            .output()
            .expect("ffmpeg gen");
        assert!(gen.status.success(), "gen failed: {gen:?}");

        let mut events: Vec<ExtractProgress> = Vec::new();
        let frames = extract_slides(
            &video,
            dir.path(),
            ExtractOptions {
                duration_ms: Some(6_000),
                ..Default::default()
            },
            None,
            &AtomicBool::new(false),
            &mut |progress| events.push(progress),
        )
        .await
        .unwrap();
        // 红/绿/蓝三段，应至少抽出多于一页且每页图片落地。
        assert!(
            frames.len() >= 2,
            "expected multiple pages, got {}",
            frames.len()
        );
        assert!(Path::new(&frames[0].image_path).is_file());
        // 两个阶段都要报进度，截图阶段的总数等于页数（前端据此显示 i/n）。
        assert!(events.iter().any(|e| e.phase == "sample"));
        let last = events.last().expect("progress events");
        assert_eq!(last.phase, "capture");
        assert_eq!(last.done, frames.len());
        assert_eq!(last.total, frames.len());

        let dbdir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dbdir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let vrow = crate::commands::videos::add_local_video(&db, &course.id, video.clone(), None)
            .await
            .unwrap();
        let bars = CropInsets {
            top: 0.1,
            right: 0.0,
            bottom: 0.1,
            left: 0.0,
        };
        let n = store_slides(&db, &vrow.id, &frames, Some(bars))
            .await
            .unwrap();
        assert_eq!(n, frames.len());
        // 每页记下截图时裁掉的黑边，手写批注按它换算坐标。
        let crops: Vec<(Option<f64>, Option<f64>)> =
            sqlx::query_as("SELECT crop_top, crop_left FROM slides WHERE video_id=?")
                .bind(&vrow.id)
                .fetch_all(&db.pool)
                .await
                .unwrap();
        assert!(crops.iter().all(|crop| *crop == (Some(0.1), Some(0.0))));
    }

    #[tokio::test]
    async fn extracts_fallback_single_page_when_static() {
        if which::which("ffmpeg").is_err() {
            eprintln!("skipping: no ffmpeg");
            return;
        }
        let dir = tempdir().unwrap();
        let video = dir.path().join("steady.mp4");
        let gen = StdCommand::new("ffmpeg")
            .args([
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=white:s=160x90:d=3",
                "-vf",
                "drawbox=w=80:h=90:color=black:t=fill",
            ])
            .arg(&video)
            .output()
            .expect("ffmpeg gen");
        assert!(gen.status.success(), "gen failed: {gen:?}");

        let frames = extract_slides(
            &video,
            dir.path(),
            ExtractOptions::default(),
            None,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].start_ms, 0);
        assert!(Path::new(&frames[0].image_path).is_file());
    }

    /// 用 ffprobe 读一张图的尺寸，验证黑边是不是真被裁掉了。
    fn image_dims(path: &Path) -> (i64, i64) {
        let out = StdCommand::new("ffprobe")
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=width,height",
                "-of",
                "csv=p=0",
            ])
            .arg(path)
            .output()
            .expect("ffprobe");
        let text = String::from_utf8_lossy(&out.stdout);
        let mut parts = text.trim().split(',');
        let width = parts.next().unwrap().parse().unwrap();
        let height = parts.next().unwrap().parse().unwrap();
        (width, height)
    }

    #[tokio::test]
    async fn crops_black_bars_out_of_the_saved_slide_images() {
        if which::which("ffmpeg").is_err() || which::which("ffprobe").is_err() {
            eprintln!("skipping: no ffmpeg/ffprobe");
            return;
        }
        let dir = tempdir().unwrap();
        let video = dir.path().join("letterbox.mp4");
        // 上下各 18/90 的黑边，内容在中间 54 高的带子里；换页时白块从左半移到右半。
        let band = |x: i64| format!("drawbox=x={x}:y=18:w=80:h=54:color=white:t=fill");
        let gen = StdCommand::new("ffmpeg")
            .args([
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=160x90:d=2",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=160x90:d=2",
                "-filter_complex",
                &format!(
                    "[0:v]{}[a];[1:v]{}[b];[a][b]concat=n=2:v=1:a=0",
                    band(0),
                    band(80)
                ),
            ])
            .arg(&video)
            .output()
            .expect("ffmpeg gen");
        assert!(gen.status.success(), "gen failed: {gen:?}");

        let insets = CropInsets {
            top: 0.2,
            right: 0.0,
            bottom: 0.2,
            left: 0.0,
        };
        let cropped = extract_slides(
            &video,
            &dir.path().join("cropped"),
            ExtractOptions {
                crop: Some(insets),
                ..Default::default()
            },
            None,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .unwrap();
        assert!(cropped.len() >= 2, "got {} pages", cropped.len());
        // 存下来的课件图不该再带黑边：90 高裁掉上下各 20% 剩 54。
        assert_eq!(image_dims(Path::new(&cropped[0].image_path)), (160, 54));

        // 不裁时仍是整幅，两者的差别就是这次改动。
        let whole = extract_slides(
            &video,
            &dir.path().join("whole"),
            ExtractOptions::default(),
            None,
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .unwrap();
        assert_eq!(image_dims(Path::new(&whole[0].image_path)), (160, 90));
    }

    #[tokio::test]
    async fn extraction_stops_when_cancelled() {
        if which::which("ffmpeg").is_err() {
            eprintln!("skipping: no ffmpeg");
            return;
        }
        let dir = tempdir().unwrap();
        let video = dir.path().join("cancel.mp4");
        let gen = StdCommand::new("ffmpeg")
            .args([
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=white:s=160x90:d=3",
                "-vf",
                "drawbox=w=80:h=90:color=black:t=fill",
            ])
            .arg(&video)
            .output()
            .expect("ffmpeg gen");
        assert!(gen.status.success(), "gen failed: {gen:?}");

        // 已置位的取消标志：采样一开始就该停下，不写任何图。
        let error = extract_slides(
            &video,
            dir.path(),
            ExtractOptions::default(),
            None,
            &AtomicBool::new(true),
            &mut |_| {},
        )
        .await
        .expect_err("cancelled extraction should fail");
        assert!(error.to_string().contains("取消"), "got {error}");
    }

    #[tokio::test]
    async fn store_slides_rolls_back_the_whole_replacement_on_insert_failure() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let video_path = dir.path().join("v.mp4");
        std::fs::write(&video_path, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO slides(video_id,image_path,start_ms,end_ms,page_no)
             VALUES (?,?,?,?,?)",
        )
        .bind(&video.id)
        .bind("old.jpg")
        .bind(0_i64)
        .bind(None::<i64>)
        .bind(0_i64)
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query(
            "CREATE TRIGGER fail_second_slide BEFORE INSERT ON slides
             WHEN NEW.page_no=1 BEGIN SELECT RAISE(ABORT, 'test failure'); END",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        let replacement = vec![
            SlideFrame {
                page_no: 0,
                image_path: "new-1.jpg".into(),
                start_ms: 0,
                capture_ms: 500,
            },
            SlideFrame {
                page_no: 1,
                image_path: "new-2.jpg".into(),
                start_ms: 1_000,
                capture_ms: 1_500,
            },
        ];

        assert!(store_slides(&db, &video.id, &replacement, None)
            .await
            .is_err());
        let paths: Vec<String> =
            sqlx::query_scalar("SELECT image_path FROM slides WHERE video_id=? ORDER BY page_no")
                .bind(&video.id)
                .fetch_all(&db.pool)
                .await
                .unwrap();
        assert_eq!(paths, vec!["old.jpg"]);
    }

    #[tokio::test]
    async fn captures_single_frame() {
        if which::which("ffmpeg").is_err() {
            eprintln!("skipping: no ffmpeg");
            return;
        }
        let dir = tempdir().unwrap();
        let video = dir.path().join("in.mp4");
        let gen = StdCommand::new("ffmpeg")
            .args(["-y", "-f", "lavfi", "-i", "color=c=blue:s=160x90:d=2"])
            .arg(&video)
            .output()
            .expect("gen");
        assert!(gen.status.success());
        let shot = capture_frame(&video, dir.path(), 1000).await.unwrap();
        assert!(shot.is_file());
    }
}
