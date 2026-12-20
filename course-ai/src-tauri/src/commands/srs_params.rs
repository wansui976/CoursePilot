//! 复习参数：按用户自己的复习记录训练 FSRS-6 参数、恢复默认，以及从旧版 FSRS-4.5
//! 排期换算过来（只跑一次）。
//!
//! 参数存在 `srs_params`（只有一行，没有就是默认参数），作为 `SrsParams` 记录进多设备
//! 同步、整条后写胜。参数一变，所有卡按事件重放重算（`sync::apply::refold_all_cards`）：
//! 两台设备参数一样、事件一样，重放出来的排期就一样。
//!
//! 训练数据就是 `study_events` 里的复习记录（卡 id + 评分 + 时刻）。天数和排期用同一个
//! 口径：距上次复习过了几个整 24 小时。

use crate::commands::courses::AppState;
use crate::commands::srs::{parse_review_meta, ScheduleState, DAY_MS};
use crate::commands::srs_model::{legacy45, load_model, SrsModel, FSRS6_PARAM_LEN};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::sync::apply::{
    fold_events, fold_events_by_card, insert_baseline, refold_all_cards, FoldEvent,
};
use fsrs::{
    compute_parameters, ComputeParametersInput, ComputeParametersVersion, FSRSItem, FSRSReview,
    FSRS,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use tauri::State;

/// 少于这么多条训练样本（每张卡第二次及以后的复习各算一条）不训练：fsrs-rs 也是这个数，
/// 再少只会给出接近默认值的参数，还容易被几张卡带偏。
pub const MIN_TRAIN_ITEMS: usize = 64;
/// 本机设置表里记「排期已经换算成 FSRS-6」的键。只存本机，不同步：每台设备各换算一次。
const ALGORITHM_KEY: &str = "srs_algorithm";
const ALGORITHM_FSRS6: &str = "fsrs6";

/// 设置页上显示的参数状态。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SrsParamsInfo {
    /// 用的是不是按自己的记录训练过的参数。
    pub trained: bool,
    pub trained_at: Option<i64>,
    /// 训练时用了几次复习、几张卡。
    pub review_count: i64,
    pub card_count: i64,
    /// 训练后、训练前的预测误差（0..1，越小越准）。
    pub rmse: Option<f64>,
    pub previous_rmse: Option<f64>,
    /// 现在攒了多少条可以用来训练的样本，以及至少要多少条。
    pub available_items: usize,
    pub min_items: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum OptimizeOutcome {
    /// 记录还不够。
    #[serde(rename_all = "camelCase")]
    NotEnough {
        available_items: usize,
        min_items: usize,
    },
    /// 训练出来的不比现在这组准：保留现在的。
    #[serde(rename_all = "camelCase")]
    AlreadyOptimal { rmse: f64 },
    /// 换上了新参数，所有卡已按新参数重排。
    #[serde(rename_all = "camelCase")]
    Updated {
        rmse: f64,
        previous_rmse: f64,
        review_count: i64,
        card_count: i64,
    },
}

/// 训练集：每张卡的复习按（时刻, 事件 id）排好，第 2..n 次复习各成一条样本
/// （样本里带着它之前的全部复习）。只有同一天里反复复习、没隔过一整天的样本不要。
struct TrainingSet {
    items: Vec<FSRSItem>,
    review_count: i64,
    card_count: i64,
}

fn training_set(reviews_by_card: &HashMap<String, Vec<(i64, i64)>>) -> TrainingSet {
    let mut items = Vec::new();
    let mut review_count = 0i64;
    let mut card_count = 0i64;
    for reviews in reviews_by_card.values() {
        let mut history: Vec<FSRSReview> = Vec::with_capacity(reviews.len());
        let mut last_ts: Option<i64> = None;
        let mut used = false;
        for &(ts, rating) in reviews {
            if !(1..=4).contains(&rating) {
                continue;
            }
            let delta_t = last_ts.map_or(0, |last| (ts - last).max(0) / DAY_MS) as f32;
            history.push(FSRSReview {
                rating: rating as u32,
                delta_t,
            });
            last_ts = Some(ts);
            review_count += 1;
            if history.len() >= 2 {
                let item = FSRSItem {
                    reviews: history.clone(),
                };
                if item.long_term_review_cnt() > 0 {
                    items.push(item);
                    used = true;
                }
            }
        }
        if used {
            card_count += 1;
        }
    }
    TrainingSet {
        items,
        review_count,
        card_count,
    }
}

async fn reviews_by_card(db: &Db) -> AppResult<HashMap<String, Vec<(i64, i64)>>> {
    let rows: Vec<(i64, String)> = sqlx::query_as(
        "SELECT ts, meta_json FROM study_events WHERE kind='review'
         ORDER BY ts, COALESCE(event_id, CAST(id AS TEXT))",
    )
    .fetch_all(&db.pool)
    .await?;
    let mut by_card: HashMap<String, Vec<(i64, i64)>> = HashMap::new();
    for (ts, meta) in rows {
        if let Some((card_id, rating)) = parse_review_meta(&meta) {
            by_card.entry(card_id).or_default().push((ts, rating));
        }
    }
    Ok(by_card)
}

pub async fn info(db: &Db) -> AppResult<SrsParamsInfo> {
    type Row = (i64, i64, Option<f64>, Option<f64>, i64);
    let row: Option<Row> = sqlx::query_as(
        "SELECT review_count, card_count, rmse, previous_rmse, trained_at
         FROM srs_params WHERE id='default'",
    )
    .fetch_optional(&db.pool)
    .await?;
    let available_items = training_set(&reviews_by_card(db).await?).items.len();
    Ok(match row {
        Some((review_count, card_count, rmse, previous_rmse, trained_at)) => SrsParamsInfo {
            trained: true,
            trained_at: Some(trained_at),
            review_count,
            card_count,
            rmse,
            previous_rmse,
            available_items,
            min_items: MIN_TRAIN_ITEMS,
        },
        None => SrsParamsInfo {
            trained: false,
            trained_at: None,
            review_count: 0,
            card_count: 0,
            rmse: None,
            previous_rmse: None,
            available_items,
            min_items: MIN_TRAIN_ITEMS,
        },
    })
}

/// 在同一批样本上比两组参数的预测误差（分箱 RMSE）。
fn evaluate(model: &SrsModel, items: &[FSRSItem]) -> AppResult<(f64, f64)> {
    let fsrs =
        FSRS::new(model.params()).map_err(|e| AppError::Other(format!("FSRS 参数无效：{e}")))?;
    let evaluation = fsrs
        .evaluate(items.to_vec(), |_| true)
        .map_err(|e| AppError::Other(format!("评估复习参数失败：{e}")))?;
    Ok((
        f64::from(evaluation.log_loss),
        f64::from(evaluation.rmse_bins),
    ))
}

/// 按复习记录训练一组参数。比现在这组准才换上，换上后所有卡按新参数重排。
pub async fn optimize(db: &Db, now: i64) -> AppResult<OptimizeOutcome> {
    let set = training_set(&reviews_by_card(db).await?);
    if set.items.len() < MIN_TRAIN_ITEMS {
        return Ok(OptimizeOutcome::NotEnough {
            available_items: set.items.len(),
            min_items: MIN_TRAIN_ITEMS,
        });
    }
    let current = load_model(&db.pool).await?;
    let items = set.items;
    // 训练要算几秒到几十秒，别占着异步线程。
    let (trained, previous, next) = tokio::task::spawn_blocking(move || -> AppResult<_> {
        let previous = evaluate(&current, &items)?;
        let params = compute_parameters(ComputeParametersInput {
            train_set: items.clone(),
            model_version: ComputeParametersVersion::Fsrs6,
            enable_short_term: true,
            ..Default::default()
        })
        .map_err(|e| AppError::Other(format!("训练复习参数失败：{e}")))?;
        let trained = SrsModel::from_params(&params).ok_or_else(|| {
            AppError::Other(format!("训练出的参数不是 FSRS-6 的 {FSRS6_PARAM_LEN} 个"))
        })?;
        let next = evaluate(&trained, &items)?;
        Ok((trained, previous, next))
    })
    .await
    .map_err(|e| AppError::Other(format!("训练复习参数时出错：{e}")))??;

    let (_, previous_rmse) = previous;
    let (log_loss, rmse) = next;
    // 对数损失是训练的目标，用它判断；界面上给人看的是 RMSE。
    if log_loss >= previous.0 {
        return Ok(OptimizeOutcome::AlreadyOptimal {
            rmse: previous_rmse,
        });
    }
    let mut tx = db.begin_write().await?;
    sqlx::query(
        "INSERT INTO srs_params(id,params_json,review_count,card_count,log_loss,rmse,previous_rmse,trained_at,updated_at)
         VALUES ('default',?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET params_json=excluded.params_json, review_count=excluded.review_count,
           card_count=excluded.card_count, log_loss=excluded.log_loss, rmse=excluded.rmse,
           previous_rmse=excluded.previous_rmse, trained_at=excluded.trained_at, updated_at=excluded.updated_at",
    )
    .bind(serde_json::to_string(trained.params())?)
    .bind(set.review_count)
    .bind(set.card_count)
    .bind(log_loss)
    .bind(rmse)
    .bind(previous_rmse)
    .bind(now)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    refold_all_cards(&mut tx).await?;
    tx.commit().await?;
    Ok(OptimizeOutcome::Updated {
        rmse,
        previous_rmse,
        review_count: set.review_count,
        card_count: set.card_count,
    })
}

/// 恢复默认参数：删掉训练出来的那组，所有卡按默认参数重排。
pub async fn reset(db: &Db) -> AppResult<()> {
    let mut tx = db.begin_write().await?;
    let deleted = sqlx::query("DELETE FROM srs_params WHERE id='default'")
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if deleted > 0 {
        refold_all_cards(&mut tx).await?;
    }
    tx.commit().await?;
    Ok(())
}

/// 同步出件：这组参数的整条内容；没有（恢复了默认）就是 None，出件时转成删除。
pub async fn synced_payload(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
) -> AppResult<Option<Value>> {
    type Row = (String, i64, i64, Option<f64>, Option<f64>, Option<f64>, i64);
    let row: Option<Row> = sqlx::query_as(
        "SELECT params_json, review_count, card_count, log_loss, rmse, previous_rmse, trained_at
         FROM srs_params WHERE id='default'",
    )
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(
        |(params, review_count, card_count, log_loss, rmse, previous_rmse, trained_at)| {
            json!({
                "params": serde_json::from_str::<Value>(&params).unwrap_or(Value::Null),
                "reviewCount": review_count,
                "cardCount": card_count,
                "logLoss": log_loss,
                "rmse": rmse,
                "previousRmse": previous_rmse,
                "trainedAt": trained_at,
            })
        },
    ))
}

/// 对端送来的参数：只收合法的 FSRS-6 参数，别的一律不收。
pub async fn apply_synced(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    payload: &Value,
    updated_at: i64,
) -> AppResult<bool> {
    let Some(params) = payload.get("params").and_then(Value::as_array) else {
        return Ok(false);
    };
    let params: Option<Vec<f32>> = params
        .iter()
        .map(|w| w.as_f64().map(|w| w as f32))
        .collect();
    let Some(model) = params.as_deref().and_then(SrsModel::from_params) else {
        return Ok(false);
    };
    let int = |key: &str| payload.get(key).and_then(Value::as_i64);
    let float = |key: &str| payload.get(key).and_then(Value::as_f64);
    sqlx::query(
        "INSERT INTO srs_params(id,params_json,review_count,card_count,log_loss,rmse,previous_rmse,trained_at,updated_at)
         VALUES ('default',?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET params_json=excluded.params_json, review_count=excluded.review_count,
           card_count=excluded.card_count, log_loss=excluded.log_loss, rmse=excluded.rmse,
           previous_rmse=excluded.previous_rmse, trained_at=excluded.trained_at, updated_at=excluded.updated_at",
    )
    .bind(serde_json::to_string(model.params())?)
    .bind(int("reviewCount").unwrap_or(0))
    .bind(int("cardCount").unwrap_or(0))
    .bind(float("logLoss"))
    .bind(float("rmse"))
    .bind(float("previousRmse"))
    .bind(int("trainedAt").unwrap_or(updated_at))
    .bind(updated_at)
    .execute(&mut **tx)
    .await?;
    refold_all_cards(tx).await?;
    Ok(true)
}

/// 对端恢复了默认参数。
pub async fn apply_synced_delete(tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>) -> AppResult<()> {
    let deleted = sqlx::query("DELETE FROM srs_params WHERE id='default'")
        .execute(&mut **tx)
        .await?
        .rows_affected();
    if deleted > 0 {
        refold_all_cards(tx).await?;
    }
    Ok(())
}

/// 0.5.0 及以前的排期是 FSRS-4.5 算的。升级后第一次启动换算一次：
///
/// 1. 能由复习事件按 FSRS-4.5 重放出来的卡，交给 FSRS-6 从头重放（记忆状态完全换成新算法的）；
/// 2. 重放不出来的（早于事件日志的复习、SM-2 换代时保留到期日的老卡），先把它此刻的排期
///    钉成基线事件，FSRS-6 从基线接着算——到期日不变，以后的复习按新算法走。
///
/// 两步之后，任何一张卡的排期都等于「按当前参数重放事件」，同步的收敛前提成立。
/// 返回（钉了几条基线, 重算了几张卡）。
pub async fn migrate_from_fsrs45(db: &Db, now: i64) -> AppResult<(usize, usize)> {
    let done: Option<String> = sqlx::query_scalar("SELECT value FROM settings WHERE key=?")
        .bind(ALGORITHM_KEY)
        .fetch_optional(&db.pool)
        .await?;
    if done.as_deref() == Some(ALGORITHM_FSRS6) {
        return Ok((0, 0));
    }
    type Row = (
        String,
        i64,
        Option<String>,
        Option<String>,
        f64,
        f64,
        i64,
        i64,
        i64,
        Option<i64>,
        i64,
    );
    let mut tx = db.begin_write().await?;
    let cards: Vec<Row> = sqlx::query_as(
        "SELECT c.id, c.created_at, c.course_id, c.video_id,
                s.stability, s.difficulty, s.interval_days, s.reps, s.lapses, s.last_reviewed, s.due_at
         FROM cards c JOIN card_schedule s ON s.card_id = c.id",
    )
    .fetch_all(&mut *tx)
    .await?;
    let by_card: HashMap<String, Vec<FoldEvent>> = fold_events_by_card(&mut tx).await?;
    let mut pinned = 0usize;
    for (
        card_id,
        created_at,
        course_id,
        video_id,
        stability,
        difficulty,
        interval_days,
        reps,
        lapses,
        last_reviewed,
        due_at,
    ) in cards
    {
        let current = ScheduleState {
            stability,
            difficulty,
            interval_days,
            reps,
            lapses,
            last_reviewed,
            due_at,
        };
        let events = by_card.get(&card_id).map(Vec::as_slice).unwrap_or_default();
        let replayed = fold_events(events, created_at, legacy45::step_review);
        if replayed != current {
            insert_baseline(
                &mut tx,
                &card_id,
                course_id.as_deref(),
                video_id.as_deref(),
                &current,
                now,
            )
            .await?;
            pinned += 1;
        }
    }
    let refolded = refold_all_cards(&mut tx).await?;
    sqlx::query(
        "INSERT INTO settings(key,value) VALUES (?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .bind(ALGORITHM_KEY)
    .bind(ALGORITHM_FSRS6)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok((pinned, refolded))
}

#[tauri::command]
pub async fn cmd_srs_params_info(state: State<'_, AppState>) -> AppResult<SrsParamsInfo> {
    info(&state.db).await
}

#[tauri::command]
pub async fn cmd_srs_optimize(state: State<'_, AppState>) -> AppResult<OptimizeOutcome> {
    optimize(&state.db, chrono::Utc::now().timestamp_millis()).await
}

#[tauri::command]
pub async fn cmd_srs_reset_params(state: State<'_, AppState>) -> AppResult<()> {
    reset(&state.db).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::srs::{generate_cards_from_quiz, quiz_card_id, review_card};

    async fn fresh_db() -> Db {
        Db::connect_and_migrate(&crate::db::test_db_path("srs-params"))
            .await
            .unwrap()
    }

    /// 一门课一讲，出 `n` 道题，每道题一张卡。返回卡 id。
    async fn seed_cards(db: &Db, n: usize) -> Vec<String> {
        let dir = std::env::temp_dir();
        let course =
            crate::commands::courses::create_course(db, "c".into(), dir.to_string_lossy().into())
                .await
                .unwrap();
        let video = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,source_type,file_path,data_dir,created_at)
             VALUES (?,?,?,?,?,?,?)",
        )
        .bind(&video)
        .bind(&course.id)
        .bind("v")
        .bind("local")
        .bind("/tmp/v.mp4")
        .bind("/tmp/d")
        .bind(0i64)
        .execute(&db.pool)
        .await
        .unwrap();
        let questions: Vec<Value> = (0..n)
            .map(|i| json!({"stem": format!("Q{i}"), "answer": "A"}))
            .collect();
        sqlx::query("INSERT INTO quizzes(video_id,questions_json,generated_at) VALUES (?,?,?)")
            .bind(&video)
            .bind(serde_json::to_string(&questions).unwrap())
            .bind(0i64)
            .execute(&db.pool)
            .await
            .unwrap();
        generate_cards_from_quiz(db, &video).await.unwrap();
        (0..n)
            .map(|i| quiz_card_id(&video, &format!("Q{i}")))
            .collect()
    }

    type Sched = (f64, f64, i64, i64, i64, Option<i64>, i64);

    async fn schedule(db: &Db, card: &str) -> Sched {
        sqlx::query_as(
            "SELECT stability,difficulty,interval_days,reps,lapses,last_reviewed,due_at
             FROM card_schedule WHERE card_id=?",
        )
        .bind(card)
        .fetch_one(&db.pool)
        .await
        .unwrap()
    }

    #[test]
    fn training_set_counts_whole_days_and_skips_same_day_only_items() {
        let mut by_card = HashMap::new();
        // 同一天里两次：没有隔过整天的样本不要。
        by_card.insert("a".to_string(), vec![(0, 3), (3_600_000, 3)]);
        // 隔了 2.5 天：算 2 天。
        by_card.insert(
            "b".to_string(),
            vec![(0, 3), (DAY_MS * 5 / 2, 4), (DAY_MS * 9, 1)],
        );
        let set = training_set(&by_card);
        assert_eq!(set.review_count, 5);
        assert_eq!(set.card_count, 1);
        assert_eq!(set.items.len(), 2);
        let longest = set
            .items
            .iter()
            .max_by_key(|item| item.reviews.len())
            .unwrap();
        let deltas: Vec<f32> = longest.reviews.iter().map(|r| r.delta_t).collect();
        assert_eq!(deltas, vec![0.0, 2.0, 6.0]);
    }

    #[tokio::test]
    async fn too_few_reviews_are_not_enough_to_train() {
        let db = fresh_db().await;
        let cards = seed_cards(&db, 2).await;
        review_card(&db, &cards[0], 3, 1_000).await.unwrap();
        review_card(&db, &cards[0], 3, 1_000 + 3 * DAY_MS)
            .await
            .unwrap();
        let outcome = optimize(&db, 10 * DAY_MS).await.unwrap();
        assert_eq!(
            outcome,
            OptimizeOutcome::NotEnough {
                available_items: 1,
                min_items: MIN_TRAIN_ITEMS
            }
        );
        let info = info(&db).await.unwrap();
        assert!(!info.trained);
        assert_eq!(info.available_items, 1);
    }

    #[tokio::test]
    async fn training_on_enough_reviews_saves_parameters_and_reschedules() {
        let db = fresh_db().await;
        let cards = seed_cards(&db, 40).await;
        // 一个记性很好的人：几乎都答「容易 / 良好」，隔得越来越久也记得。
        let mut ts = 1_000i64;
        for (i, card) in cards.iter().enumerate() {
            let mut t = ts;
            for (step, gap) in [0i64, 1, 3, 8, 20].into_iter().enumerate() {
                t += gap * DAY_MS;
                let rating = if (i + step) % 9 == 0 {
                    1
                } else if step % 2 == 0 {
                    4
                } else {
                    3
                };
                review_card(&db, card, rating, t).await.unwrap();
            }
            ts += 60_000;
        }
        let before = schedule(&db, &cards[3]).await;
        let outcome = optimize(&db, 100 * DAY_MS).await.unwrap();
        match outcome {
            OptimizeOutcome::Updated {
                rmse,
                previous_rmse,
                review_count,
                card_count,
            } => {
                assert!(rmse < previous_rmse, "{rmse} vs {previous_rmse}");
                assert_eq!(review_count, 200);
                assert_eq!(card_count, 40);
                let info = info(&db).await.unwrap();
                assert!(info.trained);
                // 换了参数，排期跟着重算，而且等于按新参数重放事件。
                let after = schedule(&db, &cards[3]).await;
                assert_ne!(before, after);
                let mut tx = db.begin_write().await.unwrap();
                let created: i64 = sqlx::query_scalar("SELECT created_at FROM cards WHERE id=?")
                    .bind(&cards[3])
                    .fetch_one(&mut *tx)
                    .await
                    .unwrap();
                let folded = crate::sync::apply::fold_schedule(&mut tx, &cards[3], created)
                    .await
                    .unwrap();
                tx.rollback().await.unwrap();
                assert_eq!(
                    (
                        folded.stability,
                        folded.difficulty,
                        folded.interval_days,
                        folded.reps,
                        folded.lapses,
                        folded.last_reviewed,
                        folded.due_at
                    ),
                    after
                );
                // 恢复默认：排期回到默认参数下的样子。
                reset(&db).await.unwrap();
                assert!(!info_trained(&db).await);
                assert_eq!(schedule(&db, &cards[3]).await, before);
            }
            other => panic!("应当训练出新参数：{other:?}"),
        }
    }

    async fn info_trained(db: &Db) -> bool {
        info(db).await.unwrap().trained
    }

    #[tokio::test]
    async fn fsrs45_schedules_are_converted_once_and_unreplayable_ones_are_pinned() {
        let db = fresh_db().await;
        let cards = seed_cards(&db, 3).await;
        // 卡 0：按旧算法复习过两次，事件齐全——能重放，换成 FSRS-6 重算。
        // 卡 1：老卡，排期是手写的（早于事件日志），重放不出来——钉成基线、到期日不变。
        // 卡 2：没复习过。
        let model45 =
            |state: &mut ScheduleState, rating, ts| legacy45::step_review(state, rating, ts);
        let mut old0 = ScheduleState::fresh(0);
        for (rating, ts) in [(3, 1_000i64), (3, 1_000 + 4 * DAY_MS)] {
            model45(&mut old0, rating, ts);
            sqlx::query(
                "INSERT INTO study_events(kind,ts,duration_ms,meta_json,event_id) VALUES ('review',?,0,?,?)",
            )
            .bind(ts)
            .bind(json!({"cardId": cards[0], "rating": rating}).to_string())
            .bind(uuid::Uuid::new_v4().to_string())
            .execute(&db.pool)
            .await
            .unwrap();
        }
        sqlx::query("UPDATE cards SET created_at=0 WHERE id=?")
            .bind(&cards[0])
            .execute(&db.pool)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE card_schedule SET stability=?, difficulty=?, interval_days=?, reps=?, lapses=?,
               last_reviewed=?, due_at=? WHERE card_id=?",
        )
        .bind(old0.stability)
        .bind(old0.difficulty)
        .bind(old0.interval_days)
        .bind(old0.reps)
        .bind(old0.lapses)
        .bind(old0.last_reviewed)
        .bind(old0.due_at)
        .bind(&cards[0])
        .execute(&db.pool)
        .await
        .unwrap();
        let legacy_due = 77 * DAY_MS;
        sqlx::query(
            "UPDATE card_schedule SET stability=0, difficulty=0, reps=3, lapses=0,
               interval_days=30, last_reviewed=?, due_at=? WHERE card_id=?",
        )
        .bind(40 * DAY_MS)
        .bind(legacy_due)
        .bind(&cards[1])
        .execute(&db.pool)
        .await
        .unwrap();
        let untouched = schedule(&db, &cards[2]).await;

        let (pinned, refolded) = migrate_from_fsrs45(&db, 90 * DAY_MS).await.unwrap();
        assert_eq!(pinned, 1);
        assert_eq!(refolded, 3);
        // 卡 0：等于 FSRS-6 从头重放。
        let model = SrsModel::default();
        let mut expected = ScheduleState::fresh(0);
        crate::commands::srs::step_review(&model, &mut expected, 3, 1_000);
        crate::commands::srs::step_review(&model, &mut expected, 3, 1_000 + 4 * DAY_MS);
        let now0 = schedule(&db, &cards[0]).await;
        assert_eq!(now0.6, expected.due_at);
        assert_eq!(now0.0, expected.stability);
        // 卡 1：到期日没动。
        assert_eq!(schedule(&db, &cards[1]).await.6, legacy_due);
        // 卡 2：还是新卡。
        assert_eq!(schedule(&db, &cards[2]).await, untouched);
        // 只换算一次。
        assert_eq!(migrate_from_fsrs45(&db, 91 * DAY_MS).await.unwrap(), (0, 0));
    }

    #[tokio::test]
    async fn synced_parameters_are_validated_and_reschedule_every_card() {
        let db = fresh_db().await;
        let cards = seed_cards(&db, 1).await;
        review_card(&db, &cards[0], 3, 1_000).await.unwrap();
        review_card(&db, &cards[0], 3, 1_000 + 2 * DAY_MS)
            .await
            .unwrap();
        let before = schedule(&db, &cards[0]).await;

        let mut tx = db.begin_write().await.unwrap();
        assert!(!apply_synced(&mut tx, &json!({"params": [1, 2, 3]}), 5)
            .await
            .unwrap());
        let mut params = fsrs::FSRS6_DEFAULT_PARAMETERS.to_vec();
        params[2] = 9.0; // 首评「良好」记得久得多
        let payload = json!({"params": params, "reviewCount": 300, "trainedAt": 5});
        assert!(apply_synced(&mut tx, &payload, 5).await.unwrap());
        let echoed = synced_payload(&mut tx).await.unwrap().unwrap();
        assert_eq!(echoed["reviewCount"], 300);
        tx.commit().await.unwrap();
        let after = schedule(&db, &cards[0]).await;
        assert!(after.0 > before.0, "参数换了，排期跟着重算");

        let mut tx = db.begin_write().await.unwrap();
        apply_synced_delete(&mut tx).await.unwrap();
        assert!(synced_payload(&mut tx).await.unwrap().is_none());
        tx.commit().await.unwrap();
        assert_eq!(schedule(&db, &cards[0]).await, before);
    }
}
