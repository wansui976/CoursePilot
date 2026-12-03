//! Obsidian MCP 的设置、测试连接与确认写入命令。

use crate::commands::courses::AppState;
use crate::error::{AppError, AppResult};
use crate::obsidian::{
    format, load_config, save_config, ObsidianConfig, ObsidianManager, ObsidianTestResult, PatchOp,
    TOKEN_SECRET, WRITE_MAX_BYTES,
};
use serde::Serialize;
use tauri::State;

#[derive(Debug, Serialize)]
pub struct ObsidianConfigView {
    #[serde(flatten)]
    pub config: ObsidianConfig,
    /// 只回布尔，绝不把 API Key 回传给前端。
    pub has_token: bool,
}

#[derive(Debug, Serialize)]
pub struct ObsidianApplyResult {
    pub path: String,
    pub operation: String,
    pub heading: Option<String>,
    pub message: String,
}

/// 读取配置（含「是否已保存 API Key」）。移动端也返回默认值，界面自己隐藏入口。
#[tauri::command]
pub async fn cmd_get_obsidian_config(state: State<'_, AppState>) -> AppResult<ObsidianConfigView> {
    let config = load_config(&state.db).await?;
    let has_token = crate::llm::keychain::has_secret_or_legacy(&state.db, TOKEN_SECRET)
        .await
        .unwrap_or(false);
    Ok(ObsidianConfigView { config, has_token })
}

/// 保存配置。地址、写入范围等安全字段只允许走这个专用命令，不能走通用 settings 接口。
#[tauri::command]
pub async fn cmd_save_obsidian_config(
    state: State<'_, AppState>,
    mut config: ObsidianConfig,
) -> AppResult<()> {
    config.normalize();
    // 未启用时允许保存半成品配置；启用后结构必须合法。
    if config.enabled {
        config.validate()?;
    }
    save_config(&state.db, &config).await?;
    state.obsidian.invalidate().await;
    Ok(())
}

/// 用已保存的配置连一次 Obsidian MCP，只做 initialize + tools/list，不写任何内容。
#[tauri::command]
pub async fn cmd_test_obsidian(state: State<'_, AppState>) -> AppResult<ObsidianTestResult> {
    ObsidianManager::test(&state.db)
        .await
        .map_err(AppError::from)
}

/// 确认卡点击后的唯一写入入口。重复校验配置、路径、写入开关和文件版本。
#[tauri::command]
pub async fn cmd_obsidian_apply_edit(
    state: State<'_, AppState>,
    path: String,
    operation: String,
    heading: Option<String>,
    content: String,
    base_hash: Option<String>,
) -> AppResult<ObsidianApplyResult> {
    let config = load_config(&state.db).await?;
    config.validate()?;
    if !config.write_enabled {
        return Err(AppError::Other(
            "Obsidian 写入已在设置里关闭，请先开启「允许助手修改笔记」".into(),
        ));
    }

    let path = format::validate_note_path(&path)
        .map_err(|error| AppError::Other(format!("笔记路径不合法：{error}")))?;
    let prefix = crate::obsidian::normalize_path_prefix(&config.write_path_prefix)?;
    format::ensure_within_prefix(&path, prefix.as_deref()).map_err(AppError::Other)?;

    if content.len() > WRITE_MAX_BYTES {
        return Err(AppError::Other(format!(
            "这次写入有 {} KB，超过单次 {} KB 上限；请拆成更小的修改",
            content.len() / 1024,
            WRITE_MAX_BYTES / 1024
        )));
    }

    let service = state.obsidian.service(&state.db).await?;
    let heading = heading
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    if operation == "create" {
        if base_hash.is_some() {
            return Err(AppError::Other("新建笔记不应该带版本校验".into()));
        }
        // 提案后到点击之间文件可能已经被新建；服务端不一定支持 create-only 写入，
        // 这里再读一次，避免把已有笔记覆盖掉。
        match service.read(&path).await {
            Ok(_) => {
                return Err(AppError::Other(format!(
                    "《{path}》已经存在，未执行新建；请让助手改用按标题修改"
                )))
            }
            Err(crate::obsidian::ObsidianError::NotFound(_)) => {}
            Err(error) => return Err(error.into()),
        }
        service.create(&path, &content).await?;
        return Ok(ObsidianApplyResult {
            path,
            operation: "create".into(),
            heading: None,
            message: "已在 Obsidian 新建笔记".into(),
        });
    }

    let op = PatchOp::parse(&operation)?;
    let Some(heading) = heading else {
        return Err(AppError::Other("按标题修改必须指定 heading".into()));
    };
    let Some(base_hash) = base_hash.filter(|value| !value.trim().is_empty()) else {
        return Err(AppError::Other(
            "缺少文件版本信息，请让助手重新读取后再生成确认卡".into(),
        ));
    };

    // 先读一遍，确认文件没被外部改动，同时确认标题仍然存在且唯一。
    let current = service.read(&path).await?;
    if format::sha256_hex(&current.content) != base_hash {
        return Err(crate::obsidian::ObsidianError::Stale.into());
    }
    format::extract_section(&current.content, &heading)
        .map_err(|error| AppError::Other(error.to_string()))?;

    service
        .update_section(&path, &heading, op, &content)
        .await?;
    Ok(ObsidianApplyResult {
        path,
        operation: op.as_mcp_operation().into(),
        heading: Some(heading.clone()),
        message: format!("已{}：{}", op.label_zh(), heading),
    })
}
