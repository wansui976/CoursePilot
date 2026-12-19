//! 用 Hugging Face 账号登录（官方的「Sign in with Hugging Face」），推理走 Inference Providers，
//! 记在用户自己的 Hugging Face 账上（PRO 每月带的额度先用，用完按量付费）。
//!
//! - **注册**：Hugging Face 支持动态注册（RFC 7591，发现文档里的 `registration_endpoint`）。每台设备
//!   第一次登录时注册一个不带密钥的公开应用（`token_endpoint_auth_method: none`），回调登记成不带端口的
//!   `http://127.0.0.1/callback`——它对回环地址按 RFC 8252 §7.3 放过端口，所以每次可以随便挑一个空端口。
//!   注册存在本机钥匙串（`huggingface_registration`），退出登录也不删，再登录时沿用。
//! - **登录**：授权码 + PKCE（S256）+ state，scope 是 `openid profile inference-api`
//!   （`inference-api` 就是「代用户调用 Inference Providers」）。登录后读一次 userinfo 拿用户名、是不是 PRO。
//! - **令牌**：会话（访问令牌、续期令牌、到期时间）只存本机钥匙串（`huggingface_session`），不同步。
//!   快到期时续期，一次只续一个、失败一分钟内不再试、旧的还没到期就照用；续期令牌被拒就等用户重新登录。
//! - **请求**：Base URL 主机是 `router.huggingface.co` 的 OpenAI 兼容配置就是它（按主机认，不加新的协议
//!   种类）。登录了就用登录的令牌，没登录就用配置里填的 Access Token（`hf_…`）；令牌只发往这个主机。

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::loopback::{self, Callbacks, Logins, Page};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

/// Inference Providers 的 OpenAI 兼容入口（配置的 Base URL 主机是它就按 Hugging Face 处理）。
pub const ROUTER_HOST: &str = "router.huggingface.co";
pub const PRESET_BASE_URL: &str = "https://router.huggingface.co/v1";
/// 账单页：额度用完、想看花了多少时打开。
pub const BILLING_URL: &str = "https://huggingface.co/settings/billing";
const HUB: &str = "https://huggingface.co";
const APP_NAME: &str = "CoursePilot";
const SCOPE: &str = "openid profile inference-api";
const INFERENCE_SCOPE: &str = "inference-api";
const CALLBACK_PATH: &str = "/callback";
/// 注册时登记的回调（不带端口：回环地址的端口每次登录现挑）。
const REGISTERED_REDIRECT: &str = "http://127.0.0.1/callback";
const CALLBACK_PORTS: &[u16] = &[0];
const REGISTRATION_SECRET: &str = "huggingface_registration";
const SESSION_SECRET: &str = "huggingface_session";
const REFRESH_SKEW_SECS: i64 = 5 * 60;
const REFRESH_COOLDOWN: Duration = Duration::from_secs(60);
const LOGIN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// 续期令牌没用了的错误码：再试也没用，要重新登录。
const TERMINAL_REFRESH_ERRORS: &[&str] =
    &["invalid_grant", "invalid_client", "unauthorized_client"];

/// 登录要用的几个地址。测试里换成假服务。
#[derive(Debug, Clone)]
pub(crate) struct Endpoints {
    pub hub: String,
}

impl Endpoints {
    pub(crate) fn official() -> Self {
        Self { hub: HUB.into() }
    }
    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.hub.trim_end_matches('/'))
    }
}

/// 配置的 Base URL 是不是 Hugging Face 的推理入口：只认 https 和这个主机。
pub fn is_huggingface(base_url: &str) -> bool {
    reqwest::Url::parse(base_url.trim()).is_ok_and(|url| {
        url.scheme() == "https"
            && url
                .host_str()
                .is_some_and(|host| host.eq_ignore_ascii_case(ROUTER_HOST))
    })
}

pub fn is_huggingface_profile(profile: &crate::llm::profiles::LlmProfile) -> bool {
    profile.kind == crate::llm::profiles::ProviderKind::Openai && is_huggingface(&profile.base_url)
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

fn snippet(body: &str) -> String {
    let compact = body.split_whitespace().collect::<Vec<_>>().join(" ");
    compact.chars().take(300).collect()
}

// ---------- 本机存的东西 ----------

/// 这台设备在 Hugging Face 的注册（动态注册拿到的 client_id）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Registration {
    pub client_id: String,
}

async fn load_registration(db: &Db) -> AppResult<Option<Registration>> {
    Ok(crate::llm::keychain::get_secret(db, REGISTRATION_SECRET)
        .await?
        .and_then(|raw| serde_json::from_str::<Registration>(&raw).ok())
        .filter(|reg| !reg.client_id.trim().is_empty()))
}

async fn save_registration(db: &Db, reg: &Registration) -> AppResult<()> {
    crate::llm::keychain::set_secret(db, REGISTRATION_SECRET, &serde_json::to_string(reg)?).await
}

/// 动态注册一个公开应用（不带密钥）。注册接口不认识的字段会忽略，所以只发必需的几项。
async fn register(endpoints: &Endpoints, client: &reqwest::Client) -> Result<Registration, String> {
    let resp = client
        .post(endpoints.url("/oauth/register"))
        .json(&json!({
            "client_name": APP_NAME,
            "redirect_uris": [REGISTERED_REDIRECT],
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "scope": SCOPE,
        }))
        .send()
        .await
        .map_err(|error| format!("连不上 Hugging Face：{error}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!(
            "Hugging Face 没有接受这台设备的注册（HTTP {status}）：{}",
            snippet(&text)
        ));
    }
    serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|value| {
            value
                .get("client_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .map(|client_id| Registration {
                    client_id: client_id.to_string(),
                })
        })
        .ok_or_else(|| "Hugging Face 的注册应答里没有应用编号".to_string())
}

/// 存在钥匙串里的登录状态。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Session {
    pub client_id: String,
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    /// 令牌应答里实际给了的 scope；应答没写就是空的（当作照我们要的给了）。
    #[serde(default)]
    pub scope: String,
    /// 访问令牌到期（Unix 秒）；应答没写到期时间就是 None，不主动续期。
    #[serde(default)]
    pub expires_at: Option<i64>,
    pub username: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub is_pro: bool,
    /// 账上有没有付款方式（没有就只能用 PRO 每月带的额度）。
    #[serde(default)]
    pub can_pay: bool,
    /// 续期令牌被拒：不再续，等用户重新登录。
    #[serde(default)]
    pub refresh_dead: bool,
}

impl Session {
    fn needs_refresh(&self, now: i64) -> bool {
        !self.refresh_dead
            && self.refresh_token.is_some()
            && self
                .expires_at
                .is_some_and(|at| at - now <= REFRESH_SKEW_SECS)
    }

    fn expired(&self, now: i64) -> bool {
        self.expires_at.is_some_and(|at| at <= now)
            && (self.refresh_dead || self.refresh_token.is_none())
    }

    fn inference_granted(&self) -> bool {
        self.scope.trim().is_empty()
            || self
                .scope
                .split_whitespace()
                .any(|scope| scope == INFERENCE_SCOPE)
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

/// 有没有登录（不管过没过期）：配置列表上「缺 Key」小签看这个。
pub async fn signed_in(db: &Db) -> bool {
    load_session(db).await.ok().flatten().is_some()
}

// ---------- 交给请求的令牌 ----------

/// 上次续期失败的时刻；锁同时把续期串起来。
static REFRESH_STATE: LazyLock<tokio::sync::Mutex<Option<Instant>>> =
    LazyLock::new(|| tokio::sync::Mutex::new(None));

fn relogin_error() -> AppError {
    AppError::account(
        "Hugging Face 登录已过期：请到「设置 → 大模型」里 Hugging Face 那份配置重新登录。".into(),
    )
}

/// 这次请求要用的令牌；没登录是 None（调用方再看配置里有没有填 Access Token）。
/// 快过期时先续期；续期一时失败照样用旧的（还没到期就还能用）；彻底过期就报「重新登录」。
pub async fn access_token(db: &Db) -> AppResult<Option<String>> {
    access_token_at(db, &Endpoints::official(), &client()?, now_secs()).await
}

pub(crate) async fn access_token_at(
    db: &Db,
    endpoints: &Endpoints,
    client: &reqwest::Client,
    now: i64,
) -> AppResult<Option<String>> {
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
                tracing::warn!(%reason, "Hugging Face 续期令牌被拒，要重新登录");
                session.refresh_dead = true;
                save_session(db, &session).await?;
            }
            Err(RefreshError::Transient(reason)) => {
                tracing::warn!(%reason, "Hugging Face 令牌续期失败，先用旧的");
                *last_failure = Some(Instant::now());
            }
        }
    }
    if session.expired(now) {
        return Err(relogin_error());
    }
    Ok(Some(session.access_token))
}

#[derive(Debug)]
enum RefreshError {
    Terminal(String),
    Transient(String),
}

async fn refresh(
    endpoints: &Endpoints,
    client: &reqwest::Client,
    session: &Session,
    now: i64,
) -> Result<Session, RefreshError> {
    let refresh_token = session.refresh_token.as_deref().unwrap_or_default();
    let form = [
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token),
        ("client_id", session.client_id.as_str()),
    ];
    let reply = post_token(endpoints, client, &form)
        .await
        .map_err(|error| match error {
            TokenError::Rejected { code, message }
                if TERMINAL_REFRESH_ERRORS.contains(&code.as_str()) =>
            {
                RefreshError::Terminal(format!("{code}: {message}"))
            }
            other => RefreshError::Transient(other.to_string()),
        })?;
    let mut fresh = session.clone();
    fresh.access_token = reply.access_token;
    // 续期令牌可能轮换，也可能不换：没给新的就接着用旧的。
    if reply.refresh_token.is_some() {
        fresh.refresh_token = reply.refresh_token;
    }
    fresh.expires_at = reply.expires_in.map(|secs| now + secs);
    if let Some(scope) = reply.scope {
        fresh.scope = scope;
    }
    fresh.refresh_dead = false;
    Ok(fresh)
}

#[derive(Debug)]
struct TokenReply {
    access_token: String,
    refresh_token: Option<String>,
    scope: Option<String>,
    expires_in: Option<i64>,
}

#[derive(Debug)]
enum TokenError {
    Rejected { code: String, message: String },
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
        .post(endpoints.url("/oauth/token"))
        .header(reqwest::header::ACCEPT, "application/json")
        .form(form)
        .send()
        .await
        .map_err(|error| TokenError::Failed(format!("连不上 Hugging Face：{error}")))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    if !status.is_success() {
        let code = value
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_string);
        let message = value
            .get("error_description")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        return Err(match code {
            Some(code) if status.is_client_error() => TokenError::Rejected { code, message },
            _ => TokenError::Failed(format!(
                "Hugging Face 登录服务 {status}: {}",
                snippet(&text)
            )),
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
    let Some(access_token) = field("access_token") else {
        return Err(TokenError::Failed(
            "Hugging Face 登录服务的应答里没有令牌".into(),
        ));
    };
    Ok(TokenReply {
        access_token,
        refresh_token: field("refresh_token"),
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

// ---------- 登录 ----------

/// 一次登录要记住的东西：回调和换令牌都要对得上。
#[derive(Debug, Clone)]
pub(crate) struct Flow {
    pub state: String,
    pub verifier: String,
    pub redirect_uri: String,
    pub client_id: String,
}

impl Flow {
    pub(crate) fn new(reg: &Registration, port: u16) -> Self {
        Self {
            state: loopback::random_token(32),
            verifier: loopback::random_token(64),
            redirect_uri: format!("http://127.0.0.1:{port}{CALLBACK_PATH}"),
            client_id: reg.client_id.clone(),
        }
    }

    pub(crate) fn authorize_url(&self, endpoints: &Endpoints) -> String {
        let mut url =
            reqwest::Url::parse(&endpoints.url("/oauth/authorize")).expect("固定地址能解析");
        url.query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", &self.client_id)
            .append_pair("redirect_uri", &self.redirect_uri)
            .append_pair("scope", SCOPE)
            .append_pair("state", &self.state)
            .append_pair("code_challenge", &loopback::pkce_challenge(&self.verifier))
            .append_pair("code_challenge_method", "S256");
        url.to_string()
    }

    /// 读回调的查询串：state 对不上的不归这一轮管（None，接着等）；对上了给出授权码或说得清的原因。
    pub(crate) fn read_callback(
        &self,
        params: &[(String, String)],
    ) -> Option<Result<String, String>> {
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
        if seen.get("state") != Some(&self.state.as_str()) {
            return None;
        }
        if repeated {
            return Some(Err("授权回调的参数重复了，请重新登录".into()));
        }
        if let Some(error) = seen.get("error") {
            return Some(Err(if *error == "access_denied" {
                "在浏览器里取消了授权。要用 Hugging Face 的额度，再点一次登录、在授权页点同意"
                    .into()
            } else {
                format!("授权没有完成：{error}")
            }));
        }
        match seen.get("code").filter(|code| !code.is_empty()) {
            Some(code) => Some(Ok(code.to_string())),
            None => Some(Err("授权回调里没有授权码，请重新登录".into())),
        }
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
    pub username: String,
    pub name: Option<String>,
    pub is_pro: bool,
    pub can_pay: bool,
    /// 授权里没有「调用推理服务」（只登录了）。
    pub inference_granted: bool,
    /// 访问令牌过期了又续不了：要重新登录。
    pub expired: bool,
}

impl AccountView {
    fn of(session: &Session, now: i64) -> Self {
        Self {
            username: session.username.clone(),
            name: session.name.clone(),
            is_pro: session.is_pro,
            can_pay: session.can_pay,
            inference_granted: session.inference_granted(),
            expired: session.expired(now),
        }
    }
}

static LOGINS: LazyLock<Logins<AccountView>> = LazyLock::new(Logins::new);

pub async fn start_login(db: &Db) -> AppResult<LoginStart> {
    start_login_at(db, Endpoints::official(), client()?, CALLBACK_PORTS).await
}

pub(crate) async fn start_login_at(
    db: &Db,
    endpoints: Endpoints,
    client: reqwest::Client,
    ports: &[u16],
) -> AppResult<LoginStart> {
    LOGINS.abort_all();
    let reg = match load_registration(db).await? {
        Some(reg) => reg,
        None => {
            let reg = register(&endpoints, &client)
                .await
                .map_err(AppError::Other)?;
            save_registration(db, &reg).await?;
            reg
        }
    };
    let listeners = loopback::bind(ports, false).await?;
    let flow = Flow::new(&reg, listeners.port);
    let url = flow.authorize_url(&endpoints);
    let callbacks = Callbacks::listen(listeners, CALLBACK_PATH);
    let db = db.clone();
    let id = LOGINS.spawn(
        LOGIN_TIMEOUT,
        "等太久了，浏览器里一直没有完成登录，请重新登录",
        async move { serve_callback(callbacks, flow, &db, &endpoints, &client).await },
    );
    Ok(LoginStart { id, url })
}

pub fn poll_login(id: &str) -> AppResult<Option<AccountView>> {
    LOGINS.poll(id)
}

pub fn cancel_login(id: &str) {
    LOGINS.cancel(id);
}

async fn serve_callback(
    mut callbacks: Callbacks,
    flow: Flow,
    db: &Db,
    endpoints: &Endpoints,
    client: &reqwest::Client,
) -> Result<AccountView, String> {
    while let Some((params, reply)) = callbacks.next().await {
        let outcome = match flow.read_callback(&params) {
            None => {
                let _ = reply.send(Page::stale());
                continue;
            }
            Some(Err(message)) => Err(message),
            Some(Ok(code)) => finish_login(&flow, db, endpoints, client, &code).await,
        };
        let _ = reply.send(match &outcome {
            Ok(_) => Page::done("已连接 Hugging Face", loopback::BACK_TO_APP),
            Err(message) => Page::failed("没有连上 Hugging Face", message),
        });
        return outcome;
    }
    Err("接收登录回调的端口意外关了，请重新登录".into())
}

async fn finish_login(
    flow: &Flow,
    db: &Db,
    endpoints: &Endpoints,
    client: &reqwest::Client,
    code: &str,
) -> Result<AccountView, String> {
    let form = [
        ("grant_type", "authorization_code"),
        ("code", code),
        ("code_verifier", flow.verifier.as_str()),
        ("redirect_uri", flow.redirect_uri.as_str()),
        ("client_id", flow.client_id.as_str()),
    ];
    let reply = match post_token(endpoints, client, &form).await {
        Ok(reply) => reply,
        Err(TokenError::Rejected { code, .. }) if code == "invalid_client" => {
            // 这台设备的注册在 Hugging Face 那边没了：忘掉它，下次登录重新注册。
            let _ = crate::llm::keychain::delete_named_secret(db, REGISTRATION_SECRET).await;
            return Err("Hugging Face 不认这台设备的应用注册了，再点一次登录会重新注册".into());
        }
        Err(error) => return Err(format!("换取令牌失败：{error}")),
    };
    let now = now_secs();
    let mut session = Session {
        client_id: flow.client_id.clone(),
        access_token: reply.access_token,
        refresh_token: reply.refresh_token,
        scope: reply.scope.unwrap_or_default(),
        expires_at: reply.expires_in.map(|secs| now + secs),
        username: String::new(),
        name: None,
        is_pro: false,
        can_pay: false,
        refresh_dead: false,
    };
    if !session.inference_granted() {
        return Err(
            "登录了，但授权里没有「调用推理服务」（inference-api），CoursePilot 用不了你的额度。再登录一次，在授权页同意全部权限".into(),
        );
    }
    let info = userinfo(endpoints, client, &session.access_token).await?;
    absorb_userinfo(&mut session, &info);
    if session.username.is_empty() {
        return Err("Hugging Face 没有给账号信息，请重新登录".into());
    }
    let _guard = REFRESH_STATE.lock().await;
    save_session(db, &session)
        .await
        .map_err(|error| error.to_string())?;
    Ok(AccountView::of(&session, now))
}

async fn userinfo(
    endpoints: &Endpoints,
    client: &reqwest::Client,
    access_token: &str,
) -> Result<Value, String> {
    let resp = client
        .get(endpoints.url("/oauth/userinfo"))
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|error| format!("连不上 Hugging Face：{error}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!(
            "读不到 Hugging Face 账号信息（HTTP {status}）：{}",
            snippet(&text)
        ));
    }
    serde_json::from_str(&text).map_err(|_| "Hugging Face 账号信息读不懂".to_string())
}

fn absorb_userinfo(session: &mut Session, info: &Value) {
    let text = |key: &str| {
        info.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    session.username = text("preferred_username").unwrap_or_default();
    session.name = text("name").filter(|name| *name != session.username);
    session.is_pro = info.get("isPro").and_then(Value::as_bool).unwrap_or(false);
    session.can_pay = info.get("canPay").and_then(Value::as_bool).unwrap_or(false);
}

// ---------- 设置页 ----------

/// 设置页那一行：账号（没登录是 null）。
pub async fn account(db: &Db) -> AppResult<Option<AccountView>> {
    let now = now_secs();
    Ok(load_session(db)
        .await?
        .map(|session| AccountView::of(&session, now)))
}

/// 退出登录：删掉本机的令牌。Hugging Face 没有公开的吊销接口，要彻底收回去它的「已连接的应用」里移除。
/// 这台设备的注册留着：再登录时沿用。
pub async fn logout(db: &Db) -> AppResult<()> {
    let _guard = REFRESH_STATE.lock().await;
    crate::llm::keychain::delete_named_secret(db, SESSION_SECRET).await
}

#[cfg(test)]
mod tests;
