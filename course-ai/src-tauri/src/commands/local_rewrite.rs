//! 换成在线模型后，提议把本机小模型写的章节、摘要、脑图重写一遍（设置 → 大模型 → 模型）。
//!
//! 哪份是本机小模型写的，看 `ai_artifact_sources.model`（迁移 0085，随内容同步）。以前的记录是空的，
//! 当作在线模型写的；用户自己改过的脑图也会清成空，不再提议、更不会被盖掉。
//!
//! 重写由用户点了才跑（不算后台任务），新的写好才换掉旧的；中途停下、有几讲没写成，
//! 剩下的还记着是本机写的，提议照旧在，再点就接着写。

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use futures_util::StreamExt;
use serde::Serialize;
use tauri::{Emitter, State};

use crate::commands::ai::{
    has_key, register_ai_generation, resolved_provider_for_db, route_past_local, ResolvedProvider,
};
use crate::commands::courses::AppState;
use crate::commands::settings::{get_setting, set_setting};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::local;
use crate::llm::profiles::{parse_profiles, parse_routing, resolve_profile, AiTask, LlmProfile};
use crate::pipeline::ai;

const TASK_ID: &str = "local-rewrite";
/// 进度事件：每写完一讲发一次。
const PROGRESS_EVENT: &str = "local-rewrite:progress";
/// 点「不用」的时刻：在这之前写的不再提；之后本机小模型又写了新的，再问。
const DISMISSED_KEY: &str = "local_rewrite_dismissed_at";
/// 一次写几讲。一讲里的三样挨着写，好蹭上同一份讲稿的前缀缓存。
const CONCURRENCY: usize = 2;

/// 本机小模型写得了的三样（见 `llm::local::supports`），按流水线的先后。
const ARTIFACTS: [(&str, AiTask); 3] = [
    ("chapters", AiTask::Chapters),
    ("summary", AiTask::Summary),
    ("mindmap", AiTask::Mindmap),
];

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct LocalRewriteCourse {
    pub id: String,
    pub name: String,
    /// 这门课里有几讲。
    #[cfg_attr(test, ts(type = "number"))]
    pub videos: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct LocalRewriteOffer {
    /// 会用哪份在线配置来写。
    pub profile_name: String,
    /// 一共几讲。
    #[cfg_attr(test, ts(type = "number"))]
    pub videos: usize,
    /// 讲数多的课在前。
    pub courses: Vec<LocalRewriteCourse>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct LocalRewriteReport {
    /// 写好了几讲。
    #[cfg_attr(test, ts(type = "number"))]
    pub rewritten: usize,
    /// 几讲没写成（旧的都还在）。
    #[cfg_attr(test, ts(type = "number"))]
    pub failed: usize,
    /// 没写成或提前停下的原因。用户自己停的不算。
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct LocalRewriteProgress {
    #[cfg_attr(test, ts(type = "number"))]
    pub done: usize,
    #[cfg_attr(test, ts(type = "number"))]
    pub total: usize,
    /// 刚写完的那一讲；开头那次没有。
    pub video_id: Option<String>,
}

/// 三样里现在归在线模型写、而且填了 Key 的，连同那份配置。还路由在本机小模型上的不在里面。
async fn online_artifacts(db: &Db) -> AppResult<Vec<(&'static str, LlmProfile)>> {
    let profiles = parse_profiles(get_setting(db, "llm_profiles").await?.as_deref())?;
    let routing = parse_routing(get_setting(db, "llm_task_routing").await?.as_deref())?;
    // 三样通常是同一份配置：钥匙串只查一次。
    let mut ready: HashMap<String, bool> = HashMap::new();
    let mut online = Vec::new();
    for (artifact, task) in ARTIFACTS {
        let Some(profile) = resolve_profile(&profiles, &routing, task)
            .and_then(|profile| route_past_local(&profiles, profile, task))
            .filter(|profile| !local::is_local_profile(profile))
        else {
            continue;
        };
        let usable = match ready.get(&profile.id) {
            Some(usable) => *usable,
            None => {
                let usable = has_key(db, &profile.id).await?;
                ready.insert(profile.id.clone(), usable);
                usable
            }
        };
        if usable {
            online.push((artifact, profile.clone()));
        }
    }
    Ok(online)
}

#[derive(Debug, Clone, sqlx::FromRow)]
struct LocalWritten {
    video_id: String,
    course_id: String,
    course_name: String,
    artifact: String,
}

/// 本机小模型写的、`since` 之后写的那些（回收站里的、没有文稿的不算）。
async fn local_written(
    db: &Db,
    course_id: Option<&str>,
    since: i64,
) -> AppResult<Vec<LocalWritten>> {
    Ok(sqlx::query_as(
        "SELECT v.id AS video_id, c.id AS course_id, c.name AS course_name, s.artifact
         FROM ai_artifact_sources s
         JOIN videos v ON v.id=s.video_id AND v.deleted_at IS NULL
         JOIN courses c ON c.id=v.course_id AND c.deleted_at IS NULL
         WHERE s.model LIKE 'local:%' AND s.generated_at>?
           AND (?2 IS NULL OR c.id=?2)
           AND EXISTS(SELECT 1 FROM transcripts t WHERE t.video_id=v.id)
         ORDER BY c.name, c.id, v.order_index, v.id",
    )
    .bind(since)
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?)
}

/// 这一样现在还是本机小模型写的吗：排队等着的时候可能已经重写过、改过，或者视频删了。
async fn still_local(db: &Db, video_id: &str, artifact: &str) -> AppResult<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM ai_artifact_sources s
           JOIN videos v ON v.id=s.video_id AND v.deleted_at IS NULL
           WHERE s.video_id=? AND s.artifact=? AND s.model LIKE 'local:%')",
    )
    .bind(video_id)
    .bind(artifact)
    .fetch_one(&db.pool)
    .await?)
}

/// 上次点「不用」是什么时候：在那之前写的不提，也不重写。
async fn dismissed_at(db: &Db) -> AppResult<i64> {
    Ok(get_setting(db, DISMISSED_KEY)
        .await?
        .and_then(|raw| raw.parse().ok())
        .unwrap_or(0))
}

/// 要不要提议、提议些什么；没有本机写的、没配在线模型、点过「不用」都是 `None`。
pub async fn offer(db: &Db) -> AppResult<Option<LocalRewriteOffer>> {
    let written = local_written(db, None, dismissed_at(db).await?).await?;
    if written.is_empty() {
        return Ok(None);
    }
    let online = online_artifacts(db).await?;
    let mut profile_name = None;
    let mut videos: BTreeMap<String, (String, String)> = BTreeMap::new();
    for row in written {
        let Some((_, profile)) = online.iter().find(|(name, _)| *name == row.artifact) else {
            continue;
        };
        profile_name.get_or_insert_with(|| profile.name.clone());
        videos.insert(row.video_id, (row.course_id, row.course_name));
    }
    let Some(profile_name) = profile_name else {
        return Ok(None);
    };
    let total = videos.len();
    let mut courses: Vec<LocalRewriteCourse> = Vec::new();
    for (id, name) in videos.into_values() {
        match courses.iter_mut().find(|course| course.id == id) {
            Some(course) => course.videos += 1,
            None => courses.push(LocalRewriteCourse {
                id,
                name,
                videos: 1,
            }),
        }
    }
    courses.sort_by(|a, b| b.videos.cmp(&a.videos).then_with(|| a.name.cmp(&b.name)));
    Ok(Some(LocalRewriteOffer {
        profile_name,
        videos: total,
        courses,
    }))
}

/// 要重写哪几讲：和提议里数的是同一批，点过「不用」的那些不动。
async fn targets(
    db: &Db,
    course_id: Option<&str>,
    providers: &HashMap<&'static str, ResolvedProvider>,
) -> AppResult<Vec<String>> {
    let mut video_ids: Vec<String> = Vec::new();
    for row in local_written(db, course_id, dismissed_at(db).await?).await? {
        if providers.contains_key(row.artifact.as_str()) && !video_ids.contains(&row.video_id) {
            video_ids.push(row.video_id);
        }
    }
    Ok(video_ids)
}

/// 一讲写完的结果。
enum Written {
    /// 至少写好了一样，没有失败的。
    Done,
    /// 轮到它时已经没有本机写的了，或者被提前停下，一样都没写。
    Skipped,
    Failed,
}

/// 一趟重写共用的东西。
struct Run<'a> {
    state: &'a AppState,
    providers: &'a HashMap<&'static str, ResolvedProvider>,
    /// 到预算、账号级错误：后面的都不用试了。
    halted: AtomicBool,
    /// 第一个原因：后面的多半是同一回事。
    error: Mutex<Option<String>>,
}

impl Run<'_> {
    fn note(&self, reason: String) {
        self.error.lock().unwrap().get_or_insert(reason);
    }

    fn halt(&self, reason: String) {
        // 停下来的原因比前面零星的失败要紧。
        if !self.halted.swap(true, Ordering::SeqCst) {
            *self.error.lock().unwrap() = Some(reason);
        }
    }

    async fn generate(&self, video_id: &str, artifact: &str) -> AppResult<()> {
        let Some(target) = self.providers.get(artifact) else {
            return Ok(());
        };
        let (db, provider, model) = (&self.state.db, &target.provider, target.model.as_str());
        match artifact {
            "chapters" => ai::generate_chapters(db, provider, model, video_id, None)
                .await
                .map(|_| ()),
            "summary" => ai::generate_summary(db, provider, model, video_id, None).await,
            _ => ai::generate_mindmap(db, provider, model, video_id, None).await,
        }
    }

    async fn rewrite_video(&self, video_id: &str) -> Written {
        if self.halted.load(Ordering::SeqCst) {
            return Written::Skipped;
        }
        if let Some(message) = crate::usage_log::over_budget_message(&self.state.db).await {
            self.halt(message);
            return Written::Skipped;
        }
        let mut wrote = false;
        let mut failed = false;
        for (artifact, _) in ARTIFACTS {
            if self.halted.load(Ordering::SeqCst) || !self.providers.contains_key(artifact) {
                continue;
            }
            match still_local(&self.state.db, video_id, artifact).await {
                Ok(true) => {}
                Ok(false) => continue,
                Err(error) => {
                    self.note(error.to_string());
                    failed = true;
                    continue;
                }
            }
            // 用户正好在面板里点了重新生成：那边写着，这边不重复花钱。
            let Ok(_registration) = register_ai_generation(self.state, video_id, artifact) else {
                continue;
            };
            match self.generate(video_id, artifact).await {
                Ok(()) => wrote = true,
                Err(error) => {
                    failed = true;
                    if error.is_account_failure() {
                        self.halt(error.to_string());
                    } else {
                        self.note(error.to_string());
                    }
                }
            }
        }
        match (failed, wrote) {
            (true, _) => Written::Failed,
            (false, true) => Written::Done,
            (false, false) => Written::Skipped,
        }
    }
}

/// 把这些讲里本机小模型写的重写一遍。`cancel` 一置位就停：正在写的请求直接断开，旧的还在。
async fn rewrite(
    state: &AppState,
    providers: &HashMap<&'static str, ResolvedProvider>,
    video_ids: &[String],
    cancel: &AtomicBool,
    on_progress: &mut (dyn FnMut(LocalRewriteProgress) + Send),
) -> AppResult<LocalRewriteReport> {
    let run = Run {
        state,
        providers,
        halted: AtomicBool::new(false),
        error: Mutex::new(None),
    };
    let total = video_ids.len();
    on_progress(LocalRewriteProgress {
        done: 0,
        total,
        video_id: None,
    });
    let mut report = LocalRewriteReport::default();
    {
        // 一讲一个 future 先排好，不用闭包现造：闭包借着引用时命令的 future 过不了 Send 检查。
        let run = &run;
        let mut jobs = Vec::with_capacity(total);
        for video_id in video_ids {
            let scope = crate::usage_log::UsageScope::video(video_id);
            jobs.push(async move {
                let written = crate::usage_log::scoped(scope, run.rewrite_video(video_id)).await;
                (video_id, written)
            });
        }
        let mut stream = futures_util::stream::iter(jobs).buffer_unordered(CONCURRENCY);
        let mut done = 0;
        loop {
            let next = tokio::select! {
                next = stream.next() => next,
                _ = canceled(cancel) => None,
            };
            let Some((video_id, written)) = next else {
                break;
            };
            match written {
                Written::Done => report.rewritten += 1,
                Written::Failed => report.failed += 1,
                Written::Skipped => {}
            }
            done += 1;
            on_progress(LocalRewriteProgress {
                done,
                total,
                video_id: Some(video_id.clone()),
            });
        }
    }
    report.error = run.error.into_inner().unwrap();
    // 一讲都没写成：当失败报，后台任务的提示才不会说「已完成」。
    if report.rewritten == 0 {
        if let Some(error) = report.error {
            return Err(AppError::Other(error));
        }
    }
    Ok(report)
}

async fn canceled(cancel: &AtomicBool) {
    while !cancel.load(Ordering::SeqCst) {
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

#[tauri::command]
pub async fn cmd_local_rewrite_offer(
    state: State<'_, AppState>,
) -> AppResult<Option<LocalRewriteOffer>> {
    offer(&state.db).await
}

/// 点了「不用」：现在这些不再提。
#[tauri::command]
pub async fn cmd_dismiss_local_rewrite(state: State<'_, AppState>) -> AppResult<()> {
    let now = chrono::Utc::now().timestamp_millis();
    set_setting(&state.db, DISMISSED_KEY, &now.to_string()).await
}

/// `course_id` 不给就是所有课程。离开设置也接着写，进度走 `local-rewrite:progress`。
#[tauri::command]
pub async fn cmd_rewrite_local_artifacts(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    course_id: Option<String>,
) -> AppResult<LocalRewriteReport> {
    let registration = state
        .register_task_if_free(TASK_ID)
        .ok_or_else(|| AppError::Conflict("正在重写本机小模型写的内容".into()))?;
    let cancel = registration.cancel_token();
    let mut providers = HashMap::new();
    for (artifact, _) in online_artifacts(&state.db).await? {
        let task = ARTIFACTS
            .iter()
            .find(|(name, _)| *name == artifact)
            .map(|(_, task)| *task);
        if let Some(task) = task {
            if let Some(resolved) = resolved_provider_for_db(&state.db, task).await? {
                providers.insert(artifact, resolved);
            }
        }
    }
    if providers.is_empty() {
        return Err(AppError::Config(
            "尚未配置可用的在线模型（设置 → 大模型）".into(),
        ));
    }
    let video_ids = targets(&state.db, course_id.as_deref(), &providers).await?;
    rewrite(&state, &providers, &video_ids, &cancel, &mut |progress| {
        let _ = app.emit(PROGRESS_EVENT, progress);
    })
    .await
}

#[tauri::command]
pub async fn cmd_cancel_local_rewrite(state: State<'_, AppState>) -> AppResult<()> {
    state.cancel(TASK_ID);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::courses::create_course;
    use crate::llm::Provider;
    use crate::pipeline::ai::{record_artifact_source, Fingerprint};

    const LOCAL_MODEL: &str = "local:qwen3.5-4b";

    async fn fresh() -> Db {
        Db::connect_and_migrate(&crate::db::test_db_path("local_rewrite"))
            .await
            .unwrap()
    }

    async fn course(db: &Db, name: &str) -> String {
        create_course(db, name.into(), "/tmp".into())
            .await
            .unwrap()
            .id
    }

    /// 一讲：有文稿，摘要、脑图各有一份，由 `model` 写的。
    async fn lecture(db: &Db, course_id: &str, id: &str, model: Option<&str>) {
        for sql in [
            "INSERT INTO videos(id,course_id,title,file_path,source_type,data_dir,order_index,processed_status,created_at)
             VALUES (?1,?2,?1,'','local','',0,'done',0)",
            "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) SELECT ?1,0,0,5000,'讲导数的定义' WHERE ?2<>''",
            "INSERT INTO summaries(video_id,content_md,generated_at) SELECT ?1,'旧摘要',1 WHERE ?2<>''",
            "INSERT INTO mindmaps(video_id,markmap_md,generated_at) SELECT ?1,'# 旧脑图',1 WHERE ?2<>''",
        ] {
            sqlx::query(sql)
                .bind(id)
                .bind(course_id)
                .execute(&db.pool)
                .await
                .unwrap();
        }
        for artifact in ["summary", "mindmap"] {
            record_artifact_source(db, id, artifact, &Fingerprint("fp".into()), model)
                .await
                .unwrap();
        }
    }

    /// 本机小模型和一份不用 Key 的在线配置，`default` 是默认模型。
    async fn configure(db: &Db, default: &str) {
        let profiles = format!(
            r#"[{{"id":"mini","name":"本机小模型","kind":"openai","base_url":"{}","model":"{LOCAL_MODEL}","key_required":false}},
                {{"id":"cloud","name":"DeepSeek","kind":"openai","base_url":"https://api.example.com/v1","model":"big","key_required":false}}]"#,
            local::LOCAL_BASE_URL
        );
        let routing: HashMap<&str, &str> = ["chapters", "summary", "mindmap"]
            .into_iter()
            .map(|task| (task, default))
            .collect();
        set_setting(db, "llm_profiles", &profiles).await.unwrap();
        set_setting(
            db,
            "llm_task_routing",
            &serde_json::to_string(&routing).unwrap(),
        )
        .await
        .unwrap();
    }

    fn providers(make: impl Fn() -> Provider) -> HashMap<&'static str, ResolvedProvider> {
        ["summary", "mindmap"]
            .into_iter()
            .map(|artifact| {
                (
                    artifact,
                    ResolvedProvider {
                        provider: make(),
                        model: "big".into(),
                        profile_id: "cloud".into(),
                    },
                )
            })
            .collect()
    }

    async fn summary(db: &Db, video_id: &str) -> String {
        sqlx::query_scalar("SELECT content_md FROM summaries WHERE video_id=?")
            .bind(video_id)
            .fetch_one(&db.pool)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn it_only_asks_once_an_online_model_would_write_what_the_local_one_wrote() {
        let db = fresh().await;
        let math = course(&db, "高等数学").await;
        let physics = course(&db, "大学物理").await;
        lecture(&db, &physics, "p1", Some(LOCAL_MODEL)).await;
        lecture(&db, &math, "m1", Some(LOCAL_MODEL)).await;
        lecture(&db, &math, "m2", Some("local:qwen3.5-2b")).await;
        // 在线模型写的、以前没记下是谁写的，都不提。
        lecture(&db, &math, "m3", Some("deepseek-chat")).await;
        lecture(&db, &math, "m4", None).await;
        // 回收站里的也不提。
        lecture(&db, &math, "m5", Some(LOCAL_MODEL)).await;
        sqlx::query("UPDATE videos SET deleted_at=1 WHERE id='m5'")
            .execute(&db.pool)
            .await
            .unwrap();

        assert_eq!(offer(&db).await.unwrap(), None, "一份配置都没有");
        configure(&db, "mini").await;
        assert_eq!(offer(&db).await.unwrap(), None, "默认还是本机小模型");
        configure(&db, "cloud").await;
        assert_eq!(
            offer(&db).await.unwrap(),
            Some(LocalRewriteOffer {
                profile_name: "DeepSeek".into(),
                videos: 3,
                courses: vec![
                    LocalRewriteCourse {
                        id: math.clone(),
                        name: "高等数学".into(),
                        videos: 2,
                    },
                    LocalRewriteCourse {
                        id: physics,
                        name: "大学物理".into(),
                        videos: 1,
                    },
                ],
            })
        );

        // 点了「不用」就不再提；之后本机小模型又写了新的，再问，只算新的。
        let now = chrono::Utc::now().timestamp_millis();
        set_setting(&db, DISMISSED_KEY, &now.to_string())
            .await
            .unwrap();
        assert_eq!(offer(&db).await.unwrap(), None);
        sqlx::query("UPDATE ai_artifact_sources SET generated_at=? WHERE video_id='m1'")
            .bind(now + 1)
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(offer(&db).await.unwrap().unwrap().videos, 1);
        // 点「重写」动的就是提议里数的那些，不带上点过「不用」的。
        let online = providers(|| Provider::Mock {
            canned: String::new(),
        });
        assert_eq!(targets(&db, None, &online).await.unwrap(), ["m1"]);
        assert_eq!(targets(&db, Some(&math), &online).await.unwrap(), ["m1"]);
        assert!(targets(&db, Some("别的课"), &online)
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn a_mindmap_the_user_edited_is_left_alone() {
        let db = fresh().await;
        let math = course(&db, "高等数学").await;
        lecture(&db, &math, "m1", Some(LOCAL_MODEL)).await;
        crate::commands::ai::save_mindmap(&db, "m1", "# 我改过的")
            .await
            .unwrap();
        assert!(!still_local(&db, "m1", "mindmap").await.unwrap());
        assert!(still_local(&db, "m1", "summary").await.unwrap());

        let state = AppState::new(db.clone());
        let report = rewrite(
            &state,
            &providers(|| Provider::Mock {
                canned: "# 新写的".into(),
            }),
            &["m1".to_string()],
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .unwrap();
        assert_eq!(report.rewritten, 1);
        assert_eq!(summary(&db, "m1").await, "# 新写的");
        let mindmap: String =
            sqlx::query_scalar("SELECT markmap_md FROM mindmaps WHERE video_id='m1'")
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(mindmap, "# 我改过的");
    }

    #[tokio::test]
    async fn rewriting_replaces_the_old_text_and_the_offer_goes_away() {
        let db = fresh().await;
        let math = course(&db, "高等数学").await;
        configure(&db, "cloud").await;
        for id in ["m1", "m2", "m3"] {
            lecture(&db, &math, id, Some(LOCAL_MODEL)).await;
        }
        let state = AppState::new(db.clone());
        let ids: Vec<String> = ["m1", "m2", "m3"].map(String::from).to_vec();
        let mut seen = Vec::new();
        let report = rewrite(
            &state,
            &providers(|| Provider::Mock {
                canned: "# 新写的".into(),
            }),
            &ids,
            &AtomicBool::new(false),
            &mut |progress| seen.push((progress.done, progress.total, progress.video_id)),
        )
        .await
        .unwrap();
        assert_eq!(
            report,
            LocalRewriteReport {
                rewritten: 3,
                failed: 0,
                error: None,
            }
        );
        assert_eq!(seen.first(), Some(&(0, 3, None)));
        assert_eq!(seen.len(), 4);
        assert_eq!(seen.last().map(|(done, ..)| *done), Some(3));
        for id in &ids {
            assert_eq!(summary(&db, id).await, "# 新写的");
        }
        assert_eq!(offer(&db).await.unwrap(), None, "现在都是在线模型写的了");
    }

    #[tokio::test]
    async fn a_failure_keeps_the_old_text_and_the_offer() {
        let db = fresh().await;
        let math = course(&db, "高等数学").await;
        configure(&db, "cloud").await;
        lecture(&db, &math, "m1", Some(LOCAL_MODEL)).await;
        let state = AppState::new(db.clone());
        let error = rewrite(
            &state,
            &providers(|| Provider::Failing {
                permanent: true,
                message: "接口不认这个模型".into(),
                calls: Default::default(),
            }),
            &["m1".to_string()],
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("接口不认这个模型"), "{error}");
        assert_eq!(summary(&db, "m1").await, "旧摘要");
        assert_eq!(offer(&db).await.unwrap().unwrap().videos, 1);
    }

    #[tokio::test]
    async fn over_budget_or_stopped_writes_nothing() {
        let db = fresh().await;
        let math = course(&db, "高等数学").await;
        lecture(&db, &math, "m1", Some(LOCAL_MODEL)).await;
        lecture(&db, &math, "m2", Some(LOCAL_MODEL)).await;
        let state = AppState::new(db.clone());
        let ids = ["m1".to_string(), "m2".to_string()];
        let mock = || Provider::Mock {
            canned: "# 新写的".into(),
        };

        // 已经点了停止：安安静静停下，不算失败。
        let report = rewrite(
            &state,
            &providers(mock),
            &ids,
            &AtomicBool::new(true),
            &mut |_| {},
        )
        .await;
        assert!(report.unwrap().error.is_none());

        set_setting(&db, crate::usage_log::BUDGET_SETTING, "0.01")
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO llm_usage(at,label,model,prompt_tokens,cached_tokens,completion_tokens,reasoning_tokens,cost_usd)
             VALUES (?,'notes','big',1,0,1,0,5.0)",
        )
        .bind(chrono::Utc::now().timestamp_millis())
        .execute(&db.pool)
        .await
        .unwrap();
        let error = rewrite(
            &state,
            &providers(mock),
            &["m2".to_string()],
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("预算"), "{error}");
        assert_eq!(summary(&db, "m2").await, "旧摘要");
    }

    #[tokio::test]
    async fn something_already_being_regenerated_is_not_paid_for_twice() {
        let db = fresh().await;
        let math = course(&db, "高等数学").await;
        lecture(&db, &math, "m1", Some(LOCAL_MODEL)).await;
        let state = AppState::new(db.clone());
        let _panel = register_ai_generation(&state, "m1", "summary").unwrap();
        rewrite(
            &state,
            &providers(|| Provider::Mock {
                canned: "# 新写的".into(),
            }),
            &["m1".to_string()],
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
        .unwrap();
        assert_eq!(summary(&db, "m1").await, "旧摘要");
        assert!(!still_local(&db, "m1", "mindmap").await.unwrap());
    }
}
