//! 模拟考试：按双向细目表从整门课的题库里组一张限时的卷子，交卷后批改、出试卷分析，
//! 答错的题收进错题本，再按丢分的地方出下一张。
//!
//! - [`blueprint`]：纯函数。按时长和题型结构定各题型几道，按讲的长短和薄弱程度把题分到各讲，
//!   再定分值（满分凑成 100）。
//! - [`assemble`]：读库。收集范围内各讲的题库和薄弱信号；没有题的讲先让 AI 出一套
//!   （和「再出一套」同一条路，题也留在那一讲的练习里）；再让 AI 出跨讲的综合题；最后挑题组卷。
//! - [`grading`]：客观题当场判（填空的写法归一和前端逐字一致），主观题交给 AI 按要点给分，
//!   没配模型就自己对着要点评；判完的题按对错记进复习卡（错的进错题本）。
//! - [`report`]：纯函数。总分、各大题、各讲、各知识点的得分率和失分处。
//!
//! 卷面是出卷那一刻的快照（题目原文、答案、分值、出处），之后题库怎么变都不影响这张卷子。

pub mod assemble;
pub mod blueprint;
#[cfg(test)]
mod flow_tests;
pub mod grading;
pub mod report;
pub mod store;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

/// 卷子上的题型，也是大题的顺序：选择 → 判断 → 填空 → 改错 → 简答 → 综合。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ItemKind {
    Single,
    Multi,
    Judge,
    Fill,
    Correct,
    Short,
    /// 跨讲综合题：AI 看整门课出的简答，要把两讲以上的内容串起来答。
    Synthesis,
}

impl ItemKind {
    pub const ALL: [ItemKind; 7] = [
        ItemKind::Single,
        ItemKind::Multi,
        ItemKind::Judge,
        ItemKind::Fill,
        ItemKind::Correct,
        ItemKind::Short,
        ItemKind::Synthesis,
    ];

    /// 题库里的 `type` → 卷面题型。综合题不在题库里。
    pub fn from_question_type(raw: &str) -> Option<Self> {
        match raw {
            "single" => Some(Self::Single),
            "multi" => Some(Self::Multi),
            "judge" => Some(Self::Judge),
            "fill" => Some(Self::Fill),
            "correct" => Some(Self::Correct),
            "short" => Some(Self::Short),
            _ => None,
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Single => "single",
            Self::Multi => "multi",
            Self::Judge => "judge",
            Self::Fill => "fill",
            Self::Correct => "correct",
            Self::Short => "short",
            Self::Synthesis => "synthesis",
        }
    }

    /// 做一道大约要几分钟。定题量（按时长装题）和定分值（分值跟花的工夫走）都用它。
    pub fn minutes(self) -> f64 {
        match self {
            Self::Single => 1.5,
            Self::Multi => 2.0,
            Self::Judge => 0.75,
            Self::Fill => 1.5,
            Self::Correct => 4.0,
            Self::Short => 7.0,
            Self::Synthesis => 12.0,
        }
    }

    /// 要写字、要判分的题（改错、简答、综合）。
    pub fn subjective(self) -> bool {
        matches!(self, Self::Correct | Self::Short | Self::Synthesis)
    }
}

/// 题型结构。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExamMix {
    /// 常规卷：客观题打底，后面有改错、简答和一道综合题。
    #[default]
    Standard,
    /// 只出客观题：当场出分，不用模型批改。
    Objective,
    /// 大题为主：改错、简答、综合占大头。
    Written,
}

impl ExamMix {
    /// 各题型占答题时间的比例（和为 1）。
    pub fn time_shares(self) -> &'static [(ItemKind, f64)] {
        match self {
            Self::Standard => &[
                (ItemKind::Single, 0.22),
                (ItemKind::Multi, 0.10),
                (ItemKind::Judge, 0.08),
                (ItemKind::Fill, 0.15),
                (ItemKind::Correct, 0.10),
                (ItemKind::Short, 0.25),
                (ItemKind::Synthesis, 0.10),
            ],
            Self::Objective => &[
                (ItemKind::Single, 0.40),
                (ItemKind::Multi, 0.18),
                (ItemKind::Judge, 0.17),
                (ItemKind::Fill, 0.25),
            ],
            Self::Written => &[
                (ItemKind::Single, 0.10),
                (ItemKind::Judge, 0.05),
                (ItemKind::Fill, 0.10),
                (ItemKind::Correct, 0.20),
                (ItemKind::Short, 0.40),
                (ItemKind::Synthesis, 0.15),
            ],
        }
    }
}

/// 组卷参数。前端的出卷对话框填这个；「针对丢分再出一张」也是填好一份交回来。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ExamSpec {
    /// 卷名，如「期末模拟卷」。空的话按课程名起。
    #[serde(default)]
    pub title: String,
    /// 出题范围：这些讲。空 = 整门课。
    #[serde(default)]
    pub video_ids: Vec<String>,
    /// 考试时长（分钟）。
    pub duration_min: i64,
    #[serde(default)]
    pub mix: ExamMix,
    /// 侧重薄弱处：错题多、记得差、上次模拟丢分的讲多出题。
    #[serde(default)]
    pub focus_weak: bool,
    /// 让 AI 给还没有题的讲补题，并出跨讲综合题。
    #[serde(default)]
    pub ai_fill: bool,
    /// 为考试倒数里的哪一场考试出的。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exam_plan_id: Option<String>,
    /// 针对哪一次作答的丢分出的。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub followup_of: Option<String>,
    /// 挑题用的随机种子。空的话出卷时随机取一个并记下（同一份参数加同一个种子出同一张卷子）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<u64>,
}

pub const MIN_DURATION_MIN: i64 = 10;
pub const MAX_DURATION_MIN: i64 = 180;

impl ExamSpec {
    pub fn duration(&self) -> i64 {
        self.duration_min.clamp(MIN_DURATION_MIN, MAX_DURATION_MIN)
    }
}

/// 卷子上出现的一讲（试卷分析按讲统计，报告里要写讲名、跳回视频）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PaperLecture {
    pub video_id: String,
    pub title: String,
    /// 在课程里排第几（从 1 起）。
    pub index: usize,
    #[serde(default)]
    pub duration_ms: Option<i64>,
}

/// 一道题的出处：哪一讲、第几秒。综合题有好几处。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ItemRef {
    pub video_id: String,
    #[serde(default)]
    pub ms: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ItemOrigin {
    /// 题库里本来就有的。
    Bank,
    /// 出卷时让 AI 给这一讲补的（也留在那一讲的练习里）。
    Topup,
    /// AI 出的跨讲综合题（只在这张卷子上）。
    Synthesis,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ExamItem {
    /// 卷内唯一：`i1`、`i2`……按卷面顺序编。作答和批改都按它对。
    pub key: String,
    pub kind: ItemKind,
    /// 题目快照：type、stem、options、answer、explanation、option_notes、key_points、ref_ms。
    pub question: Value,
    pub points: f64,
    /// 第一个是主出处。
    #[serde(default)]
    pub refs: Vec<ItemRef>,
    /// 对应的复习卡（题库里的题按题干算 id，见 `srs::quiz_card_id`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub concept_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub concept: Option<String>,
    pub origin: ItemOrigin,
}

impl ExamItem {
    pub fn video_id(&self) -> Option<&str> {
        self.refs.first().map(|r| r.video_id.as_str())
    }

    pub fn stem(&self) -> &str {
        self.question
            .get("stem")
            .and_then(Value::as_str)
            .unwrap_or("")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ExamSection {
    pub kind: ItemKind,
    pub items: Vec<ExamItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct ExamPaper {
    pub sections: Vec<ExamSection>,
    pub lectures: Vec<PaperLecture>,
    /// 出卷时要告诉用户的事：哪几讲没题也补不了、补题失败……
    #[serde(default)]
    pub notes: Vec<String>,
}

impl ExamPaper {
    pub fn items(&self) -> impl Iterator<Item = &ExamItem> {
        self.sections
            .iter()
            .flat_map(|section| section.items.iter())
    }

    pub fn item(&self, key: &str) -> Option<&ExamItem> {
        self.items().find(|item| item.key == key)
    }

    pub fn total_points(&self) -> f64 {
        self.items().map(|item| item.points).sum()
    }

    /// 卷面上的题号（从 1 起，跨大题连续编）。
    pub fn number_of(&self, key: &str) -> Option<usize> {
        self.items().position(|item| item.key == key).map(|i| i + 1)
    }

    pub fn lecture(&self, video_id: &str) -> Option<&PaperLecture> {
        self.lectures.iter().find(|l| l.video_id == video_id)
    }
}

/// 一道题的作答。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct ItemAnswer {
    /// 选择题选了哪几项（选项下标）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choice: Option<Vec<usize>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub judged: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blanks: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// 标了「待检查」。
    #[serde(default)]
    pub flagged: bool,
    /// 在这道题上停了多久（毫秒）。
    #[serde(default)]
    pub ms: i64,
}

impl ItemAnswer {
    /// 有没有作答（只标记、只看过不算）。
    pub fn is_blank(&self) -> bool {
        self.choice.as_ref().is_none_or(|c| c.is_empty())
            && self.judged.is_none()
            && self
                .blanks
                .as_ref()
                .is_none_or(|b| b.iter().all(|s| s.trim().is_empty()))
            && self.text.as_ref().is_none_or(|t| t.trim().is_empty())
    }
}

pub type Answers = BTreeMap<String, ItemAnswer>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GradeStatus {
    Correct,
    Partial,
    Wrong,
    /// 没作答。
    Blank,
    /// 等 AI 批改。
    Pending,
    /// 没配模型或 AI 批改失败：等用户自己对着要点评。
    NeedsSelf,
}

impl GradeStatus {
    pub fn is_final(self) -> bool {
        !matches!(self, Self::Pending | Self::NeedsSelf)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GradedBy {
    Auto,
    Ai,
    #[serde(rename = "self")]
    SelfGrade,
}

/// 这道题的结果记进了复习卡的哪一种。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CardEffect {
    /// 答错：记一次「重来」，收进错题本。
    Lapse,
    /// 错题本里的题这次答对了：记一次「良好」，离赢回来近一步。
    Won,
    /// 没动复习卡。
    None,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ItemGrade {
    pub score: f64,
    pub max: f64,
    pub status: GradeStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<GradedBy>,
    /// 批语：对在哪、错在哪（主观题）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feedback: Option<String>,
    /// 没答到或答错的要点。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missed: Vec<String>,
    /// 判分要点逐条答到没有（和题目的 key_points 一一对应）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hits: Option<Vec<bool>>,
    /// 填空逐空对错。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blanks: Option<Vec<bool>>,
    /// AI 批改失败的原因（转成自评时告诉用户为什么）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<CardEffect>,
}

pub type Grading = BTreeMap<String, ItemGrade>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttemptStatus {
    InProgress,
    /// 交了卷，主观题还在等 AI 批。
    Grading,
    /// 有题等自己评。
    NeedsSelf,
    Graded,
}

pub fn attempt_status(submitted: bool, grading: Option<&Grading>) -> AttemptStatus {
    if !submitted {
        return AttemptStatus::InProgress;
    }
    let Some(grading) = grading else {
        return AttemptStatus::Grading;
    };
    if grading.values().any(|g| g.status == GradeStatus::Pending) {
        AttemptStatus::Grading
    } else if grading.values().any(|g| g.status == GradeStatus::NeedsSelf) {
        AttemptStatus::NeedsSelf
    } else {
        AttemptStatus::Graded
    }
}

/// 分数统一到 0.5 分一档（卷面上不出现 3.33 分）。
pub fn round_half(score: f64) -> f64 {
    (score * 2.0).round() / 2.0
}

/// 向下取到 0.5 分一档（部分给分时不往上凑）。
pub fn floor_half(score: f64) -> f64 {
    (score * 2.0 + 1e-9).floor() / 2.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_mix_spends_the_whole_time() {
        for mix in [ExamMix::Standard, ExamMix::Objective, ExamMix::Written] {
            let total: f64 = mix.time_shares().iter().map(|(_, s)| s).sum();
            assert!((total - 1.0).abs() < 1e-9, "{mix:?} 的比例和是 {total}");
        }
    }

    #[test]
    fn a_blank_answer_is_one_with_nothing_written() {
        assert!(ItemAnswer::default().is_blank());
        assert!(ItemAnswer {
            flagged: true,
            ms: 5000,
            blanks: Some(vec![" ".into()]),
            ..Default::default()
        }
        .is_blank());
        assert!(!ItemAnswer {
            judged: Some(false),
            ..Default::default()
        }
        .is_blank());
        assert!(!ItemAnswer {
            choice: Some(vec![0]),
            ..Default::default()
        }
        .is_blank());
    }

    #[test]
    fn status_waits_for_ai_then_for_the_student() {
        let grade = |status| ItemGrade {
            score: 0.0,
            max: 2.0,
            status,
            by: None,
            feedback: None,
            missed: vec![],
            hits: None,
            blanks: None,
            error: None,
            card: None,
        };
        assert_eq!(attempt_status(false, None), AttemptStatus::InProgress);
        let mut grading = Grading::new();
        grading.insert("i1".into(), grade(GradeStatus::Correct));
        grading.insert("i2".into(), grade(GradeStatus::Pending));
        grading.insert("i3".into(), grade(GradeStatus::NeedsSelf));
        assert_eq!(attempt_status(true, Some(&grading)), AttemptStatus::Grading);
        grading.insert("i2".into(), grade(GradeStatus::Wrong));
        assert_eq!(
            attempt_status(true, Some(&grading)),
            AttemptStatus::NeedsSelf
        );
        grading.insert("i3".into(), grade(GradeStatus::Partial));
        assert_eq!(attempt_status(true, Some(&grading)), AttemptStatus::Graded);
    }

    #[test]
    fn scores_snap_to_half_points() {
        assert_eq!(round_half(3.33), 3.5);
        assert_eq!(round_half(3.2), 3.0);
        assert_eq!(floor_half(1.99), 1.5);
        assert_eq!(floor_half(2.0), 2.0);
    }

    #[test]
    fn item_kinds_round_trip_through_json() {
        for kind in ItemKind::ALL {
            let json = serde_json::to_string(&kind).unwrap();
            assert_eq!(json, format!("\"{}\"", kind.id()));
            assert_eq!(serde_json::from_str::<ItemKind>(&json).unwrap(), kind);
        }
        assert_eq!(
            serde_json::to_string(&GradedBy::SelfGrade).unwrap(),
            "\"self\""
        );
    }
}
