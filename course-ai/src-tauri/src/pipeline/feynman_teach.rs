//! 讲给同学听：费曼复述的另一种讲法（教育研究里叫可教代理，teachable agent）。AI 扮一个上课
//! 走神的同学，只知道用户教过它什么：它追问、想错一处、最后把听到的复述一遍，漏洞就是没讲清的
//! 地方。讲完照旧交给 [`crate::pipeline::feynman::evaluate`] 对照课程判。
//!
//! 课程原文只在开场（列要点）和判分时给模型：中间几句只带要点清单和对话，同学复述时连要点也不
//! 带。它没看过原文，就没法替用户把漏掉的说出来，一场下来也省得每句都重发一万多字。
//! 对话由前端拿着，这里不写库；点了「讲完了」才跟着复述记录存下来。

use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::{ChatMessage, ChatRequest, Provider};
use crate::pipeline::ai::{complete_parsed, parse_lenient_json};
use crate::pipeline::feynman::{load_grounding, quoted_share, FeynmanTopic};
use crate::pipeline::feynman_exam::ExamAnswer;

const MAX_POINTS: usize = 6;
const MAX_POINT_CHARS: usize = 80;
/// 提示词要 40 字以内；留一倍余量，免得把好好的一句话从中间截断。
const MAX_LINE_CHARS: usize = 80;
const MAX_RESTATE_CHARS: usize = 300;
/// 一次最多录三分钟，说得再快也到不了这么多字。
const MAX_MY_CHARS: usize = 1_500;
/// 一场最多这么多句（两边合计，同学先开口、也由同学收尾，所以是单数）。
pub const MAX_TURNS: usize = 13;
/// 存下来的一场最多这么多句：同学没回上话又接着讲时会比 [`MAX_TURNS`] 多几句，不能把后讲的丢了。
const MAX_SAVED_TURNS: usize = 2 * MAX_TURNS;
/// 同学说过这么多句还没复述过，下一句就复述一遍。
const RESTATE_AFTER: usize = 5;
/// 用户讲过这么多段以后，同学才能想错；再晚一段还没想错过就该抛出来了。
const MISCONCEPTION_FROM: usize = 2;
/// 想错的那句和备好的想错处至少这么像，才算说的是同一处。
const MISCONCEPTION_SHARE: f64 = 0.3;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum TeachWho {
    /// AI 扮的同学。
    Student,
    /// 用户。
    Me,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum TeachKind {
    /// 开场：说自己卡在哪。
    Open,
    /// 追问一个点。
    Ask,
    /// 故意想错，等用户纠正。整场最多一次。
    Misconception,
    /// 跟上了，用自己的话接一句。
    Ack,
    /// 把听到的复述一遍。
    Restate,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TeachTurn {
    pub who: TeachWho,
    pub text: String,
    /// 同学这一句是在做什么；用户说的没有。
    #[cfg_attr(test, ts(optional = nullable))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<TeachKind>,
}

/// 开场时列好的底稿：同学靠它知道往哪里问。前端每次原样带回来，不给用户看。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TeachPlan {
    pub points: Vec<String>,
    /// 一个常见的想错处，写成同学会说的话；没有就是空的。
    pub misconception: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TeachReply {
    pub turn: TeachTurn,
    pub plan: TeachPlan,
    /// 这一场到此为止，只剩「讲完了」。
    pub closed: bool,
}

/// 跟着复述记录存下来的一场对话。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TeachRecord {
    pub turns: Vec<TeachTurn>,
    /// 同学故意想错的那处有没有被纠正；没想错过、或判不出来时为 None。
    pub corrected: Option<bool>,
    /// 讲完让同学去做的几道题；没考过就没有。
    #[cfg_attr(test, ts(optional = nullable))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exam: Option<Vec<ExamAnswer>>,
}

impl TeachRecord {
    pub fn new(turns: Vec<TeachTurn>) -> Self {
        let turns = turns
            .into_iter()
            .take(MAX_SAVED_TURNS)
            .map(|turn| TeachTurn {
                text: clip(turn.text.trim(), MAX_MY_CHARS),
                kind: turn.kind.filter(|_| turn.who == TeachWho::Student),
                who: turn.who,
            })
            .filter(|turn| !turn.text.is_empty())
            .collect();
        Self {
            turns,
            corrected: None,
            exam: None,
        }
    }

    /// 用户讲的那些话，按先后接成一份讲解：判分只看这些。
    pub fn explanation(&self) -> String {
        self.turns
            .iter()
            .filter(|turn| turn.who == TeachWho::Me)
            .map(|turn| turn.text.as_str())
            .collect::<Vec<_>>()
            .join("\n")
    }

    pub fn misconception(&self) -> Option<&str> {
        self.turns
            .iter()
            .find(|turn| turn.kind == Some(TeachKind::Misconception))
            .map(|turn| turn.text.as_str())
    }

    /// 想错的那处纠正了没有：没想错过就不算；想错之后用户一句没回，不管模型怎么说都是没纠正。
    pub fn settle_correction(&self, judged: Option<bool>) -> Option<bool> {
        let at = self
            .turns
            .iter()
            .position(|turn| turn.kind == Some(TeachKind::Misconception))?;
        if self.turns[at..].iter().any(|turn| turn.who == TeachWho::Me) {
            judged
        } else {
            Some(false)
        }
    }

    /// 同学追问了几次。
    pub fn asked(&self) -> usize {
        self.turns
            .iter()
            .filter(|turn| turn.kind == Some(TeachKind::Ask))
            .count()
    }
}

/// 同学下一句该做什么。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Move {
    /// 接着听：可以追问、跟上；`misconception` 说这一句能不能想错。
    Talk(Misconception),
    /// 复述一遍。
    Restate,
    /// 这一场的最后一句：只接话，不再问。
    Last,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Misconception {
    No,
    Allowed,
    /// 讲了好几段还没想错过：这一句就抛出来。
    Due,
}

fn next_move(turns: &[TeachTurn], plan: &TeachPlan, restate: bool) -> AppResult<Move> {
    let mine = turns.iter().filter(|t| t.who == TeachWho::Me).count();
    if mine == 0 {
        return Err(AppError::Other("先给同学讲几句吧".into()));
    }
    if turns.len() >= MAX_TURNS {
        return Err(AppError::Other(
            "这一场讲得够久了，点「讲完了」对照课程看看".into(),
        ));
    }
    let said = turns.len() - mine;
    let has = |kind| turns.iter().any(|turn| turn.kind == Some(kind));
    let restated = has(TeachKind::Restate);
    if restate || (!restated && said >= RESTATE_AFTER) {
        return Ok(Move::Restate);
    }
    if turns.len() + 1 >= MAX_TURNS {
        return Ok(Move::Last);
    }
    // 复述过以后它想错的都在复述里了，不再另外抛一个。
    let misconception = if plan.misconception.is_empty()
        || has(TeachKind::Misconception)
        || restated
        || mine < MISCONCEPTION_FROM
    {
        Misconception::No
    } else if mine == MISCONCEPTION_FROM {
        Misconception::Allowed
    } else {
        Misconception::Due
    };
    Ok(Move::Talk(misconception))
}

fn clip(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

/// 模型写的一句话：压成一行，超长就在最后一个句末标点处收住，没有句末标点才硬截。
pub(crate) fn tidy(text: &str, max: usize) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= max {
        return line;
    }
    let cut = clip(&line, max);
    match cut.rfind(['。', '？', '！', '?', '!']) {
        Some(at) => cut
            .char_indices()
            .take_while(|(i, _)| *i <= at)
            .map(|(_, c)| c)
            .collect(),
        None => format!("{cut}…"),
    }
}

fn open_request(model: &str, title: &str, reference: Option<&str>, material: &str) -> ChatRequest {
    let reference = reference
        .filter(|text| !text.trim().is_empty())
        .map(|text| format!("\n课程对这个知识点的解释：\n{text}\n"))
        .unwrap_or_default();
    let user = format!(
        "知识点：{title}\n{reference}\n课程原文（每行 [视频编号 mm:ss] 文本）：\n{material}\n\
         学生要把这个知识点讲给一个上课走神的同学听，你替这个同学备好底稿。输出 JSON：\
         {{\"points\":[\"要点\"],\"truth\":\"正确的说法\",\"misconception\":\"想错的一句话\",\"opening\":\"开场白\"}}。要求：\
         1. points：讲清这个知识点必须讲到的 3–6 个要点，只从课程原文里提炼，一条一句，不超过 40 个字。\
         原文短、讲的少就少列几个，不凑数。\
         2. truth 和 misconception 是一对：truth 是要点里最容易想反、想混的那一处，写正确的说法；\
         misconception 是在这一处想错了的同学会说的一句话，不超过 40 个字，和 truth 矛盾，\
         也要像真会有人这么想。misconception 里只写想错的，不要接着说对的是什么。\
         想不出来就两个都留空字符串。\
         3. opening：同学开口说的第一句话，不超过 40 个字。说清楚自己卡在哪个具体的地方，\
         不要只说「给我讲讲」；不要透露要点里的答案。对方也是同学，不要叫「老师」。\
         4. misconception 和 opening 都是口语，公式念成话，不写公式符号。\
         5. 用课程原文的语言写。"
    );
    ChatRequest {
        model: model.to_string(),
        system: Some(
            "你在为一场「讲给同学听」的练习备底稿。只依据给出的课程原文，原文没讲的不写。\
             只输出 JSON，不要代码围栏。"
                .to_string(),
        ),
        cacheable_context: None,
        messages: vec![ChatMessage::user(user)],
        temperature: 0.4,
        tools: Vec::new(),
        label: "feynman_teach",
    }
}

/// 同学听课时的规矩：追问、想错、跟上。
fn listener_system(title: &str, plan: &TeachPlan) -> String {
    let points = plan
        .points
        .iter()
        .enumerate()
        .map(|(i, point)| format!("{}. {point}", i + 1))
        .collect::<Vec<_>>()
        .join("\n");
    let misconception = if plan.misconception.is_empty() {
        "（没有）"
    } else {
        &plan.misconception
    };
    format!(
        "你在扮演一个上课走神的同学，正在听我讲「{title}」。你对它一无所知，只知道我在对话里讲过的话。\n\
         1. 每次只回一句话，不超过 40 个字，像同学之间说话；公式念成话，不写公式符号。我是你同学，不叫我老师。\n\
         2. 不讲课，不给答案，不纠正我，也不说我漏了什么、讲错了什么。我反问你时就说不知道，让我接着讲。\n\
         3. 一次只问一个问题，不要重复问过的。不夸我，不说「讲得真好」。\n\
         4. 我用什么语言讲，你就用什么语言回。\n\
         只输出 JSON，不要代码围栏：{{\"kind\":\"ask 或 misconception 或 ack\",\"text\":\"你说的话\"}}\n\
         - ask：我用了你听不懂的词，或者下面的要点里还有我没碰到的，就挑一个问。\
         要问得自然，不要把要点的内容说出来。\n\
         - misconception：把下面那个想错处当成你自己的理解说出来，等我纠正。不要提示这是错的。\n\
         - ack：我把你问的讲清楚了，用你自己的话接一句。\n\n\
         要点（只用来决定问什么，不要说出来）：\n{points}\n\
         想错处：{misconception}"
    )
}

/// 同学复述时的规矩。要点清单不给它：它只能说出用户教过的。
fn restate_system(title: &str) -> String {
    format!(
        "你在扮演一个上课走神的同学，刚听我讲完「{title}」。你对它一无所知，只知道我在对话里讲过的话。\n\
         现在把你听懂的用自己的话复述一遍，像讲给第三个人听：\n\
         1. 只能用我在对话里讲过的内容。我没讲到的不要补，也不要指出来；我讲得含糊的，就照你听懂的那样说；\
         我讲错的，也照着说。\n\
         2. 你自己想错过的地方：我纠正过，就按我纠正的说；我没纠正，就还按你原来想的说。\n\
         3. 一段话，不超过 150 个字，口语；公式念成话，不写公式符号。不要评价我讲得怎么样。\n\
         4. 我用什么语言讲，你就用什么语言说。\n\
         只输出 JSON，不要代码围栏：{{\"text\":\"你的复述\"}}"
    )
}

/// 对话换成消息：同学是 assistant（照它该输出的 JSON 写回去，格式不会越聊越走样），用户是 user。
/// 相邻两条同一个人说的并成一条，`note` 接在最后一条用户消息后面。
fn dialogue_messages(title: &str, turns: &[TeachTurn], note: &str) -> Vec<ChatMessage> {
    let mut messages = vec![ChatMessage::user(format!(
        "我来给你讲「{title}」。你先说说哪里没听懂。"
    ))];
    let mut push = |role: &str, content: String| match messages.last_mut() {
        Some(last) if last.role == role => {
            last.content.push_str("\n\n");
            last.content.push_str(&content);
        }
        _ => messages.push(ChatMessage::text(role, content)),
    };
    for turn in turns {
        match turn.who {
            TeachWho::Me => push("user", clip(turn.text.trim(), MAX_MY_CHARS)),
            TeachWho::Student => {
                let kind = match turn.kind {
                    Some(TeachKind::Misconception) => "misconception",
                    Some(TeachKind::Ack | TeachKind::Restate) => "ack",
                    _ => "ask",
                };
                push(
                    "assistant",
                    serde_json::json!({ "kind": kind, "text": turn.text }).to_string(),
                );
            }
        }
    }
    push("user", note.to_string());
    messages
}

fn turn_request(
    model: &str,
    title: &str,
    plan: &TeachPlan,
    turns: &[TeachTurn],
    next: Move,
) -> ChatRequest {
    let (system, note) = match next {
        Move::Restate => (
            restate_system(title),
            "（好了，你用自己的话复述一遍给我听听。）",
        ),
        Move::Last => (
            listener_system(title, plan),
            "（这是你的最后一句，kind 只能用 ack，接一句话收尾，不要再问。）",
        ),
        Move::Talk(Misconception::Due) => (
            listener_system(title, plan),
            "（轮到你了。这一句用 misconception。）",
        ),
        Move::Talk(Misconception::Allowed) => (
            listener_system(title, plan),
            "（轮到你了。ask、misconception、ack 里挑一种。）",
        ),
        Move::Talk(Misconception::No) => (
            listener_system(title, plan),
            "（轮到你了。这一句只能用 ask 或 ack。）",
        ),
    };
    ChatRequest {
        model: model.to_string(),
        system: Some(system),
        cacheable_context: None,
        messages: dialogue_messages(title, turns, note),
        temperature: 0.5,
        tools: Vec::new(),
        label: "feynman_teach",
    }
}

#[derive(Deserialize)]
struct RawOpen {
    #[serde(default)]
    points: Vec<String>,
    #[serde(default)]
    misconception: String,
    #[serde(default)]
    opening: String,
}

#[derive(Deserialize)]
struct RawReply {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    text: String,
}

fn parse_open(content: &str) -> AppResult<(TeachPlan, TeachTurn)> {
    let raw: RawOpen = parse_lenient_json(content)?;
    let points: Vec<String> = raw
        .points
        .iter()
        .map(|point| tidy(point, MAX_POINT_CHARS))
        .filter(|point| !point.is_empty())
        .take(MAX_POINTS)
        .collect();
    let opening = tidy(&raw.opening, MAX_LINE_CHARS);
    if points.is_empty() || opening.is_empty() {
        return Err(AppError::Other("points 和 opening 都不能为空".into()));
    }
    Ok((
        TeachPlan {
            points,
            misconception: tidy(&raw.misconception, MAX_LINE_CHARS),
        },
        TeachTurn {
            who: TeachWho::Student,
            text: opening,
            kind: Some(TeachKind::Open),
        },
    ))
}

/// 解析同学的一句话。它自己标的 kind 不能越过这一句允许的范围：
/// 不该想错时标了想错就当追问，最后一句和认不出来的都当跟上了。
/// 说是想错、说的却不是备好的那处，就换成备好的那句：判分时要拿它问「纠正了没有」，得真是错的。
fn parse_turn(content: &str, next: Move, plan: &TeachPlan) -> AppResult<TeachTurn> {
    let raw: RawReply = parse_lenient_json(content)?;
    let max = if next == Move::Restate {
        MAX_RESTATE_CHARS
    } else {
        MAX_LINE_CHARS
    };
    let mut text = tidy(&raw.text, max);
    if text.is_empty() {
        return Err(AppError::Other("text 不能为空".into()));
    }
    let kind = match (next, raw.kind.trim()) {
        (Move::Restate, _) => TeachKind::Restate,
        (Move::Last, _) => TeachKind::Ack,
        (Move::Talk(Misconception::No), "misconception") => TeachKind::Ask,
        (Move::Talk(_), "misconception") => TeachKind::Misconception,
        (Move::Talk(_), "ask") => TeachKind::Ask,
        // 嘴上说懂了，后面又问了一句：是追问。
        (Move::Talk(_), _) if text.ends_with(['？', '?']) => TeachKind::Ask,
        (Move::Talk(_), _) => TeachKind::Ack,
    };
    if kind == TeachKind::Misconception
        && quoted_share(&plan.misconception, &text) < MISCONCEPTION_SHARE
    {
        text = plan.misconception.clone();
    }
    Ok(TeachTurn {
        who: TeachWho::Student,
        text,
        kind: Some(kind),
    })
}

/// 同学的下一句。`plan` 为空（还没开场）就请它开口，顺带列好底稿。
pub async fn next_turn(
    db: &Db,
    provider: &Provider,
    model: &str,
    topic: &FeynmanTopic,
    plan: Option<TeachPlan>,
    turns: &[TeachTurn],
    restate: bool,
) -> AppResult<TeachReply> {
    let Some(plan) = plan else {
        let grounding = load_grounding(db, topic).await?;
        let req = open_request(
            model,
            &grounding.title,
            grounding.reference.as_deref(),
            &grounding.text,
        );
        let (plan, turn) = complete_parsed(provider, &req, parse_open).await?;
        return Ok(TeachReply {
            turn,
            plan,
            closed: false,
        });
    };
    let next = next_move(turns, &plan, restate)?;
    let title = crate::pipeline::feynman::topic_title(db, topic).await?;
    let req = turn_request(model, &title, &plan, turns, next);
    // 和前面说过的一字不差：请它换一句。只请一次，还是重复就算了，不为这个让整句失败。
    let may_repeat = AtomicBool::new(false);
    let turn = complete_parsed(provider, &req, |content| {
        let turn = parse_turn(content, next, &plan)?;
        let repeated = turns
            .iter()
            .any(|old| old.who == TeachWho::Student && old.text == turn.text);
        if repeated && !may_repeat.swap(true, Ordering::Relaxed) {
            return Err(AppError::Other(
                "这句话你前面说过一遍了，换一句没说过的".into(),
            ));
        }
        Ok(turn)
    })
    .await?;
    Ok(TeachReply {
        turn,
        plan,
        closed: turns.len() + 1 >= MAX_TURNS,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn student(kind: TeachKind, text: &str) -> TeachTurn {
        TeachTurn {
            who: TeachWho::Student,
            text: text.into(),
            kind: Some(kind),
        }
    }

    fn me(text: &str) -> TeachTurn {
        TeachTurn {
            who: TeachWho::Me,
            text: text.into(),
            kind: None,
        }
    }

    fn plan() -> TeachPlan {
        TeachPlan {
            points: vec!["沿负梯度方向更新".into(), "学习率决定步长".into()],
            misconception: "那学习率越大不就越快到谷底吗".into(),
        }
    }

    /// 同学先开口，然后一人一句，一共 `n` 句。
    fn talk(n: usize) -> Vec<TeachTurn> {
        (0..n)
            .map(|i| match i {
                0 => student(TeachKind::Open, "我走神了"),
                i if i % 2 == 1 => me("沿着负梯度走"),
                _ => student(TeachKind::Ask, "那走多远呢"),
            })
            .collect()
    }

    #[test]
    fn the_misconception_waits_for_some_teaching_and_comes_once() {
        let go = |turns: &[TeachTurn]| next_move(turns, &plan(), false).unwrap();
        // 刚讲一段：先只追问。
        assert_eq!(go(&talk(2)), Move::Talk(Misconception::No));
        assert_eq!(go(&talk(4)), Move::Talk(Misconception::Allowed));
        assert_eq!(go(&talk(6)), Move::Talk(Misconception::Due));
        // 想错过一次就不再想错。
        let mut turns = talk(6);
        turns[2] = student(TeachKind::Misconception, "越大越快吧");
        assert_eq!(go(&turns), Move::Talk(Misconception::No));
        // 底稿里没有想错处：不硬编。
        let none = TeachPlan {
            misconception: String::new(),
            ..plan()
        };
        assert_eq!(
            next_move(&talk(6), &none, false).unwrap(),
            Move::Talk(Misconception::No)
        );
    }

    #[test]
    fn it_restates_when_asked_or_after_enough_turns_then_wraps_up() {
        assert_eq!(next_move(&talk(2), &plan(), true).unwrap(), Move::Restate);
        // 说过五句还没复述：第六句自己复述。
        assert_eq!(next_move(&talk(10), &plan(), false).unwrap(), Move::Restate);
        let mut turns = talk(12);
        turns[10] = student(TeachKind::Restate, "我听懂的是……");
        assert_eq!(next_move(&turns, &plan(), false).unwrap(), Move::Last);
        // 到头了、还没开讲：都不再请求。
        assert!(next_move(&talk(MAX_TURNS), &plan(), false).is_err());
        assert!(next_move(&talk(1), &plan(), true).is_err());
    }

    #[test]
    fn replies_are_kept_inside_what_this_turn_allows() {
        let plan = TeachPlan {
            misconception: "越大越快吧".into(),
            ..plan()
        };
        let parse = |json: &str, next| parse_turn(json, next, &plan).unwrap();
        let wrong = r#"{"kind":"misconception","text":"越大越快吧"}"#;
        assert_eq!(
            parse(wrong, Move::Talk(Misconception::Allowed)).kind,
            Some(TeachKind::Misconception)
        );
        assert_eq!(
            parse(wrong, Move::Talk(Misconception::No)).kind,
            Some(TeachKind::Ask)
        );
        // 认不出来的、最后一句：当跟上了。
        let odd = r#"```json
{"kind":"lecture","text":"哦，  就是往低处走\n对吧"}
```"#;
        let turn = parse(odd, Move::Talk(Misconception::No));
        assert_eq!(turn.kind, Some(TeachKind::Ack));
        assert_eq!(turn.text, "哦， 就是往低处走 对吧");
        let more = r#"{"kind":"ack","text":"懂了，那步子多大呢？"}"#;
        assert_eq!(
            parse(more, Move::Talk(Misconception::No)).kind,
            Some(TeachKind::Ask)
        );
        assert_eq!(
            parse(r#"{"kind":"ask","text":"嗯"}"#, Move::Last).kind,
            Some(TeachKind::Ack)
        );
        assert_eq!(
            parse(r#"{"text":"我听懂的是往低处走"}"#, Move::Restate).kind,
            Some(TeachKind::Restate)
        );
        assert!(parse_turn(r#"{"kind":"ask","text":"  "}"#, Move::Last, &plan).is_err());
        assert!(parse_turn("我不知道", Move::Last, &plan).is_err());
    }

    #[test]
    fn the_slip_is_always_the_prepared_one() {
        let said = |text: &str| {
            let json = serde_json::json!({ "kind": "misconception", "text": text }).to_string();
            parse_turn(&json, Move::Talk(Misconception::Due), &plan())
                .unwrap()
                .text
        };
        // 顺着上文换个说法可以；说到别处去了，就用备好的那句。
        assert_eq!(
            said("哦懂了，那学习率越大就越快到谷底吧"),
            "哦懂了，那学习率越大就越快到谷底吧"
        );
        assert_eq!(said("那梯度是什么呀？"), plan().misconception);
    }

    #[test]
    fn long_lines_stop_at_a_sentence_end() {
        let long = format!("{}。{}", "一".repeat(50), "二".repeat(60));
        assert_eq!(tidy(&long, 80), format!("{}。", "一".repeat(50)));
        assert_eq!(tidy(&"一".repeat(90), 80), format!("{}…", "一".repeat(80)));
        assert_eq!(tidy("短的", 80), "短的");
    }

    #[test]
    fn opening_needs_points_and_a_first_line() {
        let (plan, turn) = parse_open(
            r#"{"points":["沿负梯度更新"," ","学习率是步长"],"misconception":"","opening":"往下走是往哪走？"}"#,
        )
        .unwrap();
        assert_eq!(plan.points, ["沿负梯度更新", "学习率是步长"]);
        assert_eq!(turn.kind, Some(TeachKind::Open));
        assert!(parse_open(r#"{"points":[],"opening":"嗨"}"#).is_err());
        assert!(parse_open(r#"{"points":["a"],"opening":""}"#).is_err());
    }

    #[test]
    fn the_classmate_never_lectures_and_only_knows_what_it_was_told() {
        let turns = talk(4);
        let talk = turn_request(
            "m",
            "梯度下降",
            &plan(),
            &turns,
            Move::Talk(Misconception::No),
        );
        let system = talk.system.unwrap();
        for rule in ["只知道我在对话里讲过的话", "不给答案", "一次只问一个问题"]
        {
            assert!(system.contains(rule), "{rule}");
        }
        assert!(system.contains("学习率决定步长"));

        // 复述时连要点和想错处都不给：说得出来的只能是对话里有的。
        let restate = turn_request("m", "梯度下降", &plan(), &turns, Move::Restate);
        let everything = format!(
            "{}{}",
            restate.system.as_deref().unwrap(),
            restate
                .messages
                .iter()
                .map(|m| m.content.as_str())
                .collect::<String>()
        );
        assert!(everything.contains("我没讲到的不要补"));
        assert!(!everything.contains("学习率决定步长"));
        assert!(!everything.contains("越大不就越快"));
    }

    #[test]
    fn dialogue_alternates_roles_and_starts_with_the_user() {
        // 上一句没等到回音又讲了一段：两段并成一条。
        let turns = vec![
            student(TeachKind::Open, "我走神了"),
            me("第一段"),
            me("第二段"),
        ];
        let messages = dialogue_messages("梯度下降", &turns, "（轮到你了。）");
        let roles: Vec<&str> = messages.iter().map(|m| m.role.as_str()).collect();
        assert_eq!(roles, ["user", "assistant", "user"]);
        assert_eq!(messages[2].content, "第一段\n\n第二段\n\n（轮到你了。）");
        assert_eq!(messages[1].content, r#"{"kind":"ask","text":"我走神了"}"#);
    }

    /// 从开场讲到判分走一遍：假模型依次回开场、追问、复述、判分。
    #[tokio::test]
    async fn a_lesson_runs_from_opening_to_a_saved_judgement() {
        use crate::llm::test_server::{route, serve, temp_db};
        use serde_json::json;

        let (db, dir) = temp_db().await;
        let reply = |content: serde_json::Value| {
            let body = json!({
                "choices": [{"message": {"role": "assistant", "content": content.to_string()}}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 5}
            });
            route(
                "POST",
                "/v1/chat/completions",
                200,
                "application/json",
                body.to_string(),
            )
        };
        let (base, seen, _) = serve(vec![
            reply(json!({
                "points": ["沿负梯度方向更新", "学习率决定步长"],
                "misconception": "步子越大越快吧",
                "opening": "往坡下走是往哪走？"
            })),
            // 先把开场白又说了一遍：请它换一句。
            reply(json!({"kind": "ask", "text": "往坡下走是往哪走？"})),
            reply(json!({"kind": "ask", "text": "那一步走多远？"})),
            reply(json!({"text": "就是一直往坡下走。"})),
            reply(json!({
                "covered": [{"point": "沿负梯度方向更新", "quote": "沿着坡度最陡的反方向走"}],
                "missed": [{"point": "学习率决定步长", "ref": "v1 01:00"}],
                "wrong": [],
                "comment": "方向讲清了，补上步长。"
            })),
        ])
        .await;
        let profiles = json!([{
            "id": "p1", "name": "假模型", "kind": "openai", "base_url": format!("{base}/v1"),
            "model": "fake", "key_required": false
        }]);
        crate::commands::settings::set_setting(&db, "llm_profiles", &profiles.to_string())
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "机器学习".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap()
        .id;
        for sql in [
            "INSERT INTO videos(id,course_id,title,source_type,file_path,data_dir,created_at)
             VALUES ('v',?,'梯度下降','local','/tmp/v.mp4','/tmp/d',0)",
            "INSERT INTO concepts(id,course_id,name,created_at) VALUES ('k',?,'梯度下降',0)",
        ] {
            sqlx::query(sql)
                .bind(&course)
                .execute(&db.pool)
                .await
                .unwrap();
        }
        for sql in [
            "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text)
             VALUES ('v',0,60000,65000,'每次沿负梯度走一小步')",
            "INSERT INTO concept_occurrences(concept_id,video_id,start_ms) VALUES ('k','v',60000)",
        ] {
            sqlx::query(sql).execute(&db.pool).await.unwrap();
        }
        let (provider, model) =
            crate::commands::ai::provider_for_db(&db, crate::llm::profiles::AiTask::Analysis)
                .await
                .unwrap()
                .unwrap();
        let topic = FeynmanTopic::Concept {
            concept_id: "k".into(),
        };
        let go = |plan, turns: Vec<TeachTurn>, restate| {
            let (db, provider, model, topic) = (&db, &provider, &model, &topic);
            async move {
                next_turn(db, provider, model, topic, plan, &turns, restate)
                    .await
                    .unwrap()
            }
        };

        let opening = go(None, Vec::new(), false).await;
        assert_eq!(opening.plan.points.len(), 2);
        let mut turns = vec![opening.turn, me("沿着坡度最陡的反方向走")];
        let asked = go(Some(opening.plan.clone()), turns.clone(), false).await;
        assert_eq!(asked.turn.text, "那一步走多远？");
        turns.push(asked.turn);
        turns.push(me("走一小步"));
        let restated = go(Some(opening.plan), turns.clone(), true).await;
        assert_eq!(restated.turn.kind, Some(TeachKind::Restate));
        assert!(!restated.closed);
        turns.push(restated.turn);

        // 原文只在开场给过；后面两句都没带。
        let bodies: Vec<String> = seen
            .lock()
            .unwrap()
            .iter()
            .map(|s| s.body.clone())
            .collect();
        assert!(bodies[0].contains("每次沿负梯度走一小步"));
        assert!(bodies[1..]
            .iter()
            .all(|b| !b.contains("每次沿负梯度走一小步")));

        let attempt = crate::pipeline::feynman::evaluate(
            &db,
            &provider,
            &model,
            &topic,
            "",
            Some(turns.clone()),
        )
        .await
        .unwrap();
        assert_eq!(attempt.explanation, "沿着坡度最陡的反方向走\n走一小步");
        assert_eq!(attempt.result.missed[0].ref_ms, Some(60_000));
        // 存下来的和当场拿到的是同一场。
        let saved = crate::pipeline::feynman::attempts(&db, "concept:k", 5)
            .await
            .unwrap();
        assert_eq!(saved[0].teach, attempt.teach);
        assert_eq!(saved[0].teach.as_ref().unwrap().turns, turns);
        let latest = crate::pipeline::feynman::latest_for_course(&db, &course)
            .await
            .unwrap();
        assert_eq!((latest.len(), latest[0].asked), (1, 1));
    }

    #[test]
    fn only_my_words_are_judged_and_kept_in_order() {
        let record = TeachRecord::new(vec![
            student(TeachKind::Open, "我走神了"),
            me(" 第一段 "),
            student(TeachKind::Misconception, "越大越快吧"),
            me("  "),
            TeachTurn {
                kind: Some(TeachKind::Restate),
                ..me("第二段")
            },
            student(TeachKind::Ask, "为什么？"),
        ]);
        assert_eq!(record.explanation(), "第一段\n第二段");
        assert_eq!(record.misconception(), Some("越大越快吧"));
        assert_eq!(record.asked(), 1);
        assert_eq!(record.settle_correction(Some(true)), Some(true));
        // 想错之后没人回：不算纠正。没想错过：不写。
        let cut = |n: usize| TeachRecord::new(record.turns[..n].to_vec());
        assert_eq!(cut(3).settle_correction(Some(true)), Some(false));
        assert_eq!(cut(2).settle_correction(Some(true)), None);
        assert_eq!(record.turns.len(), 5);
        assert_eq!(record.turns[3].kind, None);
    }
}
