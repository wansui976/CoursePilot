//! Trae CN 的 v5 对话通道（`POST /api/agent/v5/generate`）。
//!
//! **非官方接口。** 2026-12-26 起 Trae CN 对旧的 v3 对话接口（`llm_utils_chat`、
//! `create_agent_task`）返回 4011 `access_rejected [U002]`，而官方 3.4.44 客户端改走
//! v5 通道，同一账号仍能正常对话。这里的请求形状来自社区项目
//! `@magpie-community/opencode-trae-auth`（MIT）对官方客户端抓包的整理：
//!
//! - 请求体是 AES-256-GCM 密封的：客户端内置密钥的前 8 字节与随机 8 字节盐异或，
//!   12 字节 nonce，`x-requested-at`（Unix 秒）作为 AAD，body 是
//!   `base64(nonce ‖ 密文 ‖ 标签)`；盐的 hex 放 `x-request-pin`。
//! - 会话按一段 prompt 发送（system 在最前），工具作为 MCP 服务器 `client` 的延迟工具：
//!   模型先调 `ToolSearch` 取 schema，再调 `DeferExecuteTool` 真正调用；客户端工具
//!   通过带 `context_id` / `history_id_list` 的续轮请求把结果送回。
//! - 版本头必须是客户端认的（3.4.44 / 20261222），且 `agent_type` 要选列出该模型的
//!   入口（`solo_work_lite`、`chat_v3` 等）；`solo_agent` 等入口可能被账号级拒绝。

use super::trae::Session;
use crate::error::{AppError, AppResult};
use crate::llm::{
    ChatRequest, StreamOutcome, StreamPiece, ToolCall, ToolSpec, Usage,
};
use base64::Engine as _;
use chrono::{FixedOffset, Utc};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::sync::atomic::AtomicBool;
use std::time::Duration;
use uuid::Uuid;

pub(crate) const HOST: &str = "https://api5-normal.mchost.guru";
const V5_PATH: &str = "/api/agent/v5/generate";
const V5_CLIENT_VERSION: &str = "3.4.44";
const V5_CLIENT_VERSION_CODE: &str = "20261222";
/// 上传图片用的 v3 客户端版本头（官方 3.4.38）。
const V3_CLIENT_VERSION: &str = "3.4.38";
const V3_CLIENT_VERSION_CODE: &str = "20261124";
const APP_ID: &str = "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8";
const DEVICE_BRAND: &str = "ASUS TUF Gaming A15 FA507RM_FA507RM";
/// 客户端内置的 AES-256 密钥（从官方客户端提取，见上游整理）。
const BASE_KEY: [u8; 32] = [
    0x61, 0x95, 0xf2, 0x4c, 0xa4, 0xd4, 0x30, 0xf8, 0xa4, 0x83, 0x3d, 0xe7, 0xdb, 0x8d, 0xac,
    0x37, 0xd1, 0x48, 0xa0, 0x84, 0xe7, 0x46, 0x4a, 0x35, 0x1f, 0xfa, 0x68, 0x58, 0x5c, 0x16,
    0xb9, 0x55,
];
const TEMPLATE: &str = include_str!("trae_v5_template.json");
const IMAGE_UPLOAD_TIMEOUT: Duration = Duration::from_secs(30);
/// v5 对过长的 prompt 会要求压缩历史并报 4026；压到 180k token 以内（按字符估算）。
const INPUT_TOKEN_BUDGET: usize = 180_000;
const MAX_ROUNDS: usize = 10;
const MAX_THINK_ROUNDS: usize = 3;
const MAX_TOOL_ROUNDS: usize = 2;
const THINK_ON: &str = "Your previous reply ended after reasoning only, before you wrote any answer or made any tool call. Do not start your reasoning over: keep it short and write the answer or make the tool call directly now.";
const UNSEEN_IMAGE: &str = "[an image, which this model can't see]";
const OMITTED: &str = "[Earlier messages were omitted.]";
const CUT_START: &str = "[The start of this message was omitted.]\n";

/// 默认的入口尝试顺序：优先能原生调工具的 `solo_work_lite`，其次 `chat_v3`；
/// `solo_agent` 放最后（部分账号在这个入口上会被直接拒成 4011）。
pub(crate) const DEFAULT_FUNCTIONS: [&str; 7] = [
    "solo_work_lite",
    "chat_v3",
    "solo_agent_lite",
    "solo_coder",
    "builder_v3",
    "builder",
    "solo_agent",
];

/// 记住每个模型最近一次成功的入口（函数），下次先试它。
static WORKING_FUNCTION: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, String>>> =
    std::sync::LazyLock::new(Default::default);

fn working_function(model: &str) -> Option<String> {
    WORKING_FUNCTION
        .lock()
        .ok()
        .and_then(|cache| cache.get(model).cloned())
}

fn remember_function(model: &str, function: &str) {
    if let Ok(mut cache) = WORKING_FUNCTION.lock() {
        cache.insert(model.to_string(), function.to_string());
    }
}

/// 把候选入口排成尝试顺序：记住的成功入口最前，其余按 [`DEFAULT_FUNCTIONS`] 的顺序。
pub(crate) fn order_functions(model: &str, available: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(working) = working_function(model) {
        out.push(working);
    }
    for name in DEFAULT_FUNCTIONS {
        if available.is_empty() || available.iter().any(|item| item == name) {
            if !out.iter().any(|item| item == name) {
                out.push(name.to_string());
            }
        }
    }
    // 目录里出现、但不在默认顺序里的入口也补上。
    for name in available {
        if !out.iter().any(|item| item == name) {
            out.push(name.clone());
        }
    }
    // 目录只把模型列在受限入口（如 solo_agent）时，最后再把其余默认入口试一遍。
    for name in DEFAULT_FUNCTIONS {
        if !out.iter().any(|item| item == name) {
            out.push(name.to_string());
        }
    }
    out
}

// ---------- 密封 ----------

pub(crate) struct Sealed {
    pub body: String,
    pub pin: String,
    pub at: String,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn random_bytes<const N: usize>() -> AppResult<[u8; N]> {
    let mut out = [0u8; N];
    SystemRandom::new()
        .fill(&mut out)
        .map_err(|_| AppError::Other("系统随机数不可用".into()))?;
    Ok(out)
}

fn random_hex<const N: usize>() -> AppResult<String> {
    Ok(hex(&random_bytes::<N>()?))
}

/// 按客户端的方式密封请求体。`salt` / `nonce` / `at` 显式传入是为了单测能对照固定向量。
fn seal_with(plain: &str, salt: [u8; 8], nonce: [u8; 12], at: i64) -> AppResult<Sealed> {
    let mut key = BASE_KEY;
    for (index, byte) in salt.iter().enumerate() {
        key[index] ^= byte;
    }
    let unbound = UnboundKey::new(&AES_256_GCM, &key)
        .map_err(|_| AppError::Other("Trae 请求加密初始化失败".into()))?;
    let key = LessSafeKey::new(unbound);
    let at_text = at.to_string();
    let mut in_out = plain.as_bytes().to_vec();
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce),
        Aad::from(at_text.as_bytes()),
        &mut in_out,
    )
    .map_err(|_| AppError::Other("Trae 请求加密失败".into()))?;
    let mut body = Vec::with_capacity(nonce.len() + in_out.len());
    body.extend_from_slice(&nonce);
    body.extend_from_slice(&in_out);
    Ok(Sealed {
        body: base64::engine::general_purpose::STANDARD.encode(body),
        pin: hex(&salt),
        at: at_text,
    })
}

pub(crate) fn seal(plain: &str) -> AppResult<Sealed> {
    let salt = random_bytes::<8>()?;
    let nonce = random_bytes::<12>()?;
    seal_with(plain, salt, nonce, Utc::now().timestamp())
}

// ---------- 请求头 ----------

fn auth_headers(session: &Session) -> Vec<(String, String)> {
    vec![
        ("Authorization".to_string(), format!("Cloud-IDE-JWT {}", session.access_token)),
        ("x-ide-token".to_string(), session.access_token.clone()),
        ("x-app-id".to_string(), APP_ID.to_string()),
        ("x-device-id".to_string(), session.device_id.clone()),
        ("x-device-brand".to_string(), DEVICE_BRAND.to_string()),
        ("x-device-cpu".to_string(), "Intel".to_string()),
        ("x-device-type".to_string(), "windows".to_string()),
        ("x-machine-id".to_string(), session.machine_id.clone()),
        ("x-os-version".to_string(), "Windows 11 Pro".to_string()),
        ("x-user-region".to_string(), "CN".to_string()),
        ("x-harness".to_string(), "1".to_string()),
        ("x-bridge-transport".to_string(), "aha".to_string()),
        ("x-agent-host-type".to_string(), "0".to_string()),
        ("x-lgw-req-sdk-type".to_string(), "3".to_string()),
    ]
}

fn trace_headers() -> AppResult<Vec<(String, String)>> {
    let trace = random_hex::<16>()?;
    let span = random_hex::<8>()?;
    Ok(vec![
        ("x-custom-trace-id".to_string(), trace.clone()),
        ("traceparent".to_string(), format!("00-{trace}-{span}-01")),
        ("x-flow-traceparent".to_string(), format!("04-{trace}-{span}-01")),
        ("x-request-id".to_string(), format!("req_{}", Uuid::new_v4())),
        ("x-trae-request-id".to_string(), format!("req_{}", random_hex::<12>()?)),
        (
            "x-tt-trace-id".to_string(),
            format!("00-{trace}{span}-{trace}{}-01", &span[..6.min(span.len())]),
        ),
    ])
}

fn v5_headers(session: &Session, sealed: &Sealed) -> AppResult<Vec<(String, String)>> {
    let mut headers = vec![
        ("Content-Type".to_string(), "application/json".to_string()),
        ("Accept".to_string(), "*/*".to_string()),
        ("User-Agent".to_string(), "TraeClient/TTNet".to_string()),
        ("app-version".to_string(), V5_CLIENT_VERSION.to_string()),
        ("package-type".to_string(), "stable_cn".to_string()),
        ("x-app-version".to_string(), V5_CLIENT_VERSION.to_string()),
        ("x-app-version-code".to_string(), V5_CLIENT_VERSION_CODE.to_string()),
        ("x-ide-version".to_string(), V5_CLIENT_VERSION.to_string()),
        ("x-ide-version-code".to_string(), V5_CLIENT_VERSION_CODE.to_string()),
        ("x-ide-version-type".to_string(), "stable".to_string()),
        ("x-trae-exec-review-capability".to_string(), "exec_review_v1".to_string()),
        ("x-lscbd-aid".to_string(), "787976".to_string()),
        ("x-ss-dp".to_string(), "787976".to_string()),
        ("x-lscbd-platform".to_string(), "windows".to_string()),
        ("x-ahanet-timeout".to_string(), "86400".to_string()),
        (
            "referer".to_string(),
            "https://trae-api-cn.mchost.guru/api/agent/v5/generate".to_string(),
        ),
        ("x-request-pin".to_string(), sealed.pin.clone()),
        ("x-requested-at".to_string(), sealed.at.clone()),
        (
            "x-requested-at-ms".to_string(),
            Utc::now().timestamp_millis().to_string(),
        ),
    ];
    headers.extend(auth_headers(session));
    headers.extend(trace_headers()?);
    Ok(headers)
}

fn upload_headers(session: &Session) -> AppResult<Vec<(String, String)>> {
    let mut headers = vec![
        ("Content-Type".to_string(), "application/json".to_string()),
        ("Accept".to_string(), "application/json".to_string()),
        ("User-Agent".to_string(), "TraeClient/TTNet".to_string()),
        ("App-Version".to_string(), V3_CLIENT_VERSION.to_string()),
        ("X-App-Version".to_string(), V3_CLIENT_VERSION.to_string()),
        ("X-Ide-Version".to_string(), V3_CLIENT_VERSION.to_string()),
        ("X-Ide-Version-Code".to_string(), V3_CLIENT_VERSION_CODE.to_string()),
        ("X-App-Version-Code".to_string(), V3_CLIENT_VERSION_CODE.to_string()),
        ("X-Ide-Version-Type".to_string(), "stable".to_string()),
        ("X-Plugin-Channel".to_string(), "stable_cn".to_string()),
        ("Package-Type".to_string(), "stable_cn".to_string()),
        ("Request-Traffic-Type".to_string(), "prod".to_string()),
    ];
    headers.extend(auth_headers(session));
    if !session.uid.trim().is_empty() {
        headers.push(("X-Uid".to_string(), session.uid.clone()));
    }
    headers.extend(trace_headers()?);
    Ok(headers)
}

// ---------- 对话转 prompt ----------

#[derive(Debug, Clone, Default)]
struct Flattened {
    system: String,
    /// 对话块（尚未按预算裁剪）；图片占位标记已写入。
    blocks: Vec<String>,
    /// 需要上传的 data URL 图片，按 `[Image #N]` 的顺序。
    images: Vec<String>,
}

fn is_supported_image(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("data:image/png;")
        || lower.starts_with("data:image/jpeg;")
        || lower.starts_with("data:image/jpg;")
        || lower.starts_with("data:image/webp;")
        || lower.starts_with("data:image/gif;")
}

/// 把对话摊平成一段 prompt。`sees` 为 false 时图片一律换成模型看不懂的占位说明。
fn flatten(req: &ChatRequest, sees: bool) -> Flattened {
    let mut system_parts: Vec<String> = Vec::new();
    if let Some(system) = crate::llm::trae::system_prompt(req) {
        if !system.trim().is_empty() {
            system_parts.push(system);
        }
    }
    let mut names: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for message in &req.messages {
        for call in &message.tool_calls {
            if !call.id.is_empty() && !call.name.is_empty() {
                names.insert(call.id.clone(), call.name.clone());
            }
        }
    }
    let mut images = Vec::new();
    let mut blocks = Vec::new();
    for message in &req.messages {
        let role = message.role.to_ascii_lowercase();
        if role == "system" || role == "developer" {
            let text = message.content.trim();
            if !text.is_empty() {
                system_parts.push(text.to_string());
            }
            continue;
        }
        if role == "user" {
            let mut text = message.content.trim().to_string();
            for image in &message.images {
                let marker = if sees && is_supported_image(image) {
                    images.push(image.clone());
                    format!("[Image #{}]", images.len())
                } else {
                    UNSEEN_IMAGE.to_string()
                };
                if text.is_empty() {
                    text = marker;
                } else {
                    text.push('\n');
                    text.push_str(&marker);
                }
            }
            blocks.push(format!("User: {text}"));
            continue;
        }
        if role == "assistant" {
            let mut out = if message.content.trim().is_empty() {
                "Assistant:".to_string()
            } else {
                format!("Assistant: {}", message.content.trim())
            };
            for call in &message.tool_calls {
                out.push_str(&format!(
                    "\n[Assistant called tool {} (call_id={}) with arguments: {}]",
                    call.name, call.id, call.arguments
                ));
            }
            blocks.push(out);
            continue;
        }
        if role == "tool" || role == "function" {
            let id = message.tool_call_id.clone().unwrap_or_default();
            let name = names.get(&id).cloned().unwrap_or_default();
            let label = if name.is_empty() {
                format!("Tool result (call_id={id}):")
            } else {
                format!("Tool result (call_id={id}, name={name}):")
            };
            blocks.push(format!("{label}\n{}", message.content.trim()));
            continue;
        }
        blocks.push(format!("{role}: {}", message.content.trim()));
    }
    Flattened {
        system: system_parts.join("\n\n"),
        blocks,
        images,
    }
}

fn char_cost(ch: char) -> f32 {
    let code = ch as u32;
    if (0x2e80..=0x9fff).contains(&code)
        || (0xf900..=0xfaff).contains(&code)
        || (0xfe30..=0xfe4f).contains(&code)
        || (0xff00..=0xffef).contains(&code)
    {
        0.6
    } else {
        0.4
    }
}

fn token_cost(text: &str) -> usize {
    let sum: f32 = text.chars().map(char_cost).sum();
    sum.ceil() as usize
}

fn tail_within(text: &str, budget: usize) -> String {
    let mut used = 0usize;
    let mut start = text.len();
    for (index, ch) in text.char_indices().rev() {
        let cost = (char_cost(ch) as f32).ceil() as usize;
        if used + cost > budget {
            break;
        }
        used += cost;
        start = index;
    }
    text[start..].to_string()
}

/// 把 system 和对话块拼成一段 prompt，超出预算时丢掉最早的轮次、再不行截断。
fn fit_prompt(system: &str, blocks: &[String], budget: usize) -> String {
    let join = |system: &str, blocks: &[String]| -> String {
        let mut parts: Vec<&str> = Vec::new();
        if !system.is_empty() {
            parts.push(system);
        }
        for block in blocks {
            parts.push(block);
        }
        parts.join("\n\n")
    };
    let all = join(system, blocks);
    if token_cost(&all) <= budget {
        return all;
    }
    let system_owned = system.to_string();
    let system_cost = token_cost(&system_owned);
    let mut kept: Vec<String> = Vec::new();
    let mut left = budget.saturating_sub(system_cost + 20);
    for block in blocks.iter().rev() {
        let cost = token_cost(block) + 2;
        if cost > left {
            break;
        }
        left -= cost;
        kept.push(block.clone());
    }
    kept.reverse();
    let mut out = kept.clone();
    if kept.len() < blocks.len() {
        out.insert(0, OMITTED.to_string());
    }
    let mut text = join(&system_owned, &out);
    if token_cost(&text) <= budget {
        return text;
    }
    let remaining = budget.saturating_sub(system_cost + 40);
    if !system_owned.is_empty() && system_cost <= budget / 2 {
        let tail = tail_within(&join("", &out), remaining);
        text = format!("{system_owned}\n\n{CUT_START}{tail}");
    } else {
        text = format!("{CUT_START}{}", tail_within(&text, budget.saturating_sub(20)));
    }
    text
}

// ---------- 工具 ----------

fn tool_rule(tools: &[ToolSpec]) -> String {
    let first = tools.first();
    let name = first
        .map(|tool| tool.name.trim())
        .filter(|name| !name.is_empty())
        .unwrap_or("ToolName");
    let prop = first
        .and_then(|tool| tool.parameters.get("properties"))
        .and_then(Value::as_object)
        .and_then(|properties| properties.keys().next().cloned());
    let params = match prop {
        Some(prop) => format!("{{\"{prop}\":\"...\"}}"),
        None => "{...}".to_string(),
    };
    [
        String::new(),
        String::new(),
        "[Tool use in this session]".to_string(),
        "The tools of this session are loaded on demand: to use any tool you call ToolSearch first and then DeferExecuteTool, in exactly this form:".to_string(),
        "1. ToolSearch({\"tool_names\":[\"<ToolName>\"]})".to_string(),
        "2. DeferExecuteTool({\"toolName\":\"<ToolName>\",\"params\":{<arguments of the tool>}})".to_string(),
        format!(
            "Example: for the tool named {name}, call ToolSearch({{\"tool_names\":[\"{name}\"]}}) and then DeferExecuteTool({{\"toolName\":\"{name}\",\"params\":{params}}})."
        ),
        "Every tool call goes through ToolSearch first and then DeferExecuteTool, even when the conversation above shows earlier tool calls in another form. Never write a tool call as plain text, and never end your turn with only a description of what you intend to do. If the task needs a tool, finish this turn with the DeferExecuteTool call.".to_string(),
    ]
    .join("\n")
}

fn schema_text(tool: &ToolSpec) -> String {
    let schema = match &tool.parameters {
        Value::String(text) => text.clone(),
        other => serde_json::to_string_pretty(other).unwrap_or_else(|_| "{}".to_string()),
    };
    format!(
        "## {}\n{}\n\nParameters:\n```json\n{}\n```",
        tool.name, tool.description, schema
    )
}

fn normalize_name(name: &str) -> String {
    name.chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .flat_map(|ch| ch.to_lowercase())
        .collect()
}

/// 把模型写的工具名对回客户端声明的工具。`loose` 用于 ToolSearch 的模糊匹配。
fn resolve_declared<'a>(tools: &'a [ToolSpec], raw: &str, loose: bool) -> Option<&'a ToolSpec> {
    let key = raw.trim();
    if key.is_empty() {
        return None;
    }
    if let Some(tool) = tools.iter().find(|tool| tool.name == key) {
        return Some(tool);
    }
    let lower = key.to_ascii_lowercase();
    if let Some(tool) = tools
        .iter()
        .find(|tool| tool.name.to_ascii_lowercase() == lower)
    {
        return Some(tool);
    }
    let normalized = normalize_name(key);
    if !normalized.is_empty() {
        if let Some(tool) = tools
            .iter()
            .find(|tool| normalize_name(&tool.name) == normalized)
        {
            return Some(tool);
        }
    }
    if loose && normalized.len() >= 2 {
        let near: Vec<&ToolSpec> = tools
            .iter()
            .filter(|tool| {
                let name = normalize_name(&tool.name);
                !name.is_empty() && (name.contains(&normalized) || normalized.contains(&name))
            })
            .collect();
        if near.len() == 1 {
            return Some(near[0]);
        }
    }
    None
}

fn tool_search_text(names: &[String], tools: &[ToolSpec]) -> String {
    let mut items: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for name in names {
        if let Some(tool) = resolve_declared(tools, name, true) {
            if seen.insert(tool.name.clone()) {
                items.push(schema_text(tool));
            }
        }
    }
    if items.is_empty() {
        for tool in tools.iter().take(40) {
            items.push(schema_text(tool));
        }
    }
    if items.is_empty() {
        return "No tools are available to this client.".to_string();
    }
    format!(
        "Found {} tool(s). Use DeferExecuteTool to invoke them.\n\n{}",
        items.len(),
        items.join("\n\n")
    )
}

// ---------- 请求体 ----------

fn beijing_clock() -> (String, String) {
    let offset = FixedOffset::east_opt(8 * 3600).expect("valid offset");
    let now = Utc::now().with_timezone(&offset);
    let date = now.format("%Y-%m-%d").to_string();
    let stamp = format!("{}, {}", now.format("%Y%m%d %H:%M:%S"), now.format("%A"));
    (date, stamp)
}

fn build_task_body(
    req: &ChatRequest,
    session: &Session,
    model: &str,
    function: &str,
    flat: &Flattened,
    image_ids: &[String],
) -> AppResult<Value> {
    let mut task: Value = serde_json::from_str(TEMPLATE)
        .map_err(|error| AppError::Other(format!("Trae v5 模板解析失败：{error}")))?;
    let user_message_id = random_hex::<12>()?;
    let conversation_id = Uuid::new_v4().simple().to_string();
    let agent_run_id = format!("arun_{}", random_hex::<10>()?);
    task["turn"]["user_message_id"] = json!(user_message_id);
    task["turn"]["conversation_id"] = json!(conversation_id);
    task["turn"]["agent_run_id"] = json!(agent_run_id);

    let agent = &mut task["run_context"]["agent"];
    agent["model_name"] = json!(model);
    agent["config_name"] = json!(model);
    agent["agent_type"] = json!(function);
    agent["agent_id"] = json!(function);
    agent["function"] = json!(function);
    agent["agent_name"] = json!(if function == "solo_agent" { "Agent" } else { function });

    task["options"]["reasoning_effort_level"] = json!("high");

    // prompt：system 在前，工具说明附在末尾（有工具时）。
    let tools_cost = if req.tools.is_empty() {
        0
    } else {
        let mut raw = 0usize;
        for tool in &req.tools {
            raw += tool.name.len() + tool.description.len();
            raw += match &tool.parameters {
                Value::String(text) => text.len(),
                other => other.to_string().len(),
            };
            raw += 64;
        }
        (raw as f32 * 0.35).ceil() as usize
    };
    let budget = (INPUT_TOKEN_BUDGET - tools_cost - 200).max(INPUT_TOKEN_BUDGET / 4);
    let mut prompt = fit_prompt(&flat.system, &flat.blocks, budget);
    if !req.tools.is_empty() {
        prompt.push_str(&tool_rule(&req.tools));
    }
    if prompt.trim().is_empty() {
        return Err(AppError::Other("没有可发给 Trae 的内容".into()));
    }

    let mut messages = vec![json!({"type": "text", "text_content": prompt})];
    for image_id in image_ids {
        messages.push(json!({"type": "image", "image_id": image_id}));
    }
    let user_message = &mut task["input"]["user_message"];
    user_message["messages"] = Value::Array(messages);
    user_message["skill_list_changed"] = json!(false);
    user_message["materials"]["chat_memory_context"] = json!({
        "user_profile": null,
        "project_memory": null,
        "recent_topics": [],
    });
    user_message["materials"]["session_initial_items"] = Value::Null;
    task["history_id_list"] = json!([]);

    let unique_user_id = if session.device_id.trim().is_empty() {
        session.uid.clone()
    } else {
        session.device_id.clone()
    };
    let (date, stamp) = beijing_clock();
    let external_memory = serde_json::to_string(&json!({
        "schemaVersion": 1,
        "requestId": user_message_id,
        "settingsRevision": 0,
        "enabled": false,
        "status": "disabled",
        "text": "",
    }))?;
    let rc = &mut task["run_context"]["base_render_context"]["render_context"];
    let mut variables: Value = rc["variables"]
        .as_str()
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .unwrap_or_else(|| json!({}));
    if let Some(object) = variables.as_object_mut() {
        object.insert("input".into(), json!(prompt));
        object.insert("raw_input".into(), json!(prompt));
        object.insert("conversation_name".into(), json!("New chat"));
        object.insert("date".into(), json!(date));
        object.insert("current_time".into(), json!(stamp));
        object.insert("unique_user_id".into(), json!(unique_user_id));
        object.insert("external_memory_context".into(), json!(external_memory));
        for key in [
            "workspace_folder",
            "workspace_folders",
            "workspace_path",
            "workspace_id",
            "project_name",
            "project_id_for_chat_memory",
            "project_chat_memory_folder",
            "chat_memory_folder",
            "user_data_dir",
            "upload_dir",
            "global_rule",
            "workspace_rule",
            "environment_context",
            "runtime_environment_context",
        ] {
            object.insert(key.into(), json!(""));
        }
        object.insert("home_dir".into(), json!("/root"));
    }
    rc["variables"] = json!(variables.to_string());

    let capabilities = &mut task["run_context"]["capabilities"];
    if req.tools.is_empty() {
        capabilities["available_tool_list"] = json!([]);
        capabilities["mcp_tool_names"] = json!({});
        capabilities["mcp_tools"] = json!([]);
    } else {
        let names: Vec<String> = req.tools.iter().map(|tool| tool.name.clone()).collect();
        let tools: Vec<Value> = req
            .tools
            .iter()
            .map(|tool| {
                let schema = match &tool.parameters {
                    Value::String(text) => text.clone(),
                    other => other.to_string(),
                };
                json!({
                    "name": tool.name,
                    "label": null,
                    "full_label": tool.name,
                    "description": tool.description,
                    "input_schema": schema,
                })
            })
            .collect();
        capabilities["available_tool_list"] = json!(["ToolSearch", "DeferExecuteTool"]);
        capabilities["mcp_tool_names"] = json!({"client": names});
        capabilities["mcp_tools"] = json!([{
            "server_name": "client",
            "server_label": null,
            "description": null,
            "defer_loading_server_name": "client",
            "tools": tools,
        }]);
    }
    Ok(task)
}

fn continuation_payload(task: &Value, context_id: &str, history: &[String], input: Value) -> Value {
    json!({
        "context_id": context_id,
        "history_id_list": history,
        "input": input,
        "turn_context": task["turn_context"].clone(),
        "options": task["options"].clone(),
        "render_state": task["render_state"].clone(),
        "turn": task["turn"].clone(),
        "biz_context": task["biz_context"].clone(),
        "compaction_capabilities": task["compaction_capabilities"].clone(),
        "output_length_recovery_supported": true,
        "trustlayer_context": {},
    })
}

fn follow_up_input(text: &str) -> Value {
    json!({
        "user_message": {
            "messages": [{"type": "text", "text_content": text}],
        }
    })
}

// ---------- 流解析 ----------

#[derive(Debug, Clone, Default)]
struct PendingCall {
    key: String,
    id: String,
    name: String,
    pieces: Vec<String>,
}

#[derive(Debug, Clone)]
struct ParsedCall {
    id: String,
    name: String,
    args: Value,
}

fn merge_value_object(dst: &mut Map<String, Value>, src: Map<String, Value>) {
    for (key, value) in src {
        match (dst.get_mut(&key), value) {
            (Some(Value::String(current)), Value::String(piece)) => {
                if current.is_empty() || piece.starts_with(current.as_str()) {
                    *current = piece;
                } else {
                    current.push_str(&piece);
                }
            }
            (Some(Value::Object(current)), Value::Object(piece)) => {
                merge_value_object(current, piece);
            }
            (_, value) => {
                dst.insert(key, value);
            }
        }
    }
}

fn merge_args(pieces: &[String]) -> Value {
    if pieces.is_empty() {
        return json!({});
    }
    let joined = pieces.join("");
    if let Ok(Value::Object(object)) = serde_json::from_str::<Value>(&joined) {
        return Value::Object(object);
    }
    let mut out = Map::new();
    for piece in pieces {
        if let Ok(Value::Object(object)) = serde_json::from_str::<Value>(piece) {
            merge_value_object(&mut out, object);
        }
    }
    Value::Object(out)
}

fn merge_usage(acc: &mut Option<Usage>, next: Option<Usage>) {
    let Some(usage) = next else { return };
    match acc {
        Some(current) => {
            current.completion_tokens += usage.completion_tokens;
            current.reasoning_tokens += usage.reasoning_tokens;
            current.cached_tokens = current.cached_tokens.max(usage.cached_tokens);
            if current.prompt_tokens == 0 {
                current.prompt_tokens = usage.prompt_tokens;
            }
        }
        None => *acc = Some(usage),
    }
}

#[derive(Default)]
struct RoundState {
    buf: Vec<u8>,
    event: String,
    data: Vec<String>,
    content: String,
    reasoned: bool,
    said_text: bool,
    calls: Vec<PendingCall>,
    usage: Option<Usage>,
    context_id: String,
    history: Vec<String>,
    rejected: Vec<String>,
    finish: String,
    status: String,
    error: Option<(String, String)>,
    completed: bool,
}

impl RoundState {
    fn feed(
        &mut self,
        bytes: &[u8],
        on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    ) -> AppResult<bool> {
        self.buf.extend_from_slice(bytes);
        while let Some(line) = crate::llm::take_sse_line(&mut self.buf) {
            let line = line.trim_end_matches(['\r', '\n']);
            if line.is_empty() {
                if !self.data.is_empty() {
                    let event = std::mem::take(&mut self.event);
                    let data = std::mem::take(&mut self.data).join("\n");
                    if self.dispatch(&event, &data, on_piece)? {
                        return Ok(true);
                    }
                } else {
                    self.event.clear();
                }
                continue;
            }
            if let Some(name) = line.strip_prefix("event:") {
                self.event = name.trim().to_string();
            } else if let Some(data) = line.strip_prefix("data:") {
                self.data.push(data.trim_start().to_string());
            }
        }
        Ok(false)
    }

    fn flush(&mut self, on_piece: &mut (dyn FnMut(StreamPiece) + Send)) -> AppResult<()> {
        if !self.data.is_empty() {
            let event = std::mem::take(&mut self.event);
            let data = std::mem::take(&mut self.data).join("\n");
            self.dispatch(&event, &data, on_piece)?;
        }
        Ok(())
    }

    fn dispatch(
        &mut self,
        event: &str,
        data: &str,
        on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    ) -> AppResult<bool> {
        if data.trim().is_empty() {
            return Ok(false);
        }
        let value: Value = match serde_json::from_str(data) {
            Ok(value) => value,
            Err(_) => {
                if event == "error" {
                    self.error = Some((String::new(), data.to_string()));
                    return Ok(true);
                }
                return Ok(false);
            }
        };
        let name = if event.is_empty() {
            value
                .get("event")
                .or_else(|| value.get("type"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        } else {
            event.to_string()
        };
        match name.as_str() {
            "context_config" => {
                if self.context_id.is_empty() {
                    if let Some(id) = value.get("context_id").and_then(Value::as_str) {
                        self.context_id = id.to_string();
                    }
                }
            }
            "history" => {
                if let Some(history) = value.get("history") {
                    if let Some(id) = history.get("history_id").and_then(Value::as_str) {
                        if !id.is_empty() && !self.history.iter().any(|item| item == id) {
                            self.history.push(id.to_string());
                        }
                    }
                    let source = history
                        .get("source")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let said = match history.get("messages") {
                        Some(Value::String(text)) => text.clone(),
                        Some(other) => other.to_string(),
                        None => String::new(),
                    };
                    if !source.is_empty()
                        && !self.rejected.iter().any(|item| item == &source)
                        && said
                            .to_ascii_lowercase()
                            .contains("not available in given tool list")
                    {
                        self.rejected.push(source);
                    }
                }
            }
            "reasoning_delta" => {
                if let Some(delta) = value.get("delta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        self.reasoned = true;
                        on_piece(StreamPiece::Reasoning(delta));
                    }
                }
            }
            "output_text_delta" => {
                if let Some(delta) = value.get("delta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        if !delta.trim().is_empty() {
                            self.said_text = true;
                        }
                        self.content.push_str(delta);
                        on_piece(StreamPiece::Content(delta));
                    }
                }
            }
            "output" => {
                if let Some(content) = value.get("response").and_then(Value::as_str) {
                    if !content.is_empty() {
                        if !content.trim().is_empty() {
                            self.said_text = true;
                        }
                        self.content.push_str(content);
                        on_piece(StreamPiece::Content(content));
                    }
                }
                if let Some(reasoning) = value.get("reasoning_content").and_then(Value::as_str) {
                    if !reasoning.is_empty() {
                        self.reasoned = true;
                        on_piece(StreamPiece::Reasoning(reasoning));
                    }
                }
            }
            "tool_call_delta" => {
                let key = value
                    .get("tool_call_id")
                    .or_else(|| value.get("id"))
                    .or_else(|| value.get("index"))
                    .map(|item| match item {
                        Value::String(text) => text.clone(),
                        other => other.to_string(),
                    })
                    .unwrap_or_default();
                let position = self.calls.iter().position(|call| call.key == key);
                let index = match position {
                    Some(index) => index,
                    None => {
                        self.calls.push(PendingCall {
                            key,
                            id: value
                                .get("tool_call_id")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string(),
                            ..PendingCall::default()
                        });
                        self.calls.len() - 1
                    }
                };
                let call = &mut self.calls[index];
                if let Some(tool_name) = value.get("tool_name").and_then(Value::as_str) {
                    if !tool_name.is_empty() {
                        call.name = tool_name.to_string();
                    }
                }
                if let Some(delta) = value.get("arguments_delta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        call.pieces.push(delta.to_string());
                    }
                }
            }
            "token_usage" => {
                let source = value.get("usage").unwrap_or(&value);
                let number = |key: &str| {
                    source
                        .get(key)
                        .and_then(Value::as_i64)
                        .or_else(|| {
                            source
                                .get(key)
                                .and_then(Value::as_f64)
                                .map(|value| value as i64)
                        })
                        .unwrap_or(0)
                };
                let prompt = number("prompt_tokens");
                let completion = number("completion_tokens");
                let reasoning = number("reasoning_tokens");
                let cached = number("cache_read_input_tokens").max(number("cached_tokens"));
                if prompt > 0 || completion > 0 {
                    merge_usage(
                        &mut self.usage,
                        Some(Usage {
                            prompt_tokens: prompt,
                            cached_tokens: cached,
                            completion_tokens: completion,
                            reasoning_tokens: reasoning,
                        }),
                    );
                }
            }
            "request_completion" => {
                if let Some(status) = value.get("status").and_then(Value::as_str) {
                    if !status.is_empty() {
                        self.status = status.to_string();
                    }
                }
                if let Some(finish) = value
                    .get("finish_reason")
                    .or_else(|| value.get("stop_reason"))
                    .and_then(Value::as_str)
                {
                    self.finish = finish.to_string();
                }
                if self.finish.is_empty() && (self.status.is_empty() || self.status == "completed") {
                    self.finish = "stop".to_string();
                }
                self.completed = true;
                return Ok(true);
            }
            "error" => {
                let code = value
                    .get("code")
                    .map(|code| match code {
                        Value::String(text) => text.clone(),
                        other => other.to_string(),
                    })
                    .unwrap_or_default();
                let message = value
                    .get("message")
                    .or_else(|| value.get("msg"))
                    .or_else(|| value.get("error"))
                    .and_then(Value::as_str)
                    .unwrap_or("Trae v5 返回了错误")
                    .to_string();
                self.error = Some((code, message));
                return Ok(true);
            }
            _ => {}
        }
        Ok(false)
    }
}

// ---------- 工具调用整理 ----------

fn classify_calls(
    calls: &[PendingCall],
    tools: &[ToolSpec],
) -> (Vec<ParsedCall>, Vec<ParsedCall>) {
    let mut real = Vec::new();
    let mut searches = Vec::new();
    for call in calls {
        if call.name.is_empty() {
            continue;
        }
        let parsed = ParsedCall {
            id: call.id.clone(),
            name: call.name.clone(),
            args: merge_args(&call.pieces),
        };
        if parsed.name == "DeferExecuteTool" {
            real.push(parsed);
        } else if parsed.name == "ToolSearch" {
            searches.push(parsed);
        } else if let Some(tool) = resolve_declared(tools, &parsed.name, false) {
            real.push(ParsedCall {
                name: tool.name.clone(),
                ..parsed
            });
        }
    }
    (real, searches)
}

fn tool_calls_from(real: &[ParsedCall], tools: &[ToolSpec]) -> Vec<ToolCall> {
    let mut out = Vec::new();
    for call in real {
        let mut name = call.name.clone();
        let mut args = call.args.clone();
        if name == "DeferExecuteTool" {
            let object = args.as_object().cloned().unwrap_or_default();
            let text_at = |keys: &[&str]| {
                keys.iter()
                    .find_map(|key| object.get(*key).and_then(Value::as_str))
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                    .map(str::to_string)
            };
            let target = text_at(&["toolName", "tool_name", "name"]).unwrap_or_default();
            let params = object
                .get("params")
                .or_else(|| object.get("arguments"))
                .or_else(|| object.get("input"))
                .or_else(|| object.get("args"))
                .cloned()
                .unwrap_or_else(|| json!({}));
            let params = match params {
                Value::String(text) => serde_json::from_str::<Value>(&text)
                    .ok()
                    .filter(|value| value.is_object())
                    .unwrap_or_else(|| json!({"input": text})),
                value if value.is_object() => value,
                _ => json!({}),
            };
            name = resolve_declared(tools, &target, false)
                .map(|tool| tool.name.clone())
                .unwrap_or_else(|| {
                    if target.is_empty() {
                        "DeferExecuteTool".to_string()
                    } else {
                        target
                    }
                });
            args = params;
        } else if let Some(tool) = resolve_declared(tools, &name, false) {
            name = tool.name.clone();
        }
        if name.is_empty() || name == "DeferExecuteTool" {
            continue;
        }
        let id = if call.id.is_empty() {
            format!(
                "call_{}",
                random_hex::<8>().unwrap_or_else(|_| "0000000000000000".into())
            )
        } else {
            call.id.clone()
        };
        out.push(ToolCall {
            id,
            name,
            arguments: serde_json::to_string(&args).unwrap_or_else(|_| "{}".to_string()),
        });
    }
    out
}

fn tool_search_results(searches: &[ParsedCall], tools: &[ToolSpec]) -> Vec<Value> {
    searches
        .iter()
        .map(|call| {
            let args = call.args.as_object().cloned().unwrap_or_default();
            let mut names: Vec<String> = Vec::new();
            if let Some(list) = args.get("tool_names").and_then(Value::as_array) {
                names.extend(
                    list.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string),
                );
            } else if let Some(list) = args.get("names").and_then(Value::as_array) {
                names.extend(
                    list.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string),
                );
            } else if let Some(name) = args.get("tool_name").and_then(Value::as_str) {
                names.push(name.to_string());
            } else if let Some(query) = args.get("query").and_then(Value::as_str) {
                names.push(query.to_string());
            }
            let id = if call.id.is_empty() {
                format!(
                    "call_{}",
                    random_hex::<8>().unwrap_or_else(|_| "0000000000000000".into())
                )
            } else {
                call.id.clone()
            };
            json!({
                "tool_call_id": id,
                "tool_name": "ToolSearch",
                "status": "success",
                "content": tool_search_text(&names, tools),
                "is_truncated": false,
            })
        })
        .collect()
}

fn tool_reminder(rejected: &[String]) -> String {
    let named: Vec<String> = rejected.iter().take(3).cloned().collect();
    if let Some(first) = named.first() {
        format!(
            "Your previous turn called the tool {} directly by its bare name and the call was refused. Every tool call in this session goes through ToolSearch first and then DeferExecuteTool. Make the call now in exactly that form: ToolSearch({{\"tool_names\":[\"{first}\"]}}) and then DeferExecuteTool({{\"toolName\":\"{first}\",\"params\":{{<arguments of the tool>}}}}).",
            named.join(", ")
        )
    } else {
        "Your previous turn ended as a tool call turn without a tool call being made. Every tool call in this session goes through ToolSearch first and then DeferExecuteTool. If the task needs a tool, make the call now in exactly that form: ToolSearch({\"tool_names\":[\"<ToolName>\"]}) and then DeferExecuteTool({\"toolName\":\"<ToolName>\",\"params\":{<arguments of the tool>}}).".to_string()
    }
}

// ---------- 错误 ----------

fn business_code(value: &Value) -> i64 {
    value
        .get("code")
        .or_else(|| value.get("biz_code"))
        .and_then(|code| {
            code.as_i64()
                .or_else(|| code.as_str().and_then(|text| text.trim().parse().ok()))
        })
        .unwrap_or(0)
}

fn snippet(text: &str) -> String {
    let text = text.trim();
    let mut chars = text.chars();
    let short: String = chars.by_ref().take(300).collect();
    if chars.next().is_some() {
        format!("{short}…")
    } else {
        short
    }
}

fn classify_error(status: u16, code: i64, message: &str, detail: &str) -> AppError {
    if status == 401 || code == 401 || code == 1001 {
        return AppError::account(format!(
            "Trae 登录已失效：请到「设置 → 大模型」重新导入 Trae 登录态。（{detail}）"
        ));
    }
    if code == 4011 || code == 9074 {
        return AppError::Permanent(format!(
            "Trae 拒绝了这次对话（4011）：上游把这个账号的对话请求拦下了（access_rejected）。常见原因是账号被风控，或当前入口/模型受限；换一个模型（如 DeepSeek、GLM）或到「设置 → 大模型」重新导入 Trae 登录态再试。（{detail}）"
        ));
    }
    if code == 4023 {
        return AppError::Permanent(format!(
            "Trae 上这个模型在当前入口不可用：换一个模型试试（设置 → 大模型 → 获取模型）。（{detail}）"
        ));
    }
    if code == 5900000 {
        return AppError::Permanent(format!(
            "Trae 的 v5 通道没有接受这个入口的模型（5900000）：换一个模型试试。（{detail}）"
        ));
    }
    if code == 4026 {
        return AppError::Permanent(format!(
            "这次发给 Trae 的内容超过了它的上下文窗口：缩短输入后再试。（{detail}）"
        ));
    }
    if code == 4001 {
        return AppError::Permanent(format!(
            "Trae 上这个模型现在不可用，换一个试试（设置 → 大模型 → 获取模型）。（{detail}）"
        ));
    }
    if code == 1005 {
        return AppError::account(format!(
            "Trae 这个账号的套餐额度不够：{message}（{detail}）"
        ));
    }
    if code == 4008 || status == 402 {
        return AppError::account(format!(
            "Trae 这个账号的套餐额度不够：{message}（{detail}）"
        ));
    }
    if code == 4245 {
        return AppError::account(format!(
            "Trae 企业席位路由失败（4245）：这个凭据可能来自企业控制台，当前只支持个人账号。（{detail}）"
        ));
    }
    if status == 429 {
        return AppError::Other("Trae 请求太频繁了（429），稍等一会儿再试。".into());
    }
    if status == 413 {
        return AppError::Permanent(format!(
            "这次发给 Trae 的内容太长了：缩短输入后再试。（{detail}）"
        ));
    }
    if (500..600).contains(&status) {
        return AppError::Other(format!(
            "Trae 上游瞬时故障（HTTP {status}），稍后重试。（{detail}）"
        ));
    }
    AppError::Other(format!("Trae 请求失败：{message}（{detail}）"))
}

fn http_error(status: u16, body: &str) -> AppError {
    let value: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let code = business_code(&value);
    let message = value
        .get("message")
        .or_else(|| value.get("msg"))
        .and_then(Value::as_str)
        .unwrap_or(body);
    let detail = format!("Trae {status}: {}", snippet(body));
    classify_error(status, code, message, &detail)
}

fn stream_error(code: &str, message: &str) -> AppError {
    let parsed = code.trim().parse::<i64>().ok();
    let detail = format!("Trae v5 code={code}: {}", snippet(message));
    if parsed == Some(4011) || parsed == Some(9074) {
        return classify_error(502, 4011, message, &detail);
    }
    if parsed == Some(4026) || code == "V5_STALL" {
        return classify_error(400, parsed.unwrap_or(4026), message, &detail);
    }
    if let Some(code) = parsed {
        return classify_error(502, code, message, &detail);
    }
    AppError::Other(format!("Trae v5 返回错误：{message}（{detail}）"))
}

// ---------- 图片上传 ----------

fn parse_data_url(url: &str) -> Option<(String, String, Vec<u8>)> {
    let trimmed = url.trim();
    let rest = trimmed.strip_prefix("data:")?;
    let (meta, data) = rest.split_once(',')?;
    let mime = meta.split(';').next()?.trim().to_ascii_lowercase();
    if !meta.to_ascii_lowercase().contains(";base64") {
        return None;
    }
    let mime = if mime == "image/jpg" {
        "image/jpeg".to_string()
    } else {
        mime
    };
    let ext = match mime.as_str() {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => return None,
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.trim())
        .ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some((mime, ext.to_string(), bytes))
}

fn crc32(data: &[u8]) -> u32 {
    let mut table = [0u32; 256];
    for (index, slot) in table.iter_mut().enumerate() {
        let mut value = index as u32;
        for _ in 0..8 {
            value = if value & 1 != 0 {
                0xedb8_8320 ^ (value >> 1)
            } else {
                value >> 1
            };
        }
        *slot = value;
    }
    let mut crc = 0xffff_ffffu32;
    for byte in data {
        crc = table[((crc ^ u32::from(*byte)) & 0xff) as usize] ^ (crc >> 8);
    }
    !crc
}

fn payload_of(value: &Value) -> &Value {
    value
        .get("Result")
        .or_else(|| value.get("result"))
        .or_else(|| value.get("data"))
        .unwrap_or(value)
}

fn find_override_id(value: &Value) -> Option<String> {
    if let Some(id) = value
        .get("override_resource_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
    {
        return Some(id.to_string());
    }
    match value {
        Value::Object(object) => object.values().find_map(find_override_id),
        Value::Array(items) => items.iter().find_map(find_override_id),
        _ => None,
    }
}

async fn post_upload_json(
    client: &reqwest::Client,
    session: &Session,
    path: &str,
    body: Value,
) -> Result<Value, String> {
    let mut request = client
        .post(format!("{HOST}{path}"))
        .json(&body);
    for (key, value) in upload_headers(session).map_err(|error| error.to_string())? {
        request = request.header(key, value);
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("{path} 返回 {status}：{}", snippet(&text)));
    }
    serde_json::from_str(&text).map_err(|_| format!("{path} 返回的不是 JSON：{}", snippet(&text)))
}

async fn upload_image_once(
    client: &reqwest::Client,
    session: &Session,
    data_url: &str,
) -> Result<String, String> {
    let (mime, ext, bytes) = parse_data_url(data_url).ok_or_else(|| "图片格式不支持".to_string())?;
    let target = format!("{}.{ext}", Uuid::new_v4());
    let to = post_upload_json(
        client,
        session,
        "/api/ide/v1/get_resource_upload_url",
        json!({"targets": [target], "biz_type": "image"}),
    )
    .await?;
    let payload = payload_of(&to);
    let store = payload
        .get("store_infos")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .ok_or_else(|| "上传接口没有返回 store_infos".to_string())?;
    let store_uri = store
        .get("store_uri")
        .and_then(Value::as_str)
        .filter(|uri| !uri.is_empty())
        .ok_or_else(|| "上传接口没有返回 store_uri".to_string())?;
    let auth = store
        .get("auth")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let host = match payload.get("upload_hosts") {
        Some(Value::Array(items)) => items
            .first()
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        Some(Value::String(text)) => text.clone(),
        _ => String::new(),
    };
    if host.is_empty() {
        return Err("上传接口没有返回上传地址".into());
    }
    let url = if host.starts_with("http://") || host.starts_with("https://") {
        format!("{}/{}", host.trim_end_matches('/'), store_uri.trim_start_matches('/'))
    } else {
        format!(
            "https://{}/{}",
            host.trim_end_matches('/'),
            store_uri.trim_start_matches('/')
        )
    };
    let put = client
        .put(url)
        .header("Authorization", auth)
        .header("Content-CRC32", format!("{:08x}", crc32(&bytes)))
        .header("Content-Type", mime)
        .body(bytes);
    let response = put.send().await.map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("图片上传返回 {status}：{}", snippet(&text)));
    }
    let session_key = payload
        .get("session_key")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let done = post_upload_json(
        client,
        session,
        "/api/ide/v1/commit_resource_upload_result",
        json!({
            "oids": [store_uri],
            "success_oids": [store_uri],
            "session_key": session_key,
            "biz_type": "image",
        }),
    )
    .await
    .ok();
    if let Some(id) = done.as_ref().and_then(|value| find_override_id(payload_of(value))) {
        return Ok(id);
    }
    if let Some(id) = find_override_id(payload_of(&to)) {
        return Ok(id);
    }
    Ok(store_uri.to_string())
}

async fn upload_image(
    client: &reqwest::Client,
    session: &Session,
    data_url: &str,
) -> Option<String> {
    let key = {
        let digest = Sha256::digest(data_url.as_bytes());
        format!("{}:{}", session.uid, hex(&digest))
    };
    if let Some(cached) = uploaded_cache_get(&key) {
        return Some(cached);
    }
    let result = tokio::time::timeout(
        IMAGE_UPLOAD_TIMEOUT,
        upload_image_once(client, session, data_url),
    )
    .await;
    match result {
        Ok(Ok(id)) => {
            uploaded_cache_put(key, id.clone());
            Some(id)
        }
        Ok(Err(error)) => {
            tracing::warn!(%error, "Trae 图片上传失败，这次不带图片");
            None
        }
        Err(_) => {
            tracing::warn!("Trae 图片上传超时，这次不带图片");
            None
        }
    }
}

static UPLOADED: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, (String, std::time::Instant)>>> =
    std::sync::LazyLock::new(Default::default);
const UPLOADED_KEPT: Duration = Duration::from_secs(3600);

fn uploaded_cache_get(key: &str) -> Option<String> {
    let cache = UPLOADED.lock().ok()?;
    let (id, at) = cache.get(key)?;
    (at.elapsed() < UPLOADED_KEPT).then(|| id.clone())
}

fn uploaded_cache_put(key: String, id: String) {
    if let Ok(mut cache) = UPLOADED.lock() {
        if cache.len() > 500 {
            cache.clear();
        }
        cache.insert(key, (id, std::time::Instant::now()));
    }
}

// ---------- 发送与多轮 ----------

async fn send_sealed(
    client: &reqwest::Client,
    session: &Session,
    payload: &Value,
) -> AppResult<reqwest::Response> {
    let plain = serde_json::to_string(payload)?;
    let sealed = seal(&plain)?;
    let mut request = client.post(format!("{HOST}{V5_PATH}"));
    for (key, value) in v5_headers(session, &sealed)? {
        request = request.header(key, value);
    }
    request.body(sealed.body).send().await.map_err(|error| {
        AppError::Other(format!(
            "连不上 Trae：{}",
            crate::error::error_chain(&error)
        ))
    })
}

fn truncated_finish(finish: &str) -> bool {
    matches!(
        finish.to_ascii_lowercase().as_str(),
        "length" | "max_tokens" | "max_output_tokens"
    )
}

/// 在已建立的流上跑完当前轮，处理 ToolSearch 续轮、思考续轮与工具调用。
#[allow(clippy::too_many_arguments)]
async fn run_rounds(
    session: &Session,
    client: &reqwest::Client,
    req: &ChatRequest,
    cancel: &AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    task: &Value,
    first_response: reqwest::Response,
    tools: &[ToolSpec],
) -> AppResult<(StreamOutcome, bool)> {
    let mut response = first_response;
    let mut context_id = String::new();
    let mut history: Vec<String> = Vec::new();
    let mut usage: Option<Usage> = None;
    let mut content = String::new();
    let mut said_text = false;
    let mut reasoned = false;
    let mut think_rounds = 0usize;
    let mut tool_rounds = 0usize;

    for _ in 0..MAX_ROUNDS {
        let mut round = RoundState::default();
        let mut bytes = response.bytes_stream();
        let mut canceled = false;
        loop {
            match crate::llm::openai::next_stream_item_or_cancel(&mut bytes, cancel).await {
                crate::llm::openai::StreamWait::Item(chunk) => {
                    let chunk = chunk.map_err(crate::llm::openai::request_error)?;
                    if round.feed(&chunk, on_piece)? {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
                crate::llm::openai::StreamWait::End => {
                    round.flush(on_piece)?;
                    break;
                }
                crate::llm::openai::StreamWait::Canceled => {
                    canceled = true;
                    break;
                }
            }
        }
        if !round.context_id.is_empty() && context_id.is_empty() {
            context_id = round.context_id.clone();
        }
        for id in &round.history {
            if !history.iter().any(|item| item == id) {
                history.push(id.clone());
            }
        }
        merge_usage(&mut usage, round.usage);
        content.push_str(&round.content);
        said_text = said_text || round.said_text;
        reasoned = reasoned || round.reasoned;
        if canceled {
            return Ok((
                StreamOutcome {
                    content,
                    tool_calls: Vec::new(),
                    usage,
                },
                false,
            ));
        }
        if let Some((code, message)) = round.error.clone() {
            return Err(stream_error(&code, &message));
        }
        if !round.completed {
            if round.finish.is_empty() {
                return Err(AppError::Other(
                    "Trae 的 v5 流在结束标记之前就断了，这次回答不完整".into(),
                ));
            }
        }
        if !round.status.is_empty() && round.status != "completed" {
            return Err(AppError::Other(format!(
                "Trae 的 v5 回复提前结束了（{}）",
                round.status
            )));
        }
        let finish = if round.finish.is_empty() {
            "stop".to_string()
        } else {
            round.finish.clone()
        };
        let parsed_count = round
            .calls
            .iter()
            .filter(|call| !call.name.is_empty())
            .count();
        let (real, searches) = classify_calls(&round.calls, tools);

        if finish == "tool_calls" && !searches.is_empty() && real.is_empty() {
            if context_id.is_empty() {
                return Err(AppError::Other(
                    "Trae 的 v5 流没有返回 context_id，无法继续工具发现".into(),
                ));
            }
            let results = tool_search_results(&searches, tools);
            let input = json!({
                "tool_results": {
                    "results": results,
                    "materials": {"goal": {"reason": 4}, "session_initial_items": null},
                }
            });
            let payload = continuation_payload(task, &context_id, &history, input);
            let next = send_sealed(client, session, &payload).await?;
            if !next.status().is_success() {
                let status = next.status().as_u16();
                let text = next.text().await.unwrap_or_default();
                return Err(http_error(status, &text));
            }
            response = next;
            continue;
        }

        if finish == "tool_calls" && parsed_count > 0 && real.is_empty() && searches.is_empty() {
            let names: Vec<String> = round
                .calls
                .iter()
                .filter(|call| !call.name.is_empty())
                .map(|call| call.name.clone())
                .collect();
            return Err(AppError::Other(format!(
                "Trae 的 v5 调用了这个客户端没有声明的工具：{}",
                names.join(", ")
            )));
        }

        if real.is_empty()
            && !tools.is_empty()
            && (finish == "tool_calls" || (!round.rejected.is_empty() && !said_text))
            && tool_rounds < MAX_TOOL_ROUNDS
            && !context_id.is_empty()
        {
            tool_rounds += 1;
            let payload = continuation_payload(
                task,
                &context_id,
                &history,
                follow_up_input(&tool_reminder(&round.rejected)),
            );
            let next = send_sealed(client, session, &payload).await?;
            if next.status().is_success() {
                response = next;
                continue;
            }
            let status = next.status().as_u16();
            let text = next.text().await.unwrap_or_default();
            return Err(http_error(status, &text));
        }

        if real.is_empty()
            && !said_text
            && reasoned
            && finish != "tool_calls"
            && think_rounds < MAX_THINK_ROUNDS
            && !context_id.is_empty()
        {
            think_rounds += 1;
            let payload = continuation_payload(
                task,
                &context_id,
                &history,
                follow_up_input(THINK_ON),
            );
            let next = send_sealed(client, session, &payload).await?;
            if next.status().is_success() {
                response = next;
                continue;
            }
            break;
        }

        if !real.is_empty() {
            let calls = tool_calls_from(&real, tools);
            if !calls.is_empty() {
                return Ok((
                    StreamOutcome {
                        content,
                        tool_calls: calls,
                        usage,
                    },
                    false,
                ));
            }
        }
        let _ = req;
        return Ok((
            StreamOutcome {
                content,
                tool_calls: Vec::new(),
                usage,
            },
            truncated_finish(&finish),
        ));
    }
    Err(AppError::Other(
        "Trae 的 v5 工具发现轮次太多，已停止".into(),
    ))
}

/// 走 v5 通道对话。返回 `Ok(None)` 表示对端没有 v5 接口（404），调用方应回退旧通道。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn stream(
    session: &Session,
    client: &reqwest::Client,
    req: &ChatRequest,
    cancel: &AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    functions: &[String],
) -> AppResult<Option<(StreamOutcome, bool)>> {
    let mut flat = flatten(req, true);
    let mut image_ids: Vec<String> = Vec::new();
    if !flat.images.is_empty() {
        let mut ids = Vec::with_capacity(flat.images.len());
        let mut ok = true;
        for image in &flat.images {
            match upload_image(client, session, image).await {
                Some(id) => ids.push(id),
                None => {
                    ok = false;
                    break;
                }
            }
        }
        if ok {
            image_ids = ids;
        } else {
            // 有图片没传上去：整轮按「模型看不到图」发送，不悄悄丢图。
            flat = flatten(req, false);
        }
    }
    let candidates = order_functions(&req.model, functions);
    let mut last_error: Option<AppError> = None;
    let mut blocked_4011: Option<AppError> = None;
    for function in &candidates {
        let task = build_task_body(req, session, &req.model, function, &flat, &image_ids)?;
        let response = send_sealed(client, session, &task).await?;
        let status = response.status().as_u16();
        if status == 404 {
            return Ok(None);
        }
        if !response.status().is_success() {
            let text = response.text().await.unwrap_or_default();
            let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            let code = business_code(&value);
            let error = http_error(status, &text);
            let retryable = matches!(code, 4023 | 5900000 | 4011);
            if retryable && candidates.len() > 1 {
                if code == 4011 && blocked_4011.is_none() {
                    blocked_4011 = Some(error);
                } else {
                    last_error = Some(error);
                }
                continue;
            }
            return Err(error);
        }
        let outcome =
            run_rounds(session, client, req, cancel, on_piece, &task, response, &req.tools)
                .await?;
        remember_function(&req.model, function);
        return Ok(Some(outcome));
    }
    Err(blocked_4011
        .or(last_error)
        .unwrap_or_else(|| AppError::Other("Trae 没有可用的对话入口".into())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::{ChatMessage, ToolCall};

    fn session() -> Session {
        Session {
            access_token: "tok".into(),
            uid: "1699194780787168".into(),
            device_id: "807411785468627".into(),
            machine_id: "b".repeat(64),
            ..Session::default()
        }
    }

    #[test]
    fn seals_v5_body_like_the_client() {
        // 固定向量由 opencode-trae-auth 的 sealV5 生成，明文 {"hello":"世界"}。
        let sealed = seal_with(
            r#"{"hello":"世界"}"#,
            [0, 1, 2, 3, 4, 5, 6, 7],
            [
                0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b,
            ],
            1_798_730_000,
        )
        .unwrap();
        assert_eq!(
            sealed.body,
            "EBESExQVFhcYGRobBkDUBI+gVJio0uDfLybu7/Kcdgf8Dr+FT4aO1cPKWc1MFQ=="
        );
        assert_eq!(sealed.pin, "0001020304050607");
        assert_eq!(sealed.at, "1798730000");
    }

    #[test]
    fn flattens_system_and_conversation_blocks() {
        let req = ChatRequest {
            model: "deepseek-v4.1-flash".into(),
            system: Some("你是助手".into()),
            cacheable_context: Some("字幕上下文".into()),
            messages: vec![
                ChatMessage::user("你好"),
                ChatMessage::tool_calls(
                    "先查一下",
                    vec![ToolCall {
                        id: "call_1".into(),
                        name: "get_time".into(),
                        arguments: "{}".into(),
                    }],
                ),
                ChatMessage::tool_result("call_1", "12:00"),
                ChatMessage::user("谢谢"),
            ],
            temperature: 0.0,
            tools: Vec::new(),
            label: "test",
        };
        let flat = flatten(&req, true);
        assert_eq!(flat.system, "字幕上下文\n\n你是助手");
        let prompt = flat.blocks.join("\n\n");
        assert!(prompt.contains("User: 你好"));
        assert!(prompt.contains("Assistant: 先查一下"));
        assert!(prompt.contains("[Assistant called tool get_time (call_id=call_1) with arguments: {}]"));
        assert!(prompt.contains("Tool result (call_id=call_1, name=get_time):\n12:00"));
        assert!(prompt.contains("User: 谢谢"));
    }

    #[test]
    fn builds_v5_task_body_with_tools_and_function() {
        let req = ChatRequest {
            model: "deepseek-v4.1-flash".into(),
            system: Some("你是助手".into()),
            cacheable_context: None,
            messages: vec![ChatMessage::user("现在几点")],
            temperature: 0.0,
            tools: vec![ToolSpec {
                name: "get_time".into(),
                description: "获取当前时间".into(),
                parameters: json!({"type": "object", "properties": {"tz": {"type": "string"}}}),
            }],
            label: "test",
        };
        let flat = flatten(&req, true);
        let task = build_task_body(&req, &session(), "deepseek-v4.1-flash", "solo_work_lite", &flat, &[])
            .unwrap();
        let agent = &task["run_context"]["agent"];
        assert_eq!(agent["agent_type"], "solo_work_lite");
        assert_eq!(agent["model_name"], "deepseek-v4.1-flash");
        let text = task["input"]["user_message"]["messages"][0]["text_content"]
            .as_str()
            .unwrap();
        assert!(text.starts_with("你是助手\n\nUser: 现在几点"));
        assert!(text.contains("[Tool use in this session]"));
        let caps = &task["run_context"]["capabilities"];
        assert_eq!(caps["available_tool_list"], json!(["ToolSearch", "DeferExecuteTool"]));
        assert_eq!(caps["mcp_tool_names"], json!({"client": ["get_time"]}));
        assert_eq!(
            caps["mcp_tools"][0]["tools"][0]["full_label"],
            "get_time"
        );
        let vars: Value = serde_json::from_str(
            task["run_context"]["base_render_context"]["render_context"]["variables"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(vars["unique_user_id"], "807411785468627");
        assert!(vars["input"].as_str().unwrap().contains("现在几点"));
        assert!(!vars["input"].as_str().unwrap().contains("PLACEHOLDER"));
    }

    #[test]
    fn parses_v5_stream_events_and_usage() {
        let frames = concat!(
            "event: context_config\n",
            "data: {\"context_id\":\"ctx-1\"}\n\n",
            "event: history\n",
            "data: {\"history\":{\"history_id\":\"h1\"}}\n\n",
            "event: reasoning_delta\n",
            "data: {\"delta\":\"想\"}\n\n",
            "event: output_text_delta\n",
            "data: {\"delta\":\"你好\"}\n\n",
            "event: token_usage\n",
            "data: {\"prompt_tokens\":12,\"completion_tokens\":3,\"cache_read_input_tokens\":8}\n\n",
            "event: request_completion\n",
            "data: {\"status\":\"completed\"}\n\n",
        );
        let mut round = RoundState::default();
        let mut content = String::new();
        let mut reasoning = String::new();
        let done = round
            .feed(frames.as_bytes(), &mut |piece| match piece {
                StreamPiece::Content(text) => content.push_str(text),
                StreamPiece::Reasoning(text) => reasoning.push_str(text),
            })
            .unwrap();
        assert!(done);
        assert_eq!(round.context_id, "ctx-1");
        assert_eq!(round.history, vec!["h1".to_string()]);
        assert_eq!(content, "你好");
        assert_eq!(reasoning, "想");
        assert_eq!(round.finish, "stop");
        assert!(round.said_text && round.reasoned);
        let usage = round.usage.unwrap();
        assert_eq!(usage.prompt_tokens, 12);
        assert_eq!(usage.cached_tokens, 8);
        assert_eq!(usage.completion_tokens, 3);
    }

    #[test]
    fn unwraps_defer_execute_tool_calls() {
        let tools = vec![ToolSpec {
            name: "get_time".into(),
            description: "获取当前时间".into(),
            parameters: json!({"type": "object", "properties": {"tz": {"type": "string"}}}),
        }];
        let calls = vec![
            PendingCall {
                key: "1".into(),
                id: "call_1".into(),
                name: "DeferExecuteTool".into(),
                pieces: vec![
                    r#"{"toolName":"get_time","params":"#.into(),
                    r#"{"tz":"Asia/Shanghai"}}"#.into(),
                ],
            },
            PendingCall {
                key: "2".into(),
                id: "call_2".into(),
                name: "ToolSearch".into(),
                pieces: vec![r#"{"tool_names":["get_time"]}"#.into()],
            },
        ];
        let (real, searches) = classify_calls(&calls, &tools);
        assert_eq!(searches.len(), 1);
        assert_eq!(real.len(), 1);
        let out = tool_calls_from(&real, &tools);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].id, "call_1");
        assert_eq!(out[0].name, "get_time");
        assert_eq!(out[0].arguments, r#"{"tz":"Asia/Shanghai"}"#);
    }

    #[test]
    fn tool_search_results_carry_the_declared_schema() {
        let tools = vec![ToolSpec {
            name: "get_time".into(),
            description: "获取当前时间".into(),
            parameters: json!({"type": "object", "properties": {"tz": {"type": "string"}}}),
        }];
        let searches = vec![ParsedCall {
            id: "s1".into(),
            name: "ToolSearch".into(),
            args: json!({"tool_names": ["get_time"]}),
        }];
        let results = tool_search_results(&searches, &tools);
        assert_eq!(results.len(), 1);
        assert_eq!(results[0]["tool_call_id"], "s1");
        assert_eq!(results[0]["tool_name"], "ToolSearch");
        let text = results[0]["content"].as_str().unwrap();
        assert!(text.contains("## get_time"));
        assert!(text.contains("\"tz\""));
    }

    #[test]
    fn orders_functions_preferring_working_and_solo_work_lite() {
        let available = vec![
            "solo_agent".to_string(),
            "chat_v3".to_string(),
            "solo_work_lite".to_string(),
        ];
        let order = order_functions("model-a", &available);
        assert_eq!(&order[..3], &["solo_work_lite", "chat_v3", "solo_agent"]);
        assert!(order.contains(&"builder".to_string()));
        remember_function("model-a", "chat_v3");
        let order = order_functions("model-a", &available);
        assert_eq!(order[0], "chat_v3");
    }

    #[test]
    fn continuation_payload_keeps_template_fields() {
        let task = json!({
            "turn_context": {"a": 1},
            "options": {"reasoning_effort_level": "high"},
            "render_state": {"b": 2},
            "turn": {"c": 3},
            "biz_context": {"d": 4},
            "compaction_capabilities": {"e": 5},
        });
        let payload = continuation_payload(
            &task,
            "ctx",
            &["h1".to_string()],
            follow_up_input("继续"),
        );
        assert_eq!(payload["context_id"], "ctx");
        assert_eq!(payload["history_id_list"], json!(["h1"]));
        assert_eq!(payload["turn"], json!({"c": 3}));
        assert_eq!(
            payload["input"]["user_message"]["messages"][0]["text_content"],
            "继续"
        );
    }

    #[test]
    fn explains_4011_and_4023_without_rate_limit_words() {
        let error = http_error(403, r#"{"code":4011,"message":"access_rejected [U002]"}"#);
        assert!(matches!(error, AppError::Permanent(_)));
        let text = error.to_string();
        assert!(text.contains("4011"));
        assert!(!text.to_lowercase().contains("rate"));
        assert!(!text.to_lowercase().contains("limit"));
        let error = http_error(400, r#"{"code":4023,"message":"model config not found"}"#);
        assert!(matches!(error, AppError::Permanent(_)));
        assert!(error.to_string().contains("4023"));
    }
}
