//! 组卷的「双向细目表」：行是讲，列是题型，格子里是几道题。全是纯函数，出卷和出卷前的预览共用。
//!
//! 1. [`plan_counts`]：按考试时长和题型结构定各题型几道——留一成半时间检查，其余按题型的时间比例
//!    装题；某题型题库里不够就把它省下的时间分给别的题型。
//! 2. [`allocate`]：把各题型的题分到各讲。每讲的目标题数按讲的分量（时长开方，侧重薄弱处时再乘上
//!    薄弱程度）摊；题型交错着一道一道地分，每次给「离目标差得最多」且还有这种题的那一讲。
//! 3. [`assign_points`]：分值跟花的工夫走（题型的作答时间），客观题同一大题每题一样、取整，
//!    主观题逐题给分，把总分凑成 100。

use super::{ExamMix, ItemKind};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};

/// 留给检查的时间：只按八成五的时长装题。
pub const ANSWER_SHARE: f64 = 0.85;
/// 一张卷子最多几道简答 / 综合（再多就是在考打字）。
pub const MAX_SHORT: usize = 6;
pub const MAX_SYNTHESIS: usize = 2;

pub type Counts = BTreeMap<ItemKind, usize>;

/// 按时长和题型结构定各题型几道。`avail` 是每种题型最多能出几道（题库里有几道；综合题是 AI 能出几道）。
pub fn plan_counts(duration_min: i64, mix: ExamMix, avail: &Counts) -> Counts {
    let budget = duration_min.max(1) as f64 * ANSWER_SHARE;
    let cap = |kind: ItemKind| -> usize {
        let have = avail.get(&kind).copied().unwrap_or(0);
        match kind {
            ItemKind::Short => have.min(MAX_SHORT),
            ItemKind::Synthesis => have.min(MAX_SYNTHESIS),
            _ => have,
        }
    };
    let mut remaining: Vec<(ItemKind, f64)> = mix
        .time_shares()
        .iter()
        .copied()
        .filter(|(kind, _)| cap(*kind) > 0)
        .collect();
    let mut counts = Counts::new();
    if remaining.is_empty() {
        return counts;
    }
    let mut time_left = budget;
    // 题库不够的题型先装满，省下的时间按比例分给其余题型，直到没有题型再被卡住。
    loop {
        let share_sum: f64 = remaining.iter().map(|(_, s)| s).sum();
        let pool = time_left.max(0.0);
        let ideal = |kind: ItemKind, share: f64| pool * share / share_sum / kind.minutes();
        let capped: Vec<ItemKind> = remaining
            .iter()
            .filter(|(kind, share)| ideal(*kind, *share).round() as usize >= cap(*kind))
            .map(|(kind, _)| *kind)
            .collect();
        if capped.is_empty() {
            // 先向下取整，剩下的时间按「还没有这种题的优先、小数部分大的优先」一道道补，
            // 补的那道最多超出半道题的时间——全用四舍五入会在七种题型上累计超出十来分钟。
            let mut fractions: Vec<(ItemKind, f64)> = Vec::new();
            for (kind, share) in &remaining {
                let exact = ideal(*kind, *share);
                let n = exact.floor() as usize;
                if n > 0 {
                    counts.insert(*kind, n);
                }
                time_left -= n as f64 * kind.minutes();
                fractions.push((*kind, exact - exact.floor()));
            }
            fractions.sort_by(|a, b| {
                let missing = |kind: ItemKind| counts.get(&kind).copied().unwrap_or(0) == 0;
                missing(b.0)
                    .cmp(&missing(a.0))
                    .then(b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal))
            });
            for (kind, fraction) in fractions {
                if fraction >= 0.15 && kind.minutes() / 2.0 <= time_left {
                    *counts.entry(kind).or_default() += 1;
                    time_left -= kind.minutes();
                }
            }
            break;
        }
        for kind in capped {
            let n = cap(kind);
            counts.insert(kind, n);
            time_left -= n as f64 * kind.minutes();
            remaining.retain(|(k, _)| *k != kind);
        }
        if remaining.is_empty() {
            break;
        }
    }
    // 时长太短、每种都摊不到一道：至少出一道最快的客观题。
    if counts.values().all(|n| *n == 0) {
        if let Some(kind) = [
            ItemKind::Judge,
            ItemKind::Single,
            ItemKind::Fill,
            ItemKind::Multi,
        ]
        .into_iter()
        .find(|kind| cap(*kind) > 0)
        {
            counts.insert(kind, 1);
        }
    }
    counts.retain(|_, n| *n > 0);
    counts
}

/// 一讲的分量：时长开方（长的讲多出题，但不至于一讲独占），侧重薄弱处时再乘上 1 + 1.5 × 薄弱程度。
pub fn lecture_weight(duration_ms: Option<i64>, weakness: f64, focus_weak: bool) -> f64 {
    let minutes = duration_ms.unwrap_or(0).max(0) as f64 / 60_000.0;
    let base = minutes.max(8.0).sqrt();
    if focus_weak {
        base * (1.0 + 1.5 * weakness.clamp(0.0, 1.0))
    } else {
        base
    }
}

/// 薄弱程度（0..1）：错题率、遗忘程度、上次模拟考的失分率，有哪个算哪个，按 45 / 25 / 30 加权。
pub fn weakness(mistake_rate: Option<f64>, forgetting: Option<f64>, exam_loss: Option<f64>) -> f64 {
    let signals = [(mistake_rate, 0.45), (forgetting, 0.25), (exam_loss, 0.30)];
    let (sum, weight) = signals
        .iter()
        .filter_map(|(value, w)| value.map(|v| (v.clamp(0.0, 1.0) * w, *w)))
        .fold((0.0, 0.0), |(s, t), (v, w)| (s + v, t + w));
    if weight > 0.0 {
        sum / weight
    } else {
        0.0
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct LectureWeight {
    pub video_id: String,
    pub weight: f64,
}

/// 细目表的一格：这一讲出几道这种题。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Cell {
    pub video_id: String,
    pub kind: ItemKind,
    pub count: usize,
}

/// 按圣拉格（Sainte-Laguë）法一份一份地分：每一份给 `权重 / (已得 + 0.5)` 最大、还没到上限的那一个。
/// 比例分配里最不偏大户也不偏小户的一种；一样大时给权重大的，再一样给排在前面的。
fn apportion(n: usize, weights: &[f64], caps: &[usize]) -> Vec<usize> {
    let mut out = vec![0usize; weights.len()];
    let uniform = weights
        .iter()
        .zip(caps)
        .all(|(w, cap)| *cap == 0 || *w <= 0.0);
    for _ in 0..n {
        let weight = |i: usize| if uniform { 1.0 } else { weights[i].max(0.0) };
        let best = (0..weights.len())
            .filter(|i| out[*i] < caps[*i] && weight(*i) > 0.0)
            .max_by(|a, b| {
                let qa = weight(*a) / (out[*a] as f64 + 0.5);
                let qb = weight(*b) / (out[*b] as f64 + 0.5);
                qa.partial_cmp(&qb)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then(
                        weight(*a)
                            .partial_cmp(&weight(*b))
                            .unwrap_or(std::cmp::Ordering::Equal),
                    )
                    .then(b.cmp(a))
            });
        match best {
            Some(i) => out[i] += 1,
            None => break,
        }
    }
    out
}

/// 把各题型的题分到各讲（综合题跨讲，不在这里分）。`capacity[讲][题型]` 是这一讲这种题有几道可用。
///
/// 先按分量定每讲一共几道（行合计），再一种题型一种题型地按各讲「还差几道」分——
/// 每讲拿到的题型比例因此接近整张卷子的比例，不会重的讲把某种题包圆。
pub fn allocate(
    counts: &Counts,
    lectures: &[LectureWeight],
    capacity: &HashMap<String, Counts>,
) -> Vec<Cell> {
    let cap = |video: &str, kind: ItemKind| -> usize {
        capacity
            .get(video)
            .and_then(|c| c.get(&kind))
            .copied()
            .unwrap_or(0)
    };
    let kinds: Vec<(ItemKind, usize)> = counts
        .iter()
        .filter(|(kind, n)| **kind != ItemKind::Synthesis && **n > 0)
        .map(|(k, n)| (*k, *n))
        .collect();
    let slots: usize = kinds.iter().map(|(_, n)| *n).sum();
    if lectures.is_empty() || slots == 0 {
        return Vec::new();
    }
    let weights: Vec<f64> = lectures.iter().map(|l| l.weight).collect();
    let row_caps: Vec<usize> = lectures
        .iter()
        .map(|l| kinds.iter().map(|(kind, _)| cap(&l.video_id, *kind)).sum())
        .collect();
    let quota = apportion(slots, &weights, &row_caps);
    let mut assigned = vec![0usize; lectures.len()];
    let mut table: Vec<Counts> = vec![Counts::new(); lectures.len()];
    // 稀缺的题型先分：能出它的讲少，后分的话那几讲的名额可能已经被别的题型占满。
    let mut order = kinds.clone();
    order.sort_by_key(|(kind, n)| {
        let holders = lectures
            .iter()
            .filter(|l| cap(&l.video_id, *kind) > 0)
            .count();
        (holders, std::cmp::Reverse(*n))
    });
    for (kind, n) in order {
        // 权重是「还差几道」，再加一点分量打破平局；都分满了就退回按分量分。
        let want: Vec<f64> = lectures
            .iter()
            .enumerate()
            .map(|(i, l)| quota[i].saturating_sub(assigned[i]) as f64 + l.weight * 1e-6)
            .collect();
        let caps: Vec<usize> = lectures.iter().map(|l| cap(&l.video_id, kind)).collect();
        let mut got = apportion(n, &want, &caps);
        let short = n - got.iter().sum::<usize>();
        if short > 0 {
            let left: Vec<usize> = caps.iter().zip(&got).map(|(c, g)| c - g).collect();
            for (i, extra) in apportion(short, &weights, &left).into_iter().enumerate() {
                got[i] += extra;
            }
        }
        for (i, count) in got.into_iter().enumerate() {
            if count > 0 {
                assigned[i] += count;
                table[i].insert(kind, count);
            }
        }
    }
    lectures
        .iter()
        .zip(table)
        .flat_map(|(lecture, row)| {
            row.into_iter().map(move |(kind, count)| Cell {
                video_id: lecture.video_id.clone(),
                kind,
                count,
            })
        })
        .collect()
}

/// 分值：客观题每个大题一个统一的整数分值，主观题逐题给分。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Points {
    /// 客观题每题几分。
    pub each: BTreeMap<ItemKind, f64>,
    /// 主观题按 `subjective` 给的顺序逐题几分。
    pub subjective: Vec<f64>,
    pub total: f64,
}

pub const TARGET_TOTAL: f64 = 100.0;

/// 定分值。`subjective` 是卷面上主观题的题型，按出现顺序（改错 → 简答 → 综合）。
pub fn assign_points(counts: &Counts, subjective: &[ItemKind]) -> Points {
    let effort: f64 = counts
        .iter()
        .map(|(kind, n)| *n as f64 * kind.minutes())
        .sum();
    let objective: Vec<(ItemKind, usize)> = counts
        .iter()
        .filter(|(kind, n)| !kind.subjective() && **n > 0)
        .map(|(kind, n)| (*kind, *n))
        .collect();
    if effort <= 0.0 {
        return Points {
            each: BTreeMap::new(),
            subjective: Vec::new(),
            total: 0.0,
        };
    }
    // 理想的每题分值（按作答时间占比摊 100 分）。
    let ideal = |kind: ItemKind| TARGET_TOTAL * kind.minutes() / effort;
    let mut each: BTreeMap<ItemKind, f64> = objective
        .iter()
        .map(|(kind, _)| (*kind, ideal(*kind).round().max(1.0)))
        .collect();

    if subjective.is_empty() {
        // 全是客观题：每个大题在理想值上下浮一分，挑最接近 100 的组合。
        let kinds: Vec<(ItemKind, usize)> = objective.clone();
        let mut best: Option<(f64, f64, Vec<f64>)> = None;
        let combos = 3usize.pow(kinds.len() as u32);
        for code in 0..combos {
            let mut c = code;
            let mut values = Vec::with_capacity(kinds.len());
            for (kind, _) in &kinds {
                let delta = (c % 3) as f64 - 1.0;
                c /= 3;
                values.push((ideal(*kind).round() + delta).max(1.0));
            }
            let total: f64 = kinds
                .iter()
                .zip(&values)
                .map(|((_, n), p)| *n as f64 * p)
                .sum();
            let drift: f64 = kinds
                .iter()
                .zip(&values)
                .map(|((kind, _), p)| (p - ideal(*kind)).abs())
                .sum();
            let off = (total - TARGET_TOTAL).abs();
            let better = match &best {
                None => true,
                Some((best_off, best_drift, _)) => {
                    off < *best_off - 1e-9 || ((off - best_off).abs() < 1e-9 && drift < *best_drift)
                }
            };
            if better {
                best = Some((off, drift, values));
            }
        }
        if let Some((_, _, values)) = best {
            for ((kind, _), value) in kinds.iter().zip(values) {
                each.insert(*kind, value);
            }
        }
        let total = objective
            .iter()
            .map(|(kind, n)| *n as f64 * each[kind])
            .sum();
        return Points {
            each,
            subjective: Vec::new(),
            total,
        };
    }

    let objective_total: f64 = objective
        .iter()
        .map(|(kind, n)| *n as f64 * each[kind])
        .sum();
    let floor = 2.0;
    let left = TARGET_TOTAL - objective_total;
    let subjective_points = if left >= floor * subjective.len() as f64 {
        // 剩下的分按作答时间比例摊给主观题，取整，零头按小数部分从大到小补（最大余数法）。
        let weight: f64 = subjective.iter().map(|kind| kind.minutes()).sum();
        let ideal: Vec<f64> = subjective
            .iter()
            .map(|kind| left * kind.minutes() / weight)
            .collect();
        let mut points: Vec<f64> = ideal.iter().map(|p| p.floor().max(floor)).collect();
        let mut short = (left - points.iter().sum::<f64>()).round() as i64;
        let mut order: Vec<usize> = (0..ideal.len()).collect();
        order.sort_by(|a, b| {
            let fa = ideal[*a] - ideal[*a].floor();
            let fb = ideal[*b] - ideal[*b].floor();
            fb.partial_cmp(&fa).unwrap_or(std::cmp::Ordering::Equal)
        });
        let mut i = 0;
        while short > 0 && !order.is_empty() {
            points[order[i % order.len()]] += 1.0;
            short -= 1;
            i += 1;
        }
        // 保底抬高之后超出：从分最高的题里扣回来。
        while short < 0 {
            let Some(top) = (0..points.len())
                .filter(|j| points[*j] > floor)
                .max_by(|a, b| points[*a].partial_cmp(&points[*b]).unwrap())
            else {
                break;
            };
            points[top] -= 1.0;
            short += 1;
        }
        points
    } else {
        // 客观题已经把分占满（极少见）：主观题按作答时间给，总分就不是 100 了。
        subjective
            .iter()
            .map(|kind| kind.minutes().round().max(floor))
            .collect()
    };
    let total = objective_total + subjective_points.iter().sum::<f64>();
    Points {
        each,
        subjective: subjective_points,
        total,
    }
}

/// 可复现的随机数（SplitMix64）：同一个种子挑出同一张卷子，测试也靠它。
#[derive(Debug, Clone)]
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Self(seed)
    }

    pub fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// [0, 1)
    pub fn next_f64(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 / (1u64 << 53) as f64
    }
}

/// 从一格的候选里挑 `n` 道：按优先级（错题、没考过、薄弱知识点……由调用方算好）加一点随机，
/// 题干重复的只要一道。返回候选的下标。
pub fn pick(
    priorities: &[(f64, String)],
    n: usize,
    taken_stems: &mut std::collections::HashSet<String>,
    rng: &mut Rng,
) -> Vec<usize> {
    let mut scored: Vec<(f64, usize)> = priorities
        .iter()
        .enumerate()
        .map(|(i, (priority, _))| (priority + rng.next_f64() * 0.35, i))
        .collect();
    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    let mut out = Vec::with_capacity(n);
    for (_, i) in scored {
        if out.len() >= n {
            break;
        }
        let stem = &priorities[i].1;
        if taken_stems.insert(stem.clone()) {
            out.push(i);
        }
    }
    out
}

/// 比题干是否重复用：去掉空白和标点、统一大小写。
pub fn stem_key(stem: &str) -> String {
    stem.chars()
        .filter(|c| {
            c.is_alphanumeric()
                || (*c as u32) > 0x2E7F && !"，。；：！？、（）《》「」『』【】".contains(*c)
        })
        .flat_map(char::to_lowercase)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn counts(pairs: &[(ItemKind, usize)]) -> Counts {
        pairs.iter().copied().collect()
    }

    fn plenty() -> Counts {
        ItemKind::ALL.iter().map(|k| (*k, 50)).collect()
    }

    fn minutes(c: &Counts) -> f64 {
        c.iter().map(|(k, n)| *n as f64 * k.minutes()).sum()
    }

    #[test]
    fn a_ninety_minute_standard_paper_fills_most_of_the_time() {
        let c = plan_counts(90, ExamMix::Standard, &plenty());
        let used = minutes(&c);
        assert!((70.0..=82.0).contains(&used), "答题时间 {used} 分钟：{c:?}");
        for kind in ItemKind::ALL {
            assert!(
                c.get(&kind).copied().unwrap_or(0) > 0,
                "{kind:?} 应该有题：{c:?}"
            );
        }
        assert!(c[&ItemKind::Synthesis] <= MAX_SYNTHESIS);
        assert!(c[&ItemKind::Short] <= MAX_SHORT);
    }

    #[test]
    fn a_shorter_exam_has_fewer_questions() {
        let long = plan_counts(120, ExamMix::Standard, &plenty());
        let short = plan_counts(30, ExamMix::Standard, &plenty());
        let n = |c: &Counts| c.values().sum::<usize>();
        assert!(n(&short) < n(&long));
        assert!(n(&short) >= 8, "半小时也该有一张像样的卷子：{short:?}");
    }

    #[test]
    fn time_saved_on_a_thin_kind_goes_to_the_others() {
        let thin = counts(&[
            (ItemKind::Single, 50),
            (ItemKind::Judge, 50),
            (ItemKind::Fill, 1),
            (ItemKind::Multi, 50),
        ]);
        let c = plan_counts(60, ExamMix::Objective, &thin);
        assert_eq!(c[&ItemKind::Fill], 1, "填空只有一道");
        let full = plan_counts(60, ExamMix::Objective, &plenty());
        assert!(
            c[&ItemKind::Single] > full[&ItemKind::Single],
            "省下的时间分给了单选"
        );
        let used = minutes(&c);
        assert!((44.0..=56.0).contains(&used), "{used}");
    }

    #[test]
    fn objective_mix_never_asks_for_written_answers() {
        let c = plan_counts(60, ExamMix::Objective, &plenty());
        assert!(c.keys().all(|k| !k.subjective()), "{c:?}");
    }

    #[test]
    fn an_empty_pool_plans_nothing_and_a_tiny_exam_still_gets_one_question() {
        assert!(plan_counts(60, ExamMix::Standard, &Counts::new()).is_empty());
        let c = plan_counts(
            1,
            ExamMix::Written,
            &counts(&[(ItemKind::Short, 3), (ItemKind::Judge, 2)]),
        );
        assert_eq!(c.values().sum::<usize>(), 1, "{c:?}");
    }

    #[test]
    fn weakness_uses_whatever_signals_exist() {
        assert_eq!(weakness(None, None, None), 0.0);
        assert!((weakness(Some(1.0), None, None) - 1.0).abs() < 1e-9);
        let mixed = weakness(Some(0.5), Some(0.0), Some(1.0));
        assert!((mixed - (0.45 * 0.5 + 0.30) / 1.0).abs() < 1e-9);
        assert!(
            lecture_weight(Some(3_600_000), 1.0, true)
                > lecture_weight(Some(3_600_000), 1.0, false)
        );
        assert_eq!(
            lecture_weight(None, 0.0, false),
            8f64.sqrt(),
            "没时长按 8 分钟算"
        );
    }

    fn lectures(weights: &[(&str, f64)]) -> Vec<LectureWeight> {
        weights
            .iter()
            .map(|(id, w)| LectureWeight {
                video_id: id.to_string(),
                weight: *w,
            })
            .collect()
    }

    fn cap_all(ids: &[&str], n: usize) -> HashMap<String, Counts> {
        ids.iter()
            .map(|id| {
                (
                    id.to_string(),
                    ItemKind::ALL.iter().map(|k| (*k, n)).collect(),
                )
            })
            .collect()
    }

    fn per_lecture(cells: &[Cell]) -> BTreeMap<String, usize> {
        let mut out = BTreeMap::new();
        for cell in cells {
            *out.entry(cell.video_id.clone()).or_default() += cell.count;
        }
        out
    }

    #[test]
    fn heavier_lectures_get_more_questions_and_every_lecture_gets_some() {
        let ls = lectures(&[("a", 1.0), ("b", 1.0), ("c", 3.0)]);
        let c = counts(&[(ItemKind::Single, 10), (ItemKind::Judge, 5)]);
        let cells = allocate(&c, &ls, &cap_all(&["a", "b", "c"], 20));
        let by = per_lecture(&cells);
        assert_eq!(by.values().sum::<usize>(), 15);
        assert_eq!(by["c"], 9, "{by:?}");
        assert_eq!(by["a"] + by["b"], 6);
        assert!(by["a"] >= 2 && by["b"] >= 2);
        // 每讲都既有单选也有判断（题型交错着分）。
        for id in ["a", "b", "c"] {
            assert!(
                cells
                    .iter()
                    .any(|x| x.video_id == id && x.kind == ItemKind::Judge),
                "{id} 没判断题：{cells:?}"
            );
        }
    }

    #[test]
    fn a_lecture_runs_out_and_the_rest_fills_in() {
        let ls = lectures(&[("a", 5.0), ("b", 1.0)]);
        let mut cap = cap_all(&["b"], 20);
        cap.insert("a".into(), counts(&[(ItemKind::Single, 2)]));
        let c = counts(&[(ItemKind::Single, 8)]);
        let cells = allocate(&c, &ls, &cap);
        let by = per_lecture(&cells);
        assert_eq!(by["a"], 2);
        assert_eq!(by["b"], 6);
    }

    #[test]
    fn lectures_without_questions_are_left_out() {
        let ls = lectures(&[("a", 1.0), ("empty", 10.0)]);
        let mut cap = cap_all(&["a"], 20);
        cap.insert("empty".into(), Counts::new());
        let cells = allocate(
            &counts(&[(ItemKind::Single, 4), (ItemKind::Synthesis, 1)]),
            &ls,
            &cap,
        );
        assert_eq!(per_lecture(&cells), BTreeMap::from([("a".to_string(), 4)]));
    }

    #[test]
    fn a_standard_paper_adds_up_to_one_hundred() {
        let c = plan_counts(90, ExamMix::Standard, &plenty());
        let subjective: Vec<ItemKind> = c
            .iter()
            .filter(|(k, _)| k.subjective())
            .flat_map(|(k, n)| std::iter::repeat_n(*k, *n))
            .collect();
        let p = assign_points(&c, &subjective);
        assert_eq!(p.total, 100.0, "{p:?} {c:?}");
        let sum: f64 = c
            .iter()
            .filter(|(k, _)| !k.subjective())
            .map(|(k, n)| *n as f64 * p.each[k])
            .sum::<f64>()
            + p.subjective.iter().sum::<f64>();
        assert_eq!(sum, 100.0);
        // 越费工夫的题分越高。
        assert!(p.each[&ItemKind::Judge] <= p.each[&ItemKind::Single]);
        assert!(p.each[&ItemKind::Single] <= p.each[&ItemKind::Multi]);
        let synth = subjective
            .iter()
            .position(|k| *k == ItemKind::Synthesis)
            .unwrap();
        let fix = subjective
            .iter()
            .position(|k| *k == ItemKind::Correct)
            .unwrap();
        assert!(p.subjective[synth] > p.subjective[fix]);
        assert!(p.subjective.iter().all(|x| x.fract() == 0.0));
    }

    #[test]
    fn an_objective_paper_lands_on_or_near_one_hundred() {
        for duration in [20, 45, 60, 90, 120] {
            let c = plan_counts(duration, ExamMix::Objective, &plenty());
            let p = assign_points(&c, &[]);
            assert!(
                (p.total - 100.0).abs() <= 3.0,
                "{duration} 分钟：{p:?} {c:?}"
            );
            assert!(p.each.values().all(|x| *x >= 1.0 && x.fract() == 0.0));
        }
    }

    #[test]
    fn the_same_seed_picks_the_same_questions() {
        let candidates: Vec<(f64, String)> = (0..20).map(|i| (0.0, format!("题{i}"))).collect();
        let a = pick(&candidates, 5, &mut Default::default(), &mut Rng::new(7));
        let b = pick(&candidates, 5, &mut Default::default(), &mut Rng::new(7));
        let c = pick(&candidates, 5, &mut Default::default(), &mut Rng::new(8));
        assert_eq!(a, b);
        assert_ne!(a, c);
    }

    #[test]
    fn priority_wins_over_luck_and_duplicates_are_skipped() {
        let candidates = vec![
            (0.0, "a".to_string()),
            (2.0, "错题".to_string()),
            (2.0, "错题".to_string()),
            (0.0, "b".to_string()),
        ];
        let mut taken = std::collections::HashSet::new();
        let picked = pick(&candidates, 2, &mut taken, &mut Rng::new(1));
        assert!(picked.contains(&1) || picked.contains(&2));
        assert!(
            !(picked.contains(&1) && picked.contains(&2)),
            "同一题干只要一道"
        );
        assert_eq!(picked.len(), 2);
    }

    #[test]
    fn stem_keys_ignore_spacing_and_punctuation() {
        assert_eq!(
            stem_key("梯度下降，学习率 太大会怎样？"),
            stem_key("梯度下降学习率太大会怎样")
        );
        assert_eq!(stem_key("What is SGD?"), stem_key("what is sgd"));
        assert_ne!(stem_key("学习率太大"), stem_key("学习率太小"));
    }
}
