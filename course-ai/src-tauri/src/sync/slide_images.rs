//! 课件图。同步记录里只有页码、时间和文字（[`crate::sync::slides`]），图按下面的顺序找：
//!
//! 1. 本机有这个视频：照每页记着的截图时刻、裁掉的黑边重新截一张，不花流量；在线看的 B 站讲次
//!    同样这么截，只是每页向 B 站取那几秒；
//! 2. 没有视频：从网盘下。有图的设备打开「上传课件图」才会传。
//!
//! 都是用到时才做（打开课件面板、导出讲义、认课件文字），见 [`ensure`]。
//!
//! 网盘上的布局：
//!
//! ```text
//! <文件夹>/sync-v1/slides/<包>/<内容哈希>.zip   一份装十几 MB 的图，条目是第几页
//! <文件夹>/sync-v1/slides/<包>/manifest.json   都传完才写：有哪几份、各装哪几页
//! ```
//!
//! - **不一张图一个文件**：一讲几十页，坚果云按次数限流。
//! - **包名由这一讲的课件页定**（视频 id、各页的时间、裁边），各台设备从自己库里就算得出来，
//!   重新提取过就是另一个包。开了端到端加密时包名带密钥，所以开加密之前传的明文包不会再被认，
//!   过几天当没人用的清掉。
//! - **每一份按内容起名**：两台设备同时传同一讲，谁也不会盖掉谁的半截，清单指着的那几份总是齐的。
//! - **不放在 `sync-v1/media/` 下**：老版本会把那里没有视频引用的文件夹清掉。

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::commands::online_lecture;
use crate::commands::settings::{get_setting, set_setting};
use crate::commands::videos::Video;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::pipeline::crop_detect::CropInsets;
use crate::pipeline::slides::recapture_page;
use crate::sync::crypt::Sealer;
use crate::sync::remote::{
    media_key, remember_uploaded, uploaded_set, RemoteConfig, SETTING_LAST_SUCCESS,
};
use crate::sync::slides::{crop_of, Crop};
use crate::sync::webdav::WebDav;

pub const SLIDES_DIR: &str = "sync-v1/slides/";
pub const SETTING_UPLOAD_SLIDES: &str = "remote_sync_upload_slides";
const SETTING_SLIDES_ORPHANS: &str = "remote_sync_slides_orphans";

/// 一份装到这么大就另起一份：断了只重传一份，手机上下一份就能先看到前面几页。
const PART_BYTES: u64 = 16 * 1024 * 1024;
/// 比这还大的不下：我们自己传的一份至多是 [`PART_BYTES`] 加一张图。
const MAX_PART_BYTES: u64 = 64 * 1024 * 1024;
/// 一张课件图最大多大。
const MAX_IMAGE_BYTES: u64 = 32 * 1024 * 1024;
/// 包、每一份的名字：24 个十六进制字符。
const NAME_LEN: usize = 24;
/// 没人用的包留多久再删（和视频文件一个规矩）。
const ORPHAN_GRACE_MS: i64 = 7 * 24 * 3600 * 1000;
/// 没记截图时刻的老课件页，按这一页出现后多久去截（短页取正中）。
const GUESS_AFTER_MS: i64 = 3000;
/// 同时截几张。手机的原生截帧一张张来。
const CAPTURE_CONCURRENCY: usize = if cfg!(any(target_os = "android", target_os = "ios")) {
    1
} else {
    4
};

#[derive(Debug, Clone, sqlx::FromRow)]
struct Page {
    id: i64,
    page_no: i64,
    start_ms: i64,
    end_ms: Option<i64>,
    capture_ms: Option<i64>,
    image_path: String,
    crop_top: Option<f64>,
    crop_right: Option<f64>,
    crop_bottom: Option<f64>,
    crop_left: Option<f64>,
}

impl Page {
    fn crop(&self) -> Option<Crop> {
        crop_of(
            self.crop_top,
            self.crop_right,
            self.crop_bottom,
            self.crop_left,
        )
    }

    fn has_image(&self) -> bool {
        !self.image_path.is_empty() && Path::new(&self.image_path).is_file()
    }

    fn capture_at(&self) -> i64 {
        self.capture_ms.unwrap_or_else(|| {
            let half = self
                .end_ms
                .map(|end| (end - self.start_ms).max(0) / 2)
                .unwrap_or(GUESS_AFTER_MS);
            self.start_ms + half.min(GUESS_AFTER_MS)
        })
    }
}

async fn pages_of(db: &Db, video_id: &str) -> AppResult<Vec<Page>> {
    Ok(sqlx::query_as(
        "SELECT id,page_no,start_ms,end_ms,capture_ms,image_path,
                crop_top,crop_right,crop_bottom,crop_left
         FROM slides WHERE video_id=? ORDER BY page_no, start_ms",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?)
}

fn name_of(sealer: Option<&Sealer>, bytes: &[u8]) -> String {
    match sealer {
        Some(sealer) => sealer.part_name(bytes),
        None => {
            let mut name = format!("{:x}", Sha256::digest(bytes));
            name.truncate(NAME_LEN);
            name
        }
    }
}

fn is_name(name: &str) -> bool {
    name.len() == NAME_LEN && name.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn pack_id(sealer: Option<&Sealer>, video_id: &str, pages: &[Page]) -> String {
    let mut text = format!("coursepilot-slides-v1\n{video_id}\n");
    for page in pages {
        // 占比按万分之一取整：经过 JSON 来回一趟，最后一位可能不一样。
        let crop = page
            .crop()
            .unwrap_or_default()
            .map(|side| (side * 10_000.0).round() as i64);
        text.push_str(&format!("{} {} {crop:?}\n", page.page_no, page.start_ms));
    }
    name_of(sealer, text.as_bytes())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Manifest {
    parts: Vec<Part>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Part {
    name: String,
    size: u64,
    /// 装着哪几页（按页码、时间排好以后的下标）。
    pages: Vec<usize>,
}

impl Manifest {
    /// 清单在共享的网盘文件夹里，什么内容都可能有：对不上的当作没有，会被重新上传盖掉。
    fn is_valid(&self) -> bool {
        !self.parts.is_empty()
            && self
                .parts
                .iter()
                .all(|part| is_name(&part.name) && part.size <= MAX_PART_BYTES)
    }
}

/// 网盘上这一讲的图包。开了加密时只认加了密的清单。
async fn read_manifest(dav: &WebDav, pack: &str) -> AppResult<Option<Manifest>> {
    let Some((bytes, sealed)) = dav
        .fetch_optional(&format!("{SLIDES_DIR}{pack}/manifest.json"))
        .await?
    else {
        return Ok(None);
    };
    if dav.sealer().is_some() && !sealed {
        return Ok(None);
    }
    Ok(serde_json::from_slice::<Manifest>(&bytes)
        .ok()
        .filter(Manifest::is_valid))
}

/// 把几张图装成一份（不压缩：JPEG 压不动）。同样的图装出来逐字节一样，断了接着传才认得出。
fn build_part(images: &[(usize, PathBuf)]) -> AppResult<Vec<u8>> {
    let failed = |error: zip::result::ZipError| AppError::Other(format!("打包课件图：{error}"));
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Stored)
        .last_modified_time(zip::DateTime::default());
    for (index, path) in images {
        zip.start_file(format!("{index}.jpg"), options)
            .map_err(failed)?;
        zip.write_all(&std::fs::read(path)?)?;
    }
    Ok(zip.finish().map_err(failed)?.into_inner())
}

/// 从一份里取出要的那几页，写进 `out_dir`。
fn unpack_part(
    bytes: Vec<u8>,
    wanted: &BTreeSet<usize>,
    out_dir: &Path,
) -> AppResult<Vec<(usize, PathBuf)>> {
    let failed = |error: zip::result::ZipError| {
        AppError::Other(format!("网盘上的课件图打不开（{error}），稍后再试"))
    };
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(failed)?;
    std::fs::create_dir_all(out_dir)?;
    let mut images = Vec::new();
    for entry in 0..zip.len() {
        let mut file = zip.by_index(entry).map_err(failed)?;
        // 只认自己写的那种名字，落盘的文件名也从页号来，不用包里的。
        let Some(index) = file
            .name()
            .map_err(failed)?
            .strip_suffix(".jpg")
            .and_then(|stem| stem.parse::<usize>().ok())
            .filter(|index| wanted.contains(index))
        else {
            continue;
        };
        let mut image = Vec::new();
        file.by_ref()
            .take(MAX_IMAGE_BYTES + 1)
            .read_to_end(&mut image)?;
        if image.len() as u64 > MAX_IMAGE_BYTES || !image.starts_with(&[0xff, 0xd8, 0xff]) {
            continue;
        }
        let path = out_dir.join(format!("{:04}.jpg", index + 1));
        std::fs::write(&path, image)?;
        images.push((index, path));
    }
    Ok(images)
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| AppError::Other(error.to_string()))?
}

// ---------------------------------------------------------------------------
// 上传

/// 一讲的图分成几份：按页码顺序装，满 `part_bytes` 就另起一份。
fn split_parts(sizes: &[u64], part_bytes: u64) -> Vec<Vec<usize>> {
    let mut parts: Vec<Vec<usize>> = Vec::new();
    let mut filled = 0;
    for (index, size) in sizes.iter().enumerate() {
        if parts.is_empty() || filled >= part_bytes {
            parts.push(Vec::new());
            filled = 0;
        }
        parts.last_mut().expect("just pushed").push(index);
        filled += size;
    }
    parts
}

/// 传一讲的图包。返回 false：传到一半被叫停（开关关了），传好的几份下次不重传。
async fn upload_pack(
    dav: &WebDav,
    pack: &str,
    images: &[PathBuf],
    part_bytes: u64,
    progress: &(dyn Fn(u64, u64) + Send + Sync),
    keep_going: &(dyn Fn() -> bool + Send + Sync),
) -> AppResult<bool> {
    let sizes = {
        let images = images.to_vec();
        blocking(move || {
            images
                .iter()
                .map(|path| Ok(std::fs::metadata(path)?.len()))
                .collect::<AppResult<Vec<u64>>>()
        })
        .await?
    };
    let total: u64 = sizes.iter().sum();
    let dir = format!("{SLIDES_DIR}{pack}/");
    dav.ensure_dir(&dir).await?;
    let existing = dav.list(&dir).await?.unwrap_or_default();
    let mut manifest = Manifest { parts: Vec::new() };
    let mut sent = 0;
    for pages in split_parts(&sizes, part_bytes) {
        if !keep_going() {
            return Ok(false);
        }
        let chosen: Vec<(usize, PathBuf)> = pages
            .iter()
            .map(|index| (*index, images[*index].clone()))
            .collect();
        let bytes = blocking(move || build_part(&chosen)).await?;
        let (name, size) = (name_of(dav.sealer(), &bytes), bytes.len() as u64);
        let done = existing.iter().any(|entry| {
            entry.name == format!("{name}.zip") && entry.size == Some(dav.stored_len(size))
        });
        if !done {
            dav.put_large(&format!("{dir}{name}.zip"), bytes).await?;
        }
        sent += pages.iter().map(|index| sizes[*index]).sum::<u64>();
        progress(sent, total);
        manifest.parts.push(Part { name, size, pages });
    }
    dav.put(
        &format!("{dir}manifest.json"),
        serde_json::to_vec(&manifest)?,
    )
    .await?;
    Ok(true)
}

/// 本机截好了图、网盘上还没有的，一讲一讲传。返回这一轮传完了几讲。
/// `progress(视频 id, 讲名, 已传, 总共)`；`keep_going()` 为 false 时传完手上这一份就停。
pub async fn upload_pass(
    db: &Db,
    config: &RemoteConfig,
    progress: &(dyn Fn(&str, &str, u64, u64) + Send + Sync),
    keep_going: &(dyn Fn() -> bool + Send + Sync),
) -> AppResult<usize> {
    let dav = config.client()?;
    let key = media_key(config);
    let confirmed = uploaded_set(db, &key).await;
    let videos: Vec<(String, String)> = sqlx::query_as(
        "SELECT id, title FROM videos v WHERE deleted_at IS NULL
           AND EXISTS(SELECT 1 FROM slides s WHERE s.video_id=v.id) ORDER BY created_at",
    )
    .fetch_all(&db.pool)
    .await?;
    let present: HashSet<String> = dav
        .list(SLIDES_DIR)
        .await?
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| entry.is_dir)
        .map(|entry| entry.name)
        .collect();
    let mut uploaded = 0;
    for (video_id, title) in videos {
        if !keep_going() {
            return Ok(uploaded);
        }
        let pages = pages_of(db, &video_id).await?;
        let pack = pack_id(dav.sealer(), &video_id, &pages);
        if present.contains(&pack) && confirmed.contains(&confirmed_name(&pack)) {
            continue;
        }
        // 缺一张都不传：清单一写，别的设备就当这一讲齐了。
        if !pages.iter().all(Page::has_image) {
            continue;
        }
        if !present.contains(&pack) || read_manifest(&dav, &pack).await?.is_none() {
            let images: Vec<PathBuf> = pages
                .iter()
                .map(|page| PathBuf::from(&page.image_path))
                .collect();
            let report = |sent: u64, total: u64| progress(&video_id, &title, sent, total);
            match upload_pack(&dav, &pack, &images, PART_BYTES, &report, keep_going).await {
                Ok(true) => uploaded += 1,
                Ok(false) => return Ok(uploaded),
                // 图正好被重新提取换掉了：跳过这一讲，下一轮再传。
                Err(AppError::Io(error)) => {
                    tracing::warn!(%video_id, %error, "课件图读不出来，这一讲先不传");
                    continue;
                }
                Err(error) => return Err(error),
            }
        }
        remember_uploaded(db, &key, |set| {
            set.insert(confirmed_name(&pack));
        })
        .await;
    }
    if let Err(error) = collect_garbage(db, &dav, &present, &key).await {
        tracing::warn!(%error, "清理网盘上没人用的课件图失败，下次再试");
    }
    Ok(uploaded)
}

/// 「已经确认在网盘上」和视频文件记在同一份里，加个前缀区分。
fn confirmed_name(pack: &str) -> String {
    format!("slides/{pack}")
}

/// 删掉网盘上没有哪一讲再用的图包（重新提取过、视频真删掉了、开加密之前传的明文包）。
/// 和视频文件一样：只在一小时内同步成功过时做，连着 7 天没人用才删。
async fn collect_garbage(
    db: &Db,
    dav: &WebDav,
    present: &HashSet<String>,
    key: &str,
) -> AppResult<usize> {
    let now = chrono::Utc::now().timestamp_millis();
    let last_success: i64 = get_setting(db, SETTING_LAST_SUCCESS)
        .await?
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    if now - last_success > 3600 * 1000 {
        return Ok(0);
    }
    // 回收站里的也算在用：恢复以后还要看。
    let videos: Vec<String> = sqlx::query_scalar("SELECT DISTINCT video_id FROM slides")
        .fetch_all(&db.pool)
        .await?;
    let mut referenced = HashSet::new();
    for video_id in videos {
        let pages = pages_of(db, &video_id).await?;
        referenced.insert(pack_id(dav.sealer(), &video_id, &pages));
    }
    let mut orphans: BTreeMap<String, i64> = get_setting(db, SETTING_SLIDES_ORPHANS)
        .await?
        .and_then(|value| serde_json::from_str(&value).ok())
        .unwrap_or_default();
    let unreferenced = |name: &String| is_name(name) && !referenced.contains(name);
    orphans.retain(|name, _| present.contains(name) && unreferenced(name));
    let mut removed = 0;
    for name in present.iter().filter(|name| unreferenced(name)) {
        let since = *orphans.entry(name.clone()).or_insert(now);
        if now - since >= ORPHAN_GRACE_MS {
            dav.delete(&format!("{SLIDES_DIR}{name}/")).await?;
            orphans.remove(name);
            remember_uploaded(db, key, |set| {
                set.remove(&confirmed_name(name));
            })
            .await;
            removed += 1;
        }
    }
    set_setting(
        db,
        SETTING_SLIDES_ORPHANS,
        &serde_json::to_string(&orphans)?,
    )
    .await?;
    Ok(removed)
}

// ---------------------------------------------------------------------------
// 取图

/// 取完图以后还差什么（课件面板据此说话）。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SlideImages {
    pub total: usize,
    /// 还缺几页的图。
    pub missing: usize,
    pub cloud: CloudImages,
    /// 本机有视频、但没截成的原因。
    pub capture_error: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum CloudImages {
    /// 用不着问网盘（图都在，或者从本机的视频里截到了）。
    Unused,
    /// 没连网盘。
    NotConnected,
    /// 网盘上还没有这一讲的课件图。
    NotUploaded,
    /// 从网盘下了。
    Downloaded,
}

/// 同一讲同时只取一次：后来的等前一次取完，多半就不用再取了。
fn lock_for(video_id: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    let mut locks = LOCKS.get_or_init(Default::default).lock().unwrap();
    locks.retain(|_, lock| Arc::strong_count(lock) > 1);
    locks.entry(video_id.to_string()).or_default().clone()
}

/// 把这一讲缺的课件图补齐：先从本机的视频截，截不了的从网盘下。都在的话只查一遍，很快。
/// `config` 是网盘（没连就是 None）；`progress(补上几页, 要补几页)`。
pub async fn ensure(
    db: &Db,
    config: Option<&RemoteConfig>,
    video_id: &str,
    progress: &(dyn Fn(usize, usize) + Send + Sync),
) -> AppResult<SlideImages> {
    let lock = lock_for(video_id);
    let _guard = lock.lock().await;
    let pages = pages_of(db, video_id).await?;
    let missing: BTreeSet<usize> = (0..pages.len())
        .filter(|index| !pages[*index].has_image())
        .collect();
    let mut outcome = SlideImages {
        total: pages.len(),
        missing: missing.len(),
        cloud: CloudImages::Unused,
        capture_error: None,
    };
    if missing.is_empty() {
        return Ok(outcome);
    }
    let video = crate::commands::videos::get_video(db, video_id).await?;
    let (file_path, data_dir) = (&video.file_path, &video.data_dir);
    if data_dir.is_empty() {
        return Err(AppError::Other("这个视频没有存放图片的文件夹".into()));
    }
    let mut run = Run {
        db,
        video_id,
        pages: &pages,
        out_dir: Path::new(data_dir)
            .join("slide-images")
            .join(uuid::Uuid::new_v4().to_string()),
        asked: missing.len(),
        missing,
        progress,
    };
    progress(0, run.asked);
    if !file_path.is_empty() && Path::new(file_path).is_file() {
        // iOS 上 AV1 原件截不了，转好的副本在就用副本。
        let source =
            crate::pipeline::playable::cached_playable(Path::new(file_path), Path::new(data_dir));
        outcome.capture_error = run.capture(&video, &source).await?;
    } else if online_lecture::streams(&video) {
        outcome.capture_error = run.capture(&video, Path::new("")).await?;
    }
    if !run.missing.is_empty() {
        outcome.cloud = match config {
            None => CloudImages::NotConnected,
            Some(config) => run.download(&config.client()?).await?,
        };
    }
    outcome.missing = run.missing.len();
    Ok(outcome)
}

/// 同 [`ensure`]，网盘用已保存的那个。给后端里要读图的地方（讲义、认字、抄代码）用。
pub async fn ensure_with_saved_config(
    db: &Db,
    video_id: &str,
    progress: &(dyn Fn(usize, usize) + Send + Sync),
) -> AppResult<SlideImages> {
    let config = crate::sync::remote::saved_config(db).await?;
    ensure(db, config.as_ref(), video_id, progress).await
}

struct Run<'a> {
    db: &'a Db,
    video_id: &'a str,
    pages: &'a [Page],
    out_dir: PathBuf,
    asked: usize,
    missing: BTreeSet<usize>,
    progress: &'a (dyn Fn(usize, usize) + Send + Sync),
}

impl Run<'_> {
    /// 一页的图有了：登记上。这期间课件要是重新提取过、换过，这张就不要了。
    async fn found(&mut self, index: usize, path: &Path) -> AppResult<()> {
        let page = &self.pages[index];
        let updated = sqlx::query(
            "UPDATE slides SET image_path=? WHERE id=? AND video_id=? AND start_ms=? AND image_path=?",
        )
        .bind(path.to_string_lossy().as_ref())
        .bind(page.id)
        .bind(self.video_id)
        .bind(page.start_ms)
        .bind(&page.image_path)
        .execute(&self.db.pool)
        .await?;
        if updated.rows_affected() == 0 {
            let _ = std::fs::remove_file(path);
        }
        self.missing.remove(&index);
        Ok(())
    }

    fn report(&self) {
        (self.progress)(self.asked - self.missing.len(), self.asked);
    }

    /// 从本机的视频（`source`）里截；在线看的讲次向 B 站取那几秒来截。返回没截成的原因（第一条）。
    async fn capture(&mut self, video: &Video, source: &Path) -> AppResult<Option<String>> {
        let db = self.db;
        std::fs::create_dir_all(&self.out_dir)?;
        let todo: Vec<usize> = self.missing.iter().copied().collect();
        let mut first_error = None;
        for chunk in todo.chunks(CAPTURE_CONCURRENCY) {
            let shots = chunk.iter().map(|index| {
                let page = &self.pages[*index];
                let out = self.out_dir.join(format!("{:04}.jpg", index + 1));
                async move {
                    let crop = page.crop().map(|[top, right, bottom, left]| CropInsets {
                        top,
                        right,
                        bottom,
                        left,
                    });
                    let at_ms = page.capture_at();
                    let clip = online_lecture::clip_at(db, video, at_ms).await?;
                    let (source, at_ms) = match &clip {
                        Some(clip) => (clip.path.as_path(), clip.at_ms),
                        None => (source, at_ms),
                    };
                    recapture_page(source, &out, at_ms, crop).await?;
                    AppResult::Ok(out)
                }
            });
            let mut any = false;
            for (index, shot) in chunk
                .iter()
                .zip(futures_util::future::join_all(shots).await)
            {
                match shot {
                    Ok(path) => {
                        any = true;
                        self.found(*index, &path).await?;
                    }
                    Err(error) => {
                        tracing::warn!(page = index + 1, %error, "照着同步来的课件页截图失败");
                        first_error.get_or_insert_with(|| error.to_string());
                    }
                }
            }
            self.report();
            // 一批全失败：多半是这个文件这台设备读不了，不把几十页一张张试过去。
            if !any {
                break;
            }
        }
        Ok(first_error)
    }

    async fn download(&mut self, dav: &WebDav) -> AppResult<CloudImages> {
        let pack = pack_id(dav.sealer(), self.video_id, self.pages);
        let Some(manifest) = read_manifest(dav, &pack).await? else {
            return Ok(CloudImages::NotUploaded);
        };
        for part in manifest.parts {
            if !part.pages.iter().any(|page| self.missing.contains(page)) {
                continue;
            }
            let (bytes, sealed) = dav
                .get_large(&format!("{SLIDES_DIR}{pack}/{}.zip", part.name))
                .await?;
            // 名字就是内容的哈希：没传完整、被人换过的都对不上。
            if (dav.sealer().is_some() && !sealed) || name_of(dav.sealer(), &bytes) != part.name {
                return Err(AppError::Other(
                    "网盘上的课件图和清单对不上，没有用：稍后再试".into(),
                ));
            }
            let (wanted, out_dir) = (self.missing.clone(), self.out_dir.clone());
            for (index, path) in blocking(move || unpack_part(bytes, &wanted, &out_dir)).await? {
                self.found(index, &path).await?;
            }
            self.report();
        }
        Ok(CloudImages::Downloaded)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline::slides::{store_slides, SlideFrame};
    use crate::sync::remote::test_server;
    use crate::sync::remote::tests::{config, Device};

    fn jpeg(seed: u8) -> Vec<u8> {
        let mut bytes = vec![0xff, 0xd8, 0xff];
        bytes.extend(std::iter::repeat_n(seed, 4000));
        bytes
    }

    /// 电脑上截好三页课件，手机同步到了页、没有图。
    async fn synced(config: &RemoteConfig) -> (Device, Device, String) {
        let pc = Device::new("pc").await;
        let phone = Device::new("phone").await;
        let course = crate::commands::courses::create_course(
            &pc.db,
            "数据结构".into(),
            pc.dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let file = pc.dir.path().join("01.mp4");
        std::fs::write(&file, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&pc.db, &course.id, file, None)
            .await
            .unwrap();
        let frames: Vec<SlideFrame> = (0..3u8)
            .map(|page| {
                let image = pc.dir.path().join(format!("{page}.jpg"));
                std::fs::write(&image, jpeg(page)).unwrap();
                SlideFrame {
                    page_no: page.into(),
                    image_path: image.to_string_lossy().into(),
                    start_ms: i64::from(page) * 30_000,
                    capture_ms: i64::from(page) * 30_000 + 500,
                }
            })
            .collect();
        store_slides(&pc.db, &video.id, &frames, None)
            .await
            .unwrap();
        pc.sync(config).await.unwrap();
        phone.sync(config).await.unwrap();
        (pc, phone, video.id)
    }

    async fn upload(device: &Device, config: &RemoteConfig) -> usize {
        upload_pass(&device.db, config, &|_, _, _, _| {}, &|| true)
            .await
            .unwrap()
    }

    async fn fetch(device: &Device, config: &RemoteConfig, video: &str) -> AppResult<SlideImages> {
        ensure(&device.db, Some(config), video, &|_, _| {}).await
    }

    async fn pictures(device: &Device, video: &str) -> Vec<Option<Vec<u8>>> {
        pages_of(&device.db, video)
            .await
            .unwrap()
            .iter()
            .map(|page| std::fs::read(&page.image_path).ok())
            .collect()
    }

    fn slide_files(store: &Arc<Mutex<test_server::Store>>) -> Vec<String> {
        store
            .lock()
            .unwrap()
            .files
            .keys()
            .filter(|path| path.contains(SLIDES_DIR))
            .cloned()
            .collect()
    }

    #[tokio::test]
    async fn images_go_up_as_one_pack_and_come_down_when_the_lecture_is_opened() {
        let (url, store) = test_server::start().await;
        let config = config(&url);
        let (pc, phone, video) = synced(&config).await;

        // 电脑还没传：说得出是「网盘上还没有」，不是出错。
        let outcome = fetch(&phone, &config, &video).await.unwrap();
        assert_eq!(
            (outcome.missing, outcome.cloud),
            (3, CloudImages::NotUploaded)
        );
        let offline = ensure(&phone.db, None, &video, &|_, _| {}).await.unwrap();
        assert_eq!(offline.cloud, CloudImages::NotConnected);

        assert_eq!(upload(&pc, &config).await, 1);
        let files = slide_files(&store);
        assert_eq!(files.len(), 2, "三页图一份、清单一份：{files:?}");
        // 确认过的不再逐讲去问清单。
        store.lock().unwrap().requests.clear();
        assert_eq!(upload(&pc, &config).await, 0);
        assert_eq!(store.lock().unwrap().requests.len(), 1, "只列一次文件夹");

        let steps = Mutex::new(Vec::new());
        let outcome = ensure(&phone.db, Some(&config), &video, &|done, total| {
            steps.lock().unwrap().push((done, total))
        })
        .await
        .unwrap();
        assert_eq!(
            (outcome.missing, outcome.cloud),
            (0, CloudImages::Downloaded)
        );
        assert_eq!(*steps.lock().unwrap(), [(0, 3), (3, 3)]);
        assert_eq!(
            pictures(&phone, &video).await,
            [Some(jpeg(0)), Some(jpeg(1)), Some(jpeg(2))]
        );
        assert_eq!(
            crate::sync::outbox::pending_count(&phone.db).await.unwrap(),
            0,
            "下好的图只登记在本机"
        );
        // 都在了就不再问网盘；手机打开上传也不重传。
        store.lock().unwrap().requests.clear();
        assert_eq!(
            fetch(&phone, &config, &video).await.unwrap().cloud,
            CloudImages::Unused
        );
        assert!(store.lock().unwrap().requests.is_empty());
        assert_eq!(upload(&phone, &config).await, 0);
    }

    #[tokio::test]
    async fn an_incomplete_lecture_is_not_uploaded_and_a_stopped_upload_leaves_no_manifest() {
        let (url, store) = test_server::start().await;
        let config = config(&url);
        let (pc, _phone, video) = synced(&config).await;
        let stopped = upload_pass(&pc.db, &config, &|_, _, _, _| {}, &|| false)
            .await
            .unwrap();
        assert_eq!(stopped, 0);
        assert!(slide_files(&store).is_empty());

        // 传到第二份之前叫停：第一份留着，下次不重传。
        let dav = config.client().unwrap();
        let pages = pages_of(&pc.db, &video).await.unwrap();
        let images: Vec<PathBuf> = pages.iter().map(|p| PathBuf::from(&p.image_path)).collect();
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let once = || calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) < 1;
        let pack = pack_id(None, &video, &pages);
        assert!(!upload_pack(&dav, &pack, &images, 5000, &|_, _| {}, &once)
            .await
            .unwrap());
        let first = slide_files(&store);
        assert_eq!(first.len(), 1);
        assert!(read_manifest(&dav, &pack).await.unwrap().is_none());
        store.lock().unwrap().requests.clear();
        assert!(
            upload_pack(&dav, &pack, &images, 5000, &|_, _| {}, &|| true)
                .await
                .unwrap()
        );
        let puts = store
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|request| request.starts_with("PUT"))
            .count();
        assert_eq!(puts, 2, "第二份和清单");

        // 缺一张图的那一讲不传。
        std::fs::remove_file(&images[1]).unwrap();
        dav.delete(&format!("{SLIDES_DIR}{pack}/")).await.unwrap();
        assert_eq!(upload(&pc, &config).await, 0);
        assert!(slide_files(&store).is_empty());
    }

    #[tokio::test]
    async fn encrypted_packs_hide_the_images_and_refuse_swapped_ones() {
        let (url, store) = test_server::start().await;
        let plain = config(&url);
        let sealer = Arc::new(Sealer::new([7; 8], &[9; 32]));
        let sealed = RemoteConfig {
            sealer: Some(sealer),
            ..plain.clone()
        };
        let (pc, phone, video) = synced(&plain).await;
        // 开加密之前传过一份明文的。
        assert_eq!(upload(&pc, &plain).await, 1);
        let old = slide_files(&store);
        // 开了以后按密文另传一份；手机不认明文那份。
        assert_eq!(
            fetch(&phone, &sealed, &video).await.unwrap().cloud,
            CloudImages::NotUploaded
        );
        assert_eq!(upload(&pc, &sealed).await, 1);
        let new: Vec<String> = slide_files(&store)
            .into_iter()
            .filter(|path| !old.contains(path))
            .collect();
        assert_eq!(new.len(), 2);
        for path in &new {
            assert!(crate::sync::crypt::is_sealed(
                &store.lock().unwrap().files[path]
            ));
        }

        // 有人把那一份换成了明文：不收。
        let part = new.iter().find(|path| path.ends_with(".zip")).unwrap();
        let good = store.lock().unwrap().files[part].clone();
        let swapped = build_part(&[(0, pc.dir.path().join("1.jpg"))]).unwrap();
        store.lock().unwrap().files.insert(part.clone(), swapped);
        assert!(fetch(&phone, &sealed, &video).await.is_err());
        assert_eq!(pictures(&phone, &video).await, [None, None, None]);

        store.lock().unwrap().files.insert(part.clone(), good);
        assert_eq!(fetch(&phone, &sealed, &video).await.unwrap().missing, 0);
        assert_eq!(pictures(&phone, &video).await[2], Some(jpeg(2)));
    }

    #[tokio::test]
    async fn packs_nobody_uses_are_removed_after_a_week() {
        let (url, store) = test_server::start().await;
        let config = config(&url);
        let (pc, _phone, _video) = synced(&config).await;
        upload(&pc, &config).await;
        let dav = config.client().unwrap();
        let orphan = "ab".repeat(12);
        for name in [orphan.as_str(), "别的文件夹"] {
            let dir = format!("{SLIDES_DIR}{}/", crate::sync::webdav::encode_path(name));
            dav.ensure_dir(&dir).await.unwrap();
            dav.put(&format!("{dir}manifest.json"), b"{}".to_vec())
                .await
                .unwrap();
        }
        set_setting(
            &pc.db,
            SETTING_LAST_SUCCESS,
            &chrono::Utc::now().timestamp_millis().to_string(),
        )
        .await
        .unwrap();
        let before = slide_files(&store).len();
        upload(&pc, &config).await;
        assert_eq!(slide_files(&store).len(), before, "头一次看到只记下来");
        let week_ago = chrono::Utc::now().timestamp_millis() - ORPHAN_GRACE_MS - 1;
        set_setting(
            &pc.db,
            SETTING_SLIDES_ORPHANS,
            &serde_json::json!({ orphan.clone(): week_ago }).to_string(),
        )
        .await
        .unwrap();
        upload(&pc, &config).await;
        let left = slide_files(&store);
        assert_eq!(left.len(), before - 1);
        assert!(!left.iter().any(|path| path.contains(&orphan)));
    }

    #[tokio::test]
    async fn a_device_with_the_video_takes_the_same_shots_itself() {
        if which::which("ffmpeg").is_err() {
            return;
        }
        let (url, store) = test_server::start().await;
        let config = config(&url);
        let (_pc, phone, video) = synced(&config).await;
        // 手机上有视频文件（从网盘或局域网下载过）：70 秒，三种颜色各占一段。
        let file = phone.dir.path().join("01.mp4");
        let made = std::process::Command::new("ffmpeg")
            .args(["-y", "-loglevel", "error", "-f", "lavfi", "-i"])
            .arg("color=red:s=160x90:d=30:r=5,format=yuv420p[a];color=lime:s=160x90:d=30:r=5,format=yuv420p[b];color=blue:s=160x90:d=10:r=5,format=yuv420p[c];[a][b][c]concat=n=3")
            .arg(&file)
            .status()
            .unwrap();
        assert!(made.success());
        sqlx::query("UPDATE videos SET file_path=? WHERE id=?")
            .bind(file.to_string_lossy().as_ref())
            .bind(&video)
            .execute(&phone.db.pool)
            .await
            .unwrap();
        // 第二页是裁过黑边的，截出来也要照样裁。
        sqlx::query("UPDATE slides SET crop_left=0.25, crop_right=0.25 WHERE page_no=1")
            .execute(&phone.db.pool)
            .await
            .unwrap();
        store.lock().unwrap().requests.clear();
        let outcome = fetch(&phone, &config, &video).await.unwrap();
        assert_eq!(outcome.missing, 0, "{outcome:?}");
        assert_eq!(outcome.cloud, CloudImages::Unused);
        assert!(store.lock().unwrap().requests.is_empty(), "不花流量");
        let shots: Vec<image::RgbImage> = pages_of(&phone.db, &video)
            .await
            .unwrap()
            .iter()
            .map(|page| image::open(&page.image_path).unwrap().to_rgb8())
            .collect();
        for (channel, shot) in shots.iter().enumerate() {
            let pixel = shot.get_pixel(shot.width() / 2, shot.height() / 2).0;
            assert!(
                pixel[channel] > 180 && pixel[(channel + 1) % 3] < 90,
                "第 {channel} 页是 {pixel:?}"
            );
        }
        assert_eq!(shots[0].dimensions(), (160, 90));
        assert_eq!(shots[1].dimensions(), (80, 90));
    }

    #[test]
    fn the_pack_name_follows_the_pages_and_nothing_else() {
        let page = |start_ms: i64| Page {
            id: 1,
            page_no: 0,
            start_ms,
            end_ms: None,
            capture_ms: None,
            image_path: String::new(),
            crop_top: Some(0.123_456_789),
            crop_right: None,
            crop_bottom: None,
            crop_left: None,
        };
        let name = pack_id(None, "v", &[page(0)]);
        assert!(is_name(&name));
        let same = Page {
            id: 9,
            capture_ms: Some(500),
            image_path: "/x.jpg".into(),
            crop_top: Some(0.123_456_788),
            crop_right: Some(0.0),
            ..page(0)
        };
        assert_eq!(pack_id(None, "v", &[same]), name);
        assert_ne!(pack_id(None, "v", &[page(1000)]), name);
        assert_ne!(pack_id(None, "w", &[page(0)]), name);
    }

    #[test]
    fn parts_fill_up_in_page_order() {
        assert_eq!(
            split_parts(&[4, 4, 4, 9, 1], 8),
            [vec![0, 1], vec![2, 3], vec![4]]
        );
        assert!(split_parts(&[], 8).is_empty());
    }
}
