//! 设置 → 大模型里 Trae 那张卡：检测本机登录、导入凭据、退出。实现与风险说明见 `llm/trae.rs`。

use crate::commands::courses::AppState;
use crate::error::AppResult;
use crate::llm::trae::{self, AccountView};
use tauri::State;

/// 自动读取本机 Trae CN / Trae SOLO 的登录态；没找到就是 null。
#[tauri::command]
pub async fn cmd_trae_import_local(state: State<'_, AppState>) -> AppResult<Option<AccountView>> {
    trae::import_local(&state.db).await
}

/// 粘贴一份凭据 JSON（或只粘令牌）导入。
#[tauri::command]
pub async fn cmd_trae_import_json(
    state: State<'_, AppState>,
    credential: String,
) -> AppResult<AccountView> {
    trae::import_json(&state.db, &credential).await
}

/// 已经导入的账号；没导入是 null。
#[tauri::command]
pub async fn cmd_trae_overview(state: State<'_, AppState>) -> AppResult<Option<AccountView>> {
    trae::overview(&state.db).await
}

/// 退出：删掉本机存的登录态。
#[tauri::command]
pub async fn cmd_trae_logout(state: State<'_, AppState>) -> AppResult<()> {
    trae::logout(&state.db).await
}
