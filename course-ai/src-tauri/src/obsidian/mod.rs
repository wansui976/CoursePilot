//! Obsidian 知识库接入（MCP client）。
//!
//! 助手只通过这里暴露的 5 个语义能力访问 vault；写操作永远不会在工具调用阶段落地，
//! 只生成确认提案，由 `commands::obsidian` 在用户点击后执行。
//!
//! 连接只允许本机 Obsidian MCP server（Streamable HTTP）。移动端没有本地服务可连，
//! 统一返回「仅桌面端支持」。

use crate::db::Db;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::net::IpAddr;
use std::sync::Arc;
use tokio::sync::Mutex;

pub mod attachments;
pub mod canvas;
pub mod cards;
pub mod daily;
pub mod export;
pub mod format;
pub mod knowledge;
#[cfg(test)]
pub mod memory;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod presets;
pub mod recall;
pub mod sync;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod mcp;

/// settings 表里保存 Obsidian 配置的键。
pub const SETTING_KEY: &str = "obsidian_config";
/// 钥匙串里保存 API Key 的名字（实际键名会加 `secret_` 前缀）。
pub const TOKEN_SECRET: &str = "obsidian_token";
/// 一次搜索结果最多给模型多少字符。
pub const SEARCH_OUTPUT_MAX_CHARS: usize = 6_000;
/// 读取单篇笔记默认最多给模型多少字符。
pub const READ_DEFAULT_MAX_CHARS: usize = 12_000;
/// 单次写入内容上限（字节）。
pub const WRITE_MAX_BYTES: usize = 64 * 1024;

const DEFAULT_URL: &str = "https://127.0.0.1:27124/mcp/";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ObsidianPreset {
    #[default]
    LocalRestApi,
    Cyanheads,
    Custom,
}

impl ObsidianPreset {
    pub fn label(self) -> &'static str {
        match self {
            Self::LocalRestApi => "Local REST API",
            Self::Cyanheads => "obsidian-mcp-server",
            Self::Custom => "自定义 MCP server",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ObsidianConfig {
    pub enabled: bool,
    pub preset: ObsidianPreset,
    /// 目前只支持 `http`（Streamable HTTP）；字段保留给以后加 stdio。
    pub transport: String,
    pub url: String,
    pub write_enabled: bool,
    /// 可写目录前缀（vault 相对路径）；空 = 整个 vault。
    pub write_path_prefix: String,
    pub tls_skip_verify: bool,
    pub allow_custom_host: bool,
    /// 新建笔记的路径模板（见 [`format::render_note_path`]）：助手只给标题，路径由应用拼。
    pub note_path_template: String,
    /// 课程问答时顺便搜用户自己的笔记，把相关几条交给模型参考（会发给大模型服务，所以默认关）。
    pub use_in_answers: bool,
    /// 每天把学习记录写进 Obsidian 的日记（开着时启动和每半小时更新一次今天那篇）。
    pub daily_log_enabled: bool,
    /// 日记的路径模板，只认 {date}（YYYY-MM-DD）。默认和 Obsidian「日记」插件一样放在根目录。
    pub daily_note_template: String,
    /// vault 在本机的文件夹（绝对路径）。填了才能把图片、课件页当附件写进去、导出白板；空 = 不知道。
    pub vault_dir: String,
    /// 附件放在 vault 里的哪个目录（相对路径）。
    pub attachment_dir: String,
}

impl Default for ObsidianConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            preset: ObsidianPreset::default(),
            transport: "http".into(),
            url: DEFAULT_URL.into(),
            write_enabled: true,
            write_path_prefix: String::new(),
            // Local REST API 的 HTTPS 端口用的是插件自己生成的本机 CA，默认不信任。
            // 只对 loopback 生效；用户也可以改成 HTTP 或手动关掉。
            tls_skip_verify: true,
            allow_custom_host: false,
            note_path_template: format::DEFAULT_NOTE_PATH_TEMPLATE.into(),
            use_in_answers: false,
            daily_log_enabled: false,
            daily_note_template: daily::DEFAULT_DAILY_TEMPLATE.into(),
            vault_dir: String::new(),
            attachment_dir: attachments::DEFAULT_ATTACHMENT_DIR.into(),
        }
    }
}

impl ObsidianConfig {
    /// 补全常见写法：缺 scheme 时按 http，推荐预设缺 MCP 路径时补 `/mcp/`。
    pub fn normalize(&mut self) {
        if self.daily_note_template.trim().is_empty() {
            self.daily_note_template = daily::DEFAULT_DAILY_TEMPLATE.into();
        }
        // 模板没改过、却设了可写目录：默认模板跟着落进那个目录，免得一保存就报「不在可写目录里」。
        let template = self.note_path_template.trim();
        if template.is_empty() || template == format::DEFAULT_NOTE_PATH_TEMPLATE {
            self.note_path_template = match normalize_path_prefix(&self.write_path_prefix) {
                Ok(Some(prefix)) => format!("{prefix}/{{course}}/{{title}}.md"),
                _ => format::DEFAULT_NOTE_PATH_TEMPLATE.into(),
            };
        }
        let mut raw = self.url.trim().to_string();
        if raw.is_empty() {
            raw = DEFAULT_URL.into();
        }
        if !raw.contains("://") {
            raw = format!("http://{raw}");
        }
        let Ok(mut url) = reqwest::Url::parse(&raw) else {
            self.url = raw;
            return;
        };
        if matches!(
            self.preset,
            ObsidianPreset::LocalRestApi | ObsidianPreset::Cyanheads
        ) {
            let path = url.path();
            if path.is_empty() || path == "/" || path == "/mcp" {
                url.set_path("/mcp/");
            }
        }
        self.url = url.to_string();
    }

    pub fn validate(&self) -> Result<(), ObsidianError> {
        if !self.enabled {
            return Err(ObsidianError::NotEnabled);
        }
        if self.transport.trim() != "http" {
            return Err(ObsidianError::Message(
                "当前只支持 Streamable HTTP 方式连接 Obsidian MCP".into(),
            ));
        }
        let url = reqwest::Url::parse(self.url.trim())
            .map_err(|error| ObsidianError::Message(format!("MCP 地址不是有效链接（{error}）")))?;
        if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
            return Err(ObsidianError::Message(
                "MCP 地址必须是 http(s) 链接，例如 http://127.0.0.1:27123/mcp/".into(),
            ));
        }
        if !self.allow_custom_host && !is_loopback_url(&url) {
            return Err(ObsidianError::Message(
                "出于安全考虑，Obsidian MCP 只允许连接本机地址（127.0.0.1 / localhost）。\
                 如果确实要连其他主机，请在设置里显式允许。"
                    .into(),
            ));
        }
        if self.tls_skip_verify && url.scheme() == "https" && !is_loopback_url(&url) {
            return Err(ObsidianError::Message(
                "「忽略证书校验」只允许用于本机地址".into(),
            ));
        }
        let prefix = normalize_path_prefix(&self.write_path_prefix)?;
        // 模板拼出来的路径得落在可写目录里，不然助手按模板新建的笔记一律写不进去。
        let sample = format::render_note_path(
            &self.note_path_template,
            &[
                ("course", "课程"),
                ("lecture", "讲次"),
                ("title", "标题"),
                ("date", "2026-01-01"),
            ],
        )
        .map_err(|error| ObsidianError::Message(format!("新建笔记的路径模板不对：{error}")))?;
        format::ensure_within_prefix(&sample, prefix.as_deref()).map_err(|error| {
            ObsidianError::Message(format!("新建笔记的路径模板不在可写目录里：{error}"))
        })?;
        if self.daily_log_enabled {
            if !self.daily_note_template.contains("{date}") {
                return Err(ObsidianError::Message("日记的路径里必须有 {date}".into()));
            }
            let daily = format::render_note_path(
                &self.daily_note_template.replace("{date}", "{title}"),
                &[("title", "2026-01-01")],
            )
            .map_err(|error| ObsidianError::Message(format!("日记的路径不对：{error}")))?;
            format::ensure_within_prefix(&daily, prefix.as_deref()).map_err(|error| {
                ObsidianError::Message(format!(
                    "日记不在可写目录里：{error}。清空可写目录，或把日记路径放进去"
                ))
            })?;
        }
        Ok(())
    }

    pub fn fingerprint(&self, token: &str) -> String {
        let mut value = serde_json::to_value(self).unwrap_or(Value::Null);
        if let Value::Object(map) = &mut value {
            map.insert("_token".into(), Value::String(format::sha256_hex(token)));
        }
        value.to_string()
    }
}

fn is_loopback_url(url: &reqwest::Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    host.parse::<IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

/// 写入前缀规范化：统一成「目录/」形式；拒绝绝对路径和 `..`。
pub fn normalize_path_prefix(prefix: &str) -> Result<Option<String>, ObsidianError> {
    let prefix = prefix.trim().replace('\\', "/");
    let prefix = prefix.trim_matches('/');
    if prefix.is_empty() {
        return Ok(None);
    }
    if prefix
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(ObsidianError::Message(
            "可写目录不能包含空路径、`.` 或 `..`".into(),
        ));
    }
    Ok(Some(format!("{prefix}/")))
}

/// 后端错误分类，最终会变成给用户看的一句话。
#[derive(Debug, Clone, thiserror::Error)]
pub enum ObsidianError {
    #[error("Obsidian 集成还没启用，请到「设置 → 知识库 / Obsidian」开启")]
    NotEnabled,
    #[error("这台设备（手机 / 平板）连不到电脑上的 Obsidian；请告诉用户到电脑上的 CoursePilot 里用这个功能")]
    Unsupported,
    #[error("还没有保存 Obsidian API Key，请到「设置 → 知识库 / Obsidian」填写")]
    MissingToken,
    #[error("无法连接 Obsidian MCP：{0}。请确认 Obsidian 正在运行、Local REST API 插件已启用，且地址和端口正确")]
    Connect(String),
    #[error("Obsidian 鉴权失败：API Key 可能不正确，请在插件里重新复制")]
    Auth,
    #[error("Obsidian MCP 地址不正确：{0}")]
    Endpoint(String),
    #[error("笔记不存在：{0}")]
    NotFound(String),
    #[error("当前 Obsidian MCP server 不支持「{0}」，请检查预设或换一个 server")]
    UnsupportedCapability(&'static str),
    #[error("{0}")]
    Message(String),
    #[error("文件已被外部修改，请让助手重新读取后再试")]
    Stale,
    #[error("拒绝写入：{0}")]
    Forbidden(String),
}

impl From<ObsidianError> for crate::error::AppError {
    fn from(error: ObsidianError) -> Self {
        match error {
            ObsidianError::NotEnabled
            | ObsidianError::MissingToken
            | ObsidianError::Unsupported
            | ObsidianError::Message(_)
            | ObsidianError::Forbidden(_) => crate::error::AppError::Other(error.to_string()),
            ObsidianError::Stale => crate::error::AppError::Conflict(error.to_string()),
            ObsidianError::UnsupportedCapability(_) => {
                crate::error::AppError::Permanent(error.to_string())
            }
            ObsidianError::Auth => crate::error::AppError::Other(error.to_string()),
            ObsidianError::NotFound(_) => crate::error::AppError::Other(error.to_string()),
            ObsidianError::Connect(_) | ObsidianError::Endpoint(_) => {
                crate::error::AppError::Other(error.to_string())
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SearchHit {
    pub path: String,
    pub snippet: String,
    pub line: Option<u32>,
    pub heading: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NoteDoc {
    pub path: String,
    pub content: String,
    /// Local REST API 返回的版本令牌，用于 `ifMatch` 原子写。
    pub version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NoteEntry {
    pub path: String,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PatchOp {
    Replace,
    Append,
    Prepend,
}

impl PatchOp {
    pub fn parse(value: &str) -> Result<Self, ObsidianError> {
        match value.trim().to_ascii_lowercase().as_str() {
            "replace" => Ok(Self::Replace),
            "append" => Ok(Self::Append),
            "prepend" => Ok(Self::Prepend),
            other => Err(ObsidianError::Message(format!(
                "不支持的修改方式「{other}」，只能是 replace / append / prepend"
            ))),
        }
    }

    pub fn as_mcp_operation(self) -> &'static str {
        match self {
            Self::Replace => "replace",
            Self::Append => "append",
            Self::Prepend => "prepend",
        }
    }

    pub fn label_zh(self) -> &'static str {
        match self {
            Self::Replace => "替换小节",
            Self::Append => "追加到小节末尾",
            Self::Prepend => "插入到小节开头",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ObsidianCapabilities {
    pub search: bool,
    pub read: bool,
    pub list: bool,
    pub create: bool,
    pub update_section: bool,
    pub server: String,
    pub tool_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ObsidianTestResult {
    pub ok: bool,
    pub server: String,
    pub tool_count: usize,
    pub capabilities: ObsidianCapabilities,
    pub latency_ms: u64,
    pub error: Option<String>,
}

#[async_trait]
pub trait ObsidianService: Send + Sync {
    async fn search(
        &self,
        query: &str,
        path_prefix: Option<&str>,
        limit: usize,
    ) -> Result<Vec<SearchHit>, ObsidianError>;
    async fn read(&self, path: &str) -> Result<NoteDoc, ObsidianError>;
    async fn list(&self, dir: Option<&str>) -> Result<Vec<NoteEntry>, ObsidianError>;
    async fn create(&self, path: &str, content: &str) -> Result<(), ObsidianError>;
    async fn update_section(
        &self,
        path: &str,
        heading: &str,
        op: PatchOp,
        content: &str,
    ) -> Result<(), ObsidianError>;
    fn capabilities(&self) -> ObsidianCapabilities;
    /// 底层连接是否已经关闭。管理器据此在下次调用前重连。
    fn is_closed(&self) -> bool {
        false
    }
}

/// 工具层的连接入口。生产用 `ObsidianManager` 懒建连；测试注入固定 service。
#[async_trait]
pub trait ObsidianProvider: Send + Sync {
    async fn service(&self, db: &Db) -> Result<Arc<dyn ObsidianService>, ObsidianError>;
}

#[async_trait]
impl ObsidianProvider for ObsidianManager {
    async fn service(&self, db: &Db) -> Result<Arc<dyn ObsidianService>, ObsidianError> {
        ObsidianManager::service(self, db).await
    }
}

struct CachedService {
    fingerprint: String,
    service: Arc<dyn ObsidianService>,
}

/// 连不上之后这么久内不再重试，直接报同一个原因：一轮对话里助手可能连着调好几次 Obsidian 工具，
/// 每次都等一遍超时，用户就对着空白等半分钟。
const OFFLINE_RETRY_AFTER: std::time::Duration = std::time::Duration::from_secs(20);

struct RecentFailure {
    fingerprint: String,
    at: std::time::Instant,
    message: String,
}

/// 连接缓存：配置或 token 一变就丢弃旧连接。
#[derive(Default)]
pub struct ObsidianManager {
    cached: Mutex<Option<CachedService>>,
    recent_failure: Mutex<Option<RecentFailure>>,
}

/// 设置页与助手面板显示的连接状态。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ObsidianStatus {
    /// 没开启集成（或这台设备不支持）。
    Disabled,
    Online {
        server: String,
    },
    Offline {
        message: String,
    },
}

/// 连接前先敲一下端口：Obsidian 没开时这一步立刻失败，说得出「没在运行」，
/// 不必等 MCP 握手超时。只对能解析出主机和端口的地址做。
async fn probe_port(url: &str) -> Result<(), ObsidianError> {
    let Ok(parsed) = reqwest::Url::parse(url.trim()) else {
        return Ok(());
    };
    let (Some(host), Some(port)) = (parsed.host_str(), parsed.port_or_known_default()) else {
        return Ok(());
    };
    let host = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let target = format!("{host}:{port}");
    match tokio::time::timeout(
        std::time::Duration::from_millis(1200),
        tokio::net::TcpStream::connect(target.as_str()),
    )
    .await
    {
        Ok(Ok(_)) => Ok(()),
        _ => Err(ObsidianError::Connect(format!(
            "Obsidian 没有在运行（{target} 连不上）。请打开 Obsidian，并确认 Local REST API 插件已启用"
        ))),
    }
}

impl ObsidianManager {
    pub async fn service(&self, db: &Db) -> Result<Arc<dyn ObsidianService>, ObsidianError> {
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = db;
            return Err(ObsidianError::Unsupported);
        }

        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            let config = load_config(db).await?;
            config.validate()?;
            let token = load_token(db).await?;
            let fingerprint = config.fingerprint(&token);

            let mut cached = self.cached.lock().await;
            if let Some(current) = cached.as_ref() {
                if current.fingerprint == fingerprint && !current.service.is_closed() {
                    return Ok(current.service.clone());
                }
            }

            {
                let failure = self.recent_failure.lock().await;
                if let Some(failure) = failure.as_ref() {
                    if failure.fingerprint == fingerprint
                        && failure.at.elapsed() < OFFLINE_RETRY_AFTER
                    {
                        return Err(ObsidianError::Connect(failure.message.clone()));
                    }
                }
            }
            let connected = match probe_port(&config.url).await {
                Ok(()) => mcp::McpObsidianService::connect(&config, &token).await,
                Err(error) => Err(error),
            };
            let service: Arc<dyn ObsidianService> = match connected {
                Ok(client) => {
                    self.recent_failure.lock().await.take();
                    Arc::new(client)
                }
                Err(error) => {
                    *self.recent_failure.lock().await = Some(RecentFailure {
                        fingerprint,
                        at: std::time::Instant::now(),
                        message: error.to_string(),
                    });
                    return Err(error);
                }
            };

            *cached = Some(CachedService {
                fingerprint,
                service: service.clone(),
            });
            Ok(service)
        }
    }

    /// 保存配置后主动丢弃旧连接，下一次调用重新建连。
    pub async fn invalidate(&self) {
        self.cached.lock().await.take();
        self.recent_failure.lock().await.take();
    }

    /// 现在连得上吗？没开启 → Disabled；连上 → 服务器名；连不上 → 原因（20 秒内复用上次的结论）。
    pub async fn status(&self, db: &Db) -> ObsidianStatus {
        match load_config(db).await {
            Ok(config) if config.enabled => {}
            _ => return ObsidianStatus::Disabled,
        }
        match self.service(db).await {
            Ok(service) => ObsidianStatus::Online {
                server: service.capabilities().server,
            },
            Err(ObsidianError::Unsupported) | Err(ObsidianError::NotEnabled) => {
                ObsidianStatus::Disabled
            }
            Err(error) => ObsidianStatus::Offline {
                message: error.to_string(),
            },
        }
    }

    /// 测试已保存的配置：单独建一条连接，result 里带上能力和错误。
    pub async fn test(db: &Db) -> Result<ObsidianTestResult, ObsidianError> {
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = db;
            return Err(ObsidianError::Unsupported);
        }

        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            let started = std::time::Instant::now();
            let config = load_config(db).await?;
            config.validate()?;
            let token = load_token(db).await?;

            let connected = match probe_port(&config.url).await {
                Ok(()) => mcp::McpObsidianService::connect(&config, &token).await,
                Err(error) => Err(error),
            };
            match connected {
                Ok(service) => {
                    let capabilities = service.capabilities();
                    Ok(ObsidianTestResult {
                        ok: true,
                        server: capabilities.server.clone(),
                        tool_count: capabilities.tool_count,
                        capabilities,
                        latency_ms: started.elapsed().as_millis() as u64,
                        error: None,
                    })
                }
                Err(error) => Ok(ObsidianTestResult {
                    ok: false,
                    server: config.preset.label().into(),
                    tool_count: 0,
                    capabilities: ObsidianCapabilities {
                        search: false,
                        read: false,
                        list: false,
                        create: false,
                        update_section: false,
                        server: config.preset.label().into(),
                        tool_count: 0,
                    },
                    latency_ms: started.elapsed().as_millis() as u64,
                    error: Some(error.to_string()),
                }),
            }
        }
    }
}

pub async fn load_config(db: &Db) -> Result<ObsidianConfig, ObsidianError> {
    let raw = crate::commands::settings::get_setting(db, SETTING_KEY)
        .await
        .map_err(|error| ObsidianError::Message(format!("读取 Obsidian 配置失败：{error}")))?;
    let mut config: ObsidianConfig = raw
        .and_then(|value| serde_json::from_str(value.trim()).ok())
        .unwrap_or_default();
    config.normalize();
    Ok(config)
}

pub async fn save_config(db: &Db, config: &ObsidianConfig) -> Result<(), ObsidianError> {
    let value = serde_json::to_string(config)
        .map_err(|error| ObsidianError::Message(format!("保存 Obsidian 配置失败：{error}")))?;
    crate::commands::settings::set_setting(db, SETTING_KEY, &value)
        .await
        .map_err(|error| ObsidianError::Message(format!("保存 Obsidian 配置失败：{error}")))
}

pub async fn load_token(db: &Db) -> Result<String, ObsidianError> {
    let token = crate::llm::keychain::get_secret_or_legacy(db, TOKEN_SECRET)
        .await
        .map_err(|error| ObsidianError::Message(format!("读取 Obsidian API Key 失败：{error}")))?
        .unwrap_or_default();
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err(ObsidianError::MissingToken);
    }
    Ok(token)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_loopback_and_safe() {
        let config = ObsidianConfig::default();
        assert!(!config.enabled);
        assert_eq!(config.url.as_str(), "https://127.0.0.1:27124/mcp/");
        assert!(config.tls_skip_verify);
        assert!(config.write_enabled);
    }

    #[test]
    fn non_loopback_is_rejected_by_default() {
        let mut config = ObsidianConfig {
            enabled: true,
            ..Default::default()
        };
        config.url = "http://192.168.1.2:27123/mcp/".into();
        assert!(config.validate().is_err());
        config.allow_custom_host = true;
        assert!(config.validate().is_ok());
    }

    #[test]
    fn tls_skip_verify_only_for_loopback_https() {
        let mut config = ObsidianConfig {
            enabled: true,
            url: "https://192.168.1.2:27124/mcp/".into(),
            tls_skip_verify: true,
            ..Default::default()
        };
        assert!(config.validate().is_err());
        config.url = "https://127.0.0.1:27124/mcp/".into();
        assert!(config.validate().is_ok());
        config.url = "http://127.0.0.1:27123/mcp/".into();
        assert!(config.validate().is_ok());
    }

    #[test]
    fn write_prefix_is_normalized_and_checked() {
        assert_eq!(normalize_path_prefix("").unwrap(), None);
        assert_eq!(
            normalize_path_prefix(" CoursePilot/Notes ").unwrap(),
            Some("CoursePilot/Notes/".into())
        );
        assert!(normalize_path_prefix("../outside").is_err());
        assert!(normalize_path_prefix("a//b").is_err());
    }

    #[test]
    fn fingerprint_changes_with_token_and_url() {
        let config = ObsidianConfig::default();
        let a = config.fingerprint("token-a");
        let b = config.fingerprint("token-b");
        assert_ne!(a, b);
        let mut other = config.clone();
        other.url = "http://127.0.0.1:27124/mcp/".into();
        assert_ne!(a, other.fingerprint("token-a"));
    }

    #[test]
    fn urls_get_the_mcp_path_for_recommended_presets() {
        let mut config = ObsidianConfig {
            preset: ObsidianPreset::LocalRestApi,
            url: "https://127.0.0.1:27124/".into(),
            ..Default::default()
        };
        config.normalize();
        assert_eq!(config.url, "https://127.0.0.1:27124/mcp/");

        config.url = "127.0.0.1:27124".into();
        config.normalize();
        assert_eq!(config.url, "http://127.0.0.1:27124/mcp/");

        config.preset = ObsidianPreset::Custom;
        config.url = "https://example.test/custom".into();
        config.normalize();
        assert_eq!(config.url, "https://example.test/custom");
    }

    #[test]
    fn http_urls_ignore_the_tls_skip_flag_instead_of_rejecting_it() {
        let config = ObsidianConfig {
            enabled: true,
            url: "http://127.0.0.1:27123/mcp/".into(),
            tls_skip_verify: true,
            ..Default::default()
        };
        assert!(config.validate().is_ok());
    }

    #[tokio::test]
    async fn a_closed_port_fails_fast_with_a_plain_reason() {
        // 先占一个端口再放掉，保证这个端口上没人听。
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let started = std::time::Instant::now();
        let error = probe_port(&format!("http://127.0.0.1:{port}/mcp/"))
            .await
            .unwrap_err();
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
        assert!(error.to_string().contains("没有在运行"), "{error}");
    }
}
