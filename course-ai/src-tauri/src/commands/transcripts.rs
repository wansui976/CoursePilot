use crate::commands::courses::AppState;
use crate::db::Db;
use crate::error::AppResult;
use serde::Serialize;
use sqlx::FromRow;
use tauri::State;

#[derive(Debug, Clone, Serialize, FromRow)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TranscriptSegment {
    pub id: i64,
    pub video_id: String,
    pub segment_idx: i64,
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
}

pub async fn list_segments(db: &Db, video_id: &str) -> AppResult<Vec<TranscriptSegment>> {
    Ok(sqlx::query_as(
        "SELECT id,video_id,segment_idx,start_ms,end_ms,text
         FROM transcripts WHERE video_id=? ORDER BY segment_idx",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?)
}

#[tauri::command]
pub async fn cmd_list_transcripts(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Vec<TranscriptSegment>> {
    list_segments(&state.db, &video_id).await
}

/// 人工纠正某条字幕的文本（ASR 难免有错）。改动直接落库，
/// 后续生成的笔记/章节/摘要都会用到更正后的文稿。
#[tauri::command]
pub async fn cmd_update_transcript(
    state: State<'_, AppState>,
    segment_id: i64,
    text: String,
) -> AppResult<()> {
    sqlx::query("UPDATE transcripts SET text=? WHERE id=?")
        .bind(text.trim())
        .bind(segment_id)
        .execute(&state.db.pool)
        .await?;
    Ok(())
}

/// 给视频导入一份字幕文件（SRT / VTT / ASS / SSA，前端读成字节传过来，编码在后端认）。
/// 替换现有文稿，返回导入的句数。视频正在处理时不让导：识别那一步会把它盖掉。
#[tauri::command]
pub async fn cmd_import_subtitle(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    video_id: String,
    bytes: Vec<u8>,
) -> AppResult<usize> {
    if crate::pipeline::is_processing(&app, &video_id) {
        return Err(crate::error::AppError::Other(
            "这个视频正在处理，等处理完或取消后再导入字幕".into(),
        ));
    }
    crate::pipeline::subtitle::import_subtitle_bytes(&state.db, &video_id, &bytes).await
}

/// 「从画面读字幕」在取消登记表里的键：一个视频同时只读一份。
fn hard_subtitle_task(video_id: &str) -> String {
    format!("hardsub:{video_id}")
}

/// 从画面里认出烧进去的字幕当文稿（只有桌面：要 ffmpeg 逐帧采画面）。替换现有文稿，
/// 返回句数。进度发到事件 `hardsub:{video_id}`（[`HardSubProgress`]）。
/// 认完如果开着字幕 AI 纠错、配了大模型，再纠一遍形近字（这一步停下也不丢已认出的字幕）。
///
/// [`HardSubProgress`]: crate::pipeline::hard_subtitle::HardSubProgress
#[tauri::command]
pub async fn cmd_extract_hard_subtitles(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<usize> {
    if crate::pipeline::is_processing(&app, &video_id) {
        return Err(crate::error::AppError::Other(
            "这个视频正在处理，等处理完或取消后再从画面读字幕".into(),
        ));
    }
    let Some(registration) = state.register_task_if_free(&hard_subtitle_task(&video_id)) else {
        return Err(crate::error::AppError::Other(
            "正在从画面读这个视频的字幕".into(),
        ));
    };
    let cancel = registration.cancel_token();
    let result = crate::usage_log::scoped(
        crate::usage_log::UsageScope::video(&video_id),
        extract_hard_subtitles(&app, &state.db, &video_id, &cancel),
    )
    .await;
    drop(registration);
    result
}

#[tauri::command]
pub async fn cmd_cancel_hard_subtitles(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<()> {
    state.cancel(&hard_subtitle_task(&video_id));
    Ok(())
}

#[cfg(any(target_os = "android", target_os = "ios"))]
async fn extract_hard_subtitles(
    _app: &tauri::AppHandle,
    _db: &Db,
    _video_id: &str,
    _cancel: &std::sync::atomic::AtomicBool,
) -> AppResult<usize> {
    Err(crate::error::AppError::Other(
        "手机上还不能从画面读字幕，请在电脑上读".into(),
    ))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn extract_hard_subtitles(
    app: &tauri::AppHandle,
    db: &Db,
    video_id: &str,
    cancel: &std::sync::atomic::AtomicBool,
) -> AppResult<usize> {
    use crate::error::AppError;
    use crate::pipeline::hard_subtitle::{self, HardSubProgress};
    use std::sync::atomic::Ordering;
    use tauri::Emitter;

    let row: Option<(String, String, Option<i64>)> = sqlx::query_as(
        "SELECT file_path, data_dir, duration_ms FROM videos WHERE id=? AND deleted_at IS NULL",
    )
    .bind(video_id)
    .fetch_optional(&db.pool)
    .await?;
    let Some((file_path, data_dir, duration_ms)) = row else {
        return Err(AppError::NotFound(format!("video {video_id}")));
    };
    let video = std::path::PathBuf::from(&file_path);
    if file_path.trim().is_empty() || !video.is_file() {
        return Err(AppError::Other(
            "找不到这个视频的文件，下载或导入完成后再从画面读字幕".into(),
        ));
    }
    let Some(duration_ms) = duration_ms.filter(|duration| *duration > 0) else {
        return Err(AppError::Other("还不知道视频有多长，等导入完成再试".into()));
    };

    let event = format!("hardsub:{video_id}");
    let emit = |progress: HardSubProgress| {
        let _ = app.emit(&event, progress);
    };
    let mut on_progress = |progress: HardSubProgress| emit(progress);
    let work_dir = std::path::Path::new(&data_dir).join("hardsub-frames");
    let segments =
        hard_subtitle::extract(db, &video, &work_dir, duration_ms, cancel, &mut on_progress)
            .await?;
    if segments.is_empty() {
        return Err(AppError::Other(
            "没在画面下方找到字幕：目前只认居中的、浅色带深色描边的字幕".into(),
        ));
    }
    let count =
        crate::pipeline::subtitle::adopt_subtitle_segments(db, video_id, segments, "画面字幕")
            .await?;

    // 本机 OCR 常认错形近字（「搞」认成「摘」），开着字幕纠错就让大模型顺一遍。
    if cancel.load(Ordering::SeqCst)
        || !crate::pipeline::subtitle::autocorrect_enabled(db, video_id).await?
        || crate::usage_log::over_budget_message(db).await.is_some()
    {
        return Ok(count);
    }
    let Some((provider, model)) =
        crate::commands::ai::provider_for_db(db, crate::llm::profiles::AiTask::Correction).await?
    else {
        return Ok(count);
    };
    emit(HardSubProgress::Correct {
        done: 0,
        total: 100,
    });
    // 画面上的字幕是按屏切的，常在半句话中间换屏：先按意思重新分行（占这一段进度的前三成），
    // 再纠形近字。
    let report = |at: f64| {
        emit(HardSubProgress::Correct {
            done: (at.clamp(0.0, 1.0) * 100.0).round() as usize,
            total: 100,
        });
    };
    let resegment_sink = |at: f64, _message: &str| report(at * 0.3);
    let sink = |at: f64, _message: &str| report(0.3 + at * 0.7);
    let resegment = crate::pipeline::resegment::resegment_transcript(
        db,
        &provider,
        &model,
        video_id,
        false,
        Some(&resegment_sink),
    );
    tokio::select! {
        result = resegment => {
            if let Err(error) = result {
                tracing::warn!("hard subtitle resegment failed: {error}");
            }
        }
        _ = wait_for_stop(cancel) => return Ok(count),
    }
    let correction = crate::pipeline::transcript_correction::autocorrect_transcript(
        db,
        &provider,
        &model,
        video_id,
        Some(&sink),
    );
    // 纠错不能中途停：按停止就不等它了，已认出的字幕照样留着（纠错是整份写回的）。
    tokio::select! {
        result = correction => {
            if let Err(error) = result {
                tracing::warn!("hard subtitle autocorrect failed: {error}");
            }
        }
        _ = wait_for_stop(cancel) => {}
    }
    Ok(count)
}

async fn wait_for_stop(cancel: &std::sync::atomic::AtomicBool) {
    while !cancel.load(std::sync::atomic::Ordering::SeqCst) {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
}

/// 按意思重新断句（文稿页里点的）：不看原来的分行像不像断错了，直接请求大模型。
/// 字不改，只改每行从哪儿到哪儿；用户自己点的，到了月预算也照常跑。
#[tauri::command]
pub async fn cmd_resegment_transcript(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<crate::pipeline::resegment::ResegmentOutcome> {
    if crate::pipeline::is_processing(&app, &video_id) {
        return Err(crate::error::AppError::Other(
            "这个视频正在处理，等处理完或取消后再断句".into(),
        ));
    }
    let (provider, model) =
        crate::commands::ai::provider_for_db(&state.db, crate::llm::profiles::AiTask::Correction)
            .await?
            .ok_or_else(|| {
                crate::error::AppError::Config(
                    "未配置大模型，没法按意思断句（请到设置 → 大模型 配置）".into(),
                )
            })?;
    crate::pipeline::resegment::resegment_transcript(
        &state.db, &provider, &model, &video_id, true, None,
    )
    .await
}
