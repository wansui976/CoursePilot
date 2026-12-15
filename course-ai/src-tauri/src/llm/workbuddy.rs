//! WorkBuddy 积分通道（腾讯 CodeBuddy / WorkBuddy 个人版的额度）。
//!
//! **非官方接口。** WorkBuddy 没有公开 API：下面的地址、请求头、应答形状都来自社区 PR
//! （wansui976/CoursePilot#44）对官方客户端请求的实测，随时可能变。请求按官方客户端的样子发
//! （User-Agent、`X-IDE-*` 那一套），可能违反服务条款，账号可能被限制——设置页在登录之前
//! 把这些写在配置卡上，用不用由用户定。
//!
//! 接法：Base URL 主机是 `copilot.tencent.com` 的 OpenAI 兼容配置就是 WorkBuddy（和 DeepSeek
//! 官方一样按主机认，不加新的协议种类：老版本读到这份配置也照常解析）。它没有 API Key，
//! 在设置里用 WorkBuddy 账号登录（浏览器里确认），令牌存钥匙串（`secret_workbuddy_session`），
//! 快过期时自动续期。令牌只发往这里写死的两个主机，不拿配置里的 base_url 拼。
//!
//! 和普通 OpenAI 兼容端点不同的几处（都是实测出来的）：
//! - 对话一律流式：非流式这条路没人验证过，`complete` 也是流式拼起来的；
//! - 空字符串的消息会整个请求 400，发之前去掉（工具结果换成「(empty)」）；
//! - 不认 `stream_options`，但末片照样带用量；
//! - 目录说上下文 100 万，实际 10 万 token 就报「prompt is too long」；
//! - 业务错误是 `{code, msg, displayMsg: {zh}}`，几个常见码单独说人话。

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::models::{ModelCapabilities, ModelInfo};
use crate::llm::openai::{self, StreamState, StreamWait};
use crate::llm::{ChatRequest, ChatResponse, StreamOutcome, StreamPiece};
use base64::Engine as _;
use reqwest::header::CONTENT_TYPE;
use reqwest::RequestBuilder;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// 对话接口所在的主机：配置的 Base URL 落在这里就按 WorkBuddy 处理。
pub const CHAT_HOST: &str = "copilot.tencent.com";
/// 预设里填的 Base URL（只用来认出这份配置，真正的地址见 [`Endpoints`]）。
pub const PRESET_BASE_URL: &str = "https://copilot.tencent.com/v2";
/// 实测的上下文上限（token）。目录里写的 100 万是假的，过了 10 万就 400 `11115`。
pub const CONTEXT_LIMIT_TOKENS: u32 = 100_000;

const USER_AGENT: &str = "CLI/2.63.2 CodeBuddy/2.63.2";
const ORIGIN: &str = "https://www.codebuddy.cn";
const REFERER: &str = "https://www.codebuddy.cn/";
const IDE_VERSION: &str = "5.8.3";
const DEFAULT_DOMAIN: &str = "www.workbuddy.cn";
const SESSION_SECRET: &str = "workbuddy_session";
/// 离到期不到两小时就续期。
const REFRESH_SKEW_SECS: i64 = 2 * 3600;
/// 续期应答没写有效期时按 28 天算（实测的 expiresIn）。
const DEFAULT_TOKEN_LIFETIME_SECS: i64 = 2_419_200;
/// 续期失败后一分钟内不再试：旧令牌实测还能用，不必每个请求都去撞一次。
const REFRESH_COOLDOWN: Duration = Duration::from_secs(60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// 两个主机。生产只用 [`Endpoints::official`]；测试换成本机假服务。
#[derive(Debug, Clone)]
pub(crate) struct Endpoints {
    /// 对话、模型目录、续期。
    pub chat: String,
    /// 登录、积分、签到。
    pub bill: String,
}

impl Endpoints {
    pub(crate) fn official() -> Self {
        Self {
            chat: format!("https://{CHAT_HOST}"),
            bill: "https://www.codebuddy.cn".into(),
        }
    }

    pub(crate) fn chat_url(&self) -> String {
        format!("{}/v2/chat/completions", self.chat)
    }
}

/// 这份配置是不是 WorkBuddy：只认对话主机（大小写不计）。
pub fn is_workbuddy(base_url: &str) -> bool {
    reqwest::Url::parse(base_url.trim())
        .ok()
        .and_then(|url| {
            url.host_str()
                .map(|host| host.eq_ignore_ascii_case(CHAT_HOST))
        })
        .unwrap_or(false)
}

pub fn is_workbuddy_profile(profile: &crate::llm::profiles::LlmProfile) -> bool {
    profile.kind == crate::llm::profiles::ProviderKind::Openai && is_workbuddy(&profile.base_url)
}

fn client() -> AppResult<reqwest::Client> {
    crate::net_proxy::client_builder()
        .timeout(REQUEST_TIMEOUT)
        .connect_timeout(crate::llm::factory::LLM_CONNECT_TIMEOUT)
        .build()
        .map_err(|error| AppError::Other(format!("无法创建网络客户端：{error}")))
}

fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

// ---------- 登录状态 ----------

/// 存在钥匙串里的登录状态。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Session {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: String,
    /// 访问令牌到期（Unix 秒）；0 = 不知道，下次用时先续一次。
    #[serde(default)]
    pub expires_at: i64,
    /// 续期令牌到期（Unix 秒）；0 = 不知道。
    #[serde(default)]
    pub refresh_expires_at: i64,
    #[serde(default)]
    pub uid: String,
    #[serde(default)]
    pub domain: String,
    #[serde(default)]
    pub nickname: Option<String>,
}

impl Session {
    fn identity(&self) -> Identity<'_> {
        Identity {
            token: &self.access_token,
            uid: &self.uid,
            domain: if self.domain.is_empty() {
                DEFAULT_DOMAIN
            } else {
                &self.domain
            },
        }
    }

    /// 该不该续期：离到期不到两小时、或不知道什么时候到期；续期令牌自己过期了就不续。
    fn needs_refresh(&self, now: i64) -> bool {
        if self.refresh_token.is_empty() {
            return false;
        }
        if self.refresh_expires_at > 0 && self.refresh_expires_at <= now {
            return false;
        }
        self.expires_at == 0 || self.expires_at - now <= REFRESH_SKEW_SECS
    }

    /// 换上续期拿到的令牌。续期会轮换续期令牌：旧的作废，必须一起存。
    fn apply(&mut self, fresh: Refreshed, now: i64) {
        self.access_token = fresh.access_token;
        if let Some(refresh_token) = fresh.refresh_token.filter(|t| !t.is_empty()) {
            self.refresh_token = refresh_token;
        }
        self.expires_at = now + fresh.expires_in.unwrap_or(DEFAULT_TOKEN_LIFETIME_SECS);
        if let Some(refresh_expires_in) = fresh.refresh_expires_in {
            self.refresh_expires_at = now + refresh_expires_in;
        }
    }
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

/// 退出登录：删掉本机的令牌（不通知 WorkBuddy）。
pub async fn logout(db: &Db) -> AppResult<()> {
    crate::llm::keychain::delete_named_secret(db, SESSION_SECRET).await
}

/// 上次续期失败的时刻；锁同时把续期串起来（续期会轮换续期令牌，两个并发续期会把对方作废）。
static REFRESH_STATE: std::sync::LazyLock<tokio::sync::Mutex<Option<Instant>>> =
    std::sync::LazyLock::new(|| tokio::sync::Mutex::new(None));

/// 这次请求要用的访问令牌；没登录就是 None（调用方按「没配好」处理）。快过期时先续期，
/// 续期失败照样用旧的（实测续期后旧令牌也还能用，没续上不等于不能用）。
pub async fn access_token(db: &Db) -> AppResult<Option<String>> {
    access_token_at(db, &Endpoints::official(), now_secs()).await
}

pub(crate) async fn access_token_at(
    db: &Db,
    endpoints: &Endpoints,
    now: i64,
) -> AppResult<Option<String>> {
    let mut last_failure = REFRESH_STATE.lock().await;
    let Some(mut session) = load_session(db).await? else {
        return Ok(None);
    };
    let cooling = last_failure.is_some_and(|at| at.elapsed() < REFRESH_COOLDOWN);
    if session.needs_refresh(now) && !cooling {
        match refresh(endpoints, &client()?, &session.refresh_token).await {
            Ok(fresh) => {
                session.apply(fresh, now);
                save_session(db, &session).await?;
                *last_failure = None;
            }
            Err(error) => {
                tracing::warn!(%error, "WorkBuddy 令牌续期失败，先用旧的");
                *last_failure = Some(Instant::now());
            }
        }
    }
    Ok(Some(session.access_token))
}

#[derive(Debug)]
struct Refreshed {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: Option<i64>,
    refresh_expires_in: Option<i64>,
}

async fn refresh(
    endpoints: &Endpoints,
    client: &reqwest::Client,
    refresh_token: &str,
) -> AppResult<Refreshed> {
    let resp = client
        .post(format!("{}/v2/plugin/auth/token/refresh", endpoints.chat))
        .header(CONTENT_TYPE, "application/json")
        .header(reqwest::header::ACCEPT, "application/json, text/plain, */*")
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header("X-Refresh-Token", refresh_token)
        .header("X-Auth-Refresh-Source", "workbuddy")
        .body("{}")
        .send()
        .await
        .map_err(openai::request_error)?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(AppError::Other(format!(
            "WorkBuddy 续期 {status}: {}",
            snippet(&text)
        )));
    }
    let value: Value = serde_json::from_str(&text)
        .map_err(|_| AppError::Other(format!("WorkBuddy 续期应答不是 JSON：{}", snippet(&text))))?;
    let data = value.get("data").unwrap_or(&Value::Null);
    let access_token = first_str(data, &["accessToken", "access_token"]).ok_or_else(|| {
        AppError::Other(format!(
            "WorkBuddy 续期被拒：{}",
            first_str(&value, &["msg", "message"]).unwrap_or_default()
        ))
    })?;
    Ok(Refreshed {
        access_token,
        refresh_token: first_str(data, &["refreshToken", "refresh_token"]),
        expires_in: first_i64(data, &["expiresIn", "expires_in"]).filter(|s| *s > 0),
        refresh_expires_in: first_i64(data, &["refreshExpiresIn", "refresh_expires_in"])
            .filter(|s| *s > 0),
    })
}

// ---------- 登录 ----------

/// 开始登录：WorkBuddy 给一个 `state` 和一个确认页，用户在浏览器里确认，我们拿 `state` 去等令牌。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginStart {
    pub state: String,
    pub url: String,
}

pub async fn start_login() -> AppResult<LoginStart> {
    start_login_at(&Endpoints::official(), &client()?).await
}

pub(crate) async fn start_login_at(
    endpoints: &Endpoints,
    client: &reqwest::Client,
) -> AppResult<LoginStart> {
    let resp = client
        .post(format!("{}/v2/plugin/auth/state", endpoints.bill))
        .query(&[("platform", "workbuddy")])
        .header(CONTENT_TYPE, "application/json")
        .header(reqwest::header::ACCEPT, "application/json")
        .body("{}")
        .send()
        .await
        .map_err(|error| AppError::Other(format!("连不上 WorkBuddy 的登录服务：{error}")))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let value: Value = serde_json::from_str(&text).map_err(|_| {
        AppError::Other(format!(
            "WorkBuddy 登录服务返回的不是 JSON（{status}）：{}",
            snippet(&text)
        ))
    })?;
    let data = value.get("data").unwrap_or(&Value::Null);
    let state = first_str(data, &["state", "State"])
        .ok_or_else(|| AppError::Other(format!("WorkBuddy 登录服务没给 state（{status}）")))?;
    // 确认页会在用户的浏览器里打开：只认 http(s)，别的（file:、自定义协议）一概换成默认页。
    let url = first_str(data, &["authUrl", "auth_url", "url", "Url"])
        .filter(|url| {
            reqwest::Url::parse(url)
                .map(|parsed| matches!(parsed.scheme(), "https" | "http"))
                .unwrap_or(false)
        })
        .unwrap_or_else(|| {
            let mut url =
                reqwest::Url::parse(&format!("{}/login", endpoints.bill)).expect("固定地址能解析");
            url.query_pairs_mut().append_pair("state", &state);
            url.to_string()
        });
    Ok(LoginStart { state, url })
}

/// 用户在浏览器里确认了没有：确认了就把令牌和账号信息存好、返回账号；还没有就是 None。
/// 网络抖一下也当「还没有」，前端接着等。
pub async fn poll_login(db: &Db, state: &str) -> AppResult<Option<AccountView>> {
    let Some(session) =
        poll_login_at(&Endpoints::official(), &client()?, state, now_secs()).await?
    else {
        return Ok(None);
    };
    save_session(db, &session).await?;
    Ok(Some(AccountView::of(&session)))
}

pub(crate) async fn poll_login_at(
    endpoints: &Endpoints,
    client: &reqwest::Client,
    state: &str,
    now: i64,
) -> AppResult<Option<Session>> {
    let Ok(resp) = client
        .get(format!("{}/v2/plugin/auth/token", endpoints.bill))
        .query(&[("state", state)])
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
    else {
        return Ok(None);
    };
    let Ok(value) = resp.json::<Value>().await else {
        return Ok(None);
    };
    let code = value.get("code").and_then(Value::as_i64).unwrap_or(-1);
    if code != 0 && code != 200 {
        return Ok(None);
    }
    let data = value.get("data").unwrap_or(&Value::Null);
    let Some(access_token) = first_str(data, &["accessToken", "access_token", "AccessToken"])
    else {
        return Ok(None);
    };
    let domain = first_str(data, &["domain", "Domain"]).unwrap_or_default();
    let profile = fetch_account(endpoints, client, &access_token, &domain).await;
    let claims = jwt_claims(&access_token).unwrap_or(Value::Null);
    let uid = first_str(&profile, &["uid", "Uid", "userId", "UserID"])
        .or_else(|| first_str(&claims, &["sub"]))
        .ok_or_else(|| {
            AppError::Other("登录成功了，但 WorkBuddy 没给账号信息，请稍后再登录一次".into())
        })?;
    Ok(Some(Session {
        refresh_token: first_str(data, &["refreshToken", "refresh_token", "RefreshToken"])
            .unwrap_or_default(),
        expires_at: expiry(
            data,
            &["expiresAt", "expires_at"],
            &["expiresIn", "expires_in"],
            now,
        ),
        refresh_expires_at: expiry(
            data,
            &["refreshExpiresAt", "refresh_expires_at"],
            &["refreshExpiresIn", "refresh_expires_in"],
            now,
        ),
        domain: if domain.is_empty() {
            first_str(&profile, &["domain", "Domain"])
                .or_else(|| issuer_host(&claims))
                .unwrap_or_default()
        } else {
            domain
        },
        uid,
        nickname: first_str(&profile, &["nickname", "NickName", "ScreenName"])
            .or_else(|| first_str(&claims, &["nickname", "preferred_username"])),
        access_token,
    }))
}

/// 账号资料（昵称、uid）。两个路径都试；都拿不到就空着，由令牌里的声明兜底。
async fn fetch_account(
    endpoints: &Endpoints,
    client: &reqwest::Client,
    token: &str,
    domain: &str,
) -> Value {
    for path in ["/v2/plugin/account", "/v2/plugin/login/account"] {
        let mut request = client
            .get(format!("{}{path}", endpoints.bill))
            .bearer_auth(token)
            .header(reqwest::header::ACCEPT, "application/json");
        if !domain.is_empty() {
            request = request.header("X-Domain", domain);
        }
        let Ok(resp) = request.send().await else {
            continue;
        };
        let Ok(value) = resp.json::<Value>().await else {
            continue;
        };
        let data = value.get("data").cloned().unwrap_or(Value::Null);
        if first_str(&data, &["uid", "Uid", "userId", "UserID"]).is_some() {
            return data;
        }
    }
    Value::Null
}

/// 到期时刻（Unix 秒）：绝对时间（秒或毫秒）优先，其次「还有多少秒」；都没有是 0。
fn expiry(data: &Value, absolute: &[&str], relative: &[&str], now: i64) -> i64 {
    if let Some(at) = first_i64(data, absolute).filter(|at| *at > 0) {
        return if at > 1_000_000_000_000 {
            at / 1000
        } else {
            at
        };
    }
    first_i64(data, relative)
        .filter(|secs| *secs > 0)
        .map(|secs| now + secs)
        .unwrap_or(0)
}

/// 设置页上显示的账号：不带令牌。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountView {
    pub nickname: Option<String>,
    /// uid 只露前 8 位，好认出是哪个号。
    pub uid_hint: String,
    /// 续期令牌到期（Unix 秒）；0 = 不知道。过了就得重新登录。
    pub refresh_expires_at: i64,
}

impl AccountView {
    fn of(session: &Session) -> Self {
        Self {
            nickname: session.nickname.clone().filter(|n| !n.trim().is_empty()),
            uid_hint: session.uid.chars().take(8).collect(),
            refresh_expires_at: session.refresh_expires_at,
        }
    }
}

// ---------- 请求头 ----------

/// 发请求用的身份。uid 和域名不是鉴权门槛（实测乱填也 200），只是和官方客户端发得一样。
#[derive(Debug, Clone, Copy)]
pub(crate) struct Identity<'a> {
    token: &'a str,
    uid: &'a str,
    domain: &'a str,
}

impl<'a> Identity<'a> {
    /// 对话时只有令牌：uid 和域名从令牌（JWT）的声明里取，取不到就空着 / 用默认域名。
    fn from_token(token: &'a str, claims: &'a Value) -> Self {
        Self {
            token,
            uid: claims.get("sub").and_then(Value::as_str).unwrap_or(""),
            domain: claims
                .get("iss")
                .and_then(Value::as_str)
                .and_then(|iss| iss.strip_prefix("https://"))
                .and_then(|rest| rest.split('/').next())
                .filter(|host| !host.is_empty())
                .unwrap_or(DEFAULT_DOMAIN),
        }
    }
}

/// 官方客户端发的那一套头。全都收在这一处：以后 WorkBuddy 改了，只改这里。
fn official(request: RequestBuilder, id: Identity<'_>) -> RequestBuilder {
    let mut request = request
        .bearer_auth(id.token)
        .header(reqwest::header::ACCEPT, "application/json, text/plain, */*")
        .header(reqwest::header::ORIGIN, ORIGIN)
        .header(reqwest::header::REFERER, REFERER)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header("X-Requested-With", "XMLHttpRequest")
        .header("X-CodeBuddy-Request", "1")
        .header("X-Agent-Purpose", "conversation")
        .header("X-IDE-Name", "WorkBuddy")
        .header("X-IDE-Type", "WorkBuddy")
        .header("X-Product", "WorkBuddy")
        .header("X-IDE-Version", IDE_VERSION)
        .header("X-Domain", id.domain);
    if !id.uid.is_empty() {
        request = request.header("X-User-Id", id.uid);
    }
    request
}

fn jwt_claims(token: &str) -> Option<Value> {
    let payload = token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload.trim_end_matches('='))
        .ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn issuer_host(claims: &Value) -> Option<String> {
    let iss = claims.get("iss")?.as_str()?;
    reqwest::Url::parse(iss)
        .ok()?
        .host_str()
        .map(str::to_string)
}

/// 一段对话一个会话号（[`ChatRequest::conversation_id`]），每次请求再配三个新号——
/// 官方客户端就是这样发的。
fn conversation_id(req: &ChatRequest) -> uuid::Uuid {
    req.conversation_id()
}

// ---------- 对话 ----------

/// 发给 WorkBuddy 的请求体：OpenAI 那一份，去掉会让它 400 的空消息，恒为流式。
pub(crate) fn chat_body(req: &ChatRequest, max_tokens: Option<u32>) -> Value {
    let mut body = openai::build_openai_body_with(req, max_tokens);
    body["stream"] = json!(true);
    if let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) {
        messages.retain_mut(keep_message);
    }
    body
}

/// 空字符串的 content 会让整个请求 400（`11133`）。没话说的工具调用照发（content 是 null），
/// 空的工具结果写个「(empty)」，别的空消息去掉。
fn keep_message(message: &mut Value) -> bool {
    let blank = match message.get("content") {
        None | Some(Value::Null) => true,
        Some(Value::String(text)) => text.trim().is_empty(),
        Some(Value::Array(parts)) => parts.is_empty(),
        Some(_) => false,
    };
    if !blank || message.get("tool_calls").is_some() {
        return true;
    }
    if message.get("role").and_then(Value::as_str) == Some("tool") {
        message["content"] = json!("(empty)");
        return true;
    }
    false
}

/// 流式对话；另外交出「是不是撞上输出上限被截掉了」。
// 参数一一对应请求的各个维度（地址、令牌、取消、回调、上限），包成结构体只是换个地方列。
#[allow(clippy::too_many_arguments)]
async fn stream(
    url: &str,
    token: &str,
    client: &reqwest::Client,
    req: &ChatRequest,
    cancel: &AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    max_tokens: Option<u32>,
) -> AppResult<(StreamOutcome, bool)> {
    let claims = jwt_claims(token).unwrap_or(Value::Null);
    let id = Identity::from_token(token, &claims);
    let resp = official(client.post(url), id)
        .header(CONTENT_TYPE, "application/json")
        // 和 OpenAI 那条一样：不让中间代理压缩，压缩会让它攒完整个应答才发。
        .header("Accept-Encoding", "identity")
        .header("X-Conversation-ID", conversation_id(req).to_string())
        .header(
            "X-Conversation-Request-ID",
            uuid::Uuid::new_v4().to_string(),
        )
        .header(
            "X-Conversation-Message-ID",
            uuid::Uuid::new_v4().to_string(),
        )
        .header("X-Root-Request-ID", uuid::Uuid::new_v4().to_string())
        .json(&chat_body(req, max_tokens))
        .send()
        .await
        .map_err(openai::request_error)?;
    if !resp.status().is_success() {
        let status = resp.status();
        let wait = retry_after_secs(resp.headers(), now_secs());
        let text = resp.text().await.unwrap_or_default();
        return Err(http_error(status, &text, &req.model, wait));
    }
    let mut state = StreamState::default();
    let mut bytes = resp.bytes_stream();
    // 漏进正文的工具调用标签行（见 [`dsml`]）：边收边滤，最后整段再滤一遍。
    let mut filter = dsml::DsmlFilter::default();
    let mut filtered = |piece: StreamPiece| match piece {
        StreamPiece::Content(text) => {
            let shown = filter.push(text);
            if !shown.is_empty() {
                on_piece(StreamPiece::Content(&shown));
            }
        }
        other => on_piece(other),
    };
    loop {
        match openai::next_stream_item_or_cancel(&mut bytes, cancel).await {
            StreamWait::Item(chunk) => {
                if cancel.load(Ordering::SeqCst) {
                    state.canceled = true;
                    break;
                }
                let chunk = chunk.map_err(openai::request_error)?;
                if state.feed(&chunk, cancel, &mut filtered)? {
                    break;
                }
                tokio::task::yield_now().await;
            }
            StreamWait::End => break,
            StreamWait::Canceled => {
                state.canceled = true;
                break;
            }
        }
    }
    let tail = filter.finish();
    if !tail.is_empty() {
        on_piece(StreamPiece::Content(&tail));
    }
    let (mut outcome, truncated) = state.finish_full().map_err(|error| match error {
        AppError::Other(message) => AppError::Other(message.replace("OpenAI", "WorkBuddy")),
        other => other,
    })?;
    outcome.content = dsml::strip(&outcome.content);
    Ok((outcome, truncated))
}

pub(crate) async fn complete_stream(
    url: &str,
    token: &str,
    client: &reqwest::Client,
    req: &ChatRequest,
    cancel: &AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    max_tokens: Option<u32>,
) -> AppResult<StreamOutcome> {
    stream(url, token, client, req, cancel, on_piece, max_tokens)
        .await
        .map(|(outcome, _)| outcome)
}

/// 非流式调用：照样走流式，拼成一整条应答。
pub(crate) async fn complete(
    url: &str,
    token: &str,
    client: &reqwest::Client,
    req: &ChatRequest,
    max_tokens: Option<u32>,
) -> AppResult<ChatResponse> {
    let never = AtomicBool::new(false);
    let (outcome, truncated) =
        stream(url, token, client, req, &never, &mut |_| {}, max_tokens).await?;
    Ok(ChatResponse {
        content: outcome.content,
        tool_calls: outcome.tool_calls,
        usage: outcome.usage,
        truncated,
    })
}

/// WorkBuddy 的错误说人话。业务错误是 `{code, msg, displayMsg: {zh}}`；网关的 401 是一页 HTML。
/// `retry_after` 是应答头里说的「多少秒后再来」（[`retry_after_secs`]），只有限流时用得上。
pub(crate) fn http_error(
    status: reqwest::StatusCode,
    body: &str,
    model: &str,
    retry_after: Option<u64>,
) -> AppError {
    let parsed: Option<Value> = serde_json::from_str(body).ok();
    let code = parsed.as_ref().and_then(|v| {
        [v.get("code"), v.pointer("/error/code")]
            .into_iter()
            .flatten()
            .find_map(|c| {
                c.as_i64()
                    .or_else(|| c.as_str().and_then(|s| s.trim().parse().ok()))
            })
    });
    let shown = parsed
        .as_ref()
        .and_then(|v| {
            v.pointer("/displayMsg/zh")
                .or_else(|| v.get("msg"))
                .or_else(|| v.get("message"))
                .or_else(|| v.pointer("/error/message"))
        })
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| snippet(body));
    let detail = format!("WorkBuddy {status}: {}", snippet(body));
    let lower = body.to_ascii_lowercase();
    let model_name = if model.is_empty() {
        "这个模型".to_string()
    } else {
        format!("模型「{model}」")
    };
    let pick_another = "换一个试试（设置 → 大模型 → 获取模型）";
    let credits_out = (shown.contains("积分")
        && (shown.contains("不足") || shown.contains("用完")))
        || status.as_u16() == 402
        || code == Some(14018);
    match (status.as_u16(), code) {
        (401, _) | (_, Some(12153)) => AppError::account(format!(
            "WorkBuddy 登录已失效：请到「设置 → 大模型」重新登录 WorkBuddy。（{detail}）"
        )),
        _ if lower.contains("offline user session not found") => AppError::account(format!(
            "WorkBuddy 登录已失效：请到「设置 → 大模型」重新登录 WorkBuddy。（{detail}）"
        )),
        _ if credits_out => {
            AppError::account(format!("WorkBuddy 积分不够了：{shown}（{detail}）"))
        }
        (_, Some(11140 | 14017)) => AppError::account(format!(
            "WorkBuddy 账号现在用不了这项服务：{shown}。可以先在 WorkBuddy 官方客户端里登录一次、确认账号已开通，再回来重试。（{detail}）"
        )),
        _ if lower.contains("trial not activated") => AppError::account(format!(
            "WorkBuddy 账号还没开通试用：先在 WorkBuddy 官方客户端里开通，再回来重试。（{detail}）"
        )),
        (403, _) => AppError::account(format!(
            "WorkBuddy 拒绝了这次请求，账号可能被限制了：{shown}（{detail}）"
        )),
        (_, Some(11128)) => AppError::Permanent(format!(
            "WorkBuddy 的风控拦下了这次请求：{shown}。过一阵再试，或先换一个模型服务。（{detail}）"
        )),
        (_, Some(11115)) => AppError::Permanent(format!(
            "这次发给 WorkBuddy 的内容太长了，它实际只收 10 万 token 左右：{shown}（{detail}）"
        )),
        (_, Some(11135)) => AppError::Permanent(format!(
            "WorkBuddy 收不了这张图，换一张或不带图再问：{shown}（{detail}）"
        )),
        (_, Some(11102 | 11103 | 11150)) => AppError::Permanent(format!(
            "WorkBuddy 上用不了{model_name}，{pick_another}：{shown}（{detail}）"
        )),
        (_, Some(11166)) => AppError::Permanent(format!(
            "WorkBuddy 已经下线了{model_name}，{pick_another}：{shown}（{detail}）"
        )),
        _ if lower.contains("is offline since") => AppError::Permanent(format!(
            "WorkBuddy 已经下线了{model_name}，{pick_another}：{shown}（{detail}）"
        )),
        (400, Some(11133)) => AppError::Permanent(format!(
            "WorkBuddy 上{model_name}现在不可用，{pick_another}：{shown}（{detail}）"
        )),
        (_, Some(11101)) => AppError::Permanent(format!(
            "WorkBuddy 说这次请求的参数不对：{shown}（{detail}）"
        )),
        (429, _) => {
            let who = if code == Some(6004) {
                format!("WorkBuddy 上{model_name}现在太忙了")
            } else {
                "WorkBuddy 限流了".to_string()
            };
            match retry_after {
                // 要等一分钟以上：退避重试那几秒撞不过去，直接说要等多久。
                Some(secs) if secs > 60 => AppError::Permanent(format!(
                    "{who}，约 {} 分钟后再试。（{detail}）",
                    secs.div_ceil(60)
                )),
                _ => AppError::Other(format!("{who}，稍后再试。（{detail}）")),
            }
        }
        _ => openai::http_error("WorkBuddy", status, body),
    }
}

/// 应答头里「多少秒后再来」：`retry-after-ms`、`Retry-After`（秒）、
/// `x-ratelimit-reset`（时刻；比 1e11 大的是毫秒）。不在 (0, 2 小时] 里的不信。
pub(crate) fn retry_after_secs(headers: &reqwest::header::HeaderMap, now: i64) -> Option<u64> {
    let number = |name: &str| {
        headers
            .get(name)?
            .to_str()
            .ok()?
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite())
    };
    let secs = number("retry-after-ms")
        .map(|ms| ms / 1000.0)
        .or_else(|| number("retry-after"))
        .or_else(|| {
            number("x-ratelimit-reset").map(|at| {
                let at = if at > 1e11 { at / 1000.0 } else { at };
                at - now as f64
            })
        })?
        .ceil();
    (secs > 0.0 && secs <= 7200.0).then_some(secs as u64)
}

// ---------- 模型目录 ----------

pub async fn list_models(db: &Db) -> AppResult<Vec<ModelInfo>> {
    let token = access_token(db).await?.ok_or_else(not_logged_in)?;
    fetch_models(&Endpoints::official(), &client()?, &token).await
}

fn not_logged_in() -> AppError {
    AppError::Config("还没有登录 WorkBuddy：在这份配置里点「登录 WorkBuddy」".into())
}

pub(crate) async fn fetch_models(
    endpoints: &Endpoints,
    client: &reqwest::Client,
    token: &str,
) -> AppResult<Vec<ModelInfo>> {
    let claims = jwt_claims(token).unwrap_or(Value::Null);
    let resp = official(
        client.get(format!("{}/v2/enterprises/personal/models", endpoints.chat)),
        Identity::from_token(token, &claims),
    )
    .send()
    .await
    .map_err(openai::request_error)?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(http_error(status, &text, "", None));
    }
    let value: Value = serde_json::from_str(&text)
        .map_err(|_| AppError::Other(format!("WorkBuddy 模型目录不是 JSON：{}", snippet(&text))))?;
    Ok(parse_models(&value))
}

/// `data.models` 是目录（`data.agents[].models` 只是 id 字符串，不全）。画图、出视频的
/// 模型走不了对话接口，不列。上下文按实测的 10 万封顶，倍率从「x0.69 credits」里取。
pub(crate) fn parse_models(value: &Value) -> Vec<ModelInfo> {
    let mut models: Vec<ModelInfo> = value
        .pointer("/data/models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|model| {
            let id = model.get("id")?.as_str()?.trim();
            let lower = id.to_ascii_lowercase();
            if id.is_empty() || lower.contains("image") || lower.contains("video") {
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
                display_name: None,
                context_window: Some(
                    as_u32("maxInputTokens")
                        .map_or(CONTEXT_LIMIT_TOKENS, |n| n.min(CONTEXT_LIMIT_TOKENS)),
                ),
                max_output_tokens: as_u32("maxOutputTokens"),
                input_price: None,
                output_price: None,
                credit_multiplier: model
                    .get("credits")
                    .and_then(Value::as_str)
                    .and_then(multiplier),
                capabilities: ModelCapabilities {
                    vision: model.get("supportsImages").and_then(Value::as_bool) == Some(true),
                    tools: model.get("supportsToolCall").and_then(Value::as_bool) == Some(true),
                    json: false,
                    reasoning: model.get("reasoning").is_some_and(Value::is_object),
                },
                source: "provider".into(),
            })
        })
        .collect();
    models.sort_by(|a, b| a.id.cmp(&b.id));
    models.dedup_by(|a, b| a.id == b.id);
    models
}

/// 「x0.69 credits」→ 0.69。倍率只能拿来比贵贱，实际扣多少以应答里的 credit 为准。
fn multiplier(text: &str) -> Option<f64> {
    let rest = text.trim().strip_prefix(['x', 'X', '×'])?;
    let number: String = rest
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    number.parse().ok()
}

// ---------- 积分 ----------

/// 剩余积分。只算还在生效的包。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Credits {
    pub remain: f64,
    pub total: f64,
    pub used: f64,
    /// 还有余额的包里最早到期那天（北京时间，`2026-12-12T09:26:28+08:00`）。
    pub expires_at: Option<String>,
}

const METER_PATH: &str = "/v2/billing/meter/get-user-resource";
/// 积分包按页查，一页 100 个。签到每天发一个包，日子久了一页装不下。
const CREDIT_PAGE_SIZE: usize = 100;
/// 最多翻这么多页（两千个包），防着接口不报总数又一直给满页。
const CREDIT_MAX_PAGES: u64 = 20;

pub(crate) async fn fetch_credits(
    endpoints: &Endpoints,
    client: &reqwest::Client,
    session: &Session,
) -> AppResult<Credits> {
    fetch_credits_at(endpoints, client, session, chrono::Utc::now()).await
}

/// 先按页查（只要还没到期的包）；第一页就不认这种查法时退回老的空对象查法。
/// 第二页起出错不退：那样只拿到前几页的数，报出来的余额是偏少的。
pub(crate) async fn fetch_credits_at(
    endpoints: &Endpoints,
    client: &reqwest::Client,
    session: &Session,
    now: chrono::DateTime<chrono::Utc>,
) -> AppResult<Credits> {
    let mut accounts: Vec<Value> = Vec::new();
    let mut page = 1;
    loop {
        let body = credit_page_body(page, now);
        let (status, value, text) =
            post_billing(endpoints, client, session, METER_PATH, &body).await?;
        let rows = value
            .as_ref()
            .filter(|_| status.is_success())
            .and_then(credit_rows)
            .map(|(rows, total)| (rows.clone(), total));
        let Some((rows, total)) = rows else {
            if page == 1 {
                return fetch_credits_plain(endpoints, client, session, now).await;
            }
            return Err(if status.is_success() {
                AppError::Other(format!(
                    "WorkBuddy 积分第 {page} 页应答看不懂，没法算出全部余额：{}",
                    snippet(&text)
                ))
            } else {
                http_error(status, &text, "", None)
            });
        };
        if page == 1 && rows.is_empty() {
            // 一个包都没有：可能真没有，也可能这种查法的条件对不上。老查法再问一次。
            return fetch_credits_plain(endpoints, client, session, now).await;
        }
        let got = rows.len();
        accounts.extend(rows);
        let done = got < CREDIT_PAGE_SIZE
            || total.is_some_and(|total| accounts.len() as u64 >= total)
            || page >= CREDIT_MAX_PAGES;
        if done {
            return Ok(sum_credits(&accounts, now));
        }
        page += 1;
    }
}

/// 老查法：POST 一个空对象（GET 同一路径是 404）。
async fn fetch_credits_plain(
    endpoints: &Endpoints,
    client: &reqwest::Client,
    session: &Session,
    now: chrono::DateTime<chrono::Utc>,
) -> AppResult<Credits> {
    let (status, value, text) =
        post_billing(endpoints, client, session, METER_PATH, &json!({})).await?;
    if !status.is_success() {
        return Err(http_error(status, &text, "", None));
    }
    value
        .as_ref()
        .and_then(|value| parse_credits(value, now))
        .ok_or_else(|| AppError::Other(format!("WorkBuddy 积分应答看不懂：{}", snippet(&text))))
}

/// 第 `page` 页的查询条件：到期时间在现在到十年后之间的包，各种状态都要（算的时候再挑）。
/// 时间按北京时间写。
pub(crate) fn credit_page_body(page: u64, now: chrono::DateTime<chrono::Utc>) -> Value {
    let begin = now.with_timezone(&shanghai());
    let end = begin + chrono::Duration::days(3653);
    let stamp =
        |at: chrono::DateTime<chrono::FixedOffset>| at.format("%Y-%m-%d %H:%M:%S").to_string();
    json!({
        "PageNumber": page,
        "PageSize": CREDIT_PAGE_SIZE,
        "ProductCode": "p_tcaca",
        "Status": [0, 1, 2, 3],
        "PackageEndTimeRangeBegin": stamp(begin),
        "PackageEndTimeRangeEnd": stamp(end),
    })
}

/// 账单接口一律 POST JSON。
async fn post_billing(
    endpoints: &Endpoints,
    client: &reqwest::Client,
    session: &Session,
    path: &str,
    body: &Value,
) -> AppResult<(reqwest::StatusCode, Option<Value>, String)> {
    let resp = official(
        client.post(format!("{}{path}", endpoints.bill)),
        session.identity(),
    )
    .header(CONTENT_TYPE, "application/json")
    .body(body.to_string())
    .send()
    .await
    .map_err(openai::request_error)?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    Ok((status, serde_json::from_str(&text).ok(), text))
}

/// 应答里的积分包和总数。包在 `data.Response.Data.Accounts`，有的版本直接在 `data.Accounts`。
fn credit_rows(value: &Value) -> Option<(&Vec<Value>, Option<u64>)> {
    let data = value
        .pointer("/data/Response/Data")
        .filter(|data| data.get("Accounts").is_some())
        .or_else(|| value.get("data"))?;
    let rows = data.get("Accounts").and_then(Value::as_array)?;
    let total = first_i64(data, &["TotalCount"]).and_then(|n| u64::try_from(n).ok());
    Some((rows, total))
}

pub(crate) fn parse_credits(value: &Value, now: chrono::DateTime<chrono::Utc>) -> Option<Credits> {
    credit_rows(value).map(|(rows, _)| sum_credits(rows, now))
}

/// 只算生效（Status 0）、还没到期的包；失效、过期的包剩多少都用不了。
/// 按周期发放的包（每月重置）算这一周期的额度，到期日写周期结束那天。
fn sum_credits(accounts: &[Value], now: chrono::DateTime<chrono::Utc>) -> Credits {
    let (mut total, mut used, mut remain) = (0.0, 0.0, 0.0);
    let mut earliest: Option<chrono::DateTime<chrono::FixedOffset>> = None;
    for account in accounts {
        if first_i64(account, &["Status"]).unwrap_or(0) != 0 {
            continue;
        }
        let ends = package_end(account);
        if ends.is_some_and(|end| end <= now) {
            continue;
        }
        let share = capacity(account);
        total += share.size;
        used += share.used;
        remain += share.remain;
        if share.remain > 0.0 {
            let shown = if share.cycle {
                time_field(account, "CycleEndTime").or(ends)
            } else {
                ends
            };
            if let Some(end) = shown {
                if earliest.is_none_or(|first| end < first) {
                    earliest = Some(end);
                }
            }
        }
    }
    let round = |n: f64| (n * 100.0).round() / 100.0;
    Credits {
        remain: round(remain),
        total: round(total),
        used: round(used),
        expires_at: earliest.map(|end| {
            end.with_timezone(&shanghai())
                .format("%Y-%m-%dT%H:%M:%S+08:00")
                .to_string()
        }),
    }
}

struct Capacity {
    remain: f64,
    size: f64,
    used: f64,
    /// 用的是这一周期的额度。
    cycle: bool,
}

/// 带 `Precise` 的是字符串写的精确值，优先用。有周期额度（`CycleCapacity*`）就用它。
fn capacity(account: &Value) -> Capacity {
    let number = |exact: &str, rough: &str| first_f64(account, &[exact, rough]);
    let cycle_size = number("CycleCapacitySizePrecise", "CycleCapacitySize").unwrap_or(0.0);
    let cycle_remain = number("CycleCapacityRemainPrecise", "CycleCapacityRemain");
    let cycle_used = number("CycleCapacityUsedPrecise", "CycleCapacityUsed");
    let (remain, size, used, cycle) =
        if cycle_size > 0.0 || cycle_remain.unwrap_or(0.0) > 0.0 || cycle_used.unwrap_or(0.0) > 0.0
        {
            (cycle_remain, cycle_size, cycle_used, true)
        } else {
            (
                number("CapacityRemainPrecise", "CapacityRemain"),
                number("CapacitySizePrecise", "CapacitySize").unwrap_or(0.0),
                number("CapacityUsedPrecise", "CapacityUsed"),
                false,
            )
        };
    let remain = remain.unwrap_or(0.0);
    let used = used.unwrap_or((size - remain).max(0.0));
    let size = if size > 0.0 { size } else { remain + used };
    Capacity {
        remain,
        size,
        used,
        cycle,
    }
}

/// 包什么时候用不了：扣费截止、过期、周期结束，按这个顺序取第一个有的。
fn package_end(account: &Value) -> Option<chrono::DateTime<chrono::FixedOffset>> {
    ["DeductionEndTime", "ExpiredTime", "CycleEndTime"]
        .iter()
        .find_map(|key| time_field(account, key))
}

/// 时间字段：数字是时间戳（大于 1e11 的是毫秒），字符串是北京时间「2026-12-12 09:26:28」。
fn time_field(account: &Value, key: &str) -> Option<chrono::DateTime<chrono::FixedOffset>> {
    let value = account.get(key)?;
    let stamp = value
        .as_f64()
        .or_else(|| value.as_str().and_then(|s| s.trim().parse::<f64>().ok()));
    if let Some(stamp) = stamp {
        if stamp <= 0.0 {
            return None;
        }
        let millis = if stamp > 1e11 { stamp } else { stamp * 1000.0 };
        return chrono::DateTime::from_timestamp_millis(millis as i64)
            .map(|at| at.with_timezone(&shanghai()));
    }
    let naive =
        chrono::NaiveDateTime::parse_from_str(value.as_str()?.trim(), "%Y-%m-%d %H:%M:%S").ok()?;
    naive.and_local_timezone(shanghai()).single()
}

fn shanghai() -> chrono::FixedOffset {
    chrono::FixedOffset::east_opt(8 * 3600).expect("UTC+8 是合法时区")
}

/// 「2026-12-12 09:26:28」是北京时间，写成带 +08:00 的 ISO。
fn shanghai_iso(text: &str) -> Option<String> {
    let naive = chrono::NaiveDateTime::parse_from_str(text.trim(), "%Y-%m-%d %H:%M:%S").ok()?;
    Some(format!("{}+08:00", naive.format("%Y-%m-%dT%H:%M:%S")))
}

// ---------- 每日签到 ----------

/// WorkBuddy 的签到活动（「Buddy加油站」）今天的状态。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkin {
    pub active: bool,
    pub checked_in_today: bool,
    pub streak_days: u32,
    /// 今天签到能领多少。
    pub daily_credit: f64,
    /// 活动截止（北京时间 ISO）。
    pub ends_at: Option<String>,
}

pub(crate) fn parse_checkin(data: &Value) -> Option<Checkin> {
    if !data.is_object() {
        return None;
    }
    let number = |key: &str| data.get(key).and_then(Value::as_f64).unwrap_or(0.0);
    Some(Checkin {
        active: data.get("active").and_then(Value::as_bool).unwrap_or(false),
        checked_in_today: data
            .get("today_checked_in")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        streak_days: number("streak_days").max(0.0) as u32,
        daily_credit: number("daily_credit"),
        ends_at: data
            .get("end_time")
            .and_then(Value::as_str)
            .and_then(shanghai_iso),
    })
}

pub(crate) async fn fetch_checkin(
    endpoints: &Endpoints,
    client: &reqwest::Client,
    session: &Session,
) -> AppResult<Checkin> {
    let (status, value, text) = post_billing(
        endpoints,
        client,
        session,
        "/v2/billing/meter/checkin-activity-status",
        &json!({}),
    )
    .await?;
    if !status.is_success() {
        return Err(http_error(status, &text, "", None));
    }
    let value = value.unwrap_or(Value::Null);
    if value.get("code").and_then(Value::as_i64).unwrap_or(0) != 0 {
        return Err(AppError::Other(format!(
            "WorkBuddy 签到状态读不到：{}",
            first_str(&value, &["msg"]).unwrap_or_else(|| snippet(&text))
        )));
    }
    value
        .get("data")
        .and_then(parse_checkin)
        .ok_or_else(|| AppError::Other(format!("WorkBuddy 签到状态看不懂：{}", snippet(&text))))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckinResult {
    /// 这次真领到了。
    pub claimed: bool,
    /// 领到多少（没领到是 0）。
    pub credit: f64,
    /// 领完之后的状态；读不到就空着。
    pub status: Option<Checkin>,
}

/// 领今天的签到积分。先看状态：已经签过、没有活动就不去撞那个注定失败的请求。
pub(crate) async fn claim_checkin(
    endpoints: &Endpoints,
    client: &reqwest::Client,
    session: &Session,
) -> AppResult<CheckinResult> {
    let before = fetch_checkin(endpoints, client, session).await?;
    if !before.active {
        return Err(AppError::Other("WorkBuddy 现在没有签到活动".into()));
    }
    if before.checked_in_today {
        return Ok(CheckinResult {
            claimed: false,
            credit: 0.0,
            status: Some(before),
        });
    }
    let (status, value, text) = post_billing(
        endpoints,
        client,
        session,
        "/v2/billing/meter/daily-checkin",
        &json!({}),
    )
    .await?;
    let value = value.unwrap_or(Value::Null);
    let code = value.get("code").and_then(Value::as_i64);
    let message = first_str(&value, &["msg", "message"]).unwrap_or_else(|| snippet(&text));
    if status.is_success() && code.unwrap_or(0) == 0 {
        let data = value.get("data").unwrap_or(&Value::Null);
        let credit = first_f64(data, &["credit", "today_credit", "daily_credit"])
            .unwrap_or(before.daily_credit);
        return Ok(CheckinResult {
            claimed: true,
            credit,
            status: fetch_checkin(endpoints, client, session).await.ok(),
        });
    }
    // 10001「今天已签到，请明天再来」：别的设备上刚签过。
    if code == Some(10001) || message.contains("已签到") {
        return Ok(CheckinResult {
            claimed: false,
            credit: 0.0,
            status: fetch_checkin(endpoints, client, session).await.ok(),
        });
    }
    Err(AppError::Other(format!("WorkBuddy 签到没成功：{message}")))
}

// ---------- 设置页 / 余额 ----------

/// 设置页那张卡要的东西：账号、积分、签到，各自失败各写各的。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub account: Option<AccountView>,
    pub credits: Option<Credits>,
    pub credits_error: Option<String>,
    pub checkin: Option<Checkin>,
    pub checkin_error: Option<String>,
}

pub async fn overview(db: &Db) -> AppResult<Overview> {
    // 先过一遍续期，再读（续期会改存着的令牌）。
    if access_token(db).await?.is_none() {
        return Ok(Overview {
            account: None,
            credits: None,
            credits_error: None,
            checkin: None,
            checkin_error: None,
        });
    }
    let Some(session) = load_session(db).await? else {
        return Err(not_logged_in());
    };
    let endpoints = Endpoints::official();
    let client = client()?;
    let (credits, checkin) = tokio::join!(
        fetch_credits(&endpoints, &client, &session),
        fetch_checkin(&endpoints, &client, &session)
    );
    Ok(Overview {
        account: Some(AccountView::of(&session)),
        credits_error: credits.as_ref().err().map(ToString::to_string),
        credits: credits.ok(),
        checkin_error: checkin.as_ref().err().map(ToString::to_string),
        checkin: checkin.ok(),
    })
}

/// 只要积分（「用量与花费」里的余额行）。没登录是 None。
pub async fn credits(db: &Db) -> AppResult<Option<Credits>> {
    if access_token(db).await?.is_none() {
        return Ok(None);
    }
    let Some(session) = load_session(db).await? else {
        return Ok(None);
    };
    fetch_credits(&Endpoints::official(), &client()?, &session)
        .await
        .map(Some)
}

pub async fn checkin(db: &Db) -> AppResult<CheckinResult> {
    access_token(db).await?.ok_or_else(not_logged_in)?;
    let session = load_session(db).await?.ok_or_else(not_logged_in)?;
    claim_checkin(&Endpoints::official(), &client()?, &session).await
}

// ---------- 小工具 ----------

fn snippet(text: &str) -> String {
    let compact = text.split_whitespace().collect::<Vec<_>>().join(" ");
    compact.chars().take(300).collect()
}

fn first_str(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        value
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    })
}

fn first_i64(value: &Value, keys: &[&str]) -> Option<i64> {
    keys.iter().find_map(|key| {
        let v = value.get(key)?;
        v.as_i64()
            .or_else(|| v.as_f64().map(|n| n as i64))
            .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
    })
}

fn first_f64(value: &Value, keys: &[&str]) -> Option<f64> {
    keys.iter().find_map(|key| {
        let v = value.get(key)?;
        v.as_f64()
            .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
    })
}

mod dsml;

#[cfg(test)]
mod tests;
