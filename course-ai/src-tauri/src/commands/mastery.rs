//! 知识点掌握度：凭证据算，不凭感觉。
//!
//! 证据都从已有的记录现算，不新增同步记录类型：
//! - 复习评分（study_events `review`；卡按出处时间归到知识点）；
//! - 做题作答（study_events `quiz_answer`；按题目出处 `refMs` 归到知识点）；
//! - 费曼复述（`feynman_attempts`，话题 `concept:<id>`；只在本机）；
//! - 隔天再考（kind `retest` 的卡的第一次复习：讲清以后隔几天、不看资料再答一次）。
//!
//! 每条证据按可靠程度给权重（能蒙对的判断题轻，隔天再考重），再按时间衰减
//! （半衰期 [`HALF_LIFE_DAYS`] 天）。掌握度是加权平均，并向 0.5 收缩：证据少时不说满话，
//! 旧证据衰减后也会慢慢退回「不确定」。可信度看证据总量和种类。
//! 看了多久视频不算证据：看过不等于会。

use crate::commands::courses::AppState;
use crate::commands::srs::{
    concept_for_card, course_occurrences_by_video, occ_for, retrievability, DAY_MS,
};
use crate::commands::study_marks::ratings_by_card;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::pipeline::feynman::{self, clearly_explained, FeynmanResult};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use tauri::State;

/// 讲清以后隔几天再考。三天：够把「刚讲过的余温」放凉，又没久到全忘。
pub const RETEST_DELAY_MS: i64 = 3 * DAY_MS;
/// 隔天再考的卡种。
pub const RETEST_KIND: &str = "retest";
/// 做题作答的学习事件。
pub const QUIZ_ANSWER_KIND: &str = "quiz_answer";
/// 证据的半衰期（天）：三个月前的一次答对，分量只剩一半。
const HALF_LIFE_DAYS: f64 = 90.0;
/// 向 0.5 收缩的先验分量：相当于一条「不知道」的证据。
const PRIOR_WEIGHT: f64 = 1.0;
/// 题面最长多少字（前端拼好送来，防一下异常输入）。
const MAX_FRONT_CHARS: usize = 300;

/// 隔天再考卡的 id：一个知识点一张。
pub fn retest_card_id(concept_id: &str) -> String {
    format!("t:{concept_id}")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Source {
    Review,
    Retest,
    Quiz,
    Explain,
}

/// 一条证据：什么时候、哪一类、多可靠（权重）、表现如何（0..1）。
#[derive(Debug, Clone, PartialEq)]
pub struct Evidence {
    pub ts: i64,
    pub source: Source,
    pub weight: f64,
    pub score: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Confidence {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Assessment {
    pub mastery: f64,
    pub confidence: Confidence,
}

/// 复习自评：重来 0，困难 0.6，良好 / 容易 1。
fn review_score(rating: i64) -> f64 {
    match rating {
        i64::MIN..=1 => 0.0,
        2 => 0.6,
        _ => 1.0,
    }
}

/// 题型的分量：判断题一半靠蒙，单选也能排除法；要自己写的改错、简答最能说明会不会。
fn quiz_weight(question_type: &str) -> f64 {
    match question_type {
        "judge" => 0.5,
        "single" => 0.8,
        "correct" | "short" => 1.2,
        _ => 1.0,
    }
}

/// 作答结果的分数。「看了答案没作答」等于承认不会，记 0。
fn quiz_score(outcome: &str) -> Option<f64> {
    match outcome {
        "correct" => Some(1.0),
        "partial" => Some(0.5),
        "wrong" | "skip" => Some(0.0),
        _ => None,
    }
}

/// 一次复述的分数：讲到的要点占比，每讲错一句扣 0.25。
fn explain_score(result: &FeynmanResult) -> Option<f64> {
    let total = result.covered.len() + result.missed.len();
    if total == 0 {
        return (!result.wrong.is_empty()).then_some(0.0);
    }
    let coverage = result.covered.len() as f64 / total as f64;
    Some((coverage - 0.25 * result.wrong.len() as f64).clamp(0.0, 1.0))
}

/// 把一个知识点的全部证据合成掌握度和可信度；没有证据时为 None（不猜）。
pub fn assess(evidence: &[Evidence], now: i64) -> Option<Assessment> {
    if evidence.is_empty() {
        return None;
    }
    let mut total = 0.0;
    let mut sum = 0.0;
    let mut kinds = HashSet::new();
    for item in evidence {
        let age_days = (now - item.ts).max(0) as f64 / DAY_MS as f64;
        let weight = item.weight * 0.5f64.powf(age_days / HALF_LIFE_DAYS);
        total += weight;
        sum += weight * item.score.clamp(0.0, 1.0);
        kinds.insert(item.source);
    }
    let mastery = (sum + PRIOR_WEIGHT * 0.5) / (total + PRIOR_WEIGHT);
    // 只有一种证据（比如只复习过卡）最多算「一般」：换一种方式考过才敢说有把握。
    let confidence = if total >= 4.0 && kinds.len() >= 2 {
        Confidence::High
    } else if total >= 2.0 {
        Confidence::Medium
    } else {
        Confidence::Low
    };
    Some(Assessment {
        mastery,
        confidence,
    })
}

/// 掌握度的依据：各类证据各有几条（不衰减的原始条数，给界面写「凭什么」）。
#[derive(Debug, Default, Clone, Serialize, PartialEq)]
pub struct EvidenceCounts {
    pub reviews: i64,
    /// 评「良好」「容易」的次数。
    pub reviews_good: i64,
    pub quiz: i64,
    pub quiz_correct: i64,
    pub explains: i64,
    pub explains_clear: i64,
    pub retests: i64,
    pub retests_passed: i64,
}

/// 一个知识点的掌握情况（收集册、知识点页）。
#[derive(Debug, Serialize, PartialEq)]
pub struct ConceptMastery {
    pub concept_id: String,
    pub cards: i64,
    pub reviewed: i64,
    /// 复习过的卡的平均当前记忆（0..1）；一张都没复习过时为 None。
    pub retention: Option<f64>,
    /// 凭证据算的掌握度（0..1）；没有任何证据时为 None。
    pub mastery: Option<f64>,
    pub confidence: Option<Confidence>,
    pub evidence: EvidenceCounts,
    /// 最近一条证据的时刻。
    pub last_evidence_at: Option<i64>,
    /// 排着、还没考的隔天再考：哪天到期。
    pub retest_due_at: Option<i64>,
}

#[derive(Default)]
struct Tally {
    cards: i64,
    reviewed: i64,
    retention_sum: f64,
    evidence: Vec<Evidence>,
    counts: EvidenceCounts,
    retest_due_at: Option<i64>,
}

impl Tally {
    fn push(&mut self, ts: i64, source: Source, weight: f64, score: f64) {
        self.evidence.push(Evidence {
            ts,
            source,
            weight,
            score,
        });
    }
}

type CardRow = (
    String,
    String,
    Option<String>,
    Option<i64>,
    f64,
    Option<i64>,
    i64,
    i64,
);

pub async fn concept_mastery(db: &Db, course_id: &str, now: i64) -> AppResult<Vec<ConceptMastery>> {
    let by_video = course_occurrences_by_video(db, course_id).await?;
    let concepts: HashSet<String> =
        sqlx::query_scalar::<_, String>("SELECT id FROM concepts WHERE course_id=?")
            .bind(course_id)
            .fetch_all(&db.pool)
            .await?
            .into_iter()
            .collect();
    let mut tally: HashMap<String, Tally> = HashMap::new();

    // 卡与复习评分。隔天再考的卡按 id 认知识点，其余按出处时间归类。
    let cards: Vec<CardRow> = sqlx::query_as(
        "SELECT c.id, c.kind, c.video_id, c.source_ms, s.stability, s.last_reviewed, s.reps, s.due_at
         FROM cards c JOIN card_schedule s ON s.card_id = c.id
         LEFT JOIN videos v ON v.id = c.video_id
         WHERE COALESCE(v.course_id, c.course_id) = ?
           AND (c.video_id IS NULL OR (v.id IS NOT NULL AND v.deleted_at IS NULL))",
    )
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?;
    let ids: Vec<String> = cards.iter().map(|row| row.0.clone()).collect();
    let ratings = ratings_by_card(db, &ids).await?;
    for (card_id, kind, video_id, source_ms, stability, last_reviewed, reps, due_at) in cards {
        let retest = kind == RETEST_KIND;
        let concept_id = card_id
            .strip_prefix("t:")
            .filter(|id| retest && concepts.contains(*id))
            .map(str::to_string)
            .or_else(|| concept_for_card(source_ms, occ_for(&by_video, video_id.as_deref())));
        let Some(concept_id) = concept_id else {
            continue;
        };
        let entry = tally.entry(concept_id).or_default();
        entry.cards += 1;
        if let Some(last) = last_reviewed {
            entry.reviewed += 1;
            entry.retention_sum += retrievability((now - last) as f64 / DAY_MS as f64, stability);
        }
        if retest && reps == 0 {
            entry.retest_due_at = Some(due_at);
        }
        for (index, (ts, rating)) in ratings.get(&card_id).into_iter().flatten().enumerate() {
            let score = review_score(*rating);
            // 隔天再考只认第一次：之后它就是一张普通的复习卡。
            if retest && index == 0 {
                entry.counts.retests += 1;
                entry.counts.retests_passed += i64::from(*rating >= 3);
                entry.push(*ts, Source::Retest, 2.0, score);
            } else {
                entry.counts.reviews += 1;
                entry.counts.reviews_good += i64::from(*rating >= 3);
                entry.push(*ts, Source::Review, 1.0, score);
            }
        }
    }

    // 做题作答。
    let answers: Vec<(i64, String, String)> = sqlx::query_as(
        "SELECT e.ts, e.video_id, e.meta_json FROM study_events e
         JOIN videos v ON v.id = e.video_id AND v.deleted_at IS NULL
         WHERE e.kind = ? AND v.course_id = ?",
    )
    .bind(QUIZ_ANSWER_KIND)
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?;
    for (ts, video_id, meta) in answers {
        let Some((ref_ms, outcome, question_type)) = parse_quiz_answer(&meta) else {
            continue;
        };
        let Some(score) = quiz_score(&outcome) else {
            continue;
        };
        let Some(concept_id) = concept_for_card(Some(ref_ms), occ_for(&by_video, Some(&video_id)))
        else {
            continue;
        };
        let entry = tally.entry(concept_id).or_default();
        entry.counts.quiz += 1;
        entry.counts.quiz_correct += i64::from(outcome == "correct");
        entry.push(ts, Source::Quiz, quiz_weight(&question_type), score);
    }

    // 费曼复述。
    let attempts: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT a.topic_key, a.result_json, a.created_at FROM feynman_attempts a
         WHERE a.topic_key IN (SELECT 'concept:' || id FROM concepts WHERE course_id = ?)",
    )
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?;
    for (topic_key, json, created_at) in attempts {
        let Some(concept_id) = topic_key.strip_prefix("concept:") else {
            continue;
        };
        let Ok(result) = serde_json::from_str::<FeynmanResult>(&json) else {
            continue;
        };
        let Some(score) = explain_score(&result) else {
            continue;
        };
        let entry = tally.entry(concept_id.to_string()).or_default();
        entry.counts.explains += 1;
        entry.counts.explains_clear += i64::from(clearly_explained(&result));
        entry.push(created_at, Source::Explain, 1.5, score);
    }

    let mut out: Vec<ConceptMastery> = tally
        .into_iter()
        .filter(|(concept_id, _)| concepts.contains(concept_id))
        .map(|(concept_id, item)| {
            let assessment = assess(&item.evidence, now);
            ConceptMastery {
                concept_id,
                cards: item.cards,
                reviewed: item.reviewed,
                retention: (item.reviewed > 0).then(|| item.retention_sum / item.reviewed as f64),
                mastery: assessment.as_ref().map(|a| a.mastery),
                confidence: assessment.map(|a| a.confidence),
                last_evidence_at: item.evidence.iter().map(|e| e.ts).max(),
                evidence: item.counts,
                retest_due_at: item.retest_due_at,
            }
        })
        .collect();
    out.sort_by(|a, b| a.concept_id.cmp(&b.concept_id));
    Ok(out)
}

fn parse_quiz_answer(meta: &str) -> Option<(i64, String, String)> {
    let value: serde_json::Value = serde_json::from_str(meta).ok()?;
    Some((
        value.get("refMs")?.as_i64()?,
        value.get("outcome")?.as_str()?.to_string(),
        value
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
    ))
}

/// 记下一道题的作答（每道题第一次作答时由练习面板调用）。没有出处时间的题归不到知识点，不记。
pub async fn log_quiz_answer(
    db: &Db,
    video_id: &str,
    ref_ms: Option<i64>,
    outcome: &str,
    question_type: &str,
    now: i64,
) -> AppResult<bool> {
    if quiz_score(outcome).is_none() {
        return Err(AppError::Other(format!("未知的作答结果：{outcome}")));
    }
    let Some(ref_ms) = ref_ms.filter(|ms| *ms >= 0) else {
        return Ok(false);
    };
    let course_id: Option<String> =
        sqlx::query_scalar("SELECT course_id FROM videos WHERE id=? AND deleted_at IS NULL")
            .bind(video_id)
            .fetch_optional(&db.pool)
            .await?;
    let Some(course_id) = course_id else {
        return Ok(false);
    };
    let question_type: String = question_type.chars().take(16).collect();
    let meta = serde_json::json!({ "refMs": ref_ms, "outcome": outcome, "type": question_type });
    sqlx::query(
        "INSERT INTO study_events(kind,course_id,video_id,ts,duration_ms,meta_json,event_id)
         VALUES (?,?,?,?,0,?,?)",
    )
    .bind(QUIZ_ANSWER_KIND)
    .bind(&course_id)
    .bind(video_id)
    .bind(now)
    .bind(meta.to_string())
    .bind(uuid::Uuid::new_v4().to_string())
    .execute(&db.pool)
    .await?;
    Ok(true)
}

/// 讲清一个知识点以后，排一次隔几天、不看资料的再考。
///
/// 只在这个知识点最近一次复述确实讲清了（与「已能讲清」徽章同一条规则）时才排；
/// 一个知识点只有一张：还没考就原样返回它的到期时间，不往后推；考过以后它是普通
/// 复习卡，照 FSRS 往后排，这里返回 None。到期日用一条排期基线钉住，多设备重放出来的
/// 是同一天。返回到期时刻；没讲清、知识点不存在或已经考过时返回 None。
pub async fn schedule_retest(
    db: &Db,
    concept_id: &str,
    front: &str,
    now: i64,
) -> AppResult<Option<i64>> {
    let front: String = front.trim().chars().take(MAX_FRONT_CHARS).collect();
    if front.is_empty() {
        return Err(AppError::Other("再考的题面是空的".into()));
    }
    let latest = feynman::attempts(db, &format!("concept:{concept_id}"), 1)
        .await?
        .into_iter()
        .next();
    let Some(latest) = latest.filter(|attempt| clearly_explained(&attempt.result)) else {
        return Ok(None);
    };
    let card_id = retest_card_id(concept_id);
    let existing: Option<(i64, i64)> = sqlx::query_as(
        "SELECT s.due_at, s.reps FROM cards c JOIN card_schedule s ON s.card_id = c.id WHERE c.id=?",
    )
    .bind(&card_id)
    .fetch_optional(&db.pool)
    .await?;
    if let Some((due_at, reps)) = existing {
        // 已经考过的那张是普通复习卡了，不再当成「排着的再考」报给界面。
        return Ok((reps == 0).then_some(due_at));
    }
    let course_id: Option<String> = sqlx::query_scalar("SELECT course_id FROM concepts WHERE id=?")
        .bind(concept_id)
        .fetch_optional(&db.pool)
        .await?;
    let Some(course_id) = course_id else {
        return Ok(None);
    };
    // 出处挂在这个知识点第一次出现的地方，答错了可以回看；挑一处按出处归类也认回它的。
    let by_video = course_occurrences_by_video(db, &course_id).await?;
    let occurrences: Vec<(String, i64)> = sqlx::query_as(
        "SELECT o.video_id, o.start_ms FROM concept_occurrences o
         JOIN videos v ON v.id = o.video_id AND v.deleted_at IS NULL
         WHERE o.concept_id = ? ORDER BY v.created_at, o.start_ms",
    )
    .bind(concept_id)
    .fetch_all(&db.pool)
    .await?;
    let anchor = occurrences
        .iter()
        .find(|(video_id, start_ms)| {
            concept_for_card(Some(*start_ms), occ_for(&by_video, Some(video_id))).as_deref()
                == Some(concept_id)
        })
        .or(occurrences.first())
        .cloned();
    let (video_id, source_ms) = anchor.map_or((None, None), |(v, ms)| (Some(v), Some(ms)));
    let back = latest
        .result
        .covered
        .iter()
        .map(|item| item.point.as_str())
        .chain(latest.result.missed.iter().map(|item| item.point.as_str()))
        .map(|point| format!("· {}", point.trim()))
        .collect::<Vec<_>>()
        .join("\n");
    let due_at = now + RETEST_DELAY_MS;

    let mut tx = db.begin_write().await?;
    let inserted = sqlx::query(
        "INSERT OR IGNORE INTO cards(id,video_id,course_id,kind,front,back,source_ms,created_at)
         VALUES (?,?,?,?,?,?,?,?)",
    )
    .bind(&card_id)
    .bind(&video_id)
    .bind(&course_id)
    .bind(RETEST_KIND)
    .bind(&front)
    .bind(&back)
    .bind(source_ms)
    .bind(now)
    .execute(&mut *tx)
    .await?
    .rows_affected()
        > 0;
    if !inserted {
        tx.rollback().await?;
        return Ok(
            sqlx::query_scalar("SELECT due_at FROM card_schedule WHERE card_id=?")
                .bind(&card_id)
                .fetch_optional(&db.pool)
                .await?,
        );
    }
    sqlx::query(
        "INSERT INTO card_schedule(card_id,due_at,ease,interval_days,reps,lapses,last_reviewed,stability,difficulty)
         VALUES (?,?,0,0,0,0,NULL,0,0)",
    )
    .bind(&card_id)
    .bind(due_at)
    .execute(&mut *tx)
    .await?;
    // 新卡按约定「建卡即到期」；这张要晚几天，用一条基线把排期钉住，
    // 别的设备收到卡和基线后重放出来的也是这一天。
    let baseline = serde_json::json!({
        "cardId": card_id,
        "stability": 0.0,
        "difficulty": 0.0,
        "intervalDays": 0,
        "reps": 0,
        "lapses": 0,
        "lastReviewed": null,
        "dueAt": due_at,
    });
    sqlx::query(
        "INSERT INTO study_events(kind,course_id,video_id,ts,duration_ms,meta_json,event_id)
         VALUES (?,?,?,?,0,?,?)",
    )
    .bind(crate::sync::apply::BASELINE_KIND)
    .bind(&course_id)
    .bind(&video_id)
    .bind(now)
    .bind(baseline.to_string())
    .bind(uuid::Uuid::new_v4().to_string())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(due_at))
}

#[tauri::command]
pub async fn cmd_concept_mastery(
    state: State<'_, AppState>,
    course_id: String,
) -> AppResult<Vec<ConceptMastery>> {
    concept_mastery(&state.db, &course_id, chrono::Utc::now().timestamp_millis()).await
}

#[tauri::command]
pub async fn cmd_log_quiz_answer(
    state: State<'_, AppState>,
    video_id: String,
    ref_ms: Option<i64>,
    outcome: String,
    question_type: String,
) -> AppResult<bool> {
    log_quiz_answer(
        &state.db,
        &video_id,
        ref_ms,
        &outcome,
        &question_type,
        chrono::Utc::now().timestamp_millis(),
    )
    .await
}

#[tauri::command]
pub async fn cmd_schedule_retest(
    state: State<'_, AppState>,
    concept_id: String,
    front: String,
) -> AppResult<Option<i64>> {
    schedule_retest(
        &state.db,
        &concept_id,
        &front,
        chrono::Utc::now().timestamp_millis(),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::srs::{generate_cards_from_quiz, quiz_card_id, review_card};
    use crate::pipeline::feynman::{CoveredPoint, MissedPoint, WrongPoint};

    fn ev(ts: i64, source: Source, weight: f64, score: f64) -> Evidence {
        Evidence {
            ts,
            source,
            weight,
            score,
        }
    }

    #[test]
    fn no_evidence_means_no_guess() {
        assert_eq!(assess(&[], 0), None);
    }

    #[test]
    fn little_evidence_does_not_claim_full_mastery() {
        let one = assess(&[ev(0, Source::Review, 1.0, 1.0)], 0).unwrap();
        assert!((one.mastery - 0.75).abs() < 1e-9, "一次答对只到 75%");
        assert_eq!(one.confidence, Confidence::Low);

        let many: Vec<Evidence> = (0..6).map(|_| ev(0, Source::Review, 1.0, 1.0)).collect();
        let many = assess(&many, 0).unwrap();
        assert!(many.mastery > 0.9);
        // 只有一种证据：再多也只是「一般」。
        assert_eq!(many.confidence, Confidence::Medium);
    }

    #[test]
    fn different_kinds_of_evidence_raise_confidence() {
        let items = [
            ev(0, Source::Review, 1.0, 1.0),
            ev(0, Source::Review, 1.0, 1.0),
            ev(0, Source::Explain, 1.5, 1.0),
            ev(0, Source::Retest, 2.0, 1.0),
        ];
        let assessment = assess(&items, 0).unwrap();
        assert_eq!(assessment.confidence, Confidence::High);
        assert!(assessment.mastery > 0.9);
    }

    #[test]
    fn old_evidence_fades_back_toward_unsure() {
        let items = [
            ev(0, Source::Review, 1.0, 1.0),
            ev(0, Source::Quiz, 1.0, 1.0),
        ];
        let fresh = assess(&items, 0).unwrap();
        let old = assess(&items, 180 * DAY_MS).unwrap();
        assert!(old.mastery < fresh.mastery);
        assert!(old.mastery > 0.5);
        assert_eq!(old.confidence, Confidence::Low);
    }

    #[test]
    fn wrong_answers_and_peeking_pull_mastery_down() {
        let items = [
            ev(
                0,
                Source::Quiz,
                quiz_weight("short"),
                quiz_score("wrong").unwrap(),
            ),
            ev(
                0,
                Source::Quiz,
                quiz_weight("single"),
                quiz_score("skip").unwrap(),
            ),
            ev(
                0,
                Source::Quiz,
                quiz_weight("judge"),
                quiz_score("correct").unwrap(),
            ),
        ];
        assert!(assess(&items, 0).unwrap().mastery < 0.4);
        assert_eq!(quiz_score("bogus"), None);
    }

    #[test]
    fn explanation_score_counts_points_and_mistakes() {
        let point = |p: &str| CoveredPoint {
            point: p.into(),
            quote: String::new(),
        };
        let missed = |p: &str| MissedPoint {
            point: p.into(),
            video_id: None,
            ref_ms: None,
        };
        let mut result = FeynmanResult {
            covered: vec![point("a"), point("b"), point("c")],
            missed: vec![missed("d")],
            wrong: vec![],
            comment: String::new(),
        };
        assert_eq!(explain_score(&result), Some(0.75));
        result.wrong.push(WrongPoint {
            quote: "x".into(),
            correction: "y".into(),
            video_id: None,
            ref_ms: None,
        });
        assert_eq!(explain_score(&result), Some(0.5));
        result.covered.clear();
        result.missed.clear();
        assert_eq!(explain_score(&result), Some(0.0));
        result.wrong.clear();
        assert_eq!(explain_score(&result), None);
    }

    async fn fresh_db() -> Db {
        Db::connect_and_migrate(&crate::db::test_db_path("mastery"))
            .await
            .unwrap()
    }

    /// 一门课、一个视频（两道题：5 秒、9 秒）、一个知识点 k1（1 秒处出现）。
    async fn seed(db: &Db) -> (String, String) {
        let dir = std::env::temp_dir();
        let course =
            crate::commands::courses::create_course(db, "c".into(), dir.to_string_lossy().into())
                .await
                .unwrap();
        let vid = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,source_type,file_path,data_dir,created_at)
             VALUES (?,?,'v','local','/tmp/v.mp4','/tmp/d',0)",
        )
        .bind(&vid)
        .bind(&course.id)
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO quizzes(video_id,questions_json,generated_at) VALUES (?,?,0)")
            .bind(&vid)
            .bind(r#"[{"stem":"Q1","answer":"A","ref_ms":5000},{"stem":"Q2","answer":"B","ref_ms":9000}]"#)
            .execute(&db.pool)
            .await
            .unwrap();
        generate_cards_from_quiz(db, &vid).await.unwrap();
        sqlx::query("INSERT INTO concepts(id,course_id,name,created_at) VALUES ('k1',?,'梯度',0)")
            .bind(&course.id)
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
        (course.id, vid)
    }

    async fn explain(db: &Db, concept_id: &str, result: &str, at: i64) {
        sqlx::query(
            "INSERT INTO feynman_attempts(id,topic_key,explanation,result_json,created_at)
             VALUES (?,?,'我的讲法',?,?)",
        )
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(format!("concept:{concept_id}"))
        .bind(result)
        .bind(at)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    const CLEAR: &str = r#"{"covered":[{"point":"沿负梯度走"},{"point":"步长看学习率"}],"missed":[],"wrong":[],"comment":""}"#;
    const UNCLEAR: &str = r#"{"covered":[],"missed":[{"point":"沿负梯度走","video_id":null,"ref_ms":null}],"wrong":[],"comment":""}"#;

    #[tokio::test]
    async fn mastery_collects_reviews_quiz_answers_and_explanations() {
        let db = fresh_db().await;
        let (course_id, vid) = seed(&db).await;
        let now = chrono::Utc::now().timestamp_millis();

        // 有卡、没证据：不给掌握度。
        let none = concept_mastery(&db, &course_id, now).await.unwrap();
        assert_eq!((none[0].cards, none[0].mastery), (2, None));

        review_card(&db, &quiz_card_id(&vid, "Q1"), 3, now)
            .await
            .unwrap();
        assert!(
            log_quiz_answer(&db, &vid, Some(9000), "correct", "short", now)
                .await
                .unwrap()
        );
        // 没有出处的题归不到知识点，不记。
        assert!(!log_quiz_answer(&db, &vid, None, "wrong", "single", now)
            .await
            .unwrap());
        assert!(
            log_quiz_answer(&db, &vid, Some(9000), "nope", "single", now)
                .await
                .is_err()
        );
        explain(&db, "k1", CLEAR, now).await;

        let mastery = concept_mastery(&db, &course_id, now).await.unwrap();
        assert_eq!(mastery.len(), 1);
        let k1 = &mastery[0];
        assert_eq!((k1.cards, k1.reviewed), (2, 1));
        assert!(
            (k1.retention.unwrap() - 1.0).abs() < 1e-6,
            "刚复习完记忆是 100%"
        );
        assert_eq!(
            k1.evidence,
            EvidenceCounts {
                reviews: 1,
                reviews_good: 1,
                quiz: 1,
                quiz_correct: 1,
                explains: 1,
                explains_clear: 1,
                ..Default::default()
            }
        );
        assert!(k1.mastery.unwrap() > 0.85);
        assert_eq!(k1.confidence, Some(Confidence::Medium));
        assert_eq!(k1.last_evidence_at, Some(now));

        let later = concept_mastery(&db, &course_id, now + 30 * DAY_MS)
            .await
            .unwrap();
        assert!(later[0].retention.unwrap() < 0.9, "一个月不复习就褪色");
        assert!(later[0].mastery.unwrap() < k1.mastery.unwrap());
    }

    #[tokio::test]
    async fn retest_is_scheduled_only_after_a_clear_explanation() {
        let db = fresh_db().await;
        let (course_id, vid) = seed(&db).await;
        let now = chrono::Utc::now().timestamp_millis();
        let front = "不看资料，讲讲「梯度」";

        assert_eq!(schedule_retest(&db, "k1", front, now).await.unwrap(), None);
        explain(&db, "k1", UNCLEAR, now).await;
        assert_eq!(schedule_retest(&db, "k1", front, now).await.unwrap(), None);

        explain(&db, "k1", CLEAR, now + 1).await;
        let due = schedule_retest(&db, "k1", front, now + 2).await.unwrap();
        assert_eq!(due, Some(now + 2 + RETEST_DELAY_MS));
        // 再讲清一次：还是那一张，到期日不动。
        assert_eq!(
            schedule_retest(&db, "k1", front, now + 5).await.unwrap(),
            due
        );

        let (kind, video_id, source_ms, back): (String, Option<String>, Option<i64>, String) =
            sqlx::query_as("SELECT kind, video_id, source_ms, back FROM cards WHERE id='t:k1'")
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(kind, RETEST_KIND);
        assert_eq!(
            (video_id.as_deref(), source_ms),
            (Some(vid.as_str()), Some(1000))
        );
        assert_eq!(back, "· 沿负梯度走\n· 步长看学习率");

        // 现在还没到期，三天后才进复习队列。
        let due_now: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM card_schedule WHERE card_id='t:k1' AND due_at <= ?",
        )
        .bind(now + 2)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(due_now, 0);
        let pending = concept_mastery(&db, &course_id, now + 3).await.unwrap();
        assert_eq!(pending[0].retest_due_at, due);
        assert_eq!(pending[0].cards, 3);

        // 按事件重放出来的排期和本地写的一致（别的设备收到的是同一天）。
        let mut tx = db.begin_write().await.unwrap();
        let folded = crate::sync::apply::fold_schedule(&mut tx, "t:k1", now + 2)
            .await
            .unwrap();
        tx.rollback().await.unwrap();
        assert_eq!(Some(folded.due_at), due);

        // 考过：算一次隔天再考通过，之后的复习就是普通复习。
        let later = due.unwrap() + 1000;
        review_card(&db, "t:k1", 3, later).await.unwrap();
        review_card(&db, "t:k1", 4, later + DAY_MS).await.unwrap();
        let after = concept_mastery(&db, &course_id, later + DAY_MS)
            .await
            .unwrap();
        let counts = &after[0].evidence;
        assert_eq!((counts.retests, counts.retests_passed), (1, 1));
        assert_eq!((counts.reviews, counts.reviews_good), (1, 1));
        assert_eq!(after[0].retest_due_at, None);
        // 考过以后再讲清：不再报「排着的再考」。
        assert_eq!(
            schedule_retest(&db, "k1", front, later + 2 * DAY_MS)
                .await
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn retest_needs_a_real_concept() {
        let db = fresh_db().await;
        seed(&db).await;
        let now = chrono::Utc::now().timestamp_millis();
        explain(&db, "ghost", CLEAR, now).await;
        assert_eq!(
            schedule_retest(&db, "ghost", "题", now).await.unwrap(),
            None
        );
        assert!(schedule_retest(&db, "k1", "  ", now).await.is_err());
    }
}
