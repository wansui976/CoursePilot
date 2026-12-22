//! 模型列表：按协议拉取 → 合并内置目录 → 缓存到 settings。
//!
//! 缓存的意义不只是省一次请求：很多兼容端点的 `/models` 要 1–3 秒，设置页一打开就卡住；
//! 而模型清单一天里几乎不变。缓存 24 小时，手动点「刷新」可以绕过。

use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::commands::settings::{get_setting, set_setting};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::catalog;
use crate::llm::keychain;
use crate::llm::profiles::{LlmProfile, ProviderKind};

const CACHE_PREFIX: &str = "llm_models_cache:";
/// 模型清单一天内基本不变；手动刷新始终生效。
const CACHE_TTL_MS: i64 = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ModelCapabilities {
    pub vision: bool,
    pub tools: bool,
    pub json: bool,
    pub reasoning: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ModelInfo {
    pub id: String,
    #[cfg_attr(test, ts(optional = nullable))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[cfg_attr(test, ts(optional = nullable))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u32>,
    #[cfg_attr(test, ts(optional = nullable))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u32>,
    /// USD / 1M tokens（参考价）。
    #[cfg_attr(test, ts(optional = nullable))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_price: Option<f64>,
    #[cfg_attr(test, ts(optional = nullable))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_price: Option<f64>,
    /// 按积分计费的服务（WorkBuddy）给的倍率，只用来比贵贱。
    #[cfg_attr(test, ts(optional = nullable))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credit_multiplier: Option<f64>,
    #[serde(default)]
    pub capabilities: ModelCapabilities,
    /// 元数据从哪来：`provider`（接口自带）/ `catalog`（内置目录）/ `provider+catalog`。
    pub source: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ModelList {
    pub models: Vec<ModelInfo>,
    pub cached: bool,
    pub fetched_at: i64,
    pub source: String,
    #[cfg_attr(test, ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct Provided {
    id: String,
    display_name: Option<String>,
    context: Option<u32>,
    max_output: Option<u32>,
    input: Option<f64>,
    output: Option<f64>,
    capabilities: Option<ModelCapabilities>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedModels {
    fingerprint: String,
    fetched_at: i64,
    models: Vec<ModelInfo>,
    #[serde(default)]
    note: Option<String>,
}

fn fingerprint(profile: &LlmProfile) -> String {
    // deployment 也算进去：Azure 改 deployment 后清单（或那个手填部署名的提示）会变，
    // 漏掉它就会继续拿旧缓存，设置页看起来像没改成功。
    format!(
        "{:?}|{}|{:?}|{:?}|{:?}",
        profile.kind,
        profile.base_url.trim(),
        profile.api_version,
        profile.models_path,
        profile.deployment
    )
}

fn client() -> AppResult<reqwest::Client> {
    crate::net_proxy::client_builder()
        .timeout(FETCH_TIMEOUT)
        .connect_timeout(Duration::from_secs(10))
        .build()
        .map_err(|error| AppError::Other(format!("创建 HTTP 客户端失败：{error}")))
}

fn base(profile: &LlmProfile, fallback: &str) -> String {
    let trimmed = profile.base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        fallback.trim_end_matches('/').to_string()
    } else {
        trimmed.to_string()
    }
}

fn join(base: &str, path: &str) -> String {
    format!(
        "{}/{}",
        base.trim_end_matches('/'),
        path.trim_start_matches('/')
    )
}

/// 列模型地址：允许填完整 URL（例如各家网关的自定义路径），否则拼在 base 后面。
fn resolve_endpoint(base: &str, path: Option<&str>, fallback: impl FnOnce() -> String) -> String {
    match path {
        Some(path) if path.starts_with("http://") || path.starts_with("https://") => {
            path.to_string()
        }
        Some(path) => join(base, path),
        None => fallback(),
    }
}

fn http_error(protocol: &str, status: reqwest::StatusCode, body: &str) -> AppError {
    let snippet: String = body.chars().take(400).collect();
    let kind = if status == reqwest::StatusCode::UNAUTHORIZED
        || status == reqwest::StatusCode::FORBIDDEN
    {
        "鉴权失败（API Key 不对，或这把 Key 没有权限）"
    } else if status == reqwest::StatusCode::NOT_FOUND {
        "接口不存在（检查 Base URL / 协议是否选对）"
    } else {
        "请求失败"
    };
    AppError::Other(format!(
        "{protocol} 获取模型列表{kind}（HTTP {status}）：{snippet}"
    ))
}

/// 拉取模型列表（或用缓存）。`api_key` 是设置页里刚输入、还没保存的 Key。
pub async fn list(
    db: &Db,
    profile: &LlmProfile,
    api_key: Option<String>,
    refresh: bool,
) -> AppResult<ModelList> {
    let cache_key = format!("{CACHE_PREFIX}{}", profile.id);
    let print = fingerprint(profile);
    if !refresh {
        if let Some(cached) = read_cache(db, &cache_key, &print).await? {
            return Ok(ModelList {
                models: cached.models,
                cached: true,
                fetched_at: cached.fetched_at,
                source: "cache".into(),
                note: cached.note,
            });
        }
    }

    // 本机小模型：就是内置的两档，不联网。
    if crate::llm::local::is_local_profile(profile) {
        return Ok(ModelList {
            models: crate::llm::local::MODELS
                .iter()
                .map(|model| ModelInfo {
                    id: model.id.to_string(),
                    display_name: Some(model.display_name.to_string()),
                    context_window: Some(crate::llm::local::CONTEXT_TOKENS as u32),
                    max_output_tokens: None,
                    input_price: None,
                    output_price: None,
                    credit_multiplier: None,
                    capabilities: ModelCapabilities::default(),
                    source: "local".into(),
                })
                .collect(),
            cached: false,
            fetched_at: chrono::Utc::now().timestamp_millis(),
            source: "local".into(),
            note: None,
        });
    }
    // ChatGPT 套餐的目录是账号能用的模型（`models[].slug`），不是 API 的 /models，也没有美元价。
    if crate::llm::chatgpt::is_chatgpt_profile(profile) {
        let models = crate::llm::chatgpt::list_models(db).await?;
        return finish_listing(db, &cache_key, print, models, None).await;
    }
    // WorkBuddy 不按 OpenAI 的 /models 列，也不配目录里的美元价（扣的是积分）：走它自己的目录。
    if crate::llm::workbuddy::is_workbuddy_profile(profile) {
        let models = crate::llm::workbuddy::list_models(db).await?;
        return finish_listing(db, &cache_key, print, models, None).await;
    }
    // Qoder 同样走它自己的模型目录（模型 key 是内部名，不能在 /models 里找）。
    if crate::llm::qoder::is_qoder_profile(profile) {
        let models = crate::llm::qoder::list_models(db, profile).await?;
        return finish_listing(db, &cache_key, print, models, None).await;
    }
    // Trae 的模型 id 是客户端配置名（config_name），同样走自己的目录。
    if crate::llm::trae::is_trae_profile(profile) {
        let models = crate::llm::trae::list_models(db, profile).await?;
        return finish_listing(db, &cache_key, print, models, None).await;
    }

    let explicit = api_key
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty());
    // Hugging Face 登录了：用登录的令牌列模型。列模型路径可以写完整网址，带着登录令牌时不认它，
    // 只问 router.huggingface.co 自己的 /models。
    let signed_in_hf =
        if explicit.is_none() && crate::llm::huggingface::is_huggingface_profile(profile) {
            crate::llm::huggingface::access_token(db).await?
        } else {
            None
        };
    let owned;
    let profile = if signed_in_hf.is_some() {
        owned = LlmProfile {
            models_path: None,
            ..profile.clone()
        };
        &owned
    } else {
        profile
    };
    // Key 只在协议真的需要时从钥匙串读。不再「先读出来再判断」：
    // 对 Ollama 这类免 Key 协议，读出来既没必要，也让「草稿 id 撞上已存配置」
    // 多了一条把 Key 取出来的路径。
    let key = match explicit.or(signed_in_hf) {
        Some(key) => Some(key),
        None if profile.requires_key() => keychain::get_api_key(db, &profile.id).await?,
        None => None,
    }
    .filter(|key| !key.is_empty());
    if profile.requires_key() && key.is_none() {
        return Err(AppError::Config(
            "还没有填 API Key；获取模型列表需要先填 Key（Ollama 不需要）".into(),
        ));
    }

    let (provided, note) = fetch(profile, key.as_deref()).await?;
    let models = enrich_all(profile, provided);
    finish_listing(db, &cache_key, print, models, note).await
}

/// 列到的模型写进缓存（空的不写，免得把上次的好结果盖掉），包成应答。
async fn finish_listing(
    db: &Db,
    cache_key: &str,
    print: String,
    models: Vec<ModelInfo>,
    note: Option<String>,
) -> AppResult<ModelList> {
    let fetched_at = chrono::Utc::now().timestamp_millis();
    if !models.is_empty() {
        write_cache(
            db,
            cache_key,
            &CachedModels {
                fingerprint: print,
                fetched_at,
                models: models.clone(),
                note: note.clone(),
            },
        )
        .await?;
    }
    Ok(ModelList {
        models,
        cached: false,
        fetched_at,
        source: "live".into(),
        note,
    })
}

/// 设置页拿「草稿配置」来列模型时，决定真正该用哪份配置发请求。
///
/// 钥匙串里的 Key 属于**已保存**的那份配置。草稿里的 base_url / 协议是前端可改的，
/// 直接拿来用就等于：谁能让 WebView 执行一段脚本，谁就能指定一个地址、借已存的 Key
/// 发一次请求，把 Key 以 Authorization 头的形式送到自己手里。设置页里改错地址后点
/// 「获取模型」也会把旧 Key 发给新主机，同样不该无声发生。
///
/// 规则：
/// - 显式带了 Key：用草稿（Key 是用户刚输入的，发到哪由自己负责）；
/// - 没带 Key 且草稿与已保存配置的连接信息一致：用已保存的配置（请求仍然发往原地址）；
/// - 没带 Key 但连接信息变了：拒绝，要求重新输入 Key；
/// - 草稿本身不需要 Key（Ollama / 显式关掉免 Key）：允许草稿，`list` 也不会去读钥匙串。
pub fn resolve_for_listing(
    draft: &LlmProfile,
    saved: Option<&LlmProfile>,
    has_explicit_key: bool,
) -> AppResult<LlmProfile> {
    if has_explicit_key || !draft.requires_key() {
        return Ok(draft.clone());
    }
    match saved {
        Some(saved) if same_connection(saved, draft) => Ok(saved.clone()),
        Some(_) => Err(AppError::Config(
            "地址或协议已修改：请重新输入 API Key 后再获取模型".into(),
        )),
        None => Ok(draft.clone()),
    }
}

/// 两份配置是否会向同一个地址、按同一种协议发请求。
/// 模型名和展示名不算连接信息：改模型不该逼用户重新输一遍 Key。
pub fn same_connection(a: &LlmProfile, b: &LlmProfile) -> bool {
    let url = |profile: &LlmProfile| profile.base_url.trim().trim_end_matches('/').to_string();
    let opt = |value: &Option<String>| {
        value
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    a.kind == b.kind
        && url(a) == url(b)
        && opt(&a.api_version) == opt(&b.api_version)
        && opt(&a.deployment) == opt(&b.deployment)
        && opt(&a.models_path) == opt(&b.models_path)
}

pub async fn invalidate(db: &Db, profile_id: &str) -> AppResult<()> {
    sqlx::query("DELETE FROM settings WHERE key=?")
        .bind(format!("{CACHE_PREFIX}{profile_id}"))
        .execute(&db.pool)
        .await?;
    Ok(())
}

async fn read_cache(db: &Db, key: &str, print: &str) -> AppResult<Option<CachedModels>> {
    let Some(raw) = get_setting(db, key).await? else {
        return Ok(None);
    };
    let Ok(cached) = serde_json::from_str::<CachedModels>(&raw) else {
        return Ok(None);
    };
    let fresh = chrono::Utc::now().timestamp_millis() - cached.fetched_at < CACHE_TTL_MS;
    Ok((fresh && cached.fingerprint == print).then_some(cached))
}

async fn write_cache(db: &Db, key: &str, cached: &CachedModels) -> AppResult<()> {
    let json = serde_json::to_string(cached)?;
    set_setting(db, key, &json).await
}

/// 按协议拉取。返回接口原始条目 + 一段给界面看的说明。
async fn fetch(
    profile: &LlmProfile,
    key: Option<&str>,
) -> AppResult<(Vec<Provided>, Option<String>)> {
    let http = client()?;
    let (mut models, note) = match profile.kind {
        ProviderKind::Openai if is_aliyun(&profile.base_url) => with_aliyun_known_models(
            fetch_openai(&http, profile, key).await,
            &profile.base_url,
            key,
        )?,
        ProviderKind::Openai => (fetch_openai(&http, profile, key).await?, None),
        ProviderKind::Anthropic => (fetch_anthropic(&http, profile, key).await?, None),
        ProviderKind::Gemini => (fetch_gemini(&http, profile, key).await?, None),
        ProviderKind::Ollama => (fetch_ollama(&http, profile).await?, None),
        ProviderKind::AzureOpenai => fetch_azure(&http, profile, key).await?,
    };
    models.sort_by(|a, b| a.id.cmp(&b.id));
    models.dedup_by(|a, b| a.id == b.id);
    Ok((models, note))
}

// ---------- 阿里云（百炼 / 千问AI平台）----------
//
// 它们的 OpenAI 兼容接口在「列模型」这件事上靠不住：按量的 /models 只列千问自家的模型，
// 百炼上托管的 DeepSeek 不在里面；Token Plan（sk-sp- 开头的 Key）的接口干脆不提供 /models。
// 于是用户明明有 DeepSeek 的额度，在下拉框里却找不到，以为不能用。
// 这里按官方文档补上已知的模型；具体能调哪些以账号 / 套餐为准，模型名也一直可以手填。

/// 百炼上能调的 DeepSeek 模型。来源：百炼「DeepSeek API 参考」与「Token Plan 个人版订阅与权益」
/// （2026-11 核对）。不带日期后缀的 deepseek-v4-flash 只在 Token Plan 团队版和按量里有，也列上。
const ALIYUN_HOSTED_MODELS: &[&str] = &[
    "deepseek-v4.1-flash",
    "deepseek-v4.1-flash-1017",
    "deepseek-v4-pro",
    "deepseek-v4-pro-0813",
    "deepseek-v4-flash-0731",
    "deepseek-v4-flash",
];

/// 接口不给列表时（Token Plan）再补上的千问模型（同一批官方文档里出现的）。
const ALIYUN_QWEN_FALLBACK: &[&str] = &[
    "qwen3.8-max",
    "qwen3.8-flash",
    "qwen3.7-max",
    "qwen3.7-plus",
    "qwen3.6-flash",
];

/// 是不是阿里云的大模型接口：百炼（dashscope / maas.aliyuncs.com）或千问AI平台（qianwenaiapi.com）。
fn is_aliyun(base_url: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(base_url.trim()) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    let under = |domain: &str| host == domain || host.ends_with(&format!(".{domain}"));
    under("dashscope.aliyuncs.com")
        || under("dashscope-intl.aliyuncs.com")
        || under("maas.aliyuncs.com")
        || under("qianwenaiapi.com")
}

fn known_model(id: &str) -> Provided {
    Provided {
        id: id.to_string(),
        display_name: None,
        context: None,
        max_output: None,
        input: None,
        output: None,
        capabilities: None,
    }
}

/// 把接口列出来的模型和已知模型合在一起，并说明补了什么。
/// 接口报鉴权错误时照原样报（Key 不对不该被一份清单掩盖），别的失败（多半是没有 /models）
/// 退回已知清单。
fn with_aliyun_known_models(
    listed: AppResult<Vec<Provided>>,
    base_url: &str,
    key: Option<&str>,
) -> AppResult<(Vec<Provided>, Option<String>)> {
    match listed {
        Ok(mut models) => {
            let missing: Vec<&str> = ALIYUN_HOSTED_MODELS
                .iter()
                .copied()
                .filter(|id| !models.iter().any(|model| model.id == *id))
                .collect();
            if missing.is_empty() {
                return Ok((models, None));
            }
            models.extend(missing.iter().map(|id| known_model(id)));
            Ok((
                models,
                Some("阿里云的模型列表里没有百炼托管的 DeepSeek，已按官方文档补上；能不能调以你的账号或套餐为准。列表里没有的模型也可以直接输入模型名。".into()),
            ))
        }
        Err(error) => {
            let message = error.to_string();
            if message.contains("鉴权失败") {
                let token_plan_key = key.is_some_and(|key| key.trim().starts_with("sk-sp-"));
                if token_plan_key && !base_url.contains("token-plan") {
                    return Err(AppError::Config(
                        "这是 Token Plan 的 Key（sk-sp- 开头），要配 Token Plan 专用地址：百炼是 https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1，千问AI平台是 https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1".into(),
                    ));
                }
                return Err(error);
            }
            let models = ALIYUN_QWEN_FALLBACK
                .iter()
                .chain(ALIYUN_HOSTED_MODELS)
                .map(|id| known_model(id))
                .collect();
            Ok((
                models,
                Some("这个接口不提供模型列表（Token Plan 就是这样），下面是官方文档里列出的模型；能不能调以你的套餐为准，也可以直接输入模型名。".into()),
            ))
        }
    }
}

fn path_override(profile: &LlmProfile) -> Option<String> {
    profile.models_path().map(str::to_string)
}

async fn get_json(
    request: reqwest::RequestBuilder,
    protocol: &str,
) -> AppResult<serde_json::Value> {
    let response = request
        .send()
        .await
        .map_err(|error| AppError::Other(format!("{protocol} 获取模型列表失败：{error}")))?;
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(http_error(protocol, status, &body));
    }
    serde_json::from_str(&body)
        .map_err(|error| AppError::Other(format!("{protocol} 模型列表不是合法 JSON：{error}")))
}

async fn fetch_openai(
    http: &reqwest::Client,
    profile: &LlmProfile,
    key: Option<&str>,
) -> AppResult<Vec<Provided>> {
    let input = if profile.base_url.trim().is_empty() {
        "https://api.openai.com/v1"
    } else {
        profile.base_url.trim()
    };
    let base = crate::llm::openai::normalize_openai_base_url(input);
    let opencode = crate::llm::openai::is_opencode(&base);
    let url = resolve_endpoint(&base, path_override(profile).as_deref(), || {
        if opencode {
            opencode_models_url(&base)
        } else {
            join(&base, "models")
        }
    });
    let mut request = http.get(url);
    if let Some(key) = key {
        request = request.bearer_auth(key);
    }
    let value = get_json(request, "OpenAI 兼容").await?;
    Ok(if opencode {
        parse_opencode_models(&value)
    } else {
        parse_openai_models(&value)
    })
}

/// OpenCode 的对话在 `…/inference/openai/v1`，模型列表却在 `…/inference/v1/models`
/// （Go 是 `…/inference/go/v1/models`）。
fn opencode_models_url(base: &str) -> String {
    let base = base.trim_end_matches('/');
    let root = base
        .strip_suffix("/openai/v1")
        .or_else(|| base.strip_suffix("/v1"))
        .unwrap_or(base);
    format!("{root}/v1/models")
}

/// OpenCode 的列表是 OpenAI 的形状再加 models.dev 的字段：`type`（只留 `chat`）、
/// `limit.context` / `limit.output`、`cost.text.{input,output}.price`（美元 / 百万 token，0 是免费）。
/// 免费模型只能在 OpenCode 自己的客户端里用，从别的应用调会被拒，不列出来。
pub(crate) fn parse_opencode_models(value: &serde_json::Value) -> Vec<Provided> {
    let items = value
        .get("data")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut provided = parse_openai_models(value);
    provided.retain_mut(|model| {
        let Some(item) = items
            .iter()
            .find(|item| item.get("id").and_then(serde_json::Value::as_str) == Some(&model.id))
        else {
            return false;
        };
        if item
            .get("type")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|kind| kind != "chat")
        {
            return false;
        }
        let input = item["cost"]["text"]["input"]["price"].as_f64();
        let output = item["cost"]["text"]["output"]["price"].as_f64();
        if model.id.ends_with("-free") || (input == Some(0.0) && output == Some(0.0)) {
            return false;
        }
        model.context = model.context.or_else(|| u32_of(&item["limit"]["context"]));
        model.max_output = model
            .max_output
            .or_else(|| u32_of(&item["limit"]["output"]));
        model.input = model.input.or(input);
        model.output = model.output.or(output);
        true
    });
    provided
}

async fn fetch_anthropic(
    http: &reqwest::Client,
    profile: &LlmProfile,
    key: Option<&str>,
) -> AppResult<Vec<Provided>> {
    let base = base(profile, "https://api.anthropic.com");
    let base = base
        .trim_end_matches("/messages")
        .trim_end_matches('/')
        .to_string();
    let base = if base.ends_with("/v1") {
        base
    } else {
        format!("{base}/v1")
    };
    let url = resolve_endpoint(&base, path_override(profile).as_deref(), || {
        format!("{base}/models?limit=1000")
    });
    let mut request = http.get(url).header("anthropic-version", "2023-06-01");
    if let Some(key) = key {
        request = request.header("x-api-key", key);
    }
    let value = get_json(request, "Anthropic").await?;
    Ok(parse_anthropic_models(&value))
}

async fn fetch_gemini(
    http: &reqwest::Client,
    profile: &LlmProfile,
    key: Option<&str>,
) -> AppResult<Vec<Provided>> {
    let base = crate::llm::gemini::api_base(&profile.base_url);
    let url = resolve_endpoint(&base, path_override(profile).as_deref(), || {
        format!("{base}/models?pageSize=1000")
    });
    let mut request = http.get(url);
    if let Some(key) = key {
        request = request.header("x-goog-api-key", key);
    }
    let value = get_json(request, "Gemini").await?;
    Ok(parse_gemini_models(&value))
}

async fn fetch_ollama(http: &reqwest::Client, profile: &LlmProfile) -> AppResult<Vec<Provided>> {
    let base = base(profile, "http://127.0.0.1:11434");
    let url = resolve_endpoint(&base, path_override(profile).as_deref(), || {
        join(&base, "api/tags")
    });
    let value = get_json(http.get(url), "Ollama").await?;
    Ok(parse_ollama_models(&value))
}

/// 本机默认地址上的 Ollama 在不在跑、装了哪些模型。没在跑（连不上、超时、不是 Ollama）返回 None。
///
/// 只探 127.0.0.1:11434 这一个默认地址、1.5 秒超时：这是打开设置页时顺手做的检测，
/// 不能让没装 Ollama 的人干等。手机上不探——Ollama 跑在电脑上，手机的本机地址上不会有它。
pub async fn detect_local_ollama() -> Option<Vec<String>> {
    if matches!(std::env::consts::OS, "ios" | "android") {
        return None;
    }
    detect_ollama_at(LOCAL_OLLAMA).await
}

async fn detect_ollama_at(base: &str) -> Option<Vec<String>> {
    let http = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(1500))
        .no_proxy()
        .build()
        .ok()?;
    let value = get_json(http.get(format!("{base}/api/tags")), "Ollama")
        .await
        .ok()?;
    // 不是 Ollama 的服务碰巧占了这个端口：没有 models 数组就当没检测到。
    value.get("models")?.as_array()?;
    Some(
        parse_ollama_models(&value)
            .into_iter()
            .map(|model| model.id)
            .collect(),
    )
}

pub const LOCAL_OLLAMA: &str = "http://127.0.0.1:11434";

async fn fetch_azure(
    http: &reqwest::Client,
    profile: &LlmProfile,
    key: Option<&str>,
) -> AppResult<(Vec<Provided>, Option<String>)> {
    let endpoint = base(profile, "");
    if endpoint.is_empty() {
        return Err(AppError::Config(
            "Azure OpenAI 需要填资源端点，例如 https://xxx.openai.azure.com".into(),
        ));
    }
    let version = profile
        .api_version
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or("2024-10-21");
    let url = resolve_endpoint(&endpoint, path_override(profile).as_deref(), || {
        format!("{endpoint}/openai/models?api-version={version}")
    });
    let mut request = http.get(url);
    if let Some(key) = key {
        request = request.header("api-key", key);
    }
    let response = request
        .send()
        .await
        .map_err(|error| AppError::Other(format!("Azure OpenAI 获取模型列表失败：{error}")))?;
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if status.is_success() {
        let value: serde_json::Value = serde_json::from_str(&body).map_err(|error| {
            AppError::Other(format!("Azure OpenAI 模型列表不是合法 JSON：{error}"))
        })?;
        return Ok((parse_openai_models(&value), None));
    }
    // 只有「这个接口/版本不存在」才退化成手填；401、网络错误必须原样报出去，
    // 否则用户会以为连接正常、只是 Azure 不给列表。
    if status == reqwest::StatusCode::NOT_FOUND || status == reqwest::StatusCode::BAD_REQUEST {
        return Ok((
            vec![Provided {
                id: profile
                    .deployment
                    .clone()
                    .unwrap_or_else(|| profile.model.clone()),
                display_name: None,
                context: None,
                max_output: None,
                input: None,
                output: None,
                capabilities: None,
            }],
            Some(
                "Azure 不提供 deployment 列表，下面显示的是当前部署名；部署名请按 Azure 门户里填。"
                    .into(),
            ),
        ));
    }
    Err(http_error("Azure OpenAI", status, &body))
}

fn u32_of(value: &serde_json::Value) -> Option<u32> {
    value
        .as_u64()
        .map(|v| v as u32)
        .or_else(|| value.as_f64().map(|v| v as u32))
}

fn price_per_million(value: &serde_json::Value) -> Option<f64> {
    let per_token = value
        .as_f64()
        .or_else(|| value.as_str().and_then(|text| text.parse::<f64>().ok()))?;
    Some((per_token * 1_000_000.0 * 10_000.0).round() / 10_000.0)
}

fn strings_of(value: &serde_json::Value) -> Vec<String> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// 通用 OpenAI 兼容 `/models`：多数端点只给 id；OpenRouter 这类会给上下文、价格和能力。
pub(crate) fn parse_openai_models(value: &serde_json::Value) -> Vec<Provided> {
    let items = value
        .get("data")
        .and_then(serde_json::Value::as_array)
        .or_else(|| value.as_array())
        .cloned()
        .unwrap_or_default();
    items
        .into_iter()
        .filter_map(|item| {
            let id = item.get("id").and_then(serde_json::Value::as_str)?.trim();
            if id.is_empty() {
                return None;
            }
            let parameters = strings_of(&item["supported_parameters"]);
            let modalities = strings_of(&item["architecture"]["input_modalities"]);
            let has_capability_data = !parameters.is_empty() || !modalities.is_empty();
            Some(Provided {
                id: id.to_string(),
                display_name: item
                    .get("name")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string),
                context: u32_of(&item["context_length"])
                    .or_else(|| u32_of(&item["context_window"])),
                max_output: u32_of(&item["max_output_tokens"])
                    .or_else(|| u32_of(&item["top_provider"]["max_completion_tokens"])),
                input: price_per_million(&item["pricing"]["prompt"]),
                output: price_per_million(&item["pricing"]["completion"]),
                capabilities: has_capability_data.then(|| ModelCapabilities {
                    vision: modalities.iter().any(|m| m == "image"),
                    tools: parameters
                        .iter()
                        .any(|p| p == "tools" || p == "tool_choice"),
                    json: parameters
                        .iter()
                        .any(|p| p == "response_format" || p == "structured_outputs"),
                    reasoning: parameters.iter().any(|p| p == "reasoning"),
                }),
            })
        })
        .collect()
}

pub(crate) fn parse_anthropic_models(value: &serde_json::Value) -> Vec<Provided> {
    value["data"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let id = item.get("id").and_then(serde_json::Value::as_str)?.trim();
                    if id.is_empty() {
                        return None;
                    }
                    Some(Provided {
                        id: id.to_string(),
                        display_name: item
                            .get("display_name")
                            .and_then(serde_json::Value::as_str)
                            .map(str::to_string),
                        context: None,
                        max_output: None,
                        input: None,
                        output: None,
                        capabilities: None,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn parse_gemini_models(value: &serde_json::Value) -> Vec<Provided> {
    value["models"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter(|item| {
                    let methods = strings_of(&item["supportedGenerationMethods"]);
                    methods.is_empty() || methods.iter().any(|m| m == "generateContent")
                })
                .filter_map(|item| {
                    let name = item.get("name").and_then(serde_json::Value::as_str)?;
                    let id = name.strip_prefix("models/").unwrap_or(name).trim();
                    if id.is_empty() {
                        return None;
                    }
                    Some(Provided {
                        id: id.to_string(),
                        display_name: item
                            .get("displayName")
                            .and_then(serde_json::Value::as_str)
                            .map(str::to_string),
                        context: u32_of(&item["inputTokenLimit"]),
                        max_output: u32_of(&item["outputTokenLimit"]),
                        input: None,
                        output: None,
                        capabilities: None,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn parse_ollama_models(value: &serde_json::Value) -> Vec<Provided> {
    value["models"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let name = item
                        .get("name")
                        .or_else(|| item.get("model"))
                        .and_then(serde_json::Value::as_str)?
                        .trim();
                    if name.is_empty() {
                        return None;
                    }
                    Some(Provided {
                        id: name.to_string(),
                        display_name: None,
                        context: None,
                        max_output: None,
                        input: None,
                        output: None,
                        capabilities: None,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 把接口条目与内置目录合并：接口有的优先，缺的用目录补。
pub(crate) fn enrich(profile: &LlmProfile, provided: Provided) -> ModelInfo {
    let entry = catalog::lookup(&provided.id);
    let from_provider =
        provided.context.is_some() || provided.input.is_some() || provided.capabilities.is_some();
    let mut capabilities = provided.capabilities.unwrap_or_default();
    if provided.capabilities.is_none() {
        capabilities = ModelCapabilities {
            vision: entry.is_some_and(|e| e.vision),
            tools: entry.is_some_and(|e| e.tools),
            json: entry.is_some_and(|e| e.json),
            reasoning: entry.is_some_and(|e| e.reasoning),
        };
    }
    let models_in_catalog = entry.is_some();
    ModelInfo {
        id: provided.id,
        display_name: provided.display_name,
        context_window: provided.context.or(entry.and_then(|e| e.context)),
        max_output_tokens: provided
            .max_output
            .or(profile.max_output_tokens)
            .or(entry.and_then(|e| e.max_output)),
        input_price: provided.input.or(entry.and_then(|e| e.input)),
        output_price: provided.output.or(entry.and_then(|e| e.output)),
        credit_multiplier: None,
        capabilities,
        source: match (from_provider, models_in_catalog) {
            (true, true) => "provider+catalog",
            (true, false) => "provider",
            (false, true) => "catalog",
            (false, false) => "unknown",
        }
        .into(),
    }
}

fn enrich_all(profile: &LlmProfile, provided: Vec<Provided>) -> Vec<ModelInfo> {
    provided
        .into_iter()
        .map(|model| enrich(profile, model))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 回一段固定 HTTP 响应的一次性本机服务，返回它的地址。
    async fn serve_once(status: &'static str, body: &'static str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = socket.read(&mut buf).await;
                let reply = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(reply.as_bytes()).await;
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn a_running_ollama_reports_its_installed_models() {
        let base = serve_once(
            "200 OK",
            r#"{"models":[{"name":"qwen2.5:7b"},{"name":"nomic-embed-text:latest"}]}"#,
        )
        .await;
        assert_eq!(
            detect_ollama_at(&base).await,
            Some(vec![
                "qwen2.5:7b".to_string(),
                "nomic-embed-text:latest".to_string()
            ])
        );
    }

    #[tokio::test]
    async fn ollama_running_without_models_is_still_detected() {
        let base = serve_once("200 OK", r#"{"models":[]}"#).await;
        assert_eq!(detect_ollama_at(&base).await, Some(Vec::new()));
    }

    #[tokio::test]
    async fn something_else_on_the_port_or_nothing_at_all_is_not_ollama() {
        let base = serve_once("200 OK", r#"{"hello":"world"}"#).await;
        assert_eq!(detect_ollama_at(&base).await, None);
        let base = serve_once("404 Not Found", "").await;
        assert_eq!(detect_ollama_at(&base).await, None);
        // 端口上没人听：连不上就是没在跑。
        let free = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = free.local_addr().unwrap();
        drop(free);
        assert_eq!(detect_ollama_at(&format!("http://{addr}")).await, None);
    }

    #[test]
    fn openai_lists_parse_ids_and_rich_metadata() {
        let value = serde_json::json!({
            "data": [
                { "id": "gpt-4o" },
                {
                    "id": "openrouter/some-model",
                    "name": "Some Model",
                    "context_length": 200000,
                    "pricing": { "prompt": "0.000001", "completion": "0.000002" },
                    "supported_parameters": ["tools", "response_format"],
                    "architecture": { "input_modalities": ["text", "image"] }
                }
            ]
        });
        let models = parse_openai_models(&value);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "gpt-4o");
        assert!(models[0].context.is_none());
        assert_eq!(models[1].context, Some(200_000));
        assert!((models[1].input.unwrap() - 1.0).abs() < 0.001);
        let caps = models[1].capabilities.unwrap();
        assert!(caps.tools && caps.vision && caps.json && !caps.reasoning);
    }

    #[test]
    fn opencode_lists_only_paid_chat_models_from_its_own_address() {
        assert_eq!(
            opencode_models_url("https://opencode.ai/inference/openai/v1"),
            "https://opencode.ai/inference/v1/models"
        );
        assert_eq!(
            opencode_models_url("https://opencode.ai/inference/go/openai/v1"),
            "https://opencode.ai/inference/go/v1/models"
        );
        let list = serde_json::json!({"object": "list", "data": [
            {"id": "glm-5.3-flash", "object": "model", "name": "GLM 5.3 Flash", "type": "chat",
             "limit": {"context": 200000, "output": 32000},
             "cost": {"text": {"input": {"price": 0.15}, "output": {"price": 0.5}}}},
            {"id": "big-pickle", "type": "chat",
             "cost": {"text": {"input": {"price": 0}, "output": {"price": 0}}}},
            {"id": "deepseek-v4.1-flash-free", "type": "chat"},
            {"id": "text-embedding-3-small", "type": "embedding"},
            {"id": "jev-1.14", "type": "decision"},
            // models.dev 暂时拿不到时只有 OpenAI 的字段：照样列。
            {"id": "kimi-k2.6", "object": "model"}
        ]});
        let models = parse_opencode_models(&list);
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["glm-5.3-flash", "kimi-k2.6"]);
        assert_eq!(models[0].display_name.as_deref(), Some("GLM 5.3 Flash"));
        assert_eq!(
            (models[0].context, models[0].max_output),
            (Some(200000), Some(32000))
        );
        assert_eq!((models[0].input, models[0].output), (Some(0.15), Some(0.5)));
    }

    #[test]
    fn anthropic_gemini_and_ollama_lists_parse() {
        let anthropic = serde_json::json!({
            "data": [{ "id": "claude-sonnet-4-6", "display_name": "Claude Sonnet 4.6" }]
        });
        assert_eq!(
            parse_anthropic_models(&anthropic)[0].id,
            "claude-sonnet-4-6"
        );

        let gemini = serde_json::json!({
            "models": [
                { "name": "models/gemini-2.5-pro", "displayName": "Gemini 2.5 Pro",
                  "inputTokenLimit": 1048576, "outputTokenLimit": 65536,
                  "supportedGenerationMethods": ["generateContent", "countTokens"] },
                { "name": "models/text-embedding-004", "supportedGenerationMethods": ["embedContent"] }
            ]
        });
        let gemini_models = parse_gemini_models(&gemini);
        assert_eq!(
            gemini_models.len(),
            1,
            "embedding 模型不该出现在对话模型列表里"
        );
        assert_eq!(gemini_models[0].id, "gemini-2.5-pro");
        assert_eq!(gemini_models[0].context, Some(1_048_576));

        let ollama =
            serde_json::json!({ "models": [{ "name": "llama3.1:8b" }, { "model": "qwen3:8b" }] });
        assert_eq!(parse_ollama_models(&ollama).len(), 2);
    }

    #[test]
    fn catalog_fills_missing_metadata_and_flags_provider_metadata() {
        let profile = LlmProfile {
            kind: ProviderKind::Openai,
            base_url: "u".into(),
            ..Default::default()
        };
        let model = enrich(
            &profile,
            Provided {
                id: "gpt-4o".into(),
                display_name: None,
                context: None,
                max_output: None,
                input: None,
                output: None,
                capabilities: None,
            },
        );
        assert!(model.context_window.unwrap_or(0) >= 100_000);
        assert!(model.input_price.is_some());
        assert!(model.capabilities.tools);
        assert_eq!(model.source, "catalog");

        let unknown = enrich(
            &profile,
            Provided {
                id: "my-private-model".into(),
                display_name: None,
                context: Some(8192),
                max_output: None,
                input: None,
                output: None,
                capabilities: Some(ModelCapabilities::default()),
            },
        );
        assert_eq!(unknown.context_window, Some(8192));
        assert_eq!(unknown.input_price, None);
        assert_eq!(unknown.source, "provider");
    }

    #[test]
    fn models_path_accepts_relative_or_full_url() {
        assert_eq!(
            resolve_endpoint("https://api.example.com/v1", Some("models"), || "unused"
                .into()),
            "https://api.example.com/v1/models"
        );
        assert_eq!(
            resolve_endpoint(
                "https://api.example.com/v1",
                Some("https://gw.example.com/models"),
                || "unused".into()
            ),
            "https://gw.example.com/models"
        );
        assert_eq!(
            resolve_endpoint("https://api.example.com/v1", None, || {
                "https://api.example.com/v1/models".into()
            }),
            "https://api.example.com/v1/models"
        );
    }

    #[test]
    fn cache_fingerprint_changes_when_endpoint_changes() {
        let mut profile = LlmProfile {
            kind: ProviderKind::Openai,
            base_url: "https://a".into(),
            ..Default::default()
        };
        let before = fingerprint(&profile);
        profile.base_url = "https://b".into();
        assert_ne!(before, fingerprint(&profile));
    }

    #[test]
    fn cache_fingerprint_changes_when_azure_deployment_changes() {
        let mut profile = LlmProfile {
            kind: ProviderKind::AzureOpenai,
            base_url: "https://x.openai.azure.com".into(),
            deployment: Some("a".into()),
            ..Default::default()
        };
        let before = fingerprint(&profile);
        profile.deployment = Some("b".into());
        assert_ne!(before, fingerprint(&profile));
    }

    fn openai_profile(id: &str, base_url: &str) -> LlmProfile {
        LlmProfile {
            id: id.into(),
            name: id.into(),
            kind: ProviderKind::Openai,
            base_url: base_url.into(),
            model: "m".into(),
            ..Default::default()
        }
    }

    #[test]
    fn listing_never_uses_a_saved_key_for_a_changed_draft_endpoint() {
        let saved = openai_profile("p", "https://api.example.com/v1");

        // 地址没变：用已保存的配置，请求仍然发往原地址。
        let mut draft = saved.clone();
        draft.model = "another-model".into();
        let resolved = resolve_for_listing(&draft, Some(&saved), false).unwrap();
        assert_eq!(resolved.base_url, "https://api.example.com/v1");
        assert_eq!(resolved.model, "m");

        // 地址变了、又没重新输 Key：拒绝，别把已存 Key 发到新地址。
        let mut changed = saved.clone();
        changed.base_url = "https://attacker.example/v1".into();
        let error = resolve_for_listing(&changed, Some(&saved), false).unwrap_err();
        assert!(error.to_string().contains("重新输入"));

        // 显式输入了 Key：允许用草稿（用户知道 Key 会发到哪）。
        let resolved = resolve_for_listing(&changed, Some(&saved), true).unwrap();
        assert_eq!(resolved.base_url, "https://attacker.example/v1");
    }

    #[test]
    fn listing_allows_a_draft_that_does_not_need_a_key() {
        let local = LlmProfile {
            key_required: Some(false),
            ..openai_profile("local", "http://127.0.0.1:1234/v1")
        };
        let resolved = resolve_for_listing(&local, None, false).unwrap();
        assert_eq!(resolved.base_url, "http://127.0.0.1:1234/v1");
    }

    #[test]
    fn aliyun_endpoints_are_recognised() {
        for url in [
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
            "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
            "https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
            "https://maas.qianwenaiapi.com/compatible-mode/v1",
            "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
        ] {
            assert!(is_aliyun(url), "{url}");
        }
        for url in [
            "https://api.deepseek.com",
            "https://evil.example/dashscope.aliyuncs.com",
            "https://aliyuncs.com.evil.example/v1",
            "not a url",
        ] {
            assert!(!is_aliyun(url), "{url}");
        }
    }

    #[test]
    fn aliyun_listing_gets_hosted_deepseek_added_and_says_so() {
        let (models, note) = with_aliyun_known_models(
            Ok(vec![
                known_model("qwen3.8-flash"),
                known_model("deepseek-v4-pro"),
            ]),
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
            None,
        )
        .unwrap();
        let ids: Vec<&str> = models.iter().map(|model| model.id.as_str()).collect();
        assert!(ids.contains(&"qwen3.8-flash") && ids.contains(&"deepseek-v4.1-flash"));
        assert_eq!(
            ids.iter().filter(|id| **id == "deepseek-v4-pro").count(),
            1,
            "已列出的不重复补"
        );
        assert!(note.unwrap().contains("DeepSeek"));
    }

    #[test]
    fn token_plan_without_a_model_list_falls_back_to_the_documented_models() {
        let missing = Err(http_error(
            "OpenAI 兼容",
            reqwest::StatusCode::NOT_FOUND,
            "no such route",
        ));
        let (models, note) = with_aliyun_known_models(
            missing,
            "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
            Some("sk-sp-x"),
        )
        .unwrap();
        assert!(models.iter().any(|model| model.id == "deepseek-v4.1-flash"));
        assert!(models.iter().any(|model| model.id == "qwen3.8-max"));
        assert!(note.unwrap().contains("直接输入模型名"));
    }

    #[test]
    fn auth_errors_are_not_hidden_and_a_token_plan_key_on_the_wrong_address_is_explained() {
        let denied = || {
            Err(http_error(
                "OpenAI 兼容",
                reqwest::StatusCode::UNAUTHORIZED,
                "invalid key",
            ))
        };
        let error = with_aliyun_known_models(
            denied(),
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
            Some("sk-sp-abc"),
        )
        .unwrap_err();
        assert!(error.to_string().contains("token-plan"), "{error}");
        let error = with_aliyun_known_models(
            denied(),
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
            Some("sk-abc"),
        )
        .unwrap_err();
        assert!(error.to_string().contains("鉴权失败"), "{error}");
    }
}
