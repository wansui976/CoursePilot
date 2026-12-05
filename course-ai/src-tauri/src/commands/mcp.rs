//! 设置里「给本机 AI 工具用的接口」（MCP）的开关、状态和令牌。

use crate::commands::courses::AppState;
use crate::commands::settings::set_setting;
use crate::error::AppResult;
use crate::mcp_server::{self, Status};
use tauri::State;

#[tauri::command]
pub async fn cmd_mcp_status(state: State<'_, AppState>) -> AppResult<Status> {
    Ok(mcp_server::status(&state.db).await)
}

/// 打开 / 关掉。打开失败（端口都占满之类）时开关照样记成开，状态里带上原因，下次启动再试。
#[tauri::command]
pub async fn cmd_mcp_set_enabled(state: State<'_, AppState>, enabled: bool) -> AppResult<Status> {
    set_setting(
        &state.db,
        mcp_server::SETTING_ENABLED,
        if enabled { "true" } else { "false" },
    )
    .await?;
    if enabled {
        let _ = mcp_server::start(state.db.clone()).await;
    } else {
        mcp_server::stop();
    }
    Ok(mcp_server::status(&state.db).await)
}

/// 换一个令牌：旧令牌立即失效，AI 工具里的配置要跟着换。
#[tauri::command]
pub async fn cmd_mcp_reset_token(state: State<'_, AppState>) -> AppResult<Status> {
    mcp_server::reset_token(&state.db).await?;
    Ok(mcp_server::status(&state.db).await)
}
