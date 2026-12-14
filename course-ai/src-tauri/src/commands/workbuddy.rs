//! 设置 → 大模型里 WorkBuddy 那张卡：登录、看积分、签到、退出。实现和风险说明见 `llm/workbuddy.rs`。

use crate::commands::courses::AppState;
use crate::error::AppResult;
use crate::llm::workbuddy::{self, AccountView, CheckinResult, LoginStart, Overview};
use tauri::State;

/// 开始登录：返回要在浏览器里打开的确认页和用来等结果的 state。
#[tauri::command]
pub async fn cmd_workbuddy_login_start() -> AppResult<LoginStart> {
    workbuddy::start_login().await
}

/// 浏览器里确认了没有：确认了就存好令牌、返回账号；还没有是 null（前端隔两秒再问）。
#[tauri::command]
pub async fn cmd_workbuddy_login_poll(
    state: State<'_, AppState>,
    login_state: String,
) -> AppResult<Option<AccountView>> {
    workbuddy::poll_login(&state.db, &login_state).await
}

/// 账号、剩余积分、签到状态；没登录时三样都是空的。
#[tauri::command]
pub async fn cmd_workbuddy_overview(state: State<'_, AppState>) -> AppResult<Overview> {
    workbuddy::overview(&state.db).await
}

/// 领今天的签到积分。只在用户点了按钮时调，不自动签。
#[tauri::command]
pub async fn cmd_workbuddy_checkin(state: State<'_, AppState>) -> AppResult<CheckinResult> {
    workbuddy::checkin(&state.db).await
}

/// 退出登录：删掉本机存的令牌。
#[tauri::command]
pub async fn cmd_workbuddy_logout(state: State<'_, AppState>) -> AppResult<()> {
    workbuddy::logout(&state.db).await
}
