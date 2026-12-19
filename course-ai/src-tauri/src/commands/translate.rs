use crate::commands::courses::AppState;
use crate::error::{AppError, AppResult};
use crate::llm::profiles::AiTask;
use crate::pipeline::glossary::{self, Glossary, GlossaryTerm};
use crate::pipeline::translate::{
    current_translations, language_name, translate_video, TranslateOutcome, TranslatePhase,
    TranslationRow,
};
use tauri::{Emitter, State};

#[derive(serde::Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TranslateEvent {
    Progress {
        phase: TranslatePhase,
        done: usize,
        total: usize,
    },
}

/// 把讲稿翻成目标语言（zh / en / ja / ko）：先挑术语，再翻，再检查、改有问题的句子。
/// 进度走 `translate:<request_id>`，可用 `cmd_cancel_translation` 中断；已翻的句子留在库里。
#[tauri::command]
pub async fn cmd_translate_transcript(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    video_id: String,
    lang: String,
    request_id: String,
    caption_start_ms: Option<i64>,
    profile_id: Option<String>,
) -> AppResult<TranslateOutcome> {
    // 播放器与讲稿面板共享译文和进度落库，不得为同一语言重复发起计费。
    let _guard = state
        .register_task_if_free(&format!("translate:{video_id}:{lang}"))
        .ok_or_else(|| AppError::Other("这段视频已经在翻译，请稍后再试".into()))?;
    let registration = state.register_task(&request_id);
    let (provider, model) = match (caption_start_ms, profile_id.as_deref()) {
        (Some(_), Some(id)) if !id.is_empty() => {
            crate::commands::ai::provider_for_profile(&state.db, id).await?
        }
        _ => crate::commands::ai::provider_for_db(
            &state.db,
            if caption_start_ms.is_some() {
                AiTask::Assistant
            } else {
                AiTask::Rag
            },
        )
        .await?
        .ok_or_else(|| {
            AppError::Config("尚未配置可用的 LLM Profile / API Key（设置 → 大模型）".into())
        })?,
    };
    let cancel = registration.cancel_token();
    let event = format!("translate:{request_id}");
    let mut on_progress = |phase: TranslatePhase, done: usize, total: usize| {
        let _ = app.emit(&event, TranslateEvent::Progress { phase, done, total });
    };
    let result = crate::usage_log::scoped(
        crate::usage_log::UsageScope::video(&video_id),
        translate_video(
            &state.db,
            &provider,
            &model,
            &video_id,
            &lang,
            caption_start_ms,
            &cancel,
            &mut on_progress,
        ),
    )
    .await;
    drop(registration);
    result
}

#[tauri::command]
pub async fn cmd_cancel_translation(
    state: State<'_, AppState>,
    request_id: String,
) -> AppResult<()> {
    state.cancel(&request_id);
    Ok(())
}

/// 某语言的译文（只含原文仍与当前字幕一致的句子）。
#[tauri::command]
pub async fn cmd_get_translations(
    state: State<'_, AppState>,
    video_id: String,
    lang: String,
) -> AppResult<Vec<TranslationRow>> {
    current_translations(&state.db, &video_id, &lang).await
}

fn check_lang(lang: &str) -> AppResult<()> {
    language_name(lang)
        .map(|_| ())
        .ok_or_else(|| AppError::Other(format!("unsupported language {lang}")))
}

/// 这个视频所在课程、这种语言的翻译术语表。
#[tauri::command]
pub async fn cmd_get_glossary(
    state: State<'_, AppState>,
    video_id: String,
    lang: String,
) -> AppResult<Glossary> {
    check_lang(&lang)?;
    let course = glossary::course_of_video(&state.db, &video_id).await?;
    glossary::load(&state.db, &course, &lang).await
}

/// 用户改完术语表保存（整份替换）。下次点翻译时，已翻的句子按新术语检查、改掉不合的。
#[tauri::command]
pub async fn cmd_save_glossary(
    state: State<'_, AppState>,
    video_id: String,
    lang: String,
    terms: Vec<GlossaryTerm>,
) -> AppResult<Glossary> {
    check_lang(&lang)?;
    let course = glossary::course_of_video(&state.db, &video_id).await?;
    glossary::save_terms(&state.db, &course, &lang, terms).await
}
