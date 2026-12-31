//! 在线看的 B 站讲次「存到本机」：画面和声音两路原样存下来，没网也能放。
//!
//! 给手机用的：手机上没有 yt-dlp 和 ffmpeg，下载不了、也合不成一个文件。所以不合：还用在线看的
//! 那个播放器，它要的每一段字节改从文件里读，截图也从文件里取那几秒。这一讲照旧是「在线看」的
//! （`file_path` 空着），不加迁移，也不跟着同步；放在它自己的文件夹里，删掉这一讲就一起没了。
//!
//! 存到一半断了（切走、没网）留着那一截，再点一下接着存；用户自己停的删掉。

use crate::commands::courses::AppState;
use crate::commands::online_lecture::{ask_stream, streams};
use crate::commands::storage::dir_size;
use crate::commands::videos::get_video;
use crate::error::{AppError, AppResult};
use crate::keep_alive;
use crate::pipeline::bilibili_stream::{self, OnlineStream, Resolved};
use serde::Serialize;
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, State};
use tokio::sync::{Notify, Semaphore};

const PROGRESS_EVENT: &str = "online-offline:progress";
/// 存的是哪一档、哪两路。存完了才改叫 [`READY`]，有它才算数。
const PLAN: &str = "plan.json";
const READY: &str = "stream.json";
const PICTURE: &str = "picture.mp4";
const SOUND: &str = "sound.m4a";

/// 一讲一讲地存：同时存几讲只会互相抢网速，也容易被 B 站拦。
static TURN: Semaphore = Semaphore::const_new(1);

/// 正在存（或排着队）的几讲，叫停用。
static RUNNING: Mutex<Option<HashMap<String, Arc<Notify>>>> = Mutex::new(None);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct OfflineProgress {
    video_id: String,
    /// 存了多少、一共多少（字节）。
    #[cfg_attr(test, ts(type = "number"))]
    done: u64,
    #[cfg_attr(test, ts(type = "number"))]
    total: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct OfflineCopy {
    pub video_id: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub bytes: u64,
    /// 只存了一截：还放不了，可以接着存。
    pub complete: bool,
}

pub fn folder(data_dir: &str) -> PathBuf {
    Path::new(data_dir).join("offline")
}

/// 本机那一份在播放地址表里的名字，不和向 B 站要来的混在一起。
pub fn key(video_id: &str) -> String {
    format!("{video_id}#offline")
}

fn read_stream(path: &Path) -> Option<OnlineStream> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// 存完了的那一份；没存、没存完、文件不在了都是 None。
pub fn kept(data_dir: &str) -> Option<Resolved> {
    if data_dir.is_empty() {
        return None;
    }
    let dir = folder(data_dir);
    let stream = read_stream(&dir.join(READY))?;
    let picture = stream.video.first().map(|track| (track, PICTURE));
    let sound = stream.audio.as_ref().map(|track| (track, SOUND));
    let files: HashMap<_, _> = picture
        .into_iter()
        .chain(sound)
        .map(|(track, name)| (track.id.clone(), dir.join(name)))
        .collect();
    files
        .values()
        .all(|path| path.is_file())
        .then(|| Resolved::kept(stream, files))
}

fn copy_of(video_id: String, data_dir: &str) -> Option<OfflineCopy> {
    let bytes = dir_size(&folder(data_dir));
    (bytes > 0).then(|| OfflineCopy {
        video_id,
        bytes,
        complete: kept(data_dir).is_some(),
    })
}

/// 把画面（不超过 `quality` 那一档）和声音存进这一讲的文件夹，存过一截的接着存。
/// `on_progress(存了多少, 一共多少)`。
async fn save<F, Fut>(
    video_id: &str,
    data_dir: &str,
    quality: i64,
    ask: F,
    mut on_progress: impl FnMut(u64, u64),
) -> AppResult<()>
where
    F: Fn() -> Fut,
    Fut: Future<Output = AppResult<Resolved>>,
{
    if kept(data_dir).is_some() {
        return Ok(());
    }
    // 每次都重新问：刚登录过的，才拿得到清楚的那一档。
    let resolved = ask().await?;
    let picture = resolved
        .pick(quality)
        .cloned()
        .ok_or_else(|| AppError::Pipeline("B 站没有给出能直接放的画面地址".into()))?;
    let plan = OnlineStream {
        duration_ms: resolved.stream.duration_ms,
        video: vec![picture.clone()],
        audio: resolved.stream.audio.clone(),
        login_quality: None,
    };
    bilibili_stream::remember(video_id, resolved)?;

    let dir = folder(data_dir);
    // 上次存的不是这一份（换了清晰度、UP 主换过源）：那一截接不上，重来。
    if read_stream(&dir.join(PLAN)).as_ref() != Some(&plan) {
        clear(&dir)?;
        std::fs::create_dir_all(&dir)?;
        crate::device_backup::exclude(&dir);
        std::fs::write(dir.join(PLAN), serde_json::to_vec(&plan)?)?;
    }
    // 先存声音：小，先存好，断在画面上也只差画面。
    let parts: Vec<_> = plan
        .audio
        .iter()
        .map(|track| (track, SOUND))
        .chain([(&picture, PICTURE)])
        .collect();
    let mut sizes = Vec::new();
    for (track, _) in &parts {
        sizes.push(bilibili_stream::size_of(video_id, track, &ask).await?);
    }
    let total = sizes.iter().sum();
    let mut before = 0;
    for ((track, name), size) in parts.iter().zip(sizes) {
        let mut report = |done, _| {
            on_progress(before + done, total);
            Ok(())
        };
        bilibili_stream::save_track(video_id, track, &dir.join(name), &ask, &mut report).await?;
        before += size;
    }
    std::fs::rename(dir.join(PLAN), dir.join(READY))?;
    bilibili_stream::forget(&key(video_id));
    Ok(())
}

fn clear(dir: &Path) -> AppResult<()> {
    match std::fs::remove_dir_all(dir) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

/// 登记正在存的一讲，离开作用域就去掉。
struct Running {
    video_id: String,
    stop: Arc<Notify>,
}

impl Running {
    /// 这一讲已经在存了就是 None。
    fn start(video_id: &str) -> Option<Self> {
        let mut running = RUNNING.lock().unwrap();
        let running = running.get_or_insert_default();
        if running.contains_key(video_id) {
            return None;
        }
        let stop = Arc::new(Notify::new());
        running.insert(video_id.into(), stop.clone());
        Some(Self {
            video_id: video_id.into(),
            stop,
        })
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Some(running) = RUNNING.lock().unwrap().as_mut() {
            running.remove(&self.video_id);
        }
    }
}

/// 叫停正在存（或排着队）的这一讲；没在存返回 false。
pub fn stop(video_id: &str) -> bool {
    let running = RUNNING.lock().unwrap();
    let found = running.as_ref().and_then(|running| running.get(video_id));
    if let Some(stop) = found {
        stop.notify_one();
    }
    found.is_some()
}

/// 把在线看的一讲存到本机。前面有别的在存就排着；用户叫停了返回 false，存的那一截也删掉。
#[tauri::command]
pub async fn cmd_online_offline_save(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    video_id: String,
    quality: i64,
) -> AppResult<bool> {
    let running =
        Running::start(&video_id).ok_or_else(|| AppError::Other("这一讲正在存".into()))?;
    let video = get_video(&state.db, &video_id).await?;
    if !streams(&video) || video.data_dir.is_empty() {
        return Err(AppError::Pipeline("只有在线看的 B 站讲次能这样存".into()));
    }
    // 一小时的课几百 MB，要存好几分钟：锁屏、切到别的 App 时接着存（排着队的也算）。
    let _keep_alive = keep_alive::hold(keep_alive::Kind::Download, &video_id, &video.title);
    let ask = || ask_stream(&state.db, &video_id);
    let report = |done: u64, total: u64| {
        let fraction = done as f64 / total as f64;
        let detail = format!("下载 {}%", (fraction * 100.0).round() as i64);
        keep_alive::report(&video_id, "download", fraction, &detail);
        let video_id = video_id.clone();
        let _ = app.emit(
            PROGRESS_EVENT,
            OfflineProgress {
                video_id,
                done,
                total,
            },
        );
    };
    let work = async {
        let _turn = TURN
            .acquire()
            .await
            .map_err(|error| AppError::Other(error.to_string()))?;
        save(&video_id, &video.data_dir, quality, ask, report).await
    };
    tokio::select! {
        result = work => result.map(|()| true),
        () = running.stop.notified() => {
            clear(&folder(&video.data_dir))?;
            Ok(false)
        }
    }
}

#[tauri::command]
pub fn cmd_online_offline_stop(video_id: String) {
    stop(&video_id);
}

/// 存在本机的几讲（没存完的也列），各占多少。
#[tauri::command]
pub async fn cmd_online_offline_list(state: State<'_, AppState>) -> AppResult<Vec<OfflineCopy>> {
    let videos = online_folders(&state.db).await?;
    tokio::task::spawn_blocking(move || {
        videos
            .into_iter()
            .filter_map(|(id, data_dir)| copy_of(id, &data_dir))
            .collect()
    })
    .await
    .map_err(|error| AppError::Other(error.to_string()))
}

/// 从本机删掉存下的画面和声音，文稿、笔记都不动。不给 `video_id` 就是全部；正在存的一起停掉。
#[tauri::command]
pub async fn cmd_online_offline_remove(
    state: State<'_, AppState>,
    video_id: Option<String>,
) -> AppResult<()> {
    for (id, data_dir) in online_folders(&state.db).await? {
        if video_id.as_ref().is_some_and(|only| *only != id) || stop(&id) {
            continue;
        }
        clear(&folder(&data_dir))?;
        bilibili_stream::forget(&key(&id));
    }
    Ok(())
}

async fn online_folders(db: &crate::db::Db) -> AppResult<Vec<(String, String)>> {
    Ok(sqlx::query_as(
        "SELECT id, data_dir FROM videos
         WHERE source_type='bilibili' AND data_dir<>'' AND deleted_at IS NULL",
    )
    .fetch_all(&db.pool)
    .await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline::bilibili_stream::StreamTrack;

    /// 假装 B 站那边的一路：文件头、索引、每段 5 秒的几段，写成 `dir` 里的一个文件。
    fn remote(dir: &Path, id: &str, quality: i64, pieces: &[&[u8]]) -> (StreamTrack, Vec<u8>) {
        let mut table = vec![0u8; 4];
        for word in [1, 1000, 0, 0, pieces.len() as u32] {
            table.extend(word.to_be_bytes());
        }
        for piece in pieces {
            for word in [piece.len() as u32, 5000, 0x9000_0000] {
                table.extend(word.to_be_bytes());
            }
        }
        let mut file = b"HEAD".to_vec();
        file.extend((table.len() as u32 + 8).to_be_bytes());
        file.extend(b"sidx");
        file.extend(&table);
        let index_end = file.len() - 1;
        pieces.iter().for_each(|piece| file.extend(*piece));
        std::fs::write(dir.join(id), &file).unwrap();
        let track = StreamTrack {
            id: id.into(),
            quality,
            mime: "video/mp4".into(),
            codecs: "avc1.640032".into(),
            bandwidth: 1000,
            width: 0,
            height: 0,
            init_range: "0-3".into(),
            index_range: format!("4-{index_end}"),
        };
        (track, file)
    }

    fn answer(dir: &Path, video: Vec<StreamTrack>, audio: StreamTrack) -> Resolved {
        let ids = video.iter().chain([&audio]).map(|track| track.id.clone());
        let files = ids.map(|id| (id.clone(), dir.join(id))).collect();
        let stream = OnlineStream {
            duration_ms: 10_000,
            video,
            audio: Some(audio),
            login_quality: Some(80),
        };
        Resolved::kept(stream, files)
    }

    async fn never() -> AppResult<Resolved> {
        panic!("不该再去问地址")
    }

    #[tokio::test]
    async fn a_kept_lecture_is_played_and_shot_from_disk() {
        let (there, here) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let (full, _) = remote(there.path(), "v80", 80, &[b"big-one", b"big-two"]);
        let (small, small_bytes) = remote(there.path(), "v32", 32, &[b"first", b"second"]);
        let (sound, sound_bytes) = remote(there.path(), "a30280", 30280, &[b"la-la"]);
        let resolved = answer(there.path(), vec![full, small.clone()], sound);
        let data_dir = here.path().to_str().unwrap();
        assert!(kept(data_dir).is_none());
        assert!(copy_of("kept".into(), data_dir).is_none());

        let ask = || async { Ok(resolved.clone()) };
        let mut seen = Vec::new();
        let total = (small_bytes.len() + sound_bytes.len()) as u64;
        save("kept", data_dir, 64, ask, |done, total| {
            seen.push((done, total))
        })
        .await
        .unwrap();
        assert_eq!(seen, [(sound_bytes.len() as u64, total), (total, total)]);

        // 存的是不超过 720P 里最清晰的一档；不再劝人登录。
        let mine = kept(data_dir).unwrap();
        assert_eq!(mine.stream.video, [small]);
        assert_eq!(mine.stream.login_quality, None);
        assert!(mine.has_file("v32") && mine.has_file("a30280") && !mine.has_file("v80"));
        let copy = copy_of("kept".into(), data_dir).unwrap();
        assert!(copy.complete && copy.bytes > total);

        // B 站那边没了也照样放、照样截。
        drop(there);
        let ask = || async { Ok(mine.clone()) };
        let end = small_bytes.len() as u64;
        let bytes = bilibili_stream::read(&key("kept"), "v32", end - 6, end + 9, ask).await;
        assert_eq!(bytes.unwrap(), b"second");
        let clip = bilibili_stream::clip_at(&key("kept"), 6000, never).await;
        assert_eq!(clip.unwrap(), (b"HEADsecond".to_vec(), 1000));

        // 存过了再点：不重来。
        save("kept", data_dir, 80, never, |_, _| {}).await.unwrap();
        clear(&folder(data_dir)).unwrap();
        clear(&folder(data_dir)).unwrap();
        assert!(kept(data_dir).is_none());
    }

    #[tokio::test]
    async fn a_broken_copy_goes_on_from_where_it_stopped() {
        let (there, here) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let (picture, picture_bytes) = remote(there.path(), "v80", 80, &[b"first", b"second"]);
        let (sound, sound_bytes) = remote(there.path(), "a30280", 30280, &[b"la-la"]);
        let good = answer(there.path(), vec![picture.clone()], sound.clone());
        let data_dir = here.path().to_str().unwrap();
        // 画面取了一截就断：文件在那儿截住了，后面的取不到。
        let half = picture_bytes.len() - 4;
        std::fs::write(there.path().join("v80"), &picture_bytes[..half]).unwrap();
        let ask = || async { Ok(good.clone()) };
        let error = save("broken", data_dir, 80, ask, |_, _| {}).await;
        assert!(error.unwrap_err().to_string().contains("读不出来"));
        assert!(kept(data_dir).is_none());
        assert!(!copy_of("broken".into(), data_dir).unwrap().complete);

        std::fs::write(there.path().join("v80"), &picture_bytes).unwrap();
        let total = (sound_bytes.len() + picture_bytes.len()) as u64;
        let mut seen = Vec::new();
        save("broken", data_dir, 80, ask, |done, _| seen.push(done))
            .await
            .unwrap();
        // 声音和画面的前半截没有重取。
        assert_eq!(seen, [total]);
        assert!(std::fs::read(folder(data_dir).join(PICTURE)).unwrap() == picture_bytes);
        assert!(kept(data_dir).is_some());

        // 换了一档：上次那一截接不上，重来。
        clear(&folder(data_dir)).unwrap();
        std::fs::create_dir_all(folder(data_dir)).unwrap();
        std::fs::write(folder(data_dir).join(PICTURE), b"another quality").unwrap();
        save("broken", data_dir, 80, ask, |_, _| {}).await.unwrap();
        assert!(std::fs::read(folder(data_dir).join(PICTURE)).unwrap() == picture_bytes);
    }

    #[tokio::test]
    async fn only_a_running_copy_can_be_stopped_and_it_runs_once() {
        assert!(!stop("lecture"));
        let running = Running::start("lecture").unwrap();
        assert!(Running::start("lecture").is_none(), "同一讲不同时存两份");
        assert!(stop("lecture"));
        running.stop.notified().await;
        drop(running);
        assert!(!stop("lecture"));
        assert!(Running::start("lecture").is_some());
    }
}
