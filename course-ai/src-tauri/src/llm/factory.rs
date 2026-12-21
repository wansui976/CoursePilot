use crate::llm::anthropic::DEFAULT_MAX_TOKENS;
use crate::llm::profiles::{LlmProfile, ProviderKind};
use crate::llm::Provider;
use std::time::Duration;

pub const LLM_REQUEST_TIMEOUT: Duration = Duration::from_secs(600);
pub const LLM_CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
pub const AZURE_DEFAULT_API_VERSION: &str = "2024-10-21";

/// 由 profile + 明文 key 构造 Provider。key 由调用方从 keychain（系统钥匙串）取出；
/// Ollama 不需要 Key，传空串。
pub fn build_provider(profile: &LlmProfile, api_key: String) -> Provider {
    // 长笔记和推理模型可能超过三分钟才返回，给完整生成留出十分钟；连接阶段仍快速失败。
    // tcp_nodelay 禁用 Nagle 算法：对 SSE 流式场景可减少 TCP 小包延迟，
    // 让 bytes_stream 更早收到服务端发出的每个 SSE 事件行。
    let client = crate::net_proxy::client_builder()
        .timeout(LLM_REQUEST_TIMEOUT)
        .connect_timeout(LLM_CONNECT_TIMEOUT)
        .tcp_nodelay(true)
        .build()
        .unwrap_or_default();
    if crate::llm::local::is_local_profile(profile) {
        // 本机小模型：占位地址只用来认出它，真实端口请求时现找（服务按需启动、闲置退出）。
        return Provider::Local {
            max_tokens: profile.max_output_tokens,
        };
    }
    if crate::llm::chatgpt::is_chatgpt_profile(profile) {
        // 令牌只发往 api.openai.com：配置里的 base_url 只用来认出这份配置。
        return Provider::ChatGpt {
            url: crate::llm::chatgpt::Endpoints::official().responses_url(),
            credential: crate::llm::chatgpt::Credential::decode(&api_key),
            client,
        };
    }
    if crate::llm::workbuddy::is_workbuddy_profile(profile) {
        // 地址写死官方主机：令牌只发往那里，不跟着配置里的 base_url 走。
        return Provider::WorkBuddy {
            chat_url: crate::llm::workbuddy::Endpoints::official().chat_url(),
            access_token: api_key,
            client,
            max_tokens: profile.max_output_tokens,
        };
    }
    if crate::llm::qoder::is_qoder_profile(profile) {
        // 地区决定真实主机；令牌只发往 qoder.com / qoder.com.cn，不跟配置里的路径走。
        return Provider::Qoder {
            pat: api_key,
            region: crate::llm::qoder::Region::region_for(&profile.base_url),
            client,
            max_tokens: profile.max_output_tokens,
        };
    }
    if crate::llm::trae::is_trae_profile(profile) {
        // 会话快照里带着令牌和机器头；请求地址写死 agent 主机。
        return Provider::Trae {
            session_json: api_key,
            client,
            max_tokens: profile.max_output_tokens,
        };
    }
    match profile.kind {
        ProviderKind::Openai => Provider::OpenAi {
            base_url: profile.base_url.clone(),
            api_key,
            client,
            max_tokens: profile.max_output_tokens,
            thinking: profile.thinking.unwrap_or(false),
        },
        ProviderKind::Anthropic => Provider::Anthropic {
            base_url: profile.base_url.clone(),
            api_key,
            client,
            // Anthropic 的 max_tokens 必填；没配就用一个足够长笔记/出题的默认值。
            max_tokens: profile.max_output_tokens.unwrap_or(DEFAULT_MAX_TOKENS),
        },
        ProviderKind::Gemini => Provider::Gemini {
            base_url: profile.base_url.clone(),
            api_key,
            client,
            max_tokens: profile.max_output_tokens,
        },
        ProviderKind::Ollama => Provider::Ollama {
            base_url: profile.base_url.clone(),
            client,
            max_tokens: profile.max_output_tokens,
        },
        ProviderKind::AzureOpenai => Provider::Azure {
            endpoint: profile.base_url.clone(),
            api_key,
            api_version: profile
                .api_version
                .clone()
                .filter(|version| !version.trim().is_empty())
                .unwrap_or_else(|| AZURE_DEFAULT_API_VERSION.to_string()),
            deployment: profile
                .deployment
                .clone()
                .filter(|name| !name.trim().is_empty())
                .unwrap_or_else(|| profile.model.clone()),
            client,
            max_tokens: profile.max_output_tokens,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(kind: ProviderKind) -> LlmProfile {
        LlmProfile {
            id: "a".into(),
            name: "A".into(),
            kind,
            base_url: "https://example.com".into(),
            model: "m".into(),
            ..Default::default()
        }
    }

    #[test]
    fn builds_each_protocol() {
        assert!(matches!(
            build_provider(&profile(ProviderKind::Openai), "sk-x".into()),
            Provider::OpenAi { .. }
        ));
        assert!(matches!(
            build_provider(&profile(ProviderKind::Anthropic), "sk-x".into()),
            Provider::Anthropic { .. }
        ));
        assert!(matches!(
            build_provider(&profile(ProviderKind::Gemini), "sk-x".into()),
            Provider::Gemini { .. }
        ));
        assert!(matches!(
            build_provider(&profile(ProviderKind::Ollama), String::new()),
            Provider::Ollama { .. }
        ));
        assert!(matches!(
            build_provider(&profile(ProviderKind::AzureOpenai), "sk-x".into()),
            Provider::Azure { .. }
        ));
    }

    /// 本机小模型按占位地址认出来，不会拿它当真地址去连。
    #[test]
    fn builds_the_local_model_from_its_placeholder_address() {
        let mut p = profile(ProviderKind::Openai);
        p.base_url = crate::llm::local::LOCAL_BASE_URL.into();
        p.model = crate::llm::local::LIGHT.id.into();
        p.max_output_tokens = Some(2048);
        assert!(matches!(
            build_provider(&p, String::new()),
            Provider::Local {
                max_tokens: Some(2048)
            }
        ));
        assert!(!p.requires_key());
    }

    /// WorkBuddy 按主机认出来，令牌只发往写死的官方地址：配置里的路径怎么写都不跟。
    #[test]
    fn workbuddy_is_recognised_by_host_and_ignores_the_configured_path() {
        let mut p = profile(ProviderKind::Openai);
        p.base_url = "https://copilot.tencent.com/whatever".into();
        p.max_output_tokens = Some(1024);
        let Provider::WorkBuddy {
            chat_url,
            access_token,
            max_tokens,
            ..
        } = build_provider(&p, "token".into())
        else {
            panic!("expected workbuddy");
        };
        assert_eq!(chat_url, "https://copilot.tencent.com/v2/chat/completions");
        assert_eq!(access_token, "token");
        assert_eq!(max_tokens, Some(1024));
        assert_eq!(
            build_provider(&p, "token".into()).billing(),
            crate::usage_log::Billing::Credits
        );
    }

    /// ChatGPT 套餐按 chatgpt.com 认出来，请求只发往 api.openai.com 的 Responses 地址，
    /// 不按美元记花费；凭据读不出来就当登录失效（不把乱码当令牌发出去）。
    #[test]
    fn chatgpt_is_recognised_by_host_and_posts_only_to_the_official_responses_url() {
        let mut p = profile(ProviderKind::Openai);
        p.base_url = "https://chatgpt.com/whatever".into();
        let credential = crate::llm::chatgpt::Credential {
            access_token: "at".into(),
            status: crate::llm::chatgpt::CredentialStatus::Ready,
        };
        let Provider::ChatGpt {
            url,
            credential: built,
            ..
        } = build_provider(&p, credential.encode())
        else {
            panic!("expected chatgpt");
        };
        assert_eq!(url, "https://api.openai.com/v1/responses");
        assert_eq!(built, credential);
        assert_eq!(
            build_provider(&p, credential.encode()).billing(),
            crate::usage_log::Billing::Credits
        );
        let Provider::ChatGpt { credential, .. } = build_provider(&p, "sk-garbage".into()) else {
            panic!("expected chatgpt");
        };
        assert_eq!(
            credential.status,
            crate::llm::chatgpt::CredentialStatus::Expired
        );
        // 普通 OpenAI 配置不受影响。
        p.base_url = "https://api.openai.com/v1".into();
        assert!(matches!(
            build_provider(&p, "sk-x".into()),
            Provider::OpenAi { .. }
        ));
    }

    #[test]
    fn qoder_and_trae_are_recognised_by_host_and_use_credits() {
        let mut qoder = profile(ProviderKind::Openai);
        qoder.base_url = "https://qoder.com.cn/whatever".into();
        qoder.max_output_tokens = Some(1024);
        let Provider::Qoder {
            pat,
            region,
            max_tokens,
            ..
        } = build_provider(&qoder, "pt-x".into())
        else {
            panic!("expected qoder");
        };
        assert_eq!(pat, "pt-x");
        assert_eq!(region, crate::llm::qoder::Region::Cn);
        assert_eq!(max_tokens, Some(1024));
        assert_eq!(
            build_provider(&qoder, "pt-x".into()).billing(),
            crate::usage_log::Billing::Credits
        );

        let mut trae = profile(ProviderKind::Openai);
        trae.base_url = "https://www.trae.cn".into();
        let Provider::Trae { session_json, .. } = build_provider(&trae, "{}".into()) else {
            panic!("expected trae");
        };
        assert_eq!(session_json, "{}");
        assert_eq!(
            build_provider(&trae, "{}".into()).billing(),
            crate::usage_log::Billing::Credits
        );
    }

    #[test]
    fn azure_defaults_and_overrides() {
        let mut azure = profile(ProviderKind::AzureOpenai);
        azure.api_version = None;
        azure.deployment = None;
        azure.model = "gpt-4o-deploy".into();
        let Provider::Azure {
            api_version,
            deployment,
            ..
        } = build_provider(&azure, "k".into())
        else {
            panic!("expected azure");
        };
        assert_eq!(api_version, AZURE_DEFAULT_API_VERSION);
        assert_eq!(deployment, "gpt-4o-deploy");

        azure.api_version = Some("2025-01-01".into());
        azure.deployment = Some("custom".into());
        let Provider::Azure {
            api_version,
            deployment,
            ..
        } = build_provider(&azure, "k".into())
        else {
            panic!("expected azure");
        };
        assert_eq!(api_version, "2025-01-01");
        assert_eq!(deployment, "custom");
    }

    #[test]
    fn output_limit_reaches_every_protocol() {
        for kind in [
            ProviderKind::Openai,
            ProviderKind::Ollama,
            ProviderKind::AzureOpenai,
        ] {
            let mut p = profile(kind);
            p.max_output_tokens = Some(2048);
            let max_tokens = match build_provider(&p, "k".into()) {
                Provider::OpenAi { max_tokens, .. }
                | Provider::Ollama { max_tokens, .. }
                | Provider::Azure { max_tokens, .. } => max_tokens,
                _ => unreachable!("protocol picked above returns one of these three"),
            };
            assert_eq!(max_tokens, Some(2048), "{kind:?}");
        }
    }

    #[test]
    fn anthropic_gets_a_default_max_tokens() {
        let mut anthropic = profile(ProviderKind::Anthropic);
        anthropic.max_output_tokens = None;
        let Provider::Anthropic { max_tokens, .. } = build_provider(&anthropic, "k".into()) else {
            panic!("expected anthropic");
        };
        assert_eq!(max_tokens, DEFAULT_MAX_TOKENS);
    }
}
