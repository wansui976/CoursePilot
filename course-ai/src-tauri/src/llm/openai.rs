use crate::error::{AppError, AppResult};
use crate::llm::{take_sse_line, ChatRequest, ChatResponse, SseEvent, StreamOutcome, StreamPiece};
use futures_util::StreamExt;
use reqwest::header::CONTENT_TYPE;
use serde_json::{json, Value};
use std::error::Error as _;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const STREAM_CANCEL_POLL_INTERVAL: Duration = Duration::from_millis(100);

fn body_snippet(body: &str) -> String {
    const MAX: usize = 500;
    let compact = body.split_whitespace().collect::<Vec<_>>().join(" ");
    compact.chars().take(MAX).collect()
}

/// 把一个非 2xx 应答变成错误，并顺手判定它值不值得重试。
///
/// 4xx 里 408（请求超时）、409（并发冲突）和普通 429（限流）会因为
/// 「等一会儿再来」而改变结果。429 也可能表示账号额度已用尽，这种情况不应重试。
/// 其余 4xx——密钥不对、余额不足、模型名写错、请求体超限——再发一遍还是同一句话。
/// 之所以要区分：上游的退避重试是为网络抖动准备的，拿它去撞一个 402，只会让用户
/// 多等三轮退避，最后拿到一模一样的答复。5xx 归入可重试，服务端故障常常是暂时的。
pub(crate) fn http_error(what: &str, status: reqwest::StatusCode, body: &str) -> AppError {
    // 账号层面的三种状态直接说人话，并且放在最前面。原样甩一段
    // `{"error":{"message":"Insufficient Balance",...}}` 出去，用户得自己去翻译；
    // 而这条消息会一路传到流水线的步骤列表里，那里没有第二次解释的机会。
    // 原始应答仍附在后面——排查时要看的就是它。
    let quota_exhausted =
        status == reqwest::StatusCode::TOO_MANY_REQUESTS && openai_quota_exhausted(body);
    let hint = match status {
        reqwest::StatusCode::PAYMENT_REQUIRED => {
            "大模型账户余额不足：请充值或更换 API Key 后重试。"
        }
        reqwest::StatusCode::UNAUTHORIZED => "API Key 无效或已过期：请到「设置」检查大模型配置。",
        reqwest::StatusCode::FORBIDDEN => {
            "这个 API Key 没有调用该模型的权限：请检查模型名与账号权限。"
        }
        reqwest::StatusCode::NOT_FOUND => {
            "找不到这个接口或模型：Base URL 一般写到 /v1 为止，再核对一下模型名。"
        }
        // 网关、代理常给单次请求设上限（有的只有几 MB），超了直接 413。
        reqwest::StatusCode::PAYLOAD_TOO_LARGE => {
            "这次请求太大，服务拒收：这家接口或中间的代理限制了单次请求的大小，可以少带几张图，或换一个限制宽一些的服务。"
        }
        _ if quota_exhausted => {
            "大模型账户余额或额度已用尽：请充值、提升额度或更换 API Key 后重试。"
        }
        _ => "",
    };
    let detail = format!("{what} {status}: {}", body_snippet(body));
    let text = if hint.is_empty() {
        detail
    } else {
        format!("{hint}（{detail}）")
    };
    let account_failure = matches!(
        status,
        reqwest::StatusCode::UNAUTHORIZED
            | reqwest::StatusCode::PAYMENT_REQUIRED
            | reqwest::StatusCode::FORBIDDEN
    );
    if account_failure || quota_exhausted {
        AppError::account(text)
    } else if status.is_client_error()
        && status != reqwest::StatusCode::TOO_MANY_REQUESTS
        && status != reqwest::StatusCode::REQUEST_TIMEOUT
        && status != reqwest::StatusCode::CONFLICT
    {
        AppError::Permanent(text)
    } else {
        AppError::Other(text)
    }
}

/// OpenAI 把「短时限流」和「账号额度用尽」都放在 HTTP 429 里。
/// 只有应答是 JSON 且错误字段明确时才判成额度问题；网关返回的纯文本 429
/// 无法区分原因，保守地保留重试。
fn openai_quota_exhausted(body: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return false;
    };
    let error = value.get("error").unwrap_or(&value);

    for field in ["code", "type"] {
        if error
            .get(field)
            .and_then(Value::as_str)
            .is_some_and(quota_marker)
        {
            return true;
        }
    }

    error
        .get("message")
        .and_then(Value::as_str)
        .is_some_and(quota_message)
}

fn quota_marker(marker: &str) -> bool {
    let marker = marker.to_ascii_lowercase().replace(['-', ' '], "_");
    marker.contains("insufficient_quota")
        || marker.contains("quota_exhaust")
        || marker.contains("quota_exceed")
        || marker.contains("billing_hard_limit")
        || marker.contains("billing_not_active")
        || marker.contains("insufficient_balance")
        || marker.contains("balance_exhaust")
        || (marker.contains("credit")
            && (marker.contains("insufficient") || marker.contains("exhaust")))
}

fn quota_message(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("exceeded your current quota")
        || lower.contains("insufficient balance")
        || (lower.contains("balance")
            && (lower.contains("exhausted")
                || lower.contains("depleted")
                || lower.contains("too low")))
        || (lower.contains("credit")
            && (lower.contains("exhausted")
                || lower.contains("depleted")
                || lower.contains("insufficient")))
        || message.contains("余额不足")
        || message.contains("余额已用尽")
        || message.contains("额度不足")
        || message.contains("额度已用尽")
        || message.contains("额度已耗尽")
}

pub(crate) fn request_error(error: reqwest::Error) -> AppError {
    // 连接阶段的超时要单独认出来。它和「等生成等了十分钟」是两码事：
    // 连接超时只等了 20 秒，压根没连上服务端，也就谈不上「服务端可能仍在生成」——
    // 照那句话提示，用户会白等，而正确的做法恰恰是立刻重试或去查网络。
    // reqwest 对连接超时同时置位 is_timeout 和 is_connect，所以先判 is_connect。
    if error.is_connect() {
        return AppError::Other(format!(
            "连不上大模型服务（{} 秒内没能建立连接）。检查网络、代理和 Base URL 是否正确。",
            crate::llm::factory::LLM_CONNECT_TIMEOUT.as_secs()
        ));
    }
    if error.is_timeout() {
        return AppError::Other(format!(
            "大模型请求超时（已等待 {} 分钟）。服务端可能仍在生成，请稍后检查，避免立即重复提交。",
            crate::llm::factory::LLM_REQUEST_TIMEOUT.as_secs() / 60
        ));
    }

    let mut message = format!("OpenAI 请求失败: {error}");
    let mut source = error.source();
    while let Some(cause) = source {
        let detail = cause.to_string();
        if !message.ends_with(&detail) {
            message.push_str(": ");
            message.push_str(&detail);
        }
        source = cause.source();
    }
    AppError::Other(message)
}

/// 用户常把完整接口地址（`…/v1/chat/completions`）粘进 Base URL；按原样再拼一遍
/// 就成了 `…/chat/completions/chat/completions`，只能报 404。这些结尾先去掉。
const PASTED_ENDPOINTS: &[&str] = &[
    "/chat/completions",
    "/completions",
    "/responses",
    "/embeddings",
    "/rerank",
    "/models",
];

pub fn normalize_openai_base_url(base_url: &str) -> String {
    let mut trimmed = base_url.trim().trim_end_matches('/');
    // 查询串（`?api-version=…`）留给专门的协议处理，这里只认纯路径。
    if !trimmed.contains('?') {
        for suffix in PASTED_ENDPOINTS {
            let lower = trimmed.to_ascii_lowercase();
            if lower.ends_with(suffix) && trimmed.len() > suffix.len() {
                trimmed = trimmed[..trimmed.len() - suffix.len()].trim_end_matches('/');
                break;
            }
        }
    }
    match reqwest::Url::parse(trimmed) {
        Ok(url) if url.path() == "/" => format!("{trimmed}/v1"),
        // OpenCode 文档给的是总入口（`/inference`、`/inference/go`），OpenAI 格式在下面的 `/openai/v1`。
        Ok(url) if is_opencode(trimmed) && matches!(url.path(), "/inference" | "/inference/go") => {
            format!("{trimmed}/openai/v1")
        }
        _ => trimmed.to_string(),
    }
}

fn parse_json_response(body: &str, content_type: &str) -> AppResult<Value> {
    serde_json::from_str(body).map_err(|error| {
        AppError::Other(format!(
            "OpenAI response is not JSON ({content_type}): {error}. Body: {}",
            body_snippet(body)
        ))
    })
}

/// 把 ChatRequest 转成 OpenAI /chat/completions body。
/// cacheable_context 与 system 合并进首条 system 消息。
/// 注意：cacheable_context（整篇字幕）放在最前面，按任务变化的 system 指令放在其后。
/// DeepSeek/OpenAI 按消息前缀自动缓存，同一视频的多个 AI 任务字幕逐字节相同，
/// 把它当共享前缀，后续任务即可命中缓存（约便宜 4 倍），不再每个任务重算整篇字幕。
pub fn build_openai_body(req: &ChatRequest) -> Value {
    build_openai_body_with(req, None)
}

/// 与 [`build_openai_body`] 相同，但允许调用方显式给一个输出上限。
///
/// 默认不传 max_tokens（让模型用自身最大预算，避免截断长 JSON）；只有 profile 里
/// 明确设置了「单次输出上限」才写进请求体。兼容端点大多认 `max_tokens`。
pub fn build_openai_body_with(req: &ChatRequest, max_tokens: Option<u32>) -> Value {
    let mut messages: Vec<Value> = Vec::new();
    let system = match (&req.system, &req.cacheable_context) {
        (Some(s), Some(c)) => Some(format!("{c}\n\n{s}")),
        (Some(s), None) => Some(s.clone()),
        (None, Some(c)) => Some(c.clone()),
        (None, None) => None,
    };
    if let Some(s) = system {
        messages.push(json!({"role": "system", "content": s}));
    }
    for m in &req.messages {
        messages.push(message_body(m));
    }
    // 默认不发 max_tokens：OpenAI 规范里它可选，省略后模型用自身的最大输出预算，
    // 免得我们写死的上限把长输出（出题/纠错的 JSON）截断。用户显式配置时才写进去。
    let mut body = json!({
        "model": req.model,
        "messages": messages,
        "temperature": crate::llm::round_temperature(req.temperature),
    });
    // 不带工具时连字段都不出现：现有那些任务的请求体保持逐字节不变，
    // 既不影响前缀缓存，也不会让某些兼容端点因为多了个空数组而报错。
    if !req.tools.is_empty() {
        body["tools"] = Value::Array(req.tools.iter().map(tool_body).collect());
    }
    if let Some(max_tokens) = max_tokens {
        body["max_tokens"] = json!(max_tokens);
    }
    body
}

fn tool_body(tool: &crate::llm::ToolSpec) -> Value {
    json!({
        "type": "function",
        "function": {
            "name": tool.name,
            "description": tool.description,
            "parameters": tool.parameters,
        }
    })
}

/// 把一条消息转成请求体里的一项。三种形态：普通文本、模型要求调工具、工具执行结果。
fn message_body(m: &crate::llm::ChatMessage) -> Value {
    if let Some(call_id) = &m.tool_call_id {
        return json!({"role": "tool", "tool_call_id": call_id, "content": m.content});
    }
    if !m.tool_calls.is_empty() {
        // 它顺带说了话就把话发回去；真没说才发 null。
        // 不能发空串——一些端点会当成「助手说了句空话」，下一轮推理跟着跑偏。
        let content = if m.content.is_empty() {
            Value::Null
        } else {
            Value::String(m.content.clone())
        };
        return json!({
            "role": "assistant",
            "content": content,
            "tool_calls": m.tool_calls.iter().map(|c| json!({
                "id": c.id,
                "type": "function",
                "function": {"name": c.name, "arguments": c.arguments},
            })).collect::<Vec<_>>(),
        });
    }
    if !m.images.is_empty() {
        // 带图的提问用 OpenAI 的多段 content：文字一段、每张图一段。
        // 文字为空时不发空的 text 段，有的端点会因此报参数错误。
        let mut parts = Vec::new();
        if !m.content.is_empty() {
            parts.push(json!({"type": "text", "text": m.content}));
        }
        for url in &m.images {
            parts.push(json!({"type": "image_url", "image_url": {"url": url}}));
        }
        return json!({"role": m.role, "content": parts});
    }
    json!({"role": m.role, "content": m.content})
}

pub fn parse_openai_response(v: &Value) -> AppResult<ChatResponse> {
    let message = v
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("message"))
        .ok_or_else(|| AppError::Other(format!("unexpected OpenAI response: {v}")))?;
    let tool_calls = parse_tool_calls(message);
    // 模型决定调工具时 content 是 null——这是**正常**响应，不是格式错误。
    // 原来这里强求 content 必须是字符串，一旦带上工具，第一次调用就会被判成
    // 「unexpected OpenAI response」，而真相是模型正常地要求调工具。
    let content = message.get("content").and_then(|t| t.as_str());
    if content.is_none() && tool_calls.is_empty() {
        return Err(AppError::Other(format!("unexpected OpenAI response: {v}")));
    }
    let finish_reason = v
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("finish_reason"))
        .and_then(Value::as_str);
    Ok(ChatResponse {
        content: content.unwrap_or_default().to_string(),
        tool_calls,
        usage: parse_usage(v),
        truncated: finish_reason == Some("length"),
    })
}

/// 从响应里取 token 用量。各家字段名不一样，认得出哪个算哪个；一个都没有就返回 None
/// ——「端点没报」和「消耗为零」必须分开，否则命中率会被算成假的。
pub fn parse_usage(v: &Value) -> Option<crate::llm::Usage> {
    let usage = v.get("usage")?.as_object()?;
    let num = |value: Option<&Value>| value.and_then(Value::as_i64);
    let nested =
        |group: &str, field: &str| num(usage.get(group).and_then(|inner| inner.get(field)));
    let prompt_tokens = num(usage.get("prompt_tokens"));
    let prompt_cache_hit_tokens = num(usage.get("prompt_cache_hit_tokens"));
    let nested_cached_tokens = nested("prompt_tokens_details", "cached_tokens");
    let completion_tokens = num(usage.get("completion_tokens"));
    let reasoning_tokens = nested("completion_tokens_details", "reasoning_tokens");

    if prompt_tokens.is_none()
        && prompt_cache_hit_tokens.is_none()
        && nested_cached_tokens.is_none()
        && completion_tokens.is_none()
        && reasoning_tokens.is_none()
    {
        return None;
    }

    Some(crate::llm::Usage {
        prompt_tokens: prompt_tokens.unwrap_or(0),
        // DeepSeek 报 prompt_cache_hit_tokens，OpenAI 报 prompt_tokens_details.cached_tokens。
        cached_tokens: prompt_cache_hit_tokens
            .unwrap_or(0)
            .max(nested_cached_tokens.unwrap_or(0)),
        completion_tokens: completion_tokens.unwrap_or(0),
        reasoning_tokens: reasoning_tokens.unwrap_or(0),
    })
}

/// 从一条 assistant 消息里取出工具调用。缺字段的项直接跳过而不是整体报错：
/// 少一次调用最多是这一轮没干成，能让模型重试；整体报错则是把整段对话打断。
fn parse_tool_calls(message: &Value) -> Vec<crate::llm::ToolCall> {
    let Some(items) = message.get("tool_calls").and_then(Value::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let function = item.get("function")?;
            Some(crate::llm::ToolCall {
                id: item.get("id").and_then(Value::as_str)?.to_string(),
                name: function.get("name").and_then(Value::as_str)?.to_string(),
                // 缺 arguments 视为空对象：模型对无参工具经常什么都不给。
                arguments: function
                    .get("arguments")
                    .and_then(Value::as_str)
                    .unwrap_or("{}")
                    .to_string(),
            })
        })
        .collect()
}

/// 请求鉴权方式：OpenAI 用 Bearer，Azure 用 `api-key` 头；本机的小模型服务不鉴权。
#[derive(Clone, Copy)]
pub(crate) enum Auth<'a> {
    Bearer(&'a str),
    Header(&'a str, &'a str),
    None,
}

impl<'a> Auth<'a> {
    fn apply(self, request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match self {
            Auth::Bearer(key) => request.bearer_auth(key),
            Auth::Header(name, value) => request.header(name, value),
            Auth::None => request,
        }
    }
}

/// 这个地址是不是 OpenCode 的推理接口（`https://opencode.ai/inference/...`）。
pub(crate) fn is_opencode(url: &str) -> bool {
    reqwest::Url::parse(url.trim()).is_ok_and(|url| {
        url.host_str()
            .is_some_and(|host| host.eq_ignore_ascii_case("opencode.ai"))
            && url.path().starts_with("/inference")
    })
}

/// OpenCode 要每段对话带一个固定的会话号：它按这个把同一段对话路由到一处、复用提示缓存。
fn with_session(
    request: reqwest::RequestBuilder,
    url: &str,
    req: &ChatRequest,
) -> reqwest::RequestBuilder {
    if is_opencode(url) {
        request.header(
            "x-opencode-session",
            format!("ses_{}", req.conversation_id().simple()),
        )
    } else {
        request
    }
}

pub async fn complete(
    base_url: &str,
    api_key: &str,
    client: &reqwest::Client,
    req: &ChatRequest,
    max_tokens: Option<u32>,
    thinking: bool,
) -> AppResult<ChatResponse> {
    let url = format!("{}/chat/completions", normalize_openai_base_url(base_url));
    let thinking_off = thinking_off(base_url, thinking, req);
    complete_at(
        &url,
        Auth::Bearer(api_key),
        client,
        req,
        max_tokens,
        "OpenAI",
        thinking_off,
    )
    .await
}

/// 这次请求要不要带上「关掉思考」。
///
/// - 只发给 DeepSeek 官方：OpenAI 和多数兼容端点不认识这个参数，会整个请求报 400。
///   DeepSeek 的推理模型不带它就默认先思考，思考按输出价计费。
/// - Profile 没开「深度思考」就关。
/// - 带工具的请求一律关：DeepSeek 思考模式下调工具，后续请求必须把上一轮的
///   `reasoning_content` 原样传回，否则报 400；助手的工具循环不回传它。
pub fn thinking_off(base_url: &str, thinking: bool, req: &ChatRequest) -> bool {
    crate::llm::is_deepseek_official(base_url) && (!thinking || !req.tools.is_empty())
}

/// 非流式请求体。`thinking_off` 时带上 DeepSeek 的 `thinking: {type: disabled}`。
pub fn build_complete_body(
    req: &ChatRequest,
    max_tokens: Option<u32>,
    thinking_off: bool,
) -> Value {
    let mut body = build_openai_body_with(req, max_tokens);
    if thinking_off {
        body["thinking"] = json!({"type": "disabled"});
    }
    body
}

/// 发到指定 URL（Azure 的 deployment 路径也走这里），错误文案用 `label` 标出真实协议。
pub(crate) async fn complete_at(
    url: &str,
    auth: Auth<'_>,
    client: &reqwest::Client,
    req: &ChatRequest,
    max_tokens: Option<u32>,
    label: &str,
    thinking_off: bool,
) -> AppResult<ChatResponse> {
    let body = build_complete_body(req, max_tokens, thinking_off);
    complete_body_at(url, auth, client, req, &body, label).await
}

/// 按写好的请求体发一次非流式请求。本机小模型要在请求体里另加几项（关思考、限定 JSON 形状），走这里。
pub(crate) async fn complete_body_at(
    url: &str,
    auth: Auth<'_>,
    client: &reqwest::Client,
    req: &ChatRequest,
    body: &Value,
    label: &str,
) -> AppResult<ChatResponse> {
    let resp = with_session(auth.apply(client.post(url)), url, req)
        .json(body)
        .send()
        .await
        .map_err(request_error)?;
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("unknown")
        .to_string();
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(http_error(label, status, &body));
    }
    let body = resp.text().await.map_err(request_error)?;
    let v = parse_json_response(&body, &content_type)?;
    parse_openai_response(&v)
}

pub fn build_embeddings_body(model: &str, inputs: &[String]) -> Value {
    json!({ "model": model, "input": inputs })
}

pub fn parse_embeddings_response(v: &Value) -> AppResult<Vec<Vec<f32>>> {
    let data = v
        .get("data")
        .and_then(|d| d.as_array())
        .ok_or_else(|| AppError::Other(format!("unexpected embeddings response: {v}")))?;
    let mut out = Vec::with_capacity(data.len());
    for item in data {
        let vec = item
            .get("embedding")
            .and_then(|e| e.as_array())
            .ok_or_else(|| AppError::Other("embedding item missing 'embedding'".into()))?
            .iter()
            .map(|n| n.as_f64().unwrap_or(0.0) as f32)
            .collect();
        out.push(vec);
    }
    Ok(out)
}

/// 解析重排接口的返回，得到与 `documents` 一一对应的相关性分数。
///
/// 硅基流动 / Jina / Cohere / vLLM / llama.cpp 都是 `results: [{index, relevance_score}]`；
/// 阿里云百炼的原生接口包在 `output.results` 里。没出现在结果里的文档记最低分。
pub fn parse_rerank_response(v: &Value, documents: usize) -> AppResult<Vec<f32>> {
    let results = v
        .get("results")
        .or_else(|| v.get("output").and_then(|output| output.get("results")))
        .and_then(|r| r.as_array())
        .ok_or_else(|| AppError::Other(format!("unexpected rerank response: {v}")))?;
    let mut scores = vec![f32::MIN; documents];
    let mut seen = 0usize;
    for item in results {
        let Some(index) = item.get("index").and_then(|i| i.as_u64()) else {
            continue;
        };
        let Some(score) = item
            .get("relevance_score")
            .or_else(|| item.get("score"))
            .and_then(|s| s.as_f64())
        else {
            continue;
        };
        if let Some(slot) = scores.get_mut(index as usize) {
            *slot = score as f32;
            seen += 1;
        }
    }
    if seen == 0 && documents > 0 {
        return Err(AppError::Other("重排接口没有给出任何分数".into()));
    }
    Ok(scores)
}

/// 调 `{base}/rerank`（硅基流动、Jina、Cohere 等通行的格式）。
pub async fn rerank(
    base_url: &str,
    api_key: &str,
    client: &reqwest::Client,
    model: &str,
    query: &str,
    documents: &[String],
) -> AppResult<Vec<f32>> {
    let url = format!("{}/rerank", normalize_openai_base_url(base_url));
    let resp = Auth::Bearer(api_key)
        .apply(client.post(&url))
        .json(&serde_json::json!({
            "model": model,
            "query": query,
            "documents": documents,
            "top_n": documents.len(),
            "return_documents": false,
        }))
        .send()
        .await
        .map_err(request_error)?;
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("unknown")
        .to_string();
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(http_error("rerank", status, &body));
    }
    let body = resp.text().await.map_err(request_error)?;
    let v = parse_json_response(&body, &content_type)?;
    parse_rerank_response(&v, documents.len())
}

pub async fn embed(
    base_url: &str,
    api_key: &str,
    client: &reqwest::Client,
    model: &str,
    inputs: &[String],
) -> AppResult<Vec<Vec<f32>>> {
    let url = format!("{}/embeddings", normalize_openai_base_url(base_url));
    embed_at(&url, Auth::Bearer(api_key), client, model, inputs).await
}

pub(crate) async fn embed_at(
    url: &str,
    auth: Auth<'_>,
    client: &reqwest::Client,
    model: &str,
    inputs: &[String],
) -> AppResult<Vec<Vec<f32>>> {
    let resp = auth
        .apply(client.post(url))
        .json(&build_embeddings_body(model, inputs))
        .send()
        .await
        .map_err(request_error)?;
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("unknown")
        .to_string();
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(http_error("OpenAI embeddings", status, &body));
    }
    let body = resp.text().await.map_err(request_error)?;
    let v = parse_json_response(&body, &content_type)?;
    parse_embeddings_response(&v)
}

/// 解析一行 OpenAI SSE。content 优先；推理模型（DeepSeek-R1 等）的思考在
/// `delta.reasoning_content`（部分实现叫 `reasoning`），标记为 Reasoning 不计入答案。
pub fn parse_openai_sse_line(line: &str) -> SseEvent {
    let Some(data) = line.strip_prefix("data:").map(str::trim) else {
        return SseEvent::Ignore;
    };
    if data.is_empty() {
        return SseEvent::Ignore;
    }
    if data == "[DONE]" {
        return SseEvent::Finished;
    }
    let Ok(v) = serde_json::from_str::<Value>(data) else {
        return SseEvent::Ignore;
    };
    if let Some(error) = v.get("error") {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("未知错误");
        return SseEvent::Failed(message.to_string());
    }
    // 用量片的 choices 是空数组，放在取 choices 之前判断，否则整片被当作无关内容丢掉。
    // 只认「没有 choice 的」用量片：有的服务在带正文的片上也附 usage，那一片要照常取正文，
    // 用量由 StreamState 另外记（见 chunk_side_signals）。
    let has_choice = v
        .get("choices")
        .and_then(Value::as_array)
        .is_some_and(|choices| !choices.is_empty());
    if !has_choice {
        if let Some(usage) = parse_usage(&v) {
            return SseEvent::Usage(usage);
        }
    }
    let Some(choice) = v.get("choices").and_then(|c| c.get(0)) else {
        return SseEvent::Ignore;
    };
    if let Some(delta) = choice.get("delta") {
        if let Some(content) = delta.get("content").and_then(Value::as_str) {
            if !content.is_empty() {
                return SseEvent::Content(content.to_string());
            }
        }
        for field in ["reasoning_content", "reasoning"] {
            if let Some(r) = delta.get(field).and_then(Value::as_str) {
                if !r.is_empty() {
                    return SseEvent::Reasoning(r.to_string());
                }
            }
        }
        // 工具调用碎片。放在 content/reasoning 之后判断：同一片 delta 里这三者
        // 实际上互斥，但真出现混合时正文优先，免得答案被吞掉。
        if let Some(items) = delta.get("tool_calls").and_then(Value::as_array) {
            // 遍历全部而不是只取第 0 个：一条 delta 里塞多个 index 是允许的，
            // 只读第一个会把其余的静默丢掉——丢掉的那次调用不会报错，只是永远不执行。
            let deltas: Vec<crate::llm::ToolCallDelta> = items
                .iter()
                .map(|item| {
                    let function = item.get("function");
                    crate::llm::ToolCallDelta {
                        // index 缺席时按 0 处理：只有一个调用的服务端有时省略它。
                        index: item.get("index").and_then(Value::as_u64).unwrap_or(0) as usize,
                        id: item
                            .get("id")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                        name: function
                            .and_then(|f| f.get("name"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                        arguments: function
                            .and_then(|f| f.get("arguments"))
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string(),
                    }
                })
                .collect();
            if !deltas.is_empty() {
                return SseEvent::ToolCallDeltas(deltas);
            }
        }
    }
    // 有些 OpenAI 兼容服务不发 [DONE]，但都会在最后一块给出非空 finish_reason。
    // 两者认其一，既能识破「断在半截」，又不会把这些服务全判成失败。
    if choice
        .get("finish_reason")
        .is_some_and(|reason| !reason.is_null())
    {
        return SseEvent::Finished;
    }
    SseEvent::Ignore
}

/// 流式请求体。单独拎出来是为了能被测试直接检查：include_usage 一旦掉了，
/// 流里就不再带用量，而这种缺失不会报错，只会静悄悄不记账。
pub(crate) fn build_streaming_body(req: &ChatRequest, max_tokens: Option<u32>) -> Value {
    let mut body = build_openai_body_with(req, max_tokens);
    body["stream"] = json!(true);
    // 不开这个，流式响应里根本不带 usage——助手改走流式之后 token 账就会凭空消失。
    // 不支持的端点会忽略它，那时与今天一样「没报就不记」。
    body["stream_options"] = json!({ "include_usage": true });
    body
}

// 参数一一对应请求的各个维度（地址、鉴权、取消、回调、上限、思考），包成结构体只是换个地方列。
#[allow(clippy::too_many_arguments)]
pub async fn complete_stream(
    base_url: &str,
    api_key: &str,
    client: &reqwest::Client,
    req: &ChatRequest,
    cancel: &AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    max_tokens: Option<u32>,
    thinking: bool,
) -> AppResult<StreamOutcome> {
    let url = format!("{}/chat/completions", normalize_openai_base_url(base_url));
    let thinking_off = thinking_off(base_url, thinking, req);
    complete_stream_at(
        &url,
        Auth::Bearer(api_key),
        client,
        req,
        cancel,
        on_piece,
        max_tokens,
        "OpenAI",
        thinking_off,
    )
    .await
}

/// 流式请求的 URL/鉴权可替换版本：Azure 的 deployment 地址也走这里。
// 参数一一对应请求的各个维度（地址、鉴权、取消、回调、上限、思考），包成结构体只是换个地方列。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn complete_stream_at(
    url: &str,
    auth: Auth<'_>,
    client: &reqwest::Client,
    req: &ChatRequest,
    cancel: &AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    max_tokens: Option<u32>,
    label: &str,
    thinking_off: bool,
) -> AppResult<StreamOutcome> {
    let mut body = build_streaming_body(req, max_tokens);
    if thinking_off {
        body["thinking"] = json!({"type": "disabled"});
    }
    stream_body_at(url, auth, client, req, &body, cancel, on_piece, label).await
}

/// 按写好的请求体发一次流式请求（见 [`complete_body_at`]）。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn stream_body_at(
    url: &str,
    auth: Auth<'_>,
    client: &reqwest::Client,
    req: &ChatRequest,
    body: &Value,
    cancel: &AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    label: &str,
) -> AppResult<StreamOutcome> {
    let resp = with_session(auth.apply(client.post(url)), url, req)
        .header(CONTENT_TYPE, "application/json")
        // 显式声明接收 SSE：部分 OpenAI 兼容服务/反向代理只有在收到该头时才真正流式，
        // 否则会把整个响应缓冲后一次返回（表现为「答案一次性蹦出、不逐字」）。
        .header(reqwest::header::ACCEPT, "text/event-stream")
        // 阻止中间代理对 SSE 流启用压缩：压缩会让代理缓冲完整响应后再发送，
        // 导致 bytes_stream 一次性收到全文，token 逐字推送失效。
        .header("Accept-Encoding", "identity")
        .json(body)
        .send()
        .await
        .map_err(request_error)?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(http_error(label, status, &text));
    }
    let mut state = StreamState::default();
    let mut stream = resp.bytes_stream();
    loop {
        match next_stream_item_or_cancel(&mut stream, cancel).await {
            StreamWait::Item(chunk) => {
                // 取消可能与网络结果同时到达；沿用原来的优先级，停止优先于解析 chunk/错误。
                if cancel.load(Ordering::SeqCst) {
                    state.canceled = true;
                    break;
                }
                let bytes = chunk.map_err(request_error)?;
                if state.feed(&bytes, cancel, on_piece)? {
                    break;
                }
                // 每个 chunk 处理完后主动 yield，让 Tokio 把累积的 channel.send 投递到前端。
                tokio::task::yield_now().await;
            }
            StreamWait::End => break,
            StreamWait::Canceled => {
                state.canceled = true;
                break;
            }
        }
    }
    state.finish()
}

pub(crate) enum StreamWait<T> {
    Item(T),
    End,
    Canceled,
}

/// 等下一块网络数据时也定期看取消标志。
///
/// 只在拿到 chunk 后检查会漏掉最需要取消的情况：连接已经建立，但服务端一直不再发送数据。
pub(crate) async fn next_stream_item_or_cancel<S>(
    stream: &mut S,
    cancel: &AtomicBool,
) -> StreamWait<S::Item>
where
    S: futures_util::Stream + Unpin,
{
    loop {
        if cancel.load(Ordering::SeqCst) {
            return StreamWait::Canceled;
        }
        tokio::select! {
            item = stream.next() => {
                return match item {
                    Some(item) => StreamWait::Item(item),
                    None => StreamWait::End,
                };
            }
            _ = tokio::time::sleep(STREAM_CANCEL_POLL_INTERVAL) => {}
        }
    }
}

/// SSE 流的状态机，从网络里拆出来单独放。
///
/// 拆出来是为了能测：带工具的流式路径此前**从没跑过**——单元测试只覆盖了单行解析和
/// 碎片累加器，而「一段段字节喂进来、切行、分派、拼装」这层接线是靠真实请求才走得到的。
/// 现在可以直接喂字节。
#[derive(Default)]
pub(crate) struct StreamState {
    acc: String,
    tools: crate::llm::ToolCallAccumulator,
    /// 字节缓冲，不是字符串缓冲：中文字符会被切在 chunk 中间，见 [`take_sse_line`]。
    buf: Vec<u8>,
    finished: bool,
    pub(crate) canceled: bool,
    usage: Option<crate::llm::Usage>,
    /// 结束那一片的 `finish_reason` 是 `length`：输出撞上上限被截掉了。
    /// 流式的调用方（助手）用不上它；拿流式拼出非流式应答时（WorkBuddy）要靠它判断截断。
    truncated: bool,
}

/// 这一行是不是「撞上输出上限」的结束片。先按字面筛一下，绝大多数行不用再解析一遍 JSON。
fn finished_by_length(line: &str) -> bool {
    if !line.contains("length") {
        return false;
    }
    let Some(data) = line.strip_prefix("data:").map(str::trim) else {
        return false;
    };
    serde_json::from_str::<Value>(data)
        .ok()
        .and_then(|v| {
            v.get("choices")?
                .get(0)?
                .get("finish_reason")?
                .as_str()
                .map(|reason| reason == "length")
        })
        .unwrap_or(false)
}

/// 一片里和正文同时出现、`parse_openai_sse_line` 只能返回一个事件所以顾不上的信号：
/// 这一片附带的用量、这一片是不是带着结束原因。
///
/// 有的 OpenAI 兼容服务（vLLM 的持续用量统计、一些网关）在每片或最后一片上同时给正文、
/// usage 和 finish_reason。只返回一个事件的话：要么正文被当成用量片丢掉，要么最后一片带着
/// 正文时结束原因被忽略，服务又不发 [DONE]，整段回答被判成「断在半截」。
fn chunk_side_signals(line: &str) -> (Option<crate::llm::Usage>, bool) {
    if !line.contains("usage") && !line.contains("finish_reason") {
        return (None, false);
    }
    let Some(v) = line
        .strip_prefix("data:")
        .map(str::trim)
        .and_then(|data| serde_json::from_str::<Value>(data).ok())
    else {
        return (None, false);
    };
    let finished = v
        .get("choices")
        .and_then(|choices| choices.get(0))
        .and_then(|choice| choice.get("finish_reason"))
        .is_some_and(|reason| !reason.is_null());
    (parse_usage(&v), finished)
}

impl StreamState {
    /// 吃进一段字节。返回 true 表示该停下了（被取消）。
    pub(crate) fn feed(
        &mut self,
        bytes: &[u8],
        cancel: &AtomicBool,
        on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    ) -> AppResult<bool> {
        self.buf.extend_from_slice(bytes);
        // 按行处理，保留最后一段不完整行到下次。
        while let Some(line) = take_sse_line(&mut self.buf) {
            if cancel.load(Ordering::SeqCst) {
                self.canceled = true;
                return Ok(true);
            }
            if finished_by_length(line.trim_end()) {
                self.truncated = true;
            }
            let (usage, finished) = chunk_side_signals(line.trim_end());
            if let Some(usage) = usage {
                self.usage = Some(usage);
            }
            if finished {
                self.finished = true;
            }
            match parse_openai_sse_line(line.trim_end()) {
                // 推理模型的「思考」内容：流式给前端展示，但不计入最终答案。
                SseEvent::Reasoning(delta) => on_piece(StreamPiece::Reasoning(&delta)),
                SseEvent::Content(delta) => {
                    on_piece(StreamPiece::Content(&delta));
                    self.acc.push_str(&delta);
                }
                SseEvent::ToolCallDeltas(deltas) => {
                    for delta in deltas {
                        self.tools.push(delta);
                    }
                }
                SseEvent::Usage(usage) => self.usage = Some(usage),
                SseEvent::Finished => self.finished = true,
                SseEvent::Failed(message) => {
                    return Err(AppError::Other(format!("OpenAI 流内错误: {message}")))
                }
                SseEvent::Ignore => {}
            }
        }
        Ok(false)
    }

    fn finish(self) -> AppResult<StreamOutcome> {
        self.finish_full().map(|(outcome, _)| outcome)
    }

    /// 同 [`finish`](Self::finish)，另外交出「是不是撞上输出上限被截掉了」。
    pub(crate) fn finish_full(self) -> AppResult<(StreamOutcome, bool)> {
        // 用户主动停止时，已经吐出来的那部分就是他要的，照常返回。
        if !self.finished && !self.canceled {
            return Err(AppError::Other(
                "OpenAI 流在结束标记之前就断了，这次回答不完整".into(),
            ));
        }
        Ok((
            StreamOutcome {
                content: self.acc,
                tool_calls: self.tools.finish(),
                usage: self.usage,
            },
            self.truncated,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::ChatMessage;

    /// 「深度思考」默认关：DeepSeek 官方的请求带 thinking disabled；开了才让它想，
    /// 但带工具的请求照样关（不回传 reasoning_content 会 400）；别家端点一个字节都不变。
    #[test]
    fn thinking_is_off_by_default_and_only_ever_sent_to_deepseek() {
        let plain = ChatRequest::text("deepseek-flash", None, vec![ChatMessage::user("hi")]);
        let with_tools = ChatRequest {
            tools: vec![crate::llm::ToolSpec {
                name: "seek".into(),
                description: "跳转".into(),
                parameters: json!({"type": "object"}),
            }],
            ..plain.clone()
        };
        let deepseek = "https://api.deepseek.com";
        assert!(thinking_off(deepseek, false, &plain));
        assert!(!thinking_off(deepseek, true, &plain));
        assert!(thinking_off(deepseek, true, &with_tools));
        assert!(!thinking_off("https://api.openai.com/v1", false, &plain));
        assert!(!thinking_off(
            "https://api.siliconflow.cn/v1",
            false,
            &plain
        ));

        assert_eq!(
            build_complete_body(&plain, None, true)["thinking"],
            json!({"type": "disabled"})
        );
        assert_eq!(
            build_complete_body(&plain, None, false),
            build_openai_body_with(&plain, None)
        );
    }

    #[test]
    fn account_level_failures_are_not_worth_retrying() {
        for status in [
            reqwest::StatusCode::UNAUTHORIZED,
            reqwest::StatusCode::PAYMENT_REQUIRED,
            reqwest::StatusCode::FORBIDDEN,
        ] {
            let error = http_error("OpenAI", status, "account failure");
            assert!(error.is_permanent(), "{status}");
            assert!(error.is_account_failure(), "{status}");
        }

        // 真实遇到的那一条：余额耗尽。重试三轮还是余额耗尽，只是让用户白等二十多秒。
        let body = r#"{"error":{"message":"Insufficient Balance","type":"unknown_error"}}"#;
        let error = http_error("OpenAI", reqwest::StatusCode::PAYMENT_REQUIRED, body);
        // 说人话的部分在最前面：这条消息会一路传到流水线的步骤列表，那里不会再解释一次。
        let text = error.to_string();
        assert!(text.starts_with("大模型账户余额不足"), "{text}");
        // 原始应答仍要留着——排查时要看的就是它。
        assert!(text.contains("Insufficient Balance"), "{text}");
    }

    #[test]
    fn rate_limits_and_server_faults_stay_retryable() {
        // 这两类等一会儿真的会变。把它们也判成「不必重试」，等于把抖动重试整个废掉。
        for status in [
            reqwest::StatusCode::TOO_MANY_REQUESTS,
            reqwest::StatusCode::REQUEST_TIMEOUT,
            reqwest::StatusCode::INTERNAL_SERVER_ERROR,
            reqwest::StatusCode::BAD_GATEWAY,
            reqwest::StatusCode::SERVICE_UNAVAILABLE,
        ] {
            let error = http_error("OpenAI", status, "busy");
            assert!(!error.is_permanent(), "{status} 应当可重试");
        }
    }

    #[test]
    fn a_429_insufficient_quota_response_is_permanent() {
        let bodies = [
            r#"{"error":{"message":"You exceeded your current quota.","type":"insufficient_quota","code":"insufficient_quota"}}"#,
            r#"{"error":{"message":"Billing rejected","type":"billing_hard_limit_reached"}}"#,
            r#"{"error":{"message":"账户余额不足","type":"api_error"}}"#,
        ];

        for body in bodies {
            let error = http_error("OpenAI", reqwest::StatusCode::TOO_MANY_REQUESTS, body);
            assert!(error.is_permanent(), "{body} 应当是永久错误");
            assert!(error.is_account_failure(), "{body} 应当是账号级错误");
            assert!(error.to_string().starts_with("大模型账户余额或额度已用尽"));
        }
    }

    #[test]
    fn a_429_rate_limit_response_stays_retryable() {
        let body = r#"{"error":{"message":"Rate limit reached for requests","type":"requests","code":"rate_limit_exceeded"}}"#;
        let error = http_error("OpenAI", reqwest::StatusCode::TOO_MANY_REQUESTS, body);
        assert!(!error.is_permanent());
        assert!(!error.is_account_failure());

        // 纯文本可能来自网关，没有足够信息证明是账号额度问题。
        let error = http_error("OpenAI", reqwest::StatusCode::TOO_MANY_REQUESTS, "busy");
        assert!(!error.is_permanent());
    }

    #[test]
    fn a_409_conflict_stays_retryable() {
        let error = http_error("OpenAI", reqwest::StatusCode::CONFLICT, "conflict");
        assert!(!error.is_permanent());
    }

    #[test]
    fn a_bad_request_is_permanent_too() {
        // 模型名写错、请求体超限：同一个请求再发一遍还是同一个 4xx。
        for status in [
            reqwest::StatusCode::BAD_REQUEST,
            reqwest::StatusCode::NOT_FOUND,
        ] {
            let error = http_error("OpenAI", status, "no such model");
            assert!(error.is_permanent(), "{status}");
            assert!(!error.is_account_failure(), "{status}");
        }
    }

    #[test]
    fn a_missing_endpoint_and_an_oversized_request_are_explained() {
        let missing = http_error(
            "OpenAI",
            reqwest::StatusCode::NOT_FOUND,
            "404 page not found",
        );
        assert!(missing.to_string().contains("Base URL"), "{missing}");
        assert!(
            missing.to_string().contains("404 page not found"),
            "{missing}"
        );
        let too_big = http_error(
            "OpenAI",
            reqwest::StatusCode::PAYLOAD_TOO_LARGE,
            "too large",
        );
        assert!(too_big.to_string().contains("请求太大"), "{too_big}");
        assert!(too_big.is_permanent());
    }

    /// 把整段 SSE 按给定大小切块喂进状态机，模拟网络分包。
    fn drive(sse: &str, chunk_size: usize) -> AppResult<StreamOutcome> {
        let cancel = AtomicBool::new(false);
        let mut state = StreamState::default();
        let mut seen = String::new();
        for chunk in sse.as_bytes().chunks(chunk_size) {
            let stop = state.feed(chunk, &cancel, &mut |piece| {
                if let StreamPiece::Content(d) = piece {
                    seen.push_str(d);
                }
            })?;
            if stop {
                break;
            }
        }
        let outcome = state.finish()?;
        assert_eq!(seen, outcome.content, "回调吐出的和累积的必须一致");
        Ok(outcome)
    }

    /// 一段真实形状的流：先说一句话，再分片要求调两个工具，最后 [DONE]。
    const TOOL_STREAM: &str = concat!(
        r#"data: {"choices":[{"delta":{"content":"我先查一下"}}]}"#,
        "\n\n",
        r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"search_content","arguments":""}}]}}]}"#,
        "\n\n",
        r#"data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"c2","function":{"name":"open_video","arguments":""}}]}}]}"#,
        "\n\n",
        r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"query\":\"双曲"}}]}}]}"#,
        "\n\n",
        r#"data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"{\"video_id\":\"v9\"}"}}]}}]}"#,
        "\n\n",
        r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"线\"}"}}]}}]}"#,
        "\n\n",
        r#"data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}"#,
        "\n\n",
        "data: [DONE]\n\n",
    );

    #[test]
    fn a_whole_tool_call_stream_reassembles_however_the_network_splits_it() {
        // 这条路线上从没跑过：此前只测了「单行解析」和「碎片累加器」，
        // 中间那层接线（字节切行 → 分派 → 拼装）是靠真实请求才走得到的。
        // 逐字节喂是最狠的切法：每个多字节汉字、每段 JSON 都会被切开。
        for chunk_size in [1, 3, 7, 64, 4096] {
            let out = drive(TOOL_STREAM, chunk_size).unwrap();
            assert_eq!(out.content, "我先查一下", "chunk={chunk_size} 正文被切坏了");
            assert_eq!(out.tool_calls.len(), 2, "chunk={chunk_size}");
            assert_eq!(out.tool_calls[0].name, "search_content");
            assert_eq!(
                out.tool_calls[0].arguments, r#"{"query":"双曲线"}"#,
                "chunk={chunk_size} 入参跨片没拼对"
            );
            assert_eq!(out.tool_calls[1].name, "open_video");
            assert_eq!(out.tool_calls[1].arguments, r#"{"video_id":"v9"}"#);
        }
    }

    #[test]
    fn a_stream_cut_before_the_end_marker_is_an_error_not_a_short_answer() {
        // 半截回答和完整回答在界面上看不出区别，而它还会被存进笔记和题库。
        let truncated = r#"data: {"choices":[{"delta":{"content":"讲到一半"}}]}"#;
        assert!(drive(truncated, 8).is_err());
    }

    #[test]
    fn canceling_midstream_keeps_what_already_arrived() {
        let cancel = AtomicBool::new(false);
        let mut state = StreamState::default();
        let first = concat!(
            r#"data: {"choices":[{"delta":{"content":"已经收到"}}]}"#,
            "\n\n"
        );
        let mut seen = String::new();
        assert!(!state
            .feed(first.as_bytes(), &cancel, &mut |piece| {
                if let StreamPiece::Content(delta) = piece {
                    seen.push_str(delta);
                }
            })
            .unwrap());

        cancel.store(true, Ordering::SeqCst);
        let stop = state
            .feed(TOOL_STREAM.as_bytes(), &cancel, &mut |_| {})
            .unwrap();
        assert!(stop, "取消要让上层停下");
        // 用户主动停止时，已经吐出来的那部分就是他要的，不该报错。
        let outcome = state.finish().unwrap();
        assert_eq!(seen, "已经收到");
        assert_eq!(outcome.content, "已经收到");
    }

    #[tokio::test]
    async fn cancel_interrupts_a_stream_that_never_produces_another_chunk() {
        let cancel = AtomicBool::new(false);
        let mut stream = futures_util::stream::pending::<()>();

        let result = tokio::time::timeout(Duration::from_secs(1), async {
            let wait = next_stream_item_or_cancel(&mut stream, &cancel);
            let cancel_later = async {
                tokio::time::sleep(Duration::from_millis(10)).await;
                cancel.store(true, Ordering::SeqCst);
            };
            let (result, ()) = tokio::join!(wait, cancel_later);
            result
        })
        .await
        .expect("等待无数据的流也应在取消后很快返回");

        assert!(matches!(result, StreamWait::Canceled));
    }

    #[test]
    fn an_assistant_turn_keeps_what_the_model_said_alongside_its_tool_calls() {
        // 原来一律发 null，等于把模型自己说过的话从它的上下文里抹掉，
        // 下一轮它看不到自己刚才的交代，容易把同一件事再解释一遍。
        let mut req = sample_req();
        req.messages = vec![ChatMessage::tool_calls(
            "我先查一下",
            vec![crate::llm::ToolCall {
                id: "c1".into(),
                name: "probe".into(),
                arguments: "{}".into(),
            }],
        )];
        let body = build_openai_body(&req);
        let turn = &body["messages"][1];
        assert_eq!(turn["content"], "我先查一下");

        // 真没说话时仍然发 null——空串会被一些端点当成「助手说了句空话」。
        req.messages = vec![ChatMessage::tool_calls(
            "",
            vec![crate::llm::ToolCall {
                id: "c1".into(),
                name: "probe".into(),
                arguments: "{}".into(),
            }],
        )];
        assert!(build_openai_body(&req)["messages"][1]["content"].is_null());
    }

    #[test]
    fn a_question_with_images_is_sent_as_multipart_content() {
        let mut req = sample_req();
        req.messages = vec![ChatMessage::user_with_images(
            "这道题怎么做",
            vec![
                "data:image/png;base64,AA==".into(),
                "data:image/jpeg;base64,BB==".into(),
            ],
        )];
        let body = build_openai_body(&req);
        let parts = body["messages"][1]["content"].as_array().unwrap();
        assert_eq!(parts.len(), 3);
        assert_eq!(parts[0], json!({"type": "text", "text": "这道题怎么做"}));
        assert_eq!(parts[1]["type"], "image_url");
        assert_eq!(parts[1]["image_url"]["url"], "data:image/png;base64,AA==");
        assert_eq!(parts[2]["image_url"]["url"], "data:image/jpeg;base64,BB==");

        // 没有文字时不发空 text 段。
        req.messages = vec![ChatMessage::user_with_images(
            "",
            vec!["data:image/png;base64,AA==".into()],
        )];
        let parts = build_openai_body(&req)["messages"][1]["content"].clone();
        assert_eq!(parts.as_array().unwrap().len(), 1);

        // 不带图的提问请求体形状不变：content 仍是字符串。
        req.messages = vec![ChatMessage::user("hi")];
        assert_eq!(build_openai_body(&req)["messages"][1]["content"], "hi");
    }

    #[test]
    fn parses_a_streamed_tool_call_fragment() {
        let first = parse_openai_sse_line(
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"open_video","arguments":""}}]}}]}"#,
        );
        match first {
            SseEvent::ToolCallDeltas(ds) => {
                let d = &ds[0];
                assert_eq!(d.index, 0);
                assert_eq!(d.id.as_deref(), Some("call_1"));
                assert_eq!(d.name.as_deref(), Some("open_video"));
                assert_eq!(d.arguments, "");
            }
            other => panic!("应是工具调用碎片，实际 {other:?}"),
        }

        // 后续碎片只有入参，没有 id / name。
        let more = parse_openai_sse_line(
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"a\":1}"}}]}}]}"#,
        );
        match more {
            SseEvent::ToolCallDeltas(ds) => {
                let d = &ds[0];
                assert!(d.id.is_none() && d.name.is_none());
                assert_eq!(d.arguments, r#"{"a":1}"#);
            }
            other => panic!("应是工具调用碎片，实际 {other:?}"),
        }
    }

    #[test]
    fn two_calls_in_one_delta_are_both_kept() {
        // 同一条 delta 里塞多个 index 是允许的。只读第 0 个的话，第二次调用
        // 不会报错，只是永远不执行——静默少干一件事，最难查。
        let event = parse_openai_sse_line(
            r#"data: {"choices":[{"delta":{"tool_calls":[
                {"index":0,"id":"a","function":{"name":"rename_video","arguments":""}},
                {"index":1,"id":"b","function":{"name":"delete_video","arguments":""}}
            ]}}]}"#,
        );
        match event {
            SseEvent::ToolCallDeltas(ds) => {
                assert_eq!(ds.len(), 2);
                assert_eq!(ds[0].name.as_deref(), Some("rename_video"));
                assert_eq!(ds[1].index, 1);
                assert_eq!(ds[1].id.as_deref(), Some("b"));
            }
            other => panic!("应是两片工具调用，实际 {other:?}"),
        }
    }

    #[test]
    fn a_tool_call_finish_reason_still_counts_as_finished() {
        // 带工具时服务端给的是 finish_reason: "tool_calls"。不认它的话，
        // 这一轮会被当成「流断在半截」而报错——而它其实正常结束了。
        assert_eq!(
            parse_openai_sse_line(
                r#"data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}"#
            ),
            SseEvent::Finished
        );
    }

    #[test]
    fn parses_openai_delta_lines() {
        assert_eq!(
            parse_openai_sse_line(r#"data: {"choices":[{"delta":{"content":"你好"}}]}"#),
            SseEvent::Content("你好".into())
        );
        // 推理模型的思考走 reasoning_content，标记为 Reasoning。
        assert_eq!(
            parse_openai_sse_line(
                r#"data: {"choices":[{"delta":{"reasoning_content":"先想想"}}]}"#
            ),
            SseEvent::Reasoning("先想想".into())
        );
        // 别名 reasoning 也支持。
        assert_eq!(
            parse_openai_sse_line(r#"data: {"choices":[{"delta":{"reasoning":"嗯"}}]}"#),
            SseEvent::Reasoning("嗯".into())
        );
        assert_eq!(parse_openai_sse_line("data: [DONE]"), SseEvent::Finished);
        assert_eq!(parse_openai_sse_line(": comment"), SseEvent::Ignore);
        assert_eq!(parse_openai_sse_line(""), SseEvent::Ignore);
        // role-only delta（无 content）不产出。
        assert_eq!(
            parse_openai_sse_line(r#"data: {"choices":[{"delta":{"role":"assistant"}}]}"#),
            SseEvent::Ignore
        );
    }

    #[test]
    fn a_finish_reason_also_counts_as_a_proper_ending() {
        // 有些 OpenAI 兼容服务不发 [DONE]。只认 [DONE] 会把它们全判成「断在半截」。
        assert_eq!(
            parse_openai_sse_line(r#"data: {"choices":[{"delta":{},"finish_reason":"stop"}]}"#),
            SseEvent::Finished
        );
        // 中途的块 finish_reason 是 null，不算结束。
        assert_eq!(
            parse_openai_sse_line(
                r#"data: {"choices":[{"delta":{"content":"半"},"finish_reason":null}]}"#
            ),
            SseEvent::Content("半".into())
        );
    }

    #[test]
    fn an_in_stream_error_is_not_silently_swallowed() {
        // HTTP 已经 200 了，限流之类的错误改从流里来；当成普通行忽略掉，
        // 用户会收到一个空答案却看不到任何原因。
        assert_eq!(
            parse_openai_sse_line(r#"data: {"error":{"message":"rate limited"}}"#),
            SseEvent::Failed("rate limited".into())
        );
    }

    /// 流式下用量在最后一片单独发来，那一片的 choices 是**空数组**。
    /// 按普通 delta 的路子先取 choices[0] 会直接把整片当无关内容丢掉，
    /// 于是助手改走流式之后 token 账凭空消失——而这种缺失不会报错，只会静悄悄不记。
    #[test]
    fn the_usage_chunk_at_the_end_of_a_stream_is_not_dropped() {
        let line = r#"data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":40,
            "completion_tokens_details":{"reasoning_tokens":25}}}"#;
        match parse_openai_sse_line(line) {
            SseEvent::Usage(usage) => {
                assert_eq!(usage.prompt_tokens, 120);
                assert_eq!(usage.completion_tokens, 40);
                assert_eq!(usage.reasoning_tokens, 25);
            }
            _ => panic!("流末尾的用量片必须被识别出来"),
        }
    }

    /// 有的服务在带正文的片上附 usage，最后一片同时带正文和 finish_reason、也不发 [DONE]。
    /// 正文、用量、结束都不能丢。
    #[test]
    fn content_chunks_that_also_carry_usage_and_finish_reason_keep_everything() {
        let sse = concat!(
            r#"data: {"choices":[{"delta":{"content":"一"}}],"usage":{"prompt_tokens":10,"completion_tokens":1}}"#,
            "\n\n",
            r#"data: {"choices":[{"delta":{"content":"二"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}"#,
            "\n\n",
        );
        for chunk_size in [1, 7, sse.len()] {
            let outcome = drive(sse, chunk_size).expect("最后一片带着结束原因，不算断在半截");
            assert_eq!(outcome.content, "一二");
            let usage = outcome.usage.expect("附在正文片上的用量也要记");
            assert_eq!(usage.completion_tokens, 2);
        }
        // 单看一行：带正文的片照样当正文。
        assert_eq!(
            parse_openai_sse_line(
                r#"data: {"choices":[{"delta":{"content":"一"}}],"usage":{"prompt_tokens":10,"completion_tokens":1}}"#
            ),
            SseEvent::Content("一".into())
        );
    }

    /// 端点只有被显式要求时才在流里带用量。
    #[test]
    fn a_streaming_request_asks_for_usage() {
        let req = ChatRequest {
            model: "m".into(),
            system: None,
            cacheable_context: None,
            messages: vec![ChatMessage::user("你好")],
            temperature: 0.2,
            tools: Vec::new(),
            label: "assistant",
        };
        let body = build_streaming_body(&req, None);
        assert_eq!(body["stream"], serde_json::json!(true));
        assert_eq!(
            body["stream_options"]["include_usage"],
            serde_json::json!(true),
            "不显式要，端点就不会在流里报用量"
        );
    }

    #[test]
    fn usage_is_read_from_whichever_field_the_endpoint_uses() {
        // DeepSeek 报 prompt_cache_hit_tokens。
        let deepseek = serde_json::json!({
            "usage": {"prompt_tokens": 1200, "prompt_cache_hit_tokens": 1088,
                      "prompt_cache_miss_tokens": 112, "completion_tokens": 260}
        });
        let usage = parse_usage(&deepseek).unwrap();
        assert_eq!(usage.prompt_tokens, 1200);
        assert_eq!(usage.cached_tokens, 1088);
        assert_eq!(usage.completion_tokens, 260);

        // OpenAI 把它藏在 prompt_tokens_details 里，思考 token 也另有一处。
        let openai = serde_json::json!({
            "usage": {"prompt_tokens": 1200, "completion_tokens": 900,
                      "prompt_tokens_details": {"cached_tokens": 1024},
                      "completion_tokens_details": {"reasoning_tokens": 700}}
        });
        let usage = parse_usage(&openai).unwrap();
        assert_eq!(usage.cached_tokens, 1024);
        // 思考过程按输出计费，而我们只读正式回答、把它丢掉——这笔钱得单独看得见。
        assert_eq!(usage.reasoning_tokens, 700);
    }

    #[test]
    fn usage_is_none_when_endpoint_reports_nothing() {
        // 「没报用量」和「消耗为零」必须分开：混为一谈的话，一个不报用量的端点会把
        // 命中率稀释成一串漂亮的假数字。
        for response in [
            serde_json::json!({"choices": []}),
            serde_json::json!({"usage": null}),
            serde_json::json!({"usage": {}}),
            serde_json::json!({"usage": {"vendor_tokens": 123}}),
            serde_json::json!({"usage": {"prompt_tokens": "123"}}),
        ] {
            assert!(parse_usage(&response).is_none(), "{response}");
        }

        // 数值 0 是端点明确上报的用量，不能与缺席混为一谈。
        let response = serde_json::json!({"usage": {"completion_tokens": 0}});
        assert_eq!(
            parse_usage(&response).unwrap(),
            crate::llm::Usage::default()
        );
    }

    fn sample_req() -> ChatRequest {
        ChatRequest {
            model: "gpt-4o".into(),
            system: Some("you are helpful".into()),
            cacheable_context: Some("TRANSCRIPT".into()),
            messages: vec![ChatMessage::user("summarize")],
            temperature: 0.3,
            tools: Vec::new(),
            label: "test",
        }
    }

    fn weather_tool() -> crate::llm::ToolSpec {
        crate::llm::ToolSpec {
            name: "get_weather".into(),
            description: "查天气".into(),
            parameters: json!({"type":"object","properties":{"city":{"type":"string"}}}),
        }
    }

    #[test]
    fn no_tools_means_the_field_is_absent_entirely() {
        // 现有那些任务的请求体必须保持逐字节不变：多一个空数组既可能打乱前缀缓存，
        // 也可能让个别兼容端点直接报错。
        let body = build_openai_body(&sample_req());
        assert!(body.get("tools").is_none());
    }

    #[test]
    fn tools_are_sent_in_the_function_wrapper_shape() {
        let mut req = sample_req();
        req.tools = vec![weather_tool()];
        let body = build_openai_body(&req);
        let tools = body["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["type"], "function");
        assert_eq!(tools[0]["function"]["name"], "get_weather");
        assert_eq!(tools[0]["function"]["parameters"]["type"], "object");
    }

    #[test]
    fn a_tool_round_trip_serializes_into_three_turns() {
        let mut req = sample_req();
        req.tools = vec![weather_tool()];
        req.messages = vec![
            ChatMessage::user("北京天气怎么样"),
            ChatMessage::tool_calls(
                "",
                vec![crate::llm::ToolCall {
                    id: "call_1".into(),
                    name: "get_weather".into(),
                    arguments: r#"{"city":"北京"}"#.into(),
                }],
            ),
            ChatMessage::tool_result("call_1", "晴，26 度"),
        ];
        let body = build_openai_body(&req);
        let msgs = body["messages"].as_array().unwrap();
        // system + 三轮
        assert_eq!(msgs.len(), 4);

        // 模型要求调工具的那一轮：content 必须是 null，不是空串——
        // 空串会被某些端点当成「助手说了句空话」，下一轮推理跟着跑偏。
        assert_eq!(msgs[2]["role"], "assistant");
        assert!(msgs[2]["content"].is_null());
        assert_eq!(msgs[2]["tool_calls"][0]["id"], "call_1");
        assert_eq!(
            msgs[2]["tool_calls"][0]["function"]["arguments"],
            r#"{"city":"北京"}"#
        );

        // 结果那一轮要带回同一个 id，否则模型对不上是哪次调用。
        assert_eq!(msgs[3]["role"], "tool");
        assert_eq!(msgs[3]["tool_call_id"], "call_1");
        assert_eq!(msgs[3]["content"], "晴，26 度");
    }

    #[test]
    fn a_tool_call_response_parses_even_though_content_is_null() {
        // 模型决定调工具时 content 就是 null。原来的解析强求它是字符串，
        // 于是带工具的第一次调用必然被判成「响应格式异常」。
        let v: Value = serde_json::from_str(
            r#"{
          "choices":[{"message":{"role":"assistant","content":null,"tool_calls":[
            {"id":"call_1","type":"function",
             "function":{"name":"get_weather","arguments":"{\"city\":\"北京\"}"}}
          ]}}]
        }"#,
        )
        .unwrap();
        let resp = parse_openai_response(&v).unwrap();
        assert_eq!(resp.content, "");
        assert_eq!(resp.tool_calls.len(), 1);
        assert_eq!(resp.tool_calls[0].name, "get_weather");
        assert_eq!(resp.tool_calls[0].arguments, r#"{"city":"北京"}"#);
    }

    #[test]
    fn malformed_tool_arguments_survive_as_text() {
        // 模型给的参数不是合法 JSON 是常事。这里不能报错——报了错用户看到的是
        // 「请求失败」，而真相是模型少写了个引号。原样带出去交给执行方处理。
        let v: Value = serde_json::from_str(
            r#"{
          "choices":[{"message":{"content":null,"tool_calls":[
            {"id":"c1","function":{"name":"f","arguments":"{\"city\": "}}
          ]}}]
        }"#,
        )
        .unwrap();
        let resp = parse_openai_response(&v).unwrap();
        assert_eq!(resp.tool_calls[0].arguments, r#"{"city": "#);
    }

    #[test]
    fn a_plain_answer_still_parses_and_carries_no_tool_calls() {
        let v: Value = serde_json::from_str(
            r#"{"choices":[{"message":{"role":"assistant","content":"你好"}}]}"#,
        )
        .unwrap();
        let resp = parse_openai_response(&v).unwrap();
        assert_eq!(resp.content, "你好");
        assert!(resp.tool_calls.is_empty());
    }

    #[test]
    fn a_response_with_neither_content_nor_tool_calls_is_still_an_error() {
        // 放宽 content 的要求不等于什么都收：真正畸形的响应仍要报出来，
        // 否则会把服务端的异常静默成一个空回答。
        let v: Value =
            serde_json::from_str(r#"{"choices":[{"message":{"role":"assistant"}}]}"#).unwrap();
        assert!(parse_openai_response(&v).is_err());
    }

    #[test]
    fn body_merges_system_and_context() {
        let body = build_openai_body(&sample_req());
        let msgs = body["messages"].as_array().unwrap();
        assert_eq!(msgs[0]["role"], "system");
        let system = msgs[0]["content"].as_str().unwrap();
        assert!(system.contains("TRANSCRIPT"));
        assert!(system.contains("you are helpful"));
        // 可缓存的字幕必须排在按任务变化的指令之前，作为共享前缀供缓存命中。
        assert!(
            system.find("TRANSCRIPT").unwrap() < system.find("you are helpful").unwrap(),
            "cacheable context must precede the task-specific system prompt"
        );
        assert_eq!(msgs[1]["role"], "user");
        assert_eq!(body["model"], "gpt-4o");
    }

    #[test]
    fn body_quantizes_temperature_to_two_decimals_for_strict_servers() {
        // f32 0.1 加宽到 f64 会变成 0.10000000149011612，GLM 等会拒收。
        let mut req = sample_req();
        req.temperature = 0.1;
        let body = build_openai_body(&req);
        let serialized = serde_json::to_string(&body["temperature"]).unwrap();
        assert_eq!(serialized, "0.1");
    }

    #[test]
    fn body_omits_max_tokens_so_model_uses_full_budget() {
        // OpenAI 规范 max_tokens 可选；不发送，避免人为截断长输出。
        let body = build_openai_body(&sample_req());
        assert!(body.get("max_tokens").is_none());
    }

    #[test]
    fn explicit_max_tokens_is_sent_for_both_plain_and_streaming_requests() {
        let req = sample_req();
        assert_eq!(build_openai_body_with(&req, Some(4096))["max_tokens"], 4096);
        assert_eq!(build_streaming_body(&req, Some(2048))["max_tokens"], 2048);
        assert!(build_streaming_body(&req, None).get("max_tokens").is_none());
    }

    #[test]
    fn normalizes_bare_openai_compatible_host_to_v1() {
        assert_eq!(
            normalize_openai_base_url("https://codex.ciii.club"),
            "https://codex.ciii.club/v1"
        );
        assert_eq!(
            normalize_openai_base_url("https://api.openai.com/v1/"),
            "https://api.openai.com/v1"
        );
    }

    #[test]
    fn a_pasted_full_endpoint_is_cut_back_to_the_base() {
        for (pasted, base) in [
            (
                "https://api.deepseek.com/chat/completions",
                "https://api.deepseek.com/v1",
            ),
            (
                "https://api.openai.com/v1/chat/completions/",
                "https://api.openai.com/v1",
            ),
            (
                "https://x.example/v1/Chat/Completions",
                "https://x.example/v1",
            ),
            (
                "https://x.example/api/v3/models",
                "https://x.example/api/v3",
            ),
            (
                "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
                "https://generativelanguage.googleapis.com/v1beta/openai",
            ),
            ("https://x.example/v1/responses", "https://x.example/v1"),
        ] {
            assert_eq!(normalize_openai_base_url(pasted), base, "{pasted}");
        }
        // 带查询串的不动：那是别的协议的写法。
        assert_eq!(
            normalize_openai_base_url("https://x.example/v1/chat/completions?x=1"),
            "https://x.example/v1/chat/completions?x=1"
        );
    }

    #[test]
    fn opencode_root_addresses_point_at_its_openai_api() {
        for (pasted, base) in [
            (
                "https://opencode.ai/inference",
                "https://opencode.ai/inference/openai/v1",
            ),
            (
                "https://opencode.ai/inference/go/",
                "https://opencode.ai/inference/go/openai/v1",
            ),
            (
                "https://opencode.ai/inference/openai/v1/chat/completions",
                "https://opencode.ai/inference/openai/v1",
            ),
        ] {
            assert_eq!(normalize_openai_base_url(pasted), base, "{pasted}");
        }
        assert!(is_opencode(
            "https://opencode.ai/inference/openai/v1/chat/completions"
        ));
        assert!(!is_opencode("https://opencode.ai/docs"));
        assert!(!is_opencode("https://opencode.ai.example.com/inference"));
    }

    #[test]
    fn only_opencode_gets_a_session_header() {
        let req = ChatRequest::text("glm-5.3-flash", None, vec![ChatMessage::user("讲讲")]);
        let client = reqwest::Client::new();
        let header = |url: &str| {
            with_session(client.post(url), url, &req)
                .build()
                .unwrap()
                .headers()
                .get("x-opencode-session")
                .map(|value| value.to_str().unwrap().to_string())
        };
        let session = header("https://opencode.ai/inference/openai/v1/chat/completions").unwrap();
        assert_eq!(session, format!("ses_{}", req.conversation_id().simple()));
        assert_eq!(header("https://api.openai.com/v1/chat/completions"), None);
    }

    #[test]
    fn parse_json_response_reports_html_body() {
        let err = parse_json_response("<!doctype html><html></html>", "text/html").unwrap_err();
        assert!(err.to_string().contains("not JSON"));
        assert!(err.to_string().contains("<!doctype html>"));
    }

    #[test]
    fn parses_choice_content() {
        let v = serde_json::json!({
            "choices": [{"message": {"content": "result text"}}]
        });
        assert_eq!(parse_openai_response(&v).unwrap().content, "result text");
    }

    #[test]
    fn parse_errors_on_bad_shape() {
        assert!(parse_openai_response(&serde_json::json!({"x": 1})).is_err());
    }

    #[test]
    fn builds_and_parses_embeddings() {
        let body = build_embeddings_body("text-embedding-3-small", &["a".into(), "b".into()]);
        assert_eq!(body["input"].as_array().unwrap().len(), 2);
        let v = serde_json::json!({
            "data": [{"embedding": [0.1, 0.2]}, {"embedding": [0.3, 0.4]}]
        });
        let parsed = parse_embeddings_response(&v).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[1], vec![0.3f32, 0.4f32]);
    }
}
