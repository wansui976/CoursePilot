//! 不同 Obsidian MCP server 的预设与参数适配。
//!
//! 对模型只暴露 5 个稳定语义工具；这里负责把语义参数落成某个 server 的真实工具名和参数。
//! 预设只提供候选名与参数别名，最终以运行时 `tools/list` 的 inputSchema 为准。

use super::{ObsidianError, ObsidianPreset, PatchOp};
use rmcp::model::Tool;
use serde_json::{Map, Value};

#[derive(Debug, Clone)]
pub struct McpTool {
    pub name: String,
    pub description: String,
    pub schema: Value,
}

impl McpTool {
    fn from_tool(tool: &Tool) -> Self {
        Self {
            name: tool.name.to_string(),
            description: tool.description.as_deref().unwrap_or_default().to_string(),
            schema: Value::Object((*tool.input_schema).clone()),
        }
    }

    fn properties(&self) -> Option<&Map<String, Value>> {
        self.schema.get("properties").and_then(Value::as_object)
    }

    fn has_prop(&self, name: &str) -> bool {
        self.properties()
            .is_some_and(|props| props.contains_key(name))
    }
}

#[derive(Debug, Clone, Default)]
pub struct CapabilityMap {
    pub search: Option<McpTool>,
    pub read: Option<McpTool>,
    pub list: Option<McpTool>,
    pub create: Option<McpTool>,
    pub patch: Option<McpTool>,
}

impl CapabilityMap {
    pub fn update_section(&self) -> bool {
        self.patch.is_some()
    }

    pub fn create(&self) -> bool {
        self.create.is_some()
    }
}

/// 危险工具一律不进入映射：即使 server 列出了，也不允许助手碰删除/移动/改名。
pub fn is_dangerous(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    ["delete", "remove", "move", "rename", "trash", "archive"]
        .iter()
        .any(|bad| lower.contains(bad))
}

pub fn detect(preset: ObsidianPreset, tools: &[Tool]) -> CapabilityMap {
    let usable: Vec<McpTool> = tools
        .iter()
        .filter(|tool| !is_dangerous(&tool.name))
        .map(McpTool::from_tool)
        .collect();

    let find = |name: &str| usable.iter().find(|tool| tool.name == name).cloned();
    match preset {
        ObsidianPreset::LocalRestApi => CapabilityMap {
            search: find("search_simple"),
            read: find("vault_read"),
            list: find("vault_list"),
            create: find("vault_write"),
            patch: find("vault_patch"),
        },
        ObsidianPreset::Cyanheads => CapabilityMap {
            search: find("obsidian_search_notes"),
            read: find("obsidian_get_note"),
            list: find("obsidian_list_notes"),
            create: find("obsidian_write_note"),
            patch: find("obsidian_patch_note"),
        },
        ObsidianPreset::Custom => {
            // 自定义 server 只开放只读能力：写操作可能改错对象，必须选明确预设。
            let pick = |needles: &[&str], exclude: &[&str]| {
                usable
                    .iter()
                    .find(|tool| {
                        let name = tool.name.to_ascii_lowercase();
                        needles.iter().any(|needle| name.contains(needle))
                            && !exclude.iter().any(|bad| name.contains(bad))
                    })
                    .cloned()
            };
            CapabilityMap {
                search: pick(&["search"], &["command"]),
                read: pick(&["read", "get_note"], &["frontmatter", "tags"]),
                list: pick(&["list"], &["command", "tag"]),
                create: None,
                patch: None,
            }
        }
    }
}

fn aliases_for_path() -> &'static [&'static str] {
    &[
        "path",
        "target",
        "file",
        "filename",
        "filePath",
        "file_path",
        "notePath",
        "note_path",
        "note",
    ]
}

fn set_prop(args: &mut Map<String, Value>, tool: &McpTool, aliases: &[&str], value: Value) -> bool {
    if let Some(prop) = aliases.iter().find(|alias| tool.has_prop(alias)) {
        args.insert((*prop).to_string(), value);
        true
    } else {
        false
    }
}

fn require_required_props(tool: &McpTool, args: &Map<String, Value>) -> Result<(), ObsidianError> {
    let required = tool
        .schema
        .get("required")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).collect::<Vec<_>>())
        .unwrap_or_default();
    let missing: Vec<&str> = required
        .into_iter()
        .filter(|key| !args.contains_key(*key))
        .collect();
    if missing.is_empty() {
        Ok(())
    } else {
        Err(ObsidianError::Message(format!(
            "MCP 工具 {} 还需要参数：{}。请在设置里换用推荐的 Obsidian 预设",
            tool.name,
            missing.join("、")
        )))
    }
}

pub fn search_args(
    tool: &McpTool,
    preset: ObsidianPreset,
    query: &str,
    path_prefix: Option<&str>,
    limit: usize,
) -> Result<Map<String, Value>, ObsidianError> {
    let mut args = Map::new();
    if !set_prop(
        &mut args,
        tool,
        &["query", "q", "search"],
        Value::String(query.into()),
    ) {
        return Err(ObsidianError::UnsupportedCapability("搜索"));
    }
    if let Some(prefix) = path_prefix.map(str::trim).filter(|value| !value.is_empty()) {
        set_prop(
            &mut args,
            tool,
            &["pathPrefix", "path_prefix", "folder", "dir"],
            Value::String(prefix.into()),
        );
    }
    if limit > 0 {
        set_prop(
            &mut args,
            tool,
            &["limit", "maxResults", "max_results"],
            Value::Number(limit.into()),
        );
    }
    if preset == ObsidianPreset::Cyanheads {
        set_prop(&mut args, tool, &["mode"], Value::String("text".into()));
    }
    require_required_props(tool, &args)?;
    Ok(args)
}

pub fn read_args(
    tool: &McpTool,
    preset: ObsidianPreset,
    path: &str,
) -> Result<Map<String, Value>, ObsidianError> {
    let mut args = Map::new();
    if !set_prop(
        &mut args,
        tool,
        aliases_for_path(),
        Value::String(path.into()),
    ) {
        return Err(ObsidianError::UnsupportedCapability("读取"));
    }
    if preset == ObsidianPreset::Cyanheads {
        set_prop(
            &mut args,
            tool,
            &["format"],
            Value::String("content".into()),
        );
    }
    require_required_props(tool, &args)?;
    Ok(args)
}

pub fn list_args(
    tool: &McpTool,
    preset: ObsidianPreset,
    dir: Option<&str>,
) -> Result<Map<String, Value>, ObsidianError> {
    let mut args = Map::new();
    if let Some(dir) = dir.map(str::trim).filter(|value| !value.is_empty()) {
        set_prop(
            &mut args,
            tool,
            &["path", "dir", "directory", "target"],
            Value::String(dir.into()),
        );
    }
    if preset == ObsidianPreset::Cyanheads {
        set_prop(&mut args, tool, &["depth"], Value::Number(2.into()));
    }
    require_required_props(tool, &args)?;
    Ok(args)
}

pub fn create_args(
    tool: &McpTool,
    path: &str,
    content: &str,
) -> Result<Map<String, Value>, ObsidianError> {
    let mut args = Map::new();
    if !set_prop(
        &mut args,
        tool,
        aliases_for_path(),
        Value::String(path.into()),
    ) {
        return Err(ObsidianError::UnsupportedCapability("新建笔记"));
    }
    if !set_prop(
        &mut args,
        tool,
        &["content", "text", "body", "markdown"],
        Value::String(content.into()),
    ) {
        return Err(ObsidianError::UnsupportedCapability("新建笔记"));
    }
    // 不允许覆盖已有文件：即使 server 默认允许，也显式关掉。
    set_prop(&mut args, tool, &["overwrite"], Value::Bool(false));
    // Local REST API 用 ifNoneMatch="*" 做成 create-only；比本地先读再写更可靠。
    set_prop(&mut args, tool, &["ifNoneMatch"], Value::String("*".into()));
    require_required_props(tool, &args)?;
    Ok(args)
}

pub fn patch_args(
    tool: &McpTool,
    path: &str,
    heading: &str,
    heading_path: &[String],
    op: PatchOp,
    content: &str,
    version: Option<&str>,
) -> Result<Map<String, Value>, ObsidianError> {
    let mut args = Map::new();
    if !set_prop(
        &mut args,
        tool,
        aliases_for_path(),
        Value::String(path.into()),
    ) {
        return Err(ObsidianError::UnsupportedCapability("按标题修改"));
    }
    // Local REST API 的 vault_patch 需要 targetType=heading + target 为标题路径数组；
    // 裸字符串会被服务端拒绝。
    if tool.has_prop("targetType") && tool.has_prop("target") {
        args.insert("targetType".into(), Value::String("heading".into()));
        let path_values: Vec<Value> = heading_path.iter().cloned().map(Value::String).collect();
        let path_values = if path_values.is_empty() {
            vec![Value::String(heading.into())]
        } else {
            path_values
        };
        args.insert("target".into(), Value::Array(path_values));
    } else if !set_prop(
        &mut args,
        tool,
        &[
            "heading",
            "section",
            "headingPath",
            "sectionHeading",
            "section_heading",
        ],
        Value::String(heading.into()),
    ) {
        return Err(ObsidianError::UnsupportedCapability("按标题修改"));
    }
    if !set_prop(
        &mut args,
        tool,
        &["operation", "op"],
        Value::String(op.as_mcp_operation().into()),
    ) {
        return Err(ObsidianError::UnsupportedCapability("按标题修改"));
    }
    if !set_prop(
        &mut args,
        tool,
        &["content", "text", "body", "markdown"],
        Value::String(content.into()),
    ) {
        return Err(ObsidianError::UnsupportedCapability("按标题修改"));
    }
    // 小节必须已经存在：提案前已经检查过，执行时再由服务端兜底。
    set_prop(
        &mut args,
        tool,
        &["createTargetIfMissing"],
        Value::Bool(false),
    );
    if let Some(version) = version.map(str::trim).filter(|value| !value.is_empty()) {
        set_prop(&mut args, tool, &["ifMatch"], Value::String(version.into()));
    }
    require_required_props(tool, &args)?;
    Ok(args)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rmcp::model::Tool;
    use serde_json::json;

    fn tool(name: &str, schema: Value) -> Tool {
        Tool::new(
            name.to_string(),
            "test",
            schema.as_object().cloned().unwrap_or_default(),
        )
    }

    #[test]
    fn local_rest_api_preset_maps_core_tools() {
        let tools = vec![
            tool(
                "search_simple",
                json!({"type":"object","properties":{"query":{"type":"string"}}}),
            ),
            tool(
                "vault_read",
                json!({"type":"object","properties":{"path":{"type":"string"}}}),
            ),
            tool(
                "vault_list",
                json!({"type":"object","properties":{"path":{"type":"string"}}}),
            ),
            tool(
                "vault_write",
                json!({"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}}}),
            ),
            tool(
                "vault_patch",
                json!({"type":"object","properties":{"path":{"type":"string"},"targetType":{"type":"string"},"target":{"type":["array","string"]},"operation":{"type":"string"},"content":{"type":"string"},"ifMatch":{"type":"string"}},"required":["path","targetType","target","operation"]}),
            ),
            tool(
                "vault_delete",
                json!({"type":"object","properties":{"path":{"type":"string"}}}),
            ),
        ];
        let caps = detect(ObsidianPreset::LocalRestApi, &tools);
        assert!(caps.search.is_some());
        assert!(caps.read.is_some());
        assert!(caps.list.is_some());
        assert!(caps.create.is_some());
        assert!(caps.patch.is_some());

        let args = patch_args(
            caps.patch.as_ref().unwrap(),
            "a.md",
            "目标",
            &["第一章".into(), "目标".into()],
            PatchOp::Replace,
            "正文",
            Some("v1"),
        )
        .unwrap();
        assert_eq!(args["path"], "a.md");
        assert_eq!(args["targetType"], "heading");
        assert_eq!(args["target"], json!(["第一章", "目标"]));
        assert_eq!(args["operation"], "replace");
        assert_eq!(args["ifMatch"], "v1");
    }

    #[test]
    fn cyanheads_uses_target_and_section() {
        let tools = vec![
            tool(
                "obsidian_search_notes",
                json!({"type":"object","properties":{"query":{"type":"string"},"mode":{"type":"string"},"pathPrefix":{"type":"string"}},"required":["query"]}),
            ),
            tool(
                "obsidian_get_note",
                json!({"type":"object","properties":{"target":{"type":"string"},"format":{"type":"string"}},"required":["target"]}),
            ),
            tool(
                "obsidian_patch_note",
                json!({"type":"object","properties":{"target":{"type":"string"},"section":{"type":"string"},"operation":{"type":"string"},"content":{"type":"string"}},"required":["target","section","operation","content"]}),
            ),
        ];
        let caps = detect(ObsidianPreset::Cyanheads, &tools);
        let args = search_args(
            caps.search.as_ref().unwrap(),
            ObsidianPreset::Cyanheads,
            "特征值",
            Some("数学"),
            8,
        )
        .unwrap();
        assert_eq!(args["mode"], "text");
        assert_eq!(args["pathPrefix"], "数学");
        let patch = patch_args(
            caps.patch.as_ref().unwrap(),
            "数学/线代.md",
            "特征值",
            &[],
            PatchOp::Append,
            "补充",
            None,
        )
        .unwrap();
        assert_eq!(patch["target"], "数学/线代.md");
        assert_eq!(patch["section"], "特征值");
        assert_eq!(patch["operation"], "append");
    }

    #[test]
    fn dangerous_tools_never_map() {
        let tools = vec![
            tool(
                "vault_delete",
                json!({"type":"object","properties":{"path":{"type":"string"}}}),
            ),
            tool(
                "vault_move",
                json!({"type":"object","properties":{"path":{"type":"string"}}}),
            ),
            tool(
                "search_simple",
                json!({"type":"object","properties":{"query":{"type":"string"}}}),
            ),
        ];
        let caps = detect(ObsidianPreset::LocalRestApi, &tools);
        assert!(caps.read.is_none());
        assert!(caps.patch.is_none());
    }

    #[test]
    fn custom_preset_is_read_only() {
        let tools = vec![
            tool(
                "notes_search",
                json!({"type":"object","properties":{"query":{"type":"string"}}}),
            ),
            tool(
                "notes_read",
                json!({"type":"object","properties":{"path":{"type":"string"}}}),
            ),
            tool(
                "notes_write",
                json!({"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}}}),
            ),
        ];
        let caps = detect(ObsidianPreset::Custom, &tools);
        assert!(caps.search.is_some());
        assert!(caps.read.is_some());
        assert!(caps.create.is_none());
        assert!(caps.patch.is_none());
    }

    #[test]
    fn missing_required_schema_prop_is_reported() {
        let tools = vec![tool(
            "vault_patch",
            json!({"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}},"required":["path","heading","operation","content"]}),
        )];
        let caps = detect(ObsidianPreset::LocalRestApi, &tools);
        let error = patch_args(
            caps.patch.as_ref().unwrap(),
            "a.md",
            "标题",
            &[],
            PatchOp::Replace,
            "内容",
            None,
        )
        .unwrap_err();
        let message = error.to_string();
        assert!(
            message.contains("按标题修改") || message.contains("还需要参数"),
            "{message}"
        );
    }
}
