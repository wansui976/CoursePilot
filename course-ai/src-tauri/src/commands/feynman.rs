use std::path::PathBuf;

use tauri::{Manager, State};

use crate::commands::courses::AppState;
use crate::error::{AppError, AppResult};
use crate::llm::profiles::AiTask;
use crate::pipeline::feynman::{self, FeynmanAttempt, FeynmanTopic};
use crate::pipeline::feynman_teach::{self, TeachPlan, TeachReply, TeachTurn};
use crate::usage_log::UsageScope;

/// 一段录音最多这么大（约 3 分钟的 WebM / AAC 绰绰有余）；再大说明录音没停下来。
const MAX_CLIP_BYTES: usize = 12 * 1024 * 1024;

/// 识别一段录音（data URL）。费曼复述「对着麦克风讲」用；走设置里选的识别引擎。
#[tauri::command]
pub async fn cmd_transcribe_clip(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    audio: String,
) -> AppResult<String> {
    let mime = audio
        .strip_prefix("data:")
        .and_then(|rest| rest.split([';', ',']).next())
        .unwrap_or("audio/webm")
        .to_string();
    if !mime.starts_with("audio/") && !mime.starts_with("video/") {
        return Err(AppError::Other("录音格式不对".into()));
    }
    let bytes = crate::pipeline::slide_match::decode_data_url(&audio)
        .ok_or_else(|| AppError::Other("录音读不出来".into()))?;
    if bytes.len() > MAX_CLIP_BYTES {
        return Err(AppError::Other("录音太长了，讲 3 分钟以内就好".into()));
    }
    let ext = if mime.contains("webm") {
        "webm"
    } else if mime.contains("ogg") {
        "ogg"
    } else if mime.contains("wav") {
        "wav"
    } else {
        "m4a"
    };
    let work_dir: PathBuf = app
        .path()
        .app_cache_dir()
        .map_err(|error| AppError::Config(format!("app_cache_dir: {error}")))?
        .join("feynman");
    tokio::fs::create_dir_all(&work_dir).await?;
    let input = work_dir.join(format!("{}.{ext}", uuid::Uuid::new_v4()));
    tokio::fs::write(&input, &bytes).await?;
    let result = crate::pipeline::transcribe_clip(&app, &state.db, &input, &mime, &work_dir).await;
    let _ = tokio::fs::remove_file(&input).await;
    result
}

/// 「读原文、对照学生的话下判断」与摘要是同一类活，用同一个模型路由；讲给同学听也用它。
pub(crate) async fn provider(state: &AppState) -> AppResult<(crate::llm::Provider, String)> {
    crate::commands::ai::provider_for_db(&state.db, AiTask::Analysis)
        .await?
        .ok_or_else(|| AppError::Config("尚未配置可用的大模型（设置 → 大模型）".into()))
}

pub(crate) fn usage_scope(topic: &FeynmanTopic) -> UsageScope {
    match topic {
        FeynmanTopic::Range { video_id, .. } | FeynmanTopic::Passage { video_id, .. } => {
            UsageScope::video(video_id)
        }
        FeynmanTopic::Concept { .. } => UsageScope::default(),
    }
}

/// 评估一次复述：讲到 / 漏掉 / 讲错了什么，并记下这一次。讲给同学听的给 `turns`（整场对话），
/// 只判用户说的话。
#[tauri::command]
pub async fn cmd_feynman_evaluate(
    state: State<'_, AppState>,
    topic: FeynmanTopic,
    explanation: String,
    turns: Option<Vec<TeachTurn>>,
) -> AppResult<FeynmanAttempt> {
    let (provider, model) = provider(&state).await?;
    crate::usage_log::scoped(
        usage_scope(&topic),
        feynman::evaluate(&state.db, &provider, &model, &topic, &explanation, turns),
    )
    .await
}

/// 讲给同学听：同学的下一句。`plan` 不给就是开场；`restate` 请它把听到的复述一遍。
/// 对话由前端拿着，这里什么都不存。
#[tauri::command]
pub async fn cmd_teach_turn(
    state: State<'_, AppState>,
    topic: FeynmanTopic,
    plan: Option<TeachPlan>,
    turns: Vec<TeachTurn>,
    restate: bool,
) -> AppResult<TeachReply> {
    let (provider, model) = provider(&state).await?;
    crate::usage_log::scoped(
        usage_scope(&topic),
        feynman_teach::next_turn(&state.db, &provider, &model, &topic, plan, &turns, restate),
    )
    .await
}

/// 某个话题最近的几次复述（新的在前），给「再讲一遍」做对比。
#[tauri::command]
pub async fn cmd_feynman_attempts(
    state: State<'_, AppState>,
    topic_key: String,
) -> AppResult<Vec<FeynmanAttempt>> {
    feynman::attempts(&state.db, &topic_key, 5).await
}

/// 学习仪表盘汇总：全部知识点里「已经能讲清」的有几个。
#[tauri::command]
pub async fn cmd_feynman_mastery_summary(state: State<'_, AppState>) -> AppResult<(usize, usize)> {
    feynman::mastery_summary(&state.db).await
}

/// 这些话题里哪些「已经能讲清」（知识点页的徽章）。
#[tauri::command]
pub async fn cmd_feynman_mastered(
    state: State<'_, AppState>,
    topic_keys: Vec<String>,
) -> AppResult<Vec<String>> {
    feynman::mastered_keys(&state.db, &topic_keys).await
}
