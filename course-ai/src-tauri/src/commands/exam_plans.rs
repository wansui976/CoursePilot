//! 考试日：给一门课设个考试（名字 + 本地日期），学习面板的「考试倒数」按它排每天看几讲，
//! 课桌上的小黑板写「距期中考试 23 天」。一场考试也可以考几门课（考研数学：高数、线代、概率）。
//!
//! 存在 exam_plans 表，作为 ExamPlan 记录同步到其它设备（整条后写胜，同 AssistantSkill）。
//! 原来存在设置表的 `exam_plans` 键里，只在本机；迁移 0074 把旧数据搬了过来。

use crate::commands::courses::AppState;
use crate::commands::exam_syllabi;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{Sqlite, Transaction};
use tauri::State;

/// 「期中考试」「线代第二次小测」：够起名字，又放得进小黑板。
pub const NAME_MAX_CHARS: usize = 30;
/// 一台设备上最多存这么多（学期里的大小考试加起来也到不了）。
pub const MAX_PLANS: i64 = 200;
/// 一场考试最多考这么多门课。
pub const MAX_COURSES: usize = 8;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExamPlan {
    pub id: String,
    /// 考哪几门课，按选的先后；至少一门。
    pub course_ids: Vec<String>,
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

/// 去掉空的和重复的，留着先后。
fn distinct<'a>(course_ids: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut kept: Vec<String> = Vec::new();
    for id in course_ids {
        let id = id.trim();
        if !id.is_empty() && kept.iter().all(|one| one != id) {
            kept.push(id.to_string());
        }
    }
    kept
}

fn clean_courses(course_ids: &[String]) -> AppResult<Vec<String>> {
    let kept = distinct(course_ids.iter().map(String::as_str));
    if kept.is_empty() {
        return Err(AppError::Other("选一门课".into()));
    }
    if kept.len() > MAX_COURSES {
        return Err(AppError::Other(format!(
            "一场考试最多选 {MAX_COURSES} 门课"
        )));
    }
    Ok(kept)
}

/// 库里存成「第一门 + 其余几门」，读回来是一列。
fn joined(course_id: &str, more: &str) -> Vec<String> {
    let more: Vec<String> = serde_json::from_str(more).unwrap_or_default();
    distinct(std::iter::once(course_id).chain(more.iter().map(String::as_str)))
}

fn more_json(course_ids: &[String]) -> String {
    json!(course_ids.get(1..).unwrap_or_default()).to_string()
}

/// 按日期先后排（同一天按名字）：小黑板挑第一场没考的，学习面板也按这个顺序列。
pub async fn list_plans(db: &Db) -> AppResult<Vec<ExamPlan>> {
    let rows: Vec<(String, String, String, String, String)> = sqlx::query_as(
        "SELECT id, course_id, more_course_ids, name, exam_date
         FROM exam_plans ORDER BY exam_date, name, id",
    )
    .fetch_all(&db.pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, course_id, more, name, date)| ExamPlan {
            id,
            course_ids: joined(&course_id, &more),
            name,
            date,
        })
        .collect())
}

/// 这场考试考的课里现在还在的（id、名字），按选的先后。回收站里的、还没同步过来的不算；
/// 考试没了是空的。
pub async fn live_courses(db: &Db, exam_plan_id: &str) -> AppResult<Vec<(String, String)>> {
    let row: Option<(String, String)> =
        sqlx::query_as("SELECT course_id, more_course_ids FROM exam_plans WHERE id=?")
            .bind(exam_plan_id)
            .fetch_optional(&db.pool)
            .await?;
    let Some((course_id, more)) = row else {
        return Ok(Vec::new());
    };
    let mut live = Vec::new();
    for id in joined(&course_id, &more) {
        let name: Option<String> =
            sqlx::query_scalar("SELECT name FROM courses WHERE id=? AND deleted_at IS NULL")
                .bind(&id)
                .fetch_optional(&db.pool)
                .await?;
        live.extend(name.map(|name| (id, name)));
    }
    Ok(live)
}

/// 新建（id 为空）或改一条。
pub async fn save_plan(
    db: &Db,
    id: Option<&str>,
    course_ids: &[String],
    name: &str,
    date: &str,
) -> AppResult<ExamPlan> {
    let course_ids = clean_courses(course_ids)?;
    let name = clean_name(name)?;
    let date = clean_date(date)?;
    let id = id.map(str::trim).filter(|id| !id.is_empty());
    let now = chrono::Utc::now().timestamp_millis();
    let mut tx = db.begin_write().await?;
    let plan = match id {
        Some(id) => {
            let before: Option<(String, String)> =
                sqlx::query_as("SELECT course_id, more_course_ids FROM exam_plans WHERE id=?")
                    .bind(id)
                    .fetch_optional(&mut *tx)
                    .await?;
            let Some((first, more)) = before else {
                return Err(AppError::NotFound("这场考试已经被删掉了".into()));
            };
            let before = joined(&first, &more);
            if course_ids.iter().any(|id| !before.contains(id)) {
                exam_syllabi::courses_added(&mut tx, id, now).await?;
            }
            sqlx::query(
                "UPDATE exam_plans SET course_id=?, more_course_ids=?, name=?, exam_date=?, updated_at=?
                 WHERE id=?",
            )
            .bind(&course_ids[0])
            .bind(more_json(&course_ids))
            .bind(&name)
            .bind(&date)
            .bind(now)
            .bind(id)
            .execute(&mut *tx)
            .await?;
            ExamPlan {
                id: id.to_string(),
                course_ids,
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
                course_ids,
                name,
                date,
            };
            sqlx::query(
                "INSERT INTO exam_plans(id,course_id,more_course_ids,name,exam_date,created_at,updated_at)
                 VALUES (?,?,?,?,?,?,?)",
            )
            .bind(&plan.id)
            .bind(&plan.course_ids[0])
            .bind(more_json(&plan.course_ids))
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

/// 发给别的设备的样子。`courseID` 是第一门，只认一门课的老版本照样读得懂。
pub async fn synced_payload(
    tx: &mut Transaction<'_, Sqlite>,
    id: &str,
) -> AppResult<Option<Value>> {
    let row: Option<(String, String, String, String, i64)> = sqlx::query_as(
        "SELECT course_id, more_course_ids, name, exam_date, created_at FROM exam_plans WHERE id=?",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(|(course_id, more, name, date, created_at)| {
        json!({
            "examID": id, "courseID": course_id, "courseIDs": joined(&course_id, &more),
            "name": name, "date": date, "createdAt": created_at,
        })
    }))
}

/// 落一场收进来的考试：别的设备送来的同样不可信，按本机的规矩再校验一遍，不对就跳过（返回 false）。
/// 老版本不带 `courseIDs`：它只管得着第一门，本机记着的其余几门留着。
pub async fn apply_synced(
    tx: &mut Transaction<'_, Sqlite>,
    id: &str,
    payload: &Value,
    updated_at: i64,
) -> AppResult<bool> {
    let text = |key: &str| payload.get(key).and_then(Value::as_str);
    let (Some(first), Some(Ok(name)), Some(Ok(date))) = (
        text("courseID").filter(|id| !id.trim().is_empty()),
        text("name").map(clean_name),
        text("date").map(clean_date),
    ) else {
        return Ok(false);
    };
    let course_ids = match payload.get("courseIDs").and_then(Value::as_array) {
        Some(ids) => distinct(std::iter::once(first).chain(ids.iter().filter_map(Value::as_str))),
        None => {
            let more: Option<String> =
                sqlx::query_scalar("SELECT more_course_ids FROM exam_plans WHERE id=?")
                    .bind(id)
                    .fetch_optional(&mut **tx)
                    .await?;
            joined(first, more.as_deref().unwrap_or("[]"))
        }
    };
    let course_ids = &course_ids[..course_ids.len().min(MAX_COURSES)];
    sqlx::query(
        "INSERT INTO exam_plans(id,course_id,more_course_ids,name,exam_date,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET course_id=excluded.course_id,
           more_course_ids=excluded.more_course_ids, name=excluded.name,
           exam_date=excluded.exam_date, created_at=excluded.created_at, updated_at=excluded.updated_at",
    )
    .bind(id)
    .bind(&course_ids[0])
    .bind(more_json(course_ids))
    .bind(name)
    .bind(date)
    .bind(payload.get("createdAt").and_then(Value::as_i64).unwrap_or(0))
    .bind(updated_at)
    .execute(&mut **tx)
    .await?;
    Ok(true)
}

#[tauri::command]
pub async fn cmd_exam_plans(state: State<'_, AppState>) -> AppResult<Vec<ExamPlan>> {
    list_plans(&state.db).await
}

#[tauri::command]
pub async fn cmd_save_exam_plan(
    state: State<'_, AppState>,
    id: Option<String>,
    course_ids: Vec<String>,
    name: String,
    date: String,
) -> AppResult<ExamPlan> {
    save_plan(&state.db, id.as_deref(), &course_ids, &name, &date).await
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
        let finals = save_plan(&db, None, &["c1".into()], "期末考试", "2027-01-10")
            .await
            .unwrap();
        let midterm = save_plan(&db, None, &["c1".into()], "期中考试", "2026-11-20")
            .await
            .unwrap();
        let names: Vec<_> = list_plans(&db)
            .await
            .unwrap()
            .into_iter()
            .map(|plan| plan.name)
            .collect();
        assert_eq!(names, ["期中考试", "期末考试"]);

        let moved = save_plan(
            &db,
            Some(&finals.id),
            &["c2".into()],
            " 期末 ",
            "2027-01-12",
        )
        .await
        .unwrap();
        assert_eq!(
            (moved.course_ids.join(","), moved.name.as_str()),
            ("c2".to_string(), "期末")
        );
        delete_plan(&db, &midterm.id).await.unwrap();
        assert_eq!(list_plans(&db).await.unwrap(), vec![moved]);
        assert!(
            save_plan(&db, Some(&midterm.id), &["c1".into()], "x", "2027-01-01")
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn an_exam_can_cover_several_courses() {
        let db = fresh_db().await;
        let ids = |list: &[&str]| -> Vec<String> { list.iter().map(|id| id.to_string()).collect() };
        let picked = ids(&["c1", " c2 ", "", "c1", "c3"]);
        let plan = save_plan(&db, None, &picked, "考研数学", "2026-12-26")
            .await
            .unwrap();
        assert_eq!(plan.course_ids, ["c1", "c2", "c3"]);
        assert_eq!(list_plans(&db).await.unwrap(), vec![plan.clone()]);
        // 去掉第一门，后面的顶上来。
        let fewer = save_plan(
            &db,
            Some(&plan.id),
            &ids(&["c3", "c2"]),
            "数学",
            "2026-12-26",
        )
        .await
        .unwrap();
        assert_eq!(list_plans(&db).await.unwrap(), vec![fewer]);
        assert!(save_plan(&db, None, &ids(&[" "]), "x", "2026-12-26")
            .await
            .is_err());
        let many: Vec<String> = (0..=MAX_COURSES).map(|n| n.to_string()).collect();
        assert!(save_plan(&db, None, &many, "x", "2026-12-26")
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

    #[tokio::test]
    async fn synced_payloads_are_checked_again() {
        let db = fresh_db().await;
        let mut tx = db.pool.begin().await.unwrap();
        let mut land = async |payload: Value| -> bool {
            apply_synced(&mut tx, "e1", &payload, 9).await.unwrap()
        };
        assert!(!land(json!({"courseID":"c1","name":"期中","date":"下周"})).await);
        assert!(!land(json!({"courseID":" ","name":"期中","date":"2026-12-11"})).await);
        assert!(
            land(json!({"courseID":"c1","courseIDs":["c1","c2","c3"],"name":"期中","date":"2026-12-11"}))
                .await
        );
        // 只认一门课的老版本改了名字、换了第一门：其余几门留着。
        assert!(land(json!({"courseID":"c1","name":"期中考试","date":"2026-12-11"})).await);
        assert!(land(json!({"courseID":"c2","name":"期中考试","date":"2026-12-12"})).await);
        let payload = synced_payload(&mut tx, "e1").await.unwrap().unwrap();
        assert_eq!(payload["courseID"], "c2");
        assert_eq!(payload["courseIDs"], json!(["c2", "c3"]));
        assert_eq!(payload["date"], "2026-12-12");
    }
}
