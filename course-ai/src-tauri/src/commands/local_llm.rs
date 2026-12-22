//! 设置 → 大模型 → 本机小模型：看这台电脑适合哪一档、下载 / 删除模型文件、测速。
//!
//! 模型配置本身（那一行）和别的配置一样经 `save_llm_config` 存；这里只管文件和测速。

use std::collections::BTreeMap;

use serde::Serialize;
use tauri::{Emitter, State};

use crate::commands::courses::AppState;
use crate::commands::settings::{get_setting, set_setting};
use crate::commands::whisper::{
    app_data, download_client, download_files, DownloadEvent, DOWNLOAD_STALL_TIMEOUT,
};
use crate::error::{AppError, AppResult};
use crate::llm::local::{self, SpeedReport};
use crate::pipeline::model_store;

/// 下载进度事件（`DownloadEvent`，id 是模型 id）。
pub const DOWNLOAD_EVENT: &str = "local-llm:download";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct LocalLlmModel {
    /// 存进配置 `model` 的 id，如 `local:qwen3.5-2b`。
    pub id: String,
    /// light / standard
    #[cfg_attr(test, ts(type = "\"light\" | \"standard\""))]
    pub tier: String,
    pub name: String,
    pub file_name: String,
    pub size: u64,
    pub installed: bool,
    /// 已经下到本机的大小（含下了一半的）：界面据此写「接着下」。
    pub size_on_disk: u64,
    /// 内存少于这么多（GB）时不推荐这一档。
    pub recommended_ram_gb: u64,
    /// 能接哪些活儿：chapters / summary / mindmap。
    pub tasks: Vec<String>,
    /// 上次测速（没测过就没有）。
    pub speed: Option<SpeedReport>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct LocalLlmStatus {
    /// 这台设备能不能跑（手机不能）。
    pub supported: bool,
    /// 物理内存（字节）；拿不到就没有。
    pub total_memory: Option<u64>,
    /// 按内存推荐哪一档；内存太少时没有（界面写一句会很卡）。
    #[cfg_attr(test, ts(type = "\"light\" | \"standard\" | null"))]
    pub recommended_tier: Option<String>,
    /// 测速低于这个（token/秒）就建议换轻一档或在线模型。
    pub slow_tokens_per_second: f64,
    pub models: Vec<LocalLlmModel>,
}

async fn speed_reports(db: &crate::db::Db) -> BTreeMap<String, SpeedReport> {
    get_setting(db, local::SPEED_SETTING)
        .await
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn size_on_disk(path: &std::path::Path) -> u64 {
    let mut part = path.as_os_str().to_os_string();
    part.push(".part");
    [path.to_path_buf(), std::path::PathBuf::from(part)]
        .iter()
        .filter_map(|file| std::fs::metadata(file).ok())
        .map(|meta| meta.len())
        .max()
        .unwrap_or(0)
}

#[tauri::command]
pub async fn cmd_local_llm_status(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> AppResult<LocalLlmStatus> {
    let root = model_store::models_root(&state.db, &app_data(&app)?).await?;
    let mut speeds = speed_reports(&state.db).await;
    let total_memory = local::total_memory_bytes();
    let models = local::MODELS
        .iter()
        .map(|model| {
            let path = local::model_path(&root, model);
            let tasks = [
                (crate::llm::profiles::AiTask::Chapters, "chapters"),
                (crate::llm::profiles::AiTask::Summary, "summary"),
                (crate::llm::profiles::AiTask::Mindmap, "mindmap"),
            ]
            .into_iter()
            .filter(|(task, _)| local::supports(model.id, *task))
            .map(|(_, name)| name.to_string())
            .collect();
            LocalLlmModel {
                id: model.id.into(),
                tier: model.tier.into(),
                name: model.display_name.into(),
                file_name: model.file.path.into(),
                size: model.file.size,
                installed: local::is_installed(&root, model),
                size_on_disk: size_on_disk(&path),
                recommended_ram_gb: model.recommended_ram_gb,
                tasks,
                speed: speeds.remove(model.id),
            }
        })
        .collect();
    Ok(LocalLlmStatus {
        supported: local::SUPPORTED,
        total_memory,
        recommended_tier: local::recommended_tier(total_memory).map(str::to_string),
        slow_tokens_per_second: local::SLOW_TOKENS_PER_SECOND,
        models,
    })
}

fn model(id: &str) -> AppResult<&'static local::LocalLlm> {
    local::find(id).ok_or_else(|| AppError::Config(format!("未知的本机小模型：{id}")))
}

#[tauri::command]
pub async fn cmd_local_llm_download(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> AppResult<()> {
    if !local::SUPPORTED {
        return Err(AppError::Config("本机小模型只能在电脑上用".into()));
    }
    let model = model(&id)?;
    // 一次只下一个：向导里在下、又到设置里点一次，两边会往同一个 `.part` 里写。
    // 排到时再看装好了没有，前一个刚下完的就不用再下。
    static DOWNLOADING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _downloading = DOWNLOADING.lock().await;
    let root = model_store::models_root(&state.db, &app_data(&app)?).await?;
    let missing = if local::is_installed(&root, model) {
        Vec::new()
    } else {
        vec![(local::model_path(&root, model), &model.file)]
    };
    let total: u64 = missing.iter().map(|(_, file)| file.size).sum();
    let _keep_alive = crate::keep_alive::hold(
        crate::keep_alive::Kind::ModelDownload,
        model.id,
        model.display_name,
    );
    let emit = |received: u64, done: bool, error: Option<String>| {
        app.emit(
            DOWNLOAD_EVENT,
            DownloadEvent {
                id: model.id.into(),
                received,
                total,
                done,
                error,
            },
        )
        .ok();
    };
    let client = download_client(DOWNLOAD_STALL_TIMEOUT)?;
    if let Err(error) = download_files(&client, model.display_name, missing, |received| {
        emit(received, false, None)
    })
    .await
    {
        emit(0, true, Some(error.to_string()));
        return Err(error);
    }
    emit(total, true, None);
    Ok(())
}

#[tauri::command]
pub async fn cmd_local_llm_delete(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> AppResult<()> {
    use crate::keep_alive::{is_active, Kind};
    let model = model(&id)?;
    if is_active(Kind::ModelDownload) || is_active(Kind::Processing) {
        return Err(AppError::Config(
            "有模型在下载或视频在处理，等它们结束后再删".into(),
        ));
    }
    // Windows 上进程开着文件就删不掉：先停（会等手上的请求做完），删完才让别的请求再起。
    let _stopped = local::exclusive().await;
    let root = model_store::models_root(&state.db, &app_data(&app)?).await?;
    let path = local::model_path(&root, model);
    let mut part = path.as_os_str().to_os_string();
    part.push(".part");
    for file in [path.clone(), std::path::PathBuf::from(part)] {
        if file.exists() {
            tokio::fs::remove_file(&file).await?;
        }
    }
    let mut speeds = speed_reports(&state.db).await;
    if speeds.remove(model.id).is_some() {
        set_setting(
            &state.db,
            local::SPEED_SETTING,
            &serde_json::to_string(&speeds)?,
        )
        .await?;
    }
    Ok(())
}

/// 测一次速度，记下来（设置那一行写出来），也交回给界面。
#[tauri::command]
pub async fn cmd_local_llm_speed_test(
    state: State<'_, AppState>,
    id: String,
) -> AppResult<SpeedReport> {
    let report = local::speed_test(&id).await?;
    let mut speeds = speed_reports(&state.db).await;
    speeds.insert(report.model_id.clone(), report.clone());
    set_setting(
        &state.db,
        local::SPEED_SETTING,
        &serde_json::to_string(&speeds)?,
    )
    .await?;
    Ok(report)
}
