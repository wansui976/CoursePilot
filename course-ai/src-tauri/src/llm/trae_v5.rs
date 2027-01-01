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
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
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
/// 讲稿一次最多给多少字：[`INPUT_TOKEN_BUDGET`] 按中文每字 0.6 个折算，留一成给任务说明。
/// 再长的讲稿由上层先压成提要，不等到这里拦腰截断。
pub(crate) const LECTURE_LIMIT_CHARS: usize = INPUT_TOKEN_BUDGET * 3 / 2;
const MAX_ROUNDS: usize = 10;
const MAX_THINK_ROUNDS: usize = 3;
const MAX_TOOL_ROUNDS: usize = 2;
const THINK_ON: &str = "Your previous reply ended after reasoning only, before you wrote any answer or made any tool call. Do not start your reasoning over: keep it short and write the answer or make the tool call directly now.";
const OMITTED: &str = "[Earlier messages were omitted.]";
const CUT_START: &str = "[The start of this message was omitted.]\n";
/// 这么久没有新的正文、思考或工具调用就停下。有的模型只会一直发 `progress_notice`、
/// 永远不开口；连接上一直有数据，光靠请求的总超时要干等 10 分钟。
const STALL: Duration = Duration::from_secs(120);
/// 等应答、传图片时，隔这么久看一次用户是不是点了停止。
const CANCEL_POLL: Duration = Duration::from_millis(200);
/// 账号被 4011 拦下之后，这段时间内不再换着入口试。
const BLOCK_KEPT: Duration = Duration::from_secs(600);
/// 调用方把输出限在这么多 token 以内的，是「只回一个词」这类小活：浅想就够。
const SHORT_REPLY_TOKENS: u32 = 256;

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

/// 每个账号、每个模型最近一次成功的入口（函数），下次先试它。
/// 按账号分开记：套餐不同，A 账号走得通的入口 B 账号不一定有。
static WORKING_FUNCTION: LazyLock<Mutex<HashMap<(String, String), String>>> =
    LazyLock::new(Default::default);
/// 最近被 4011 拦下的账号和时刻。
static BLOCKED: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Default::default);

fn account_key(session: &Session) -> String {
    let uid = session.uid.trim();
    if uid.is_empty() {
        hex(&Sha256::digest(session.access_token.as_bytes()))
    } else {
        uid.to_string()
    }
}

fn working_function(account: &str, model: &str) -> Option<String> {
    WORKING_FUNCTION
        .lock()
        .ok()?
        .get(&(account.to_string(), model.to_string()))
        .cloned()
}

fn remember_function(account: &str, model: &str, function: &str) {
    if let Ok(mut cache) = WORKING_FUNCTION.lock() {
        cache.insert(
            (account.to_string(), model.to_string()),
            function.to_string(),
        );
    }
}

/// 记住的入口不认这个模型了（换了套餐、上游调整过）：忘掉，免得每次都先撞它。
fn forget_function(account: &str, model: &str, function: &str) {
    if let Ok(mut cache) = WORKING_FUNCTION.lock() {
        let key = (account.to_string(), model.to_string());
        if cache.get(&key).is_some_and(|name| name == function) {
            cache.remove(&key);
        }
    }
}

fn recently_blocked(account: &str) -> bool {
    BLOCKED
        .lock()
        .ok()
        .and_then(|cache| cache.get(account).copied())
        .is_some_and(|at| at.elapsed() < BLOCK_KEPT)
}

fn set_blocked(account: &str, blocked: bool) {
    if let Ok(mut cache) = BLOCKED.lock() {
        if blocked {
            cache.insert(account.to_string(), Instant::now());
        } else {
            cache.remove(account);
        }
    }
}

/// 重新导入了登录态：这个账号记着的入口、被拦的记录都作废，从头试。
pub(crate) fn forget_account(session: &Session) {
    let account = account_key(session);
    if let Ok(mut cache) = WORKING_FUNCTION.lock() {
        cache.retain(|(owner, _), _| *owner != account);
    }
    set_blocked(&account, false);
}

/// 把候选入口排成尝试顺序：记住的成功入口最前，再是目录里列着这个模型的（`listed`，
/// 按 [`DEFAULT_FUNCTIONS`] 的先后），最后才是其余的默认入口。
///
/// `listed` 要传目录里的原始列表：先补齐了默认入口再传进来，就分不出哪些是目录说有的了。
fn order_functions(working: Option<&str>, listed: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |name: &str| {
        if !out.iter().any(|item| item == name) {
            out.push(name.to_string());
        }
    };
    if let Some(working) = working {
        push(working);
    }
    for name in DEFAULT_FUNCTIONS {
        if listed.iter().any(|item| item == name) {
            push(name);
        }
    }
    // 目录里出现、但不在默认顺序里的入口。
    for name in listed {
        push(name);
    }
    // 目录没拉到，或只把模型列在受限入口（如 solo_agent）时，再把其余默认入口试一遍。
    for name in DEFAULT_FUNCTIONS {
        push(name);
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
    /// 用户最近一次提问是第几块：裁剪时要保住它（调工具的几轮里它不是最后一块）。
    question: Option<usize>,
}

/// 把对话摊平成一段 prompt。
fn flatten(req: &ChatRequest) -> Flattened {
    let mut system_parts: Vec<String> = Vec::new();
    if let Some(system) = crate::llm::trae::system_prompt(req) {
        if !system.trim().is_empty() {
            system_parts.push(system);
        }
    }
    let mut names: HashMap<String, String> = HashMap::new();
    for message in &req.messages {
        for call in &message.tool_calls {
            if !call.id.is_empty() && !call.name.is_empty() {
                names.insert(call.id.clone(), call.name.clone());
            }
        }
    }
    let mut images = Vec::new();
    let mut blocks = Vec::new();
    let mut question = None;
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
                images.push(image.clone());
                let marker = format!("[Image #{}]", images.len());
                if text.is_empty() {
                    text = marker;
                } else {
                    text.push('\n');
                    text.push_str(&marker);
                }
            }
            question = Some(blocks.len());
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
        question,
    }
}

/// 一个字大约多少 token，以十分之一个为单位：整数累加，长文本不会越加越偏。
fn char_cost(ch: char) -> usize {
    let code = ch as u32;
    if (0x2e80..=0x9fff).contains(&code)
        || (0xf900..=0xfaff).contains(&code)
        || (0xfe30..=0xfe4f).contains(&code)
        || (0xff00..=0xffef).contains(&code)
    {
        6
    } else {
        4
    }
}

fn token_cost(text: &str) -> usize {
    text.chars().map(char_cost).sum::<usize>().div_ceil(10)
}

/// 从结尾往前留，最多 `budget` 个 token（和 [`token_cost`] 同一种算法）。
fn tail_within(text: &str, budget: usize) -> &str {
    let mut used = 0usize;
    let mut start = text.len();
    for (index, ch) in text.char_indices().rev() {
        used += char_cost(ch);
        if used > budget * 10 {
            break;
        }
        start = index;
    }
    &text[start..]
}

/// 放得下就原样给；放不下就截掉开头，写明截过。
fn cut_start(text: &str, budget: usize) -> String {
    if token_cost(text) <= budget {
        return text.to_string();
    }
    let room = budget.saturating_sub(token_cost(CUT_START));
    format!("{CUT_START}{}", tail_within(text, room))
}

/// 把 system 和对话块拼成一段 prompt。超出预算时丢掉最早的轮次，但有三样一定在：
///
/// - 最新一块（放不下就截短它自己），没有它模型不知道这一问要做什么；
/// - 用户最近一次提问 `question`：调工具的几轮里，最新一块是工具结果；
/// - system 的结尾：讲稿前缀在前、任务规则在后，截也只截讲稿的开头。
fn fit_prompt(system: &str, blocks: &[String], question: Option<usize>, budget: usize) -> String {
    /// 拼接的空行和「前面省略了」这些说明，加起来留这么多。
    const GLUE: usize = 80;
    let join = |parts: &[&str]| -> String {
        parts
            .iter()
            .filter(|part| !part.is_empty())
            .copied()
            .collect::<Vec<_>>()
            .join("\n\n")
    };
    let mut parts: Vec<&str> = vec![system];
    parts.extend(blocks.iter().map(String::as_str));
    let all = join(&parts);
    if token_cost(&all) <= budget {
        return all;
    }
    let room = budget.saturating_sub(GLUE);
    let Some((newest, earlier)) = blocks.split_last() else {
        return cut_start(system, room);
    };
    // system 最多占到给最新一块留出四分之一为止；最新一块短，就只留它要的那点。
    let system = cut_start(system, room - token_cost(newest).min(room / 4));
    let mut left = room.saturating_sub(token_cost(&system));
    let newest = cut_start(newest, left);
    left = left.saturating_sub(token_cost(&newest));

    let asked = question
        .filter(|index| *index < earlier.len())
        .map(|index| (index, cut_start(&earlier[index], left / 2)));
    if let Some((_, text)) = &asked {
        left = left.saturating_sub(token_cost(text) + 2);
    }
    // 从新往旧接着留，放不下就停。
    let mut from = earlier.len();
    while from > 0 {
        let index = from - 1;
        if asked.as_ref().is_none_or(|(at, _)| *at != index) {
            let cost = token_cost(&earlier[index]) + 2;
            if cost > left {
                break;
            }
            left -= cost;
        }
        from = index;
    }
    let mut parts: Vec<&str> = vec![&system];
    match &asked {
        // 提问已经在留下的那一段之前：单独放，两头的缺口都写明。
        Some((at, text)) if *at < from => {
            if *at > 0 {
                parts.push(OMITTED);
            }
            parts.push(text);
            if at + 1 < from {
                parts.push(OMITTED);
            }
        }
        _ if from > 0 => parts.push(OMITTED),
        _ => {}
    }
    for (index, block) in earlier.iter().enumerate().skip(from) {
        match &asked {
            Some((at, text)) if *at == index => parts.push(text),
            _ => parts.push(block),
        }
    }
    parts.push(&newest);
    join(&parts)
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

/// v5 的请求里没有输出上限这个字段，能调的只有想多深：客户端默认是 `high`，
/// 调用方只要一两个词的（导入修复限 64 token、12 秒）用 `light`，不先想一大段。
fn effort_for(max_tokens: Option<u32>) -> &'static str {
    if max_tokens.is_some_and(|limit| limit <= SHORT_REPLY_TOKENS) {
        "light"
    } else {
        "high"
    }
}

fn build_task_body(
    req: &ChatRequest,
    session: &Session,
    model: &str,
    function: &str,
    flat: &Flattened,
    image_ids: &[String],
    effort: &str,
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

    task["options"]["reasoning_effort_level"] = json!(effort);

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
    let mut prompt = fit_prompt(&flat.system, &flat.blocks, flat.question, budget);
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
    error: Option<Fault>,
    completed: bool,
    /// 有过实在的进展（正文、思考、工具调用、用量、结束）的次数；`progress_notice` 这类不算。
    progress: u64,
    /// 收到过 `event:` / `data:`：是一条事件流，不是一段普通应答。
    streaming: bool,
    /// 还没见过事件时收到的别的行：对端有时用 200 回一段普通 JSON 说错误。
    stray: String,
}

/// 流里（或 200 的普通 JSON 里）报的错。
#[derive(Debug, Clone, Default)]
struct Fault {
    code: String,
    message: String,
    /// 1005 带着 `extra.plan`：这个模型不在套餐里，不是额度用完。
    plan: bool,
}

/// 错误对象本身：有的包了一层 `{"error": {…}}`。
fn error_object(value: &Value) -> &Value {
    value
        .get("error")
        .filter(|inner| inner.is_object())
        .unwrap_or(value)
}

impl Fault {
    fn from_value(value: &Value) -> Self {
        let value = error_object(value);
        let code = match value.get("code").or_else(|| value.get("biz_code")) {
            Some(Value::String(text)) => text.trim().to_string(),
            Some(Value::Number(number)) => number.to_string(),
            _ => String::new(),
        };
        let message = ["message", "msg", "error"]
            .iter()
            .find_map(|key| value.get(*key).and_then(Value::as_str))
            .unwrap_or("Trae v5 返回了错误")
            .to_string();
        Self {
            code,
            message,
            plan: crate::llm::trae::has_plan(value),
        }
    }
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
            self.take_line(line);
        }
        Ok(false)
    }

    fn take_line(&mut self, line: &str) {
        /// 普通应答最多留这么多：只是为了读出里面的错误。
        const STRAY_LIMIT: usize = 64 * 1024;
        if let Some(name) = line.strip_prefix("event:") {
            self.streaming = true;
            self.event = name.trim().to_string();
        } else if let Some(data) = line.strip_prefix("data:") {
            self.streaming = true;
            self.data.push(data.trim_start().to_string());
        } else if !self.streaming && self.stray.len() < STRAY_LIMIT {
            self.stray.push_str(line);
            self.stray.push('\n');
        }
    }

    /// 连接结束了：最后一行可能没有换行，最后一个事件可能没有空行；一个事件都没有的话，
    /// 收到的是一段普通应答，是 JSON 就按错误读。
    fn flush(&mut self, on_piece: &mut (dyn FnMut(StreamPiece) + Send)) -> AppResult<()> {
        let rest = std::mem::take(&mut self.buf);
        let rest = String::from_utf8_lossy(&rest);
        if !rest.trim().is_empty() {
            self.take_line(rest.trim_end());
        }
        if !self.data.is_empty() {
            let event = std::mem::take(&mut self.event);
            let data = std::mem::take(&mut self.data).join("\n");
            self.dispatch(&event, &data, on_piece)?;
        }
        if !self.streaming {
            if let Ok(value @ Value::Object(_)) = serde_json::from_str::<Value>(&self.stray) {
                self.error = Some(Fault::from_value(&value));
            }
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
                    self.error = Some(Fault {
                        message: data.to_string(),
                        ..Fault::default()
                    });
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
        // 有的错误没有事件名，只在 data 里写着错误码。
        if name.is_empty() && business_code(&value) != 0 {
            self.error = Some(Fault::from_value(&value));
            return Ok(true);
        }
        if matches!(
            name.as_str(),
            "output_text_delta"
                | "output"
                | "reasoning_delta"
                | "tool_call_delta"
                | "token_usage"
                | "request_completion"
                | "error"
        ) {
            self.progress += 1;
        }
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
                // 两个字段都可能是 null 或空串：取第一个真有字的。
                if let Some(finish) = ["finish_reason", "stop_reason"]
                    .iter()
                    .filter_map(|key| value.get(*key).and_then(Value::as_str))
                    .find(|text| !text.is_empty())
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
                self.error = Some(Fault::from_value(&value));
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

/// `raw` 是上游应答的原文（按里面的字认「内容太长」），`detail` 是截短过、写给用户看的那份。
fn classify_error(
    status: u16,
    code: i64,
    plan: bool,
    message: &str,
    raw: &str,
    detail: &str,
) -> AppError {
    if status == 401 || code == 401 || code == 1001 {
        return AppError::account(format!(
            "Trae 登录已失效：请到「设置 → 大模型」重新导入 Trae 登录态。（{detail}）"
        ));
    }
    if code == 4011 || code == 9074 {
        // 上游的原话里常有「rate limit」，前端见到这两个词会换成通用的限流提示，
        // 下面这句该怎么办就看不到了：原文只写日志。
        tracing::warn!(%detail, "Trae v5 拒绝了对话");
        return AppError::Permanent(
            "Trae 拒绝了这次对话（4011）：上游把这个账号的对话请求拦下了（access_rejected）。常见原因是账号被风控，或当前入口/模型受限；换一个模型（如 DeepSeek、GLM）或到「设置 → 大模型」重新导入 Trae 登录态再试。".into(),
        );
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
    if code == 1005 && plan {
        return AppError::Permanent(format!(
            "Trae 上这个模型不在当前套餐里：换一个模型试试（设置 → 大模型 → 获取模型）。（{detail}）"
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
    if status == 413 || crate::llm::trae::says_too_long(raw) {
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
    let plan = crate::llm::trae::has_plan(&value);
    classify_error(status, code, plan, message, body, &detail)
}

fn stream_error(fault: &Fault) -> AppError {
    let Fault {
        code,
        message,
        plan,
    } = fault;
    let detail = format!("Trae v5 code={code}: {}", snippet(message));
    match code.parse::<i64>() {
        Ok(code) => classify_error(502, code, *plan, message, message, &detail),
        Err(_) if crate::llm::trae::says_too_long(message) => {
            classify_error(413, 0, false, message, message, &detail)
        }
        Err(_) => AppError::Other(format!("Trae v5 返回错误：{message}（{detail}）")),
    }
}

/// 一个入口没答成。
struct Refusal {
    error: AppError,
    /// 上游的错误码；不是上游按码拒绝的（断线、卡住）写 0。
    code: i64,
    plan: bool,
    /// 已经往界面上写过东西，或对话已经在这个入口上接着走了：换入口会写重，不能换。
    started: bool,
}

impl From<AppError> for Refusal {
    fn from(error: AppError) -> Self {
        Self {
            error,
            code: 0,
            plan: false,
            started: true,
        }
    }
}

impl Refusal {
    fn from_http(status: u16, body: &str) -> Self {
        let value: Value = serde_json::from_str(body).unwrap_or(Value::Null);
        let value = error_object(&value);
        Self {
            error: http_error(status, body),
            code: business_code(value),
            plan: crate::llm::trae::has_plan(value),
            started: false,
        }
    }

    /// 换个入口可能就行：入口不认这个模型（4001 / 4023 / 5900000，有时也用 1005 说），
    /// 或在这个入口上被拦（4011）。`serves`：已经知道这个入口认这个模型——它说额度不够
    /// 就是真不够，别的入口不用再试。
    fn may_switch(&self, serves: bool) -> bool {
        if self.started {
            return false;
        }
        match self.code {
            4001 | 4023 | 5900000 | 4011 => true,
            1005 => self.plan || !serves,
            _ => false,
        }
    }

    /// 全部入口都没答成时报哪一条：越大越说得清原因。
    fn weight(&self) -> u8 {
        match self.code {
            1005 if self.plan => 3,
            4011 => 2,
            1005 => 1,
            _ => 0,
        }
    }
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

async fn post_upload_json(channel: &Channel<'_>, path: &str, body: Value) -> AppResult<Value> {
    let mut request = channel
        .client
        .post(format!("{}{path}", channel.host))
        .json(&body);
    for (key, value) in upload_headers(channel.session)? {
        request = request.header(key, value);
    }
    let response = request.send().await.map_err(upload_failed)?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        let error = http_error(status.as_u16(), &text);
        // 登录失效这类账号级的原样往外报：说成「图片没传上去」，用户不知道要重新登录。
        return Err(if error.is_account_failure() {
            error
        } else {
            AppError::Other(format!("{path} 返回 {status}：{}", snippet(&text)))
        });
    }
    serde_json::from_str(&text)
        .map_err(|_| AppError::Other(format!("{path} 返回的不是 JSON：{}", snippet(&text))))
}

fn upload_failed(error: reqwest::Error) -> AppError {
    AppError::Other(crate::error::error_chain(&error))
}

async fn upload_image_once(
    channel: &Channel<'_>,
    (mime, ext, bytes): (String, String, Vec<u8>),
) -> AppResult<String> {
    let missing = |what: &str| AppError::Other(format!("上传接口没有返回{what}"));
    let target = format!("{}.{ext}", Uuid::new_v4());
    let to = post_upload_json(
        channel,
        "/api/ide/v1/get_resource_upload_url",
        json!({"targets": [target], "biz_type": "image"}),
    )
    .await?;
    let payload = payload_of(&to);
    let store = payload
        .get("store_infos")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .ok_or_else(|| missing(" store_infos"))?;
    let store_uri = store
        .get("store_uri")
        .and_then(Value::as_str)
        .filter(|uri| !uri.is_empty())
        .ok_or_else(|| missing(" store_uri"))?;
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
        return Err(missing("上传地址"));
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
    let put = channel
        .client
        .put(url)
        .header("Authorization", auth)
        .header("Content-CRC32", format!("{:08x}", crc32(&bytes)))
        .header("Content-Type", mime)
        .body(bytes);
    let response = put.send().await.map_err(upload_failed)?;
    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(AppError::Other(format!(
            "图片上传返回 {status}：{}",
            snippet(&text)
        )));
    }
    let session_key = payload
        .get("session_key")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let done = post_upload_json(
        channel,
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

/// 传一张图，回对话里引用它的 id。
///
/// 没传成就报错、这一问不发：不带图照样问，模型会对着没看见的图编一份判分或整页文字，
/// 而调用方会把它当真的存下来。
async fn upload_image(channel: &Channel<'_>, data_url: &str) -> AppResult<String> {
    let image = parse_data_url(data_url).ok_or_else(|| {
        AppError::Permanent("Trae 只收 PNG、JPEG、WebP 和 GIF 图片，这张的格式不支持".into())
    })?;
    let key = {
        let digest = Sha256::digest(data_url.as_bytes());
        format!("{}:{}", account_key(channel.session), hex(&digest))
    };
    if let Some(cached) = uploaded_cache_get(&key) {
        return Ok(cached);
    }
    let failed = || AppError::Other("图片没传到 Trae，这一问没有发出去：稍后再试一次".into());
    match tokio::time::timeout(IMAGE_UPLOAD_TIMEOUT, upload_image_once(channel, image)).await {
        Ok(Ok(id)) => {
            uploaded_cache_put(key, id.clone());
            Ok(id)
        }
        Ok(Err(error)) if error.is_account_failure() => Err(error),
        Ok(Err(error)) => {
            tracing::warn!(%error, "Trae 图片上传失败");
            Err(failed())
        }
        Err(_) => {
            tracing::warn!("Trae 图片上传超时");
            Err(failed())
        }
    }
}

static UPLOADED: LazyLock<Mutex<HashMap<String, (String, Instant)>>> =
    LazyLock::new(Default::default);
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
        cache.insert(key, (id, Instant::now()));
    }
}

// ---------- 发送与多轮 ----------

/// 一次对话走的通道。单测换成本机的假服务、把等待改短。
struct Channel<'a> {
    host: &'a str,
    session: &'a Session,
    client: &'a reqwest::Client,
    /// 见 [`STALL`]。
    stall: Duration,
}

impl Channel<'_> {
    /// 自动重试多半还是再等满这么久，所以算重试没用的。
    fn stalled(&self) -> AppError {
        AppError::Permanent(format!(
            "Trae 的这个模型 {} 秒没有写出任何内容，已经停下：换一个模型，或过一会儿再试。",
            self.stall.as_secs()
        ))
    }
}

/// 等一件事做完，期间照样看取消标记；用户点了停止就不等了，回 None。
pub(crate) async fn until_canceled<T>(
    cancel: &AtomicBool,
    work: impl Future<Output = T>,
) -> Option<T> {
    tokio::pin!(work);
    loop {
        if cancel.load(Ordering::SeqCst) {
            return None;
        }
        tokio::select! {
            out = &mut work => return Some(out),
            _ = tokio::time::sleep(CANCEL_POLL) => {}
        }
    }
}

async fn send_sealed(channel: &Channel<'_>, payload: &Value) -> AppResult<reqwest::Response> {
    let plain = serde_json::to_string(payload)?;
    let sealed = seal(&plain)?;
    let mut request = channel
        .client
        .post(format!("{}{V5_PATH}", channel.host));
    for (key, value) in v5_headers(channel.session, &sealed)? {
        request = request.header(key, value);
    }
    tokio::time::timeout(channel.stall, request.body(sealed.body).send())
        .await
        .map_err(|_| channel.stalled())?
        .map_err(|error| {
            AppError::Other(format!(
                "连不上 Trae：{}",
                crate::error::error_chain(&error)
            ))
        })
}

/// 接着同一段对话再发一次（交工具说明、催它写正文）。用户点了停止回 None；
/// 被拒就照上游说的报，不留到最后变成一句不相干的话。
async fn send_next(
    channel: &Channel<'_>,
    cancel: &AtomicBool,
    payload: &Value,
) -> AppResult<Option<reqwest::Response>> {
    let Some(sent) = until_canceled(cancel, send_sealed(channel, payload)).await else {
        return Ok(None);
    };
    let response = sent?;
    let status = response.status();
    if status.is_success() {
        return Ok(Some(response));
    }
    let text = response.text().await.unwrap_or_default();
    Err(http_error(status.as_u16(), &text))
}

fn truncated_finish(finish: &str) -> bool {
    matches!(
        finish.to_ascii_lowercase().as_str(),
        "length" | "max_tokens" | "max_output_tokens"
    )
}

/// 用户停下来时交回去的：已经写出来的留着。
fn stopped(content: String, usage: Option<Usage>) -> (StreamOutcome, bool) {
    (
        StreamOutcome {
            content,
            tool_calls: Vec::new(),
            usage,
        },
        false,
    )
}

/// 在已建立的流上跑完当前轮，处理 ToolSearch 续轮、思考续轮与工具调用。
async fn run_rounds(
    channel: &Channel<'_>,
    tools: &[ToolSpec],
    cancel: &AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    task: &Value,
    first_response: reqwest::Response,
) -> Result<(StreamOutcome, bool), Refusal> {
    let mut response = first_response;
    let mut context_id = String::new();
    let mut history: Vec<String> = Vec::new();
    let mut usage: Option<Usage> = None;
    let mut content = String::new();
    let mut said_text = false;
    let mut reasoned = false;
    let mut think_rounds = 0usize;
    let mut tool_rounds = 0usize;

    for index in 0..MAX_ROUNDS {
        let mut round = RoundState::default();
        let mut bytes = response.bytes_stream();
        let mut canceled = false;
        let mut progress = 0u64;
        let mut quiet_since = tokio::time::Instant::now();
        loop {
            let next = tokio::time::timeout_at(
                quiet_since + channel.stall,
                crate::llm::openai::next_stream_item_or_cancel(&mut bytes, cancel),
            )
            .await;
            match next {
                Ok(crate::llm::openai::StreamWait::Item(chunk)) => {
                    let chunk = chunk.map_err(crate::llm::openai::request_error)?;
                    if round.feed(&chunk, on_piece)? {
                        break;
                    }
                    if round.progress != progress {
                        progress = round.progress;
                        quiet_since = tokio::time::Instant::now();
                    }
                    tokio::task::yield_now().await;
                }
                Ok(crate::llm::openai::StreamWait::End) => {
                    round.flush(on_piece)?;
                    break;
                }
                Ok(crate::llm::openai::StreamWait::Canceled) => {
                    canceled = true;
                    break;
                }
                Err(_) => return Err(channel.stalled().into()),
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
            return Ok(stopped(content, usage));
        }
        if let Some(fault) = &round.error {
            return Err(Refusal {
                error: stream_error(fault),
                code: fault.code.parse().unwrap_or(0),
                plan: fault.plan,
                started: index > 0
                    || !round.content.is_empty()
                    || round.reasoned
                    || !round.calls.is_empty(),
            });
        }
        // 带着结束原因的（比如写到长度上限）照常收下，状态不是 completed 也一样。
        if round.finish.is_empty() {
            return Err(AppError::Other(if round.completed {
                format!("Trae 的 v5 回复提前结束了（{}）", round.status)
            } else {
                "Trae 的 v5 流在结束标记之前就断了，这次回答不完整".into()
            })
            .into());
        }
        let finish = round.finish.clone();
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
                )
                .into());
            }
            let results = tool_search_results(&searches, tools);
            let input = json!({
                "tool_results": {
                    "results": results,
                    "materials": {"goal": {"reason": 4}, "session_initial_items": null},
                }
            });
            let payload = continuation_payload(task, &context_id, &history, input);
            match send_next(channel, cancel, &payload).await? {
                Some(next) => response = next,
                None => return Ok(stopped(content, usage)),
            }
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
            ))
            .into());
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
            match send_next(channel, cancel, &payload).await? {
                Some(next) => response = next,
                None => return Ok(stopped(content, usage)),
            }
            continue;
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
            match send_next(channel, cancel, &payload).await? {
                Some(next) => response = next,
                None => return Ok(stopped(content, usage)),
            }
            continue;
        }

        let calls = tool_calls_from(&real, tools);
        if calls.is_empty() && content.trim().is_empty() {
            return Err(AppError::Other(
                "Trae 返回了空回复：稍后重试或换一个模型".into(),
            )
            .into());
        }
        let truncated = calls.is_empty() && truncated_finish(&finish);
        return Ok((
            StreamOutcome {
                content,
                tool_calls: calls,
                usage,
            },
            truncated,
        ));
    }
    Err(AppError::Other("Trae 的 v5 工具发现轮次太多，已停止".into()).into())
}

/// 走 v5 通道对话。返回 `Ok(None)` 表示对端没有 v5 接口（404），调用方应回退旧通道。
///
/// `listed` 是模型目录里列着这个模型的入口（没拉到目录就是空的）；`max_tokens` 只用来
/// 挑想多深，见 [`effort_for`]。
pub(crate) async fn stream(
    session: &Session,
    client: &reqwest::Client,
    req: &ChatRequest,
    cancel: &AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    listed: &[String],
    max_tokens: Option<u32>,
) -> AppResult<Option<(StreamOutcome, bool)>> {
    let channel = Channel {
        host: HOST,
        session,
        client,
        stall: STALL,
    };
    ask(&channel, req, cancel, on_piece, listed, max_tokens).await
}

async fn ask(
    channel: &Channel<'_>,
    req: &ChatRequest,
    cancel: &AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    listed: &[String],
    max_tokens: Option<u32>,
) -> AppResult<Option<(StreamOutcome, bool)>> {
    let flat = flatten(req);
    let mut image_ids: Vec<String> = Vec::with_capacity(flat.images.len());
    for image in &flat.images {
        match until_canceled(cancel, upload_image(channel, image)).await {
            Some(id) => image_ids.push(id?),
            None => return Ok(Some(stopped(String::new(), None))),
        }
    }
    let account = account_key(channel.session);
    let model = req.model.as_str();
    let effort = effort_for(max_tokens);
    let working = working_function(&account, model);
    let candidates = order_functions(working.as_deref(), listed);
    // 4011 多半是整个账号被拦：再换一个入口确认一下就停，不把整份内容挨个发一遍；
    // 刚被拦过的连这一次也省了。
    let mut tries_after_block = usize::from(!recently_blocked(&account));
    let mut blocked = false;
    let mut worst: Option<Refusal> = None;
    for function in &candidates {
        if blocked {
            if tries_after_block == 0 {
                break;
            }
            tries_after_block -= 1;
        }
        let task = build_task_body(
            req,
            channel.session,
            model,
            function,
            &flat,
            &image_ids,
            effort,
        )?;
        let Some(sent) = until_canceled(cancel, send_sealed(channel, &task)).await else {
            return Ok(Some(stopped(String::new(), None)));
        };
        let response = sent?;
        let status = response.status();
        if status.as_u16() == 404 {
            return Ok(None);
        }
        let refusal = if status.is_success() {
            match run_rounds(channel, &req.tools, cancel, on_piece, &task, response).await {
                Ok((outcome, truncated)) => {
                    // 用户一开始就停掉的，看不出这个入口好不好用。
                    if !outcome.content.is_empty() || !outcome.tool_calls.is_empty() {
                        remember_function(&account, model, function);
                        set_blocked(&account, false);
                    }
                    return Ok(Some((outcome, truncated)));
                }
                Err(refusal) => refusal,
            }
        } else {
            Refusal::from_http(status.as_u16(), &response.text().await.unwrap_or_default())
        };
        let serves =
            working.as_ref() == Some(function) || listed.iter().any(|name| name == function);
        if !refusal.may_switch(serves) {
            return Err(refusal.error);
        }
        tracing::info!(function, code = refusal.code, "Trae 这个入口没有接，换下一个");
        forget_function(&account, model, function);
        blocked = blocked || refusal.code == 4011;
        if worst
            .as_ref()
            .is_none_or(|kept| refusal.weight() > kept.weight())
        {
            worst = Some(refusal);
        }
    }
    if blocked {
        set_blocked(&account, true);
    }
    Err(worst.map_or_else(
        || AppError::Other("Trae 没有可用的对话入口".into()),
        |refusal| refusal.error,
    ))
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
        let flat = flatten(&req);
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
        let flat = flatten(&req);
        let task = build_task_body(&req, &session(), "deepseek-v4.1-flash", "solo_work_lite", &flat, &[], "high")
            .unwrap();
        assert_eq!(task["options"]["reasoning_effort_level"], "high");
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

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn functions_that_list_the_model_go_first() {
        let order = order_functions(None, &names(&["solo_agent", "chat_v3", "solo_work_lite"]));
        assert_eq!(&order[..3], &["solo_work_lite", "chat_v3", "solo_agent"]);
        assert!(order.contains(&"builder".to_string()), "其余的排在后面");
        // 只列在受限入口里的模型，先试那个入口。
        let order = order_functions(None, &names(&["solo_agent"]));
        assert_eq!(order[0], "solo_agent");
        assert_eq!(order.len(), DEFAULT_FUNCTIONS.len());
        // 上次成功的排最前；目录没拉到就照默认顺序。
        let order = order_functions(Some("chat_v3"), &names(&["solo_agent"]));
        assert_eq!(&order[..2], &["chat_v3", "solo_agent"]);
        assert_eq!(order_functions(None, &[]), names(&DEFAULT_FUNCTIONS));
    }

    #[test]
    fn working_functions_are_kept_per_account_and_dropped_when_refused() {
        remember_function("acct-a", "m", "chat_v3");
        assert_eq!(working_function("acct-a", "m").as_deref(), Some("chat_v3"));
        assert_eq!(working_function("acct-b", "m"), None, "别的账号不沿用");
        forget_function("acct-a", "m", "solo_agent");
        assert!(working_function("acct-a", "m").is_some(), "拒的不是记住的那个");
        forget_function("acct-a", "m", "chat_v3");
        assert_eq!(working_function("acct-a", "m"), None);

        let session = Session {
            uid: "acct-c".into(),
            ..session()
        };
        remember_function("acct-c", "m", "chat_v3");
        set_blocked("acct-c", true);
        forget_account(&session);
        assert_eq!(working_function("acct-c", "m"), None);
        assert!(!recently_blocked("acct-c"));
    }

    #[test]
    fn cutting_uses_the_same_count_as_the_budget() {
        // 中文每字 0.6、其余 0.4：100 个 token 放得下 166 个汉字、250 个字母。
        assert_eq!(tail_within(&"讲".repeat(1000), 100).chars().count(), 166);
        assert_eq!(tail_within(&"a".repeat(1000), 100).len(), 250);
        assert_eq!(token_cost(&"讲".repeat(166)), 100);
        // 只比预算多一点的讲稿，只该少掉一点。
        let long = "讲".repeat(320_000);
        let kept = tail_within(&long, INPUT_TOKEN_BUDGET).chars().count();
        assert_eq!(kept, 300_000);
    }

    #[test]
    fn the_question_survives_an_oversized_lecture() {
        let system = format!("{}任务规则", "讲".repeat(5000));
        let prompt = fit_prompt(&system, &names(&["User: 写摘要"]), Some(0), 1000);
        assert!(prompt.ends_with("User: 写摘要"), "这次的要求一定在");
        assert!(prompt.contains("任务规则"), "规则在讲稿后面，也留着");
        assert!(prompt.starts_with(CUT_START));
        assert!(token_cost(&prompt) <= 1000);
        assert!(prompt.chars().count() > 1300, "该用的预算要用上");
    }

    #[test]
    fn an_oversized_question_is_cut_not_dropped() {
        let question = format!("User: {}结尾的问题", "问".repeat(5000));
        let blocks = [names(&["User: 早先", "Assistant: 答"]), vec![question]].concat();
        let prompt = fit_prompt("规则", &blocks, Some(2), 1000);
        assert!(prompt.starts_with("规则"));
        assert!(prompt.contains(CUT_START.trim_end()));
        assert!(prompt.ends_with("结尾的问题"));
        assert!(token_cost(&prompt) <= 1000);
        // 两头都太长时各占一份，谁也不会没有。
        let prompt = fit_prompt(&"讲".repeat(9000), &blocks, Some(2), 1000);
        assert!(prompt.contains('讲') && prompt.ends_with("结尾的问题"));
        assert!(token_cost(&prompt) <= 1000);
    }

    #[test]
    fn the_question_stays_while_tools_run() {
        let mut blocks = names(&["User: 很早以前", "User: 这次的问题"]);
        for index in 0..20 {
            blocks.push(format!("Tool result {index}: {}", "数".repeat(200)));
        }
        let prompt = fit_prompt("规则", &blocks, Some(1), 1000);
        assert!(!prompt.contains("很早以前"));
        assert!(prompt.contains("User: 这次的问题"));
        assert!(prompt.contains(OMITTED));
        assert!(prompt.contains("Tool result 19"), "最新的结果在");
        assert!(!prompt.contains("Tool result 2:"));
        assert!(token_cost(&prompt) <= 1000);
        // 放得下就一字不动。
        let small = fit_prompt("规则", &names(&["User: 问"]), Some(0), 1000);
        assert_eq!(small, "规则\n\nUser: 问");
    }

    #[test]
    fn short_replies_think_lightly() {
        assert_eq!(effort_for(Some(64)), "light");
        assert_eq!(effort_for(Some(8192)), "high");
        assert_eq!(effort_for(None), "high");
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
        for body in [
            r#"{"code":4011,"message":"access_rejected [U002]"}"#,
            r#"{"code":4011,"message":"We're sorry, your requests have exceeded the rate limit."}"#,
        ] {
            let error = http_error(403, body);
            assert!(matches!(error, AppError::Permanent(_)));
            let text = error.to_string();
            assert!(text.contains("4011"));
            assert!(!text.to_lowercase().contains("rate"));
            assert!(!text.to_lowercase().contains("limit"));
        }
        let error = http_error(400, r#"{"code":4023,"message":"model config not found"}"#);
        assert!(matches!(error, AppError::Permanent(_)));
        assert!(error.to_string().contains("4023"));
    }

    #[test]
    fn a_plan_1005_blames_the_model_not_the_account() {
        let error = http_error(400, r#"{"code":1005,"message":"","extra":"{\"plan\":2}"}"#);
        assert!(matches!(error, AppError::Permanent(_)), "{error}");
        assert!(error.to_string().contains("套餐"));
        assert!(http_error(400, r#"{"code":1005,"message":""}"#).is_account_failure());
    }

    #[test]
    fn oversized_input_is_recognised_by_its_wording() {
        for error in [
            http_error(500, r#"{"code":5000001,"message":"prompt too long"}"#),
            http_error(500, "input too large"),
            stream_error(&Fault {
                code: "5000001".into(),
                message: "超过上下文长度".into(),
                plan: false,
            }),
            stream_error(&Fault {
                message: "context length exceeded".into(),
                ..Fault::default()
            }),
        ] {
            assert!(matches!(error, AppError::Permanent(_)), "{error}");
            assert!(error.to_string().contains("太长"), "{error}");
        }
    }

    fn fed(text: &str) -> RoundState {
        let mut round = RoundState::default();
        if !round.feed(text.as_bytes(), &mut |_| {}).unwrap() {
            round.flush(&mut |_| {}).unwrap();
        }
        round
    }

    #[test]
    fn a_null_finish_reason_falls_back_to_the_stop_reason() {
        let round = fed(concat!(
            "event: request_completion\n",
            "data: {\"status\":\"completed\",\"finish_reason\":null,\"stop_reason\":\"tool_calls\"}\n\n",
        ));
        assert_eq!(round.finish, "tool_calls");
        let round = fed(concat!(
            "event: request_completion\n",
            "data: {\"status\":\"completed\",\"finish_reason\":\"\",\"stop_reason\":\"length\"}\n\n",
        ));
        assert_eq!(round.finish, "length");
    }

    #[test]
    fn a_plain_json_answer_is_read_as_the_error_it_is() {
        for body in [
            r#"{"code":4245,"message":"enterprise"}"#,
            "{\n  \"code\": 4245,\n  \"message\": \"enterprise\"\n}\n",
            r#"{"error":{"code":"4245","message":"enterprise"}}"#,
        ] {
            let fault = fed(body).error.expect(body);
            assert_eq!(fault.code, "4245");
            assert_eq!(fault.message, "enterprise");
        }
        assert!(fed("<html>oops</html>").error.is_none());
    }

    // ---------- 换入口、续轮、卡住：对着本机的假服务跑一遍 ----------

    use crate::llm::test_server::{plain_client, route, serve, Route, Seen};

    const SSE: &str = "text/event-stream";
    const DONE: &str = "event: context_config\ndata: {\"context_id\":\"c1\"}\n\nevent: output_text_delta\ndata: {\"delta\":\"好\"}\n\nevent: request_completion\ndata: {\"status\":\"completed\",\"finish_reason\":\"stop\"}\n\n";
    const THOUGHT: &str = "event: context_config\ndata: {\"context_id\":\"c1\"}\n\nevent: reasoning_delta\ndata: {\"delta\":\"想\"}\n\nevent: request_completion\ndata: {\"status\":\"completed\"}\n\n";

    fn stream_fault(code: i64) -> Route {
        route(
            "POST",
            V5_PATH,
            200,
            SSE,
            format!("event: error\ndata: {{\"code\":{code},\"message\":\"no\"}}\n\n"),
        )
    }

    fn refused(status: u16, body: &str) -> Route {
        route("POST", V5_PATH, status, "application/json", body)
    }

    fn answer(body: &str) -> Route {
        route("POST", V5_PATH, 200, SSE, body)
    }

    fn question(model: &str) -> ChatRequest {
        ChatRequest {
            model: model.into(),
            system: None,
            cacheable_context: None,
            messages: vec![ChatMessage::user("你好")],
            temperature: 0.0,
            tools: Vec::new(),
            label: "test",
        }
    }

    type Asked = AppResult<Option<(StreamOutcome, bool)>>;

    /// 每个用例用自己的账号：入口记忆和 4011 的记录都是按账号存的全局状态。
    async fn asked(
        uid: &str,
        req: &ChatRequest,
        listed: &[String],
        cancel: &AtomicBool,
        routes: Vec<Route>,
    ) -> (Asked, Vec<Seen>) {
        let (base, seen, _) = serve(routes).await;
        let session = Session {
            uid: uid.into(),
            ..session()
        };
        let client = plain_client();
        let channel = Channel {
            host: &base,
            session: &session,
            client: &client,
            stall: Duration::from_millis(400),
        };
        let out = ask(&channel, req, cancel, &mut |_| {}, listed, None).await;
        let seen = seen.lock().unwrap().clone();
        (out, seen)
    }

    #[tokio::test]
    async fn moves_on_when_a_function_does_not_take_the_model() {
        // 流里报的、非 2xx 报的、200 裸 JSON 报的，一样换。
        let (out, seen) = asked(
            "switch-1",
            &question("m"),
            &[],
            &AtomicBool::new(false),
            vec![
                stream_fault(4023),
                refused(400, r#"{"code":4001,"message":"no"}"#),
                refused(200, r#"{"code":1005,"message":"no"}"#),
                refused(500, r#"{"code":5900000,"message":"no"}"#),
                answer(DONE),
            ],
        )
        .await;
        assert_eq!(out.unwrap().unwrap().0.content, "好");
        assert_eq!(seen.len(), 5);
        assert_eq!(
            working_function("switch-1", "m").as_deref(),
            Some(DEFAULT_FUNCTIONS[4])
        );
    }

    #[tokio::test]
    async fn the_most_telling_refusal_is_reported() {
        let (out, seen) = asked(
            "switch-2",
            &question("m"),
            &[],
            &AtomicBool::new(false),
            vec![
                refused(400, r#"{"code":4001,"message":"no"}"#),
                refused(400, r#"{"code":1005,"message":"","extra":{"plan":2}}"#),
                refused(400, r#"{"code":4001,"message":"no"}"#),
                refused(400, r#"{"code":4001,"message":"no"}"#),
            ],
        )
        .await;
        let error = out.err().unwrap();
        assert!(error.to_string().contains("不在当前套餐"), "{error}");
        assert_eq!(seen.len(), DEFAULT_FUNCTIONS.len());
    }

    #[tokio::test]
    async fn an_empty_wallet_stops_at_a_function_known_to_serve_the_model() {
        let (out, seen) = asked(
            "switch-3",
            &question("m"),
            &names(&["chat_v3"]),
            &AtomicBool::new(false),
            vec![refused(400, r#"{"code":1005,"message":"no"}"#)],
        )
        .await;
        assert!(out.err().unwrap().is_account_failure());
        assert_eq!(seen.len(), 1);
    }

    #[tokio::test]
    async fn a_blocked_account_is_not_tried_everywhere() {
        let blocked = || vec![refused(403, r#"{"code":4011,"message":"access_rejected"}"#)];
        let cancel = AtomicBool::new(false);
        let (out, seen) = asked("blocked-1", &question("m"), &[], &cancel, blocked()).await;
        assert!(out.err().unwrap().to_string().contains("4011"));
        assert_eq!(seen.len(), 2, "换一个入口确认一下就停");
        let (out, seen) = asked("blocked-1", &question("m2"), &[], &cancel, blocked()).await;
        assert!(out.is_err());
        assert_eq!(seen.len(), 1, "刚被拦过，不再换着试");
        // 又通了就恢复原样。
        let (out, _) = asked("blocked-1", &question("m"), &[], &cancel, vec![answer(DONE)]).await;
        assert!(out.is_ok());
        assert!(!recently_blocked("blocked-1"));
    }

    #[tokio::test]
    async fn an_answer_that_already_started_does_not_move_on() {
        let (out, seen) = asked(
            "started-1",
            &question("m"),
            &[],
            &AtomicBool::new(false),
            vec![answer(
                "event: output_text_delta\ndata: {\"delta\":\"半\"}\n\nevent: error\ndata: {\"code\":4023,\"message\":\"no\"}\n\n",
            )],
        )
        .await;
        assert!(out.is_err());
        assert_eq!(seen.len(), 1);
    }

    #[tokio::test]
    async fn stopping_sends_nothing_more() {
        let mut req = question("m");
        req.messages = vec![ChatMessage::user_with_images(
            "看图",
            vec!["data:image/png;base64,AAAA".into()],
        )];
        for req in [question("m"), req] {
            let (out, seen) = asked(
                "stopped-1",
                &req,
                &[],
                &AtomicBool::new(true),
                vec![answer(DONE)],
            )
            .await;
            assert_eq!(out.unwrap().unwrap().0.content, "");
            assert!(seen.is_empty());
        }
        assert_eq!(working_function("stopped-1", "m"), None);
    }

    #[tokio::test]
    async fn a_picture_that_did_not_upload_fails_the_question() {
        let mut req = question("m");
        req.messages = vec![ChatMessage::user_with_images(
            "判这张解答",
            vec!["data:image/png;base64,AAAA".into()],
        )];
        let (out, seen) = asked(
            "image-1",
            &req,
            &[],
            &AtomicBool::new(false),
            vec![answer(DONE)],
        )
        .await;
        let error = out.err().unwrap();
        assert!(error.to_string().contains("图片没传"), "{error}");
        assert!(!error.is_permanent(), "再试一次可能就行");
        assert!(seen.iter().all(|request| request.path != V5_PATH), "没有不带图照问");
    }

    #[tokio::test]
    async fn a_reply_cut_at_the_length_limit_is_kept() {
        let (out, _) = asked(
            "length-1",
            &question("m"),
            &[],
            &AtomicBool::new(false),
            vec![answer(
                "event: output_text_delta\ndata: {\"delta\":\"很长\"}\n\nevent: request_completion\ndata: {\"status\":\"incomplete\",\"finish_reason\":\"length\"}\n\n",
            )],
        )
        .await;
        let (outcome, truncated) = out.unwrap().unwrap();
        assert_eq!(outcome.content, "很长");
        assert!(truncated);
        let (out, _) = asked(
            "length-1",
            &question("m"),
            &[],
            &AtomicBool::new(false),
            vec![answer(
                "event: output_text_delta\ndata: {\"delta\":\"半\"}\n\nevent: request_completion\ndata: {\"status\":\"incomplete\"}\n\n",
            )],
        )
        .await;
        assert!(out.err().unwrap().to_string().contains("提前结束"));
    }

    #[tokio::test]
    async fn an_empty_reply_is_an_error_and_is_not_remembered() {
        let (out, seen) = asked(
            "empty-1",
            &question("m"),
            &[],
            &AtomicBool::new(false),
            vec![answer(THOUGHT)],
        )
        .await;
        let error = out.err().unwrap();
        assert!(error.to_string().contains("空回复"), "{error}");
        assert!(!error.is_permanent());
        assert_eq!(seen.len(), 1 + MAX_THINK_ROUNDS);
        assert_eq!(working_function("empty-1", "m"), None);
    }

    #[tokio::test]
    async fn a_refused_follow_up_says_why() {
        let (out, _) = asked(
            "follow-1",
            &question("m"),
            &[],
            &AtomicBool::new(false),
            vec![
                answer(THOUGHT),
                refused(401, r#"{"code":1001,"message":"expired"}"#),
            ],
        )
        .await;
        let error = out.err().unwrap();
        assert!(error.is_account_failure(), "{error}");
        assert!(error.to_string().contains("登录"), "{error}");
    }

    #[tokio::test]
    async fn a_model_that_only_sends_notices_is_stopped() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 256 * 1024];
            let _ = socket.read(&mut buf).await;
            let _ = socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n")
                .await;
            while socket
                .write_all(b"event: progress_notice\ndata: {\"text\":\"queued\"}\n\n")
                .await
                .is_ok()
            {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        });
        let session = session();
        let client = plain_client();
        let channel = Channel {
            host: &base,
            session: &session,
            client: &client,
            stall: Duration::from_millis(400),
        };
        let cancel = AtomicBool::new(false);
        let out = tokio::time::timeout(
            Duration::from_secs(10),
            ask(&channel, &question("m"), &cancel, &mut |_| {}, &[], None),
        )
        .await
        .expect("到点就停，不干等");
        let error = out.err().unwrap();
        assert!(error.to_string().contains("没有写出任何内容"), "{error}");
    }
}
