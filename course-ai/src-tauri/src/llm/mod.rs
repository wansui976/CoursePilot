pub mod agent;
pub mod anthropic;
pub mod catalog;
pub mod chatgpt;
pub mod factory;
pub mod gemini;
pub mod huggingface;
pub mod keychain;
pub mod local;
pub(crate) mod loopback;
pub mod models;
pub mod ollama;
pub mod openai;
pub mod openrouter;
pub mod profiles;
pub mod prompts;
pub mod qoder;
pub mod trae;
pub(crate) mod trae_v5;
pub mod workbuddy;

#[cfg(test)]
pub(crate) mod test_server;

use crate::error::AppResult;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};

/// 一个可以交给模型调用的工具。`parameters` 是它的入参 JSON Schema。
#[derive(Debug, Clone)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub parameters: serde_json::Value,
}

/// 模型要求调用某个工具。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ToolCall {
    /// 服务端给的调用 id。回结果时必须原样带回去，否则模型对不上是哪一次调用。
    pub id: String,
    pub name: String,
    /// 模型给的入参，**原样保留字符串、不在这里解析**。
    ///
    /// 模型完全可能吐出不合法的 JSON，或者参数不符合 schema。那是执行方要处理的错误
    /// （可以把错误当工具结果喂回去让它改），不该让整个响应解析失败——一旦在这里
    /// 报错，用户看到的是「请求失败」，而真相是「模型少写了一个引号」。
    pub arguments: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ChatMessage {
    /// "user" | "assistant" | "tool"
    pub role: String,
    pub content: String,
    /// 仅 assistant 轮次：这一轮模型没有作答，而是要求调用这些工具。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(test, ts(as = "Option<Vec<ToolCall>>", optional))]
    pub tool_calls: Vec<ToolCall>,
    /// 仅 tool 轮次：这条结果回应的是哪一次调用。
    #[cfg_attr(test, ts(optional = nullable))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// 仅 user 轮次：随这句话一起发的图片，`data:image/...;base64,...` 形式的 data URL。
    ///
    /// 只在发出它的那一轮里带着。交回界面的历史会把它换成一行文字说明——
    /// 一张截图的 base64 就有几百 KB，跟着历史来回传、存进本地会话，既占存储，
    /// 又让之后每一轮都为同一张图重复付费。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(test, ts(as = "Option<Vec<String>>", optional))]
    pub images: Vec<String>,
}

impl ChatMessage {
    pub fn user(content: impl Into<String>) -> Self {
        Self::text("user", content)
    }

    pub fn assistant(content: impl Into<String>) -> Self {
        Self::text("assistant", content)
    }

    pub fn text(role: &str, content: impl Into<String>) -> Self {
        Self {
            role: role.to_string(),
            content: content.into(),
            tool_calls: Vec::new(),
            tool_call_id: None,
            images: Vec::new(),
        }
    }

    /// 带图片的用户提问。
    pub fn user_with_images(content: impl Into<String>, images: Vec<String>) -> Self {
        Self {
            images,
            ..Self::user(content)
        }
    }

    /// 模型这一轮要求调工具。必须原样放回对话里再发下一次请求，
    /// 否则后面那条 tool 结果就成了没有出处的孤儿，服务端会直接拒。
    ///
    /// `content` 是它这一轮**顺带说的话**（「我先查一下」之类），可能为空。
    /// 原来这里一律置空，等于把模型自己说过的话从它的上下文里抹掉——
    /// 它下一轮看不到自己刚才的交代，容易把同一件事再解释一遍。
    pub fn tool_calls(content: impl Into<String>, calls: Vec<ToolCall>) -> Self {
        Self {
            role: "assistant".into(),
            content: content.into(),
            tool_calls: calls,
            tool_call_id: None,
            images: Vec::new(),
        }
    }

    /// 一次工具执行的结果。执行失败时也走这里——把错误文本喂回去，
    /// 让模型有机会换参数重试，比直接把整轮对话打断有用。
    pub fn tool_result(call_id: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            role: "tool".into(),
            content: content.into(),
            tool_calls: Vec::new(),
            tool_call_id: Some(call_id.into()),
            images: Vec::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ChatRequest {
    pub model: String,
    pub system: Option<String>,
    /// 大段字幕上下文：拼进 system 的最前面，让同一视频的多个任务共用同一段前缀。
    ///
    /// 各协议的缓存方式不同：OpenAI / DeepSeek / Gemini 按前缀自动缓存，靠的就是
    /// 「稳定的大块放最前面」；Anthropic 不自动缓存，要在这一块上显式打 `cache_control`
    /// 断点（见 `anthropic::build_body`）。命中多少看 `Usage::cached_tokens`，按档汇总在
    /// 开发控制台的用量统计里。
    pub cacheable_context: Option<String>,
    pub messages: Vec<ChatMessage>,
    pub temperature: f32,
    /// 这一轮允许模型调用的工具。空表示不带——请求体里连字段都不出现，
    /// 所以现有那些任务的请求形状一个字节都没变。
    pub tools: Vec<ToolSpec>,
    /// 这次调用属于哪一档，**只用于用量统计**，不进请求体。
    ///
    /// 按档分开才看得出问题：整体命中率 40% 说明不了什么，「笔记这一档一次都没命中」
    /// 才是能动手的结论。
    pub label: &'static str,
}

impl ChatRequest {
    /// 一段对话一个号：用第一条用户消息算（之后每轮都会把它原样带上，号就不变）。
    /// WorkBuddy、OpenCode 按它把同一段对话路由到一处、复用提示缓存。
    pub(crate) fn conversation_id(&self) -> uuid::Uuid {
        use sha2::Digest as _;
        let seed = self
            .messages
            .iter()
            .find(|m| m.role == "user")
            .map(|m| m.content.as_str())
            .unwrap_or_default();
        let seed: String = seed.chars().take(4096).collect();
        let digest = sha2::Sha256::digest(format!("user:{seed}").as_bytes());
        let mut bytes = [0u8; 16];
        bytes.copy_from_slice(&digest[..16]);
        uuid::Builder::from_random_bytes(bytes).into_uuid()
    }

    /// 纯文本请求（不带工具）。现有任务都走这里。
    pub fn text(model: &str, system: Option<String>, messages: Vec<ChatMessage>) -> Self {
        Self {
            model: model.to_string(),
            system,
            cacheable_context: None,
            messages,
            temperature: 0.2,
            tools: Vec::new(),
            label: "other",
        }
    }
}

/// 流式请求必须在收到协议自己的结束事件后才算成功。
///
/// 网络静默断流（没有 message_stop / finishReason / done）时，半截回答不能当完整
/// 结果写进笔记和题库——用户在界面上看不出区别。
pub(crate) fn ensure_stream_finished(
    finished: bool,
    canceled: bool,
    protocol: &str,
) -> AppResult<()> {
    if finished || canceled {
        Ok(())
    } else {
        Err(crate::error::AppError::Other(format!(
            "{protocol} 流在结束标记之前就断了，这次回答不完整"
        )))
    }
}

/// 某个 Profile 这次请求该用的 Key。
///
/// - 存了非空 Key → 用它；
/// - 协议不需要 Key（Ollama）→ 空串；
/// - 需要 Key 但没配 → None，调用方按「未配置」处理。
pub async fn api_key_for(
    db: &crate::db::Db,
    profile: &profiles::LlmProfile,
) -> AppResult<Option<String>> {
    // ChatGPT 套餐没有 Key：用浏览器里登录拿到的令牌（快过期时这里顺手续期），
    // 连同「同意用套餐了没有」「登录还有没有效」一起编成一小段 JSON 交给 build_provider。
    if chatgpt::is_chatgpt_profile(profile) {
        return chatgpt::access_token(db).await;
    }
    // WorkBuddy 没有 Key：用登录拿到的令牌（快过期时这里顺手续期）。没登录就是「没配好」。
    if workbuddy::is_workbuddy_profile(profile) {
        return workbuddy::access_token(db).await;
    }
    // Qoder 也没有 Key：用设置页填的 PAT；每次请求后端再拿它换 job token。
    if qoder::is_qoder_profile(profile) {
        return qoder::access_token(db).await;
    }
    // Trae 同样没有 Key：用导入的登录态（快过期时这里顺手换一次）。
    if trae::is_trae_profile(profile) {
        return trae::access_token(db).await;
    }
    // Hugging Face 登录了就用登录的令牌（快过期时这里顺手续期）；没登录才用配置里填的 Access Token。
    // 令牌只会发往 router.huggingface.co：`is_huggingface_profile` 只认这个主机。
    if huggingface::is_huggingface_profile(profile) {
        if let Some(token) = huggingface::access_token(db).await? {
            return Ok(Some(token));
        }
    }
    // 不需要 Key 的协议（Ollama / 显式关掉 Key）就不该再碰钥匙串。
    // 否则用户把「需要 Key」关掉之后，旧 Key 仍会被悄悄拼进请求发出去。
    if !profile.requires_key() {
        return Ok(Some(String::new()));
    }
    let key = keychain::get_api_key(db, &profile.id).await?;
    Ok(key
        // 老版本可能把带换行/空格的 Key 存进了库里；trim 之后再发，
        // 否则拼进 header 会变成 builder error。
        .filter(|key| !key.trim().is_empty())
        .map(|key| key.trim().to_string()))
}

/// 把 temperature 量化到 2 位小数再发给服务端。
/// f32 字面量(如 0.1)加宽到 f64 序列化会出现 0.10000000149011612 这类长小数,
/// 智谱 GLM 等严格服务端会报「temperature 参数非法：限制小数点 2 位」。四舍五入到
/// 2 位对所有 provider 都安全(0.1→0.1、0.3→0.3)。
pub fn round_temperature(temperature: f32) -> f64 {
    (temperature as f64 * 100.0).round() / 100.0
}

/// 一行 SSE 的含义（OpenAI 与 Anthropic 共用）。
///
/// 区分「正常结束」和「流断在半截」是关键：只看到 EOF 就返回成功，会把被截断的
/// 半截回答当成完整答案交出去——用户看不出区别，它还会被存进笔记、摘要、题库。
#[derive(Debug, PartialEq)]
pub enum SseEvent {
    Content(String),
    Reasoning(String),
    /// 工具调用的**碎片**。流式下它不是一次给全的：函数名通常在第一片，
    /// 入参 JSON 一个字符一个字符地来，跨十几片；多个调用靠 `index` 区分、可能交错。
    ///
    /// 是复数：同一条 delta 里塞多个 index 是允许的。原来只取第 0 个，
    /// 剩下的会被静默丢掉——丢掉的那次调用不会报错，只是永远不执行。
    ToolCallDeltas(Vec<ToolCallDelta>),
    /// 服务端在流末尾报的 token 用量（需要请求时开启 stream_options.include_usage）。
    /// 它所在的那一片 `choices` 是空数组，不能按普通 delta 处理。
    Usage(Usage),
    /// 服务端明确宣布这次生成结束。
    Finished,
    /// 流内错误事件：HTTP 已经 200 了，错误改从流里来（限流、内容策略等）。
    Failed(String),
    Ignore,
}

/// 工具调用的一片增量。除 `index` 外都可能缺席——这正是流式的形状。
#[derive(Debug, PartialEq, Default)]
pub struct ToolCallDelta {
    pub index: usize,
    pub id: Option<String>,
    pub name: Option<String>,
    /// 入参 JSON 的一段，要按 index 拼起来才是完整的。
    pub arguments: String,
}

/// 把流式碎片拼回完整的工具调用。
///
/// 不能等到最后一片再解析：服务端只保证碎片按 `index` 归属，不保证顺序、
/// 也不保证 id 和 name 一定在第一片。所以这里按槽位累积，谁先到谁先填。
#[derive(Debug, Default)]
pub struct ToolCallAccumulator {
    slots: Vec<ToolCallDelta>,
}

impl ToolCallAccumulator {
    pub fn push(&mut self, delta: ToolCallDelta) {
        // index 不保证连续，也不保证从 0 开始，所以按需补齐槽位而不是 push。
        if self.slots.len() <= delta.index {
            self.slots
                .resize_with(delta.index + 1, ToolCallDelta::default);
        }
        let slot = &mut self.slots[delta.index];
        slot.index = delta.index;
        if let Some(id) = delta.id {
            slot.id = Some(id);
        }
        if let Some(name) = delta.name {
            slot.name = Some(name);
        }
        slot.arguments.push_str(&delta.arguments);
    }

    /// 收尾。没有名字的槽位丢掉——那是补齐留下的空洞，或者服务端只发了半截；
    /// 没名字就没法执行，留着只会让上层拿到一个调不动的调用。
    pub fn finish(self) -> Vec<ToolCall> {
        self.slots
            .into_iter()
            .filter_map(|slot| {
                let name = slot.name?;
                Some(ToolCall {
                    // id 缺失时用序号兜一个：结果要靠它配对，空字符串会让服务端拒收整轮。
                    id: slot.id.unwrap_or_else(|| format!("call_{}", slot.index)),
                    name,
                    arguments: if slot.arguments.is_empty() {
                        "{}".into()
                    } else {
                        slot.arguments
                    },
                })
            })
            .collect()
    }
}

/// 从字节缓冲里切出一行（含换行符）；没有完整行时返回 None，剩余字节留到下一个 chunk。
///
/// 必须按**字节**找 `\n` 再整行解码：一个中文字符占三字节，很容易被切在两个网络
/// chunk 中间；对每个 chunk 单独做 from_utf8_lossy 就会把它变成 `�`，而且是随机复现。
/// 行边界是安全的——`\n` 是 ASCII，不可能出现在多字节字符内部，所以整行一定是
/// 完整的 UTF-8。
pub fn take_sse_line(buf: &mut Vec<u8>) -> Option<String> {
    let pos = buf.iter().position(|byte| *byte == b'\n')?;
    let line: Vec<u8> = buf.drain(..=pos).collect();
    Some(String::from_utf8_lossy(&line).into_owned())
}

#[cfg(test)]
mod tool_stream_tests {
    use super::*;

    fn frag(index: usize, id: Option<&str>, name: Option<&str>, args: &str) -> ToolCallDelta {
        ToolCallDelta {
            index,
            id: id.map(str::to_string),
            name: name.map(str::to_string),
            arguments: args.to_string(),
        }
    }

    #[test]
    fn arguments_split_across_many_fragments_are_reassembled() {
        // 真实形状：第一片带 id 和函数名、入参是空串，后面几片只有入参碎片。
        let mut acc = ToolCallAccumulator::default();
        acc.push(frag(0, Some("call_1"), Some("open_video"), ""));
        acc.push(frag(0, None, None, r#"{"vid"#));
        acc.push(frag(0, None, None, r#"eo_id":"#));
        acc.push(frag(0, None, None, r#""abc"}"#));
        let calls = acc.finish();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].id, "call_1");
        assert_eq!(calls[0].name, "open_video");
        assert_eq!(calls[0].arguments, r#"{"video_id":"abc"}"#);
    }

    #[test]
    fn two_interleaved_calls_stay_separate() {
        // 模型一轮可以要求调多个工具，碎片按 index 归属、可以交错到达。
        // 不按 index 分开的话，两份入参会被拼成一坨谁也解析不了的东西。
        let mut acc = ToolCallAccumulator::default();
        acc.push(frag(0, Some("a"), Some("rename"), ""));
        acc.push(frag(1, Some("b"), Some("delete"), ""));
        acc.push(frag(0, None, None, r#"{"to":"#));
        acc.push(frag(1, None, None, r#"{"id":"#));
        acc.push(frag(0, None, None, r#""新名"}"#));
        acc.push(frag(1, None, None, r#""v2"}"#));
        let calls = acc.finish();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].name, "rename");
        assert_eq!(calls[0].arguments, r#"{"to":"新名"}"#);
        assert_eq!(calls[1].name, "delete");
        assert_eq!(calls[1].arguments, r#"{"id":"v2"}"#);
    }

    #[test]
    fn a_name_arriving_after_the_arguments_still_lands() {
        // 服务端不保证 id/name 一定在第一片。按槽位累积、谁先到谁先填，就不怕顺序。
        let mut acc = ToolCallAccumulator::default();
        acc.push(frag(0, None, None, r#"{"q":"x"}"#));
        acc.push(frag(0, Some("late"), Some("search"), ""));
        let calls = acc.finish();
        assert_eq!(calls[0].name, "search");
        assert_eq!(calls[0].id, "late");
        assert_eq!(calls[0].arguments, r#"{"q":"x"}"#);
    }

    #[test]
    fn a_sparse_index_does_not_leave_a_phantom_call() {
        // 只收到 index=2 时要补两个空槽位。空槽位没有名字，不能当成三次调用交出去。
        let mut acc = ToolCallAccumulator::default();
        acc.push(frag(2, Some("c"), Some("only"), "{}"));
        let calls = acc.finish();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "only");
    }

    #[test]
    fn a_call_with_no_arguments_gets_an_empty_object() {
        // 无参工具的服务端经常一个 arguments 字节都不发。空串不是合法 JSON，
        // 执行方会解析失败；给个 {} 让它能正常走。
        let mut acc = ToolCallAccumulator::default();
        acc.push(frag(0, Some("x"), Some("list_courses"), ""));
        assert_eq!(acc.finish()[0].arguments, "{}");
    }

    #[test]
    fn a_missing_id_still_produces_something_pairable() {
        // 结果消息要靠 id 配对，空 id 会让服务端拒收整轮对话。
        let mut acc = ToolCallAccumulator::default();
        acc.push(frag(0, None, Some("f"), "{}"));
        assert!(!acc.finish()[0].id.is_empty());
    }
}

#[cfg(test)]
mod sse_tests {
    use super::take_sse_line;

    #[test]
    fn a_chinese_character_split_across_chunks_survives() {
        // 「好」是 E5 A5 BD 三个字节。网络按 chunk 切，切点落在字符中间是常态；
        // 对每个 chunk 单独 from_utf8_lossy，这里就会变成 `你��`——随机出现的乱码。
        let mut buf: Vec<u8> = Vec::new();
        let full = "data: 你好\n".as_bytes();
        let split = full.len() - 3; // 切在「好」的第一个字节之后
        buf.extend_from_slice(&full[..split]);
        assert_eq!(take_sse_line(&mut buf), None, "半行不该被交出去");
        buf.extend_from_slice(&full[split..]);
        assert_eq!(take_sse_line(&mut buf), Some("data: 你好\n".to_string()));
        assert!(buf.is_empty());
    }

    #[test]
    fn leftovers_stay_in_the_buffer_for_the_next_chunk() {
        let mut buf: Vec<u8> = b"a\nb\nhalf".to_vec();
        assert_eq!(take_sse_line(&mut buf), Some("a\n".to_string()));
        assert_eq!(take_sse_line(&mut buf), Some("b\n".to_string()));
        assert_eq!(take_sse_line(&mut buf), None);
        assert_eq!(buf, b"half");
    }
}

/// 等模型返回，但每隔一小会儿看一眼取消标志；被取消时返回 None。
///
/// 非流式调用只在开始前查一次标志是不够的：`complete` 最长要等到请求超时（10 分钟）
/// 才回得来，用户点了「停止」，界面却还得转上几分钟，而且这期间跑出来的结果照样
/// 会被写库。future 一被丢弃，底层 HTTP 请求随之断开，取消才真正落到网络这一层。
pub async fn complete_or_cancel(
    provider: &Provider,
    req: &ChatRequest,
    cancel: &AtomicBool,
) -> AppResult<Option<String>> {
    Ok(complete_or_cancel_full(provider, req, cancel)
        .await?
        .map(|response| response.content))
}

/// 同上，但把整个响应交出来——带工具调用时正文可能是空的，真正的产出在 tool_calls 里。
pub async fn complete_or_cancel_full(
    provider: &Provider,
    req: &ChatRequest,
    cancel: &AtomicBool,
) -> AppResult<Option<ChatResponse>> {
    if cancel.load(Ordering::SeqCst) {
        return Ok(None);
    }
    let call = provider.complete(req);
    tokio::pin!(call);
    loop {
        tokio::select! {
            finished = &mut call => return finished.map(Some),
            _ = tokio::time::sleep(std::time::Duration::from_millis(200)) => {
                if cancel.load(Ordering::SeqCst) {
                    return Ok(None);
                }
            }
        }
    }
}

/// 一次流式调用的结果。
///
/// 原来只返回正文字符串。带工具之后不够了：模型这一轮可能一个字都没说，
/// 只是要求调几个工具——那时正文是空的，真正的产出全在 `tool_calls` 里。
#[derive(Debug, Clone, Default)]
pub struct StreamOutcome {
    pub content: String,
    pub tool_calls: Vec<ToolCall>,
    /// 端点报的用量。流式下要显式开启 include_usage 才有；没报就是 None，
    /// 与非流式一样按「没报不记」处理，免得把缺失当成零消耗。
    pub usage: Option<Usage>,
}

/// 流式片段：正式回答内容，或推理模型的「思考」内容（不计入最终答案）。
pub enum StreamPiece<'a> {
    Content(&'a str),
    Reasoning(&'a str),
}

#[derive(Debug, Clone, Default)]
pub struct ChatResponse {
    pub content: String,
    /// 模型这一轮要求调的工具。非空时 `content` 通常是空的——它没在说话，在派活。
    pub tool_calls: Vec<ToolCall>,
    /// 服务端报的 token 用量。端点不报就是 None。
    pub usage: Option<Usage>,
    /// 输出撞上了 max_tokens 被截掉（OpenAI `finish_reason: length`、Anthropic
    /// `stop_reason: max_tokens`、Gemini `MAX_TOKENS`、Ollama `done_reason: length`）。
    /// 摘要、笔记、脑图等持久化 Markdown 产物和结构化 JSON 任务都必须检查该标记，
    /// 不应把半截内容当成完整结果覆盖已有产物。
    pub truncated: bool,
}

/// 一次调用的 token 用量。
///
/// 各家字段名不一样，这里收敛成一套：
/// - OpenAI 的命中缓存量在 `usage.prompt_tokens_details.cached_tokens`；
/// - DeepSeek 在 `usage.prompt_cache_hit_tokens`。
///
/// `reasoning_tokens` 单独拿出来，是因为推理模型的思考过程**按输出计费**，而我们
/// 只读正式回答、把它整个丢掉——那部分钱花得有没有道理，得先看得见才谈得上。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Usage {
    pub prompt_tokens: i64,
    /// 输入里命中前缀缓存的部分。
    pub cached_tokens: i64,
    pub completion_tokens: i64,
    /// 计费在输出里、但我们并不使用的思考 token。
    pub reasoning_tokens: i64,
}

/// 统一的 LLM 通道。用 enum 而非 trait，避免引入 async-trait 依赖，
/// 同时让 dyn 派发问题消失（runner 直接持有 &Provider）。
pub enum Provider {
    OpenAi {
        base_url: String,
        api_key: String,
        client: reqwest::Client,
        /// 用户显式设置的输出上限；None = 让模型用自身最大预算。
        max_tokens: Option<u32>,
        /// 允许推理模型先思考（Profile 的「深度思考」，默认关）。
        thinking: bool,
    },
    /// Anthropic Messages API。
    Anthropic {
        base_url: String,
        api_key: String,
        client: reqwest::Client,
        max_tokens: u32,
    },
    /// Google Gemini 原生 API。
    Gemini {
        base_url: String,
        api_key: String,
        client: reqwest::Client,
        max_tokens: Option<u32>,
    },
    /// 本地 Ollama（不需要 Key）。
    Ollama {
        base_url: String,
        client: reqwest::Client,
        max_tokens: Option<u32>,
    },
    /// Azure OpenAI：deployment + api-version。
    Azure {
        endpoint: String,
        api_key: String,
        api_version: String,
        deployment: String,
        client: reqwest::Client,
        max_tokens: Option<u32>,
    },
    /// WorkBuddy 积分（非官方接口，见 [`workbuddy`]）。对话一律流式，非流式调用也是流式拼起来的。
    WorkBuddy {
        /// 对话地址：生产写死官方主机，不取配置里的 base_url（测试换成本机假服务）。
        chat_url: String,
        access_token: String,
        client: reqwest::Client,
        max_tokens: Option<u32>,
    },
    /// ChatGPT 套餐（官方的 Sign in with ChatGPT，见 [`chatgpt`]）。只走 Responses API、恒为流式。
    ChatGpt {
        /// Responses 地址：生产写死 `api.openai.com`，不取配置里的 base_url（测试换成本机假服务）。
        url: String,
        credential: chatgpt::Credential,
        client: reqwest::Client,
    },
    /// Qoder 积分（非官方接口，见 [`qoder`]）。每次请求先把 PAT 换成 job token，再按 COSY 签名发。
    Qoder {
        pat: String,
        region: qoder::Region,
        client: reqwest::Client,
        max_tokens: Option<u32>,
    },
    /// Trae 积分（非官方接口，见 [`trae`]）。会话快照（令牌、机器码）以 JSON 字符串传进来。
    Trae {
        session_json: String,
        client: reqwest::Client,
        max_tokens: Option<u32>,
    },
    /// 本机小模型（安装包自带的 llama-server 跑 Qwen3.5，见 [`local`]）。按需启动，端口每次现找。
    Local { max_tokens: Option<u32> },
    /// 测试 / 离线用：返回预置内容。
    Mock { canned: String },
    /// 测试用：按剧本逐次返回，可以模拟「先要求调工具、再作答」。
    ///
    /// Mock 只会复读一句固定文本，没法驱动工具调用循环——而那个循环恰恰是最需要
    /// 被测的东西（不封顶就是死循环，孤儿消息会让服务端拒收整轮）。
    Scripted {
        steps: std::sync::Mutex<Vec<ChatResponse>>,
    },
    /// 测试用：每次都失败，并记下被调了多少次。
    ///
    /// 「这个错误重试几次」本身就是要被测的行为——余额不足重试三轮还是余额不足，
    /// 只是让用户白等。没有一个会数数的失败端点，就只能断言最终返回了错误，
    /// 而那对「试了一次还是四次」一无所知。
    Failing {
        permanent: bool,
        message: String,
        calls: std::sync::atomic::AtomicUsize,
    },
    /// 测试用：前 `failures` 次调用失败（`permanent` 决定值不值得重试），
    /// 之后按 Scripted 逐次返回剩余步骤。`cancel_on_fail` 在每次失败时置位，
    /// 用来确定性模拟「重试之前用户点了停止」。
    ///
    /// 助手循环的抖动重试需要它：Scripted 只在剧本耗尽时才失败，
    /// 既测不了「失败一次后成功」，也测不了「失败与重试之间被取消」。
    Flaky {
        failures: std::sync::Mutex<usize>,
        permanent: bool,
        message: String,
        steps: std::sync::Mutex<Vec<ChatResponse>>,
        calls: std::sync::atomic::AtomicUsize,
        cancel_on_fail: Option<std::sync::Arc<AtomicBool>>,
    },
}

/// 是不是直连 DeepSeek 官方 API。只认这个主机：经别家（硅基流动、OpenRouter…）转的
/// DeepSeek 模型按那家的价收费，没有官方的峰谷价。
pub fn is_deepseek_official(base_url: &str) -> bool {
    reqwest::Url::parse(base_url.trim())
        .ok()
        .and_then(|url| {
            url.host_str()
                .map(|host| host.eq_ignore_ascii_case("api.deepseek.com"))
        })
        .unwrap_or(false)
}

impl Provider {
    /// 这个端点的调用怎么计价（记用量和花费用）。DeepSeek 的 Anthropic 兼容入口也在官方主机上。
    pub fn billing(&self) -> crate::usage_log::Billing {
        use crate::usage_log::Billing;
        match self {
            Provider::Ollama { .. } | Provider::Local { .. } => Billing::Local,
            // 扣的是 WorkBuddy 积分，不是美元：按目录价算会把同名的 DeepSeek 价算进花费里。
            Provider::WorkBuddy { .. } => Billing::Credits,
            // Qoder 也走账号自带的积分/额度，同样不按目录美元价记花费。
            Provider::Qoder { .. } => Billing::Credits,
            // Trae 同理。
            Provider::Trae { .. } => Billing::Credits,
            // ChatGPT 套餐算在用户的订阅里，不按目录美元价记花费。
            Provider::ChatGpt { .. } => Billing::Credits,
            Provider::OpenAi { base_url, .. } | Provider::Anthropic { base_url, .. }
                if is_deepseek_official(base_url) =>
            {
                Billing::DeepSeek
            }
            _ => Billing::Catalog,
        }
    }

    pub async fn complete(&self, req: &ChatRequest) -> AppResult<ChatResponse> {
        let response = match self {
            Provider::OpenAi {
                base_url,
                api_key,
                client,
                max_tokens,
                thinking,
            } => openai::complete(base_url, api_key, client, req, *max_tokens, *thinking).await?,
            Provider::Anthropic {
                base_url,
                api_key,
                client,
                max_tokens,
            } => anthropic::complete(base_url, api_key, client, req, *max_tokens).await?,
            Provider::Gemini {
                base_url,
                api_key,
                client,
                max_tokens,
            } => gemini::complete(base_url, api_key, client, req, *max_tokens).await?,
            Provider::Ollama {
                base_url,
                client,
                max_tokens,
            } => ollama::complete(base_url, client, req, *max_tokens).await?,
            Provider::Azure {
                endpoint,
                api_key,
                api_version,
                deployment,
                client,
                max_tokens,
            } => {
                openai::complete_at(
                    &azure_chat_url(endpoint, deployment, api_version),
                    openai::Auth::Header("api-key", api_key),
                    client,
                    req,
                    *max_tokens,
                    "Azure OpenAI",
                    false,
                )
                .await?
            }
            Provider::WorkBuddy {
                chat_url,
                access_token,
                client,
                max_tokens,
            } => workbuddy::complete(chat_url, access_token, client, req, *max_tokens).await?,
            Provider::ChatGpt {
                url,
                credential,
                client,
            } => chatgpt::complete(url, credential, client, req).await?,
            Provider::Qoder {
                pat,
                region,
                client,
                max_tokens,
            } => qoder::complete(pat, *region, client, req, *max_tokens).await?,
            Provider::Trae {
                session_json,
                client,
                max_tokens,
            } => trae::complete(session_json, client, req, *max_tokens).await?,
            Provider::Local { max_tokens } => local::complete(req, *max_tokens).await?,
            Provider::Mock { canned } => ChatResponse {
                content: canned.clone(),
                ..ChatResponse::default()
            },
            Provider::Scripted { steps } => {
                let mut steps = steps.lock().unwrap_or_else(|e| e.into_inner());
                if steps.is_empty() {
                    return Err(crate::error::AppError::Other("剧本已用尽".into()));
                }
                steps.remove(0)
            }
            Provider::Failing { .. } => return Err(self.canned_failure()),
            Provider::Flaky { .. } => self.flaky_step()?,
        };
        // 端点报了用量才记。没报就什么都不记——把「没报」当成「零消耗」
        // 会让命中率算出来是假的。
        if let Some(usage) = &response.usage {
            crate::usage_log::record(req.label, &req.model, usage, self.billing());
        }
        Ok(response)
    }

    /// `Flaky` 端点这一次调用：还有失败额度就失败（并置位 `cancel_on_fail`），
    /// 否则按剧本弹出下一步。每次调用都计数——重试是否发生要靠它断言。
    fn flaky_step(&self) -> AppResult<ChatResponse> {
        let Provider::Flaky {
            failures,
            permanent,
            message,
            steps,
            calls,
            cancel_on_fail,
        } = self
        else {
            unreachable!("只有 Flaky 会走到这里");
        };
        calls.fetch_add(1, Ordering::SeqCst);
        let mut remaining = failures.lock().unwrap_or_else(|e| e.into_inner());
        if *remaining > 0 {
            *remaining -= 1;
            if let Some(flag) = cancel_on_fail {
                flag.store(true, Ordering::SeqCst);
            }
            return if *permanent {
                Err(crate::error::AppError::Permanent(message.clone()))
            } else {
                Err(crate::error::AppError::Other(message.clone()))
            };
        }
        let mut steps = steps.lock().unwrap_or_else(|e| e.into_inner());
        if steps.is_empty() {
            Err(crate::error::AppError::Other("剧本已用尽".into()))
        } else {
            Ok(steps.remove(0))
        }
    }

    /// `Failing` 端点这一次的错误，顺带计一次数。
    fn canned_failure(&self) -> crate::error::AppError {
        let Provider::Failing {
            permanent,
            message,
            calls,
        } = self
        else {
            unreachable!("只有 Failing 会走到这里");
        };
        calls.fetch_add(1, Ordering::SeqCst);
        if *permanent {
            crate::error::AppError::Permanent(message.clone())
        } else {
            crate::error::AppError::Other(message.clone())
        }
    }

    /// `Failing` 至今被调用了多少次。
    pub fn call_count(&self) -> usize {
        match self {
            Provider::Failing { calls, .. } | Provider::Flaky { calls, .. } => {
                calls.load(Ordering::SeqCst)
            }
            _ => 0,
        }
    }

    /// 流式补全：每收到一段先查 `cancel`（true 则停止并返回已累积内容），否则调
    /// `on_piece`（Content=正式内容并累积；Reasoning=推理思考，不累积）。返回累积内容全文。
    pub async fn complete_stream(
        &self,
        req: &ChatRequest,
        cancel: &AtomicBool,
        on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    ) -> AppResult<StreamOutcome> {
        let outcome = match self {
            Provider::OpenAi {
                base_url,
                api_key,
                client,
                max_tokens,
                thinking,
            } => {
                openai::complete_stream(
                    base_url,
                    api_key,
                    client,
                    req,
                    cancel,
                    on_piece,
                    *max_tokens,
                    *thinking,
                )
                .await?
            }
            Provider::Anthropic {
                base_url,
                api_key,
                client,
                max_tokens,
            } => {
                anthropic::complete_stream(
                    base_url,
                    api_key,
                    client,
                    req,
                    *max_tokens,
                    cancel,
                    on_piece,
                )
                .await?
            }
            Provider::Gemini {
                base_url,
                api_key,
                client,
                max_tokens,
            } => {
                gemini::complete_stream(
                    base_url,
                    api_key,
                    client,
                    req,
                    *max_tokens,
                    cancel,
                    on_piece,
                )
                .await?
            }
            Provider::Ollama {
                base_url,
                client,
                max_tokens,
            } => {
                ollama::complete_stream(base_url, client, req, cancel, on_piece, *max_tokens)
                    .await?
            }
            Provider::Azure {
                endpoint,
                api_key,
                api_version,
                deployment,
                client,
                max_tokens,
            } => {
                openai::complete_stream_at(
                    &azure_chat_url(endpoint, deployment, api_version),
                    openai::Auth::Header("api-key", api_key),
                    client,
                    req,
                    cancel,
                    on_piece,
                    *max_tokens,
                    "Azure OpenAI",
                    false,
                )
                .await?
            }
            Provider::WorkBuddy {
                chat_url,
                access_token,
                client,
                max_tokens,
            } => {
                workbuddy::complete_stream(
                    chat_url,
                    access_token,
                    client,
                    req,
                    cancel,
                    on_piece,
                    *max_tokens,
                )
                .await?
            }
            Provider::ChatGpt {
                url,
                credential,
                client,
            } => chatgpt::complete_stream(url, credential, client, req, cancel, on_piece).await?,
            Provider::Qoder {
                pat,
                region,
                client,
                max_tokens,
            } => {
                qoder::complete_stream(pat, *region, client, req, cancel, on_piece, *max_tokens)
                    .await?
            }
            Provider::Trae {
                session_json,
                client,
                max_tokens,
            } => {
                trae::complete_stream(session_json, client, req, cancel, on_piece, *max_tokens)
                    .await?
            }
            Provider::Local { max_tokens } => {
                local::complete_stream(req, cancel, on_piece, *max_tokens).await?
            }
            Provider::Scripted { .. } | Provider::Flaky { .. } => {
                // Flaky 与 Scripted 流式行为一致：失败发生在正文吐出之前，
                // 成功时把整条应答一次性发出——重点在「调用会不会失败」，不在逐字。
                let response = self.complete(req).await?;
                on_piece(StreamPiece::Content(&response.content));
                StreamOutcome {
                    content: response.content,
                    tool_calls: response.tool_calls,
                    usage: response.usage,
                }
            }
            Provider::Mock { canned } => {
                let mut acc = String::new();
                // 按空白切成词，逐词回调，模拟流式；每词前查取消。
                for (i, word) in canned.split_whitespace().enumerate() {
                    if cancel.load(Ordering::SeqCst) {
                        break;
                    }
                    let piece = if i == 0 {
                        word.to_string()
                    } else {
                        format!(" {word}")
                    };
                    on_piece(StreamPiece::Content(&piece));
                    acc.push_str(&piece);
                }
                StreamOutcome {
                    content: acc,
                    tool_calls: Vec::new(),
                    usage: None,
                }
            }
            Provider::Failing { .. } => return Err(self.canned_failure()),
        };
        if let Some(usage) = &outcome.usage {
            crate::usage_log::record(req.label, &req.model, usage, self.billing());
        }
        Ok(outcome)
    }

    /// 文本嵌入。OpenAI 兼容端点用 `/embeddings`；
    /// Mock 返回确定性向量（相似文本→相似向量），便于离线单测 RAG。
    /// 给 `documents` 按与 `query` 的相关程度打分（交叉编码器重排）。分数只用来排序。
    pub async fn rerank(
        &self,
        model: &str,
        query: &str,
        documents: &[String],
    ) -> AppResult<Vec<f32>> {
        match self {
            Provider::OpenAi {
                base_url,
                api_key,
                client,
                ..
            } => openai::rerank(base_url, api_key, client, model, query, documents).await,
            Provider::Mock { .. } | Provider::Scripted { .. } | Provider::Flaky { .. } => {
                Ok(documents
                    .iter()
                    .map(|doc| mock_rerank(query, doc))
                    .collect())
            }
            Provider::Failing { .. } => Err(self.canned_failure()),
            _ => Err(crate::error::AppError::Other(
                "这个协议没有重排接口；请选一个 OpenAI 兼容的配置（如硅基流动、Jina）".into(),
            )),
        }
    }

    pub async fn embed(&self, model: &str, inputs: &[String]) -> AppResult<Vec<Vec<f32>>> {
        match self {
            Provider::OpenAi {
                base_url,
                api_key,
                client,
                ..
            } => openai::embed(base_url, api_key, client, model, inputs).await,
            Provider::Azure {
                endpoint,
                api_key,
                api_version,
                client,
                ..
            } => {
                // Azure 的嵌入也按 deployment 走；`model` 参数就是嵌入 deployment 名。
                let url = format!(
                    "{}/openai/deployments/{}/embeddings?api-version={}",
                    endpoint.trim_end_matches('/'),
                    model,
                    api_version
                );
                openai::embed_at(
                    &url,
                    openai::Auth::Header("api-key", api_key),
                    client,
                    model,
                    inputs,
                )
                .await
            }
            Provider::Anthropic { .. }
            | Provider::Gemini { .. }
            | Provider::Ollama { .. }
            | Provider::Local { .. }
            | Provider::Qoder { .. }
            | Provider::Trae { .. }
            | Provider::ChatGpt { .. }
            | Provider::WorkBuddy { .. } => Err(crate::error::AppError::Other(
                "这个协议暂不支持文本嵌入；检索仍会使用关键词回退".into(),
            )),
            Provider::Mock { .. } | Provider::Scripted { .. } | Provider::Flaky { .. } => {
                Ok(inputs.iter().map(|s| mock_embed(s)).collect())
            }
            Provider::Failing { .. } => Err(self.canned_failure()),
        }
    }
}

/// Azure 的对话地址：deployment 决定路由，api-version 决定协议版本。
pub(crate) fn azure_chat_url(endpoint: &str, deployment: &str, api_version: &str) -> String {
    format!(
        "{}/openai/deployments/{}/chat/completions?api-version={}",
        endpoint.trim_end_matches('/'),
        deployment,
        api_version
    )
}

/// 确定性伪嵌入：把文本散列进固定维向量并归一化。仅用于离线测试。
/// 测试用重排分数：文档里出现了多少个提问里的字。
pub fn mock_rerank(query: &str, document: &str) -> f32 {
    query
        .chars()
        .filter(|ch| !ch.is_whitespace() && document.contains(*ch))
        .count() as f32
}

pub fn mock_embed(text: &str) -> Vec<f32> {
    const DIM: usize = 16;
    let mut v = [0f32; DIM];
    for (i, b) in text.bytes().enumerate() {
        v[i % DIM] += b as f32;
    }
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt().max(1e-6);
    v.iter().map(|x| x / norm).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_official_deepseek_host_gets_deepseek_billing() {
        use crate::usage_log::Billing;
        let openai = |base_url: &str| Provider::OpenAi {
            base_url: base_url.into(),
            api_key: String::new(),
            client: reqwest::Client::new(),
            max_tokens: None,
            thinking: false,
        };
        assert_eq!(
            openai("https://api.deepseek.com").billing(),
            Billing::DeepSeek
        );
        assert_eq!(
            openai("https://API.DeepSeek.com/v1/").billing(),
            Billing::DeepSeek
        );
        assert_eq!(
            openai("https://api.siliconflow.cn/v1").billing(),
            Billing::Catalog
        );
        // 主机名里带 deepseek 字样的别家网关不算。
        assert_eq!(
            openai("https://api.deepseek.com.example.org").billing(),
            Billing::Catalog
        );
        assert_eq!(openai("not a url").billing(), Billing::Catalog);
        let anthropic = Provider::Anthropic {
            base_url: "https://api.deepseek.com/anthropic".into(),
            api_key: String::new(),
            client: reqwest::Client::new(),
            max_tokens: 1024,
        };
        assert_eq!(anthropic.billing(), Billing::DeepSeek);
        let ollama = Provider::Ollama {
            base_url: "http://localhost:11434".into(),
            client: reqwest::Client::new(),
            max_tokens: None,
        };
        assert_eq!(ollama.billing(), Billing::Local);
    }

    #[test]
    fn a_stream_without_its_end_event_is_an_error() {
        assert!(ensure_stream_finished(true, false, "Anthropic").is_ok());
        // 用户主动停止：已经吐出来的部分照常返回。
        assert!(ensure_stream_finished(false, true, "Anthropic").is_ok());
        let error = ensure_stream_finished(false, false, "Anthropic").unwrap_err();
        assert!(error.to_string().contains("Anthropic"), "错误要标出协议");
        assert!(error.to_string().contains("不完整"));
    }

    #[test]
    fn azure_url_includes_deployment_and_version() {
        assert_eq!(
            azure_chat_url("https://x.openai.azure.com/", "dep", "2024-10-21"),
            "https://x.openai.azure.com/openai/deployments/dep/chat/completions?api-version=2024-10-21"
        );
    }

    #[tokio::test]
    async fn mock_provider_returns_canned() {
        let provider = Provider::Mock {
            canned: "hello".into(),
        };
        let req = ChatRequest {
            model: "x".into(),
            system: None,
            cacheable_context: None,
            messages: vec![ChatMessage::user("hi")],
            temperature: 0.2,
            tools: Vec::new(),
            label: "test",
        };
        assert_eq!(provider.complete(&req).await.unwrap().content, "hello");
    }

    fn stream_req() -> ChatRequest {
        ChatRequest {
            model: "m".into(),
            system: None,
            cacheable_context: None,
            messages: vec![],
            temperature: 0.2,
            tools: Vec::new(),
            label: "test",
        }
    }

    #[tokio::test]
    async fn mock_complete_stream_emits_chunks_and_accumulates() {
        use std::sync::atomic::AtomicBool;
        let p = Provider::Mock {
            canned: "结论 一 二 三".into(),
        };
        let cancel = AtomicBool::new(false);
        let mut chunks: Vec<String> = Vec::new();
        let full = p
            .complete_stream(&stream_req(), &cancel, &mut |piece| {
                if let StreamPiece::Content(d) = piece {
                    chunks.push(d.to_string());
                }
            })
            .await
            .unwrap();
        assert!(chunks.len() >= 2, "应分多段回调");
        assert_eq!(full.content, chunks.concat());
        assert_eq!(full.content, "结论 一 二 三");
    }

    #[tokio::test]
    async fn mock_complete_stream_stops_on_cancel() {
        use std::sync::atomic::AtomicBool;
        let p = Provider::Mock {
            canned: "a b c d e".into(),
        };
        let cancel = AtomicBool::new(true); // 一开始就取消
        let mut chunks = 0;
        let full = p
            .complete_stream(&stream_req(), &cancel, &mut |_| chunks += 1)
            .await
            .unwrap();
        assert_eq!(chunks, 0, "已取消则不产出");
        assert_eq!(full.content, "");
    }
}

#[cfg(test)]
mod truncation_tests {
    use serde_json::json;

    /// 四家的「撞上输出上限」各有各的写法；认错一家，半截 JSON 就会被当成格式错误去重问。
    #[test]
    fn every_provider_reports_output_cut_off_by_max_tokens() {
        let openai = |reason: &str| {
            super::openai::parse_openai_response(&json!({
                "choices": [{"message": {"content": "[{\"a\":"}, "finish_reason": reason}]
            }))
            .unwrap()
            .truncated
        };
        assert!(openai("length"));
        assert!(!openai("stop"));

        let anthropic = |reason: &str| {
            super::anthropic::parse_response(&json!({
                "content": [{"type": "text", "text": "[{\"a\":"}], "stop_reason": reason
            }))
            .unwrap()
            .truncated
        };
        assert!(anthropic("max_tokens"));
        assert!(!anthropic("end_turn"));

        let gemini = |reason: &str| {
            super::gemini::parse_response(&json!({
                "candidates": [{"content": {"parts": [{"text": "[{\"a\":"}]}, "finishReason": reason}]
            }))
            .unwrap()
            .truncated
        };
        assert!(gemini("MAX_TOKENS"));
        assert!(!gemini("STOP"));

        let ollama = |reason: &str| {
            super::ollama::parse_response(&json!({
                "message": {"role": "assistant", "content": "[{\"a\":"}, "done": true, "done_reason": reason
            }))
            .unwrap()
            .truncated
        };
        assert!(ollama("length"));
        assert!(!ollama("stop"));
    }
}
