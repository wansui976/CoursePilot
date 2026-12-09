//! 复习排期用的记忆模型：FSRS-6（open-spaced-repetition/fsrs-rs）。
//!
//! 参数默认是 FSRS-6 的官方默认值；用户可以按自己的复习记录训练一组（`srs_params`，
//! 见 `commands/srs_params.rs`）。本地打分、同步收方向的事件重放、评分按钮上的间隔预览
//! 都拿同一个 `SrsModel` 走 `srs::step_review`——三处必须是同一份实现。
//!
//! 天数一律按「距上次复习过了几个整 24 小时」算（向下取整），不看本地日历：两台设备时区
//! 不同，同一串复习事件重放出来的排期也一样，这是同步收敛的前提。训练时用的是同一个口径。
//!
//! 只用 FSRS-6、不用 FSRS-7：FSRS-6 的记忆状态还是「稳定度 + 难度」两个量，和排期表、
//! 同步里的基线事件一一对应，不用改表；Anki 用的也是它。

use fsrs::{MemoryState, FSRS, FSRS6_DEFAULT_PARAMETERS};

/// FSRS-6 的参数个数。
pub const FSRS6_PARAM_LEN: usize = 21;
/// 目标记忆保持率：到期那天还记得的概率。
pub const DESIRED_RETENTION: f32 = 0.9;
/// 稳定度下限（天）。
const S_MIN: f64 = 0.01;
/// FSRS-6 的遗忘曲线指数（w20）取值范围，和 fsrs-rs 的参数裁剪一致。
const DECAY_RANGE: std::ops::RangeInclusive<f32> = 0.1..=0.8;

#[derive(Debug, Clone)]
pub struct SrsModel {
    fsrs: FSRS,
    params: Vec<f32>,
}

impl Default for SrsModel {
    fn default() -> Self {
        Self::from_params(&FSRS6_DEFAULT_PARAMETERS).expect("FSRS-6 默认参数必然合法")
    }
}

impl SrsModel {
    /// 只认 FSRS-6 的 21 个参数。长度不对、有非有限数、遗忘曲线指数越界（坏数据、
    /// 将来的版本送来的东西）一律返回 None，调用方退回默认参数。
    pub fn from_params(params: &[f32]) -> Option<Self> {
        if params.len() != FSRS6_PARAM_LEN || params.iter().any(|w| !w.is_finite()) {
            return None;
        }
        if !DECAY_RANGE.contains(&params[20]) {
            return None;
        }
        let fsrs = FSRS::new(params).ok()?;
        Some(Self {
            fsrs,
            params: params.to_vec(),
        })
    }

    pub fn params(&self) -> &[f32] {
        &self.params
    }

    pub fn is_default(&self) -> bool {
        self.params == FSRS6_DEFAULT_PARAMETERS
    }

    /// 遗忘曲线 R(t) = (1 + factor·t/S)^decay 的指数（负数）。前端画记忆曲线用。
    pub fn decay(&self) -> f64 {
        -f64::from(self.params[20])
    }

    /// 让 R(S) = 0.9 的系数。
    pub fn factor(&self) -> f64 {
        0.9f64.powf(1.0 / self.decay()) - 1.0
    }

    /// 记忆可提取概率 R：距上次复习 `elapsed_days` 天、稳定度 `stability` 时还记得的概率。
    pub fn retrievability(&self, elapsed_days: f64, stability: f64) -> f64 {
        (1.0 + self.factor() * elapsed_days.max(0.0) / stability.max(S_MIN)).powf(self.decay())
    }

    /// 目标保持率下由稳定度反推的下次间隔（天，至少 1）。
    pub fn interval_days_for(&self, stability: f64) -> i64 {
        let stability = stability.max(S_MIN) as f32;
        let days = self.fsrs.next_interval_for_state(
            MemoryState {
                stability,
                difficulty: 5.0,
                stability_fast: stability,
            },
            DESIRED_RETENTION,
        );
        if days.is_finite() {
            (days.round() as i64).max(1)
        } else {
            1
        }
    }

    /// 一次复习后的新 (稳定度, 难度)。rating 1=重来 2=困难 3=良好 4=容易。
    /// prev=None 是首评；`elapsed_days` 是距上次复习的整天数（同一天里再复习是 0）。
    pub fn next_memory(
        &self,
        prev: Option<(f64, f64)>,
        rating: i64,
        elapsed_days: u32,
    ) -> (f64, f64) {
        let rating = rating.clamp(1, 4);
        let state = prev.map(|(stability, difficulty)| MemoryState {
            stability: stability as f32,
            difficulty: difficulty as f32,
            stability_fast: stability as f32,
        });
        let next = self
            .fsrs
            .next_states(state, DESIRED_RETENTION, elapsed_days)
            // 存着的状态坏了（NaN、越界）时 fsrs 会拒绝：当成这张卡第一次复习。
            .or_else(|_| self.fsrs.next_states(None, DESIRED_RETENTION, 0));
        let Ok(next) = next else {
            return (S_MIN, 5.0);
        };
        let item = match rating {
            1 => next.again,
            2 => next.hard,
            3 => next.good,
            _ => next.easy,
        };
        (
            f64::from(item.memory.stability).max(S_MIN),
            f64::from(item.memory.difficulty),
        )
    }
}

/// 从参数表读当前模型；没有训练过（没这一行）或存的东西不合法时用默认参数。
pub async fn load_model<'e, E>(executor: E) -> crate::error::AppResult<SrsModel>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    let json: Option<String> =
        sqlx::query_scalar("SELECT params_json FROM srs_params WHERE id='default'")
            .fetch_optional(executor)
            .await?;
    Ok(json
        .and_then(|json| serde_json::from_str::<Vec<f32>>(&json).ok())
        .and_then(|params| SrsModel::from_params(&params))
        .unwrap_or_default())
}

/// 0.5.0 及以前用的 FSRS-4.5（手写，对照过 py-fsrs 2.2.1）。只在换算旧排期时用一次：
/// 判断哪些卡的排期能由复习事件重放出来、哪些不能（要先钉成基线），见
/// `srs_params::migrate_from_fsrs45`。新复习一律不走这里。
pub(crate) mod legacy45 {
    use crate::commands::srs::ScheduleState;

    const DAY_MS: i64 = 86_400_000;
    const W: [f64; 17] = [
        0.4872, 1.4003, 3.7145, 13.8206, 5.1618, 1.2298, 0.8975, 0.0310, 1.6474, 0.1367, 1.0461,
        2.1072, 0.0793, 0.3246, 1.5870, 0.2272, 2.8755,
    ];
    const DECAY: f64 = -0.5;
    const FACTOR: f64 = 19.0 / 81.0;
    const S_MIN: f64 = 0.1;

    fn retrievability(elapsed_days: f64, stability: f64) -> f64 {
        (1.0 + FACTOR * elapsed_days.max(0.0) / stability.max(S_MIN)).powf(DECAY)
    }

    fn interval_days_for(stability: f64) -> i64 {
        let days = stability / FACTOR * (0.9f64.powf(1.0 / DECAY) - 1.0);
        (days.round() as i64).max(1)
    }

    fn init_difficulty(rating: i64) -> f64 {
        (W[4] - (rating as f64 - 3.0) * W[5]).clamp(1.0, 10.0)
    }

    fn review(prev: Option<(f64, f64)>, rating: i64, elapsed_days: f64) -> (f64, f64) {
        let Some((stability, difficulty)) = prev else {
            return (
                W[(rating.clamp(1, 4) - 1) as usize].max(S_MIN),
                init_difficulty(rating),
            );
        };
        let r = retrievability(elapsed_days, stability);
        let delta = difficulty - W[6] * (rating as f64 - 3.0);
        let new_d = (W[7] * init_difficulty(3) + (1.0 - W[7]) * delta).clamp(1.0, 10.0);
        let new_s = if rating <= 1 {
            W[11]
                * difficulty.powf(-W[12])
                * ((stability + 1.0).powf(W[13]) - 1.0)
                * ((1.0 - r) * W[14]).exp()
        } else {
            let hard = if rating == 2 { W[15] } else { 1.0 };
            let easy = if rating == 4 { W[16] } else { 1.0 };
            stability
                * (1.0
                    + W[8].exp()
                        * (11.0 - difficulty)
                        * stability.powf(-W[9])
                        * ((1.0 - r) * W[10]).exp_m1()
                        * hard
                        * easy)
        };
        (new_s.max(S_MIN), new_d)
    }

    /// 和 0.5.0 的 `srs::step_review` 逐位一致。
    pub(crate) fn step_review(state: &mut ScheduleState, rating: i64, ts: i64) {
        let prev = if state.stability > 0.0 && state.last_reviewed.is_some() {
            Some((state.stability, state.difficulty))
        } else {
            None
        };
        let elapsed_days = state
            .last_reviewed
            .map(|last| ((ts - last) as f64 / DAY_MS as f64).max(0.0))
            .unwrap_or(0.0);
        let (stability, difficulty) = review(prev, rating, elapsed_days);
        let interval = interval_days_for(stability);
        state.due_at = if rating <= 1 {
            ts + 60_000
        } else {
            ts + interval * DAY_MS
        };
        state.reps = if rating <= 1 { 0 } else { state.reps + 1 };
        state.lapses = if rating <= 1 {
            state.lapses + 1
        } else {
            state.lapses
        };
        state.stability = stability;
        state.difficulty = difficulty;
        state.interval_days = interval;
        state.last_reviewed = Some(ts);
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn close(actual: f64, expected: f64) {
            assert!(
                (actual - expected).abs() < 1e-9,
                "actual={actual:.12}, expected={expected:.12}"
            );
        }

        #[test]
        fn still_matches_the_official_fsrs45_reference() {
            for (rating, s, d) in [
                (1, 0.4872, 7.6214),
                (2, 1.4003, 6.3916),
                (3, 3.7145, 5.1618),
                (4, 13.8206, 3.9320),
            ] {
                let (stability, difficulty) = review(None, rating, 0.0);
                close(stability, s);
                close(difficulty, d);
            }
            for (rating, s, d, interval) in [
                (1, 1.714_849_773_397_375_8, 6.744_370_8, 2),
                (2, 8.132_738_131_507_487, 5.874_693_3, 8),
                (3, 18.788_460_085_860_414, 5.005_015_8, 19),
                (4, 44.648_716_976_891_62, 4.135_338_3, 45),
            ] {
                let (stability, difficulty) = review(Some((5.0, 5.0)), rating, 5.0);
                close(stability, s);
                close(difficulty, d);
                assert_eq!(interval_days_for(stability), interval);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_model_is_fsrs6_with_official_parameters() {
        let model = SrsModel::default();
        assert!(model.is_default());
        assert_eq!(model.params().len(), FSRS6_PARAM_LEN);
        // 首评的稳定度就是 w0..w3。
        for rating in 1..=4 {
            let (stability, difficulty) = model.next_memory(None, rating, 0);
            let expected = f64::from(FSRS6_DEFAULT_PARAMETERS[(rating - 1) as usize]);
            assert!(
                (stability - expected).abs() < 1e-4,
                "rating {rating}: {stability}"
            );
            assert!((1.0..=10.0).contains(&difficulty));
        }
    }

    #[test]
    fn rejects_parameters_that_are_not_fsrs6() {
        assert!(SrsModel::from_params(&[0.5; 17]).is_none());
        let mut nan = FSRS6_DEFAULT_PARAMETERS.to_vec();
        nan[3] = f32::NAN;
        assert!(SrsModel::from_params(&nan).is_none());
        let mut decay = FSRS6_DEFAULT_PARAMETERS.to_vec();
        decay[20] = 2.0;
        assert!(SrsModel::from_params(&decay).is_none());
    }

    #[test]
    fn retrievability_is_one_at_review_and_point_nine_at_stability() {
        let model = SrsModel::default();
        assert!((model.retrievability(0.0, 5.0) - 1.0).abs() < 1e-9);
        assert!((model.retrievability(5.0, 5.0) - 0.9).abs() < 1e-6);
        assert!(model.retrievability(20.0, 5.0) < model.retrievability(5.0, 5.0));
        // 0.9 的目标保持率下，间隔约等于稳定度。
        assert_eq!(model.interval_days_for(5.0), 5);
        assert!(model.interval_days_for(30.0) > model.interval_days_for(3.0));
        assert_eq!(model.interval_days_for(0.0), 1);
    }

    #[test]
    fn better_grades_give_longer_intervals_and_again_shrinks_memory() {
        let model = SrsModel::default();
        let after = |rating| model.next_memory(Some((5.0, 5.0)), rating, 5);
        let (s_again, d_again) = after(1);
        let (s_hard, _) = after(2);
        let (s_good, _) = after(3);
        let (s_easy, d_easy) = after(4);
        assert!(s_again < 5.0, "答错稳定度回落");
        assert!(d_again > 5.0 && d_easy < 5.0, "答错变难、容易变简单");
        assert!(s_hard <= s_good && s_good < s_easy, "困难 ≤ 良好 < 容易");
        assert!(s_good > 5.0, "答对稳定度增长");
    }

    #[test]
    fn same_day_reviews_use_the_short_term_rule() {
        // 同一天里再复习（0 整天）：良好不该让稳定度涨到隔几天再答对的程度。
        let model = SrsModel::default();
        let (same_day, _) = model.next_memory(Some((2.0, 5.0)), 3, 0);
        let (two_days, _) = model.next_memory(Some((2.0, 5.0)), 3, 2);
        assert!(same_day < two_days);
    }

    #[test]
    fn broken_stored_state_is_treated_as_a_first_review() {
        let model = SrsModel::default();
        let (stability, difficulty) = model.next_memory(Some((f64::NAN, 5.0)), 3, 4);
        assert!(stability.is_finite() && difficulty.is_finite());
    }
}
