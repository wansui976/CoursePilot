//! 复习和考试日程导出成日历文件（.ics）。
//!
//! 日历文本在前端拼（考试日和「每天看几讲」的算法都在前端，`lib/studyCalendar`）；
//! 后端只给两样东西：接下来每天要复习几张卡（按前端给的本地零点分天，夏令时也对），
//! 和把拼好的文本写到桌面选的位置或手机的应用目录（再交给系统分享）。

use crate::commands::courses::AppState;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use serde::Serialize;
use std::path::PathBuf;
use tauri::State;

/// 一天要复习的卡：一共几张，按课程分开（张数多的在前）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ForecastDay {
    pub total: i64,
    pub courses: Vec<CourseCount>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CourseCount {
    pub name: String,
    pub count: i64,
}

/// 最多排多少天（前端默认两周）。
const MAX_DAYS: usize = 62;

/// 按 `boundaries`（本地每天零点的时间戳，升序，n + 1 个）把到期的卡分进 n 天：
/// 第一天连已经过期的也算上。回收站里的卡不算。
pub async fn review_forecast(db: &Db, boundaries: &[i64]) -> AppResult<Vec<ForecastDay>> {
    if boundaries.len() < 2 {
        return Ok(Vec::new());
    }
    if boundaries.len() > MAX_DAYS + 1 || boundaries.windows(2).any(|w| w[0] >= w[1]) {
        return Err(AppError::Other("日期边界不对".into()));
    }
    let end = *boundaries.last().unwrap_or(&0);
    let rows: Vec<(i64, Option<String>)> = sqlx::query_as(
        "SELECT s.due_at, course.name
         FROM card_schedule s JOIN cards c ON c.id = s.card_id
         LEFT JOIN videos v ON v.id = c.video_id
         LEFT JOIN courses course ON course.id = COALESCE(v.course_id, c.course_id)
         WHERE s.due_at < ?
           AND (c.video_id IS NULL OR (v.id IS NOT NULL AND v.deleted_at IS NULL))
           AND (COALESCE(v.course_id, c.course_id) IS NULL
                OR (course.id IS NOT NULL AND course.deleted_at IS NULL))",
    )
    .bind(end)
    .fetch_all(&db.pool)
    .await?;

    let days = boundaries.len() - 1;
    let mut counts: Vec<std::collections::BTreeMap<String, i64>> = vec![Default::default(); days];
    for (due_at, course) in rows {
        // 第一天之前的（过期的）算进第一天。
        let day = boundaries[1..]
            .iter()
            .position(|&next| due_at < next)
            .unwrap_or(days - 1);
        *counts[day].entry(course.unwrap_or_default()).or_default() += 1;
    }
    Ok(counts
        .into_iter()
        .map(|by_course| {
            let mut courses: Vec<CourseCount> = by_course
                .into_iter()
                .map(|(name, count)| CourseCount { name, count })
                .collect();
            courses.sort_by(|a, b| b.count.cmp(&a.count).then(a.name.cmp(&b.name)));
            ForecastDay {
                total: courses.iter().map(|c| c.count).sum(),
                courses,
            }
        })
        .collect())
}

#[tauri::command]
pub async fn cmd_review_forecast(
    state: State<'_, AppState>,
    boundaries: Vec<i64>,
) -> AppResult<Vec<ForecastDay>> {
    review_forecast(&state.db, &boundaries).await
}

/// 日历文件名里不能有的字符换成下划线，补上 .ics。
fn calendar_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let cleaned = cleaned.trim().trim_end_matches(".ics").trim();
    let base = if cleaned.is_empty() {
        "CoursePilot"
    } else {
        cleaned
    };
    format!("{base}.ics")
}

/// 写日历文件。桌面给了 `dest`（存储对话框选的路径）就写那儿；手机不给，写进应用数据目录的
/// `exports/calendar/`，前端再交给系统分享。回写好的路径。
#[tauri::command]
pub async fn cmd_save_calendar_file(
    app: tauri::AppHandle,
    content: String,
    file_name: String,
    dest: Option<String>,
) -> AppResult<String> {
    use tauri::Manager as _;
    if !content.starts_with("BEGIN:VCALENDAR") {
        return Err(AppError::Other("不是日历文件".into()));
    }
    let out: PathBuf = match dest.filter(|d| !d.trim().is_empty()) {
        Some(dest) => {
            let mut path = PathBuf::from(dest);
            if path.extension().and_then(|e| e.to_str()) != Some("ics") {
                path.set_extension("ics");
            }
            path
        }
        None => {
            let dir = app
                .path()
                .app_data_dir()
                .map_err(|error| AppError::Config(format!("app_data_dir: {error}")))?
                .join("exports")
                .join("calendar");
            std::fs::create_dir_all(&dir)?;
            dir.join(calendar_file_name(&file_name))
        }
    };
    tokio::fs::write(&out, content.as_bytes()).await?;
    Ok(out.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    const DAY: i64 = 86_400_000;

    async fn card(db: &Db, id: &str, course: Option<&str>, due_at: i64) {
        sqlx::query(
            "INSERT INTO cards(id, course_id, kind, front, back, created_at)
             VALUES(?, ?, 'manual', ?, 'b', 0)",
        )
        .bind(id)
        .bind(course)
        .bind(id)
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO card_schedule(card_id, due_at, ease, interval_days, reps, lapses)
             VALUES(?, ?, 2.5, 0, 0, 0)",
        )
        .bind(id)
        .bind(due_at)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    async fn course(db: &Db, id: &str, name: &str, deleted: bool) {
        sqlx::query(
            "INSERT INTO courses(id, name, root_path, created_at, updated_at, deleted_at)
             VALUES(?, ?, ?, 0, 0, ?)",
        )
        .bind(id)
        .bind(name)
        .bind(format!("/tmp/{id}"))
        .bind(if deleted { Some(1_i64) } else { None })
        .execute(&db.pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn cards_are_counted_per_local_day_with_overdue_ones_today() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        course(&db, "ml", "机器学习导论", false).await;
        course(&db, "la", "线性代数", false).await;
        course(&db, "gone", "删掉的课", true).await;
        let today = 1_000 * DAY;
        card(&db, "overdue", Some("ml"), today - 3 * DAY).await;
        card(&db, "today", Some("la"), today + 5).await;
        card(&db, "today2", Some("ml"), today + DAY - 1).await;
        card(&db, "tomorrow", Some("ml"), today + DAY).await;
        card(&db, "later", Some("ml"), today + 9 * DAY).await;
        card(&db, "trashed", Some("gone"), today).await;

        let boundaries: Vec<i64> = (0..=3).map(|i| today + i * DAY).collect();
        let days = review_forecast(&db, &boundaries).await.unwrap();
        assert_eq!(days.len(), 3);
        assert_eq!(days[0].total, 3);
        assert_eq!(
            days[0].courses,
            vec![
                CourseCount {
                    name: "机器学习导论".into(),
                    count: 2
                },
                CourseCount {
                    name: "线性代数".into(),
                    count: 1
                },
            ]
        );
        assert_eq!(days[1].total, 1);
        assert_eq!(days[2].total, 0);
    }

    #[tokio::test]
    async fn bad_boundaries_are_refused() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        assert!(review_forecast(&db, &[]).await.unwrap().is_empty());
        assert!(review_forecast(&db, &[5, 3]).await.is_err());
        let too_many: Vec<i64> = (0..100).collect();
        assert!(review_forecast(&db, &too_many).await.is_err());
    }

    #[test]
    fn calendar_file_names_are_safe() {
        assert_eq!(
            calendar_file_name("CoursePilot 学习日程"),
            "CoursePilot 学习日程.ics"
        );
        assert_eq!(calendar_file_name("a/b:c.ics"), "a_b_c.ics");
        assert_eq!(calendar_file_name("  "), "CoursePilot.ics");
    }
}
