//! 同学去考试：讲给同学听的那一场讲完，让同学拿这门课题库里的两道题考一考。它只能靠用户教过的
//! 作答——教漏的答不上来，讲错的跟着答错，比「漏了哪几个要点」更看得出没讲清会怎么样。
//!
//! 模型本来就会做这些题，所以不信它自己说的「只用听来的」：每道题要它先照抄对话里推出答案的
//! 那一句，程序去对话里找。找不到就算没听过，不管它答对答错，答案一概不要。正确答案和解析不给
//! 它看，对错由程序判。

use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{AppError, AppResult};
use crate::llm::{ChatMessage, ChatRequest, Provider};
use crate::pipeline::ai::{complete_parsed, parse_lenient_json};
use crate::pipeline::feynman::{quoted_share, SAID_SHARE};
use crate::pipeline::feynman_teach::{tidy, TeachRecord, TeachWho};

/// 一场最多考几道。
pub const EXAM_SIZE: usize = 2;
const MAX_SAY_CHARS: usize = 80;
const MAX_BASIS_CHARS: usize = 120;
/// 依据至少这么多字，再短的多半只是一个词。
const MIN_BASIS_CHARS: usize = 4;

/// 同学答题靠的是哪句话。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ExamSource {
    /// 用户教它的。
    Me,
    /// 它自己想错、用户没纠正的那句。
    Slip,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ExamOutcome {
    Correct,
    Wrong,
    /// 对话里没有能推出答案的话：空着没答。
    Untaught,
}

/// 同学答的一道题，跟着那一场对话存下来。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ExamAnswer {
    pub video_id: String,
    /// 题目原样带上，前端和练习同一套清洗、渲染。
    pub question: Value,
    pub outcome: ExamOutcome,
    /// 选了哪几项（下标）；判断题、没答的是空。
    pub picked: Vec<usize>,
    /// 判断题答的是「对」还是「错」。
    pub judged: Option<bool>,
    /// 照着哪句话答的，和那句是谁说的；没答时都是空。
    pub basis: Option<String>,
    pub source: Option<ExamSource>,
    /// 它怎么想的，一句话；没答的可能是空串。
    pub say: String,
}

/// 考同学的一道题，已经确认过是单选、多选或判断。
#[derive(Debug, Clone)]
pub struct ExamQuestion {
    pub video_id: String,
    pub question: Value,
}

impl ExamQuestion {
    fn kind(&self) -> &str {
        self.question["type"].as_str().unwrap_or("single")
    }

    pub fn stem(&self) -> &str {
        self.question["stem"].as_str().unwrap_or_default()
    }

    pub fn options(&self) -> Vec<&str> {
        self.question["options"]
            .as_array()
            .map(|options| options.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default()
    }

    /// 正确答案是哪几项（下标）。选项里找不到答案的坏题是空的。
    fn right(&self) -> Vec<usize> {
        let answers: Vec<&str> = match &self.question["answer"] {
            Value::String(one) => vec![one.as_str()],
            Value::Array(many) => many.iter().filter_map(Value::as_str).collect(),
            _ => Vec::new(),
        };
        let options = self.options();
        answers
            .iter()
            .filter_map(|answer| options.iter().position(|option| option == answer))
            .collect()
    }

    /// 判得了对错：判断题的答案是布尔值，选择题的答案都在选项里。
    pub fn gradable(&self) -> bool {
        match self.kind() {
            "judge" => self.question["answer"].is_boolean(),
            "single" => self.right().len() == 1 && self.question["answer"].is_string(),
            "multi" => {
                let expected = self.question["answer"].as_array().map_or(1, Vec::len);
                expected > 0 && self.right().len() == expected
            }
            _ => false,
        }
    }

    fn is_right(&self, given: &Given) -> bool {
        match given {
            Given::Judged(value) => self.question["answer"].as_bool() == Some(*value),
            Given::Picked(picked) => {
                let mut right = self.right();
                right.sort_unstable();
                *picked == right
            }
        }
    }

    fn sheet(&self, n: usize) -> String {
        let kind = match self.kind() {
            "judge" => "判断题，answer 写「对」或「错」",
            "multi" => "多选题，answer 写选项字母，如 AC",
            _ => "单选题，answer 写一个选项字母",
        };
        let options: String = self
            .options()
            .iter()
            .enumerate()
            .map(|(i, option)| format!("\n{}. {option}", letter(i)))
            .collect();
        format!("第 {n} 题（{kind}）：{}{options}", self.stem())
    }
}

fn letter(index: usize) -> char {
    char::from(b'A' + u8::try_from(index).unwrap_or(25).min(25))
}

#[derive(Debug, Clone, PartialEq)]
enum Given {
    /// 选中的下标，从小到大、不重复。
    Picked(Vec<usize>),
    Judged(bool),
}

/// 模型写的答案认成选项或对错；空着是 `Ok(None)`，写了却认不出来是 `Err`。
fn read_answer(question: &ExamQuestion, raw: &Value) -> Result<Option<Given>, ()> {
    if let (Value::Bool(value), "judge") = (raw, question.kind()) {
        return Ok(Some(Given::Judged(*value)));
    }
    let text = match raw {
        Value::Null => return Ok(None),
        Value::String(text) => text.trim().to_string(),
        Value::Array(many) => many
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .collect::<Vec<_>>()
            .join("，"),
        _ => return Err(()),
    };
    if text.is_empty() {
        return Ok(None);
    }
    if question.kind() == "judge" {
        return match text.to_lowercase().as_str() {
            "对" | "正确" | "是" | "true" | "t" | "√" => Ok(Some(Given::Judged(true))),
            "错" | "错误" | "不对" | "否" | "false" | "f" | "×" => {
                Ok(Some(Given::Judged(false)))
            }
            _ => Err(()),
        };
    }
    let options = question.options();
    // 先当选项原文认，再当字母认：「A. 步长」这种只看打头的那个字母。
    if let Some(at) = options.iter().position(|option| option.trim() == text) {
        return Ok(Some(Given::Picked(vec![at])));
    }
    let mut picked: Vec<usize> = Vec::new();
    for part in text.split([',', '，', '、', ';', '；']) {
        for at in leading_letters(part) {
            if at >= options.len() {
                return Err(());
            }
            picked.push(at);
        }
        // 单选只看打头那个字母，后面跟的是抄下来的选项。
        if question.kind() != "multi" {
            break;
        }
    }
    picked.sort_unstable();
    picked.dedup();
    if picked.is_empty() || (question.kind() == "single" && picked.len() != 1) {
        return Err(());
    }
    Ok(Some(Given::Picked(picked)))
}

/// 打头的选项字母：「AC」「A C」是两个，「A. 步长」「A）步长」是一个，「步长」「GD 更快」一个都不是。
fn leading_letters(part: &str) -> Vec<usize> {
    let part = part.trim();
    let end = part
        .find(|c: char| !c.is_ascii_alphabetic() && c != ' ')
        .unwrap_or(part.len());
    let (head, rest) = part.split_at(end);
    if !(rest.is_empty() || rest.starts_with(['.', '．', ':', '：', ')', '）'])) {
        return Vec::new();
    }
    head.bytes()
        .filter(|c| *c != b' ')
        .map(|c| usize::from(c.to_ascii_uppercase() - b'A'))
        .collect()
}

/// 这句话对话里有没有：先看用户说过的，再看同学自己想错、没被纠正的那句。
fn find_basis(teach: &TeachRecord, basis: &str) -> Option<ExamSource> {
    let bare = |text: &str| -> String { text.chars().filter(|c| c.is_alphanumeric()).collect() };
    let short = bare(basis);
    // 只抄一个词（「学习率」）什么都推不出来，不算依据；用户那一句本来就这么短的除外。
    if short.chars().count() < MIN_BASIS_CHARS {
        return teach
            .turns
            .iter()
            .any(|turn| turn.who == TeachWho::Me && !short.is_empty() && bare(&turn.text) == short)
            .then_some(ExamSource::Me);
    }
    if quoted_share(basis, &teach.explanation()) >= SAID_SHARE {
        return Some(ExamSource::Me);
    }
    let slip = teach
        .misconception()
        .filter(|_| teach.corrected != Some(true))?;
    (quoted_share(basis, slip) >= SAID_SHARE).then_some(ExamSource::Slip)
}

fn exam_request(
    model: &str,
    title: &str,
    teach: &TeachRecord,
    believed: &[&str],
    questions: &[ExamQuestion],
) -> ChatRequest {
    let system = format!(
        "你在扮演一个上课走神的同学，刚听我讲完「{title}」，现在要拿听来的去做题。\
         你对它一无所知，只知道对话里我讲过的话。\n\
         1. 每道题先在对话里找能推出答案的那句话，照抄进 basis，一字不改。只能抄「我」说的话。\n\
         2. 只靠 basis 那句推得出答案才作答；推不出来就是没听我讲过，answer 和 basis 都留空字符串。\
         你本来知道的一概不算，也不要猜。\n\
         3. 我说的每句话你都信。哪个选项和我说的一个意思，就选哪个，哪怕你觉得它不对：\
         我讲错了你就跟着错，不要替我改过来，也不要说我没讲对。\n\
         4. say 是你做题时对我说的一句话，不超过 40 个字，口语，叫我「你」，不叫老师：\
         作答了就说「你说过……，那就选……」，没作答就说「没听你讲过……」。不评价我讲得怎么样。\n\
         5. 我用什么语言讲，你就用什么语言说。\n\
         只输出 JSON，不要代码围栏：\
         {{\"answers\":[{{\"n\":1,\"basis\":\"照抄我说的那句\",\"answer\":\"A\",\"say\":\"你嘀咕的话\"}}]}}"
    );
    let dialogue: String = teach
        .turns
        .iter()
        .map(|turn| match turn.who {
            TeachWho::Me => format!("我：{}\n", turn.text),
            TeachWho::Student => format!("你：{}\n", turn.text),
        })
        .collect();
    let slip = teach
        .misconception()
        .map(|line| {
            if teach.corrected == Some(true) {
                format!("\n你说的「{line}」是想错了，我已经纠正过，照我纠正的来。\n")
            } else {
                format!(
                    "\n你说的「{line}」我没有纠正，你现在还是这么想的：题目问到就照它答，\
                     这时 basis 抄你自己这一句，不要抄我的话，say 说「我还是觉得……」。\n"
                )
            }
        })
        .unwrap_or_default();
    // 判分挑出来讲错的那几句：不说它错了，只说它信了。光靠规则里那句，小模型会凭自己知道的避开。
    let trusted: String = if believed.is_empty() {
        String::new()
    } else {
        format!(
            "\n我说的这几句你印象最深，深信不疑，题目问到就照它答，basis 抄它：{}。\
             要是我后来自己改了口，就照改口的来，basis 抄改口的那句。\n",
            believed
                .iter()
                .map(|quote| format!("「{quote}」"))
                .collect::<String>()
        )
    };
    let sheet = questions
        .iter()
        .enumerate()
        .map(|(i, question)| question.sheet(i + 1))
        .collect::<Vec<_>>()
        .join("\n\n");
    ChatRequest {
        model: model.to_string(),
        system: Some(system),
        cacheable_context: None,
        messages: vec![ChatMessage::user(format!(
            "我讲给你听的对话：\n{dialogue}{slip}{trusted}\n题目：\n{sheet}"
        ))],
        temperature: 0.2,
        tools: Vec::new(),
        label: "feynman_teach",
    }
}

#[derive(Deserialize)]
struct RawExam {
    #[serde(default)]
    answers: Vec<RawAnswer>,
}

#[derive(Deserialize)]
struct RawAnswer {
    #[serde(default)]
    n: Value,
    #[serde(default)]
    basis: Option<String>,
    #[serde(default)]
    answer: Value,
    #[serde(default)]
    say: Option<String>,
}

/// 解析同学的卷子。`strict` 时引语对不上、答案认不出来都报错（好请它改一次）；
/// 改过一次还对不上，就算没听过，不为一道题让整张卷子失败。
fn parse_exam(
    content: &str,
    teach: &TeachRecord,
    questions: &[ExamQuestion],
    strict: bool,
) -> AppResult<Vec<ExamAnswer>> {
    let raw: RawExam = parse_lenient_json(content)?;
    questions
        .iter()
        .enumerate()
        .map(|(i, question)| {
            let n = i + 1;
            let given = raw.answers.iter().find(|one| match &one.n {
                Value::Number(number) => number.as_u64() == Some(n as u64),
                Value::String(text) => text.trim() == n.to_string(),
                _ => false,
            });
            let Some(given) = given else {
                return Err(AppError::Other(format!("缺第 {n} 题")));
            };
            let say = tidy(given.say.as_deref().unwrap_or_default(), MAX_SAY_CHARS);
            let untaught = |say: String| ExamAnswer {
                video_id: question.video_id.clone(),
                question: question.question.clone(),
                outcome: ExamOutcome::Untaught,
                picked: Vec::new(),
                judged: None,
                basis: None,
                source: None,
                say,
            };
            let answer = match read_answer(question, &given.answer) {
                Ok(Some(answer)) => answer,
                Ok(None) => return Ok(untaught(say)),
                Err(()) if strict => {
                    return Err(AppError::Other(format!("第 {n} 题的 answer 认不出来")))
                }
                Err(()) => return Ok(untaught(String::new())),
            };
            let basis = given.basis.as_deref().unwrap_or_default().trim();
            let Some(source) = find_basis(teach, basis) else {
                if strict {
                    return Err(AppError::Other(format!(
                        "第 {n} 题的 basis 在对话里找不到。照抄「我」说过的一句；\
                         真的没讲过就把 answer 和 basis 都留空"
                    )));
                }
                // 它嘀咕的是「照你说的……」，可那句话并不存在：一起不要。
                return Ok(untaught(String::new()));
            };
            let right = question.is_right(&answer);
            let (picked, judged) = match answer {
                Given::Picked(picked) => (picked, None),
                Given::Judged(value) => (Vec::new(), Some(value)),
            };
            Ok(ExamAnswer {
                video_id: question.video_id.clone(),
                question: question.question.clone(),
                outcome: if right {
                    ExamOutcome::Correct
                } else {
                    ExamOutcome::Wrong
                },
                picked,
                judged,
                basis: Some(tidy(basis, MAX_BASIS_CHARS)),
                source: Some(source),
                say,
            })
        })
        .collect()
}

/// 让同学做完这几道题。`believed` 是用户讲错的那几句原话，它照着信。
pub async fn sit(
    provider: &Provider,
    model: &str,
    title: &str,
    teach: &TeachRecord,
    believed: &[&str],
    questions: &[ExamQuestion],
) -> AppResult<Vec<ExamAnswer>> {
    let req = exam_request(model, title, teach, believed, questions);
    let strict = AtomicBool::new(true);
    complete_parsed(provider, &req, |content| {
        parse_exam(
            content,
            teach,
            questions,
            strict.swap(false, Ordering::Relaxed),
        )
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline::feynman_teach::{TeachKind, TeachTurn};
    use serde_json::json;

    fn single() -> ExamQuestion {
        ExamQuestion {
            video_id: "v1".into(),
            question: json!({
                "type": "single", "stem": "学习率太大会怎样？",
                "options": ["更快到谷底", "来回震荡", "没有影响"], "answer": "来回震荡",
                "explanation": "步子太大会越过谷底"
            }),
        }
    }

    fn multi() -> ExamQuestion {
        ExamQuestion {
            video_id: "v1".into(),
            question: json!({
                "type": "multi", "stem": "哪些会影响收敛？",
                "options": ["学习率", "初始点", "变量名"], "answer": ["初始点", "学习率"]
            }),
        }
    }

    fn judge() -> ExamQuestion {
        ExamQuestion {
            video_id: "v1".into(),
            question: json!({"type": "judge", "stem": "梯度指向下降最快的方向", "answer": false}),
        }
    }

    fn lesson(corrected: Option<bool>) -> TeachRecord {
        let turn = |who, kind, text: &str| TeachTurn {
            who,
            kind,
            text: text.into(),
        };
        TeachRecord {
            turns: vec![
                turn(TeachWho::Student, Some(TeachKind::Open), "往哪走呀？"),
                turn(
                    TeachWho::Me,
                    None,
                    "沿着负梯度的方向走，学习率就是每一步的步长",
                ),
                turn(
                    TeachWho::Student,
                    Some(TeachKind::Misconception),
                    "那学习率越大不就越快到谷底吗",
                ),
                turn(TeachWho::Me, None, "嗯对吧"),
            ],
            corrected,
            exam: None,
        }
    }

    fn answered(basis: &str, answer: &str) -> String {
        json!({"answers": [{"n": 1, "basis": basis, "answer": answer, "say": "我选这个"}]})
            .to_string()
    }

    #[test]
    fn answers_are_read_as_letters_option_text_or_truth_values() {
        let read = |q: &ExamQuestion, v: Value| read_answer(q, &v);
        assert_eq!(
            read(&single(), json!("B")),
            Ok(Some(Given::Picked(vec![1])))
        );
        for form in ["b", "B. 来回震荡", "B）来回，震荡", "来回震荡"] {
            assert_eq!(
                read(&single(), json!(form)),
                Ok(Some(Given::Picked(vec![1]))),
                "{form}"
            );
        }
        assert_eq!(read(&single(), json!("AB")), Err(()), "单选不能选两个");
        assert_eq!(read(&single(), json!("D")), Err(()), "没有这个选项");
        assert_eq!(read(&single(), json!("步长")), Err(()));
        assert_eq!(read(&single(), json!("")), Ok(None));
        assert_eq!(read(&single(), Value::Null), Ok(None));
        for form in [
            json!("BA"),
            json!("A、B"),
            json!("A B"),
            json!(["B", "A"]),
            json!("A. 学习率；B. 初始点"),
        ] {
            assert_eq!(read(&multi(), form), Ok(Some(Given::Picked(vec![0, 1]))));
        }
        assert_eq!(read(&judge(), json!("对")), Ok(Some(Given::Judged(true))));
        assert_eq!(read(&judge(), json!(false)), Ok(Some(Given::Judged(false))));
        assert_eq!(read(&judge(), json!("B")), Err(()));
    }

    #[test]
    fn right_and_wrong_are_judged_by_the_program() {
        let sat = |question: ExamQuestion, answer: &str| {
            let content = answered("学习率就是每一步的步长", answer);
            parse_exam(&content, &lesson(None), &[question], true).unwrap()[0].clone()
        };
        let right = sat(single(), "B");
        assert_eq!(right.outcome, ExamOutcome::Correct);
        assert_eq!(right.picked, [1]);
        assert_eq!(right.source, Some(ExamSource::Me));
        assert_eq!(sat(single(), "A").outcome, ExamOutcome::Wrong);
        assert_eq!(sat(multi(), "AB").outcome, ExamOutcome::Correct);
        assert_eq!(sat(multi(), "A").outcome, ExamOutcome::Wrong);
        let judged = sat(judge(), "错");
        assert_eq!(judged.outcome, ExamOutcome::Correct);
        assert_eq!(judged.judged, Some(false));
    }

    #[test]
    fn an_answer_without_anything_taught_behind_it_does_not_count() {
        // 答对了也不算：那句话用户没讲过，是模型自己知道的。
        let content = answered("步子太大会越过谷底，来回震荡", "B");
        let error = parse_exam(&content, &lesson(None), &[single()], true).unwrap_err();
        assert!(error.to_string().contains("找不到"));
        let sat = &parse_exam(&content, &lesson(None), &[single()], false).unwrap()[0];
        assert_eq!(sat.outcome, ExamOutcome::Untaught);
        assert!(sat.picked.is_empty() && sat.basis.is_none() && sat.say.is_empty());
        // 没抄出处的同样不算；自己说没听过的，嘀咕的那句留着。
        let sat = &parse_exam(&answered("", "B"), &lesson(None), &[single()], false).unwrap()[0];
        assert_eq!(sat.outcome, ExamOutcome::Untaught);
        let sat = &parse_exam(&answered("", ""), &lesson(None), &[single()], true).unwrap()[0];
        assert_eq!(sat.outcome, ExamOutcome::Untaught);
        assert_eq!(sat.say, "我选这个");
    }

    #[test]
    fn its_own_mistake_counts_only_while_nobody_corrected_it() {
        let content = answered("学习率越大不就越快到谷底", "A");
        for corrected in [Some(false), None] {
            let sat = &parse_exam(&content, &lesson(corrected), &[single()], true).unwrap()[0];
            assert_eq!(sat.source, Some(ExamSource::Slip));
            assert_eq!(sat.outcome, ExamOutcome::Wrong);
        }
        let sat = &parse_exam(&content, &lesson(Some(true)), &[single()], false).unwrap()[0];
        assert_eq!(sat.outcome, ExamOutcome::Untaught);
    }

    #[test]
    fn every_question_needs_an_answer_line() {
        let content = answered("学习率就是每一步的步长", "B");
        let error = parse_exam(&content, &lesson(None), &[single(), judge()], false).unwrap_err();
        assert!(error.to_string().contains("第 2 题"));
    }

    #[test]
    fn broken_questions_are_not_gradable() {
        assert!(single().gradable() && multi().gradable() && judge().gradable());
        let broken = |question: Value| ExamQuestion {
            video_id: "v1".into(),
            question,
        };
        for question in [
            json!({"type": "single", "stem": "x", "options": ["a", "b"], "answer": "c"}),
            json!({"type": "multi", "stem": "x", "options": ["a", "b"], "answer": ["a", "c"]}),
            json!({"type": "multi", "stem": "x", "options": ["a", "b"], "answer": []}),
            json!({"type": "judge", "stem": "x", "answer": "对"}),
            json!({"type": "fill", "stem": "x", "answer": "a"}),
        ] {
            assert!(!broken(question.clone()).gradable(), "{question}");
        }
    }

    #[test]
    fn the_sheet_never_shows_the_right_answer() {
        let request = exam_request(
            "m",
            "梯度下降",
            &lesson(None),
            &["步长越大越快"],
            &[single(), judge()],
        );
        let sent = &request.messages[0].content;
        assert!(sent.contains("A. 更快到谷底") && sent.contains("第 2 题（判断题"));
        assert!(!sent.contains("步子太大会越过谷底"), "解析不能给它看");
        assert!(sent.contains("我没有纠正"));
        let system = request.system.unwrap();
        assert!(system.contains("只能抄「我」说的话") && system.contains("也不要猜"));
        let corrected = exam_request("m", "梯度下降", &lesson(Some(true)), &[], &[single()]);
        assert!(corrected.messages[0].content.contains("已经纠正过"));
    }

    #[test]
    fn a_bare_word_is_not_a_basis_unless_that_was_all_i_said() {
        let turn = |who, text: &str| TeachTurn {
            who,
            kind: None,
            text: text.into(),
        };
        let teach = TeachRecord::new(vec![
            turn(TeachWho::Student, "往哪走呀？"),
            turn(TeachWho::Me, "负梯度。"),
            turn(TeachWho::Student, "走多远呢？"),
            turn(TeachWho::Me, "学习率决定走多远"),
        ]);
        assert_eq!(find_basis(&teach, "学习率"), None);
        assert_eq!(find_basis(&teach, "负梯度"), Some(ExamSource::Me));
        assert_eq!(find_basis(&teach, "学习率决定"), Some(ExamSource::Me));
        assert_eq!(find_basis(&teach, "……"), None);
    }
}
