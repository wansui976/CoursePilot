//! 用 ChatGPT 套餐额度（OpenAI 官方的 Sign in with ChatGPT，给开源和本地应用的「token sharing」）。
//!
//! 和 WorkBuddy / Qoder / Trae 不同，这是**官方**接法：用户在浏览器里登录 ChatGPT、同意
//! 「CoursePilot」用他的套餐，请求发往公开的 `api.openai.com/v1/responses`，用量在
//! ChatGPT 设置 → 用量里看得到、能限额。接法照 OpenAI 的开源接入说明（developers.openai.com/siwc）：
//!
//! - **登录**：授权码 + PKCE（S256）、state、OIDC nonce，回调只能是
//!   `http://127.0.0.1:<端口>/auth/callback`（只有端口能变）。第一次用 `dynamic_agent_client`
//!   注册，回调带回 OpenAI 给这个账号发的 client_id，之后登录都用它（不重复注册）；每台设备
//!   一个不透明的 `ext_agent_host_id`（`urn:uuid:`）。scope 是 `openid profile email
//!   offline_access resource.invoke chatgpt.tokens.use.direct`，resource 是 `https://api.openai.com/v1`。
//! - **两样授权分开**：登录成功不等于允许用套餐——令牌应答里的 scope 有
//!   `chatgpt.tokens.use.direct` 才算；没有就留着登录、提示「重新授权」（`prompt=consent`）。
//! - **令牌**：访问令牌约一小时，续期令牌一次性、每次续期都轮换，所以续期串行、新的一到手就存。
//!   终止性的错误码（`invalid_grant` 之类）说明续期令牌没用了，要重新登录。退出时尽力吊销。
//! - **请求**：只走 Responses API，恒为 `stream:true`、`store:false`；系统提示用 developer 角色
//!   （system 会被拒）；不发 temperature、max_output_tokens 这些预览期不收的字段；自己的函数工具
//!   放进开头一条 `additional_tools`（developer）输入项里。
//! - **额度用完不换路**：`subscription_sharing_usage_limit_exceeded` 原样告诉用户、给用量页链接，
//!   绝不悄悄改用 API Key 或别的模型。
//! - **后台用要另外同意**：导入后自动生成这类没人点的活儿，默认不用套餐（[`background_allowed`]），
//!   用户在这份配置里打开「后台任务也用套餐」才用。
//!
//! 接法：Base URL 主机是 `chatgpt.com` 的 OpenAI 兼容配置就是它（和 WorkBuddy 一样按主机认，不加新的
//! 协议种类）；请求地址写死，不拿配置里的 base_url 拼。令牌、续期令牌只存本机钥匙串
//! （`secret_chatgpt_session`），不同步。

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::models::{ModelCapabilities, ModelInfo};
use crate::llm::openai::{self, StreamWait};
use crate::llm::{
    take_sse_line, ChatMessage, ChatRequest, ChatResponse, StreamOutcome, StreamPiece, ToolCall,
    Usage,
};
use base64::Engine as _;
use rand::RngCore as _;
use reqwest::header::CONTENT_TYPE;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Digest as _;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// 配置的 Base URL 落在这个主机上就按 ChatGPT 套餐处理（只用来认出这份配置）。
pub const MARKER_HOST: &str = "chatgpt.com";
/// 预设里填的 Base URL。
pub const PRESET_BASE_URL: &str = "https://chatgpt.com";
/// 用户在 ChatGPT 里看用量、给应用限额的地方。额度用完、吊销没确认时都指向这里。
pub const USAGE_URL: &str = "https://chatgpt.com/settings/usage";
/// 用户同意时看到的应用名。每台设备都用同一个。
const APP_NAME: &str = "CoursePilot";
const ISSUER: &str = "https://auth.openai.com";
/// 令牌给哪个资源用：登录、换令牌、续期都要带同一个。
const RESOURCE: &str = "https://api.openai.com/v1";
/// 第一次注册用的占位 client_id。它不是能存下来的 id：回调会带回真正发给这个账号的那个。
const REGISTRATION_CLIENT_ID: &str = "dynamic_agent_client";
const PLAN_SCOPE: &str = "chatgpt.tokens.use.direct";
const SCOPE: &str = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
/// 先试官方示例的端口，被占了换一个，再不行让系统给一个（OpenAI 只让端口变）。
const CALLBACK_PORTS: &[u16] = &[1455, 1457, 0];
const SESSION_SECRET: &str = "chatgpt_session";
const REGISTRATION_SECRET: &str = "chatgpt_registration";
/// 「后台任务也用套餐」（设置表，只存本机；只能经 `cmd_chatgpt_set_background` 写）。
pub const BACKGROUND_SETTING: &str = "chatgpt_background";
/// 离到期不到五分钟就续期。
const REFRESH_SKEW_SECS: i64 = 5 * 60;
/// 令牌应答没写有效期时按一小时算（官方说访问令牌一小时）。
const DEFAULT_TOKEN_LIFETIME_SECS: i64 = 3600;
/// 续期失败（网络、5xx）后一分钟内不再试，别每个请求都去撞一次。
const REFRESH_COOLDOWN: Duration = Duration::from_secs(60);
/// 浏览器里等用户登录、同意的上限。
const LOGIN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// ID 令牌的时间检查放宽一分钟（本机时钟可能差一点）。
const CLOCK_SKEW_SECS: i64 = 60;

/// 回调带 `error=access_denied` 时给用户看的话（浏览器里那一页和设置里同一句）。
const ACCESS_DENIED: &str = "没有拿到授权：在浏览器里取消了，或者这个 ChatGPT 账号（或选的工作空间）不能把套餐额度给其他应用用——OpenAI 只对 Plus、Pro 开放。可以换一个 Plus 或 Pro 账号再登录，或者先用自己 API Key 的模型";

/// 换授权码时令牌接口回 `invalid_grant`（授权码过期、用过或对不上）时给用户看的话。
const EXCHANGE_INVALID_GRANT: &str = "授权码没换成令牌（OpenAI 说它已失效：invalid_grant）。再登录一次就行，会沿用已经注册好的应用，不用重新注册";

/// 续期令牌已经没用了：要重新登录。
const TERMINAL_REFRESH_ERRORS: &[&str] = &[
    "invalid_grant",
    "invalid_refresh_token",
    "token_expired",
    "refresh_token_expired",
    "refresh_token_invalidated",
    "refresh_token_reused",
    "invalid_client",
];

/// 两个主机。生产只用 [`Endpoints::official`]；测试换成本机假服务。
#[derive(Debug, Clone)]
pub(crate) struct Endpoints {
    /// 登录、换令牌、续期、吊销（`auth.openai.com`）。
    pub auth: String,
    /// Responses 和模型目录（`api.openai.com/v1`）。
    pub api: String,
}

impl Endpoints {
    pub(crate) fn official() -> Self {
        Self {
            auth: ISSUER.into(),
            api: RESOURCE.into(),
        }
    }

    fn authorize_url(&self) -> String {
        format!("{}/api/accounts/authorize", self.auth)
    }

    fn token_url(&self) -> String {
        format!("{}/api/accounts/oauth/token", self.auth)
    }

    fn discovery_url(&self) -> String {
        format!("{}/.well-known/openid-configuration", self.auth)
    }

    pub(crate) fn responses_url(&self) -> String {
        format!("{}/responses", self.api)
    }

    fn models_url(&self) -> String {
        format!("{}/models", self.api)
    }
}

/// 这份配置是不是 ChatGPT 套餐：只认主机（大小写不计）。
pub fn is_chatgpt(base_url: &str) -> bool {
    reqwest::Url::parse(base_url.trim())
        .ok()
        .and_then(|url| {
            url.host_str().map(|host| {
                host.eq_ignore_ascii_case(MARKER_HOST)
                    || host.eq_ignore_ascii_case(&format!("www.{MARKER_HOST}"))
            })
        })
        .unwrap_or(false)
}

pub fn is_chatgpt_profile(profile: &crate::llm::profiles::LlmProfile) -> bool {
    profile.kind == crate::llm::profiles::ProviderKind::Openai && is_chatgpt(&profile.base_url)
}

fn client() -> AppResult<reqwest::Client> {
    crate::net_proxy::client_builder()
        .timeout(REQUEST_TIMEOUT)
        .connect_timeout(crate::llm::factory::LLM_CONNECT_TIMEOUT)
        // 令牌接口不跟跳转：跳到别处的地址不该收到授权码和续期令牌。
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| AppError::Other(format!("无法创建网络客户端：{error}")))
}

fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

fn random_token(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buf)
}

fn snippet(body: &str) -> String {
    let compact = body.split_whitespace().collect::<Vec<_>>().join(" ");
    compact.chars().take(300).collect()
}

// ---------- 本机存的东西 ----------

/// 这台设备的注册：设备号（第一次用时生成，之后一直用同一个），和 OpenAI 发给账号的 client_id。
/// 退出登录不删它：再登录同一个账号时沿用这次注册，不在用户的 ChatGPT 里多出一个「CoursePilot」。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct Registration {
    pub host_id: String,
    #[serde(default)]
    pub client_id: Option<String>,
    /// 注册所属账号（ID 令牌的 `sub`）。沿用注册时，登录回来的必须是同一个账号。
    #[serde(default)]
    pub subject: Option<String>,
}

async fn load_registration(db: &Db) -> AppResult<Registration> {
    let saved = crate::llm::keychain::get_secret(db, REGISTRATION_SECRET)
        .await?
        .and_then(|raw| serde_json::from_str::<Registration>(&raw).ok())
        .filter(|reg| reg.host_id.starts_with("urn:uuid:"));
    if let Some(saved) = saved {
        return Ok(saved);
    }
    let fresh = Registration {
        host_id: format!("urn:uuid:{}", uuid::Uuid::new_v4()),
        client_id: None,
        subject: None,
    };
    save_registration(db, &fresh).await?;
    Ok(fresh)
}

async fn save_registration(db: &Db, reg: &Registration) -> AppResult<()> {
    crate::llm::keychain::set_secret(db, REGISTRATION_SECRET, &serde_json::to_string(reg)?).await
}

/// 存在钥匙串里的登录状态。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Session {
    pub client_id: String,
    pub access_token: String,
    pub refresh_token: String,
    /// 令牌应答里**实际给了**的 scope（不是我们要的那串）。
    #[serde(default)]
    pub scope: String,
    /// 访问令牌到期（Unix 秒）。
    #[serde(default)]
    pub expires_at: i64,
    pub subject: String,
    #[serde(default)]
    pub email: Option<String>,
    /// ID 令牌里带的套餐名（plus、pro…），没有就不写。
    #[serde(default)]
    pub plan_type: Option<String>,
    /// 续期令牌被拒（终止性错误码）：不再续，等用户重新登录。
    #[serde(default)]
    pub refresh_dead: bool,
}

impl Session {
    fn plan_granted(&self) -> bool {
        scope_grants_plan(&self.scope)
    }

    fn needs_refresh(&self, now: i64) -> bool {
        !self.refresh_dead && self.expires_at - now <= REFRESH_SKEW_SECS
    }
}

fn scope_grants_plan(scope: &str) -> bool {
    scope.split_whitespace().any(|s| s == PLAN_SCOPE)
}

async fn load_session(db: &Db) -> AppResult<Option<Session>> {
    let Some(raw) = crate::llm::keychain::get_secret(db, SESSION_SECRET).await? else {
        return Ok(None);
    };
    Ok(serde_json::from_str::<Session>(&raw)
        .ok()
        .filter(|session| !session.access_token.trim().is_empty()))
}

async fn save_session(db: &Db, session: &Session) -> AppResult<()> {
    crate::llm::keychain::set_secret(db, SESSION_SECRET, &serde_json::to_string(session)?).await
}

// ---------- 交给 Provider 的凭据 ----------

/// 这次请求能不能发。和 Trae 一样，经 `api_key_for` 交给 `build_provider` 的是一小段 JSON：
/// 除了令牌，还要说明「没同意用套餐」「登录已失效」这两种情况——它们在发请求之前就该说清楚。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CredentialStatus {
    Ready,
    /// 登录了，但用户没允许 CoursePilot 用套餐。
    NoPlan,
    /// 续期令牌没用了，访问令牌也过期了。
    Expired,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Credential {
    pub access_token: String,
    pub status: CredentialStatus,
}

impl Credential {
    pub fn encode(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }

    /// 读不出来（老数据、被改坏）就当登录失效，请求前就说清楚，不把一段乱码当令牌发出去。
    pub fn decode(raw: &str) -> Self {
        serde_json::from_str(raw).unwrap_or(Self {
            access_token: String::new(),
            status: CredentialStatus::Expired,
        })
    }

    /// 发请求之前的检查：没同意用套餐、登录失效都不发。
    fn ready(&self) -> AppResult<&str> {
        match self.status {
            CredentialStatus::Ready if !self.access_token.is_empty() => Ok(&self.access_token),
            CredentialStatus::NoPlan => Err(AppError::account(
                "这个 ChatGPT 账号登录了，但还没允许 CoursePilot 用套餐额度：到「设置 → 大模型」里 ChatGPT 那份配置点「重新授权」，在浏览器里勾上允许用套餐。"
                    .to_string(),
            )),
            _ => Err(relogin_error("登录已过期")),
        }
    }
}

fn relogin_error(detail: &str) -> AppError {
    AppError::account(format!(
        "ChatGPT 登录已失效：请到「设置 → 大模型」重新登录 ChatGPT。（{detail}）"
    ))
}

/// 上次续期失败的时刻；锁同时把续期串起来（续期令牌一次性，两个并发续期会把对方作废）。
static REFRESH_STATE: LazyLock<tokio::sync::Mutex<Option<Instant>>> =
    LazyLock::new(|| tokio::sync::Mutex::new(None));

/// 这次请求要用的凭据（编码成字符串交给 `build_provider`）；没登录是 None（按「没配好」处理）。
/// 快过期时先续期；续期一时失败照样用旧的（还没到期就还能用）。
pub async fn access_token(db: &Db) -> AppResult<Option<String>> {
    Ok(
        credential_at(db, &Endpoints::official(), &client()?, now_secs())
            .await?
            .map(|credential| credential.encode()),
    )
}

pub(crate) async fn credential_at(
    db: &Db,
    endpoints: &Endpoints,
    client: &reqwest::Client,
    now: i64,
) -> AppResult<Option<Credential>> {
    let mut last_failure = REFRESH_STATE.lock().await;
    let Some(mut session) = load_session(db).await? else {
        return Ok(None);
    };
    let cooling = last_failure.is_some_and(|at| at.elapsed() < REFRESH_COOLDOWN);
    if session.needs_refresh(now) && !cooling {
        match refresh(endpoints, client, &session, now).await {
            Ok(fresh) => {
                session = fresh;
                save_session(db, &session).await?;
                *last_failure = None;
            }
            Err(RefreshError::Terminal(reason)) => {
                tracing::warn!(%reason, "ChatGPT 续期令牌被拒，要重新登录");
                session.refresh_dead = true;
                save_session(db, &session).await?;
            }
            Err(RefreshError::Transient(reason)) => {
                tracing::warn!(%reason, "ChatGPT 令牌续期失败，先用旧的");
                *last_failure = Some(Instant::now());
            }
        }
    }
    let status = if session.refresh_dead && session.expires_at <= now {
        CredentialStatus::Expired
    } else if !session.plan_granted() {
        CredentialStatus::NoPlan
    } else {
        CredentialStatus::Ready
    };
    Ok(Some(Credential {
        access_token: session.access_token,
        status,
    }))
}

#[derive(Debug)]
enum RefreshError {
    /// 续期令牌没用了（被拒、过期、重放）。
    Terminal(String),
    /// 网络、5xx：过会儿还能试。
    Transient(String),
}

async fn refresh(
    endpoints: &Endpoints,
    client: &reqwest::Client,
    session: &Session,
    now: i64,
) -> Result<Session, RefreshError> {
    let form = [
        ("grant_type", "refresh_token"),
        ("refresh_token", session.refresh_token.as_str()),
        ("client_id", session.client_id.as_str()),
        ("resource", RESOURCE),
    ];
    let reply = post_token(endpoints, client, &form)
        .await
        .map_err(|error| match error {
            TokenError::Rejected { code, message } if is_terminal(&code) => {
                RefreshError::Terminal(format!("{code}: {message}"))
            }
            other => RefreshError::Transient(other.to_string()),
        })?;
    let mut fresh = session.clone();
    fresh.access_token = reply.access_token;
    fresh.refresh_token = reply.refresh_token;
    fresh.expires_at = now + reply.expires_in.unwrap_or(DEFAULT_TOKEN_LIFETIME_SECS);
    // 续期应答不写 scope 就是沿用原来的授权；写了就以它为准（收窄了、没了套餐权限都照实记）。
    if let Some(scope) = reply.scope {
        fresh.scope = scope;
    }
    if let Some(claims) = reply.id_token.as_deref().and_then(jwt_claims) {
        // 续期回来的身份必须还是这个账号；对不上就别用这套令牌。
        if claims.get("sub").and_then(Value::as_str) != Some(session.subject.as_str()) {
            return Err(RefreshError::Terminal(
                "续期回来的令牌不是这个账号的".into(),
            ));
        }
        absorb_identity(&mut fresh, &claims);
    }
    fresh.refresh_dead = false;
    Ok(fresh)
}

fn is_terminal(code: &str) -> bool {
    TERMINAL_REFRESH_ERRORS.contains(&code)
}

#[derive(Debug)]
struct TokenReply {
    access_token: String,
    refresh_token: String,
    id_token: Option<String>,
    scope: Option<String>,
    expires_in: Option<i64>,
}

#[derive(Debug)]
enum TokenError {
    /// 令牌接口明确拒了（带 OAuth 错误码）。
    Rejected { code: String, message: String },
    /// 网络、5xx、应答读不懂。
    Failed(String),
}

impl std::fmt::Display for TokenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TokenError::Rejected { code, message } if message.is_empty() => write!(f, "{code}"),
            TokenError::Rejected { code, message } => write!(f, "{code}: {message}"),
            TokenError::Failed(message) => f.write_str(message),
        }
    }
}

async fn post_token(
    endpoints: &Endpoints,
    client: &reqwest::Client,
    form: &[(&str, &str)],
) -> Result<TokenReply, TokenError> {
    let resp = client
        .post(endpoints.token_url())
        .header(reqwest::header::ACCEPT, "application/json")
        .form(form)
        .send()
        .await
        .map_err(|error| TokenError::Failed(format!("连不上 ChatGPT 的登录服务：{error}")))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    if !status.is_success() {
        let code = value
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| {
                value
                    .pointer("/error/code")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            });
        let message = value
            .get("error_description")
            .or_else(|| value.pointer("/error/message"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        return Err(match code {
            Some(code) if status.is_client_error() => TokenError::Rejected { code, message },
            _ => TokenError::Failed(format!("ChatGPT 登录服务 {status}: {}", snippet(&text))),
        });
    }
    let field = |key: &str| {
        value
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let (Some(access_token), Some(refresh_token)) = (field("access_token"), field("refresh_token"))
    else {
        return Err(TokenError::Failed(
            "ChatGPT 登录服务的应答里没有令牌".into(),
        ));
    };
    Ok(TokenReply {
        access_token,
        refresh_token,
        id_token: field("id_token"),
        scope: value
            .get("scope")
            .and_then(Value::as_str)
            .map(str::to_string),
        expires_in: value
            .get("expires_in")
            .and_then(Value::as_i64)
            .filter(|secs| *secs > 0),
    })
}

fn jwt_claims(token: &str) -> Option<Value> {
    let payload = token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload.trim_end_matches('='))
        .ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// 邮箱、套餐名：顶层声明优先，OpenAI 自己命名空间里的其次。
fn absorb_identity(session: &mut Session, claims: &Value) {
    let email = claims
        .get("email")
        .or_else(|| claims.pointer("/https:~1~1api.openai.com~1profile/email"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());
    if let Some(email) = email {
        session.email = Some(email.to_string());
    }
    let plan = claims
        .pointer("/https:~1~1api.openai.com~1auth/chatgpt_plan_type")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());
    if let Some(plan) = plan {
        session.plan_type = Some(plan.to_string());
    }
}

/// 检查换来的 ID 令牌：签发方、给的是不是这个 client、没过期、带着这次登录的 nonce、有账号。
///
/// 不验签名：它是我们直接从令牌接口经 TLS 拿到的，OpenID Connect Core 1.0 §3.1.3.7 允许以此代替。
pub(crate) fn validate_id_token(
    token: &str,
    client_id: &str,
    nonce: &str,
    now: i64,
) -> Result<Value, String> {
    let claims = jwt_claims(token).ok_or("ID 令牌读不出来")?;
    if claims.get("iss").and_then(Value::as_str) != Some(ISSUER) {
        return Err("ID 令牌不是 OpenAI 签发的".into());
    }
    let audience_ok = match claims.get("aud") {
        Some(Value::String(aud)) => aud == client_id,
        Some(Value::Array(list)) => list.iter().any(|a| a.as_str() == Some(client_id)),
        _ => false,
    };
    if !audience_ok {
        return Err("ID 令牌不是发给这次登录的".into());
    }
    let exp = claims.get("exp").and_then(Value::as_i64).unwrap_or(0);
    if exp + CLOCK_SKEW_SECS < now {
        return Err("ID 令牌已经过期，再登录一次".into());
    }
    if claims.get("nonce").and_then(Value::as_str) != Some(nonce) {
        return Err("ID 令牌不是这次登录的，再登录一次".into());
    }
    if !matches!(claims.get("sub").and_then(Value::as_str), Some(sub) if !sub.is_empty()) {
        return Err("ID 令牌里没有账号".into());
    }
    Ok(claims)
}

// ---------- 登录 ----------

/// 怎么登录：沿用这台设备的注册（默认）、换一个账号（新注册）、或者只是重新问一次「允许用套餐」。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoginMode {
    Default,
    NewAccount,
    Consent,
}

/// 一次登录要记住的东西：回调和换令牌都要对得上。
#[derive(Debug, Clone)]
pub(crate) struct Flow {
    pub state: String,
    pub nonce: String,
    pub verifier: String,
    pub redirect_uri: String,
    /// 沿用的 client_id；None 是新注册（用 `dynamic_agent_client`，回调带回真正的 id）。
    pub client_id: Option<String>,
    /// 沿用注册时，登录回来必须还是这个账号。
    pub subject: Option<String>,
    pub host_id: String,
    pub consent: bool,
}

impl Flow {
    pub(crate) fn new(reg: &Registration, mode: LoginMode, port: u16) -> Self {
        let reuse = mode != LoginMode::NewAccount;
        Self {
            state: random_token(32),
            nonce: random_token(32),
            verifier: random_token(64),
            redirect_uri: format!("http://127.0.0.1:{port}/auth/callback"),
            client_id: reg.client_id.clone().filter(|_| reuse),
            subject: reg.subject.clone().filter(|_| reuse),
            host_id: reg.host_id.clone(),
            consent: mode == LoginMode::Consent,
        }
    }

    fn challenge(&self) -> String {
        let digest = sha2::Sha256::digest(self.verifier.as_bytes());
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
    }

    /// 浏览器里打开的授权页。不带 ID 令牌（链接会显示在设置页上、能复制）。
    pub(crate) fn authorize_url(&self, endpoints: &Endpoints) -> String {
        let mut url = reqwest::Url::parse(&endpoints.authorize_url()).expect("固定地址能解析");
        {
            let mut query = url.query_pairs_mut();
            query
                .append_pair("response_type", "code")
                .append_pair(
                    "client_id",
                    self.client_id.as_deref().unwrap_or(REGISTRATION_CLIENT_ID),
                )
                .append_pair("redirect_uri", &self.redirect_uri)
                .append_pair("scope", SCOPE)
                .append_pair("resource", RESOURCE)
                .append_pair("state", &self.state)
                .append_pair("nonce", &self.nonce)
                .append_pair("code_challenge", &self.challenge())
                .append_pair("code_challenge_method", "S256")
                .append_pair("ext_agent_host_id", &self.host_id);
            // 应用名只在新注册时给：用户同意时看到的就是它。
            if self.client_id.is_none() {
                query.append_pair("agent_name_hint", APP_NAME);
            }
            if self.consent {
                query.append_pair("prompt", "consent");
            }
        }
        url.to_string()
    }

    /// 读回调的查询串。state 对不上的不归这次登录管（返回 None，接着等）；对上了就给出结论：
    /// 授权码和 client_id，或者用户拒绝、注册不完整这类说得清的原因。
    pub(crate) fn read_callback(
        &self,
        params: &[(String, String)],
    ) -> Option<Result<(String, String), String>> {
        let mut seen: HashMap<&str, &str> = HashMap::new();
        let mut repeated = false;
        for (key, value) in params {
            if seen.insert(key.as_str(), value.as_str()).is_some() {
                if key == "state" {
                    return None;
                }
                repeated = true;
            }
        }
        // 先认 state 再看别的：登录那几分钟里任何网页都能让浏览器请求一次本机回调地址，
        // state 对不上的一律不理，不能让它用一个重复参数把这次登录打断。
        if seen.get("state") != Some(&self.state.as_str()) {
            return None;
        }
        if repeated {
            // 同一个参数出现两次：不猜哪个是真的。
            return Some(Err("授权回调的参数重复了，请重新登录".into()));
        }
        if let Some(iss) = seen.get("iss") {
            if *iss != ISSUER {
                return Some(Err("授权回调不是 OpenAI 发来的，请重新登录".into()));
            }
        }
        if let Some(error) = seen.get("error") {
            return Some(Err(if *error == "access_denied" {
                // 自己点了取消，和账号 / 工作空间不够格（同意页写「所需权限不可用」、「继续」是灰的，
                // 只能点取消）回来都是 access_denied，分不出来，所以两样都说。
                ACCESS_DENIED.into()
            } else {
                format!("授权没有完成：{error}")
            }));
        }
        let Some(code) = seen.get("code").filter(|c| !c.is_empty()) else {
            return Some(Err("授权回调里没有授权码，请重新登录".into()));
        };
        let callback_client = seen.get("client_id").copied().unwrap_or_default();
        let client_id = match &self.client_id {
            Some(saved) => {
                if !callback_client.is_empty() && callback_client != saved {
                    return Some(Err(
                        "授权回调里的应用注册和这台设备的对不上，请点「换个账号登录」重新注册"
                            .into(),
                    ));
                }
                saved.clone()
            }
            None => {
                if callback_client.is_empty() || callback_client == REGISTRATION_CLIENT_ID {
                    return Some(Err(
                        "注册没有完成：授权回调里没有 OpenAI 发的应用编号，请重新登录".into(),
                    ));
                }
                callback_client.to_string()
            }
        };
        Some(Ok((code.to_string(), client_id)))
    }

    /// 拿授权码换令牌，检查 ID 令牌，整理成要存的登录状态。
    pub(crate) async fn exchange(
        &self,
        endpoints: &Endpoints,
        client: &reqwest::Client,
        code: &str,
        client_id: &str,
        now: i64,
    ) -> Result<Session, String> {
        let form = [
            ("grant_type", "authorization_code"),
            ("code", code),
            ("code_verifier", self.verifier.as_str()),
            ("redirect_uri", self.redirect_uri.as_str()),
            ("client_id", client_id),
            ("resource", RESOURCE),
        ];
        let reply = post_token(endpoints, client, &form)
            .await
            .map_err(|error| match error {
                // OpenAI 的接入说明（Sign in with ChatGPT · 换授权码那一步）：换令牌回 invalid_grant
                // 就丢掉这个授权码，用这次拿到的应用编号重新授权。编号在换令牌之前已经存好
                // （`finish_login`），所以让用户再登录一次就行，不会再注册一个新应用。
                TokenError::Rejected { code, .. } if code == "invalid_grant" => {
                    EXCHANGE_INVALID_GRANT.to_string()
                }
                other => format!("换取令牌失败：{other}"),
            })?;
        let id_token = reply
            .id_token
            .as_deref()
            .ok_or("ChatGPT 没有给账号信息（ID 令牌），请重新登录")?;
        let claims = validate_id_token(id_token, client_id, &self.nonce, now)?;
        let subject = claims
            .get("sub")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        if let Some(expected) = &self.subject {
            if expected != &subject {
                return Err(
                    "这次登录的是另一个 ChatGPT 账号。要换账号，请点「换个账号登录」".into(),
                );
            }
        }
        let mut session = Session {
            client_id: client_id.to_string(),
            access_token: reply.access_token,
            refresh_token: reply.refresh_token,
            scope: reply.scope.unwrap_or_default(),
            expires_at: now + reply.expires_in.unwrap_or(DEFAULT_TOKEN_LIFETIME_SECS),
            subject,
            email: None,
            plan_type: None,
            refresh_dead: false,
        };
        absorb_identity(&mut session, &claims);
        Ok(session)
    }
}

/// 开始登录：浏览器里要打开的授权页，和拿来等结果的编号。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginStart {
    pub id: String,
    pub url: String,
}

/// 设置页上显示的账号：不带令牌。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountView {
    pub email: Option<String>,
    pub plan_type: Option<String>,
    /// 用户允许了 CoursePilot 用套餐额度。
    pub plan_granted: bool,
    /// 续期令牌没用了：要重新登录。
    pub expired: bool,
}

impl AccountView {
    fn of(session: &Session, now: i64) -> Self {
        Self {
            email: session.email.clone(),
            plan_type: session.plan_type.clone(),
            plan_granted: session.plan_granted(),
            expired: session.refresh_dead && session.expires_at <= now,
        }
    }
}

struct PendingLogin {
    outcome: Option<Result<AccountView, String>>,
    abort: Option<tokio::task::AbortHandle>,
}

/// 进行中的登录。同一时刻只留一轮：重新开始会掐掉旧的（它占着回调端口）。
static LOGINS: LazyLock<std::sync::Mutex<HashMap<String, PendingLogin>>> =
    LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

fn logins() -> std::sync::MutexGuard<'static, HashMap<String, PendingLogin>> {
    LOGINS.lock().unwrap_or_else(|e| e.into_inner())
}

fn settle(id: &str, outcome: Result<AccountView, String>) {
    if let Some(entry) = logins().get_mut(id) {
        entry.outcome = Some(outcome);
        entry.abort = None;
    }
}

pub async fn start_login(db: &Db, mode: LoginMode) -> AppResult<LoginStart> {
    start_login_at(db, Endpoints::official(), client()?, mode, CALLBACK_PORTS).await
}

pub(crate) async fn start_login_at(
    db: &Db,
    endpoints: Endpoints,
    client: reqwest::Client,
    mode: LoginMode,
    ports: &[u16],
) -> AppResult<LoginStart> {
    // 旧的那轮还在等就掐掉，把端口让出来。
    for (_, entry) in logins().drain() {
        if let Some(abort) = entry.abort {
            abort.abort();
        }
    }
    let reg = load_registration(db).await?;
    let mut bound = None;
    for port in ports {
        if let Ok(listener) = tokio::net::TcpListener::bind(("127.0.0.1", *port)).await {
            bound = Some(listener);
            break;
        }
    }
    let listener = bound.ok_or_else(|| {
        AppError::Other("本机开不了接收登录回调的端口（127.0.0.1），请稍后再试".into())
    })?;
    let port = listener.local_addr()?.port();
    let flow = Flow::new(&reg, mode, port);
    let url = flow.authorize_url(&endpoints);
    let id = uuid::Uuid::new_v4().to_string();
    logins().insert(
        id.clone(),
        PendingLogin {
            outcome: None,
            abort: None,
        },
    );
    let task_id = id.clone();
    let db = db.clone();
    let task = tokio::spawn(async move {
        let outcome = match tokio::time::timeout(
            LOGIN_TIMEOUT,
            serve_callback(listener, Arc::new(flow), &db, &endpoints, &client, reg),
        )
        .await
        {
            Ok(outcome) => outcome,
            Err(_) => Err("等太久了，浏览器里一直没有完成登录，请重新登录".into()),
        };
        settle(&task_id, outcome);
    });
    if let Some(entry) = logins().get_mut(&id) {
        if entry.outcome.is_none() {
            entry.abort = Some(task.abort_handle());
        }
    }
    Ok(LoginStart { id, url })
}

/// 浏览器里登录完了没有：完了返回账号；还在等是 None（前端隔两秒再问）；失败报原因。
pub fn poll_login(id: &str) -> AppResult<Option<AccountView>> {
    let mut pending = logins();
    let Some(entry) = pending.get(id) else {
        return Err(AppError::Other("这次登录已经结束了，请重新登录".into()));
    };
    if entry.outcome.is_none() {
        return Ok(None);
    }
    match pending.remove(id).and_then(|entry| entry.outcome) {
        Some(Ok(view)) => Ok(Some(view)),
        Some(Err(message)) => Err(AppError::Other(message)),
        None => Ok(None),
    }
}

/// 不等了：关掉回调端口。
pub fn cancel_login(id: &str) {
    if let Some(entry) = logins().remove(id) {
        if let Some(abort) = entry.abort {
            abort.abort();
        }
    }
}

/// 在回调端口上等浏览器回来。每个连接单独处理：浏览器会预连接、会顺手要 favicon，
/// 一个连上了不说话的连接不能挡住真正的回调。
async fn serve_callback(
    listener: tokio::net::TcpListener,
    flow: Arc<Flow>,
    db: &Db,
    endpoints: &Endpoints,
    client: &reqwest::Client,
    reg: Registration,
) -> Result<AccountView, String> {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Callback>(4);
    let accept = tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((socket, _)) => {
                    tokio::spawn(handle_connection(socket, tx.clone()));
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        }
    });
    // 这一轮结束（成功、失败、被取消）就关掉端口。
    let _accept = AbortOnDrop(accept.abort_handle());
    while let Some((params, reply)) = rx.recv().await {
        let outcome = match flow.read_callback(&params) {
            None => {
                let _ = reply.send(Page::stale());
                continue;
            }
            Some(Err(message)) => Err(message),
            Some(Ok((code, client_id))) => {
                finish_login(&flow, db, endpoints, client, &reg, &code, &client_id).await
            }
        };
        let _ = reply.send(match &outcome {
            Ok(view) if view.plan_granted => Page::done(),
            Ok(_) => Page::no_plan(),
            Err(message) => Page::failed(message),
        });
        return outcome;
    }
    Err("接收登录回调的端口意外关了，请重新登录".into())
}

type Callback = (Vec<(String, String)>, tokio::sync::oneshot::Sender<Page>);

struct AbortOnDrop(tokio::task::AbortHandle);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn finish_login(
    flow: &Flow,
    db: &Db,
    endpoints: &Endpoints,
    client: &reqwest::Client,
    reg: &Registration,
    code: &str,
    client_id: &str,
) -> Result<AccountView, String> {
    // 先把 OpenAI 发的 client_id 记下：换令牌万一失败，下次登录还能沿用这次注册。
    let mut reg = reg.clone();
    if reg.client_id.as_deref() != Some(client_id) {
        reg.client_id = Some(client_id.to_string());
        reg.subject = None;
        let _ = save_registration(db, &reg).await;
    }
    let now = now_secs();
    let session = flow
        .exchange(endpoints, client, code, client_id, now)
        .await?;
    reg.subject = Some(session.subject.clone());
    save_registration(db, &reg)
        .await
        .map_err(|error| error.to_string())?;
    // 新登录的令牌和旧的那套不能并存：续期锁里换，免得一个正在进行的续期把新的盖掉。
    let _guard = REFRESH_STATE.lock().await;
    save_session(db, &session)
        .await
        .map_err(|error| error.to_string())?;
    Ok(AccountView::of(&session, now))
}

/// 回调连接：读请求行，是 `/auth/callback` 就把参数交给登录那边、等它给出页面；别的路径 404。
async fn handle_connection(
    mut socket: tokio::net::TcpStream,
    tx: tokio::sync::mpsc::Sender<Callback>,
) {
    let mut raw = Vec::new();
    let mut buf = [0u8; 2048];
    let read = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let n = socket.read(&mut buf).await.unwrap_or(0);
            if n == 0 {
                return false;
            }
            raw.extend_from_slice(&buf[..n]);
            if raw.windows(4).any(|w| w == b"\r\n\r\n") {
                return true;
            }
            if raw.len() > 16 * 1024 {
                return false;
            }
        }
    })
    .await;
    if !matches!(read, Ok(true)) {
        return;
    }
    let head = String::from_utf8_lossy(&raw);
    let mut start = head.lines().next().unwrap_or_default().split(' ');
    let method = start.next().unwrap_or_default();
    let target = start.next().unwrap_or_default();
    let page = match callback_params(method, target) {
        Some(params) => {
            let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
            if tx.send((params, reply_tx)).await.is_err() {
                Page::stale()
            } else {
                reply_rx.await.unwrap_or_else(|_| Page::stale())
            }
        }
        None => Page::not_found(),
    };
    let _ = socket.write_all(page.render().as_bytes()).await;
    let _ = socket.shutdown().await;
}

/// `GET /auth/callback?…` 的查询参数（保留重复的，交给 [`Flow::read_callback`] 判断）。
pub(crate) fn callback_params(method: &str, target: &str) -> Option<Vec<(String, String)>> {
    if method != "GET" {
        return None;
    }
    let url = reqwest::Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
    if url.path() != "/auth/callback" {
        return None;
    }
    Some(
        url.query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect(),
    )
}

/// 浏览器里那一页。
struct Page {
    status: &'static str,
    title: String,
    body: String,
}

impl Page {
    fn done() -> Self {
        Self {
            status: "200 OK",
            title: "已连接 ChatGPT".into(),
            body: "可以关掉这个页面，回到 CoursePilot。<br>You can close this tab and return to CoursePilot.".into(),
        }
    }

    fn no_plan() -> Self {
        Self {
            status: "200 OK",
            title: "登录了，但没有允许用套餐".into(),
            body: "回到 CoursePilot，在 ChatGPT 那份配置里点「重新授权」，勾上允许使用你的 ChatGPT 套餐。".into(),
        }
    }

    fn failed(message: &str) -> Self {
        Self {
            status: "200 OK",
            title: "没有连上 ChatGPT".into(),
            body: html_escape(message),
        }
    }

    fn stale() -> Self {
        Self {
            status: "400 Bad Request",
            title: "这个登录链接已经用过或过期了".into(),
            body: "回到 CoursePilot 重新点「使用 ChatGPT 登录」。".into(),
        }
    }

    fn not_found() -> Self {
        Self {
            status: "404 Not Found",
            title: "CoursePilot".into(),
            body: String::new(),
        }
    }

    fn render(&self) -> String {
        let html = format!(
            "<!doctype html><html lang=\"zh\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>CoursePilot</title><body style=\"font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.6;color:#222\"><h2 style=\"font-weight:600\">{}</h2><p>{}</p></body></html>",
            html_escape(&self.title),
            self.body
        );
        format!(
            "HTTP/1.1 {}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            self.status,
            html.len(),
            html
        )
    }
}

fn html_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

// ---------- 设置页 ----------

/// 设置页那几行：账号（没登录是 null）和「后台任务也用套餐」。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub account: Option<AccountView>,
    pub background: bool,
}

pub async fn overview(db: &Db) -> AppResult<Overview> {
    let now = now_secs();
    Ok(Overview {
        account: load_session(db)
            .await?
            .map(|session| AccountView::of(&session, now)),
        background: background_allowed(db).await,
    })
}

/// 导入后自动生成、批量处理这类没人点的活儿能不能用套餐。默认不能：要用户在这份配置里明确打开。
pub async fn background_allowed(db: &Db) -> bool {
    crate::commands::settings::get_setting(db, BACKGROUND_SETTING)
        .await
        .ok()
        .flatten()
        .is_some_and(|value| value == "1")
}

pub async fn set_background(db: &Db, allowed: bool) -> AppResult<()> {
    crate::commands::settings::set_setting(db, BACKGROUND_SETTING, if allowed { "1" } else { "" })
        .await
}

/// 退出登录的结果：OpenAI 那边吊销确认了没有（没确认时，设置页提示去 ChatGPT 里移除访问）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogoutResult {
    pub revoked: bool,
}

/// 退出登录：尽力在 OpenAI 那边吊销续期令牌，再删掉本机的令牌。
/// 这台设备的注册（设备号、client_id）留着：再登录同一个账号时沿用。
pub async fn logout(db: &Db) -> AppResult<LogoutResult> {
    logout_at(db, &Endpoints::official(), &client()?).await
}

pub(crate) async fn logout_at(
    db: &Db,
    endpoints: &Endpoints,
    client: &reqwest::Client,
) -> AppResult<LogoutResult> {
    let _guard = REFRESH_STATE.lock().await;
    let revoked = match load_session(db).await? {
        Some(session) => revoke(endpoints, client, &session).await,
        None => true,
    };
    crate::llm::keychain::delete_named_secret(db, SESSION_SECRET).await?;
    Ok(LogoutResult { revoked })
}

/// 吊销地址从 OpenID 发现文档里取，只认和登录同一个源的 https 地址。
async fn revoke(endpoints: &Endpoints, client: &reqwest::Client, session: &Session) -> bool {
    let Ok(resp) = client.get(endpoints.discovery_url()).send().await else {
        return false;
    };
    let Ok(discovery) = resp.json::<Value>().await else {
        return false;
    };
    let Some(url) = discovery
        .get("revocation_endpoint")
        .and_then(Value::as_str)
        .filter(|url| same_origin(url, &endpoints.auth))
    else {
        return false;
    };
    for attempt in 0..2 {
        let sent = client
            .post(url)
            .form(&[
                ("token", session.refresh_token.as_str()),
                ("token_type_hint", "refresh_token"),
                ("client_id", session.client_id.as_str()),
            ])
            .send()
            .await;
        match sent {
            Ok(resp) if resp.status().is_success() => return true,
            Ok(resp) if resp.status().is_client_error() => return false,
            _ if attempt == 0 => tokio::time::sleep(Duration::from_millis(300)).await,
            _ => {}
        }
    }
    false
}

fn same_origin(url: &str, base: &str) -> bool {
    match (reqwest::Url::parse(url), reqwest::Url::parse(base)) {
        (Ok(a), Ok(b)) => a.origin() == b.origin(),
        _ => false,
    }
}

// ---------- 后台任务 ----------

tokio::task_local! {
    static BACKGROUND: ();
}

/// 在「没人点的活儿」范围里跑 `fut`（导入后的处理流水线）：里面解析模型时，
/// ChatGPT 套餐要用户另外同意过才用（[`background_allowed`]）。`spawn` 出去的子任务要另包一层。
pub async fn in_background<F: std::future::Future>(fut: F) -> F::Output {
    BACKGROUND.scope((), fut).await
}

pub fn is_background() -> bool {
    BACKGROUND.try_with(|_| ()).is_ok()
}

/// 后台任务碰上没同意后台使用的 ChatGPT 配置时，跳过那一步写的话。
pub const BACKGROUND_OFF_MESSAGE: &str = "已跳过：ChatGPT 套餐默认只用于你自己点的生成和提问。要让导入后自动生成也用它，到「设置 → 大模型」的 ChatGPT 配置里打开「后台任务也用套餐」，或在面板里手动生成";

/// 这份配置现在能不能拿来跑后台任务：不是 ChatGPT、不在后台、用户同意过，都能。
pub async fn usable_here(db: &Db, profile: &crate::llm::profiles::LlmProfile) -> bool {
    !is_chatgpt_profile(profile) || !is_background() || background_allowed(db).await
}

// ---------- 对话（Responses API） ----------

/// 发给 Responses API 的请求体。预览期的规矩：恒为流式、`store:false`，系统提示走 developer，
/// 不发 temperature / max_output_tokens（不收），工具放在开头一条 `additional_tools` 里。
pub(crate) fn request_body(req: &ChatRequest) -> Value {
    let mut input = Vec::new();
    if !req.tools.is_empty() {
        input.push(json!({
            "type": "additional_tools",
            "role": "developer",
            "tools": req.tools.iter().map(|tool| json!({
                "type": "function",
                "name": tool.name,
                "description": tool.description,
                "parameters": tool.parameters,
                "strict": false,
            })).collect::<Vec<_>>(),
        }));
    }
    let developer = match (&req.cacheable_context, &req.system) {
        (Some(c), Some(s)) => Some(format!("{c}\n\n{s}")),
        (Some(c), None) => Some(c.clone()),
        (None, Some(s)) => Some(s.clone()),
        (None, None) => None,
    };
    if let Some(text) = developer.filter(|t| !t.trim().is_empty()) {
        input.push(json!({"role": "developer", "content": text}));
    }
    for message in &req.messages {
        push_message(&mut input, message);
    }
    let mut body = json!({
        "model": req.model,
        "input": input,
        "stream": true,
        "store": false,
    });
    if !req.tools.is_empty() {
        body["tool_choice"] = json!("auto");
        body["parallel_tool_calls"] = json!(true);
    }
    body
}

fn push_message(input: &mut Vec<Value>, message: &ChatMessage) {
    if let Some(call_id) = &message.tool_call_id {
        let output = if message.content.is_empty() {
            "(empty)"
        } else {
            message.content.as_str()
        };
        input.push(json!({"type": "function_call_output", "call_id": call_id, "output": output}));
        return;
    }
    let role = match message.role.as_str() {
        "assistant" => "assistant",
        "user" => "user",
        // 对话里夹的系统消息（少见）：system 会被拒，按 developer 发。
        _ => "developer",
    };
    if role == "user" && !message.images.is_empty() {
        let mut parts = Vec::new();
        if !message.content.is_empty() {
            parts.push(json!({"type": "input_text", "text": message.content}));
        }
        for url in &message.images {
            parts.push(json!({"type": "input_image", "image_url": url}));
        }
        input.push(json!({"role": "user", "content": parts}));
    } else if !message.content.is_empty() {
        input.push(json!({"role": role, "content": message.content}));
    }
    for call in &message.tool_calls {
        input.push(json!({
            "type": "function_call",
            "call_id": call.id,
            "name": call.name,
            "arguments": call.arguments,
        }));
    }
}

/// 一次函数调用，按输出位置排。
#[derive(Debug, Default, Clone)]
struct PendingCall {
    item_id: String,
    output_index: u64,
    call_id: String,
    name: String,
    arguments: String,
}

/// Responses 的 SSE 流：按事件（空行分隔）拼正文和函数调用。
#[derive(Default)]
pub(crate) struct ResponsesStream {
    buf: Vec<u8>,
    data: String,
    content: String,
    calls: Vec<PendingCall>,
    /// 已经逐字发出过正文的消息项：`output_item.done` 再给全文时不重复。
    streamed_items: std::collections::HashSet<String>,
    last_text_item: Option<String>,
    usage: Option<Usage>,
    finished: bool,
    truncated: bool,
    pub(crate) canceled: bool,
    model: String,
}

impl ResponsesStream {
    pub(crate) fn new(model: &str) -> Self {
        Self {
            model: model.to_string(),
            ..Self::default()
        }
    }

    /// 吃进一段字节。返回 true 表示该停下了（被取消）。
    pub(crate) fn feed(
        &mut self,
        bytes: &[u8],
        cancel: &AtomicBool,
        on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    ) -> AppResult<bool> {
        self.buf.extend_from_slice(bytes);
        while let Some(line) = take_sse_line(&mut self.buf) {
            if cancel.load(Ordering::SeqCst) {
                self.canceled = true;
                return Ok(true);
            }
            let line = line.trim_end_matches(['\r', '\n']);
            if line.is_empty() {
                self.dispatch(on_piece)?;
            } else if let Some(data) = line.strip_prefix("data:") {
                if !self.data.is_empty() {
                    self.data.push('\n');
                }
                self.data.push_str(data.strip_prefix(' ').unwrap_or(data));
            }
        }
        Ok(false)
    }

    fn dispatch(&mut self, on_piece: &mut (dyn FnMut(StreamPiece) + Send)) -> AppResult<()> {
        let data = std::mem::take(&mut self.data);
        if data.is_empty() || data == "[DONE]" {
            return Ok(());
        }
        let Ok(event) = serde_json::from_str::<Value>(&data) else {
            return Ok(());
        };
        let kind = event
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let item_id = || {
            event
                .get("item_id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string()
        };
        match kind {
            "response.output_text.delta" => {
                let delta = event
                    .get("delta")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let id = item_id();
                self.emit_text(&id, delta, on_piece);
                self.streamed_items.insert(id);
            }
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                if let Some(delta) = event.get("delta").and_then(Value::as_str) {
                    on_piece(StreamPiece::Reasoning(delta));
                }
            }
            "response.output_item.added" | "response.output_item.done" => {
                if let Some(item) = event.get("item") {
                    let index = event
                        .get("output_index")
                        .and_then(Value::as_u64)
                        .unwrap_or(self.calls.len() as u64);
                    self.absorb_item(item, index, kind.ends_with(".done"), on_piece);
                }
            }
            "response.function_call_arguments.delta" => {
                let id = item_id();
                let delta = event
                    .get("delta")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if let Some(call) = self.calls.iter_mut().find(|c| c.item_id == id) {
                    call.arguments.push_str(delta);
                }
            }
            "response.function_call_arguments.done" => {
                let id = item_id();
                if let (Some(call), Some(args)) = (
                    self.calls.iter_mut().find(|c| c.item_id == id),
                    event.get("arguments").and_then(Value::as_str),
                ) {
                    call.arguments = args.to_string();
                }
            }
            "response.completed" | "response.incomplete" => {
                let response = event.get("response").unwrap_or(&Value::Null);
                // 最后那一包可能带着完整的 output（也可能是空的）：没见过的项补上。
                if let Some(items) = response.get("output").and_then(Value::as_array) {
                    for (index, item) in items.iter().enumerate() {
                        self.absorb_item(item, index as u64, true, on_piece);
                    }
                }
                self.usage = parse_usage(response.get("usage"));
                self.truncated = kind == "response.incomplete"
                    || response.get("status").and_then(Value::as_str) == Some("incomplete");
                self.finished = true;
            }
            "response.failed" => {
                let error = event.pointer("/response/error").unwrap_or(&Value::Null);
                return Err(stream_error(error, &self.model));
            }
            "error" => {
                let error = event.get("error").unwrap_or(&event);
                return Err(stream_error(error, &self.model));
            }
            _ => {}
        }
        Ok(())
    }

    fn emit_text(
        &mut self,
        item_id: &str,
        text: &str,
        on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    ) {
        if text.is_empty() {
            return;
        }
        // 换了一条消息（先说一句「我查一下」，再给正式回答）：中间空一行，别粘成一句。
        if self.last_text_item.as_deref() != Some(item_id) && !self.content.is_empty() {
            on_piece(StreamPiece::Content("\n\n"));
            self.content.push_str("\n\n");
        }
        self.last_text_item = Some(item_id.to_string());
        on_piece(StreamPiece::Content(text));
        self.content.push_str(text);
    }

    fn absorb_item(
        &mut self,
        item: &Value,
        index: u64,
        done: bool,
        on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    ) {
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        match item.get("type").and_then(Value::as_str) {
            Some("function_call") => {
                let call_id = item.get("call_id").and_then(Value::as_str);
                let existing = self.calls.iter().position(|c| {
                    (!id.is_empty() && c.item_id == id)
                        || call_id.is_some_and(|cid| !cid.is_empty() && c.call_id == cid)
                });
                let slot = match existing {
                    Some(at) => &mut self.calls[at],
                    None => {
                        self.calls.push(PendingCall {
                            item_id: id.clone(),
                            output_index: index,
                            ..PendingCall::default()
                        });
                        self.calls.last_mut().expect("刚放进去")
                    }
                };
                if let Some(call_id) = call_id.filter(|c| !c.is_empty()) {
                    slot.call_id = call_id.to_string();
                }
                if let Some(name) = item
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|n| !n.is_empty())
                {
                    slot.name = name.to_string();
                }
                if let Some(args) = item.get("arguments").and_then(Value::as_str) {
                    // 结束那一包给的是全文，以它为准；开头那一包通常是空串，别把已收到的碎片冲掉。
                    if done || slot.arguments.is_empty() {
                        slot.arguments = args.to_string();
                    }
                }
            }
            Some("message") if done && !self.streamed_items.contains(&id) => {
                let text: String = item
                    .get("content")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter(|part| part.get("type").and_then(Value::as_str) == Some("output_text"))
                    .filter_map(|part| part.get("text").and_then(Value::as_str))
                    .collect();
                self.emit_text(&id, &text, on_piece);
                self.streamed_items.insert(id);
            }
            _ => {}
        }
    }

    /// 收尾。没见到结束事件（也不是用户停的）就是流断在半截：不把半截当完整回答。
    pub(crate) fn finish(mut self) -> AppResult<(StreamOutcome, bool)> {
        if !self.finished && !self.canceled {
            return Err(AppError::Other(
                "ChatGPT 流在结束标记之前就断了，这次回答不完整（可能已经算了套餐用量）".into(),
            ));
        }
        self.calls.sort_by_key(|call| call.output_index);
        let tool_calls = self
            .calls
            .into_iter()
            .enumerate()
            .filter(|(_, call)| !call.name.is_empty())
            .map(|(i, call)| ToolCall {
                id: if call.call_id.is_empty() {
                    format!("call_{i}")
                } else {
                    call.call_id
                },
                name: call.name,
                arguments: if call.arguments.trim().is_empty() {
                    "{}".into()
                } else {
                    call.arguments
                },
            })
            .collect();
        Ok((
            StreamOutcome {
                content: self.content,
                tool_calls,
                usage: self.usage,
            },
            self.truncated,
        ))
    }
}

fn parse_usage(usage: Option<&Value>) -> Option<Usage> {
    let usage = usage?.as_object()?;
    let num = |v: Option<&Value>| v.and_then(Value::as_i64).unwrap_or(0);
    Some(Usage {
        prompt_tokens: num(usage.get("input_tokens")),
        cached_tokens: num(usage
            .get("input_tokens_details")
            .and_then(|d| d.get("cached_tokens"))),
        completion_tokens: num(usage.get("output_tokens")),
        reasoning_tokens: num(usage
            .get("output_tokens_details")
            .and_then(|d| d.get("reasoning_tokens"))),
    })
}

fn stream_error(error: &Value, model: &str) -> AppError {
    let code = error.get("code").and_then(Value::as_str);
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("（没有说明）");
    let detail = format!("ChatGPT 流内错误: {}", snippet(message));
    classify(None, code, message, model, &detail).unwrap_or(AppError::Other(detail))
}

/// 非 2xx 应答说人话。错误体是 `{"error": {code, message}}`，开流之前也可能是 `{"detail": "…"}`。
pub(crate) fn http_error(status: reqwest::StatusCode, body: &str, model: &str) -> AppError {
    let value: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let error = value
        .get("error")
        .filter(|e| e.is_object())
        .unwrap_or(&value);
    let code = error.get("code").and_then(Value::as_str);
    let message = error
        .get("message")
        .or_else(|| value.get("detail"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let detail = format!("ChatGPT {status}: {}", snippet(body));
    classify(Some(status.as_u16()), code, message, model, &detail)
        .unwrap_or_else(|| openai::http_error("ChatGPT", status, body))
}

/// 套餐的错误码说人话。额度用完、账号不能用都是账号级错误（同一份配置的别的请求也不会成），
/// 不重试、不换路——要不要改用自己的 API Key 由用户定。
fn classify(
    status: Option<u16>,
    code: Option<&str>,
    message: &str,
    model: &str,
    detail: &str,
) -> Option<AppError> {
    let model_name = if model.is_empty() {
        "这个模型".to_string()
    } else {
        format!("模型「{model}」")
    };
    Some(match code {
        Some("subscription_sharing_usage_limit_exceeded") => AppError::account(format!(
            "ChatGPT 套餐给 CoursePilot 的额度用完了。可以到 ChatGPT 的用量设置（{USAGE_URL}）看看什么时候恢复、调整给 CoursePilot 的上限；也可以先换一个用自己 API Key 的模型。CoursePilot 不会自动改用别的付费方式。（{detail}）"
        )),
        Some("subscription_sharing_user_not_eligible") => AppError::account(format!(
            "这个 ChatGPT 账号（或选的工作空间）现在不能把套餐额度给其他应用用（OpenAI 只对 Plus、Pro 开放）。可以换一个用自己 API Key 的模型。（{detail}）"
        )),
        Some("subscription_sharing_invalid_user") => relogin_error(detail),
        Some("subscription_sharing_usage_unavailable" | "subscription_sharing_user_unavailable") => {
            AppError::Other(format!("ChatGPT 套餐这会儿用不了，稍后再试。（{detail}）"))
        }
        Some("subscription_sharing_unsupported_capability") => AppError::Permanent(format!(
            "ChatGPT 套餐不支持这次请求用到的功能（{model_name}，或带图、工具）：{message}（{detail}）"
        )),
        Some("subscription_sharing_route_not_supported") => AppError::Permanent(format!(
            "ChatGPT 套餐不收这类请求：{message}（{detail}）"
        )),
        Some("model_not_found" | "invalid_model") => AppError::Permanent(format!(
            "ChatGPT 套餐里用不了{model_name}，换一个试试（设置 → 大模型 → 获取模型）。（{detail}）"
        )),
        _ => match status {
            Some(401) => relogin_error(detail),
            Some(403) => AppError::account(format!(
                "ChatGPT 拒绝了这次请求：{}。如果刚在 ChatGPT 里收回了 CoursePilot 的权限，请重新登录。（{detail}）",
                if message.is_empty() { "没有说明" } else { message }
            )),
            _ => return None,
        },
    })
}

/// 流式对话；另外交出「是不是没写完就停了」。
pub(crate) async fn stream(
    url: &str,
    credential: &Credential,
    client: &reqwest::Client,
    req: &ChatRequest,
    cancel: &AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
) -> AppResult<(StreamOutcome, bool)> {
    let token = credential.ready()?;
    let resp = client
        .post(url)
        .bearer_auth(token)
        .header(CONTENT_TYPE, "application/json")
        .header(reqwest::header::ACCEPT, "text/event-stream")
        // 和 OpenAI 那条一样：不让中间代理压缩，压缩会让它攒完整个应答才发。
        .header("Accept-Encoding", "identity")
        .json(&request_body(req))
        .send()
        .await
        .map_err(openai::request_error)?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(http_error(status, &text, &req.model));
    }
    let mut state = ResponsesStream::new(&req.model);
    let mut bytes = resp.bytes_stream();
    loop {
        match openai::next_stream_item_or_cancel(&mut bytes, cancel).await {
            StreamWait::Item(chunk) => {
                if cancel.load(Ordering::SeqCst) {
                    state.canceled = true;
                    break;
                }
                let chunk = chunk.map_err(openai::request_error)?;
                if state.feed(&chunk, cancel, on_piece)? {
                    break;
                }
                tokio::task::yield_now().await;
            }
            StreamWait::End => {
                // 最后一个事件后面可能没有空行就断了：补一次分派。
                let _ = state.feed(b"\n\n", cancel, on_piece)?;
                break;
            }
            StreamWait::Canceled => {
                state.canceled = true;
                break;
            }
        }
    }
    state.finish()
}

pub(crate) async fn complete_stream(
    url: &str,
    credential: &Credential,
    client: &reqwest::Client,
    req: &ChatRequest,
    cancel: &AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
) -> AppResult<StreamOutcome> {
    stream(url, credential, client, req, cancel, on_piece)
        .await
        .map(|(outcome, _)| outcome)
}

/// 非流式调用：套餐只收流式，照样走流式，拼成一整条应答。
pub(crate) async fn complete(
    url: &str,
    credential: &Credential,
    client: &reqwest::Client,
    req: &ChatRequest,
) -> AppResult<ChatResponse> {
    let never = AtomicBool::new(false);
    let (outcome, truncated) = stream(url, credential, client, req, &never, &mut |_| {}).await?;
    Ok(ChatResponse {
        content: outcome.content,
        tool_calls: outcome.tool_calls,
        usage: outcome.usage,
        truncated,
    })
}

// ---------- 模型目录 ----------

pub async fn list_models(db: &Db) -> AppResult<Vec<ModelInfo>> {
    let credential = credential_at(db, &Endpoints::official(), &client()?, now_secs())
        .await?
        .ok_or_else(|| {
            AppError::Config("还没有登录 ChatGPT：在这份配置里点「使用 ChatGPT 登录」".into())
        })?;
    fetch_models(&Endpoints::official(), &client()?, &credential).await
}

pub(crate) async fn fetch_models(
    endpoints: &Endpoints,
    client: &reqwest::Client,
    credential: &Credential,
) -> AppResult<Vec<ModelInfo>> {
    let token = credential.ready()?;
    let resp = client
        .get(endpoints.models_url())
        .bearer_auth(token)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(openai::request_error)?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(http_error(status, &text, ""));
    }
    let value: Value = serde_json::from_str(&text)
        .map_err(|_| AppError::Other(format!("ChatGPT 模型目录不是 JSON：{}", snippet(&text))))?;
    Ok(parse_models(&value))
}

/// 套餐的目录是 `models`（`slug` 是发请求用的名字，`display_name` 给人看，只列 `visibility`
/// 是 list 的）；也认标准的 `data[].id`。画图的不列（走不了对话），顺序照服务端给的。
pub(crate) fn parse_models(value: &Value) -> Vec<ModelInfo> {
    let entries = value
        .get("models")
        .or_else(|| value.get("data"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut seen = std::collections::HashSet::new();
    entries
        .iter()
        .filter_map(|model| {
            let id = model
                .get("slug")
                .or_else(|| model.get("id"))
                .and_then(Value::as_str)?
                .trim();
            if id.is_empty() || id.to_ascii_lowercase().contains("image") {
                return None;
            }
            if model
                .get("visibility")
                .and_then(Value::as_str)
                .is_some_and(|v| v != "list")
            {
                return None;
            }
            if model.get("supported_in_api").and_then(Value::as_bool) == Some(false) {
                return None;
            }
            if !seen.insert(id.to_string()) {
                return None;
            }
            let as_u32 = |key: &str| {
                model
                    .get(key)
                    .and_then(Value::as_u64)
                    .filter(|n| *n > 0)
                    .map(|n| n.min(u32::MAX as u64) as u32)
            };
            Some(ModelInfo {
                id: id.to_string(),
                display_name: model
                    .get("display_name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|n| !n.is_empty() && *n != id)
                    .map(str::to_string),
                context_window: as_u32("context_window"),
                max_output_tokens: as_u32("max_output_tokens"),
                input_price: None,
                output_price: None,
                credit_multiplier: None,
                capabilities: ModelCapabilities {
                    vision: model
                        .get("input_modalities")
                        .and_then(Value::as_array)
                        .is_some_and(|m| m.iter().any(|x| x.as_str() == Some("image"))),
                    tools: true,
                    json: false,
                    reasoning: model
                        .get("supported_reasoning_levels")
                        .and_then(Value::as_array)
                        .is_some_and(|levels| !levels.is_empty()),
                },
                source: "provider".into(),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests;
