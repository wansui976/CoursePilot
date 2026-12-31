//! 诊断信息：界面报错写进本机日志，按需拼成一份纯文本给用户看过再发（见 `diagnostics`）。

use crate::commands::courses::AppState;
use crate::diagnostics::{log_file, report};
use crate::downloads::DownloadQueue;
use crate::error::{AppError, AppResult};
use serde::Deserialize;
use std::path::PathBuf;
use tauri::{AppHandle, Manager as _, State};

/// 一次最多收这么多条：界面死循环报错时别把日志刷满。
const MAX_ENTRIES: usize = 20;

/// 界面这头出的一个错。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ClientError {
    /// 哪儿报的：命令名，或「界面」里的哪一块。
    pub source: String,
    pub message: String,
}

#[tauri::command]
pub async fn cmd_log_client_errors(errors: Vec<ClientError>) -> AppResult<()> {
    for error in errors.into_iter().take(MAX_ENTRIES) {
        let source: String = error
            .source
            .chars()
            .filter(|c| !c.is_whitespace() && !c.is_control())
            .take(60)
            .collect();
        log_file::record("ERROR", &source, &error.message);
    }
    Ok(())
}

#[tauri::command]
pub async fn cmd_diagnostics_report(
    app: AppHandle,
    state: State<'_, AppState>,
    ui: report::UiInfo,
) -> AppResult<String> {
    let downloads = app.state::<DownloadQueue>().snapshot();
    report::build(&state.db, &ui, &downloads).await
}

/// 存成文本文件：桌面存到用户选的位置，手机写进应用目录（返回路径，前端交给系统分享）。
#[tauri::command]
pub async fn cmd_save_diagnostics(
    app: AppHandle,
    content: String,
    dest: Option<String>,
) -> AppResult<String> {
    if !content.starts_with(report::HEADING) {
        return Err(AppError::Other("不是诊断信息".into()));
    }
    let out = match dest.filter(|dest| !dest.trim().is_empty()) {
        Some(dest) => {
            let mut path = PathBuf::from(dest);
            if path.extension().and_then(|ext| ext.to_str()) != Some("txt") {
                path.set_extension("txt");
            }
            path
        }
        None => {
            let dir = app
                .path()
                .app_data_dir()
                .map_err(|error| AppError::Config(format!("app_data_dir: {error}")))?
                .join("exports")
                .join("diagnostics");
            std::fs::create_dir_all(&dir)?;
            dir.join("CoursePilot 诊断信息.txt")
        }
    };
    tokio::fs::write(&out, content.as_bytes()).await?;
    Ok(out.to_string_lossy().into_owned())
}
