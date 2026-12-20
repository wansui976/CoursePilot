//! Obsidian MCP 的设置、测试连接与确认写入命令。

use crate::commands::courses::AppState;
use crate::error::{AppError, AppResult};
use crate::obsidian::{
    format, load_config, save_config, ObsidianConfig, ObsidianManager, ObsidianService,
    ObsidianTestResult, PatchOp, TOKEN_SECRET, WRITE_MAX_BYTES,
};
use serde::Serialize;
use tauri::State;

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ObsidianConfigView {
    #[serde(flatten)]
    pub config: ObsidianConfig,
    /// 只回布尔，绝不把 API Key 回传给前端。
    pub has_token: bool,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ObsidianApplyResult {
    pub path: String,
    pub operation: String,
    pub heading: Option<String>,
    pub message: String,
    /// 按标题改小节后可以撤销：带上改前这一节的全文和改后整篇的指纹。新建没有（不能删笔记）。
    pub undo: Option<ObsidianUndo>,
}

/// 撤销一次小节修改所需的全部信息。
#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ObsidianUndo {
    pub path: String,
    pub heading: String,
    /// 改之前这一节的全文（不截断）。
    pub previous: String,
    /// 写完之后整篇的 sha256：撤销前核对，期间又被改过就不撤，免得把别人的改动一起抹掉。
    pub after_hash: String,
}

/// 校验写入开关、路径和可写目录；写入和撤销共用。
async fn checked_write_target(state: &AppState, path: &str) -> AppResult<String> {
    let config = load_config(&state.db).await?;
    config.validate()?;
    if !config.write_enabled {
        return Err(AppError::Other(
            "Obsidian 写入已在设置里关闭，请先开启「允许助手修改笔记」".into(),
        ));
    }
    let path = format::validate_note_path(path)
        .map_err(|error| AppError::Other(format!("笔记路径不合法：{error}")))?;
    let prefix = crate::obsidian::normalize_path_prefix(&config.write_path_prefix)?;
    format::ensure_within_prefix(&path, prefix.as_deref()).map_err(AppError::Other)?;
    Ok(path)
}

/// 读取配置（含「是否已保存 API Key」）。移动端也返回默认值，界面自己隐藏入口。
#[tauri::command]
pub async fn cmd_get_obsidian_config(state: State<'_, AppState>) -> AppResult<ObsidianConfigView> {
    let config = load_config(&state.db).await?;
    let has_token = crate::llm::keychain::has_secret_or_legacy(&state.db, TOKEN_SECRET)
        .await
        .unwrap_or(false);
    Ok(ObsidianConfigView { config, has_token })
}

/// 保存配置。地址、写入范围等安全字段只允许走这个专用命令，不能走通用 settings 接口。
#[tauri::command]
pub async fn cmd_save_obsidian_config(
    state: State<'_, AppState>,
    mut config: ObsidianConfig,
) -> AppResult<()> {
    config.normalize();
    // 未启用时允许保存半成品配置；启用后结构必须合法。
    if config.enabled {
        config.validate()?;
    }
    save_config(&state.db, &config).await?;
    state.obsidian.invalidate().await;
    Ok(())
}

/// 现在连得上 Obsidian 吗：设置页顶上的状态行用。连不上时 20 秒内复用上次的结论，不反复等超时。
#[tauri::command]
pub async fn cmd_obsidian_status(
    state: State<'_, AppState>,
) -> AppResult<crate::obsidian::ObsidianStatus> {
    Ok(state.obsidian.status(&state.db).await)
}

/// 用已保存的配置连一次 Obsidian MCP，只做 initialize + tools/list，不写任何内容。
#[tauri::command]
pub async fn cmd_test_obsidian(state: State<'_, AppState>) -> AppResult<ObsidianTestResult> {
    ObsidianManager::test(&state.db)
        .await
        .map_err(AppError::from)
}

/// 笔记导出菜单「发送到 Obsidian」：不经过助手，把这一讲的笔记写进 vault。
/// 路径按设置里的模板拼（标题 = 这一讲的标题）；第一次新建，之后只替换 CoursePilot 那一节。
#[tauri::command]
pub async fn cmd_send_notes_to_obsidian(
    state: State<'_, AppState>,
    video_id: String,
    content_markdown: Option<String>,
) -> AppResult<crate::obsidian::export::SendResult> {
    let config = load_config(&state.db).await?;
    config.validate()?;
    if !config.write_enabled {
        return Err(AppError::Other(
            "Obsidian 写入已在设置里关闭，请先开启「允许助手修改笔记」".into(),
        ));
    }
    let (title, source, course): (String, Option<String>, String) = sqlx::query_as(
        "SELECT v.title, v.source_uri, c.name FROM videos v JOIN courses c ON c.id=v.course_id
         WHERE v.id=? AND v.deleted_at IS NULL",
    )
    .bind(&video_id)
    .fetch_optional(&state.db.pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))?;
    let lecture = crate::export::display_title(&title);

    let stored: Option<String> =
        sqlx::query_scalar("SELECT content_md FROM notes WHERE video_id=?")
            .bind(&video_id)
            .fetch_optional(&state.db.pool)
            .await?
            .flatten();
    let markdown = crate::commands::export::notes_markdown_for_export(content_markdown, stored)?;
    let local_hash = crate::obsidian::sync::content_hash(&markdown);
    let prefix = crate::obsidian::normalize_path_prefix(&config.write_path_prefix)?;
    // 填了 vault 文件夹：图片和课件页当附件写进去；没填就照旧内嵌（太大时省略）。
    let vault = config.vault_dir.trim().to_string();
    let mut attachments = 0;
    let mut slide_pages = 0;
    let mut needs_vault = false;
    let markdown = if vault.is_empty() {
        let has_slides: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM slides WHERE video_id=?)")
                .bind(&video_id)
                .fetch_one(&state.db.pool)
                .await?;
        needs_vault =
            has_slides || !crate::obsidian::attachments::note_image_ids(&markdown).is_empty();
        let markdown =
            crate::commands::note_images::inline_note_images(&state.db, &markdown).await?;
        crate::deep_link::linkify_timestamps(&markdown, &video_id)
    } else {
        let (markdown, images, pages) = write_lecture_attachments(
            &state.db,
            &vault,
            &config.attachment_dir,
            &video_id,
            &markdown,
        )
        .await?;
        attachments = images;
        slide_pages = pages;
        markdown
    };

    let date = chrono::Local::now().format("%Y-%m-%d").to_string();
    let path = format::render_note_path(
        &config.note_path_template,
        &[
            ("course", course.as_str()),
            ("lecture", lecture.as_str()),
            ("title", lecture.as_str()),
            ("date", date.as_str()),
        ],
    )
    .map_err(AppError::Other)?;
    format::ensure_within_prefix(&path, prefix.as_deref()).map_err(AppError::Other)?;

    let service = state.obsidian.service(&state.db).await?;
    let meta = crate::obsidian::export::LectureMeta {
        video_id: &video_id,
        course: &course,
        lecture: &lecture,
        source: source.as_deref(),
    };
    let mut result =
        crate::obsidian::export::send_notes(service.as_ref(), &path, &meta, &markdown).await?;
    result.attachments = attachments;
    result.slides = slide_pages;
    result.needs_vault = needs_vault;
    // 记下两边此刻的样子，之后打开笔记时据此判断 Obsidian 那边改没改。读不回来不算发送失败。
    if let Ok(doc) = service.read(&path).await {
        if let Ok((section, _)) =
            format::extract_section(&doc.content, crate::obsidian::export::NOTES_HEADING)
        {
            record_note_link(
                &state.db,
                &video_id,
                &path,
                &crate::obsidian::sync::content_hash(&section),
                &local_hash,
            )
            .await?;
        }
    }
    Ok(result)
}

async fn record_note_link(
    db: &crate::db::Db,
    video_id: &str,
    path: &str,
    sent_hash: &str,
    local_hash: &str,
) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO obsidian_note_links(video_id,path,sent_hash,local_hash,updated_at) VALUES (?,?,?,?,?)
         ON CONFLICT(video_id) DO UPDATE SET path=excluded.path, sent_hash=excluded.sent_hash,
           local_hash=excluded.local_hash, updated_at=excluded.updated_at",
    )
    .bind(video_id)
    .bind(path)
    .bind(sent_hash)
    .bind(local_hash)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(&db.pool)
    .await?;
    Ok(())
}

/// 这一讲的笔记和 Obsidian 那篇比一比。
#[derive(Debug, serde::Serialize, PartialEq, Eq)]
pub struct NoteSyncStatus {
    /// 发送过（有记录）。
    pub linked: bool,
    pub path: Option<String>,
    /// Obsidian 那一节和上次发送 / 拉回时不一样了。
    pub obsidian_changed: bool,
    /// 本机笔记和上次发送 / 拉回时不一样了。
    pub local_changed: bool,
    /// Obsidian 改过时：那一节还原成本机笔记写法的 Markdown。
    pub obsidian_markdown: Option<String>,
    /// Obsidian 里那篇或那一节不见了。
    pub missing: bool,
}

/// 打开笔记时调：没发送过、Obsidian 没开或连不上都安静地返回「没变」，不打扰。
#[tauri::command]
pub async fn cmd_obsidian_note_sync_status(
    state: State<'_, AppState>,
    video_id: String,
    content_markdown: String,
) -> AppResult<NoteSyncStatus> {
    let quiet = NoteSyncStatus {
        linked: false,
        path: None,
        obsidian_changed: false,
        local_changed: false,
        obsidian_markdown: None,
        missing: false,
    };
    let link: Option<(String, String, String)> = sqlx::query_as(
        "SELECT path, sent_hash, local_hash FROM obsidian_note_links WHERE video_id=?",
    )
    .bind(&video_id)
    .fetch_optional(&state.db.pool)
    .await?;
    let Some((path, sent_hash, local_hash)) = link else {
        return Ok(quiet);
    };
    let config = load_config(&state.db).await?;
    if !config.enabled {
        return Ok(quiet);
    }
    let local_changed = crate::obsidian::sync::content_hash(&content_markdown) != local_hash;
    let Ok(service) = state.obsidian.service(&state.db).await else {
        return Ok(quiet);
    };
    let section = match service.read(&path).await {
        Ok(doc) => {
            format::extract_section(&doc.content, crate::obsidian::export::NOTES_HEADING).ok()
        }
        Err(crate::obsidian::ObsidianError::NotFound(_)) => None,
        Err(_) => return Ok(quiet),
    };
    let Some((section, _)) = section else {
        return Ok(NoteSyncStatus {
            linked: true,
            path: Some(path),
            local_changed,
            missing: true,
            ..quiet
        });
    };
    let obsidian_changed = crate::obsidian::sync::content_hash(&section) != sent_hash;
    Ok(NoteSyncStatus {
        linked: true,
        path: Some(path),
        obsidian_changed,
        local_changed,
        obsidian_markdown: obsidian_changed.then(|| {
            crate::obsidian::sync::to_local_markdown(&section, &video_id, &config.attachment_dir)
        }),
        missing: false,
    })
}

#[derive(Debug, serde::Serialize, PartialEq, Eq)]
pub struct CanvasExportResult {
    pub path: String,
    /// true = 覆盖了之前导出的那张白板。
    pub replaced: bool,
    pub nodes: usize,
}

/// 脑图「导出到 Obsidian 白板」：和这一讲的笔记放在同一个目录，文件名「<讲名> 脑图.canvas」。
/// 填了 vault 文件夹就直接写文件（再导出会覆盖）；没填就通过 MCP 新建（已有同名白板时请用户先删掉或填文件夹）。
#[tauri::command]
pub async fn cmd_export_mindmap_canvas(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<CanvasExportResult> {
    let config = load_config(&state.db).await?;
    config.validate()?;
    if !config.write_enabled {
        return Err(AppError::Other(
            "Obsidian 写入已在设置里关闭，请先开启「允许助手修改笔记」".into(),
        ));
    }
    let (title, course): (String, String) = sqlx::query_as(
        "SELECT v.title, c.name FROM videos v JOIN courses c ON c.id=v.course_id
         WHERE v.id=? AND v.deleted_at IS NULL",
    )
    .bind(&video_id)
    .fetch_optional(&state.db.pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))?;
    let markmap: Option<String> =
        sqlx::query_scalar("SELECT markmap_md FROM mindmaps WHERE video_id=?")
            .bind(&video_id)
            .fetch_optional(&state.db.pool)
            .await?;
    let markmap = markmap
        .filter(|md| !md.trim().is_empty())
        .ok_or_else(|| AppError::NotFound("这一讲还没有脑图".into()))?;
    let lecture = crate::export::display_title(&title);

    let date = chrono::Local::now().format("%Y-%m-%d").to_string();
    let note_path = format::render_note_path(
        &config.note_path_template,
        &[
            ("course", course.as_str()),
            ("lecture", lecture.as_str()),
            ("title", lecture.as_str()),
            ("date", date.as_str()),
        ],
    )
    .map_err(AppError::Other)?;
    let dir = note_path.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("");
    let file = format!("{} 脑图.canvas", format::path_segment(&lecture));
    let path = if dir.is_empty() {
        file
    } else {
        format!("{dir}/{file}")
    };
    let prefix = crate::obsidian::normalize_path_prefix(&config.write_path_prefix)?;
    format::ensure_within_prefix(&path, prefix.as_deref()).map_err(AppError::Other)?;

    let root = crate::obsidian::canvas::parse_outline(&markmap, &lecture);
    let canvas = crate::obsidian::canvas::to_canvas(&root, |text| {
        crate::deep_link::linkify_timestamps(text, &video_id)
    });
    let nodes = canvas["nodes"].as_array().map(Vec::len).unwrap_or(0);
    let body = serde_json::to_string_pretty(&canvas).map_err(|e| AppError::Other(e.to_string()))?;

    let vault = config.vault_dir.trim();
    if !vault.is_empty() {
        let target =
            crate::obsidian::attachments::vault_file(vault, &path).map_err(AppError::Other)?;
        let replaced = target.is_file();
        crate::obsidian::attachments::write_attachment(vault, &path, body.as_bytes())
            .await
            .map_err(AppError::Other)?;
        return Ok(CanvasExportResult {
            path,
            replaced,
            nodes,
        });
    }
    let service = state.obsidian.service(&state.db).await?;
    service.create(&path, &body).await.map_err(|error| {
        let hint = match &error {
            crate::obsidian::ObsidianError::Forbidden(_)
            | crate::obsidian::ObsidianError::UnsupportedCapability(_) => {
                "白板是 .canvas 文件，当前 Obsidian 接口只能写 Markdown 笔记；请在设置里填上 vault 文件夹，之后再导出会直接写文件"
            }
            _ => "已经导出过的话，请先在 Obsidian 里删掉那张白板，或者在设置里填上 vault 文件夹（之后再导出会直接覆盖）",
        };
        AppError::Other(format!("{error}。{hint}"))
    })?;
    Ok(CanvasExportResult {
        path,
        replaced: false,
        nodes,
    })
}

/// 拉回来之后、或者选「不用」之后：以 Obsidian 那一节和本机笔记此刻的样子为新的起点，不再提示。
#[tauri::command]
pub async fn cmd_obsidian_note_mark_synced(
    state: State<'_, AppState>,
    video_id: String,
    content_markdown: String,
) -> AppResult<()> {
    let path: Option<String> =
        sqlx::query_scalar("SELECT path FROM obsidian_note_links WHERE video_id=?")
            .bind(&video_id)
            .fetch_optional(&state.db.pool)
            .await?;
    let Some(path) = path else { return Ok(()) };
    let service = state.obsidian.service(&state.db).await?;
    let doc = service.read(&path).await?;
    let (section, _) =
        format::extract_section(&doc.content, crate::obsidian::export::NOTES_HEADING)
            .map_err(AppError::Other)?;
    record_note_link(
        &state.db,
        &video_id,
        &path,
        &crate::obsidian::sync::content_hash(&section),
        &crate::obsidian::sync::content_hash(&content_markdown),
    )
    .await
}

/// 把这一讲笔记里的图片和课件页写进 vault 的附件目录，返回换成 `![[…]]` 的正文（时间戳已是跳回链接、
/// 课件页接在末尾一节）、写了几张图、几页课件。
/// 附件是直接往 vault 文件夹里写的，不经过 Obsidian 接口，所以不受「可写目录」限制（路径本身已经
/// 被 `vault_file` 限制在 vault 内，不许绝对路径和 `..`）。
async fn write_lecture_attachments(
    db: &crate::db::Db,
    vault: &str,
    attachment_dir: &str,
    video_id: &str,
    markdown: &str,
) -> AppResult<(String, usize, usize)> {
    use crate::obsidian::attachments as att;
    let dir = att::lecture_dir(attachment_dir, video_id);

    let mut images = std::collections::HashMap::new();
    for id in att::note_image_ids(markdown) {
        match crate::commands::note_images::read_note_image(db, &id).await {
            Ok((mime, bytes)) => {
                images.insert(id, (att::extension_for_mime(&mime), bytes));
            }
            Err(AppError::NotFound(_)) => {}
            Err(error) => return Err(error),
        }
    }
    let (body, files) =
        att::externalize_image_refs(markdown, &dir, |id| images.get(id).map(|(ext, _)| *ext));
    for (path, id) in &files {
        if let Some((_, bytes)) = images.get(id) {
            att::write_attachment(vault, path, bytes)
                .await
                .map_err(AppError::Other)?;
        }
    }
    let mut body = crate::deep_link::linkify_timestamps(&body, video_id);

    // page_no 在库里从 0 起；给用户看的页码和文件名都从 1 数（和课件面板一致）。
    let slides: Vec<(i64, i64, String, Option<String>)> = sqlx::query_as(
        "SELECT page_no + 1, start_ms, image_path, composed_path FROM slides WHERE video_id=? ORDER BY page_no",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?;
    let mut pages = Vec::new();
    for (page, start_ms, image_path, composed) in slides {
        let source = composed
            .filter(|p| std::path::Path::new(p).is_file())
            .unwrap_or(image_path);
        let Ok(bytes) = tokio::fs::read(&source).await else {
            continue;
        };
        let ext = std::path::Path::new(&source)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .filter(|e| ["png", "jpg", "jpeg", "webp"].contains(&e.as_str()))
            .unwrap_or_else(|| "png".into());
        let path = format!("{dir}/slide-{page:03}.{ext}");
        att::write_attachment(vault, &path, &bytes)
            .await
            .map_err(AppError::Other)?;
        pages.push((page, start_ms, path));
    }
    if !pages.is_empty() {
        body = format!(
            "{}\n\n{}",
            body.trim_end(),
            att::slides_section(&pages, video_id)
        );
    }
    Ok((body, files.len(), pages.len()))
}

/// 课程知识页「导出到 Obsidian」：每个知识点一篇（互相双链、链回各讲和视频那一秒）+ 一篇知识地图。
/// 放在这门课笔记目录下的「知识点」子目录（目录按设置里的路径模板算）。
#[tauri::command]
pub async fn cmd_export_knowledge_to_obsidian(
    state: State<'_, AppState>,
    course_id: String,
) -> AppResult<crate::obsidian::knowledge::KnowledgeExportResult> {
    let config = load_config(&state.db).await?;
    config.validate()?;
    if !config.write_enabled {
        return Err(AppError::Other(
            "Obsidian 写入已在设置里关闭，请先开启「允许助手修改笔记」".into(),
        ));
    }
    let course: String =
        sqlx::query_scalar("SELECT name FROM courses WHERE id=? AND deleted_at IS NULL")
            .bind(&course_id)
            .fetch_optional(&state.db.pool)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("course {course_id}")))?;
    let knowledge = crate::pipeline::concepts::get_course_knowledge(&state.db, &course_id).await?;

    let template = config.note_path_template.clone();
    let course_for_paths = course.clone();
    let lecture_path = move |lecture: &str| {
        format::render_note_path(
            &template,
            &[
                ("course", course_for_paths.as_str()),
                ("lecture", lecture),
                ("title", lecture),
                ("date", ""),
            ],
        )
        .unwrap_or_else(|_| format!("{lecture}.md"))
    };
    // 知识点目录：这门课笔记所在目录下的「知识点」。
    let sample = lecture_path("知识点");
    let dir = match sample.rsplit_once('/') {
        Some((parent, _)) => format!("{parent}/知识点"),
        None => "知识点".to_string(),
    };
    let prefix = crate::obsidian::normalize_path_prefix(&config.write_path_prefix)?;
    format::ensure_within_prefix(&format!("{dir}/x.md"), prefix.as_deref())
        .map_err(AppError::Other)?;

    let service = state.obsidian.service(&state.db).await?;
    Ok(crate::obsidian::knowledge::export_knowledge(
        service.as_ref(),
        &course,
        &knowledge,
        &dir,
        &lecture_path,
    )
    .await?)
}

/// 这一讲在 Obsidian 里的笔记路径（按设置里的模板，标题 = 这一讲的标题）。发送笔记、导入复习卡共用。
async fn lecture_note_path(
    state: &AppState,
    config: &ObsidianConfig,
    video_id: &str,
) -> AppResult<String> {
    let (title, course): (String, String) = sqlx::query_as(
        "SELECT v.title, c.name FROM videos v JOIN courses c ON c.id=v.course_id
         WHERE v.id=? AND v.deleted_at IS NULL",
    )
    .bind(video_id)
    .fetch_optional(&state.db.pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))?;
    let lecture = crate::export::display_title(&title);
    format::render_note_path(
        &config.note_path_template,
        &[
            ("course", course.as_str()),
            ("lecture", lecture.as_str()),
            ("title", lecture.as_str()),
            ("date", ""),
        ],
    )
    .map_err(AppError::Other)
}

#[derive(Debug, Serialize)]
pub struct CardImportResult {
    pub path: String,
    pub added: usize,
    /// 已经导入过的（同一题面）。
    pub skipped: usize,
}

/// 从这一讲的 Obsidian 笔记里导入复习卡（`问题::答案` 等 Spaced Repetition 写法）。
/// 卡的 id 按「这一讲 + 题面」算：同一篇反复导入不会多出重复卡，改了答案也不会覆盖已有进度。
#[tauri::command]
pub async fn cmd_import_obsidian_cards(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<CardImportResult> {
    let config = load_config(&state.db).await?;
    config.validate()?;
    let path = lecture_note_path(&state, &config, &video_id).await?;
    let service = state.obsidian.service(&state.db).await?;
    let doc = match service.read(&path).await {
        Ok(doc) => doc,
        Err(crate::obsidian::ObsidianError::NotFound(_)) => {
            return Err(AppError::Other(format!(
                "Obsidian 里还没有《{path}》。先「发送到 Obsidian」，或者在那篇里写上 问题::答案"
            )))
        }
        Err(error) => return Err(error.into()),
    };
    let cards = crate::obsidian::cards::parse_flashcards(&doc.content);
    if cards.is_empty() {
        return Err(AppError::Other(format!(
            "《{path}》里没有找到复习卡。写成「问题::答案」一行一张，或者问题、单独一行「?」、答案"
        )));
    }
    let mut result = CardImportResult {
        path,
        added: 0,
        skipped: 0,
    };
    for card in cards {
        let id = format!(
            "o:{}",
            &format::sha256_hex(&format!("{video_id}\n{}", card.front))[..24]
        );
        if crate::commands::srs::add_card_once(
            &state.db,
            &id,
            &video_id,
            "obsidian",
            &card.front,
            &card.back,
        )
        .await?
        {
            result.added += 1;
        } else {
            result.skipped += 1;
        }
    }
    Ok(result)
}

/// 错题本导出到 Obsidian：所有课程的错题按课程分组写成一篇（路径按模板，标题「错题本」）。
#[tauri::command]
pub async fn cmd_export_mistakes_to_obsidian(
    state: State<'_, AppState>,
) -> AppResult<crate::obsidian::export::SendResult> {
    let config = load_config(&state.db).await?;
    config.validate()?;
    if !config.write_enabled {
        return Err(AppError::Other(
            "Obsidian 写入已在设置里关闭，请先开启「允许助手修改笔记」".into(),
        ));
    }
    let cards = crate::commands::study_marks::mistake_cards(&state.db, None).await?;
    if cards.is_empty() {
        return Err(AppError::Other("错题本是空的，没有要导出的".into()));
    }
    let courses: Vec<(String, String)> = sqlx::query_as("SELECT id, name FROM courses")
        .fetch_all(&state.db.pool)
        .await?;
    let body = crate::obsidian::cards::mistakes_body(&cards, &|id| {
        id.and_then(|id| courses.iter().find(|(known, _)| known == id))
            .map(|(_, name)| name.clone())
            .unwrap_or_else(|| "其他".into())
    });
    let path = format::render_note_path(
        &config.note_path_template,
        &[
            ("course", ""),
            ("lecture", ""),
            ("title", "错题本"),
            ("date", ""),
        ],
    )
    .map_err(AppError::Other)?;
    let prefix = crate::obsidian::normalize_path_prefix(&config.write_path_prefix)?;
    format::ensure_within_prefix(&path, prefix.as_deref()).map_err(AppError::Other)?;
    let service = state.obsidian.service(&state.db).await?;
    let created = crate::obsidian::export::upsert_managed(
        service.as_ref(),
        &path,
        "---\ntags: [coursepilot, 错题本]\n---",
        "错题本（CoursePilot）",
        &body,
    )
    .await?;
    Ok(crate::obsidian::export::SendResult {
        path,
        created,
        images_dropped: false,
        ..Default::default()
    })
}

/// 今天（本地日期）的学习记录写进 Obsidian 日记。`auto` = 后台定时调用：没开「每天写进日记」就什么都不做。
/// 这天什么都没学（不到一分钟、没复习）也不写。
#[tauri::command]
pub async fn cmd_write_daily_log(
    state: State<'_, AppState>,
    auto: bool,
) -> AppResult<crate::obsidian::daily::DailyWriteResult> {
    let config = load_config(&state.db).await?;
    if auto && !(config.enabled && config.daily_log_enabled) {
        return Ok(crate::obsidian::daily::DailyWriteResult {
            path: String::new(),
            written: false,
        });
    }
    config.validate()?;
    if !config.write_enabled {
        return Err(AppError::Other(
            "Obsidian 写入已在设置里关闭，请先开启「允许助手修改笔记」".into(),
        ));
    }
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    let path = format::render_note_path(
        &config.daily_note_template.replace("{date}", "{title}"),
        &[("title", today.as_str())],
    )
    .map_err(AppError::Other)?;
    let prefix = crate::obsidian::normalize_path_prefix(&config.write_path_prefix)?;
    format::ensure_within_prefix(&path, prefix.as_deref()).map_err(AppError::Other)?;

    let lectures: Vec<(String, String, String, i64)> = sqlx::query_as(
        "SELECT e.video_id, v.title, c.name, CAST(SUM(e.duration_ms) AS INTEGER)
         FROM study_events e JOIN videos v ON v.id=e.video_id JOIN courses c ON c.id=v.course_id
         WHERE e.kind='watch' AND date(e.ts/1000,'unixepoch','localtime')=?
         GROUP BY e.video_id ORDER BY MIN(e.ts)",
    )
    .bind(&today)
    .fetch_all(&state.db.pool)
    .await?;
    let now = chrono::Utc::now().timestamp_millis();
    let totals = crate::commands::stats::daily_totals(&state.db, now - 2 * 86_400_000, now).await?;
    let total = totals.into_iter().find(|day| day.day == today);
    let log = crate::obsidian::daily::DayLog {
        watched_ms: total.as_ref().map(|t| t.watched_ms).unwrap_or(0),
        lectures: lectures
            .into_iter()
            .map(
                |(video_id, title, course, watched_ms)| crate::obsidian::daily::LectureWatched {
                    video_id,
                    title: crate::export::display_title(&title),
                    course,
                    watched_ms,
                },
            )
            .collect(),
        reviews: total.as_ref().map(|t| t.reviews).unwrap_or(0),
        good_reviews: total.as_ref().map(|t| t.good_reviews).unwrap_or(0),
    };
    let Some(body) = crate::obsidian::daily::day_body(&log) else {
        return Ok(crate::obsidian::daily::DailyWriteResult {
            path,
            written: false,
        });
    };
    let service = state.obsidian.service(&state.db).await?;
    crate::obsidian::daily::write_day(service.as_ref(), &path, &body).await?;
    Ok(crate::obsidian::daily::DailyWriteResult {
        path,
        written: true,
    })
}

/// 文稿划选「存到 Obsidian」：这一句（带回到视频那一秒的链接）追加到这一讲那篇的「# 摘录」一节。
#[tauri::command]
pub async fn cmd_save_clip_to_obsidian(
    state: State<'_, AppState>,
    video_id: String,
    text: String,
    start_ms: Option<i64>,
) -> AppResult<crate::obsidian::export::SendResult> {
    let text = text.trim();
    if text.is_empty() {
        return Err(AppError::Other("没有选中文字".into()));
    }
    if text.len() > 8 * 1024 {
        return Err(AppError::Other("选的太长了，摘一段短一点的".into()));
    }
    let config = load_config(&state.db).await?;
    config.validate()?;
    if !config.write_enabled {
        return Err(AppError::Other(
            "Obsidian 写入已在设置里关闭，请先开启「允许助手修改笔记」".into(),
        ));
    }
    let path = lecture_note_path(&state, &config, &video_id).await?;
    let prefix = crate::obsidian::normalize_path_prefix(&config.write_path_prefix)?;
    format::ensure_within_prefix(&path, prefix.as_deref()).map_err(AppError::Other)?;
    let (title, source, course): (String, Option<String>, String) = sqlx::query_as(
        "SELECT v.title, v.source_uri, c.name FROM videos v JOIN courses c ON c.id=v.course_id WHERE v.id=?",
    )
    .bind(&video_id)
    .fetch_one(&state.db.pool)
    .await?;
    let lecture = crate::export::display_title(&title);
    let meta = crate::obsidian::export::LectureMeta {
        video_id: &video_id,
        course: &course,
        lecture: &lecture,
        source: source.as_deref(),
    };
    let line = crate::obsidian::export::clip_line(text, &video_id, start_ms);
    let service = state.obsidian.service(&state.db).await?;
    let created =
        crate::obsidian::export::append_clip(service.as_ref(), &path, &meta, &line).await?;
    Ok(crate::obsidian::export::SendResult {
        path,
        created,
        images_dropped: false,
        ..Default::default()
    })
}

/// 确认卡点击后的唯一写入入口。重复校验配置、路径、写入开关和文件版本。
#[tauri::command]
pub async fn cmd_obsidian_apply_edit(
    state: State<'_, AppState>,
    path: String,
    operation: String,
    heading: Option<String>,
    content: String,
    base_hash: Option<String>,
) -> AppResult<ObsidianApplyResult> {
    let path = checked_write_target(&state, &path).await?;

    if content.len() > WRITE_MAX_BYTES {
        return Err(AppError::Other(format!(
            "这次写入有 {} KB，超过单次 {} KB 上限；请拆成更小的修改",
            content.len() / 1024,
            WRITE_MAX_BYTES / 1024
        )));
    }

    let service = state.obsidian.service(&state.db).await?;
    apply_edit_with(
        service.as_ref(),
        path,
        &operation,
        heading,
        &content,
        base_hash,
    )
    .await
}

/// 写入的核心（配置、路径已校验过）：新建前确认不存在；改小节前核对版本，写完留撤销信息。
pub(crate) async fn apply_edit_with(
    service: &dyn ObsidianService,
    path: String,
    operation: &str,
    heading: Option<String>,
    content: &str,
    base_hash: Option<String>,
) -> AppResult<ObsidianApplyResult> {
    let heading = heading
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    if operation == "create" {
        if base_hash.is_some() {
            return Err(AppError::Other("新建笔记不应该带版本校验".into()));
        }
        // 提案后到点击之间文件可能已经被新建；服务端不一定支持 create-only 写入，
        // 这里再读一次，避免把已有笔记覆盖掉。
        match service.read(&path).await {
            Ok(_) => {
                return Err(AppError::Other(format!(
                    "《{path}》已经存在，未执行新建；请让助手改用按标题修改"
                )))
            }
            Err(crate::obsidian::ObsidianError::NotFound(_)) => {}
            Err(error) => return Err(error.into()),
        }
        service.create(&path, content).await?;
        return Ok(ObsidianApplyResult {
            path,
            operation: "create".into(),
            heading: None,
            message: "已在 Obsidian 新建笔记".into(),
            undo: None,
        });
    }

    let op = PatchOp::parse(operation)?;
    let Some(heading) = heading else {
        return Err(AppError::Other("按标题修改必须指定 heading".into()));
    };
    let Some(base_hash) = base_hash.filter(|value| !value.trim().is_empty()) else {
        return Err(AppError::Other(
            "缺少文件版本信息，请让助手重新读取后再生成确认卡".into(),
        ));
    };

    // 先读一遍，确认文件没被外部改动，同时确认标题仍然存在且唯一。
    let current = service.read(&path).await?;
    if format::sha256_hex(&current.content) != base_hash {
        return Err(crate::obsidian::ObsidianError::Stale.into());
    }
    let (previous, _) = format::extract_section(&current.content, &heading)
        .map_err(|error| AppError::Other(error.to_string()))?;

    service.update_section(&path, &heading, op, content).await?;
    // 写完再读一次记下指纹：撤销时据此判断期间有没有别人改过。读不到就不给撤销，写入照样算成功。
    let undo = match service.read(&path).await {
        Ok(after) => Some(ObsidianUndo {
            path: path.clone(),
            heading: heading.clone(),
            previous,
            after_hash: format::sha256_hex(&after.content),
        }),
        Err(_) => None,
    };
    Ok(ObsidianApplyResult {
        path,
        operation: op.as_mcp_operation().into(),
        heading: Some(heading.clone()),
        message: format!("已{}：{}", op.label_zh(), heading),
        undo,
    })
}

/// 撤销一次小节修改：把这一节换回改前的全文。写完之后笔记又被改过（指纹对不上）就拒绝。
#[tauri::command]
pub async fn cmd_obsidian_undo_edit(
    state: State<'_, AppState>,
    path: String,
    heading: String,
    previous: String,
    after_hash: String,
) -> AppResult<()> {
    let path = checked_write_target(&state, &path).await?;
    if previous.len() > WRITE_MAX_BYTES {
        return Err(AppError::Other(
            "要恢复的内容太长，请在 Obsidian 里手动改回".into(),
        ));
    }
    let service = state.obsidian.service(&state.db).await?;
    undo_edit_with(service.as_ref(), &path, &heading, &previous, &after_hash).await
}

/// 撤销的核心：指纹对得上才把这一节换回原文。
pub(crate) async fn undo_edit_with(
    service: &dyn ObsidianService,
    path: &str,
    heading: &str,
    previous: &str,
    after_hash: &str,
) -> AppResult<()> {
    let current = service.read(path).await?;
    if format::sha256_hex(&current.content) != after_hash {
        return Err(AppError::Permanent(
            "这篇笔记在写入之后又被改过，为了不抹掉那些改动没有撤销；请在 Obsidian 里手动改回"
                .into(),
        ));
    }
    format::extract_section(&current.content, heading)
        .map_err(|error| AppError::Other(error.to_string()))?;
    service
        .update_section(path, heading, PatchOp::Replace, previous)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::obsidian::memory::MemoryVault;

    const NOTE: &str = "# 线代\n\n## 特征值\n旧的定义\n\n## 对角化\n别的";

    #[tokio::test]
    async fn a_section_edit_can_be_undone() {
        let vault = MemoryVault::with(&[("数学/线代.md", NOTE)]);
        let result = apply_edit_with(
            &vault,
            "数学/线代.md".into(),
            "replace",
            Some("特征值".into()),
            "新的定义",
            Some(format::sha256_hex(NOTE)),
        )
        .await
        .unwrap();
        assert!(vault.get("数学/线代.md").unwrap().contains("新的定义"));
        let undo = result.undo.expect("改小节应该能撤销");
        assert_eq!(undo.previous, "旧的定义");

        undo_edit_with(
            &vault,
            &undo.path,
            &undo.heading,
            &undo.previous,
            &undo.after_hash,
        )
        .await
        .unwrap();
        let restored = vault.get("数学/线代.md").unwrap();
        assert!(restored.contains("旧的定义"));
        assert!(!restored.contains("新的定义"));
        assert!(restored.contains("## 对角化\n别的"));
    }

    #[tokio::test]
    async fn undo_refuses_when_the_note_changed_after_the_write() {
        let vault = MemoryVault::with(&[("数学/线代.md", NOTE)]);
        let result = apply_edit_with(
            &vault,
            "数学/线代.md".into(),
            "append",
            Some("特征值".into()),
            "补充",
            Some(format::sha256_hex(NOTE)),
        )
        .await
        .unwrap();
        let undo = result.undo.unwrap();
        // 写入之后用户又在 Obsidian 里改了别处。
        let edited = vault
            .get("数学/线代.md")
            .unwrap()
            .replace("别的", "用户后来写的");
        vault.set("数学/线代.md", &edited);
        let error = undo_edit_with(
            &vault,
            &undo.path,
            &undo.heading,
            &undo.previous,
            &undo.after_hash,
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("又被改过"), "{error}");
        assert!(vault.get("数学/线代.md").unwrap().contains("用户后来写的"));
    }

    #[tokio::test]
    async fn creating_a_note_has_no_undo_and_never_overwrites() {
        let vault = MemoryVault::with(&[("a.md", "已有")]);
        let created = apply_edit_with(&vault, "b.md".into(), "create", None, "新笔记", None)
            .await
            .unwrap();
        assert!(created.undo.is_none());
        assert_eq!(vault.get("b.md").as_deref(), Some("新笔记"));
        assert!(
            apply_edit_with(&vault, "a.md".into(), "create", None, "覆盖", None)
                .await
                .is_err()
        );
        assert_eq!(vault.get("a.md").as_deref(), Some("已有"));
    }
}
