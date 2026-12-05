//! 暂停即板书：视频停在某处时，学生点「板书」，AI 读这一刻前后的字幕，像老师在黑板上那样
//! 写两到四行要点（公式用 $…$）。只读字幕、不写库；同一段由前端按 30 秒一格缓存，不重复花钱。

use crate::commands::courses::AppState;
use crate::commands::transcripts::{list_segments, TranscriptSegment};
use crate::error::{AppError, AppResult};
use crate::llm::{ChatMessage, ChatRequest};
use serde::{Deserialize, Serialize};
use tauri::State;

/// 往前读多少字幕：老师写板书前通常讲了一阵。
const LOOKBACK_MS: i64 = 75_000;
/// 往后读一点：停在一句话中间时把这句读完。
const LOOKAHEAD_MS: i64 = 12_000;
const MAX_INPUT_CHARS: usize = 3_000;
const MAX_LINES: usize = 4;
const MAX_LINE_CHARS: usize = 40;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct BoardNote {
    pub lines: Vec<String>,
    /// 读了哪一段字幕（毫秒），前端写在黑板角上。
    pub start_ms: i64,
    pub end_ms: i64,
}

#[derive(Deserialize)]
struct RawBoard {
    lines: Vec<String>,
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
         {{\"lines\": [\"第一行\", \"第二行\"]}}\n\
         1. 每行不超过 28 个字，写结论、定义、公式或关系，不写过渡话，不提问。\n\
         2. 公式用 $…$ 包起来（LaTeX）。\n\
         3. 只依据上面这段话，没讲到的不要补。这段话里没有值得写的内容就输出 {{\"lines\": []}}。"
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

/// 解析模型回的板书：容忍代码围栏和前后多余的字，去掉空行和问句，每行截断，最多四行。
pub fn parse_board(content: &str) -> AppResult<Vec<String>> {
    let start = content.find('{');
    let end = content.rfind('}');
    let json = match (start, end) {
        (Some(s), Some(e)) if e > s => &content[s..=e],
        _ => return Err(AppError::Other("板书格式不对".into())),
    };
    let raw: RawBoard =
        serde_json::from_str(json).map_err(|_| AppError::Other("板书格式不对".into()))?;
    Ok(raw
        .lines
        .into_iter()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty() && !line.ends_with('？') && !line.ends_with('?'))
        .map(|line| line.chars().take(MAX_LINE_CHARS).collect())
        .take(MAX_LINES)
        .collect())
}

#[tauri::command]
pub async fn cmd_board_note(
    state: State<'_, AppState>,
    video_id: String,
    at_ms: i64,
) -> AppResult<BoardNote> {
    let segments = list_segments(&state.db, &video_id).await?;
    let (transcript, start_ms, end_ms) =
        window(&segments, at_ms).ok_or_else(|| AppError::NotFound("这里还没有字幕".into()))?;
    let (provider, model) =
        crate::commands::ai::provider_for_db(&state.db, crate::llm::profiles::AiTask::Notes)
            .await?
            .ok_or_else(|| AppError::Other("还没有配置大模型".into()))?;
    let title: String = sqlx::query_scalar("SELECT title FROM videos WHERE id=?")
        .bind(&video_id)
        .fetch_optional(&state.db.pool)
        .await?
        .unwrap_or_default();
    let req = board_request(&model, &crate::export::display_title(&title), &transcript);
    let scope = crate::usage_log::UsageScope::video(&video_id);
    let content = crate::usage_log::scoped(scope, provider.complete(&req))
        .await?
        .content;
    Ok(BoardNote {
        lines: parse_board(&content)?,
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
        let lines = parse_board(
            "```json\n{\"lines\": [\"$w \\\\leftarrow w - \\\\eta \\\\nabla L$\", \"  \", \"为什么会震荡？\", \"学习率太大会越过谷底\", \"四\", \"五\"]}\n```",
        )
        .unwrap();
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
}
