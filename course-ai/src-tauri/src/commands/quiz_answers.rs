//! 练习题作答记录：答题前标的把握（有把握 / 不太确定 / 猜的）和判下来的对错。
//!
//! - 答错、只答对一部分、猜对了的题收进错题本：按题干认出这道题，做成（或找回）它的
//!   测验卡，记一次「重来」。猜对不算会了——下次未必还猜得对。
//! - 每次作答记一条 `study_events`（kind = `quiz`），随学习事件一起多设备同步；
//!   学习面板拿它比「觉得有把握的题答对了几成」，知识点的掌握依据拿它数猜对的题。

use crate::commands::courses::AppState;
use crate::commands::srs::{
    concept_for_card, course_occurrences_by_video, occ_for, quiz_card_id, review_card,
    upsert_quiz_card,
};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use tauri::State;

pub const QUIZ_EVENT_KIND: &str = "quiz";

/// 答题前能标的三档把握，按这个顺序展示。
pub const CONFIDENCES: [&str; 3] = ["sure", "unsure", "guess"];

pub(crate) const OUTCOMES: [&str; 3] = ["correct", "partial", "wrong"];

/// 同一道题十分钟内已经记过一次「重来」（重做这一套）就不再记：错题本里已经有它，
/// 再记只会把遗忘次数刷高。
const SAME_SESSION_MS: i64 = 10 * 60 * 1000;

#[derive(Debug, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct QuizAnswerRecorded {
    /// 这道题收进了错题本。
    pub mistake: bool,
}

/// 作答时自报的把握（只用来生成前端类型）。
#[cfg(test)]
#[derive(ts_rs::TS, serde::Serialize)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum QuizConfidence {
    Sure,
    Unsure,
    Guess,
}

/// 一档把握下答过几题、答对几题、对一部分几题。
#[derive(Debug, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CalibrationRow {
    #[cfg_attr(test, ts(as = "QuizConfidence"))]
    pub confidence: String,
    pub answered: i64,
    pub correct: i64,
    pub partial: i64,
}

/// 一个知识点下猜对的题、有把握却没答对的题（按题去重），和错题变式做过几道、做对几道。
#[derive(Debug, Default, PartialEq)]
pub struct QuizEvidence {
    pub guessed_right: i64,
    pub sure_wrong: i64,
    pub variants: i64,
    pub variants_right: i64,
}

/// 作答内容最多记这么多字：给错题变式看「当时想错在哪」用，够认出选了什么、填了什么。
const MAX_ANSWER_CHARS: usize = 200;

/// 记进学习事件的作答内容：去掉首尾空白、截短，空的不记。
pub(crate) fn clip_answer(answer: Option<&str>) -> Option<String> {
    answer
        .map(|text| {
            text.trim()
                .chars()
                .take(MAX_ANSWER_CHARS)
                .collect::<String>()
        })
        .filter(|text| !text.is_empty())
}

fn same_stem(a: &str, b: &str) -> bool {
    a.split_whitespace().eq(b.split_whitespace())
}

/// 记一次作答。题干按空白归一在这讲的题库里找；找不到（题库刚重新出过）就只记事件，
/// 不收错题本。
pub async fn record_quiz_answer(
    db: &Db,
    video_id: &str,
    stem: &str,
    outcome: &str,
    confidence: Option<&str>,
    answer: Option<&str>,
    now: i64,
) -> AppResult<QuizAnswerRecorded> {
    if !OUTCOMES.contains(&outcome) {
        return Err(AppError::Other(format!("unknown quiz outcome: {outcome}")));
    }
    if let Some(level) = confidence {
        if !CONFIDENCES.contains(&level) {
            return Err(AppError::Other(format!("unknown confidence: {level}")));
        }
    }
    let row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT v.course_id, q.questions_json
         FROM videos v LEFT JOIN quizzes q ON q.video_id = v.id
         WHERE v.id = ? AND v.deleted_at IS NULL",
    )
    .bind(video_id)
    .fetch_optional(&db.pool)
    .await?;
    let Some((course_id, questions_json)) = row else {
        return Err(AppError::NotFound(format!("video {video_id}")));
    };
    let questions: Vec<Value> = questions_json
        .as_deref()
        .and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or_default();
    let found = questions.iter().enumerate().find(|(_, question)| {
        question
            .get("stem")
            .and_then(Value::as_str)
            .is_some_and(|known| same_stem(known, stem))
    });
    let ref_ms = found.and_then(|(_, question)| question.get("ref_ms").and_then(Value::as_i64));
    let card_id = quiz_card_id(video_id, stem);

    let wants_mistake = outcome != "correct" || confidence == Some("guess");
    let mut mistake = false;
    if let (true, Some((index, question))) = (wants_mistake, found) {
        let mut tx = db.begin_write().await?;
        upsert_quiz_card(
            &mut tx,
            video_id,
            course_id.as_deref(),
            index,
            question,
            now,
        )
        .await?;
        tx.commit().await?;
        let recent: Option<(Option<i64>, i64)> =
            sqlx::query_as("SELECT last_reviewed, lapses FROM card_schedule WHERE card_id=?")
                .bind(&card_id)
                .fetch_optional(&db.pool)
                .await?;
        let just_failed = matches!(
            recent,
            Some((Some(last), lapses)) if lapses > 0 && now - last < SAME_SESSION_MS
        );
        if !just_failed {
            review_card(db, &card_id, 1, now).await?;
        }
        mistake = true;
    }

    let meta = json!({
        "cardId": card_id,
        "outcome": outcome,
        "confidence": confidence,
        "refMs": ref_ms,
        "answer": clip_answer(answer),
    });
    sqlx::query(
        "INSERT INTO study_events(kind,course_id,video_id,ts,duration_ms,meta_json,event_id)
         VALUES (?,?,?,?,0,?,?)",
    )
    .bind(QUIZ_EVENT_KIND)
    .bind(&course_id)
    .bind(video_id)
    .bind(now)
    .bind(meta.to_string())
    .bind(uuid::Uuid::new_v4().to_string())
    .execute(&db.pool)
    .await?;
    Ok(QuizAnswerRecorded { mistake })
}

/// 读出作答事件：（视频, meta）。`course_id` 给了就只要这门课的。
async fn quiz_events(db: &Db, course_id: Option<&str>) -> AppResult<Vec<(Option<String>, Value)>> {
    let rows: Vec<(Option<String>, String)> = sqlx::query_as(
        "SELECT video_id, meta_json FROM study_events
         WHERE kind = ? AND (? IS NULL OR course_id = ?)
         ORDER BY ts",
    )
    .bind(QUIZ_EVENT_KIND)
    .bind(course_id)
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(video_id, meta)| Some((video_id, serde_json::from_str(&meta).ok()?)))
        .collect())
}

/// 每档把握下答对了几成。没标把握的作答不算；三档总按固定顺序给出，没答过的是 0。
pub async fn quiz_calibration(db: &Db, course_id: Option<&str>) -> AppResult<Vec<CalibrationRow>> {
    let mut rows: Vec<CalibrationRow> = CONFIDENCES
        .iter()
        .map(|level| CalibrationRow {
            confidence: (*level).to_string(),
            answered: 0,
            correct: 0,
            partial: 0,
        })
        .collect();
    for (_, meta) in quiz_events(db, course_id).await? {
        let Some(level) = meta.get("confidence").and_then(Value::as_str) else {
            continue;
        };
        let Some(row) = rows.iter_mut().find(|row| row.confidence == level) else {
            continue;
        };
        row.answered += 1;
        match meta.get("outcome").and_then(Value::as_str) {
            Some("correct") => row.correct += 1,
            Some("partial") => row.partial += 1,
            _ => {}
        }
    }
    Ok(rows)
}

/// 按知识点数猜对的题和有把握却没答对的题。题按出处时间归到知识点（和复习卡同一条规则），
/// 同一道题答过几次只数一次。
pub(crate) async fn quiz_evidence_by_concept(
    db: &Db,
    course_id: &str,
) -> AppResult<HashMap<String, QuizEvidence>> {
    let by_video = course_occurrences_by_video(db, course_id).await?;
    let mut guessed: HashMap<String, HashSet<String>> = HashMap::new();
    let mut sure_wrong: HashMap<String, HashSet<String>> = HashMap::new();
    let mut out: HashMap<String, QuizEvidence> = HashMap::new();
    for (video_id, meta) in quiz_events(db, Some(course_id)).await? {
        let ref_ms = meta.get("refMs").and_then(Value::as_i64);
        let Some(concept_id) = concept_for_card(ref_ms, occ_for(&by_video, video_id.as_deref()))
        else {
            continue;
        };
        let card = meta
            .get("cardId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let outcome = meta.get("outcome").and_then(Value::as_str);
        if meta.get("variantOf").and_then(Value::as_str).is_some() {
            let row = out.entry(concept_id.clone()).or_default();
            row.variants += 1;
            row.variants_right += i64::from(outcome == Some("correct"));
        }
        match meta.get("confidence").and_then(Value::as_str) {
            Some("guess") if outcome == Some("correct") => {
                guessed.entry(concept_id).or_default().insert(card);
            }
            Some("sure") if outcome != Some("correct") => {
                sure_wrong.entry(concept_id).or_default().insert(card);
            }
            _ => {}
        }
    }
    for (concept_id, cards) in guessed {
        out.entry(concept_id).or_default().guessed_right = cards.len() as i64;
    }
    for (concept_id, cards) in sure_wrong {
        out.entry(concept_id).or_default().sure_wrong = cards.len() as i64;
    }
    Ok(out)
}

#[tauri::command]
pub async fn cmd_record_quiz_answer(
    state: State<'_, AppState>,
    video_id: String,
    stem: String,
    outcome: String,
    confidence: Option<String>,
    answer: Option<String>,
) -> AppResult<QuizAnswerRecorded> {
    record_quiz_answer(
        &state.db,
        &video_id,
        &stem,
        &outcome,
        confidence.as_deref(),
        answer.as_deref(),
        chrono::Utc::now().timestamp_millis(),
    )
    .await
}

#[tauri::command]
pub async fn cmd_quiz_calibration(
    state: State<'_, AppState>,
    course_id: Option<String>,
) -> AppResult<Vec<CalibrationRow>> {
    quiz_calibration(&state.db, course_id.as_deref()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::study_marks::{concept_mastery, mistake_cards};

    async fn fresh_db() -> Db {
        Db::connect_and_migrate(&crate::db::test_db_path("quiz_answers"))
            .await
            .unwrap()
    }

    /// 一门课、一讲视频、两道题（出处 5 秒和 9 秒），还没加入复习。
    async fn seed(db: &Db) -> (String, String) {
        let dir = std::env::temp_dir();
        let course =
            crate::commands::courses::create_course(db, "c".into(), dir.to_string_lossy().into())
                .await
                .unwrap();
        let vid = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,source_type,file_path,data_dir,created_at)
             VALUES (?,?,?,?,?,?,?)",
        )
        .bind(&vid)
        .bind(&course.id)
        .bind("v")
        .bind("local")
        .bind("/tmp/v.mp4")
        .bind("/tmp/d")
        .bind(0i64)
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO quizzes(video_id,questions_json,generated_at) VALUES (?,?,?)")
            .bind(&vid)
            .bind(r#"[{"stem":"Q1 题干","answer":"A","ref_ms":5000},{"stem":"Q2","answer":"B","ref_ms":9000}]"#)
            .bind(0i64)
            .execute(&db.pool)
            .await
            .unwrap();
        (course.id, vid)
    }

    #[tokio::test]
    async fn wrong_and_guessed_answers_go_into_the_mistake_book_and_sure_ones_do_not() {
        let db = fresh_db().await;
        let (course_id, vid) = seed(&db).await;
        let now = chrono::Utc::now().timestamp_millis();

        let sure = record_quiz_answer(&db, &vid, "Q2", "correct", Some("sure"), None, now)
            .await
            .unwrap();
        assert!(!sure.mistake);
        // 题干里多出的空白不影响认题。
        let guessed =
            record_quiz_answer(&db, &vid, "Q1  题干", "correct", Some("guess"), None, now)
                .await
                .unwrap();
        assert!(guessed.mistake);

        let mistakes = mistake_cards(&db, Some(&course_id)).await.unwrap();
        assert_eq!(mistakes.len(), 1);
        assert_eq!(mistakes[0].card_id, quiz_card_id(&vid, "Q1 题干"));
        assert_eq!(mistakes[0].lapses, 1);
        // 有把握答对的题不会因为答过就变成复习卡。
        let cards: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM cards")
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(cards, 1);

        // 重做这一套又错了：十分钟内不再多记一次遗忘。
        record_quiz_answer(&db, &vid, "Q1 题干", "wrong", None, None, now + 60_000)
            .await
            .unwrap();
        let mistakes = mistake_cards(&db, Some(&course_id)).await.unwrap();
        assert_eq!(mistakes[0].lapses, 1);
    }

    #[tokio::test]
    async fn calibration_counts_each_confidence_level_and_skips_unrated_answers() {
        let db = fresh_db().await;
        let (course_id, vid) = seed(&db).await;
        let now = chrono::Utc::now().timestamp_millis();
        for (stem, outcome, confidence) in [
            ("Q1 题干", "correct", Some("sure")),
            ("Q2", "wrong", Some("sure")),
            ("Q2", "partial", Some("unsure")),
            ("Q1 题干", "correct", Some("guess")),
            ("Q2", "wrong", None),
        ] {
            record_quiz_answer(&db, &vid, stem, outcome, confidence, None, now)
                .await
                .unwrap();
        }
        let rows = quiz_calibration(&db, Some(&course_id)).await.unwrap();
        assert_eq!(
            rows,
            vec![
                CalibrationRow {
                    confidence: "sure".into(),
                    answered: 2,
                    correct: 1,
                    partial: 0
                },
                CalibrationRow {
                    confidence: "unsure".into(),
                    answered: 1,
                    correct: 0,
                    partial: 1
                },
                CalibrationRow {
                    confidence: "guess".into(),
                    answered: 1,
                    correct: 1,
                    partial: 0
                },
            ]
        );
        assert_eq!(
            quiz_calibration(&db, Some("other-course")).await.unwrap()[0].answered,
            0
        );
        assert!(
            record_quiz_answer(&db, &vid, "Q2", "maybe", None, None, now)
                .await
                .is_err()
        );
        assert!(
            record_quiz_answer(&db, &vid, "Q2", "wrong", Some("lucky"), None, now)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn mastery_evidence_counts_guessed_and_confidently_missed_questions_once() {
        let db = fresh_db().await;
        let (course_id, vid) = seed(&db).await;
        sqlx::query("INSERT INTO concepts(id,course_id,name,created_at) VALUES ('k1',?,'梯度',0)")
            .bind(&course_id)
            .execute(&db.pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO concept_occurrences(concept_id,video_id,start_ms) VALUES ('k1',?,1000)",
        )
        .bind(&vid)
        .execute(&db.pool)
        .await
        .unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        record_quiz_answer(&db, &vid, "Q1 题干", "correct", Some("guess"), None, now)
            .await
            .unwrap();
        record_quiz_answer(
            &db,
            &vid,
            "Q1 题干",
            "correct",
            Some("guess"),
            None,
            now + 1,
        )
        .await
        .unwrap();
        record_quiz_answer(&db, &vid, "Q2", "wrong", Some("sure"), None, now + 2)
            .await
            .unwrap();

        let evidence = quiz_evidence_by_concept(&db, &course_id).await.unwrap();
        assert_eq!(
            evidence.get("k1"),
            Some(&QuizEvidence {
                guessed_right: 1,
                sure_wrong: 1,
                ..Default::default()
            })
        );
        let mastery = concept_mastery(&db, &course_id, now + 3).await.unwrap();
        let k1 = mastery.iter().find(|m| m.concept_id == "k1").unwrap();
        assert_eq!((k1.guessed_right, k1.sure_wrong), (1, 1));
        assert_eq!(k1.open_mistakes, 2);
    }
}
