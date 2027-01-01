use crate::commands::courses::AppState;
use crate::error::{AppError, AppResult};
use crate::pipeline::{local_asr, model_store};
use futures_util::StreamExt;
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::{Emitter, Manager, State};
use tokio::io::AsyncWriteExt;

const DOWNLOAD_USER_AGENT: &str = "CourseAI/0.1 (https://dev.courseai.app)";

/// 清单里的一项。
#[derive(Debug, Clone, Serialize)]
pub struct ListedModel {
    pub id: String,
    pub display_name: String,
    pub size_bytes: u64,
    pub url: String,
    /// 这台设备此刻放得下它（手机上按可用内存判断；桌面上总是 true）。
    pub fits_memory: bool,
}

pub(crate) fn app_data(app: &tauri::AppHandle) -> AppResult<PathBuf> {
    app.path()
        .app_data_dir()
        .map_err(|error| AppError::Config(error.to_string()))
}

#[tauri::command]
pub async fn cmd_list_whisper_models(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> AppResult<Vec<(ListedModel, bool)>> {
    let root = model_store::models_root(&state.db, &app_data(&app)?).await?;
    let available_mb = local_asr::available_memory_mb();
    // SenseVoice / Qwen3-ASR 排前面：中文课上它们比 Whisper 准得多（docs/asr-benchmark）。
    let sherpa = local_asr::MODELS.iter().map(|model| {
        (
            ListedModel {
                id: model.id.into(),
                display_name: model.display_name.into(),
                size_bytes: model.download_size(),
                url: model.files[0].urls[0].into(),
                fits_memory: model.fits_memory(available_mb),
            },
            local_asr::is_installed(&root, model),
        )
    });
    Ok(sherpa.collect())
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ModelsDir {
    pub path: String,
    pub is_default: bool,
    pub default_path: String,
    /// 当前目录里已下载的模型一共多大。
    pub size_bytes: u64,
    /// 其中已经不再使用的旧模型（Whisper、桌面上的 sherpa 版 Qwen3-ASR）占多少，可以一键删掉。
    pub legacy_bytes: u64,
}

#[tauri::command]
pub async fn cmd_get_models_dir(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> AppResult<ModelsDir> {
    let default = app_data(&app)?;
    let root = model_store::models_root(&state.db, &default).await?;
    let (size_bytes, legacy_bytes) = tokio::task::spawn_blocking({
        let root = root.clone();
        move || {
            let legacy = model_store::legacy_dirs(&root)
                .iter()
                .map(|d| model_store::dir_size(d))
                .sum();
            (model_store::models_size(&root), legacy)
        }
    })
    .await
    .unwrap_or((0, 0));
    Ok(ModelsDir {
        is_default: root == default,
        size_bytes,
        legacy_bytes,
        path: root.to_string_lossy().to_string(),
        default_path: default.to_string_lossy().to_string(),
    })
}

/// 删掉不再使用的旧模型（见 `model_store::legacy_dirs`）。正在处理视频、下载模型时不删。
#[tauri::command]
pub async fn cmd_delete_legacy_models(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> AppResult<ModelsDir> {
    use crate::keep_alive::{is_active, Kind};
    if is_active(Kind::ModelDownload) || is_active(Kind::Processing) {
        return Err(AppError::Config(
            "有模型在下载或视频在处理，等它们结束后再删".into(),
        ));
    }
    let root = model_store::models_root(&state.db, &app_data(&app)?).await?;
    for dir in model_store::legacy_dirs(&root) {
        tokio::fs::remove_dir_all(&dir).await?;
    }
    cmd_get_models_dir(app, state).await
}

/// 删掉一个已下载的识别模型（只删它自己的目录；几个模型共用的 VAD 很小，留着）。
/// 和删旧模型同一个规矩：有模型在下载、有视频在处理时不删——识别可能正读着它。
pub async fn delete_model(root: &Path, id: &str) -> AppResult<()> {
    use crate::keep_alive::{is_active, Kind};
    if is_active(Kind::ModelDownload) || is_active(Kind::Processing) {
        return Err(AppError::Config(
            "有模型在下载或视频在处理，等它们结束后再删".into(),
        ));
    }
    let model = local_asr::find(id).ok_or_else(|| AppError::NotFound(format!("model {id}")))?;
    let dir = local_asr::model_dir(root, model);
    match tokio::fs::remove_dir_all(&dir).await {
        Ok(()) => Ok(()),
        // 已经不在了：结果一样，不算错。
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

#[tauri::command]
pub async fn cmd_delete_asr_model(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> AppResult<()> {
    let root = model_store::models_root(&state.db, &app_data(&app)?).await?;
    delete_model(&root, &id).await
}

/// 课件 OCR 用的 PaddleOCR 模型（只在桌面上有）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PaddleOcrStatus {
    /// 这个平台能不能用（手机上用系统 OCR，没有这一项）。
    pub available: bool,
    pub installed: bool,
    pub download_size: u64,
    /// 已经下到本机的大小（含下了一半的）。
    pub size_on_disk: u64,
}

#[tauri::command]
pub async fn cmd_paddle_ocr_status(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> AppResult<PaddleOcrStatus> {
    paddle::status(&app, &state).await
}

/// 下载 PaddleOCR 模型（两个 onnx + 字典，约 30MB）。进度走 `ocr-model:download` 事件，
/// 下载、校验、续传和语音识别模型是同一套。
#[tauri::command]
pub async fn cmd_download_paddle_ocr(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> AppResult<()> {
    paddle::download(&app, &state).await
}

/// 删掉 PaddleOCR 模型。设置里正选着它的话改回系统 OCR，免得下一页课件直接报「模型还没下载」。
#[tauri::command]
pub async fn cmd_delete_paddle_ocr(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> AppResult<()> {
    paddle::delete(&app, &state).await
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod paddle {
    use super::*;
    use crate::pipeline::paddle_ocr;

    pub async fn status(app: &tauri::AppHandle, state: &AppState) -> AppResult<PaddleOcrStatus> {
        let root = model_store::models_root(&state.db, &app_data(app)?).await?;
        Ok(PaddleOcrStatus {
            available: true,
            installed: paddle_ocr::is_installed(&root),
            download_size: paddle_ocr::download_size(),
            size_on_disk: model_store::dir_size(&paddle_ocr::model_dir(&root)),
        })
    }

    pub async fn download(app: &tauri::AppHandle, state: &AppState) -> AppResult<()> {
        let root = model_store::models_root(&state.db, &app_data(app)?).await?;
        let missing = paddle_ocr::missing_files(&root);
        let total: u64 = missing.iter().map(|(_, file)| file.size).sum();
        let client = download_client(DOWNLOAD_STALL_TIMEOUT)?;
        let emit = |received: u64, done: bool| {
            app.emit(
                "ocr-model:download",
                DownloadEvent {
                    id: "paddle".into(),
                    received,
                    total,
                    done,
                    error: None,
                },
            )
            .ok();
        };
        download_files(&client, paddle_ocr::DISPLAY_NAME, missing, |received| {
            emit(received, false)
        })
        .await?;
        emit(total, true);
        Ok(())
    }

    pub async fn delete(app: &tauri::AppHandle, state: &AppState) -> AppResult<()> {
        let root = model_store::models_root(&state.db, &app_data(app)?).await?;
        let dir = paddle_ocr::model_dir(&root);
        if dir.exists() {
            tokio::fs::remove_dir_all(&dir).await?;
        }
        if crate::commands::tools::resolve_ocr_backend(&state.db).await == "paddle" {
            crate::commands::settings::set_setting(&state.db, "ocr_backend", "local").await?;
        }
        Ok(())
    }
}

/// 手机上用系统 OCR（Apple Vision / ML Kit），没有 PaddleOCR。
#[cfg(any(target_os = "android", target_os = "ios"))]
mod paddle {
    use super::*;

    pub async fn status(_app: &tauri::AppHandle, _state: &AppState) -> AppResult<PaddleOcrStatus> {
        Ok(PaddleOcrStatus {
            available: false,
            installed: false,
            download_size: 0,
            size_on_disk: 0,
        })
    }

    pub async fn download(_app: &tauri::AppHandle, _state: &AppState) -> AppResult<()> {
        Err(AppError::Other(
            "这台设备用系统自带的 OCR，不需要下载 PaddleOCR".into(),
        ))
    }

    pub async fn delete(_app: &tauri::AppHandle, _state: &AppState) -> AppResult<()> {
        Ok(())
    }
}

#[derive(Serialize, Clone)]
struct MoveEvent {
    copied: u64,
    total: u64,
}

/// 换模型存放目录，已下载的模型跟着搬过去。`path` 为空 = 恢复默认（应用数据目录）。
///
/// 有模型在下载、有视频在处理时不换：正在写的文件被搬走，下载会断、识别会读到一半的模型。
/// 先搬、搬完再改设置：中途失败时设置还指着旧目录，旧目录里的模型原封不动。
#[tauri::command]
pub async fn cmd_set_models_dir(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    path: Option<String>,
) -> AppResult<ModelsDir> {
    use crate::keep_alive::{is_active, Kind};
    if is_active(Kind::ModelDownload) || is_active(Kind::Processing) {
        return Err(AppError::Config(
            "有模型在下载或视频在处理，等它们结束后再换存放位置".into(),
        ));
    }
    let default = app_data(&app)?;
    let old_root = model_store::models_root(&state.db, &default).await?;
    let new_root = match path.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
        Some(path) => PathBuf::from(path),
        None => default.clone(),
    };
    // 开着的模型进程占着文件（Windows 上搬不动），先停掉；拿到新位置存好为止，
    // 期间要用它们的请求排队，免得又从旧位置拉起来。
    let _stopped = if model_store::same_dir(&new_root, &old_root) {
        None
    } else {
        Some((
            crate::llm::local::exclusive().await,
            crate::pipeline::semantic::stop_local_server().await,
        ))
    };
    if _stopped.is_some() {
        model_store::validate_new_root(&new_root, &old_root)?;
        let _keep_alive =
            crate::keep_alive::hold(Kind::ModelDownload, "move-models", "搬移识别模型");
        let (from, to, handle) = (old_root.clone(), new_root.clone(), app.clone());
        tokio::task::spawn_blocking(move || {
            let mut last = std::time::Instant::now() - std::time::Duration::from_secs(1);
            model_store::move_models(&from, &to, |copied, total| {
                // 复制按 4 MB 一块报进度，限个流，免得每秒往前端发几百个事件。
                if copied == total || last.elapsed() >= std::time::Duration::from_millis(200) {
                    last = std::time::Instant::now();
                    handle.emit("models:move", MoveEvent { copied, total }).ok();
                }
            })
        })
        .await
        .map_err(|e| AppError::Other(format!("搬移模型的任务异常退出：{e}")))?
        .map_err(|e| AppError::Other(format!("搬移模型失败（原来的模型都还在）：{e}")))?;
    }
    let value = if new_root == default {
        String::new()
    } else {
        new_root.to_string_lossy().to_string()
    };
    crate::commands::settings::set_setting(&state.db, model_store::MODELS_DIR_SETTING, &value)
        .await?;
    cmd_get_models_dir(app, state).await
}

#[derive(Serialize, Clone)]
pub(crate) struct DownloadEvent {
    pub(crate) id: String,
    pub(crate) received: u64,
    pub(crate) total: u64,
    pub(crate) done: bool,
    pub(crate) error: Option<String>,
}

/// 下载一个本地识别模型（命令名沿用早期 Whisper 时代的叫法，前端还在用）。
#[tauri::command]
pub async fn cmd_download_whisper_model(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> AppResult<()> {
    // 下到用户选的模型存放目录（可能在别的盘）。
    let data_dir = model_store::models_root(&state.db, &app_data(&app)?).await?;
    let model = local_asr::find(&id).ok_or_else(|| AppError::NotFound(format!("model {id}")))?;
    download_sherpa_model(&app, &data_dir, model).await
}

/// 下载一个 sherpa 模型缺的文件（含共用的 VAD）。
///
/// 一个文件一个文件来：每个文件依次试它的下载源，边下边算 SHA-256，和官方发布包里那份
/// 对上了才改名就位。所以中途断网、换了源都不会留下坏文件，已经下好的文件下次不再重下。
/// 进度按全部缺失文件的总字节数报，前端看到的是一根连续的进度条。
async fn download_sherpa_model(
    app: &tauri::AppHandle,
    data_dir: &Path,
    model: &'static local_asr::SherpaModel,
) -> AppResult<()> {
    let missing = local_asr::missing_files(data_dir, model);
    let total: u64 = missing.iter().map(|(_, file)| file.size).sum();
    let client = download_client(DOWNLOAD_STALL_TIMEOUT)?;
    let _keep_alive = crate::keep_alive::hold(
        crate::keep_alive::Kind::ModelDownload,
        model.id,
        model.display_name,
    );
    let emit = |received: u64, done: bool| {
        if total > 0 {
            crate::keep_alive::report(
                model.id,
                "download",
                received as f64 / total as f64,
                // 和设置里模型清单的大小一样按 1024² 算，两边对得上。
                &format!(
                    "{:.0} / {:.0} MB",
                    received as f64 / 1048576.0,
                    total as f64 / 1048576.0
                ),
            );
        }
        app.emit(
            "whisper:download",
            DownloadEvent {
                id: model.id.into(),
                received,
                total,
                done,
                error: None,
            },
        )
        .ok();
    };
    download_files(&client, model.display_name, missing, |received| {
        emit(received, false)
    })
    .await?;
    emit(total, true);
    Ok(())
}

/// 换着下载源试几轮。慢网上一个源下到一半断掉很常见：每次都从已经下好的地方接着下，
/// 所以多试几轮的代价很小。
const DOWNLOAD_ROUNDS: usize = 3;

/// 下载中途多久收不到一个字节就算这个源卡住了。卡住和断线一样处理：已下的部分留着，
/// 换下一个源接着续传。此前只有连接超时，源在半路不吐数据时进度条就永远停在那里。
pub(crate) const DOWNLOAD_STALL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// 模型下载用的客户端：连接 15 秒连不上算失败；连上以后 `stall` 内一个字节都没收到也算失败。
/// 不设总超时——几百 MB 的模型在慢网络上下半小时是正常的。
pub(crate) fn download_client(stall: std::time::Duration) -> AppResult<reqwest::Client> {
    crate::net_proxy::client_builder()
        .user_agent(DOWNLOAD_USER_AGENT)
        .connect_timeout(std::time::Duration::from_secs(15))
        .read_timeout(stall)
        .build()
        .map_err(|error| AppError::Other(error.to_string()))
}
/// 这么久一个字节都没收到就当连接卡死了，断开换下一个源（已下的部分留着续传）。
const STALL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// 依次下载这些文件。每个文件轮流试它的下载源，失败就换下一个、断点续传，最多 DOWNLOAD_ROUNDS 轮。
pub(crate) async fn download_files(
    client: &reqwest::Client,
    label: &str,
    files: Vec<(PathBuf, &'static local_asr::ModelFile)>,
    progress: impl Fn(u64),
) -> AppResult<()> {
    let mut finished = 0_u64;
    for (path, file) in files {
        let mut last_error = String::new();
        let mut ok = false;
        'rounds: for _ in 0..DOWNLOAD_ROUNDS {
            for url in file.urls {
                match fetch_verified(client, url, &path, file, |got| progress(finished + got)).await
                {
                    Ok(()) => {
                        ok = true;
                        break 'rounds;
                    }
                    Err(error) => {
                        tracing::warn!(%url, %error, "模型文件下载中断，换下一个源接着下");
                        last_error = error.to_string();
                    }
                }
            }
        }
        if !ok {
            return Err(AppError::Other(format!(
                "{label} 的 {} 所有下载源都失败了：{last_error}",
                file.path
            )));
        }
        finished += file.size;
        progress(finished);
    }
    Ok(())
}

fn part_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".part");
    path.with_file_name(name)
}

/// 从一个源把文件下到 `<path>.part`：已经有一截就用 Range 接着下（各个源的内容按哈希核对过是同一份，
/// 换源续传也没问题）。下满了核对大小和 SHA-256，对上才改名成 `path`；对不上说明这份是坏的，删掉重来。
/// 中途出错（断线、卡住）不删已下的部分，留给下一次续传。
async fn fetch_verified(
    client: &reqwest::Client,
    url: &str,
    path: &Path,
    file: &local_asr::ModelFile,
    progress: impl Fn(u64),
) -> AppResult<()> {
    use sha2::{Digest, Sha256};
    use tokio::io::AsyncReadExt;
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await?;
        crate::device_backup::exclude(parent);
    }
    let tmp = part_path(path);

    // 续传前把已下的部分喂进哈希。
    let mut hasher = Sha256::new();
    let mut have = 0_u64;
    if let Ok(mut existing) = tokio::fs::File::open(&tmp).await {
        let mut buf = vec![0u8; 1 << 20];
        loop {
            let n = existing.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
            have += n as u64;
        }
    }
    if have > file.size {
        tokio::fs::remove_file(&tmp).await?;
        hasher = Sha256::new();
        have = 0;
    }

    if have < file.size {
        let mut request = client.get(url);
        if have > 0 {
            request = request.header(reqwest::header::RANGE, format!("bytes={have}-"));
        }
        let resp = request
            .send()
            .await
            .map_err(|error| AppError::Other(error.to_string()))?
            .error_for_status()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let mut out = if have > 0 && resp.status() == reqwest::StatusCode::PARTIAL_CONTENT {
            tokio::fs::OpenOptions::new()
                .append(true)
                .open(&tmp)
                .await?
        } else {
            // 没要 Range，或者这个源不支持 Range、把整份又发了一遍：从头写。
            hasher = Sha256::new();
            have = 0;
            tokio::fs::File::create(&tmp).await?
        };
        progress(have);
        let mut stream = resp.bytes_stream();
        loop {
            let next = tokio::time::timeout(STALL_TIMEOUT, stream.next())
                .await
                .map_err(|_| {
                    AppError::Other(format!(
                        "{} 下载卡住超过 {} 秒",
                        file.path,
                        STALL_TIMEOUT.as_secs()
                    ))
                })?;
            let Some(chunk) = next else { break };
            let bytes = chunk.map_err(|error| AppError::Other(error.to_string()))?;
            hasher.update(&bytes);
            out.write_all(&bytes).await?;
            have += bytes.len() as u64;
            if have > file.size {
                break;
            }
            progress(have);
        }
        out.flush().await?;
        drop(out);
        if have < file.size {
            return Err(AppError::Other(format!(
                "{} 只下到 {have} / {} 字节，连接就断了",
                file.path, file.size
            )));
        }
    }

    let digest = format!("{:x}", hasher.finalize());
    if have != file.size || digest != file.sha256 {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(AppError::Other(format!(
            "{} 校验不通过（大小 {have}，期望 {}）",
            file.path, file.size
        )));
    }
    tokio::fs::rename(&tmp, path).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 端到端：用应用自己的下载代码把 PaddleOCR 模型下到临时目录，设置选 paddle，
    /// 再走课件 OCR 用的同一个入口认一张图（默认 tests/fixtures/ocr-slide.png）。要联网、要 onnxruntime：
    /// `ORT_DYLIB_PATH=target/debug/libonnxruntime.dylib cargo test --lib paddle_end_to_end -- --ignored`。
    /// CI 的 Windows 任务也跑它（build-check.yml），我们没有 Windows 机器，这是 Windows 上唯一的实测。
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[tokio::test]
    #[ignore]
    async fn paddle_end_to_end() {
        use crate::pipeline::paddle_ocr;
        let image = std::env::var("PADDLE_OCR_IMAGE").unwrap_or_else(|_| {
            concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/ocr-slide.png").to_string()
        });
        let app_data = tempfile::tempdir().unwrap();
        let db = crate::db::Db::connect_and_migrate(&app_data.path().join("t.db"))
            .await
            .unwrap();
        model_store::remember_app_data(app_data.path());
        let root = model_store::current_models_root(&db).await.unwrap();
        assert!(!paddle_ocr::is_installed(&root));
        let client = reqwest::Client::builder()
            .user_agent(DOWNLOAD_USER_AGENT)
            .build()
            .unwrap();
        download_files(
            &client,
            paddle_ocr::DISPLAY_NAME,
            paddle_ocr::missing_files(&root),
            |_| {},
        )
        .await
        .unwrap();
        assert!(paddle_ocr::is_installed(&root));
        crate::commands::settings::set_setting(&db, "ocr_backend", "paddle")
            .await
            .unwrap();
        let text =
            crate::commands::tools::run_local_ocr(&db, std::path::Path::new(&image), "chi_sim+eng")
                .await
                .unwrap();
        eprintln!("{text}");
        assert!(text.contains("梯度下降"), "{text}");
    }

    #[tokio::test]
    async fn deleting_a_model_removes_only_its_own_files() {
        let root = tempfile::tempdir().unwrap();
        let sense = local_asr::find("sensevoice").unwrap();
        let qwen = local_asr::find("qwen3-asr").unwrap();
        for model in [sense, qwen] {
            let dir = local_asr::model_dir(root.path(), model);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("model.bin"), b"x").unwrap();
        }
        let vad = local_asr::vad_path(root.path());
        std::fs::write(&vad, b"vad").unwrap();

        delete_model(root.path(), "qwen3-asr").await.unwrap();
        assert!(!local_asr::model_dir(root.path(), qwen).exists());
        // 另一个模型和共用的 VAD 都还在。
        assert!(local_asr::model_dir(root.path(), sense)
            .join("model.bin")
            .exists());
        assert!(vad.exists());
        // 再删一次（已经不在了）不报错；不认识的模型报错。
        delete_model(root.path(), "qwen3-asr").await.unwrap();
        assert!(delete_model(root.path(), "no-such-model").await.is_err());
    }

    /// 本地起一个 HTTP 服务回 `body`：路径 /404… 回 404；/half… 声称整份、只发一半就断开；
    /// 其余照 Range 头回 206（没有 Range 回 200）。收到的每个 Range 头记在返回的列表里。
    async fn serve(body: &'static [u8]) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let ranges = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = ranges.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                let seen = seen.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&buf[..n]).to_string();
                    let from = request
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("range: bytes=")
                                .map(str::to_owned)
                        })
                        .map(|range| {
                            seen.lock().unwrap().push(range.clone());
                            range.trim_end_matches('-').trim().parse::<usize>().unwrap()
                        });
                    let reply = if request.starts_with("GET /404") {
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            .to_vec()
                    } else if request.starts_with("GET /stall") {
                        // 发出响应头和一半内容后既不发也不断开：模拟半路卡死的源。
                        let mut r = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        )
                        .into_bytes();
                        r.extend_from_slice(&body[..body.len() / 2]);
                        let _ = socket.write_all(&r).await;
                        tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
                        return;
                    } else if request.starts_with("GET /half") {
                        let mut r = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        )
                        .into_bytes();
                        r.extend_from_slice(&body[..body.len() / 2]);
                        r
                    } else if let Some(from) = from {
                        let mut r = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {from}-{}/{}\r\nConnection: close\r\n\r\n",
                            body.len() - from,
                            body.len() - 1,
                            body.len()
                        )
                        .into_bytes();
                        r.extend_from_slice(&body[from..]);
                        r
                    } else {
                        let mut r = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        )
                        .into_bytes();
                        r.extend_from_slice(body);
                        r
                    };
                    let _ = socket.write_all(&reply).await;
                });
            }
        });
        (format!("http://{addr}"), ranges)
    }

    fn leak_file(
        path: &'static str,
        body: &[u8],
        urls: Vec<String>,
    ) -> &'static local_asr::ModelFile {
        use sha2::{Digest, Sha256};
        let urls: Vec<&'static str> = urls
            .into_iter()
            .map(|u| &*Box::leak(u.into_boxed_str()))
            .collect();
        Box::leak(Box::new(local_asr::ModelFile {
            path,
            sha256: Box::leak(format!("{:x}", Sha256::digest(body)).into_boxed_str()),
            size: body.len() as u64,
            urls: Box::leak(urls.into_boxed_slice()),
        }))
    }

    #[tokio::test]
    async fn a_failing_source_falls_through_to_the_next_and_the_file_lands_verified() {
        let (base, _) = serve(b"model bytes").await;
        let file = leak_file(
            "m/model.onnx",
            b"model bytes",
            vec![format!("{base}/404/a"), format!("{base}/ok/a")],
        );
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("m/model.onnx");
        let seen = std::sync::Mutex::new(Vec::new());
        download_files(
            &reqwest::Client::new(),
            "测试模型",
            vec![(target.clone(), file)],
            |n| seen.lock().unwrap().push(n),
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"model bytes");
        assert_eq!(*seen.lock().unwrap().last().unwrap(), 11);
        assert!(!dir.path().join("m/model.onnx.part").exists());
    }

    #[tokio::test]
    async fn a_source_that_stalls_midway_times_out_and_the_next_source_resumes_it() {
        let (base, ranges) = serve(b"model bytes").await;
        let file = leak_file(
            "model.onnx",
            b"model bytes",
            vec![format!("{base}/stall/a"), format!("{base}/ok/a")],
        );
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("model.onnx");
        let client = download_client(std::time::Duration::from_millis(300)).unwrap();
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            download_files(&client, "测试模型", vec![(target.clone(), file)], |_| {}),
        )
        .await
        .expect("卡住的源必须超时放手，而不是一直等下去")
        .unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"model bytes");
        // 第二个源从卡住时已下到的位置接着下。
        assert_eq!(ranges.lock().unwrap().as_slice(), ["5-"]);
    }

    #[tokio::test]
    async fn a_mirror_serving_different_bytes_is_rejected_and_leaves_nothing_behind() {
        let (base, _) = serve(b"tampered!!!").await;
        let file = leak_file("model.onnx", b"model bytes", vec![format!("{base}/ok/a")]);
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("model.onnx");
        let error = download_files(
            &reqwest::Client::new(),
            "测试模型",
            vec![(target.clone(), file)],
            |_| {},
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("所有下载源都失败"), "{error}");
        assert!(!target.exists());
        assert!(!dir.path().join("model.onnx.part").exists());
    }

    /// 手动跑（要联网，约 240MB）：`cargo test --lib real_sense_voice_download -- --ignored`。
    /// 走真实的下载源，把 SenseVoice 和 VAD 下到临时目录，校验全部通过才算装好。
    #[tokio::test]
    #[ignore]
    async fn real_sense_voice_download() {
        let dir = tempfile::tempdir().unwrap();
        let missing = local_asr::missing_files(dir.path(), &local_asr::SENSE_VOICE);
        let started = std::time::Instant::now();
        download_files(&reqwest::Client::new(), "SenseVoice", missing, |_| {})
            .await
            .unwrap();
        assert!(local_asr::is_installed(dir.path(), &local_asr::SENSE_VOICE));
        eprintln!("下载 + 校验用时 {:.0}s", started.elapsed().as_secs_f64());
    }

    #[tokio::test]
    async fn a_dropped_connection_resumes_from_where_it_stopped_on_the_next_source() {
        const BODY: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
        let (base, ranges) = serve(BODY).await;
        // 第一个源发到一半就断；第二个源应该带着 Range 从断点接着下，而不是从头。
        let file = leak_file(
            "model.onnx",
            BODY,
            vec![format!("{base}/half/a"), format!("{base}/ok/a")],
        );
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("model.onnx");
        download_files(
            &reqwest::Client::new(),
            "测试模型",
            vec![(target.clone(), file)],
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), BODY);
        assert_eq!(
            *ranges.lock().unwrap(),
            vec![format!("{}-", BODY.len() / 2)]
        );
    }

    #[tokio::test]
    async fn a_leftover_partial_file_is_continued_not_restarted() {
        const BODY: &[u8] = b"the whole model file";
        let (base, ranges) = serve(BODY).await;
        let file = leak_file("model.onnx", BODY, vec![format!("{base}/ok/a")]);
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("model.onnx");
        std::fs::write(part_path(&target), &BODY[..8]).unwrap();
        download_files(
            &reqwest::Client::new(),
            "测试模型",
            vec![(target.clone(), file)],
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), BODY);
        assert_eq!(*ranges.lock().unwrap(), vec!["8-".to_string()]);
    }
}
