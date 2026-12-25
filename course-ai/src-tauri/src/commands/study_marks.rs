//! 学习痕迹：只读查询，给界面上的三处用——
//! - 视频进度条上的标记（这一讲里哪些时刻做成了复习卡、哪些答错过）；
//! - 记忆曲线（一张卡的复习记录，按同一套 FSRS 递推重放出每次复习后的稳定度）；
//! - 错题本（答错过、还没连对三次的卡；连对够了、变式还没做对的再留一阵，见 `mistake_variants`）。
//!
//! 全部从 cards / card_schedule / study_events 现算，不新增表、不改写任何数据。

use crate::commands::courses::AppState;
use crate::commands::mistake_variants::{holds, variants_of};
use crate::commands::srs::{
    card_question, choice_payload, concept_for_card, course_occurrences_by_video, load_model,
    occ_for, step_review, ScheduleState, DAY_MS,
};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use serde::Serialize;
use std::collections::HashMap;
use tauri::State;

/// 连对几次算「赢回来」，离开错题本。
pub const MISTAKE_STREAK_TO_CLEAR: i64 = 3;

/// 进度条上的一个标记：一张有出处时间的卡。
#[derive(Debug, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CardMark {
    pub card_id: String,
    pub source_ms: i64,
    /// 忘记（评「重来」）过几次；>0 就在进度条上画红色刻度。
    pub lapses: i64,
}

/// 一次复习：时间与评分（1=重来 2=困难 3=良好 4=容易），以及复习后的稳定度（天）。
#[derive(Debug, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ReviewPoint {
    pub ts: i64,
    pub rating: i64,
    pub stability: f64,
}

/// 记忆曲线需要的全部数据。界面按 R(t) = (1 + factor·t/S)^decay 画曲线，
/// 与后端排期用的是同一条遗忘曲线。
#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CardHistory {
    pub card_id: String,
    pub front: String,
    pub created_at: i64,
    pub reviews: Vec<ReviewPoint>,
    pub due_at: Option<i64>,
    pub factor: f64,
    pub decay: f64,
}

/// 错题本里的一张卡。
#[derive(Debug, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct MistakeCard {
    pub card_id: String,
    pub video_id: Option<String>,
    pub course_id: Option<String>,
    pub front: String,
    pub back: String,
    pub source_ms: Option<i64>,
    pub lapses: i64,
    /// 最近连续答对（评分 ≥3）的次数；到 MISTAKE_STREAK_TO_CLEAR 就离开错题本。
    pub streak: i64,
    /// 连对够了，只差做对一道变式题。
    pub needs_variant: bool,
    /// 原题还在题库里，能点「来一道变式」。
    pub can_variant: bool,
    /// 从题库生成的选择 / 判断题卡：题型、选项和正确选项，复习时照到期卡那样点选作答。
    /// 普通卡、或在题库里找不到原题时为 None（按翻面卡复习）。
    #[cfg_attr(test, ts(type = "\"single\" | \"multi\" | \"judge\" | null"))]
    pub question_type: Option<String>,
    pub options: Option<Vec<String>>,
    pub correct_options: Option<Vec<String>>,
}

/// 一张卡的复习评分（按时间升序）。
async fn ratings_by_card(
    db: &Db,
    card_ids: &[String],
) -> AppResult<HashMap<String, Vec<(i64, i64)>>> {
    let mut out: HashMap<String, Vec<(i64, i64)>> = HashMap::new();
    if card_ids.is_empty() {
        return Ok(out);
    }
    // 在 SQL 里按卡筛：以前把全库所有复习记录读出来逐条解析 JSON 再挑，
    // 打开一张卡的记忆曲线也要扫一遍全部历史。
    let scope = serde_json::to_string(card_ids)?;
    let rows: Vec<(i64, String)> = sqlx::query_as(
        "SELECT ts, meta_json FROM study_events
         WHERE kind='review'
           AND json_valid(meta_json)
           AND json_extract(meta_json, '$.cardId') IN (SELECT value FROM json_each(?))
         ORDER BY ts, id",
    )
    .bind(&scope)
    .fetch_all(&db.pool)
    .await?;
    let wanted: std::collections::HashSet<&str> = card_ids.iter().map(String::as_str).collect();
    for (ts, meta) in rows {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&meta) else {
            continue;
        };
        let (Some(card), Some(rating)) = (
            value.get("cardId").and_then(|v| v.as_str()),
            value.get("rating").and_then(|v| v.as_i64()),
        ) else {
            continue;
        };
        if wanted.contains(card) {
            out.entry(card.to_string()).or_default().push((ts, rating));
        }
    }
    Ok(out)
}

/// 最近连续答对的次数。
fn trailing_streak(ratings: &[(i64, i64)]) -> i64 {
    ratings
        .iter()
        .rev()
        .take_while(|(_, rating)| *rating >= 3)
        .count() as i64
}

pub async fn card_marks(db: &Db, video_id: &str) -> AppResult<Vec<CardMark>> {
    let rows: Vec<(String, i64, Option<i64>)> = sqlx::query_as(
        "SELECT c.id, c.source_ms, s.lapses
         FROM cards c LEFT JOIN card_schedule s ON s.card_id = c.id
         WHERE c.video_id = ? AND c.source_ms IS NOT NULL
         ORDER BY c.source_ms",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(card_id, source_ms, lapses)| CardMark {
            card_id,
            source_ms,
            lapses: lapses.unwrap_or(0),
        })
        .collect())
}

pub async fn card_history(db: &Db, card_id: &str) -> AppResult<CardHistory> {
    let row: Option<(String, i64, Option<i64>)> = sqlx::query_as(
        "SELECT c.front, c.created_at, s.due_at
         FROM cards c LEFT JOIN card_schedule s ON s.card_id = c.id
         WHERE c.id = ?",
    )
    .bind(card_id)
    .fetch_optional(&db.pool)
    .await?;
    let Some((front, created_at, due_at)) = row else {
        return Err(AppError::NotFound(format!("card {card_id}")));
    };
    let ratings = ratings_by_card(db, &[card_id.to_string()])
        .await?
        .remove(card_id)
        .unwrap_or_default();
    // 按事件重放 FSRS，得到每次复习后的稳定度——与排期落库用同一个 step_review、同一组参数。
    let model = load_model(&db.pool).await?;
    let mut state = ScheduleState::fresh(created_at);
    let reviews = ratings
        .into_iter()
        .map(|(ts, rating)| {
            step_review(&model, &mut state, rating, ts);
            ReviewPoint {
                ts,
                rating,
                stability: state.stability,
            }
        })
        .collect();
    Ok(CardHistory {
        card_id: card_id.to_string(),
        front,
        created_at,
        reviews,
        due_at,
        factor: model.factor(),
        decay: model.decay(),
    })
}

/// 错题本里的一张卡现在的进度。
pub(crate) struct OpenMistake {
    /// 最近连对了几次。
    pub streak: i64,
    /// 最近一次答错之后已经做对过一道变式。
    pub variant_won: bool,
}

/// 这张卡在错题本里时的进度；不在（没答错过、或已经赢回来了）是 None。
/// 连对够了、变式还没做对的也算在。
pub(crate) async fn open_mistake(db: &Db, card_id: &str) -> AppResult<Option<OpenMistake>> {
    let lapses: Option<i64> =
        sqlx::query_scalar("SELECT lapses FROM card_schedule WHERE card_id = ?")
            .bind(card_id)
            .fetch_optional(&db.pool)
            .await?;
    if lapses.unwrap_or(0) == 0 {
        return Ok(None);
    }
    let ids = [card_id.to_string()];
    let ratings = ratings_by_card(db, &ids)
        .await?
        .remove(card_id)
        .unwrap_or_default();
    let streak = trailing_streak(&ratings);
    let variants = variants_of(db, &ids).await?.remove(card_id);
    if streak >= MISTAKE_STREAK_TO_CLEAR && !holds(variants.as_ref(), &ratings) {
        return Ok(None);
    }
    Ok(Some(OpenMistake {
        streak,
        variant_won: variants.is_some_and(|variants| variants.won_since_break(&ratings)),
    }))
}

/// 答错过、还没连对三次的卡；course_id 为空时跨所有课程。最近答错的在前。
pub async fn mistake_cards(db: &Db, course_id: Option<&str>) -> AppResult<Vec<MistakeCard>> {
    let rows: Vec<MistakeRow> = sqlx::query_as(
        "SELECT c.id, c.video_id, COALESCE(v.course_id, c.course_id) AS course_id, c.kind,
                    c.front, c.back, c.source_ms, c.question_json, q.questions_json, s.lapses
             FROM cards c
             JOIN card_schedule s ON s.card_id = c.id
             LEFT JOIN videos v ON v.id = c.video_id
             LEFT JOIN quizzes q ON q.video_id = c.video_id
             LEFT JOIN courses course ON course.id = COALESCE(v.course_id, c.course_id)
             WHERE s.lapses > 0
               AND (c.video_id IS NULL OR (v.id IS NOT NULL AND v.deleted_at IS NULL))
               AND (COALESCE(v.course_id, c.course_id) IS NULL
                    OR (course.id IS NOT NULL AND course.deleted_at IS NULL))
               AND (? IS NULL OR COALESCE(v.course_id, c.course_id) = ?)
             ORDER BY s.last_reviewed DESC",
    )
    .bind(course_id)
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?;
    let ids: Vec<String> = rows.iter().map(|row| row.id.clone()).collect();
    let ratings = ratings_by_card(db, &ids).await?;
    // 连对够了的才要看变式。
    let done: Vec<String> = ids
        .into_iter()
        .filter(|id| {
            ratings
                .get(id)
                .is_some_and(|r| trailing_streak(r) >= MISTAKE_STREAK_TO_CLEAR)
        })
        .collect();
    let variants = variants_of(db, &done).await?;
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            let ratings = ratings.get(&row.id).map(Vec::as_slice).unwrap_or(&[]);
            let streak = trailing_streak(ratings);
            let needs_variant = streak >= MISTAKE_STREAK_TO_CLEAR;
            if needs_variant && !holds(variants.get(&row.id), ratings) {
                return None;
            }
            let question = card_question(
                &row.kind,
                &row.front,
                row.questions_json.as_deref(),
                row.question_json.as_deref(),
            );
            let choice = question
                .as_ref()
                .and_then(|question| choice_payload(question, &row.back));
            Some(MistakeCard {
                card_id: row.id,
                video_id: row.video_id,
                course_id: row.course_id,
                front: row.front,
                back: row.back,
                source_ms: row.source_ms,
                lapses: row.lapses,
                streak,
                needs_variant,
                can_variant: row.kind == "quiz"
                    && question
                        .as_ref()
                        .and_then(|raw| crate::pipeline::ai::validate_question(raw, None))
                        .is_some_and(|question| {
                            crate::pipeline::quiz_variant::has_variants(question.kind)
                        }),
                question_type: choice.as_ref().map(|(kind, _, _)| kind.clone()),
                options: choice.as_ref().map(|(_, options, _)| options.clone()),
                correct_options: choice.map(|(_, _, correct)| correct),
            })
        })
        .collect())
}

#[derive(sqlx::FromRow)]
struct MistakeRow {
    id: String,
    video_id: Option<String>,
    course_id: Option<String>,
    kind: String,
    front: String,
    back: String,
    source_ms: Option<i64>,
    /// 变式卡自己带的题。
    question_json: Option<String>,
    questions_json: Option<String>,
    lapses: i64,
}

/// 一个知识点的掌握情况和依据（收集册、知识点页的「掌握依据」用）：有几张卡、复习过几张、
/// 复习过的卡现在平均还记得多少、最近一次复习、还没赢回来的错题、最近一次费曼复述。
/// 借鉴 DeepTutor：「学会了」要有看得见的依据，而不是一个说不清哪来的百分比。
#[derive(Debug, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ConceptMastery {
    pub concept_id: String,
    pub cards: i64,
    pub reviewed: i64,
    /// 复习过的卡的平均当前记忆（0..1）；一张都没复习过时为 None。
    pub retention: Option<f64>,
    /// 这个知识点的卡最近一次复习是什么时候。
    pub last_reviewed: Option<i64>,
    /// 答错过、还没连对三次的卡（错题本里的）。
    pub open_mistakes: i64,
    /// 最近一次费曼复述。
    pub feynman: Option<FeynmanEvidence>,
    /// 练习里标了「猜的」却答对了的题（按题去重）。
    pub guessed_right: i64,
    /// 练习里标了「有把握」却没答对的题（按题去重）。
    pub sure_wrong: i64,
    /// 错题的变式做过几道、做对几道。
    pub variants: i64,
    pub variants_right: i64,
}

/// 复习卡现在平均记得不到这个，就算没掌握牢（前端 `lib/mastery` 同一条线）。
pub const WEAK_RETENTION: f64 = 0.7;

impl ConceptMastery {
    /// 有没赢回来的错题，或者复习卡平均记得不到七成。
    pub fn is_weak(&self) -> bool {
        self.open_mistakes > 0
            || self
                .retention
                .is_some_and(|retention| retention < WEAK_RETENTION)
    }

    /// 掌握了：复述讲清过，或者复习卡平均记得七成以上；还有没赢回来的错题就不算。
    /// 和前端 `lib/mastery` 的 `isSolid` 同一套规矩。
    pub fn is_solid(&self) -> bool {
        self.open_mistakes == 0
            && (self.feynman.as_ref().is_some_and(|told| told.clear)
                || self
                    .retention
                    .is_some_and(|retention| retention >= WEAK_RETENTION))
    }

    /// 练过：复述过、复习过卡，或者做过它的题。和前端 `isPracticed` 同一套规矩。
    pub fn is_practiced(&self) -> bool {
        self.feynman.is_some()
            || self.reviewed > 0
            || self.open_mistakes > 0
            || self.guessed_right > 0
            || self.sure_wrong > 0
            || self.variants > 0
    }
}

#[derive(Debug, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct FeynmanEvidence {
    pub covered: usize,
    pub total: usize,
    pub wrong: usize,
    /// 讲清了（没讲错，讲到了八成要点）。
    pub clear: bool,
    /// 讲给同学听的那一场里同学追问了几次；自己讲的是 0。
    pub asked: usize,
    pub at: i64,
}

pub async fn concept_mastery(db: &Db, course_id: &str, now: i64) -> AppResult<Vec<ConceptMastery>> {
    let by_video = course_occurrences_by_video(db, course_id).await?;
    let open_mistakes: std::collections::HashSet<String> = mistake_cards(db, Some(course_id))
        .await?
        .into_iter()
        .map(|card| card.card_id)
        .collect();
    let cards: Vec<(String, Option<String>, Option<i64>, f64, Option<i64>)> = sqlx::query_as(
        "SELECT c.id, c.video_id, c.source_ms, s.stability, s.last_reviewed
         FROM cards c JOIN card_schedule s ON s.card_id = c.id
         LEFT JOIN videos v ON v.id = c.video_id
         WHERE COALESCE(v.course_id, c.course_id) = ?
           AND (c.video_id IS NULL OR (v.id IS NOT NULL AND v.deleted_at IS NULL))",
    )
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?;
    let model = load_model(&db.pool).await?;
    #[derive(Default)]
    struct Tally {
        cards: i64,
        reviewed: i64,
        recall_sum: f64,
        last_reviewed: Option<i64>,
        open_mistakes: i64,
    }
    let mut tally: HashMap<String, Tally> = HashMap::new();
    for (card_id, video_id, source_ms, stability, last_reviewed) in cards {
        let occ = occ_for(&by_video, video_id.as_deref());
        let Some(concept_id) = concept_for_card(source_ms, occ) else {
            continue;
        };
        let entry = tally.entry(concept_id).or_default();
        entry.cards += 1;
        if open_mistakes.contains(&card_id) {
            entry.open_mistakes += 1;
        }
        if let Some(last) = last_reviewed {
            let days = (now - last) as f64 / DAY_MS as f64;
            entry.reviewed += 1;
            entry.recall_sum += model.retrievability(days, stability);
            entry.last_reviewed = entry.last_reviewed.max(Some(last));
        }
    }
    let mut feynman: HashMap<String, FeynmanEvidence> =
        crate::pipeline::feynman::latest_for_course(db, course_id)
            .await?
            .into_iter()
            .map(|latest| {
                let result = &latest.result;
                let evidence = FeynmanEvidence {
                    covered: result.covered.len(),
                    total: result.covered.len() + result.missed.len(),
                    wrong: result.wrong.len(),
                    clear: crate::pipeline::feynman::clearly_explained(result),
                    asked: latest.asked,
                    at: latest.at,
                };
                (latest.concept_id, evidence)
            })
            .collect();
    let mut quiz = crate::commands::quiz_answers::quiz_evidence_by_concept(db, course_id).await?;
    for concept_id in feynman.keys().chain(quiz.keys()) {
        tally.entry(concept_id.clone()).or_default();
    }
    let mut out: Vec<ConceptMastery> = tally
        .into_iter()
        .map(|(concept_id, tally)| {
            let quiz = quiz.remove(&concept_id).unwrap_or_default();
            ConceptMastery {
                feynman: feynman.remove(&concept_id),
                guessed_right: quiz.guessed_right,
                sure_wrong: quiz.sure_wrong,
                variants: quiz.variants,
                variants_right: quiz.variants_right,
                concept_id,
                cards: tally.cards,
                reviewed: tally.reviewed,
                retention: (tally.reviewed > 0).then(|| tally.recall_sum / tally.reviewed as f64),
                last_reviewed: tally.last_reviewed,
                open_mistakes: tally.open_mistakes,
            }
        })
        .collect();
    out.sort_by(|a, b| a.concept_id.cmp(&b.concept_id));
    Ok(out)
}

#[tauri::command]
pub async fn cmd_concept_mastery(
    state: State<'_, AppState>,
    course_id: String,
) -> AppResult<Vec<ConceptMastery>> {
    concept_mastery(&state.db, &course_id, chrono::Utc::now().timestamp_millis()).await
}

#[tauri::command]
pub async fn cmd_card_marks(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Vec<CardMark>> {
    card_marks(&state.db, &video_id).await
}

#[tauri::command]
pub async fn cmd_card_history(
    state: State<'_, AppState>,
    card_id: String,
) -> AppResult<CardHistory> {
    card_history(&state.db, &card_id).await
}

#[tauri::command]
pub async fn cmd_mistake_cards(
    state: State<'_, AppState>,
    course_id: Option<String>,
) -> AppResult<Vec<MistakeCard>> {
    mistake_cards(&state.db, course_id.as_deref()).await
}

/// 复习错题本里的一张卡：错题可能还没到期，按「提前复习」走同一套 FSRS 递推。
/// 只接受确实在错题本里的卡，免得被当成任意卡的提前复习入口。
#[tauri::command]
pub async fn cmd_review_mistake(
    state: State<'_, AppState>,
    card_id: String,
    rating: i64,
) -> AppResult<()> {
    review_mistake(
        &state.db,
        &card_id,
        rating,
        chrono::Utc::now().timestamp_millis(),
    )
    .await
}

pub async fn review_mistake(db: &Db, card_id: &str, rating: i64, now: i64) -> AppResult<()> {
    // 已经离开错题本的不能再从这里提前复习（以前只看答错过没有）。
    if open_mistake(db, card_id).await?.is_none() {
        return Err(AppError::NotFound(format!("mistake card {card_id}")));
    }
    crate::commands::srs::review_card(db, card_id, rating, now).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::srs::{generate_cards_from_quiz, quiz_card_id, review_card};

    async fn fresh_db() -> Db {
        Db::connect_and_migrate(&crate::db::test_db_path("study_marks"))
            .await
            .unwrap()
    }

    async fn seed_video_with_quiz(db: &Db) -> String {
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
            .bind(r#"[{"stem":"Q1","answer":"A","ref_ms":5000},{"stem":"Q2","answer":"B","ref_ms":9000}]"#)
            .bind(0i64)
            .execute(&db.pool)
            .await
            .unwrap();
        generate_cards_from_quiz(db, &vid).await.unwrap();
        vid
    }

    #[tokio::test]
    async fn only_real_mistakes_can_be_reviewed_early() {
        let db = fresh_db().await;
        let vid = seed_video_with_quiz(&db).await;
        let now = chrono::Utc::now().timestamp_millis();
        let fine = quiz_card_id(&vid, "Q1");
        let missed = quiz_card_id(&vid, "Q2");
        review_card(&db, &missed, 1, now).await.unwrap();

        assert!(review_mistake(&db, &fine, 3, now + 1000).await.is_err());
        review_mistake(&db, &missed, 3, now + 1000).await.unwrap();
        assert_eq!(mistake_cards(&db, None).await.unwrap()[0].streak, 1);
    }

    #[tokio::test]
    async fn mastery_averages_current_recall_per_concept() {
        let db = fresh_db().await;
        let vid = seed_video_with_quiz(&db).await;
        let course_id: String = sqlx::query_scalar("SELECT course_id FROM videos WHERE id=?")
            .bind(&vid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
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
        review_card(&db, &quiz_card_id(&vid, "Q1"), 3, now)
            .await
            .unwrap();

        let mastery = concept_mastery(&db, &course_id, now).await.unwrap();
        assert_eq!(mastery.len(), 1);
        assert_eq!((mastery[0].cards, mastery[0].reviewed), (2, 1));
        assert!(
            (mastery[0].retention.unwrap() - 1.0).abs() < 1e-6,
            "刚复习完记忆是 100%"
        );

        let later = concept_mastery(&db, &course_id, now + 30 * DAY_MS)
            .await
            .unwrap();
        assert!(later[0].retention.unwrap() < 0.9, "一个月不复习就褪色");
    }

    #[tokio::test]
    async fn mastery_shows_its_evidence_mistakes_last_review_and_feynman() {
        let db = fresh_db().await;
        let vid = seed_video_with_quiz(&db).await;
        let course_id: String = sqlx::query_scalar("SELECT course_id FROM videos WHERE id=?")
            .bind(&vid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        for (id, name) in [("k1", "梯度"), ("k2", "链式法则")] {
            sqlx::query("INSERT INTO concepts(id,course_id,name,created_at) VALUES (?,?,?,0)")
                .bind(id)
                .bind(&course_id)
                .bind(name)
                .execute(&db.pool)
                .await
                .unwrap();
        }
        sqlx::query(
            "INSERT INTO concept_occurrences(concept_id,video_id,start_ms) VALUES ('k1',?,1000)",
        )
        .bind(&vid)
        .execute(&db.pool)
        .await
        .unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        review_card(&db, &quiz_card_id(&vid, "Q1"), 3, now)
            .await
            .unwrap();
        review_card(&db, &quiz_card_id(&vid, "Q2"), 1, now + 5)
            .await
            .unwrap();
        // k2 没有卡，只复述过：讲到 1/3、讲错一处，不算讲清。
        let result = serde_json::json!({
            "covered":[{"point":"a","quote":"a"}],
            "missed":[{"point":"b"},{"point":"c"}],
            "wrong":[{"quote":"x","correction":"y"}],
            "comment":"再想想"
        });
        // 更早那次是自己讲的；最近这次是讲给同学听的，同学追问过一次。
        sqlx::query(
            "INSERT INTO feynman_attempts(id,topic_key,explanation,result_json,created_at)
             VALUES('a0','concept:k2','更早讲的','{\"covered\":[],\"missed\":[],\"wrong\":[],\"comment\":\"\"}',41)",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        let dialogue = serde_json::json!({
            "turns":[
                {"who":"student","kind":"open","text":"没听懂"},
                {"who":"me","text":"讲了一遍"},
                {"who":"student","kind":"ask","text":"那是为什么？"}
            ],
            "corrected":null
        });
        sqlx::query(
            "INSERT INTO feynman_attempts(id,topic_key,explanation,result_json,dialogue_json,created_at)
             VALUES('a1','concept:k2','讲了一遍',?,?,42)",
        )
        .bind(result.to_string())
        .bind(dialogue.to_string())
        .execute(&db.pool)
        .await
        .unwrap();

        let mastery = concept_mastery(&db, &course_id, now + 10).await.unwrap();
        assert_eq!(mastery.len(), 2);
        let k1 = &mastery[0];
        assert_eq!(k1.concept_id, "k1");
        assert_eq!((k1.cards, k1.reviewed, k1.open_mistakes), (2, 2, 1));
        assert_eq!(k1.last_reviewed, Some(now + 5));
        assert!(k1.feynman.is_none());
        let k2 = &mastery[1];
        assert_eq!((k2.cards, k2.reviewed, k2.retention), (0, 0, None));
        assert_eq!(
            k2.feynman,
            Some(FeynmanEvidence {
                covered: 1,
                total: 3,
                wrong: 1,
                clear: false,
                asked: 1,
                at: 42
            })
        );
    }

    #[test]
    fn streak_counts_only_the_latest_run_of_correct_answers() {
        assert_eq!(trailing_streak(&[]), 0);
        assert_eq!(trailing_streak(&[(1, 3), (2, 1), (3, 3), (4, 4)]), 2);
        assert_eq!(trailing_streak(&[(1, 3), (2, 3), (3, 1)]), 0);
    }

    #[tokio::test]
    async fn marks_list_card_moments_and_lapses_for_a_video() {
        let db = fresh_db().await;
        let vid = seed_video_with_quiz(&db).await;
        let now = chrono::Utc::now().timestamp_millis();
        review_card(&db, &quiz_card_id(&vid, "Q2"), 1, now)
            .await
            .unwrap();

        let marks = card_marks(&db, &vid).await.unwrap();
        let summary: Vec<(i64, i64)> = marks.iter().map(|m| (m.source_ms, m.lapses)).collect();
        assert_eq!(summary, vec![(5000, 0), (9000, 1)]);
    }

    #[tokio::test]
    async fn history_replays_each_review_with_growing_stability() {
        let db = fresh_db().await;
        let vid = seed_video_with_quiz(&db).await;
        let card = quiz_card_id(&vid, "Q1");
        let day = crate::commands::srs::DAY_MS;
        let t0 = chrono::Utc::now().timestamp_millis();
        review_card(&db, &card, 3, t0).await.unwrap();
        review_card(&db, &card, 3, t0 + 3 * day).await.unwrap();

        let history = card_history(&db, &card).await.unwrap();
        assert_eq!(history.reviews.len(), 2);
        assert_eq!(history.reviews[0].rating, 3);
        assert!(
            history.reviews[1].stability > history.reviews[0].stability,
            "复习后遗忘变慢"
        );
        assert!(history.due_at.unwrap() > t0 + 3 * day);
        let model = crate::commands::srs_model::SrsModel::default();
        assert_eq!(history.factor, model.factor());
        assert_eq!(history.decay, model.decay());
    }

    #[tokio::test]
    async fn choice_mistakes_keep_their_options_and_plain_ones_do_not() {
        let db = fresh_db().await;
        let vid = seed_video_with_quiz(&db).await;
        sqlx::query("UPDATE quizzes SET questions_json=? WHERE video_id=?")
            .bind(
                r#"[{"type":"single","stem":"Q1","options":["A","B","C"],"answer":"A","ref_ms":5000},
                    {"stem":"Q2","answer":"B","ref_ms":9000}]"#,
            )
            .bind(&vid)
            .execute(&db.pool)
            .await
            .unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        review_card(&db, &quiz_card_id(&vid, "Q1"), 1, now)
            .await
            .unwrap();
        review_card(&db, &quiz_card_id(&vid, "Q2"), 1, now + 1)
            .await
            .unwrap();

        let list = mistake_cards(&db, None).await.unwrap();
        let choice = list.iter().find(|card| card.front == "Q1").unwrap();
        assert_eq!(choice.question_type.as_deref(), Some("single"));
        assert_eq!(
            choice.options.as_deref(),
            Some(&["A".to_string(), "B".to_string(), "C".to_string()][..])
        );
        assert_eq!(
            choice.correct_options.as_deref(),
            Some(&["A".to_string()][..])
        );

        let plain = list.iter().find(|card| card.front == "Q2").unwrap();
        assert_eq!(plain.question_type, None);
        assert_eq!(plain.options, None);
        assert_eq!(plain.correct_options, None);
    }

    #[tokio::test]
    async fn mistakes_leave_after_three_correct_answers_in_a_row() {
        let db = fresh_db().await;
        let vid = seed_video_with_quiz(&db).await;
        let card = quiz_card_id(&vid, "Q1");
        let day = crate::commands::srs::DAY_MS;
        let t0 = chrono::Utc::now().timestamp_millis();
        review_card(&db, &card, 1, t0).await.unwrap();

        let list = mistake_cards(&db, None).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!((list[0].lapses, list[0].streak), (1, 0));

        review_card(&db, &card, 3, t0 + day).await.unwrap();
        review_card(&db, &card, 3, t0 + 4 * day).await.unwrap();
        assert_eq!(mistake_cards(&db, None).await.unwrap()[0].streak, 2);

        review_card(&db, &card, 4, t0 + 12 * day).await.unwrap();
        assert!(
            mistake_cards(&db, None).await.unwrap().is_empty(),
            "连对三次就赢回来"
        );
        assert!(
            review_mistake(&db, &card, 3, t0 + 13 * day).await.is_err(),
            "离开错题本的卡不能再从错题入口提前复习"
        );
        // 记忆曲线只读这一张卡的记录（SQL 里按卡筛）。
        assert_eq!(card_history(&db, &card).await.unwrap().reviews.len(), 4);
    }
}
