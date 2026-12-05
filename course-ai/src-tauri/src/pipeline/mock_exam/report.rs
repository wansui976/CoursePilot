//! 试卷分析：纯函数，从卷面、批改和作答算出来。
//!
//! 按大题、按讲、按知识点算得分率；每讲列出失分的题（题号、丢了几分、出处时间）；
//! 用时最长的几道；标了「待检查」的题对了几道；这次收进错题本几道、赢回来几道。
//! 综合题跨好几讲：分数平摊到它出处的各讲上。

use super::store::{AttemptRecord, ExamRecord, HistoryPoint};
use super::{CardEffect, ExamSpec, GradeStatus, ItemKind, MIN_DURATION_MIN};
use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SectionScore {
    pub kind: ItemKind,
    pub count: usize,
    pub correct: usize,
    pub score: f64,
    pub max: f64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct LostItem {
    pub key: String,
    pub number: usize,
    pub kind: ItemKind,
    pub lost: f64,
    pub status: GradeStatus,
    /// 出处在这一讲的第几毫秒（点了跳回去看）。
    pub ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct LectureScore {
    pub video_id: String,
    pub title: String,
    pub index: usize,
    pub score: f64,
    pub max: f64,
    pub lost: Vec<LostItem>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ConceptScore {
    pub concept_id: String,
    pub name: String,
    pub score: f64,
    pub max: f64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SlowItem {
    pub key: String,
    pub number: usize,
    pub kind: ItemKind,
    pub ms: i64,
    pub status: GradeStatus,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ExamReport {
    pub score: f64,
    pub max: f64,
    /// 还没批完（等 AI 或等自己评）的题数。
    pub unsettled: usize,
    pub answered: usize,
    pub total_items: usize,
    pub elapsed_ms: i64,
    pub sections: Vec<SectionScore>,
    /// 按讲在课程里的顺序。
    pub lectures: Vec<LectureScore>,
    /// 得分率从低到高。
    pub concepts: Vec<ConceptScore>,
    pub slowest: Vec<SlowItem>,
    pub flagged: usize,
    pub flagged_right: usize,
    /// 这次收进错题本几道。
    pub lapses: usize,
    /// 错题本里的题这次答对了几道。
    pub won: usize,
    /// 这门课历次成绩（含这一次），按交卷先后。
    pub history: Vec<HistoryPoint>,
}

pub fn build(exam: &ExamRecord, attempt: &AttemptRecord, history: Vec<HistoryPoint>) -> ExamReport {
    let empty = BTreeMap::new();
    let grading = attempt.grading.as_ref().unwrap_or(&empty);
    let mut sections = Vec::new();
    let mut lectures: BTreeMap<String, LectureScore> = BTreeMap::new();
    let mut concepts: BTreeMap<String, ConceptScore> = BTreeMap::new();
    let mut slow = Vec::new();
    let (mut flagged, mut flagged_right, mut lapses, mut won, mut unsettled, mut answered) =
        (0, 0, 0, 0, 0, 0);
    let mut number = 0;
    for section in &exam.paper.sections {
        let mut s = SectionScore {
            kind: section.kind,
            count: section.items.len(),
            correct: 0,
            score: 0.0,
            max: 0.0,
        };
        for item in &section.items {
            number += 1;
            let g = grading.get(&item.key);
            let score = g.map_or(0.0, |g| g.score);
            let status = g.map_or(GradeStatus::Blank, |g| g.status);
            s.max += item.points;
            s.score += score;
            if status == GradeStatus::Correct {
                s.correct += 1;
            }
            if !status.is_final() {
                unsettled += 1;
            }
            match g.and_then(|g| g.card) {
                Some(CardEffect::Lapse) => lapses += 1,
                Some(CardEffect::Won) => won += 1,
                _ => {}
            }
            let answer = attempt.answers.get(&item.key);
            if answer.is_some_and(|a| !a.is_blank()) {
                answered += 1;
            }
            if answer.is_some_and(|a| a.flagged) {
                flagged += 1;
                if status == GradeStatus::Correct {
                    flagged_right += 1;
                }
            }
            if let Some(ms) = answer.map(|a| a.ms).filter(|ms| *ms > 0) {
                slow.push(SlowItem {
                    key: item.key.clone(),
                    number,
                    kind: item.kind,
                    ms,
                    status,
                });
            }
            // 平摊到出处的各讲（同一讲出现两次只算一次）。
            let mut refs: Vec<(&str, Option<i64>)> = Vec::new();
            for r in &item.refs {
                if !refs.iter().any(|(v, _)| *v == r.video_id) {
                    refs.push((r.video_id.as_str(), r.ms));
                }
            }
            let share = refs.len().max(1) as f64;
            for (video_id, ms) in refs {
                let Some(lecture) = exam.paper.lecture(video_id) else {
                    continue;
                };
                let entry = lectures
                    .entry(video_id.to_string())
                    .or_insert_with(|| LectureScore {
                        video_id: video_id.to_string(),
                        title: lecture.title.clone(),
                        index: lecture.index,
                        score: 0.0,
                        max: 0.0,
                        lost: Vec::new(),
                    });
                entry.max += item.points / share;
                entry.score += score / share;
                if score < item.points - 1e-9 && status.is_final() {
                    entry.lost.push(LostItem {
                        key: item.key.clone(),
                        number,
                        kind: item.kind,
                        lost: (item.points - score) / share,
                        status,
                        ms,
                    });
                }
            }
            if let (Some(id), Some(name)) = (&item.concept_id, &item.concept) {
                let entry = concepts.entry(id.clone()).or_insert_with(|| ConceptScore {
                    concept_id: id.clone(),
                    name: name.clone(),
                    score: 0.0,
                    max: 0.0,
                });
                entry.max += item.points;
                entry.score += score;
            }
        }
        sections.push(s);
    }
    let mut lectures: Vec<LectureScore> = lectures.into_values().collect();
    lectures.sort_by_key(|l| l.index);
    for lecture in &mut lectures {
        lecture.lost.sort_by(|a, b| {
            b.lost
                .partial_cmp(&a.lost)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
    }
    let mut concepts: Vec<ConceptScore> = concepts.into_values().collect();
    let rate = |c: &ConceptScore| if c.max > 0.0 { c.score / c.max } else { 1.0 };
    concepts.sort_by(|a, b| {
        rate(a)
            .partial_cmp(&rate(b))
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(
                b.max
                    .partial_cmp(&a.max)
                    .unwrap_or(std::cmp::Ordering::Equal),
            )
    });
    slow.sort_by(|a, b| b.ms.cmp(&a.ms));
    slow.truncate(3);
    ExamReport {
        score: grading.values().map(|g| g.score).sum(),
        max: exam.paper.total_points(),
        unsettled,
        answered,
        total_items: number,
        elapsed_ms: attempt.elapsed_ms,
        sections,
        lectures,
        concepts,
        slowest: slow,
        flagged,
        flagged_right,
        lapses,
        won,
        history,
    }
}

/// 「针对丢分再出一张」的参数：范围收到丢了分的那几讲，时长按丢分的题量估（做那些题的 1.5 倍，
/// 5 分钟一档，不超过原卷），侧重薄弱处。一分没丢就照原卷的范围再来一张。
pub fn followup_spec(exam: &ExamRecord, attempt_id: &str, report: &ExamReport) -> ExamSpec {
    let lost: Vec<&LectureScore> = report
        .lectures
        .iter()
        .filter(|l| !l.lost.is_empty())
        .collect();
    let video_ids = if lost.is_empty() {
        exam.spec.video_ids.clone()
    } else {
        lost.iter().map(|l| l.video_id.clone()).collect()
    };
    let mut keys = std::collections::HashSet::new();
    let minutes: f64 = lost
        .iter()
        .flat_map(|l| l.lost.iter())
        .filter(|item| keys.insert(item.key.clone()))
        .map(|item| item.kind.minutes())
        .sum::<f64>()
        * 1.5;
    let duration = ((minutes / 5.0).ceil() as i64 * 5)
        .clamp(MIN_DURATION_MIN.max(15), exam.duration_min.max(15));
    ExamSpec {
        title: String::new(),
        video_ids,
        duration_min: if lost.is_empty() {
            exam.duration_min
        } else {
            duration
        },
        mix: exam.spec.mix,
        focus_weak: true,
        ai_fill: exam.spec.ai_fill,
        exam_plan_id: exam.spec.exam_plan_id.clone(),
        followup_of: Some(attempt_id.to_string()),
        seed: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline::mock_exam::{
        AttemptStatus, ExamItem, ExamPaper, ExamSection, ExamSpec, GradedBy, ItemAnswer, ItemGrade,
        ItemOrigin, ItemRef, PaperLecture,
    };
    use serde_json::json;

    fn item(
        key: &str,
        kind: ItemKind,
        points: f64,
        refs: &[(&str, i64)],
        concept: Option<&str>,
    ) -> ExamItem {
        ExamItem {
            key: key.into(),
            kind,
            question: json!({"stem": key}),
            points,
            refs: refs
                .iter()
                .map(|(v, ms)| ItemRef {
                    video_id: v.to_string(),
                    ms: Some(*ms),
                })
                .collect(),
            card_id: None,
            concept_id: concept.map(str::to_string),
            concept: concept.map(|c| format!("知识点{c}")),
            origin: ItemOrigin::Bank,
        }
    }

    fn g(score: f64, max: f64, status: GradeStatus, card: Option<CardEffect>) -> ItemGrade {
        ItemGrade {
            score,
            max,
            status,
            by: Some(GradedBy::Auto),
            feedback: None,
            missed: vec![],
            hits: None,
            blanks: None,
            error: None,
            card,
        }
    }

    #[test]
    fn scores_roll_up_by_section_lecture_and_concept() {
        let exam = ExamRecord {
            id: "e".into(),
            course_id: "c".into(),
            title: "t".into(),
            spec: ExamSpec {
                title: String::new(),
                video_ids: vec![],
                duration_min: 30,
                mix: Default::default(),
                focus_weak: false,
                ai_fill: false,
                exam_plan_id: None,
                followup_of: None,
                seed: None,
            },
            paper: ExamPaper {
                sections: vec![
                    ExamSection {
                        kind: ItemKind::Single,
                        items: vec![
                            item("i1", ItemKind::Single, 2.0, &[("a", 1000)], Some("k1")),
                            item("i2", ItemKind::Single, 2.0, &[("b", 2000)], Some("k1")),
                        ],
                    },
                    ExamSection {
                        kind: ItemKind::Synthesis,
                        items: vec![item(
                            "i3",
                            ItemKind::Synthesis,
                            10.0,
                            &[("a", 5000), ("b", 6000)],
                            None,
                        )],
                    },
                ],
                lectures: vec![
                    PaperLecture {
                        video_id: "b".into(),
                        title: "第二讲".into(),
                        index: 2,
                        duration_ms: None,
                    },
                    PaperLecture {
                        video_id: "a".into(),
                        title: "第一讲".into(),
                        index: 1,
                        duration_ms: None,
                    },
                ],
                notes: vec![],
            },
            duration_min: 30,
            total_points: 14.0,
            created_at: 0,
            updated_at: 0,
        };
        let mut grading = BTreeMap::new();
        grading.insert(
            "i1".into(),
            g(2.0, 2.0, GradeStatus::Correct, Some(CardEffect::Won)),
        );
        grading.insert(
            "i2".into(),
            g(0.0, 2.0, GradeStatus::Wrong, Some(CardEffect::Lapse)),
        );
        grading.insert(
            "i3".into(),
            g(4.0, 10.0, GradeStatus::Partial, Some(CardEffect::Lapse)),
        );
        let mut answers = BTreeMap::new();
        answers.insert(
            "i1".into(),
            ItemAnswer {
                choice: Some(vec![0]),
                flagged: true,
                ms: 30_000,
                ..Default::default()
            },
        );
        answers.insert(
            "i2".into(),
            ItemAnswer {
                choice: Some(vec![1]),
                flagged: true,
                ms: 90_000,
                ..Default::default()
            },
        );
        let attempt = AttemptRecord {
            id: "x".into(),
            exam_id: "e".into(),
            started_at: 0,
            elapsed_ms: 600_000,
            answers,
            submitted_at: Some(1),
            grading: Some(grading),
            score: Some(6.0),
            status: AttemptStatus::Graded,
            updated_at: 1,
        };
        let report = build(&exam, &attempt, vec![]);
        assert_eq!((report.score, report.max), (6.0, 14.0));
        assert_eq!(report.sections[0].correct, 1);
        assert_eq!(report.sections[1].score, 4.0);
        assert_eq!(
            report.lectures.iter().map(|l| l.index).collect::<Vec<_>>(),
            vec![1, 2],
            "按课程顺序"
        );
        let a = &report.lectures[0];
        assert_eq!(
            (a.score, a.max),
            (4.0, 7.0),
            "综合题平摊：一讲 5 分里得 2 分"
        );
        let b = &report.lectures[1];
        assert_eq!((b.score, b.max), (2.0, 7.0));
        assert_eq!(b.lost[0].key, "i3", "丢得多的排前面");
        assert_eq!(b.lost[0].ms, Some(6000), "跳回这一讲里的出处");
        assert_eq!(report.concepts[0].score, 2.0);
        assert_eq!((report.flagged, report.flagged_right), (2, 1));
        assert_eq!((report.lapses, report.won), (2, 1));
        assert_eq!(report.slowest[0].number, 2);
        assert_eq!(report.answered, 2);
    }

    #[test]
    fn a_followup_narrows_to_the_lectures_that_lost_points() {
        let exam = ExamRecord {
            id: "e".into(),
            course_id: "c".into(),
            title: "t".into(),
            spec: ExamSpec {
                title: "期末".into(),
                video_ids: vec![],
                duration_min: 90,
                mix: crate::pipeline::mock_exam::ExamMix::Written,
                focus_weak: false,
                ai_fill: true,
                exam_plan_id: Some("p".into()),
                followup_of: None,
                seed: Some(1),
            },
            paper: Default::default(),
            duration_min: 90,
            total_points: 100.0,
            created_at: 0,
            updated_at: 0,
        };
        let lost = |key: &str, kind| LostItem {
            key: key.into(),
            number: 1,
            kind,
            lost: 2.0,
            status: GradeStatus::Wrong,
            ms: None,
        };
        let lecture = |id: &str, index, lost| LectureScore {
            video_id: id.into(),
            title: String::new(),
            index,
            score: 0.0,
            max: 10.0,
            lost,
        };
        let report = ExamReport {
            score: 60.0,
            max: 100.0,
            unsettled: 0,
            answered: 10,
            total_items: 10,
            elapsed_ms: 0,
            sections: vec![],
            lectures: vec![
                lecture(
                    "a",
                    1,
                    vec![
                        lost("i1", ItemKind::Single),
                        lost("i9", ItemKind::Synthesis),
                    ],
                ),
                lecture("b", 2, vec![]),
                lecture(
                    "c",
                    3,
                    vec![lost("i9", ItemKind::Synthesis), lost("i5", ItemKind::Short)],
                ),
            ],
            concepts: vec![],
            slowest: vec![],
            flagged: 0,
            flagged_right: 0,
            lapses: 0,
            won: 0,
            history: vec![],
        };
        let spec = followup_spec(&exam, "x", &report);
        assert_eq!(spec.video_ids, vec!["a".to_string(), "c".to_string()]);
        // 单选 1.5 + 综合 12（跨讲只算一次）+ 简答 7 = 20.5 分钟 × 1.5 → 35 分钟。
        assert_eq!(spec.duration_min, 35);
        assert!(spec.focus_weak && spec.ai_fill);
        assert_eq!(spec.followup_of.as_deref(), Some("x"));
        assert_eq!(spec.seed, None);
        assert_eq!(spec.title, "");
    }
}
