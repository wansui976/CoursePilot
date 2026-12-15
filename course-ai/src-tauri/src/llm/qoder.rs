//! Qoder 积分通道（非官方）。
//!
//! **非官方接口。** Qoder 没有公开的对话 API：下面的地址、COSY 签名、请求头与应答形状都
//! 来自社区项目 work2api 对官方客户端的实测记录，随时可能变。请求按官方客户端的样子发，
//! 可能违反服务条款、账号可能被限制——设置页在登录之前把风险写在配置卡上，用不用由用户定。
//!
//! 接法：Base URL 主机是 `qoder.com.cn`（国内）或 `qoder.com`（国际）的 OpenAI 兼容配置
//! 就是 Qoder（和 WorkBuddy 一样按主机认，不加新的协议种类）。它没有 API Key，在设置里填
//! Qoder 控制台创建的 PAT（个人访问令牌），令牌存钥匙串（`qoder_session`），不同步。
//!
//! 请求链路（work2api 的 `internal/qoder`）：
//! 1. PAT 换 job token（`/algo/api/v3/user/jobToken`，机器头 + 老版签名）；
//! 2. 用 job token 里的身份组 COSY 会话（RSA 加密临时密钥、AES-CBC 加密身份）；
//! 3. 对话请求体用自定义字母表的 base64 编码，请求头带 COSY 签名；
//! 4. 应答是 SSE，每帧 `{statusCodeValue, body}`，`body` 里才是 OpenAI 形状的增量。
//!
//! 课程任务的请求都很朴素（文本 + 可选工具），这里只复刻这条主路，不带 Qoder 官方客户端的
//! 内置工具和提示词：课程自己的系统提示词已经写在消息里了。

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::models::{ModelCapabilities, ModelInfo};
use crate::llm::{
    ChatRequest, ChatResponse, StreamOutcome, StreamPiece, ToolCallAccumulator, ToolCallDelta,
    Usage,
};
use base64::Engine as _;
use chrono::Utc;
use md5::Md5;
use rand::rngs::OsRng;
use reqwest::header::CONTENT_TYPE;
use rsa::pkcs8::DecodePublicKey;
use rsa::{Pkcs1v15Encrypt, RsaPublicKey};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha512;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// 预设里填的地址（国内站）。只用来认出这份配置，真正的请求地址见 [`Endpoints`]。
pub const PRESET_BASE_URL: &str = "https://qoder.com.cn";
const CN_HOST: &str = "qoder.com.cn";
const GLOBAL_HOST: &str = "qoder.com";
const SESSION_SECRET: &str = "qoder_session";
const USER_AGENT: &str = "Go-http-client/2.0";
const COSY_VERSION: &str = "1.0.10";
const APP_CODE: &str = "cosy";
const LEGACY_SECRET: &str = "d2FyLCB3YXIgbmV2ZXIgY2hhbmdlcw==";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// 服务器公钥：COSY 会话里用它加密临时密钥（work2api `cosy.ServerPubKeyPEM`）。
const SERVER_PUB_KEY: &str = "-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc
4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l
6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17
XcW+ML9FoCI6AOvOzwIDAQAB
-----END PUBLIC KEY-----";

/// 站点区域：两边的域名、模型键和额度体系是分开的。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Region {
    Global,
    Cn,
}

impl Default for Region {
    fn default() -> Self {
        Region::Cn
    }
}

impl Region {
    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "cn" | "china" | "国内" => Region::Cn,
            _ => Region::Global,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Region::Cn => "cn",
            Region::Global => "global",
        }
    }

    pub(crate) fn region_for(base_url: &str) -> Self {
        Self::from_base_url(base_url)
    }

    fn from_base_url(base_url: &str) -> Self {
        let host = reqwest::Url::parse(base_url.trim())
            .ok()
            .and_then(|url| url.host_str().map(str::to_string))
            .unwrap_or_default();
        if host.eq_ignore_ascii_case(CN_HOST)
            || host.to_ascii_lowercase().ends_with(".qoder.com.cn")
        {
            Region::Cn
        } else {
            Region::Global
        }
    }

    fn endpoints(self) -> Endpoints {
        match self {
            Region::Cn => Endpoints {
                job_token: "https://gateway.qoder.com.cn/algo/api/v3/user/jobToken?Encode=1",
                userinfo: "https://openapi.qoder.com.cn/api/v1/userinfo",
                model_list: "https://gateway.qoder.com.cn/algo/api/v2/model/list?Encode=1",
                chat: "https://gateway.qoder.com.cn/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1",
            },
            Region::Global => Endpoints {
                job_token: "https://center.qoder.sh/algo/api/v3/user/jobToken?Encode=1",
                userinfo: "https://openapi.qoder.sh/api/v1/userinfo",
                model_list: "https://api2.qoder.sh/algo/api/v2/model/list?Encode=1",
                chat: "https://api1.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1",
            },
        }
    }
}

struct Endpoints {
    job_token: &'static str,
    userinfo: &'static str,
    model_list: &'static str,
    chat: &'static str,
}

/// 这份配置是不是 Qoder：只认两个站点主机（大小写不计）。
pub fn is_qoder(base_url: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(base_url.trim()) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    host == CN_HOST
        || host == GLOBAL_HOST
        || host == format!("www.{CN_HOST}")
        || host == format!("www.{GLOBAL_HOST}")
}

pub fn is_qoder_profile(profile: &crate::llm::profiles::LlmProfile) -> bool {
    profile.kind == crate::llm::profiles::ProviderKind::Openai && is_qoder(&profile.base_url)
}

/// 存在钥匙串里的登录状态。PAT 本身不轮换；名字和 uid 用来在设置页认出是哪个号。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Session {
    pub pat: String,
    #[serde(default)]
    pub region: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub uid: String,
    #[serde(default)]
    pub user_type: String,
}

impl Session {
    fn view(&self) -> AccountView {
        AccountView {
            name: if self.name.trim().is_empty() {
                None
            } else {
                Some(self.name.clone())
            },
            uid_hint: self.uid.chars().take(8).collect(),
            region: self.region.clone(),
            user_type: self.user_type.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountView {
    pub name: Option<String>,
    pub uid_hint: String,
    pub region: String,
    pub user_type: String,
}

fn client(timeout: Duration) -> AppResult<reqwest::Client> {
    crate::net_proxy::client_builder()
        .timeout(timeout)
        .connect_timeout(crate::llm::factory::LLM_CONNECT_TIMEOUT)
        .build()
        .map_err(|error| AppError::Other(format!("无法创建网络客户端：{error}")))
}

async fn load_session(db: &Db) -> AppResult<Option<Session>> {
    let Some(raw) = crate::llm::keychain::get_secret(db, SESSION_SECRET).await? else {
        return Ok(None);
    };
    Ok(serde_json::from_str::<Session>(&raw)
        .ok()
        .filter(|session| !session.pat.trim().is_empty()))
}

async fn save_session(db: &Db, session: &Session) -> AppResult<()> {
    crate::llm::keychain::set_secret(db, SESSION_SECRET, &serde_json::to_string(session)?).await
}

/// 退出登录：删掉本机的令牌（不通知 Qoder）。
pub async fn logout(db: &Db) -> AppResult<()> {
    crate::llm::keychain::delete_named_secret(db, SESSION_SECRET).await
}

/// 给 `api_key_for` 用：没登录就是 None（按「还没配好」处理）。
pub async fn access_token(db: &Db) -> AppResult<Option<String>> {
    Ok(load_session(db).await?.map(|session| session.pat))
}

pub async fn overview(db: &Db) -> AppResult<Option<AccountView>> {
    Ok(load_session(db).await?.map(|session| session.view()))
}

/// 登录：用 Qoder 控制台创建的 PAT 换一次 job token，确认能用再存。
pub async fn login(db: &Db, token: &str, region: &str) -> AppResult<AccountView> {
    let token = token.trim();
    if token.is_empty() {
        return Err(AppError::Config(
            "请先填写 Qoder 的个人访问令牌（PAT）".into(),
        ));
    }
    if is_rotating_refresh_token(token) {
        return Err(AppError::Config(DRT_REFUSED.into()));
    }
    let region = Region::parse(region);
    let identity = identity_for(token, region).await?;
    let session = Session {
        pat: token.to_string(),
        region: region.as_str().to_string(),
        name: identity.name.clone(),
        uid: identity.uid.clone(),
        user_type: identity.user_type.clone(),
    };
    save_session(db, &session).await?;
    Ok(session.view())
}

/// 客户端的刷新令牌（`drt-`）每换一次就轮换成新的，旧的跟着作废；我们只存用户填的那一个，
/// 换过一次就再也用不了。所以不收它，只收控制台创建的、不会轮换的 PAT。
const DRT_REFUSED: &str = "这是 Qoder 客户端的刷新令牌（drt-），用一次就会换新的、这里存不住。请填 Qoder 控制台创建的个人访问令牌（PAT）。";

fn is_rotating_refresh_token(token: &str) -> bool {
    token.trim().starts_with("drt-")
}

/// 对话 / 列模型前，用 PAT 换当前身份。PAT 在 Qoder 控制台里不会轮换，每次换一次即可。
async fn identity_for(pat: &str, region: Region) -> AppResult<Identity> {
    if is_rotating_refresh_token(pat) {
        // 老版本可能已经存下了 drt-：它多半已经作废，直接让用户换成 PAT。
        return Err(AppError::account(format!(
            "{DRT_REFUSED}到「设置 → 大模型」退出后重新登录。"
        )));
    }
    if pat.starts_with("dt-") {
        return userinfo(pat, region).await;
    }
    exchange_job_token(pat, region).await
}

#[derive(Debug, Clone)]
struct Identity {
    name: String,
    uid: String,
    user_type: String,
    security_oauth_token: String,
    refresh_token: String,
}

async fn exchange_job_token(pat: &str, region: Region) -> AppResult<Identity> {
    let seed = format!("cred:{pat}");
    let body = json!({
        "payload": json!({
            "personalToken": pat,
            "securityOauthToken": "",
            "refreshToken": "",
            "needRefresh": false,
            "authInfo": {},
        })
        .to_string(),
        "encodeVersion": "1",
    });
    let encoded = cosy_encode(serde_json::to_string(&body)?.as_bytes());
    let date = http_date();
    let response = client(REQUEST_TIMEOUT)?
        .post(region.endpoints().job_token)
        .header("cosy-machinetoken", derive_machine_token(&seed))
        .header("cosy-machinetype", derive_machine_type(&seed))
        .header("login-version", "v2")
        .header("appcode", APP_CODE)
        .header("accept", "application/json")
        .header("accept-encoding", "identity")
        .header("cosy-version", COSY_VERSION)
        .header("cosy-clienttype", "5")
        .header("date", &date)
        .header("signature", legacy_sign(&date))
        .header(CONTENT_TYPE, "application/json")
        .header("cosy-machineid", derive_machine_id(&seed))
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .body(encoded)
        .send()
        .await
        .map_err(|error| {
            AppError::Other(format!(
                "连不上 Qoder 的登录交换接口：{}",
                crate::error::error_chain(&error)
            ))
        })?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(login_error(status.as_u16(), &text));
    }
    let value = serde_json::from_str::<Value>(&text).map_err(|_| {
        AppError::Other(format!("Qoder 登录交换返回的不是 JSON：{}", snippet(&text)))
    })?;
    let node = value.get("data").unwrap_or(&value);
    if let Some(code) = node.get("code").filter(|code| !code.is_null()) {
        if str_value(code) != "0" {
            return Err(login_error(status.as_u16(), &text));
        }
    }
    let uid = str_value(node.get("id").unwrap_or(&Value::Null));
    let security = str_value(node.get("securityOauthToken").unwrap_or(&Value::Null));
    if uid.trim().is_empty() || security.trim().is_empty() {
        return Err(AppError::account(
            "Qoder 没有返回有效的账号身份，这个 PAT 可能没有对话权限：请到 Qoder 控制台重新创建一个 PAT"
                .into(),
        ));
    }
    Ok(Identity {
        name: str_value(node.get("name").unwrap_or(&Value::Null)),
        uid,
        user_type: {
            let value = str_value(node.get("userType").unwrap_or(&Value::Null));
            if value.is_empty() {
                "personal_standard".into()
            } else {
                value
            }
        },
        security_oauth_token: security,
        refresh_token: str_value(node.get("refreshToken").unwrap_or(&Value::Null)),
    })
}

async fn userinfo(token: &str, region: Region) -> AppResult<Identity> {
    let response = client(REQUEST_TIMEOUT)?
        .get(region.endpoints().userinfo)
        .bearer_auth(token)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .send()
        .await
        .map_err(|error| {
            AppError::Other(format!(
                "连不上 Qoder 的用户信息接口：{}",
                crate::error::error_chain(&error)
            ))
        })?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(login_error(status.as_u16(), &text));
    }
    let value = serde_json::from_str::<Value>(&text).map_err(|_| {
        AppError::Other(format!("Qoder 用户信息返回的不是 JSON：{}", snippet(&text)))
    })?;
    let node = value.get("data").unwrap_or(&value);
    let uid = ["id", "userId", "uid"]
        .into_iter()
        .map(|key| str_value(node.get(key).unwrap_or(&Value::Null)))
        .find(|value| !value.is_empty())
        .unwrap_or_default();
    if uid.is_empty() {
        return Err(AppError::account(
            "Qoder 没有返回账号 id，请确认这个设备令牌仍然有效".into(),
        ));
    }
    Ok(Identity {
        name: str_value(node.get("name").unwrap_or(&Value::Null)),
        uid,
        user_type: {
            let value = str_value(node.get("userType").unwrap_or(&Value::Null));
            if value.is_empty() {
                "personal_standard".into()
            } else {
                value
            }
        },
        security_oauth_token: token.to_string(),
        refresh_token: String::new(),
    })
}

fn login_error(status: u16, body: &str) -> AppError {
    let detail = format!("Qoder {status}: {}", snippet(body));
    match status {
        401 | 403 => AppError::account(format!(
            "Qoder 不认这个个人访问令牌：请到 Qoder 控制台重新创建 PAT，再回到「设置 → 大模型」填写。（{detail}）"
        )),
        429 => AppError::Other(format!("Qoder 登录接口被限流了，稍后再试。（{detail}）")),
        _ => AppError::Other(format!(
            "Qoder 登录失败：检查令牌、地区和网络后重试。（{detail}）"
        )),
    }
}

// ---------- COSY 签名 ----------

struct CosySession {
    info: String,
    cosy_key: String,
    uid: String,
    machine_id: String,
    machine_token: String,
    machine_type: String,
}

fn cosy_session(identity: &Identity, pat: &str) -> AppResult<CosySession> {
    let seed = if identity.uid.trim().is_empty() {
        format!("cred:{pat}")
    } else {
        identity.uid.clone()
    };
    let machine_id = derive_machine_id(&seed);
    let machine_token = derive_machine_token(&seed);
    let machine_type = derive_machine_type(&seed);

    let temp_key = uuid::Uuid::new_v4().simple().to_string()[..16].to_string();
    let mut rng = OsRng;
    let public = RsaPublicKey::from_public_key_pem(SERVER_PUB_KEY)
        .map_err(|error| AppError::Other(format!("Qoder 公钥解析失败：{error}")))?;
    let encrypted = public
        .encrypt(&mut rng, Pkcs1v15Encrypt, temp_key.as_bytes())
        .map_err(|error| AppError::Other(format!("Qoder 会话密钥加密失败：{error}")))?;
    let cosy_key = base64::engine::general_purpose::STANDARD.encode(encrypted);

    let payload = serde_json::to_vec(&json!({
        "name": identity.name,
        "aid": identity.uid,
        "uid": identity.uid,
        "yx_uid": "",
        "organization_id": "",
        "organization_name": "",
        "user_type": identity.user_type,
        "security_oauth_token": identity.security_oauth_token,
        "refresh_token": identity.refresh_token,
    }))?;
    let info = base64::engine::general_purpose::STANDARD
        .encode(aes_encrypt(&payload, temp_key.as_bytes())?);
    Ok(CosySession {
        info,
        cosy_key,
        uid: identity.uid.clone(),
        machine_id,
        machine_token,
        machine_type,
    })
}

fn aes_encrypt(plain: &[u8], key: &[u8]) -> AppResult<Vec<u8>> {
    use aes::cipher::generic_array::GenericArray;
    use aes::cipher::{BlockEncryptMut, KeyIvInit};
    let mut buf = plain.to_vec();
    let pad = 16 - buf.len() % 16;
    buf.extend(std::iter::repeat(pad as u8).take(pad));
    let mut encryptor = cbc::Encryptor::<aes::Aes128>::new_from_slices(key, &key[..16])
        .map_err(|error| AppError::Other(format!("Qoder 会话加密初始化失败：{error}")))?;
    for chunk in buf.chunks_mut(16) {
        encryptor.encrypt_block_mut(GenericArray::from_mut_slice(chunk));
    }
    Ok(buf)
}

fn build_payload(info: &str) -> AppResult<String> {
    let value = json!({
        "cosyVersion": COSY_VERSION,
        "ideVersion": "",
        "info": info,
        "requestId": uuid::Uuid::new_v4().to_string(),
        "version": "v1",
    });
    Ok(base64::engine::general_purpose::STANDARD.encode(serde_json::to_vec(&value)?))
}

fn cosy_headers(
    session: &CosySession,
    path_sig: &str,
    body: &str,
    accept: &str,
    extra: &[(&str, String)],
) -> AppResult<Vec<(String, String)>> {
    let payload = build_payload(&session.info)?;
    let date = Utc::now().timestamp().to_string();
    let signature = sign_request(&payload, &session.cosy_key, &date, body, path_sig);
    let mut headers = vec![
        ("cosy-data-policy".into(), "agree".into()),
        (CONTENT_TYPE.as_str().into(), "application/json".into()),
        ("cosy-machinetype".into(), session.machine_type.clone()),
        ("cosy-clienttype".into(), "5".into()),
        ("cosy-date".into(), date),
        ("cosy-user".into(), session.uid.clone()),
        ("cosy-key".into(), session.cosy_key.clone()),
        ("cache-control".into(), "no-cache".into()),
        (reqwest::header::ACCEPT.as_str().into(), accept.into()),
        (
            reqwest::header::AUTHORIZATION.as_str().into(),
            compose_bearer(&payload, &signature),
        ),
        ("cosy-version".into(), COSY_VERSION.into()),
        ("cosy-machineid".into(), session.machine_id.clone()),
        ("cosy-machinetoken".into(), session.machine_token.clone()),
        ("login-version".into(), "v2".into()),
        (
            reqwest::header::USER_AGENT.as_str().into(),
            USER_AGENT.into(),
        ),
        ("cosy-scene".into(), "assistant".into()),
        ("cosy-business-product".into(), "ide".into()),
        ("cosy-business-type".into(), "agent".into()),
    ];
    for (key, value) in extra {
        headers.push(((*key).into(), value.clone()));
    }
    Ok(headers)
}

fn sign_request(payload: &str, cosy_key: &str, date: &str, body: &str, path: &str) -> String {
    md5_hex(&format!("{payload}\n{cosy_key}\n{date}\n{body}\n{path}"))
}

fn compose_bearer(payload: &str, signature: &str) -> String {
    format!("Bearer COSY.{payload}.{signature}")
}

fn legacy_sign(date: &str) -> String {
    md5_hex(&format!("{APP_CODE}&{LEGACY_SECRET}&{date}"))
}

fn http_date() -> String {
    Utc::now().format("%a, %d %b %Y %H:%M:%S GMT").to_string()
}

fn path_sig(url: &str) -> AppResult<String> {
    let parsed = reqwest::Url::parse(url)
        .map_err(|error| AppError::Other(format!("Qoder 接口地址不合法：{error}")))?;
    let path = parsed.path();
    Ok(path.strip_prefix("/algo").unwrap_or(path).to_string())
}

fn md5_hex(text: &str) -> String {
    use md5::Digest as _;
    let mut hasher = Md5::new();
    hasher.update(text.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn sha512_b64url(text: &str) -> String {
    use sha2::Digest as _;
    let mut hasher = Sha512::new();
    hasher.update(text.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(hasher.finalize())
}

// ---------- 稳定的设备指纹 ----------
//
// work2api 用「账号 uid + 业务盐」单向哈希派生固定的伪物理设备特征：同一账号长期稳定，
// 不同账号互相关联不上。这里只做同一件事，不加随机数，也不改机器码绕风控。

fn derive_id(seed: &str, salt: &str) -> String {
    md5_hex(&format!("{salt}:{seed}"))
}

fn derive_machine_id(seed: &str) -> String {
    derive_id(seed, "machine")
}

fn derive_machine_type(seed: &str) -> String {
    derive_id(seed, "machinetype").chars().take(18).collect()
}

fn derive_machine_token(seed: &str) -> String {
    sha512_b64url(&format!("machinetoken:{seed}"))
        .chars()
        .take(43)
        .collect()
}

// ---------- 自定义字母表 base64 ----------

const COSY_ALPHABET: &[u8; 64] =
    b"_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!";

/// work2api `cosy.Encode`：自定义字母表（`$` 补齐）之后再按 1/3 长度首尾对调。
fn cosy_encode(bytes: &[u8]) -> String {
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        out.push(COSY_ALPHABET[(b0 >> 2) as usize] as char);
        out.push(COSY_ALPHABET[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(COSY_ALPHABET[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('$');
        }
        if chunk.len() > 2 {
            out.push(COSY_ALPHABET[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('$');
        }
    }
    let mut chars: Vec<char> = out.chars().collect();
    let n = chars.len();
    let a = n / 3;
    for i in 0..a {
        chars.swap(i, n - a + i);
    }
    chars.into_iter().collect()
}

// ---------- 模型列表 ----------

pub async fn list_models(
    db: &Db,
    profile: &crate::llm::profiles::LlmProfile,
) -> AppResult<Vec<ModelInfo>> {
    let session = load_session(db).await?.ok_or_else(not_logged_in)?;
    let region = Region::from_base_url(&profile.base_url);
    let identity = identity_for(&session.pat, region).await?;
    let cosy = cosy_session(&identity, &session.pat)?;
    let endpoints = region.endpoints();
    let client = client(REQUEST_TIMEOUT)?;

    let mut merged: Vec<Value> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut last_error = None;
    // 官方客户端会分别用 clienttype 0 和 5 各拉一次，合并后去重。
    for client_type in ["0", "5"] {
        let path = path_sig(endpoints.model_list)?;
        let mut headers = cosy_headers(&cosy, &path, "", "application/json", &[])?;
        for header in headers.iter_mut() {
            if header.0 == "cosy-clienttype" {
                header.1 = client_type.to_string();
            }
        }
        let mut request = client.get(endpoints.model_list);
        for (key, value) in headers {
            request = request.header(key, value);
        }
        match request.send().await {
            Ok(response) => {
                let status = response.status();
                let text = response.text().await.unwrap_or_default();
                if !status.is_success() {
                    last_error = Some(http_error(status.as_u16(), &text));
                    continue;
                }
                let Ok(value) = serde_json::from_str::<Value>(&text) else {
                    last_error = Some(AppError::Other(format!(
                        "Qoder 模型列表返回的不是 JSON：{}",
                        snippet(&text)
                    )));
                    continue;
                };
                for item in model_entries(&value) {
                    let Some(key) = model_key(&item) else {
                        continue;
                    };
                    if seen.insert(key.to_string()) {
                        merged.push(item);
                    }
                }
            }
            Err(error) => {
                last_error = Some(transport_error("Qoder 模型列表", &error));
            }
        }
    }
    if merged.is_empty() {
        return Err(last_error.unwrap_or_else(|| {
            AppError::Other(
                "Qoder 没有返回可用模型。国内和国际账号的地址不同，确认「地区」选对了再试".into(),
            )
        }));
    }
    Ok(merged.iter().filter_map(model_info).collect())
}

fn model_entries(value: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    for category in ["assistant", "developer", "chat"] {
        if let Some(list) = value.get(category).and_then(Value::as_array) {
            if !list.is_empty() {
                out.extend(list.iter().cloned());
                break;
            }
        }
    }
    if let Some(extra) = value.get("app").and_then(Value::as_array) {
        out.extend(extra.iter().cloned());
    }
    out
}

fn model_key(item: &Value) -> Option<&str> {
    let source = item.get("source").and_then(Value::as_str).unwrap_or("");
    if !source.is_empty() && source != "system" {
        return None;
    }
    let key = item.get("key").and_then(Value::as_str)?.trim();
    let enable = item.get("enable").and_then(Value::as_bool).unwrap_or(true);
    (enable && !key.is_empty()).then_some(key)
}

/// 目录不给输出上限：推理模型按 32K、其余按 16K 报。
const REASONING_MAX_TOKENS: u32 = 32768;
/// 对话时没配输出上限就按小的那档发：请求里不知道是不是推理模型，发大了非推理模型会被拒。
const DEFAULT_MAX_TOKENS: u32 = 16384;

fn model_info(item: &Value) -> Option<ModelInfo> {
    let key = model_key(item)?;
    let display = item
        .get("display_name")
        .and_then(Value::as_str)
        .filter(|name| !name.trim().is_empty())
        .unwrap_or(key);
    let context_window = item
        .pointer("/context_config")
        .and_then(Value::as_object)
        .and_then(|configs| {
            let mut windows: Vec<u32> = configs
                .values()
                .filter_map(|config| config.get("token_count").and_then(Value::as_u64))
                .filter_map(|tokens| u32::try_from(tokens).ok())
                .collect();
            windows.sort_unstable();
            let default = configs.values().find_map(|config| {
                (config.get("is_default").and_then(Value::as_bool) == Some(true))
                    .then(|| config.get("token_count").and_then(Value::as_u64))
                    .flatten()
                    .and_then(|tokens| u32::try_from(tokens).ok())
            });
            default.or_else(|| windows.last().copied())
        })
        .or_else(|| {
            item.get("max_input_tokens")
                .and_then(Value::as_u64)
                .and_then(|tokens| u32::try_from(tokens).ok())
        });
    let reasoning = item
        .get("is_reasoning")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Some(ModelInfo {
        id: key.to_string(),
        display_name: Some(display.to_string()),
        context_window,
        max_output_tokens: Some(if reasoning {
            REASONING_MAX_TOKENS
        } else {
            DEFAULT_MAX_TOKENS
        }),
        input_price: None,
        output_price: None,
        credit_multiplier: item.get("price_factor").and_then(Value::as_f64),
        capabilities: ModelCapabilities {
            vision: item.get("is_vl").and_then(Value::as_bool).unwrap_or(false),
            tools: true,
            json: true,
            reasoning,
        },
        source: "provider".into(),
    })
}

// ---------- 对话 ----------

#[allow(clippy::too_many_arguments)]
pub(crate) async fn complete_stream(
    pat: &str,
    region: Region,
    client: &reqwest::Client,
    req: &ChatRequest,
    cancel: &AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    max_tokens: Option<u32>,
) -> AppResult<StreamOutcome> {
    stream(pat, region, client, req, cancel, on_piece, max_tokens)
        .await
        .map(|(outcome, _)| outcome)
}

pub(crate) async fn complete(
    pat: &str,
    region: Region,
    client: &reqwest::Client,
    req: &ChatRequest,
    max_tokens: Option<u32>,
) -> AppResult<ChatResponse> {
    let never = AtomicBool::new(false);
    let (outcome, truncated) =
        stream(pat, region, client, req, &never, &mut |_| {}, max_tokens).await?;
    Ok(ChatResponse {
        content: outcome.content,
        tool_calls: outcome.tool_calls,
        usage: outcome.usage,
        truncated,
    })
}

#[allow(clippy::too_many_arguments)]
async fn stream(
    pat: &str,
    region: Region,
    client: &reqwest::Client,
    req: &ChatRequest,
    cancel: &AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    max_tokens: Option<u32>,
) -> AppResult<(StreamOutcome, bool)> {
    let identity = identity_for(pat, region).await?;
    let cosy = cosy_session(&identity, pat)?;
    let body_value = chat_body(req, &identity, max_tokens);
    let body_text = serde_json::to_string(&body_value)?;
    let encoded = cosy_encode(body_text.as_bytes());
    let url = region.endpoints().chat;
    let headers = cosy_headers(
        &cosy,
        &path_sig(url)?,
        &encoded,
        "text/event-stream",
        &[
            ("x-model-key", req.model.clone()),
            ("x-model-source", "system".into()),
        ],
    )?;
    let mut request = client.post(url);
    for (key, value) in headers {
        request = request.header(key, value);
    }
    let response = request.body(encoded).send().await.map_err(|error| {
        if cancel.load(Ordering::SeqCst) {
            AppError::Other("已取消".into())
        } else {
            transport_error("Qoder", &error)
        }
    })?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let text = response.text().await.unwrap_or_default();
        return Err(http_error(status, &text));
    }

    let mut state = StreamState::default();
    let mut bytes = response.bytes_stream();
    loop {
        match crate::llm::openai::next_stream_item_or_cancel(&mut bytes, cancel).await {
            crate::llm::openai::StreamWait::Item(chunk) => {
                let chunk = chunk.map_err(crate::llm::openai::request_error)?;
                if state.feed(&chunk, cancel, on_piece)? {
                    if cancel.load(Ordering::SeqCst) {
                        let truncated = state.truncated;
                        return Ok((state.finish(), truncated));
                    }
                    // 读到结束标记：照下面的检查走（空回复照样报出来）。
                    break;
                }
                tokio::task::yield_now().await;
            }
            crate::llm::openai::StreamWait::End => break,
            crate::llm::openai::StreamWait::Canceled => {
                let truncated = state.truncated;
                return Ok((state.finish(), truncated));
            }
        }
    }
    if !state.finished && state.content.trim().is_empty() && !state.tools_seen {
        return Err(AppError::Other(
            "Qoder 建流成功但没有返回内容：模型可能正在排队，稍后重试或换一个模型".into(),
        ));
    }
    if !state.finished {
        return Err(AppError::Other(
            "Qoder 流在结束标记之前就断了，这次回答不完整".into(),
        ));
    }
    let truncated = state.truncated;
    if !state.saw_piece {
        return Err(AppError::Other(
            "Qoder 返回了空回复：稍后重试或换一个模型".into(),
        ));
    }
    Ok((state.finish(), truncated))
}

#[derive(Default)]
struct StreamState {
    buf: Vec<u8>,
    content: String,
    tools: ToolCallAccumulator,
    tools_seen: bool,
    saw_piece: bool,
    usage: Option<Usage>,
    finished: bool,
    truncated: bool,
}

impl StreamState {
    fn feed(
        &mut self,
        bytes: &[u8],
        cancel: &AtomicBool,
        on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    ) -> AppResult<bool> {
        self.buf.extend_from_slice(bytes);
        while let Some(line) = crate::llm::take_sse_line(&mut self.buf) {
            if cancel.load(Ordering::SeqCst) {
                return Ok(true);
            }
            let line = line.trim();
            let Some(data) = line.strip_prefix("data:") else {
                continue;
            };
            let data = data.trim();
            if data.is_empty() {
                continue;
            }
            if data == "[DONE]" {
                // 结束标记之后网关可能还挂着连接（keep-alive、代理缓冲），不能等它关。
                self.finished = true;
                return Ok(true);
            }
            let Ok(wrapper) = serde_json::from_str::<Value>(data) else {
                continue;
            };
            if let Some(status) = wrapper.get("statusCodeValue") {
                let status = status
                    .as_u64()
                    .or_else(|| status.as_str().and_then(|value| value.parse().ok()))
                    .unwrap_or(502);
                if status != 200 {
                    let detail = wrapper
                        .get("body")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .unwrap_or_else(|| snippet(&wrapper.to_string()));
                    return Err(http_error(status as u16, &detail));
                }
            }
            let Some(inner) = wrapper.get("body").and_then(Value::as_str) else {
                continue;
            };
            let Ok(chunk) = serde_json::from_str::<Value>(inner) else {
                continue;
            };
            if let Some(code) = chunk.get("code") {
                let code = str_value(code);
                if !code.is_empty() && code != "0" {
                    return Err(stream_error(&code, &chunk));
                }
            }
            if let Some(usage) = crate::llm::openai::parse_usage(&chunk) {
                self.usage = Some(usage);
            }
            let Some(choices) = chunk.get("choices").and_then(Value::as_array) else {
                continue;
            };
            for choice in choices {
                let Some(delta) = choice.get("delta") else {
                    continue;
                };
                if let Some(reasoning) = delta.get("reasoning_content").and_then(Value::as_str) {
                    if !reasoning.is_empty() {
                        self.saw_piece = true;
                        on_piece(StreamPiece::Reasoning(reasoning));
                    }
                }
                if let Some(content) = delta.get("content").and_then(Value::as_str) {
                    if !content.is_empty() {
                        self.saw_piece = true;
                        on_piece(StreamPiece::Content(content));
                        self.content.push_str(content);
                    }
                }
                if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
                    self.tools_seen = self.tools_seen || !calls.is_empty();
                    self.saw_piece = self.saw_piece || !calls.is_empty();
                    push_tool_deltas(&mut self.tools, calls);
                }
                if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
                    if !reason.is_empty() {
                        self.truncated = reason == "length";
                        self.finished = true;
                    }
                }
            }
        }
        Ok(false)
    }

    fn finish(self) -> StreamOutcome {
        StreamOutcome {
            content: self.content,
            tool_calls: self.tools.finish(),
            usage: self.usage,
        }
    }
}

fn push_tool_deltas(acc: &mut ToolCallAccumulator, calls: &[Value]) {
    for (position, call) in calls.iter().enumerate() {
        let index = call
            .get("index")
            .and_then(Value::as_u64)
            .map(|value| value as usize)
            .unwrap_or(position);
        let function = call.get("function").cloned().unwrap_or(Value::Null);
        let id = call
            .get("id")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let name = function
            .get("name")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let arguments = match function.get("arguments") {
            Some(Value::String(value)) => value.clone(),
            Some(Value::Null) | None => String::new(),
            Some(value) => value.to_string(),
        };
        acc.push(ToolCallDelta {
            index,
            id,
            name,
            arguments,
        });
    }
}

fn chat_body(req: &ChatRequest, identity: &Identity, max_tokens: Option<u32>) -> Value {
    let prompt = req
        .messages
        .iter()
        .rev()
        .find(|message| message.role == "user")
        .map(|message| message.content.clone())
        .unwrap_or_default();
    let business_name: String = prompt.chars().take(30).collect();
    let max_tokens = max_tokens.unwrap_or(DEFAULT_MAX_TOKENS);
    // 带图的请求只会发给目录里标了能看图的模型（选模型时按能力挑）；告诉网关这是看图请求，
    // 不然图会被丢掉。
    let is_vl = req
        .messages
        .iter()
        .any(|message| !message.images.is_empty());
    let mut body = json!({
        "request_id": uuid::Uuid::new_v4().to_string(),
        "request_set_id": uuid::Uuid::new_v4().to_string(),
        "chat_record_id": uuid::Uuid::new_v4().to_string(),
        "stream": true,
        "chat_task": "FREE_INPUT",
        "chat_context": {
            "chatPrompt": "",
            "extra": {
                "context": [],
                "modelConfig": {"is_reasoning": false, "key": req.model},
                "originalContent": {"type": "text", "text": prompt},
            },
            "features": [],
            "imageUrls": null,
            "text": {"type": "text", "text": prompt},
        },
        "image_urls": null,
        "is_reply": true,
        "is_retry": false,
        "session_id": uuid::Uuid::new_v4().to_string(),
        "code_language": "",
        "source": 1,
        "version": "3",
        "chat_prompt": "",
        "parameters": {"max_tokens": max_tokens},
        "aliyun_user_type": identity.user_type,
        "session_type": "qoder",
        "agent_id": "agent_common",
        "task_id": "common",
        "model_config": {
            "key": req.model,
            "display_name": "Auto",
            "model": "",
            "format": "openai",
            "is_vl": is_vl,
            "is_reasoning": false,
            "api_key": "",
            "url": "",
            "source": "system",
            "max_input_tokens": 180000,
        },
        "messages": qoder_messages(req),
        "business": {
            "product": "ide",
            "version": "1.1.3",
            "type": "agent",
            "id": uuid::Uuid::new_v4().to_string(),
            "name": business_name,
            "begin_at": Utc::now().timestamp_millis(),
            "stage": "start",
        },
    });
    if !req.tools.is_empty() {
        body["tools"] = Value::Array(
            req.tools
                .iter()
                .map(|tool| {
                    json!({
                        "type": "function",
                        "function": {
                            "name": tool.name,
                            "description": tool.description,
                            // Qoder 对没写 type 的 oneOf 校验更严：所有分支都是对象时补上 type。
                            "parameters": object_unions(tool.parameters.clone()),
                        },
                    })
                })
                .collect(),
        );
    }
    body
}

/// Qoder 的工具 schema 兼容：没写 `type` 的 `oneOf`，只要每个分支都明确是对象，就补
/// `"type": "object"`。课程自己的工具定义里有几处这样的联合类型，原样发过去会被上游拒。
fn object_unions(schema: Value) -> Value {
    fn walk(value: Value, depth: usize) -> Value {
        if depth > 64 {
            return value;
        }
        match value {
            Value::Object(mut map) => {
                let keys = [
                    "items",
                    "additionalItems",
                    "unevaluatedItems",
                    "contains",
                    "not",
                    "if",
                    "then",
                    "else",
                    "propertyNames",
                    "additionalProperties",
                    "unevaluatedProperties",
                ];
                for key in keys {
                    if let Some(child) = map.remove(key) {
                        map.insert(key.to_string(), walk(child, depth + 1));
                    }
                }
                for key in ["anyOf", "oneOf", "allOf", "prefixItems"] {
                    if let Some(Value::Array(items)) = map.get(key).cloned() {
                        map.insert(
                            key.to_string(),
                            Value::Array(
                                items
                                    .into_iter()
                                    .map(|item| walk(item, depth + 1))
                                    .collect(),
                            ),
                        );
                    }
                }
                for key in [
                    "properties",
                    "patternProperties",
                    "$defs",
                    "definitions",
                    "dependentSchemas",
                ] {
                    if let Some(Value::Object(entries)) = map.get(key).cloned() {
                        map.insert(
                            key.to_string(),
                            Value::Object(
                                entries
                                    .into_iter()
                                    .map(|(name, item)| (name, walk(item, depth + 1)))
                                    .collect(),
                            ),
                        );
                    }
                }
                if map.get("type").is_none() {
                    let all_objects = matches!(
                        map.get("oneOf"),
                        Some(Value::Array(branches))
                            if !branches.is_empty()
                                && branches.iter().all(|branch| {
                                    branch.get("type").and_then(Value::as_str) == Some("object")
                                })
                    );
                    if all_objects {
                        map.insert("type".into(), json!("object"));
                    }
                }
                Value::Object(map)
            }
            Value::Array(items) => Value::Array(
                items
                    .into_iter()
                    .map(|item| walk(item, depth + 1))
                    .collect(),
            ),
            other => other,
        }
    }
    walk(schema, 0)
}

fn qoder_messages(req: &ChatRequest) -> Vec<Value> {
    let mut out = Vec::new();
    let system = match (
        req.cacheable_context.as_deref().map(str::trim),
        req.system.as_deref().map(str::trim),
    ) {
        (Some(context), Some(system)) if !context.is_empty() && !system.is_empty() => {
            Some(format!("{context}\n\n{system}"))
        }
        (Some(context), _) if !context.is_empty() => Some(context.to_string()),
        (_, Some(system)) if !system.is_empty() => Some(system.to_string()),
        _ => None,
    };
    if let Some(system) = system {
        out.push(structured_message("system", &system));
    }
    for message in &req.messages {
        match message.role.as_str() {
            "assistant" if !message.tool_calls.is_empty() => {
                let mut value = structured_message("assistant", &message.content);
                value["tool_calls"] = json!(message
                    .tool_calls
                    .iter()
                    .map(|call| json!({
                        "id": call.id,
                        "type": "function",
                        "function": {"name": call.name, "arguments": call.arguments},
                    }))
                    .collect::<Vec<_>>());
                out.push(value);
            }
            "tool" => {
                let mut value = structured_message("tool", &message.content);
                if let Some(id) = &message.tool_call_id {
                    value["tool_call_id"] = json!(id);
                }
                out.push(value);
            }
            "user" => {
                if message.images.is_empty() {
                    out.push(user_message(&message.content));
                } else {
                    let mut parts = Vec::new();
                    if !message.content.is_empty() {
                        parts.push(json!({"type": "text", "text": message.content}));
                    }
                    for image in &message.images {
                        parts.push(json!({"type": "image_url", "image_url": {"url": image}}));
                    }
                    out.push(json!({
                        "role": "user",
                        "content": parts,
                        "response_meta": response_meta(),
                        "reasoning_content_signature": "",
                    }));
                }
            }
            role => out.push(structured_message(role, &message.content)),
        }
    }
    out
}

fn structured_message(role: &str, text: &str) -> Value {
    json!({
        "role": role,
        "content": text,
        "response_meta": response_meta(),
        "reasoning_content_signature": "",
    })
}

fn user_message(text: &str) -> Value {
    json!({
        "role": "user",
        "content": "",
        "contents": [{"type": "text", "text": text}],
        "response_meta": response_meta(),
        "reasoning_content_signature": "",
    })
}

fn response_meta() -> Value {
    json!({
        "id": "",
        "usage": {
            "prompt_tokens": 0,
            "completion_tokens": 0,
            "total_tokens": 0,
            "completion_tokens_details": {"reasoning_tokens": 0},
            "prompt_tokens_details": {"cached_tokens": 0},
        },
    })
}

// ---------- 错误 ----------

fn http_error(status: u16, body: &str) -> AppError {
    let value = serde_json::from_str::<Value>(body).ok();
    let code = value
        .as_ref()
        .and_then(|value| value.get("code"))
        .map(str_value)
        .unwrap_or_default();
    let sub_code = value
        .as_ref()
        .and_then(|value| value.get("subCode"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let message = value
        .as_ref()
        .and_then(|value| {
            ["message", "msg"]
                .into_iter()
                .find_map(|key| value.get(key).and_then(Value::as_str))
                .or_else(|| value.pointer("/error/message").and_then(Value::as_str))
        })
        .unwrap_or(body);
    let detail = format!("Qoder {status}: {}", snippet(body));
    let lower = body.to_ascii_lowercase();
    if status == 401 || status == 403 {
        return AppError::account(format!(
            "Qoder 登录已失效：请到「设置 → 大模型」重新填写 PAT。（{detail}）"
        ));
    }
    if lower.contains("datainspectionfailed")
        || lower.contains("inappropriate content")
        || lower.contains("contentfilter")
    {
        return AppError::Permanent(format!(
            "Qoder 的内容安全审核没有通过：检查输入里有没有敏感内容后重试。（{detail}）"
        ));
    }
    if code == "112" {
        return AppError::account(format!("Qoder 这个账号的额度用完了：{message}（{detail}）"));
    }
    if sub_code.eq_ignore_ascii_case("RESOURCE_LIMIT")
        || sub_code.eq_ignore_ascii_case("CALL_COUNT_LIMIT")
    {
        return AppError::Permanent(format!(
            "Qoder 上这个模型正在排队或调用次数受限，稍后重试或换一个模型：{message}（{detail}）"
        ));
    }
    if status == 406 {
        return AppError::Permanent(format!(
            "Qoder 拒绝了这次会话（406）：换一个新会话或缩短输入后再试。（{detail}）"
        ));
    }
    if status == 429 {
        return AppError::Other(format!("Qoder 限流了，稍后重试：{message}（{detail}）"));
    }
    if (500..600).contains(&status) || status == 418 {
        return AppError::Other(format!(
            "Qoder 上游瞬时故障（HTTP {status}），稍后重试。（{detail}）"
        ));
    }
    AppError::Other(format!("Qoder 请求失败：{message}（{detail}）"))
}

fn stream_error(code: &str, chunk: &Value) -> AppError {
    let message = chunk
        .get("message")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            chunk.get("details").and_then(|details| {
                let parsed = details
                    .as_str()
                    .and_then(|text| serde_json::from_str::<Value>(text).ok())
                    .unwrap_or_else(|| details.clone());
                parsed
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
        })
        .unwrap_or_else(|| "上游返回未知错误".to_string());
    let detail = format!("Qoder code={code}: {}", snippet(&chunk.to_string()));
    let lower = message.to_ascii_lowercase();
    if lower.contains("datainspectionfailed")
        || lower.contains("inappropriate content")
        || lower.contains("contentfilter")
    {
        return AppError::Permanent(format!(
            "Qoder 的内容安全审核没有通过：检查输入里有没有敏感内容后重试。（{detail}）"
        ));
    }
    if code == "112" {
        return AppError::account(format!("Qoder 这个账号的额度用完了：{message}（{detail}）"));
    }
    if code == "406" {
        return AppError::Permanent(format!(
            "Qoder 拒绝了这次会话（406）：换一个新会话或缩短输入后再试。（{detail}）"
        ));
    }
    AppError::Other(format!("Qoder 返回错误：{message}（{detail}）"))
}

fn transport_error(what: &str, error: &reqwest::Error) -> AppError {
    AppError::Other(format!(
        "连不上 {what}：{}",
        crate::error::error_chain(error)
    ))
}

fn not_logged_in() -> AppError {
    AppError::account(
        "还没有登录 Qoder：请到「设置 → 大模型」填写 Qoder 的个人访问令牌（PAT）".into(),
    )
}

fn str_value(value: &Value) -> String {
    match value {
        Value::String(text) => text.trim().to_string(),
        Value::Number(number) => number.to_string(),
        Value::Bool(boolean) => boolean.to_string(),
        _ => String::new(),
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rotating_refresh_tokens_are_refused_before_any_request() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        // 不发请求就拒：交换一次它就轮换，存下的那个立刻作废。
        let error = login(&db, " drt-abc ", "cn").await.unwrap_err();
        assert!(error.to_string().contains("PAT"), "{error}");
        assert!(load_session(&db).await.unwrap().is_none());
        assert!(identity_for("drt-abc", Region::parse("cn")).await.is_err());
    }

    #[test]
    fn recognizes_both_qoder_regions() {
        assert!(is_qoder("https://qoder.com.cn"));
        assert!(is_qoder("https://www.qoder.com"));
        assert!(!is_qoder("https://example.com"));
    }

    #[test]
    fn region_follows_the_base_url() {
        assert_eq!(Region::from_base_url("https://qoder.com.cn"), Region::Cn);
        assert_eq!(Region::from_base_url("https://qoder.com"), Region::Global);
    }

    #[test]
    fn cosy_encode_matches_the_reference_vector() {
        // work2api `cosy_test.go` 的换算规则：标准 base64 → 自定义字母表 → 首尾 1/3 对调。
        assert_eq!(cosy_encode(b"hello world"), "YuHp$Hq&J(WPHFru");
        assert_eq!(cosy_encode(b"a"), "$p$#");
        assert_eq!(cosy_encode(b"abc"), "MSK#");
    }

    #[test]
    fn machine_fingerprint_matches_the_reference_vectors() {
        // work2api `cosy_test.go`（install salt 为空）的固定值。
        let seed = "test-uid-123";
        assert_eq!(derive_machine_id(seed), "005b8945c0659064f8d25299980a27b3");
        assert_eq!(derive_machine_type(seed), "66ea01f7983702b088");
        assert_eq!(
            derive_machine_token(seed),
            "zzpUYGGMSPEfJVrGQWHj7SBYaRUMwPMK0B4QN_aqKP0"
        );
    }

    #[test]
    fn parses_the_enveloped_sse_stream() {
        let inner = json!({
            "choices": [{"delta": {"content": "你好"}, "finish_reason": null}]
        });
        let done = json!({
            "choices": [{"delta": {}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 12, "completion_tokens": 3},
        });
        let frames = format!(
            "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            json!({"statusCodeValue": 200, "body": inner.to_string()}),
            json!({"statusCodeValue": 200, "body": done.to_string()}),
        );
        let mut state = StreamState::default();
        let cancel = AtomicBool::new(false);
        let mut content = String::new();
        let ended = state
            .feed(frames.as_bytes(), &cancel, &mut |piece| {
                if let StreamPiece::Content(text) = piece {
                    content.push_str(text);
                }
            })
            .unwrap();
        // 读到 [DONE] 就收：不等网关关连接。
        assert!(ended);
        assert!(state.finished);
        let outcome = state.finish();
        assert_eq!(content, "你好");
        assert_eq!(outcome.content, "你好");
        assert_eq!(outcome.usage.map(|usage| usage.prompt_tokens), Some(12));
    }

    #[test]
    fn chat_body_flags_image_requests_and_stays_under_the_output_limit() {
        let identity = Identity {
            name: String::new(),
            uid: "u1".into(),
            user_type: "personal_standard".into(),
            security_oauth_token: String::new(),
            refresh_token: String::new(),
        };
        let text = ChatRequest::text("m1", None, vec![crate::llm::ChatMessage::user("你好")]);
        let body = chat_body(&text, &identity, None);
        assert_eq!(body["model_config"]["is_vl"], json!(false));
        assert_eq!(body["parameters"]["max_tokens"], json!(DEFAULT_MAX_TOKENS));
        assert_eq!(
            chat_body(&text, &identity, Some(4096))["parameters"]["max_tokens"],
            json!(4096)
        );

        let photo = ChatRequest::text(
            "m1",
            None,
            vec![crate::llm::ChatMessage::user_with_images(
                "看图",
                vec!["data:image/png;base64,AAAA".into()],
            )],
        );
        assert_eq!(
            chat_body(&photo, &identity, None)["model_config"]["is_vl"],
            json!(true)
        );
    }

    #[test]
    fn adds_object_type_to_untyped_object_unions() {
        let schema = json!({
            "properties": {
                "target": {"oneOf": [{"type": "object", "properties": {}}, {"type": "object"}]}
            }
        });
        let fixed = object_unions(schema);
        assert_eq!(fixed["properties"]["target"]["type"], "object");
        // 混进非对象分支时不动。
        let mixed = json!({"oneOf": [{"type": "object"}, {"type": "string"}]});
        assert!(object_unions(mixed).get("type").is_none());
    }

    #[test]
    fn parses_model_catalog_entries() {
        let value = json!({
            "assistant": [
                {"key": "auto", "display_name": "Auto", "enable": true, "is_default": true},
                {"key": "disabled", "display_name": "Off", "enable": false},
            ],
            "app": [
                {"key": "app-model", "display_name": "App", "enable": true},
            ],
        });
        let entries: Vec<_> = model_entries(&value);
        let models: Vec<_> = entries.iter().filter_map(|item| model_info(item)).collect();
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "auto");
        assert_eq!(models[1].id, "app-model");
    }
}
