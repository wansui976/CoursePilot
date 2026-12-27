//! 在线看的 B 站讲次：不下载视频，只取字幕，照样有章节、摘要、笔记、脑图。
//!
//! 它就是视频表里普通的一行：`source_type='bilibili'`、`source_uri` 是规范链接、`file_path` 空着
//! （和同步过来、本机没有文件的视频一样），文稿来自 B 站字幕或用户自己给的字幕文件。画面在
//! B 站看；以后真下载了同一个视频，文件挂到这一行上（[`attach_download`]），不另起一讲。
//!
//! 取字幕只发 HTTP 请求（[`crate::pipeline::bilibili_subtitle`]），手机上也能用。

use crate::commands::courses::AppState;
use crate::commands::folders;
use crate::commands::online_study::canonical_url;
use crate::commands::videos::Video;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::jobs;
use crate::pipeline::bilibili_stream::{self, OnlineStream, Resolved};
use crate::pipeline::bilibili_subtitle::{self as online, Lookup, PageInfo};
use crate::pipeline::subtitle::{
    decode_subtitle_bytes, parse_subtitle, SubSegment, UNREADABLE_SUBTITLE_MESSAGE,
};
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::{Manager, State};

/// 没有视频文件就做不了的几步。
const MEDIA_STAGES: &[&str] = &["crop", "audio", "slides", "slides_ocr"];
/// 有了视频文件以后要补做的几步（字幕已经有了，不用抽音轨）。
const REOPENED_STAGES: &[&str] = &["crop", "slides", "slides_ocr"];
pub const NO_MEDIA_MESSAGE: &str = "在线看，没有视频文件";
/// 字幕存在数据目录里的这个名字下，处理时读一次。
const SUBTITLE_FILE: &str = "online-subtitle.srt";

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
    /// 这个视频在 B 站上没有字幕。
    NoSubtitle,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct OnlineLectureResult {
    pub status: OnlineLectureStatus,
    /// 新建的、或原来就有的那一讲。
    pub video: Option<Video>,
}

impl OnlineLectureResult {
    fn without(status: OnlineLectureStatus) -> Self {
        Self {
            status,
            video: None,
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
    segments: Vec<SubSegment>,
    lang: Option<String>,
    autocorrect: Option<bool>,
    cover: Option<Vec<u8>>,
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
    std::fs::write(&subtitle_path, online::to_srt(&lecture.segments))?;
    if let Some(cover) = &lecture.cover {
        std::fs::write(data_dir.join("cover.jpg"), cover)?;
    }
    let inserted = async {
        let mut tx = db.begin_write().await?;
        folders::ensure_active_course(&mut tx, course_id).await?;
        // 取字幕要好几秒，这期间可能已经建过了（点了两次、批量里有重复）。
        if let Some(video) =
            find_same_source(&mut *tx, course_id, &lecture.canonical, "1").await?
        {
            return Ok(OnlineLectureResult {
                status: OnlineLectureStatus::Exists,
                video: Some(video),
            });
        }
        let folder = folders::import_folder(&mut tx, course_id, folder_id).await?;
        let order_index = folders::next_order(&mut tx, course_id).await?;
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
        .bind(lecture.page.as_ref().and_then(|page| page.duration_ms))
        .bind(order_index)
        .bind(data_dir.to_string_lossy().as_ref())
        .bind(subtitle_path.to_string_lossy().as_ref())
        .bind(&lecture.lang)
        .bind(lecture.autocorrect)
        .bind(lecture.page.as_ref().map(|page| page.cid.to_string()))
        .bind(chrono::Utc::now().timestamp_millis())
        .bind(&folder)
        .execute(&mut *tx)
        .await?;
        folders::settle_imports(&mut tx, course_id, folder.as_deref()).await?;
        tx.commit().await?;
        let video: Video = sqlx::query_as("SELECT * FROM videos WHERE id=?")
            .bind(&id)
            .fetch_one(&db.pool)
            .await?;
        Ok(OnlineLectureResult {
            status: OnlineLectureStatus::Created,
            video: Some(video),
        })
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

/// 不下载视频，建一讲：取字幕（或用给的字幕）、封面、时长，登记进课程。不起流水线。
pub async fn create(
    db: &Db,
    video_root: &Path,
    request: OnlineLectureRequest,
) -> AppResult<OnlineLectureResult> {
    let (canonical, bvid, part) = canonical_url(&request.url)
        .ok_or_else(|| AppError::Other("只能在线取 B 站视频页（BV 号）的字幕".into()))?;
    if let Some(video) = find_same_source(&db.pool, &request.course_id, &canonical, "1").await? {
        return Ok(OnlineLectureResult {
            status: OnlineLectureStatus::Exists,
            video: Some(video),
        });
    }
    let cookies = cookies(db).await;
    let page = online::page_info(&bvid, part, cookies.as_deref()).await;
    let given_title = request.title.trim().to_string();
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
            match online::fetch(&page, cookies.as_deref(), request.prefer_lang.as_deref()).await? {
                Lookup::Found(found) => (Some(page), found.segments, Some(found.lang)),
                Lookup::NeedLogin => {
                    return Ok(OnlineLectureResult::without(OnlineLectureStatus::NeedLogin))
                }
                Lookup::Missing => {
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
            autocorrect: request.autocorrect,
            cover,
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

/// 下载队列里「只要字幕」的那一条：建好讲次，弹幕和评论在后台抓。没拿到字幕算失败，写明原因。
pub async fn create_queued(
    app: &tauri::AppHandle,
    request: OnlineLectureRequest,
) -> AppResult<Video> {
    let db = app.state::<AppState>().db.clone();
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
/// 否则在线取 B 站的字幕。用户点的就是「整理」，建好马上接着跑章节、摘要、笔记这些，
/// 不看「导入后立刻处理」（批量排进队列的照那个设置）。
#[tauri::command]
pub async fn cmd_create_online_lecture(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    course_id: String,
    folder_id: Option<String>,
    url: String,
    title: String,
    subtitle: Option<Vec<u8>>,
) -> AppResult<OnlineLectureResult> {
    let result = create(
        &state.db,
        &video_root(&app)?,
        OnlineLectureRequest {
            course_id,
            folder_id,
            url,
            title,
            subtitle,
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
async fn ask_stream(db: &Db, video_id: &str) -> AppResult<Resolved> {
    let video = crate::commands::videos::get_video(db, video_id).await?;
    let (_, bvid, part) = video
        .source_uri
        .as_deref()
        .and_then(canonical_url)
        .ok_or_else(|| AppError::Pipeline("这一讲没有认得出的 B 站链接".into()))?;
    let cookies = cookies(db).await;
    let cookies = cookies.as_deref();
    // 记着 cid 就少问一次。几 P 的视频不用记着的：抓弹幕补上的可能是第一 P 的。
    let known = video.bilibili_cid.filter(|cid| part == 1 && !cid.is_empty());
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

/// 在应用自己的播放器里放在线讲次：有哪几档清晰度、画面和声音怎么取。
#[tauri::command]
pub async fn cmd_online_stream(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<OnlineStream> {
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
    let ask = || ask_stream(&state.db, &video_id);
    let bytes = bilibili_stream::read(&video_id, &track, start, end, ask).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// 重新去 B 站取一次字幕（原来没取到、或同步过来还没有文稿的在线讲次），返回字幕文本和语言。
pub async fn refetch(db: &Db, video: &Video) -> AppResult<(String, String)> {
    let (_, bvid, part) = video
        .source_uri
        .as_deref()
        .and_then(canonical_url)
        .ok_or_else(|| AppError::Pipeline("这一讲没有认得出的 B 站链接".into()))?;
    let cookies = cookies(db).await;
    let page = online::page_info(&bvid, part, cookies.as_deref()).await?;
    match online::fetch(&page, cookies.as_deref(), video.subtitle_lang.as_deref()).await? {
        Lookup::Found(found) => Ok((online::to_srt(&found.segments), found.lang)),
        Lookup::NeedLogin => Err(AppError::LoginExpired(online::NEED_LOGIN_MESSAGE.into())),
        Lookup::Missing => Err(AppError::Pipeline(online::NO_SUBTITLE_MESSAGE.into())),
    }
}

/// 没有画面、声音的几步标成「不需要」。返回最新的任务列表。
pub async fn mark_media_stages(db: &Db, video_id: &str) -> AppResult<Vec<jobs::Job>> {
    for job in jobs::ensure_jobs(db, video_id).await? {
        if MEDIA_STAGES.contains(&job.stage.as_str())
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
                pages: 2,
                duration_ms: Some(600_000),
                covers: vec![],
            }),
            segments: vec![SubSegment {
                start_ms: 1000,
                end_ms: 3000,
                text: "向量是什么".into(),
            }],
            lang: Some("ai-zh".into()),
            autocorrect: None,
            cover: Some(vec![0xFF, 0xD8, 0xFF]),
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
        // 别的 P 是另一讲，接着排在后面。
        let other = insert_lecture(
            &db,
            &root,
            &course,
            None,
            lecture("https://www.bilibili.com/video/BV1ys411472E"),
        )
        .await
        .unwrap();
        assert_eq!(other.video.unwrap().order_index, video.order_index + 1);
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
        let marked = mark_media_stages(&db, &video.id).await.unwrap();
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
