//! 全局网络代理（设置 → 网络）。
//!
//! 大模型、视频下载（yt-dlp）、B 站和其他导入来源、网盘同步、模型下载都按这里走：
//!
//! - 跟随系统（默认）：读系统设置里的代理（macOS 的网络设置、Windows 的 Internet 选项——
//!   Clash 这类软件「设为系统代理」写的就是这里），也认 `HTTP_PROXY` / `HTTPS_PROXY` /
//!   `ALL_PROXY` / `NO_PROXY` 环境变量。从程序坞打开的 Mac 应用读不到终端里 export 的变量，
//!   系统设置却读得到。
//! - 不用代理：一律直连。
//! - 自定义：`http` / `https` / `socks5` / `socks5h` 地址；可带用户名，密码存钥匙串。
//!
//! 自定义时，本机和局域网（localhost、私有网段、`.local`）一律直连，国内站点默认也直连
//! （B 站、学习通、国内大模型从境外绕一圈又慢又可能被拦）。
//!
//! 连本机服务的客户端（Ollama、llama-server、嵌入模型服务、局域网共享、Obsidian）不经这里，
//! 各自照旧。代理设置只存本机，不参与多设备同步（每台设备的网络不一样）。

use crate::db::Db;
use crate::error::AppResult;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use std::net::IpAddr;
use std::sync::RwLock;

/// 设置表里的键。只能经 `cmd_network_proxy_save` 写：它决定请求（连同 Key）往哪送。
pub const SETTING: &str = "network_proxy";
/// 代理密码在钥匙串里的名字。
pub const PASSWORD_SECRET: &str = "network_proxy_password";

/// 一律直连的本机和局域网地址。
const LOCAL_DIRECT: &[&str] = &[
    "localhost",
    "127.0.0.0/8",
    "::1",
    "local",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "169.254.0.0/16",
    "100.64.0.0/10",
    "fc00::/7",
    "fe80::/10",
];

/// 「国内站点直连」时不走代理的域名（含子域名）：课程来源、网盘和国内的大模型 / 语音服务。
pub const DOMESTIC_DIRECT: &[&str] = &[
    // B 站
    "bilibili.com",
    "bilivideo.com",
    "bilivideo.cn",
    "hdslb.com",
    "biliapi.com",
    "biliapi.net",
    "b23.tv",
    // 学习通、小鹅通、夸克网盘、坚果云
    "chaoxing.com",
    "xiaoeknow.com",
    "xiaoe-tech.com",
    "xet.citv.cn",
    "quark.cn",
    "jianguoyun.com",
    // 国内大模型、语音识别和模型下载
    "aliyuncs.com",
    "aliyun.com",
    "qianwenaiapi.com",
    "volces.com",
    "volcengine.com",
    "volcengineapi.com",
    "bytedance.com",
    "deepseek.com",
    "siliconflow.cn",
    "bigmodel.cn",
    "moonshot.cn",
    "minimaxi.com",
    "baidubce.com",
    "tencentcloudapi.com",
    "xf-yun.com",
    "stepfun.com",
    "lingyiwanwu.com",
    "modelscope.cn",
    "hf-mirror.com",
];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ProxyMode {
    #[default]
    System,
    Direct,
    Custom,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ProxySettings {
    pub mode: ProxyMode,
    /// 自定义代理地址，如 `http://127.0.0.1:7890`、`socks5://127.0.0.1:7891`。
    /// 可带用户名（`http://me@host:port`），不带密码（密码在钥匙串）。
    pub url: String,
    /// 自定义代理时国内站点直连（[`DOMESTIC_DIRECT`]）。
    pub domestic_direct: bool,
    /// 另外不走代理的地址：域名（含子域名）、IP 或网段，逗号或换行隔开。
    pub bypass: String,
}

impl Default for ProxySettings {
    fn default() -> Self {
        Self {
            mode: ProxyMode::System,
            url: String::new(),
            domestic_direct: true,
            bypass: String::new(),
        }
    }
}

/// 生效中的代理：设置 + 拼好密码的地址（只有自定义模式有）。
#[derive(Clone, Debug, Default)]
pub struct ActiveProxy {
    pub settings: ProxySettings,
    url_with_auth: Option<String>,
}

impl ActiveProxy {
    /// 按设置和钥匙串里的密码拼出生效的代理。自定义地址不合法时当成跟随系统（保存时已校验，
    /// 这里只防老库里的坏值）。
    pub fn new(settings: ProxySettings, password: Option<&str>) -> Self {
        let url_with_auth = match settings.mode {
            ProxyMode::Custom => match parse_proxy_url(&settings.url) {
                Ok(mut url) => {
                    if let Some(password) = password.filter(|p| !p.is_empty()) {
                        if !url.username().is_empty() {
                            let _ = url.set_password(Some(password));
                        }
                    }
                    Some(url.to_string().trim_end_matches('/').to_string())
                }
                Err(error) => {
                    tracing::warn!(%error, "代理地址不合法，按跟随系统处理");
                    None
                }
            },
            _ => None,
        };
        Self {
            settings,
            url_with_auth,
        }
    }

    /// 给 HTTP 客户端装上代理。
    pub fn apply(&self, builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
        match (self.settings.mode, &self.url_with_auth) {
            (ProxyMode::Direct, _) => builder.no_proxy(),
            (ProxyMode::Custom, Some(url)) => match reqwest::Proxy::all(url) {
                Ok(proxy) => builder.proxy(
                    proxy.no_proxy(reqwest::NoProxy::from_string(&bypass_list(&self.settings))),
                ),
                Err(error) => {
                    tracing::warn!(%error, "代理地址装不上，按跟随系统处理");
                    builder
                }
            },
            // 跟随系统。不交给 reqwest 自己读：它在 macOS 上不看系统设置里的「忽略这些主机」，
            // 也不放过 localhost，本机的 Ollama、局域网的 NAS 都会被送进代理。
            _ => {
                let system = hyper_util::client::proxy::matcher::Matcher::from_system();
                builder.proxy(reqwest::Proxy::custom(move |url| {
                    system_route(&system, url)
                }))
            }
        }
    }

    /// 给应用内自动更新的客户端装上代理。规则和 [`Self::apply`] 一样，单写一份是因为
    /// 更新插件用的是 reqwest 0.13，和这里的 0.12 不是同一个类型。
    #[cfg(desktop)]
    pub fn apply_to_updater(
        &self,
        builder: rmcp_reqwest::ClientBuilder,
    ) -> rmcp_reqwest::ClientBuilder {
        match (self.settings.mode, &self.url_with_auth) {
            (ProxyMode::Direct, _) => builder.no_proxy(),
            (ProxyMode::Custom, Some(url)) => match rmcp_reqwest::Proxy::all(url) {
                Ok(proxy) => builder.proxy(proxy.no_proxy(rmcp_reqwest::NoProxy::from_string(
                    &bypass_list(&self.settings),
                ))),
                Err(error) => {
                    tracing::warn!(%error, "代理地址装不上，按跟随系统处理");
                    builder
                }
            },
            _ => {
                let system = hyper_util::client::proxy::matcher::Matcher::from_system();
                builder.proxy(rmcp_reqwest::Proxy::custom(move |url| {
                    system_route(&system, url)
                }))
            }
        }
    }

    /// 这个链接直连还是走自定义代理（跟随系统时回 `None`：交给对方自己判断）。
    fn route(&self, url: &str) -> Option<Route> {
        match (self.settings.mode, &self.url_with_auth) {
            (ProxyMode::Direct, _) => Some(Route::Direct),
            (ProxyMode::Custom, Some(proxy)) => {
                let host = Url::parse(url)
                    .ok()
                    .and_then(|u| u.host_str().map(str::to_string));
                match host {
                    Some(host) if bypasses(&self.settings, &host) => Some(Route::Direct),
                    _ => Some(Route::Proxy(proxy.clone())),
                }
            }
            _ => None,
        }
    }

    /// 给 yt-dlp 的代理参数：直连是 `--proxy ""`（yt-dlp 的写法），走代理是 `--proxy 地址`，
    /// 跟随系统不加（yt-dlp 自己读系统代理和环境变量）。
    pub fn ytdlp_args(&self, url: &str) -> Vec<String> {
        match self.route(url) {
            Some(Route::Direct) => vec!["--proxy".into(), String::new()],
            Some(Route::Proxy(proxy)) => vec!["--proxy".into(), proxy],
            None => Vec::new(),
        }
    }
}

enum Route {
    Direct,
    Proxy(String),
}

/// 跟随系统时这个地址走哪个代理：本机和局域网一律直连，其余问系统设置和环境变量。
/// 回的地址带上系统设置里的用户名密码（reqwest 从地址里取）。
fn system_route(system: &hyper_util::client::proxy::matcher::Matcher, url: &Url) -> Option<Url> {
    if is_local_host(url.host_str()?) {
        return None;
    }
    let uri: http::Uri = url.as_str().parse().ok()?;
    let hit = system.intercept(&uri)?;
    let mut proxy = Url::parse(&hit.uri().to_string()).ok()?;
    let auth = hit
        .raw_auth()
        .map(|(user, pass)| (user.to_string(), pass.to_string()))
        .or_else(|| {
            hit.basic_auth()
                .and_then(|value| decode_basic(value.to_str().ok()?))
        });
    if let Some((user, pass)) = auth {
        let _ = proxy.set_username(&user);
        let _ = proxy.set_password(Some(&pass));
    }
    Some(proxy)
}

fn decode_basic(header: &str) -> Option<(String, String)> {
    use base64::Engine as _;
    let encoded = header.strip_prefix("Basic ")?;
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .ok()?;
    let text = String::from_utf8(decoded).ok()?;
    let (user, pass) = text.split_once(':')?;
    Some((user.to_string(), pass.to_string()))
}

/// 本机和局域网地址（[`LOCAL_DIRECT`]）。
pub fn is_local_host(host: &str) -> bool {
    let local_only = ProxySettings {
        domestic_direct: false,
        ..ProxySettings::default()
    };
    bypasses(&local_only, host)
}

static ACTIVE: RwLock<Option<ActiveProxy>> = RwLock::new(None);

/// 现在生效的代理（启动时 [`load`] 之前是跟随系统）。
pub fn active() -> ActiveProxy {
    ACTIVE
        .read()
        .ok()
        .and_then(|guard| guard.clone())
        .unwrap_or_default()
}

fn set_active(proxy: ActiveProxy) {
    if let Ok(mut guard) = ACTIVE.write() {
        *guard = Some(proxy);
    }
}

/// 按当前代理设置起一个 HTTP 客户端构造器。连外网的客户端都从这里起。
pub fn client_builder() -> reqwest::ClientBuilder {
    active().apply(reqwest::Client::builder())
}

/// 按当前代理设置的默认客户端（替代 `reqwest::Client::new()`）。
pub fn client() -> reqwest::Client {
    client_builder().build().unwrap_or_default()
}

/// yt-dlp 访问这个链接时要加的代理参数。
pub fn ytdlp_args(url: &str) -> Vec<String> {
    active().ytdlp_args(url)
}

/// 读存着的代理设置；没存过或读不出来就是默认（跟随系统）。
pub async fn read_settings(db: &Db) -> AppResult<ProxySettings> {
    let raw = crate::commands::settings::get_setting(db, SETTING).await?;
    Ok(raw
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default())
}

/// 启动时、保存后：把库里的设置装成生效的代理。
pub async fn load(db: &Db) -> AppResult<()> {
    let settings = read_settings(db).await?;
    let password = if settings.mode == ProxyMode::Custom {
        crate::llm::keychain::get_secret(db, PASSWORD_SECRET).await?
    } else {
        None
    };
    set_active(ActiveProxy::new(settings, password.as_deref()));
    Ok(())
}

/// 校验代理地址：协议只认 http / https / socks5 / socks5h，要有主机和端口，不带路径。
pub fn parse_proxy_url(raw: &str) -> Result<Url, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("还没填代理地址".into());
    }
    // 只写了「127.0.0.1:7890」也认，当成 http。
    let with_scheme = if raw.contains("://") {
        raw.to_string()
    } else {
        format!("http://{raw}")
    };
    let url = Url::parse(&with_scheme).map_err(|_| format!("看不懂这个地址：{raw}"))?;
    if !matches!(url.scheme(), "http" | "https" | "socks5" | "socks5h") {
        return Err(format!(
            "不支持 {}:// 代理，只认 http、https、socks5、socks5h",
            url.scheme()
        ));
    }
    if url.host_str().is_none_or(str::is_empty) {
        return Err("地址里没有主机名".into());
    }
    if url.port().is_none() {
        return Err("要写端口，比如 http://127.0.0.1:7890".into());
    }
    if url.path() != "/" && !url.path().is_empty() || url.query().is_some() {
        return Err("代理地址只写到端口为止，不带路径".into());
    }
    Ok(url)
}

/// 地址里带了密码就拆出来（密码存钥匙串，设置里只留用户名）。回（不带密码的地址, 密码）。
pub fn split_password(url: &Url) -> (String, Option<String>) {
    let password = url.password().map(percent_decode).filter(|p| !p.is_empty());
    let mut bare = url.clone();
    let _ = bare.set_password(None);
    (bare.to_string().trim_end_matches('/').to_string(), password)
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
            if let Ok(byte) = u8::from_str_radix(hex, 16) {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 用户另写的不走代理地址：逗号、空白、换行、中文逗号都算分隔。
pub fn bypass_entries(raw: &str) -> Vec<String> {
    raw.split(|c: char| c == ',' || c == '，' || c == '、' || c.is_whitespace())
        .map(|one| one.trim().trim_start_matches("*.").trim_start_matches('.'))
        .map(|one| {
            one.trim_start_matches("http://")
                .trim_start_matches("https://")
                .trim_end_matches('/')
        })
        .filter(|one| !one.is_empty())
        .map(str::to_lowercase)
        .collect()
}

/// 自定义代理时不走代理的完整清单（reqwest `NoProxy` 的逗号写法）。
pub fn bypass_list(settings: &ProxySettings) -> String {
    let mut list: Vec<String> = LOCAL_DIRECT.iter().map(|s| s.to_string()).collect();
    if settings.domestic_direct {
        list.extend(DOMESTIC_DIRECT.iter().map(|s| s.to_string()));
    }
    list.extend(bypass_entries(&settings.bypass));
    list.join(",")
}

/// 这个主机在不在不走代理的清单里（规则和 reqwest 的 `NoProxy` 一样：域名含子域名，
/// IP 按地址或网段）。
pub fn bypasses(settings: &ProxySettings, host: &str) -> bool {
    let host = host.trim_matches(|c| c == '[' || c == ']').to_lowercase();
    let list = bypass_list(settings);
    let entries = list.split(',');
    if let Ok(ip) = host.parse::<IpAddr>() {
        return entries.into_iter().any(|entry| {
            entry
                .parse::<ipnet::IpNet>()
                .map(|net| net.contains(&ip))
                .or_else(|_| entry.parse::<IpAddr>().map(|one| one == ip))
                .unwrap_or(false)
        });
    }
    entries.into_iter().any(|entry| {
        let entry = entry.trim_start_matches('.');
        !entry.is_empty()
            && entry.parse::<ipnet::IpNet>().is_err()
            && (host == entry || host.ends_with(&format!(".{entry}")))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn custom(url: &str) -> ProxySettings {
        ProxySettings {
            mode: ProxyMode::Custom,
            url: url.into(),
            ..ProxySettings::default()
        }
    }

    #[test]
    fn proxy_urls_need_a_known_scheme_and_a_port() {
        assert_eq!(
            parse_proxy_url("127.0.0.1:7890").unwrap().as_str(),
            "http://127.0.0.1:7890/"
        );
        assert!(parse_proxy_url("socks5://127.0.0.1:7891").is_ok());
        assert!(parse_proxy_url("socks5h://proxy.lan:1080").is_ok());
        assert!(parse_proxy_url("https://proxy.example.com:8443").is_ok());
        assert!(parse_proxy_url("").unwrap_err().contains("还没填"));
        assert!(parse_proxy_url("ftp://x:21").unwrap_err().contains("ftp"));
        assert!(parse_proxy_url("http://127.0.0.1")
            .unwrap_err()
            .contains("端口"));
        assert!(parse_proxy_url("http://127.0.0.1:7890/v1")
            .unwrap_err()
            .contains("路径"));
    }

    #[test]
    fn a_password_in_the_url_is_split_out_for_the_keychain() {
        let url = parse_proxy_url("http://me:p%40ss@10.1.2.3:3128").unwrap();
        let (bare, password) = split_password(&url);
        assert_eq!(bare, "http://me@10.1.2.3:3128");
        assert_eq!(password.as_deref(), Some("p@ss"));
        let url = parse_proxy_url("http://10.1.2.3:3128").unwrap();
        assert_eq!(split_password(&url), ("http://10.1.2.3:3128".into(), None));
    }

    #[test]
    fn the_password_goes_back_in_only_when_there_is_a_user() {
        let with_user = ActiveProxy::new(custom("http://me@10.1.2.3:3128"), Some("secret"));
        assert_eq!(
            with_user.ytdlp_args("https://www.youtube.com/watch?v=x"),
            vec!["--proxy", "http://me:secret@10.1.2.3:3128"]
        );
        let no_user = ActiveProxy::new(custom("http://10.1.2.3:3128"), Some("secret"));
        assert_eq!(
            no_user.ytdlp_args("https://www.youtube.com/watch?v=x"),
            vec!["--proxy", "http://10.1.2.3:3128"]
        );
    }

    #[test]
    fn local_and_domestic_hosts_go_direct() {
        let settings = custom("http://127.0.0.1:7890");
        for host in [
            "localhost",
            "127.0.0.1",
            "192.168.1.20",
            "[::1]",
            "nas.local",
            "www.bilibili.com",
            "upos-sz-mirrorcos.bilivideo.com",
            "mooc1.chaoxing.com",
            "api.deepseek.com",
            "dashscope.aliyuncs.com",
        ] {
            assert!(bypasses(&settings, host), "{host} should go direct");
        }
        for host in [
            "api.openai.com",
            "www.youtube.com",
            "8.8.8.8",
            "notbilibili.com",
            "bilibili.com.example.org",
        ] {
            assert!(!bypasses(&settings, host), "{host} should use the proxy");
        }
        let all_through = ProxySettings {
            domestic_direct: false,
            ..settings
        };
        assert!(!bypasses(&all_through, "www.bilibili.com"));
        assert!(bypasses(&all_through, "localhost"));
    }

    #[test]
    fn extra_bypass_entries_take_domains_ips_and_networks() {
        assert_eq!(
            bypass_entries(
                "example.com, *.corp.lan，10.8.0.0/16\nhttps://wiki.school.edu/ 、 1.2.3.4"
            ),
            vec![
                "example.com",
                "corp.lan",
                "10.8.0.0/16",
                "wiki.school.edu",
                "1.2.3.4"
            ]
        );
        let settings = ProxySettings {
            bypass: "corp.lan 203.0.113.0/24 1.2.3.4".into(),
            ..custom("http://127.0.0.1:7890")
        };
        assert!(bypasses(&settings, "git.corp.lan"));
        assert!(bypasses(&settings, "203.0.113.9"));
        assert!(bypasses(&settings, "1.2.3.4"));
        assert!(!bypasses(&settings, "203.0.114.1"));
        assert!(!bypasses(&settings, "1.2.3.5"));
    }

    #[test]
    fn ytdlp_gets_an_explicit_route_except_when_following_the_system() {
        let system = ActiveProxy::new(ProxySettings::default(), None);
        assert!(system
            .ytdlp_args("https://www.youtube.com/watch?v=x")
            .is_empty());

        let direct = ActiveProxy::new(
            ProxySettings {
                mode: ProxyMode::Direct,
                ..ProxySettings::default()
            },
            None,
        );
        assert_eq!(
            direct.ytdlp_args("https://www.youtube.com/watch?v=x"),
            vec!["--proxy", ""]
        );

        let custom = ActiveProxy::new(custom("socks5://127.0.0.1:7891"), None);
        assert_eq!(
            custom.ytdlp_args("https://www.youtube.com/watch?v=x"),
            vec!["--proxy", "socks5://127.0.0.1:7891"]
        );
        assert_eq!(
            custom.ytdlp_args("https://www.bilibili.com/video/BV1xx411c7mD"),
            vec!["--proxy", ""]
        );
    }

    #[test]
    fn a_bad_saved_url_falls_back_to_the_system_proxy() {
        let broken = ActiveProxy::new(custom("ftp://nope"), None);
        assert!(broken.ytdlp_args("https://www.youtube.com/").is_empty());
        // 装客户端也不出错。
        assert!(broken.apply(reqwest::Client::builder()).build().is_ok());
    }

    #[test]
    fn clients_build_in_every_mode() {
        for settings in [
            ProxySettings::default(),
            ProxySettings {
                mode: ProxyMode::Direct,
                ..ProxySettings::default()
            },
            custom("http://127.0.0.1:7890"),
            custom("socks5h://127.0.0.1:7891"),
        ] {
            let proxy = ActiveProxy::new(settings, None);
            assert!(proxy.apply(reqwest::Client::builder()).build().is_ok());
        }
    }

    #[test]
    fn following_the_system_still_keeps_local_hosts_direct() {
        let system = hyper_util::client::proxy::matcher::Matcher::builder()
            .all("http://me:pw@proxy.example:3128")
            .build();
        let route = |url: &str| system_route(&system, &Url::parse(url).unwrap());
        assert_eq!(
            route("https://api.openai.com/v1").map(|u| u.to_string()),
            Some("http://me:pw@proxy.example:3128/".into())
        );
        for local in [
            "http://localhost:11434/api",
            "http://127.0.0.1:8080/",
            "https://192.168.1.5:5006/dav",
            "http://nas.local/",
            "http://[::1]:9000/",
        ] {
            assert_eq!(route(local), None, "{local} should go direct");
        }
        let socks = hyper_util::client::proxy::matcher::Matcher::builder()
            .all("socks5h://u:p@127.0.0.1:7891")
            .build();
        assert_eq!(
            system_route(&socks, &Url::parse("https://www.youtube.com/").unwrap())
                .map(|u| u.to_string()),
            Some("socks5h://u:p@127.0.0.1:7891/".into())
        );
    }

    #[test]
    fn old_or_partial_settings_read_with_defaults() {
        let parsed: ProxySettings = serde_json::from_str(r#"{"mode":"custom"}"#).unwrap();
        assert_eq!(parsed.mode, ProxyMode::Custom);
        assert!(parsed.domestic_direct);
        assert_eq!(parsed.url, "");
    }

    /// 应用内自动更新也走自定义代理：请求真的到了代理那里（以前插件不认这份设置）。
    #[cfg(desktop)]
    #[tokio::test]
    async fn the_updater_client_goes_through_the_custom_proxy() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let proxy = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buffer = vec![0u8; 4096];
            let read = socket.read(&mut buffer).await.unwrap();
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await
                .unwrap();
            String::from_utf8_lossy(&buffer[..read]).into_owned()
        });
        let _ = rustls::crypto::ring::default_provider().install_default();
        let active = ActiveProxy::new(custom(&format!("http://127.0.0.1:{port}")), None);
        let client = active
            .apply_to_updater(rmcp_reqwest::Client::builder())
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .unwrap();
        let body = client
            .get("http://updates.example.com/latest.json")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(body, "ok");
        assert!(proxy
            .await
            .unwrap()
            .starts_with("GET http://updates.example.com/latest.json"));
    }
}
