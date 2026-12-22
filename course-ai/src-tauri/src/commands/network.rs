//! 设置 → 网络：代理的读、存、试。生效逻辑在 [`crate::net_proxy`]。

use crate::commands::courses::AppState;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::net_proxy::{
    parse_proxy_url, split_password, ActiveProxy, ProxyMode, ProxySettings, DOMESTIC_DIRECT,
    PASSWORD_SECRET, SETTING,
};
use serde::Serialize;
use std::time::{Duration, Instant};
use tauri::State;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ProxyView {
    pub settings: ProxySettings,
    /// 钥匙串里有代理密码（只回有没有，不回读）。
    pub has_password: bool,
    /// 「国内站点直连」包括哪些域名，设置页的说明里列出来。
    pub domestic: Vec<&'static str>,
}

async fn view(db: &Db) -> AppResult<ProxyView> {
    Ok(ProxyView {
        settings: crate::net_proxy::read_settings(db).await?,
        has_password: crate::llm::keychain::has_secret_or_legacy(db, PASSWORD_SECRET).await?,
        domestic: DOMESTIC_DIRECT.to_vec(),
    })
}

#[tauri::command]
pub async fn cmd_network_proxy_get(state: State<'_, AppState>) -> AppResult<ProxyView> {
    view(&state.db).await
}

/// 规整要存的设置：自定义时校验地址，地址里的密码拆出来。回（规整后的设置, 地址里带的密码）。
fn normalize(mut settings: ProxySettings) -> AppResult<(ProxySettings, Option<String>)> {
    settings.url = settings.url.trim().to_string();
    settings.bypass = settings.bypass.trim().to_string();
    let mut password = None;
    match parse_proxy_url(&settings.url) {
        Ok(url) => {
            let (bare, in_url) = split_password(&url);
            settings.url = bare;
            password = in_url;
        }
        // 只有用得上的时候才拦；没选自定义时留着没填完的地址也无妨。
        Err(message) if settings.mode == ProxyMode::Custom => {
            return Err(AppError::Config(message));
        }
        Err(_) => {}
    }
    Ok((settings, password))
}

fn has_user(settings: &ProxySettings) -> bool {
    parse_proxy_url(&settings.url).is_ok_and(|url| !url.username().is_empty())
}

/// 存代理设置并马上生效。`password`：不传 = 不动钥匙串里的，空串 = 删掉，其它 = 换成它；
/// 地址里写了密码时以地址里的为准。地址里没有用户名时密码没用，一并删掉。
#[tauri::command]
pub async fn cmd_network_proxy_save(
    state: State<'_, AppState>,
    settings: ProxySettings,
    password: Option<String>,
) -> AppResult<ProxyView> {
    persist(&state.db, settings, password).await?;
    crate::net_proxy::load(&state.db).await?;
    view(&state.db).await
}

/// 钥匙串里的代理密码要怎么改。
#[derive(Debug, Clone, PartialEq, Eq)]
enum PasswordChange {
    Keep,
    Clear,
    Set(String),
}

/// 规整要存的设置，算出密码怎么改（纯函数，不碰钥匙串）。
fn plan(
    settings: ProxySettings,
    password: Option<String>,
) -> AppResult<(ProxySettings, PasswordChange)> {
    let (settings, in_url) = normalize(settings)?;
    let change = if !has_user(&settings) {
        PasswordChange::Clear
    } else {
        match in_url.or(password) {
            Some(value) if value.is_empty() => PasswordChange::Clear,
            Some(value) => PasswordChange::Set(value),
            None => PasswordChange::Keep,
        }
    };
    Ok((settings, change))
}

async fn persist(db: &Db, settings: ProxySettings, password: Option<String>) -> AppResult<()> {
    let (settings, change) = plan(settings, password)?;
    match change {
        PasswordChange::Keep => {}
        PasswordChange::Clear => {
            crate::llm::keychain::delete_named_secret(db, PASSWORD_SECRET).await?
        }
        PasswordChange::Set(value) => {
            crate::llm::keychain::set_secret(db, PASSWORD_SECRET, &value).await?
        }
    }
    crate::commands::settings::set_setting(db, SETTING, &serde_json::to_string(&settings)?).await
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ProbeTarget {
    /// 境外网站（Google 的 204 探测地址）。
    Overseas,
    /// B 站接口。
    Bilibili,
    /// 用户配的大模型地址。
    Llm,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ProbeFailure {
    Timeout,
    /// 代理本身连不上、拒绝或要登录。
    Proxy,
    Connect,
    Tls,
    Other,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ProxyProbe {
    pub target: ProbeTarget,
    /// 大模型配置的名字（其它目标为空）。
    pub name: String,
    pub host: String,
    /// 这个地址按设置直连（不走代理）。
    pub direct: bool,
    pub ok: bool,
    pub ms: Option<u64>,
    /// 连上了时对方回的 HTTP 状态（401、404 也算连得上）。
    pub status: Option<u16>,
    pub failure: Option<ProbeFailure>,
    pub detail: Option<String>,
}

const PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const OVERSEAS_PROBE: &str = "https://www.gstatic.com/generate_204";
const BILIBILI_PROBE: &str = "https://api.bilibili.com/x/web-interface/nav";
const MAX_LLM_PROBES: usize = 3;

/// 用表单里（还没存）的设置试连几个地址：境外网站、B 站、配过的大模型（最多三个，本机的不试）。
#[tauri::command]
pub async fn cmd_network_proxy_test(
    state: State<'_, AppState>,
    settings: ProxySettings,
    password: Option<String>,
) -> AppResult<Vec<ProxyProbe>> {
    let db = &state.db;
    let (settings, in_url) = normalize(settings)?;
    let password = match in_url.or(password).filter(|p| !p.is_empty()) {
        Some(password) => Some(password),
        None => crate::llm::keychain::get_secret(db, PASSWORD_SECRET).await?,
    };
    let proxy = ActiveProxy::new(settings, password.as_deref());
    let client = proxy
        .apply(reqwest::Client::builder())
        .timeout(PROBE_TIMEOUT)
        .connect_timeout(PROBE_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| AppError::Config(format!("代理装不上：{error}")))?;

    let mut targets = vec![
        (
            ProbeTarget::Overseas,
            String::new(),
            OVERSEAS_PROBE.to_string(),
        ),
        (
            ProbeTarget::Bilibili,
            String::new(),
            BILIBILI_PROBE.to_string(),
        ),
    ];
    targets.extend(llm_targets(db).await);
    let probes = targets.into_iter().map(|(target, name, url)| {
        let client = client.clone();
        let proxy = proxy.clone();
        async move { probe(&client, &proxy, target, name, &url).await }
    });
    Ok(futures_util::future::join_all(probes).await)
}

/// 配过的大模型地址，按主机去重，本机和局域网的不试。
async fn llm_targets(db: &Db) -> Vec<(ProbeTarget, String, String)> {
    let raw = crate::commands::settings::get_setting(db, "llm_profiles")
        .await
        .ok()
        .flatten();
    let profiles = crate::llm::profiles::parse_profiles(raw.as_deref()).unwrap_or_default();
    let mut seen = Vec::new();
    let mut out = Vec::new();
    for profile in profiles {
        let Some(host) = reqwest::Url::parse(profile.base_url.trim())
            .ok()
            .and_then(|url| url.host_str().map(str::to_lowercase))
        else {
            continue;
        };
        if seen.contains(&host) || crate::net_proxy::is_local_host(&host) {
            continue;
        }
        seen.push(host);
        out.push((ProbeTarget::Llm, profile.name, profile.base_url));
        if out.len() == MAX_LLM_PROBES {
            break;
        }
    }
    out
}

async fn probe(
    client: &reqwest::Client,
    proxy: &ActiveProxy,
    target: ProbeTarget,
    name: String,
    url: &str,
) -> ProxyProbe {
    let host = reqwest::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_default();
    let direct = match proxy.settings.mode {
        ProxyMode::Direct => true,
        ProxyMode::Custom => crate::net_proxy::bypasses(&proxy.settings, &host),
        ProxyMode::System => false,
    };
    let started = Instant::now();
    let result = client.get(url).send().await;
    let ms = started.elapsed().as_millis() as u64;
    match result {
        Ok(response) => ProxyProbe {
            target,
            name,
            host,
            direct,
            ok: true,
            ms: Some(ms),
            status: Some(response.status().as_u16()),
            failure: None,
            detail: None,
        },
        Err(error) => {
            let detail = error_chain(&error);
            ProxyProbe {
                target,
                name,
                host,
                direct,
                ok: false,
                ms: None,
                status: None,
                failure: Some(classify(&error, &detail)),
                detail: Some(detail),
            }
        }
    }
}

fn error_chain(error: &reqwest::Error) -> String {
    let mut parts = vec![error.to_string()];
    let mut source = std::error::Error::source(error);
    while let Some(inner) = source {
        let text = inner.to_string();
        if !parts.iter().any(|one| one.contains(&text)) {
            parts.push(text);
        }
        source = inner.source();
    }
    parts.join("：")
}

fn classify(error: &reqwest::Error, detail: &str) -> ProbeFailure {
    let lower = detail.to_lowercase();
    if error.is_timeout() || lower.contains("timed out") {
        ProbeFailure::Timeout
    } else if lower.contains("proxy") || lower.contains("socks") || lower.contains("tunnel") {
        ProbeFailure::Proxy
    } else if lower.contains("certificate") || lower.contains("tls") || lower.contains("handshake")
    {
        ProbeFailure::Tls
    } else if error.is_connect() {
        ProbeFailure::Connect
    } else {
        ProbeFailure::Other
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    async fn db() -> (tempfile::TempDir, Db) {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        (dir, db)
    }

    // 这里只测纯函数：真去存会读写系统钥匙串，在开发机上跑测试会动到真的代理密码。

    fn custom(url: &str) -> ProxySettings {
        ProxySettings {
            mode: ProxyMode::Custom,
            url: url.into(),
            ..ProxySettings::default()
        }
    }

    #[test]
    fn a_bad_custom_address_is_refused_but_a_leftover_one_is_kept() {
        let refused = plan(custom("127.0.0.1"), None).unwrap_err();
        assert!(refused.to_string().contains("端口"));
        // 不选自定义时，没填完的地址照样存着，下次切回来还在。
        let (kept, _) = plan(
            ProxySettings {
                mode: ProxyMode::System,
                url: "127.0.0.1".into(),
                ..ProxySettings::default()
            },
            None,
        )
        .unwrap();
        assert_eq!(kept.url, "127.0.0.1");
        assert_eq!(kept.mode, ProxyMode::System);
    }

    #[test]
    fn the_password_is_split_out_of_the_address_into_the_keychain() {
        let (saved, change) = plan(
            ProxySettings {
                bypass: " corp.lan ".into(),
                ..custom(" http://me:hunter2@10.0.0.2:3128 ")
            },
            None,
        )
        .unwrap();
        assert_eq!(saved.url, "http://me@10.0.0.2:3128");
        assert_eq!(saved.bypass, "corp.lan");
        assert!(!serde_json::to_string(&saved).unwrap().contains("hunter2"));
        assert_eq!(change, PasswordChange::Set("hunter2".into()));

        // 表单里单独填的密码；不填就不动；清空就删。
        let with_user = || custom("http://me@10.0.0.2:3128");
        assert_eq!(
            plan(with_user(), Some("pw".into())).unwrap().1,
            PasswordChange::Set("pw".into())
        );
        assert_eq!(plan(with_user(), None).unwrap().1, PasswordChange::Keep);
        assert_eq!(
            plan(with_user(), Some(String::new())).unwrap().1,
            PasswordChange::Clear
        );
        // 去掉用户名，密码也没用了，一并删掉。
        assert_eq!(
            plan(custom("http://10.0.0.2:3128"), Some("pw".into()))
                .unwrap()
                .1,
            PasswordChange::Clear
        );
    }

    #[tokio::test]
    async fn llm_probe_targets_skip_local_servers_and_repeat_hosts() {
        let (_dir, db) = db().await;
        let profiles = serde_json::json!([
            {"id": "a", "name": "本机", "kind": "ollama", "base_url": "http://localhost:11434", "model": "q"},
            {"id": "b", "name": "DeepSeek", "kind": "openai", "base_url": "https://api.deepseek.com", "model": "d"},
            {"id": "c", "name": "DeepSeek 推理", "kind": "openai", "base_url": "https://api.deepseek.com/v1", "model": "r"},
            {"id": "d", "name": "NAS", "kind": "openai", "base_url": "http://192.168.1.9:8000/v1", "model": "x"}
        ]);
        crate::commands::settings::set_setting(&db, "llm_profiles", &profiles.to_string())
            .await
            .unwrap();
        let targets = llm_targets(&db).await;
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].1, "DeepSeek");
    }
}
