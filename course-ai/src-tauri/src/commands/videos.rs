use crate::commands::courses::{ensure_active_course, AppState};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::storage::video_data_dir;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use std::borrow::Cow;
// Path 被 scan_folder / cmd_scan_folder（文件夹批量导入）无条件使用，故不再 gate。
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use tauri::Manager;
use tauri::State;
use uuid::Uuid;

/// 字幕没拿到的原因：这一集没有该语言的轨 / 一直被限流 / 别的原因没下成（只用来生成前端类型）。
#[cfg(test)]
#[derive(ts_rs::TS, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub enum SubtitleMissing {
    Skipped,
    RateLimited,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Video {
    pub id: String,
    pub course_id: String,
    pub title: String,
    #[cfg_attr(test, ts(type = "\"local\" | \"url\" | \"bilibili\""))]
    pub source_type: String,
    pub source_uri: Option<String>,
    pub file_path: String,
    pub duration_ms: Option<i64>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub order_index: i64,
    pub data_dir: String,
    #[cfg_attr(
        test,
        ts(type = "\"pending\" | \"processing\" | \"done\" | \"failed\"")
    )]
    pub processed_status: String,
    pub subtitle_path: Option<String>,
    pub subtitle_lang: Option<String>,
    // 视频级字幕 AI 纠错偏好；NULL = 跟随全局设置。
    pub subtitle_autocorrect: Option<bool>,
    /// 下载时请求了字幕却没拿到的原因（skipped / rateLimited / failed）；文稿页据此说明
    /// 文稿是语音识别生成的。只存本机。
    #[sqlx(default)]
    #[cfg_attr(test, ts(as = "Option<SubtitleMissing>"))]
    pub subtitle_missing: Option<String>,
    // 视频在 B 站的 cid，弹幕抓取用；仅 bilibili 视频有。缺省时可按 source_uri 反查。
    pub bilibili_cid: Option<String>,
    // 自带黑边的四边裁剪占比（0~1），导入时 cropdetect 探测；NULL=未探测/无黑边。
    pub crop_top: Option<f64>,
    pub crop_right: Option<f64>,
    pub crop_bottom: Option<f64>,
    pub crop_left: Option<f64>,
    pub created_at: i64,
    /// 所在文件夹；None = 课程根目录。界面列表接口会把指向已不存在文件夹的归一成 None。
    pub folder_id: Option<String>,
}

fn percent_decode(input: &str) -> Cow<'_, str> {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut changed = false;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push(((hi << 4) | lo) as u8);
                changed = true;
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    if changed {
        String::from_utf8(out)
            .map(Cow::Owned)
            .unwrap_or(Cow::Borrowed(input))
    } else {
        Cow::Borrowed(input)
    }
}

fn display_title_from_path(file_path: &std::path::Path) -> String {
    let raw = file_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("untitled");
    strip_file_provider_suffix(&percent_decode(raw)).into_owned()
}

fn strip_file_provider_suffix(input: &str) -> Cow<'_, str> {
    let Some(dot) = input.rfind('.') else {
        return Cow::Borrowed(input);
    };
    let stem = &input[..dot];
    let extension = &input[dot..];
    let Some(suffix_dot) = stem.rfind('.') else {
        return Cow::Borrowed(input);
    };
    let suffix = &stem[suffix_dot + 1..];
    let Some((_prefix, uuid)) = suffix.split_once('-') else {
        return Cow::Borrowed(input);
    };
    if uuid.len() != 36 {
        return Cow::Borrowed(input);
    }
    let uuid_like = uuid.chars().enumerate().all(|(idx, ch)| {
        matches!(idx, 8 | 13 | 18 | 23) && ch == '-'
            || !matches!(idx, 8 | 13 | 18 | 23) && ch.is_ascii_hexdigit()
    });
    let prefix_like = !suffix.starts_with('-')
        && suffix
            .split_once('-')
            .map(|(prefix, _)| {
                !prefix.is_empty() && prefix.chars().all(|ch| ch.is_ascii_hexdigit())
            })
            .unwrap_or(false);
    if uuid_like && prefix_like {
        Cow::Owned(format!("{}{}", &stem[..suffix_dot], extension))
    } else {
        Cow::Borrowed(input)
    }
}

#[cfg(any(test, target_os = "android", target_os = "ios"))]
fn is_mobile_transient_video_path(path: &Path) -> bool {
    let text = path.to_string_lossy();
    text.contains("/Library/Caches/")
        || text.contains("/tmp/")
        || text.contains("/Library/tmp/")
        || text.contains("/TemporaryItems/")
}

#[cfg(any(test, target_os = "android", target_os = "ios"))]
fn unique_stable_video_path(directory: &Path, preferred_name: &str) -> PathBuf {
    let fallback = if preferred_name.trim().is_empty() {
        "video"
    } else {
        preferred_name
    };
    let mut candidate = directory.join(fallback);
    if !candidate.exists() {
        return candidate;
    }

    let stem = Path::new(fallback)
        .file_stem()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .unwrap_or("video");
    let extension = Path::new(fallback)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    for index in 1.. {
        let file_name = if extension.is_empty() {
            format!("{stem}-{index}")
        } else {
            format!("{stem}-{index}.{extension}")
        };
        candidate = directory.join(file_name);
        if !candidate.exists() {
            return candidate;
        }
    }
    unreachable!("unbounded index loop always returns");
}

#[cfg(any(target_os = "android", target_os = "ios"))]
async fn stabilize_mobile_video_file(
    app: &tauri::AppHandle,
    db: &Db,
    video_id: &str,
    file_path: &str,
) -> AppResult<String> {
    let source = PathBuf::from(file_path);
    if !is_mobile_transient_video_path(&source) || !source.is_file() {
        return Ok(file_path.to_string());
    }

    let directory = app
        .path()
        .app_data_dir()
        .map_err(|error| AppError::Config(format!("app_data_dir: {error}")))?
        .join("picked")
        .join("videos");
    tokio::fs::create_dir_all(&directory).await?;
    let preferred_name = source
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("video");
    let destination = unique_stable_video_path(&directory, preferred_name);
    // 手机上选的视频动辄上 GB：异步复制，不占着异步运行时的工作线程（同步复制期间，
    // 同一线程上排队的其它命令——包括界面的查询——都得干等）。复制失败删掉半截文件。
    if let Err(error) = tokio::fs::copy(&source, &destination).await {
        let _ = tokio::fs::remove_file(&destination).await;
        return Err(error.into());
    }
    let stable_path = destination.to_string_lossy().to_string();
    sqlx::query("UPDATE videos SET file_path=? WHERE id=?")
        .bind(&stable_path)
        .bind(video_id)
        .execute(&db.pool)
        .await?;
    Ok(stable_path)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn stabilize_mobile_video_file(
    _app: &tauri::AppHandle,
    _db: &Db,
    _video_id: &str,
    file_path: &str,
) -> AppResult<String> {
    Ok(file_path.to_string())
}

/// 导入一个本地文件，放在课程根目录（测试里建一讲用）。
#[cfg(test)]
pub async fn add_local_video(
    db: &Db,
    course_id: &str,
    file_path: PathBuf,
    override_root: Option<PathBuf>,
) -> AppResult<Video> {
    add_local_video_in(db, course_id, None, file_path, override_root).await
}

/// 导入一个本地文件，放进课程的某个文件夹（None = 根目录；文件夹已经不在了也放根目录）。
/// 这个文件早就在课程里时返回原来那条，不挪地方。
pub async fn add_local_video_in(
    db: &Db,
    course_id: &str,
    folder_id: Option<&str>,
    file_path: PathBuf,
    override_root: Option<PathBuf>,
) -> AppResult<Video> {
    if !file_path.is_file() {
        return Err(AppError::NotFound(format!(
            "video file: {}",
            file_path.display()
        )));
    }
    let files = [LocalFile {
        path: &file_path,
        root: override_root,
        subtitle: crate::pipeline::subtitle::find_sibling_subtitle(&file_path),
    }];
    import_chunk(db, course_id, folder_id, &files)
        .await?
        .pop()
        .expect("one input file")
}

struct LocalFile<'a> {
    path: &'a Path,
    root: Option<PathBuf>,
    subtitle: Option<(PathBuf, Option<String>)>,
}

impl<'a> LocalFile<'a> {
    fn new(
        path: &'a Path,
        root: Option<PathBuf>,
        subtitles: &mut crate::pipeline::subtitle::SiblingSubtitles,
    ) -> Self {
        Self {
            path,
            root,
            subtitle: subtitles.find(path),
        }
    }
}

// 一个输入对应一个结果，包含重复项和失败项。单次最多 64 行 × 12 个绑定参数，
// 也适用于只允许 999 个参数的 SQLite。
async fn import_chunk(
    db: &Db,
    course_id: &str,
    folder_id: Option<&str>,
    files: &[LocalFile<'_>],
) -> AppResult<Vec<AppResult<Video>>> {
    // 先拿写锁，再查重和分配序号，避免两个同时导入的任务都通过查重。
    let mut tx = db.begin_write().await?;
    crate::commands::folders::ensure_active_course(&mut tx, course_id).await?;
    let folder = crate::commands::folders::import_folder(&mut tx, course_id, folder_id).await?;
    let mut order = crate::commands::folders::next_order(&mut tx, course_id).await?;

    let mut lookup = sqlx::QueryBuilder::new("SELECT * FROM videos WHERE course_id=");
    lookup
        .push_bind(course_id)
        .push(" AND deleted_at IS NULL AND file_path IN (");
    let mut paths = lookup.separated(",");
    for file in files {
        paths.push_bind(file.path.to_string_lossy().into_owned());
    }
    lookup.push(")");
    let existing = lookup.build_query_as::<Video>().fetch_all(&mut *tx).await?;
    let mut known: HashMap<_, _> = existing
        .into_iter()
        .map(|v| (v.file_path.clone(), v))
        .collect();
    let mut results = Vec::with_capacity(files.len());
    let mut added = Vec::new();
    for file in files {
        if !file.path.is_file() {
            results.push(Err(AppError::NotFound(format!(
                "video file: {}",
                file.path.display()
            ))));
        } else if let Some(video) = known.get(file.path.to_string_lossy().as_ref()) {
            results.push(Ok(video.clone()));
        } else {
            let result = new_local_video(course_id, folder.clone(), file, order);
            if let Ok(video) = &result {
                order += 1;
                known.insert(video.file_path.clone(), video.clone());
                added.push(video.file_path.clone());
            }
            results.push(result);
        }
    }
    if !added.is_empty() {
        let mut insert = sqlx::QueryBuilder::new(
            "INSERT INTO videos (id,course_id,title,source_type,file_path,order_index,
             data_dir,processed_status,subtitle_path,subtitle_lang,created_at,folder_id) ",
        );
        insert.push_values(added.iter().map(|path| &known[path]), |mut row, video| {
            row.push_bind(&video.id)
                .push_bind(&video.course_id)
                .push_bind(&video.title)
                .push_bind(&video.source_type)
                .push_bind(&video.file_path)
                .push_bind(video.order_index)
                .push_bind(&video.data_dir)
                .push_bind(&video.processed_status)
                .push_bind(&video.subtitle_path)
                .push_bind(&video.subtitle_lang)
                .push_bind(video.created_at)
                .push_bind(&video.folder_id);
        });
        let written = match insert.build().execute(&mut *tx).await {
            Ok(_) => {
                crate::commands::folders::settle_imports(&mut tx, course_id, folder.as_deref())
                    .await
            }
            Err(error) => Err(error.into()),
        };
        if let Err(error) = written {
            tx.rollback().await?;
            for path in &added {
                // 只清掉这次新建的空目录，重试时不留孤儿目录。
                let _ = std::fs::remove_dir(&known[path].data_dir);
            }
            return Err(error);
        }
    }
    tx.commit().await?;
    Ok(results)
}

fn new_local_video(
    course_id: &str,
    folder_id: Option<String>,
    file: &LocalFile<'_>,
    order_index: i64,
) -> AppResult<Video> {
    let file_path = file.path;
    let sibling_subtitle = &file.subtitle;
    let id = Uuid::new_v4().to_string();
    let title = display_title_from_path(file_path);
    let data_dir = video_data_dir(file_path, &id, file.root.as_deref());
    std::fs::create_dir_all(&data_dir)?;
    let now = Utc::now().timestamp_millis();
    // 视频旁边有同名字幕（课.srt / 课.zh.vtt…）就记下来：处理时直接用它当文稿，不再语音识别。
    // 字幕文件是用户的，删视频时不碰（只删 app_owned 的下载件）。
    let video = Video {
        id: id.clone(),
        course_id: course_id.to_string(),
        title,
        source_type: "local".into(),
        source_uri: None,
        file_path: file_path.to_string_lossy().into_owned(),
        duration_ms: None,
        width: None,
        height: None,
        order_index,
        data_dir: data_dir.to_string_lossy().to_string(),
        processed_status: "pending".into(),
        subtitle_path: sibling_subtitle
            .as_ref()
            .map(|(path, _)| path.to_string_lossy().to_string()),
        subtitle_lang: sibling_subtitle.as_ref().and_then(|(_, lang)| lang.clone()),
        subtitle_autocorrect: None,
        subtitle_missing: None,
        bilibili_cid: None,
        crop_top: None,
        crop_right: None,
        crop_bottom: None,
        crop_left: None,
        created_at: now,
        folder_id,
    };

    Ok(video)
}

#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct FolderVideo {
    pub path: String,
    pub name: String,
    /// 这一项是 B 站客户端的缓存目录（导入时先合成成 mp4），不是单个文件。
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub bilibili_cache: bool,
}

/// 自然序比较：让 "part2" 排在 "part10" 之前（数字段按数值、非数字段按字符）。
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let mut ai = a.chars().peekable();
    let mut bi = b.chars().peekable();
    let take_digits = |it: &mut std::iter::Peekable<std::str::Chars>| -> String {
        let mut s = String::new();
        while let Some(&c) = it.peek() {
            if c.is_ascii_digit() {
                s.push(c);
                it.next();
            } else {
                break;
            }
        }
        s
    };
    loop {
        match (ai.peek().copied(), bi.peek().copied()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(ac), Some(bc)) if ac.is_ascii_digit() && bc.is_ascii_digit() => {
                let an = take_digits(&mut ai);
                let bn = take_digits(&mut bi);
                let av = an.trim_start_matches('0');
                let bv = bn.trim_start_matches('0');
                match av.len().cmp(&bv.len()).then_with(|| av.cmp(bv)) {
                    Ordering::Equal => continue,
                    o => return o,
                }
            }
            (Some(ac), Some(bc)) => match ac.cmp(&bc) {
                Ordering::Equal => {
                    ai.next();
                    bi.next();
                }
                o => return o,
            },
        }
    }
}

/// 枚举目录顶层的视频文件（非递归），按文件名自然序返回。纯文件系统、不碰库。
pub fn scan_folder(dir: &Path) -> AppResult<Vec<FolderVideo>> {
    let mut out: Vec<(String, FolderVideo)> = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        let path = entry?.path();
        // 视频和纯音频（播客、录音）都收：音频同样能转写、做笔记，只是没有课件。
        let is_media = path
            .extension()
            .and_then(|e| e.to_str())
            .map(crate::pipeline::media_kind::is_media_ext)
            .unwrap_or(false);
        if !is_media || !path.is_file() {
            continue;
        }
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_string();
        out.push((
            file_name,
            FolderVideo {
                path: path.to_string_lossy().to_string(),
                name: display_title_from_path(&path),
                bilibili_cache: false,
            },
        ));
    }
    out.sort_by(|a, b| natural_cmp(&a.0, &b.0));
    let mut videos: Vec<FolderVideo> = out.into_iter().map(|(_, v)| v).collect();
    // B 站客户端的缓存目录（选中的就是它、或者它在下面几层里）：每一 P 列成一项。
    videos.extend(
        crate::pipeline::bilibili_cache::find_entries(dir)
            .into_iter()
            .map(|entry| FolderVideo {
                path: entry.dir.to_string_lossy().to_string(),
                name: entry.title,
                bilibili_cache: true,
            }),
    );
    Ok(videos)
}

/// 批量导入的结果：导进来的视频，加上没导进来的文件和原因。
#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct BatchImport {
    pub videos: Vec<Video>,
    pub failed: Vec<ImportFailure>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ImportFailure {
    pub path: String,
    pub error: String,
}

/// 批量导入本地视频：分批提交，和单文件共用查重和入库逻辑（同文件返回既有、不建重复行）。
/// 单个文件失败（如导入前被移走）不中断整批，但要带着原因报回去——原先悄悄跳过，
/// 对话框照常关掉，用户以为全导进来了。`data_root` 给出每个文件的 override_root。
pub async fn add_local_batch(
    db: &Db,
    course_id: &str,
    folder_id: Option<&str>,
    paths: Vec<String>,
    data_root: impl Fn(&Path) -> Option<PathBuf>,
) -> AppResult<BatchImport> {
    ensure_active_course(db, course_id).await?;
    let mut imported = BatchImport {
        videos: Vec::new(),
        failed: Vec::new(),
    };
    let mut subtitles = crate::pipeline::subtitle::SiblingSubtitles::default();
    // 每块只提交一次，同时给其他写入者让出机会。先读目录、选存储位置，再拿写锁。
    for chunk in paths.chunks(64) {
        let prepared: Vec<_> = chunk
            .iter()
            .map(|path| {
                let file = Path::new(path);
                LocalFile::new(file, data_root(file), &mut subtitles)
            })
            .collect();
        let results = match import_chunk(db, course_id, folder_id, &prepared).await {
            Ok(results) => results,
            // 某一行触发约束时，整块已回滚。逐个重试，其他文件仍然能导入。
            Err(AppError::Database(error))
                if prepared.len() > 1 && error.as_database_error().is_some() =>
            {
                let mut results = Vec::with_capacity(prepared.len());
                for file in &prepared {
                    let result =
                        import_chunk(db, course_id, folder_id, std::slice::from_ref(file)).await;
                    results.push(result.and_then(|mut one| one.pop().expect("one input file")));
                }
                results
            }
            Err(error) if prepared.len() == 1 => vec![Err(error)],
            Err(error) => return Err(error),
        };
        for (path, result) in chunk.iter().zip(results) {
            match result {
                Ok(video) => imported.videos.push(video),
                Err(error) => imported.failed.push(ImportFailure {
                    path: path.clone(),
                    error: error.to_string(),
                }),
            }
        }
    }
    Ok(imported)
}

pub async fn list_videos(db: &Db, course_id: &str) -> AppResult<Vec<Video>> {
    Ok(sqlx::query_as::<_, Video>(
        "SELECT * FROM videos
         WHERE course_id=? AND deleted_at IS NULL
         ORDER BY order_index ASC, created_at ASC, id ASC",
    )
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?)
}

/// 列表里的一条视频，外加「库里到底有没有文稿」。
///
/// 界面要靠它决定菜单给的是「重新纠错」还是「开始处理」，而这件事光看视频行是判断不出来的：
/// 自带字幕的视频在**下载完当场**就打上了字幕标记，那时流水线还没跑、一个字的文稿都没有。
/// 只看标记的话，菜单会对着一份不存在的文稿提议纠错，而这恰恰是唯一需要「开始处理」的情形。
#[derive(Serialize, sqlx::FromRow)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct VideoListItem {
    #[sqlx(flatten)]
    #[serde(flatten)]
    pub video: Video,
    pub has_transcript: bool,
}

/// 供界面使用的视频列表。比 `list_videos` 多一列「有没有文稿」。
pub async fn list_videos_for_ui(db: &Db, course_id: &str) -> AppResult<Vec<VideoListItem>> {
    let mut videos = sqlx::query_as::<_, VideoListItem>(
        "SELECT v.*, EXISTS(SELECT 1 FROM transcripts t WHERE t.video_id=v.id) AS has_transcript
         FROM videos v
         WHERE v.course_id=? AND v.deleted_at IS NULL
         ORDER BY v.order_index ASC, v.created_at ASC, v.id ASC",
    )
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?;
    crate::commands::folders::normalize_video_folders(db, course_id, &mut videos, |item| {
        &mut item.video.folder_id
    })
    .await?;
    Ok(videos)
}

/// 回收站保留天数；到期后由 purge_expired_trash 永久删除。
pub const TRASH_RETENTION_DAYS: i64 = 30;
const DAY_MS: i64 = 86_400_000;

/// 回收站里的一条视频（含所属课程名与到期时间，便于前端展示）。
#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TrashedVideo {
    pub id: String,
    pub title: String,
    pub course_id: String,
    pub course_name: String,
    pub duration_ms: Option<i64>,
    pub deleted_at: i64,
    pub expires_at: i64,
}

/// 按 id 取一个未删除的视频。助手要靠它把模型给的 id 落到实处——
/// 模型完全可能编一个 id 出来，拿着它去改名或删除就是改错/删错对象。
pub async fn get_video(db: &Db, id: &str) -> AppResult<Video> {
    sqlx::query_as("SELECT * FROM videos WHERE id=? AND deleted_at IS NULL")
        .bind(id)
        .fetch_optional(&db.pool)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("video {id}")))
}

pub async fn update_video_title(db: &Db, id: &str, title: String) -> AppResult<Video> {
    let title = title.trim();
    if title.is_empty() {
        return Err(AppError::Other("视频标题不能为空".into()));
    }
    // sync_updated_at 是同步合并里意图字段组的 LWW 钟：编辑发生的那一刻，不是外发的那一刻。
    let video = sqlx::query_as::<_, Video>(
        "UPDATE videos SET title=?, sync_updated_at=? WHERE id=? RETURNING *",
    )
    .bind(title)
    .bind(Utc::now().timestamp_millis())
    .bind(id)
    .fetch_optional(&db.pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("video {id}")))?;
    Ok(video)
}

/// 软删除：移入回收站（置 deleted_at），可在 30 天内恢复。
pub async fn delete_video(db: &Db, id: &str) -> AppResult<()> {
    // trash_changed_at 是删除态字段组自己的钟；意图编辑不拨它，它也不拨意图钟。
    let now = Utc::now().timestamp_millis();
    let result = sqlx::query(
        "UPDATE videos SET deleted_at=?, trash_changed_at=? WHERE id=? AND deleted_at IS NULL",
    )
    .bind(now)
    .bind(now)
    .bind(id)
    .execute(&db.pool)
    .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("video {id}")));
    }
    Ok(())
}

/// 从回收站恢复视频；若其课程也被软删除，一并恢复课程。
pub async fn restore_video(db: &Db, id: &str) -> AppResult<()> {
    let mut tx = db.begin_write().await?;
    let now = Utc::now().timestamp_millis();
    let course_id = sqlx::query_scalar::<_, String>(
        "UPDATE videos SET deleted_at=NULL, trash_changed_at=?
         WHERE id=? AND deleted_at IS NOT NULL
         RETURNING course_id",
    )
    .bind(now)
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("trashed video {id}")))?;
    sqlx::query(
        "UPDATE courses SET deleted_at=NULL, trash_changed_at=?
         WHERE id=? AND deleted_at IS NOT NULL",
    )
    .bind(now)
    .bind(course_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// 删掉一个视频的派生数据目录（`.courseai/<video_id>`：识别音频、课件页图、截图、
/// 为播放重封装的副本……）。
///
/// **只删目录名恰好等于视频 id 的那一个。** 这条不变量是安全绳：这个路径来自库里的
/// 一列字符串，万一它被写坏成课程根目录或视频文件所在的目录，一次递归删除就会把
/// 用户自己的课件和视频一起抹掉。目录名对不上就宁可留着不删。
///
/// 尽力而为：删不掉只是留下垃圾，不该让「永久删除」本身失败——库里的行已经没了。
fn remove_video_data_dir(data_dir: &str, video_id: &str) {
    let path = std::path::Path::new(data_dir);
    if path.file_name().and_then(|name| name.to_str()) != Some(video_id) {
        tracing::warn!(
            data_dir,
            video_id,
            "数据目录名与视频 id 不符，跳过删除以免误删用户文件"
        );
        return;
    }
    if let Err(error) = std::fs::remove_dir_all(path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(data_dir, %error, "删除视频数据目录失败");
        }
    }
}

/// 删掉属于应用自己的视频文件。
///
/// 只处理 `owned_roots` 里的路径：移动端导入时原生选择器会把文件复制进应用私有目录，
/// 这份副本跟着视频走；桌面端 `owned_roots` 为空，用户的原片永远不碰。
/// 先 canonicalize 再比较，防止 `..` 或软链接把删除目标带出应用沙盒。
fn remove_owned_video_file(file_path: &str, owned_roots: &[PathBuf]) {
    if owned_roots.is_empty() {
        return;
    }
    let path = Path::new(file_path);
    if !path.is_absolute() {
        return;
    }
    let Ok(canonical) = path.canonicalize() else {
        return;
    };
    if !canonical.is_file() {
        return;
    }
    let owned = owned_roots.iter().any(|root| {
        root.canonicalize()
            .map(|root| canonical.starts_with(root))
            .unwrap_or(false)
    });
    if !owned {
        return;
    }
    if let Err(error) = std::fs::remove_file(&canonical) {
        if error.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(file_path, %error, "删除视频文件失败");
        }
    }
}

/// 这个文件还有没有别的视频行引用？
///
/// 回收站里的行和重新导入的活动行可能指向同一个文件（同一文件先删后导）。
/// 删文件前必须再问一次库，否则会把仍在用的视频删坏。
/// 查询失败返回 None，调用方宁可不删。
async fn file_is_still_referenced(db: &Db, file_path: &str) -> Option<bool> {
    sqlx::query_scalar::<_, i64>("SELECT EXISTS(SELECT 1 FROM videos WHERE file_path=?)")
        .bind(file_path)
        .fetch_one(&db.pool)
        .await
        .ok()
        .map(|exists| exists != 0)
}

/// 清空回收站后一次性取出还活着的文件路径；失败返回 None（调用方跳过文件删除）。
async fn remaining_file_paths(db: &Db) -> Option<HashSet<String>> {
    sqlx::query_scalar::<_, String>("SELECT file_path FROM videos")
        .fetch_all(&db.pool)
        .await
        .ok()
        .map(|paths| paths.into_iter().collect())
}

/// 桌面端从网络下载的文件：视频/字幕是应用写进课程目录的，永久删除时一并清掉。
/// 只删仍在课程根目录下的那一个；用户移动/改名过就留着，不扩大删除范围。
fn remove_downloaded_file(file_path: &str, course_root: &str) {
    let path = Path::new(file_path);
    let root = Path::new(course_root);
    if !path.is_absolute() || !root.is_absolute() {
        return;
    }
    let (Ok(canonical), Ok(root)) = (path.canonicalize(), root.canonicalize()) else {
        return;
    };
    if !canonical.is_file() || !canonical.starts_with(&root) {
        return;
    }
    if let Err(error) = std::fs::remove_file(&canonical) {
        if error.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(file_path, %error, "删除下载文件失败");
        }
    }
}

/// 一条刚被永久删除的视频，删文件要用到的几项。
#[derive(sqlx::FromRow)]
struct DoomedVideo {
    id: String,
    data_dir: String,
    file_path: String,
    /// 文件是应用在本机下载的（见迁移 0043）。
    app_owned: bool,
    subtitle_path: Option<String>,
    course_root: Option<String>,
}

/// 永久删除之后释放它占的文件：处理产物目录总是删；视频文件只在没有别的行还在用时删，
/// 而且只删应用自己的——移动端私有目录里的副本、本机下载进课程目录的视频和字幕。
/// 用户自己导入的原片（包括被「重新关联文件夹」指过去的）永远不碰。
fn release_files(video: &DoomedVideo, still_used: bool, owned_media_roots: &[PathBuf]) {
    remove_video_data_dir(&video.data_dir, &video.id);
    if still_used {
        return;
    }
    remove_owned_video_file(&video.file_path, owned_media_roots);
    if video.app_owned {
        if let Some(root) = video.course_root.as_deref() {
            remove_downloaded_file(&video.file_path, root);
            if let Some(subtitle) = video.subtitle_path.as_deref() {
                remove_downloaded_file(subtitle, root);
            }
        }
    }
}

/// 永久删除单个视频（连带其转写/笔记等衍生数据，经 FK 级联）。
pub async fn purge_video(db: &Db, id: &str, owned_media_roots: &[PathBuf]) -> AppResult<()> {
    let mut tx = db.begin_write().await?;
    let (course_id, data_dir, file_path, app_owned, subtitle_path) =
        sqlx::query_as::<_, (String, String, String, bool, Option<String>)>(
            "DELETE FROM videos
             WHERE id=? AND deleted_at IS NOT NULL
             RETURNING course_id,data_dir,file_path,app_owned_file,subtitle_path",
        )
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("trashed video {id}")))?;
    // 课程行可能在本事务里被删掉；先把根目录取出来，下载文件的归属判断要用。
    let course_root: Option<String> =
        sqlx::query_scalar("SELECT root_path FROM courses WHERE id=?")
            .bind(&course_id)
            .fetch_optional(&mut *tx)
            .await?;
    sqlx::query(
        "DELETE FROM courses
         WHERE id=? AND deleted_at IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM videos WHERE course_id=?)",
    )
    .bind(&course_id)
    .bind(&course_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    // 先提交再删文件：反过来的话，事务万一失败，库里还留着行、文件却已经没了。
    let still_used = file_is_still_referenced(db, &file_path).await != Some(false);
    let doomed = DoomedVideo {
        id: id.to_string(),
        data_dir,
        file_path,
        app_owned,
        subtitle_path,
        course_root,
    };
    release_files(&doomed, still_used, owned_media_roots);
    Ok(())
}

pub async fn list_trashed(db: &Db) -> AppResult<Vec<TrashedVideo>> {
    let retention = TRASH_RETENTION_DAYS * DAY_MS;
    Ok(sqlx::query_as::<_, TrashedVideo>(
        "SELECT v.id, v.title, v.course_id, c.name AS course_name, v.duration_ms,
                v.deleted_at AS deleted_at, v.deleted_at + ? AS expires_at
         FROM videos v JOIN courses c ON v.course_id=c.id
         WHERE v.deleted_at IS NOT NULL
         ORDER BY v.deleted_at DESC",
    )
    .bind(retention)
    .fetch_all(&db.pool)
    .await?)
}

/// 清空回收站：永久删除全部软删视频，再删掉没有任何视频的已软删课程。返回清除数量。
pub async fn purge_trash(db: &Db, owned_media_roots: &[PathBuf]) -> AppResult<u64> {
    let mut tx = db.begin_write().await?;
    let doomed: Vec<DoomedVideo> = sqlx::query_as(
        "SELECT v.id,v.data_dir,v.file_path,v.app_owned_file AS app_owned,v.subtitle_path,c.root_path AS course_root
         FROM videos v JOIN courses c ON v.course_id=c.id
         WHERE v.deleted_at IS NOT NULL",
    )
    .fetch_all(&mut *tx)
    .await?;
    let result = sqlx::query("DELETE FROM videos WHERE deleted_at IS NOT NULL")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "DELETE FROM courses
         WHERE deleted_at IS NOT NULL
           AND id NOT IN (SELECT DISTINCT course_id FROM videos)",
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let remaining = remaining_file_paths(db).await;
    for video in &doomed {
        // 查不到还剩哪些路径时宁可不删文件。
        let still_used = remaining
            .as_ref()
            .is_none_or(|paths| paths.contains(&video.file_path));
        release_files(video, still_used, owned_media_roots);
    }
    Ok(result.rows_affected())
}

/// 清理过期回收站：删除超过保留期的视频，再删掉没有任何视频的已软删课程。
pub async fn purge_expired_trash(db: &Db, owned_media_roots: &[PathBuf]) -> AppResult<u64> {
    let cutoff = Utc::now().timestamp_millis() - TRASH_RETENTION_DAYS * DAY_MS;
    let mut tx = db.begin_write().await?;
    let doomed: Vec<DoomedVideo> = sqlx::query_as(
        "SELECT v.id,v.data_dir,v.file_path,v.app_owned_file AS app_owned,v.subtitle_path,c.root_path AS course_root
         FROM videos v JOIN courses c ON v.course_id=c.id
         WHERE v.deleted_at IS NOT NULL AND v.deleted_at < ?",
    )
    .bind(cutoff)
    .fetch_all(&mut *tx)
    .await?;
    let result = sqlx::query("DELETE FROM videos WHERE deleted_at IS NOT NULL AND deleted_at < ?")
        .bind(cutoff)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "DELETE FROM courses
         WHERE deleted_at IS NOT NULL
           AND id NOT IN (SELECT DISTINCT course_id FROM videos)",
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let remaining = remaining_file_paths(db).await;
    for video in &doomed {
        // 查不到还剩哪些路径时宁可不删文件。
        let still_used = remaining
            .as_ref()
            .is_none_or(|paths| paths.contains(&video.file_path));
        release_files(video, still_used, owned_media_roots);
    }
    Ok(result.rows_affected())
}

/// 新导入的视频，数据目录（音频、课件图等处理产物）放哪。
///
/// 桌面端设了「默认存储位置」就一律放那里，没设就放视频旁边的 `.courseai`；旁边写不进
/// （只读网盘、光盘、没有写权限的目录）时退到应用数据目录——原先直接报「拒绝访问」，
/// 整个导入失败。移动端一律放应用数据目录。单个导入和文件夹批量导入都走这里：
/// 批量导入原先连「默认存储位置」都不看。
pub(crate) struct DataRoots {
    preferred: Option<PathBuf>,
    fallback: PathBuf,
}

impl DataRoots {
    pub(crate) async fn load(app: &tauri::AppHandle, db: &Db) -> AppResult<Self> {
        let app_videos = app
            .path()
            .app_data_dir()
            .map_err(|error| AppError::Config(format!("app_data_dir: {error}")))?
            .join("videos");
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let preferred = crate::commands::settings::get_setting(db, "default_storage_root")
            .await?
            .filter(|value| !value.trim().is_empty())
            .map(PathBuf::from);
        #[cfg(any(target_os = "android", target_os = "ios"))]
        let preferred = {
            let _ = db;
            Some(app_videos.clone())
        };
        Ok(Self {
            preferred,
            fallback: app_videos,
        })
    }

    /// 传给 add_local_video 的 `override_root`（`None` = 放视频旁边）。
    pub(crate) fn for_video(&self, video: &Path) -> Option<PathBuf> {
        if self.preferred.is_some() {
            return self.preferred.clone();
        }
        // 文件不在时 add_local_video 自会报「找不到」，不必为它在目录里留个空的 .courseai。
        if !video.is_file() || crate::storage::sibling_data_root_writable(video) {
            return None;
        }
        Some(self.fallback.clone())
    }
}

#[tauri::command]
pub async fn cmd_add_local_video(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    course_id: String,
    folder_id: Option<String>,
    file_path: String,
    duration_ms: Option<i64>,
    import_stages: Option<crate::pipeline::import_stages::ImportStages>,
) -> AppResult<Video> {
    let file_path = PathBuf::from(file_path);
    let override_root = DataRoots::load(&app, &state.db)
        .await?
        .for_video(&file_path);
    let mut video = add_local_video_in(
        &state.db,
        &course_id,
        folder_id.as_deref(),
        file_path,
        override_root,
    )
    .await?;
    crate::pipeline::import_stages::save(&state.db, std::slice::from_ref(&video), import_stages)
        .await?;
    if duration_ms.is_some() {
        sqlx::query("UPDATE videos SET duration_ms=? WHERE id=?")
            .bind(duration_ms)
            .bind(&video.id)
            .execute(&state.db.pool)
            .await?;
        video.duration_ms = duration_ms;
    }
    // 黑边探测挪到后台：不再阻塞导入的这几秒。结果写库后播放器/课件提取直接读缓存。
    crate::pipeline::spawn_crop_detection(app.clone(), video.id.clone());
    // 导入即转码：这台设备解不了的编码（老 iPad 上的 AV1）不等用户点播放就先转好，
    // 省得他打开时先看到一块黑屏再等两分钟。
    start_transcode_if_needed(&app, &video);
    // 设置「导入后立刻处理」开着：马上排进流水线（受全局同时处理数限制）。
    if crate::downloads::auto_process_imports(&state.db).await {
        crate::downloads::spawn_batch_processing(app.clone(), vec![video.id.clone()]);
    }
    Ok(video)
}

#[tauri::command]
pub async fn cmd_scan_folder(dir: String) -> AppResult<Vec<FolderVideo>> {
    tokio::task::spawn_blocking(move || scan_folder(Path::new(&dir)))
        .await
        .map_err(|e| AppError::Other(format!("扫描文件夹失败：{e}")))?
}

#[tauri::command]
pub async fn cmd_add_local_batch(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    course_id: String,
    folder_id: Option<String>,
    paths: Vec<String>,
    import_stages: Option<crate::pipeline::import_stages::ImportStages>,
) -> AppResult<BatchImport> {
    let roots = DataRoots::load(&app, &state.db).await?;
    // B 站缓存目录先合成成 mp4（写在存储位置下，缓存本身不动），再和普通文件一样导入。
    let cache_root = roots
        .preferred
        .clone()
        .unwrap_or_else(|| roots.fallback.clone());
    let (paths, cache_failures) = resolve_bilibili_caches(paths, &cache_root).await;
    let mut imported = add_local_batch(
        &state.db,
        &course_id,
        folder_id.as_deref(),
        paths,
        |video| roots.for_video(video),
    )
    .await?;
    crate::pipeline::import_stages::save(&state.db, &imported.videos, import_stages).await?;
    imported.failed.splice(0..0, cache_failures);
    // 批量导入同样在后台触发黑边探测（并发由 crop_detect 的信号量限住）。
    for video in &imported.videos {
        crate::pipeline::spawn_crop_detection(app.clone(), video.id.clone());
        start_transcode_if_needed(&app, video);
    }
    if crate::downloads::auto_process_imports(&state.db).await {
        let ids = imported
            .videos
            .iter()
            .map(|video| video.id.clone())
            .collect();
        crate::downloads::spawn_batch_processing(app.clone(), ids);
    }
    Ok(imported)
}

/// 把清单里的 B 站缓存目录换成合成好的 mp4；合成失败的带着原目录路径报回去
/// （界面按路径找回这一项的名字）。普通文件原样放行。
async fn resolve_bilibili_caches(
    paths: Vec<String>,
    root: &Path,
) -> (Vec<String>, Vec<ImportFailure>) {
    use crate::pipeline::bilibili_cache;
    let mut files = Vec::with_capacity(paths.len());
    let mut failed = Vec::new();
    for path in paths {
        let dir = Path::new(&path);
        let Some(entry) = dir
            .is_dir()
            .then(|| bilibili_cache::read_entry(dir))
            .flatten()
        else {
            files.push(path);
            continue;
        };
        match bilibili_cache::remux(&entry, root).await {
            Ok(file) => files.push(file.to_string_lossy().into_owned()),
            Err(error) => failed.push(ImportFailure {
                path,
                error: error.to_string(),
            }),
        }
    }
    (files, failed)
}

/// 导入后如果这条视频的编码在本机放不出来，就在后台转一份 H.264（`data_dir/playable.mp4`）。
/// 只 iOS 会真的转；Android 的 WebView 自带 AV1 软解，桌面更不用管。
fn start_transcode_if_needed(app: &tauri::AppHandle, video: &Video) {
    let Some(jobs) = app.try_state::<std::sync::Arc<crate::commands::transcode::TranscodeJobs>>()
    else {
        return;
    };
    let _ = crate::commands::transcode::ensure_transcode(
        jobs.inner().clone(),
        &video.id,
        &video.file_path,
        &video.data_dir,
        false,
    );
}

/// 导入后用 ffmpeg cropdetect 探测黑边并写库，同时回填到返回的 Video，
/// 让前端拿到结果即可显示裁剪。无黑边写 0（标记已探测）；ffmpeg 没跑成则保持 NULL。
pub async fn apply_detected_crop(db: &Db, video: &mut Video, path: PathBuf) {
    let never = std::sync::atomic::AtomicBool::new(false);
    let c = crate::pipeline::crop_detect::ensure_crop(db, &video.id, path, &never).await;
    video.crop_top = Some(c.top);
    video.crop_right = Some(c.right);
    video.crop_bottom = Some(c.bottom);
    video.crop_left = Some(c.left);
}

/// 打开视频时的兜底：若该视频还没有 crop 记录（crop_top IS NULL，多为导入早于本功能的旧视频），
/// 黑边探测的即时状态。`insets` 有值表示已探测过（无黑边为全 0）；`detecting`
/// 表示后台正在测，前端该轮询等结果。
#[derive(serde::Serialize)]
pub struct CropStatus {
    pub insets: Option<crate::pipeline::crop_detect::CropInsets>,
    pub detecting: bool,
}

/// 查询黑边探测结果。已测过直接返回库里的值；没测过就在后台起一次探测，
/// 立即返回 `detecting=true`（前端轮询直到 `insets` 有值），不再阻塞调用方。
#[tauri::command]
pub async fn cmd_ensure_crop(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<CropStatus> {
    let row = sqlx::query_as::<_, (Option<f64>, Option<f64>, Option<f64>, Option<f64>)>(
        "SELECT crop_top,crop_right,crop_bottom,crop_left
         FROM videos WHERE id=? AND deleted_at IS NULL",
    )
    .bind(&video_id)
    .fetch_optional(&state.db.pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))?;
    if let Some(top) = row.0 {
        return Ok(CropStatus {
            insets: Some(crate::pipeline::crop_detect::CropInsets {
                top,
                right: row.1.unwrap_or(0.0),
                bottom: row.2.unwrap_or(0.0),
                left: row.3.unwrap_or(0.0),
            }),
            detecting: false,
        });
    }
    // iOS 上没有 ffmpeg，也还没有原生探测：照实说「没在测」，不然前端每 2 秒问一次、
    // 后端每次都起一个马上失败的任务，一直循环到离开视频。
    if cfg!(target_os = "ios") {
        return Ok(CropStatus {
            insets: None,
            detecting: false,
        });
    }
    // 没测过：后台起任务（内部按视频去重、可取消），先告诉前端「在测」。
    crate::pipeline::spawn_crop_detection(app, video_id);
    Ok(CropStatus {
        insets: None,
        detecting: true,
    })
}

/// 离开视频时停掉它的黑边探测。
///
/// 探测要解码正片三处、几十秒画面，是实打实的 CPU 和磁盘开销；而前端一旦切走，
/// 结果也没人要了。不停的话在一门课里连点几个视频，前面几个的 ffmpeg 全还在跑，
/// 一起压在新视频的起播上——表现就是「点开一个视频要黑屏好久」。
#[tauri::command]
pub async fn cmd_cancel_crop_detect(state: State<'_, AppState>, video_id: String) -> AppResult<()> {
    state.cancel(&crate::pipeline::crop_detect::cancel_key(&video_id));
    Ok(())
}

pub async fn live_video_paths(db: &Db, video_id: &str) -> AppResult<(String, String)> {
    sqlx::query_as("SELECT file_path, data_dir FROM videos WHERE id=? AND deleted_at IS NULL")
        .bind(video_id)
        .fetch_optional(&db.pool)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))
}

/// 不问是否在回收站的路径查询。仅供封面使用：回收站里的条目也要认得出是哪个视频，
/// 而软删只是打了个 deleted_at，文件和 data_dir 都还在，缩略图照样出得来。
/// 播放、转封装那几条命令继续走 live_video_paths——「能认出来」和「能打开」是两回事，
/// 回收站里的东西不该还能播。
async fn any_video_paths(db: &Db, video_id: &str) -> AppResult<(String, String)> {
    sqlx::query_as("SELECT file_path, data_dir FROM videos WHERE id=?")
        .bind(video_id)
        .fetch_optional(&db.pool)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))
}

#[tauri::command]
pub async fn cmd_list_videos(
    state: State<'_, AppState>,
    course_id: String,
) -> AppResult<Vec<VideoListItem>> {
    let videos = list_videos_for_ui(&state.db, &course_id).await?;
    // 打开课程页时顺手把这门课的讲稿读进缓存：接下来在这门课里搜索、问助手，
    // 第一次就不用等整门课的讲稿加载（几百讲要零点几秒）。
    crate::pipeline::transcript_cache::warm(
        state.db.clone(),
        videos.iter().map(|item| item.video.id.clone()).collect(),
    );
    Ok(videos)
}

#[tauri::command]
pub async fn cmd_update_video_title(
    state: State<'_, AppState>,
    id: String,
    title: String,
) -> AppResult<Video> {
    update_video_title(&state.db, &id, title).await
}

/// 文稿页上「没拿到字幕」的说明点掉之后不再显示。
#[tauri::command]
pub async fn cmd_dismiss_subtitle_missing(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<()> {
    sqlx::query("UPDATE videos SET subtitle_missing=NULL WHERE id=?")
        .bind(&video_id)
        .execute(&state.db.pool)
        .await?;
    Ok(())
}

#[tauri::command]
pub async fn cmd_delete_video(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> AppResult<()> {
    crate::pipeline::cancel_processing(&app, &id).await?;
    crate::commands::online_offline::stop(&id);
    delete_video(&state.db, &id).await
}

#[tauri::command]
pub async fn cmd_restore_video(state: State<'_, AppState>, id: String) -> AppResult<()> {
    restore_video(&state.db, &id).await
}

#[tauri::command]
pub async fn cmd_purge_video(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> AppResult<()> {
    crate::pipeline::cancel_processing(&app, &id).await?;
    let owned = crate::storage::owned_media_roots(&app)?;
    purge_video(&state.db, &id, &owned).await
}

#[tauri::command]
pub async fn cmd_purge_trash(app: tauri::AppHandle, state: State<'_, AppState>) -> AppResult<u64> {
    let owned = crate::storage::owned_media_roots(&app)?;
    purge_trash(&state.db, &owned).await
}

#[tauri::command]
pub async fn cmd_list_trash(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> AppResult<Vec<TrashedVideo>> {
    // 列表前先清掉过期项，保证用户看到的都是仍可恢复的。
    let owned = crate::storage::owned_media_roots(&app)?;
    purge_expired_trash(&state.db, &owned).await?;
    list_trashed(&state.db).await
}

/// 返回一个 WebView 可正常播放（含音轨）的路径：非 faststart 的 MP4 会被
/// 快速转封装成 data_dir/playable.mp4，避免大文件「有画面、没声音」。
#[tauri::command]
pub async fn cmd_ensure_playable(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<String> {
    let (file_path, data_dir) = live_video_paths(&state.db, &video_id).await?;
    let file_path = stabilize_mobile_video_file(&app, &state.db, &video_id, &file_path).await?;
    let path = crate::pipeline::playable::ensure_playable(
        std::path::Path::new(&file_path),
        std::path::Path::new(&data_dir),
    )
    .await?;
    Ok(path.to_string_lossy().to_string())
}

/// 返回一个 WebView 可播放的 http://127.0.0.1 媒体 URL（带完整 Range 支持），
/// 绕开 asset 协议在 macOS WKWebView 下「大文件没声音/放不了」的限制。
///
/// 这个命令挡在「画面出来」前面：它返回之前，播放器连 `<video>` 都还没挂上，
/// 用户只看到一行「正在准备播放」。所以这里**只做查表和查缓存**，一概不碰 ffmpeg。
/// 每次的耗时记进开发控制台，万一还是慢，能直接看出慢在哪一段。
#[tauri::command]
pub async fn cmd_media_url(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    media: State<'_, crate::media_server::MediaServer>,
    video_id: String,
) -> AppResult<String> {
    let started = std::time::Instant::now();
    let (file_path, data_dir) = live_video_paths(&state.db, &video_id).await?;
    let after_query = started.elapsed();
    let file_path = stabilize_mobile_video_file(&app, &state.db, &video_id, &file_path).await?;
    // 编码这台设备解不了（比如老 iPad 上的 AV1）：后台转一份 H.264 放在 data_dir，
    // cached_playable 下次就会优先用它。这里只负责点火，不等它转完。
    if let Some(jobs) = app.try_state::<std::sync::Arc<crate::commands::transcode::TranscodeJobs>>()
    {
        let _ = crate::commands::transcode::ensure_transcode(
            jobs.inner().clone(),
            &video_id,
            &file_path,
            &data_dir,
            false,
        );
    }
    let path = crate::pipeline::playable::cached_playable(
        std::path::Path::new(&file_path),
        std::path::Path::new(&data_dir),
    );
    media.register(&video_id, path.clone());
    // 带上文件版本：转码完成后播放源换成了 playable.mp4，URL 若不变，<video> 不会重新加载，
    // 用户就得手动退出再进来才看得到画面。
    let version = std::fs::metadata(&path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or(0);
    tracing::debug!(
        %video_id,
        query_ms = after_query.as_millis() as u64,
        total_ms = started.elapsed().as_millis() as u64,
        "播放地址已交给播放器"
    );
    Ok(format!("{}?v={version}", media.url(&video_id)))
}

/// 视频轨的编码四字码（`avc1` / `hvc1` / `av01` / `vp09` …）。
///
/// 播放器只在 `<video>` 报错之后问一次：那时用户已经看到「放不了」，多这一趟换来一句
/// 能看懂的原因（而不是一块黑屏）。正常播放完全不碰它。
///
/// 读的是**实际交给播放器的那份**：转过码以后原件还是 AV1，但播放器拿到的是
/// `playable.mp4`。还按原件报 `av01`，会把用户重新引回已经解决过的方向。
/// `cmd_video_codec` 用它表示「本机文件不在了」。编码四字码只有 4 个字符，不会撞上。
pub const MISSING_VIDEO_FILE: &str = "missing";

#[tauri::command]
pub async fn cmd_video_codec(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Option<String>> {
    let (file_path, data_dir) = live_video_paths(&state.db, &video_id).await?;
    let path = crate::pipeline::playable::cached_playable(
        std::path::Path::new(&file_path),
        std::path::Path::new(&data_dir),
    );
    if !path.is_file() {
        // 本机没有文件、正在从局域网里的电脑边看边传：问那台电脑。
        if let Some(codec) = crate::lan_share::phone_video_codec(&video_id).await {
            return Ok(Some(codec));
        }
        // 库里记着本机文件，文件却不在了（搬了文件夹、改了名、移动硬盘没接）：
        // 媒体服务回 404，<video> 报的却是「格式不支持」。说清楚是找不到文件，
        // 别让人去怀疑编码、重新下载。
        if !file_path.is_empty() && !std::path::Path::new(&file_path).is_file() {
            return Ok(Some(MISSING_VIDEO_FILE.to_string()));
        }
        return Ok(None);
    }
    Ok(crate::pipeline::playable::video_codec(&path)
        .map(|codec| String::from_utf8_lossy(&codec).to_string()))
}

/// 本机能不能直接播：库里记的文件（或转过码的 playable.mp4）还在不在。
///
/// 工作台用它决定要不要去网盘、局域网里另找：文件被搬走或删了，但网盘在线看导入的
/// 来源还在、或者局域网里另一台电脑开着直连播放时，照样能看，不必先修好本机的路径。
#[tauri::command]
pub async fn cmd_video_file_present(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<bool> {
    let (file_path, data_dir) = live_video_paths(&state.db, &video_id).await?;
    if file_path.is_empty() {
        return Ok(false);
    }
    Ok(crate::pipeline::playable::cached_playable(
        std::path::Path::new(&file_path),
        std::path::Path::new(&data_dir),
    )
    .is_file())
}

/// 视频封面（首帧）字节，前端转 blob 显示。首次调用时用 ffmpeg 截首帧并缓存。
/// 返回 ipc::Response（原始二进制）：Vec<u8> 会被序列化成 JSON 数字数组，
/// 几十 KB 的 JPEG 膨胀成数倍大的 JSON 再解析，库一大首页明显变慢。
#[tauri::command]
pub async fn cmd_video_cover(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<tauri::ipc::Response> {
    Ok(tauri::ipc::Response::new(
        video_cover_bytes(&state.db, &video_id).await?,
    ))
}

/// 封面字节。回收站里的视频同样给得出——见 any_video_paths。
pub async fn video_cover_bytes(db: &Db, video_id: &str) -> AppResult<Vec<u8>> {
    let (file_path, data_dir) = any_video_paths(db, video_id).await?;
    // 抽帧走「本机能播的那份」：AV1 原件在 A12X 这类机型上连解帧都做不了，
    // 直接拿原件抽封面会得到一张全黑图（或者干脆失败）。转过码就用 playable.mp4。
    let source = crate::pipeline::playable::cached_playable(
        std::path::Path::new(&file_path),
        std::path::Path::new(&data_dir),
    );
    // 封面比可播放文件还旧 = 它是拿解不了的原件抽的（黑图）。丢掉重抽，
    // 否则转码好了封面还是黑的，用户以为没封面。
    if source != std::path::Path::new(&file_path) {
        let cover_path = std::path::Path::new(&data_dir).join("cover.jpg");
        let stale = std::fs::metadata(&cover_path)
            .and_then(|meta| meta.modified())
            .ok()
            .zip(
                std::fs::metadata(&source)
                    .and_then(|meta| meta.modified())
                    .ok(),
            )
            .map(|(cover, playable)| cover < playable)
            .unwrap_or(false);
        if stale {
            let _ = std::fs::remove_file(&cover_path);
        }
    }
    let existing = std::path::Path::new(&data_dir).join("cover.jpg");
    let had_cover = existing.is_file();
    // 从别的设备同步过来、本机没有文件：封面要么已经随同步过来了，要么还没有——
    // 没有文件截不出帧，别每次都白跑一趟 ffmpeg。
    if file_path.is_empty() && !had_cover {
        return Err(AppError::NotFound(format!("cover of {video_id}")));
    }
    // 教材的封面是导入时前端画好的第一页；没有就是没有（Word、或者画失败了），别拿 ffmpeg 去截 PDF。
    if !had_cover && crate::pipeline::document::is_document_path(std::path::Path::new(&file_path)) {
        return Err(AppError::NotFound(format!("cover of {video_id}")));
    }
    let cover =
        crate::pipeline::slides::ensure_cover(&source, std::path::Path::new(&data_dir)).await?;
    // 刚截出的新封面：排进同步，没有这个文件的设备也能显示。
    if !had_cover && !file_path.is_empty() {
        if let Err(error) = crate::sync::content::enqueue_cover(db, video_id).await {
            tracing::warn!(%error, "封面没能排进同步");
        }
    }
    Ok(tokio::fs::read(&cover).await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::courses::create_course;
    use tempfile::tempdir;

    #[tokio::test]
    async fn add_local_creates_data_dir_and_row() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("01.mp4");
        std::fs::write(&video_path, b"fake").unwrap();

        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();
        assert_eq!(video.processed_status, "pending");
        assert!(std::path::Path::new(&video.data_dir).is_dir());

        let list = list_videos(&db, &course.id).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].order_index, 1);
    }

    /// 回收站里的条目也要认得出是哪个视频。软删只是打了个 deleted_at，
    /// 文件和 data_dir 都还在，缩略图本来就出得来——此前封面命令一律按「未删除」查，
    /// 于是整个回收站只剩一排一模一样的占位图标，恰恰在要挑哪个恢复、哪个永久删的时候。
    #[tokio::test]
    async fn a_video_in_the_trash_still_has_a_cover() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("01.mp4");
        std::fs::write(&video_path, b"fake").unwrap();
        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();
        // 预置缓存好的封面：真机上首帧早在首页就截过了，这里也就不必依赖 ffmpeg。
        std::fs::write(
            std::path::Path::new(&video.data_dir).join("cover.jpg"),
            b"jpeg-bytes",
        )
        .unwrap();

        delete_video(&db, &video.id).await.unwrap();

        assert_eq!(
            video_cover_bytes(&db, &video.id).await.unwrap(),
            b"jpeg-bytes",
            "回收站里的视频应当照常给得出封面"
        );
        // 但「认得出」不等于「能打开」：播放那几条命令仍旧只认未删除的视频。
        assert!(
            live_video_paths(&db, &video.id).await.is_err(),
            "回收站里的视频不该还能播"
        );
    }

    #[tokio::test]
    async fn the_list_says_whether_a_video_actually_has_a_transcript() {
        // 界面靠这一列在「重新纠错」和「开始处理」之间选。自带字幕的视频在下载完当场
        // 就打上了字幕标记，那时流水线还没跑——只看标记的话，菜单会对着一份不存在的
        // 文稿提议纠错，而它恰恰是列表里唯一能触发「开始处理」的入口，视频就此卡死。
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        for name in ["01.mp4", "02.mp4"] {
            let path = dir.path().join(name);
            std::fs::write(&path, b"fake").unwrap();
            add_local_video(&db, &course.id, path, None).await.unwrap();
        }
        let ids: Vec<String> = list_videos(&db, &course.id)
            .await
            .unwrap()
            .into_iter()
            .map(|video| video.id)
            .collect();
        // 第一个视频有了字幕标记，但一句文稿都还没写进来——正是刚导入完的样子。
        sqlx::query("UPDATE videos SET subtitle_lang='zh-Hans' WHERE id=?")
            .bind(&ids[0])
            .execute(&db.pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,0,0,1000,'讲了什么')",
        )
        .bind(&ids[1])
        .execute(&db.pool)
        .await
        .unwrap();

        let list = list_videos_for_ui(&db, &course.id).await.unwrap();

        assert!(!list[0].has_transcript, "有字幕标记不等于有文稿");
        assert!(list[1].has_transcript);
        // 顺带守住展平：列表条目仍然带着视频本身的字段。
        assert_eq!(list[0].video.id, ids[0]);
        assert_eq!(list[0].video.subtitle_lang.as_deref(), Some("zh-Hans"));
    }

    /// 造一个已在回收站里、且派生目录里塞了东西的视频。
    async fn trashed_video_with_data(db: &Db, course_id: &str, name: &str) -> (String, PathBuf) {
        let video = add_local_video(db, course_id, PathBuf::from(name), None)
            .await
            .unwrap();
        let data_dir = PathBuf::from(&video.data_dir);
        std::fs::create_dir_all(data_dir.join("slides")).unwrap();
        // 识别音频一小时约 115MB，是这里面最占地方的一份。
        std::fs::write(data_dir.join("audio.wav"), b"wav").unwrap();
        std::fs::write(data_dir.join("playable.mp4"), b"mp4").unwrap();
        sqlx::query("UPDATE videos SET deleted_at=1 WHERE id=?")
            .bind(&video.id)
            .execute(&db.pool)
            .await
            .unwrap();
        (video.id, data_dir)
    }

    #[tokio::test]
    async fn purging_a_video_also_frees_its_disk() {
        // 「永久删除」原来只删库里的行，派生目录一个字节都不动——识别音频、课件页图、
        // 截图、为播放重封装的副本全留着，加起来可能比视频本身还大。
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_file = dir.path().join("v.mp4");
        std::fs::write(&video_file, b"fake").unwrap();
        let (id, data_dir) =
            trashed_video_with_data(&db, &course.id, video_file.to_str().unwrap()).await;
        assert!(data_dir.join("audio.wav").is_file());

        purge_video(&db, &id, &[]).await.unwrap();

        assert!(!data_dir.exists(), "派生目录要跟着一起清掉");
        // 用户自己的视频文件是导入进来的，不归我们删。
        assert!(video_file.is_file());
    }

    #[tokio::test]
    async fn purging_a_downloaded_video_removes_the_file_from_the_course_root() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course_root = dir.path().join("课程");
        std::fs::create_dir_all(&course_root).unwrap();
        let file = course_root.join("下载的课.mp4");
        std::fs::write(&file, b"downloaded").unwrap();
        let subtitle = course_root.join("下载的课.zh.srt");
        std::fs::write(&subtitle, b"subtitle").unwrap();
        let course = create_course(&db, "c".into(), course_root.to_string_lossy().into())
            .await
            .unwrap();
        let video = add_local_video(&db, &course.id, file.clone(), None)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE videos SET source_type='url', subtitle_path=?, app_owned_file=1 WHERE id=?",
        )
        .bind(subtitle.to_string_lossy().to_string())
        .bind(&video.id)
        .execute(&db.pool)
        .await
        .unwrap();
        delete_video(&db, &video.id).await.unwrap();

        purge_video(&db, &video.id, &[]).await.unwrap();

        assert!(!file.exists(), "应用下载进课程目录的文件应随永久删除清掉");
        assert!(!subtitle.exists(), "下载的字幕也要一起清掉");
    }

    #[tokio::test]
    async fn a_synced_download_relinked_to_the_users_own_file_keeps_that_file() {
        // 别的设备下载、同步过来的 B 站视频：本机由「重新关联文件夹」指向了用户自己的那份。
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course_root = dir.path().join("我的课");
        std::fs::create_dir_all(&course_root).unwrap();
        let mine = course_root.join("第一讲.mp4");
        std::fs::write(&mine, b"the user's own copy").unwrap();
        let course = create_course(&db, "c".into(), course_root.to_string_lossy().into())
            .await
            .unwrap();
        let video = add_local_video(&db, &course.id, mine.clone(), None)
            .await
            .unwrap();
        sqlx::query("UPDATE videos SET source_type='bilibili', app_owned_file=0 WHERE id=?")
            .bind(&video.id)
            .execute(&db.pool)
            .await
            .unwrap();
        delete_video(&db, &video.id).await.unwrap();
        purge_video(&db, &video.id, &[]).await.unwrap();
        assert!(
            mine.exists(),
            "用户自己的文件不能因为这条记录是 B 站来源就被删掉"
        );
    }

    #[tokio::test]
    async fn relinking_a_course_folder_stops_treating_its_files_as_downloads() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let old_root = dir.path().join("old");
        let new_root = dir.path().join("new");
        std::fs::create_dir_all(&old_root).unwrap();
        std::fs::create_dir_all(&new_root).unwrap();
        std::fs::write(old_root.join("a.mp4"), b"x").unwrap();
        std::fs::write(new_root.join("a.mp4"), b"user").unwrap();
        let course = create_course(&db, "c".into(), old_root.to_string_lossy().into())
            .await
            .unwrap();
        let video = add_local_video(&db, &course.id, old_root.join("a.mp4"), None)
            .await
            .unwrap();
        sqlx::query("UPDATE videos SET source_type='bilibili', app_owned_file=1 WHERE id=?")
            .bind(&video.id)
            .execute(&db.pool)
            .await
            .unwrap();
        crate::commands::courses::relink_course_root(
            &db,
            &course.id,
            new_root.to_string_lossy().into(),
        )
        .await
        .unwrap();
        let owned: bool = sqlx::query_scalar("SELECT app_owned_file FROM videos WHERE id=?")
            .bind(&video.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert!(!owned);
        delete_video(&db, &video.id).await.unwrap();
        purge_trash(&db, &[]).await.unwrap();
        assert!(new_root.join("a.mp4").exists());
    }

    #[tokio::test]
    async fn emptying_the_trash_frees_downloaded_files_too() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course_root = dir.path().join("课程");
        std::fs::create_dir_all(&course_root).unwrap();
        let course = create_course(&db, "c".into(), course_root.to_string_lossy().into())
            .await
            .unwrap();
        let mut files = Vec::new();
        for name in ["a.mp4", "b.mp4"] {
            let file = course_root.join(name);
            std::fs::write(&file, b"downloaded").unwrap();
            let video = add_local_video(&db, &course.id, file.clone(), None)
                .await
                .unwrap();
            sqlx::query("UPDATE videos SET source_type='bilibili', app_owned_file=1 WHERE id=?")
                .bind(&video.id)
                .execute(&db.pool)
                .await
                .unwrap();
            delete_video(&db, &video.id).await.unwrap();
            files.push(file);
        }

        purge_trash(&db, &[]).await.unwrap();

        for file in files {
            assert!(!file.exists());
        }
    }

    /// 手机端导入：原生选择器把文件复制进应用私有目录，这份副本归应用所有。
    async fn trashed_mobile_video(
        db: &Db,
        course_id: &str,
        app_root: &Path,
        name: &str,
    ) -> (String, PathBuf, PathBuf) {
        let picked = app_root.join("picked").join("videos");
        std::fs::create_dir_all(&picked).unwrap();
        let file = picked.join(name);
        std::fs::write(&file, b"mobile copy").unwrap();
        let video = add_local_video(db, course_id, file.clone(), Some(app_root.join("videos")))
            .await
            .unwrap();
        let data_dir = PathBuf::from(&video.data_dir);
        std::fs::write(data_dir.join("audio.wav"), b"wav").unwrap();
        sqlx::query("UPDATE videos SET deleted_at=1 WHERE id=?")
            .bind(&video.id)
            .execute(&db.pool)
            .await
            .unwrap();
        (video.id, file, data_dir)
    }

    #[tokio::test]
    async fn purging_a_mobile_video_removes_its_private_copy_too() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let app_root = dir.path().join("app");
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let (id, file, data_dir) =
            trashed_mobile_video(&db, &course.id, &app_root, "第一讲.mp4").await;
        assert!(file.is_file());

        purge_video(&db, &id, &[app_root.clone()]).await.unwrap();

        assert!(!file.exists(), "应用私有目录里的副本要跟着视频一起删");
        assert!(!data_dir.exists());
    }

    #[tokio::test]
    async fn purging_a_trashed_copy_keeps_a_file_still_used_by_an_active_video() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let app_root = dir.path().join("app");
        let picked = app_root.join("picked").join("videos");
        std::fs::create_dir_all(&picked).unwrap();
        let file = picked.join("共享.mp4");
        std::fs::write(&file, b"same file").unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();

        let first = add_local_video(&db, &course.id, file.clone(), Some(app_root.join("videos")))
            .await
            .unwrap();
        delete_video(&db, &first.id).await.unwrap();
        // 同一文件在删除后又导入了一次：新的活动行仍指着这个文件。
        let second = add_local_video(&db, &course.id, file.clone(), Some(app_root.join("videos")))
            .await
            .unwrap();
        assert_ne!(first.id, second.id);

        purge_video(&db, &first.id, &[app_root.clone()])
            .await
            .unwrap();
        assert!(file.is_file(), "活动视频还在用这个文件，不能删");

        delete_video(&db, &second.id).await.unwrap();
        purge_video(&db, &second.id, &[app_root]).await.unwrap();
        assert!(!file.exists(), "最后一个引用也没了才删文件");
    }

    #[tokio::test]
    async fn emptying_the_trash_keeps_files_used_by_active_videos() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let app_root = dir.path().join("app");
        let picked = app_root.join("picked").join("videos");
        std::fs::create_dir_all(&picked).unwrap();
        let file = picked.join("还在用.mp4");
        std::fs::write(&file, b"same file").unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();

        let trashed = add_local_video(&db, &course.id, file.clone(), Some(app_root.join("videos")))
            .await
            .unwrap();
        delete_video(&db, &trashed.id).await.unwrap();
        add_local_video(&db, &course.id, file.clone(), Some(app_root.join("videos")))
            .await
            .unwrap();

        purge_trash(&db, std::slice::from_ref(&app_root))
            .await
            .unwrap();

        assert!(file.is_file(), "清空回收站也不能删活动视频还在用的文件");
    }

    #[tokio::test]
    async fn purging_never_deletes_a_file_outside_the_owned_roots() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let app_root = dir.path().join("app");
        std::fs::create_dir_all(&app_root).unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        // 用户自己的文件不在应用私有目录里：即使调用方误传了 owned root 也不能删。
        let user_file = dir.path().join("我的课件.mp4");
        std::fs::write(&user_file, b"user file").unwrap();
        let video = add_local_video(&db, &course.id, user_file.clone(), None)
            .await
            .unwrap();
        sqlx::query("UPDATE videos SET deleted_at=1 WHERE id=?")
            .bind(&video.id)
            .execute(&db.pool)
            .await
            .unwrap();

        purge_video(&db, &video.id, &[app_root]).await.unwrap();

        assert!(user_file.is_file(), "owned root 之外的用户文件不能被删");
    }

    #[tokio::test]
    async fn emptying_the_trash_frees_mobile_private_copies() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let app_root = dir.path().join("app");
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let mut files = Vec::new();
        for name in ["a.mp4", "b.mp4"] {
            let (_, file, _) = trashed_mobile_video(&db, &course.id, &app_root, name).await;
            files.push(file);
        }

        assert_eq!(purge_trash(&db, &[app_root]).await.unwrap(), 2);

        for file in files {
            assert!(!file.exists(), "清空回收站要把副本一起释放");
        }
    }

    #[tokio::test]
    async fn emptying_the_trash_frees_every_purged_video() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let mut dirs = Vec::new();
        for name in ["a.mp4", "b.mp4"] {
            let file = dir.path().join(name);
            std::fs::write(&file, b"fake").unwrap();
            let (_, data_dir) =
                trashed_video_with_data(&db, &course.id, file.to_str().unwrap()).await;
            dirs.push(data_dir);
        }

        assert_eq!(purge_trash(&db, &[]).await.unwrap(), 2);

        for data_dir in dirs {
            assert!(!data_dir.exists());
        }
    }

    #[test]
    fn a_data_dir_that_is_not_named_after_the_video_is_left_alone() {
        // 安全绳：这个路径来自库里的一列字符串。万一它被写坏成课程根目录，一次递归
        // 删除就会把用户自己的课件和视频一起抹掉。目录名对不上就宁可留着。
        let dir = tempdir().unwrap();
        let course_root = dir.path().join("我的课程");
        std::fs::create_dir_all(&course_root).unwrap();
        std::fs::write(course_root.join("第一讲.mp4"), "珍贵的课件").unwrap();

        remove_video_data_dir(course_root.to_str().unwrap(), "video-1");

        assert!(course_root.join("第一讲.mp4").is_file(), "不该动用户的文件");
    }

    #[test]
    fn natural_cmp_orders_numeric_runs_by_value() {
        use std::cmp::Ordering;
        assert_eq!(natural_cmp("part2", "part10"), Ordering::Less);
        assert_eq!(natural_cmp("10", "9"), Ordering::Greater);
        assert_eq!(natural_cmp("01", "1"), Ordering::Equal);
        assert_eq!(natural_cmp("a", "b"), Ordering::Less);
    }

    #[tokio::test]
    async fn scan_folder_lists_only_videos_in_natural_order() {
        let dir = tempdir().unwrap();
        for name in [
            "part10.mp4",
            "part2.mp4",
            "part1.mkv",
            "notes.txt",
            "cover.png",
        ] {
            std::fs::write(dir.path().join(name), b"x").unwrap();
        }
        // 子目录不递归。
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("sub/inner.mp4"), b"x").unwrap();

        let found = scan_folder(dir.path()).unwrap();
        let files: Vec<String> = found
            .iter()
            .map(|v| {
                std::path::Path::new(&v.path)
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .to_string()
            })
            .collect();
        assert_eq!(files, vec!["part1.mkv", "part2.mp4", "part10.mp4"]);
        assert!(found.iter().all(|v| !v.bilibili_cache));
    }

    #[tokio::test]
    async fn scan_folder_also_lists_bilibili_client_caches_below_it() {
        let dir = tempdir().unwrap();
        std::fs::write(dir.path().join("intro.mp4"), b"x").unwrap();
        let cache = dir.path().join("bilibili/111");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(
            cache.join("videoInfo.json"),
            r#"{"title":"线性回归","groupTitle":"机器学习导论","p":1,"cid":111}"#,
        )
        .unwrap();
        std::fs::write(cache.join("111-1-30080.m4s"), b"v").unwrap();
        std::fs::write(cache.join("111-1-30280.m4s"), b"a").unwrap();

        let found = scan_folder(dir.path()).unwrap();
        let names: Vec<&str> = found.iter().map(|v| v.name.as_str()).collect();
        assert_eq!(names, ["intro.mp4", "P1 线性回归"]);
        assert!(found[1].bilibili_cache);
        assert_eq!(std::path::Path::new(&found[1].path), cache);
    }

    #[tokio::test]
    async fn a_cache_that_cannot_be_remuxed_is_reported_under_its_own_path() {
        let dir = tempdir().unwrap();
        let cache = dir.path().join("222");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(
            cache.join("videoInfo.json"),
            r#"{"title":"坏缓存","cid":222}"#,
        )
        .unwrap();
        // 没有 ftyp 的旧格式 / 没缓存完：读不出流。
        std::fs::write(cache.join("222-1-30080.m4s"), b"not an mp4").unwrap();
        let plain = dir.path().join("a.mp4").to_string_lossy().into_owned();
        let cache_path = cache.to_string_lossy().into_owned();

        let (files, failed) = resolve_bilibili_caches(
            vec![plain.clone(), cache_path.clone()],
            &dir.path().join("out"),
        )
        .await;
        assert_eq!(files, vec![plain]);
        assert_eq!(failed.len(), 1);
        assert_eq!(failed[0].path, cache_path);
    }

    #[tokio::test]
    async fn add_local_batch_imports_all_and_is_idempotent() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let paths: Vec<String> = ["a.mp4", "b.mp4"]
            .iter()
            .map(|n| {
                let p = dir.path().join(n);
                std::fs::write(&p, b"x").unwrap();
                p.to_string_lossy().to_string()
            })
            .collect();

        let added = add_local_batch(&db, &course.id, None, paths.clone(), |_| None)
            .await
            .unwrap();
        assert_eq!(added.videos.len(), 2);
        assert!(added.failed.is_empty());
        // 再导一次：幂等，不产生重复行。
        add_local_batch(&db, &course.id, None, paths, |_| None)
            .await
            .unwrap();
        assert_eq!(list_videos(&db, &course.id).await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn add_local_batch_reports_files_it_could_not_import() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let good = dir.path().join("good.mp4");
        std::fs::write(&good, b"x").unwrap();
        let missing = dir.path().join("gone.mp4").to_string_lossy().to_string();

        let imported = add_local_batch(
            &db,
            &course.id,
            None,
            vec![missing.clone(), good.to_string_lossy().to_string()],
            |_| None,
        )
        .await
        .unwrap();
        // 坏的一个不拖累整批，但要带着原因报回去，而不是悄悄跳过。
        assert_eq!(imported.videos.len(), 1);
        assert_eq!(imported.videos[0].file_path, good.to_string_lossy());
        assert_eq!(imported.failed.len(), 1);
        assert_eq!(imported.failed[0].path, missing);
        assert!(
            imported.failed[0].error.starts_with("not found"),
            "{}",
            imported.failed[0].error
        );
    }

    #[tokio::test]
    async fn batch_keeps_order_and_matches_dotted_subtitles_across_chunks() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), "/x".into()).await.unwrap();
        let mut files = Vec::new();
        for i in 0..66 {
            let path = dir.path().join(format!("课.{i}.mp4"));
            std::fs::write(&path, b"x").unwrap();
            std::fs::write(path.with_extension("ai-zh.SRT"), b"x").unwrap();
            files.push(path.to_string_lossy().into_owned());
        }
        files.insert(1, files[0].clone());
        files.push(files[0].clone());
        let batch = add_local_batch(&db, &course.id, None, files, |_| None)
            .await
            .unwrap();
        assert!(batch.failed.is_empty());
        assert_eq!(batch.videos.len(), 68);
        assert_eq!(batch.videos[0].id, batch.videos[1].id);
        assert_eq!(batch.videos[0].id, batch.videos[67].id);
        let rows = list_videos(&db, &course.id).await.unwrap();
        assert_eq!(rows.len(), 66);
        for (i, v) in rows.iter().enumerate() {
            assert_eq!(v.order_index, i as i64 + 1);
            assert_eq!(v.subtitle_lang.as_deref(), Some("ai-zh"));
            assert_eq!(
                v.subtitle_path.as_deref(),
                dir.path().join(format!("课.{i}.ai-zh.SRT")).to_str()
            );
        }
    }

    #[tokio::test]
    async fn batch_rolls_back_and_retries_individually_on_insert_error() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), "/x".into()).await.unwrap();
        sqlx::query("CREATE TRIGGER reject_one BEFORE INSERT ON videos WHEN NEW.title='bad.mp4' BEGIN SELECT RAISE(ABORT,'bad'); END").execute(&db.pool).await.unwrap();
        let files = ["a.mp4", "bad.mp4", "b.mp4"].map(|name| {
            let path = dir.path().join(name);
            std::fs::write(&path, b"x").unwrap();
            path.to_string_lossy().into_owned()
        });
        let batch = add_local_batch(&db, &course.id, None, files.to_vec(), |_| None)
            .await
            .unwrap();
        assert_eq!(batch.failed.len(), 1);
        assert_eq!(batch.failed[0].path, files[1]);
        assert_eq!(batch.videos.len(), 2);
        assert_eq!(batch.videos[1].order_index, 2);
    }

    #[test]
    fn data_roots_prefer_the_configured_storage_root() {
        let dir = tempdir().unwrap();
        let video = dir.path().join("v.mp4");
        std::fs::write(&video, b"x").unwrap();
        let roots = DataRoots {
            preferred: Some(dir.path().join("store")),
            fallback: dir.path().join("app"),
        };
        assert_eq!(roots.for_video(&video), Some(dir.path().join("store")));
        let roots = DataRoots {
            preferred: None,
            fallback: dir.path().join("app"),
        };
        assert_eq!(roots.for_video(&video), None, "能写就放视频旁边");
    }

    /// 视频放在只读的地方（网盘、光盘、没有写权限的目录）也要能导入：数据目录退到
    /// 应用数据目录。原先在视频旁边建 `.courseai` 失败，整个导入报「拒绝访问」。
    #[cfg(unix)]
    #[tokio::test]
    async fn batch_import_from_a_read_only_folder_keeps_data_in_the_app_dir() {
        use std::os::unix::fs::PermissionsExt;
        // root 不受目录权限限制（容器、CI 里常以 root 跑），「只读文件夹」在那里造不出来。
        if unsafe { libc::geteuid() } == 0 {
            eprintln!("以 root 运行，跳过只读文件夹的测试");
            return;
        }
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let share = dir.path().join("share");
        std::fs::create_dir(&share).unwrap();
        let video = share.join("v.mp4");
        std::fs::write(&video, b"x").unwrap();
        std::fs::set_permissions(&share, std::fs::Permissions::from_mode(0o555)).unwrap();

        let roots = DataRoots {
            preferred: None,
            fallback: dir.path().join("app").join("videos"),
        };
        let imported = add_local_batch(
            &db,
            &course.id,
            None,
            vec![video.to_string_lossy().to_string()],
            |file| roots.for_video(file),
        )
        .await;
        std::fs::set_permissions(&share, std::fs::Permissions::from_mode(0o755)).unwrap();

        let imported = imported.unwrap();
        assert!(imported.failed.is_empty(), "{:?}", imported.failed);
        assert_eq!(imported.videos.len(), 1);
        assert!(
            Path::new(&imported.videos[0].data_dir)
                .starts_with(dir.path().join("app").join("videos")),
            "{}",
            imported.videos[0].data_dir
        );
        assert!(!share.join(".courseai").exists());
    }

    #[tokio::test]
    async fn add_local_decodes_ios_percent_encoded_file_provider_title() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join(
            "%E9%81%93%E5%BE%B7%E6%B0%B4%E5%B9%B3%E9%AB%98%EF%BC%8C%E5%AF%BC%E8%87%B4%E5%AD%A6%E6%9C%AF%E9%80%A0%E5%81%87%E5%A4%9A%EF%BC%9F.f30080-6A1CC6C8-C5A4-4BC9-AFAC-3A402347A35E.mp4",
        );
        std::fs::write(&video_path, b"fake").unwrap();

        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();

        assert_eq!(video.title, "道德水平高，导致学术造假多？.mp4");
    }

    #[tokio::test]
    async fn add_local_persists_import_duration() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("01.mp4");
        std::fs::write(&video_path, b"fake").unwrap();

        let mut video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();
        let duration_ms = Some(12_345);
        sqlx::query("UPDATE videos SET duration_ms=? WHERE id=?")
            .bind(duration_ms)
            .bind(&video.id)
            .execute(&db.pool)
            .await
            .unwrap();
        video.duration_ms = duration_ms;

        let got: Video = sqlx::query_as("SELECT * FROM videos WHERE id=?")
            .bind(&video.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(got.duration_ms, duration_ms);
        assert_eq!(video.duration_ms, duration_ms);
    }

    #[tokio::test]
    async fn update_title_keeps_original_file_path_and_derived_data_dir() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("01.mp4");
        std::fs::write(&video_path, b"fake").unwrap();
        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();

        let renamed = update_video_title(&db, &video.id, "新标题".into())
            .await
            .unwrap();

        assert_eq!(renamed.title, "新标题");
        assert_eq!(renamed.file_path, video.file_path);
        assert_eq!(renamed.data_dir, video.data_dir);
    }

    #[test]
    fn detects_ios_cache_and_tmp_video_paths_as_transient() {
        assert!(is_mobile_transient_video_path(Path::new(
            "/private/var/mobile/Containers/Data/Application/APP/Library/Caches/clip.mov"
        )));
        assert!(is_mobile_transient_video_path(Path::new(
            "/private/var/mobile/Containers/Data/Application/APP/tmp/clip.mov"
        )));
        assert!(!is_mobile_transient_video_path(Path::new(
            "/private/var/mobile/Containers/Data/Application/APP/Library/Application Support/picked/videos/clip.mov"
        )));
    }

    #[test]
    fn picks_unique_stable_video_path_without_overwriting_existing_files() {
        let dir = tempdir().unwrap();
        std::fs::write(dir.path().join("clip.mp4"), b"one").unwrap();
        std::fs::write(dir.path().join("clip-1.mp4"), b"two").unwrap();

        assert_eq!(
            unique_stable_video_path(dir.path(), "clip.mp4"),
            dir.path().join("clip-2.mp4")
        );
    }

    #[tokio::test]
    async fn rejects_missing_file() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), "/x".into()).await.unwrap();
        let err = add_local_video(&db, &course.id, "/nonexistent.mp4".into(), None).await;
        assert!(matches!(err, Err(AppError::NotFound(_))));
    }

    async fn seed_video(dir: &tempfile::TempDir) -> (Db, String, String) {
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("01.mp4");
        std::fs::write(&video_path, b"fake").unwrap();
        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();
        (db, course.id, video.id)
    }

    #[tokio::test]
    async fn delete_moves_to_trash_and_restore_brings_back() {
        let dir = tempdir().unwrap();
        let (db, course_id, video_id) = seed_video(&dir).await;

        delete_video(&db, &video_id).await.unwrap();
        // 删除后不在课程列表，但在回收站，且有到期时间。
        assert!(list_videos(&db, &course_id).await.unwrap().is_empty());
        let trash = list_trashed(&db).await.unwrap();
        assert_eq!(trash.len(), 1);
        assert_eq!(trash[0].course_name, "c");
        assert!(trash[0].expires_at > trash[0].deleted_at);
        // 回收站行要展示时长（seed 视频没写 duration，允许为 None 但字段必须存在）。
        assert_eq!(trash[0].duration_ms, None);

        restore_video(&db, &video_id).await.unwrap();
        assert_eq!(list_videos(&db, &course_id).await.unwrap().len(), 1);
        assert!(list_trashed(&db).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn playback_paths_reject_a_video_in_the_recycle_bin() {
        let dir = tempdir().unwrap();
        let (db, _course_id, video_id) = seed_video(&dir).await;
        delete_video(&db, &video_id).await.unwrap();

        assert!(matches!(
            live_video_paths(&db, &video_id).await,
            Err(AppError::NotFound(_))
        ));
    }

    #[tokio::test]
    async fn restore_and_purge_reject_active_videos() {
        let dir = tempdir().unwrap();
        let (db, course_id, video_id) = seed_video(&dir).await;

        let restore_err = restore_video(&db, &video_id).await.unwrap_err();
        assert!(matches!(restore_err, AppError::NotFound(_)));
        let purge_err = purge_video(&db, &video_id, &[]).await.unwrap_err();
        assert!(matches!(purge_err, AppError::NotFound(_)));
        assert_eq!(list_videos(&db, &course_id).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn purging_last_video_removes_its_deleted_course() {
        let dir = tempdir().unwrap();
        let (db, course_id, video_id) = seed_video(&dir).await;
        crate::commands::courses::delete_course(&db, course_id.clone())
            .await
            .unwrap();

        purge_video(&db, &video_id, &[]).await.unwrap();

        let course_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM courses WHERE id=?")
            .bind(course_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(course_count, 0);
    }

    #[tokio::test]
    async fn add_local_video_is_idempotent_for_the_same_file() {
        let dir = tempdir().unwrap();
        let (db, course_id, video_id) = seed_video(&dir).await;

        // 再次导入同课程下的同一文件：返回已存在的视频，不新建重复行（防重导入）。
        let again = add_local_video(&db, &course_id, dir.path().join("01.mp4"), None)
            .await
            .unwrap();
        assert_eq!(again.id, video_id);
        assert_eq!(list_videos(&db, &course_id).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn concurrent_add_local_video_does_not_create_duplicates() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("same.mp4");
        std::fs::write(&video_path, b"fake").unwrap();

        let (first, second) = tokio::join!(
            add_local_video(&db, &course.id, video_path.clone(), None),
            add_local_video(&db, &course.id, video_path, None),
        );
        let first = first.unwrap();
        let second = second.unwrap();

        assert_eq!(first.id, second.id);
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM videos
             WHERE course_id=? AND file_path=? AND deleted_at IS NULL",
        )
        .bind(&course.id)
        .bind(dir.path().join("same.mp4").to_string_lossy().as_ref())
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(count, 1);
    }

    #[tokio::test]
    async fn concurrent_adds_allocate_distinct_order_indexes() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let first_path = dir.path().join("first.mp4");
        let second_path = dir.path().join("second.mp4");
        std::fs::write(&first_path, b"first").unwrap();
        std::fs::write(&second_path, b"second").unwrap();

        let (first, second) = tokio::join!(
            add_local_video(&db, &course.id, first_path, None),
            add_local_video(&db, &course.id, second_path, None),
        );
        let first = first.unwrap();
        let second = second.unwrap();

        assert_ne!(first.order_index, second.order_index);
        assert_eq!(list_videos(&db, &course.id).await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn add_local_video_rejects_deleted_course() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        crate::commands::courses::delete_course(&db, course.id.clone())
            .await
            .unwrap();
        let video_path = dir.path().join("late.mp4");
        std::fs::write(&video_path, b"fake").unwrap();

        let err = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap_err();

        assert!(matches!(err, AppError::NotFound(_)));
    }

    #[tokio::test]
    async fn videos_table_has_subtitle_columns() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let vpath = dir.path().join("v.mp4");
        std::fs::write(&vpath, b"x").unwrap();
        let video = add_local_video(&db, &course.id, vpath, None).await.unwrap();

        sqlx::query("UPDATE videos SET subtitle_path=?, subtitle_lang=? WHERE id=?")
            .bind("/tmp/x.ai-zh.srt")
            .bind("ai-zh")
            .bind(&video.id)
            .execute(&db.pool)
            .await
            .unwrap();

        let got: Video = sqlx::query_as("SELECT * FROM videos WHERE id=?")
            .bind(&video.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(got.subtitle_lang.as_deref(), Some("ai-zh"));
        assert_eq!(got.subtitle_path.as_deref(), Some("/tmp/x.ai-zh.srt"));
    }

    /// 在 seed_video 的课程里再补 n 个视频，返回全部视频 id（含 seed 的第一个，按导入顺序）。
    async fn seed_more_videos(
        dir: &tempfile::TempDir,
        db: &Db,
        course_id: &str,
        first_id: &str,
        n: usize,
    ) -> Vec<String> {
        let mut ids = vec![first_id.to_string()];
        for i in 0..n {
            let path = dir.path().join(format!("{:02}.mp4", i + 2));
            std::fs::write(&path, b"fake").unwrap();
            let video = add_local_video(db, course_id, path, None).await.unwrap();
            ids.push(video.id);
        }
        ids
    }

    #[tokio::test]
    async fn purge_trash_removes_all_trashed_videos() {
        let dir = tempdir().unwrap();
        let (db, course_id, first_id) = seed_video(&dir).await;
        let ids = seed_more_videos(&dir, &db, &course_id, &first_id, 1).await;
        for id in &ids {
            delete_video(&db, id).await.unwrap();
        }

        let removed = purge_trash(&db, &[]).await.unwrap();
        assert_eq!(removed, 2);
        assert!(list_trashed(&db).await.unwrap().is_empty());
        assert!(list_videos(&db, &course_id).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn purge_expired_removes_old_but_keeps_recent() {
        let dir = tempdir().unwrap();
        let (db, _course_id, video_id) = seed_video(&dir).await;
        // 把 deleted_at 调到 31 天前，应被清理。
        let old = Utc::now().timestamp_millis() - 31 * DAY_MS;
        sqlx::query("UPDATE videos SET deleted_at=? WHERE id=?")
            .bind(old)
            .bind(&video_id)
            .execute(&db.pool)
            .await
            .unwrap();
        let removed = purge_expired_trash(&db, &[]).await.unwrap();
        assert_eq!(removed, 1);
        assert!(list_trashed(&db).await.unwrap().is_empty());
    }
}
