//! Trae 积分通道（非官方）。
//!
//! **非官方接口。** Trae 没有公开的对话 API：下面的地址、请求头与应答形状来自社区项目
//! work2api 对官方客户端的实测记录，随时可能变。请求按官方客户端的样子发，可能违反服务
//! 条款、账号可能被限制——设置页在登录之前把风险写在配置卡上，用不用由用户定。
//!
//! 接法：Base URL 主机是 `trae.cn` / `trae.com.cn` / `trae.ai` 的 OpenAI 兼容配置就是 Trae
//! （和 WorkBuddy 一样按主机认，不加新的协议种类）。它没有 API Key：设置页可以自动读取
//! 本机 Trae CN / Trae SOLO 的登录态，也可以粘一份凭据 JSON；令牌存钥匙串（`trae_session`），
//! 不同步。
//!
//! 两条主路（work2api 的 `internal/trae`）：
//! - 模型目录：`POST /api/ide/v1/batch_get_detail_param`，拿到的 `config_name` 就是模型 id；
//! - 对话：`POST /api/agent/v3/llm_utils_chat`，SSE 事件是命名的（`event: output`），
//!   正文在 `response`、思考在 `reasoning_content`、工具调用是 OpenAI 形状。
//!
//! 本机登录态来自桌面客户端 `storage.json` 里 `iCubeAuthInfo://icube.cloudide` 的值：
//! 自定义容器（6 字节版本 + 32 字节随机数 + AES-CBC 密文，前 64 字节是 SHA-512 校验）。
//! 这种方式拿到的是访问令牌、通常没有刷新令牌，过期后需要重新导入。

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::models::{ModelCapabilities, ModelInfo};
use crate::llm::{
    ChatRequest, ChatResponse, StreamOutcome, StreamPiece, ToolCallAccumulator, ToolCallDelta,
    Usage,
};
use base64::Engine as _;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Sha256, Sha512};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

/// 预设里填的地址。只用来认出这份配置，真正的请求地址写死在 [`AGENT_HOST`]。
pub const PRESET_BASE_URL: &str = "https://www.trae.cn";
const AGENT_HOST: &str = "https://trae-api-cn.mchost.guru";
const UG_HOST: &str = "https://api.trae.cn";
const OAUTH_HOST: &str = "https://api.trae.com.cn";
const CLIENT_ID_CN: &str = "ono9krqynydwx5";
const CLIENT_ID_SOLO: &str = "en1oxy7wnw8j9n";
const APP_ID: &str = "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8";
const IDE_VERSION: &str = "0.1.61";
const IDE_VERSION_CODE: &str = "20260820";
const DESKTOP_VERSION: &str = "3.4.30";
const DESKTOP_VERSION_CODE: &str = "20261201";
const DEVICE_BRAND: &str = "83DG";
const OS_VERSION: &str = "Windows 11 Pro";
const FUNCTION: &str = "solo_work_lite";
const SESSION_SECRET: &str = "trae_session";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// 离过期不到五分钟就续期。
const REFRESH_SKEW_SECS: i64 = 300;
/// 续期失败后这么久之内不再试（每个请求都去撞一次只会更快被限流）。
const REFRESH_COOLDOWN: Duration = Duration::from_secs(60);
const MODEL_FUNCTIONS: [&str; 7] = [
    "chat_v3",
    "solo_work_lite",
    "solo_agent",
    "solo_agent_lite",
    "solo_coder",
    "builder_v3",
    "builder",
];

/// 这份配置是不是 Trae：只认几个官方站点主机（大小写不计）。
pub fn is_trae(base_url: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(base_url.trim()) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    TRAE_DOMAINS
        .iter()
        .any(|domain| host == *domain || host == format!("www.{domain}"))
}

/// Trae 自己的几个域名：认预设、挑续期地址都按它。
const TRAE_DOMAINS: [&str; 3] = ["trae.cn", "trae.com.cn", "trae.ai"];

/// 续期发往哪里。凭据里的 `apiHost` 是用户粘进来的，刷新令牌又是长期有效的：
/// 只认 Trae 自己域名（含子域，如企业控制台）的 https 地址，只取到主机为止；
/// 别的一律换回 [`OAUTH_HOST`]，不把令牌发给不认识的主机，也不走明文。
fn oauth_base(session: &Session) -> String {
    reqwest::Url::parse(session.api_host.trim())
        .ok()
        .filter(is_trae_oauth_url)
        .map(|url| url.origin().ascii_serialization())
        .unwrap_or_else(|| OAUTH_HOST.to_string())
}

fn is_trae_oauth_url(url: &reqwest::Url) -> bool {
    let Some(host) = url.host_str().map(str::to_ascii_lowercase) else {
        return false;
    };
    // 单测里的假续期接口开在本机。
    #[cfg(test)]
    if url.scheme() == "http" && host == "127.0.0.1" {
        return true;
    }
    url.scheme() == "https"
        && TRAE_DOMAINS
            .iter()
            .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")))
}

pub fn is_trae_profile(profile: &crate::llm::profiles::LlmProfile) -> bool {
    profile.kind == crate::llm::profiles::ProviderKind::Openai && is_trae(&profile.base_url)
}

/// 存在钥匙串里的登录状态。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Session {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: String,
    /// 访问令牌到期（Unix 秒）；0 = 不知道。
    #[serde(default)]
    pub expires_at: i64,
    #[serde(default)]
    pub machine_id: String,
    #[serde(default)]
    pub device_id: String,
    #[serde(default)]
    pub uid: String,
    #[serde(default)]
    pub nickname: String,
    /// cn / solo / intl / solo-intl。
    #[serde(default)]
    pub variant: String,
    #[serde(default)]
    pub domain: String,
    #[serde(default)]
    pub api_host: String,
    /// 企业控制台账号（默认走个人网关）。
    #[serde(default)]
    pub enterprise_console: bool,
    #[serde(default)]
    pub console_chat: Option<bool>,
    /// 凭据来自本机桌面客户端：对话时带上桌面版的版本头。
    #[serde(default)]
    pub desktop: bool,
}

impl Session {
    fn view(&self) -> AccountView {
        AccountView {
            name: (!self.nickname.trim().is_empty()).then(|| self.nickname.clone()),
            uid_hint: self.uid.chars().take(8).collect(),
            variant: if self.variant.is_empty() {
                "cn".into()
            } else {
                self.variant.clone()
            },
            expires_at: self.expires_at,
            can_refresh: !self.refresh_token.trim().is_empty(),
            desktop: self.desktop,
        }
    }

    fn needs_refresh(&self, now: i64) -> bool {
        if self.refresh_token.trim().is_empty() {
            return false;
        }
        self.expires_at == 0 || self.expires_at - now <= REFRESH_SKEW_SECS
    }

    fn is_expired(&self, now: i64) -> bool {
        self.expires_at > 0 && self.expires_at <= now
    }

    /// 换上续期拿到的令牌。上游不轮换刷新令牌时会回一个空的：那就留着原来的。
    fn apply(&mut self, fresh: Refreshed) {
        self.access_token = fresh.access_token;
        if let Some(token) = fresh.refresh_token.filter(|token| !token.trim().is_empty()) {
            self.refresh_token = token;
        }
        self.expires_at = fresh.expires_at;
    }

    /// Trae CN 现在只认 15 位纯数字的 `X-Device-Id` 和 64 位 hex 的 `X-Machine-Id`。
    /// 旧插件/旧登录态里的 16 位或 32 位 hex 会被上游当成非法设备形态，对话直接回 4011
    /// （模型目录、签到却正常，很容易误判成限流）。这里按 uid 稳定派生一对当前形态，
    /// 不用随机值：同一账号每次启动都得到同一台「设备」。
    fn normalize_device_ids(&mut self) {
        let device_ok = self.device_id.len() == 15
            && self.device_id.chars().all(|ch| ch.is_ascii_digit())
            && !self.device_id.starts_with('0');
        let machine_ok =
            self.machine_id.len() == 64 && self.machine_id.chars().all(|ch| ch.is_ascii_hexdigit());
        if device_ok && machine_ok {
            return;
        }
        let seed = if self.uid.trim().is_empty() {
            format!("token:{}", self.access_token)
        } else {
            self.uid.trim().to_string()
        };
        self.device_id = derived_device_id(&seed);
        self.machine_id = derived_machine_id(&seed);
    }
}

fn derived_device_id(seed: &str) -> String {
    use sha2::Digest as _;
    let digest = Sha256::digest(format!("trae-device:{seed}").as_bytes());
    let mut bytes = [0u8; 8];
    bytes.copy_from_slice(&digest[..8]);
    // 15 位、不以 0 开头；同一 uid 永远得到同一个值。
    let value = 100_000_000_000_000u64 + u64::from_be_bytes(bytes) % 900_000_000_000_000u64;
    value.to_string()
}

fn derived_machine_id(seed: &str) -> String {
    use sha2::Digest as _;
    let digest = Sha256::digest(format!("trae-machine:{seed}").as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountView {
    pub name: Option<String>,
    pub uid_hint: String,
    pub variant: String,
    pub expires_at: i64,
    pub can_refresh: bool,
    pub desktop: bool,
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
    let Ok(mut session) = serde_json::from_str::<Session>(&raw) else {
        return Ok(None);
    };
    if session.access_token.trim().is_empty() {
        return Ok(None);
    }
    // 老版本存下来的 16 位 / 32 hex 设备形态在对话时会被上游回 4011，读出来就换成当前形态。
    session.normalize_device_ids();
    Ok(Some(session))
}

async fn save_session(db: &Db, session: &Session) -> AppResult<()> {
    crate::llm::keychain::set_secret(db, SESSION_SECRET, &serde_json::to_string(session)?).await
}

pub async fn logout(db: &Db) -> AppResult<()> {
    let mut last_failure = REFRESH_STATE.lock().await;
    *last_failure = None;
    forget_models();
    crate::llm::keychain::delete_named_secret(db, SESSION_SECRET).await
}

/// 换了账号：存新的登录态，清掉旧账号续期失败的记录、模型目录和对话入口的记忆。
/// 和续期抢同一把锁：续期拿着导入前读出的旧会话，晚一步存回去会把刚导入的覆盖掉。
async fn replace_session(db: &Db, session: &Session) -> AppResult<()> {
    let mut last_failure = REFRESH_STATE.lock().await;
    *last_failure = None;
    forget_models();
    crate::llm::trae_v5::forget_account(session);
    save_session(db, session).await
}

pub async fn overview(db: &Db) -> AppResult<Option<AccountView>> {
    Ok(load_session(db).await?.map(|session| session.view()))
}

/// 上次续期失败的时刻和原因；锁同时把续期串起来：续期会轮换刷新令牌，
/// 两个并发续期拿同一个刷新令牌去换，后到的那个会失败，或者把更旧的令牌存回去。
static REFRESH_STATE: LazyLock<tokio::sync::Mutex<Option<(Instant, String)>>> =
    LazyLock::new(|| tokio::sync::Mutex::new(None));

/// 给 `api_key_for` 用：返回发给对话接口的那份会话快照（JSON）；没登录是 None。
pub async fn access_token(db: &Db) -> AppResult<Option<String>> {
    match current_session(db).await? {
        Some(session) => Ok(Some(serde_json::to_string(&session)?)),
        None => Ok(None),
    }
}

/// 读出登录态，快过期时顺手续期（一次只续一个，失败后一分钟内不再试）。
/// 续不上而旧令牌还没过期就照用旧的；已经过期就报错让用户重新导入。
async fn current_session(db: &Db) -> AppResult<Option<Session>> {
    let mut last_failure = REFRESH_STATE.lock().await;
    let Some(mut session) = load_session(db).await? else {
        return Ok(None);
    };
    let now = Utc::now().timestamp();
    if !session.needs_refresh(now) {
        return Ok(Some(session));
    }
    let failure = match last_failure.as_ref() {
        Some((at, error)) if at.elapsed() < REFRESH_COOLDOWN => Some(error.clone()),
        _ => match refresh(&session).await {
            Ok(fresh) => {
                session.apply(fresh);
                save_session(db, &session).await?;
                *last_failure = None;
                None
            }
            Err(error) => {
                let error = error.to_string();
                tracing::warn!(%error, "Trae 令牌续期失败，先用旧的");
                *last_failure = Some((Instant::now(), error.clone()));
                Some(error)
            }
        },
    };
    if let Some(error) = failure {
        if session.is_expired(now) {
            return Err(AppError::account(format!(
                "Trae 登录已过期，续期也失败了：请到「设置 → 大模型」重新导入 Trae 登录态。（{error}）"
            )));
        }
    }
    Ok(Some(session))
}

/// 登录页展示用的账号（导入后调一次）。
pub async fn import_json(db: &Db, credential: &str) -> AppResult<AccountView> {
    let session = parse_credential(credential)?;
    replace_session(db, &session).await?;
    Ok(session.view())
}

/// 自动读取本机 Trae CN / Trae SOLO 的登录态；优先 CN。找不到时返回 `None`。
pub async fn import_local(db: &Db) -> AppResult<Option<AccountView>> {
    let Some(root) = local_root() else {
        return Ok(None);
    };
    let mut problems = Vec::new();
    for (dir, variant) in [("Trae CN", "cn"), ("Trae SOLO", "solo")] {
        let path = root.join(dir).join("User/globalStorage/storage.json");
        if !path.is_file() {
            continue;
        }
        match import_local_file(&path, variant) {
            Ok(session) => {
                replace_session(db, &session).await?;
                return Ok(Some(session.view()));
            }
            Err(error) => problems.push(error),
        }
    }
    if problems.is_empty() {
        Ok(None)
    } else {
        Err(AppError::Other(format!(
            "在本机找到了 Trae 的存储文件，但没能读出登录态：{}。可以在官方客户端里登录一次后重试，或直接粘贴凭据 JSON。",
            problems.join("；")
        )))
    }
}

fn local_root() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var_os("HOME")?;
        Some(PathBuf::from(home).join("Library/Application Support"))
    }
    #[cfg(target_os = "windows")]
    {
        Some(PathBuf::from(std::env::var_os("APPDATA").or_else(
            || {
                std::env::var_os("USERPROFILE").map(|home| {
                    PathBuf::from(home)
                        .join("AppData")
                        .join("Roaming")
                        .into_os_string()
                })
            },
        )?))
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let home = std::env::var_os("HOME")?;
        Some(PathBuf::from(home).join(".config"))
    }
}

fn import_local_file(path: &std::path::Path, variant: &str) -> Result<Session, String> {
    let raw =
        std::fs::read(path).map_err(|error| format!("读取 {} 失败：{error}", path.display()))?;
    if raw.len() > 8 * 1024 * 1024 {
        return Err("存储文件超过 8 MB".into());
    }
    let storage: Value =
        serde_json::from_slice(&raw).map_err(|error| format!("存储文件不是 JSON：{error}"))?;
    let value = storage
        .get("iCubeAuthInfo://icube.cloudide")
        .and_then(Value::as_str)
        .ok_or_else(|| "没有找到 iCubeAuthInfo://icube.cloudide".to_string())?;
    let data = decode_desktop(value)?;
    let mut session = session_from_value(&data).map_err(|error| error.to_string())?;
    // 桌面凭据里也有 refreshToken，但续期会轮换它：用了会让官方客户端那边的刷新令牌作废。
    // 和 work2api 的本机导入一样，只借用当前访问令牌，过期后让用户重新导入。
    session.refresh_token.clear();
    // 文件夹名决定产品线；桌面凭据里并不总带 variant。
    session.variant = variant.to_string();
    session.domain = "trae.cn".into();
    session.desktop = true;
    Ok(session)
}

/// 桌面客户端存储的自定义容器：6 字节版本 + 32 字节随机数 + 64 字节摘要 + AES-CBC 密文。
fn decode_desktop(value: &str) -> Result<Value, String> {
    let trimmed = value.trim();
    if trimmed.starts_with('{') {
        return serde_json::from_str(trimmed).map_err(|error| format!("凭据不是 JSON：{error}"));
    }
    let raw = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|_| "桌面凭据不是有效的 base64".to_string())?;
    if raw.len() < 38 + 64 || (raw.len() - 38) % 16 != 0 {
        return Err("不支持的桌面凭据格式".into());
    }
    let salt_hex = if raw[..6] == [0x74, 0x63, 5, 16, 0, 0] {
        "4DD4C2E6B83162090E52B3C7A6733BA41CB2462B829AB58A196B39DB57177524F49BAF7F08E8D68D26A72E37C1A95A2F1F05A51892AEF2949732B62A38AADD58"
    } else if raw[..6] == [0x12, 0x39, 0x20, 0x20, 2, 3] {
        "490CC21292B05D0CC06CCBE91FB92E21B5A7C538811DC85E27A96E28104E1CF69C7166EFAB232807390DA78A8B91E49C44B49A43FEB941A1E46F2656E613E47B"
    } else {
        return Err("不支持的桌面凭据版本".into());
    };
    let salt = hex_decode(salt_hex)?;
    use sha2::Digest as _;
    let random_hash = Sha512::digest(&raw[6..38]);
    let mut key_input = random_hash.to_vec();
    key_input.extend_from_slice(&salt);
    let key_hash = Sha512::digest(&key_input);

    use aes::cipher::generic_array::GenericArray;
    use aes::cipher::{BlockDecryptMut, KeyIvInit};
    let mut decryptor =
        cbc::Decryptor::<aes::Aes128>::new_from_slices(&key_hash[..16], &key_hash[16..32])
            .map_err(|error| format!("凭据解密初始化失败：{error}"))?;
    let mut decoded = raw[38..].to_vec();
    for chunk in decoded.chunks_mut(16) {
        decryptor.decrypt_block_mut(GenericArray::from_mut_slice(chunk));
    }
    // 密文是 PKCS#7 补齐的：摘要只算补位之前的内容。实测本机 Trae CN 的凭据
    // 末尾带 4 个 0x04；不先去掉会把完整性校验判成失败。
    let pad = decoded.last().copied().unwrap_or(0) as usize;
    if pad == 0
        || pad > 16
        || pad > decoded.len()
        || !decoded[decoded.len() - pad..]
            .iter()
            .all(|byte| *byte as usize == pad)
    {
        return Err("桌面凭据补位不合法".into());
    }
    decoded.truncate(decoded.len() - pad);
    if decoded.len() < 64 {
        return Err("桌面凭据内容过短".into());
    }
    let digest = Sha512::digest(&decoded[64..]);
    if !constant_time_eq(&decoded[..64], &digest) {
        return Err("桌面凭据完整性验证失败".into());
    }
    serde_json::from_slice(&decoded[64..]).map_err(|error| format!("凭据内容不是 JSON：{error}"))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (left, right) in a.iter().zip(b) {
        diff |= left ^ right;
    }
    diff == 0
}

fn hex_decode(text: &str) -> Result<Vec<u8>, String> {
    if text.len() % 2 != 0 {
        return Err("盐值长度不对".into());
    }
    (0..text.len())
        .step_by(2)
        .map(|index| {
            u8::from_str_radix(&text[index..index + 2], 16)
                .map_err(|_| "盐值不是十六进制".to_string())
        })
        .collect()
}

fn parse_credential(text: &str) -> AppResult<Session> {
    let text = text.trim();
    if text.is_empty() {
        return Err(AppError::Config("把 Trae 的凭据 JSON 粘进来".into()));
    }
    if !text.starts_with('{') {
        // 允许只粘一个令牌：路径最短，虽然拿不到刷新令牌和机器信息。
        let mut session = Session {
            access_token: text.to_string(),
            expires_at: jwt_exp(text).unwrap_or(0),
            variant: "cn".into(),
            domain: "trae.cn".into(),
            api_host: OAUTH_HOST.into(),
            desktop: false,
            ..Session::default()
        };
        session.normalize_device_ids();
        return Ok(session);
    }
    let value: Value = serde_json::from_str(text)
        .map_err(|error| AppError::Config(format!("凭据不是有效的 JSON：{error}")))?;
    session_from_value(&value)
}

/// 把一份凭据 JSON（扁平、`{auth,account}` 嵌套、或桌面客户端导出的那一种）转成会话。
fn session_from_value(value: &Value) -> AppResult<Session> {
    let node = value.get("auth").unwrap_or(value);
    let account = value.get("account");
    let access_token = text_at(node, &["accessToken", "access_token", "token", "Token"])
        .or_else(|| text_at(value, &["accessToken", "access_token", "token", "Token"]))
        .ok_or_else(|| AppError::Config("凭据里没有 accessToken".into()))?
        .to_string();
    let host = text_at(node, &["apiHost", "host"])
        .or_else(|| text_at(value, &["apiHost", "host"]))
        .unwrap_or(OAUTH_HOST);
    let api_host = if host.starts_with("http") {
        host.to_string()
    } else {
        OAUTH_HOST.to_string()
    };
    let enterprise_console = node
        .get("enterpriseConsole")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || host.contains("console.enterprise.trae.cn");
    let expires_at = timestamp_at(node, &["expiresAt", "expiredAt", "tokenExpireAt"])
        .or_else(|| jwt_exp(&access_token))
        .unwrap_or(0);
    let uid = account
        .and_then(|account| text_at(account, &["uid", "userId", "id"]))
        .or_else(|| text_at(node, &["uid", "userId"]))
        .unwrap_or_default()
        .to_string();
    let nickname = account
        .and_then(|account| text_at(account, &["username", "nickname", "name", "email"]))
        .or_else(|| text_at(node, &["nickname", "username"]))
        .unwrap_or_default()
        .to_string();
    let mut session = Session {
        access_token,
        refresh_token: text_at(node, &["refreshToken", "refresh_token"])
            .unwrap_or_default()
            .to_string(),
        expires_at,
        machine_id: text_at(node, &["machineId", "machine_id"])
            .unwrap_or_default()
            .to_string(),
        device_id: text_at(node, &["deviceId", "device_id"])
            .unwrap_or_default()
            .to_string(),
        uid,
        nickname,
        variant: text_at(node, &["variant"]).unwrap_or("cn").to_string(),
        domain: text_at(node, &["domain"]).unwrap_or("trae.cn").to_string(),
        api_host,
        enterprise_console,
        console_chat: node.get("consoleChat").and_then(Value::as_bool),
        desktop: false,
    };
    session.normalize_device_ids();
    Ok(session)
}

fn text_at<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn timestamp_at(value: &Value, keys: &[&str]) -> Option<i64> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(parse_timestamp))
}

fn parse_timestamp(value: &Value) -> Option<i64> {
    let seconds = match value {
        Value::Number(number) => number.as_i64().map(normalize_timestamp),
        Value::String(text) => text
            .trim()
            .parse::<i64>()
            .ok()
            .map(normalize_timestamp)
            .or_else(|| {
                chrono::DateTime::parse_from_rfc3339(text.trim())
                    .ok()
                    .map(|time| time.timestamp())
            }),
        _ => None,
    }?;
    (seconds > 0).then_some(seconds)
}

fn normalize_timestamp(value: i64) -> i64 {
    if value > 1_000_000_000_000 {
        value / 1000
    } else {
        value
    }
}

fn jwt_exp(token: &str) -> Option<i64> {
    let mut parts = token.split('.');
    let _header = parts.next()?;
    let payload = parts.next()?;
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .or_else(|_| base64::engine::general_purpose::STANDARD.decode(payload))
        .ok()?;
    let claims: Value = serde_json::from_slice(&raw).ok()?;
    claims
        .get("exp")
        .and_then(Value::as_i64)
        .map(normalize_timestamp)
}

// ---------- 令牌续期 ----------

struct Refreshed {
    access_token: String,
    refresh_token: Option<String>,
    expires_at: i64,
}

async fn refresh(session: &Session) -> AppResult<Refreshed> {
    if session.refresh_token.trim().is_empty() {
        return Err(AppError::Other("没有 refreshToken".into()));
    }
    let base = oauth_base(session);
    let client_id = if session.variant.to_ascii_lowercase().starts_with("solo") {
        CLIENT_ID_SOLO
    } else {
        CLIENT_ID_CN
    };
    let body = json!({
        "ClientID": client_id,
        "RefreshToken": session.refresh_token,
        "ClientSecret": "-",
        "UserID": "",
    });
    let response = client(REQUEST_TIMEOUT)?
        .post(format!("{base}/cloudide/api/v3/trae/oauth/ExchangeToken"))
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(reqwest::header::ACCEPT, "application/json")
        .header(reqwest::header::USER_AGENT, format!("Trae/{IDE_VERSION}"))
        .json(&body)
        .send()
        .await
        .map_err(|error| {
            AppError::Other(format!(
                "Trae 续期请求失败：{}",
                crate::error::error_chain(&error)
            ))
        })?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(http_error(status.as_u16(), &text));
    }
    let value: Value = serde_json::from_str(&text)
        .map_err(|_| AppError::Other(format!("Trae 续期返回的不是 JSON：{}", snippet(&text))))?;
    let result = value.get("Result").unwrap_or(&value);
    let access_token = result
        .get("Token")
        .and_then(Value::as_str)
        .filter(|token| !token.trim().is_empty())
        .ok_or_else(|| AppError::Other("Trae 续期没有返回新令牌".into()))?
        .to_string();
    let expires_at = result
        .get("TokenExpireAt")
        .and_then(Value::as_i64)
        .map(normalize_timestamp)
        .filter(|value| *value > 0)
        .or_else(|| {
            result
                .get("TokenExpireDuration")
                .and_then(Value::as_i64)
                .filter(|seconds| *seconds > 0)
                .map(|seconds| Utc::now().timestamp() + seconds)
        })
        // 上游没给有效期时按半小时算：不设置会让每个请求都去续期一次。
        .unwrap_or_else(|| Utc::now().timestamp() + 1800);
    Ok(Refreshed {
        access_token,
        refresh_token: result
            .get("RefreshToken")
            .and_then(Value::as_str)
            .map(str::to_string),
        expires_at,
    })
}

// ---------- 模型目录 ----------

/// 对话要用、模型列表里又没有的几项：原生模型名和输出上限。
#[derive(Debug, Clone, Default)]
struct ModelMeta {
    native_model: String,
    max_tokens: u64,
}

/// 目录里每个模型的 [`ModelMeta`]，按「模型 + 桌面版 / 普通版」分开记：两种登录态各用各的。
///
/// 只在内存里。模型列表在磁盘上有缓存，重启后不一定会再拉目录，所以对话时缺了就补拉一次
/// （[`meta_for`]）。
#[derive(Default)]
struct MetaCache {
    models: HashMap<(String, bool), ModelMeta>,
    /// 每个模型出现在哪些入口（`function`）的分组里；v5 对话按它挑入口。
    functions: HashMap<String, Vec<String>>,
    /// 上次拉目录（成功或失败）的时刻：目录里本来就没有这个模型时，一阵子之内不再为它重拉。
    fetched_at: Option<Instant>,
}

static MODEL_META: LazyLock<Mutex<MetaCache>> = LazyLock::new(Default::default);
/// 对话时补拉目录一次只拉一份：同时开始的几个请求等着用同一份结果。
static CATALOG_FETCH: LazyLock<tokio::sync::Mutex<()>> =
    LazyLock::new(|| tokio::sync::Mutex::new(()));
const CATALOG_RETRY: Duration = Duration::from_secs(600);

/// 先找和登录态同一种（桌面版 / 普通版）的配置，没有再用另一种的。
fn model_meta(model: &str, desktop: bool) -> Option<ModelMeta> {
    let cache = MODEL_META.lock().ok()?;
    cache
        .models
        .get(&(model.to_string(), desktop))
        .or_else(|| cache.models.get(&(model.to_string(), !desktop)))
        .cloned()
}

fn remember_catalog(
    models: HashMap<(String, bool), ModelMeta>,
    functions: HashMap<String, Vec<String>>,
) {
    if let Ok(mut cache) = MODEL_META.lock() {
        cache.models.extend(models);
        for (model, names) in functions {
            let entry = cache.functions.entry(model).or_default();
            for name in names {
                if !entry.contains(&name) {
                    entry.push(name);
                }
            }
        }
        cache.fetched_at = Some(Instant::now());
    }
}

/// 模型出现在哪些入口分组里（按目录顺序）。
fn catalog_functions(groups: &[Value]) -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    for group in groups {
        let Some(function) = group.get("function").and_then(Value::as_str) else {
            continue;
        };
        let Some(configs) = group.get("config_info_list").and_then(Value::as_array) else {
            continue;
        };
        for config in configs {
            let Some((model, _)) = parse_config(config) else {
                continue;
            };
            let entry = out.entry(model.id).or_default();
            if !entry.iter().any(|name| name == function) {
                entry.push(function.to_string());
            }
        }
    }
    out
}

/// 目录里哪些入口列着这个模型（没拉到目录就是空的）。先试哪个由 v5 通道排。
fn listed_functions(model: &str) -> Vec<String> {
    MODEL_META
        .lock()
        .ok()
        .and_then(|cache| cache.functions.get(model).cloned())
        .unwrap_or_default()
}

/// 换了账号或退出：目录按账号的套餐来，旧的不能再用。
fn forget_models() {
    if let Ok(mut cache) = MODEL_META.lock() {
        *cache = MetaCache::default();
    }
}

/// 对话要用的模型信息。内存里没有（刚启动、模型列表走的磁盘缓存）就补拉一次目录；
/// 拉不到也不挡对话：缺的几项不带，照样发。
async fn meta_for(session: &Session, model: &str) -> ModelMeta {
    let fallback = ModelMeta::default;
    if let Some(meta) = model_meta(model, session.desktop) {
        return meta;
    }
    let _fetching = CATALOG_FETCH.lock().await;
    // 等锁的时候，别的请求可能已经拉好了。
    if let Some(meta) = model_meta(model, session.desktop) {
        return meta;
    }
    let recently = MODEL_META
        .lock()
        .ok()
        .and_then(|cache| cache.fetched_at)
        .is_some_and(|at| at.elapsed() < CATALOG_RETRY);
    if recently {
        return fallback();
    }
    match fetch_model_groups(session).await {
        Ok(groups) => remember_catalog(catalog_meta(&groups), catalog_functions(&groups)),
        Err(error) => {
            tracing::warn!(%error, "补拉 Trae 模型目录失败，这次不带原生模型名");
            remember_catalog(HashMap::new(), HashMap::new());
        }
    }
    model_meta(model, session.desktop).unwrap_or_else(fallback)
}

/// 目录里所有模型的 [`ModelMeta`]（不按套餐过滤：用户手填的模型名也要能查到）。
/// 同一模型在几个分组里都有时，优先对话实际走的 [`FUNCTION`] 那组。
fn catalog_meta(groups: &[Value]) -> HashMap<(String, bool), ModelMeta> {
    let mut out: HashMap<(String, bool), ModelMeta> = HashMap::new();
    for group in groups {
        let desktop = group
            .get("desktop")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let preferred = group.get("function").and_then(Value::as_str) == Some(FUNCTION);
        let Some(configs) = group.get("config_info_list").and_then(Value::as_array) else {
            continue;
        };
        for config in configs {
            let Some((model, meta)) = parse_config(config) else {
                continue;
            };
            let key = (model.id, desktop);
            if preferred {
                out.insert(key, meta);
            } else {
                out.entry(key).or_insert(meta);
            }
        }
    }
    out
}

pub async fn list_models(
    db: &Db,
    _profile: &crate::llm::profiles::LlmProfile,
) -> AppResult<Vec<ModelInfo>> {
    let session = current_session(db).await?.ok_or_else(not_logged_in)?;
    let groups = fetch_model_groups(&session).await?;
    remember_catalog(catalog_meta(&groups), catalog_functions(&groups));
    // 国内账号的目录里会混着套餐不含的模型；先查一次当前套餐，把明确不适用的过滤掉。
    // 查不到（网络/接口变动）就不过滤，让用户自己选。
    let plan = if session.variant.to_ascii_lowercase().contains("intl") {
        None
    } else {
        fetch_plan(&session).await
    };
    let models = parse_groups(&groups, plan);
    if models.is_empty() {
        return Err(AppError::Other(
            "Trae 没有返回可用模型：确认账号已登录、套餐包含对话模型".into(),
        ));
    }
    Ok(models)
}

async fn fetch_model_groups(session: &Session) -> AppResult<Vec<Value>> {
    let body = json!({
        "functions": MODEL_FUNCTIONS,
        "agent_type": "",
        "current_config_info": {"config_name": "", "is_custom_model": false},
        "mode_type": 0,
        "access_type": 0,
        "ab_force_vids": "",
        "ab_autotest_advanced_mode": 0,
        "show_custom_model": true,
    });
    // 官方客户端会分别按桌面版和普通版拉一次目录，两份合并后去重；请求头也跟着版本走。
    let mut groups = Vec::new();
    for desktop in [false, true] {
        let Ok(raw) = model_request(
            session,
            "/api/ide/v1/batch_get_detail_param",
            &body,
            desktop,
        )
        .await
        else {
            continue;
        };
        let list = raw
            .get("function_configs")
            .and_then(Value::as_array)
            .or_else(|| {
                raw.get("data")
                    .and_then(|data| data.get("function_configs"))
                    .and_then(Value::as_array)
            });
        if let Some(list) = list {
            groups.extend(list.iter().cloned().map(|mut group| {
                group["desktop"] = json!(desktop);
                group
            }));
        }
    }
    if !groups.is_empty() {
        return Ok(groups);
    }
    let body = json!({
        "function": FUNCTION,
        "config_names": null,
        "need_prompt": false,
        "current_config_info": null,
        "poly_prompt": true,
        "mode_type": null,
        "agent_type": null,
    });
    let raw = model_request(session, "/api/ide/v1/get_detail_param", &body, false).await?;
    let list = raw
        .get("config_info_list")
        .cloned()
        .or_else(|| {
            raw.get("data")
                .and_then(|data| data.get("config_info_list"))
                .cloned()
        })
        .unwrap_or(Value::Null);
    if !list.is_array() {
        return Err(AppError::Other(
            "Trae 模型目录没有返回配置列表：账号可能没有可用的对话模型".into(),
        ));
    }
    Ok(vec![json!({
        "function": FUNCTION,
        "config_info_list": list,
        "desktop": false,
    })])
}

async fn model_request(
    session: &Session,
    path: &str,
    body: &Value,
    desktop: bool,
) -> AppResult<Value> {
    let mut request = client(REQUEST_TIMEOUT)?
        .post(format!("{AGENT_HOST}{path}"))
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(reqwest::header::ACCEPT, "application/json")
        .json(body);
    for (key, value) in solo_headers(&session.access_token, session, desktop, false) {
        request = request.header(key, value);
    }
    let response = request
        .send()
        .await
        .map_err(|error| transport_error("Trae 模型目录", &error))?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(http_error(status.as_u16(), &text));
    }
    serde_json::from_str(&text)
        .map_err(|_| AppError::Other(format!("Trae 模型目录返回的不是 JSON：{}", snippet(&text))))
}

/// 当前账号的套餐编号（国内站）。查不到返回 None：调用方不按套餐过滤模型。
async fn fetch_plan(session: &Session) -> Option<i64> {
    let mut request = client(REQUEST_TIMEOUT)
        .ok()?
        .post(format!("{UG_HOST}/trae/api/v2/pay/ide_user_ent_usage"));
    for (key, value) in ug_headers(&session.access_token, session) {
        request = request.header(key, value);
    }
    let response = request.body("{}").send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let value: Value = response.json().await.ok()?;
    if business_code(&value) != 0 {
        return None;
    }
    let packs = value
        .get("user_entitlement_pack_list")
        .or_else(|| value.pointer("/data/user_entitlement_pack_list"))
        .and_then(Value::as_array)?;
    // product_type → 目录里的 plan 编号；顺序照 work2api，先命中先算。
    for (product, plan) in [(100, 100), (6, 3), (4, 2), (1, 1), (8, 5)] {
        let matched = packs.iter().any(|pack| {
            pack.pointer("/entitlement_base_info/product_type")
                .and_then(Value::as_i64)
                == Some(product)
                && !pack_excluded(pack)
        });
        if matched {
            return Some(plan);
        }
    }
    Some(0)
}

fn pack_excluded(pack: &Value) -> bool {
    let base = pack.get("entitlement_base_info");
    base.and_then(|base| base.get("product_type"))
        .and_then(Value::as_i64)
        == Some(3)
        || pack.get("is_hide").and_then(Value::as_bool) == Some(true)
        || base
            .and_then(|base| base.get("is_hide"))
            .and_then(Value::as_bool)
            == Some(true)
        || pack.get("status").and_then(Value::as_i64) == Some(3)
        || base
            .and_then(|base| base.get("status"))
            .and_then(Value::as_i64)
            == Some(3)
}

/// 模型条目里 `display_contact_config.access.data.identity_list` 说的适用套餐编号。
fn plan_ids(config: &Value) -> Vec<i64> {
    let Some(raw) = config.get("display_contact_config") else {
        return Vec::new();
    };
    let value = match raw {
        Value::String(text) => serde_json::from_str::<Value>(text).ok(),
        other => Some(other.clone()),
    };
    let Some(list) = value
        .as_ref()
        .and_then(|value| value.pointer("/access/data/identity_list"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    list.iter()
        .filter_map(|item| {
            item.as_i64()
                .or_else(|| {
                    item.as_f64()
                        .filter(|number| number.fract() == 0.0)
                        .map(|number| number as i64)
                })
                .or_else(|| {
                    item.as_str()
                        .and_then(|text| text.trim().parse::<f64>().ok())
                        .filter(|number| number.fract() == 0.0)
                        .map(|number| number as i64)
                })
        })
        .collect()
}

fn parse_groups(groups: &[Value], plan: Option<i64>) -> Vec<ModelInfo> {
    let mut out: Vec<ModelInfo> = Vec::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    for group in groups {
        let Some(configs) = group.get("config_info_list").and_then(Value::as_array) else {
            continue;
        };
        for config in configs {
            if let Some(plan) = plan {
                let ids = plan_ids(config);
                if !ids.is_empty() && !ids.contains(&plan) {
                    continue;
                }
            }
            let Some((model, _)) = parse_config(config) else {
                continue;
            };
            if let Some(index) = seen.get(&model.id).copied() {
                if out[index].display_name.is_none() && model.display_name.is_some() {
                    out[index] = model;
                }
                continue;
            }
            seen.insert(model.id.clone(), out.len());
            out.push(model);
        }
    }
    out
}

fn parse_config(config: &Value) -> Option<(ModelInfo, ModelMeta)> {
    let id = config
        .get("config_name")
        .and_then(Value::as_str)
        .filter(|name| !name.trim().is_empty())?;
    if config.get("config_switch").and_then(Value::as_bool) == Some(false) {
        return None;
    }
    if config.get("is_invisible_to_user").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let usage = config.get("usage").and_then(Value::as_str).unwrap_or("");
    if !usage.is_empty() && usage != "chat_completion" {
        return None;
    }
    let display = config.get("display_config").cloned().unwrap_or(Value::Null);
    if display.get("invisible").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let source = config
        .get("config_source")
        .map(|value| match value {
            Value::String(text) => text.trim().to_string(),
            other => other.to_string(),
        })
        .unwrap_or_default();
    if source == "2" || source == "3" {
        return None;
    }
    if config.get("is_custom_model").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let name = display
        .get("display_name")
        .and_then(Value::as_str)
        .filter(|name| !name.trim().is_empty())
        .or_else(|| config.get("display_name").and_then(Value::as_str))
        .filter(|name| !name.trim().is_empty())?;
    let context_window = config
        .pointer("/context_window_tokens/dev")
        .and_then(Value::as_u64)
        .filter(|tokens| *tokens > 0)
        .or_else(|| {
            config
                .pointer("/context_window_tokens/max")
                .and_then(Value::as_u64)
        })
        .and_then(|tokens| u32::try_from(tokens).ok());
    let mut max_tokens = 0u64;
    let mut native_model = String::new();
    if let Some(details) = config.get("model_detail_list").and_then(Value::as_array) {
        for detail in details {
            if let Some(tokens) = detail.get("max_tokens").and_then(Value::as_u64) {
                if tokens > 0 && (max_tokens == 0 || tokens < max_tokens) {
                    max_tokens = tokens;
                }
            }
            if let Some(model) = detail.get("model_name").and_then(Value::as_str) {
                if model.ends_with("__dev") {
                    native_model = model.to_string();
                }
            }
        }
    }
    let reasoning = config
        .pointer("/reasoning_effort_config/support_thinking")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || display
            .get("capability")
            .and_then(Value::as_str)
            .map(|capability| capability == "reasoning_model")
            .unwrap_or(false);
    let vision = config
        .get("multimodal")
        .and_then(Value::as_bool)
        .or_else(|| display.get("multimodal").and_then(Value::as_bool))
        .unwrap_or(false);
    Some((
        ModelInfo {
            id: id.to_string(),
            display_name: Some(name.to_string()),
            context_window,
            max_output_tokens: (max_tokens > 0)
                .then(|| u32::try_from(max_tokens).ok())
                .flatten(),
            input_price: None,
            output_price: None,
            credit_multiplier: None,
            capabilities: ModelCapabilities {
                vision,
                tools: true,
                json: true,
                reasoning,
            },
            source: "provider".into(),
        },
        ModelMeta {
            native_model,
            max_tokens,
        },
    ))
}

// ---------- 对话 ----------

#[allow(clippy::too_many_arguments)]
pub(crate) async fn complete_stream(
    session_json: &str,
    client: &reqwest::Client,
    req: &ChatRequest,
    cancel: &AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    max_tokens: Option<u32>,
) -> AppResult<StreamOutcome> {
    stream(session_json, client, req, cancel, on_piece, max_tokens)
        .await
        .map(|(outcome, _)| outcome)
}

pub(crate) async fn complete(
    session_json: &str,
    client: &reqwest::Client,
    req: &ChatRequest,
    max_tokens: Option<u32>,
) -> AppResult<ChatResponse> {
    let never = AtomicBool::new(false);
    let (outcome, truncated) =
        stream(session_json, client, req, &never, &mut |_| {}, max_tokens).await?;
    Ok(ChatResponse {
        content: outcome.content,
        tool_calls: outcome.tool_calls,
        usage: outcome.usage,
        truncated,
    })
}

async fn stream(
    session_json: &str,
    client: &reqwest::Client,
    req: &ChatRequest,
    cancel: &AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    max_tokens: Option<u32>,
) -> AppResult<(StreamOutcome, bool)> {
    let session: Session = serde_json::from_str(session_json)
        .map_err(|_| AppError::account("Trae 登录态损坏：请在设置里重新导入".into()))?;
    if session.enterprise_console && session.console_chat.unwrap_or(true) {
        return Err(AppError::account(
            "这个 Trae 凭据属于企业控制台账号：当前只支持个人账号（Trae CN / SOLO），请在企业控制台单独配置"
                .into(),
        ));
    }
    // 2026-12-26 起旧的 v3 对话接口会被上游按 4011 access_rejected 拒绝，先走官方客户端
    // 在用的 v5 通道；只有对端明确没有 v5 接口（404）才回退下面的 v3。
    // 走哪个入口要看目录，所以先把目录补齐（刚重启、模型列表走磁盘缓存时内存里是空的）。
    let Some(meta) =
        crate::llm::trae_v5::until_canceled(cancel, meta_for(&session, &req.model)).await
    else {
        return Ok((TraeStream::default().finish(), false));
    };
    let listed = listed_functions(&req.model);
    if let Some((outcome, truncated)) = crate::llm::trae_v5::stream(
        &session, client, req, cancel, on_piece, &listed, max_tokens,
    )
    .await?
    {
        return Ok((outcome, truncated));
    }
    // llm_utils_chat 只认 solo_work_lite：模型目录里的 chat_v3 / solo_agent 等是客户端
    // 其他入口的分组，照抄过去会被路由到不同的限流队列（实测直接回 4011）。
    let body = chat_body(req, &meta, max_tokens);
    let mut request = client.post(format!("{AGENT_HOST}/api/agent/v3/llm_utils_chat"));
    // 版本头跟着令牌的来历走：本机桌面客户端导入的才报桌面版，粘贴的凭据照普通版发。
    for (key, value) in solo_headers(&session.access_token, &session, session.desktop, true) {
        request = request.header(key, value);
    }
    let response = request.json(&body).send().await.map_err(|error| {
        if cancel.load(Ordering::SeqCst) {
            AppError::Other("已取消".into())
        } else {
            transport_error("Trae", &error)
        }
    })?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let text = response.text().await.unwrap_or_default();
        return Err(http_error(status, &text));
    }

    let mut state = TraeStream::default();
    let mut bytes = response.bytes_stream();
    loop {
        match crate::llm::openai::next_stream_item_or_cancel(&mut bytes, cancel).await {
            crate::llm::openai::StreamWait::Item(chunk) => {
                let chunk = chunk.map_err(crate::llm::openai::request_error)?;
                if state.feed(&chunk, on_piece)? {
                    let truncated = state.truncated;
                    return Ok((state.finish(), truncated));
                }
                tokio::task::yield_now().await;
            }
            crate::llm::openai::StreamWait::End => {
                state.flush(on_piece)?;
                break;
            }
            crate::llm::openai::StreamWait::Canceled => {
                let truncated = state.truncated;
                return Ok((state.finish(), truncated));
            }
        }
        if cancel.load(Ordering::SeqCst) {
            let truncated = state.truncated;
            return Ok((state.finish(), truncated));
        }
    }
    if !state.finished {
        if state.content.trim().is_empty() && !state.tools_seen {
            return Err(AppError::Other(
                "Trae 建流成功但没有返回内容：模型可能正在排队，稍后重试或换一个模型".into(),
            ));
        }
        return Err(AppError::Other(
            "Trae 流在结束标记之前就断了，这次回答不完整".into(),
        ));
    }
    if state.content.trim().is_empty() && !state.tools_seen && !state.saw_piece {
        return Err(AppError::Other(
            "Trae 返回了空回复：稍后重试或换一个模型".into(),
        ));
    }
    let truncated = state.truncated;
    Ok((state.finish(), truncated))
}

/// 套餐/用量接口（UG）的请求头，官方 IDE 用的是 VSCode 那一套。
fn ug_headers(token: &str, session: &Session) -> Vec<(String, String)> {
    let request_id = uuid::Uuid::new_v4().to_string();
    let trace = uuid::Uuid::new_v4().simple().to_string();
    let compact: String = request_id.chars().filter(|ch| *ch != '-').collect();
    let platform = if session.variant.to_ascii_lowercase().contains("solo") {
        "TRAE SOLO CN"
    } else {
        "TRAE CN"
    };
    let mut headers = vec![
        (
            reqwest::header::CONTENT_TYPE.as_str().into(),
            "application/json".into(),
        ),
        (reqwest::header::ACCEPT.as_str().into(), "*/*".into()),
        (
            reqwest::header::USER_AGENT.as_str().into(),
            format!("VSCode 1.107.1 ({platform})"),
        ),
        ("X-User-Region".into(), "CN".into()),
        ("Accept-Language".into(), "zh-CN".into()),
        ("Package-Type".into(), "stable_cn".into()),
        ("X-Lgw-Req-Sdk-Type".into(), "3".into()),
        ("X-Market-Client-Id".into(), "VSCode 1.107.1".into()),
        ("X-Device-Brand".into(), DEVICE_BRAND.into()),
        ("X-Device-Type".into(), "windows".into()),
        ("X-OS-Version".into(), OS_VERSION.into()),
        ("App-Version".into(), IDE_VERSION.into()),
        ("X-Request-Id".into(), request_id),
        (
            "X-TT-Trace-Id".into(),
            format!("00-{trace}-{}-01", &compact[..16.min(compact.len())]),
        ),
        ("Sec-Fetch-Dest".into(), "empty".into()),
        ("Sec-Fetch-Mode".into(), "no-cors".into()),
        ("Sec-Fetch-Site".into(), "none".into()),
        (
            reqwest::header::AUTHORIZATION.as_str().into(),
            format!("Cloud-IDE-JWT {token}"),
        ),
    ];
    if !session.device_id.trim().is_empty() {
        headers.push(("X-Device-Id".into(), session.device_id.clone()));
    }
    headers
}

fn solo_headers(
    token: &str,
    session: &Session,
    desktop: bool,
    stream: bool,
) -> Vec<(String, String)> {
    // 桌面版换掉这四个版本头，不是再追加一份：reqwest 的 header() 是追加，
    // 同名的两个值一起发出去，服务端多半只认第一个。
    let (app_version, ide_version, version_code) = if desktop {
        (DESKTOP_VERSION, DESKTOP_VERSION, DESKTOP_VERSION_CODE)
    } else {
        ("default", IDE_VERSION, IDE_VERSION_CODE)
    };
    let mut headers = vec![
        (
            reqwest::header::CONTENT_TYPE.as_str().into(),
            "application/json".into(),
        ),
        (
            reqwest::header::ACCEPT.as_str().into(),
            if stream {
                "text/event-stream"
            } else {
                "application/json"
            }
            .into(),
        ),
        (
            reqwest::header::USER_AGENT.as_str().into(),
            format!("Trae/{IDE_VERSION}"),
        ),
        (
            reqwest::header::AUTHORIZATION.as_str().into(),
            format!("Cloud-IDE-JWT {token}"),
        ),
        ("X-Cloudide-Token".into(), token.into()),
        ("X-Ide-Token".into(), token.into()),
        ("X-App-Id".into(), APP_ID.into()),
        ("X-App-Version".into(), app_version.into()),
        ("X-Ide-Version".into(), ide_version.into()),
        ("X-Ide-Version-Code".into(), version_code.into()),
        ("X-App-Version-Code".into(), version_code.into()),
        ("X-Ide-Version-Type".into(), "stable".into()),
        ("X-Device-Type".into(), "windows".into()),
        ("X-OS-Version".into(), OS_VERSION.into()),
        ("X-Device-Brand".into(), DEVICE_BRAND.into()),
        ("Request-Traffic-Type".into(), "prod".into()),
    ];
    if !session.uid.trim().is_empty() {
        headers.push(("X-Uid".into(), session.uid.clone()));
    }
    if !session.machine_id.trim().is_empty() {
        headers.push(("X-Machine-Id".into(), session.machine_id.clone()));
    }
    if !session.device_id.trim().is_empty() {
        headers.push(("X-Device-Id".into(), session.device_id.clone()));
    }
    headers
}

fn chat_body(req: &ChatRequest, meta: &ModelMeta, max_tokens: Option<u32>) -> Value {
    let mut messages: Vec<Value> = Vec::new();
    if let Some(system) = system_prompt(req) {
        messages.push(json!({
            "role": "system",
            "content": [{"type": "text", "text": system}],
        }));
    }
    messages.extend(req.messages.iter().map(|message| {
        let mut value = json!({"role": message.role, "content": ""});
        if !message.images.is_empty() && message.role == "user" {
            let mut parts = Vec::new();
            if !message.content.is_empty() {
                parts.push(json!({"type": "text", "text": message.content}));
            }
            for image in &message.images {
                parts.push(json!({"type": "image_url", "image_url": {"url": image}}));
            }
            value["content"] = Value::Array(parts);
        } else {
            value["content"] = json!([{"type": "text", "text": message.content}]);
        }
        if !message.tool_calls.is_empty() {
            value["tool_calls"] = json!(message
                .tool_calls
                .iter()
                .map(|call| json!({
                    "id": call.id,
                    "type": "function",
                    "function_call": {"name": call.name, "arguments": call.arguments},
                }))
                .collect::<Vec<_>>());
        }
        if let Some(id) = &message.tool_call_id {
            value["tool_call_id"] = json!(id);
        }
        value
    }));

    let limit = max_tokens
        .map(u64::from)
        .filter(|value| *value > 0)
        .or((meta.max_tokens > 0).then_some(meta.max_tokens));
    let mut body = json!({
        "messages": messages,
        "function": FUNCTION,
        "stream": true,
        "config_name": req.model,
        "model": req.model,
    });
    if let Some(limit) = limit {
        body["max_tokens"] = json!(limit);
    }
    if !meta.native_model.is_empty() {
        body["model_name"] = json!(meta.native_model);
    }
    if req.temperature > 0.0 {
        body["temperature"] = json!(crate::llm::round_temperature(req.temperature));
    }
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
                            // Trae 要求 parameters 是序列化后的字符串，不是对象。
                            "parameters": serde_json::to_string(&tool.parameters).unwrap_or_else(|_| "{}".into()),
                        },
                    })
                })
                .collect(),
        );
    }
    body
}

#[derive(Default)]
struct TraeStream {
    buf: Vec<u8>,
    event: String,
    data: Vec<String>,
    content: String,
    tools: ToolCallAccumulator,
    tools_seen: bool,
    saw_piece: bool,
    usage: Option<Usage>,
    finished: bool,
    truncated: bool,
}

impl TraeStream {
    /// 吃进一段字节；返回 true 表示上游明确结束（或取消由外层处理）。
    fn feed(
        &mut self,
        bytes: &[u8],
        on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    ) -> AppResult<bool> {
        self.buf.extend_from_slice(bytes);
        while let Some(line) = crate::llm::take_sse_line(&mut self.buf) {
            let line = line.trim_end();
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
                self.data.push(data.trim().to_string());
            } else if self.data.is_empty() && line.trim_start().starts_with('{') {
                // 有些错误是裸 JSON，不带 event/data 信封。
                let value: Value = serde_json::from_str(line).unwrap_or(Value::Null);
                let code = value
                    .get("code")
                    .or_else(|| value.get("biz_code"))
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                if code == 4245 || code == 4011 {
                    return Err(stream_error(code, "", &value));
                }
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
        // 心跳（progress_notice）、控制事件和以后新加的事件可能带任意文本，一概不解析：
        // 不能因为一条心跳把已经写了一半的回答整个丢掉。
        if !matches!(
            event,
            "" | "output" | "token_usage" | "extra_info" | "metadata" | "done" | "error"
        ) {
            return Ok(false);
        }
        let Ok(value) = serde_json::from_str::<Value>(data) else {
            return match event {
                "output" => Err(AppError::Other(format!(
                    "Trae 返回了无法解析的数据：{}",
                    snippet(data)
                ))),
                "error" => Err(stream_error(0, event, &Value::String(data.to_string()))),
                "done" => {
                    self.finished = true;
                    Ok(true)
                }
                // 无名事件、用量：看不懂就跳过，不挡回答。
                _ => Ok(false),
            };
        };
        if event.is_empty() && matches!(business_code(&value), 4245 | 4011) {
            return Err(stream_error(business_code(&value), "error", &value));
        }
        match event {
            "output" => {
                if let Some(content) = value.get("response").and_then(Value::as_str) {
                    if !content.is_empty() {
                        self.saw_piece = true;
                        on_piece(StreamPiece::Content(content));
                        self.content.push_str(content);
                    }
                }
                if let Some(reasoning) = value.get("reasoning_content").and_then(Value::as_str) {
                    if !reasoning.is_empty() {
                        self.saw_piece = true;
                        on_piece(StreamPiece::Reasoning(reasoning));
                    }
                }
                if let Some(calls) = value.get("tool_calls") {
                    let calls = match calls {
                        Value::Array(items) => items.clone(),
                        Value::Object(_) => vec![calls.clone()],
                        _ => Vec::new(),
                    };
                    self.tools_seen = self.tools_seen || !calls.is_empty();
                    self.saw_piece = self.saw_piece || !calls.is_empty();
                    push_tool_deltas(&mut self.tools, &calls);
                }
            }
            "token_usage" | "extra_info" | "metadata" => {
                let usage_source = value.get("usage").cloned().unwrap_or_else(|| value.clone());
                let wrapped = json!({"usage": usage_source});
                if let Some(usage) = crate::llm::openai::parse_usage(&wrapped) {
                    self.usage = Some(usage);
                }
            }
            "done" => {
                if let Some(reason) = value.get("finish_reason").and_then(Value::as_str) {
                    self.truncated = reason == "length";
                }
                self.finished = true;
                return Ok(true);
            }
            "error" => {
                let code = business_code(&value);
                return Err(stream_error(code, event, &value));
            }
            _ => {}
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

pub(crate) fn system_prompt(req: &ChatRequest) -> Option<String> {
    match (
        req.cacheable_context.as_deref().map(str::trim),
        req.system.as_deref().map(str::trim),
    ) {
        (Some(context), Some(system)) if !context.is_empty() && !system.is_empty() => {
            Some(format!("{context}\n\n{system}"))
        }
        (Some(context), _) if !context.is_empty() => Some(context.to_string()),
        (_, Some(system)) if !system.is_empty() => Some(system.to_string()),
        _ => None,
    }
}

fn push_tool_deltas(acc: &mut ToolCallAccumulator, calls: &[Value]) {
    for (position, call) in calls.iter().enumerate() {
        let index = call
            .get("index")
            .and_then(Value::as_u64)
            .map(|value| value as usize)
            .unwrap_or(position);
        let function = call
            .get("function")
            .or_else(|| call.get("function_call"))
            .cloned()
            .unwrap_or(Value::Null);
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

/// 1005 带 `extra.plan` 表示「这个模型不在你的套餐里」，不是账号额度用完。
pub(crate) fn has_plan(value: &Value) -> bool {
    let Some(extra) = value.get("extra") else {
        return false;
    };
    let parsed = match extra {
        Value::String(text) => serde_json::from_str::<Value>(text).ok(),
        other => Some(other.clone()),
    };
    parsed
        .and_then(|extra| extra.get("plan").cloned())
        .is_some_and(|plan| !plan.is_null())
}

/// 上游说内容太长：不一定给专门的错误码，常常是 400 / 500 加一句话，只能认字。
pub(crate) fn says_too_long(text: &str) -> bool {
    let text = text.to_ascii_lowercase();
    [
        "context length",
        "input too large",
        "prompt too long",
        "输入过长",
        "上下文长度",
    ]
    .iter()
    .any(|marker| text.contains(marker))
}

fn http_error(status: u16, body: &str) -> AppError {
    let value = serde_json::from_str::<Value>(body)
        .ok()
        .unwrap_or(Value::Null);
    let code = business_code(&value);
    let message = value
        .get("message")
        .or_else(|| value.get("msg"))
        .and_then(Value::as_str)
        .unwrap_or(body);
    let detail = format!("Trae {status}: {}", snippet(body));
    if status == 401 || code == 401 || code == 1001 {
        return AppError::account(format!(
            "Trae 登录已失效：请到「设置 → 大模型」重新导入 Trae 登录态。（{detail}）"
        ));
    }
    if code == 4245 {
        return AppError::account(format!(
            "Trae 企业席位路由失败（4245）：这个凭据可能来自企业控制台，当前只支持个人账号。（{detail}）"
        ));
    }
    if code == 4011 || code == 9074 {
        // 官方文档把 4011 写作「AI 问答今日用量已达上限」；社区实测旧设备标识形态也会被
        // 直接拒成 4011（模型目录、签到却正常）。两种情况都不值得在本次任务里重试。
        return AppError::Permanent(
            "Trae 拒绝了这次对话（4011）：常见原因是登录态里的设备标识还是旧格式，或账号今日 AI 问答次数已用完。请先到「设置 → 大模型」重新导入 Trae 登录态；仍不行就明天再试。".into(),
        );
    }
    if status == 429 {
        return AppError::Other("Trae 请求太频繁了（429），稍等一会儿再试。".into());
    }
    if code == 1005 {
        if has_plan(&value) {
            return AppError::Permanent(format!(
                "Trae 上这个模型不在当前套餐里：换一个模型试试（设置 → 大模型 → 获取模型）。（{detail}）"
            ));
        }
        return AppError::account(format!(
            "Trae 这个账号的套餐额度不够：{message}（{detail}）"
        ));
    }
    if code == 4008 || status == 402 {
        return AppError::account(format!(
            "Trae 这个账号的套餐额度不够：{message}（{detail}）"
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
    if status == 413 || says_too_long(body) {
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

fn stream_error(code: i64, event: &str, value: &Value) -> AppError {
    let message = value
        .get("message")
        .or_else(|| value.get("msg"))
        .and_then(Value::as_str)
        .unwrap_or("上游返回未知错误");
    let detail = format!("Trae {event} code={code}: {}", snippet(&value.to_string()));
    if code == 401 || code == 1001 {
        return AppError::account(format!(
            "Trae 登录已失效：请到「设置 → 大模型」重新导入登录态。（{detail}）"
        ));
    }
    if code == 4011 || code == 9074 {
        return AppError::Permanent(
            "Trae 拒绝了这次对话（4011）：常见原因是登录态里的设备标识还是旧格式，或账号今日 AI 问答次数已用完。请先到「设置 → 大模型」重新导入 Trae 登录态；仍不行就明天再试。".into(),
        );
    }
    if code == 429 {
        return AppError::Other("Trae 请求太频繁了（429），稍等一会儿再试。".into());
    }
    if code == 1005 {
        if has_plan(value) {
            return AppError::Permanent(format!(
                "Trae 上这个模型不在当前套餐里：换一个模型试试。（{detail}）"
            ));
        }
        return AppError::account(format!(
            "Trae 这个账号的套餐额度不够：{message}（{detail}）"
        ));
    }
    if code == 4008 {
        return AppError::account(format!(
            "Trae 这个账号的套餐额度不够：{message}（{detail}）"
        ));
    }
    if code == 4026 {
        return AppError::Permanent(format!(
            "这次发给 Trae 的内容超过了它的上下文窗口：缩短输入后再试。（{detail}）"
        ));
    }
    if code == 4001 {
        return AppError::Permanent(format!(
            "Trae 上这个模型现在不可用，换一个试试。（{detail}）"
        ));
    }
    AppError::Other(format!("Trae 返回错误：{message}（{detail}）"))
}

fn transport_error(what: &str, error: &reqwest::Error) -> AppError {
    AppError::Other(format!(
        "连不上 {what}：{}",
        crate::error::error_chain(error)
    ))
}

fn not_logged_in() -> AppError {
    AppError::account(
        "还没有导入 Trae 登录态：请到「设置 → 大模型」检测本机登录，或粘贴凭据 JSON".into(),
    )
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

    #[test]
    fn recognizes_trae_hosts() {
        assert!(is_trae("https://www.trae.cn"));
        assert!(is_trae("https://trae.com.cn"));
        assert!(is_trae("https://trae.ai"));
        assert!(!is_trae("https://example.com"));
    }

    #[test]
    fn parses_desktop_style_credential() {
        // 本机 Trae CN 的 storage 解密后就是这一形状：token / refreshToken / ISO 到期 / host / userId。
        let value = json!({
            "token": "tok",
            "refreshToken": "ref",
            "expiredAt": "2026-12-23T06:00:00.433Z",
            "host": "https://api.trae.cn",
            "userId": "u1",
            "account": {"username": "N"},
        });
        let session = session_from_value(&value).unwrap();
        assert_eq!(session.access_token, "tok");
        assert_eq!(session.refresh_token, "ref");
        assert!(session.expires_at > 0);
        assert_eq!(session.uid, "u1");
        assert_eq!(session.nickname, "N");
        assert_eq!(session.api_host, "https://api.trae.cn");
        assert!(!session.enterprise_console);
    }

    #[test]
    fn plan_filter_skips_models_outside_the_account_plan() {
        let config = json!({
            "config_name": "glm-5.2",
            "display_config": {"display_name": "GLM-5.2"},
            "display_contact_config": "{\"access\":{\"data\":{\"identity_list\":[5]}}}",
        });
        let group = json!({"function": FUNCTION, "config_info_list": [config]});
        assert_eq!(parse_groups(std::slice::from_ref(&group), Some(3)).len(), 0);
        assert_eq!(parse_groups(std::slice::from_ref(&group), Some(5)).len(), 1);
        assert_eq!(parse_groups(std::slice::from_ref(&group), None).len(), 1);
    }

    #[test]
    fn plan_tagged_1005_is_a_model_plan_error_not_an_empty_wallet() {
        let value = json!({"code": 1005, "extra": "{\"plan\":5}", "message": ""});
        assert!(has_plan(&value));
        assert!(!has_plan(&json!({"code": 1005, "extra": null})));
    }

    #[test]
    fn rate_limit_4011_is_explained_without_the_generic_wording() {
        let error = http_error(
            200,
            r#"{"code":4011,"extra":null,"message":"We're sorry, your requests have exceeded the rate limit."}"#,
        );
        assert!(matches!(error, AppError::Permanent(_)));
        let text = error.to_string();
        assert!(text.contains("4011"));
        assert!(text.contains("设备标识"));
        // 前端会把同时含 rate / limit 的错误折叠成通用提示，这里不能再带这两个词。
        assert!(!text.to_lowercase().contains("rate"));
        assert!(!text.to_lowercase().contains("limit"));
    }

    #[test]
    fn derives_current_trae_device_shape() {
        let id = derived_device_id("u1");
        assert_eq!(id.len(), 15);
        assert!(id.chars().all(|ch| ch.is_ascii_digit()));
        assert!(!id.starts_with('0'));
        assert_eq!(id, derived_device_id("u1"));
        assert_ne!(id, derived_device_id("u2"));
        let machine = derived_machine_id("u1");
        assert_eq!(machine.len(), 64);
        assert!(machine.chars().all(|ch| ch.is_ascii_hexdigit()));
    }

    #[test]
    fn normalizes_old_device_shapes() {
        let mut session = Session {
            access_token: "tok".into(),
            uid: "u1".into(),
            device_id: "a".repeat(32),
            machine_id: "b".repeat(32),
            ..Session::default()
        };
        session.normalize_device_ids();
        assert_eq!(session.device_id.len(), 15);
        assert_eq!(session.machine_id.len(), 64);

        let (device, machine) = (session.device_id.clone(), session.machine_id.clone());
        session.normalize_device_ids();
        assert_eq!(session.device_id, device);
        assert_eq!(session.machine_id, machine);
    }

    #[test]
    fn parses_flat_and_nested_credentials() {
        let flat = r#"{"accessToken":"tok","refreshToken":"ref","uid":"u1","variant":"solo"}"#;
        let session = parse_credential(flat).unwrap();
        assert_eq!(session.access_token, "tok");
        assert_eq!(session.refresh_token, "ref");
        assert_eq!(session.variant, "solo");

        let nested = r#"{"auth":{"accessToken":"tok2"},"account":{"uid":"u2","nickname":"N"}}"#;
        let session = parse_credential(nested).unwrap();
        assert_eq!(session.uid, "u2");
        assert_eq!(session.nickname, "N");
    }

    #[test]
    fn rejects_credentials_without_a_token() {
        assert!(parse_credential(r#"{"refreshToken":"x"}"#).is_err());
    }

    #[test]
    fn parses_named_sse_events() {
        let frames = concat!(
            "event: output\n",
            "data: {\"response\":\"你好\",\"reasoning_content\":\"想\"}\n\n",
            "event: token_usage\n",
            "data: {\"prompt_tokens\":12,\"completion_tokens\":3}\n\n",
            "event: done\n",
            "data: {\"finish_reason\":\"stop\"}\n\n",
        );
        let mut state = TraeStream::default();
        let mut content = String::new();
        let mut reasoning = String::new();
        let ended = state
            .feed(frames.as_bytes(), &mut |piece| match piece {
                StreamPiece::Content(text) => content.push_str(text),
                StreamPiece::Reasoning(text) => reasoning.push_str(text),
            })
            .unwrap();
        assert!(ended);
        let outcome = state.finish();
        assert_eq!(content, "你好");
        assert_eq!(reasoning, "想");
        assert_eq!(outcome.content, "你好");
        assert_eq!(outcome.usage.map(|usage| usage.completion_tokens), Some(3));
    }

    #[test]
    fn heartbeats_and_unknown_events_do_not_abort_the_answer() {
        let frames = concat!(
            "event: output\n",
            "data: {\"response\":\"一半\"}\n\n",
            "event: progress_notice\n",
            "data: ping\n\n",
            "event: keepalive\n",
            "data: still here\n\n",
            "event: token_usage\n",
            "data: n/a\n\n",
            "event: output\n",
            "data: {\"response\":\"回答\"}\n\n",
            "event: done\n",
            "data: [DONE]\n\n",
        );
        let mut state = TraeStream::default();
        let mut content = String::new();
        let ended = state
            .feed(frames.as_bytes(), &mut |piece| {
                if let StreamPiece::Content(text) = piece {
                    content.push_str(text);
                }
            })
            .unwrap();
        assert!(ended);
        assert_eq!(content, "一半回答");

        // 看不懂的正文还是要报出来，不能悄悄丢字。
        let mut state = TraeStream::default();
        assert!(state
            .feed(b"event: output\ndata: <html>\n\n", &mut |_| {})
            .is_err());
    }

    #[test]
    fn desktop_sessions_replace_the_version_headers_instead_of_doubling_them() {
        let session = Session::default();
        for (desktop, ide, code) in [
            (false, IDE_VERSION, IDE_VERSION_CODE),
            (true, DESKTOP_VERSION, DESKTOP_VERSION_CODE),
        ] {
            let headers = solo_headers("tok", &session, desktop, true);
            let get = |name: &str| {
                let values: Vec<_> = headers
                    .iter()
                    .filter(|(key, _)| key == name)
                    .map(|(_, value)| value.clone())
                    .collect();
                assert_eq!(values.len(), 1, "{name} 只发一个（desktop={desktop}）");
                values[0].clone()
            };
            assert_eq!(get("X-Ide-Version"), ide);
            assert_eq!(get("X-Ide-Version-Code"), code);
            assert_eq!(get("X-App-Version-Code"), code);
            get("X-App-Version");
        }
    }

    #[test]
    fn catalog_meta_keeps_desktop_and_plain_configs_apart() {
        let config = |native: &str| {
            json!({
                "config_name": "glm-5.2",
                "display_config": {"display_name": "GLM-5.2"},
                "model_detail_list": [{"model_name": native, "max_tokens": 8192}],
            })
        };
        let groups = vec![
            json!({"function": "chat_v3", "desktop": false, "config_info_list": [config("chat__dev")]}),
            json!({"function": FUNCTION, "desktop": false, "config_info_list": [config("lite__dev")]}),
            json!({"function": "chat_v3", "desktop": true, "config_info_list": [config("desk__dev")]}),
        ];
        let meta = catalog_meta(&groups);
        // 对话走 solo_work_lite：同一模型在几个分组里都有时用那一组的。
        assert_eq!(
            meta[&("glm-5.2".to_string(), false)].native_model,
            "lite__dev"
        );
        // 桌面版那份单独记，不盖掉普通版的。
        assert_eq!(
            meta[&("glm-5.2".to_string(), true)].native_model,
            "desk__dev"
        );
        assert_eq!(meta[&("glm-5.2".to_string(), true)].max_tokens, 8192);
    }

    #[test]
    fn refresh_tokens_only_go_to_trae_https_hosts() {
        let base = |host: &str| {
            oauth_base(&Session {
                api_host: host.into(),
                ..Session::default()
            })
        };
        assert_eq!(base("https://api.trae.cn"), "https://api.trae.cn");
        assert_eq!(base("https://api.trae.com.cn/"), "https://api.trae.com.cn");
        assert_eq!(
            base("https://console.enterprise.trae.cn/some/path?x=1"),
            "https://console.enterprise.trae.cn"
        );
        assert_eq!(
            base("https://api-sg-central.trae.ai"),
            "https://api-sg-central.trae.ai"
        );
        // 明文、别人的主机、长得像的主机、空的：都换回官方地址。
        for other in [
            "http://api.trae.cn",
            "https://some-proxy.example",
            "https://trae.cn.evil.example",
            "https://eviltrae.cn",
            "https://user:pw@evil.example/@api.trae.cn",
            "",
        ] {
            assert_eq!(base(other), OAUTH_HOST, "{other}");
        }
    }

    #[test]
    fn an_empty_rotated_refresh_token_keeps_the_old_one() {
        let mut session = Session {
            access_token: "at-1".into(),
            refresh_token: "rt-1".into(),
            ..Session::default()
        };
        session.apply(Refreshed {
            access_token: "at-2".into(),
            refresh_token: Some(String::new()),
            expires_at: 42,
        });
        assert_eq!(session.access_token, "at-2");
        assert_eq!(session.refresh_token, "rt-1");
        assert_eq!(session.expires_at, 42);
        session.apply(Refreshed {
            access_token: "at-3".into(),
            refresh_token: Some("rt-2".into()),
            expires_at: 43,
        });
        assert_eq!(session.refresh_token, "rt-2");
    }

    /// 假的 ExchangeToken：每次应答前停 150 毫秒，让并发的请求真的叠在一起；记下被调了几次。
    async fn exchange_server(
        status: u16,
        body: &'static str,
    ) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use std::sync::atomic::AtomicUsize;
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let counter = counter.clone();
                tokio::spawn(async move {
                    let mut raw = Vec::new();
                    let mut buf = [0u8; 4096];
                    loop {
                        let n = socket.read(&mut buf).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        raw.extend_from_slice(&buf[..n]);
                        let text = String::from_utf8_lossy(&raw).to_string();
                        if let Some((head, rest)) = text.split_once("\r\n\r\n") {
                            let length = head
                                .lines()
                                .filter_map(|line| line.split_once(':'))
                                .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
                                .and_then(|(_, value)| value.trim().parse::<usize>().ok())
                                .unwrap_or(0);
                            if rest.len() >= length {
                                break;
                            }
                        }
                    }
                    counter.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    let response = format!(
                        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        (format!("http://{addr}"), hits)
    }

    #[tokio::test]
    async fn renewals_run_one_at_a_time_and_back_off_after_a_failure() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let now = Utc::now().timestamp();

        // 续期接口拒绝、旧令牌也过期了：报错让用户重新导入；一分钟内不再去撞。
        let (bad, bad_hits) = exchange_server(401, r#"{"code":401}"#).await;
        replace_session(
            &db,
            &Session {
                access_token: "at-1".into(),
                refresh_token: "rt-1".into(),
                expires_at: now - 10,
                api_host: bad,
                ..Session::default()
            },
        )
        .await
        .unwrap();
        assert!(current_session(&db).await.is_err());
        assert!(current_session(&db).await.is_err());
        assert_eq!(bad_hits.load(Ordering::SeqCst), 1, "失败后冷却，不再请求");

        // 换了登录态就不再冷却。快过期时三个请求同时来：只续一次，都拿到新令牌，
        // 存下的是轮换后的刷新令牌。
        let (good, good_hits) = exchange_server(
            200,
            r#"{"Result":{"Token":"at-2","RefreshToken":"rt-2","TokenExpireDuration":3600}}"#,
        )
        .await;
        replace_session(
            &db,
            &Session {
                access_token: "at-1".into(),
                refresh_token: "rt-1".into(),
                expires_at: now + 60,
                api_host: good,
                ..Session::default()
            },
        )
        .await
        .unwrap();
        let (a, b, c) = tokio::join!(
            current_session(&db),
            current_session(&db),
            current_session(&db)
        );
        for session in [a, b, c] {
            assert_eq!(session.unwrap().unwrap().access_token, "at-2");
        }
        assert_eq!(good_hits.load(Ordering::SeqCst), 1, "并发的请求只续一次");
        let stored = load_session(&db).await.unwrap().unwrap();
        assert_eq!(stored.refresh_token, "rt-2");

        logout(&db).await.unwrap();
        assert!(load_session(&db).await.unwrap().is_none());
    }

    #[test]
    fn parses_trae_model_config() {
        let config = json!({
            "config_name": "glm-5.2",
            "display_config": {"display_name": "GLM-5.2"},
            "context_window_tokens": {"dev": 128000, "max": 200000},
            "model_detail_list": [
                {"model_name": "glm-5.2__dev", "max_tokens": 8192}
            ],
            "multimodal": true,
            "reasoning_effort_config": {"support_thinking": true}
        });
        let (model, meta) = parse_config(&config).unwrap();
        assert_eq!(model.id, "glm-5.2");
        assert_eq!(model.display_name.as_deref(), Some("GLM-5.2"));
        assert_eq!(model.context_window, Some(128000));
        assert_eq!(model.max_output_tokens, Some(8192));
        assert!(model.capabilities.vision);
        assert!(model.capabilities.reasoning);
        assert_eq!(meta.native_model, "glm-5.2__dev");
    }
}
