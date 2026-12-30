//! 在线看的 B 站讲次：不下载视频，只取字幕，照样有章节、摘要、笔记、脑图。
//!
//! 它就是视频表里普通的一行：`source_type='bilibili'`、`source_uri` 是规范链接、`file_path` 空着
//! （和同步过来、本机没有文件的视频一样），文稿来自 B 站字幕或用户自己给的字幕文件。画面在
//! B 站看；以后真下载了同一个视频，文件挂到这一行上（[`attach_download`]），不另起一讲。
//!
//! 取字幕只发 HTTP 请求（[`crate::pipeline::bilibili_subtitle`]），手机上也能用。B 站没有字幕时，
//! 电脑上只把声音取下来识别，识别完就删。截图也不用整个视频：只取那一刻附近的几秒
//! （[`clip_at`]）。提取课件是先取最小的一路画面找翻页（[`save`]），每页再这样截一张。

use crate::commands::courses::AppState;
use crate::commands::folders;
use crate::commands::online_study::{canonical_url, link_start_ms};
use crate::commands::videos::Video;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::jobs;
use crate::pipeline::ai::ChapterDraft;
use crate::commands::online_offline;
use crate::pipeline::bilibili_stream::{self, OnlineStream, Resolved, Saved};
use crate::pipeline::bilibili_subtitle::{self as online, Lookup, OnlinePart, PageInfo};
use crate::pipeline::subtitle::{
    decode_subtitle_bytes, parse_subtitle, SubSegment, UNREADABLE_SUBTITLE_MESSAGE,
};
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::{Manager, State};

/// 没有视频文件，这几步不用做。
const MEDIA_STAGES: &[&str] = &["crop", "audio", "slides", "slides_ocr"];
/// 有了视频文件以后要补做的几步（字幕已经有了，不用抽音轨）。
const REOPENED_STAGES: &[&str] = &["crop", "slides", "slides_ocr"];
pub const NO_MEDIA_MESSAGE: &str = "在线看，没有视频文件";
/// 字幕存在数据目录里的这个名字下，处理时读一次。
const SUBTITLE_FILE: &str = "online-subtitle.srt";
/// UP 主自己分好的章节，处理到「章节」那一步时用。
const CHAPTERS_FILE: &str = "online-chapters.json";

/// 只在线看：B 站的链接、本机没有文件，也没有哪台设备登记过文件。
/// （别的设备下载过的，那台会把课件、封面同步过来，不按在线讲次处理。）
const ONLINE_ONLY: &str =
    "source_type='bilibili' AND file_path='' AND content_fingerprint IS NULL AND deleted_at IS NULL";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub enum OnlineLectureStatus {
    Created,
    /// 这门课里已经有这个视频（在线的或下载过的），没有另建。
    Exists,
    /// B 站要登录才给字幕。
    NeedLogin,
    /// 这个视频在 B 站上没有字幕，这台设备也没法识别它的声音。
    NoSubtitle,
    /// 不止一 P：先问用户要这一 P 还是都要，还没有建。
    ManyParts,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct OnlineLectureResult {
    pub status: OnlineLectureStatus,
    /// 新建的、或原来就有的那一讲。
    pub video: Option<Video>,
    /// 这个视频一共几 P。
    pub part_count: usize,
    /// 这门课里还没有的那几 P（只在 `exists`、`manyParts` 时给）。
    pub missing_parts: Vec<OnlinePart>,
}

impl OnlineLectureResult {
    fn without(status: OnlineLectureStatus) -> Self {
        Self {
            status,
            video: None,
            part_count: 0,
            missing_parts: Vec::new(),
        }
    }

    fn with(status: OnlineLectureStatus, video: Video) -> Self {
        Self {
            video: Some(video),
            ..Self::without(status)
        }
    }
}

/// 要建的一讲。`subtitle` 给了就用用户自己的字幕，不问 B 站要。
#[derive(Debug, Clone, Default)]
pub struct OnlineLectureRequest {
    pub course_id: String,
    /// 放进课程的哪个文件夹（None = 根目录）。
    pub folder_id: Option<String>,
    pub url: String,
    pub title: String,
    pub prefer_lang: Option<String>,
    pub autocorrect: Option<bool>,
    pub subtitle: Option<Vec<u8>>,
    /// 就要链接上的这一 P：几 P 的视频不再问要不要都导入。
    pub single: bool,
    /// B 站没有字幕时照样建，处理时识别它的声音。
    pub recognize: bool,
}

pub async fn is_online_only(db: &Db, video_id: &str) -> AppResult<bool> {
    Ok(sqlx::query_scalar(&format!(
        "SELECT EXISTS(SELECT 1 FROM videos WHERE id=? AND {ONLINE_ONLY})"
    ))
    .bind(video_id)
    .fetch_one(&db.pool)
    .await?)
}

/// 这门课里来自同一个 B 站视频（同一 P）的讲次；`condition` 是附加的 SQL 条件。
async fn find_same_source<'e, E>(
    executor: E,
    course_id: &str,
    canonical: &str,
    condition: &str,
) -> AppResult<Option<Video>>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    let rows: Vec<Video> = sqlx::query_as(&format!(
        "SELECT * FROM videos
         WHERE course_id=? AND source_type='bilibili' AND deleted_at IS NULL AND {condition}
         ORDER BY order_index"
    ))
    .bind(course_id)
    .fetch_all(executor)
    .await?;
    // 下载时存的是用户贴的原样链接（可能带跟踪参数），换成规范写法再比。
    Ok(rows.into_iter().find(|video| {
        video
            .source_uri
            .as_deref()
            .and_then(canonical_url)
            .is_some_and(|(url, _, _)| url == canonical)
    }))
}

/// 几 P 的视频里，这门课还没有的那几 P。
async fn missing_parts(
    db: &Db,
    course_id: &str,
    bvid: &str,
    parts: &[OnlinePart],
) -> AppResult<Vec<OnlinePart>> {
    let sources: Vec<String> = sqlx::query_scalar(
        "SELECT source_uri FROM videos
         WHERE course_id=? AND source_type='bilibili' AND source_uri IS NOT NULL
           AND deleted_at IS NULL",
    )
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?;
    let have: std::collections::HashSet<u32> = sources
        .iter()
        .filter_map(|source| canonical_url(source))
        .filter(|(_, id, _)| id == bvid)
        .map(|(_, _, part)| part)
        .collect();
    Ok(parts
        .iter()
        .filter(|one| !have.contains(&one.part))
        .cloned()
        .collect())
}

/// 同一个视频的后几 P 已经在这一层里：排在它们前面。几 P 是两条两条取的，先取完的不一定在前。
async fn before_later_parts(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    course_id: &str,
    folder: Option<&str>,
    canonical: &str,
) -> AppResult<Option<i64>> {
    let Some((_, bvid, part)) = canonical_url(canonical) else {
        return Ok(None);
    };
    let siblings: Vec<(String, i64)> = sqlx::query_as(
        "SELECT source_uri,order_index FROM videos
         WHERE course_id=? AND folder_id IS ? AND source_type='bilibili'
           AND source_uri IS NOT NULL AND deleted_at IS NULL",
    )
    .bind(course_id)
    .bind(folder)
    .fetch_all(&mut **tx)
    .await?;
    Ok(siblings
        .into_iter()
        .filter(|(source, _)| {
            canonical_url(source).is_some_and(|(_, id, other)| id == bvid && other > part)
        })
        .map(|(_, order)| order)
        .min())
}

/// 用户自己的字幕：认不出、或整段都在视频之外（多半选错了）时报错。
fn read_user_subtitle(bytes: &[u8], duration_ms: Option<i64>) -> AppResult<Vec<SubSegment>> {
    if bytes.len() > crate::pipeline::subtitle::MAX_SUBTITLE_BYTES {
        return Err(AppError::Other(
            "字幕文件太大（超过 8 MB），请确认选的是字幕文件".into(),
        ));
    }
    let segments = parse_subtitle(&decode_subtitle_bytes(bytes));
    if segments.is_empty() {
        return Err(AppError::Other(UNREADABLE_SUBTITLE_MESSAGE.into()));
    }
    if !online::fits_duration(&segments, duration_ms) {
        return Err(AppError::Other(
            "字幕比视频还长，可能不是这个视频的字幕".into(),
        ));
    }
    Ok(segments)
}

/// 写进库的一讲。
struct NewLecture {
    canonical: String,
    title: String,
    page: Option<PageInfo>,
    /// 空着就是还没有文稿：处理时再去问一次字幕，没有就识别声音。
    segments: Vec<SubSegment>,
    lang: Option<String>,
    chapters: Vec<ChapterDraft>,
    autocorrect: Option<bool>,
    cover: Option<Vec<u8>>,
    /// 链接里写着从哪一刻看起：第一次打开就从那儿开始。
    start_ms: Option<i64>,
}

fn write_chapters(data_dir: &Path, chapters: &[ChapterDraft]) -> AppResult<()> {
    if !chapters.is_empty() {
        let json =
            serde_json::to_vec(chapters).map_err(|error| AppError::Other(error.to_string()))?;
        std::fs::write(data_dir.join(CHAPTERS_FILE), json)?;
    }
    Ok(())
}

/// 取字幕时顺手记下的、UP 主分好的章节；没分过就是空的。
pub fn uploader_chapters(video: &Video) -> Vec<ChapterDraft> {
    std::fs::read(Path::new(&video.data_dir).join(CHAPTERS_FILE))
        .ok()
        .and_then(|json| serde_json::from_slice(&json).ok())
        .unwrap_or_default()
}

/// 建讲次：先写数据目录里的字幕和封面，再在一个事务里查重、登记。
async fn insert_lecture(
    db: &Db,
    video_root: &Path,
    course_id: &str,
    folder_id: Option<&str>,
    lecture: NewLecture,
) -> AppResult<OnlineLectureResult> {
    let id = uuid::Uuid::new_v4().to_string();
    let data_dir = video_root.join(&id);
    let subtitle_path = data_dir.join(SUBTITLE_FILE);
    std::fs::create_dir_all(&data_dir)?;
    let has_subtitle = !lecture.segments.is_empty();
    if has_subtitle {
        std::fs::write(&subtitle_path, online::to_srt(&lecture.segments))?;
    }
    write_chapters(&data_dir, &lecture.chapters)?;
    if let Some(cover) = &lecture.cover {
        std::fs::write(data_dir.join("cover.jpg"), cover)?;
    }
    let duration_ms = lecture.page.as_ref().and_then(|page| page.duration_ms);
    let inserted = async {
        let mut tx = db.begin_write().await?;
        folders::ensure_active_course(&mut tx, course_id).await?;
        // 取字幕要好几秒，这期间可能已经建过了（点了两次、批量里有重复）。
        if let Some(video) = find_same_source(&mut *tx, course_id, &lecture.canonical, "1").await? {
            return Ok(OnlineLectureResult::with(
                OnlineLectureStatus::Exists,
                video,
            ));
        }
        let folder = folders::import_folder(&mut tx, course_id, folder_id).await?;
        let order_index =
            match before_later_parts(&mut tx, course_id, folder.as_deref(), &lecture.canonical)
                .await?
            {
                Some(at) => {
                    folders::make_room(&mut tx, course_id, at).await?;
                    at
                }
                None => folders::next_order(&mut tx, course_id).await?,
            };
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,source_type,source_uri,file_path,duration_ms,
                                order_index,data_dir,processed_status,subtitle_path,subtitle_lang,
                                subtitle_autocorrect,bilibili_cid,created_at,folder_id)
             VALUES (?,?,?,'bilibili',?,'',?,?,?,'pending',?,?,?,?,?,?)",
        )
        .bind(&id)
        .bind(course_id)
        .bind(&lecture.title)
        .bind(&lecture.canonical)
        .bind(duration_ms)
        .bind(order_index)
        .bind(data_dir.to_string_lossy().as_ref())
        .bind(has_subtitle.then(|| subtitle_path.to_string_lossy().into_owned()))
        .bind(&lecture.lang)
        .bind(lecture.autocorrect)
        .bind(lecture.page.as_ref().map(|page| page.cid.to_string()))
        .bind(chrono::Utc::now().timestamp_millis())
        .bind(&folder)
        .execute(&mut *tx)
        .await?;
        folders::settle_imports(&mut tx, course_id, folder.as_deref()).await?;
        tx.commit().await?;
        let start_ms = lecture
            .start_ms
            .filter(|ms| duration_ms.is_none_or(|duration| *ms < duration));
        if let Some(ms) = start_ms {
            if let Err(error) =
                crate::commands::stats::save_video_progress(db, &id, ms, duration_ms).await
            {
                tracing::warn!(%error, "链接里写的开始时间没记下来");
            }
        }
        let video: Video = sqlx::query_as("SELECT * FROM videos WHERE id=?")
            .bind(&id)
            .fetch_one(&db.pool)
            .await?;
        Ok(OnlineLectureResult::with(
            OnlineLectureStatus::Created,
            video,
        ))
    }
    .await;
    // 没登记成（课被删了、已经有了）：别留下没人认的目录。
    if !matches!(
        &inserted,
        Ok(result) if result.status == OnlineLectureStatus::Created
    ) {
        let _ = std::fs::remove_dir_all(&data_dir);
    }
    inserted
}

/// 取 B 站登录凭证（没登录就是 None）。
async fn cookies(db: &Db) -> Option<String> {
    let raw = crate::commands::settings::get_setting(db, "bilibili_cookies")
        .await
        .ok()
        .flatten();
    crate::pipeline::bilibili_extra::cookie_header_for_setting(raw).await
}

/// 已经有这一讲时，顺便看看同一个视频还有哪几 P 没导入。没问到就当没有，不耽误打开那一讲。
const PARTS_WAIT: std::time::Duration = std::time::Duration::from_secs(6);

/// 不下载视频，建一讲：取字幕（或用给的字幕）、封面、时长，登记进课程。不起流水线。
pub async fn create(
    db: &Db,
    video_root: &Path,
    request: OnlineLectureRequest,
) -> AppResult<OnlineLectureResult> {
    let (canonical, bvid, part) = canonical_url(&request.url)
        .ok_or_else(|| AppError::Other("只能在线取 B 站视频页（BV 号）的字幕".into()))?;
    let cookies = cookies(db).await;
    let course = request.course_id.as_str();
    // 点名只要这一 P、或给了这一 P 的字幕文件，就不问别的几 P。
    let ask_parts = !request.single && request.subtitle.is_none();
    if let Some(video) = find_same_source(&db.pool, course, &canonical, "1").await? {
        let mut result = OnlineLectureResult::with(OnlineLectureStatus::Exists, video);
        if ask_parts {
            let page = online::page_info(&bvid, part, cookies.as_deref());
            if let Ok(Ok(page)) = tokio::time::timeout(PARTS_WAIT, page).await {
                result.part_count = page.parts.len();
                result.missing_parts = missing_parts(db, course, &bvid, &page.parts).await?;
            }
        }
        return Ok(result);
    }
    let page = online::page_info(&bvid, part, cookies.as_deref()).await;
    let given_title = request.title.trim().to_string();
    let mut chapters = Vec::new();
    let (page, segments, lang) = match request.subtitle {
        // 自己有字幕：B 站连不上也能建，只是没有封面和时长。
        Some(bytes) => {
            let page = match page {
                Ok(page) => Some(page),
                Err(error) => {
                    tracing::warn!(%error, "B 站视频信息没取到，照给的字幕建讲次");
                    None
                }
            };
            let duration = page.as_ref().and_then(|page| page.duration_ms);
            (page, read_user_subtitle(&bytes, duration)?, None)
        }
        None => {
            let page = page?;
            let answer =
                online::fetch(&page, cookies.as_deref(), request.prefer_lang.as_deref()).await?;
            let found = answer.subtitle;
            chapters = answer.chapters;
            // 要登录的先登录：都导入时一 P 一 P 地失败，不如现在就扫码。
            if found == Lookup::NeedLogin {
                return Ok(OnlineLectureResult::without(OnlineLectureStatus::NeedLogin));
            }
            if ask_parts && page.parts.len() > 1 {
                let missing = missing_parts(db, course, &bvid, &page.parts).await?;
                if missing.iter().any(|one| one.part != part) {
                    return Ok(OnlineLectureResult {
                        part_count: page.parts.len(),
                        missing_parts: missing,
                        ..OnlineLectureResult::without(OnlineLectureStatus::ManyParts)
                    });
                }
            }
            match found {
                Lookup::Found(found) => (Some(page), found.segments, Some(found.lang)),
                Lookup::Missing if request.recognize => (Some(page), Vec::new(), None),
                _ => {
                    return Ok(OnlineLectureResult::without(
                        OnlineLectureStatus::NoSubtitle,
                    ))
                }
            }
        }
    };
    let title = if given_title.is_empty() {
        page.as_ref()
            .map(PageInfo::lecture_title)
            .filter(|title| !title.is_empty())
            .unwrap_or(bvid)
    } else {
        given_title
    };
    let cover = match &page {
        Some(page) => online::cover_jpeg(page).await,
        None => None,
    };
    let has_cover = cover.is_some();
    let result = insert_lecture(
        db,
        video_root,
        &request.course_id,
        request.folder_id.as_deref(),
        NewLecture {
            canonical,
            title,
            page,
            segments,
            lang,
            chapters,
            autocorrect: request.autocorrect,
            cover,
            start_ms: link_start_ms(&request.url),
        },
    )
    .await?;
    if let (OnlineLectureStatus::Created, Some(video), true) =
        (result.status, &result.video, has_cover)
    {
        if let Err(error) = crate::sync::content::enqueue_cover(db, &video.id).await {
            tracing::warn!(%error, "封面没能排进同步");
        }
    }
    Ok(result)
}

/// 在线讲次的数据目录放哪：和网盘「在线看」、同步来的视频放一处。
pub fn video_root(app: &tauri::AppHandle) -> AppResult<PathBuf> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|error| AppError::Config(error.to_string()))?
        .join("synced-videos"))
}

/// B 站没有字幕时能不能识别它的声音：只有电脑上做，而且语音识别要配好了。
pub async fn can_recognize(app: &tauri::AppHandle, db: &Db) -> bool {
    !cfg!(any(target_os = "android", target_os = "ios"))
        && crate::pipeline::asr_ready(app, db).await
}

/// 下载队列里「只要字幕」的那一条：建好讲次，弹幕和评论在后台抓。没拿到字幕算失败，写明原因。
pub async fn create_queued(
    app: &tauri::AppHandle,
    request: OnlineLectureRequest,
) -> AppResult<Video> {
    let db = app.state::<AppState>().db.clone();
    let request = OnlineLectureRequest {
        single: true,
        recognize: can_recognize(app, &db).await,
        ..request
    };
    let result = create(&db, &video_root(app)?, request).await?;
    match (result.status, result.video) {
        (OnlineLectureStatus::NeedLogin, _) => {
            Err(AppError::LoginExpired(online::NEED_LOGIN_MESSAGE.into()))
        }
        (status, Some(video)) => {
            if status == OnlineLectureStatus::Created {
                crate::pipeline::spawn_bilibili_extras(app.clone(), video.id.clone());
            }
            Ok(video)
        }
        _ => Err(AppError::Pipeline(online::NO_SUBTITLE_MESSAGE.into())),
    }
}

/// 把一个 B 站视频整理成一讲，不下载。`subtitle` 给了就用它（用户自己的字幕文件），
/// 否则在线取 B 站的字幕，没有字幕就识别它的声音。用户点的就是「整理」，建好马上接着跑章节、
/// 摘要、笔记这些，不看「导入后立刻处理」（批量排进队列的照那个设置）。
/// 不止一 P 的视频先回 `manyParts` 问一句，`single` 是用户答了「只要这一 P」。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn cmd_create_online_lecture(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    course_id: String,
    folder_id: Option<String>,
    url: String,
    title: String,
    subtitle: Option<Vec<u8>>,
    single: Option<bool>,
) -> AppResult<OnlineLectureResult> {
    let recognize = can_recognize(&app, &state.db).await;
    let result = create(
        &state.db,
        &video_root(&app)?,
        OnlineLectureRequest {
            course_id,
            folder_id,
            url,
            title,
            subtitle,
            single: single.unwrap_or(false),
            recognize,
            ..Default::default()
        },
    )
    .await?;
    if let (OnlineLectureStatus::Created, Some(video)) = (result.status, &result.video) {
        crate::pipeline::spawn_bilibili_extras(app.clone(), video.id.clone());
        crate::downloads::spawn_batch_processing(app, vec![video.id.clone()]);
    }
    Ok(result)
}

/// 向 B 站要这一讲画面和声音的地址，带上登录过的账号（登录了才有 1080P）。
pub async fn ask_stream(db: &Db, video_id: &str) -> AppResult<Resolved> {
    let video = crate::commands::videos::get_video(db, video_id).await?;
    let (_, bvid, part) = video
        .source_uri
        .as_deref()
        .and_then(canonical_url)
        .ok_or_else(|| AppError::Pipeline("这一讲没有认得出的 B 站链接".into()))?;
    let cookies = cookies(db).await;
    let cookies = cookies.as_deref();
    // 记着 cid 就少问一次。几 P 的视频不用记着的：抓弹幕补上的可能是第一 P 的。
    let known = video
        .bilibili_cid
        .filter(|cid| part == 1 && !cid.is_empty());
    if let Some(cid) = &known {
        match bilibili_stream::resolve(&bvid, cid, video.duration_ms, cookies).await {
            Ok(resolved) => return Ok(resolved),
            // UP 主换过源的，cid 会变。
            Err(error) => tracing::info!(%error, "用记着的 cid 没要到地址，重新查一次"),
        }
    }
    let page = online::page_info(&bvid, part, cookies).await?;
    let duration = page.duration_ms.or(video.duration_ms);
    bilibili_stream::resolve(&bvid, &page.cid.to_string(), duration, cookies).await
}

/// 在应用自己的播放器里放在线讲次：有哪几档清晰度、画面和声音怎么取。存到本机的不联网。
#[tauri::command]
pub async fn cmd_online_stream(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<OnlineStream> {
    let video = crate::commands::videos::get_video(&state.db, &video_id).await?;
    if let Some(kept) = online_offline::kept(&video.data_dir) {
        return Ok(kept.stream);
    }
    let resolved = ask_stream(&state.db, &video_id).await?;
    let stream = resolved.stream.clone();
    bilibili_stream::remember(&video_id, resolved)?;
    Ok(stream)
}

/// 取画面或声音的一段（`start`、`end` 都含在内），原始字节。
#[tauri::command]
pub async fn cmd_online_stream_bytes(
    state: State<'_, AppState>,
    video_id: String,
    track: String,
    start: u64,
    end: u64,
) -> AppResult<tauri::ipc::Response> {
    let video = crate::commands::videos::get_video(&state.db, &video_id).await?;
    let bytes = match online_offline::kept(&video.data_dir).filter(|kept| kept.has_file(&track)) {
        Some(kept) => {
            let ask = || async { Ok(kept) };
            bilibili_stream::read(&online_offline::key(&video_id), &track, start, end, ask).await?
        }
        None => {
            let ask = || ask_stream(&state.db, &video_id);
            bilibili_stream::read(&video_id, &track, start, end, ask).await?
        }
    };
    Ok(tauri::ipc::Response::new(bytes))
}

/// 在线讲次在这一刻附近的几秒画面，截图、认字都从它里面截；用完（离开作用域）就删。
pub struct Clip {
    /// 放它的临时目录，截出来的图也可以放这儿。
    pub dir: PathBuf,
    pub path: PathBuf,
    /// 要的那一刻在这几秒里是第几毫秒。
    pub at_ms: i64,
}

impl Drop for Clip {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// 画面只能向 B 站要：B 站的链接，本机没有文件。（别的设备下载过、这台没有的也算。）
pub fn streams(video: &Video) -> bool {
    video.file_path.is_empty() && video.source_type == "bilibili"
}

/// 只在线看的讲次：向 B 站（存到本机的从本机）取这一刻附近的几秒。本机有文件的返回 None，照旧从文件里截。
pub async fn clip_at(db: &Db, video: &Video, at_ms: i64) -> AppResult<Option<Clip>> {
    if !streams(video) {
        return Ok(None);
    }
    let (bytes, at_ms) = match online_offline::kept(&video.data_dir) {
        Some(kept) => {
            let ask = || async { Ok(kept.clone()) };
            bilibili_stream::clip_at(&online_offline::key(&video.id), at_ms, ask).await?
        }
        None => {
            let ask = || ask_stream(db, &video.id);
            bilibili_stream::clip_at(&video.id, at_ms, ask).await?
        }
    };
    let dir = std::env::temp_dir()
        .join("courseai-online-clips")
        .join(uuid::Uuid::new_v4().to_string());
    let clip = Clip {
        path: dir.join("clip.mp4"),
        dir,
        at_ms,
    };
    tokio::fs::create_dir_all(&clip.dir).await?;
    tokio::fs::write(&clip.path, bytes).await?;
    Ok(Some(clip))
}

/// 把这一讲最小的一路声音（拿去识别）或画面（拿去找翻页）取下来存成文件。
/// `on_progress(取了多少, 一共多少)` 回错误就停。
pub async fn save(
    db: &Db,
    video: &Video,
    what: Saved,
    out: &Path,
    on_progress: impl FnMut(u64, u64) -> AppResult<()>,
) -> AppResult<()> {
    let ask = || ask_stream(db, &video.id);
    bilibili_stream::save(&video.id, what, out, ask, on_progress).await
}

/// 重新去 B 站取一次字幕（原来没取到、或同步过来还没有文稿的在线讲次），返回字幕文本和语言；
/// B 站上没有就是 None。
pub async fn refetch(db: &Db, video: &Video) -> AppResult<Option<(String, String)>> {
    let (_, bvid, part) = video
        .source_uri
        .as_deref()
        .and_then(canonical_url)
        .ok_or_else(|| AppError::Pipeline("这一讲没有认得出的 B 站链接".into()))?;
    let cookies = cookies(db).await;
    let page = online::page_info(&bvid, part, cookies.as_deref()).await?;
    let answer = online::fetch(&page, cookies.as_deref(), video.subtitle_lang.as_deref()).await?;
    std::fs::create_dir_all(&video.data_dir)?;
    write_chapters(Path::new(&video.data_dir), &answer.chapters)?;
    match answer.subtitle {
        Lookup::Found(found) => Ok(Some((online::to_srt(&found.segments), found.lang))),
        Lookup::NeedLogin => Err(AppError::LoginExpired(online::NEED_LOGIN_MESSAGE.into())),
        Lookup::Missing => Ok(None),
    }
}

/// 在线看的讲次用不着哪几步。`slides`：这台设备会从 B 站取画面来提取课件。
pub fn media_stages(slides: bool) -> &'static [&'static str] {
    &MEDIA_STAGES[..if slides { 2 } else { MEDIA_STAGES.len() }]
}

/// 用不着的几步标成「不需要」。返回最新的任务列表。
pub async fn mark_media_stages(
    db: &Db,
    video_id: &str,
    stages: &[&str],
) -> AppResult<Vec<jobs::Job>> {
    for job in jobs::ensure_jobs(db, video_id).await? {
        if stages.contains(&job.stage.as_str())
            && !matches!(job.status.as_str(), "done" | "canceled")
        {
            jobs::cancel(db, &job.id, NO_MEDIA_MESSAGE).await?;
        }
    }
    jobs::ensure_jobs(db, video_id).await
}

/// 下载了一个已经在线整理过的视频：文件挂到那一讲上，文稿、笔记、进度都留着，不另起一讲。
/// 课件、黑边这几步重新排上（放回「未处理」，再处理时只补它们）。没有对应的讲次返回 None。
pub async fn attach_download(
    db: &Db,
    course_id: &str,
    url: &str,
    file: &Path,
) -> AppResult<Option<Video>> {
    let Some((canonical, _, _)) = canonical_url(url) else {
        return Ok(None);
    };
    let Some(video) = find_same_source(&db.pool, course_id, &canonical, ONLINE_ONLY).await? else {
        return Ok(None);
    };
    // 期间可能已经有别的任务给它挂上了文件：只认还空着的。
    let attached = sqlx::query(&format!(
        "UPDATE videos SET file_path=?, app_owned_file=1, processed_status='pending'
         WHERE id=? AND {ONLINE_ONLY}"
    ))
    .bind(file.to_string_lossy().as_ref())
    .bind(&video.id)
    .execute(&db.pool)
    .await?
    .rows_affected();
    if attached == 0 {
        return Ok(None);
    }
    for job in jobs::list_for_video(db, &video.id).await? {
        if REOPENED_STAGES.contains(&job.stage.as_str()) && job.status == "canceled" {
            jobs::reopen(db, &job.id).await?;
        }
    }
    Ok(Some(
        sqlx::query_as("SELECT * FROM videos WHERE id=?")
            .bind(&video.id)
            .fetch_one(&db.pool)
            .await?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::courses::create_course;

    const URL: &str = "https://www.bilibili.com/video/BV1ys411472E?p=2";

    async fn setup() -> (tempfile::TempDir, Db, String) {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = create_course(&db, "线代".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        (dir, db, course.id)
    }

    fn lecture(canonical: &str) -> NewLecture {
        NewLecture {
            canonical: canonical.into(),
            title: "01 向量究竟是什么".into(),
            page: Some(PageInfo {
                aid: 1,
                cid: 12,
                title: "线性代数的本质".into(),
                part_title: "01 向量究竟是什么".into(),
                parts: vec![],
                duration_ms: Some(600_000),
                covers: vec![],
            }),
            segments: vec![SubSegment {
                start_ms: 1000,
                end_ms: 3000,
                text: "向量是什么".into(),
            }],
            lang: Some("ai-zh".into()),
            chapters: vec![],
            autocorrect: None,
            cover: Some(vec![0xFF, 0xD8, 0xFF]),
            start_ms: None,
        }
    }

    #[tokio::test]
    async fn a_lecture_without_a_file_keeps_its_subtitle_and_cover_ready() {
        let (dir, db, course) = setup().await;
        let root = dir.path().join("online");
        let result = insert_lecture(&db, &root, &course, None, lecture(URL))
            .await
            .unwrap();
        assert_eq!(result.status, OnlineLectureStatus::Created);
        let video = result.video.unwrap();
        assert_eq!(video.source_type, "bilibili");
        assert_eq!(video.source_uri.as_deref(), Some(URL));
        assert_eq!(video.file_path, "");
        assert_eq!(video.duration_ms, Some(600_000));
        assert_eq!(video.bilibili_cid.as_deref(), Some("12"));
        assert_eq!(video.processed_status, "pending");
        assert!(is_online_only(&db, &video.id).await.unwrap());
        let srt = std::fs::read_to_string(video.subtitle_path.unwrap()).unwrap();
        assert_eq!(parse_subtitle(&srt)[0].text, "向量是什么");
        assert!(Path::new(&video.data_dir).join("cover.jpg").is_file());

        // 同一 P 再来一次：给回原来那讲，不留下空目录。
        let again = insert_lecture(&db, &root, &course, None, lecture(URL))
            .await
            .unwrap();
        assert_eq!(again.status, OnlineLectureStatus::Exists);
        assert_eq!(again.video.unwrap().id, video.id);
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1);
        // 后面的 P 是另一讲，接着排在后面。
        let other = insert_lecture(
            &db,
            &root,
            &course,
            None,
            lecture("https://www.bilibili.com/video/BV1ys411472E?p=3"),
        )
        .await
        .unwrap();
        assert_eq!(other.video.unwrap().order_index, video.order_index + 1);
    }

    #[tokio::test]
    async fn the_links_moment_and_the_uploaders_chapters_come_along() {
        let (dir, db, course) = setup().await;
        let root = dir.path().join("online");
        let own = vec![ChapterDraft {
            title: "引入".into(),
            summary: String::new(),
            start_ms: 0,
            end_ms: 600_000,
        }];
        let create = |part: u32, start_ms, chapters| {
            let url = format!("https://www.bilibili.com/video/BV1ys411472E?p={part}");
            let lecture = NewLecture {
                start_ms,
                chapters,
                ..lecture(&url)
            };
            let (db, root, course) = (&db, &root, &course);
            async move {
                let made = insert_lecture(db, root, course, None, lecture).await;
                made.unwrap().video.unwrap()
            }
        };
        let video = create(2, Some(83_000), own).await;
        assert_eq!(uploader_chapters(&video)[0].title, "引入");
        // 写的时间比视频还长：当没写。
        let plain = create(3, Some(600_000), vec![]).await;
        assert!(uploader_chapters(&plain).is_empty());
        let progress = crate::commands::stats::video_progress(&db).await.unwrap();
        assert_eq!(progress.len(), 1);
        assert_eq!(
            (progress[0].video_id.as_str(), progress[0].position_ms),
            (video.id.as_str(), 83_000)
        );
    }

    #[tokio::test]
    async fn without_a_subtitle_the_lecture_waits_for_its_sound_to_be_recognized() {
        let (dir, db, course) = setup().await;
        let bare = NewLecture {
            segments: vec![],
            lang: None,
            ..lecture(URL)
        };
        let video = insert_lecture(&db, &dir.path().join("online"), &course, None, bare)
            .await
            .unwrap()
            .video
            .unwrap();
        assert_eq!((video.subtitle_path, video.subtitle_lang), (None, None));
        assert!(!Path::new(&video.data_dir).join(SUBTITLE_FILE).exists());
        assert!(is_online_only(&db, &video.id).await.unwrap());
    }

    #[tokio::test]
    async fn parts_keep_their_order_and_the_missing_ones_are_listed() {
        let (dir, db, course) = setup().await;
        let root = dir.path().join("online");
        let link = |part: u32| match part {
            1 => "https://www.bilibili.com/video/BV1ys411472E".to_string(),
            _ => format!("https://www.bilibili.com/video/BV1ys411472E?p={part}"),
        };
        let folder = folders::create_folder(&db, &course, None, "第一章")
            .await
            .unwrap();
        // 几 P 同时在取，谁先取完不一定；别的视频、别的文件夹里的不跟着挪。
        let other = "https://www.bilibili.com/video/BV1xx411c7mD";
        let queue = [
            (Some(folder.id.as_str()), link(5)),
            (None, link(4)),
            (None, other.to_string()),
            (None, link(2)),
            (None, link(1)),
            (None, link(3)),
        ];
        for (folder, url) in &queue {
            insert_lecture(&db, &root, &course, *folder, lecture(url))
                .await
                .unwrap();
        }
        let order: Vec<String> = sqlx::query_scalar(
            "SELECT source_uri FROM videos WHERE course_id=? AND folder_id IS NULL
             ORDER BY order_index",
        )
        .bind(&course)
        .fetch_all(&db.pool)
        .await
        .unwrap();
        assert_eq!(order, [link(1), link(2), link(3), link(4), other.into()]);
        let distinct: (i64, i64) =
            sqlx::query_as("SELECT COUNT(*),COUNT(DISTINCT order_index) FROM videos")
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(distinct, (6, 6));

        let parts: Vec<OnlinePart> = (1..=7)
            .map(|part| OnlinePart {
                part,
                title: format!("第 {part} 讲"),
            })
            .collect();
        let missing = missing_parts(&db, &course, "BV1ys411472E", &parts)
            .await
            .unwrap();
        assert_eq!(missing, parts[5..]);
    }

    #[tokio::test]
    async fn a_lecture_goes_into_the_folder_it_was_made_from() {
        let (dir, db, course) = setup().await;
        let root = dir.path().join("online");
        let first = folders::create_folder(&db, &course, None, "第一章")
            .await
            .unwrap();
        let second = folders::create_folder(&db, &course, None, "第二章")
            .await
            .unwrap();
        let video = insert_lecture(&db, &root, &course, Some(&first.id), lecture(URL))
            .await
            .unwrap()
            .video
            .unwrap();
        assert_eq!(video.folder_id.as_deref(), Some(first.id.as_str()));
        // 排在它后面的「第二章」让开。
        let after: i64 = sqlx::query_scalar("SELECT order_index FROM folders WHERE id=?")
            .bind(&second.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert!(video.order_index < after);
        // 早就有的那一讲不挪地方。
        let again = insert_lecture(&db, &root, &course, Some(&second.id), lecture(URL))
            .await
            .unwrap();
        assert_eq!(again.status, OnlineLectureStatus::Exists);
        assert_eq!(again.video.unwrap().folder_id, video.folder_id);
        // 排队取字幕期间文件夹被删了：照样建，放课程根目录。
        folders::delete_folder(&db, &second.id).await.unwrap();
        let orphan = insert_lecture(
            &db,
            &root,
            &course,
            Some(&second.id),
            lecture("https://www.bilibili.com/video/BV1ys411472E"),
        )
        .await
        .unwrap();
        assert_eq!(orphan.video.unwrap().folder_id, None);
    }

    #[tokio::test]
    async fn a_missing_course_leaves_nothing_behind() {
        let (dir, db, _) = setup().await;
        let root = dir.path().join("online");
        assert!(insert_lecture(&db, &root, "没有这门课", None, lecture(URL))
            .await
            .is_err());
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn media_steps_are_not_needed_until_the_file_arrives() {
        let (dir, db, course) = setup().await;
        let video = insert_lecture(&db, &dir.path().join("online"), &course, None, lecture(URL))
            .await
            .unwrap()
            .video
            .unwrap();
        let status = |list: &[jobs::Job], stage: &str| {
            list.iter()
                .find(|job| job.stage == stage)
                .map(|job| job.status.clone())
                .unwrap()
        };
        let on_a_computer = media_stages(true);
        let marked = mark_media_stages(&db, &video.id, on_a_computer).await;
        assert_eq!(status(&marked.unwrap(), "audio"), "canceled");
        let listed = jobs::list_for_video(&db, &video.id).await.unwrap();
        assert_eq!(
            status(&listed, "slides"),
            "pending",
            "电脑上会从 B 站取画面"
        );

        let marked = mark_media_stages(&db, &video.id, media_stages(false))
            .await
            .unwrap();
        for stage in MEDIA_STAGES {
            assert_eq!(status(&marked, stage), "canceled", "{stage}");
        }
        assert_eq!(status(&marked, "chapters"), "pending");
        for job in marked
            .iter()
            .filter(|job| ["asr", "chapters"].contains(&job.stage.as_str()))
        {
            jobs::finish(&db, &job.id).await.unwrap();
        }

        // 链接写法不一样（带跟踪参数）也认得出是同一个视频。
        let file = dir.path().join("向量.mp4");
        std::fs::write(&file, b"mp4").unwrap();
        let attached = attach_download(
            &db,
            &course,
            "https://www.bilibili.com/video/BV1ys411472E/?spm_id_from=333.788&p=2",
            &file,
        )
        .await
        .unwrap()
        .expect("挂到原来那讲上");
        assert_eq!(attached.id, video.id);
        assert_eq!(attached.file_path, file.to_string_lossy());
        assert_eq!(attached.processed_status, "pending");
        let after = jobs::list_for_video(&db, &video.id).await.unwrap();
        for stage in REOPENED_STAGES {
            assert_eq!(status(&after, stage), "pending", "{stage}");
        }
        assert_eq!(status(&after, "audio"), "canceled", "有字幕了，不用抽音轨");
        assert_eq!(status(&after, "asr"), "done");
        assert_eq!(status(&after, "chapters"), "done");
        assert!(!is_online_only(&db, &video.id).await.unwrap());

        // 已经有文件了：再下一份就照旧另起一讲。
        assert!(attach_download(&db, &course, URL, &file)
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn a_video_downloaded_on_another_device_is_left_to_sync() {
        let (dir, db, course) = setup().await;
        let video = insert_lecture(&db, &dir.path().join("online"), &course, None, lecture(URL))
            .await
            .unwrap()
            .video
            .unwrap();
        sqlx::query("UPDATE videos SET content_fingerprint='abc' WHERE id=?")
            .bind(&video.id)
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(!is_online_only(&db, &video.id).await.unwrap());
        let file = dir.path().join("a.mp4");
        std::fs::write(&file, b"mp4").unwrap();
        assert!(attach_download(&db, &course, URL, &file)
            .await
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_users_subtitle_must_have_times_and_fit_the_video() {
        let srt = "1\n00:00:01,000 --> 00:00:02,000\n第一句\n";
        assert_eq!(
            read_user_subtitle(srt.as_bytes(), Some(60_000))
                .unwrap()
                .len(),
            1
        );
        assert!(read_user_subtitle("只有文字".as_bytes(), None).is_err());
        let late = "1\n01:00:00,000 --> 01:00:02,000\n别的视频\n";
        assert!(read_user_subtitle(late.as_bytes(), Some(60_000)).is_err());
        assert!(read_user_subtitle(late.as_bytes(), None).is_ok());
    }
}
