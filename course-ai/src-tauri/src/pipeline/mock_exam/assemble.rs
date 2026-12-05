//! 组卷。
//!
//! 1. 读范围内各讲的题库，每道题算好复习卡 id、知识点；再读薄弱信号：错题本、记忆遗忘、
//!    以前模拟考的失分（「针对丢分再出一张」只看那一次）。
//! 2. 打开了「AI 补题」：还没有题、但有文稿的讲，先让 AI 出一套（和练习面板「再出一套」同一条路，
//!    题也留在那一讲的练习里）；再看各讲提要出跨讲综合题。综合题没出成就把时间让给别的题型。
//! 3. 按时长和题型结构定题量，按讲的分量（时长、薄弱程度）把题分到各讲（双向细目表），
//!    每格按优先级挑题：错题本里的、以前卷子上没出现过的、薄弱知识点上的先挑，再加一点随机。
//! 4. 定分值，按卷面顺序编号，存下来。
//!
//! 挑题、细目表、分值都是纯函数（[`plan`]、[`select`]），出卷对话框的预览也走它们。

use super::blueprint::{self, Cell, Counts, LectureWeight, Points, Rng};
use super::store::{self, ExamRecord};
use super::{
    ExamItem, ExamPaper, ExamSection, ExamSpec, ItemKind, ItemOrigin, ItemRef, PaperLecture,
};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::Provider;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};

/// 一次最多给几讲补题（每讲一次模型调用）。
pub const MAX_TOPUP: usize = 8;
/// 出综合题时最多给模型看几讲的提要。
const SYNTHESIS_LECTURES: usize = 16;
/// 综合题提要的总字数。
const SYNTHESIS_BUDGET: usize = 24_000;
/// 预览时估计补一套题能有多少道各题型（默认风格大致如此）。
const TOPUP_ESTIMATE: [(ItemKind, usize); 5] = [
    (ItemKind::Single, 3),
    (ItemKind::Multi, 1),
    (ItemKind::Judge, 2),
    (ItemKind::Fill, 2),
    (ItemKind::Short, 1),
];

/// 题库里的一道题（出卷那一刻的快照）。
#[derive(Debug, Clone, PartialEq)]
pub struct BankQuestion {
    pub kind: ItemKind,
    pub question: Value,
    pub stem_key: String,
    pub card_id: String,
    pub ref_ms: Option<i64>,
    pub concept_id: Option<String>,
    /// 这次出卷时 AI 刚补的。
    pub fresh: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct LectureMaterial {
    pub video_id: String,
    pub title: String,
    /// 在课程里排第几（从 1 起）。
    pub index: usize,
    pub duration_ms: Option<i64>,
    pub bank: Vec<BankQuestion>,
    pub has_transcript: bool,
    /// 0..1。
    pub weakness: f64,
}

/// 以前的模拟考留下的东西。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct History {
    /// 复习卡 id → 在这门课以前的卷子上出现过几次。
    pub used: HashMap<String, usize>,
    /// 讲 → 失分率。
    pub lecture_loss: HashMap<String, f64>,
    /// 知识点 → 失分率。
    pub concept_loss: HashMap<String, f64>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Material {
    pub course_id: String,
    pub course_name: String,
    pub lectures: Vec<LectureMaterial>,
    /// 错题本里的卡。
    pub mistakes: HashSet<String>,
    /// 卡 → 遗忘程度（1 − 现在还记得的概率），只有复习过的卡。
    pub forgetting: HashMap<String, f64>,
    pub concept_names: HashMap<String, String>,
    pub history: History,
    /// 这门课已经出过几张卷子（起卷名用）。
    pub exam_count: usize,
    /// 针对哪一张卷子的丢分（起卷名用）。
    pub followup_title: Option<String>,
}

impl Material {
    fn lecture(&self, video_id: &str) -> Option<&LectureMaterial> {
        self.lectures.iter().find(|l| l.video_id == video_id)
    }
}

fn string_of(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// 题库 JSON → 能上卷子的题。题型不认识、没题干、选择题没选项的跳过。
pub fn parse_bank(video_id: &str, raw: &str, occ: &[(String, i64)]) -> Vec<BankQuestion> {
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let Some(kind) = item
            .get("type")
            .and_then(Value::as_str)
            .and_then(ItemKind::from_question_type)
        else {
            continue;
        };
        let Some(stem) = string_of(item.get("stem")) else {
            continue;
        };
        let options = item.get("options").and_then(Value::as_array);
        if matches!(kind, ItemKind::Single | ItemKind::Multi) && options.is_none_or(|o| o.len() < 2)
        {
            continue;
        }
        if item.get("answer").is_none_or(Value::is_null) {
            continue;
        }
        let ref_ms = item
            .get("ref_ms")
            .and_then(Value::as_i64)
            .filter(|ms| *ms >= 0);
        let mut question = Map::new();
        for key in [
            "type",
            "stem",
            "options",
            "answer",
            "explanation",
            "option_notes",
            "key_points",
            "ref_ms",
        ] {
            if let Some(value) = item.get(key).filter(|v| !v.is_null()) {
                question.insert(key.into(), value.clone());
            }
        }
        out.push(BankQuestion {
            kind,
            stem_key: blueprint::stem_key(&stem),
            card_id: crate::commands::srs::quiz_card_id(video_id, &stem),
            ref_ms,
            concept_id: crate::commands::srs::concept_for_card(ref_ms, occ),
            question: Value::Object(question),
            fresh: false,
        });
    }
    out
}

/// 一讲各题型有几道（题干重复的算一道）。
fn capacity_of(bank: &[BankQuestion]) -> Counts {
    let mut seen = HashSet::new();
    let mut out = Counts::new();
    for q in bank {
        if seen.insert(q.stem_key.clone()) {
            *out.entry(q.kind).or_default() += 1;
        }
    }
    out
}

/// 细目表：各题型几道、各讲各题型几道、分值。
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Plan {
    pub counts: Counts,
    pub cells: Vec<Cell>,
    pub points: Points,
    /// 估计做完要几分钟。
    pub minutes: f64,
}

fn minutes_of(counts: &Counts) -> f64 {
    counts
        .iter()
        .map(|(kind, n)| kind.minutes() * *n as f64)
        .sum()
}

fn weights_of(material: &Material, focus_weak: bool) -> Vec<LectureWeight> {
    material
        .lectures
        .iter()
        .map(|l| LectureWeight {
            video_id: l.video_id.clone(),
            weight: blueprint::lecture_weight(l.duration_ms, l.weakness, focus_weak),
        })
        .collect()
}

fn subjective_order(counts: &Counts) -> Vec<ItemKind> {
    counts
        .iter()
        .filter(|(kind, _)| kind.subjective())
        .flat_map(|(kind, n)| std::iter::repeat_n(*kind, *n))
        .collect()
}

/// 定细目表。`extra` 是预览时还没补、但打算补的题（按讲估计的各题型数量）；
/// `synthesis` 是能出几道综合题。
pub fn plan(
    material: &Material,
    spec: &ExamSpec,
    extra: &HashMap<String, Counts>,
    synthesis: usize,
) -> Plan {
    let mut capacity: HashMap<String, Counts> = HashMap::new();
    for lecture in &material.lectures {
        let mut caps = capacity_of(&lecture.bank);
        if let Some(more) = extra.get(&lecture.video_id) {
            for (kind, n) in more {
                *caps.entry(*kind).or_default() += n;
            }
        }
        capacity.insert(lecture.video_id.clone(), caps);
    }
    let mut avail = Counts::new();
    for caps in capacity.values() {
        for (kind, n) in caps {
            *avail.entry(*kind).or_default() += n;
        }
    }
    if synthesis > 0 {
        avail.insert(ItemKind::Synthesis, synthesis);
    }
    let counts = blueprint::plan_counts(spec.duration(), spec.mix, &avail);
    let focus = spec.focus_weak || spec.followup_of.is_some();
    let cells = blueprint::allocate(&counts, &weights_of(material, focus), &capacity);
    // 细目表按格子实际分到的数（题库凑不齐时会比 counts 少）。
    let mut actual = Counts::new();
    for cell in &cells {
        *actual.entry(cell.kind).or_default() += cell.count;
    }
    if let Some(n) = counts.get(&ItemKind::Synthesis) {
        actual.insert(ItemKind::Synthesis, *n);
    }
    let points = blueprint::assign_points(&actual, &subjective_order(&actual));
    Plan {
        minutes: minutes_of(&actual),
        counts: actual,
        cells,
        points,
    }
}

/// 挑题的优先级（再加 0.35 以内的随机）。
fn priority(q: &BankQuestion, material: &Material, focus: bool) -> f64 {
    let mut p = match material.history.used.get(&q.card_id).copied().unwrap_or(0) {
        0 => 0.5,
        n => -0.25 * n.min(4) as f64,
    };
    if material.mistakes.contains(&q.card_id) {
        p += if focus { 1.0 } else { 0.35 };
    }
    if focus {
        if let Some(f) = material.forgetting.get(&q.card_id) {
            p += 0.5 * f;
        }
        if let Some(loss) = q
            .concept_id
            .as_ref()
            .and_then(|c| material.history.concept_loss.get(c))
        {
            p += 0.8 * loss;
        }
    }
    if q.fresh {
        p += 0.15;
    }
    p
}

/// AI 出的综合题（校验过：至少两讲有出处）。
#[derive(Debug, Clone, PartialEq)]
pub struct SynthesisDraft {
    pub question: Value,
    pub refs: Vec<ItemRef>,
}

/// 按细目表挑题、排卷面、编号、给分。
pub fn select(
    material: &Material,
    plan: &Plan,
    spec: &ExamSpec,
    synthesis: &[SynthesisDraft],
    rng: &mut Rng,
) -> Vec<ExamSection> {
    let focus = spec.focus_weak || spec.followup_of.is_some();
    let mut taken = HashSet::new();
    let mut by_kind: BTreeMap<ItemKind, Vec<(&LectureMaterial, &BankQuestion)>> = BTreeMap::new();
    for cell in &plan.cells {
        let Some(lecture) = material.lecture(&cell.video_id) else {
            continue;
        };
        let candidates: Vec<&BankQuestion> = lecture
            .bank
            .iter()
            .filter(|q| q.kind == cell.kind)
            .collect();
        let priorities: Vec<(f64, String)> = candidates
            .iter()
            .map(|q| (priority(q, material, focus), q.stem_key.clone()))
            .collect();
        for i in blueprint::pick(&priorities, cell.count, &mut taken, rng) {
            by_kind
                .entry(cell.kind)
                .or_default()
                .push((lecture, candidates[i]));
        }
    }
    let synthesis_n = plan.counts.get(&ItemKind::Synthesis).copied().unwrap_or(0);
    // 实际挑到的数（题干重复会少几道）定分值。
    let mut counts: Counts = by_kind.iter().map(|(k, v)| (*k, v.len())).collect();
    let synthesis: Vec<&SynthesisDraft> = synthesis.iter().take(synthesis_n).collect();
    if !synthesis.is_empty() {
        counts.insert(ItemKind::Synthesis, synthesis.len());
    }
    let points = blueprint::assign_points(&counts, &subjective_order(&counts));
    let mut subjective_points = points.subjective.iter();
    let mut number = 0usize;
    let mut sections = Vec::new();
    for kind in ItemKind::ALL {
        let mut items = Vec::new();
        if kind == ItemKind::Synthesis {
            for draft in &synthesis {
                number += 1;
                items.push(ExamItem {
                    key: format!("i{number}"),
                    kind,
                    question: draft.question.clone(),
                    points: subjective_points.next().copied().unwrap_or(10.0),
                    refs: draft.refs.clone(),
                    card_id: None,
                    concept_id: None,
                    concept: None,
                    origin: ItemOrigin::Synthesis,
                });
            }
        } else if let Some(mut picked) = by_kind.remove(&kind) {
            // 卷面上按课程顺序排：第一讲的题在前。
            picked.sort_by_key(|(lecture, q)| (lecture.index, q.ref_ms.unwrap_or(0)));
            for (lecture, q) in picked {
                number += 1;
                let points = if kind.subjective() {
                    subjective_points.next().copied().unwrap_or(4.0)
                } else {
                    points.each.get(&kind).copied().unwrap_or(2.0)
                };
                items.push(ExamItem {
                    key: format!("i{number}"),
                    kind,
                    question: q.question.clone(),
                    points,
                    refs: vec![ItemRef {
                        video_id: lecture.video_id.clone(),
                        ms: q.ref_ms,
                    }],
                    card_id: Some(q.card_id.clone()),
                    concept: q
                        .concept_id
                        .as_ref()
                        .and_then(|c| material.concept_names.get(c))
                        .cloned(),
                    concept_id: q.concept_id.clone(),
                    origin: if q.fresh {
                        ItemOrigin::Topup
                    } else {
                        ItemOrigin::Bank
                    },
                });
            }
        }
        if !items.is_empty() {
            sections.push(ExamSection { kind, items });
        }
    }
    sections
}

/// 卷面上出现的讲（按课程顺序）。
fn paper_lectures(material: &Material, sections: &[ExamSection]) -> Vec<PaperLecture> {
    let used: HashSet<&str> = sections
        .iter()
        .flat_map(|s| s.items.iter())
        .flat_map(|i| i.refs.iter().map(|r| r.video_id.as_str()))
        .collect();
    material
        .lectures
        .iter()
        .filter(|l| used.contains(l.video_id.as_str()))
        .map(|l| PaperLecture {
            video_id: l.video_id.clone(),
            title: l.title.clone(),
            index: l.index,
            duration_ms: l.duration_ms,
        })
        .collect()
}

/// 一、二……九十九。
pub fn chinese_number(n: usize) -> String {
    const DIGITS: [&str; 10] = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
    match n {
        0..=9 => DIGITS[n].to_string(),
        10 => "十".into(),
        11..=19 => format!("十{}", DIGITS[n % 10]),
        20..=99 => {
            let ones = if n % 10 == 0 { "" } else { DIGITS[n % 10] };
            format!("{}十{ones}", DIGITS[n / 10])
        }
        _ => n.to_string(),
    }
}

fn default_title(material: &Material) -> String {
    match &material.followup_title {
        Some(base) => format!("{base} · 查漏补缺"),
        None => format!(
            "{}模拟卷（{}）",
            material.course_name,
            chinese_number(material.exam_count + 1)
        ),
    }
}

/// 讲号列表：「第 3、5、8 讲」，多于六讲写「等 N 讲」。
fn lecture_list(indices: &[usize]) -> String {
    let shown: Vec<String> = indices.iter().take(6).map(usize::to_string).collect();
    if indices.len() > 6 {
        format!("第 {} 等 {} 讲", shown.join("、"), indices.len())
    } else {
        format!("第 {} 讲", shown.join("、"))
    }
}

// ---------------------------------------------------------------- 读库

async fn course_name(db: &Db, course_id: &str) -> AppResult<String> {
    let name: Option<String> =
        sqlx::query_scalar("SELECT name FROM courses WHERE id=? AND deleted_at IS NULL")
            .bind(course_id)
            .fetch_optional(&db.pool)
            .await?;
    name.ok_or_else(|| AppError::NotFound(format!("course {course_id}")))
}

/// 以前的卷子：出现过哪些题；最近几次（每张卷子取最近一次批完的作答）各讲、各知识点的失分率。
async fn load_history(db: &Db, course_id: &str) -> AppResult<(History, usize)> {
    let ids: Vec<String> =
        sqlx::query_scalar("SELECT id FROM mock_exams WHERE course_id=? ORDER BY created_at DESC")
            .bind(course_id)
            .fetch_all(&db.pool)
            .await?;
    let mut history = History::default();
    let mut lecture: HashMap<String, (f64, f64)> = HashMap::new();
    let mut concept: HashMap<String, (f64, f64)> = HashMap::new();
    let mut graded = 0;
    for id in &ids {
        let Ok(exam) = store::load_exam(db, id).await else {
            continue;
        };
        for item in exam.paper.items() {
            if let Some(card) = &item.card_id {
                *history.used.entry(card.clone()).or_default() += 1;
            }
        }
        // 只看最近五张批完的卷子：太久以前的失分不该一直压着。
        if graded >= 5 {
            continue;
        }
        let attempts = store::attempts_of(db, id).await?;
        let Some(attempt) = attempts
            .iter()
            .rev()
            .find(|a| a.status == super::AttemptStatus::Graded)
        else {
            continue;
        };
        graded += 1;
        let report = super::report::build(&exam, attempt, Vec::new());
        add_losses(&report, &mut lecture, &mut concept);
    }
    history.lecture_loss = rates(lecture);
    history.concept_loss = rates(concept);
    Ok((history, ids.len()))
}

fn add_losses(
    report: &super::report::ExamReport,
    lecture: &mut HashMap<String, (f64, f64)>,
    concept: &mut HashMap<String, (f64, f64)>,
) {
    for l in &report.lectures {
        let e = lecture.entry(l.video_id.clone()).or_default();
        e.0 += l.max - l.score;
        e.1 += l.max;
    }
    for c in &report.concepts {
        let e = concept.entry(c.concept_id.clone()).or_default();
        e.0 += c.max - c.score;
        e.1 += c.max;
    }
}

fn rates(sums: HashMap<String, (f64, f64)>) -> HashMap<String, f64> {
    sums.into_iter()
        .filter(|(_, (_, max))| *max > 0.0)
        .map(|(k, (lost, max))| (k, (lost / max).clamp(0.0, 1.0)))
        .collect()
}

/// 「针对丢分再出一张」：只看那一次作答的失分。返回（失分、原卷名）。
async fn followup_history(db: &Db, attempt_id: &str) -> AppResult<(History, String)> {
    let attempt = store::load_attempt(db, attempt_id).await?;
    let exam = store::load_exam(db, &attempt.exam_id).await?;
    let report = super::report::build(&exam, &attempt, Vec::new());
    let mut lecture = HashMap::new();
    let mut concept = HashMap::new();
    add_losses(&report, &mut lecture, &mut concept);
    Ok((
        History {
            used: HashMap::new(),
            lecture_loss: rates(lecture),
            concept_loss: rates(concept),
        },
        exam.title,
    ))
}

/// 读出卷要用的一切。`video_ids` 为空 = 整门课。
pub async fn load_material(
    db: &Db,
    course_id: &str,
    spec: &ExamSpec,
    now: i64,
) -> AppResult<Material> {
    let course_name = course_name(db, course_id).await?;
    let videos: Vec<(String, String, Option<i64>)> = sqlx::query_as(
        "SELECT id, title, duration_ms FROM videos WHERE course_id=? AND deleted_at IS NULL
         ORDER BY order_index ASC, created_at ASC, id ASC",
    )
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?;
    let wanted: HashSet<&str> = spec.video_ids.iter().map(String::as_str).collect();
    let banks: HashMap<String, String> = sqlx::query_as::<_, (String, String)>(
        "SELECT q.video_id, q.questions_json FROM quizzes q JOIN videos v ON v.id=q.video_id
         WHERE v.course_id=?",
    )
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?
    .into_iter()
    .collect();
    let with_transcript: HashSet<String> = sqlx::query_scalar(
        "SELECT v.id FROM videos v WHERE v.course_id=?
           AND EXISTS(SELECT 1 FROM transcripts t WHERE t.video_id=v.id)",
    )
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?
    .into_iter()
    .collect();
    let occ = crate::commands::srs::course_occurrences_by_video(db, course_id).await?;
    let concept_names: HashMap<String, String> =
        sqlx::query_as::<_, (String, String)>("SELECT id, name FROM concepts WHERE course_id=?")
            .bind(course_id)
            .fetch_all(&db.pool)
            .await?
            .into_iter()
            .collect();
    let mistakes: HashSet<String> =
        crate::commands::study_marks::mistake_cards(db, Some(course_id))
            .await?
            .into_iter()
            .map(|card| card.card_id)
            .collect();
    let reviewed: Vec<(String, Option<String>, f64, i64)> = sqlx::query_as(
        "SELECT c.id, c.video_id, s.stability, s.last_reviewed FROM cards c
         JOIN card_schedule s ON s.card_id=c.id JOIN videos v ON v.id=c.video_id
         WHERE v.course_id=? AND s.last_reviewed IS NOT NULL AND s.stability > 0",
    )
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?;
    let mut forgetting = HashMap::new();
    let mut forgetting_by_video: HashMap<String, (f64, usize)> = HashMap::new();
    for (card_id, video_id, stability, last) in reviewed {
        let days = (now - last) as f64 / crate::commands::srs::DAY_MS as f64;
        let f = 1.0 - crate::commands::srs::retrievability(days, stability);
        if let Some(video_id) = video_id {
            let e = forgetting_by_video.entry(video_id).or_default();
            e.0 += f;
            e.1 += 1;
        }
        forgetting.insert(card_id, f);
    }
    let (mut history, exam_count) = load_history(db, course_id).await?;
    let mut followup_title = None;
    if let Some(attempt_id) = &spec.followup_of {
        let (losses, title) = followup_history(db, attempt_id).await?;
        history.lecture_loss = losses.lecture_loss;
        history.concept_loss = losses.concept_loss;
        followup_title = Some(title);
    }
    let mut lectures = Vec::new();
    for (i, (video_id, title, duration_ms)) in videos.into_iter().enumerate() {
        if !wanted.is_empty() && !wanted.contains(video_id.as_str()) {
            continue;
        }
        let bank = banks
            .get(&video_id)
            .map(|raw| {
                parse_bank(
                    &video_id,
                    raw,
                    crate::commands::srs::occ_for(&occ, Some(&video_id)),
                )
            })
            .unwrap_or_default();
        let in_book = bank
            .iter()
            .filter(|q| mistakes.contains(&q.card_id))
            .count();
        let mistake_rate = (!bank.is_empty()).then(|| in_book as f64 / bank.len() as f64);
        let forgot = forgetting_by_video
            .get(&video_id)
            .map(|(sum, n)| sum / *n as f64);
        let weakness = blueprint::weakness(
            mistake_rate,
            forgot,
            history.lecture_loss.get(&video_id).copied(),
        );
        lectures.push(LectureMaterial {
            has_transcript: with_transcript.contains(&video_id),
            title: crate::export::display_title(&title),
            index: i + 1,
            duration_ms,
            bank,
            weakness,
            video_id,
        });
    }
    Ok(Material {
        course_id: course_id.to_string(),
        course_name,
        lectures,
        mistakes,
        forgetting,
        concept_names,
        history,
        exam_count,
        followup_title,
    })
}

/// 还没有题、但有文稿可以补的讲（按分量从大到小，最多 [`MAX_TOPUP`] 讲），和补不了的讲。
fn topup_targets(material: &Material, spec: &ExamSpec) -> (Vec<String>, Vec<usize>) {
    let focus = spec.focus_weak || spec.followup_of.is_some();
    let weights = weights_of(material, focus);
    let mut can: Vec<(f64, &LectureMaterial)> = Vec::new();
    let mut cannot = Vec::new();
    for (lecture, weight) in material.lectures.iter().zip(&weights) {
        if !lecture.bank.is_empty() {
            continue;
        }
        if lecture.has_transcript {
            can.push((weight.weight, lecture));
        } else {
            cannot.push(lecture.index);
        }
    }
    can.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    (
        can.into_iter().map(|(_, l)| l.video_id.clone()).collect(),
        cannot,
    )
}

// ---------------------------------------------------------------- 预览

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PreviewLecture {
    pub video_id: String,
    pub title: String,
    pub index: usize,
    /// 题库里有几道（题干去重后）。
    pub questions: usize,
    pub weakness: f64,
    pub in_mistake_book: usize,
    /// 出卷时会先让 AI 补一套。
    pub topup: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Preview {
    pub lectures: Vec<PreviewLecture>,
    pub plan: Plan,
    /// 会出综合题。
    pub synthesis: bool,
    /// 范围里一道题都没有、也补不了。
    pub empty: bool,
    pub notes: Vec<String>,
}

/// 出卷对话框里的预览：不调模型，补题按估计的题量算。
pub async fn preview(
    db: &Db,
    course_id: &str,
    spec: &ExamSpec,
    ai_available: bool,
    now: i64,
) -> AppResult<Preview> {
    let material = load_material(db, course_id, spec, now).await?;
    Ok(preview_of(&material, spec, ai_available))
}

pub fn preview_of(material: &Material, spec: &ExamSpec, ai_available: bool) -> Preview {
    let ai = ai_available && spec.ai_fill;
    let (targets, cannot) = topup_targets(material, spec);
    let topup: HashSet<String> = if ai {
        targets.iter().take(MAX_TOPUP).cloned().collect()
    } else {
        HashSet::new()
    };
    let extra: HashMap<String, Counts> = topup
        .iter()
        .map(|id| (id.clone(), TOPUP_ESTIMATE.into_iter().collect()))
        .collect();
    let synthesis_ok = ai && synthesis_possible(material, &topup);
    let plan = plan(
        material,
        spec,
        &extra,
        if synthesis_ok {
            blueprint::MAX_SYNTHESIS
        } else {
            0
        },
    );
    let mut notes = Vec::new();
    if !ai && !targets.is_empty() {
        let indices: Vec<usize> = material
            .lectures
            .iter()
            .filter(|l| targets.contains(&l.video_id))
            .map(|l| l.index)
            .collect();
        notes.push(if ai_available {
            format!(
                "{}还没有题：打开「AI 补题」会先给它们各出一套",
                lecture_list(&indices)
            )
        } else {
            format!(
                "{}还没有题：配好大模型后可以让 AI 先补一套",
                lecture_list(&indices)
            )
        });
    }
    if ai && targets.len() > MAX_TOPUP {
        notes.push(format!(
            "还没有题的讲有 {} 讲，这次先补分量最重的 {MAX_TOPUP} 讲",
            targets.len()
        ));
    }
    if !cannot.is_empty() {
        notes.push(format!(
            "{}没有题也没有文稿，出不了题",
            lecture_list(&cannot)
        ));
    }
    let budget = spec.duration() as f64 * blueprint::ANSWER_SHARE;
    let empty = plan.counts.values().all(|n| *n == 0);
    if !empty && plan.minutes < budget * 0.7 {
        notes.push(format!(
            "题库里的题不够 {} 分钟：这张卷子大约 {} 分钟能做完",
            spec.duration(),
            plan.minutes.ceil() as i64
        ));
    }
    Preview {
        lectures: material
            .lectures
            .iter()
            .map(|l| PreviewLecture {
                video_id: l.video_id.clone(),
                title: l.title.clone(),
                index: l.index,
                questions: capacity_of(&l.bank).values().sum(),
                weakness: l.weakness,
                in_mistake_book: l
                    .bank
                    .iter()
                    .filter(|q| material.mistakes.contains(&q.card_id))
                    .count(),
                topup: topup.contains(&l.video_id),
            })
            .collect(),
        plan,
        synthesis: synthesis_ok,
        empty,
        notes,
    }
}

/// 综合题至少要两讲有内容可看（有题或有文稿）。
fn synthesis_possible(material: &Material, topup: &HashSet<String>) -> bool {
    material
        .lectures
        .iter()
        .filter(|l| l.has_transcript || !l.bank.is_empty() || topup.contains(&l.video_id))
        .count()
        >= 2
}

// ---------------------------------------------------------------- 综合题

/// 一讲的提要：有摘要用摘要，没有就从文稿里均匀抽几行，都带 [mm:ss]。
async fn lecture_digest(db: &Db, video_id: &str, budget: usize) -> AppResult<Option<String>> {
    let summary: Option<String> =
        sqlx::query_scalar("SELECT content_md FROM summaries WHERE video_id=?")
            .bind(video_id)
            .fetch_optional(&db.pool)
            .await?
            .flatten();
    if let Some(summary) = summary.filter(|s| !s.trim().is_empty()) {
        return Ok(Some(clip_lines(
            summary.lines().map(str::to_string).collect(),
            budget,
        )));
    }
    let lines: Vec<(i64, String)> =
        sqlx::query_as("SELECT start_ms, text FROM transcripts WHERE video_id=? ORDER BY start_ms")
            .bind(video_id)
            .fetch_all(&db.pool)
            .await?;
    if lines.is_empty() {
        return Ok(None);
    }
    let lines: Vec<String> = lines
        .into_iter()
        .map(|(ms, text)| format!("[{}] {}", crate::pipeline::rag::mmss(ms), text.trim()))
        .collect();
    Ok(Some(sample_lines(lines, budget)))
}

/// 按行截到 `budget` 个字以内。
fn clip_lines(lines: Vec<String>, budget: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    for line in lines.into_iter().filter(|l| !l.trim().is_empty()) {
        let n = line.chars().count() + 1;
        if used + n > budget {
            break;
        }
        used += n;
        out.push_str(&line);
        out.push('\n');
    }
    out
}

/// 均匀抽行，抽到 `budget` 个字以内（文稿太长时每隔几行取一行，覆盖整讲）。
pub fn sample_lines(lines: Vec<String>, budget: usize) -> String {
    let total: usize = lines.iter().map(|l| l.chars().count() + 1).sum();
    if total <= budget {
        return clip_lines(lines, budget);
    }
    let step = total.div_ceil(budget.max(1)).max(1);
    clip_lines(lines.into_iter().step_by(step).collect(), budget)
}

#[derive(Debug, Deserialize)]
struct RawSynthesis {
    #[serde(default)]
    stem: String,
    #[serde(default)]
    answer: String,
    #[serde(default)]
    key_points: Vec<String>,
    #[serde(default)]
    explanation: Option<String>,
    #[serde(default)]
    refs: Vec<RawRef>,
}

#[derive(Debug, Deserialize)]
struct RawRef {
    #[serde(default)]
    lecture: Value,
    #[serde(default)]
    at: Option<String>,
}

/// 「3」「第3讲」都认。
fn lecture_number(value: &Value) -> Option<usize> {
    match value {
        Value::Number(n) => n.as_u64().map(|n| n as usize),
        Value::String(s) => {
            let digits: String = s.chars().filter(char::is_ascii_digit).collect();
            digits.parse().ok()
        }
        _ => None,
    }
}

/// 校验 AI 出的综合题：题干、参考答案、2～4 条要点都要有；出处的讲号必须是给它看过的，
/// 时间超出那一讲就不要时间；去重后至少两讲。一道都不合格就算失败（会带着原因重问一次）。
pub fn parse_synthesis(
    content: &str,
    shown: &[&LectureMaterial],
) -> AppResult<Vec<SynthesisDraft>> {
    let raw: Vec<RawSynthesis> = crate::pipeline::ai::parse_lenient_json(content)?;
    let mut out = Vec::new();
    for item in raw {
        let stem = item.stem.trim();
        let answer = item.answer.trim();
        let key_points: Vec<String> = item
            .key_points
            .iter()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .take(4)
            .collect();
        if stem.is_empty() || answer.is_empty() || key_points.len() < 2 {
            continue;
        }
        let mut refs: Vec<ItemRef> = Vec::new();
        for r in &item.refs {
            let Some(lecture) =
                lecture_number(&r.lecture).and_then(|n| shown.iter().find(|l| l.index == n))
            else {
                continue;
            };
            if refs.iter().any(|x| x.video_id == lecture.video_id) {
                continue;
            }
            let ms =
                r.at.as_deref()
                    .and_then(crate::pipeline::concepts::parse_mmss)
                    .filter(|ms| lecture.duration_ms.is_none_or(|d| d <= 0 || *ms <= d));
            refs.push(ItemRef {
                video_id: lecture.video_id.clone(),
                ms,
            });
        }
        if refs.len() < 2 {
            continue;
        }
        let mut question = json!({
            "type": "synthesis",
            "stem": stem,
            "answer": answer,
            "key_points": key_points,
        });
        if let Some(explanation) = item
            .explanation
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            question["explanation"] = json!(explanation);
        }
        if let Some(ms) = refs[0].ms {
            question["ref_ms"] = json!(ms);
        }
        out.push(SynthesisDraft { question, refs });
    }
    if out.is_empty() {
        return Err(AppError::Other(
            "综合题都不合格：每道要有题干、参考答案、2～4 条要点，出处至少两讲（讲号用提要里给的）"
                .into(),
        ));
    }
    Ok(out)
}

async fn generate_synthesis(
    db: &Db,
    provider: &Provider,
    model: &str,
    material: &Material,
    spec: &ExamSpec,
    count: usize,
) -> AppResult<Vec<SynthesisDraft>> {
    let focus = spec.focus_weak || spec.followup_of.is_some();
    let weights = weights_of(material, focus);
    let mut ranked: Vec<(f64, &LectureMaterial)> = material
        .lectures
        .iter()
        .zip(&weights)
        .map(|(l, w)| (w.weight, l))
        .collect();
    ranked.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    let mut chosen: Vec<&LectureMaterial> = ranked
        .into_iter()
        .take(SYNTHESIS_LECTURES)
        .map(|(_, l)| l)
        .collect();
    chosen.sort_by_key(|l| l.index);
    let budget = (SYNTHESIS_BUDGET / chosen.len().max(1)).clamp(400, 2500);
    let mut parts = Vec::new();
    let mut shown = Vec::new();
    for lecture in chosen {
        if let Some(digest) = lecture_digest(db, &lecture.video_id, budget).await? {
            parts.push(format!(
                "## 第 {} 讲 {}\n{}",
                lecture.index,
                lecture.title,
                digest.trim_end()
            ));
            shown.push(lecture);
        }
    }
    if shown.len() < 2 {
        return Err(AppError::Other(
            "范围里有提要或文稿的讲不到两讲，出不了综合题".into(),
        ));
    }
    let extra = crate::pipeline::quiz::load_prefs(db, &shown[0].video_id, None)
        .await
        .map(|p| p.extra)
        .unwrap_or_default();
    let req =
        crate::llm::prompts::exam_synthesis_request(model, &parts.join("\n\n"), count, &extra);
    crate::pipeline::ai::complete_parsed(provider, &req, |content| parse_synthesis(content, &shown))
        .await
}

// ---------------------------------------------------------------- 出卷

pub type ProgressFn<'a> = &'a (dyn Fn(f64, &str) + Send + Sync);

fn check(cancel: &AtomicBool) -> AppResult<()> {
    if cancel.load(Ordering::Relaxed) {
        Err(AppError::Other("出卷停下了".into()))
    } else {
        Ok(())
    }
}

/// 出一张卷子并存下来。`ai` 为 None 时不补题、不出综合题。
pub async fn assemble(
    db: &Db,
    ai: Option<(&Provider, &str)>,
    course_id: &str,
    spec: ExamSpec,
    cancel: &AtomicBool,
    progress: ProgressFn<'_>,
) -> AppResult<ExamRecord> {
    use futures_util::stream::{self, StreamExt};

    let now = chrono::Utc::now().timestamp_millis();
    progress(0.02, "读题库");
    let mut material = load_material(db, course_id, &spec, now).await?;
    if material.lectures.is_empty() {
        return Err(AppError::Other("这个范围里没有视频".into()));
    }
    let mut notes = Vec::new();
    let ai = ai.filter(|_| spec.ai_fill);
    let (targets, cannot) = topup_targets(&material, &spec);
    if !cannot.is_empty() {
        notes.push(format!(
            "{}没有题也没有文稿，这次没出到",
            lecture_list(&cannot)
        ));
    }
    if let Some((provider, model)) = ai {
        if targets.len() > MAX_TOPUP {
            notes.push(format!(
                "还没有题的讲有 {} 讲，这次先补了分量最重的 {MAX_TOPUP} 讲",
                targets.len()
            ));
        }
        let targets: Vec<String> = targets.into_iter().take(MAX_TOPUP).collect();
        let total = targets.len();
        if total > 0 {
            progress(0.05, &format!("给 {total} 讲补题"));
        }
        let done = std::sync::atomic::AtomicUsize::new(0);
        let results: Vec<(String, AppResult<()>)> = stream::iter(targets.iter().cloned())
            .map(|video_id| {
                let done = &done;
                async move {
                    if cancel.load(Ordering::Relaxed) {
                        return (video_id, Err(AppError::Other("出卷停下了".into())));
                    }
                    let result = crate::pipeline::ai::generate_quiz_with(
                        db, provider, model, &video_id, None, true, None,
                    )
                    .await;
                    let n = done.fetch_add(1, Ordering::Relaxed) + 1;
                    progress(
                        0.05 + 0.5 * n as f64 / total as f64,
                        &format!("补题 {n}/{total}"),
                    );
                    (video_id, result)
                }
            })
            .buffer_unordered(2)
            .collect()
            .await;
        check(cancel)?;
        let mut failed = Vec::new();
        let mut reason = None;
        for (video_id, result) in &results {
            if let Err(error) = result {
                if let Some(l) = material.lecture(video_id) {
                    failed.push(l.index);
                }
                reason.get_or_insert_with(|| error.to_string());
            }
        }
        if !failed.is_empty() {
            failed.sort_unstable();
            notes.push(format!(
                "{}补题没成功（{}），这次没出到",
                lecture_list(&failed),
                reason.unwrap_or_default()
            ));
        }
        // 补好的讲重新读一遍题库，题标成「AI 刚补的」。
        if results.iter().any(|(_, r)| r.is_ok()) {
            let occ = crate::commands::srs::course_occurrences_by_video(db, course_id).await?;
            for (video_id, result) in &results {
                if result.is_err() {
                    continue;
                }
                let raw: Option<String> =
                    sqlx::query_scalar("SELECT questions_json FROM quizzes WHERE video_id=?")
                        .bind(video_id)
                        .fetch_optional(&db.pool)
                        .await?;
                if let (Some(raw), Some(lecture)) = (
                    raw,
                    material
                        .lectures
                        .iter_mut()
                        .find(|l| &l.video_id == video_id),
                ) {
                    lecture.bank = parse_bank(
                        video_id,
                        &raw,
                        crate::commands::srs::occ_for(&occ, Some(video_id)),
                    );
                    for q in &mut lecture.bank {
                        q.fresh = true;
                    }
                }
            }
        }
    } else if spec.ai_fill && !targets.is_empty() {
        notes.push("没配大模型，没法给还没有题的讲补题".into());
    }
    check(cancel)?;

    let empty = HashMap::new();
    let possible = ai.is_some() && synthesis_possible(&material, &HashSet::new());
    let mut plan_now = plan(
        &material,
        &spec,
        &empty,
        if possible {
            blueprint::MAX_SYNTHESIS
        } else {
            0
        },
    );
    let wanted = plan_now
        .counts
        .get(&ItemKind::Synthesis)
        .copied()
        .unwrap_or(0);
    let mut synthesis = Vec::new();
    if let (Some((provider, model)), true) = (ai, wanted > 0) {
        progress(0.6, "出综合题");
        // 多要一道：有一道不合格也够用。
        match generate_synthesis(db, provider, model, &material, &spec, (wanted + 1).min(3)).await {
            Ok(drafts) => synthesis = drafts,
            Err(error) => notes.push(format!("综合题没出成（{error}），时间让给了别的题")),
        }
        check(cancel)?;
        if synthesis.len() < wanted {
            // 出得比要的少：按实际能出的重定细目表，空出来的时间给别的题型。
            plan_now = plan(&material, &spec, &empty, synthesis.len());
        }
    }
    progress(0.92, "组卷");
    let seed = spec
        .seed
        .unwrap_or_else(|| uuid::Uuid::new_v4().as_u64_pair().0);
    let mut rng = Rng::new(seed);
    let sections = select(&material, &plan_now, &spec, &synthesis, &mut rng);
    if sections.is_empty() {
        return Err(AppError::Other(if ai.is_some() || !spec.ai_fill {
            "这个范围里还没有练习题：先在视频的「练习」里出一套，或者打开「AI 补题」".into()
        } else {
            "这个范围里还没有练习题，也没配大模型补题：先在视频的「练习」里出一套".into()
        }));
    }
    let paper = ExamPaper {
        lectures: paper_lectures(&material, &sections),
        sections,
        notes,
    };
    let minutes: f64 = paper.items().map(|i| i.kind.minutes()).sum();
    let budget = spec.duration() as f64 * blueprint::ANSWER_SHARE;
    let mut paper = paper;
    if minutes < budget * 0.7 {
        paper.notes.push(format!(
            "题库里的题不够 {} 分钟：这张卷子大约 {} 分钟能做完",
            spec.duration(),
            minutes.ceil() as i64
        ));
    }
    let title = Some(spec.title.trim())
        .filter(|t| !t.is_empty())
        .map(|t| t.chars().take(60).collect())
        .unwrap_or_else(|| default_title(&material));
    let now = chrono::Utc::now().timestamp_millis();
    let exam = ExamRecord {
        id: uuid::Uuid::new_v4().to_string(),
        course_id: course_id.to_string(),
        title,
        duration_min: spec.duration(),
        total_points: paper.total_points(),
        spec: ExamSpec {
            seed: Some(seed),
            duration_min: spec.duration(),
            ..spec
        },
        paper,
        created_at: now,
        updated_at: now,
    };
    store::insert_exam(db, &exam).await?;
    progress(1.0, "出好了");
    Ok(exam)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline::mock_exam::ExamMix;

    fn q(video: &str, kind: ItemKind, stem: &str, ms: i64) -> BankQuestion {
        let mut question = json!({"type": kind.id(), "stem": stem, "answer": "A", "ref_ms": ms});
        if matches!(kind, ItemKind::Single | ItemKind::Multi) {
            question["options"] = json!(["A", "B", "C", "D"]);
        }
        BankQuestion {
            kind,
            stem_key: blueprint::stem_key(stem),
            card_id: crate::commands::srs::quiz_card_id(video, stem),
            question,
            ref_ms: Some(ms),
            concept_id: None,
            fresh: false,
        }
    }

    fn lecture(id: &str, index: usize, minutes: i64, per_kind: usize) -> LectureMaterial {
        let mut bank = Vec::new();
        for kind in [
            ItemKind::Single,
            ItemKind::Multi,
            ItemKind::Judge,
            ItemKind::Fill,
            ItemKind::Correct,
            ItemKind::Short,
        ] {
            for n in 0..per_kind {
                bank.push(q(
                    id,
                    kind,
                    &format!("{id} {} 第{n}题", kind.id()),
                    n as i64 * 60_000,
                ));
            }
        }
        LectureMaterial {
            video_id: id.into(),
            title: format!("第{index}讲"),
            index,
            duration_ms: Some(minutes * 60_000),
            bank,
            has_transcript: true,
            weakness: 0.0,
        }
    }

    fn spec(duration_min: i64, mix: ExamMix) -> ExamSpec {
        ExamSpec {
            title: String::new(),
            video_ids: vec![],
            duration_min,
            mix,
            focus_weak: false,
            ai_fill: false,
            exam_plan_id: None,
            followup_of: None,
            seed: Some(7),
        }
    }

    fn material(lectures: Vec<LectureMaterial>) -> Material {
        Material {
            course_id: "c".into(),
            course_name: "线性代数".into(),
            lectures,
            ..Default::default()
        }
    }

    #[test]
    fn bank_questions_need_a_known_type_a_stem_and_options() {
        let raw = json!([
            {"type": "single", "stem": "1+1=?", "options": ["1", "2"], "answer": "2", "ref_ms": 3000, "set_id": "s"},
            {"type": "single", "stem": "没选项", "answer": "2"},
            {"type": "essay", "stem": "不认识的题型", "answer": "x"},
            {"type": "judge", "stem": "  ", "answer": true},
            {"type": "judge", "stem": "地球是圆的", "answer": true}
        ])
        .to_string();
        let occ = vec![("k1".to_string(), 1000)];
        let bank = parse_bank("v", &raw, &occ);
        assert_eq!(bank.len(), 2);
        assert_eq!(
            bank[0].concept_id.as_deref(),
            Some("k1"),
            "出处 3 秒归到 1 秒处的知识点"
        );
        assert!(
            bank[0].question.get("set_id").is_none(),
            "快照只留题目本身的字段"
        );
        assert_eq!(
            bank[0].card_id,
            crate::commands::srs::quiz_card_id("v", "1+1=?")
        );
    }

    #[test]
    fn a_standard_paper_follows_course_order_and_totals_100() {
        let m = material(vec![
            lecture("a", 1, 40, 4),
            lecture("b", 2, 90, 4),
            lecture("c", 3, 20, 4),
        ]);
        let s = spec(60, ExamMix::Standard);
        let p = plan(&m, &s, &HashMap::new(), 0);
        let mut rng = Rng::new(1);
        let sections = select(&m, &p, &s, &[], &mut rng);
        let kinds: Vec<ItemKind> = sections.iter().map(|s| s.kind).collect();
        let mut sorted = kinds.clone();
        sorted.sort();
        assert_eq!(kinds, sorted, "大题按选择、判断、填空、改错、简答排");
        let total: f64 = sections
            .iter()
            .flat_map(|s| &s.items)
            .map(|i| i.points)
            .sum();
        assert!((total - 100.0).abs() < 1e-9, "满分 {total}");
        let keys: Vec<String> = sections
            .iter()
            .flat_map(|s| &s.items)
            .map(|i| i.key.clone())
            .collect();
        assert_eq!(keys[0], "i1");
        assert_eq!(
            keys.last().unwrap(),
            &format!("i{}", keys.len()),
            "跨大题连续编号"
        );
        for section in &sections {
            let order: Vec<usize> = section
                .items
                .iter()
                .map(|i| m.lecture(i.video_id().unwrap()).unwrap().index)
                .collect();
            let mut sorted = order.clone();
            sorted.sort();
            assert_eq!(order, sorted, "同一大题里按课程顺序");
        }
        // 长的讲多出题。
        let count = |id: &str| {
            sections
                .iter()
                .flat_map(|s| &s.items)
                .filter(|i| i.video_id() == Some(id))
                .count()
        };
        assert!(count("b") > count("c"));
    }

    #[test]
    fn the_same_seed_picks_the_same_paper() {
        let m = material(vec![lecture("a", 1, 40, 6), lecture("b", 2, 40, 6)]);
        let s = spec(45, ExamMix::Objective);
        let p = plan(&m, &s, &HashMap::new(), 0);
        let stems = |seed| {
            select(&m, &p, &s, &[], &mut Rng::new(seed))
                .iter()
                .flat_map(|s| s.items.iter().map(|i| i.stem().to_string()))
                .collect::<Vec<_>>()
        };
        assert_eq!(stems(3), stems(3));
        assert_ne!(stems(3), stems(4), "换个种子换一批题");
        assert!(
            select(&m, &p, &s, &[], &mut Rng::new(3))
                .iter()
                .all(|s| !s.kind.subjective()),
            "只出客观题"
        );
    }

    #[test]
    fn mistakes_and_unused_questions_come_first_when_focusing_on_weak_spots() {
        let mut m = material(vec![lecture("a", 1, 40, 8)]);
        let wrong = m.lectures[0]
            .bank
            .iter()
            .find(|q| q.kind == ItemKind::Single)
            .unwrap()
            .card_id
            .clone();
        m.mistakes.insert(wrong.clone());
        let used: Vec<String> = m.lectures[0]
            .bank
            .iter()
            .filter(|q| q.kind == ItemKind::Single)
            .skip(1)
            .take(4)
            .map(|q| q.card_id.clone())
            .collect();
        for id in &used {
            m.history.used.insert(id.clone(), 2);
        }
        let mut s = spec(20, ExamMix::Objective);
        s.focus_weak = true;
        let p = plan(&m, &s, &HashMap::new(), 0);
        for seed in 0..20 {
            let sections = select(&m, &p, &s, &[], &mut Rng::new(seed));
            let singles: Vec<&ExamItem> = sections
                .iter()
                .filter(|s| s.kind == ItemKind::Single)
                .flat_map(|s| &s.items)
                .collect();
            assert!(
                singles.iter().any(|i| i.card_id.as_ref() == Some(&wrong)),
                "错题本里的题一定挑上"
            );
            let fresh = singles
                .iter()
                .filter(|i| !used.contains(i.card_id.as_ref().unwrap()))
                .count();
            assert!(fresh >= singles.len().min(4), "没考过的优先：种子 {seed}");
        }
    }

    #[test]
    fn duplicate_stems_across_lectures_appear_once() {
        let mut a = lecture("a", 1, 30, 0);
        let mut b = lecture("b", 2, 30, 0);
        for n in 0..6 {
            a.bank
                .push(q("a", ItemKind::Judge, &format!("重复的判断题 {n}"), 0));
            b.bank
                .push(q("b", ItemKind::Judge, &format!("重复的判断题{n}。"), 0));
        }
        let m = material(vec![a, b]);
        let s = spec(10, ExamMix::Objective);
        let p = plan(&m, &s, &HashMap::new(), 0);
        let sections = select(&m, &p, &s, &[], &mut Rng::new(9));
        let keys: Vec<String> = sections
            .iter()
            .flat_map(|s| &s.items)
            .map(|i| blueprint::stem_key(i.stem()))
            .collect();
        let unique: HashSet<&String> = keys.iter().collect();
        assert_eq!(unique.len(), keys.len());
    }

    #[test]
    fn synthesis_needs_two_lectures_it_was_shown() {
        let a = lecture("a", 3, 30, 1);
        let b = lecture("b", 5, 10, 1);
        let shown = vec![&a, &b];
        let content = json!([
            {"stem": "比较两种方法", "answer": "……", "key_points": ["条件", "代价"], "refs": [{"lecture": 3, "at": "01:00"}, {"lecture": "第5讲", "at": "59:00"}]},
            {"stem": "只考一讲", "answer": "……", "key_points": ["a", "b"], "refs": [{"lecture": 3, "at": "02:00"}, {"lecture": 3, "at": "03:00"}]},
            {"stem": "编了一讲", "answer": "……", "key_points": ["a", "b"], "refs": [{"lecture": 3}, {"lecture": 9}]},
            {"stem": "要点太少", "answer": "……", "key_points": ["a"], "refs": [{"lecture": 3}, {"lecture": 5}]}
        ])
        .to_string();
        let drafts = parse_synthesis(&content, &shown).unwrap();
        assert_eq!(drafts.len(), 1);
        assert_eq!(
            drafts[0].refs[0],
            ItemRef {
                video_id: "a".into(),
                ms: Some(60_000)
            }
        );
        assert_eq!(drafts[0].refs[1].ms, None, "超出那一讲长度的时间不要");
        assert_eq!(drafts[0].question["type"], "synthesis");
        assert!(parse_synthesis("[]", &shown).is_err());
    }

    #[test]
    fn synthesis_sits_last_with_the_largest_share() {
        let m = material(vec![lecture("a", 1, 40, 4), lecture("b", 2, 40, 4)]);
        let s = spec(90, ExamMix::Standard);
        let p = plan(&m, &s, &HashMap::new(), 2);
        let n = p.counts.get(&ItemKind::Synthesis).copied().unwrap_or(0);
        assert!(n >= 1);
        let drafts: Vec<SynthesisDraft> = (0..n)
            .map(|i| SynthesisDraft {
                question: json!({"type": "synthesis", "stem": format!("综合{i}"), "answer": "x", "key_points": ["a", "b"]}),
                refs: vec![
                    ItemRef { video_id: "a".into(), ms: None },
                    ItemRef { video_id: "b".into(), ms: None },
                ],
            })
            .collect();
        let sections = select(&m, &p, &s, &drafts, &mut Rng::new(2));
        let last = sections.last().unwrap();
        assert_eq!(last.kind, ItemKind::Synthesis);
        let max_other = sections
            .iter()
            .filter(|s| s.kind != ItemKind::Synthesis)
            .flat_map(|s| &s.items)
            .map(|i| i.points)
            .fold(0.0, f64::max);
        assert!(last.items[0].points >= max_other);
        let total: f64 = sections
            .iter()
            .flat_map(|s| &s.items)
            .map(|i| i.points)
            .sum();
        assert!((total - 100.0).abs() < 1e-9);
    }

    #[test]
    fn preview_counts_on_topping_up_empty_lectures() {
        let mut empty = lecture("b", 2, 40, 0);
        empty.bank.clear();
        let mut silent = lecture("c", 3, 40, 0);
        silent.bank.clear();
        silent.has_transcript = false;
        let m = material(vec![lecture("a", 1, 40, 2), empty, silent]);
        let mut s = spec(60, ExamMix::Standard);
        let without = preview_of(&m, &s, true);
        assert!(!without.lectures[1].topup);
        assert!(without
            .notes
            .iter()
            .any(|n| n.contains("第 2 讲") && n.contains("AI 补题")));
        assert!(without
            .notes
            .iter()
            .any(|n| n.contains("第 3 讲") && n.contains("没有文稿")));
        s.ai_fill = true;
        let with = preview_of(&m, &s, true);
        assert!(with.lectures[1].topup);
        assert!(with.synthesis);
        assert!(
            with.plan.cells.iter().any(|c| c.video_id == "b"),
            "补题的讲也分到题"
        );
        assert!(!with.plan.cells.iter().any(|c| c.video_id == "c"));
        let no_model = preview_of(&m, &s, false);
        assert!(!no_model.synthesis && !no_model.lectures[1].topup);
    }

    #[test]
    fn titles_count_in_chinese() {
        assert_eq!(chinese_number(1), "一");
        assert_eq!(chinese_number(10), "十");
        assert_eq!(chinese_number(12), "十二");
        assert_eq!(chinese_number(40), "四十");
        assert_eq!(chinese_number(57), "五十七");
        let mut m = material(vec![]);
        m.exam_count = 2;
        assert_eq!(default_title(&m), "线性代数模拟卷（三）");
        m.followup_title = Some("期末模拟卷".into());
        assert_eq!(default_title(&m), "期末模拟卷 · 查漏补缺");
        assert_eq!(lecture_list(&[3, 5]), "第 3、5 讲");
    }

    #[test]
    fn long_transcripts_are_sampled_across_the_whole_lecture() {
        let lines: Vec<String> = (0..1000).map(|i| format!("[{i:04}] 第{i}句")).collect();
        let out = sample_lines(lines, 2000);
        assert!(out.chars().count() <= 2000);
        assert!(out.contains("[0000]"));
        assert!(out.lines().last().unwrap() > "[0900]", "抽到了后面");
    }
}
