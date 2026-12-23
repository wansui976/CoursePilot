//! 暂停即板书：视频停在某处时，学生点「板书」，AI 读这一刻前后的字幕，像老师在黑板上那样
//! 写两到四行要点（公式用 $…$），每行再配一句老师指着它时嘴上怎么说（公式念成话），
//! 前端用系统语音「讲一遍」。还能「听同学讨论」：借鉴 OpenMAIC 的多角色课堂，老师和两个同学
//! 就这一段说上四到六句——一个问最自然的问题，一个说出常见的想错处，老师纠正并小结。
//! 只读字幕、不写库；同一段由前端按 30 秒一格缓存，不重复花钱。

use crate::commands::courses::AppState;
use crate::commands::transcripts::{list_segments, TranscriptSegment};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::{ChatMessage, ChatRequest, Provider};
use crate::pipeline::review_podcast::speakable;
use serde::{Deserialize, Serialize};
use tauri::State;

/// 往前读多少字幕：老师写板书前通常讲了一阵。
const LOOKBACK_MS: i64 = 75_000;
/// 往后读一点：停在一句话中间时把这句读完。
const LOOKAHEAD_MS: i64 = 12_000;
const MAX_INPUT_CHARS: usize = 3_000;
const MAX_LINES: usize = 4;
const MAX_LINE_CHARS: usize = 40;
/// 嘴上说的比黑板上写的长一些。
const MAX_SAY_CHARS: usize = 80;
const MAX_TURNS: usize = 8;
const MAX_TURN_CHARS: usize = 90;
const MAX_TOPIC_CHARS: usize = 20;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct BoardNote {
    pub lines: Vec<String>,
    /// 每行老师会怎么念（公式念成话），和 `lines` 一一对应；「讲一遍」用。
    pub speech: Vec<String>,
    /// 读了哪一段字幕（毫秒），前端写在黑板角上。
    pub start_ms: i64,
    pub end_ms: i64,
}

#[derive(Deserialize)]
struct RawBoard {
    lines: Vec<String>,
    #[serde(default)]
    say: Vec<String>,
}

/// 课堂讨论里谁在说话。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum Speaker {
    /// 老师：回答、纠正、最后小结。
    Teacher,
    /// 同学甲：问听到这里最自然会有的问题。
    Asker,
    /// 同学乙：说出一个常见的想错的地方。
    Doubter,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct DiscussionTurn {
    pub speaker: Speaker,
    /// 写出来的样子（公式用 $…$）。
    pub text: String,
    /// 嘴上怎么说（公式念成话）。
    pub say: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct BoardDiscussion {
    /// 这一段在讲什么：「换我来讲」拿它当话题的名字。模型没给就用所在的章节名、讲名。
    pub topic: String,
    pub turns: Vec<DiscussionTurn>,
    pub start_ms: i64,
    pub end_ms: i64,
}

#[derive(Deserialize)]
struct RawDiscussion {
    #[serde(default)]
    topic: String,
    turns: Vec<RawTurn>,
}

#[derive(Deserialize)]
struct RawTurn {
    #[serde(default)]
    who: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    say: String,
}

/// 停在 at_ms 时该读的那段字幕：前 75 秒、后 12 秒，超长时留最靠近停点的部分。
pub fn window(segments: &[TranscriptSegment], at_ms: i64) -> Option<(String, i64, i64)> {
    let picked: Vec<&TranscriptSegment> = segments
        .iter()
        .filter(|s| s.end_ms >= at_ms - LOOKBACK_MS && s.start_ms <= at_ms + LOOKAHEAD_MS)
        .collect();
    let first = picked.first()?;
    let last = picked.last()?;
    let text: String = picked
        .iter()
        .map(|s| s.text.trim())
        .collect::<Vec<_>>()
        .join("");
    let chars: Vec<char> = text.chars().collect();
    let text = if chars.len() > MAX_INPUT_CHARS {
        chars[chars.len() - MAX_INPUT_CHARS..].iter().collect()
    } else {
        text
    };
    Some((text, first.start_ms, last.end_ms))
}

fn board_request(model: &str, title: &str, transcript: &str) -> ChatRequest {
    let user = format!(
        "这一讲：{title}\n\n学生在这里暂停了，这是暂停前后老师讲的话：\n{transcript}\n\n\
         像老师在黑板上写板书那样，把这一段最该记下的东西写成 2 到 4 行。只输出 JSON，不要代码围栏：\n\
         {{\"lines\": [\"第一行\", \"第二行\"], \"say\": [\"指着第一行时怎么说\", \"指着第二行时怎么说\"]}}\n\
         1. 每行不超过 28 个字，写结论、定义、公式或关系，不写过渡话，不提问。\n\
         2. 公式用 $…$ 包起来（LaTeX）。\n\
         3. 只依据上面这段话，没讲到的不要补。这段话里没有值得写的内容就输出 {{\"lines\": [], \"say\": []}}。\n\
         4. say 和 lines 一一对应：老师指着这一行讲给学生听时嘴上怎么说，口语、一两句、不超过 50 个字；\
         公式念成话（比如「w 减去学习率乘梯度」），不念符号名和美元符号。"
    );
    ChatRequest {
        model: model.to_string(),
        system: Some("你是课程助教，只输出 JSON。".to_string()),
        cacheable_context: None,
        messages: vec![ChatMessage::user(user)],
        temperature: 0.2,
        tools: Vec::new(),
        label: "board_note",
    }
}

fn discussion_request(model: &str, title: &str, transcript: &str) -> ChatRequest {
    let user = format!(
        "这一讲：{title}\n\n学生在这里暂停了，这是暂停前后老师讲的话：\n{transcript}\n\n\
         把这一段编成一小段课堂讨论，让旁听的学生听懂。三个人：\n\
         - teacher：老师\n\
         - asker：同学甲，问一个听到这里最自然会有的问题\n\
         - doubter：同学乙，说出一个常见的想错的地方（要像真会有人这么想）\n\
         只输出 JSON，不要代码围栏：\n\
         {{\"topic\": \"这一段在讲什么\", \"turns\": [{{\"who\": \"asker\", \"text\": \"写出来的样子\", \"say\": \"嘴上怎么说\"}}]}}\n\
         1. 4 到 6 句。第一句是同学说的，最后一句是老师的小结，用陈述句。\n\
         2. 老师纠正同学乙时说清楚错在哪、对的是什么。\n\
         3. 每句不超过 60 个字。text 里公式用 $…$；say 是嘴上怎么说，公式念成话，不念符号名和美元符号。\n\
         4. 只依据上面这段话，没讲到的不要补。这段话太少、编不出讨论就输出 {{\"turns\": []}}。\n\
         5. topic 是这一段讲的那一个东西的名字，像小标题，不超过 12 个字，公式念成话。"
    );
    ChatRequest {
        model: model.to_string(),
        system: Some("你是课程助教，只输出 JSON。".to_string()),
        cacheable_context: None,
        messages: vec![ChatMessage::user(user)],
        temperature: 0.4,
        tools: Vec::new(),
        label: "board_discussion",
    }
}

/// 模型回复里的那段 JSON：容忍代码围栏和前后多余的字。
fn json_slice(content: &str) -> Option<&str> {
    let start = content.find('{')?;
    let end = content.rfind('}')?;
    (end > start).then(|| &content[start..=end])
}

fn clip(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

/// 解析模型回的板书：去掉空行和问句，每行截断，最多四行；每行配上怎么念（和留下的行对齐，
/// 模型没给或对不齐就用这一行去掉公式符号兜底）。
pub fn parse_board(content: &str) -> AppResult<(Vec<String>, Vec<String>)> {
    let bad = || AppError::Other("板书格式不对".into());
    let raw: RawBoard =
        serde_json::from_str(json_slice(content).ok_or_else(bad)?).map_err(|_| bad())?;
    let aligned = raw.say.len() == raw.lines.len();
    let mut lines = Vec::new();
    let mut speech = Vec::new();
    for (index, line) in raw.lines.iter().enumerate() {
        let line = line.trim();
        if line.is_empty() || line.ends_with('？') || line.ends_with('?') {
            continue;
        }
        let line = clip(line, MAX_LINE_CHARS);
        let say = aligned
            .then(|| raw.say[index].trim())
            .filter(|say| !say.is_empty())
            .map(|say| clip(say, MAX_SAY_CHARS))
            .unwrap_or_else(|| speakable(&line));
        lines.push(line);
        speech.push(say);
        if lines.len() == MAX_LINES {
            break;
        }
    }
    Ok((lines, speech))
}

/// 解析课堂讨论：认不出是谁说的、没内容的句子丢掉；最后要落在老师的话上（结尾挂着的同学的话丢掉），
/// 一句老师的话都没有就当编不出来。一并给出这一段的名字，模型没写就是空的。
pub fn parse_discussion(content: &str) -> AppResult<(String, Vec<DiscussionTurn>)> {
    let bad = || AppError::Other("讨论格式不对".into());
    let raw: RawDiscussion =
        serde_json::from_str(json_slice(content).ok_or_else(bad)?).map_err(|_| bad())?;
    let mut turns: Vec<DiscussionTurn> = raw
        .turns
        .into_iter()
        .filter_map(|turn| {
            let speaker = match turn.who.trim() {
                "teacher" => Speaker::Teacher,
                "asker" => Speaker::Asker,
                "doubter" => Speaker::Doubter,
                _ => return None,
            };
            let text = clip(turn.text.trim(), MAX_TURN_CHARS);
            if text.is_empty() {
                return None;
            }
            let say = match turn.say.trim() {
                "" => speakable(&text),
                say => clip(say, MAX_TURN_CHARS),
            };
            Some(DiscussionTurn { speaker, text, say })
        })
        .take(MAX_TURNS)
        .collect();
    while turns
        .last()
        .is_some_and(|turn| turn.speaker != Speaker::Teacher)
    {
        turns.pop();
    }
    let topic = speakable(raw.topic.trim());
    let topic =
        topic.trim_matches(|c: char| "「」《》“”\"。.，,：:".contains(c) || c.is_whitespace());
    Ok((clip(topic, MAX_TOPIC_CHARS), turns))
}

/// 停在哪一章里：讨论没给这一段起名字时拿来用。
async fn chapter_title(db: &Db, video_id: &str, at_ms: i64) -> AppResult<Option<String>> {
    Ok(sqlx::query_scalar(
        "SELECT title FROM chapters WHERE video_id=? AND start_ms<=? ORDER BY start_ms DESC LIMIT 1",
    )
    .bind(video_id)
    .bind(at_ms)
    .fetch_optional(&db.pool)
    .await?)
}

/// 这一刻前后的字幕、讲名和「笔记」那一档的模型：板书和讨论共用。
async fn prepare(
    state: &AppState,
    video_id: &str,
    at_ms: i64,
) -> AppResult<(Provider, String, String, String, i64, i64)> {
    let segments = list_segments(&state.db, video_id).await?;
    let (transcript, start_ms, end_ms) =
        window(&segments, at_ms).ok_or_else(|| AppError::NotFound("这里还没有字幕".into()))?;
    let (provider, model) =
        crate::commands::ai::provider_for_db(&state.db, crate::llm::profiles::AiTask::Notes)
            .await?
            .ok_or_else(|| AppError::Other("还没有配置大模型".into()))?;
    let title: String = sqlx::query_scalar("SELECT title FROM videos WHERE id=?")
        .bind(video_id)
        .fetch_optional(&state.db.pool)
        .await?
        .unwrap_or_default();
    let title = crate::export::display_title(&title);
    Ok((provider, model, title, transcript, start_ms, end_ms))
}

#[tauri::command]
pub async fn cmd_board_note(
    state: State<'_, AppState>,
    video_id: String,
    at_ms: i64,
) -> AppResult<BoardNote> {
    let (provider, model, title, transcript, start_ms, end_ms) =
        prepare(&state, &video_id, at_ms).await?;
    let req = board_request(&model, &title, &transcript);
    let scope = crate::usage_log::UsageScope::video(&video_id);
    let content = crate::usage_log::scoped(scope, provider.complete(&req))
        .await?
        .content;
    let (lines, speech) = parse_board(&content)?;
    Ok(BoardNote {
        lines,
        speech,
        start_ms,
        end_ms,
    })
}

#[tauri::command]
pub async fn cmd_board_discussion(
    state: State<'_, AppState>,
    video_id: String,
    at_ms: i64,
) -> AppResult<BoardDiscussion> {
    let (provider, model, title, transcript, start_ms, end_ms) =
        prepare(&state, &video_id, at_ms).await?;
    let req = discussion_request(&model, &title, &transcript);
    let scope = crate::usage_log::UsageScope::video(&video_id);
    let content = crate::usage_log::scoped(scope, provider.complete(&req))
        .await?
        .content;
    let (mut topic, turns) = parse_discussion(&content)?;
    if topic.is_empty() {
        topic = chapter_title(&state.db, &video_id, at_ms)
            .await?
            .filter(|chapter| !chapter.trim().is_empty())
            .unwrap_or(title);
    }
    Ok(BoardDiscussion {
        topic,
        turns,
        start_ms,
        end_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seg(i: i64, start: i64, text: &str) -> TranscriptSegment {
        TranscriptSegment {
            id: i,
            video_id: "v".into(),
            segment_idx: i,
            start_ms: start,
            end_ms: start + 5_000,
            text: text.into(),
        }
    }

    #[test]
    fn window_reads_before_and_a_little_after_the_pause() {
        let segments = vec![
            seg(0, 0, "很早"),
            seg(1, 100_000, "前面"),
            seg(2, 170_000, "停在这"),
            seg(3, 200_000, "后面很远"),
        ];
        let (text, start, end) = window(&segments, 172_000).unwrap();
        assert_eq!(text, "前面停在这");
        assert_eq!((start, end), (100_000, 175_000));
        assert!(window(&[], 1_000).is_none());
    }

    #[test]
    fn parse_board_tolerates_fences_and_drops_questions() {
        let (lines, speech) = parse_board(
            "```json\n{\"lines\": [\"$w \\\\leftarrow w - \\\\eta \\\\nabla L$\", \"  \", \"为什么会震荡？\", \"学习率太大会越过谷底\", \"四\", \"五\"]}\n```",
        )
        .unwrap();
        // 没给 say：用这一行去掉美元符号和反斜杠兜底。
        assert_eq!(speech[0], "w leftarrow w - eta nabla L");
        assert_eq!(speech[1], "学习率太大会越过谷底");
        assert_eq!(
            lines,
            vec![
                "$w \\leftarrow w - \\eta \\nabla L$".to_string(),
                "学习率太大会越过谷底".to_string(),
                "四".to_string(),
                "五".to_string(),
            ]
        );
        assert!(parse_board("没有 JSON").is_err());
    }

    #[test]
    fn spoken_lines_stay_paired_with_the_lines_that_survive() {
        let (lines, speech) = parse_board(
            r#"{"lines": ["$a^2+b^2=c^2$", "为什么？", "直角三角形才成立"],
                "say": ["a 平方加 b 平方等于 c 平方", "这句会被丢掉", ""]}"#,
        )
        .unwrap();
        assert_eq!(lines, vec!["$a^2+b^2=c^2$", "直角三角形才成立"]);
        // 第三行的 say 是空的：用原文兜底，不错位成第二行的话。
        assert_eq!(
            speech,
            vec!["a 平方加 b 平方等于 c 平方", "直角三角形才成立"]
        );

        // 条数对不上：整份 say 不可信，逐行兜底。
        let (_, speech) = parse_board(r#"{"lines": ["一", "二"], "say": ["只有一句"]}"#).unwrap();
        assert_eq!(speech, vec!["一", "二"]);
    }

    #[test]
    fn discussion_keeps_known_speakers_and_ends_on_the_teacher() {
        let (topic, turns) = parse_discussion(
            r#"```json
            {"topic": " 「学习率 $\\eta$ 的大小」。", "turns": [
              {"who": "asker", "text": "学习率越大越快吗？", "say": "学习率越大越快吗"},
              {"who": "doubter", "text": "那就设成 $10$ 吧", "say": ""},
              {"who": "narrator", "text": "（旁白）"},
              {"who": "teacher", "text": "太大会越过谷底来回震荡。", "say": "太大会越过谷底来回震荡"},
              {"who": "teacher", "text": "", "say": "空的"},
              {"who": "asker", "text": "懂了？", "say": "懂了"}
            ]}
            ```"#,
        )
        .unwrap();
        let speakers: Vec<Speaker> = turns.iter().map(|turn| turn.speaker).collect();
        assert_eq!(
            speakers,
            vec![Speaker::Asker, Speaker::Doubter, Speaker::Teacher]
        );
        assert_eq!(turns[1].say, "那就设成 10 吧");
        assert_eq!(topic, "学习率 eta 的大小");

        let (topic, no_teacher) =
            parse_discussion(r#"{"turns": [{"who": "asker", "text": "嗯？"}]}"#).unwrap();
        assert!(no_teacher.is_empty());
        assert!(topic.is_empty(), "没起名字就空着，换成章节名");
        assert!(parse_discussion("编不出来").is_err());
    }

    #[tokio::test]
    async fn an_unnamed_passage_takes_the_chapter_it_is_in() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,source_type,file_path,data_dir,created_at)
             VALUES('v',?,'t','local','/v.mp4','/d',0)",
        )
        .bind(&course.id)
        .execute(&db.pool)
        .await
        .unwrap();
        for (i, (start, title)) in [(5_000, "回顾"), (180_000, "梯度")].iter().enumerate() {
            sqlx::query(
                "INSERT INTO chapters(video_id,start_ms,end_ms,title,order_index) VALUES('v',?,?,?,?)",
            )
            .bind(start)
            .bind(start + 170_000)
            .bind(title)
            .bind(i as i64)
            .execute(&db.pool)
            .await
            .unwrap();
        }
        let at = |ms| chapter_title(&db, "v", ms);
        assert_eq!(at(179_000).await.unwrap().as_deref(), Some("回顾"));
        assert_eq!(at(180_000).await.unwrap().as_deref(), Some("梯度"));
        assert_eq!(at(1_000).await.unwrap(), None);
    }

    #[test]
    fn both_prompts_ask_for_spoken_formulas_and_grounding() {
        let board = board_request("m", "梯度下降", "讲稿");
        let discussion = discussion_request("m", "梯度下降", "讲稿");
        for req in [&board, &discussion] {
            let prompt = &req.messages[0].content;
            assert!(prompt.contains("公式念成话"), "{prompt}");
            assert!(prompt.contains("只依据上面这段话"), "{prompt}");
        }
        assert!(discussion.messages[0].content.contains("doubter"));
        assert!(discussion.messages[0].content.contains("topic 是这一段"));
        assert_eq!(discussion.label, "board_discussion");
    }
}
