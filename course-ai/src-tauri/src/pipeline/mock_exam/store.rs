//! 卷子和作答的读写。卷面、作答、批改都存成 JSON 列；这里负责来回转换和几条约束：
//! 交了卷的作答不能再改答案，同一张卷子同时只有一份没交的作答（重开就接着做）。

use super::{attempt_status, Answers, AttemptStatus, ExamPaper, ExamSpec, Grading, ItemKind};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ExamRecord {
    pub id: String,
    pub course_id: String,
    pub title: String,
    pub spec: ExamSpec,
    pub paper: ExamPaper,
    pub duration_min: i64,
    pub total_points: f64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct AttemptRecord {
    pub id: String,
    pub exam_id: String,
    pub started_at: i64,
    pub elapsed_ms: i64,
    pub answers: Answers,
    pub submitted_at: Option<i64>,
    pub grading: Option<Grading>,
    pub score: Option<f64>,
    pub status: AttemptStatus,
    pub updated_at: i64,
}

/// 卷子列表里的一行：卷名、题量、最近一次作答。
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ExamSummary {
    pub id: String,
    pub course_id: String,
    pub title: String,
    pub duration_min: i64,
    pub total_points: f64,
    pub created_at: i64,
    pub item_count: usize,
    /// 各大题：题型、几道。
    pub sections: Vec<(ItemKind, usize)>,
    pub spec: ExamSpec,
    pub attempts: usize,
    pub latest: Option<AttemptBrief>,
    pub best_score: Option<f64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct AttemptBrief {
    pub id: String,
    pub status: AttemptStatus,
    pub score: Option<f64>,
    pub started_at: i64,
    pub submitted_at: Option<i64>,
    pub elapsed_ms: i64,
}

/// 这门课历次交了卷的成绩（试卷分析里画走势）。
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct HistoryPoint {
    pub exam_id: String,
    pub attempt_id: String,
    pub title: String,
    pub submitted_at: i64,
    pub score: f64,
    pub max: f64,
}

type ExamRow = (String, String, String, String, String, i64, f64, i64, i64);

fn exam_from_row(row: ExamRow) -> AppResult<ExamRecord> {
    let (id, course_id, title, spec, paper, duration_min, total_points, created_at, updated_at) =
        row;
    Ok(ExamRecord {
        id,
        course_id,
        title,
        spec: serde_json::from_str(&spec)?,
        paper: serde_json::from_str(&paper)?,
        duration_min,
        total_points,
        created_at,
        updated_at,
    })
}

type AttemptRow = (
    String,
    String,
    i64,
    i64,
    String,
    Option<i64>,
    Option<String>,
    Option<f64>,
    i64,
);

fn attempt_from_row(row: AttemptRow) -> AppResult<AttemptRecord> {
    let (id, exam_id, started_at, elapsed_ms, answers, submitted_at, grading, score, updated_at) =
        row;
    // 作答是用户自己写的东西：解析不了也别整张卷子打不开，当没答。
    let answers: Answers = serde_json::from_str(&answers).unwrap_or_default();
    let grading: Option<Grading> = grading.and_then(|raw| serde_json::from_str(&raw).ok());
    Ok(AttemptRecord {
        status: attempt_status(submitted_at.is_some(), grading.as_ref()),
        id,
        exam_id,
        started_at,
        elapsed_ms,
        answers,
        submitted_at,
        grading,
        score,
        updated_at,
    })
}

const EXAM_COLUMNS: &str =
    "e.id, e.course_id, e.title, e.spec_json, e.paper_json, e.duration_min, e.total_points, e.created_at, e.updated_at";
const ATTEMPT_COLUMNS: &str =
    "a.id, a.exam_id, a.started_at, a.elapsed_ms, a.answers_json, a.submitted_at, a.grading_json, a.score, a.updated_at";

pub async fn insert_exam(db: &Db, exam: &ExamRecord) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO mock_exams(id,course_id,title,spec_json,paper_json,duration_min,total_points,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .bind(&exam.id)
    .bind(&exam.course_id)
    .bind(&exam.title)
    .bind(serde_json::to_string(&exam.spec)?)
    .bind(serde_json::to_string(&exam.paper)?)
    .bind(exam.duration_min)
    .bind(exam.total_points)
    .bind(exam.created_at)
    .bind(exam.updated_at)
    .execute(&db.pool)
    .await?;
    Ok(())
}

pub async fn load_exam(db: &Db, exam_id: &str) -> AppResult<ExamRecord> {
    let row: Option<ExamRow> = sqlx::query_as(&format!(
        "SELECT {EXAM_COLUMNS} FROM mock_exams e WHERE e.id=?"
    ))
    .bind(exam_id)
    .fetch_optional(&db.pool)
    .await?;
    exam_from_row(row.ok_or_else(|| AppError::NotFound(format!("mock exam {exam_id}")))?)
}

pub async fn rename_exam(db: &Db, exam_id: &str, title: &str) -> AppResult<()> {
    let title: String = title.trim().chars().take(60).collect();
    if title.is_empty() {
        return Err(AppError::Other("卷名不能为空".into()));
    }
    sqlx::query("UPDATE mock_exams SET title=?, updated_at=? WHERE id=?")
        .bind(&title)
        .bind(chrono::Utc::now().timestamp_millis())
        .bind(exam_id)
        .execute(&db.pool)
        .await?;
    Ok(())
}

pub async fn delete_exam(db: &Db, exam_id: &str) -> AppResult<()> {
    sqlx::query("DELETE FROM mock_exams WHERE id=?")
        .bind(exam_id)
        .execute(&db.pool)
        .await?;
    Ok(())
}

/// 一门课的卷子（课程在回收站里就不列），新出的在前。
pub async fn list_exams(db: &Db, course_id: &str) -> AppResult<Vec<ExamSummary>> {
    let rows: Vec<ExamRow> = sqlx::query_as(&format!(
        "SELECT {EXAM_COLUMNS} FROM mock_exams e JOIN courses c ON c.id=e.course_id
         WHERE e.course_id=? AND c.deleted_at IS NULL ORDER BY e.created_at DESC"
    ))
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        // 一张卷子坏了（别的版本写的、同步来的）不该让整个列表打不开：跳过它。
        let Ok(exam) = exam_from_row(row) else {
            continue;
        };
        let attempts = attempts_of(db, &exam.id).await?;
        out.push(summarize(&exam, &attempts));
    }
    Ok(out)
}

pub fn summarize(exam: &ExamRecord, attempts: &[AttemptRecord]) -> ExamSummary {
    let latest = attempts
        .iter()
        .max_by_key(|a| a.started_at)
        .map(|a| AttemptBrief {
            id: a.id.clone(),
            status: a.status,
            score: a.score,
            started_at: a.started_at,
            submitted_at: a.submitted_at,
            elapsed_ms: a.elapsed_ms,
        });
    let best_score = attempts
        .iter()
        .filter(|a| a.status == AttemptStatus::Graded)
        .filter_map(|a| a.score)
        .fold(None, |best: Option<f64>, s| {
            Some(best.map_or(s, |b| b.max(s)))
        });
    ExamSummary {
        id: exam.id.clone(),
        course_id: exam.course_id.clone(),
        title: exam.title.clone(),
        duration_min: exam.duration_min,
        total_points: exam.total_points,
        created_at: exam.created_at,
        item_count: exam.paper.items().count(),
        sections: exam
            .paper
            .sections
            .iter()
            .map(|s| (s.kind, s.items.len()))
            .collect(),
        spec: exam.spec.clone(),
        attempts: attempts.len(),
        latest,
        best_score,
    }
}

pub async fn attempts_of(db: &Db, exam_id: &str) -> AppResult<Vec<AttemptRecord>> {
    let rows: Vec<AttemptRow> = sqlx::query_as(&format!(
        "SELECT {ATTEMPT_COLUMNS} FROM mock_exam_attempts a WHERE a.exam_id=? ORDER BY a.started_at"
    ))
    .bind(exam_id)
    .fetch_all(&db.pool)
    .await?;
    rows.into_iter().map(attempt_from_row).collect()
}

pub async fn load_attempt(db: &Db, attempt_id: &str) -> AppResult<AttemptRecord> {
    let row: Option<AttemptRow> = sqlx::query_as(&format!(
        "SELECT {ATTEMPT_COLUMNS} FROM mock_exam_attempts a WHERE a.id=?"
    ))
    .bind(attempt_id)
    .fetch_optional(&db.pool)
    .await?;
    attempt_from_row(
        row.ok_or_else(|| AppError::NotFound(format!("mock exam attempt {attempt_id}")))?,
    )
}

/// 开始作答：有没交的就接着做，没有就新开一份。
pub async fn open_attempt(db: &Db, exam_id: &str, now: i64) -> AppResult<AttemptRecord> {
    // 卷子不在就别开（也顺带确认 id 对）。
    load_exam(db, exam_id).await?;
    let open: Option<String> = sqlx::query_scalar(
        "SELECT id FROM mock_exam_attempts WHERE exam_id=? AND submitted_at IS NULL
         ORDER BY started_at DESC LIMIT 1",
    )
    .bind(exam_id)
    .fetch_optional(&db.pool)
    .await?;
    if let Some(id) = open {
        return load_attempt(db, &id).await;
    }
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO mock_exam_attempts(id,exam_id,started_at,elapsed_ms,answers_json,updated_at)
         VALUES (?,?,?,0,'{}',?)",
    )
    .bind(&id)
    .bind(exam_id)
    .bind(now)
    .bind(now)
    .execute(&db.pool)
    .await?;
    load_attempt(db, &id).await
}

/// 一道题最多存多少字（防止粘进来一整本书把同步撑爆）。
const MAX_TEXT: usize = 4000;

/// 作答里的字数收一收：题目 key 只认卷子上有的，文字截到 [`MAX_TEXT`]，停留时间不为负。
pub fn sanitize_answers(paper: &ExamPaper, mut answers: Answers) -> Answers {
    answers.retain(|key, _| paper.item(key).is_some());
    for answer in answers.values_mut() {
        if let Some(text) = answer.text.as_mut() {
            if text.chars().count() > MAX_TEXT {
                *text = text.chars().take(MAX_TEXT).collect();
            }
        }
        if let Some(blanks) = answer.blanks.as_mut() {
            blanks.truncate(8);
            for blank in blanks.iter_mut() {
                if blank.chars().count() > 200 {
                    *blank = blank.chars().take(200).collect();
                }
            }
        }
        if let Some(choice) = answer.choice.as_mut() {
            choice.sort_unstable();
            choice.dedup();
            choice.truncate(12);
        }
        answer.ms = answer.ms.max(0);
    }
    answers
}

/// 自动保存作答。交了卷的不能再改。
pub async fn save_answers(
    db: &Db,
    attempt_id: &str,
    answers: Answers,
    elapsed_ms: i64,
    now: i64,
) -> AppResult<AttemptRecord> {
    let attempt = load_attempt(db, attempt_id).await?;
    if attempt.submitted_at.is_some() {
        return Err(AppError::Other("这份卷子已经交了，答案不能再改".into()));
    }
    let exam = load_exam(db, &attempt.exam_id).await?;
    let answers = sanitize_answers(&exam.paper, answers);
    sqlx::query(
        "UPDATE mock_exam_attempts SET answers_json=?, elapsed_ms=?, updated_at=?
         WHERE id=? AND submitted_at IS NULL",
    )
    .bind(serde_json::to_string(&answers)?)
    // 已用时间只增不减：两个窗口各自保存时，不让慢的那个把时间倒回去。
    .bind(elapsed_ms.max(attempt.elapsed_ms).max(0))
    .bind(now)
    .bind(attempt_id)
    .execute(&db.pool)
    .await?;
    load_attempt(db, attempt_id).await
}

/// 交卷：写下最终作答和初判结果（客观题已判、主观题待判）。只有没交过的能交。
pub async fn submit(
    db: &Db,
    attempt_id: &str,
    answers: &Answers,
    elapsed_ms: i64,
    grading: &Grading,
    now: i64,
) -> AppResult<()> {
    let score: f64 = grading.values().map(|g| g.score).sum();
    let updated = sqlx::query(
        "UPDATE mock_exam_attempts SET answers_json=?, elapsed_ms=MAX(elapsed_ms, ?), submitted_at=?,
           grading_json=?, score=?, updated_at=?
         WHERE id=? AND submitted_at IS NULL",
    )
    .bind(serde_json::to_string(answers)?)
    .bind(elapsed_ms.max(0))
    .bind(now)
    .bind(serde_json::to_string(grading)?)
    .bind(score)
    .bind(now)
    .bind(attempt_id)
    .execute(&db.pool)
    .await?
    .rows_affected();
    if updated == 0 {
        return Err(AppError::Other("这份卷子已经交过了".into()));
    }
    Ok(())
}

/// 更新批改结果（AI 批完一道、自己评了一道）。分数按批改结果重算。
pub async fn write_grading(
    db: &Db,
    attempt_id: &str,
    grading: &Grading,
    now: i64,
) -> AppResult<()> {
    let score: f64 = grading.values().map(|g| g.score).sum();
    sqlx::query(
        "UPDATE mock_exam_attempts SET grading_json=?, score=?, updated_at=?
         WHERE id=? AND submitted_at IS NOT NULL",
    )
    .bind(serde_json::to_string(grading)?)
    .bind(score)
    .bind(now)
    .bind(attempt_id)
    .execute(&db.pool)
    .await?;
    Ok(())
}

pub async fn delete_attempt(db: &Db, attempt_id: &str) -> AppResult<()> {
    sqlx::query("DELETE FROM mock_exam_attempts WHERE id=?")
        .bind(attempt_id)
        .execute(&db.pool)
        .await?;
    Ok(())
}

/// 这门课历次批完的成绩，按交卷先后。
pub async fn course_history(db: &Db, course_id: &str) -> AppResult<Vec<HistoryPoint>> {
    let rows: Vec<(String, String, String, i64, f64, f64, Option<String>)> = sqlx::query_as(
        "SELECT e.id, a.id, e.title, a.submitted_at, a.score, e.total_points, a.grading_json
         FROM mock_exam_attempts a JOIN mock_exams e ON e.id=a.exam_id
         WHERE e.course_id=? AND a.submitted_at IS NOT NULL AND a.score IS NOT NULL
         ORDER BY a.submitted_at",
    )
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?;
    Ok(rows
        .into_iter()
        .filter(|row| {
            let grading: Option<Grading> =
                row.6.as_deref().and_then(|g| serde_json::from_str(g).ok());
            attempt_status(true, grading.as_ref()) == AttemptStatus::Graded
        })
        .map(
            |(exam_id, attempt_id, title, submitted_at, score, max, _)| HistoryPoint {
                exam_id,
                attempt_id,
                title,
                submitted_at,
                score,
                max,
            },
        )
        .collect())
}

// ---------------------------------------------------------------- 多设备同步（记录类型 MockExam）

/// 同步过来的一张卷子（校验过）。
#[derive(Debug, Clone, PartialEq)]
pub struct SyncedExam {
    pub id: String,
    pub course_id: String,
    pub title: String,
    pub spec_json: String,
    pub paper_json: String,
    pub duration_min: i64,
    pub total_points: f64,
    pub created_at: i64,
    pub attempts: Vec<SyncedAttempt>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SyncedAttempt {
    pub id: String,
    pub started_at: i64,
    pub elapsed_ms: i64,
    pub answers_json: String,
    pub submitted_at: Option<i64>,
    pub grading_json: Option<String>,
    pub score: Option<f64>,
    pub updated_at: i64,
}

type Tx<'a, 'c> = &'a mut sqlx::Transaction<'c, sqlx::Sqlite>;

/// 出件：卷子和它的全部作答。卷子不在了返回 None（外发转成删除）。
pub async fn sync_payload(tx: Tx<'_, '_>, exam_id: &str) -> AppResult<Option<serde_json::Value>> {
    let row: Option<(String, String, String, String, i64, f64, i64)> = sqlx::query_as(
        "SELECT course_id, title, spec_json, paper_json, duration_min, total_points, created_at
         FROM mock_exams WHERE id=?",
    )
    .bind(exam_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((course_id, title, spec, paper, duration_min, total_points, created_at)) = row else {
        return Ok(None);
    };
    let attempts: Vec<AttemptRow> = sqlx::query_as(&format!(
        "SELECT {ATTEMPT_COLUMNS} FROM mock_exam_attempts a WHERE a.exam_id=? ORDER BY a.started_at, a.id"
    ))
    .bind(exam_id)
    .fetch_all(&mut **tx)
    .await?;
    let attempts: Vec<serde_json::Value> = attempts
        .into_iter()
        .map(
            |(id, _, started_at, elapsed_ms, answers, submitted_at, grading, score, updated_at)| {
                serde_json::json!({
                    "id": id,
                    "startedAt": started_at,
                    "elapsedMs": elapsed_ms,
                    "answers": answers,
                    "submittedAt": submitted_at,
                    "grading": grading,
                    "score": score,
                    "updatedAt": updated_at,
                })
            },
        )
        .collect();
    Ok(Some(serde_json::json!({
        "examID": exam_id,
        "courseID": course_id,
        "title": title,
        "spec": spec,
        "paper": paper,
        "durationMin": duration_min,
        "totalPoints": total_points,
        "createdAt": created_at,
        "attempts": attempts,
    })))
}

/// 收件前的校验：卷面、参数必须能解析；作答解析不了的当没答，批改解析不了的当没批。
pub fn validate_synced(exam_id: &str, payload: &serde_json::Value) -> Option<SyncedExam> {
    use serde_json::Value;
    let text = |key: &str| payload.get(key).and_then(Value::as_str).map(str::to_string);
    let course_id = text("courseID").filter(|s| !s.is_empty())?;
    let title: String = text("title")?.trim().chars().take(60).collect();
    if title.is_empty() || payload.get("examID").and_then(Value::as_str) != Some(exam_id) {
        return None;
    }
    let spec_json = text("spec")?;
    let paper_json = text("paper")?;
    serde_json::from_str::<ExamSpec>(&spec_json).ok()?;
    let paper: ExamPaper = serde_json::from_str(&paper_json).ok()?;
    let mut attempts = Vec::new();
    for attempt in payload
        .get("attempts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(id) = attempt
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let int = |key: &str| attempt.get(key).and_then(Value::as_i64);
        let answers: Answers = attempt
            .get("answers")
            .and_then(Value::as_str)
            .and_then(|raw| serde_json::from_str(raw).ok())
            .unwrap_or_default();
        let grading = attempt
            .get("grading")
            .and_then(Value::as_str)
            .filter(|raw| serde_json::from_str::<Grading>(raw).is_ok())
            .map(str::to_string);
        attempts.push(SyncedAttempt {
            id: id.to_string(),
            started_at: int("startedAt").unwrap_or(0),
            elapsed_ms: int("elapsedMs").unwrap_or(0).max(0),
            answers_json: serde_json::to_string(&sanitize_answers(&paper, answers)).ok()?,
            submitted_at: int("submittedAt"),
            score: grading
                .as_ref()
                .and(attempt.get("score").and_then(Value::as_f64)),
            grading_json: grading,
            updated_at: int("updatedAt").unwrap_or(0),
        });
    }
    Some(SyncedExam {
        id: exam_id.to_string(),
        course_id,
        title,
        duration_min: payload
            .get("durationMin")
            .and_then(Value::as_i64)
            .unwrap_or(60)
            .clamp(super::MIN_DURATION_MIN, super::MAX_DURATION_MIN),
        total_points: paper.total_points(),
        created_at: payload
            .get("createdAt")
            .and_then(Value::as_i64)
            .unwrap_or(0),
        spec_json,
        paper_json,
        attempts,
    })
}

/// 收件：整条替换（卷子原地更新，作答整份换掉）。调用方在同步的回声抑制事务里。
pub async fn replace_synced(tx: Tx<'_, '_>, exam: &SyncedExam, updated_at: i64) -> AppResult<()> {
    // 不能 INSERT OR REPLACE：那是先删后插，会把作答级联删掉再触发一遍。
    sqlx::query(
        "INSERT INTO mock_exams(id,course_id,title,spec_json,paper_json,duration_min,total_points,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET course_id=excluded.course_id, title=excluded.title,
           spec_json=excluded.spec_json, paper_json=excluded.paper_json, duration_min=excluded.duration_min,
           total_points=excluded.total_points, created_at=excluded.created_at, updated_at=excluded.updated_at",
    )
    .bind(&exam.id)
    .bind(&exam.course_id)
    .bind(&exam.title)
    .bind(&exam.spec_json)
    .bind(&exam.paper_json)
    .bind(exam.duration_min)
    .bind(exam.total_points)
    .bind(exam.created_at)
    .bind(updated_at)
    .execute(&mut **tx)
    .await?;
    sqlx::query("DELETE FROM mock_exam_attempts WHERE exam_id=?")
        .bind(&exam.id)
        .execute(&mut **tx)
        .await?;
    for a in &exam.attempts {
        sqlx::query(
            "INSERT INTO mock_exam_attempts(id,exam_id,started_at,elapsed_ms,answers_json,submitted_at,grading_json,score,updated_at)
             VALUES (?,?,?,?,?,?,?,?,?)
             ON CONFLICT(id) DO UPDATE SET exam_id=excluded.exam_id, started_at=excluded.started_at,
               elapsed_ms=excluded.elapsed_ms, answers_json=excluded.answers_json,
               submitted_at=excluded.submitted_at, grading_json=excluded.grading_json,
               score=excluded.score, updated_at=excluded.updated_at",
        )
        .bind(&a.id)
        .bind(&exam.id)
        .bind(a.started_at)
        .bind(a.elapsed_ms)
        .bind(&a.answers_json)
        .bind(a.submitted_at)
        .bind(&a.grading_json)
        .bind(a.score)
        .bind(a.updated_at)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

// ---------------------------------------------------------------- 给助手看的成绩单

fn minutes_text(ms: i64) -> String {
    format!("{} 分钟", (ms.max(0) as f64 / 60_000.0).round() as i64)
}

fn points_text(score: f64) -> String {
    if (score - score.round()).abs() < 1e-9 {
        format!("{}", score.round() as i64)
    } else {
        format!("{score:.1}")
    }
}

/// 一门课的模拟考成绩，写成给助手读的几行字。没做过模拟考返回 None。
pub async fn describe_for_assistant(
    db: &Db,
    course_id: &str,
    limit: usize,
) -> AppResult<Option<String>> {
    let exams = list_exams(db, course_id).await?;
    if exams.is_empty() {
        return Ok(None);
    }
    let mut lines = Vec::new();
    for (index, summary) in exams.iter().take(limit).enumerate() {
        let mut head = format!(
            "{}. {}（exam_id={}）：{} 题 · {} 分钟 · 满分 {}",
            index + 1,
            summary.title,
            summary.id,
            summary.item_count,
            summary.duration_min,
            points_text(summary.total_points)
        );
        if let Some(best) = summary.best_score {
            head.push_str(&format!(
                "；做过 {} 次，最好 {} 分",
                summary.attempts,
                points_text(best)
            ));
        }
        lines.push(head);
        let Some(latest) = &summary.latest else {
            lines.push("   还没做过。".into());
            continue;
        };
        lines.push(match latest.status {
            AttemptStatus::InProgress => format!(
                "   最近一次：还在做（已用 {}）",
                minutes_text(latest.elapsed_ms)
            ),
            AttemptStatus::Grading => "   最近一次：交了卷，主观题 AI 还在批".into(),
            AttemptStatus::NeedsSelf => format!(
                "   最近一次：客观题和已批的共 {} 分，还有主观题等用户自己对着要点评",
                points_text(latest.score.unwrap_or(0.0))
            ),
            AttemptStatus::Graded => format!(
                "   最近一次：{} 分，用时 {}",
                points_text(latest.score.unwrap_or(0.0)),
                minutes_text(latest.elapsed_ms)
            ),
        });
        // 丢分细节看最近一次批完的作答。
        let attempts = attempts_of(db, &summary.id).await?;
        let Some(graded) = attempts
            .iter()
            .rev()
            .find(|a| a.status == AttemptStatus::Graded)
        else {
            continue;
        };
        let exam = load_exam(db, &summary.id).await?;
        let report = super::report::build(&exam, graded, Vec::new());
        let mut lectures: Vec<&super::report::LectureScore> = report
            .lectures
            .iter()
            .filter(|l| !l.lost.is_empty())
            .collect();
        lectures.sort_by(|a, b| {
            (b.max - b.score)
                .partial_cmp(&(a.max - a.score))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        let lost: Vec<String> = lectures
            .iter()
            .take(3)
            .map(|l| {
                let numbers: Vec<String> = l
                    .lost
                    .iter()
                    .take(4)
                    .map(|i| i.number.to_string())
                    .collect();
                let at = l
                    .lost
                    .iter()
                    .find_map(|i| i.ms)
                    .map(|ms| format!("，出处 [{}]", crate::pipeline::rag::mmss(ms)))
                    .unwrap_or_default();
                format!(
                    "第 {} 讲《{}》丢 {} 分（第 {} 题{at}，video_id={}）",
                    l.index,
                    l.title,
                    points_text(super::round_half(l.max - l.score)),
                    numbers.join("、"),
                    l.video_id
                )
            })
            .collect();
        if !lost.is_empty() {
            lines.push(format!("   丢分最多：{}", lost.join("；")));
        }
        let weak: Vec<String> = report
            .concepts
            .iter()
            .filter(|c| c.max > 0.0 && c.score < c.max)
            .take(4)
            .map(|c| format!("{} {}%", c.name, (c.score / c.max * 100.0).round() as i64))
            .collect();
        if !weak.is_empty() {
            lines.push(format!("   得分率最低的知识点：{}", weak.join("、")));
        }
    }
    if exams.len() > limit {
        lines.push(format!(
            "（共 {} 张卷子，只列最近的 {limit} 张）",
            exams.len()
        ));
    }
    Ok(Some(lines.join("\n")))
}
