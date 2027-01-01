//! 导入文字教材（PDF / Word / EPUB）：一本书按章拆成几讲，文字写进文稿，接着走 AI 那几步。
//!
//! 页码怎么变成时间、讲次怎么标记，见 [`crate::pipeline::document`]。

use crate::commands::courses::AppState;
use crate::commands::videos::Video;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::jobs;
use crate::pipeline::document::{self, DocumentDraft, DocumentKind, DocumentRef, SectionPlan};
use crate::pipeline::document_images;
use crate::pipeline::epub::parse_epub;
use base64::Engine as _;
use chrono::Utc;
use std::path::{Path, PathBuf};
use tauri::State;
use uuid::Uuid;

/// 交给 pdf.js 的原文件上限：再大的 PDF 多半是高清扫描件，文字层也读不出什么。
const MAX_DOCUMENT_BYTES: u64 = 512 * 1024 * 1024;
/// 封面图上限（前端把首页画成一张 JPEG）。
const MAX_COVER_BYTES: usize = 4 * 1024 * 1024;

/// 教材讲次里用不着的几步：没有画面、没有声音。
const SKIPPED_STAGES: &[&str] = &["crop", "audio", "slides", "slides_ocr"];
const SKIPPED_MESSAGE: &str = "教材不需要这一步";
/// 教材讲次的「看图」（公式、插图）借用课件文字识别这一步的位置。
pub const IMAGE_STAGE: &str = "slides_ocr";
const UNSUPPORTED_MESSAGE: &str =
    "只能导入 PDF、.docx 和 .epub（老版 .doc 请先另存为 .docx，mobi / azw3 请先转成 .epub）";
const MISSING_TEXT_MESSAGE: &str = "这一讲教材的文字不见了，请重新导入";

fn file_name_of(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default()
}

fn file_stem_of(path: &Path) -> String {
    path.file_stem()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default()
}

async fn read_limited(path: &Path) -> AppResult<Vec<u8>> {
    let meta = tokio::fs::metadata(path)
        .await
        .map_err(|_| AppError::NotFound(format!("找不到文件：{}", path.display())))?;
    if !meta.is_file() {
        return Err(AppError::NotFound(format!(
            "找不到文件：{}",
            path.display()
        )));
    }
    if meta.len() > MAX_DOCUMENT_BYTES {
        return Err(AppError::Other(format!(
            "文件有 {} MB，超过教材导入的上限（{} MB）",
            meta.len() / 1024 / 1024,
            MAX_DOCUMENT_BYTES / 1024 / 1024
        )));
    }
    Ok(tokio::fs::read(path).await?)
}

/// 解析一份 .docx 或 .epub（导入对话框预览用；PDF 在前端用 pdf.js 解析）。
#[tauri::command]
pub async fn cmd_parse_document(path: String) -> AppResult<DocumentDraft> {
    let path = PathBuf::from(path);
    let parse = match DocumentKind::from_path(&path) {
        Some(DocumentKind::Docx) => document::parse_docx,
        Some(DocumentKind::Epub) => parse_epub,
        _ => return Err(AppError::Other(UNSUPPORTED_MESSAGE.into())),
    };
    let bytes = read_limited(&path).await?;
    let title = file_stem_of(&path);
    tauri::async_runtime::spawn_blocking(move || parse(&bytes, &title))
        .await
        .map_err(|error| AppError::Other(format!("解析文档时出错：{error}")))?
}

/// 读导入对话框里选中的 PDF，原样交给 pdf.js。只认 .pdf：这条命令不是通用的读文件口子。
#[tauri::command]
pub async fn cmd_read_document_file(path: String) -> AppResult<tauri::ipc::Response> {
    let path = PathBuf::from(path);
    if DocumentKind::from_path(&path) != Some(DocumentKind::Pdf) {
        return Err(AppError::Other("只能读 PDF 文件".into()));
    }
    Ok(tauri::ipc::Response::new(read_limited(&path).await?))
}

/// 这一讲教材的原文件（阅读器用 pdf.js 画原书页）。
#[tauri::command]
pub async fn cmd_document_file(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<tauri::ipc::Response> {
    let (file_path, source_uri): (String, Option<String>) =
        sqlx::query_as("SELECT file_path, source_uri FROM videos WHERE id=?")
            .bind(&video_id)
            .fetch_optional(&state.db.pool)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))?;
    if DocumentRef::parse(source_uri.as_deref()).is_none() {
        return Err(AppError::Other("这一讲不是教材".into()));
    }
    if file_path.is_empty() {
        return Err(AppError::NotFound("这台设备上没有这份教材的原文件".into()));
    }
    Ok(tauri::ipc::Response::new(
        read_limited(Path::new(&file_path)).await?,
    ))
}

/// 存一讲教材的封面（前端把这一讲第一页画成 JPEG，base64 传过来），并排进同步。
#[tauri::command]
pub async fn cmd_save_document_cover(
    state: State<'_, AppState>,
    video_id: String,
    jpeg_base64: String,
) -> AppResult<()> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(jpeg_base64.trim())
        .map_err(|_| AppError::Other("封面图数据损坏".into()))?;
    if bytes.len() > MAX_COVER_BYTES || !bytes.starts_with(&[0xFF, 0xD8]) {
        return Err(AppError::Other("封面图不是 JPEG，或者太大".into()));
    }
    let data_dir: String =
        sqlx::query_scalar("SELECT data_dir FROM videos WHERE id=? AND deleted_at IS NULL")
            .bind(&video_id)
            .fetch_optional(&state.db.pool)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))?;
    let dir = PathBuf::from(&data_dir);
    tokio::fs::create_dir_all(&dir).await?;
    tokio::fs::write(dir.join("cover.jpg"), &bytes).await?;
    if let Err(error) = crate::sync::content::enqueue_cover(&state.db, &video_id).await {
        tracing::warn!(%error, "教材封面没能排进同步");
    }
    Ok(())
}

/// 把整理好的教材按选好的几段导进课程，每段一讲。返回这几讲（重复导入的同一段返回已有那讲）。
#[tauri::command]
pub async fn cmd_import_document(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    course_id: String,
    folder_id: Option<String>,
    path: String,
    draft: DocumentDraft,
    sections: Vec<SectionPlan>,
    defer_processing: Option<bool>,
) -> AppResult<Vec<Video>> {
    let path = PathBuf::from(path);
    let data_root = crate::commands::videos::DataRoots::load(&app, &state.db)
        .await?
        .for_video(&path);
    let imported = import_document(
        &state.db,
        &course_id,
        folder_id.as_deref(),
        &path,
        draft,
        &sections,
        data_root,
    )
    .await?;
    let fresh: Vec<String> = imported
        .iter()
        .filter(|item| item.created)
        .map(|item| item.video.id.clone())
        .collect();
    for id in &fresh {
        if let Err(error) = mark_document_stages(&state.db, id).await {
            tracing::warn!(%error, video_id = %id, "教材讲次的处理步骤没能标好");
        }
    }
    // 和导入视频同一个开关：「导入后立刻处理」开着就马上排进流水线（受同时处理数限制）。
    // 前端还要先存公式、插图页的图时（defer_processing）由它存完再调 cmd_process_document_imports。
    if !defer_processing.unwrap_or(false) && crate::downloads::auto_process_imports(&state.db).await
    {
        crate::downloads::spawn_batch_processing(app.clone(), fresh);
    }
    Ok(imported.into_iter().map(|item| item.video).collect())
}

/// 导入时先存好图、再开始处理的那几讲：「导入后立刻处理」开着就排进流水线。
#[tauri::command]
pub async fn cmd_process_document_imports(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    video_ids: Vec<String>,
) -> AppResult<()> {
    let mut ids = Vec::with_capacity(video_ids.len());
    for id in video_ids {
        if document::document_of(&state.db, &id).await?.is_some() {
            ids.push(id);
        }
    }
    if !ids.is_empty() && crate::downloads::auto_process_imports(&state.db).await {
        crate::downloads::spawn_batch_processing(app, ids);
    }
    Ok(())
}

/// 存教材里一页的整页图（前端把排了公式、插图的页画成 JPEG，base64 传过来），处理时让模型看图重写这一页。
#[tauri::command]
pub async fn cmd_save_document_page_image(
    state: State<'_, AppState>,
    video_id: String,
    page: u32,
    jpeg_base64: String,
) -> AppResult<()> {
    let reference = document::document_of(&state.db, &video_id)
        .await?
        .ok_or_else(|| AppError::Other("这一讲不是教材".into()))?;
    if page < reference.first_page || page > reference.last_page {
        return Err(AppError::Other(format!("第 {page} 页不在这一讲里")));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(jpeg_base64.trim())
        .map_err(|_| AppError::Other("页面图数据损坏".into()))?;
    let data_dir = lecture_data_dir(&state.db, &video_id).await?;
    tauri::async_runtime::spawn_blocking(move || {
        document_images::write_page_image(&data_dir, page, &bytes)
    })
    .await
    .map_err(|error| AppError::Other(format!("存页面图时出错：{error}")))?
}

async fn lecture_data_dir(db: &Db, video_id: &str) -> AppResult<PathBuf> {
    let data_dir: String =
        sqlx::query_scalar("SELECT data_dir FROM videos WHERE id=? AND deleted_at IS NULL")
            .bind(video_id)
            .fetch_optional(&db.pool)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))?;
    Ok(PathBuf::from(data_dir))
}

pub struct ImportedLecture {
    pub video: Video,
    /// 这次新建的（不是重复导入时找回来的已有讲次）。
    pub created: bool,
}

/// 导入的主体（不碰 AppHandle，方便测试）。所有讲次和文稿在一个事务里写完：
/// 要么整本书都进来，要么一讲也不进。新的几讲放进 `folder_id` 那个文件夹（None = 课程根目录）。
pub async fn import_document(
    db: &Db,
    course_id: &str,
    folder_id: Option<&str>,
    path: &Path,
    draft: DocumentDraft,
    sections: &[SectionPlan],
    data_root: Option<PathBuf>,
) -> AppResult<Vec<ImportedLecture>> {
    if !path.is_file() {
        return Err(AppError::NotFound(format!(
            "找不到文件：{}",
            path.display()
        )));
    }
    let kind =
        DocumentKind::from_path(path).ok_or_else(|| AppError::Other(UNSUPPORTED_MESSAGE.into()))?;
    if kind != draft.kind {
        return Err(AppError::Other(
            "文件类型和解析结果对不上，请重新选择文件".into(),
        ));
    }
    let draft = draft.sanitized()?;
    let plans = document::validate_sections(&draft, sections)?;
    let file_path = path.to_string_lossy().to_string();
    let file_name = file_name_of(path);

    let mut tx = db.begin_write().await?;
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM courses WHERE id=? AND deleted_at IS NULL)",
    )
    .bind(course_id)
    .fetch_one(&mut *tx)
    .await?;
    if !active {
        return Err(AppError::NotFound(format!("course {course_id}")));
    }
    let folder = crate::commands::folders::import_folder(&mut tx, course_id, folder_id).await?;
    let mut order_index = crate::commands::folders::next_order(&mut tx, course_id).await?;
    let now = Utc::now().timestamp_millis();
    let mut out = Vec::with_capacity(plans.len());
    // Word、电子书里的图：每讲取哪几张、存到哪儿。事务提交后再取（解图慢，别占着写锁）。
    let mut figure_jobs: Vec<(PathBuf, Vec<document_images::FigureSource>)> = Vec::new();
    for plan in &plans {
        let reference = DocumentRef {
            kind,
            first_page: plan.first_page,
            last_page: plan.last_page,
            file_name: file_name.clone(),
        };
        let uri = reference.uri();
        // 同一本书的同一段再导一次：直接给回已有那讲，不新建重复行（和导入视频一个规矩）。
        if let Some(existing) = sqlx::query_as::<_, Video>(
            "SELECT * FROM videos
             WHERE course_id=? AND file_path=? AND source_uri=? AND deleted_at IS NULL LIMIT 1",
        )
        .bind(course_id)
        .bind(&file_path)
        .bind(&uri)
        .fetch_optional(&mut *tx)
        .await?
        {
            out.push(ImportedLecture {
                video: existing,
                created: false,
            });
            continue;
        }
        let id = Uuid::new_v4().to_string();
        let data_dir = crate::storage::video_data_dir(path, &id, data_root.as_deref());
        std::fs::create_dir_all(&data_dir)?;
        let video = Video {
            id: id.clone(),
            course_id: course_id.to_string(),
            title: plan.title.clone(),
            source_type: "local".into(),
            source_uri: Some(uri),
            file_path: file_path.clone(),
            duration_ms: None,
            width: None,
            height: None,
            order_index,
            data_dir: data_dir.to_string_lossy().to_string(),
            processed_status: "pending".into(),
            subtitle_path: None,
            subtitle_lang: None,
            subtitle_autocorrect: None,
            subtitle_missing: None,
            bilibili_cid: None,
            crop_top: None,
            crop_right: None,
            crop_bottom: None,
            crop_left: None,
            created_at: now,
            folder_id: folder.clone(),
        };
        sqlx::query(
            "INSERT INTO videos (id,course_id,title,source_type,source_uri,file_path,
             duration_ms,order_index,data_dir,processed_status,created_at,folder_id)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(&video.id)
        .bind(&video.course_id)
        .bind(&video.title)
        .bind(&video.source_type)
        .bind(&video.source_uri)
        .bind(&video.file_path)
        .bind(video.duration_ms)
        .bind(video.order_index)
        .bind(&video.data_dir)
        .bind(&video.processed_status)
        .bind(video.created_at)
        .bind(&video.folder_id)
        .execute(&mut *tx)
        .await?;
        for (index, row) in document::section_segments(&draft, plan.first_page, plan.last_page)
            .iter()
            .enumerate()
        {
            sqlx::query(
                "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES (?,?,?,?,?)",
            )
            .bind(&id)
            .bind(index as i64)
            .bind(row.start_ms)
            .bind(row.end_ms)
            .bind(&row.text)
            .execute(&mut *tx)
            .await?;
        }
        if kind != DocumentKind::Pdf {
            let pages: Vec<(u32, &[document::DraftBlock])> = draft
                .pages
                .iter()
                .filter(|page| page.number >= plan.first_page && page.number <= plan.last_page)
                .map(|page| (page.number, page.blocks.as_slice()))
                .collect();
            let sources = document_images::figure_sources(&pages);
            if !sources.is_empty() {
                figure_jobs.push((data_dir.clone(), sources));
            }
        }
        order_index += 1;
        out.push(ImportedLecture {
            video,
            created: true,
        });
    }
    crate::commands::folders::settle_imports(&mut tx, course_id, folder.as_deref()).await?;
    tx.commit().await?;
    if !figure_jobs.is_empty() {
        let archive = path.to_path_buf();
        let extracted = tokio::task::spawn_blocking(move || {
            let Ok(bytes) = std::fs::read(&archive) else {
                return 0;
            };
            figure_jobs
                .iter()
                .map(|(dir, sources)| document_images::extract_figures(&bytes, dir, sources))
                .sum::<usize>()
        })
        .await
        .unwrap_or(0);
        tracing::info!(extracted, "教材里的插图已取出");
    }
    Ok(out)
}

/// 教材讲次的几步处理：抽音轨、课件这些「不需要」，识别直接算完成（文字是导入时写好的）。
/// 返回标好之后的全部步骤；文稿是空的（同步还没到、或被删了）就把识别标成失败并报错。
pub async fn mark_document_stages(db: &Db, video_id: &str) -> AppResult<Vec<jobs::Job>> {
    let reference = document::document_of(db, video_id)
        .await?
        .ok_or_else(|| AppError::Other("这一讲不是教材".into()))?;
    let jobs_list = jobs::ensure_jobs(db, video_id).await?;
    // 存了公式、插图的图：「看图」占 slides_ocr 那一步，没做完的重新排上；没有图就不需要。
    let has_images =
        !document_images::list_images(&lecture_data_dir(db, video_id).await?).is_empty();
    for job in &jobs_list {
        if job.stage == IMAGE_STAGE && has_images {
            if !matches!(job.status.as_str(), "done" | "pending") {
                jobs::reopen(db, &job.id).await?;
            }
            continue;
        }
        if SKIPPED_STAGES.contains(&job.stage.as_str()) && job.status != "canceled" {
            jobs::cancel(db, &job.id, SKIPPED_MESSAGE).await?;
        }
    }
    let segments: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM transcripts WHERE video_id=?")
        .bind(video_id)
        .fetch_one(&db.pool)
        .await?;
    if let Some(asr) = jobs_list.iter().find(|job| job.stage == "asr") {
        if segments == 0 {
            jobs::fail(db, &asr.id, MISSING_TEXT_MESSAGE).await?;
        } else {
            let message = format!(
                "{segments} segments（来源：{} 教材第 {}–{} 页）",
                reference.kind.label(),
                reference.first_page,
                reference.last_page
            );
            jobs::update_progress(db, &asr.id, 1.0, Some(&message)).await?;
            jobs::finish(db, &asr.id).await?;
        }
    }
    let updated = jobs::ensure_jobs(db, video_id).await?;
    if segments == 0 {
        return Err(AppError::Pipeline(MISSING_TEXT_MESSAGE.into()));
    }
    Ok(updated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::courses::create_course;
    use crate::pipeline::document::{DraftBlock, DraftPage, OutlineEntry};
    use tempfile::tempdir;

    fn draft() -> DocumentDraft {
        let page = |number: u32, blocks: &[(Option<u8>, &str)]| DraftPage {
            number,
            blocks: blocks
                .iter()
                .map(|(heading, text)| DraftBlock {
                    text: text.to_string(),
                    heading: *heading,
                    figure: None,
                })
                .collect(),
        };
        DocumentDraft {
            kind: DocumentKind::Pdf,
            title: "高等数学".into(),
            pages: vec![
                page(1, &[(None, "高等数学 第七版")]),
                page(
                    2,
                    &[
                        (Some(1), "第一章 函数与极限"),
                        (None, "映射是集合之间的对应。"),
                    ],
                ),
                page(3, &[(None, "数列极限的 ε-N 定义。")]),
                page(4, &[(Some(1), "第二章 导数"), (None, "导数是变化率。")]),
            ],
            outline: vec![
                OutlineEntry {
                    title: "第一章 函数与极限".into(),
                    level: 1,
                    page: 2,
                },
                OutlineEntry {
                    title: "第二章 导数".into(),
                    level: 1,
                    page: 4,
                },
            ],
            estimated_pages: false,
        }
    }

    async fn setup() -> (Db, String, PathBuf, tempfile::TempDir) {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let pdf = dir.path().join("高等数学.pdf");
        std::fs::write(&pdf, b"%PDF-1.7").unwrap();
        (db, course.id, pdf, dir)
    }

    fn sections() -> Vec<SectionPlan> {
        vec![
            SectionPlan {
                title: "第一章 函数与极限".into(),
                first_page: 2,
                last_page: 3,
            },
            SectionPlan {
                title: "第二章 导数".into(),
                first_page: 4,
                last_page: 4,
            },
        ]
    }

    #[tokio::test]
    async fn each_section_becomes_a_lecture_with_page_timed_transcript() {
        let (db, course_id, pdf, _dir) = setup().await;
        let imported = import_document(&db, &course_id, None, &pdf, draft(), &sections(), None)
            .await
            .unwrap();
        assert_eq!(imported.len(), 2);
        assert!(imported.iter().all(|item| item.created));
        let first = &imported[0].video;
        assert_eq!(first.title, "第一章 函数与极限");
        assert_eq!(first.source_type, "local");
        assert_eq!(
            DocumentRef::parse(first.source_uri.as_deref()),
            Some(DocumentRef {
                kind: DocumentKind::Pdf,
                first_page: 2,
                last_page: 3,
                file_name: "高等数学.pdf".into(),
            })
        );
        assert!(Path::new(&first.data_dir).is_dir());
        assert!(imported[1].video.order_index > first.order_index);

        let rows: Vec<(i64, String)> = sqlx::query_as(
            "SELECT start_ms, text FROM transcripts WHERE video_id=? ORDER BY segment_idx",
        )
        .bind(&first.id)
        .fetch_all(&db.pool)
        .await
        .unwrap();
        let texts: Vec<&str> = rows.iter().map(|(_, text)| text.as_str()).collect();
        assert_eq!(
            texts,
            vec![
                "# 第一章 函数与极限",
                "映射是集合之间的对应。",
                "数列极限的 ε-N 定义。"
            ]
        );
        assert_eq!(document::page_of_ms(rows[2].0), Some(3));
        assert_eq!(
            document::document_end_ms(&db, &first.id).await.unwrap(),
            Some(document::page_start_ms(4))
        );
    }

    #[tokio::test]
    async fn importing_the_same_section_twice_returns_the_existing_lecture() {
        let (db, course_id, pdf, _dir) = setup().await;
        let first = import_document(&db, &course_id, None, &pdf, draft(), &sections(), None)
            .await
            .unwrap();
        let again = import_document(&db, &course_id, None, &pdf, draft(), &sections()[..1], None)
            .await
            .unwrap();
        assert_eq!(again.len(), 1);
        assert!(!again[0].created);
        assert_eq!(again[0].video.id, first[0].video.id);
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM videos")
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(count, 2);
    }

    #[tokio::test]
    async fn wrong_kind_or_bad_range_imports_nothing() {
        let (db, course_id, pdf, dir) = setup().await;
        let docx = dir.path().join("讲义.docx");
        std::fs::write(&docx, b"PK").unwrap();
        assert!(
            import_document(&db, &course_id, None, &docx, draft(), &sections(), None)
                .await
                .is_err()
        );
        let mut bad = sections();
        bad.push(SectionPlan {
            title: "越界".into(),
            first_page: 4,
            last_page: 9,
        });
        assert!(
            import_document(&db, &course_id, None, &pdf, draft(), &bad, None)
                .await
                .is_err()
        );
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM videos")
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(count, 0, "校验不过就一讲也不建");
    }

    #[tokio::test]
    async fn document_stages_skip_media_work_and_finish_recognition() {
        let (db, course_id, pdf, _dir) = setup().await;
        let imported = import_document(&db, &course_id, None, &pdf, draft(), &sections(), None)
            .await
            .unwrap();
        let jobs_list = mark_document_stages(&db, &imported[0].video.id)
            .await
            .unwrap();
        let status = |stage: &str| {
            jobs_list
                .iter()
                .find(|job| job.stage == stage)
                .map(|job| job.status.clone())
                .unwrap()
        };
        for stage in SKIPPED_STAGES {
            assert_eq!(status(stage), "canceled", "{stage}");
        }
        assert_eq!(status("asr"), "done");
        assert_eq!(status("notes"), "pending");
        let asr = jobs_list.iter().find(|job| job.stage == "asr").unwrap();
        assert!(asr
            .message
            .as_deref()
            .unwrap()
            .contains("PDF 教材第 2–3 页"));

        sqlx::query("DELETE FROM transcripts WHERE video_id=?")
            .bind(&imported[1].video.id)
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(mark_document_stages(&db, &imported[1].video.id)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn saved_page_images_reopen_the_image_stage() {
        let (db, course_id, pdf, _dir) = setup().await;
        let imported = import_document(&db, &course_id, None, &pdf, draft(), &sections(), None)
            .await
            .unwrap();
        let video = &imported[0].video;
        let stage = |jobs_list: &[jobs::Job]| {
            jobs_list
                .iter()
                .find(|job| job.stage == IMAGE_STAGE)
                .map(|job| job.status.clone())
                .unwrap()
        };
        // 导入时还没存图：「不需要」。
        assert_eq!(
            stage(&mark_document_stages(&db, &video.id).await.unwrap()),
            "canceled"
        );
        // 前端存了第 2 页的整页图之后再处理：重新排上。
        document_images::write_page_image(Path::new(&video.data_dir), 2, &[0xFF, 0xD8, 0xFF])
            .unwrap();
        assert_eq!(
            stage(&mark_document_stages(&db, &video.id).await.unwrap()),
            "pending"
        );
        // 看完了就别再动它。
        let jobs_list = jobs::list_for_video(&db, &video.id).await.unwrap();
        let job = jobs_list
            .iter()
            .find(|job| job.stage == IMAGE_STAGE)
            .unwrap();
        jobs::finish(&db, &job.id).await.unwrap();
        assert_eq!(
            stage(&mark_document_stages(&db, &video.id).await.unwrap()),
            "done"
        );
    }

    #[tokio::test]
    async fn reading_page_images_rewrites_those_pages_and_can_rerun() {
        let (db, course_id, pdf, _dir) = setup().await;
        let imported = import_document(&db, &course_id, None, &pdf, draft(), &sections(), None)
            .await
            .unwrap();
        let video = &imported[0].video;
        let data_dir = Path::new(&video.data_dir);
        document_images::write_page_image(data_dir, 3, &[0xFF, 0xD8, 0xFF]).unwrap();
        let texts = |db: Db, id: String| async move {
            let rows: Vec<String> = sqlx::query_scalar(
                "SELECT text FROM transcripts WHERE video_id=? ORDER BY segment_idx",
            )
            .bind(&id)
            .fetch_all(&db.pool)
            .await
            .unwrap();
            rows
        };

        // 模型看不了图：一页也不改，原因交回去。
        let failing = crate::llm::Provider::Failing {
            permanent: true,
            message: "model does not support image input".into(),
            calls: Default::default(),
        };
        let outcome = document_images::read_lecture_images(
            &db,
            &video.id,
            data_dir,
            "第一章",
            &failing,
            "m",
            |_, _| {},
        )
        .await
        .unwrap();
        assert_eq!((outcome.total, outcome.read, outcome.failed), (1, 0, 1));
        assert!(outcome.stopped.is_some());
        assert_eq!(
            texts(db.clone(), video.id.clone()).await,
            vec![
                "# 第一章 函数与极限",
                "映射是集合之间的对应。",
                "数列极限的 ε-N 定义。"
            ]
        );

        let reader = crate::llm::Provider::Mock {
            canned: "数列极限的 $\\varepsilon$-$N$ 定义：\n$$\\lim_{n\\to\\infty}x_n=a$$\n【图】数轴上的点列逐渐靠近 $a$。".into(),
        };
        let outcome = document_images::read_lecture_images(
            &db,
            &video.id,
            data_dir,
            "第一章",
            &reader,
            "m",
            |_, _| {},
        )
        .await
        .unwrap();
        assert_eq!((outcome.total, outcome.pages, outcome.failed), (1, 1, 0));
        let rewritten = vec![
            "# 第一章 函数与极限",
            "映射是集合之间的对应。",
            "数列极限的 $\\varepsilon$-$N$ 定义：",
            "$$\\lim_{n\\to\\infty}x_n=a$$",
            "【图】数轴上的点列逐渐靠近 $a$。",
        ];
        assert_eq!(texts(db.clone(), video.id.clone()).await, rewritten);

        // 再跑一遍：用存下的结果，不再请求（Failing 会报错），文稿不变。
        let outcome = document_images::read_lecture_images(
            &db,
            &video.id,
            data_dir,
            "第一章",
            &failing,
            "m",
            |_, _| {},
        )
        .await
        .unwrap();
        assert_eq!((outcome.pages, outcome.failed), (1, 0));
        assert_eq!(texts(db.clone(), video.id.clone()).await, rewritten);
    }

    #[tokio::test]
    async fn word_figures_are_extracted_into_each_lecture() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let mut png = Vec::new();
        image::RgbImage::from_pixel(64, 48, image::Rgb([200, 30, 30]))
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        use crate::pipeline::document::tests::{docx_with_files, drawing, RELS};
        let body = format!(
            r#"<w:p><w:r><w:t>第一章正文</w:t></w:r></w:p><w:p>{}</w:p><w:p><w:r><w:br w:type="page"/></w:r></w:p><w:p><w:r><w:t>第二章正文</w:t></w:r></w:p><w:p>{}</w:p>"#,
            drawing("rId5", "图一", 3_000_000, 2_000_000),
            drawing("rId5", "图二", 3_000_000, 2_000_000),
        );
        let bytes = docx_with_files(
            &body,
            None,
            None,
            &[
                ("word/_rels/document.xml.rels", RELS.as_bytes()),
                ("word/media/image1.png", &png),
            ],
        );
        let path = dir.path().join("讲义.docx");
        std::fs::write(&path, &bytes).unwrap();
        let parsed = document::parse_docx(&bytes, "讲义").unwrap();
        assert_eq!(parsed.pages.len(), 2);
        let plans = vec![
            SectionPlan {
                title: "一".into(),
                first_page: 1,
                last_page: 1,
            },
            SectionPlan {
                title: "二".into(),
                first_page: 2,
                last_page: 2,
            },
        ];
        let imported = import_document(&db, &course.id, None, &path, parsed, &plans, None)
            .await
            .unwrap();
        for (lecture, page) in imported.iter().zip([1u32, 2]) {
            let dir = Path::new(&lecture.video.data_dir);
            assert_eq!(
                document_images::list_images(dir),
                vec![document_images::ImageKey::Figure(page, 1)]
            );
            assert!(document_images::ImageKey::Figure(page, 1)
                .image_path(dir)
                .is_file());
        }
    }

    /// 电子书：按目录拆的几讲，插图从压缩包里取到各自那一讲，记号写 epub。
    #[tokio::test]
    async fn an_epub_becomes_lectures_with_their_own_figures() {
        use crate::pipeline::epub::tests::{book, png};
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let picture = png(400, 300);
        let bytes = book(
            "排序",
            &[
                ("a.xhtml", r#"<h1>第一章 冒泡</h1><p>相邻两个比大小。</p>"#),
                (
                    "b.xhtml",
                    r#"<h1>第二章 快排</h1><p>先选一个基准。</p><img src="../Images/pivot.png" alt="基准"/>"#,
                ),
            ],
            Some(
                r#"<li><a href="Text/a.xhtml">第一章 冒泡</a></li><li><a href="Text/b.xhtml">第二章 快排</a></li>"#,
            ),
            &[("OEBPS/Images/pivot.png", &picture)],
        );
        let path = dir.path().join("排序.epub");
        std::fs::write(&path, &bytes).unwrap();
        let parsed = parse_epub(&bytes, "排序").unwrap();
        assert_eq!(parsed.outline.len(), 2);
        let plans: Vec<SectionPlan> = parsed
            .outline
            .iter()
            .map(|entry| SectionPlan {
                title: entry.title.clone(),
                first_page: entry.page,
                last_page: entry.page,
            })
            .collect();
        let imported = import_document(&db, &course.id, None, &path, parsed, &plans, None)
            .await
            .unwrap();
        let uris: Vec<_> = imported
            .iter()
            .map(|lecture| lecture.video.source_uri.clone().unwrap_or_default())
            .collect();
        assert_eq!(
            uris,
            ["document:epub:1-1:排序.epub", "document:epub:2-2:排序.epub"]
        );
        let figures =
            |index: usize| document_images::list_images(Path::new(&imported[index].video.data_dir));
        assert!(figures(0).is_empty());
        assert_eq!(figures(1), vec![document_images::ImageKey::Figure(2, 1)]);
    }

    #[tokio::test]
    async fn a_book_goes_into_the_folder_it_was_imported_from() {
        let (db, course_id, pdf, _dir) = setup().await;
        let folder = crate::commands::folders::create_folder(&db, &course_id, None, "教材")
            .await
            .unwrap();
        import_document(
            &db,
            &course_id,
            Some(&folder.id),
            &pdf,
            draft(),
            &sections(),
            None,
        )
        .await
        .unwrap();
        let videos = crate::commands::videos::list_videos(&db, &course_id)
            .await
            .unwrap();
        assert_eq!(videos.len(), 2);
        assert!(videos
            .iter()
            .all(|video| video.folder_id.as_deref() == Some(folder.id.as_str())));
    }
}
