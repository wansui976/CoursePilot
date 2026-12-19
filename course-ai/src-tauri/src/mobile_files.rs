use tauri::{
    plugin::{Builder as PluginBuilder, TauriPlugin},
    AppHandle, Runtime,
};

#[cfg(any(target_os = "android", target_os = "ios"))]
use serde::{Deserialize, Serialize};
#[cfg(any(target_os = "android", target_os = "ios"))]
use tauri::Manager;

#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "dev.courseai.mobilefiles";
#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_mobile_files);

#[cfg(any(target_os = "android", target_os = "ios"))]
struct MobileFiles<R: Runtime>(tauri::plugin::PluginHandle<R>);

// 流水线深处（如 slides::capture_jpeg_at）拿不到 AppHandle，这里在插件初始化时存一份，
// 供原生截帧等无 State 入口的调用读取。Android 与 iOS 都需要（封面/截帧走原生）。
#[cfg(any(target_os = "android", target_os = "ios"))]
static APP_HANDLE: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PersistPickedFileRequest {
    source_uri: String,
    category: String,
    fallback_name: String,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistPickedFileResponse {
    path: String,
    duration_ms: Option<i64>,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportAudioForAsrRequest {
    source_path: String,
    out_dir: String,
    preferred_format: String,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Debug, Deserialize)]
pub struct MobileAudioExport {
    pub path: String,
    pub mime: String,
    pub format: String,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportFrameJpegRequest {
    source_path: String,
    at_ms: i64,
    out_path: String,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Deserialize)]
struct ExportFrameJpegResponse {
    path: String,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportLumaFramesRequest {
    source_path: String,
    sample_width: i64,
    sample_height: i64,
    interval_ms: i64,
    #[cfg(target_os = "android")]
    start_ms: i64,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileLumaFrames {
    pub interval_ms: i64,
    pub frames: Vec<String>,
    #[serde(default)]
    pub duration_ms: i64,
}

#[cfg(target_os = "android")]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportLumaPlaneRequest {
    source_path: String,
    at_ms: i64,
    max_width: i64,
}

/// 一帧按原比例缩小后的亮度图（每像素一字节，按行存放，base64）。
#[cfg(target_os = "android")]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileLumaPlane {
    pub width: i64,
    pub height: i64,
    pub luma: String,
    #[serde(default)]
    pub duration_ms: i64,
}

#[cfg(target_os = "android")]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecognizeImageTextRequest {
    image_path: String,
}

#[cfg(target_os = "android")]
#[derive(Deserialize)]
struct RecognizeImageTextResponse {
    text: String,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareFileRequest {
    source_path: String,
    mime: String,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PickAndPersistFileRequest {
    category: String,
    fallback_name: String,
    allowed_extensions: Vec<String>,
    prompt: Option<String>,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PickAndPersistFileResponse {
    path: Option<String>,
    duration_ms: Option<i64>,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Deserialize)]
struct CableFileEntry {
    name: String,
    path: String,
    size: i64,
    /// 几秒内刚改过：电脑那头可能还在写。旧版原生代码不带这个字段。
    #[serde(default)]
    settling: bool,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Deserialize)]
struct ListCableFilesResponse {
    files: Vec<CableFileEntry>,
    scanned: i64,
    /// Android：「导入」文件夹从「内部存储」往下的路径，给用户照着找。iOS 没有。
    #[serde(default)]
    folder: Option<String>,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TakeCableFileRequest {
    source_path: String,
    category: String,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Serialize)]
struct ReturnCableFileRequest {
    path: String,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Deserialize)]
struct ReturnCableFileResponse {
    path: String,
}

/// 原生操作可能持续几分钟。把等待放进阻塞线程池，取消任务时仍由该线程接收
/// Tauri 的回调，避免丢弃接收端后原生回调向已关闭的通道发送结果。
#[cfg(any(target_os = "android", target_os = "ios"))]
async fn media_call<T: serde::de::DeserializeOwned + Send + 'static, R: Runtime>(
    app: &AppHandle<R>,
    command: &'static str,
    payload: impl Serialize + Send + 'static,
) -> Result<T, String> {
    let app = app.clone();
    tokio::task::spawn_blocking(move || {
        app.state::<MobileFiles<R>>()
            .0
            .run_mobile_plugin::<T>(command, payload)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// 原生截帧落地一张 JPEG，替代桌面端 ffmpeg（Android: MediaMetadataRetriever；
/// iOS: AVAssetImageGenerator）。用初始化时存下的全局 AppHandle，因调用点
/// （slides 流水线 capture_jpeg_at）没有 State/AppHandle。
#[cfg(any(target_os = "android", target_os = "ios"))]
pub async fn export_frame_jpeg(
    source_path: String,
    at_ms: i64,
    out_path: String,
) -> Result<String, String> {
    let app = APP_HANDLE
        .get()
        .ok_or_else(|| "mobile-files app handle not initialized".to_string())?;
    let response = media_call::<ExportFrameJpegResponse, _>(
        app,
        "exportFrameJpeg",
        ExportFrameJpegRequest {
            source_path,
            at_ms,
            out_path,
        },
    )
    .await?;
    Ok(response.path)
}

/// 原生低分辨率亮度抽帧，供 Android / iOS 自动课件提取复用同一套 Rust 换页检测算法。
#[cfg(any(target_os = "android", target_os = "ios"))]
pub async fn export_luma_frames(
    source_path: String,
    sample_width: i64,
    sample_height: i64,
    interval_ms: i64,
    start_ms: i64,
) -> Result<MobileLumaFrames, String> {
    let app = APP_HANDLE
        .get()
        .ok_or_else(|| "mobile-files app handle not initialized".to_string())?;
    #[cfg(target_os = "ios")]
    let _ = start_ms;
    media_call::<MobileLumaFrames, _>(
        app,
        "exportLumaFrames",
        ExportLumaFramesRequest {
            source_path,
            sample_width,
            sample_height,
            interval_ms,
            #[cfg(target_os = "android")]
            start_ms,
        },
    )
    .await
}

/// Android：取一帧按原比例缩到 `max_width` 宽的亮度图，供黑边探测在 Rust 里量（Android 没有 ffmpeg）。
#[cfg(target_os = "android")]
pub async fn export_luma_plane(
    source_path: String,
    at_ms: i64,
    max_width: i64,
) -> Result<MobileLumaPlane, String> {
    let app = APP_HANDLE
        .get()
        .ok_or_else(|| "mobile-files app handle not initialized".to_string())?;
    media_call::<MobileLumaPlane, _>(
        app,
        "exportLumaPlane",
        ExportLumaPlaneRequest {
            source_path,
            at_ms,
            max_width,
        },
    )
    .await
}

/// Android bundled ML Kit：识别一张已经落地的课件图，全程不上传网络。
#[cfg(target_os = "android")]
pub async fn recognize_image_text(image_path: String) -> Result<String, String> {
    let app = APP_HANDLE
        .get()
        .ok_or_else(|| "mobile-files app handle not initialized".to_string())?;
    let response = media_call::<RecognizeImageTextResponse, _>(
        app,
        "recognizeImageText",
        RecognizeImageTextRequest { image_path },
    )
    .await?;
    Ok(response.text)
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub async fn export_audio_for_asr<R: Runtime>(
    app: AppHandle<R>,
    source_path: String,
    out_dir: String,
    preferred_format: String,
) -> Result<MobileAudioExport, String> {
    media_call::<MobileAudioExport, _>(
        &app,
        "exportAudioForAsr",
        ExportAudioForAsrRequest {
            source_path,
            out_dir,
            preferred_format,
        },
    )
    .await
}

#[tauri::command]
pub async fn pick_and_persist_file<R: Runtime>(
    app: AppHandle<R>,
    category: String,
    fallback_name: String,
    allowed_extensions: Vec<String>,
    prompt: Option<String>,
) -> Result<Option<serde_json::Value>, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let mobile_files = app.state::<MobileFiles<R>>();
        let response = mobile_files
            .0
            .run_mobile_plugin::<PickAndPersistFileResponse>(
                "pickAndPersistFile",
                PickAndPersistFileRequest {
                    category,
                    fallback_name,
                    allowed_extensions,
                    prompt,
                },
            )
            .map_err(|error| error.to_string())?;
        Ok(response.path.map(|path| {
            serde_json::json!({
                "path": path,
                "durationMs": response.duration_ms,
            })
        }))
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = (app, category, fallback_name, allowed_extensions, prompt);
        Ok(None)
    }
}

/// 把长任务的状态交给原生层（见 [`crate::keep_alive`]）。在 keep-alive 线程里同步调用。
#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn set_keep_alive(status: &crate::keep_alive::Status) -> Result<(), String> {
    let app = APP_HANDLE
        .get()
        .ok_or_else(|| "mobile-files app handle not initialized".to_string())?;
    app.state::<MobileFiles<tauri::Wry>>()
        .0
        .run_mobile_plugin::<serde_json::Value>("setKeepAlive", status)
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn share_file<R: Runtime>(
    app: AppHandle<R>,
    source_path: String,
    mime: String,
) -> Result<(), String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let mobile_files = app.state::<MobileFiles<R>>();
        mobile_files
            .0
            .run_mobile_plugin::<serde_json::Value>(
                "shareFile",
                ShareFileRequest { source_path, mime },
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = (app, source_path, mime);
        Ok(())
    }
}

#[tauri::command]
async fn persist_picked_file<R: Runtime>(
    app: AppHandle<R>,
    source_uri: String,
    category: String,
    fallback_name: String,
) -> Result<String, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let response = media_call::<PersistPickedFileResponse, _>(
            &app,
            "persistPickedFile",
            PersistPickedFileRequest {
                source_uri,
                category,
                fallback_name,
            },
        )
        .await?;
        Ok(response.path)
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = (app, category, fallback_name);
        Ok(source_uri)
    }
}

#[cfg(test)]
fn normalize_ios_picked_file_uri(source_uri: &str) -> String {
    if let Some(rest) = source_uri.strip_prefix("asset://localhost") {
        return percent_decode_path(rest);
    }

    if let Some(rest) = source_uri.strip_prefix("file://") {
        return percent_decode_path(rest);
    }

    percent_decode_path(source_uri)
}

#[cfg(test)]
fn percent_decode_path(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

/// 数据线导入：列出用数据线从电脑拷进来的视频和音频。
/// iOS 是 App「文稿」（Finder / Apple 设备的文件共享）；Android 是 App 专属媒体目录里的
/// 「导入」文件夹（USB 文件传输 / MTP 能看到）。桌面没有这个入口，返回空列表。
#[tauri::command]
pub async fn list_cable_files<R: Runtime>(app: AppHandle<R>) -> Result<serde_json::Value, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let mobile_files = app.state::<MobileFiles<R>>();
        let response = mobile_files
            .0
            .run_mobile_plugin::<ListCableFilesResponse>("listCableFiles", serde_json::json!({}))
            .map_err(|error| error.to_string())?;
        Ok(cable_scan_json(response))
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = app;
        Ok(serde_json::json!({ "files": [], "scanned": 0, "folder": null }))
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn cable_scan_json(response: ListCableFilesResponse) -> serde_json::Value {
    serde_json::json!({
        "files": response
            .files
            .into_iter()
            .map(|file| {
                serde_json::json!({
                    "name": file.name,
                    "path": file.path,
                    "size": file.size,
                    "settling": file.settling,
                })
            })
            .collect::<Vec<_>>(),
        "scanned": response.scanned,
        "folder": response.folder,
    })
}

/// 数据线导入：把一个拷进来的文件移进 App 资料库并读取时长。
/// 移走而不是拷贝：视频动辄几个 G，避免一份内容占两份空间。
#[tauri::command]
pub async fn take_cable_file<R: Runtime>(
    app: AppHandle<R>,
    source_path: String,
    category: String,
) -> Result<Option<serde_json::Value>, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let response = media_call::<PickAndPersistFileResponse, _>(
            &app,
            "takeCableFile",
            TakeCableFileRequest {
                source_path,
                category,
            },
        )
        .await?;
        Ok(response.path.map(|path| {
            serde_json::json!({
                "path": path,
                "durationMs": response.duration_ms,
            })
        }))
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = (app, source_path, category);
        Ok(None)
    }
}

/// 数据线导入：文件已经挪进资料库、加进课程却失败了，把它放回原来的文件夹，
/// 用户下次还能在列表里看到它，而不是凭空消失在 App 的私有目录里。
#[tauri::command]
pub async fn return_cable_file<R: Runtime>(
    app: AppHandle<R>,
    path: String,
) -> Result<Option<String>, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let mobile_files = app.state::<MobileFiles<R>>();
        let response = mobile_files
            .0
            .run_mobile_plugin::<ReturnCableFileResponse>(
                "returnCableFile",
                ReturnCableFileRequest { path },
            )
            .map_err(|error| error.to_string())?;
        Ok(Some(response.path))
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = (app, path);
        Ok(None)
    }
}

pub fn init() -> TauriPlugin<tauri::Wry> {
    PluginBuilder::new("mobile-files")
        .invoke_handler(tauri::generate_handler![
            persist_picked_file,
            pick_and_persist_file,
            share_file,
            list_cable_files,
            take_cable_file,
            return_cable_file
        ])
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle =
                    _api.register_android_plugin(PLUGIN_IDENTIFIER, "MobileFilesPlugin")?;
                _app.manage(MobileFiles(handle));
                let _ = APP_HANDLE.set(_app.clone());
            }
            #[cfg(target_os = "ios")]
            {
                let handle = _api.register_ios_plugin(init_plugin_mobile_files)?;
                _app.manage(MobileFiles(handle));
                let _ = APP_HANDLE.set(_app.clone());
            }
            Ok(())
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::normalize_ios_picked_file_uri;

    #[test]
    fn normalizes_ios_asset_file_urls_back_to_file_paths() {
        assert_eq!(
            normalize_ios_picked_file_uri(
                "asset://localhost/private/var/mobile/Containers/Data/Application/APP/Library/Caches/clip%20one.mov"
            ),
            "/private/var/mobile/Containers/Data/Application/APP/Library/Caches/clip one.mov"
        );
    }

    #[test]
    fn normalizes_ios_file_urls_back_to_file_paths() {
        assert_eq!(
            normalize_ios_picked_file_uri(
                "file:///private/var/mobile/Containers/Data/Application/APP/tmp/clip.mov"
            ),
            "/private/var/mobile/Containers/Data/Application/APP/tmp/clip.mov"
        );
    }
}

#[cfg(target_os = "android")]
pub(crate) fn bili_vault(value: &str, decrypt: bool) -> std::io::Result<String> {
    let unavailable = || std::io::Error::other("B 站凭证不可用，请重新登录");
    let app = APP_HANDLE.get().ok_or_else(unavailable)?;
    let result = app.state::<MobileFiles<tauri::Wry>>().0
        .run_mobile_plugin::<serde_json::Value>(
            "biliVault", serde_json::json!({"value":value,"decrypt":decrypt}),
        ).map_err(|_| unavailable())?;
    result["value"].as_str().map(str::to_owned).ok_or_else(unavailable)
}
