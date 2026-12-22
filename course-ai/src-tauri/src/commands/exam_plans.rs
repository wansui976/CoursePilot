//! 考试日：给一门课设个考试（名字 + 本地日期），学习面板的「考试倒数」按它排每天看几讲，
//! 课桌上的小黑板写「距期中考试 23 天」。
//!
//! 存在 exam_plans 表，作为 ExamPlan 记录同步到其它设备（整条后写胜，同 AssistantSkill）。
//! 原来存在设置表的 `exam_plans` 键里，只在本机；迁移 0074 把旧数据搬了过来。

use crate::commands::courses::AppState;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

/// 「期中考试」「线代第二次小测」：够起名字，又放得进小黑板。
pub const NAME_MAX_CHARS: usize = 30;
/// 一台设备上最多存这么多（学期里的大小考试加起来也到不了）。
pub const MAX_PLANS: i64 = 200;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExamPlan {
    pub id: String,
    pub course_id: String,
    pub name: String,
    /// 本地日期 YYYY-MM-DD。
    pub date: String,
}

pub fn clean_name(name: &str) -> AppResult<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::Other("给这场考试起个名字".into()));
    }
    if name.chars().count() > NAME_MAX_CHARS {
        return Err(AppError::Other(format!("名字最多 {NAME_MAX_CHARS} 个字")));
    }
    Ok(name.to_string())
}

/// 只认 YYYY-MM-DD 且是真实存在的日子（2 月 30 日这类不收）。
pub fn clean_date(date: &str) -> AppResult<String> {
    let date = date.trim();
    let shaped = date.len() == 10
        && date.bytes().enumerate().all(|(i, b)| {
            if i == 4 || i == 7 {
                b == b'-'
            } else {
                b.is_ascii_digit()
            }
        });
    if !shaped || chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_err() {
        return Err(AppError::Other("考试日期要写成 2027-01-10 这样".into()));
    }
    Ok(date.to_string())
}

fn clean_course(course_id: &str) -> AppResult<String> {
    let course_id = course_id.trim();
    if course_id.is_empty() {
        return Err(AppError::Other("选一门课".into()));
    }
    Ok(course_id.to_string())
}

/// 按日期先后排（同一天按名字）：小黑板挑第一场没考的，学习面板也按这个顺序列。
pub async fn list_plans(db: &Db) -> AppResult<Vec<ExamPlan>> {
    let rows: Vec<(String, String, String, String)> = sqlx::query_as(
        "SELECT id, course_id, name, exam_date FROM exam_plans ORDER BY exam_date, name, id",
    )
    .fetch_all(&db.pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, course_id, name, date)| ExamPlan {
            id,
            course_id,
            name,
            date,
        })
        .collect())
}

/// 新建（id 为空）或改一条。
pub async fn save_plan(
    db: &Db,
    id: Option<&str>,
    course_id: &str,
    name: &str,
    date: &str,
) -> AppResult<ExamPlan> {
    let course_id = clean_course(course_id)?;
    let name = clean_name(name)?;
    let date = clean_date(date)?;
    let id = id.map(str::trim).filter(|id| !id.is_empty());
    let now = chrono::Utc::now().timestamp_millis();
    let mut tx = db.begin_write().await?;
    let plan = match id {
        Some(id) => {
            let updated = sqlx::query(
                "UPDATE exam_plans SET course_id=?, name=?, exam_date=?, updated_at=? WHERE id=?",
            )
            .bind(&course_id)
            .bind(&name)
            .bind(&date)
            .bind(now)
            .bind(id)
            .execute(&mut *tx)
            .await?;
            if updated.rows_affected() == 0 {
                return Err(AppError::NotFound("这场考试已经被删掉了".into()));
            }
            ExamPlan {
                id: id.to_string(),
                course_id,
                name,
                date,
            }
        }
        None => {
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM exam_plans")
                .fetch_one(&mut *tx)
                .await?;
            if count >= MAX_PLANS {
                return Err(AppError::Other(format!("最多存 {MAX_PLANS} 场考试")));
            }
            let plan = ExamPlan {
                id: uuid::Uuid::new_v4().to_string(),
                course_id,
                name,
                date,
            };
            sqlx::query(
                "INSERT INTO exam_plans(id,course_id,name,exam_date,created_at,updated_at) VALUES (?,?,?,?,?,?)",
            )
            .bind(&plan.id)
            .bind(&plan.course_id)
            .bind(&plan.name)
            .bind(&plan.date)
            .bind(now)
            .bind(now)
            .execute(&mut *tx)
            .await?;
            plan
        }
    };
    tx.commit().await?;
    Ok(plan)
}

/// 考试删掉时它的考纲一起删（两张表的触发器各自排进出件箱）。
pub async fn delete_plan(db: &Db, id: &str) -> AppResult<()> {
    let mut tx = db.begin_write().await?;
    sqlx::query("DELETE FROM exam_plans WHERE id=?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM exam_syllabi WHERE exam_plan_id=?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

/// 同步收进来的考试：别的设备送来的同样不可信，按本机的规矩再校验一遍。
/// 返回（课程, 名字, 日期, 建立时间）。
pub fn validate_synced(payload: &Value) -> Option<(String, String, String, i64)> {
    let course_id = clean_course(payload.get("courseID")?.as_str()?).ok()?;
    let name = clean_name(payload.get("name")?.as_str()?).ok()?;
    let date = clean_date(payload.get("date")?.as_str()?).ok()?;
    let created_at = payload
        .get("createdAt")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    Some((course_id, name, date, created_at))
}

#[tauri::command]
pub async fn cmd_exam_plans(state: State<'_, AppState>) -> AppResult<Vec<ExamPlan>> {
    list_plans(&state.db).await
}

#[tauri::command]
pub async fn cmd_save_exam_plan(
    state: State<'_, AppState>,
    id: Option<String>,
    course_id: String,
    name: String,
    date: String,
) -> AppResult<ExamPlan> {
    save_plan(&state.db, id.as_deref(), &course_id, &name, &date).await
}

#[tauri::command]
pub async fn cmd_delete_exam_plan(state: State<'_, AppState>, id: String) -> AppResult<()> {
    delete_plan(&state.db, &id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    async fn fresh_db() -> Db {
        Db::connect_and_migrate(&crate::db::test_db_path("exam_plans"))
            .await
            .unwrap()
    }

    #[test]
    fn dates_must_be_real_days() {
        assert_eq!(clean_date(" 2027-01-10 ").unwrap(), "2027-01-10");
        assert!(clean_date("2027-02-30").is_err());
        assert!(clean_date("2027-1-10").is_err());
        assert!(clean_date("+027-01-10").is_err());
        assert!(clean_name("  ").is_err());
        assert!(clean_name(&"考".repeat(NAME_MAX_CHARS + 1)).is_err());
    }

    #[tokio::test]
    async fn create_edit_delete_round_trip_sorted_by_date() {
        let db = fresh_db().await;
        let finals = save_plan(&db, None, "c1", "期末考试", "2027-01-10")
            .await
            .unwrap();
        let midterm = save_plan(&db, None, "c1", "期中考试", "2026-11-20")
            .await
            .unwrap();
        let names: Vec<_> = list_plans(&db)
            .await
            .unwrap()
            .into_iter()
            .map(|plan| plan.name)
            .collect();
        assert_eq!(names, ["期中考试", "期末考试"]);

        let moved = save_plan(&db, Some(&finals.id), "c2", " 期末 ", "2027-01-12")
            .await
            .unwrap();
        assert_eq!(
            (moved.course_id.as_str(), moved.name.as_str()),
            ("c2", "期末")
        );
        delete_plan(&db, &midterm.id).await.unwrap();
        assert_eq!(list_plans(&db).await.unwrap(), vec![moved]);
        assert!(save_plan(&db, Some(&midterm.id), "c1", "x", "2027-01-01")
            .await
            .is_err());
    }

    #[tokio::test]
    async fn plans_move_over_from_the_old_setting() {
        let db = fresh_db().await;
        let old = r#"[{"id":"e1","courseId":"c1","name":"期中考试","date":"2026-12-11"},
                      {"id":"e2","courseId":"c1","name":"坏的","date":"下周"},
                      {"id":"e3","courseId":"c2","name":"期末考试","date":"2027-01-10"}]"#;
        sqlx::query("INSERT INTO settings(key,value) VALUES ('exam_plans',?)")
            .bind(old)
            .execute(&db.pool)
            .await
            .unwrap();
        // 再跑一遍迁移（建表、触发器都是 IF NOT EXISTS），模拟老用户升级。
        sqlx::raw_sql(include_str!("../../migrations/0074_exam_plans.sql"))
            .execute(&db.pool)
            .await
            .unwrap();
        let ids: Vec<_> = list_plans(&db)
            .await
            .unwrap()
            .into_iter()
            .map(|plan| plan.id)
            .collect();
        assert_eq!(ids, ["e1", "e3"]);
        let left: Option<String> =
            sqlx::query_scalar("SELECT value FROM settings WHERE key='exam_plans'")
                .fetch_optional(&db.pool)
                .await
                .unwrap();
        assert_eq!(left, None);
    }

    #[test]
    fn synced_payloads_are_checked_again() {
        let good = json!({"courseID":"c1","name":"期中","date":"2026-12-11","createdAt":5});
        assert_eq!(
            validate_synced(&good),
            Some(("c1".into(), "期中".into(), "2026-12-11".into(), 5))
        );
        let bad = json!({"courseID":"c1","name":"期中","date":"下周"});
        assert_eq!(validate_synced(&bad), None);
    }
}
