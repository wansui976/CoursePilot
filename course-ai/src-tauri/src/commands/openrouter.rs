//! 设置 → 大模型里 OpenRouter 那份配置的「用 OpenRouter 登录」：在浏览器里授权，拿回一把 Key，
//! 前端填进这份配置再照常保存。实现见 `llm/openrouter.rs`。

use crate::error::AppResult;
use crate::llm::openrouter::{self, LoginKey, LoginStart};

/// 开始登录：在本机开好接收回调的端口，返回授权页和这次登录的编号。
#[tauri::command]
pub async fn cmd_openrouter_login_start() -> AppResult<LoginStart> {
    openrouter::start_login().await
}

/// 浏览器里授权完了没有：完了返回 Key；还在等是 null（前端隔两秒再问）；失败报原因。
#[tauri::command]
pub async fn cmd_openrouter_login_poll(login_id: String) -> AppResult<Option<LoginKey>> {
    openrouter::poll_login(&login_id)
}

/// 不等了：关掉接收回调的端口。
#[tauri::command]
pub async fn cmd_openrouter_login_cancel(login_id: String) -> AppResult<()> {
    openrouter::cancel_login(&login_id);
    Ok(())
}
