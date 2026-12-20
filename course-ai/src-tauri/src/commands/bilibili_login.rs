//! 应用内扫码登录 B 站，替代「装浏览器扩展 → 导出 cookies.txt → 导入」。
//!
//! 登录拿到的 Cookie 写成和手动导入同一个文件（应用数据目录 `cookies/bilibili.txt`，
//! Netscape 格式），设置 `bilibili_cookies` 照旧存它的路径：yt-dlp `--cookies`、
//! 弹幕评论、收藏夹、订阅这些读法一处不用改。
//!
//! Cookie 只在后端落盘，不经 IPC 回到前端；文件不在数据库里，所以不会进本地备份、
//! 导出的备份或多端同步。Unix 上文件权限是 0600。

use crate::commands::courses::AppState;
use crate::commands::settings::set_setting;
use crate::error::{AppError, AppResult};
use crate::pipeline::bilibili_login::{self, session, PollOutcome};
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::State;

/// 设置里存 cookies 文件路径的键（与 `commands::tools` 里手动导入共用）。
pub const COOKIES_SETTING: &str = "bilibili_cookies";

/// B 站 cookies 文件的固定位置：扫码登录和手动导入都写这里。
pub fn cookie_file_path(app: &tauri::AppHandle) -> AppResult<PathBuf> {
    use tauri::Manager;
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|e| AppError::Config(format!("app_data_dir: {e}")))?;
    Ok(app_data.join("cookies").join("bilibili.txt"))
}

/// 先写临时文件再改名，半截文件不会被 yt-dlp 读到；Unix 上只给本人读写。
pub(crate) fn write_private_file(dest: &Path, content: &str) -> std::io::Result<()> {
    use std::io::Write;
    #[cfg(target_os = "android")]
    let content = format!("CPB1:{}", crate::mobile_files::bili_vault(content, false)?);
    if let Some(dir) = dest.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = dest.with_extension("txt.part");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp)?;
    file.write_all(content.as_bytes())?;
    file.sync_all()?;
    drop(file);
    #[cfg(unix)]
    {
        // 临时文件可能是上一次留下的（mode 只在新建时生效），这里再收紧一次。
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(&tmp, dest)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct BilibiliQrTicket {
    /// 轮询用的标识（不是凭证，泄露也只能拿来查这张二维码的状态）。
    pub qrcode_key: String,
    /// 二维码图片（SVG 文本）。
    pub svg: String,
    pub expires_in_secs: u64,
}

/// 申请一张登录二维码。
#[tauri::command]
pub async fn cmd_bilibili_qr_start() -> AppResult<BilibiliQrTicket> {
    let ticket = bilibili_login::generate().await?;
    let svg = bilibili_login::qr_svg(&ticket.login_url)?;
    Ok(BilibiliQrTicket {
        qrcode_key: ticket.qrcode_key,
        svg,
        expires_in_secs: bilibili_login::QR_LIFETIME_SECS,
    })
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum BilibiliQrState {
    Waiting,
    Scanned,
    Expired,
    LoggedIn,
}

/// 查一次扫码状态；手机上确认后就把 Cookie 存好，返回 `loggedIn`。
#[tauri::command]
pub async fn cmd_bilibili_qr_poll(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    qrcode_key: String,
) -> AppResult<BilibiliQrState> {
    match bilibili_login::poll(&qrcode_key).await? {
        PollOutcome::Waiting => Ok(BilibiliQrState::Waiting),
        PollOutcome::Scanned => Ok(BilibiliQrState::Scanned),
        PollOutcome::Expired => Ok(BilibiliQrState::Expired),
        PollOutcome::LoggedIn(cookies) => {
            let dest = cookie_file_path(&app)?;
            let content = session::netscape_file(&cookies);
            let target = dest.clone();
            tokio::task::spawn_blocking(move || write_private_file(&target, &content))
                .await
                .map_err(|e| AppError::Other(format!("保存 B 站登录凭证失败：{e}")))??;
            set_setting(&state.db, COOKIES_SETTING, &dest.to_string_lossy()).await?;
            Ok(BilibiliQrState::LoggedIn)
        }
    }
}

pub(crate) fn read_session(path: &Path) -> std::io::Result<String> {
    let data = std::fs::read_to_string(path)?;
    #[cfg(target_os = "android")]
    if let Some(cipher) = data.strip_prefix("CPB1:") {
        return crate::mobile_files::bili_vault(cipher, true);
    }
    Ok(data)
}

#[tauri::command]
pub async fn cmd_bili_logout(app: tauri::AppHandle, state: State<'_, AppState>) -> AppResult<()> {
    let path = cookie_file_path(&app)?;
    match tokio::fs::remove_file(path).await {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => return Err(err.into()),
        _ => {}
    }
    set_setting(&state.db, COOKIES_SETTING, "").await
}

/// cookies 文件可用：存在、非空，且其中的 SESSDATA 没过期（没有过期时间的不下结论）。
pub fn cookie_file_usable(path: &Path, now: i64) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() == 0 {
        return false;
    }
    match read_session(path) {
        Ok(text) => !session::login_cookie_expired(&text, now),
        // 读不了（权限等）的不在这里拦，交给后面的请求报具体错误。
        Err(_) => !cfg!(target_os = "android"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_cookie_files_atomically_and_privately() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("cookies").join("bilibili.txt");
        write_private_file(&dest, "first").unwrap();
        write_private_file(&dest, "second").unwrap();
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), "second");
        assert!(!dest.with_extension("txt.part").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&dest).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn expired_or_missing_cookie_files_are_not_usable() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bilibili.txt");
        assert!(!cookie_file_usable(&path, 0));
        std::fs::write(&path, "").unwrap();
        assert!(!cookie_file_usable(&path, 0));
        std::fs::write(
            &path,
            "# Netscape HTTP Cookie File\n.bilibili.com\tTRUE\t/\tTRUE\t1000\tSESSDATA\tx\n",
        )
        .unwrap();
        assert!(cookie_file_usable(&path, 999));
        assert!(!cookie_file_usable(&path, 1000));
        // 浏览器导出、没有 SESSDATA 的文件照旧放行，由 nav 接口判断登录态。
        std::fs::write(&path, ".bilibili.com\tTRUE\t/\tFALSE\t0\tbuvid3\tx\n").unwrap();
        assert!(cookie_file_usable(&path, i64::MAX));
    }

    #[test]
    fn poll_states_serialize_as_camel_case() {
        assert_eq!(
            serde_json::to_string(&BilibiliQrState::LoggedIn).unwrap(),
            "\"loggedIn\""
        );
        assert_eq!(
            serde_json::to_string(&BilibiliQrState::Waiting).unwrap(),
            "\"waiting\""
        );
    }
}
