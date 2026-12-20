use crate::db::Db;
use crate::error::{AppError, AppResult};
use chrono::Local;
use serde::{Deserialize, Serialize};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use tokio::sync::Mutex;
use uuid::Uuid;

pub const STARTUP_SNAPSHOT_LIMIT: usize = 7;
const STARTUP_SNAPSHOT_PREFIX: &str = "courseai-startup-";
const MANUAL_BACKUP_PREFIX: &str = "CoursePilot-backup-";
const INTERNAL_MANUAL_BACKUP_LIMIT: usize = 3;
const RESTORE_SNAPSHOT_PREFIX: &str = "courseai-pre-restore-";
const RESTORE_SNAPSHOT_LIMIT: usize = 3;
const PENDING_RESTORE_DIR: &str = "backups/pending";
const PENDING_RESTORE_FILE: &str = "restore.db";
const PENDING_RESTORE_MANIFEST: &str = "restore.json";
/// 上一次启动时应用恢复失败的原因。只要恢复任务还在，设置页就照实告诉用户，并让他取消。
const PENDING_RESTORE_FAILURE: &str = "last-failure.txt";

/// 只属于这台设备、不能跟着导出文件离开的设置键（前缀匹配）。
///
/// `llm_key_` / `secret_` 是密钥存储自己的键：Android 没有系统钥匙串，桌面端钥匙串
/// 写不进时也会退回到这里，所以表里可能是明文。`webdav_import_password_` 是旧版本
/// 直接存在设置表里的网盘来源密码。
const DEVICE_SECRET_PREFIXES: &[&str] = &["llm_key_", "secret_", "webdav_import_password_"];

/// 同上，按完整键名匹配：旧版本把这些凭证的明文直接存在同名设置里（新版本改存到
/// `secret_*` 后会清空，但老库里可能还留着），以及 MCP 服务的访问令牌（一直是明文）。
const DEVICE_SECRET_KEYS: &[&str] = &[
    "dashscope_api_key",
    "volcengine_asr_access_token",
    "aliyun_ocr_access_key_secret",
    "deepseek_ocr_api_key",
    "lan_share_key",
    "lan_share_token",
    "obsidian_token",
    "network_proxy_password",
    "chaoxing_cookies",
    "remote_sync_password",
    "remote_sync_e2ee_key",
    "trae_session",
    "qoder_session",
    "workbuddy_session",
    "mcp_token",
];

/// 这个设置键装的是不是本机凭证（API Key、网盘 / 代理密码、Cookie、同步主密钥、令牌）。
///
/// 导出给用户的备份会被分享、上传到网盘或聊天软件，里面不能带这些；在本机恢复时
/// 再从当前库里补回来（见 [`carry_over_device_secrets`]）。
pub fn is_device_secret_setting(key: &str) -> bool {
    crate::commands::settings::is_secret_key(key)
        || DEVICE_SECRET_PREFIXES
            .iter()
            .any(|prefix| key.starts_with(prefix))
        || DEVICE_SECRET_KEYS.contains(&key)
}

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("./migrations");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreOutcome {
    pub snapshot_path: String,
    pub requires_restart: bool,
    pub restart_requested: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingRestoreManifest {
    schema_version: i64,
    sqlite_user_version: i64,
    snapshot_file_name: String,
    created_at: i64,
}

fn backup_mutex() -> &'static Mutex<()> {
    static MUTEX: OnceLock<Mutex<()>> = OnceLock::new();
    MUTEX.get_or_init(|| Mutex::new(()))
}

/// 备份留在哪儿：决定里面能不能带本机凭证。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BackupKind {
    /// 留在应用私有目录里的快照（启动快照、恢复前快照），回滚时要原样拿回凭证。
    Local,
    /// 交给用户导出 / 分享的文件，凭证一律去掉。
    Export,
}

/// 用 SQLite 自身的 VACUUM INTO 生成事务一致的独立数据库文件。
///
/// 先写同目录临时文件并校验，再替换最终路径；中途失败不会留下一个看似可用的半成品。
/// 这是留在应用目录里的完整快照，**带着本机凭证**；给用户导出的备份用
/// [`create_export_database_backup`]。
pub async fn create_database_backup(db: &Db, destination: &Path) -> AppResult<PathBuf> {
    let _backup_guard = backup_mutex().lock().await;
    create_database_backup_locked(db, destination, BackupKind::Local).await
}

/// 生成给用户导出 / 分享的备份：内容同 [`create_database_backup`]，但去掉所有本机凭证
/// （见 [`is_device_secret_setting`]），并重建文件，删掉的明文不会残留在空闲页里。
pub async fn create_export_database_backup(db: &Db, destination: &Path) -> AppResult<PathBuf> {
    let _backup_guard = backup_mutex().lock().await;
    create_database_backup_locked(db, destination, BackupKind::Export).await
}

async fn create_database_backup_locked(
    db: &Db,
    destination: &Path,
    kind: BackupKind,
) -> AppResult<PathBuf> {
    let parent = destination_parent(destination);
    std::fs::create_dir_all(parent)?;

    let source = canonical_file_path(db.path())?;
    let destination_canonical = canonical_file_path(destination)?;
    if source == destination_canonical || same_existing_file(db.path(), destination)? {
        return Err(AppError::Other("备份路径不能覆盖正在使用的数据库".into()));
    }
    if destination.is_dir() {
        return Err(AppError::Other("备份路径必须是文件，不能是目录".into()));
    }

    verify_pool_integrity(&db.pool, "PRAGMA quick_check", "当前数据库").await?;
    verify_pool_schema(&db.pool, None, "当前数据库", NewerMigrations::Allow).await?;

    let temp = temporary_backup_path(destination)?;
    remove_sqlite_files(&temp);
    let result = async {
        sqlx::query("VACUUM INTO ?")
            .bind(temp.to_string_lossy().as_ref())
            .execute(&db.pool)
            .await?;

        if kind == BackupKind::Export {
            strip_device_secrets(&temp).await?;
        }
        verify_backup_file(&temp, None, NewerMigrations::Allow).await?;
        sync_file(&temp)?;
        replace_file(&temp, destination).await?;
        sync_parent_directory(destination_parent(destination))?;
        Ok(destination.to_owned())
    }
    .await;

    if result.is_err() {
        remove_sqlite_files(&temp);
    }
    result
}

/// 每次成功打开数据库后留一份启动快照，并只保留最近几份。
pub async fn create_startup_snapshot(db: &Db, app_data_dir: &Path) -> AppResult<PathBuf> {
    let dir = app_data_dir.join("backups").join("startup");
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!(
        "{STARTUP_SNAPSHOT_PREFIX}{}.db",
        Local::now().format("%Y%m%d")
    ));
    if path.is_file() {
        prune_startup_snapshots(&dir, STARTUP_SNAPSHOT_LIMIT)?;
        return Ok(path);
    }
    let created = create_database_backup(db, &path).await?;
    prune_startup_snapshots(&dir, STARTUP_SNAPSHOT_LIMIT)?;
    Ok(created)
}

/// 移动端先在应用目录生成备份，随后由前端交给系统分享面板；内部临时导出限量保留。
/// 这份文件会离开设备，所以和桌面端「另存为」一样不带凭证。
pub async fn create_shareable_database_backup(db: &Db, app_data_dir: &Path) -> AppResult<PathBuf> {
    let dir = app_data_dir.join("exports").join("database-backups");
    let path = dir.join(timestamped_name(MANUAL_BACKUP_PREFIX));
    let created = create_export_database_backup(db, &path).await?;
    prune_matching_backups(&dir, MANUAL_BACKUP_PREFIX, INTERNAL_MANUAL_BACKUP_LIMIT)?;
    Ok(created)
}

/// 校验并暂存一份待恢复数据库。
///
/// 恢复分两阶段完成：这里在现有连接仍然可用时生成恢复前快照，并把导入文件
/// 复制到应用目录；真正替换发生在下一次启动、建立连接之前。这样即使复制、校验、
/// 重启或原子替换任一步失败，当前数据库文件都不会被半成品覆盖。
pub async fn stage_database_restore(
    db: &Db,
    source: &Path,
    app_data_dir: &Path,
) -> AppResult<RestoreOutcome> {
    let _backup_guard = backup_mutex().lock().await;
    stage_database_restore_locked(db, source, app_data_dir).await
}

async fn stage_database_restore_locked(
    db: &Db,
    source: &Path,
    app_data_dir: &Path,
) -> AppResult<RestoreOutcome> {
    if !source.is_file() {
        return Err(AppError::Other(
            "恢复文件必须是一个 SQLite 数据库文件".into(),
        ));
    }
    if same_existing_file(db.path(), source)?
        || canonical_file_path(db.path())? == source.canonicalize()?
    {
        return Err(AppError::Other("恢复文件不能是正在使用的数据库".into()));
    }

    let pending_dir = app_data_dir.join(PENDING_RESTORE_DIR);
    std::fs::create_dir_all(&pending_dir)?;
    let manifest_path = pending_dir.join(PENDING_RESTORE_MANIFEST);
    let staged_path = pending_dir.join(PENDING_RESTORE_FILE);
    if manifest_path.exists() {
        return Err(AppError::Other(
            "已有一份恢复任务等待重启，请先重启应用完成恢复".into(),
        ));
    }

    // 新的恢复任务：上一次失败的说明已经不相干了。
    let _ = std::fs::remove_file(pending_dir.join(PENDING_RESTORE_FAILURE));
    let current_user_version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&db.pool)
        .await?;
    let source_info = inspect_database_file(
        source,
        Some(current_user_version),
        "恢复文件",
        NewerMigrations::Reject,
    )
    .await?;

    let snapshot_dir = app_data_dir.join("backups").join("restore");
    std::fs::create_dir_all(&snapshot_dir)?;
    if let Err(error) = prune_matching_backups(
        &snapshot_dir,
        RESTORE_SNAPSHOT_PREFIX,
        RESTORE_SNAPSHOT_LIMIT.saturating_sub(1),
    ) {
        tracing::warn!("prune old restore snapshots failed: {error}");
    }
    let snapshot_path = snapshot_dir.join(format!(
        "{RESTORE_SNAPSHOT_PREFIX}{}-{}.db",
        Local::now().format("%Y%m%d-%H%M%S"),
        Uuid::new_v4()
    ));
    // 当前锁已经覆盖整个「快照 + 暂存 + manifest」事务，避免另一个备份在中间插入。
    create_database_backup_locked(db, &snapshot_path, BackupKind::Local).await?;

    let temporary = pending_dir.join(format!(".{PENDING_RESTORE_FILE}.{}.tmp", Uuid::new_v4()));
    remove_sqlite_files(&temporary);
    let stage_result = async {
        export_database_file(source, &temporary).await?;
        let copied = inspect_database_file(
            &temporary,
            Some(current_user_version),
            "待恢复文件",
            NewerMigrations::Reject,
        )
        .await?;
        if copied.schema_version != source_info.schema_version
            || copied.sqlite_user_version != source_info.sqlite_user_version
        {
            return Err(AppError::Other(
                "恢复文件在复制过程中发生变化，请重新选择".into(),
            ));
        }
        sync_file(&temporary)?;
        replace_file(&temporary, &staged_path).await?;
        sync_parent_directory(&pending_dir)?;

        let manifest = PendingRestoreManifest {
            schema_version: copied.schema_version,
            sqlite_user_version: copied.sqlite_user_version,
            snapshot_file_name: snapshot_path
                .file_name()
                .expect("restore snapshot has a file name")
                .to_string_lossy()
                .into_owned(),
            created_at: chrono::Utc::now().timestamp_millis(),
        };
        let manifest_temp = pending_dir.join(format!(
            ".{PENDING_RESTORE_MANIFEST}.{}.tmp",
            Uuid::new_v4()
        ));
        let bytes = serde_json::to_vec_pretty(&manifest)?;
        std::fs::write(&manifest_temp, bytes)?;
        sync_file(&manifest_temp)?;
        replace_file(&manifest_temp, &manifest_path).await?;
        sync_parent_directory(&pending_dir)?;
        Ok::<(), AppError>(())
    }
    .await;

    if let Err(error) = stage_result {
        remove_sqlite_files(&temporary);
        // A staged file without a manifest is never applied; clean it eagerly so a
        // later attempt starts from a deterministic state.
        let _ = std::fs::remove_file(&staged_path);
        return Err(error);
    }

    Ok(RestoreOutcome {
        snapshot_path: snapshot_path.to_string_lossy().into_owned(),
        requires_restart: true,
        restart_requested: false,
    })
}

#[derive(Debug, Clone, Copy)]
struct DatabaseInfo {
    schema_version: i64,
    sqlite_user_version: i64,
}

/// 把一个数据库文件（不是当前在用的那个）导出成一份独立的完整文件。
///
/// 不能直接拷文件：WAL 模式的库，最近的提交可能还在旁边的 -wal 里没并回主文件，
/// 只拷主文件就丢了这部分（缺迁移记录、缺最近的笔记）。让 SQLite 自己读——它会连 -wal
/// 一起读——再 VACUUM INTO 写成一个不依赖旁路文件的新库。
async fn export_database_file(source: &Path, destination: &Path) -> AppResult<()> {
    let options = SqliteConnectOptions::new()
        .filename(source)
        .read_only(true)
        .create_if_missing(false);
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .map_err(|error| AppError::Other(format!("恢复文件不是可读取的 SQLite 数据库：{error}")))?;
    let result = sqlx::query("VACUUM INTO ?")
        .bind(destination.to_string_lossy().as_ref())
        .execute(&pool)
        .await;
    pool.close().await;
    result?;
    Ok(())
}

async fn inspect_database_file(
    path: &Path,
    expected_user_version: Option<i64>,
    label: &str,
    newer: NewerMigrations,
) -> AppResult<DatabaseInfo> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .create_if_missing(false);
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .map_err(|error| AppError::Other(format!("{label}不是可读取的 SQLite 数据库：{error}")))?;
    let result = async {
        verify_pool_integrity(&pool, "PRAGMA integrity_check", label).await?;
        let violations = sqlx::query("PRAGMA foreign_key_check")
            .fetch_all(&pool)
            .await?;
        if !violations.is_empty() {
            return Err(AppError::Other(format!(
                "{label}外键检查失败：发现 {} 条无效关联",
                violations.len()
            )));
        }
        verify_pool_schema(&pool, expected_user_version, label, newer).await?;
        let schema_version = sqlx::query_scalar::<_, i64>(
            "SELECT COALESCE(MAX(version), 0) FROM _sqlx_migrations WHERE success = 1",
        )
        .fetch_one(&pool)
        .await?;
        let sqlite_user_version = sqlx::query_scalar::<_, i64>("PRAGMA user_version")
            .fetch_one(&pool)
            .await?;
        Ok(DatabaseInfo {
            schema_version,
            sqlite_user_version,
        })
    }
    .await;
    pool.close().await;
    result
}

/// 在数据库连接建立前应用待恢复文件。失败时保留当前数据库和 manifest，
/// 启动流程可继续使用原库，下一次启动仍可重试，不会把失败状态伪装成成功。
pub async fn apply_pending_restore(app_data_dir: &Path, db_path: &Path) -> AppResult<bool> {
    let pending_dir = app_data_dir.join(PENDING_RESTORE_DIR);
    let manifest_path = pending_dir.join(PENDING_RESTORE_MANIFEST);
    if !manifest_path.is_file() {
        return Ok(false);
    }
    let manifest: PendingRestoreManifest = serde_json::from_slice(&std::fs::read(&manifest_path)?)
        .map_err(|error| AppError::Other(format!("恢复任务记录损坏：{error}")))?;
    let staged_path = pending_dir.join(PENDING_RESTORE_FILE);
    if !staged_path.is_file() {
        return Err(AppError::Other("恢复任务缺少待恢复数据库文件".into()));
    }
    if db_path == staged_path {
        return Err(AppError::Other("恢复目标不能是待恢复文件本身".into()));
    }

    let current_user_version = if db_path.is_file() {
        Some(read_user_version(db_path).await?)
    } else {
        None
    };
    let snapshot_name = Path::new(&manifest.snapshot_file_name);
    if snapshot_name.file_name().and_then(|name| name.to_str())
        != Some(manifest.snapshot_file_name.as_str())
        || !manifest
            .snapshot_file_name
            .starts_with(RESTORE_SNAPSHOT_PREFIX)
        || !manifest.snapshot_file_name.ends_with(".db")
    {
        return Err(AppError::Other("恢复任务中的快照路径无效".into()));
    }
    let snapshot_path = app_data_dir
        .join("backups")
        .join("restore")
        .join(&manifest.snapshot_file_name);
    if !snapshot_path.is_file() {
        return Err(AppError::Other("恢复前安全快照缺失，已取消恢复".into()));
    }
    inspect_database_file(
        &snapshot_path,
        current_user_version,
        "恢复前安全快照",
        NewerMigrations::Allow,
    )
    .await?;
    let staged = inspect_database_file(
        &staged_path,
        current_user_version,
        "待恢复文件",
        NewerMigrations::Reject,
    )
    .await?;
    if staged.schema_version != manifest.schema_version
        || staged.sqlite_user_version != manifest.sqlite_user_version
    {
        return Err(AppError::Other(
            "恢复任务记录与数据库版本不一致，请重新选择备份".into(),
        ));
    }

    // 移动端只能要求用户完全退出后重开；从安排恢复到真正退出之间仍可能新增笔记或
    // 学习记录。启动时在受控连接中刷新同一份安全快照，随后关闭连接再原子替换，
    // 确保这些最后时刻的数据也有可回滚副本。
    if db_path.is_file() {
        let live = Db::connect_and_migrate(db_path)
            .await
            .map_err(|error| AppError::Other(format!("恢复前无法打开当前数据库：{error}")))?;
        let refreshed = create_database_backup(&live, &snapshot_path).await;
        // 导出的备份不带凭证：在本机恢复时把当前已存的补进去，用户不用全部重填。
        // 补不进只影响便利（恢复后重填一次），不影响恢复本身。
        if refreshed.is_ok() {
            if let Err(error) = carry_over_device_secrets(&live, &staged_path).await {
                tracing::warn!("carry over device secrets into restored database failed: {error}");
            }
            if let Err(error) = carry_over_sync_identity(&live, &staged_path).await {
                tracing::warn!("carry over sync identity into restored database failed: {error}");
            }
        }
        live.pool.close().await;
        refreshed.map_err(|error| {
            AppError::Other(format!("恢复前安全快照刷新失败，已取消恢复：{error}"))
        })?;
    }

    if db_path.exists() && same_existing_file(db_path, &staged_path)? {
        return Err(AppError::Other("恢复目标与待恢复文件相同".into()));
    }
    replace_file(&staged_path, db_path)
        .await
        .map_err(|error| AppError::Other(format!("替换数据库失败，原数据库未改变：{error}")))?;
    if let Err(error) = sync_parent_directory(destination_parent(db_path)) {
        tracing::warn!("sync restored database directory failed: {error}");
    }
    remove_sqlite_sidecars(db_path);
    // Manifest is removed only after the atomic replacement succeeds. If cleanup
    // itself fails, the next startup sees the missing staged file and reports the
    // actionable failure instead of applying an unknown file twice.
    if let Err(error) = std::fs::remove_file(&manifest_path) {
        tracing::warn!("remove completed restore manifest failed: {error}");
    }
    let _ = std::fs::remove_file(pending_dir.join(PENDING_RESTORE_FAILURE));
    Ok(true)
}

/// 启动时应用恢复失败：把原因记下来。恢复任务原样保留（下次启动还会再试），
/// 但用户打开设置页就能看到为什么没恢复成，并可以取消这次恢复。
pub fn record_restore_failure(app_data_dir: &Path, error: &AppError) {
    let pending_dir = app_data_dir.join(PENDING_RESTORE_DIR);
    if !pending_dir.join(PENDING_RESTORE_MANIFEST).is_file() {
        return;
    }
    if let Err(write_error) =
        std::fs::write(pending_dir.join(PENDING_RESTORE_FAILURE), error.to_string())
    {
        tracing::warn!("record restore failure failed: {write_error}");
    }
}

/// 还在等待中的恢复任务。`last_error` 是上一次启动时没恢复成的原因；
/// 还没重启过（刚安排好）时为 None。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRestoreStatus {
    pub last_error: Option<String>,
}

/// 有没有一份恢复任务在等重启。没有返回 None。
pub fn pending_restore_status(app_data_dir: &Path) -> Option<PendingRestoreStatus> {
    let pending_dir = app_data_dir.join(PENDING_RESTORE_DIR);
    if !pending_dir.join(PENDING_RESTORE_MANIFEST).is_file() {
        return None;
    }
    let last_error = std::fs::read_to_string(pending_dir.join(PENDING_RESTORE_FAILURE))
        .ok()
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty());
    Some(PendingRestoreStatus { last_error })
}

/// 取消等待中的恢复任务：删掉任务记录、待恢复文件和失败说明，当前数据库不动。
/// 恢复前的安全快照留着（在 backups/restore 里，按数量自动清理）。
pub fn cancel_pending_restore(app_data_dir: &Path) -> AppResult<()> {
    let pending_dir = app_data_dir.join(PENDING_RESTORE_DIR);
    // 先删任务记录：中途出错时，剩下的待恢复文件没有记录就不会被应用。
    for name in [
        PENDING_RESTORE_MANIFEST,
        PENDING_RESTORE_FILE,
        PENDING_RESTORE_FAILURE,
    ] {
        match std::fs::remove_file(pending_dir.join(name)) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

/// 以读写方式打开一个独立的数据库文件（导出副本 / 待恢复文件）。
///
/// 固定用回滚日志：sqlx 默认会把文件切成 WAL，导出文件就多出 -wal / -shm 旁路文件。
async fn open_standalone_database(path: &Path) -> AppResult<sqlx::SqlitePool> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .journal_mode(SqliteJournalMode::Delete);
    Ok(SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await?)
}

/// 从导出副本里删掉所有本机凭证。
///
/// 只 DELETE 不够：被删的行还躺在空闲页里，用十六进制编辑器就能翻出来。
/// 打开 secure_delete 让删除时清零，再 VACUUM 重建一遍，文件里不留任何明文。
async fn strip_device_secrets(path: &Path) -> AppResult<()> {
    let pool = open_standalone_database(path).await?;
    let result = async {
        sqlx::query("PRAGMA secure_delete = ON")
            .execute(&pool)
            .await?;
        let keys: Vec<String> = sqlx::query_scalar("SELECT key FROM settings")
            .fetch_all(&pool)
            .await?;
        let mut tx = pool.begin().await?;
        for key in keys.iter().filter(|key| is_device_secret_setting(key)) {
            sqlx::query("DELETE FROM settings WHERE key = ?")
                .bind(key)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        sqlx::query("VACUUM").execute(&pool).await?;
        Ok::<(), AppError>(())
    }
    .await;
    pool.close().await;
    result
}

/// 把当前库里的本机凭证补进待恢复的数据库：只补备份里没有或为空的项，
/// 备份里本来就带着的（升级前导出的旧备份）以备份为准。
async fn carry_over_device_secrets(live: &Db, staged: &Path) -> AppResult<usize> {
    let rows: Vec<(String, String)> = sqlx::query_as("SELECT key, value FROM settings")
        .fetch_all(&live.pool)
        .await?;
    let secrets: Vec<(String, String)> = rows
        .into_iter()
        .filter(|(key, value)| is_device_secret_setting(key) && !value.trim().is_empty())
        .collect();
    if secrets.is_empty() {
        return Ok(0);
    }

    let pool = open_standalone_database(staged).await?;
    let result = async {
        let mut tx = pool.begin().await?;
        let mut carried = 0;
        for (key, value) in &secrets {
            let changed = sqlx::query(
                "INSERT INTO settings(key, value) VALUES(?, ?)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value
                 WHERE TRIM(settings.value) = ''",
            )
            .bind(key)
            .bind(value)
            .execute(&mut *tx)
            .await?
            .rows_affected();
            carried += changed as usize;
        }
        tx.commit().await?;
        Ok::<usize, AppError>(carried)
    }
    .await;
    pool.close().await;
    result
}

/// 同步身份（device_id）属于这台设备，不属于数据：恢复时保留本机的。
///
/// 整库替换会把备份里那台设备的 device_id 一起带过来。拿 A 电脑导出的备份在 B 上恢复，
/// 两台就共用一个身份：拉取时各自跳过「自己」的文件夹，于是谁也收不到谁的改动；
/// 两台往同一个 `devices/<id>/batches/` 里写，序号还会撞上、互相覆盖批次。
/// 逻辑时钟取两边较大的，保证本机之后的改动版本号不倒退。
async fn carry_over_sync_identity(live: &Db, staged: &Path) -> AppResult<bool> {
    let identity: Option<(String, i64)> =
        sqlx::query_as("SELECT device_id, logical_clock FROM sync_device_state WHERE singleton=1")
            .fetch_optional(&live.pool)
            .await?;
    let Some((device_id, logical_clock)) = identity else {
        return Ok(false);
    };

    let pool = open_standalone_database(staged).await?;
    let result = async {
        let has_table: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='sync_device_state'",
        )
        .fetch_one(&pool)
        .await?;
        if has_table == 0 {
            // 很老的备份，还没有同步表：迁移会建表，启动时按本机生成新身份。
            return Ok(false);
        }
        let changed = sqlx::query(
            "INSERT INTO sync_device_state(singleton,device_id,logical_clock,enabled,bootstrap_complete)
             VALUES (1,?,?,0,0)
             ON CONFLICT(singleton) DO UPDATE SET
               device_id=excluded.device_id,
               logical_clock=MAX(sync_device_state.logical_clock, excluded.logical_clock)
             WHERE sync_device_state.device_id<>excluded.device_id
                OR sync_device_state.logical_clock<excluded.logical_clock",
        )
        .bind(&device_id)
        .bind(logical_clock)
        .execute(&pool)
        .await?
        .rows_affected();
        Ok::<bool, AppError>(changed > 0)
    }
    .await;
    pool.close().await;
    result
}

async fn read_user_version(path: &Path) -> AppResult<i64> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .create_if_missing(false);
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await?;
    let result = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&pool)
        .await;
    pool.close().await;
    Ok(result?)
}

fn timestamped_name(prefix: &str) -> String {
    let now = Local::now();
    format!(
        "{prefix}{}-{:03}.db",
        now.format("%Y%m%d-%H%M%S"),
        now.timestamp_subsec_millis()
    )
}

fn destination_parent(path: &Path) -> &Path {
    path.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

fn canonical_file_path(path: &Path) -> AppResult<PathBuf> {
    if path.exists() {
        return Ok(path.canonicalize()?);
    }
    let parent = destination_parent(path).canonicalize()?;
    let file_name = path
        .file_name()
        .ok_or_else(|| AppError::Other("备份路径缺少文件名".into()))?;
    Ok(parent.join(file_name))
}

fn same_existing_file(source: &Path, destination: &Path) -> AppResult<bool> {
    if !destination.exists() {
        return Ok(false);
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let source = std::fs::metadata(source)?;
        let destination = std::fs::metadata(destination)?;
        return Ok(source.dev() == destination.dev() && source.ino() == destination.ino());
    }

    #[cfg(not(unix))]
    {
        Ok(false)
    }
}

fn temporary_backup_path(destination: &Path) -> AppResult<PathBuf> {
    let file_name = destination
        .file_name()
        .ok_or_else(|| AppError::Other("备份路径缺少文件名".into()))?
        .to_string_lossy();
    Ok(destination_parent(destination).join(format!(".{file_name}.{}.tmp", Uuid::new_v4())))
}

async fn verify_backup_file(
    path: &Path,
    expected_user_version: Option<i64>,
    newer: NewerMigrations,
) -> AppResult<()> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .create_if_missing(false);
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await?;
    let result = verify_pool_integrity(&pool, "PRAGMA integrity_check", "备份文件").await;
    let result = match result {
        Ok(()) => {
            let violations = sqlx::query("PRAGMA foreign_key_check")
                .fetch_all(&pool)
                .await?;
            if violations.is_empty() {
                verify_pool_schema(&pool, expected_user_version, "备份文件", newer).await
            } else {
                Err(AppError::Other(format!(
                    "备份文件外键检查失败：发现 {} 条无效关联",
                    violations.len()
                )))
            }
        }
        error => error,
    };
    pool.close().await;
    result
}

async fn verify_pool_integrity(
    pool: &sqlx::SqlitePool,
    pragma: &str,
    label: &str,
) -> AppResult<()> {
    let rows: Vec<String> = sqlx::query_scalar(pragma).fetch_all(pool).await?;
    if rows.len() == 1 && rows[0].eq_ignore_ascii_case("ok") {
        return Ok(());
    }
    let detail = if rows.is_empty() {
        "没有返回检查结果".to_string()
    } else {
        rows.join("；")
    };
    Err(AppError::Other(format!("{label}完整性检查失败：{detail}")))
}

/// SQLite 的 `user_version` 由应用保留给数据库格式；SQLx 的迁移表则负责
/// 精确判断这份文件是否来自当前应用版本。允许旧迁移版本（启动时会补跑迁移），
/// 拒绝未来版本、失败迁移以及缺少核心表的普通 SQLite 文件。
/// 库里有比这个版本更新的迁移（被更新的版本开过，用户又退回了这个版本）时怎么办。
///
/// 应用自己照常打开这种库（`db.rs` 里 `set_ignore_missing`）。本机的库、给本机库做的
/// 备份和恢复前安全快照也得照常放行，不然退回旧版后每天的自动备份、手动导出、
/// 恢复前的安全快照全都失败，连恢复都做不了。要恢复进来的外来文件仍然从严。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NewerMigrations {
    Allow,
    Reject,
}

async fn verify_pool_schema(
    pool: &sqlx::SqlitePool,
    expected_user_version: Option<i64>,
    label: &str,
    newer: NewerMigrations,
) -> AppResult<()> {
    let user_version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(pool)
        .await?;
    if let Some(expected) = expected_user_version {
        if user_version > expected {
            return Err(AppError::Other(format!(
                "{label}版本不兼容：SQLite user_version={user_version}，当前版本为 {expected}"
            )));
        }
    }

    let migration_table: Option<i64> = sqlx::query_scalar(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='_sqlx_migrations' LIMIT 1",
    )
    .fetch_optional(pool)
    .await?;
    if migration_table.is_none() {
        return Err(AppError::Other(format!(
            "{label}版本不兼容：缺少应用迁移记录"
        )));
    }

    let failed_migrations: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM _sqlx_migrations WHERE success = 0")
            .fetch_one(pool)
            .await?;
    if failed_migrations > 0 {
        return Err(AppError::Other(format!(
            "{label}版本不兼容：存在 {failed_migrations} 个失败迁移"
        )));
    }

    let applied_migrations: Vec<(i64, Vec<u8>)> = sqlx::query_as(
        "SELECT version, checksum FROM _sqlx_migrations WHERE success = 1 ORDER BY version",
    )
    .fetch_all(pool)
    .await?;
    if applied_migrations.is_empty() {
        return Err(AppError::Other(format!(
            "{label}版本不兼容：没有已完成的应用迁移"
        )));
    }
    let applied_versions: Vec<i64> = applied_migrations
        .iter()
        .map(|(version, _)| *version)
        .collect();
    let current_version = MIGRATOR
        .iter()
        .map(|migration| migration.version)
        .max()
        .unwrap_or(0);
    for (version, checksum) in &applied_migrations {
        if newer == NewerMigrations::Allow && *version > current_version {
            continue;
        }
        let Some(migration) = MIGRATOR
            .iter()
            .find(|migration| migration.version == *version)
        else {
            return Err(AppError::Other(format!(
                "{label}版本不兼容：包含未知迁移 v{version}"
            )));
        };
        if checksum.as_slice() != migration.checksum.as_ref() {
            return Err(AppError::Other(format!(
                "{label}版本不兼容：迁移 v{version} 校验和不匹配"
            )));
        }
    }
    let applied_version = applied_versions.iter().copied().max().unwrap_or(0);
    if applied_version > current_version && newer == NewerMigrations::Reject {
        return Err(AppError::Other(format!(
            "{label}版本过新：v{applied_version}，当前支持到 v{current_version}"
        )));
    }

    for table in ["courses", "videos", "settings"] {
        let exists: Option<i64> =
            sqlx::query_scalar("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1")
                .bind(table)
                .fetch_optional(pool)
                .await?;
        if exists.is_none() {
            return Err(AppError::Other(format!(
                "{label}版本不兼容：缺少核心表 {table}"
            )));
        }
    }
    Ok(())
}

fn remove_sqlite_files(path: &Path) {
    let _ = std::fs::remove_file(path);
    remove_sqlite_sidecars(path);
}

fn remove_sqlite_sidecars(path: &Path) {
    for suffix in ["-journal", "-wal", "-shm"] {
        let sidecar = PathBuf::from(format!("{}{suffix}", path.to_string_lossy()));
        let _ = std::fs::remove_file(sidecar);
    }
}

/// 把文件内容刷到磁盘。必须带写权限打开：Windows 的 FlushFileBuffers 对只读句柄
/// 直接返回「拒绝访问」（os error 5）——用 File::open 的话，备份、启动快照、恢复暂存
/// 在 Windows 上每一次都会失败。
fn sync_file(path: &Path) -> std::io::Result<()> {
    std::fs::OpenOptions::new()
        .write(true)
        .open(path)?
        .sync_all()
}

#[cfg(unix)]
fn sync_parent_directory(parent: &Path) -> std::io::Result<()> {
    std::fs::File::open(parent)?.sync_all()
}

#[cfg(not(unix))]
fn sync_parent_directory(_parent: &Path) -> std::io::Result<()> {
    Ok(())
}

#[cfg(not(target_os = "windows"))]
async fn replace_file(source: &Path, destination: &Path) -> std::io::Result<()> {
    std::fs::rename(source, destination)
}

/// Windows 上文件被别的句柄短暂占着时（刚关掉的 SQLite 连接还没放手、杀毒软件或索引在扫
/// 刚写出的文件），改名会报「另一个程序正在使用此文件」（os error 32）。这类错误等一会儿再试，
/// 最多等这么久；还占着就照原样报错，原数据库不动。
#[cfg(target_os = "windows")]
const HELD_FILE_PATIENCE: std::time::Duration = std::time::Duration::from_secs(3);

#[cfg(target_os = "windows")]
async fn replace_file(source: &Path, destination: &Path) -> std::io::Result<()> {
    retry_while(HELD_FILE_PATIENCE, held_by_another_handle, || {
        replace_file_once(source, destination)
    })
    .await
}

/// ERROR_ACCESS_DENIED（5，比如文件正等着被删）、ERROR_SHARING_VIOLATION（32）、
/// ERROR_LOCK_VIOLATION（33）：文件正被别的句柄占着，一般过一会儿就放开。
#[cfg(target_os = "windows")]
fn held_by_another_handle(error: &std::io::Error) -> bool {
    matches!(error.raw_os_error(), Some(5 | 32 | 33))
}

/// 跑 `attempt`，遇到 `transient` 认的错误就停一小会儿再试（20ms 起、每次翻倍、一次最多
/// 200ms），直到成功、换成别的错误，或者过了 `patience`：那时返回最后一次的错误。
#[cfg(any(target_os = "windows", test))]
async fn retry_while<T>(
    patience: std::time::Duration,
    transient: impl Fn(&std::io::Error) -> bool,
    mut attempt: impl FnMut() -> std::io::Result<T>,
) -> std::io::Result<T> {
    use std::time::{Duration, Instant};
    let deadline = Instant::now() + patience;
    let mut pause = Duration::from_millis(20);
    loop {
        match attempt() {
            Err(error) if transient(&error) => {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Err(error);
                }
                tokio::time::sleep(pause.min(left)).await;
                pause = (pause * 2).min(Duration::from_millis(200));
            }
            result => return result,
        }
    }
}

#[cfg(target_os = "windows")]
fn replace_file_once(source: &Path, destination: &Path) -> std::io::Result<()> {
    if !destination.exists() {
        return std::fs::rename(source, destination);
    }

    let previous = destination_parent(destination).join(format!(
        ".{}.{}.previous",
        destination
            .file_name()
            .unwrap_or_default()
            .to_string_lossy(),
        Uuid::new_v4()
    ));
    std::fs::rename(destination, &previous)?;
    match std::fs::rename(source, destination) {
        Ok(()) => {
            let _ = std::fs::remove_file(previous);
            Ok(())
        }
        Err(error) => {
            let _ = std::fs::rename(previous, destination);
            Err(error)
        }
    }
}

fn prune_startup_snapshots(dir: &Path, keep: usize) -> AppResult<()> {
    prune_matching_backups(dir, STARTUP_SNAPSHOT_PREFIX, keep)
}

fn prune_matching_backups(dir: &Path, prefix: &str, keep: usize) -> AppResult<()> {
    let mut snapshots = std::fs::read_dir(dir)?
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            (entry.file_type().ok()?.is_file() && name.starts_with(prefix) && name.ends_with(".db"))
                .then_some((name, entry.path()))
        })
        .collect::<Vec<_>>();
    snapshots.sort_by(|left, right| left.0.cmp(&right.0));
    let remove_count = snapshots.len().saturating_sub(keep);
    for (_, path) in snapshots.into_iter().take(remove_count) {
        std::fs::remove_file(path)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    async fn read_setting(path: &Path, key: &str) -> Option<String> {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .read_only(true)
            .create_if_missing(false);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .unwrap();
        let value = sqlx::query_scalar("SELECT value FROM settings WHERE key=?")
            .bind(key)
            .fetch_optional(&pool)
            .await
            .unwrap();
        pool.close().await;
        value
    }

    async fn integrity_status(path: &Path) -> String {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .read_only(true)
            .create_if_missing(false);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .unwrap();
        let status = sqlx::query_scalar("PRAGMA integrity_check")
            .fetch_one(&pool)
            .await
            .unwrap();
        pool.close().await;
        status
    }

    async fn database_with_marker(path: &Path, marker: &str) -> Db {
        let db = Db::connect_and_migrate(path).await.unwrap();
        sqlx::query("INSERT INTO settings(key,value) VALUES('restore-marker', ?)")
            .bind(marker)
            .execute(&db.pool)
            .await
            .unwrap();
        db
    }

    #[tokio::test]
    async fn backup_is_a_consistent_independent_database() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("courseai.db"))
            .await
            .unwrap();
        sqlx::query("INSERT INTO settings(key,value) VALUES('marker','before')")
            .execute(&db.pool)
            .await
            .unwrap();

        let destination = dir.path().join("exports").join("backup.db");
        create_database_backup(&db, &destination).await.unwrap();
        sqlx::query("UPDATE settings SET value='after' WHERE key='marker'")
            .execute(&db.pool)
            .await
            .unwrap();

        assert_eq!(
            read_setting(&destination, "marker").await,
            Some("before".into())
        );
        assert_eq!(integrity_status(&destination).await, "ok");
    }

    #[tokio::test]
    async fn backup_can_replace_an_existing_export_after_validation() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("courseai.db"))
            .await
            .unwrap();
        sqlx::query("INSERT INTO settings(key,value) VALUES('marker','v1')")
            .execute(&db.pool)
            .await
            .unwrap();
        let destination = dir.path().join("backup.db");
        create_database_backup(&db, &destination).await.unwrap();

        sqlx::query("UPDATE settings SET value='v2' WHERE key='marker'")
            .execute(&db.pool)
            .await
            .unwrap();
        create_database_backup(&db, &destination).await.unwrap();

        assert_eq!(
            read_setting(&destination, "marker").await,
            Some("v2".into())
        );
    }

    #[tokio::test]
    async fn backup_refuses_to_overwrite_the_live_database() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("courseai.db");
        let db = Db::connect_and_migrate(&db_path).await.unwrap();

        let error = create_database_backup(&db, &db_path)
            .await
            .unwrap_err()
            .to_string();

        assert!(error.contains("不能覆盖正在使用的数据库"));
        assert_eq!(
            sqlx::query_scalar::<_, String>("PRAGMA integrity_check")
                .fetch_one(&db.pool)
                .await
                .unwrap(),
            "ok"
        );
    }

    #[tokio::test]
    async fn backup_includes_committed_pages_that_are_still_in_wal() {
        use sqlx::sqlite::{SqliteJournalMode, SqliteSynchronous};

        let dir = tempdir().unwrap();
        let db_path = dir.path().join("wal-source.db");
        let options = SqliteConnectOptions::new()
            .filename(&db_path)
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Full);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        sqlx::query("PRAGMA wal_autocheckpoint=0")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO settings(key,value) VALUES('wal-marker','committed')")
            .execute(&pool)
            .await
            .unwrap();
        let wal_path = PathBuf::from(format!("{}-wal", db_path.to_string_lossy()));
        assert!(wal_path.metadata().unwrap().len() > 0);

        let db = Db {
            pool,
            path: db_path,
        };
        let destination = dir.path().join("wal-backup.db");
        create_database_backup(&db, &destination).await.unwrap();

        assert_eq!(
            read_setting(&destination, "wal-marker").await,
            Some("committed".into())
        );
    }

    #[tokio::test]
    async fn invalid_foreign_keys_do_not_replace_a_previous_good_backup() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("courseai.db"))
            .await
            .unwrap();
        sqlx::query("INSERT INTO settings(key,value) VALUES('marker','good')")
            .execute(&db.pool)
            .await
            .unwrap();
        let destination = dir.path().join("backup.db");
        create_database_backup(&db, &destination).await.unwrap();

        let mut connection = db.pool.acquire().await.unwrap();
        sqlx::query("PRAGMA foreign_keys=OFF")
            .execute(&mut *connection)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO concepts(id,course_id,name,created_at)
             VALUES('orphan','missing-course','Orphan',0)",
        )
        .execute(&mut *connection)
        .await
        .unwrap();
        drop(connection);

        let error = create_database_backup(&db, &destination)
            .await
            .unwrap_err()
            .to_string();

        assert!(error.contains("外键检查失败"));
        assert_eq!(
            read_setting(&destination, "marker").await,
            Some("good".into())
        );
        assert_eq!(integrity_status(&destination).await, "ok");
    }

    #[tokio::test]
    async fn a_briefly_held_file_is_retried_until_it_is_released() {
        use std::io::{Error, ErrorKind};
        use std::time::{Duration, Instant};
        let held = |error: &Error| error.kind() == ErrorKind::WouldBlock;

        // 被占着两次，第三次放开了：等着，拿到结果。
        let mut attempts = 0;
        let value = retry_while(Duration::from_secs(2), held, || {
            attempts += 1;
            if attempts < 3 {
                Err(Error::from(ErrorKind::WouldBlock))
            } else {
                Ok(7)
            }
        })
        .await
        .unwrap();
        assert_eq!((value, attempts), (7, 3));

        // 别的错误不等，一次就报。
        let mut attempts = 0;
        let error = retry_while(Duration::from_secs(2), held, || {
            attempts += 1;
            Err::<(), _>(Error::from(ErrorKind::NotFound))
        })
        .await
        .unwrap_err();
        assert_eq!((error.kind(), attempts), (ErrorKind::NotFound, 1));

        // 一直占着：等够了就把最后一次的错误交出去，不会一直等下去。
        let started = Instant::now();
        let mut attempts = 0;
        let error = retry_while(Duration::from_millis(120), held, || {
            attempts += 1;
            Err::<(), _>(Error::from(ErrorKind::WouldBlock))
        })
        .await
        .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::WouldBlock);
        assert!(attempts >= 3, "{attempts}");
        assert!(started.elapsed() >= Duration::from_millis(120));
    }

    /// 真在 Windows 上占住文件（share_mode 0：别人不能读写、删除、改名，和杀毒软件扫文件时
    /// 一样），一会儿再放开：替换要等到放开再做完，而不是报 os error 32。
    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn replacing_waits_for_a_file_another_handle_briefly_holds() {
        use std::os::windows::fs::OpenOptionsExt;
        use std::time::Duration;
        for held_side in ["source", "destination"] {
            let dir = tempdir().unwrap();
            let source = dir.path().join("staged.db");
            let destination = dir.path().join("courseai.db");
            std::fs::write(&source, b"new").unwrap();
            std::fs::write(&destination, b"old").unwrap();
            let held = if held_side == "source" {
                &source
            } else {
                &destination
            };
            let holder = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(held)
                .unwrap();
            let release = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(150));
                drop(holder);
            });

            replace_file(&source, &destination).await.unwrap();
            release.join().unwrap();
            assert_eq!(std::fs::read(&destination).unwrap(), b"new", "{held_side}");
            assert!(!source.exists(), "{held_side}");
        }
    }

    #[tokio::test]
    async fn restore_is_staged_with_a_snapshot_then_applied_before_connecting() {
        let dir = tempdir().unwrap();
        let live_path = dir.path().join("courseai.db");
        let live = database_with_marker(&live_path, "current").await;
        let source_path = dir.path().join("selected-backup.db");
        let source = database_with_marker(&source_path, "restored").await;
        source.pool.close().await;

        let outcome = stage_database_restore(&live, &source_path, dir.path())
            .await
            .unwrap();

        assert!(outcome.requires_restart);
        assert!(!outcome.restart_requested);
        assert_eq!(
            read_setting(&live_path, "restore-marker").await,
            Some("current".into())
        );
        assert_eq!(
            read_setting(Path::new(&outcome.snapshot_path), "restore-marker").await,
            Some("current".into())
        );
        assert!(dir
            .path()
            .join(PENDING_RESTORE_DIR)
            .join(PENDING_RESTORE_MANIFEST)
            .is_file());

        sqlx::query("UPDATE settings SET value='last-minute' WHERE key='restore-marker'")
            .execute(&live.pool)
            .await
            .unwrap();
        live.pool.close().await;
        assert!(apply_pending_restore(dir.path(), &live_path).await.unwrap());
        let restored = Db::connect_and_migrate(&live_path).await.unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, String>(
                "SELECT value FROM settings WHERE key='restore-marker'",
            )
            .fetch_one(&restored.pool)
            .await
            .unwrap(),
            "restored"
        );
        assert_eq!(
            read_setting(Path::new(&outcome.snapshot_path), "restore-marker").await,
            Some("last-minute".into())
        );
        assert!(!dir
            .path()
            .join(PENDING_RESTORE_DIR)
            .join(PENDING_RESTORE_MANIFEST)
            .exists());
    }

    #[tokio::test]
    async fn restoring_another_devices_backup_keeps_this_devices_sync_identity() {
        let dir = tempdir().unwrap();
        let live_path = dir.path().join("courseai.db");
        let live = database_with_marker(&live_path, "current").await;
        let mine = crate::sync::identity::ensure_sync_identity(&live)
            .await
            .unwrap();
        sqlx::query("UPDATE sync_device_state SET logical_clock=5 WHERE singleton=1")
            .execute(&live.pool)
            .await
            .unwrap();

        // 另一台电脑导出的备份：带着那台的同步身份。
        let source_path = dir.path().join("other-device.db");
        let source = database_with_marker(&source_path, "restored").await;
        let theirs = crate::sync::identity::ensure_sync_identity(&source)
            .await
            .unwrap();
        assert_ne!(mine.device_id, theirs.device_id);
        sqlx::query("UPDATE sync_device_state SET logical_clock=9 WHERE singleton=1")
            .execute(&source.pool)
            .await
            .unwrap();
        source.pool.close().await;

        stage_database_restore(&live, &source_path, dir.path())
            .await
            .unwrap();
        live.pool.close().await;
        assert!(apply_pending_restore(dir.path(), &live_path).await.unwrap());

        let restored = Db::connect_and_migrate(&live_path).await.unwrap();
        assert_eq!(
            read_setting(&live_path, "restore-marker").await,
            Some("restored".into())
        );
        let (device_id, clock): (String, i64) = sqlx::query_as(
            "SELECT device_id, logical_clock FROM sync_device_state WHERE singleton=1",
        )
        .fetch_one(&restored.pool)
        .await
        .unwrap();
        assert_eq!(
            device_id, mine.device_id,
            "同步身份跟着设备走，不跟着备份走"
        );
        assert_eq!(clock, 9, "逻辑时钟不倒退");
    }

    #[tokio::test]
    async fn backups_and_restore_keep_working_after_downgrading_the_app() {
        // 用户装过更新的版本（库里多了这个版本不认识的迁移），又退回了这个版本。
        let dir = tempdir().unwrap();
        let live_path = dir.path().join("courseai.db");
        let live = database_with_marker(&live_path, "current").await;
        sqlx::query(
            "INSERT INTO _sqlx_migrations(version,description,success,checksum,execution_time) \
             VALUES(999,'from a newer app',1,X'00',0)",
        )
        .execute(&live.pool)
        .await
        .unwrap();

        // 每天的自动备份 / 导出照常。
        create_database_backup(&live, &dir.path().join("daily.db"))
            .await
            .unwrap();
        create_export_database_backup(&live, &dir.path().join("export.db"))
            .await
            .unwrap();

        // 恢复一份正常的旧备份：恢复前给本机库拍的安全快照不能拦住它。
        let source_path = dir.path().join("older-backup.db");
        let source = database_with_marker(&source_path, "restored").await;
        source.pool.close().await;
        stage_database_restore(&live, &source_path, dir.path())
            .await
            .unwrap();
        live.pool.close().await;
        assert!(apply_pending_restore(dir.path(), &live_path).await.unwrap());
        assert_eq!(
            read_setting(&live_path, "restore-marker").await,
            Some("restored".into())
        );
    }

    #[tokio::test]
    async fn restore_rejects_a_future_schema_without_staging_or_touching_live_data() {
        let dir = tempdir().unwrap();
        let live_path = dir.path().join("courseai.db");
        let live = database_with_marker(&live_path, "current").await;
        let source_path = dir.path().join("future.db");
        let source = database_with_marker(&source_path, "future").await;
        sqlx::query(
            "INSERT INTO _sqlx_migrations(version,description,success,checksum,execution_time) \
             VALUES(999,'future',1,X'00',0)",
        )
        .execute(&source.pool)
        .await
        .unwrap();
        source.pool.close().await;

        let error = stage_database_restore(&live, &source_path, dir.path())
            .await
            .unwrap_err()
            .to_string();

        assert!(error.contains("未知迁移 v999"));
        assert_eq!(
            read_setting(&live_path, "restore-marker").await,
            Some("current".into())
        );
        assert!(!dir.path().join("backups/restore").exists());
        assert!(!dir
            .path()
            .join(PENDING_RESTORE_DIR)
            .join(PENDING_RESTORE_MANIFEST)
            .exists());
    }

    /// 用户选来恢复的是一份 WAL 模式的库，而且最近的提交还在 -wal 里没并回主文件
    /// （比如从另一台电脑直接拷来的、对方当时开着应用）。恢复后这些提交必须都在。
    #[tokio::test]
    async fn restoring_a_wal_database_keeps_commits_still_in_its_wal_file() {
        let dir = tempdir().unwrap();
        let live_path = dir.path().join("courseai.db");
        let live = database_with_marker(&live_path, "current").await;
        let source_path = dir.path().join("copied-from-elsewhere.db");
        let source = Db::connect_and_migrate(&source_path).await.unwrap();
        sqlx::query("PRAGMA journal_mode=WAL")
            .execute(&source.pool)
            .await
            .unwrap();
        sqlx::query("PRAGMA wal_autocheckpoint=0")
            .execute(&source.pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO settings(key,value) VALUES('restore-marker','only-in-wal')")
            .execute(&source.pool)
            .await
            .unwrap();
        let wal = PathBuf::from(format!("{}-wal", source_path.to_string_lossy()));
        assert!(wal.metadata().unwrap().len() > 0, "前提：提交还在 -wal 里");

        stage_database_restore(&live, &source_path, dir.path())
            .await
            .unwrap();
        live.pool.close().await;
        assert!(apply_pending_restore(dir.path(), &live_path).await.unwrap());
        assert_eq!(
            read_setting(&live_path, "restore-marker").await,
            Some("only-in-wal".into())
        );
        source.pool.close().await;
    }

    #[tokio::test]
    async fn corrupted_staged_restore_never_replaces_the_live_database() {
        let dir = tempdir().unwrap();
        let live_path = dir.path().join("courseai.db");
        let live = database_with_marker(&live_path, "current").await;
        let source_path = dir.path().join("selected-backup.db");
        let source = database_with_marker(&source_path, "restored").await;
        source.pool.close().await;
        stage_database_restore(&live, &source_path, dir.path())
            .await
            .unwrap();
        live.pool.close().await;

        std::fs::write(
            dir.path()
                .join(PENDING_RESTORE_DIR)
                .join(PENDING_RESTORE_FILE),
            b"not sqlite",
        )
        .unwrap();
        let error = apply_pending_restore(dir.path(), &live_path)
            .await
            .unwrap_err()
            .to_string();

        assert!(error.contains("不是可读取的 SQLite 数据库") || error.contains("database"));
        assert_eq!(
            read_setting(&live_path, "restore-marker").await,
            Some("current".into())
        );
        assert!(dir
            .path()
            .join(PENDING_RESTORE_DIR)
            .join(PENDING_RESTORE_MANIFEST)
            .is_file());
    }

    #[tokio::test]
    async fn a_restore_that_keeps_failing_is_reported_and_can_be_canceled() {
        let dir = tempdir().unwrap();
        let live_path = dir.path().join("courseai.db");
        let live = database_with_marker(&live_path, "current").await;
        let source_path = dir.path().join("selected-backup.db");
        let source = database_with_marker(&source_path, "restored").await;
        source.pool.close().await;
        stage_database_restore(&live, &source_path, dir.path())
            .await
            .unwrap();
        assert_eq!(
            pending_restore_status(dir.path()),
            Some(PendingRestoreStatus { last_error: None })
        );

        std::fs::write(
            dir.path()
                .join(PENDING_RESTORE_DIR)
                .join(PENDING_RESTORE_FILE),
            b"not sqlite",
        )
        .unwrap();
        live.pool.close().await;
        let error = apply_pending_restore(dir.path(), &live_path)
            .await
            .unwrap_err();
        record_restore_failure(dir.path(), &error);
        let status = pending_restore_status(dir.path()).unwrap();
        assert_eq!(status.last_error, Some(error.to_string()));

        // 任务还在时不能再安排新的恢复；取消之后就可以了，当前数据库一直没动。
        let live = Db::connect_and_migrate(&live_path).await.unwrap();
        assert!(stage_database_restore(&live, &source_path, dir.path())
            .await
            .is_err());
        cancel_pending_restore(dir.path()).unwrap();
        assert_eq!(pending_restore_status(dir.path()), None);
        stage_database_restore(&live, &source_path, dir.path())
            .await
            .unwrap();
        assert_eq!(
            pending_restore_status(dir.path()),
            Some(PendingRestoreStatus { last_error: None })
        );
        live.pool.close().await;
        assert_eq!(
            read_setting(&live_path, "restore-marker").await,
            Some("current".into())
        );
    }

    /// 每一类本机凭证各放一条，值都是能在文件字节里搜出来的独特字符串。
    const SEEDED_SECRETS: &[(&str, &str)] = &[
        ("llm_key_profile-1", "sk-LEAKCHECK-llm-key"),
        ("secret_remote_sync_password", "LEAKCHECK-webdav-password"),
        ("secret_remote_sync_e2ee_key", "LEAKCHECK-e2ee-master-key"),
        ("secret_chaoxing_cookies", "LEAKCHECK-chaoxing-cookie"),
        (
            "secret_webdav_import_password_src1",
            "LEAKCHECK-netdisk-password",
        ),
        ("secret_lan_share_key", "LEAKCHECK-lan-private-key"),
        ("secret_trae_session", "LEAKCHECK-trae-session"),
        ("dashscope_api_key", "LEAKCHECK-legacy-dashscope"),
        ("deepseek_ocr_api_key", "LEAKCHECK-legacy-deepseek"),
        ("obsidian_token", "LEAKCHECK-legacy-obsidian"),
        ("network_proxy_password", "LEAKCHECK-legacy-proxy"),
        ("webdav_import_password_src2", "LEAKCHECK-legacy-netdisk"),
        ("mcp_token", "LEAKCHECK-mcp-token-0123456789abcdef"),
    ];

    /// 模拟 Android（以及钥匙串写不进的桌面端）：凭证全以明文落在 settings 表里。
    /// 前几条走真正的密钥存储接口（单元测试里系统钥匙串关闭，必然落表），确保测的是
    /// 应用实际写出来的键名，而不只是这里手写的列表。
    async fn database_with_device_secrets(path: &Path) -> Db {
        let db = Db::connect_and_migrate(path).await.unwrap();
        crate::llm::keychain::set_api_key(&db, "profile-1", "sk-LEAKCHECK-llm-key")
            .await
            .unwrap();
        crate::llm::keychain::set_secret(
            &db,
            crate::sync::remote::SECRET_PASSWORD,
            "LEAKCHECK-webdav-password",
        )
        .await
        .unwrap();
        crate::llm::keychain::set_secret(
            &db,
            crate::pipeline::chaoxing::SECRET_COOKIES,
            "LEAKCHECK-chaoxing-cookie",
        )
        .await
        .unwrap();
        for (key, value) in SEEDED_SECRETS {
            crate::commands::settings::set_setting(&db, key, value)
                .await
                .unwrap();
        }
        crate::commands::settings::set_setting(&db, "theme", "dark")
            .await
            .unwrap();
        db
    }

    async fn secret_rows(path: &Path) -> Vec<String> {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .read_only(true)
            .create_if_missing(false);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .unwrap();
        let keys: Vec<String> = sqlx::query_scalar("SELECT key FROM settings")
            .fetch_all(&pool)
            .await
            .unwrap();
        pool.close().await;
        keys.into_iter()
            .filter(|key| is_device_secret_setting(key))
            .collect()
    }

    fn assert_no_secret_bytes(path: &Path) {
        let bytes = std::fs::read(path).unwrap();
        for (key, value) in SEEDED_SECRETS {
            assert!(
                !bytes
                    .windows(value.len())
                    .any(|window| window == value.as_bytes()),
                "{key} 的值还留在导出文件 {} 的字节里",
                path.display()
            );
        }
    }

    #[test]
    fn every_known_credential_key_counts_as_a_device_secret() {
        for (key, _) in SEEDED_SECRETS {
            assert!(is_device_secret_setting(key), "{key}");
        }
        for key in [
            "llm_key_anything",
            "secret_anything",
            "volcengine_asr_access_token",
            "aliyun_ocr_access_key_secret",
            "lan_share_token",
            "chaoxing_cookies",
            "remote_sync_password",
            "remote_sync_e2ee_key",
            "qoder_session",
            "workbuddy_session",
        ] {
            assert!(is_device_secret_setting(key), "{key}");
        }
        // 公开材料或普通配置留在备份里。
        for key in [
            "theme",
            "llm_profiles",
            "remote_sync_e2ee_key_file",
            "remote_sync_e2ee_sealed",
            "lan_share_cert",
            "obsidian_config",
        ] {
            assert!(!is_device_secret_setting(key), "{key}");
        }
    }

    #[tokio::test]
    async fn exported_backup_contains_no_device_secrets() {
        let dir = tempdir().unwrap();
        let db = database_with_device_secrets(&dir.path().join("courseai.db")).await;

        let destination = dir.path().join("exports").join("backup.db");
        create_export_database_backup(&db, &destination)
            .await
            .unwrap();

        assert_eq!(secret_rows(&destination).await, Vec::<String>::new());
        // 被删的明文也不能留在空闲页里。
        assert_no_secret_bytes(&destination);
        assert_eq!(
            read_setting(&destination, "theme").await,
            Some("dark".into())
        );
        assert_eq!(integrity_status(&destination).await, "ok");
        // 导出文件是单个文件，旁边没有 -wal / -shm。
        for suffix in ["-wal", "-shm", "-journal"] {
            assert!(!PathBuf::from(format!("{}{suffix}", destination.display())).exists());
        }
        // 当前设备上的凭证不受影响。
        assert_eq!(
            crate::llm::keychain::get_api_key(&db, "profile-1")
                .await
                .unwrap()
                .as_deref(),
            Some("sk-LEAKCHECK-llm-key")
        );
    }

    #[tokio::test]
    async fn shareable_mobile_backup_contains_no_device_secrets() {
        let dir = tempdir().unwrap();
        let db = database_with_device_secrets(&dir.path().join("courseai.db")).await;

        let path = create_shareable_database_backup(&db, dir.path())
            .await
            .unwrap();

        assert_eq!(secret_rows(&path).await, Vec::<String>::new());
        assert_no_secret_bytes(&path);
        assert_eq!(read_setting(&path, "theme").await, Some("dark".into()));
    }

    #[tokio::test]
    async fn local_snapshots_keep_device_secrets_for_rollback() {
        let dir = tempdir().unwrap();
        let db = database_with_device_secrets(&dir.path().join("courseai.db")).await;

        let snapshot = create_startup_snapshot(&db, dir.path()).await.unwrap();

        assert_eq!(
            read_setting(&snapshot, "llm_key_profile-1").await,
            Some("sk-LEAKCHECK-llm-key".into())
        );
    }

    #[tokio::test]
    async fn restoring_a_stripped_backup_on_this_device_keeps_its_secrets() {
        let dir = tempdir().unwrap();
        let live_path = dir.path().join("courseai.db");
        let live = database_with_device_secrets(&live_path).await;
        sqlx::query("INSERT INTO settings(key,value) VALUES('restore-marker','backup')")
            .execute(&live.pool)
            .await
            .unwrap();
        let exported = dir.path().join("exported.db");
        create_export_database_backup(&live, &exported)
            .await
            .unwrap();
        sqlx::query("UPDATE settings SET value='after-export' WHERE key='restore-marker'")
            .execute(&live.pool)
            .await
            .unwrap();

        stage_database_restore(&live, &exported, dir.path())
            .await
            .unwrap();
        live.pool.close().await;
        assert!(apply_pending_restore(dir.path(), &live_path).await.unwrap());

        let restored = Db::connect_and_migrate(&live_path).await.unwrap();
        assert_eq!(
            crate::commands::settings::get_setting(&restored, "restore-marker")
                .await
                .unwrap()
                .as_deref(),
            Some("backup")
        );
        assert_eq!(
            crate::llm::keychain::get_api_key(&restored, "profile-1")
                .await
                .unwrap()
                .as_deref(),
            Some("sk-LEAKCHECK-llm-key")
        );
        assert_eq!(
            crate::llm::keychain::get_secret(&restored, crate::sync::remote::SECRET_PASSWORD)
                .await
                .unwrap()
                .as_deref(),
            Some("LEAKCHECK-webdav-password")
        );
        assert_eq!(
            crate::commands::settings::get_setting(&restored, "mcp_token")
                .await
                .unwrap()
                .as_deref(),
            Some("LEAKCHECK-mcp-token-0123456789abcdef")
        );
    }

    #[tokio::test]
    async fn restoring_an_old_backup_keeps_the_secrets_it_carries() {
        let dir = tempdir().unwrap();
        let live_path = dir.path().join("courseai.db");
        let live = database_with_device_secrets(&live_path).await;
        // 升级前导出的旧备份：凭证还在里面，其中一项和本机不同、一项是空的。
        let old_path = dir.path().join("old-backup.db");
        let old = Db::connect_and_migrate(&old_path).await.unwrap();
        crate::commands::settings::set_setting(&old, "llm_key_profile-1", "sk-from-old-backup")
            .await
            .unwrap();
        crate::commands::settings::set_setting(&old, "secret_remote_sync_password", "")
            .await
            .unwrap();
        old.pool.close().await;

        stage_database_restore(&live, &old_path, dir.path())
            .await
            .unwrap();
        live.pool.close().await;
        assert!(apply_pending_restore(dir.path(), &live_path).await.unwrap());

        let restored = Db::connect_and_migrate(&live_path).await.unwrap();
        assert_eq!(
            crate::llm::keychain::get_api_key(&restored, "profile-1")
                .await
                .unwrap()
                .as_deref(),
            Some("sk-from-old-backup")
        );
        assert_eq!(
            crate::llm::keychain::get_secret(&restored, crate::sync::remote::SECRET_PASSWORD)
                .await
                .unwrap()
                .as_deref(),
            Some("LEAKCHECK-webdav-password")
        );
    }

    #[tokio::test]
    async fn repeated_startups_on_the_same_day_reuse_one_snapshot() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("courseai.db"))
            .await
            .unwrap();

        let first = create_startup_snapshot(&db, dir.path()).await.unwrap();
        let second = create_startup_snapshot(&db, dir.path()).await.unwrap();

        assert_eq!(first, second);
        let count = std::fs::read_dir(first.parent().unwrap())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.path().extension().and_then(|value| value.to_str()) == Some("db"))
            .count();
        assert_eq!(count, 1);
    }

    #[test]
    fn rolling_snapshots_keep_only_the_newest_files() {
        let dir = tempdir().unwrap();
        for index in 0..7 {
            std::fs::write(
                dir.path().join(format!(
                    "{STARTUP_SNAPSHOT_PREFIX}2026080{index}-000000-000.db"
                )),
                [],
            )
            .unwrap();
        }
        std::fs::write(dir.path().join("manual-backup.db"), []).unwrap();

        prune_startup_snapshots(dir.path(), 5).unwrap();

        let mut names = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        names.sort();
        assert_eq!(names.len(), 6);
        assert!(!names.iter().any(|name| name.contains("20260800")));
        assert!(!names.iter().any(|name| name.contains("20260801")));
        assert!(names.iter().any(|name| name == "manual-backup.db"));
    }
}
