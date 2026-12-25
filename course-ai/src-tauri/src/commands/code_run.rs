//! 「跟着敲」：在本机跑代码块（笔记、助手回答里的），以及 Python 运行环境的下载和删除。
//!
//! 怎么隔离、限时见 `code_runner`；这里只管把输出一段段发给界面。

use serde::{Deserialize, Serialize};
use tauri::{Emitter, State};

use crate::code_runner::{
    self, python, CodeCheck, CodeCheckResult, CodeChunk, CodeLang, CodeOutput, CodeRequest,
    CodeResult, CodeTable, DEFAULT_LIMIT_MS,
};
use crate::commands::courses::AppState;
use crate::commands::whisper::{app_data, DownloadEvent};
use crate::error::{AppError, AppResult};
use crate::pipeline::model_store;

/// 下载进度事件（`DownloadEvent`）。
pub const DOWNLOAD_EVENT: &str = "code-python:download";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CodeRuntimeStatus {
    /// 这台设备能不能跑代码（手机还不能）。
    pub supported: bool,
    /// Python 环境装好了没有；JavaScript、SQL 不用装。
    pub python_installed: bool,
    /// 「3.14」。
    pub python_version: String,
    /// 要下多少字节。
    pub python_download_size: u64,
    /// 装好以后占多少字节。
    pub python_size_on_disk: u64,
    /// 正在下。
    pub python_downloading: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CodeRunInput {
    /// 界面给的号：事件名 `code-run:<runId>`，也用来叫停。
    pub run_id: String,
    pub lang: CodeLang,
    pub code: String,
    /// 一次交进去的标准输入（`input()` 一行行读）。
    pub stdin: String,
    /// SQL：同一篇笔记、同一段对话、同一讲里前面的几段，按先后排。别的语言是空的。
    pub before: Vec<String>,
    /// 编程题交卷：跑完再对一遍测试。
    #[serde(default)]
    #[cfg_attr(test, ts(optional))]
    pub check: Option<CodeCheck>,
    /// 最多跑多久；不给就是 10 秒。
    pub limit_ms: Option<u32>,
}

/// `code-run:<runId>` 上的一件事。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum CodeRunEvent {
    Output {
        chunks: Vec<CodeChunk>,
    },
    /// SQL 一句查询的结果。
    Table {
        table: CodeTable,
    },
    /// 一条测试的结果，按先后来。
    Check {
        check: CodeCheckResult,
    },
    Done {
        result: CodeResult,
    },
    /// 没跑成（窗口开不了之类），不是代码出错。
    Failed {
        message: String,
    },
}

/// 同一时刻只下一份。
static DOWNLOADING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tauri::command]
pub async fn cmd_code_runtime_status(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> AppResult<CodeRuntimeStatus> {
    let root = model_store::models_root(&state.db, &app_data(&app)?).await?;
    Ok(CodeRuntimeStatus {
        supported: code_runner::SUPPORTED,
        python_installed: python::is_installed(&root),
        python_version: python::PYTHON_VERSION.into(),
        python_download_size: python::ARCHIVE.size,
        python_size_on_disk: python::size_on_disk(&root),
        python_downloading: DOWNLOADING.try_lock().is_err(),
    })
}

/// 要跑 Python 时它装在哪；别的语言不用。没装就报错。
pub(crate) async fn python_dir(
    app: &tauri::AppHandle,
    db: &crate::db::Db,
    lang: CodeLang,
) -> AppResult<Option<std::path::PathBuf>> {
    if lang != CodeLang::Python {
        return Ok(None);
    }
    let root = model_store::models_root(db, &app_data(app)?).await?;
    if !python::is_installed(&root) {
        return Err(AppError::Config(format!(
            "还没下载{}",
            python::DISPLAY_NAME
        )));
    }
    Ok(Some(python::dir(&root)))
}

/// 跑一段。马上返回，输出和结果经事件送（命令没返回之前发的事件会被攒到最后一起到）。
#[tauri::command]
pub async fn cmd_code_run(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    input: CodeRunInput,
) -> AppResult<()> {
    if !code_runner::SUPPORTED {
        return Err(AppError::Config("现在只有电脑上能运行代码".into()));
    }
    // 事件名里只能有字母数字和几个符号。
    if input.run_id.is_empty()
        || !input
            .run_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err(AppError::Config("运行的编号不对".into()));
    }
    let python_dir = python_dir(&app, &state.db, input.lang).await?;
    let event_name = format!("code-run:{}", input.run_id);
    let request = CodeRequest {
        lang: input.lang,
        code: input.code,
        stdin: input.stdin,
        before: input.before,
        check: input.check,
        limit_ms: input.limit_ms.map_or(DEFAULT_LIMIT_MS, u64::from),
    };
    let ticket = code_runner::begin(&app, &input.run_id);
    tauri::async_runtime::spawn(async move {
        let outcome = code_runner::run(&app, ticket, request, python_dir, |output| {
            let event = match output {
                CodeOutput::Chunks(chunks) => CodeRunEvent::Output { chunks },
                CodeOutput::Table(table) => CodeRunEvent::Table { table },
                CodeOutput::Check(check) => CodeRunEvent::Check { check },
            };
            let _ = app.emit(&event_name, event);
        })
        .await;
        let last = match outcome {
            Ok(result) => CodeRunEvent::Done { result },
            Err(error) => CodeRunEvent::Failed {
                message: error.to_string(),
            },
        };
        let _ = app.emit(&event_name, last);
    });
    Ok(())
}

#[tauri::command]
pub async fn cmd_code_stop(app: tauri::AppHandle, run_id: String) -> AppResult<()> {
    code_runner::stop(&app, &run_id);
    Ok(())
}

/// 下载并装好 Python 运行环境；装过了就什么都不做。
#[tauri::command]
pub async fn cmd_code_python_download(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> AppResult<()> {
    if !code_runner::SUPPORTED {
        return Err(AppError::Config("现在只有电脑上能运行代码".into()));
    }
    // 两处同时点：后一个排着，排到时已经装好了，不会再下。
    let _downloading = DOWNLOADING.lock().await;
    let root = model_store::models_root(&state.db, &app_data(&app)?).await?;
    let _keep_alive = crate::keep_alive::hold(
        crate::keep_alive::Kind::ModelDownload,
        "code-python",
        python::DISPLAY_NAME,
    );
    let total = python::ARCHIVE.size;
    let emit = |received: u64, done: bool, error: Option<String>| {
        app.emit(
            DOWNLOAD_EVENT,
            DownloadEvent {
                id: "python".into(),
                received,
                total,
                done,
                error,
            },
        )
        .ok();
    };
    match python::install(&root, |received| emit(received, false, None)).await {
        Ok(()) => {
            emit(total, true, None);
            Ok(())
        }
        Err(error) => {
            emit(0, true, Some(error.to_string()));
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn cmd_code_python_delete(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> AppResult<()> {
    let Ok(_idle) = DOWNLOADING.try_lock() else {
        return Err(AppError::Config("还在下载，等它下完再删".into()));
    };
    // 备着的那份 Python 也一起丢掉。
    code_runner::close(&app);
    let root = model_store::models_root(&state.db, &app_data(&app)?).await?;
    tokio::task::spawn_blocking(move || python::remove(&root))
        .await
        .map_err(|error| AppError::Other(error.to_string()))?
}
