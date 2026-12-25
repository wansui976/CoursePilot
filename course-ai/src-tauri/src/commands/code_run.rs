//! 「跟着敲」：在本机跑代码块（笔记、助手回答里的），以及 Python 运行环境的下载和删除。
//!
//! 怎么隔离、限时见 `code_runner`；这里只管把输出一段段发给界面。

use serde::{Deserialize, Serialize};
use tauri::{Emitter, State};

use crate::code_runner::{
    self, packages, python, CodeCheck, CodeCheckResult, CodeChunk, CodeImage, CodeLang, CodeOutput,
    CodeRequest, CodeResult, CodeTable, DEFAULT_LIMIT_MS,
};
use crate::commands::courses::AppState;
use crate::commands::whisper::{app_data, DownloadEvent};
use crate::error::{AppError, AppResult};
use crate::pipeline::model_store;

/// Python 环境的下载和几个包的下载都报在这里（`DownloadEvent`）。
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
    /// 正在下（环境或者包）。
    pub python_downloading: bool,
    /// numpy 这几个包。
    pub packages: Vec<CodePackage>,
    /// 还没下的包一共多少字节。
    pub packages_download_size: u64,
    /// 下好的包占多少字节。
    pub packages_size_on_disk: u64,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CodePackage {
    pub name: String,
    pub version: String,
    pub installed: bool,
}

/// 跑这段代码还差什么没下。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CodeMissing {
    /// 差 Python 环境本身。
    pub python: bool,
    /// 差哪几个包（连同它们要用到的）。
    pub packages: Vec<String>,
    /// 一共要下多少字节。
    pub size: u64,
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
    /// SQL 一句查询的结果，或者 pandas 的一张表。
    Table {
        table: CodeTable,
    },
    /// 画出来的一张图。
    Image {
        image: CodeImage,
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
    let ready = packages::installed(&root);
    let all: Vec<&str> = packages::PACKAGES.iter().map(|one| one.name).collect();
    Ok(CodeRuntimeStatus {
        supported: code_runner::SUPPORTED,
        python_installed: python::is_installed(&root),
        python_version: python::PYTHON_VERSION.into(),
        python_download_size: python::ARCHIVE.size,
        python_size_on_disk: python::size_on_disk(&root),
        python_downloading: DOWNLOADING.try_lock().is_err(),
        packages: packages::PACKAGES
            .iter()
            .map(|one| CodePackage {
                name: one.name.into(),
                version: one.version.into(),
                installed: ready.iter().any(|package| package.name == one.name),
            })
            .collect(),
        packages_download_size: packages::missing(&root, &all).1,
        packages_size_on_disk: packages::size_on_disk(&root),
    })
}

/// 跑这几段 Python 还差什么没下；都有了就是 `None`。
fn missing_for<'a>(
    root: &std::path::Path,
    codes: impl IntoIterator<Item = &'a str>,
) -> Option<CodeMissing> {
    let mut names: Vec<&str> = Vec::new();
    for code in codes {
        names.extend(packages::imported(code).iter().map(|package| package.name));
    }
    let python = !python::is_installed(root);
    let (lacking, size) = packages::missing(root, &names);
    (python || !lacking.is_empty()).then(|| CodeMissing {
        python,
        packages: lacking.into_iter().map(String::from).collect(),
        size: size + if python { python::ARCHIVE.size } else { 0 },
    })
}

/// 要跑 Python 时它装在哪个模型存放目录下；别的语言不用。没装就报错。
pub(crate) async fn python_root(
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
    Ok(Some(root))
}

/// 这几段 Python 要用的都下好了；没有就报错，说差什么。
pub(crate) async fn ensure_python(
    app: &tauri::AppHandle,
    db: &crate::db::Db,
    codes: &[&str],
) -> AppResult<()> {
    let Some(root) = python_root(app, db, CodeLang::Python).await? else {
        return Ok(());
    };
    match missing_for(&root, codes.iter().copied()) {
        None => Ok(()),
        Some(lacking) => Err(AppError::Config(format!(
            "还没下载 {}",
            lacking.packages.join("、")
        ))),
    }
}

/// 这几段 Python 跑起来还差什么没下（出编程题之前问一次）。
#[tauri::command]
pub async fn cmd_code_missing(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    codes: Vec<String>,
) -> AppResult<Option<CodeMissing>> {
    let root = model_store::models_root(&state.db, &app_data(&app)?).await?;
    Ok(missing_for(&root, codes.iter().map(String::as_str)))
}

/// 跑一段。马上返回，输出和结果经事件送（命令没返回之前发的事件会被攒到最后一起到）。
/// 要用的环境或者包还没下就不跑，返回差什么，界面去问要不要下。
#[tauri::command]
pub async fn cmd_code_run(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    input: CodeRunInput,
) -> AppResult<Option<CodeMissing>> {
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
    let python_root = if input.lang == CodeLang::Python {
        let root = model_store::models_root(&state.db, &app_data(&app)?).await?;
        // 编程题：参考写法用到的也要有，测试里多半写着它。
        let solution = input.check.as_ref().map(|check| check.solution.as_str());
        let codes = [input.code.as_str()].into_iter().chain(solution);
        if let Some(lacking) = missing_for(&root, codes) {
            return Ok(Some(lacking));
        }
        Some(root)
    } else {
        None
    };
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
        let outcome = code_runner::run(&app, ticket, request, python_root, |output| {
            let event = match output {
                CodeOutput::Chunks(chunks) => CodeRunEvent::Output { chunks },
                CodeOutput::Table(table) => CodeRunEvent::Table { table },
                CodeOutput::Image(image) => CodeRunEvent::Image { image },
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
    Ok(None)
}

#[tauri::command]
pub async fn cmd_code_stop(app: tauri::AppHandle, run_id: String) -> AppResult<()> {
    code_runner::stop(&app, &run_id);
    Ok(())
}

/// 下载并装好 Python 运行环境和点了名的几个包；装过的跳过。
#[tauri::command]
pub async fn cmd_code_python_download(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    packages: Vec<String>,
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
    let names: Vec<&str> = packages.iter().map(String::as_str).collect();
    let first = if python::is_installed(&root) {
        0
    } else {
        python::ARCHIVE.size
    };
    let total = first + packages::missing(&root, &names).1;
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
    let done = async {
        python::install(&root, |received| emit(received, false, None)).await?;
        packages::install(&root, &names, |received| {
            emit(first + received, false, None)
        })
        .await
    };
    match done.await {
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

/// 删掉 Python 运行环境和几个包；`packages_only` 时只删包。
#[tauri::command]
pub async fn cmd_code_python_delete(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    packages_only: bool,
) -> AppResult<()> {
    let Ok(_idle) = DOWNLOADING.try_lock() else {
        return Err(AppError::Config("还在下载，等它下完再删".into()));
    };
    // 备着的那份 Python 也一起丢掉。
    code_runner::close(&app);
    let root = model_store::models_root(&state.db, &app_data(&app)?).await?;
    tokio::task::spawn_blocking(move || {
        packages::remove(&root)?;
        if packages_only {
            Ok(())
        } else {
            python::remove(&root)
        }
    })
    .await
    .map_err(|error| AppError::Other(error.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_what_is_missing_once() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let numpy = "import numpy as np";
        let lacking = missing_for(root, [numpy, "import pandas", numpy]).unwrap();
        assert!(lacking.python);
        assert_eq!(lacking.packages, ["numpy", "pandas"]);
        let size = packages::missing(root, &["pandas"]).1;
        assert_eq!(lacking.size, size + python::ARCHIVE.size);

        let dir = python::dir(root);
        std::fs::create_dir_all(&dir).unwrap();
        for name in [
            "pyodide.js",
            "pyodide.asm.mjs",
            "pyodide.asm.wasm",
            "python_stdlib.zip",
            "pyodide-lock.json",
        ] {
            std::fs::write(dir.join(name), "x").unwrap();
        }
        assert_eq!(missing_for(root, ["print(1)"]), None);
        let lacking = missing_for(root, [numpy]).unwrap();
        assert_eq!(
            (lacking.python, lacking.packages.as_slice()),
            (false, ["numpy".to_string()].as_slice())
        );
    }
}
