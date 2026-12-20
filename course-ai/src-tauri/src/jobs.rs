use crate::db::Db;
use crate::error::AppResult;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

// 流水线阶段顺序：探测黑边 → 抽音频 → 语音识别 → 提取课件 → 课件文字 → 章节 → 摘要 → 笔记 → 出题 → 脑图。
// 字幕之后的 AI 产物全部由流水线自动生成，用户无需手动点「生成」。
// 课件两步与音频/识别并行跑（一个啃视频画面、一个啃音轨），但都在 AI 步骤之前收口，
// 好让总结、出题这些看得到课件页上的板书文字。
// 「crop」排最前：课件提取要按裁完的几何降采样采样帧，黑边探测必须在它之前收口。
// 探测平时在导入后由后台任务完成，流水线里这一步通常只是确认缓存已就绪。
pub const STAGES: &[&str] = &[
    "crop",
    "audio",
    "asr",
    "slides",
    "slides_ocr",
    "chapters",
    "summary",
    "notes",
    "quiz",
    "mindmap",
];

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Job {
    pub id: String,
    pub video_id: String,
    pub stage: String,
    #[cfg_attr(
        test,
        ts(type = "\"pending\" | \"running\" | \"done\" | \"failed\" | \"canceled\"")
    )]
    pub status: String,
    pub progress: f64,
    pub message: Option<String>,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
}

pub async fn ensure_jobs(db: &Db, video_id: &str) -> AppResult<Vec<Job>> {
    let mut tx = db.begin_write().await?;
    let mut output = Vec::new();
    for stage in STAGES {
        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO processing_jobs(id,video_id,stage,status,progress)
             VALUES (?,?,?,?,?)
             ON CONFLICT(video_id,stage) DO NOTHING",
        )
        .bind(&id)
        .bind(video_id)
        .bind(stage)
        .bind("pending")
        .bind(0.0)
        .execute(&mut *tx)
        .await?;
        let job = sqlx::query_as("SELECT * FROM processing_jobs WHERE video_id=? AND stage=?")
            .bind(video_id)
            .bind(stage)
            .fetch_one(&mut *tx)
            .await?;
        output.push(job);
    }
    tx.commit().await?;
    Ok(output)
}

/// 只确保「黑边探测」这一行任务存在（导入后后台探测用）。
/// 与 [`ensure_jobs`] 不同：不建整条流水线的全部阶段，只建 crop 一个。
pub async fn ensure_crop_job(db: &Db, video_id: &str) -> AppResult<()> {
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO processing_jobs(id,video_id,stage,status,progress)
         VALUES (?,?,?,?,?)
         ON CONFLICT(video_id,stage) DO NOTHING",
    )
    .bind(&id)
    .bind(video_id)
    .bind("crop")
    .bind("pending")
    .bind(0.0)
    .execute(&db.pool)
    .await?;
    Ok(())
}

pub async fn start(db: &Db, job_id: &str) -> AppResult<()> {
    sqlx::query(
        "UPDATE processing_jobs
         SET status='running', progress=0.0, message=NULL, started_at=?, finished_at=NULL
         WHERE id=?",
    )
    .bind(Utc::now().timestamp_millis())
    .bind(job_id)
    .execute(&db.pool)
    .await?;
    Ok(())
}

pub async fn update_progress(
    db: &Db,
    job_id: &str,
    progress: f64,
    msg: Option<&str>,
) -> AppResult<()> {
    sqlx::query("UPDATE processing_jobs SET progress=?, message=? WHERE id=?")
        .bind(progress)
        .bind(msg)
        .bind(job_id)
        .execute(&db.pool)
        .await?;
    Ok(())
}

pub async fn finish(db: &Db, job_id: &str) -> AppResult<()> {
    sqlx::query("UPDATE processing_jobs SET status='done', progress=1.0, finished_at=? WHERE id=?")
        .bind(Utc::now().timestamp_millis())
        .bind(job_id)
        .execute(&db.pool)
        .await?;
    Ok(())
}

pub async fn fail(db: &Db, job_id: &str, err: &str) -> AppResult<()> {
    sqlx::query("UPDATE processing_jobs SET status='failed', message=?, finished_at=? WHERE id=?")
        .bind(err)
        .bind(Utc::now().timestamp_millis())
        .bind(job_id)
        .execute(&db.pool)
        .await?;
    Ok(())
}

/// 把某步放回「待做」：教材讲次导入时先标了「不需要」的看图那步，后来存进了图，要重新排上。
pub async fn reopen(db: &Db, job_id: &str) -> AppResult<()> {
    sqlx::query(
        "UPDATE processing_jobs
         SET status='pending', progress=0.0, message=NULL, started_at=NULL, finished_at=NULL
         WHERE id=?",
    )
    .bind(job_id)
    .execute(&db.pool)
    .await?;
    Ok(())
}

/// 跳过/取消某步（如未配置大模型）：用 canceled 而非 failed，避免红色报错与触发整条重试。
pub async fn cancel(db: &Db, job_id: &str, msg: &str) -> AppResult<()> {
    sqlx::query(
        "UPDATE processing_jobs SET status='canceled', message=?, finished_at=? WHERE id=?",
    )
    .bind(msg)
    .bind(Utc::now().timestamp_millis())
    .bind(job_id)
    .execute(&db.pool)
    .await?;
    Ok(())
}

pub async fn list_for_video(db: &Db, video_id: &str) -> AppResult<Vec<Job>> {
    Ok(
        sqlx::query_as("SELECT * FROM processing_jobs WHERE video_id=? ORDER BY stage")
            .bind(video_id)
            .fetch_all(&db.pool)
            .await?,
    )
}

#[derive(Serialize, Clone)]
pub struct JobEvent {
    pub video_id: String,
    pub job_id: String,
    pub stage: String,
    pub status: String,
    pub progress: f64,
    pub message: Option<String>,
}

pub fn emit_update(app: &AppHandle, event: JobEvent) {
    crate::keep_alive::report_job(&event.video_id, &event.stage, &event.status, event.progress);
    app.emit("job:update", event).ok();
}

#[tauri::command]
pub async fn cmd_list_jobs(
    state: tauri::State<'_, crate::commands::courses::AppState>,
    video_id: String,
) -> AppResult<Vec<Job>> {
    list_for_video(&state.db, &video_id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::courses::create_course;
    use crate::commands::videos::add_local_video;
    use tempfile::tempdir;

    #[tokio::test]
    async fn lifecycle_transitions() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("v.mp4");
        std::fs::write(&video_path, b"x").unwrap();
        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();

        let jobs = ensure_jobs(&db, &video.id).await.unwrap();
        assert_eq!(jobs.len(), STAGES.len());
        for job in &jobs {
            assert_eq!(job.status, "pending");
        }

        let audio = jobs.iter().find(|job| job.stage == "audio").unwrap();
        start(&db, &audio.id).await.unwrap();
        update_progress(&db, &audio.id, 0.5, Some("halfway"))
            .await
            .unwrap();
        finish(&db, &audio.id).await.unwrap();

        let after = list_for_video(&db, &video.id).await.unwrap();
        let after_audio = after.iter().find(|job| job.stage == "audio").unwrap();
        assert_eq!(after_audio.status, "done");
        assert!((after_audio.progress - 1.0).abs() < 1e-6);

        start(&db, &audio.id).await.unwrap();
        let restarted = list_for_video(&db, &video.id).await.unwrap();
        let restarted_audio = restarted.iter().find(|job| job.stage == "audio").unwrap();
        assert_eq!(restarted_audio.status, "running");
        assert_eq!(restarted_audio.finished_at, None);
        assert!(restarted_audio.progress < 1e-6);
    }

    #[tokio::test]
    async fn concurrent_ensure_jobs_reuses_one_row_per_stage() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("v.mp4");
        std::fs::write(&video_path, b"x").unwrap();
        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();

        let (first, second) =
            tokio::join!(ensure_jobs(&db, &video.id), ensure_jobs(&db, &video.id));
        let first = first.unwrap();
        let second = second.unwrap();

        assert_eq!(first.len(), STAGES.len());
        assert_eq!(second.len(), STAGES.len());
        for stage in STAGES {
            let first_id = &first.iter().find(|job| &job.stage == stage).unwrap().id;
            let second_id = &second.iter().find(|job| &job.stage == stage).unwrap().id;
            assert_eq!(first_id, second_id);
        }
        let row_count: (i64,) =
            sqlx::query_as("SELECT COUNT(*) FROM processing_jobs WHERE video_id=?")
                .bind(&video.id)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(row_count.0, STAGES.len() as i64);
    }

    #[tokio::test]
    async fn ensure_crop_job_creates_only_the_crop_stage() {
        // 导入后后台探测只建 crop 一行，不提前把整条流水线的阶段都排上。
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("v.mp4");
        std::fs::write(&video_path, b"x").unwrap();
        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();

        ensure_crop_job(&db, &video.id).await.unwrap();
        let jobs = list_for_video(&db, &video.id).await.unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].stage, "crop");

        // 幂等：再调一次不重复建行。
        ensure_crop_job(&db, &video.id).await.unwrap();
        assert_eq!(list_for_video(&db, &video.id).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn ensure_jobs_rolls_back_partial_initialization() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("v.mp4");
        std::fs::write(&video_path, b"x").unwrap();
        let video = add_local_video(&db, &course.id, video_path, None)
            .await
            .unwrap();
        sqlx::raw_sql(
            "CREATE TRIGGER reject_chapters
             BEFORE INSERT ON processing_jobs
             WHEN NEW.stage = 'chapters'
             BEGIN
               SELECT RAISE(ABORT, 'test failure');
             END;",
        )
        .execute(&db.pool)
        .await
        .unwrap();

        assert!(ensure_jobs(&db, &video.id).await.is_err());
        let row_count: (i64,) =
            sqlx::query_as("SELECT COUNT(*) FROM processing_jobs WHERE video_id=?")
                .bind(&video.id)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(row_count.0, 0);
    }
}
