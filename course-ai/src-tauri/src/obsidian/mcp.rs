//! rmcp Streamable HTTP client：连接本机 Obsidian MCP server 并执行工具调用。

use super::format;
use super::presets::{self, CapabilityMap, McpTool};
use super::{
    NoteDoc, NoteEntry, ObsidianCapabilities, ObsidianConfig, ObsidianError, ObsidianPreset,
    ObsidianService, PatchOp, SearchHit,
};
use async_trait::async_trait;
use rmcp::model::{CallToolRequestParams, CallToolResult, ContentBlock};
use rmcp::service::{RoleClient, RunningService};
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use rmcp::transport::StreamableHttpClientTransport;
use serde_json::{Map, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::time::timeout;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const LIST_TIMEOUT: Duration = Duration::from_secs(10);
const CALL_TIMEOUT: Duration = Duration::from_secs(15);

pub struct McpObsidianService {
    client: Arc<RunningService<RoleClient, ()>>,
    preset: ObsidianPreset,
    caps: CapabilityMap,
    server: String,
    tool_count: usize,
}

impl McpObsidianService {
    pub async fn connect(config: &ObsidianConfig, token: &str) -> Result<Self, ObsidianError> {
        let transport_config =
            StreamableHttpClientTransportConfig::with_uri(config.url.trim().to_string())
                .auth_header(token)
                .max_concurrent_requests(4);

        let use_custom_client = config.tls_skip_verify
            && reqwest::Url::parse(config.url.trim())
                .map(|url| url.scheme() == "https")
                .unwrap_or(false);
        let transport = if use_custom_client {
            let client = rmcp_reqwest::Client::builder()
                .danger_accept_invalid_certs(true)
                .build()
                .map_err(|error| {
                    ObsidianError::Connect(format!("创建 HTTPS 客户端失败：{error}"))
                })?;
            StreamableHttpClientTransport::with_client(client, transport_config)
        } else {
            StreamableHttpClientTransport::from_config(transport_config)
        };

        let client = timeout(CONNECT_TIMEOUT, rmcp::serve_client((), transport))
            .await
            .map_err(|_| {
                ObsidianError::Connect(
                    "连接超时。请确认 Obsidian 正在运行，并在插件里开启了 HTTP server".into(),
                )
            })?
            .map_err(|error| map_transport_error(&error))?;

        let client = Arc::new(client);
        let tools = timeout(LIST_TIMEOUT, client.list_all_tools())
            .await
            .map_err(|_| ObsidianError::Connect("读取工具列表超时".into()))?
            .map_err(|error| map_transport_error(&error))?;

        let caps = presets::detect(config.preset, &tools);
        let server = client
            .peer_info()
            .and_then(|info| info.server_info.as_ref().map(|server| server.name.clone()))
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| config.preset.label().to_string());

        Ok(Self {
            client,
            preset: config.preset,
            caps,
            server,
            tool_count: tools.len(),
        })
    }

    async fn call(&self, tool: &McpTool, args: Map<String, Value>) -> Result<Value, ObsidianError> {
        let params = CallToolRequestParams::new(tool.name.clone()).with_arguments(args);
        let result = timeout(CALL_TIMEOUT, self.client.call_tool(params))
            .await
            .map_err(|_| ObsidianError::Connect(format!("调用 MCP 工具 {} 超时", tool.name)))?
            .map_err(|error| map_transport_error(&error))?;
        if result.is_error == Some(true) {
            let text = serde_json::to_string_pretty(&render_result(&result)).unwrap_or_default();
            if is_not_found(&text) {
                return Err(ObsidianError::NotFound(text.trim().to_string()));
            }
            return Err(ObsidianError::Message(format!(
                "Obsidian MCP 返回错误：{}",
                text.trim()
            )));
        }
        Ok(render_result(&result))
    }
}

fn map_transport_error(error: &(dyn std::error::Error + 'static)) -> ObsidianError {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        text.push_str(": ");
        text.push_str(&cause.to_string());
        source = cause.source();
    }
    classify_transport_error(&text)
}

fn classify_transport_error(text: &str) -> ObsidianError {
    let lower = text.to_ascii_lowercase();
    if lower.contains("certificate")
        || lower.contains("invalid peer cert")
        || lower.contains("unknown issuer")
        || lower.contains("tls handshake")
        || lower.contains("handshake")
    {
        return ObsidianError::Message(
            "HTTPS 证书校验失败：Obsidian 插件使用的是本机自签证书。\
             请开启「忽略 HTTPS 证书校验」，或改用插件 HTTP 端口（需在插件设置里开启 Enable HTTP server）"
                .into(),
        );
    }
    if lower.contains("401") || lower.contains("403") || lower.contains("unauthorized") {
        ObsidianError::Auth
    } else if lower.contains("404") {
        ObsidianError::Endpoint(format!(
            "服务器返回 404，请检查 MCP 地址是否以 /mcp/ 结尾（{text}）"
        ))
    } else {
        ObsidianError::Connect(text.to_string())
    }
}

fn is_not_found(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "not found",
        "no such file",
        "does not exist",
        "doesn't exist",
        "file_missing",
        "note_missing",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// 把 CallToolResult 尽量还原成 JSON；读不懂就退回纯文本。
fn render_result(result: &CallToolResult) -> Value {
    if let Some(structured) = &result.structured_content {
        if !structured.is_null() {
            return structured.clone();
        }
    }
    let mut parts = Vec::new();
    for block in &result.content {
        match block {
            ContentBlock::Text(text) => parts.push(text.text.clone()),
            ContentBlock::Resource(resource) => {
                if let Some(text) = extract_embedded_text(resource) {
                    parts.push(text);
                }
            }
            _ => {}
        }
    }
    let text = parts.join("\n");
    if text.trim().is_empty() {
        return Value::Null;
    }
    serde_json::from_str(text.trim()).unwrap_or(Value::String(text))
}

fn extract_embedded_text(resource: &rmcp::model::EmbeddedResource) -> Option<String> {
    match &resource.resource {
        rmcp::model::ResourceContents::TextResourceContents { text, .. } => Some(text.clone()),
        _ => None,
    }
}

#[async_trait]
impl ObsidianService for McpObsidianService {
    async fn search(
        &self,
        query: &str,
        path_prefix: Option<&str>,
        limit: usize,
    ) -> Result<Vec<SearchHit>, ObsidianError> {
        let tool = self
            .caps
            .search
            .as_ref()
            .ok_or(ObsidianError::UnsupportedCapability("搜索"))?;
        let args = presets::search_args(tool, self.preset, query, path_prefix, limit)?;
        let value = self.call(tool, args).await?;
        let mut hits = format::normalize_search(&value, limit.max(1));
        if let Some(prefix) = path_prefix.map(str::trim).filter(|value| !value.is_empty()) {
            // server 不一定支持目录过滤；这里再兜一层，避免模型以为只搜了子目录。
            let prefix = prefix.trim_matches('/');
            hits.retain(|hit| {
                let path = hit.path.trim_start_matches('/');
                path == prefix || path.starts_with(&format!("{prefix}/"))
            });
        }
        if hits.len() > limit {
            hits.truncate(limit);
        }
        Ok(hits)
    }

    async fn read(&self, path: &str) -> Result<NoteDoc, ObsidianError> {
        let tool = self
            .caps
            .read
            .as_ref()
            .ok_or(ObsidianError::UnsupportedCapability("读取笔记"))?;
        let path = format::validate_note_path(path)
            .map_err(|error| ObsidianError::Message(error.to_string()))?;
        let args = presets::read_args(tool, self.preset, &path)?;
        let value = self.call(tool, args).await?;
        let content = format::extract_note_text(&value).ok_or_else(|| {
            ObsidianError::Message(format!("读取《{path}》失败：server 没有返回笔记正文"))
        })?;
        Ok(NoteDoc {
            path,
            content,
            version: format::extract_version(&value),
        })
    }

    async fn list(&self, dir: Option<&str>) -> Result<Vec<NoteEntry>, ObsidianError> {
        let tool = self
            .caps
            .list
            .as_ref()
            .ok_or(ObsidianError::UnsupportedCapability("列出目录"))?;
        let args = presets::list_args(tool, self.preset, dir)?;
        let value = self.call(tool, args).await?;
        Ok(format::normalize_list(&value))
    }

    async fn create(&self, path: &str, content: &str) -> Result<(), ObsidianError> {
        let tool = self
            .caps
            .create
            .as_ref()
            .ok_or(ObsidianError::UnsupportedCapability("新建笔记"))?;
        let path = format::validate_note_path(path)
            .map_err(|error| ObsidianError::Forbidden(error.to_string()))?;
        let args = presets::create_args(tool, &path, content)?;
        self.call(tool, args).await.map(|_| ())
    }

    async fn update_section(
        &self,
        path: &str,
        heading: &str,
        op: PatchOp,
        content: &str,
    ) -> Result<(), ObsidianError> {
        let tool = self
            .caps
            .patch
            .as_ref()
            .ok_or(ObsidianError::UnsupportedCapability("按标题修改"))?;
        let path = format::validate_note_path(path)
            .map_err(|error| ObsidianError::Forbidden(error.to_string()))?;
        let (heading_path, version) = if self.preset == ObsidianPreset::LocalRestApi {
            // Local REST API 要的是从顶层到目标的标题数组；读一次当前笔记来算路径和版本。
            let doc = self.read(&path).await?;
            let heading_path =
                format::heading_path(&doc.content, heading).map_err(ObsidianError::Message)?;
            (heading_path, doc.version)
        } else {
            (vec![heading.to_string()], None)
        };
        let args = presets::patch_args(
            tool,
            &path,
            heading,
            &heading_path,
            op,
            content,
            version.as_deref(),
        )?;
        self.call(tool, args).await.map(|_| ())
    }

    fn capabilities(&self) -> ObsidianCapabilities {
        ObsidianCapabilities {
            search: self.caps.search.is_some(),
            read: self.caps.read.is_some(),
            list: self.caps.list.is_some(),
            create: self.caps.create(),
            update_section: self.caps.update_section(),
            server: self.server.clone(),
            tool_count: self.tool_count,
        }
    }

    fn is_closed(&self) -> bool {
        self.client.is_closed()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_auth_errors() {
        assert!(matches!(
            classify_transport_error("HTTP 401 Unauthorized"),
            ObsidianError::Auth
        ));
        assert!(matches!(
            classify_transport_error("connection refused"),
            ObsidianError::Connect(_)
        ));
    }

    #[test]
    fn certificate_failures_tell_the_user_which_switch_to_flip() {
        let error = classify_transport_error(
            "error sending request: client error (Connect): invalid peer certificate: UnknownIssuer",
        );
        assert!(error.to_string().contains("忽略 HTTPS 证书校验"), "{error}");
    }

    #[test]
    fn result_text_becomes_json_when_possible() {
        let result = CallToolResult::success(vec![ContentBlock::text("{\"ok\":true}")]);
        let value = render_result(&result);
        assert_eq!(value["ok"], true);
    }
}
