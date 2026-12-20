//! 导入助手只接收本地提取的特征，不拼接文件名、报错原文、链接、聊天记录或凭证。
//! 模型只能选一个当前失败项提供的动作，不能指定路径、任务 ID 或任意 IPC。
use crate::commands::{ai, courses::AppState};
use crate::llm::{profiles::AiTask, ChatMessage, ChatRequest, Provider};
use std::time::Duration;
use tauri::State;

const SOURCES: &[&str] = &[
    "local",
    "folder",
    "cable",
    "document",
    "bilibili",
    "remote",
    "processing",
];
const SIGNALS: &[&str] = &[
    "android",
    "ios",
    "desktop",
    "database",
    "read",
    "write",
    "copy",
    "decode",
    "metadata",
    "extract",
    "subtitle",
    "audio",
    "video",
    "model",
    "proxy",
    "tls",
    "http",
    "expired",
    "incomplete",
    "busy",
    "format",
    "auth",
    "memory",
    "cache",
    "unknown",
];
const ACTIONS: &[&str] = &[
    "retry", "refresh", "login", "repick", "asr", "llm", "storage", "network", "manual",
];

fn request(
    model: &str,
    source: &str,
    signals: &[String],
    actions: &[String],
) -> Option<ChatRequest> {
    if !SOURCES.contains(&source)
        || signals.len() > 10
        || signals.iter().any(|s| !SIGNALS.contains(&s.as_str()))
        || actions.is_empty()
        || actions.len() > ACTIONS.len()
        || actions.iter().any(|a| !ACTIONS.contains(&a.as_str()))
    {
        return None;
    }
    let mut req = ChatRequest::text(
        model,
        Some("Import repair. Pick one available action. refresh clears stale link metadata and retries. Prefer retry for transient errors. Reply with one action word only.".into()),
        vec![ChatMessage::user(format!(
            "{source} {}\nactions: {}",
            signals.join(" "),
            actions.join(" ")
        ))],
    );
    req.label = "assistant_import_repair";
    req.temperature = 0.0;
    Some(req)
}

// 只影响这一份临时 provider，不改变保存的模型设置。
fn limit_output(provider: &mut Provider) {
    const LIMIT: u32 = 64;
    if let Provider::OpenAi { thinking, .. } = provider {
        *thinking = false;
    }
    match provider {
        Provider::OpenAi { max_tokens, .. }
        | Provider::Gemini { max_tokens, .. }
        | Provider::Ollama { max_tokens, .. }
        | Provider::Azure { max_tokens, .. }
        | Provider::WorkBuddy { max_tokens, .. }
        | Provider::Qoder { max_tokens, .. }
        | Provider::Trae { max_tokens, .. } => {
            *max_tokens = Some(max_tokens.unwrap_or(LIMIT).min(LIMIT));
        }
        Provider::Anthropic { max_tokens, .. } => *max_tokens = (*max_tokens).min(LIMIT),
        _ => {} // ChatGPT 套餐协议没有此参数。
    }
}

/// 从模型的回答里认出它选的动作。
///
/// 要求是「只回一个词」，但模型常回 `Retry`、`retry.`、`` `retry` ``，推理模型还会先带一段
/// `<think>…</think>`。按词拆开、不分大小写地找：恰好提到一个可选动作才算数；一个都没提到、
/// 或者提到了好几个（说明它在解释而不是选择），都当没选，前端照常给用户手动选项。
fn pick_action(content: &str, actions: &[String]) -> Option<String> {
    let lowered = content.to_lowercase();
    let answer = match lowered.rfind("</think>") {
        Some(end) => &lowered[end + "</think>".len()..],
        None => lowered.as_str(),
    };
    let mut picked: Option<&String> = None;
    for word in answer.split(|c: char| !c.is_ascii_alphabetic()) {
        let Some(action) = actions.iter().find(|a| a.as_str() == word) else {
            continue;
        };
        match picked {
            Some(previous) if previous != action => return None,
            _ => picked = Some(action),
        }
    }
    picked.cloned()
}

#[tauri::command]
pub async fn cmd_assistant_import_repair(
    state: State<'_, AppState>,
    source: String,
    signals: Vec<String>,
    actions: Vec<String>,
    profile_id: Option<String>,
) -> crate::error::AppResult<Option<String>> {
    let choice = tokio::time::timeout(Duration::from_secs(12), async {
        let (mut provider, model) = match profile_id.as_deref().filter(|id| !id.is_empty()) {
            Some(id) => ai::provider_for_profile(&state.db, id).await.ok()?,
            None => ai::provider_for_db(&state.db, AiTask::Assistant)
                .await
                .ok()??,
        };
        let req = request(&model, &source, &signals, &actions)?;
        limit_output(&mut provider);
        let response = provider.complete(&req).await.ok()?;
        pick_action(&response.content, &actions)
    })
    .await
    .ok()
    .flatten();
    Ok(choice)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_fixed_features_and_tools_can_reach_the_model() {
        let tools = vec!["refresh".into(), "retry".into()];
        let signals = vec!["android".into(), "metadata".into()];
        let req = request("m", "bilibili", &signals, &tools).unwrap();
        assert_eq!(req.messages.len(), 1);
        assert!(req.tools.is_empty());
        assert!(request("m", "https://example.org", &signals, &tools).is_none());
        assert!(request("m", "local", &["/private/movie.mp4".into()], &tools).is_none());
        assert!(request("m", "local", &signals, &["delete".into()]).is_none());
    }

    #[test]
    fn the_chosen_action_is_found_even_when_the_model_adds_case_or_punctuation() {
        let actions: Vec<String> = vec!["retry".into(), "refresh".into(), "manual".into()];
        assert_eq!(pick_action("retry", &actions), Some("retry".into()));
        assert_eq!(pick_action("Retry.", &actions), Some("retry".into()));
        assert_eq!(pick_action("`refresh`\n", &actions), Some("refresh".into()));
        assert_eq!(
            pick_action("<think>maybe retry or manual</think>\nrefresh", &actions),
            Some("refresh".into())
        );
        assert_eq!(pick_action("retry retry", &actions), Some("retry".into()));
    }

    #[test]
    fn an_unclear_or_unavailable_answer_picks_nothing() {
        let actions: Vec<String> = vec!["retry".into(), "refresh".into()];
        assert_eq!(pick_action("retry or refresh", &actions), None);
        assert_eq!(pick_action("login", &actions), None);
        assert_eq!(pick_action("retrying", &actions), None);
        assert_eq!(pick_action("", &actions), None);
    }
}
