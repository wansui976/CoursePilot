//! 网盘同步端到端加密的开关和密钥保管（加密本身在 `crypt.rs`）。
//!
//! - 开启：生成主密钥，用同步密码包成 `sync-v1/e2ee.json` 传上去，主密钥存进本机钥匙串；
//! - 别的设备：同步时发现网盘上有密钥文件、自己却没有密钥，就整轮不同步（推都不推，免得把明文
//!   传上去），等用户在设置里输入同步密码解开；
//! - 改密码：要先输旧密码，同一把主密钥换一层包装，别的设备已经存着主密钥，不受影响；
//! - 开启后每台设备把自己文件夹里开启前写的明文批次重写成密文（`remote.rs` 里压缩时做），
//!   写完在（加密的）设备信息里标 `sealed`；别的设备之后只收这台设备的密文，冒充的明文一概不收。
//!
//! 加密开了就不能关：关掉意味着要有人把所有设备的数据重新以明文写一遍，而网盘上的人只要删掉
//! 密钥文件就能骗所有设备「降级」。忘了同步密码，已经解开的设备照常同步；新设备只能换一个空文件夹重来。

use std::sync::Arc;

use serde::Serialize;

use crate::commands::settings::{get_setting, set_setting};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::sync::crypt::{self, KeyFile, KeyId, MasterKey, Sealer, KEY_FILE};
use crate::sync::webdav::WebDav;

/// 本机钥匙串里的主密钥：「密钥 id 十六进制:主密钥十六进制」。
const SECRET_KEY: &str = "remote_sync_e2ee_key";
/// 最近一次见到 / 写过的密钥文件（网盘上的被删了，用它放回去）。
const SETTING_KEY_FILE: &str = "remote_sync_e2ee_key_file";
/// 这台设备在网盘上的旧明文已经重写成密文了：记的是当时的密钥 id。
pub const SETTING_SEALED: &str = "remote_sync_e2ee_sealed";

pub async fn local_key(db: &Db) -> AppResult<Option<(KeyId, MasterKey)>> {
    let Some(value) = crate::llm::keychain::get_secret(db, SECRET_KEY).await? else {
        return Ok(None);
    };
    let parsed = value
        .split_once(':')
        .and_then(|(id, key)| Some((crypt::unhex(id)?, crypt::unhex(key)?)));
    Ok(parsed)
}

pub async fn local_sealer(db: &Db) -> AppResult<Option<Arc<Sealer>>> {
    Ok(local_key(db)
        .await?
        .map(|(id, key)| Arc::new(Sealer::new(id, &key))))
}

async fn store_local(db: &Db, key_id: KeyId, master: &MasterKey, file: &KeyFile) -> AppResult<()> {
    crate::llm::keychain::set_secret(
        db,
        SECRET_KEY,
        &format!("{}:{}", crypt::hex(&key_id), crypt::hex(master)),
    )
    .await?;
    set_setting(db, SETTING_KEY_FILE, &serde_json::to_string(file)?).await
}

/// 这台设备自己的文件夹已经全是密文了吗（按当前密钥）。
pub async fn own_folder_sealed(db: &Db) -> AppResult<bool> {
    let Some((key_id, _)) = local_key(db).await? else {
        return Ok(false);
    };
    Ok(get_setting(db, SETTING_SEALED).await?.as_deref() == Some(crypt::hex(&key_id).as_str()))
}

pub async fn mark_own_folder_sealed(db: &Db) -> AppResult<()> {
    if let Some((key_id, _)) = local_key(db).await? {
        set_setting(db, SETTING_SEALED, &crypt::hex(&key_id)).await?;
    }
    Ok(())
}

/// 读网盘上的密钥文件。没有返回 None；有但读不懂的报错（别当成「没开加密」）。
pub async fn read_remote(dav: &WebDav) -> AppResult<Option<KeyFile>> {
    let Some(bytes) = dav.get_optional(KEY_FILE).await? else {
        return Ok(None);
    };
    serde_json::from_slice(&bytes).map(Some).map_err(|_| {
        AppError::Config(
            "网盘上的加密设置读不出来：可能是更新版本的应用写的，先把这台设备升到最新版".into(),
        )
    })
}

fn locked() -> AppError {
    AppError::Config(
        "网盘上的同步数据已加密：到设置 → 多设备同步里输入同步密码，这台设备才会继续同步".into(),
    )
}

fn mismatch() -> AppError {
    AppError::Config(
        "网盘上的加密密钥和这台设备记着的不一样（可能换了文件夹，或在别处重新设置过）：\
         到设置 → 多设备同步里输入这个文件夹的同步密码"
            .into(),
    )
}

/// 每轮同步推之前核对一次。网盘上开了加密而本机没有对得上的密钥，就报错不同步。
/// 本机有密钥、网盘上的密钥文件却不见了（换了空文件夹、被人删了），把本机存的那份放回去——
/// 加密不会因为少了一个文件就悄悄关掉。
pub async fn gate(db: &Db, dav: &WebDav) -> AppResult<()> {
    let local = local_key(db).await?;
    match (read_remote(dav).await?, local) {
        (None, None) => Ok(()),
        (Some(_), None) => Err(locked()),
        (Some(file), Some((key_id, _))) => {
            if file.key_id() != Some(key_id) {
                return Err(mismatch());
            }
            // 别的设备改过密码：记下新的那份（以后要放回去时用新的）。
            let json = serde_json::to_string(&file)?;
            if get_setting(db, SETTING_KEY_FILE).await?.as_deref() != Some(json.as_str()) {
                set_setting(db, SETTING_KEY_FILE, &json).await?;
            }
            Ok(())
        }
        (None, Some((key_id, _))) => {
            let cached = get_setting(db, SETTING_KEY_FILE)
                .await?
                .and_then(|json| serde_json::from_str::<KeyFile>(&json).ok())
                .filter(|file| file.key_id() == Some(key_id))
                .ok_or_else(|| {
                    AppError::Config("网盘上找不到加密设置，这台设备也没留副本：到设置 → 多设备同步里重新设置同步密码".into())
                })?;
            dav.ensure_root().await?;
            dav.ensure_dir("sync-v1/").await?;
            dav.put(KEY_FILE, serde_json::to_vec(&cached)?).await?;
            tracing::info!("网盘上的加密设置不见了，已用本机的副本放回");
            Ok(())
        }
    }
}

async fn run_blocking<T: Send + 'static>(
    work: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| AppError::Other(error.to_string()))?
}

/// 开启加密：网盘上还没有密钥文件才行（有了就该输那个密码解开）。
pub async fn enable(db: &Db, dav: &WebDav, passphrase: String) -> AppResult<()> {
    if read_remote(dav).await?.is_some() {
        return Err(AppError::Config(
            "这个网盘文件夹已经设过同步密码了：输入那个密码解开就行".into(),
        ));
    }
    let now = chrono::Utc::now().timestamp_millis();
    let (key_id, master) = crypt::new_master_key()?;
    let file = run_blocking(move || {
        crypt::wrap(
            key_id,
            &master,
            &passphrase,
            crypt::DEFAULT_ITERATIONS,
            now,
            now,
        )
    })
    .await?;
    dav.ensure_root().await?;
    dav.ensure_dir("sync-v1/").await?;
    dav.put(KEY_FILE, serde_json::to_vec(&file)?).await?;
    store_local(db, key_id, &master, &file).await
}

/// 在这台设备上输入同步密码，解出主密钥存起来。
pub async fn unlock(db: &Db, dav: &WebDav, passphrase: String) -> AppResult<()> {
    let file = read_remote(dav)
        .await?
        .ok_or_else(|| AppError::Config("这个网盘文件夹还没开加密".into()))?;
    let unwrap_file = file.clone();
    let (key_id, master) = run_blocking(move || crypt::unwrap(&unwrap_file, &passphrase)).await?;
    store_local(db, key_id, &master, &file).await
}

/// 改同步密码：先用旧密码解开网盘上的密钥文件（证明知道旧密码），再用新密码包一层传上去。
pub async fn change_passphrase(
    db: &Db,
    dav: &WebDav,
    current: String,
    next: String,
) -> AppResult<()> {
    let file = read_remote(dav)
        .await?
        .ok_or_else(|| AppError::Config("这个网盘文件夹还没开加密".into()))?;
    let created_at = file.created_at;
    let now = chrono::Utc::now().timestamp_millis();
    let (key_id, master, rewrapped) = run_blocking(move || {
        let (key_id, master) = crypt::unwrap(&file, &current).map_err(|error| match error {
            AppError::Config(message) if message == "同步密码不对" => {
                AppError::Config("现在的同步密码不对".into())
            }
            other => other,
        })?;
        let rewrapped = crypt::wrap(
            key_id,
            &master,
            &next,
            crypt::DEFAULT_ITERATIONS,
            created_at,
            now,
        )?;
        Ok((key_id, master, rewrapped))
    })
    .await?;
    dav.put(KEY_FILE, serde_json::to_vec(&rewrapped)?).await?;
    store_local(db, key_id, &master, &rewrapped).await
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RemoteState {
    /// 网盘上没开加密。
    Off,
    /// 开了。
    On,
    /// 连不上网盘，不知道。
    Unknown,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeStatus {
    pub remote: RemoteState,
    /// 这台设备有密钥，而且和网盘上的对得上（连不上网盘时只看本机有没有）。
    pub unlocked: bool,
    /// 本机有密钥，但和网盘上的不是同一把。
    pub mismatch: bool,
    /// 这台设备在网盘上的旧明文已经都重写成密文了。
    pub sealed: bool,
    /// 连不上网盘时的原因。
    pub error: Option<String>,
}

pub async fn status(db: &Db, dav: &WebDav) -> AppResult<E2eeStatus> {
    let local = local_key(db).await?;
    let sealed = own_folder_sealed(db).await?;
    Ok(match read_remote(dav).await {
        // 本机有密钥、网盘上却没有密钥文件：下一轮同步会把本机的副本放回去，仍算开着。
        Ok(None) => E2eeStatus {
            remote: if local.is_some() {
                RemoteState::On
            } else {
                RemoteState::Off
            },
            unlocked: local.is_some(),
            mismatch: false,
            sealed: local.is_some() && sealed,
            error: None,
        },
        Ok(Some(file)) => {
            let matches = local.is_some_and(|(id, _)| file.key_id() == Some(id));
            E2eeStatus {
                remote: RemoteState::On,
                unlocked: matches,
                mismatch: local.is_some() && !matches,
                sealed: matches && sealed,
                error: None,
            }
        }
        Err(error) => E2eeStatus {
            remote: RemoteState::Unknown,
            unlocked: local.is_some(),
            mismatch: false,
            sealed,
            error: Some(error.to_string()),
        },
    })
}
