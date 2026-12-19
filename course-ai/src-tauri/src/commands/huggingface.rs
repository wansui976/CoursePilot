//! 设置 → 大模型里 Hugging Face 那份配置：在浏览器里登录、看账号、退出。实现见 `llm/huggingface.rs`。

use crate::commands::courses::AppState;
use crate::error::AppResult;
use crate::llm::huggingface::{self, AccountView, LoginStart};
use tauri::State;

/// 开始登录：第一次先替这台设备注册，再在本机开好接收回调的端口，返回授权页和这次登录的编号。
#[tauri::command]
pub async fn cmd_huggingface_login_start(state: State<'_, AppState>) -> AppResult<LoginStart> {
    huggingface::start_login(&state.db).await
}

/// 浏览器里登录完了没有：完了返回账号；还在等是 null（前端隔两秒再问）；失败报原因。
#[tauri::command]
pub async fn cmd_huggingface_login_poll(login_id: String) -> AppResult<Option<AccountView>> {
    huggingface::poll_login(&login_id)
}

/// 不等了：关掉接收回调的端口。
#[tauri::command]
pub async fn cmd_huggingface_login_cancel(login_id: String) -> AppResult<()> {
    huggingface::cancel_login(&login_id);
    Ok(())
}

/// 登录的账号（没登录是 null）。
#[tauri::command]
pub async fn cmd_huggingface_account(state: State<'_, AppState>) -> AppResult<Option<AccountView>> {
    huggingface::account(&state.db).await
}

/// 退出登录：删掉本机的令牌。
#[tauri::command]
pub async fn cmd_huggingface_logout(state: State<'_, AppState>) -> AppResult<()> {
    huggingface::logout(&state.db).await
}
