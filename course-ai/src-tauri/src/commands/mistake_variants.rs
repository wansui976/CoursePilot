//! 错题变式：错题连对三次之后，再做对一道同类题（换了数字、情境或问法）才算赢回来。
//!
//! 出题和校验在 `pipeline/quiz_variant.rs`，这里管规则和存取：
//!
//! - 用户正在复习一张连对了两次的错题时出题（不在后台预先出），出过没做的直接拿来用，
//!   一张卡一天最多出两道；错题本里也能自己点「来一道变式」、模拟考里也能照错题出几道新题
//!   （都走 [`request_variant`]），做对了记着，这一轮连对够三次就不用再做；
//! - 变式没做对（或标了「猜的」）：原题留在错题本里，变式自己也做成一张 `variant` 卡进错题本；
//! - 默认的规则始终是连对三次就离开，变式只会把卡**多留一阵**（[`holds`]）：没配模型、出题失败、
//!   到了预算、关掉开关，都自动回到老规则；没做对变式之后原题又连对三次也放行，不会卡死在里面。

use crate::commands::courses::AppState;
use crate::commands::quiz_answers::{clip_answer, CONFIDENCES, OUTCOMES, QUIZ_EVENT_KIND};
use crate::commands::srs::{
    card_back, concept_for_card, course_occurrences_by_video, occ_for, question_for_card,
    quiz_card_id, review_card, DAY_MS,
};
use crate::commands::study_marks::{open_mistake, MISTAKE_STREAK_TO_CLEAR};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::profiles::AiTask;
use crate::pipeline::quiz_variant::{self, VariantInput};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use tauri::State;

/// 设置项：`"false"` 是关，没设过算开。
pub const SETTING: &str = "mistake_variant";
/// 一张错题一天最多出几道变式。
const MAX_PER_DAY: i64 = 2;
/// 连对到几次时开始出：再对一次就够离开错题本了。
const START_STREAK: i64 = MISTAKE_STREAK_TO_CLEAR - 1;

/// 一道出好、还没做的变式。
#[derive(Debug, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct MistakeVariant {
    pub id: String,
    /// 题目原样带上（前端和练习同一套清洗、渲染、判分）。
    pub question: Value,
    /// 比原题换了什么。
    #[cfg_attr(
        test,
        ts(type = "\"number\" | \"context\" | \"reverse\" | \"wording\"")
    )]
    pub changed: String,
}

#[derive(Debug, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct VariantAnswered {
    /// 做对了、不是猜的：原题离开错题本。
    pub won: bool,
}

/// 一张错题的变式做得怎么样了。
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub(crate) struct CardVariants {
    /// 最近做的那道：什么时候做的、做对没有。
    answered: Option<(i64, bool)>,
    /// 出好了还没做的那道是什么时候出的。
    waiting: Option<i64>,
}

impl CardVariants {
    /// 最近一次答错之后做过变式，最近那道做对了：这一轮不用再做。
    pub(crate) fn won_since_break(&self, ratings: &[(i64, i64)]) -> bool {
        self.answered
            .is_some_and(|(at, passed)| passed && at > last_break(ratings))
    }
}

pub async fn enabled(db: &Db) -> AppResult<bool> {
    Ok(crate::commands::settings::get_setting(db, SETTING)
        .await?
        .as_deref()
        != Some("false"))
}

fn passed(outcome: Option<&str>, confidence: Option<&str>) -> bool {
    outcome == Some("correct") && confidence != Some("guess")
}

/// 这些卡各自的变式。作答读学习事件（别的设备上做的也算），没做的读本机出好的题。
/// 规则关着时谁都没有。
pub(crate) async fn variants_of(
    db: &Db,
    card_ids: &[String],
) -> AppResult<HashMap<String, CardVariants>> {
    let mut out: HashMap<String, CardVariants> = HashMap::new();
    if card_ids.is_empty() || !enabled(db).await? {
        return Ok(out);
    }
    let scope = serde_json::to_string(card_ids)?;
    let answered: Vec<(i64, String)> = sqlx::query_as(
        "SELECT ts, meta_json FROM study_events
         WHERE kind = ? AND json_valid(meta_json)
           AND json_extract(meta_json, '$.variantOf') IN (SELECT value FROM json_each(?))
         ORDER BY ts, id",
    )
    .bind(QUIZ_EVENT_KIND)
    .bind(&scope)
    .fetch_all(&db.pool)
    .await?;
    for (at, meta) in answered {
        let Ok(meta) = serde_json::from_str::<Value>(&meta) else {
            continue;
        };
        let text = |key: &str| meta.get(key).and_then(Value::as_str);
        let Some(card) = text("variantOf") else {
            continue;
        };
        let passed = passed(text("outcome"), text("confidence"));
        out.entry(card.to_string()).or_default().answered = Some((at, passed));
    }
    let waiting: Vec<(String, i64)> = sqlx::query_as(
        "SELECT card_id, MAX(created_at) FROM mistake_variants
         WHERE answered_at IS NULL AND card_id IN (SELECT value FROM json_each(?))
         GROUP BY card_id",
    )
    .bind(&scope)
    .fetch_all(&db.pool)
    .await?;
    for (card, at) in waiting {
        out.entry(card).or_default().waiting = Some(at);
    }
    Ok(out)
}

/// 连对够了的错题还要不要留着。`ratings` 是这张卡的（时间, 评分），按时间升序。
///
/// 只看最近一次答错之后的变式：最近做的那道没做对、或出好了还没做就留着；
/// 那之后原题又连对三次则放行。
pub(crate) fn holds(variants: Option<&CardVariants>, ratings: &[(i64, i64)]) -> bool {
    let Some(variants) = variants.filter(|variants| !variants.won_since_break(ratings)) else {
        return false;
    };
    let Some(at) = variants
        .answered
        .map(|(at, _)| at)
        .max(variants.waiting)
        .filter(|at| *at > last_break(ratings))
    else {
        return false;
    };
    let since = ratings.iter().filter(|(ts, _)| *ts > at).count() as i64;
    since < MISTAKE_STREAK_TO_CLEAR
}

/// 最近一次没答对（评分不到 3）的时间。
fn last_break(ratings: &[(i64, i64)]) -> i64 {
    ratings
        .iter()
        .rev()
        .find(|(_, rating)| *rating < 3)
        .map_or(i64::MIN, |(ts, _)| *ts)
}

struct Original {
    video_id: String,
    course_id: String,
    front: String,
    source_ms: Option<i64>,
    questions_json: Option<String>,
}

/// 复习到一张错题时要接着做的变式：连对了两次、再对一次就够了的错题才有。
/// 出过没做的直接给；该出的现出一道。不需要（这一轮已经做对过一道）、出不了（没配模型、
/// 到了预算、两次没过校验、请求失败）都是 None，照老规则走。
pub async fn prepare_variant(
    db: &Db,
    card_id: &str,
    now: i64,
) -> AppResult<Option<MistakeVariant>> {
    let Some(open) = open_mistake(db, card_id).await? else {
        return Ok(None);
    };
    if open.streak < START_STREAK || open.variant_won || !enabled(db).await? {
        return Ok(None);
    }
    let Some(card) = original(db, card_id).await? else {
        return Ok(None);
    };
    if let Some(ready) = waiting_variant(db, card_id, open.streak, now).await? {
        return Ok(Some(ready));
    }
    if made_today(db, card_id, now).await? >= MAX_PER_DAY {
        return Ok(None);
    }
    let Some(input) = variant_input(db, card_id, &card).await? else {
        return Ok(None);
    };
    if crate::usage_log::over_budget_message(db).await.is_some() {
        return Ok(None);
    }
    // 用户在复习，但这道题不是他点出来的：碰上 ChatGPT 套餐按后台任务算，没同意就不用它。
    let resolved =
        crate::llm::chatgpt::in_background(crate::commands::ai::provider_for_db(db, AiTask::Quiz))
            .await?;
    let Some(model) = resolved else {
        return Ok(None);
    };
    match make_variant(db, card_id, &card.video_id, &input, model, now).await {
        Ok(variant) => Ok(variant),
        Err(error) => {
            tracing::warn!(%error, "错题变式没出成，照老规则走");
            Ok(None)
        }
    }
}

/// 错题本里点的「来一道变式」：连对几次都行，规则关着也能做。和复习时自动出的是同一套
/// （出过没做的先拿来用，一天最多两道）；今天已经出够了是 None，别的出不了的原因照实报错。
pub async fn request_variant(
    db: &Db,
    card_id: &str,
    now: i64,
) -> AppResult<Option<MistakeVariant>> {
    let Some(open) = open_mistake(db, card_id).await? else {
        return Err(AppError::Other("这道题已经不在错题本里了。".into()));
    };
    let gone = || AppError::Other("原题已经不在题库里，出不了变式题。".into());
    let card = original(db, card_id).await?.ok_or_else(gone)?;
    if let Some(ready) = waiting_variant(db, card_id, open.streak, now).await? {
        return Ok(Some(ready));
    }
    if made_today(db, card_id, now).await? >= MAX_PER_DAY {
        return Ok(None);
    }
    let input = variant_input(db, card_id, &card).await?.ok_or_else(gone)?;
    let model = crate::commands::ai::require_provider(db, AiTask::Quiz).await?;
    match make_variant(db, card_id, &card.video_id, &input, model, now).await? {
        Some(variant) => Ok(Some(variant)),
        None => Err(AppError::Other("这次没出成合适的变式题。".into())),
    }
}

/// 这张错题现在还给得出变式：有出好没做的，或者今天还没出够。
pub(crate) async fn can_take_variant(db: &Db, card_id: &str, now: i64) -> AppResult<bool> {
    let waiting: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM mistake_variants WHERE card_id = ? AND answered_at IS NULL)",
    )
    .bind(card_id)
    .fetch_one(&db.pool)
    .await?;
    Ok(waiting || made_today(db, card_id, now).await? < MAX_PER_DAY)
}

async fn original(db: &Db, card_id: &str) -> AppResult<Option<Original>> {
    let row: Option<(String, String, String, Option<i64>, Option<String>)> = sqlx::query_as(
        "SELECT v.id, v.course_id, c.front, c.source_ms, q.questions_json
         FROM cards c JOIN videos v ON v.id = c.video_id
         LEFT JOIN quizzes q ON q.video_id = v.id
         WHERE c.id = ? AND c.kind = 'quiz' AND v.deleted_at IS NULL",
    )
    .bind(card_id)
    .fetch_optional(&db.pool)
    .await?;
    Ok(row.map(
        |(video_id, course_id, front, source_ms, questions_json)| Original {
            video_id,
            course_id,
            front,
            source_ms,
            questions_json,
        },
    ))
}

async fn made_today(db: &Db, card_id: &str, now: i64) -> AppResult<i64> {
    Ok(sqlx::query_scalar(
        "SELECT COUNT(*) FROM mistake_variants WHERE card_id = ? AND created_at > ?",
    )
    .bind(card_id)
    .bind(now - DAY_MS)
    .fetch_one(&db.pool)
    .await?)
}

/// 请模型出一道，存下来。两次都没过校验是 None。
async fn make_variant(
    db: &Db,
    card_id: &str,
    video_id: &str,
    input: &VariantInput,
    (provider, model): (crate::llm::Provider, String),
    now: i64,
) -> AppResult<Option<MistakeVariant>> {
    let made = crate::usage_log::scoped(
        crate::usage_log::UsageScope::video(video_id),
        quiz_variant::generate(&provider, &model, input),
    )
    .await?;
    let Some(variant) = made else {
        return Ok(None);
    };
    save_variant(
        db,
        card_id,
        serde_json::to_value(&variant.question)?,
        &variant.changed,
        chrono::Utc::now().timestamp_millis().max(now),
    )
    .await
    .map(Some)
}

async fn save_variant(
    db: &Db,
    card_id: &str,
    question: Value,
    changed: &str,
    now: i64,
) -> AppResult<MistakeVariant> {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO mistake_variants(id, card_id, question_json, changed, created_at)
         VALUES (?,?,?,?,?)",
    )
    .bind(&id)
    .bind(card_id)
    .bind(question.to_string())
    .bind(changed)
    .bind(now)
    .execute(&db.pool)
    .await?;
    Ok(MistakeVariant {
        id,
        question,
        changed: changed.to_string(),
    })
}

/// 出好了还没做的那道。这一轮刚连对两次时，出题时间改到现在：它要管的是这一轮，
/// 不管它是上一轮答错之前出的还是之后才出好的（[`holds`] 按这个时间数后来又对了几次）。
async fn waiting_variant(
    db: &Db,
    card_id: &str,
    streak: i64,
    now: i64,
) -> AppResult<Option<MistakeVariant>> {
    let row: Option<(String, String, String)> = sqlx::query_as(
        "SELECT id, question_json, changed FROM mistake_variants
         WHERE card_id = ? AND answered_at IS NULL ORDER BY created_at DESC LIMIT 1",
    )
    .bind(card_id)
    .fetch_optional(&db.pool)
    .await?;
    let Some((id, question, changed)) = row else {
        return Ok(None);
    };
    if streak < MISTAKE_STREAK_TO_CLEAR {
        sqlx::query("UPDATE mistake_variants SET created_at = ? WHERE id = ?")
            .bind(now)
            .bind(&id)
            .execute(&db.pool)
            .await?;
    }
    Ok(Some(MistakeVariant {
        id,
        question: serde_json::from_str(&question)?,
        changed,
    }))
}

/// 凑齐出题的材料；原题已经不在题库里时为 None。
async fn variant_input(db: &Db, card_id: &str, card: &Original) -> AppResult<Option<VariantInput>> {
    let Some(original) = card
        .questions_json
        .as_deref()
        .and_then(|bank| question_for_card(bank, &card.front))
        .and_then(|raw| crate::pipeline::ai::validate_question(&raw, None))
        .filter(|original| crate::pipeline::quiz_variant::has_variants(original.kind))
    else {
        return Ok(None);
    };
    let wrong_answer: Option<String> = sqlx::query_scalar(
        "SELECT json_extract(meta_json, '$.answer') FROM study_events
         WHERE kind = ? AND video_id = ? AND json_valid(meta_json)
           AND json_extract(meta_json, '$.cardId') = ?
           AND json_extract(meta_json, '$.outcome') <> 'correct'
           AND json_extract(meta_json, '$.answer') IS NOT NULL
         ORDER BY ts DESC LIMIT 1",
    )
    .bind(QUIZ_EVENT_KIND)
    .bind(&card.video_id)
    .bind(card_id)
    .fetch_optional(&db.pool)
    .await?;
    let by_video = course_occurrences_by_video(db, &card.course_id).await?;
    let concept = match concept_for_card(card.source_ms, occ_for(&by_video, Some(&card.video_id))) {
        Some(id) => {
            sqlx::query_scalar("SELECT name FROM concepts WHERE id = ?")
                .bind(id)
                .fetch_optional(&db.pool)
                .await?
        }
        None => None,
    };
    let excerpt = crate::pipeline::quiz::excerpt_around(db, &card.video_id, card.source_ms).await?;
    Ok(Some(VariantInput {
        original,
        wrong_answer,
        excerpt,
        concept,
    }))
}

/// 记下变式做得怎么样：作答记一条学习事件；没做对（或猜对）的变式自己进错题本。
pub async fn answer_variant(
    db: &Db,
    variant_id: &str,
    outcome: &str,
    confidence: Option<&str>,
    answer: Option<&str>,
    now: i64,
) -> AppResult<VariantAnswered> {
    if !OUTCOMES.contains(&outcome) {
        return Err(AppError::Other(format!("unknown quiz outcome: {outcome}")));
    }
    if let Some(level) = confidence.filter(|level| !CONFIDENCES.contains(level)) {
        return Err(AppError::Other(format!("unknown confidence: {level}")));
    }
    let row: Option<(String, String, String, Option<String>)> = sqlx::query_as(
        "SELECT m.card_id, m.question_json, v.id, v.course_id
         FROM mistake_variants m
         JOIN cards c ON c.id = m.card_id
         JOIN videos v ON v.id = c.video_id
         WHERE m.id = ? AND v.deleted_at IS NULL",
    )
    .bind(variant_id)
    .fetch_optional(&db.pool)
    .await?;
    let Some((card_id, question_json, video_id, course_id)) = row else {
        return Err(AppError::NotFound(format!("mistake variant {variant_id}")));
    };
    let question: Value = serde_json::from_str(&question_json)?;
    let stem = question
        .get("stem")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let ref_ms = question.get("ref_ms").and_then(Value::as_i64);
    let won = passed(Some(outcome), confidence);
    let variant_card = variant_card_id(&video_id, stem);

    let mut tx = db.begin_write().await?;
    let marked = sqlx::query(
        "UPDATE mistake_variants SET answered_at = ? WHERE id = ? AND answered_at IS NULL",
    )
    .bind(now)
    .bind(variant_id)
    .execute(&mut *tx)
    .await?;
    if marked.rows_affected() == 0 {
        // 同一道题交了两次（连点）：第一次已经记下了。
        return Ok(VariantAnswered { won });
    }
    if !won {
        sqlx::query(
            "INSERT OR IGNORE INTO cards(id,video_id,course_id,kind,front,back,source_ms,created_at,question_json)
             VALUES (?,?,?,'variant',?,?,?,?,?)",
        )
        .bind(&variant_card)
        .bind(&video_id)
        .bind(&course_id)
        .bind(stem)
        .bind(card_back(&question))
        .bind(ref_ms)
        .bind(now)
        .bind(&question_json)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT OR IGNORE INTO card_schedule(card_id,due_at,ease,interval_days,reps,lapses,last_reviewed,stability,difficulty)
             VALUES (?,?,0,0,0,0,NULL,0,0)",
        )
        .bind(&variant_card)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }
    let meta = json!({
        "cardId": variant_card,
        "variantOf": card_id,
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
    .bind(&video_id)
    .bind(now)
    .bind(meta.to_string())
    .bind(uuid::Uuid::new_v4().to_string())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    if !won {
        review_card(db, &variant_card, 1, now).await?;
    }
    Ok(VariantAnswered { won })
}

/// 变式卡的 id：和测验卡一样按题干算，换个前缀，重新出题清理旧测验卡时碰不到它。
fn variant_card_id(video_id: &str, stem: &str) -> String {
    let id = quiz_card_id(video_id, stem);
    format!("v{}", id.strip_prefix('q').unwrap_or(&id))
}

#[tauri::command]
pub async fn cmd_prepare_variant(
    state: State<'_, AppState>,
    card_id: String,
) -> AppResult<Option<MistakeVariant>> {
    prepare_variant(&state.db, &card_id, chrono::Utc::now().timestamp_millis()).await
}

#[tauri::command]
pub async fn cmd_request_variant(
    state: State<'_, AppState>,
    card_id: String,
) -> AppResult<Option<MistakeVariant>> {
    request_variant(&state.db, &card_id, chrono::Utc::now().timestamp_millis()).await
}

#[tauri::command]
pub async fn cmd_answer_variant(
    state: State<'_, AppState>,
    variant_id: String,
    outcome: String,
    confidence: Option<String>,
    answer: Option<String>,
) -> AppResult<VariantAnswered> {
    answer_variant(
        &state.db,
        &variant_id,
        &outcome,
        confidence.as_deref(),
        answer.as_deref(),
        chrono::Utc::now().timestamp_millis(),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::mock_exam;
    use crate::commands::quiz_answers::{quiz_calibration, record_quiz_answer};
    use crate::commands::settings::set_setting;
    use crate::commands::srs::due_cards;
    use crate::commands::study_marks::{concept_mastery, mistake_cards, review_mistake};
    use crate::llm::test_server::{route, serve, Routes, Seen};
    use std::slice::from_ref;
    use std::sync::{Arc, Mutex};

    const MIN: i64 = 60_000;

    struct Fixture {
        db: Db,
        course: String,
        video: String,
        card: String,
        now: i64,
        seen: Arc<Mutex<Vec<Seen>>>,
        routes: Routes,
        _dir: tempfile::TempDir,
    }

    fn reply(question: Value) -> crate::llm::test_server::Route {
        let body = json!({
            "choices": [{"message": {"role": "assistant", "content": question.to_string()}}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5}
        });
        route(
            "POST",
            "/v1/chat/completions",
            200,
            "application/json",
            body.to_string(),
        )
    }

    fn good(answer: &str) -> Value {
        json!({
            "type": "single",
            "stem": format!("质量 4 kg 的箱子受到 20 N 的合力，加速度多大？（{answer}）"),
            "options": ["5 m/s^2", "0.2 m/s^2", "80 m/s^2", "16 m/s^2"],
            "answer": "5 m/s^2", "explanation": "a = F/m", "changed": "number", "check": "20/4"
        })
    }

    /// 一道做错过的题，已经连对两次；配好一个假模型。
    async fn fixture(replies: Vec<Value>) -> Fixture {
        let (db, dir) = crate::llm::test_server::temp_db().await;
        let (base, seen, routes) = serve(replies.into_iter().map(reply).collect()).await;
        let profiles = json!([{
            "id": "p1", "name": "假模型", "kind": "openai", "base_url": format!("{base}/v1"),
            "model": "fake", "key_required": false
        }]);
        set_setting(&db, "llm_profiles", &profiles.to_string())
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "物理".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap()
        .id;
        let video = "video-1".to_string();
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,source_type,file_path,data_dir,created_at)
             VALUES (?,?,'牛顿第二定律','local','/tmp/v.mp4','/tmp/d',0)",
        )
        .bind(&video)
        .bind(&course)
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text)
             VALUES (?,0,60000,65000,'合力等于质量乘加速度')",
        )
        .bind(&video)
        .execute(&db.pool)
        .await
        .unwrap();
        let bank = json!([
            {"type": "single", "stem": "质量 6 kg 的物体受到 12 N 的合力，加速度是多少？",
             "options": ["2 m/s^2", "0.5 m/s^2", "72 m/s^2", "18 m/s^2"],
             "answer": "2 m/s^2", "ref_ms": 61000},
            {"type": "short", "stem": "为什么质量越大越难推动？", "answer": "惯性大", "ref_ms": 62000}
        ]);
        sqlx::query("INSERT INTO quizzes(video_id,questions_json,generated_at) VALUES (?,?,0)")
            .bind(&video)
            .bind(bank.to_string())
            .execute(&db.pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO concepts(id,course_id,name,created_at) VALUES ('k1',?,'牛顿第二定律',0)",
        )
        .bind(&course)
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO concept_occurrences(concept_id,video_id,start_ms) VALUES ('k1',?,50000)",
        )
        .bind(&video)
        .execute(&db.pool)
        .await
        .unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        let start = now - 60 * MIN;
        let stem = "质量 6 kg 的物体受到 12 N 的合力，加速度是多少？";
        record_quiz_answer(
            &db,
            &video,
            stem,
            "wrong",
            None,
            Some("  0.5 m/s^2 "),
            start,
        )
        .await
        .unwrap();
        let card = quiz_card_id(&video, stem);
        for step in 1..=2 {
            review_card(&db, &card, 3, start + step * MIN)
                .await
                .unwrap();
        }
        Fixture {
            db,
            course,
            video,
            card,
            now,
            seen,
            routes,
            _dir: dir,
        }
    }

    async fn book(f: &Fixture) -> Vec<(String, i64, bool)> {
        mistake_cards(&f.db, None)
            .await
            .unwrap()
            .into_iter()
            .map(|card| (card.card_id, card.streak, card.needs_variant))
            .collect()
    }

    #[tokio::test]
    async fn a_mistake_leaves_the_book_only_after_its_variant_is_answered_right() {
        let f = fixture(vec![good("a")]).await;
        let variant = prepare_variant(&f.db, &f.card, f.now)
            .await
            .unwrap()
            .expect("连对两次就出变式");
        assert_eq!(variant.changed, "number");
        assert_eq!(variant.question["ref_ms"], 61000);
        // 请求里带了原题、当时答错的、讲稿和知识点。
        let sent = f.seen.lock().unwrap()[0].body.clone();
        for part in [
            "质量 6 kg",
            "学生做错时答的是：0.5 m/s^2",
            "合力等于质量乘加速度",
            "牛顿第二定律",
        ] {
            assert!(sent.contains(part), "请求里没有「{part}」");
        }
        // 再打开还是这道，不重出。
        let again = prepare_variant(&f.db, &f.card, f.now + 1).await.unwrap();
        assert_eq!(again.as_ref(), Some(&variant));
        assert_eq!(f.seen.lock().unwrap().len(), 1);

        review_mistake(&f.db, &f.card, 3, f.now + 10).await.unwrap();
        assert_eq!(
            book(&f).await,
            [(f.card.clone(), 3, true)],
            "变式还没做，先留着"
        );

        let answered = answer_variant(
            &f.db,
            &variant.id,
            "correct",
            Some("sure"),
            None,
            f.now + 20,
        )
        .await
        .unwrap();
        assert!(answered.won);
        assert_eq!(book(&f).await, []);
        assert!(prepare_variant(&f.db, &f.card, f.now + 30)
            .await
            .unwrap()
            .is_none());
        assert!(review_mistake(&f.db, &f.card, 3, f.now + 40).await.is_err());

        let k1 = concept_mastery(&f.db, &f.course, f.now + 50)
            .await
            .unwrap()
            .remove(0);
        assert_eq!((k1.variants, k1.variants_right), (1, 1));
        let sure = &quiz_calibration(&f.db, None).await.unwrap()[0];
        assert_eq!(
            (sure.answered, sure.correct),
            (1, 1),
            "变式也算进把握和实际"
        );
    }

    #[tokio::test]
    async fn a_missed_variant_joins_the_book_and_keeps_the_original_there() {
        let f = fixture(vec![good("a"), good("b")]).await;
        let first = prepare_variant(&f.db, &f.card, f.now)
            .await
            .unwrap()
            .unwrap();
        review_mistake(&f.db, &f.card, 3, f.now + 10).await.unwrap();
        let missed = answer_variant(
            &f.db,
            &first.id,
            "wrong",
            None,
            Some("0.2 m/s^2"),
            f.now + 20,
        )
        .await
        .unwrap();
        assert!(!missed.won);
        // 连点两下不记两次。
        answer_variant(&f.db, &first.id, "correct", None, None, f.now + 21)
            .await
            .unwrap();

        let open = book(&f).await;
        assert_eq!(open.len(), 2);
        assert!(
            open.contains(&(f.card.clone(), 3, true)),
            "原题留着，连对次数不清零：{open:?}"
        );
        let own = open
            .iter()
            .find(|(id, _, _)| *id != f.card)
            .unwrap()
            .clone();
        assert!(own.0.starts_with("v:video-1:"));
        assert_eq!((own.1, own.2), (0, false));

        // 变式卡复习时带着能点的选项。
        let due = due_cards(&f.db, f.now + 10 * MIN, 20).await.unwrap();
        let card = due.iter().find(|card| card.id == own.0).unwrap();
        assert_eq!(card.question_type.as_deref(), Some("single"));
        assert_eq!(
            card.correct_options.as_deref(),
            Some(&["5 m/s^2".to_string()][..])
        );
        // 从错题本复习也一样：题在卡自己身上，不在题库里。
        let list = mistake_cards(&f.db, None).await.unwrap();
        let in_book = list.iter().find(|card| card.card_id == own.0).unwrap();
        assert_eq!(in_book.question_type, card.question_type);
        assert_eq!(in_book.options, card.options);
        assert_eq!(in_book.correct_options, card.correct_options);
        // 变式不再出变式。
        for step in 1..=2 {
            review_mistake(&f.db, &own.0, 3, f.now + step * MIN)
                .await
                .unwrap();
        }
        assert!(prepare_variant(&f.db, &own.0, f.now + 3 * MIN)
            .await
            .unwrap()
            .is_none());

        // 原题下次复习换一道；一天最多两道。
        let second = prepare_variant(&f.db, &f.card, f.now + 4 * MIN)
            .await
            .unwrap()
            .unwrap();
        assert_ne!(second.id, first.id);
        answer_variant(
            &f.db,
            &second.id,
            "correct",
            Some("guess"),
            None,
            f.now + 5 * MIN,
        )
        .await
        .unwrap();
        assert!(
            book(&f).await.contains(&(f.card.clone(), 3, true)),
            "猜对的不算赢回来"
        );
        assert!(prepare_variant(&f.db, &f.card, f.now + 6 * MIN)
            .await
            .unwrap()
            .is_none());
        assert_eq!(f.seen.lock().unwrap().len(), 2);

        // 出不了变式也不会卡死：原题又连对三次就放行。
        for step in 7..=9 {
            review_mistake(&f.db, &f.card, 3, f.now + step * MIN)
                .await
                .unwrap();
        }
        assert!(!book(&f).await.iter().any(|(id, _, _)| *id == f.card));
    }

    #[tokio::test]
    async fn without_a_usable_variant_the_old_rule_applies() {
        // 模型算错了数，改一次还是错。
        let mut wrong = good("a");
        wrong["answer"] = json!("80 m/s^2");
        let f = fixture(vec![wrong]).await;
        assert!(prepare_variant(&f.db, &f.card, f.now)
            .await
            .unwrap()
            .is_none());
        assert_eq!(f.seen.lock().unwrap().len(), 2, "最多重出一次");
        assert!(f.seen.lock().unwrap()[1]
            .body
            .contains("上一次出的题不能用"));
        // 请求失败。
        f.routes.lock().unwrap().clear();
        assert!(prepare_variant(&f.db, &f.card, f.now)
            .await
            .unwrap()
            .is_none());
        // 没配模型。
        set_setting(&f.db, "llm_profiles", "[]").await.unwrap();
        assert!(prepare_variant(&f.db, &f.card, f.now)
            .await
            .unwrap()
            .is_none());
        review_mistake(&f.db, &f.card, 3, f.now + 10).await.unwrap();
        assert_eq!(book(&f).await, []);
    }

    #[tokio::test]
    async fn turning_the_rule_off_releases_waiting_mistakes() {
        let f = fixture(vec![good("a")]).await;
        prepare_variant(&f.db, &f.card, f.now)
            .await
            .unwrap()
            .unwrap();
        review_mistake(&f.db, &f.card, 3, f.now + 10).await.unwrap();
        assert_eq!(book(&f).await.len(), 1);
        set_setting(&f.db, SETTING, "false").await.unwrap();
        assert_eq!(book(&f).await, []);
        assert!(prepare_variant(&f.db, &f.card, f.now + 20)
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn an_unanswered_variant_is_kept_for_the_next_round() {
        let f = fixture(vec![good("a")]).await;
        let variant = prepare_variant(&f.db, &f.card, f.now)
            .await
            .unwrap()
            .unwrap();
        // 又答错了：这一轮重来，变式留着。
        review_mistake(&f.db, &f.card, 1, f.now + 10).await.unwrap();
        assert!(prepare_variant(&f.db, &f.card, f.now + 11)
            .await
            .unwrap()
            .is_none());
        for step in 1..=2 {
            review_mistake(&f.db, &f.card, 3, f.now + step * MIN)
                .await
                .unwrap();
        }
        let kept = prepare_variant(&f.db, &f.card, f.now + 2 * MIN + 1)
            .await
            .unwrap();
        assert_eq!(kept.map(|v| v.id), Some(variant.id));
        assert_eq!(f.seen.lock().unwrap().len(), 1);
        review_mistake(&f.db, &f.card, 3, f.now + 3 * MIN)
            .await
            .unwrap();
        assert_eq!(book(&f).await, [(f.card.clone(), 3, true)]);
    }

    #[tokio::test]
    async fn a_short_answer_mistake_gets_a_short_answer_variant() {
        let f = fixture(vec![json!({
            "type": "short", "stem": "空车和满载的卡车用同样的力刹车，为什么满载的停得更慢？",
            "answer": "满载的质量大，同样的力产生的加速度小，速度降得慢。",
            "key_points": ["质量大", "加速度小"], "changed": "context"
        })])
        .await;
        let stem = "为什么质量越大越难推动？";
        let at = f.now - 50 * MIN;
        record_quiz_answer(&f.db, &f.video, stem, "partial", None, Some("因为重"), at)
            .await
            .unwrap();
        let card = quiz_card_id(&f.video, stem);
        for step in 1..=2 {
            review_card(&f.db, &card, 3, at + step * MIN).await.unwrap();
        }
        let variant = prepare_variant(&f.db, &card, f.now).await.unwrap().unwrap();
        assert_eq!(variant.question["type"], "short");
        assert_eq!(
            variant.question["key_points"],
            json!(["质量大", "加速度小"])
        );
        let sent = f.seen.lock().unwrap()[0].body.clone();
        for part in ["原题（简答）", "学生做错时答的是：因为重", "correct 是改错"]
        {
            assert!(sent.contains(part), "请求里没有「{part}」");
        }

        // 只答到一部分：留在错题本里，变式自己做成一张翻面卡。
        review_mistake(&f.db, &card, 3, f.now + 10).await.unwrap();
        let half = answer_variant(
            &f.db,
            &variant.id,
            "partial",
            None,
            Some("车重"),
            f.now + 20,
        )
        .await
        .unwrap();
        assert!(!half.won);
        let list = mistake_cards(&f.db, None).await.unwrap();
        assert!(list.iter().any(|c| c.card_id == card && c.needs_variant));
        let own = list
            .iter()
            .find(|c| c.card_id.starts_with("v:"))
            .expect("变式卡");
        assert!(own.back.starts_with("满载的质量大"));
        assert_eq!(
            (own.question_type.as_deref(), own.can_variant),
            (None, false)
        );
    }

    #[tokio::test]
    async fn a_variant_can_be_asked_for_from_the_mistake_book() {
        let f = fixture(vec![good("a"), good("b")]).await;
        // 又答错一次：连对归零，复习时不会出。
        review_mistake(&f.db, &f.card, 1, f.now).await.unwrap();
        let t = f.now + MIN;
        assert!(prepare_variant(&f.db, &f.card, t).await.unwrap().is_none());
        assert!(mistake_cards(&f.db, None).await.unwrap()[0].can_variant);
        // 自己要一道，规则关着也给。
        set_setting(&f.db, SETTING, "false").await.unwrap();
        let first = request_variant(&f.db, &f.card, t).await.unwrap().unwrap();
        set_setting(&f.db, SETTING, "true").await.unwrap();
        // 没做就关掉了：再要还是这道。
        let again = request_variant(&f.db, &f.card, t + 1).await.unwrap();
        assert_eq!(again.as_ref(), Some(&first));

        // 做对了不提前离开；连对三次后也不用再做一道。
        let answered = answer_variant(&f.db, &first.id, "correct", None, None, t + 2)
            .await
            .unwrap();
        assert!(answered.won);
        assert_eq!(book(&f).await, [(f.card.clone(), 0, false)]);
        for step in 1..=2 {
            review_mistake(&f.db, &f.card, 3, t + step * MIN)
                .await
                .unwrap();
        }
        assert!(prepare_variant(&f.db, &f.card, t + 3 * MIN)
            .await
            .unwrap()
            .is_none());
        assert_eq!(f.seen.lock().unwrap().len(), 1);

        // 还想练可以再要；要了没做不算欠着，一天最多两道。
        let second = request_variant(&f.db, &f.card, t + 3 * MIN)
            .await
            .unwrap()
            .unwrap();
        assert_ne!(second.id, first.id);
        review_mistake(&f.db, &f.card, 3, t + 4 * MIN)
            .await
            .unwrap();
        assert_eq!(book(&f).await, []);
        let gone = request_variant(&f.db, &f.card, t + 5 * MIN).await;
        assert!(gone.unwrap_err().to_string().contains("不在错题本"));
    }

    #[tokio::test]
    async fn asking_for_a_variant_says_why_there_is_none() {
        let mut wrong = good("a");
        wrong["answer"] = json!("80 m/s^2");
        let f = fixture(vec![wrong]).await;
        let ask = |now: i64| {
            let (db, card) = (f.db.clone(), f.card.clone());
            async move {
                request_variant(&db, &card, now)
                    .await
                    .unwrap_err()
                    .to_string()
            }
        };
        assert!(ask(f.now).await.contains("没出成"));
        for n in 0..2 {
            let made = save_variant(&f.db, &f.card, good("a"), "number", f.now - n)
                .await
                .unwrap();
            answer_variant(&f.db, &made.id, "wrong", None, None, f.now + n)
                .await
                .unwrap();
        }
        let capped = request_variant(&f.db, &f.card, f.now + 2).await.unwrap();
        assert_eq!(capped, None, "今天出够了");
        let tomorrow = f.now + DAY_MS + 1;
        set_setting(&f.db, "llm_profiles", "[]").await.unwrap();
        assert!(ask(tomorrow).await.contains("设置 → 大模型"));
        sqlx::query("UPDATE quizzes SET questions_json = '[]'")
            .execute(&f.db.pool)
            .await
            .unwrap();
        assert!(ask(tomorrow).await.contains("不在题库里"));
        let list = mistake_cards(&f.db, None).await.unwrap();
        assert!(list.iter().all(|card| !card.can_variant));
    }

    async fn exam(f: &Fixture, now: i64) -> AppResult<mock_exam::MockExamPaper> {
        mock_exam::draw_paper(&f.db, from_ref(&f.course), 10, None, true, 1, now).await
    }

    #[tokio::test]
    async fn a_mock_exam_can_swap_a_mistake_for_a_fresh_question() {
        let f = fixture(vec![good("a")]).await;
        let sources = mock_exam::fresh_count(&f.db, from_ref(&f.course), f.now).await;
        assert_eq!(sources.unwrap(), 1);
        let paper = exam(&f, f.now).await.unwrap();
        // 题库里能进卷子的只有原题那一道，换成了新题，原题就不再出现。
        assert_eq!((paper.available, paper.questions.len()), (1, 1));
        assert_eq!(paper.fresh_error, None);
        let question = &paper.questions[0];
        let variant = question.variant.clone().unwrap();
        assert_eq!(variant.changed, "number");
        assert!(question.question["stem"].as_str().unwrap().contains("4 kg"));
        assert_eq!(question.concept_name.as_deref(), Some("牛顿第二定律"));

        // 没交卷就退出：下次考还是这道，不再请模型。
        let again = exam(&f, f.now + 1).await.unwrap();
        assert_eq!(again.questions[0].variant.as_ref(), Some(&variant));
        assert_eq!(f.seen.lock().unwrap().len(), 1);

        // 答错：新题自己进错题本，原题也还在。
        let answers = [mock_exam::MockAnswer {
            video_id: f.video.clone(),
            stem: question.question["stem"].as_str().unwrap().into(),
            kind: "single".into(),
            outcome: "wrong".into(),
            elapsed_ms: 30_000,
            concept_id: question.concept_id.clone(),
            answer: Some("80 m/s^2".into()),
            variant_id: Some(variant.id),
        }];
        let done = |now| {
            mock_exam::submit_paper(
                &f.db,
                from_ref(&f.course),
                None,
                f.now,
                60_000,
                &answers,
                now,
            )
        };
        assert_eq!(done(f.now + 2).await.unwrap().filed, 1);
        let cards: Vec<String> = book(&f).await.into_iter().map(|card| card.0).collect();
        assert_eq!(cards.len(), 2);
        assert!(cards.contains(&f.card));
        let mastery = concept_mastery(&f.db, &f.course, f.now).await.unwrap();
        assert_eq!((mastery[0].variants, mastery[0].variants_right), (1, 0));

        // 考试中途那一讲被删了：成绩照样算出来。
        sqlx::query("UPDATE videos SET deleted_at = 1")
            .execute(&f.db.pool)
            .await
            .unwrap();
        let result = done(f.now + 3).await.unwrap();
        assert_eq!((result.filed, result.summary.wrong), (0, 1));
    }

    #[tokio::test]
    async fn a_mock_exam_goes_on_without_the_fresh_questions_it_could_not_get() {
        let mut wrong = good("a");
        wrong["answer"] = json!("80 m/s^2");
        let f = fixture(vec![wrong]).await;
        // 两次都没过验算：说一声，卷子上还是原题。
        let paper = exam(&f, f.now).await.unwrap();
        assert!(paper.fresh_error.unwrap().contains("没出成"));
        assert_eq!(paper.questions.len(), 1);
        assert!(paper.questions[0].variant.is_none());

        // 今天出够了的错题不再算能出新题的。
        for n in 0..2 {
            let made = save_variant(&f.db, &f.card, good("a"), "number", f.now - n)
                .await
                .unwrap();
            answer_variant(&f.db, &made.id, "correct", None, None, f.now + n)
                .await
                .unwrap();
        }
        let left = mock_exam::fresh_count(&f.db, from_ref(&f.course), f.now + 2).await;
        assert_eq!(left.unwrap(), 0);
        let paper = exam(&f, f.now + 2).await.unwrap();
        assert_eq!((paper.fresh_error, paper.questions.len()), (None, 1));

        // 没配模型：开考前就说。
        set_setting(&f.db, "llm_profiles", "[]").await.unwrap();
        let missing = exam(&f, f.now + DAY_MS + 1).await.unwrap_err();
        assert!(missing.to_string().contains("设置 → 大模型"));
    }

    #[test]
    fn holding_a_card_back_never_lasts_forever() {
        let good = |from: i64, n: i64| (0..n).map(|i| (from + i, 3)).collect::<Vec<_>>();
        let done = |at, passed| CardVariants {
            answered: Some((at, passed)),
            waiting: None,
        };
        let waiting = |at| CardVariants {
            answered: None,
            waiting: Some(at),
        };
        let mut ratings = vec![(10, 1)];
        ratings.extend(good(11, 3));
        assert!(!holds(None, &ratings), "没出过变式就是老规则");
        assert!(!holds(Some(&done(20, true)), &ratings));
        assert!(
            !holds(Some(&done(12, true)), &ratings),
            "没连对够就做对的也算"
        );
        assert!(holds(Some(&done(20, false)), &ratings));
        assert!(holds(Some(&waiting(20)), &ratings));
        assert!(
            !holds(Some(&done(5, false)), &ratings),
            "上次答错之前的不算"
        );
        let both = |passed_at| CardVariants {
            answered: Some((passed_at, true)),
            waiting: Some(20),
        };
        assert!(
            !holds(Some(&both(12)), &ratings),
            "做对过一道，又要的没做不算欠着"
        );
        assert!(holds(Some(&both(5)), &ratings), "上一轮做对的不顶这一轮");
        ratings.extend(good(21, 2));
        assert!(holds(Some(&done(20, false)), &ratings));
        ratings.extend(good(23, 1));
        assert!(!holds(Some(&done(20, false)), &ratings));
    }
}
