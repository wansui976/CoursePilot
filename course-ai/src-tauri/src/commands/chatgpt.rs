//! 设置 → 大模型里 ChatGPT 套餐那份配置：在浏览器里登录、看账号、开关「后台任务也用套餐」、退出。
//! 实现见 `llm/chatgpt.rs`。

use crate::commands::courses::AppState;
use crate::error::AppResult;
use crate::llm::chatgpt::{self, AccountView, LoginMode, LoginStart, LogoutResult, Overview};
use tauri::State;

/// 开始登录：在本机开好接收回调的端口，返回要在浏览器里打开的授权页和这次登录的编号。
/// `mode`：`default` 沿用这台设备的注册，`new_account` 换个账号，`consent` 重新问「允许用套餐」。
#[tauri::command]
pub async fn cmd_chatgpt_login_start(
    state: State<'_, AppState>,
    mode: Option<LoginMode>,
) -> AppResult<LoginStart> {
    chatgpt::start_login(&state.db, mode.unwrap_or(LoginMode::Default)).await
}

/// 浏览器里登录完了没有：完了返回账号；还在等是 null（前端隔两秒再问）；失败报原因。
#[tauri::command]
pub async fn cmd_chatgpt_login_poll(login_id: String) -> AppResult<Option<AccountView>> {
    chatgpt::poll_login(&login_id)
}

/// 不等了：关掉接收回调的端口。
#[tauri::command]
pub async fn cmd_chatgpt_login_cancel(login_id: String) -> AppResult<()> {
    chatgpt::cancel_login(&login_id);
    Ok(())
}

/// 账号（没登录是 null）和「后台任务也用套餐」开没开。
#[tauri::command]
pub async fn cmd_chatgpt_overview(state: State<'_, AppState>) -> AppResult<Overview> {
    chatgpt::overview(&state.db).await
}

/// 「后台任务也用套餐」：只能在设置页由用户自己打开（通用设置接口写不了这一项）。
#[tauri::command]
pub async fn cmd_chatgpt_set_background(
    state: State<'_, AppState>,
    allowed: bool,
) -> AppResult<()> {
    chatgpt::set_background(&state.db, allowed).await
}

/// 退出登录：尽力在 OpenAI 那边吊销，再删掉本机的令牌。
#[tauri::command]
pub async fn cmd_chatgpt_logout(state: State<'_, AppState>) -> AppResult<LogoutResult> {
    chatgpt::logout(&state.db).await
}
