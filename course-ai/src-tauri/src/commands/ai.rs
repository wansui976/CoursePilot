use crate::commands::courses::AppState;
use crate::commands::settings::get_setting;
use crate::error::{AppError, AppResult};
use crate::llm::factory::build_provider;
use crate::llm::keychain;
use crate::llm::profiles::{
    parse_profiles, parse_routing, resolve_profile, AiTask, LlmProfile, ProviderKind,
};
use crate::pipeline::ai;
use crate::sync::llm_config;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use tauri::State;

pub(crate) fn register_ai_generation(
    state: &AppState,
    video_id: &str,
    task: &str,
) -> AppResult<crate::commands::courses::TaskRegistration> {
    let request_id = format!("ai-generation:{video_id}:{task}");
    state
        .register_task_if_free(&request_id)
        .ok_or_else(|| AppError::Other("这项内容正在生成，请等待当前任务完成后再试".into()))
}

// ---------- profiles & keys ----------

#[tauri::command]
pub async fn cmd_get_llm_profiles(state: State<'_, AppState>) -> AppResult<Vec<LlmProfile>> {
    let json = get_setting(&state.db, "llm_profiles").await?;
    parse_profiles(json.as_deref())
}

#[tauri::command]
pub async fn cmd_save_llm_profiles(
    state: State<'_, AppState>,
    profiles_json: String,
    routing_json: String,
    keys: Option<HashMap<String, String>>,
) -> AppResult<()> {
    save_llm_config(
        &state.db,
        &profiles_json,
        &routing_json,
        keys.unwrap_or_default(),
    )
    .await?;
    sync_soon(&state.db).await;
    Ok(())
}

/// 开着「同步大模型配置」时，存完就催后台同步一轮。
async fn sync_soon(db: &crate::db::Db) {
    if llm_config::is_enabled(db).await.unwrap_or(false) {
        crate::sync::remote::nudge();
    }
}

/// 兼容旧调用：不携带 Key 的保存。
pub async fn save_llm_profiles(
    db: &crate::db::Db,
    profiles_json: &str,
    routing_json: &str,
) -> AppResult<()> {
    save_llm_config(db, profiles_json, routing_json, HashMap::new()).await
}

/// 保存整份大模型配置：先校验、再写 Key、最后落库。
///
/// 顺序是有意的：
/// - Key 写失败时配置不落库，界面不会出现「配置已经保存、Key 没存上」的分裂；
/// - 被删配置的 Key 在事务提交后才删，事务失败时旧 Key 仍在，不会「配置还在、Key 没了」。
///
/// 跨钥匙串和 SQLite 没有真正的事务；DB 在 Key 之后失败时，新配置的 Key 可能成为
/// 孤儿（已存在的配置则是 Key 更新、配置未更新）。这是罕见路径，优先保证常见路径
/// （钥匙串写失败）不产生半保存状态。
pub async fn save_llm_config(
    db: &crate::db::Db,
    profiles_json: &str,
    routing_json: &str,
    keys: HashMap<String, String>,
) -> AppResult<()> {
    let profiles = normalize_profiles(parse_profiles(Some(profiles_json))?);
    parse_routing(Some(routing_json))?;
    validate_profiles(&profiles)?;
    // 后台同步也会改这份列表（见 `sync::llm_config`）：从读旧的到写完不能交错。
    let _guard = llm_config::CONFIG_LOCK.lock().await;

    // 只允许给本次保存里存在的配置写 Key：前端删掉配置后残留的草稿 Key，
    // 不能借这条路径在钥匙串里留下无人引用的条目。
    if let Some(unknown) = keys
        .keys()
        .find(|id| !profiles.iter().any(|profile| &profile.id == *id))
    {
        return Err(AppError::Config(format!(
            "配置 {unknown} 不在本次保存的列表中，不能给它写 Key"
        )));
    }

    // 已存 Key 只属于旧地址。改了连接信息（协议 / 地址 / 版本 / deployment / 列模型路径）
    // 又不在本次提交里重新给 Key，等于让旧 Key 跟着新地址走：AI 任务会把它发到新地址，
    // 注入脚本也能借「改地址 → 触发一次生成」把 Key 送到自己手里。
    // 必须重新输入 Key 才能保存，和「获取模型」用同一道边界。
    let old_profiles = parse_profiles(get_setting(db, "llm_profiles").await?.as_deref())?;
    for profile in &profiles {
        if keys.contains_key(&profile.id) || profile.kind == ProviderKind::Ollama {
            continue;
        }
        let Some(old) = old_profiles.iter().find(|old| old.id == profile.id) else {
            continue;
        };
        if crate::llm::models::same_connection(old, profile) {
            continue;
        }
        if keychain::has_api_key(db, &profile.id).await? {
            return Err(AppError::Config(format!(
                "配置「{}」的地址或协议已修改：请重新填写 API Key 再保存（旧 Key 不会被发到新地址）",
                profile.name
            )));
        }
    }

    for (profile_id, key) in &keys {
        keychain::set_api_key(db, profile_id, key).await?;
    }

    let profiles_json = serde_json::to_string(&profiles)?;
    // 开着「同步大模型配置」：改了哪几份记上时间，和配置同一个事务里存。
    let sync_state = match llm_config::load_state(db).await? {
        Some(mut state) => {
            let old_routing = get_setting(db, "llm_task_routing").await?;
            state.note_save(
                (&old_profiles, old_routing.as_deref()),
                (&profiles, routing_json),
                keys.keys(),
                chrono::Utc::now().timestamp_millis(),
            );
            Some(serde_json::to_string(&state)?)
        }
        None => None,
    };

    let mut tx = db.begin_write().await?;
    for (key, value) in [
        ("llm_profiles", profiles_json.as_str()),
        ("llm_task_routing", routing_json),
    ]
    .into_iter()
    .chain(
        sync_state
            .as_deref()
            .map(|state| (llm_config::SETTING_STATE, state)),
    ) {
        sqlx::query(
            "INSERT INTO settings(key,value) VALUES(?,?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .bind(key)
        .bind(value)
        .execute(&mut *tx)
        .await?;
    }

    // 兜底：清掉仍在 settings 表里的孤儿密钥行（回退存储或升级前残留），
    // 与 profile/routing 更新同事务。键名由 keychain 模块统一管理。
    let stored_keys: Vec<String> =
        sqlx::query_scalar("SELECT key FROM settings WHERE key GLOB 'llm_key_*'")
            .fetch_all(&mut *tx)
            .await?;
    for key in stored_keys {
        let profile_id = key.strip_prefix("llm_key_").unwrap_or_default();
        if !profiles.iter().any(|profile| profile.id == profile_id) {
            sqlx::query("DELETE FROM settings WHERE key=?")
                .bind(key)
                .execute(&mut *tx)
                .await?;
        }
    }

    tx.commit().await?;

    // 配置已经落库，再清理被删配置的 Key 与模型缓存；清理失败只记日志。
    for old in &old_profiles {
        if !profiles.iter().any(|profile| profile.id == old.id) {
            if let Err(err) = keychain::delete_api_key(db, &old.id).await {
                tracing::warn!(profile_id = %old.id, %err, "failed to delete orphaned api key");
            }
            // 配置都删了，它的模型清单缓存也没有意义。
            let _ = crate::llm::models::invalidate(db, &old.id).await;
        }
    }
    Ok(())
}

fn normalize_profiles(profiles: Vec<LlmProfile>) -> Vec<LlmProfile> {
    profiles.into_iter().map(normalize_profile).collect()
}

pub(crate) fn normalize_profile(mut profile: LlmProfile) -> LlmProfile {
    profile.name = profile.name.trim().to_string();
    profile.base_url = profile.base_url.trim().trim_end_matches('/').to_string();
    profile.model = profile.model.trim().to_string();
    profile.api_version = trimmed(profile.api_version);
    profile.deployment = trimmed(profile.deployment);
    profile.models_path = trimmed(profile.models_path);
    // Ollama 没有鉴权通道，这个开关对它没有意义：清掉，免得界面给了「填了 Key 就会用」的错觉。
    if profile.kind == ProviderKind::Ollama {
        profile.key_required = None;
    }
    profile
}

fn trimmed(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

pub(crate) fn validate_profiles(profiles: &[LlmProfile]) -> AppResult<()> {
    let mut ids = HashSet::new();
    for profile in profiles {
        if profile.id.trim().is_empty() {
            return Err(AppError::Config("大模型配置缺少 id".into()));
        }
        if !ids.insert(profile.id.as_str()) {
            return Err(AppError::Config(format!(
                "大模型配置 id 重复：{}",
                profile.id
            )));
        }
        if profile.name.is_empty() {
            return Err(AppError::Config("大模型配置的名称不能为空".into()));
        }
        if profile.model.is_empty() {
            return Err(AppError::Config(format!(
                "配置「{}」的模型名不能为空",
                profile.name
            )));
        }
        // 其余协议留空会落到各自官方地址；OpenAI 兼容 / Azure 没有可靠的默认值，
        // 空着只会在真正请求时变成「relative URL without a base」。
        if matches!(
            profile.kind,
            ProviderKind::Openai | ProviderKind::AzureOpenai
        ) && profile.base_url.is_empty()
        {
            return Err(AppError::Config(format!(
                "配置「{}」需要填写 Base URL",
                profile.name
            )));
        }
        // 手机上不拦：从电脑的备份恢复过来会带着这一份，拦了就连别的配置也存不了
        // （手机上它什么活儿都不接，见 `local::supports`）。
        if crate::llm::local::is_local_profile(profile)
            && crate::llm::local::find(&profile.model).is_none()
        {
            return Err(AppError::Config(format!(
                "配置「{}」要从本机小模型里选一档",
                profile.name
            )));
        }
        if let Some(max) = profile.max_output_tokens {
            if max == 0 || max > 1_000_000 {
                return Err(AppError::Config(format!(
                    "配置「{}」的单次输出上限需要在 1 到 1000000 之间",
                    profile.name
                )));
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn cmd_set_api_key(
    state: State<'_, AppState>,
    profile_id: String,
    api_key: String,
) -> AppResult<()> {
    // 只允许给已保存的配置写 Key：否则每次“新增后又删掉”都会在钥匙串里留下一条
    // 永远没人引用的密钥。真正的批量保存走 `save_llm_config`，它在同一份列表里校验。
    let guard = llm_config::CONFIG_LOCK.lock().await;
    let profiles = parse_profiles(get_setting(&state.db, "llm_profiles").await?.as_deref())?;
    if !profiles.iter().any(|profile| profile.id == profile_id) {
        return Err(AppError::Config(
            "这个配置已经不存在，请刷新设置后重试".into(),
        ));
    }
    keychain::set_api_key(&state.db, &profile_id, &api_key).await?;
    llm_config::note_key_change(&state.db, &profile_id).await?;
    drop(guard);
    sync_soon(&state.db).await;
    // 换了 Key，能看到的模型可能就变了：旧缓存不能继续用。
    crate::llm::models::invalidate(&state.db, &profile_id).await?;
    Ok(())
}

#[tauri::command]
pub async fn cmd_has_api_key(state: State<'_, AppState>, profile_id: String) -> AppResult<bool> {
    has_key(&state.db, &profile_id).await
}

/// 这份配置的 Key 填好了没有（不发请求、不续期）。
pub(crate) async fn has_key(db: &crate::db::Db, profile_id: &str) -> AppResult<bool> {
    // Ollama 这类不需要 Key 的协议，界面上就该显示「已配置」；登录了 Hugging Face 的那份也是。
    if let Ok(profiles) = parse_profiles(get_setting(db, "llm_profiles").await?.as_deref()) {
        if let Some(profile) = profiles.iter().find(|profile| profile.id == profile_id) {
            if !profile.requires_key() {
                return Ok(true);
            }
            if crate::llm::huggingface::is_huggingface_profile(profile)
                && crate::llm::huggingface::signed_in(db).await
            {
                return Ok(true);
            }
        }
    }
    keychain::has_api_key(db, profile_id).await
}

/// 获取某个配置可用的模型列表（带目录元数据与缓存）。
///
/// `api_key` 是设置页里刚输入、还没保存的 Key；为空时用钥匙串里已保存的。
/// 用已存 Key 前会核对草稿与已保存配置的连接信息，避免把 Key 发到草稿里新填的地址
/// （见 `models::resolve_for_listing`）。
#[tauri::command]
pub async fn cmd_list_models(
    state: State<'_, AppState>,
    profile: LlmProfile,
    api_key: Option<String>,
    refresh: Option<bool>,
) -> AppResult<crate::llm::models::ModelList> {
    let profiles = parse_profiles(get_setting(&state.db, "llm_profiles").await?.as_deref())?;
    let saved = profiles.iter().find(|saved| saved.id == profile.id);
    let has_explicit_key = api_key.as_deref().is_some_and(|key| !key.trim().is_empty());
    let profile = crate::llm::models::resolve_for_listing(&profile, saved, has_explicit_key)?;
    crate::llm::models::list(&state.db, &profile, api_key, refresh.unwrap_or(false)).await
}

/// 本机 Ollama 检测：在跑就返回已装的模型名（可能为空列表），没在跑返回 None。
#[tauri::command]
pub async fn cmd_detect_ollama() -> AppResult<Option<Vec<String>>> {
    Ok(crate::llm::models::detect_local_ollama().await)
}

// ---------- read AI products ----------

#[derive(Serialize, sqlx::FromRow)]
pub struct ChapterRow {
    pub id: i64,
    pub video_id: String,
    pub title: String,
    pub summary: Option<String>,
    pub start_ms: i64,
    pub end_ms: i64,
    pub order_index: i64,
}

#[tauri::command]
pub async fn cmd_get_chapters(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Vec<ChapterRow>> {
    Ok(
        sqlx::query_as("SELECT * FROM chapters WHERE video_id=? ORDER BY order_index")
            .bind(&video_id)
            .fetch_all(&state.db.pool)
            .await?,
    )
}

#[tauri::command]
pub async fn cmd_get_notes(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Option<String>> {
    // 优先返回用户编辑过的 content_json，否则 content_md（前端转）
    let row: Option<(Option<String>, Option<String>)> =
        sqlx::query_as("SELECT content_json, content_md FROM notes WHERE video_id=?")
            .bind(&video_id)
            .fetch_optional(&state.db.pool)
            .await?;
    match row {
        Some((Some(json), _)) => Ok(Some(json)),
        Some((None, md)) => Ok(md),
        None => Ok(None),
    }
}

#[tauri::command]
pub async fn cmd_save_notes(
    state: State<'_, AppState>,
    video_id: String,
    content_json: String,
) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO notes(video_id,content_json,user_edited_at) VALUES (?,?,?)
         ON CONFLICT(video_id) DO UPDATE SET content_json=excluded.content_json, user_edited_at=excluded.user_edited_at",
    )
    .bind(&video_id)
    .bind(&content_json)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(&state.db.pool)
    .await?;
    Ok(())
}

#[tauri::command]
pub async fn cmd_get_quiz(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Option<String>> {
    Ok(
        sqlx::query_scalar("SELECT questions_json FROM quizzes WHERE video_id=?")
            .bind(&video_id)
            .fetch_optional(&state.db.pool)
            .await?,
    )
}

/// 删掉一套题（`set_id` 为空串是旧题库里那批没有套别的题）。全删光了就把题库清空。
#[tauri::command]
pub async fn cmd_delete_quiz_set(
    state: State<'_, AppState>,
    video_id: String,
    set_id: String,
) -> AppResult<()> {
    let mut tx = state.db.begin_write().await?;
    let raw: Option<String> =
        sqlx::query_scalar("SELECT questions_json FROM quizzes WHERE video_id=?")
            .bind(&video_id)
            .fetch_optional(&mut *tx)
            .await?;
    let Some(raw) = raw else { return Ok(()) };
    // 这套题做成的复习卡也删掉：否则复习里还会出现题库里已经没有的题。
    for stem in crate::pipeline::quiz::orphaned_stems(&raw, &set_id)? {
        sqlx::query("DELETE FROM cards WHERE id=?")
            .bind(crate::commands::srs::quiz_card_id(&video_id, &stem))
            .execute(&mut *tx)
            .await?;
    }
    match crate::pipeline::quiz::remove_set(&raw, &set_id)? {
        Some(left) => {
            sqlx::query("UPDATE quizzes SET questions_json=? WHERE video_id=?")
                .bind(left)
                .bind(&video_id)
                .execute(&mut *tx)
                .await?;
        }
        None => {
            sqlx::query("DELETE FROM quizzes WHERE video_id=?")
                .bind(&video_id)
                .execute(&mut *tx)
                .await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

async fn course_of_video(state: &AppState, video_id: &str) -> AppResult<String> {
    sqlx::query_scalar::<_, String>("SELECT course_id FROM videos WHERE id=?")
        .bind(video_id)
        .fetch_optional(&state.db.pool)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))
}

/// 这个视频所在课程的出题要求（同一门课的视频共用一份）。
#[tauri::command]
pub async fn cmd_get_quiz_course_rules(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<String> {
    let course_id = course_of_video(&state, &video_id).await?;
    Ok(crate::commands::settings::get_setting(
        &state.db,
        &crate::pipeline::quiz::course_rules_key(&course_id),
    )
    .await?
    .unwrap_or_default())
}

#[tauri::command]
pub async fn cmd_set_quiz_course_rules(
    state: State<'_, AppState>,
    video_id: String,
    rules: String,
) -> AppResult<()> {
    let course_id = course_of_video(&state, &video_id).await?;
    let rules: String = rules.trim().chars().take(2000).collect();
    crate::commands::settings::set_setting(
        &state.db,
        &crate::pipeline::quiz::course_rules_key(&course_id),
        &rules,
    )
    .await
}

/// 改错 / 简答题判分。`question` 是题库里那道题的原始 JSON；`photo` 是拍的手写解答
/// （data URL），交了照片时 `answer` 是补充说明、可以为空。
#[tauri::command]
pub async fn cmd_grade_quiz_answer(
    state: State<'_, AppState>,
    video_id: String,
    question: serde_json::Value,
    answer: String,
    photo: Option<String>,
) -> AppResult<crate::pipeline::quiz::QuizGrade> {
    let photo = photo.filter(|photo| !photo.is_empty());
    let (provider, model, tested) = match photo {
        Some(_) => vision_model(&state.db, &PHOTO_TASKS, "出题").await?,
        None => {
            let (provider, model) = provider_for(&state, AiTask::Quiz).await?;
            (provider, model, true)
        }
    };
    let graded = crate::usage_log::scoped(
        crate::usage_log::UsageScope::video(&video_id),
        crate::pipeline::quiz::grade_answer(
            &state.db,
            &provider,
            &model,
            &video_id,
            &question,
            &answer,
            photo.as_deref(),
        ),
    )
    .await;
    refuse_images(graded, &model, tested, "出题")
}

/// 看照片判分：先用出题那一档的。
const PHOTO_TASKS: [AiTask; 3] = [AiTask::Quiz, AiTask::Assistant, AiTask::Notes];

/// 看图用哪个模型：`tasks` 几档里第一个按模型目录能看图的；都不是时，目录里查不到的那个
/// （自建、本地、刚出的模型）照样试一次（第三项为 false）；目录里明说都看不了图就不发，
/// 报错里建议给 `fix` 那一档换模型。
pub(crate) async fn vision_model(
    db: &crate::db::Db,
    tasks: &[AiTask],
    fix: &str,
) -> AppResult<(crate::llm::Provider, String, bool)> {
    use crate::pipeline::quiz::{pick_photo_grader, PhotoGrader};
    let mut tiers: Vec<(crate::llm::Provider, String)> = Vec::new();
    for task in tasks {
        if let Some((provider, model)) = provider_for_db(db, *task).await? {
            if !tiers.iter().any(|(_, seen)| *seen == model) {
                tiers.push((provider, model));
            }
        }
    }
    if tiers.is_empty() {
        return Err(AppError::Config(
            "尚未配置可用的 LLM Profile / API Key（设置 → 大模型）".into(),
        ));
    }
    let names: Vec<&str> = tiers.iter().map(|(_, model)| model.as_str()).collect();
    let (index, tested) = match pick_photo_grader(&names) {
        PhotoGrader::Sees(index) => (index, true),
        PhotoGrader::Untested(index) => (index, false),
        PhotoGrader::Blind => {
            return Err(AppError::Config(format!(
                "还未配置能看图的大模型：出题、助手、笔记用的模型（{}）都看不了图。\
                 到设置 → 大模型给「{fix}」换一个能看图的模型。",
                names.join("、")
            )))
        }
    };
    let (provider, model) = tiers.swap_remove(index);
    Ok((provider, model, tested))
}

/// 手写转文字：`image` 是只画了笔迹的白底图（data URL），`at_ms` 是写在哪一刻。
#[tauri::command]
pub async fn cmd_read_handwriting(
    state: State<'_, AppState>,
    video_id: String,
    at_ms: i64,
    image: String,
) -> AppResult<String> {
    const TASKS: [AiTask; 3] = [AiTask::Notes, AiTask::Assistant, AiTask::Quiz];
    let (provider, model, tested) = vision_model(&state.db, &TASKS, "笔记").await?;
    let read = crate::usage_log::scoped(
        crate::usage_log::UsageScope::video(&video_id),
        crate::pipeline::handwriting::read(
            &state.db.pool,
            &provider,
            &model,
            &video_id,
            at_ms,
            &image,
        ),
    )
    .await;
    refuse_images(read, &model, tested, "笔记")
}

/// 模型目录里查不到的模型试着看了图、请求被拒（4xx）：多半是它看不了图，说清楚去哪换。
pub(crate) fn refuse_images<T>(
    result: AppResult<T>,
    model: &str,
    tested: bool,
    fix: &str,
) -> AppResult<T> {
    match result {
        Err(AppError::Permanent(error)) if !tested => Err(AppError::Permanent(format!(
            "{model} 可能看不了图（{error}）。到设置 → 大模型给「{fix}」换一个能看图的模型。"
        ))),
        other => other,
    }
}

#[tauri::command]
pub async fn cmd_get_summary(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Option<String>> {
    Ok(
        sqlx::query_scalar("SELECT content_md FROM summaries WHERE video_id=?")
            .bind(&video_id)
            .fetch_optional(&state.db.pool)
            .await?,
    )
}

#[tauri::command]
pub async fn cmd_get_mindmap(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Option<String>> {
    Ok(
        sqlx::query_scalar("SELECT markmap_md FROM mindmaps WHERE video_id=?")
            .bind(&video_id)
            .fetch_optional(&state.db.pool)
            .await?,
    )
}

/// 保存用户手动改过的脑图（Markmap Markdown）。
///
/// 空内容会被拒绝：把整张图清空不是一次有意义的保存，而且界面会退回空状态、
/// 原来的图再也找不回来。
#[tauri::command]
pub async fn cmd_save_mindmap(
    state: State<'_, AppState>,
    video_id: String,
    markmap_md: String,
) -> AppResult<()> {
    save_mindmap(&state.db, &video_id, &markmap_md).await
}

pub(crate) async fn save_mindmap(
    db: &crate::db::Db,
    video_id: &str,
    markmap_md: &str,
) -> AppResult<()> {
    let markmap_md = markmap_md.trim();
    if markmap_md.is_empty() {
        return Err(AppError::Other("脑图内容不能为空".into()));
    }
    let mut tx = db.begin_write().await?;
    // 用户动过手，就不再算本机小模型写的：换了在线模型也不提议重写它（见 `local_rewrite`）。
    sqlx::query(
        "UPDATE ai_artifact_sources SET model=NULL WHERE video_id=? AND artifact='mindmap'",
    )
    .bind(video_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO mindmaps(video_id,markmap_md,generated_at) VALUES (?,?,?)
         ON CONFLICT(video_id) DO UPDATE SET markmap_md=excluded.markmap_md, generated_at=excluded.generated_at",
    )
    .bind(video_id)
    .bind(markmap_md)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// 设置页要展示的 AI 任务提示词：id 与内置默认文案。用户改过的存在设置里，覆盖默认。
#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct AiPromptTemplate {
    pub id: String,
    pub default_prompt: String,
}

#[tauri::command]
pub async fn cmd_ai_prompt_templates() -> AppResult<Vec<AiPromptTemplate>> {
    Ok(crate::llm::prompts::editable_prompt_templates()
        .into_iter()
        .map(|(id, default_prompt)| AiPromptTemplate {
            id: id.to_string(),
            default_prompt,
        })
        .collect())
}

/// 哪些 AI 产物是基于旧讲稿生成的（人工改过字幕、或重跑过 AI 纠错之后）。
///
/// 只标记、不自动重跑：重跑要花钱，跑不跑由用户定。没有指纹记录的产物不算过期
/// （那是这套记录上线之前生成的，无从判断）。
#[tauri::command]
pub async fn cmd_stale_ai_artifacts(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Vec<String>> {
    ai::stale_artifacts(&state.db, &video_id).await
}

// ---------- generation ----------

/// 自动流水线解析后的 Provider，同时保留路由命中的 Profile 身份。
///
/// 手动生成只需要 provider/model；自动流水线还要知道账号级错误属于哪个 Profile，
/// 才不会把路由到其他账号的任务一起取消。
pub struct ResolvedProvider {
    pub provider: crate::llm::Provider,
    pub model: String,
    pub profile_id: String,
}

/// 解析某个任务要用的 LLM Provider；未配置 Profile 或 API Key 时返回 None，
/// 供自动流水线「有就跑、没有就跳过」地复用，而不报致命错误。
pub async fn resolved_provider_for_db(
    db: &crate::db::Db,
    task: AiTask,
) -> AppResult<Option<ResolvedProvider>> {
    let profiles = parse_profiles(get_setting(db, "llm_profiles").await?.as_deref())?;
    let routing = parse_routing(get_setting(db, "llm_task_routing").await?.as_deref())?;
    let Some(profile) = resolve_profile(&profiles, &routing, task) else {
        return Ok(None);
    };
    // 本机小模型只接章节、摘要、脑图这类整理活儿；别的交给列表里第一个在线模型，
    // 一个都没有就当没配（自动生成那一步说明原因，见 `local_blocked`）。
    let Some(profile) = route_past_local(&profiles, profile, task).cloned() else {
        return Ok(None);
    };
    // 导入后的处理流水线这类没人点的活儿，碰上用户没同意后台使用的 ChatGPT 套餐：
    // 当作没配，调用方照「没配模型」跳过（自动生成那一步说明原因，见 `background_blocked`）。
    if !crate::llm::chatgpt::usable_here(db, &profile).await {
        return Ok(None);
    }
    let Some(key) = crate::llm::api_key_for(db, &profile).await? else {
        return Ok(None);
    };
    Ok(Some(ResolvedProvider {
        provider: build_provider(&profile, key),
        model: profile.model,
        profile_id: profile.id,
    }))
}

/// 路由到本机小模型、它又不接这件事时，改用列表里第一个在线模型；没有就是 None。
/// 自己按路由取配置的（课程问答、知识点抽取）也要过这一步。
pub(crate) fn route_past_local<'a>(
    profiles: &'a [LlmProfile],
    profile: &'a LlmProfile,
    task: AiTask,
) -> Option<&'a LlmProfile> {
    use crate::llm::local;
    if !local::is_local_profile(profile) || local::supports(&profile.model, task) {
        return Some(profile);
    }
    profiles
        .iter()
        .find(|candidate| !local::is_local_profile(candidate))
}

/// 这个任务这会儿解析不出模型，是不是因为只配了本机小模型、它又不接这件事。
/// 自动生成跳过时用它挑说明（[`crate::llm::local::SKIPPED_MESSAGE`]）。
pub async fn local_blocked(db: &crate::db::Db, task: AiTask) -> bool {
    let Ok(profiles) = parse_profiles(
        get_setting(db, "llm_profiles")
            .await
            .ok()
            .flatten()
            .as_deref(),
    ) else {
        return false;
    };
    let Ok(routing) = parse_routing(
        get_setting(db, "llm_task_routing")
            .await
            .ok()
            .flatten()
            .as_deref(),
    ) else {
        return false;
    };
    resolve_profile(&profiles, &routing, task)
        .is_some_and(|profile| route_past_local(&profiles, profile, task).is_none())
}

/// 这个任务这会儿解析不出模型，是不是因为它路由到了没同意后台使用的 ChatGPT 套餐。
/// 自动生成跳过时用它挑说明：「没配模型」和「没同意后台用套餐」要说不同的话。
pub async fn background_blocked(db: &crate::db::Db, task: AiTask) -> bool {
    let Ok(profiles) = parse_profiles(
        get_setting(db, "llm_profiles")
            .await
            .ok()
            .flatten()
            .as_deref(),
    ) else {
        return false;
    };
    let Ok(routing) = parse_routing(
        get_setting(db, "llm_task_routing")
            .await
            .ok()
            .flatten()
            .as_deref(),
    ) else {
        return false;
    };
    match resolve_profile(&profiles, &routing, task) {
        Some(profile) => !crate::llm::chatgpt::usable_here(db, profile).await,
        None => false,
    }
}

/// 按 profile id 直接取 Provider，不看任务路由。助手页面里临时换模型走这里。
///
/// id 找不到或没存 Key 时报错，**不回退到默认模型**：用户明确选了这一个，
/// 悄悄换成别的会把请求发去另一家、算在另一个账上。
pub async fn provider_for_profile(
    db: &crate::db::Db,
    profile_id: &str,
) -> AppResult<(crate::llm::Provider, String)> {
    let profiles = parse_profiles(get_setting(db, "llm_profiles").await?.as_deref())?;
    let Some(profile) = profiles.into_iter().find(|p| p.id == profile_id) else {
        return Err(AppError::Config(
            "所选模型已不在配置里，请在助手里重新选择".into(),
        ));
    };
    // 按配置直接取的都是助手、翻译、重排、嵌入这类本机小模型不接的活儿。
    if crate::llm::local::is_local_profile(&profile) {
        return Err(AppError::Config(
            crate::llm::local::UNSUPPORTED_MESSAGE.into(),
        ));
    }
    let Some(key) = crate::llm::api_key_for(db, &profile).await? else {
        return Err(AppError::Config(format!(
            "模型「{}」还没有填 API Key（设置 → 大模型）",
            profile.name
        )));
    };
    Ok((build_provider(&profile, key), profile.model))
}

pub async fn provider_for_db(
    db: &crate::db::Db,
    task: AiTask,
) -> AppResult<Option<(crate::llm::Provider, String)>> {
    Ok(resolved_provider_for_db(db, task)
        .await?
        .map(|resolved| (resolved.provider, resolved.model)))
}

async fn provider_for(state: &AppState, task: AiTask) -> AppResult<(crate::llm::Provider, String)> {
    require_provider(&state.db, task).await
}

/// 用户自己点的活儿要用的模型；没配好就报错（界面上给「去配置大模型」）。
pub(crate) async fn require_provider(
    db: &crate::db::Db,
    task: AiTask,
) -> AppResult<(crate::llm::Provider, String)> {
    if let Some(found) = provider_for_db(db, task).await? {
        return Ok(found);
    }
    if local_blocked(db, task).await {
        return Err(AppError::Config(
            crate::llm::local::UNSUPPORTED_MESSAGE.into(),
        ));
    }
    Err(AppError::Config(
        "尚未配置可用的 LLM Profile / API Key（设置 → 大模型）".into(),
    ))
}

/// 精华压缩版的段落；还没生成过时返回 null。
#[tauri::command]
pub async fn cmd_get_highlights(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Option<Vec<crate::pipeline::highlights::HighlightSegment>>> {
    crate::pipeline::highlights::get_highlights(&state.db, &video_id).await
}

/// 生成时的附加选项。出题用：风格，以及是否接在已有题目后面（「再出一套」）；
/// 笔记用：`instruction` 是用户这次重新生成另外写的要求（「更简洁」「多加例题」）。
#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateOptions {
    pub style: Option<String>,
    #[serde(default)]
    pub append: bool,
    #[serde(default)]
    pub instruction: Option<String>,
}

#[tauri::command]
pub async fn cmd_generate_ai(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    video_id: String,
    task: String, // "chapters" | "notes" | "summary" | "quiz" | "mindmap" | "highlights"
    options: Option<GenerateOptions>,
) -> AppResult<()> {
    // 手动生成的用量也记到这个视频上。
    let scope = crate::usage_log::UsageScope::video(&video_id);
    crate::usage_log::scoped(scope, generate_ai(app, state, video_id, task, options)).await
}

async fn generate_ai(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    video_id: String,
    task: String,
    options: Option<GenerateOptions>,
) -> AppResult<()> {
    let options = options.unwrap_or_default();
    // 精华压缩版不单设模型路由：和摘要一样是「通读讲稿、给出判断」的活，跟摘要用同一个模型。
    if task == "highlights" {
        let _registration = register_ai_generation(&state, &video_id, &task)?;
        let (provider, model) = provider_for(&state, AiTask::Analysis).await?;
        crate::pipeline::highlights::generate_highlights(&state.db, &provider, &model, &video_id)
            .await?;
        return Ok(());
    }
    let ai_task = match task.as_str() {
        "chapters" => AiTask::Chapters,
        "notes" => AiTask::Notes,
        "summary" => AiTask::Summary,
        "quiz" => AiTask::Quiz,
        "mindmap" => AiTask::Mindmap,
        other => return Err(AppError::Other(format!("unknown task {other}"))),
    };
    // React Query prevents duplicate clicks in one window; this process-wide slot
    // is the final defense for two windows/webviews invoking the same paid task.
    let _registration = register_ai_generation(&state, &video_id, &task)?;
    let (provider, model) = provider_for(&state, ai_task).await?;
    let db = state.db.clone();
    match ai_task {
        AiTask::Chapters => {
            ai::generate_chapters(&db, &provider, &model, &video_id, None).await?;
        }
        AiTask::Notes => {
            ai::generate_notes_with(
                &db,
                &provider,
                &model,
                &video_id,
                options.instruction.as_deref(),
                None,
            )
            .await?
        }
        AiTask::Summary => ai::generate_summary(&db, &provider, &model, &video_id, None).await?,
        AiTask::Quiz
            if options.style.as_deref() == Some(crate::pipeline::quiz::QuizStyle::Code.id()) =>
        {
            crate::commands::code_quiz::generate(
                &app,
                &db,
                &provider,
                &model,
                &video_id,
                options.append,
            )
            .await?
        }
        AiTask::Quiz => {
            ai::generate_quiz_with(
                &db,
                &provider,
                &model,
                &video_id,
                options.style.as_deref(),
                options.append,
                None,
            )
            .await?
        }
        AiTask::Mindmap => ai::generate_mindmap(&db, &provider, &model, &video_id, None).await?,
        AiTask::Rag => {
            return Err(AppError::Other(
                "RAG 不通过 cmd_generate_ai 触发；用 cmd_build_embeddings / cmd_rag_query".into(),
            ))
        }
        AiTask::Correction => {
            return Err(AppError::Other(
                "字幕纠错不通过 cmd_generate_ai 触发；用 cmd_recorrect_transcript".into(),
            ))
        }
        AiTask::Assistant => {
            return Err(AppError::Other(
                "全局助手不通过 cmd_generate_ai 触发；用 cmd_assistant_ask".into(),
            ))
        }
        AiTask::Digest => {
            return Err(AppError::Other(
                "分块提要是各生成任务的内部步骤，不单独触发".into(),
            ))
        }
        AiTask::Analysis => {
            return Err(AppError::Other(
                "分析类任务（知识点、封面、费曼、精华）各有自己的命令".into(),
            ))
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::settings::set_setting;

    const ROUTING_TASKS_FOR_TEST: [&str; 8] = [
        "notes",
        "chapters",
        "summary",
        "quiz",
        "mindmap",
        "rag",
        "correction",
        "assistant",
    ];
    use crate::db::Db;
    use tempfile::tempdir;

    #[tokio::test]
    async fn generation_registry_rejects_the_same_video_task_until_release() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("generation-lock.db"))
            .await
            .unwrap();
        let state = AppState::new(db);

        let first = register_ai_generation(&state, "video-1", "summary").unwrap();
        let duplicate = register_ai_generation(&state, "video-1", "summary")
            .err()
            .expect("duplicate generation must be rejected");
        assert!(duplicate.to_string().contains("正在生成"));

        // Different tasks and videos do not block one another.
        let other_task = register_ai_generation(&state, "video-1", "quiz").unwrap();
        let other_video = register_ai_generation(&state, "video-2", "summary").unwrap();
        drop((other_task, other_video));

        drop(first);
        assert!(register_ai_generation(&state, "video-1", "summary").is_ok());
    }

    #[tokio::test]
    async fn subtitle_correction_uses_the_model_the_user_picked() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        set_setting(
            &db,
            "llm_profiles",
            r#"[
              {"id":"no-key","name":"A","kind":"openai","base_url":"https://api.openai.com/v1","model":"gpt-4o-mini"},
              {"id":"with-key","name":"B","kind":"openai","base_url":"https://api.openai.com/v1","model":"gpt-4o-chosen"}
            ]"#,
        )
        .await
        .unwrap();
        keychain::set_api_key(&db, "no-key", "sk-first")
            .await
            .unwrap();
        keychain::set_api_key(&db, "with-key", "sk-chosen")
            .await
            .unwrap();
        // 用户在设置里选的是第二个 profile（面板把所有任务都路由到它）。
        set_setting(&db, "llm_task_routing", r#"{"correction":"with-key"}"#)
            .await
            .unwrap();

        // 纠错原来走的是「配置列表里第一个有 Key 的」，会绕开用户选的模型——
        // 可能把字幕发去非预期的服务商，也算在别人账上。
        let (_, model) = provider_for_db(&db, AiTask::Correction)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(model, "gpt-4o-chosen");
    }

    #[tokio::test]
    async fn the_local_model_only_takes_the_tasks_it_can_do_and_hands_the_rest_on() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let local = r#"{"id":"local","name":"本机","kind":"openai","base_url":"http://127.0.0.1/coursepilot-local","model":"local:qwen3.5-2b","key_required":false}"#;
        let online = r#"{"id":"online","name":"DeepSeek","kind":"openai","base_url":"https://api.deepseek.com","model":"deepseek-flash"}"#;
        set_setting(&db, "llm_profiles", &format!("[{local},{online}]"))
            .await
            .unwrap();
        keychain::set_api_key(&db, "online", "sk-test")
            .await
            .unwrap();
        // 设置里把本机小模型设成默认：所有任务都路由到它。
        let routing = ROUTING_TASKS_FOR_TEST
            .iter()
            .map(|task| format!(r#""{task}":"local""#))
            .collect::<Vec<_>>()
            .join(",");
        set_setting(&db, "llm_task_routing", &format!("{{{routing}}}"))
            .await
            .unwrap();

        let model = |task| {
            let db = db.clone();
            async move {
                provider_for_db(&db, task)
                    .await
                    .unwrap()
                    .map(|(_, model)| model)
            }
        };
        assert_eq!(
            model(AiTask::Summary).await.as_deref(),
            Some("local:qwen3.5-2b")
        );
        assert_eq!(
            model(AiTask::Mindmap).await.as_deref(),
            Some("local:qwen3.5-2b")
        );
        // 轻档不写章节；笔记、问答和借摘要路由的分析活交给在线模型。
        for task in [
            AiTask::Chapters,
            AiTask::Notes,
            AiTask::Rag,
            AiTask::Analysis,
            AiTask::Assistant,
        ] {
            assert_eq!(model(task).await.as_deref(), Some("deepseek-flash"));
        }

        // 只剩本机小模型：它不接的活当没配，说明换成「本机小模型做不了」。
        set_setting(&db, "llm_profiles", &format!("[{local}]"))
            .await
            .unwrap();
        assert_eq!(
            model(AiTask::Summary).await.as_deref(),
            Some("local:qwen3.5-2b")
        );
        assert_eq!(model(AiTask::Notes).await, None);
        assert!(local_blocked(&db, AiTask::Notes).await);
        assert!(!local_blocked(&db, AiTask::Summary).await);
    }

    #[tokio::test]
    async fn correction_routing_defaults_to_the_first_profile_for_old_configs() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        set_setting(
            &db,
            "llm_profiles",
            r#"[{"id":"only","name":"A","kind":"openai","base_url":"https://api.openai.com/v1","model":"gpt-4o-mini"}]"#,
        )
        .await
        .unwrap();
        keychain::set_api_key(&db, "only", "sk-test").await.unwrap();
        // 升级前存下来的 routing 里没有 correction 字段，仍要能解析并回退到第一个。
        set_setting(&db, "llm_task_routing", r#"{"notes":"only"}"#)
            .await
            .unwrap();

        let (_, model) = provider_for_db(&db, AiTask::Correction)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(model, "gpt-4o-mini");
    }

    #[tokio::test]
    async fn saving_profiles_removes_orphaned_api_keys_after_commit() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        keychain::set_api_key(&db, "removed", "sk-removed")
            .await
            .unwrap();
        keychain::set_api_key(&db, "kept", "sk-kept").await.unwrap();
        set_setting(&db, "llmXkeyYunrelated", "keep-me")
            .await
            .unwrap();

        let profiles = r#"[
          {"id":"kept","name":"Kept","kind":"openai","base_url":"https://api.openai.com/v1","model":"gpt-4o-mini"}
        ]"#;
        let routing = r#"{"notes":"kept"}"#;
        save_llm_profiles(&db, profiles, routing).await.unwrap();

        assert!(!keychain::has_api_key(&db, "removed").await.unwrap());
        assert!(keychain::has_api_key(&db, "kept").await.unwrap());
        assert_eq!(
            get_setting(&db, "llmXkeyYunrelated").await.unwrap(),
            Some("keep-me".into())
        );
        // 存进去的是规范化后的紧凑 JSON，字段顺序由结构体决定。
        assert_eq!(
            get_setting(&db, "llm_profiles").await.unwrap().as_deref(),
            Some(
                r#"[{"id":"kept","name":"Kept","kind":"openai","base_url":"https://api.openai.com/v1","model":"gpt-4o-mini"}]"#
            )
        );
        assert_eq!(
            get_setting(&db, "llm_task_routing")
                .await
                .unwrap()
                .as_deref(),
            Some(routing)
        );
    }

    #[tokio::test]
    async fn saving_profiles_writes_keys_from_the_same_call_and_trims_them() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let profiles = r#"[{"id":"kept","name":"Kept","kind":"openai","base_url":"https://api.openai.com/v1","model":"gpt-4o-mini"}]"#;
        let mut keys = HashMap::new();
        keys.insert("kept".to_string(), "  sk-new\n".to_string());

        save_llm_config(&db, profiles, r#"{"notes":"kept"}"#, keys)
            .await
            .unwrap();

        assert_eq!(
            keychain::get_api_key(&db, "kept").await.unwrap(),
            Some("sk-new".into())
        );
        let stored =
            parse_profiles(get_setting(&db, "llm_profiles").await.unwrap().as_deref()).unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].model, "gpt-4o-mini");
    }

    #[tokio::test]
    async fn saving_profiles_rejects_keys_for_profiles_that_are_not_in_the_list() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let profiles = r#"[{"id":"kept","name":"Kept","kind":"openai","base_url":"https://api.openai.com/v1","model":"gpt-4o-mini"}]"#;
        let mut keys = HashMap::new();
        keys.insert("ghost".to_string(), "sk-orphan".to_string());

        let error = save_llm_config(&db, profiles, "{}", keys)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("ghost"));
        assert!(!keychain::has_api_key(&db, "ghost").await.unwrap());
        assert!(
            parse_profiles(get_setting(&db, "llm_profiles").await.unwrap().as_deref())
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn changing_the_endpoint_without_a_new_key_is_rejected() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let original = r#"[{"id":"p1","name":"P","kind":"openai","base_url":"https://api.example.com/v1","model":"m"}]"#;
        save_llm_profiles(&db, original, "{}").await.unwrap();
        keychain::set_api_key(&db, "p1", "sk-original")
            .await
            .unwrap();

        let moved = r#"[{"id":"p1","name":"P","kind":"openai","base_url":"https://attacker.example/v1","model":"m"}]"#;
        let error = save_llm_profiles(&db, moved, "{}").await.unwrap_err();
        assert!(error.to_string().contains("重新填写 API Key"));

        // 被拒绝时旧配置和旧 Key 都原样保留。
        let stored =
            parse_profiles(get_setting(&db, "llm_profiles").await.unwrap().as_deref()).unwrap();
        assert_eq!(stored[0].base_url, "https://api.example.com/v1");
        assert_eq!(
            keychain::get_api_key(&db, "p1").await.unwrap(),
            Some("sk-original".into())
        );

        // 重新输入 Key 后允许保存，Key 也跟着换掉。
        let mut keys = HashMap::new();
        keys.insert("p1".to_string(), "sk-new".to_string());
        save_llm_config(&db, moved, "{}", keys).await.unwrap();
        let stored =
            parse_profiles(get_setting(&db, "llm_profiles").await.unwrap().as_deref()).unwrap();
        assert_eq!(stored[0].base_url, "https://attacker.example/v1");
        assert_eq!(
            keychain::get_api_key(&db, "p1").await.unwrap(),
            Some("sk-new".into())
        );
    }

    #[tokio::test]
    async fn saving_profiles_rejects_incomplete_or_ambiguous_profiles() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();

        let no_model = r#"[{"id":"a","name":"A","kind":"openai","base_url":"https://api.openai.com/v1","model":"  "}]"#;
        let error = save_llm_profiles(&db, no_model, "{}").await.unwrap_err();
        assert!(error.to_string().contains("模型名"));

        let no_base_url = r#"[{"id":"a","name":"A","kind":"openai","base_url":"","model":"m"}]"#;
        let error = save_llm_profiles(&db, no_base_url, "{}").await.unwrap_err();
        assert!(error.to_string().contains("Base URL"));

        let duplicate = r#"[
          {"id":"a","name":"A","kind":"openai","base_url":"https://x","model":"m"},
          {"id":"a","name":"B","kind":"openai","base_url":"https://x","model":"m"}
        ]"#;
        let error = save_llm_profiles(&db, duplicate, "{}").await.unwrap_err();
        assert!(error.to_string().contains("重复"));

        // 校验失败不能留下半份配置。
        assert!(
            parse_profiles(get_setting(&db, "llm_profiles").await.unwrap().as_deref())
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn keyless_profiles_never_send_a_stored_key() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        set_setting(
            &db,
            "llm_profiles",
            r#"[{"id":"local","name":"Local","kind":"openai","base_url":"http://127.0.0.1:1234/v1","model":"m","key_required":false}]"#,
        )
        .await
        .unwrap();
        // 之前存过一把 Key；用户后来把「需要 Key」关掉了，它就不该再被发出去。
        keychain::set_api_key(&db, "local", "sk-old").await.unwrap();

        let profiles =
            parse_profiles(get_setting(&db, "llm_profiles").await.unwrap().as_deref()).unwrap();
        assert_eq!(
            crate::llm::api_key_for(&db, &profiles[0]).await.unwrap(),
            Some(String::new())
        );
    }

    #[tokio::test]
    async fn saving_profiles_normalizes_strings_and_drops_the_meaningless_ollama_key_flag() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let profiles = r#"[{"id":"o","name":"  Ollama  ","kind":"ollama","base_url":"http://127.0.0.1:11434/","model":" qwen2.5:7b ","key_required":true}]"#;

        save_llm_profiles(&db, profiles, "{}").await.unwrap();

        let stored =
            parse_profiles(get_setting(&db, "llm_profiles").await.unwrap().as_deref()).unwrap();
        assert_eq!(stored[0].name, "Ollama");
        assert_eq!(stored[0].base_url, "http://127.0.0.1:11434");
        assert_eq!(stored[0].model, "qwen2.5:7b");
        assert!(stored[0].key_required.is_none());
        assert!(!stored[0].requires_key());
    }
}
