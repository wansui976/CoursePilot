//! 模拟考试的命令。
//!
//! 出卷可能要调好几次模型（给没题的讲补题、出综合题）：命令立即返回，进度和结果走
//! `mock-exam:<course_id>` 事件，同一门课同时只出一张。交卷时客观题当场判完返回；
//! 主观题在后台交给 AI 批，进度走 `mock-exam-grade:<attempt_id>` 事件，批完一道存一道。

use crate::commands::courses::AppState;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::profiles::AiTask;
use crate::llm::Provider;
use crate::pipeline::mock_exam::{
    assemble::{self, Preview},
    grading::{self, GradeProgress},
    report::{self, ExamReport},
    store::{self, AttemptRecord, ExamRecord, ExamSummary, HistoryPoint},
    Answers, ExamSpec, GradeStatus,
};
use serde::Serialize;
use tauri::{Emitter, State};

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum CreateEvent {
    Progress { progress: f64, label: String },
    Done { exam: ExamSummary },
    Error { message: String },
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum GradeEvent {
    Progress { progress: GradeProgress },
    Done { attempt: AttemptRecord },
    Error { message: String },
}

fn create_key(course_id: &str) -> String {
    format!("mock-exam:{course_id}")
}

fn grade_key(attempt_id: &str) -> String {
    format!("mock-exam-grade:{attempt_id}")
}

/// 出题、批改都走「练习题」任务的模型配置。没配返回 None。
async fn quiz_model(db: &Db) -> AppResult<Option<(Provider, String)>> {
    crate::commands::ai::provider_for_db(db, AiTask::Quiz).await
}

#[tauri::command]
pub async fn cmd_mock_exam_preview(
    state: State<'_, AppState>,
    course_id: String,
    spec: ExamSpec,
) -> AppResult<Preview> {
    // 配置坏了（Key 解不开之类）当没配：预览不该因此打不开。
    let ai = quiz_model(&state.db).await.ok().flatten().is_some();
    assemble::preview(
        &state.db,
        &course_id,
        &spec,
        ai,
        chrono::Utc::now().timestamp_millis(),
    )
    .await
}

#[tauri::command]
pub async fn cmd_mock_exam_creating(
    state: State<'_, AppState>,
    course_id: String,
) -> AppResult<bool> {
    Ok(state.is_running(&create_key(&course_id)))
}

#[tauri::command]
pub async fn cmd_mock_exam_create(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    course_id: String,
    spec: ExamSpec,
) -> AppResult<()> {
    let key = create_key(&course_id);
    let registration = state
        .register_task_if_free(&key)
        .ok_or_else(|| AppError::Other("这门课正在出卷".into()))?;
    let cancel = registration.cancel_token();
    let ai = if spec.ai_fill {
        quiz_model(&state.db).await?
    } else {
        None
    };
    let db = state.db.clone();
    tauri::async_runtime::spawn(async move {
        let _registration = registration;
        let event = key.clone();
        let emitter = app.clone();
        let progress = move |progress: f64, label: &str| {
            let _ = emitter.emit(
                &event,
                CreateEvent::Progress {
                    progress,
                    label: label.to_string(),
                },
            );
        };
        let result = crate::usage_log::scoped(
            crate::usage_log::UsageScope::course(&course_id),
            assemble::assemble(
                &db,
                ai.as_ref().map(|(p, m)| (p, m.as_str())),
                &course_id,
                spec,
                &cancel,
                &progress,
            ),
        )
        .await;
        let payload = match result {
            Ok(exam) => CreateEvent::Done {
                exam: store::summarize(&exam, &[]),
            },
            Err(error) => CreateEvent::Error {
                message: error.to_string(),
            },
        };
        let _ = app.emit(&key, payload);
    });
    Ok(())
}

#[tauri::command]
pub async fn cmd_mock_exam_cancel_create(
    state: State<'_, AppState>,
    course_id: String,
) -> AppResult<()> {
    state.cancel(&create_key(&course_id));
    Ok(())
}

#[tauri::command]
pub async fn cmd_mock_exam_list(
    state: State<'_, AppState>,
    course_id: String,
) -> AppResult<Vec<ExamSummary>> {
    store::list_exams(&state.db, &course_id).await
}

#[tauri::command]
pub async fn cmd_mock_exam_get(
    state: State<'_, AppState>,
    exam_id: String,
) -> AppResult<ExamRecord> {
    store::load_exam(&state.db, &exam_id).await
}

#[tauri::command]
pub async fn cmd_mock_exam_rename(
    state: State<'_, AppState>,
    exam_id: String,
    title: String,
) -> AppResult<()> {
    store::rename_exam(&state.db, &exam_id, &title).await
}

#[tauri::command]
pub async fn cmd_mock_exam_delete(state: State<'_, AppState>, exam_id: String) -> AppResult<()> {
    store::delete_exam(&state.db, &exam_id).await
}

#[tauri::command]
pub async fn cmd_mock_exam_attempts(
    state: State<'_, AppState>,
    exam_id: String,
) -> AppResult<Vec<AttemptRecord>> {
    store::attempts_of(&state.db, &exam_id).await
}

#[tauri::command]
pub async fn cmd_mock_exam_attempt(
    state: State<'_, AppState>,
    attempt_id: String,
) -> AppResult<AttemptRecord> {
    store::load_attempt(&state.db, &attempt_id).await
}

/// 开始作答：有没交的就接着做。
#[tauri::command]
pub async fn cmd_mock_exam_open(
    state: State<'_, AppState>,
    exam_id: String,
) -> AppResult<AttemptRecord> {
    store::open_attempt(&state.db, &exam_id, chrono::Utc::now().timestamp_millis()).await
}

/// 自动保存。只回保存时间：作答界面每隔几秒就存一次，不用把整份作答传回去。
#[tauri::command]
pub async fn cmd_mock_exam_save(
    state: State<'_, AppState>,
    attempt_id: String,
    answers: Answers,
    elapsed_ms: i64,
) -> AppResult<i64> {
    let now = chrono::Utc::now().timestamp_millis();
    let saved = store::save_answers(&state.db, &attempt_id, answers, elapsed_ms, now).await?;
    Ok(saved.updated_at)
}

#[tauri::command]
pub async fn cmd_mock_exam_delete_attempt(
    state: State<'_, AppState>,
    attempt_id: String,
) -> AppResult<()> {
    if state.is_running(&grade_key(&attempt_id)) {
        return Err(AppError::Other("这份卷子还在批改".into()));
    }
    store::delete_attempt(&state.db, &attempt_id).await
}

/// 交卷：客观题当场判、记进复习卡；有主观题就在后台交给 AI 批（没配模型就等自己评）。
#[tauri::command]
pub async fn cmd_mock_exam_submit(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    attempt_id: String,
    answers: Answers,
    elapsed_ms: i64,
) -> AppResult<AttemptRecord> {
    let ai = quiz_model(&state.db).await.ok().flatten();
    let now = chrono::Utc::now().timestamp_millis();
    let (exam, attempt) = grading::submit_attempt(
        &state.db,
        &attempt_id,
        answers,
        elapsed_ms,
        ai.is_some(),
        now,
    )
    .await?;
    if let Some((provider, model)) = ai {
        if attempt.status == crate::pipeline::mock_exam::AttemptStatus::Grading {
            spawn_grading(app, &state, &exam.course_id, &attempt_id, provider, model);
        }
    }
    Ok(attempt)
}

fn spawn_grading(
    app: tauri::AppHandle,
    state: &AppState,
    course_id: &str,
    attempt_id: &str,
    provider: Provider,
    model: String,
) -> bool {
    let key = grade_key(attempt_id);
    let Some(registration) = state.register_task_if_free(&key) else {
        return false;
    };
    let cancel = registration.cancel_token();
    let db = state.db.clone();
    let course_id = course_id.to_string();
    let attempt_id = attempt_id.to_string();
    tauri::async_runtime::spawn(async move {
        let _registration = registration;
        let event = key.clone();
        let emitter = app.clone();
        let mut on_progress = move |progress: GradeProgress| {
            let _ = emitter.emit(&event, GradeEvent::Progress { progress });
        };
        let result = crate::usage_log::scoped(
            crate::usage_log::UsageScope::course(&course_id),
            grading::grade_pending(
                &db,
                &provider,
                &model,
                &attempt_id,
                &cancel,
                &mut on_progress,
            ),
        )
        .await;
        let payload = match result {
            Ok(attempt) => GradeEvent::Done { attempt },
            Err(error) => GradeEvent::Error {
                message: error.to_string(),
            },
        };
        let _ = app.emit(&key, payload);
    });
    true
}

/// 接着批（上次批到一半关了程序），或者把 AI 没批成、转成自己评的题再交给 AI 批一次。
/// 返回是否起了批改。
#[tauri::command]
pub async fn cmd_mock_exam_grade(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    attempt_id: String,
    retry_failed: bool,
) -> AppResult<bool> {
    if state.is_running(&grade_key(&attempt_id)) {
        return Ok(true);
    }
    let db = &state.db;
    let attempt = store::load_attempt(db, &attempt_id).await?;
    let Some(mut grading) = attempt.grading else {
        return Err(AppError::Other("这份卷子还没交".into()));
    };
    let Some((provider, model)) = quiz_model(db).await? else {
        return Err(AppError::Config(
            "尚未配置可用的 LLM Profile / API Key（设置 → 大模型）".into(),
        ));
    };
    if retry_failed {
        let mut changed = false;
        for g in grading.values_mut() {
            // 只重批 AI 没批成的；用户已经自己评过的（有分、by=self 且没有 error）不动。
            if g.status == GradeStatus::NeedsSelf {
                g.status = GradeStatus::Pending;
                g.error = None;
                g.by = None;
                changed = true;
            }
        }
        if changed {
            store::write_grading(
                db,
                &attempt_id,
                &grading,
                chrono::Utc::now().timestamp_millis(),
            )
            .await?;
        }
    }
    if !grading.values().any(|g| g.status == GradeStatus::Pending) {
        return Ok(false);
    }
    let exam = store::load_exam(db, &attempt.exam_id).await?;
    Ok(spawn_grading(
        app,
        &state,
        &exam.course_id,
        &attempt_id,
        provider,
        model,
    ))
}

#[tauri::command]
pub async fn cmd_mock_exam_grading(
    state: State<'_, AppState>,
    attempt_id: String,
) -> AppResult<bool> {
    Ok(state.is_running(&grade_key(&attempt_id)))
}

#[tauri::command]
pub async fn cmd_mock_exam_cancel_grading(
    state: State<'_, AppState>,
    attempt_id: String,
) -> AppResult<()> {
    state.cancel(&grade_key(&attempt_id));
    Ok(())
}

/// 自己评一道主观题：勾答到的要点（按比例给分），或直接给分。
#[tauri::command]
pub async fn cmd_mock_exam_self_grade(
    state: State<'_, AppState>,
    attempt_id: String,
    key: String,
    hits: Option<Vec<bool>>,
    score: Option<f64>,
) -> AppResult<AttemptRecord> {
    let db = &state.db;
    let attempt = store::load_attempt(db, &attempt_id).await?;
    let Some(mut grading) = attempt.grading else {
        return Err(AppError::Other("这份卷子还没交".into()));
    };
    let exam = store::load_exam(db, &attempt.exam_id).await?;
    let item = exam
        .paper
        .item(&key)
        .ok_or_else(|| AppError::NotFound(format!("mock exam item {key}")))?;
    let previous = grading
        .get(&key)
        .cloned()
        .ok_or_else(|| AppError::NotFound(format!("mock exam grade {key}")))?;
    if previous.status == GradeStatus::Pending {
        return Err(AppError::Other("这道题 AI 还在批".into()));
    }
    let graded = grading::self_grade(item, &previous, hits, score)?;
    grading.insert(key, graded);
    let now = chrono::Utc::now().timestamp_millis();
    grading::apply_card_effects(db, &exam, &mut grading, now).await?;
    store::write_grading(db, &attempt_id, &grading, now).await?;
    store::load_attempt(db, &attempt_id).await
}

#[tauri::command]
pub async fn cmd_mock_exam_report(
    state: State<'_, AppState>,
    attempt_id: String,
) -> AppResult<ExamReport> {
    let db = &state.db;
    let attempt = store::load_attempt(db, &attempt_id).await?;
    let exam = store::load_exam(db, &attempt.exam_id).await?;
    let history = store::course_history(db, &exam.course_id).await?;
    Ok(report::build(&exam, &attempt, history))
}

#[tauri::command]
pub async fn cmd_mock_exam_history(
    state: State<'_, AppState>,
    course_id: String,
) -> AppResult<Vec<HistoryPoint>> {
    store::course_history(&state.db, &course_id).await
}

/// 「针对丢分再出一张」的出卷参数（出卷对话框里填好，用户还能改）。
#[tauri::command]
pub async fn cmd_mock_exam_followup_spec(
    state: State<'_, AppState>,
    attempt_id: String,
) -> AppResult<ExamSpec> {
    let db = &state.db;
    let attempt = store::load_attempt(db, &attempt_id).await?;
    let exam = store::load_exam(db, &attempt.exam_id).await?;
    let report = report::build(&exam, &attempt, Vec::new());
    Ok(report::followup_spec(&exam, &attempt_id, &report))
}
