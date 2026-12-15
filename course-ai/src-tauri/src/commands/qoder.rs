//! 设置 → 大模型里 Qoder 那张卡：填 PAT 登录、看当前账号、退出。实现与风险说明见 `llm/qoder.rs`。

use crate::commands::courses::AppState;
use crate::error::AppResult;
use crate::llm::qoder::{self, AccountView};
use tauri::State;

/// 用 Qoder 控制台创建的 PAT 登录：先换一次 job token 验证，能用才存。
#[tauri::command]
pub async fn cmd_qoder_login(
    state: State<'_, AppState>,
    token: String,
    region: String,
) -> AppResult<AccountView> {
    qoder::login(&state.db, &token, &region).await
}

/// 已经登录的账号；没登录是 null。
#[tauri::command]
pub async fn cmd_qoder_overview(state: State<'_, AppState>) -> AppResult<Option<AccountView>> {
    qoder::overview(&state.db).await
}

/// 退出登录：删掉本机存的 PAT。
#[tauri::command]
pub async fn cmd_qoder_logout(state: State<'_, AppState>) -> AppResult<()> {
    qoder::logout(&state.db).await
}
