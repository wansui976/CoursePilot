use crate::commands::courses::AppState;
use crate::commands::settings::get_setting;
use crate::commands::videos::{add_local_video_in, Video};
use crate::error::{AppError, AppResult};
use crate::pipeline::{aliyun_ocr, bilibili_favorites, deepseek_ocr, download, ocr};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use tauri::{AppHandle, Emitter, State};

const DEFAULT_OCR_LANGS: &str = "chi_sim+eng";

fn is_mobile_os(os: &str) -> bool {
    os == "android" || os == "ios"
}

fn default_ocr_backend() -> &'static str {
    "local"
}

fn normalize_ocr_backend(value: &str) -> Option<&'static str> {
    match value.trim() {
        // `tesseract` 是旧版设置值；本地引擎现在按平台分派。
        "local" | "tesseract" => Some("local"),
        "aliyun" => Some("aliyun"),
        "deepseek" => Some("deepseek"),
        // PaddleOCR 只在桌面上有；手机上（同步过来的设置）按系统本地 OCR 走。
        "paddle" if cfg!(any(target_os = "android", target_os = "ios")) => Some("local"),
        "paddle" => Some("paddle"),
        _ => None,
    }
}

/// 阿里云 OCR 凭证是否齐全（AccessKey + 密钥）。
pub async fn aliyun_ocr_configured(db: &crate::db::Db) -> bool {
    let key_id = get_setting(db, "aliyun_ocr_access_key_id")
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
    let secret = crate::llm::keychain::get_secret_or_legacy(db, "aliyun_ocr_access_key_secret")
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
    !key_id.trim().is_empty() && !secret.trim().is_empty()
}

/// 选用哪个 OCR 引擎：设置里显式选过就听设置；没有设置时默认完全本地。
/// 旧值 `tesseract` 会迁移为按平台选择的 `local`。
pub async fn resolve_ocr_backend(db: &crate::db::Db) -> String {
    if let Some(explicit) = get_setting(db, "ocr_backend")
        .await
        .ok()
        .flatten()
        .and_then(|value| normalize_ocr_backend(&value))
    {
        return explicit.to_string();
    }
    default_ocr_backend().to_string()
}

/// 云端 OCR 需要的凭证与识别类型。
pub struct AliyunOcrConfig {
    pub access_key_id: String,
    pub access_key_secret: String,
    pub ocr_type: String,
}

pub async fn aliyun_ocr_config(db: &crate::db::Db) -> AppResult<AliyunOcrConfig> {
    Ok(AliyunOcrConfig {
        access_key_id: get_setting(db, "aliyun_ocr_access_key_id")
            .await?
            .unwrap_or_default(),
        access_key_secret: crate::llm::keychain::get_secret_or_legacy(
            db,
            "aliyun_ocr_access_key_secret",
        )
        .await?
        .unwrap_or_default(),
        ocr_type: get_setting(db, "aliyun_ocr_type")
            .await?
            .unwrap_or_else(|| aliyun_ocr::DEFAULT_TYPE.to_string()),
    })
}

/// DeepSeek 视觉 OCR 需要的凭证与模型/端点配置。
pub struct DeepSeekOcrConfig {
    pub api_key: String,
    pub model: String,
    pub base_url: String,
}

pub async fn deepseek_ocr_config(db: &crate::db::Db) -> AppResult<DeepSeekOcrConfig> {
    Ok(DeepSeekOcrConfig {
        api_key: crate::llm::keychain::get_secret_or_legacy(db, "deepseek_ocr_api_key")
            .await?
            .unwrap_or_default(),
        model: get_setting(db, "deepseek_ocr_model")
            .await?
            .unwrap_or_else(|| deepseek_ocr::DEFAULT_MODEL.to_string()),
        base_url: get_setting(db, "deepseek_ocr_base_url")
            .await?
            .unwrap_or_else(|| deepseek_ocr::DEFAULT_BASE_URL.to_string()),
    })
}

/// 本地 Tesseract 回退引擎的语言包设置。
/// 本地 OCR 认一张图：设置选了 PaddleOCR 就用它，否则用系统 / Tesseract（按平台）。
pub async fn run_local_ocr(db: &crate::db::Db, image: &Path, langs: &str) -> AppResult<String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if resolve_ocr_backend(db).await == "paddle" {
        let root = crate::pipeline::model_store::current_models_root(db).await?;
        return crate::pipeline::paddle_ocr::recognize_file(&root, image).await;
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let _ = db;
    ocr::run_ocr_on_image(image, langs).await
}

pub async fn ocr_langs(db: &crate::db::Db) -> String {
    get_setting(db, "ocr_langs")
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| DEFAULT_OCR_LANGS.to_string())
}

/// 对视频某时刻的（可选）区域做 OCR，返回识别文本。w/h 为 0 表示整帧。
/// 后端由设置 `ocr_backend` 决定：local（本地，默认）或 aliyun（阿里云统一识别）。
#[tauri::command]
pub async fn cmd_ocr_region(
    state: State<'_, AppState>,
    video_id: String,
    at_ms: i64,
    x: i64,
    y: i64,
    w: i64,
    h: i64,
) -> AppResult<String> {
    let video: Video = sqlx::query_as("SELECT * FROM videos WHERE id=? AND deleted_at IS NULL")
        .bind(&video_id)
        .fetch_optional(&state.db.pool)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))?;
    let rect = ocr::Rect { x, y, w, h };
    // 在线看的讲次没有文件：只取那一刻附近的几秒来截。
    let clip = crate::commands::online_lecture::clip_at(&state.db, &video, at_ms).await?;
    let image = match &clip {
        Some(clip) => ocr::grab_frame(&clip.path, &clip.dir, clip.at_ms, rect).await?,
        None => {
            let source = Path::new(&video.file_path);
            ocr::grab_frame(source, Path::new(&video.data_dir), at_ms, rect).await?
        }
    };
    match resolve_ocr_backend(&state.db).await.as_str() {
        "aliyun" => {
            let config = aliyun_ocr_config(&state.db).await?;
            let bytes = tokio::fs::read(&image).await?;
            return aliyun_ocr::run_aliyun_ocr(
                &bytes,
                &config.access_key_id,
                &config.access_key_secret,
                &config.ocr_type,
            )
            .await;
        }
        "deepseek" => {
            let config = deepseek_ocr_config(&state.db).await?;
            let bytes = tokio::fs::read(&image).await?;
            return deepseek_ocr::run_deepseek_ocr(
                &bytes,
                &config.api_key,
                &config.base_url,
                &config.model,
            )
            .await;
        }
        _ => {}
    }

    let langs = ocr_langs(&state.db).await;
    run_local_ocr(&state.db, &image, &langs).await
}

/// 拍题识字：对一张图（data URL，截图或手机拍的照片）跑当前设置的 OCR 引擎，返回识别文字。
/// 「拍题找讲解」先让用户核对这段文字（公式最容易认错），再拿去检索。
#[tauri::command]
pub async fn cmd_ocr_image(state: State<'_, AppState>, image: String) -> AppResult<String> {
    let bytes = crate::pipeline::slide_match::decode_data_url(&image)
        .ok_or_else(|| AppError::Other("图片读不出来，换一张 PNG / JPEG 试试".into()))?;
    match resolve_ocr_backend(&state.db).await.as_str() {
        "aliyun" => {
            let config = aliyun_ocr_config(&state.db).await?;
            return aliyun_ocr::run_aliyun_ocr(
                &bytes,
                &config.access_key_id,
                &config.access_key_secret,
                &config.ocr_type,
            )
            .await;
        }
        "deepseek" => {
            let config = deepseek_ocr_config(&state.db).await?;
            return deepseek_ocr::run_deepseek_ocr(
                &bytes,
                &config.api_key,
                &config.base_url,
                &config.model,
            )
            .await;
        }
        _ => {}
    }
    // 本地引擎认文件：落到临时目录，认完删掉。
    let ext = if image.starts_with("data:image/jpeg") {
        "jpg"
    } else {
        "png"
    };
    let path = std::env::temp_dir().join(format!("courseai-ocr-{}.{ext}", uuid::Uuid::new_v4()));
    tokio::fs::write(&path, &bytes).await?;
    let langs = ocr_langs(&state.db).await;
    let result = run_local_ocr(&state.db, &path, &langs).await;
    let _ = tokio::fs::remove_file(&path).await;
    result
}

/// 拍题找讲解：题目文字（可选附原图）在整门课里讲在哪。见 pipeline::explain。
#[tauri::command]
pub async fn cmd_find_explanations(
    state: State<'_, AppState>,
    course_id: String,
    text: String,
    image: Option<String>,
) -> AppResult<crate::pipeline::explain::ExplanationResult> {
    if text.trim().is_empty() && image.is_none() {
        return Err(AppError::Other("先拍一道题，或者输入题目文字".into()));
    }
    crate::pipeline::explain::find_explanations(&state.db, &course_id, &text, image.as_deref())
        .await
}

/// 下载 B 站 / URL 视频到课程目录并登记。可选清晰度上限与字幕轨。
/// 排进后台下载队列并等它下完（助手导入用）；给了 `request_id` 时，
/// 进度另外走 `url-import:<request_id>` 事件。
#[tauri::command]
pub async fn cmd_import_bilibili(
    app: tauri::AppHandle,
    course_id: String,
    url: String,
    max_height: Option<u32>,
    sub_lang: Option<String>,
    subtitle_autocorrect: Option<bool>,
    headers: Option<crate::pipeline::xiaoe::RequestHeaders>,
    user_id: Option<String>,
    request_id: Option<String>,
) -> AppResult<Video> {
    crate::downloads::download_and_wait(
        &app,
        course_id,
        crate::downloads::DownloadRequest {
            url,
            title: String::new(),
            max_height,
            sub_lang,
            subtitle_autocorrect,
            headers,
            user_id,
            auto_process: Some(false),
            import_stages: None,
            subtitle_only: false,
            folder_id: None,
        },
        request_id.map(|id| format!("url-import:{id}")),
    )
    .await
}

/// 下载队列里的一集网盘视频：下到课程目录（课程没有目录时放应用数据目录），登记成本地视频。
#[allow(clippy::too_many_arguments)]
async fn import_webdav_file(
    app: &tauri::AppHandle,
    state: &AppState,
    course_id: &str,
    folder_id: Option<&str>,
    url: String,
    staging: Option<PathBuf>,
    on_event: &(dyn Fn(download::DownloadEvent) + Send + Sync),
    begin_import: &(dyn Fn() -> bool + Send + Sync),
) -> AppResult<Video> {
    let root_path: String =
        sqlx::query_scalar("SELECT root_path FROM courses WHERE id=? AND deleted_at IS NULL")
            .bind(course_id)
            .fetch_optional(&state.db.pool)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("course {course_id}")))?;
    let out_dir = course_download_dir(app, course_id, &root_path)?;
    let staging = download_staging(staging, &out_dir);
    let file =
        crate::webdav_import::download(&state.db, &url, &out_dir, &staging, on_event, begin_import)
            .await?;
    let mut video = add_local_video_in(&state.db, course_id, folder_id, file, None).await?;
    sqlx::query("UPDATE videos SET source_type=?, source_uri=?, app_owned_file=1 WHERE id=?")
        .bind(crate::webdav_import::SOURCE_TYPE)
        .bind(&url)
        .bind(&video.id)
        .execute(&state.db.pool)
        .await?;
    video.source_type = crate::webdav_import::SOURCE_TYPE.into();
    video.source_uri = Some(url);
    Ok(video)
}

#[allow(clippy::too_many_arguments)]
async fn import_chaoxing_video(
    app: &tauri::AppHandle,
    state: &AppState,
    course_id: &str,
    folder_id: Option<&str>,
    url: String,
    staging: Option<PathBuf>,
    on_event: &(dyn Fn(download::DownloadEvent) + Send + Sync),
    begin_import: &(dyn Fn() -> bool + Send + Sync),
) -> AppResult<Video> {
    let cookies =
        crate::llm::keychain::get_secret(&state.db, crate::pipeline::chaoxing::SECRET_COOKIES)
            .await?
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| {
                AppError::LoginExpired(crate::pipeline::chaoxing::LOGIN_EXPIRED.into())
            })?;
    let root_path: String =
        sqlx::query_scalar("SELECT root_path FROM courses WHERE id=? AND deleted_at IS NULL")
            .bind(course_id)
            .fetch_optional(&state.db.pool)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("course {course_id}")))?;
    let out_dir = course_download_dir(app, course_id, &root_path)?;
    let staging = download_staging(staging, &out_dir);
    let file = crate::pipeline::chaoxing::download(
        &cookies,
        &url,
        &out_dir,
        &staging,
        on_event,
        begin_import,
    )
    .await?;
    let mut video = add_local_video_in(&state.db, course_id, folder_id, file, None).await?;
    sqlx::query("UPDATE videos SET source_type='url', source_uri=?, app_owned_file=1 WHERE id=?")
        .bind(&url)
        .bind(&video.id)
        .execute(&state.db.pool)
        .await?;
    video.source_type = "url".into();
    video.source_uri = Some(url);
    crate::pipeline::spawn_crop_detection(app.clone(), video.id.clone());
    Ok(video)
}

/// 下载的视频放哪：课程有自己的目录就放进去；没有目录（新建时没选文件夹，root_path
/// 为空）就放进应用数据目录下 `downloads/<课程 id>`（网络视频、网盘文件都放这里）。
/// 不能直接用空路径：那是相对路径，文件会落进进程的当前目录（开发时是源码目录），
/// 库里登记的也是相对路径。
pub(crate) fn course_download_dir(
    app: &tauri::AppHandle,
    course_id: &str,
    root_path: &str,
) -> AppResult<PathBuf> {
    use tauri::Manager;
    if !root_path.trim().is_empty() {
        return Ok(PathBuf::from(root_path));
    }
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|error| AppError::Config(error.to_string()))?
        .join("downloads")
        .join(course_id))
}

/// 暂存目录：下载队列传进来的是按课程目录拼的，课程没有目录时那是相对路径，换到实际下载的地方。
fn download_staging(staging: Option<PathBuf>, out_dir: &Path) -> PathBuf {
    staging
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| {
            out_dir
                .join(".courseai-import")
                .join(uuid::Uuid::new_v4().to_string())
        })
}

/// 下载并登记一个网络视频。`staging` 为 None 时用临时目录；后台下载队列传入自己的
/// 固定目录，取消任务时据此清理半成品。进度事件一律走 `on_event`。
/// `begin_import` 见 [`download::download`]：它返回 true 之后才开始挪文件、写库，
/// 这一段不会被取消打断，不会留下只登记了一半的视频。
/// `folder_id` 是要放进的文件夹（None = 课程根目录；下完时它已经不在了也放根目录）。
#[allow(clippy::too_many_arguments)]
pub async fn import_url_with(
    app: tauri::AppHandle,
    state: &AppState,
    course_id: String,
    folder_id: Option<String>,
    url: String,
    title: String,
    max_height: Option<u32>,
    sub_lang: Option<String>,
    subtitle_autocorrect: Option<bool>,
    headers: Option<crate::pipeline::xiaoe::RequestHeaders>,
    user_id: Option<String>,
    staging: Option<PathBuf>,
    on_event: &(dyn Fn(download::DownloadEvent) + Send + Sync),
    begin_import: &(dyn Fn() -> bool + Send + Sync),
) -> AppResult<Video> {
    // 网盘（WebDAV）上的文件：不走 yt-dlp，直接按 HTTP 下（手机上也能下）。
    if crate::webdav_import::is_drive_url(&state.db, &url).await? {
        return import_webdav_file(
            &app,
            state,
            &course_id,
            folder_id.as_deref(),
            url,
            staging,
            on_event,
            begin_import,
        )
        .await;
    }
    if is_mobile_os(std::env::consts::OS) {
        return Err(crate::error::AppError::Config(
            "移动端暂不支持 B 站 / 网络视频下载，请先在桌面端导入后同步到移动端".into(),
        ));
    }
    // 超星 / 学习通的视频：不走 yt-dlp，现取 mp4 地址按 HTTP 下。
    if crate::pipeline::chaoxing::is_video_url(&url) {
        return import_chaoxing_video(
            &app,
            state,
            &course_id,
            folder_id.as_deref(),
            url,
            staging,
            on_event,
            begin_import,
        )
        .await;
    }
    let root_path: String =
        sqlx::query_scalar("SELECT root_path FROM courses WHERE id=? AND deleted_at IS NULL")
            .bind(&course_id)
            .fetch_optional(&state.db.pool)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("course {course_id}")))?;
    let out_dir = course_download_dir(&app, &course_id, &root_path)?;
    let staging = download_staging(staging, &out_dir);
    let use_xiaoe = crate::pipeline::xiaoe::should_use(&url, headers.as_ref(), user_id.as_deref());
    let result = if use_xiaoe {
        crate::pipeline::xiaoe::download(
            &url,
            &out_dir,
            &staging,
            headers.as_ref(),
            user_id.as_deref(),
            &title,
            on_event,
            begin_import,
        )
        .await?
    } else {
        if crate::pipeline::xiaoe::is_page_url(&url) {
            return Err(crate::pipeline::xiaoe::page_link_error());
        }
        let cookies = if download::is_bilibili_url(&url) {
            get_setting(&state.db, "bilibili_cookies").await?
        } else {
            None
        };
        download::download(
            &url,
            &out_dir,
            &staging,
            cookies.as_deref(),
            max_height,
            sub_lang.as_deref(),
            on_event,
            begin_import,
        )
        .await?
    };
    // 在线整理过的同一个视频：文件挂到那一讲上，文稿、笔记都留着，不另起一讲。
    let attached =
        crate::commands::online_lecture::attach_download(&state.db, &course_id, &url, &result.video)
            .await?;
    if let Some(video) = attached {
        crate::pipeline::spawn_crop_detection(app, video.id.clone());
        return Ok(video);
    }
    let mut video = add_local_video_in(
        &state.db,
        &course_id,
        folder_id.as_deref(),
        result.video,
        None,
    )
    .await?;
    let source_type = if download::is_bilibili_url(&url) {
        "bilibili"
    } else {
        "url"
    };
    // 小鹅通直链的签名 / uid 会随时间失效，也不该跟着多设备同步出去。
    let source_uri = if use_xiaoe {
        crate::pipeline::xiaoe::redacted_url(&url)
    } else {
        url.clone()
    };
    // app_owned_file：这份文件是应用在这台设备上下载的，永久删除时可以一并删掉。
    sqlx::query("UPDATE videos SET source_type=?, source_uri=?, app_owned_file=1 WHERE id=?")
        .bind(source_type)
        .bind(&source_uri)
        .bind(&video.id)
        .execute(&state.db.pool)
        .await?;
    video.source_type = source_type.into();
    video.source_uri = Some(source_uri);
    // 请求了字幕却没拿到：记下原因，文稿页说明文稿是语音识别生成的。
    if let Some(reason) = result.subtitle_missing {
        sqlx::query("UPDATE videos SET subtitle_missing=? WHERE id=?")
            .bind(reason)
            .bind(&video.id)
            .execute(&state.db.pool)
            .await?;
        video.subtitle_missing = Some(reason.to_string());
    }
    // 若下到了字幕，挂到 video 上供流水线消化；一并记录导入时选的纠错偏好
    // （NULL = 跟随全局设置），后续「重新处理」也按它来。
    if let (Some(lang), Some(sub_path)) = (sub_lang.as_deref(), result.subtitle.as_ref()) {
        let p = sub_path.to_string_lossy().to_string();
        sqlx::query(
            "UPDATE videos SET subtitle_path=?, subtitle_lang=?, subtitle_autocorrect=? WHERE id=?",
        )
        .bind(&p)
        .bind(lang)
        .bind(subtitle_autocorrect)
        .bind(&video.id)
        .execute(&state.db.pool)
        .await?;
        video.subtitle_path = Some(p);
        video.subtitle_lang = Some(lang.to_string());
        video.subtitle_autocorrect = subtitle_autocorrect;
    }
    // 黑边探测挪到后台：不再阻塞下载完成的这几秒，结果写库后播放器直接读缓存。
    crate::pipeline::spawn_crop_detection(app.clone(), video.id.clone());
    // B 站弹幕与评论区也在后台抓并缓存，避免播放时联网等待。
    crate::pipeline::spawn_bilibili_extras(app, video.id.clone());
    Ok(video)
}

/// 探测 B站视频的自带字幕轨与可选清晰度（带 cookie）。
#[tauri::command]
pub async fn cmd_probe_bilibili(
    state: State<'_, AppState>,
    url: String,
    headers: Option<crate::pipeline::xiaoe::RequestHeaders>,
    user_id: Option<String>,
) -> AppResult<download::ProbeResult> {
    if crate::pipeline::xiaoe::should_use(&url, headers.as_ref(), user_id.as_deref()) {
        return crate::pipeline::xiaoe::probe(&url, headers.as_ref()).await;
    }
    if crate::pipeline::xiaoe::is_page_url(&url) {
        return Err(crate::pipeline::xiaoe::page_link_error());
    }
    let cookies = if download::is_bilibili_url(&url) {
        get_setting(&state.db, "bilibili_cookies").await?
    } else {
        None
    };
    download::probe(&url, cookies.as_deref()).await
}

/// 扁平枚举播放列表/合集（B站合集/多P、YouTube 播放列表等），得到各集清单，不下载正片。
#[tauri::command]
pub async fn cmd_probe_playlist(
    state: State<'_, AppState>,
    url: String,
) -> AppResult<download::PlaylistInfo> {
    let cookies = if download::is_bilibili_url(&url) {
        get_setting(&state.db, "bilibili_cookies").await?
    } else {
        None
    };
    download::probe_playlist(&url, cookies.as_deref()).await
}

/// 在 B 站搜视频（考纲里课上没讲到的，找一讲来补）。
#[tauri::command]
pub async fn cmd_search_bilibili(query: String) -> AppResult<Vec<download::BilibiliHit>> {
    download::search_bilibili(&query, 8).await
}

/// 从应用设置读取 B 站 Cookie 文件。文件读取放到 blocking 线程，避免磁盘 I/O 占住
/// Tokio worker；收藏夹 API 模块会在请求时校验登录态，认证失败不会伪装成空收藏夹。
async fn bilibili_cookie_header(db: &crate::db::Db) -> AppResult<String> {
    let raw = get_setting(db, "bilibili_cookies").await?;
    let cookies = tokio::task::spawn_blocking(move || {
        crate::pipeline::bilibili_extra::cookie_header_from_setting(raw.as_deref())
    })
    .await
    .map_err(|error| AppError::Pipeline(format!("读取 B 站 cookies 失败：{error}")))?
    .ok_or_else(|| AppError::Config("请先登录 B 站（扫码登录或导入 cookies.txt）".into()))?;

    // 收藏夹模块会在同一请求中校验 nav 登录态；这里仅负责安全地读取已保存的 Cookie。
    Ok(cookies)
}

/// 列出当前登录账号创建的 B 站收藏夹。
#[tauri::command]
pub async fn cmd_list_bilibili_favorites(
    state: State<'_, AppState>,
) -> AppResult<Vec<bilibili_favorites::FavoriteFolder>> {
    let cookies = bilibili_cookie_header(&state.db).await?;
    bilibili_favorites::list_folders(&cookies).await
}

/// 完整分页读取一个 B 站收藏夹；只返回可导入的视频，并报告失效/非视频条目数。
#[tauri::command]
pub async fn cmd_probe_bilibili_favorite(
    state: State<'_, AppState>,
    media_id: String,
) -> AppResult<bilibili_favorites::FavoriteInfo> {
    let cookies = bilibili_cookie_header(&state.db).await?;
    bilibili_favorites::list_folder_items(&cookies, &media_id).await
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
enum BilibiliFavoriteProbeEvent {
    Progress {
        page: u32,
        fetched_count: usize,
        total_count: i64,
        skipped_count: usize,
        has_more: bool,
    },
    Done {
        info: bilibili_favorites::FavoriteInfo,
    },
    Error {
        message: String,
    },
    Cancelled,
}

/// 启动可取消的收藏夹分页读取。进度与结果通过 bilibili-favorite-probe:<request_id> 事件返回。
#[tauri::command]
pub async fn cmd_start_bilibili_favorite_probe(
    app: AppHandle,
    state: State<'_, AppState>,
    media_id: String,
    request_id: String,
) -> AppResult<()> {
    if request_id.is_empty()
        || request_id.len() > 80
        || !request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err(AppError::Config("收藏夹读取请求 ID 无效".into()));
    }

    // 登记离开作用域就注销：读 Cookie 出错提前返回、扫描报错、panic 都一样。
    let Some(registration) = state.register_task_if_free(&request_id) else {
        return Err(AppError::Other("相同的收藏夹读取请求已经在运行".into()));
    };
    let task_cancel = registration.cancel_token();

    let cookies = bilibili_cookie_header(&state.db).await?;
    let event_name = format!("bilibili-favorite-probe:{request_id}");

    tauri::async_runtime::spawn(async move {
        let _registration = registration;
        let progress_app = app.clone();
        let progress_event = event_name.clone();
        let cancel_for_scan = task_cancel.clone();
        let result = bilibili_favorites::list_folder_items_with_progress(
            &cookies,
            &media_id,
            move || cancel_for_scan.load(Ordering::SeqCst),
            move |progress| {
                let _ = progress_app.emit(
                    &progress_event,
                    BilibiliFavoriteProbeEvent::Progress {
                        page: progress.page,
                        fetched_count: progress.fetched_count,
                        total_count: progress.total_count,
                        skipped_count: progress.skipped_count,
                        has_more: progress.has_more,
                    },
                );
            },
        )
        .await;

        match result {
            Ok(info) => {
                let _ = app.emit(&event_name, BilibiliFavoriteProbeEvent::Done { info });
            }
            Err(_error) if task_cancel.load(Ordering::SeqCst) => {
                let _ = app.emit(&event_name, BilibiliFavoriteProbeEvent::Cancelled);
            }
            Err(error) => {
                let _ = app.emit(
                    &event_name,
                    BilibiliFavoriteProbeEvent::Error {
                        message: error.to_string(),
                    },
                );
            }
        }
    });

    Ok(())
}

/// 取消正在进行的收藏夹读取。
#[tauri::command]
pub async fn cmd_cancel_bilibili_favorite_probe(
    state: State<'_, AppState>,
    request_id: String,
) -> AppResult<()> {
    state.cancel(&request_id);
    Ok(())
}

/// 当前 cookies 是否仍是 B站登录态（B站只为登录用户返回 AI 字幕）。
///
/// 与「cookies 文件存在」分开：文件在、但登录已过期时，探测会看不到任何字幕轨，
/// 界面必须能区分「视频没字幕」和「登录失效」。
#[tauri::command]
pub async fn cmd_bilibili_login_state(state: State<'_, AppState>) -> AppResult<Option<bool>> {
    let raw = get_setting(&state.db, "bilibili_cookies").await?;
    Ok(crate::pipeline::bilibili_extra::login_state_from_setting(raw.as_deref()).await)
}

/// 是否有可用的 B站 cookies（扫码登录或导入的 cookies.txt）：设置里存了路径、该文件仍存在
/// 且非空，并且里面的 SESSDATA 没有过期。
/// 设置只保存文件路径，文件可能被删/移走，故必须落到磁盘校验，避免「过了下一步却 412」；
/// SESSDATA 过期时同样返回 false，界面直接引导重新扫码登录。
#[tauri::command]
pub async fn cmd_has_bilibili_cookies(state: State<'_, AppState>) -> AppResult<bool> {
    let path = match get_setting(&state.db, "bilibili_cookies").await? {
        Some(p) if !p.is_empty() => p,
        _ => return Ok(false),
    };
    let now = chrono::Utc::now().timestamp();
    tokio::task::spawn_blocking(move || {
        crate::commands::bilibili_login::cookie_file_usable(std::path::Path::new(&path), now)
    })
    .await
    .map_err(|error| AppError::Other(format!("检查 B 站 cookies 失败：{error}")))
}

/// 把用户选的 cookies.txt 复制进 appdata（稳定路径），写入 bilibili_cookies 设置。
/// 与扫码登录写同一个文件，后导入的覆盖先登录的。
#[tauri::command]
pub async fn cmd_set_bilibili_cookies(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    file_path: String,
) -> AppResult<()> {
    let dest = crate::commands::bilibili_login::cookie_file_path(&app)?;
    if let Some(dest_dir) = dest.parent() {
        tokio::fs::create_dir_all(dest_dir).await?;
    }
    #[cfg(not(target_os = "android"))]
    tokio::fs::copy(&file_path, &dest).await?;
    #[cfg(target_os = "android")]
    {
        let content = tokio::fs::read_to_string(&file_path).await?;
        let target = dest.clone();
        tokio::task::spawn_blocking(move || {
            crate::commands::bilibili_login::write_private_file(&target, &content)
        }).await.map_err(|e| AppError::Other(e.to_string()))??;
    }
    crate::commands::settings::set_setting(&state.db, "bilibili_cookies", &dest.to_string_lossy())
        .await
}

#[cfg(test)]
mod tests {
    use super::normalize_ocr_backend;

    #[test]
    fn normalizes_legacy_and_current_ocr_backends() {
        assert_eq!(super::default_ocr_backend(), "local");
        assert_eq!(normalize_ocr_backend("local"), Some("local"));
        assert_eq!(normalize_ocr_backend(" tesseract "), Some("local"));
        assert_eq!(normalize_ocr_backend("aliyun"), Some("aliyun"));
        assert_eq!(normalize_ocr_backend("deepseek"), Some("deepseek"));
        assert_eq!(normalize_ocr_backend("paddle"), Some("paddle"));
        assert_eq!(normalize_ocr_backend("unknown"), None);
    }
}
