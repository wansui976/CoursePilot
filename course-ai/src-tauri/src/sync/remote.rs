//! 网盘同步：用你自己的 WebDAV 网盘（坚果云、Nextcloud、群晖……）在 Windows / 安卓 / Mac / iOS
//! 之间同步学习数据。iCloud 那条只覆盖苹果设备，这条不挑系统。
//!
//! 同步什么沿用同步内核：课程 / 文件夹 / 视频条目、笔记（含图）、片段、复习卡、学习记录、
//! 播放进度，以及字幕和 AI 生成的内容（content.rs）。视频文件另走一条：打开了「上传视频文件」
//! 的设备把文件分块传到 `sync-v1/media/`，别的设备打开没有文件的视频时下载（media.rs）。
//!
//! 批次会一直累积：攒够了就压缩成一份底稿，旧批次删掉（compact.rs）。
//!
//! 网盘里的布局（每台设备只写自己的文件夹，从不覆盖别人的，所以不会互相踩）：
//!
//! ```text
//! <用户选的文件夹>/sync-v1/devices/<设备 id>/device.json          设备名、系统、最近同步时间
//! <用户选的文件夹>/sync-v1/devices/<设备 id>/batches/000000000001.json  一批变更（信封数组）
//! <用户选的文件夹>/sync-v1/devices/<设备 id>/batches/base-000000000250.json  底稿清单（见 compact.rs）
//! <用户选的文件夹>/sync-v1/devices/<设备 id>/base/<内容哈希>.json      底稿：批次压缩后每条记录一份
//! ```
//!
//! 一轮同步：
//! 1. 对时：和服务器时钟差超过 5 分钟就不同步（合并靠墙钟比先后，钟歪了会安静地选错）；
//! 2. 推：第一次开启时把本机已有数据全部排进出件箱，之后把出件箱攒成批次上传，传完再确认；
//! 3. 拉：读别的设备新增的批次，写进进件目录（持久的队列），交给合并逻辑并进本地库。
//!
//! 投递是「至少一次」：上传成功但确认前崩溃，下次会再传一遍；读到一半断网，下次从游标续上。
//! 合并逻辑是幂等的，重复不会出错。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};

use crate::commands::settings::{get_setting, set_setting};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::sync::compact::{self, batch_name, batch_seq, Listing};
use crate::sync::envelope::SyncEnvelope;
use crate::sync::placement::{self, Refusal};
use crate::sync::webdav::{is_server_broken, WebDav};
use crate::sync::{apply, identity, outbox};

pub const SETTING_ENABLED: &str = "remote_sync_enabled";
pub const SETTING_URL: &str = "remote_sync_url";
pub const SETTING_FOLDER: &str = "remote_sync_folder";
pub const SETTING_USER: &str = "remote_sync_user";
pub const SECRET_PASSWORD: &str = "remote_sync_password";
const SETTING_NEXT_SEQ: &str = "remote_sync_next_seq";
pub(crate) const SETTING_LAST_SUCCESS: &str = "remote_sync_last_success";
const SETTING_LAST_ERROR: &str = "remote_sync_last_error";
/// 字幕和生成内容是后来才纳入同步的：已经开过同步的设备也要把这部分补推一次。
const SETTING_CONTENT_SNAPSHOT: &str = "remote_sync_content_snapshot";
const SETTING_COVER_SNAPSHOT: &str = "remote_sync_cover_snapshot";
/// 课件页和导入的 PPT 更晚才纳入同步，同样补推一次。
const SETTING_SLIDES_SNAPSHOT: &str = "remote_sync_slides_snapshot";
/// 自己的批次最近一次压缩到第几批；还有旧文件没删完时记一个「待清理」。
const SETTING_BASE_UPTO: &str = "remote_sync_base_upto";
const SETTING_TIDY_PENDING: &str = "remote_sync_tidy_pending";
/// 单个批次文件的大小上限。一份字幕带逐字时间能有一两 MB，别让一个批次大到几百 MB。
const BATCH_MAX_BYTES: usize = 8 * 1024 * 1024;

pub const DEFAULT_FOLDER: &str = "CoursePilot";
pub const DEVICES_DIR: &str = "sync-v1/devices/";
/// 一个批次最多装多少条变更。笔记图片的变更比较大，别让单个文件过大。
const BATCH_LIMIT: i64 = 100;
/// 一轮最多上传多少个批次（第一次开启时全量数据可能很多，分几轮传完）。
const MAX_BATCHES_PER_RUN: usize = 50;
/// 和服务器时钟允许的最大偏差。
const MAX_CLOCK_SKEW_MS: i64 = 5 * 60 * 1000;
/// 后台同步的间隔：有改动时 3 分钟一轮；连续没有改动就逐步放慢，最长 30 分钟。
/// 本机一有改动（每分钟在本地看一眼出件箱，不发请求）就在半分钟内推出去，不等这个间隔。
const MIN_INTERVAL: Duration = Duration::from_secs(180);
const MAX_INTERVAL: Duration = Duration::from_secs(1800);
const LOCAL_CHECK: Duration = Duration::from_secs(60);
const LOCAL_DEBOUNCE: Duration = Duration::from_secs(30);
/// 后台两轮同步之间至少隔多久（「立即同步」按钮不受限）。
const MIN_GAP: Duration = Duration::from_secs(60);
/// 网盘回了限流（429 / 503）之后，后台先歇多久再试。坚果云免费版按 30 分钟计次数。
const RATE_LIMIT_COOLDOWN: Duration = Duration::from_secs(15 * 60);
/// 和服务器对时多久做一次（钟不会几分钟就歪）。
const CLOCK_CHECK_EVERY: Duration = Duration::from_secs(3600);

pub const STATUS_EVENT: &str = "remote-sync:status";
pub const MEDIA_EVENT: &str = "remote-sync:media";
pub const DOWNLOAD_EVENT: &str = "remote-sync:download";
pub const SETTING_UPLOAD_MEDIA: &str = "remote_sync_upload_media";
/// 视频上传多久检查一轮（数据同步成功后也会立刻检查）。
const MEDIA_INTERVAL: Duration = Duration::from_secs(1800);
pub const APPLIED_EVENT: &str = "remote-sync:applied";

#[derive(Debug, Clone)]
pub struct RemoteConfig {
    pub url: String,
    pub folder: String,
    pub user: String,
    pub password: String,
    /// 开了端到端加密、这台设备也输过同步密码时才有（见 e2ee.rs）。
    pub sealer: Option<Arc<crate::sync::crypt::Sealer>>,
}

impl RemoteConfig {
    pub fn client(&self) -> AppResult<WebDav> {
        Ok(
            WebDav::new(&self.url, &self.folder, &self.user, &self.password)?
                .with_sealer(self.sealer.clone()),
        )
    }
}

/// 读已保存的连接设置（不管开没开）。缺地址或账号时返回 None。
pub async fn saved_config(db: &Db) -> AppResult<Option<RemoteConfig>> {
    let url = get_setting(db, SETTING_URL).await?.unwrap_or_default();
    let user = get_setting(db, SETTING_USER).await?.unwrap_or_default();
    if url.trim().is_empty() || user.trim().is_empty() {
        return Ok(None);
    }
    let folder = get_setting(db, SETTING_FOLDER)
        .await?
        .filter(|folder| !folder.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_FOLDER.into());
    let password = crate::llm::keychain::get_secret(db, SECRET_PASSWORD)
        .await?
        .unwrap_or_default();
    Ok(Some(RemoteConfig {
        url,
        folder,
        user,
        password,
        sealer: crate::sync::e2ee::local_sealer(db).await?,
    }))
}

pub async fn is_enabled(db: &Db) -> AppResult<bool> {
    Ok(get_setting(db, SETTING_ENABLED).await?.as_deref() == Some("true"))
}

/// 这台设备在别的设备眼里叫什么。
pub fn device_label() -> String {
    let platform = if cfg!(target_os = "windows") {
        "Windows"
    } else if cfg!(target_os = "macos") {
        "Mac"
    } else if cfg!(target_os = "android") {
        "安卓"
    } else if cfg!(target_os = "ios") {
        "iPhone / iPad"
    } else {
        "Linux"
    };
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|name| !name.trim().is_empty());
    match host {
        Some(host) => format!("{platform}（{host}）"),
        None => platform.to_string(),
    }
}

fn platform_code() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "android") {
        "android"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else {
        "linux"
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceInfo {
    device_id: String,
    name: String,
    platform: String,
    last_sync_at: i64,
    /// 开了加密、这台设备在网盘上的旧明文也都重写成密文了。别的设备从此只收它的密文。
    #[serde(default)]
    sealed: bool,
}

/// 网盘上看到的另一台设备。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RemoteDevice {
    pub device_id: String,
    pub name: Option<String>,
    pub platform: Option<String>,
    pub seen_at: i64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RunReport {
    pub pushed: usize,
    pub pulled: usize,
    pub applied: usize,
    pub parked: usize,
    /// 出件箱里还没传完的（全量首传可能要好几轮）。
    pub pending: i64,
    /// 从别的设备并进了大模型配置。
    #[serde(skip)]
    pub llm_applied: bool,
}

/// 「测试连接」的结果。
#[derive(Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename = "RemoteSyncTest"))]
pub struct ConnectionReport {
    /// 网盘上已有几台设备（含本机之前留下的）。
    pub devices: usize,
    /// 不空 = 文件夹没落进任何一个网盘，要从这几个里选一个（相对服务地址的路径，见 placement.rs）。
    pub drives: Vec<String>,
}

/// 连接测试：能连上、账号对、时钟没歪、能建文件夹。
pub async fn test_connection(config: &RemoteConfig) -> AppResult<ConnectionReport> {
    let dav = config.client()?;
    check_clock(&dav).await?;
    match placement::prepare(&dav, DEVICES_DIR).await {
        Ok(entries) => Ok(ConnectionReport {
            devices: entries.iter().filter(|entry| entry.is_dir).count(),
            drives: Vec::new(),
        }),
        Err(Refusal::Pick { drives, .. }) => Ok(ConnectionReport { devices: 0, drives }),
        Err(refusal) => Err(refusal.into()),
    }
}

async fn check_clock(dav: &WebDav) -> AppResult<()> {
    let offset = match dav.clock_offset_ms().await {
        Ok(offset) => offset,
        Err(error) => return Err(placement::explain(dav, error).await),
    };
    if let Some(offset) = offset {
        if offset.abs() > MAX_CLOCK_SKEW_MS {
            return Err(AppError::Config(format!(
                "这台设备的时钟和服务器差了 {} 分钟。合并改动要按时间比先后，时钟不准会选错版本——先把系统时间设成自动同步再试",
                offset.abs() / 60_000
            )));
        }
    }
    Ok(())
}

/// 同步一轮。`spool_root` 是本地进件目录所在（应用数据目录下的 sync/），`video_root`
/// 是同步过来的视频条目放数据目录的地方。
/// 这次运行里对每个网盘做过的准备（建文件夹、对时、写设备信息）。空闲的一轮不必再做一遍：
/// 坚果云这类服务按请求数限频，每轮少发几个请求，3 分钟一轮也不至于被限流。
#[derive(Default)]
struct Prepared {
    dirs_ready: bool,
    clock_checked: Option<std::time::Instant>,
    device_info_written: bool,
    /// 上次写到网盘上的局域网地址（`Some(None)` = 已经删掉了；None = 这次运行还没管过）。
    lan_published: Option<Option<crate::lan_share::Advert>>,
    /// 上次核对网盘上的加密设置是什么时候、当时本机用的是哪把密钥（换了密钥要重新核对）。
    e2ee_checked: Option<(std::time::Instant, Option<crate::sync::crypt::KeyId>)>,
}

fn prepared() -> &'static Mutex<std::collections::HashMap<String, Prepared>> {
    static PREPARED: OnceLock<Mutex<std::collections::HashMap<String, Prepared>>> = OnceLock::new();
    PREPARED.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn prepared_key(config: &RemoteConfig, device_id: &str) -> String {
    format!(
        "{}\0{}\0{}\0{device_id}",
        config.url, config.folder, config.user
    )
}

pub async fn run_once(
    db: &Db,
    config: &RemoteConfig,
    spool_root: &Path,
    video_root: &Path,
) -> AppResult<RunReport> {
    let error = match run_round(db, config, spool_root, video_root).await {
        Ok(report) => return Ok(report),
        Err(error) => error,
    };
    let device_id = identity::ensure_sync_identity(db).await?.device_id;
    if let Some(entry) = prepared()
        .lock()
        .unwrap()
        .get_mut(&prepared_key(config, &device_id))
    {
        // 出了错（比如读到了解不开的密文）：下一轮推之前先重新核对加密设置。
        entry.e2ee_checked = None;
        // 文件夹被删了、网盘被卸了：下一轮重新建，建不了那里会说清楚原因。
        entry.dirs_ready &= !placement::explainable(&error);
    }
    // 用着用着网盘的登录过期了：当场就说，不等下一轮。
    if is_server_broken(&error) {
        return Err(placement::explain(&config.client()?, error).await);
    }
    Err(error)
}

async fn run_round(
    db: &Db,
    config: &RemoteConfig,
    spool_root: &Path,
    video_root: &Path,
) -> AppResult<RunReport> {
    let dav = config.client()?;
    let identity = identity::ensure_sync_identity(db).await?;
    let device_id = identity.device_id.clone();
    let own_dir = format!("{DEVICES_DIR}{device_id}/");
    let batches_dir = format!("{own_dir}batches/");
    let key = prepared_key(config, &device_id);
    let (clock_due, dirs_ready) = {
        let mut map = prepared().lock().unwrap();
        let entry = map.entry(key.clone()).or_default();
        (
            entry
                .clock_checked
                .is_none_or(|at| at.elapsed() >= CLOCK_CHECK_EVERY),
            entry.dirs_ready,
        )
    };
    if clock_due {
        check_clock(&dav).await?;
        prepared()
            .lock()
            .unwrap()
            .entry(key.clone())
            .or_default()
            .clock_checked = Some(std::time::Instant::now());
    }
    if !dirs_ready {
        placement::prepare(&dav, &batches_dir).await?;
        prepared()
            .lock()
            .unwrap()
            .entry(key.clone())
            .or_default()
            .dirs_ready = true;
    }

    // 加密：网盘上开了而这台设备没有密钥，推之前就停下（不把明文传上去）。一小时核对一次，
    // 本机换了密钥、或上一轮出错时马上核对。
    let key_id = config.sealer.as_ref().map(|sealer| sealer.key_id());
    let e2ee_due = prepared()
        .lock()
        .unwrap()
        .get(&key)
        .and_then(|entry| entry.e2ee_checked)
        .is_none_or(|(at, checked_with)| {
            at.elapsed() >= CLOCK_CHECK_EVERY || checked_with != key_id
        });
    if e2ee_due {
        crate::sync::e2ee::gate(db, &dav).await?;
        prepared()
            .lock()
            .unwrap()
            .entry(key.clone())
            .or_default()
            .e2ee_checked = Some((std::time::Instant::now(), key_id));
    }

    // 第一次开启：本机已有的数据全部排进出件箱（出件箱只记开启同步内核之后的改动）。
    if !identity.bootstrap_complete {
        identity::enqueue_local_snapshot(db).await?;
        sqlx::query("UPDATE sync_device_state SET bootstrap_complete=1 WHERE singleton=1")
            .execute(&db.pool)
            .await?;
    }
    if get_setting(db, SETTING_CONTENT_SNAPSHOT).await?.as_deref() != Some("1") {
        crate::sync::content::enqueue_snapshot(db).await?;
        set_setting(db, SETTING_CONTENT_SNAPSHOT, "1").await?;
    }
    // 封面比字幕更晚纳入同步：已经截好的封面补推一次。
    if get_setting(db, SETTING_COVER_SNAPSHOT).await?.as_deref() != Some("1") {
        crate::sync::content::enqueue_cover_snapshot(db).await?;
        set_setting(db, SETTING_COVER_SNAPSHOT, "1").await?;
    }
    if get_setting(db, SETTING_SLIDES_SNAPSHOT).await?.as_deref() != Some("1") {
        crate::sync::slides::enqueue_snapshot(db).await?;
        set_setting(db, SETTING_SLIDES_SNAPSHOT, "1").await?;
    }

    let own_cache = compact::Cache {
        root: &spool_root.join("own"),
    };
    let mut report = RunReport::default();
    report.pushed = push(db, &dav, &batches_dir, &own_cache).await?;

    let incoming = spool_root.join("incoming");
    std::fs::create_dir_all(&incoming)?;
    report.pulled = pull(db, &dav, &device_id, &incoming).await?;
    let applied = apply::apply_incoming(db, &incoming, Some(video_root)).await?;
    report.applied = applied.applied;
    report.parked = applied.parked;
    report.pending = outbox::pending_count(db).await?;
    if compact_own(db, &dav, &own_dir, &own_cache).await {
        // 自己的文件夹刚重写成密文：设备信息（标上 sealed）和局域网地址都按密文重写一遍。
        if let Some(entry) = prepared().lock().unwrap().get_mut(&key) {
            entry.device_info_written = false;
            entry.lan_published = None;
        }
    }

    // 设备信息（名字、最近同步时间）只在推了新改动、或这次运行还没写过时更新。
    let written = prepared()
        .lock()
        .unwrap()
        .entry(key.clone())
        .or_default()
        .device_info_written;
    if report.pushed > 0 || !written {
        let info = DeviceInfo {
            device_id: device_id.clone(),
            name: device_label(),
            platform: platform_code().into(),
            last_sync_at: chrono::Utc::now().timestamp_millis(),
            sealed: config.sealer.is_some() && crate::sync::e2ee::own_folder_sealed(db).await?,
        };
        dav.put(&format!("{own_dir}device.json"), serde_json::to_vec(&info)?)
            .await?;
        prepared()
            .lock()
            .unwrap()
            .entry(key.clone())
            .or_default()
            .device_info_written = true;
    }
    // 测试里不碰：局域网共享是进程里全局的，并行的测试打开它会改变这里的请求数。
    if crate::lan_share::supported() && !cfg!(test) {
        publish_lan(&dav, &own_dir, &key, crate::lan_share::advert()).await;
    }
    report.llm_applied = crate::sync::llm_config::sync(db, &dav).await?;
    Ok(report)
}

/// 已经写到网盘上的局域网地址和现在的不一样了（换了网络、端口变了）。
/// 这次运行还没写过的不算：第一轮同步自然会写。同一个新地址只催一轮：
/// 断网时写不上去，别每分钟都为它去撞一次服务器（下一轮常规同步还会再写）。
fn lan_advert_outdated() -> bool {
    if !crate::lan_share::supported() || cfg!(test) {
        return false;
    }
    static NUDGED: OnceLock<Mutex<Option<Option<crate::lan_share::Advert>>>> = OnceLock::new();
    let current = crate::lan_share::advert();
    let outdated = prepared().lock().unwrap().values().any(
        |prepared| matches!(&prepared.lan_published, Some(published) if *published != current),
    );
    if !outdated {
        return false;
    }
    let mut nudged = NUDGED.get_or_init(|| Mutex::new(None)).lock().unwrap();
    if nudged.as_ref() == Some(&current) {
        return false;
    }
    *nudged = Some(current);
    true
}

/// 局域网直连播放的地址写到网盘上自己的文件夹里（变了才写；关掉了就删掉）。出错只记日志，下一轮再试。
async fn publish_lan(
    dav: &WebDav,
    own_dir: &str,
    key: &str,
    desired: Option<crate::lan_share::Advert>,
) {
    let published = prepared()
        .lock()
        .unwrap()
        .entry(key.to_string())
        .or_default()
        .lan_published
        .clone();
    if published.as_ref() == Some(&desired) {
        return;
    }
    let path = format!("{own_dir}{}", crate::lan_share::ADVERT_FILE);
    let result = match &desired {
        Some(advert) => match serde_json::to_vec(advert) {
            Ok(bytes) => dav.put(&path, bytes).await,
            Err(error) => Err(error.into()),
        },
        None => dav.delete(&path).await,
    };
    match result {
        Ok(()) => {
            prepared()
                .lock()
                .unwrap()
                .entry(key.to_string())
                .or_default()
                .lan_published = Some(desired)
        }
        Err(error) => tracing::warn!(%error, "局域网地址没能写到网盘上"),
    }
}

/// 下一个批次序号。重装应用后本地计数归零，而别的设备按文件名记游标——新批次的名字必须
/// 比网盘上已有的都大，否则会被当成读过的跳掉。所以取本地计数和网盘上已有最大序号 + 1 的较大者。
/// 批次压缩之后旧批次删了，所以网盘上的最大序号还要算上底稿覆盖到哪。
///
/// 顺便：别的设备把这台「移除」了（留了标记），而这台其实还在用——摘掉标记，重新出现在列表里。
async fn next_seq(db: &Db, dav: &WebDav, batches_dir: &str) -> AppResult<u64> {
    let local: u64 = get_setting(db, SETTING_NEXT_SEQ)
        .await?
        .and_then(|value| value.parse().ok())
        .unwrap_or(1);
    let listing = Listing::parse(&dav.list(batches_dir).await?.unwrap_or_default());
    if listing.retired {
        dav.delete(&format!("{batches_dir}{}", compact::RETIRED_MARKER))
            .await?;
    }
    Ok(local.max(listing.max_seq() + 1))
}

/// 按体积把一批变更切成几个文件：每个不超过 BATCH_MAX_BYTES（单条就超的自己一个文件）。
fn split_by_size(envelopes: &[SyncEnvelope]) -> AppResult<Vec<Vec<SyncEnvelope>>> {
    let mut chunks: Vec<Vec<SyncEnvelope>> = Vec::new();
    let mut size = 0usize;
    for envelope in envelopes {
        let bytes = serde_json::to_vec(envelope)?.len() + 1;
        if chunks.is_empty()
            || (size + bytes > BATCH_MAX_BYTES && !chunks.last().unwrap().is_empty())
        {
            chunks.push(Vec::new());
            size = 0;
        }
        chunks.last_mut().unwrap().push(envelope.clone());
        size += bytes;
    }
    Ok(chunks)
}

async fn push(
    db: &Db,
    dav: &WebDav,
    batches_dir: &str,
    cache: &compact::Cache<'_>,
) -> AppResult<usize> {
    if outbox::pending_count(db).await? == 0 {
        return Ok(0);
    }
    let mut seq = next_seq(db, dav, batches_dir).await?;
    let mut pushed = 0;
    for _ in 0..MAX_BATCHES_PER_RUN {
        let envelopes = outbox::materialize_batch(db, BATCH_LIMIT).await?;
        if envelopes.is_empty() {
            break;
        }
        let chunks = split_by_size(&envelopes)?;
        for (index, chunk) in chunks.iter().enumerate() {
            let bytes = serde_json::to_vec(chunk)?;
            if let Err(error) = dav
                .put(&format!("{batches_dir}{}", batch_name(seq)), bytes.clone())
                .await
            {
                // 这一块和后面还没传的都放回出件箱；前面已经传上去的已经确认过了。
                let message = error.to_string();
                for envelope in chunks[index..].iter().flatten() {
                    let _ = outbox::release_failed(
                        db,
                        &envelope.record_type,
                        &envelope.record_id,
                        &envelope.version,
                        &message,
                    )
                    .await;
                }
                return Err(error);
            }
            // 留一份本地副本：以后压缩自己的批次时不用再从网盘下载。留不下也不要紧。
            let _ = cache.store_batch(&batch_name(seq), &bytes);
            seq += 1;
            set_setting(db, SETTING_NEXT_SEQ, &seq.to_string()).await?;
            for envelope in chunk {
                let cleared = outbox::acknowledge(
                    db,
                    &envelope.record_type,
                    &envelope.record_id,
                    &envelope.version,
                    None,
                )
                .await?;
                // 笔记要记下「和对端达成一致」时的内容，之后两边都改才能判成并发、保留双方。
                if cleared && envelope.record_type == "Note" {
                    apply::record_acked_note_basis(db, &envelope.record_id, envelope.updated_at)
                        .await?;
                }
            }
            pushed += chunk.len();
        }
    }
    Ok(pushed)
}

async fn pull(db: &Db, dav: &WebDav, own_device: &str, incoming: &Path) -> AppResult<usize> {
    let devices = dav.list(DEVICES_DIR).await?.unwrap_or_default();
    let mut pulled = 0;
    for device in devices
        .iter()
        .filter(|entry| entry.is_dir && entry.name != own_device)
    {
        let device_dir = format!("{DEVICES_DIR}{}/", device.name);
        let cursor: Option<(String, bool, bool)> = sqlx::query_as(
            "SELECT last_batch, retired<>0, sealed<>0 FROM sync_remote_cursors WHERE device_id=?",
        )
        .bind(&device.name)
        .fetch_optional(&db.pool)
        .await?;
        let listing = compact::list(dav, &device_dir).await?;
        if let Some((_, retired, _)) = &cursor {
            if *retired != listing.retired {
                sqlx::query("UPDATE sync_remote_cursors SET retired=? WHERE device_id=?")
                    .bind(listing.retired)
                    .bind(&device.name)
                    .execute(&db.pool)
                    .await?;
            }
        }
        let position = cursor
            .as_ref()
            .and_then(|(name, _, _)| batch_seq(name))
            .unwrap_or(0);
        // 游标落在底稿覆盖范围里、中间的批次又已经删了（新设备、或者很久没同步）：先读底稿。
        let base = listing
            .latest_manifest()
            .filter(|(upto, _)| position < *upto && !listing.has_all_between(position, *upto))
            .map(|(upto, name)| (upto, name.to_string()));
        let pending: Vec<(u64, String)> = listing
            .batches
            .range(base.as_ref().map(|(upto, _)| *upto).unwrap_or(position) + 1..)
            .map(|(seq, name)| (*seq, name.clone()))
            .collect();
        if base.is_none() && pending.is_empty() {
            // 这台设备没有新东西：不读它的设备信息，省一个请求。
            continue;
        }
        let (info, info_sealed): (Option<DeviceInfo>, bool) = match dav
            .fetch_optional(&format!("{device_dir}device.json"))
            .await
        {
            Ok(Some((bytes, sealed))) => (serde_json::from_slice(&bytes).ok(), sealed),
            _ => (None, false),
        };
        // 那台设备只写密文了吗：本机记着的，或者它（加了密、冒充不了的）设备信息里这么说。
        // 一旦知道就记下来，以后它文件夹里出现的明文一概不收——就算有人把设备信息换成明文的。
        let announced = info_sealed
            && info
                .as_ref()
                .is_some_and(|info| info.sealed && info.device_id == device.name);
        let known = cursor.as_ref().is_some_and(|(_, _, sealed)| *sealed);
        let require_sealed = dav.sealer().is_some() && (known || announced);
        if announced && !known {
            sqlx::query(
                "INSERT INTO sync_remote_cursors(device_id,last_batch,seen_at,sealed) VALUES (?,'',?,1)
                 ON CONFLICT(device_id) DO UPDATE SET sealed=1",
            )
            .bind(&device.name)
            .bind(chrono::Utc::now().timestamp_millis())
            .execute(&db.pool)
            .await?;
        }
        if let Some((upto, manifest)) = base {
            let parts = match compact::read_base(dav, &device_dir, &manifest, require_sealed)
                .await?
            {
                compact::BaseRead::Ready(_, parts) => parts,
                // 底稿的某一份不见了：那台设备正好在重新压缩。这一轮先跳过它，下一轮重新列目录。
                compact::BaseRead::Missing => continue,
                compact::BaseRead::Refused => {
                    tracing::warn!(device = %device.name, "同步底稿是明文，而这台设备只写密文：可能被人改过，不收");
                    continue;
                }
            };
            for (part, envelopes) in parts.iter().enumerate() {
                for (index, envelope) in envelopes.iter().enumerate() {
                    write_incoming(
                        incoming,
                        &format!("remote-{}-base{upto:012}-{part}-{index}", device.name),
                        envelope,
                    )?;
                }
                pulled += envelopes.len();
            }
            save_cursor(db, &device.name, &batch_name(upto), info.as_ref()).await?;
        }
        for (_, name) in pending {
            // 读的时候被压缩删掉了：下一轮重新列目录，会改读底稿。
            let Some((bytes, sealed)) = dav
                .fetch_optional(&format!("{device_dir}batches/{name}"))
                .await?
            else {
                break;
            };
            if require_sealed && !sealed {
                tracing::warn!(device = %device.name, batch = %name, "同步批次是明文，而这台设备只写密文：可能被人改过，不收");
                break;
            }
            // 读坏了（上传还没写完、文件损坏）：停在这里，游标不往前走，下一轮再读。
            let Ok(envelopes) = serde_json::from_slice::<Vec<SyncEnvelope>>(&bytes) else {
                tracing::warn!(device = %device.name, batch = %name, "同步批次读不出来，下一轮再试");
                break;
            };
            for (index, envelope) in envelopes.iter().enumerate() {
                write_incoming(
                    incoming,
                    &format!(
                        "remote-{}-{}-{index}",
                        device.name,
                        name.trim_end_matches(".json")
                    ),
                    envelope,
                )?;
            }
            pulled += envelopes.len();
            // 每读完一批就记游标：信封已经落进进件目录（持久的），断在哪都能续上。
            save_cursor(db, &device.name, &name, info.as_ref()).await?;
        }
    }
    Ok(pulled)
}

/// 自己的批次攒够了就压缩一次；上次没删完的旧文件接着删。出错只记日志——压缩不影响这一轮同步本身。
/// 返回 true：这一轮刚把自己文件夹里开启加密前的明文都重写成了密文。
async fn compact_own(db: &Db, dav: &WebDav, own_dir: &str, cache: &compact::Cache<'_>) -> bool {
    let setting = |key| async move {
        get_setting(db, key)
            .await
            .ok()
            .flatten()
            .and_then(|value| value.parse::<u64>().ok())
    };
    let last_pushed = setting(SETTING_NEXT_SEQ)
        .await
        .unwrap_or(1)
        .saturating_sub(1);
    let base_upto = setting(SETTING_BASE_UPTO).await.unwrap_or(0);
    let tidy_pending = setting(SETTING_TIDY_PENDING).await.unwrap_or(0) > 0;
    // 开了加密、自己的文件夹还没重写过：不管攒了多少批，强制压缩一次，把旧明文都换成密文。
    let resealing = dav.sealer().is_some()
        && !crate::sync::e2ee::own_folder_sealed(db)
            .await
            .unwrap_or(true);
    if !resealing && last_pushed.saturating_sub(base_upto) < compact::COMPACT_AFTER && !tidy_pending
    {
        return false;
    }
    match compact::compact(dav, own_dir, Some(cache), resealing).await {
        Ok(outcome) => {
            tracing::info!(?outcome, "压缩了网盘上的同步批次");
            let _ = set_setting(
                db,
                SETTING_BASE_UPTO,
                &outcome.base_upto.max(base_upto).to_string(),
            )
            .await;
            let _ = set_setting(
                db,
                SETTING_TIDY_PENDING,
                if outcome.remaining > 0 { "1" } else { "0" },
            )
            .await;
            if resealing && outcome.remaining == 0 {
                tracing::info!("这台设备在网盘上的同步数据都重写成了密文");
                return crate::sync::e2ee::mark_own_folder_sealed(db).await.is_ok();
            }
            false
        }
        Err(error) => {
            tracing::warn!(%error, "压缩网盘上的同步批次失败，下一轮再试");
            false
        }
    }
}

fn write_incoming(dir: &Path, stem: &str, envelope: &SyncEnvelope) -> AppResult<()> {
    let destination = dir.join(format!("{stem}.json"));
    let temporary = dir.join(format!(".{stem}.tmp"));
    std::fs::write(&temporary, serde_json::to_vec(envelope)?)?;
    std::fs::rename(&temporary, &destination)?;
    Ok(())
}

async fn save_cursor(
    db: &Db,
    device_id: &str,
    batch: &str,
    info: Option<&DeviceInfo>,
) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO sync_remote_cursors(device_id,last_batch,device_name,platform,seen_at) VALUES (?,?,?,?,?)
         ON CONFLICT(device_id) DO UPDATE SET last_batch=excluded.last_batch,
           device_name=COALESCE(excluded.device_name, sync_remote_cursors.device_name),
           platform=COALESCE(excluded.platform, sync_remote_cursors.platform),
           seen_at=excluded.seen_at",
    )
    .bind(device_id)
    .bind(batch)
    .bind(info.map(|info| info.name.clone()))
    .bind(info.map(|info| info.platform.clone()))
    .bind(info.map(|info| info.last_sync_at).unwrap_or_else(|| chrono::Utc::now().timestamp_millis()))
    .execute(&db.pool)
    .await?;
    Ok(())
}

/// 「移除」网盘上的另一台设备：把它的批次全部折进底稿（它写过的数据留着，新设备照样能拿到），
/// 删掉它的设备信息，留一个标记让所有设备都不再列出它。那台设备要是其实还在用，
/// 下次推送时会自己摘掉标记、重新出现。
pub async fn retire_device(db: &Db, config: &RemoteConfig, device_id: &str) -> AppResult<()> {
    let own = identity::ensure_sync_identity(db).await?.device_id;
    if device_id == own {
        return Err(AppError::Config("不能移除这台设备自己".into()));
    }
    if device_id.is_empty()
        || !device_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err(AppError::Config("设备 id 不对".into()));
    }
    let dav = config.client()?;
    let device_dir = format!("{DEVICES_DIR}{device_id}/");
    // 旧文件一次最多删一百个，删不完接着删（移除是用户点的，不必等下一轮）。
    for _ in 0..20 {
        if compact::compact(&dav, &device_dir, None, false)
            .await?
            .remaining
            == 0
        {
            break;
        }
    }
    let marker =
        serde_json::json!({ "retiredAt": chrono::Utc::now().timestamp_millis(), "by": own });
    dav.put(
        &format!("{device_dir}batches/{}", compact::RETIRED_MARKER),
        serde_json::to_vec(&marker)?,
    )
    .await?;
    dav.delete(&format!("{device_dir}device.json")).await?;
    sqlx::query("UPDATE sync_remote_cursors SET retired=1 WHERE device_id=?")
        .bind(device_id)
        .execute(&db.pool)
        .await?;
    Ok(())
}

pub async fn known_devices(db: &Db) -> AppResult<Vec<RemoteDevice>> {
    let rows: Vec<(String, Option<String>, Option<String>, i64)> = sqlx::query_as(
        "SELECT device_id, device_name, platform, seen_at FROM sync_remote_cursors WHERE retired=0 ORDER BY seen_at DESC",
    )
    .fetch_all(&db.pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(device_id, name, platform, seen_at)| RemoteDevice {
            device_id,
            name,
            platform,
            seen_at,
        })
        .collect())
}

// ---------------------------------------------------------------------------
// 视频文件

/// 本机有文件、还没上传的视频逐个传到网盘。返回这一轮传完了几个。
/// `progress(视频 id, 标题, 已传, 总共)`；`keep_going()` 为 false 时在块与块之间停下。
pub async fn upload_pass(
    db: &Db,
    config: &RemoteConfig,
    progress: &(dyn Fn(&str, &str, u64, u64) + Send + Sync),
    keep_going: &(dyn Fn() -> bool + Send + Sync),
) -> AppResult<usize> {
    let dav = config.client()?;
    let key = media_key(config);
    let confirmed = uploaded_set(db, &key).await;
    let videos: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT id, title, file_path FROM videos WHERE deleted_at IS NULL AND file_path <> '' ORDER BY created_at",
    )
    .fetch_all(&db.pool)
    .await?;
    // 网盘上已经有哪些视频的文件夹：没有文件夹的肯定没传过，有的再看清单。少发请求（坚果云限频）。
    let present: std::collections::HashSet<String> = dav
        .list(crate::sync::media::MEDIA_DIR)
        .await?
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| entry.is_dir)
        .map(|entry| entry.name)
        .collect();
    let mut uploaded = 0;
    for (video_id, title, file_path) in videos {
        if !keep_going() {
            break;
        }
        if !Path::new(&file_path).is_file() {
            continue;
        }
        let fingerprint = crate::sync::media::ensure_fingerprint(db, &video_id, &file_path).await?;
        if present.contains(&fingerprint) && confirmed.contains(&fingerprint) {
            continue;
        }
        // 局域网下载到的可能是电脑转好的副本（指纹还是原片的那一份）。真要上传前，
        // 用文件本身再算一遍：别拿旧指纹把不一样的字节传上去，别的设备下完一核对就删了。
        let actual = {
            let path = PathBuf::from(&file_path);
            tokio::task::spawn_blocking(move || crate::sync::media::quick_fingerprint(&path))
                .await
                .map_err(|error| AppError::Other(error.to_string()))??
        };
        let fingerprint = if actual == fingerprint {
            fingerprint
        } else if crate::sync::media::remote_manifest(&dav, &fingerprint)
            .await?
            .is_some()
        {
            // 网盘上已经有这个视频的一份原件：不用再把本机的副本传一份占额度。
            remember_uploaded(db, &key, |set| {
                set.insert(fingerprint);
            })
            .await;
            continue;
        } else {
            actual
        };
        let report = |sent: u64, total: u64| progress(&video_id, &title, sent, total);
        let done = crate::sync::media::upload(
            &dav,
            &fingerprint,
            Path::new(&file_path),
            &report,
            keep_going,
        )
        .await?;
        remember_uploaded(db, &key, |set| {
            set.insert(fingerprint);
        })
        .await;
        if done {
            uploaded += 1;
        }
    }
    if keep_going() {
        if let Err(error) = collect_media_garbage(db, &dav, &present, &key).await {
            tracing::warn!(%error, "清理网盘上没人用的视频文件失败，下次再试");
        }
    }
    Ok(uploaded)
}

const SETTING_MEDIA_ORPHANS: &str = "remote_sync_media_orphans";
/// 网盘上的视频文件连续多久没有任何视频条目引用才删（另一台设备刚上传、条目还没同步过来时别误删）。
const MEDIA_ORPHAN_GRACE_MS: i64 = 7 * 24 * 3600 * 1000;

/// 删掉网盘上没有任何视频条目（含回收站里的）再引用的视频文件。只在这台设备最近一小时内
/// 同步成功过时做：本地库要是好几天没同步，就不知道别的设备新加了哪些视频。
async fn collect_media_garbage(
    db: &Db,
    dav: &WebDav,
    present: &std::collections::HashSet<String>,
    key: &str,
) -> AppResult<usize> {
    let now = chrono::Utc::now().timestamp_millis();
    let last_success: i64 = get_setting(db, SETTING_LAST_SUCCESS)
        .await?
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    if now - last_success > 3600 * 1000 {
        return Ok(0);
    }
    let referenced: std::collections::HashSet<String> =
        sqlx::query_scalar("SELECT content_fingerprint FROM videos WHERE content_fingerprint IS NOT NULL AND content_fingerprint<>''")
            .fetch_all(&db.pool)
            .await?
            .into_iter()
            .collect();
    let mut orphans: std::collections::BTreeMap<String, i64> =
        get_setting(db, SETTING_MEDIA_ORPHANS)
            .await?
            .and_then(|value| serde_json::from_str(&value).ok())
            .unwrap_or_default();
    let unreferenced = |name: &String| {
        name.len() == 64
            && name.bytes().all(|byte| byte.is_ascii_hexdigit())
            && !referenced.contains(name)
    };
    orphans.retain(|name, _| present.contains(name) && unreferenced(name));
    let mut removed = 0;
    for name in present.iter().filter(|name| unreferenced(name)) {
        let since = *orphans.entry(name.clone()).or_insert(now);
        if now - since >= MEDIA_ORPHAN_GRACE_MS {
            dav.delete(&format!("{}{name}/", crate::sync::media::MEDIA_DIR))
                .await?;
            orphans.remove(name);
            remember_uploaded(db, key, |set| {
                set.remove(name);
            })
            .await;
            removed += 1;
        }
    }
    set_setting(db, SETTING_MEDIA_ORPHANS, &serde_json::to_string(&orphans)?).await?;
    Ok(removed)
}

/// 已经确认在网盘上的视频（按网盘区分），省得每一轮都去问一遍清单。
///
/// 以前只记在内存里：每次启动应用（手机上切走再回来常常就是重新启动），上传任务都要把
/// 每个视频的清单重新 GET 一遍——一百个视频就是一百个请求，坚果云这类按次数限流的网盘
/// 一下就被打满。现在存进设置，启动时读回来。网盘上这个视频的文件夹不见了（被清理、换了网盘）
/// 时 `present` 里就没有它，照样会重新核对。
static UPLOADED: Mutex<Option<(String, std::collections::BTreeSet<String>)>> = Mutex::new(None);
const SETTING_MEDIA_UPLOADED: &str = "remote_sync_media_uploaded";

pub(crate) fn media_key(config: &RemoteConfig) -> String {
    format!("{}\0{}\0{}", config.url, config.folder, config.user)
}

/// 确认过的集合（只认同一个网盘的）；这个进程里还没读过就从设置里读。
pub(crate) async fn uploaded_set(db: &Db, key: &str) -> std::collections::BTreeSet<String> {
    if let Some((cached_key, set)) = UPLOADED.lock().unwrap().as_ref() {
        if cached_key == key {
            return set.clone();
        }
    }
    let stored: Option<(String, std::collections::BTreeSet<String>)> =
        get_setting(db, SETTING_MEDIA_UPLOADED)
            .await
            .ok()
            .flatten()
            .and_then(|value| serde_json::from_str(&value).ok());
    let set = stored
        .filter(|(stored_key, _)| stored_key == key)
        .map(|(_, set)| set)
        .unwrap_or_default();
    *UPLOADED.lock().unwrap() = Some((key.to_string(), set.clone()));
    set
}

pub(crate) async fn remember_uploaded(
    db: &Db,
    key: &str,
    change: impl FnOnce(&mut std::collections::BTreeSet<String>),
) {
    let mut set = uploaded_set(db, key).await;
    change(&mut set);
    *UPLOADED.lock().unwrap() = Some((key.to_string(), set.clone()));
    if let Ok(value) = serde_json::to_string(&(key, &set)) {
        let _ = set_setting(db, SETTING_MEDIA_UPLOADED, &value).await;
    }
}

/// 网盘上有没有这个视频的文件（有的话多大）。
pub async fn remote_media_size(
    db: &Db,
    config: &RemoteConfig,
    video_id: &str,
) -> AppResult<Option<u64>> {
    let fingerprint: Option<String> =
        sqlx::query_scalar("SELECT content_fingerprint FROM videos WHERE id=?")
            .bind(video_id)
            .fetch_optional(&db.pool)
            .await?
            .flatten();
    let Some(fingerprint) = fingerprint.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let dav = config.client()?;
    Ok(crate::sync::media::remote_manifest(&dav, &fingerprint)
        .await?
        .map(|manifest| manifest.size))
}

/// 把网盘上的视频下到本机，挂到这个视频条目上，返回文件路径。
pub async fn download_video(
    db: &Db,
    config: &RemoteConfig,
    video_root: &Path,
    video_id: &str,
    progress: &(dyn Fn(u64, u64) + Send + Sync),
) -> AppResult<PathBuf> {
    let (title, fingerprint): (String, Option<String>) = sqlx::query_as(
        "SELECT title, content_fingerprint FROM videos WHERE id=? AND deleted_at IS NULL",
    )
    .bind(video_id)
    .fetch_optional(&db.pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))?;
    let fingerprint = fingerprint
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            AppError::Other(
                "有这个视频文件的设备还没把它传到网盘（在那台设备上打开「上传视频文件」）".into(),
            )
        })?;
    if !crate::sync::is_safe_path_component(video_id) {
        return Err(AppError::Other(format!("视频 id 不合法：{video_id}")));
    }
    let dav = config.client()?;
    let target_dir = video_root.join(video_id);
    let path = crate::sync::media::download(
        &dav,
        &fingerprint,
        &target_dir,
        &crate::sync::media::safe_file_stem(&title),
        progress,
    )
    .await?;
    crate::device_backup::exclude(&path);
    // file_path 是本机的事，不在同步的字段里，改它不会外发。
    sqlx::query("UPDATE videos SET file_path=? WHERE id=?")
        .bind(path.to_string_lossy().as_ref())
        .bind(video_id)
        .execute(&db.pool)
        .await?;
    Ok(path)
}

// ---------------------------------------------------------------------------
// 后台调度

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RunState {
    pub running: bool,
    pub last_success_at: Option<i64>,
    pub last_error: Option<String>,
    pub last_report: Option<RunReport>,
}

/// 视频和课件图上传的进度（设置页显示）。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct MediaState {
    pub uploading: Option<MediaProgress>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct MediaProgress {
    /// 传的是视频文件还是课件图。
    pub kind: UploadKind,
    pub video_id: String,
    pub title: String,
    pub sent: u64,
    pub total: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum UploadKind {
    Video,
    Slides,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub video_id: String,
    pub received: u64,
    pub total: u64,
    pub done: bool,
    pub error: Option<String>,
}

struct Engine {
    app: tauri::AppHandle,
    db: Db,
    wake: tokio::sync::Notify,
    lock: tokio::sync::Mutex<()>,
    state: Mutex<RunState>,
    media_wake: tokio::sync::Notify,
    media_state: Mutex<MediaState>,
    downloading: Mutex<std::collections::HashSet<String>>,
}

static ENGINE: OnceLock<Arc<Engine>> = OnceLock::new();

/// 应用启动时调用一次。没开同步时后台线程只是定时看一眼设置。
pub fn init(app: tauri::AppHandle, db: Db) {
    let engine = ENGINE
        .get_or_init(|| {
            Arc::new(Engine {
                app,
                db,
                wake: tokio::sync::Notify::new(),
                lock: tokio::sync::Mutex::new(()),
                state: Mutex::new(RunState::default()),
                media_wake: tokio::sync::Notify::new(),
                media_state: Mutex::new(MediaState::default()),
                downloading: Mutex::new(std::collections::HashSet::new()),
            })
        })
        .clone();
    let media = engine.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(20)).await;
        loop {
            if media.upload_media_if_enabled().await {
                // 网盘限流了：先歇一阵，别接着撞。
                tokio::time::sleep(RATE_LIMIT_COOLDOWN).await;
            }
            tokio::select! {
                _ = media.media_wake.notified() => {}
                _ = tokio::time::sleep(MEDIA_INTERVAL) => {}
            }
        }
    });
    tauri::async_runtime::spawn(async move {
        engine.restore_state().await;
        // 启动后稍等一下再同步，别和启动时的其它工作抢。
        tokio::time::sleep(Duration::from_secs(8)).await;
        let mut interval = MIN_INTERVAL;
        loop {
            let result = engine.run_if_enabled().await;
            let finished = std::time::Instant::now();
            if matches!(&result, Err(error) if crate::sync::webdav::is_rate_limited(error)) {
                // 网盘限流了：歇一阵再来。这期间本机的改动、回到前台都不叫醒它（再撞只会被限得更久）；
                // 「立即同步」按钮不走这里，照常能用。
                interval = MAX_INTERVAL;
                tokio::time::sleep(RATE_LIMIT_COOLDOWN).await;
                continue;
            }
            let busy = match result {
                Ok(Some(report)) => report.pushed > 0 || report.pulled > 0 || report.applied > 0,
                // 没开同步、或者出错：照常放慢，别在出错时反复打服务器。
                _ => false,
            };
            interval = next_interval(interval, busy);
            // 这一轮之后出件箱里还剩多少（推失败、或者没开同步）：只有比这多了才算本机有新改动，
            // 免得断网时每分半钟就去撞一次服务器。
            let baseline = outbox::pending_count(&engine.db).await.unwrap_or(0);
            tokio::select! {
                _ = engine.wake.notified() => interval = MIN_INTERVAL,
                _ = tokio::time::sleep(interval) => {}
                _ = engine.local_change(baseline) => interval = MIN_INTERVAL,
            }
            // 两轮之间至少隔这么久：连着改东西、手机上来回切前后台时，不会一分钟打好几轮。
            if let Some(rest) = MIN_GAP.checked_sub(finished.elapsed()) {
                tokio::time::sleep(rest).await;
            }
        }
    });
}

/// 下一轮等多久：这一轮有东西进出就回到最短间隔，否则翻倍，封顶 30 分钟。
fn next_interval(current: Duration, busy: bool) -> Duration {
    if busy {
        MIN_INTERVAL
    } else {
        (current * 2).min(MAX_INTERVAL)
    }
}

/// 换了网盘（地址、文件夹或账号变了）：把「已经推过全量」「推到第几批」「读到对端第几批」
/// 这些按网盘算的进度清掉，下一轮像第一次开同步那样把本机已有的数据全部推到新网盘。
///
/// 以前这些标记是全局的：从坚果云换到 Nextcloud 以后，已有的课程、笔记、复习卡、字幕都不会再推，
/// 只有换完以后的改动过去；新设备连上新网盘看到的几乎是空的。
pub async fn forget_server_progress(db: &Db) -> AppResult<()> {
    sqlx::query("UPDATE sync_device_state SET bootstrap_complete=0 WHERE singleton=1")
        .execute(&db.pool)
        .await?;
    sqlx::query("DELETE FROM sync_remote_cursors")
        .execute(&db.pool)
        .await?;
    for key in [
        SETTING_CONTENT_SNAPSHOT,
        SETTING_COVER_SNAPSHOT,
        SETTING_SLIDES_SNAPSHOT,
        SETTING_NEXT_SEQ,
        SETTING_BASE_UPTO,
        SETTING_TIDY_PENDING,
    ] {
        set_setting(db, key, "").await?;
    }
    Ok(())
}

/// 让后台尽快同步一轮（回到前台、刚改完设置）。
pub fn nudge() {
    if let Some(engine) = ENGINE.get() {
        engine.wake.notify_one();
    }
}

/// 立刻同步一轮并等结果（「立即同步」按钮）。
pub async fn run_now() -> AppResult<RunReport> {
    let engine = ENGINE
        .get()
        .cloned()
        .ok_or_else(|| AppError::Other("同步还没准备好".into()))?;
    engine.run().await
}

/// 移除网盘上的另一台设备（设置页的「移除」）。和后台同步互斥，免得一边压缩一边读。
pub async fn retire_now(device_id: &str) -> AppResult<()> {
    let engine = ENGINE
        .get()
        .cloned()
        .ok_or_else(|| AppError::Other("同步还没准备好".into()))?;
    let _guard = engine.lock.lock().await;
    let config = saved_config(&engine.db)
        .await?
        .ok_or_else(|| AppError::Config("还没填网盘地址和账号".into()))?;
    retire_device(&engine.db, &config, device_id).await
}

pub fn media_state() -> MediaState {
    ENGINE
        .get()
        .map(|engine| engine.media_state.lock().unwrap().clone())
        .unwrap_or_default()
}

/// 关掉视频上传时置 false：正在传的那个视频传完当前这一块就停。
static UPLOAD_ALLOWED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

pub fn stop_media_upload() {
    UPLOAD_ALLOWED.store(false, std::sync::atomic::Ordering::SeqCst);
}

/// 关掉课件图上传时置 false：传完手上这一份就停。和视频各管各的，关一个不影响另一个。
static SLIDES_ALLOWED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

pub fn stop_slides_upload() {
    SLIDES_ALLOWED.store(false, std::sync::atomic::Ordering::SeqCst);
}

/// 设置改了（开 / 关视频上传）：上传任务马上看一眼。
pub fn nudge_media() {
    if let Some(engine) = ENGINE.get() {
        engine.media_wake.notify_one();
    }
}

/// 下载一个视频（设置页 / 播放器的「从网盘下载」）。进度走 DOWNLOAD_EVENT。
pub async fn download_now(video_id: &str) -> AppResult<PathBuf> {
    let engine = ENGINE
        .get()
        .cloned()
        .ok_or_else(|| AppError::Other("同步还没准备好".into()))?;
    if !engine
        .downloading
        .lock()
        .unwrap()
        .insert(video_id.to_string())
    {
        return Err(AppError::Other("这个视频正在下载".into()));
    }
    let result = engine.download(video_id).await;
    engine.downloading.lock().unwrap().remove(video_id);
    let event = DownloadProgress {
        video_id: video_id.to_string(),
        received: 0,
        total: 0,
        done: true,
        error: result.as_ref().err().map(|error| error.to_string()),
    };
    engine.app.emit(DOWNLOAD_EVENT, event).ok();
    result
}

pub fn state() -> RunState {
    ENGINE
        .get()
        .map(|engine| engine.state.lock().unwrap().clone())
        .unwrap_or_default()
}

impl Engine {
    async fn download(&self, video_id: &str) -> AppResult<PathBuf> {
        let config = saved_config(&self.db)
            .await?
            .ok_or_else(|| AppError::Config("还没填网盘地址和账号".into()))?;
        let app_data = self
            .app
            .path()
            .app_data_dir()
            .map_err(|error| AppError::Config(error.to_string()))?;
        let app = self.app.clone();
        let id = video_id.to_string();
        let report = move |received: u64, total: u64| {
            app.emit(
                DOWNLOAD_EVENT,
                DownloadProgress {
                    video_id: id.clone(),
                    received,
                    total,
                    done: false,
                    error: None,
                },
            )
            .ok();
        };
        download_video(
            &self.db,
            &config,
            &app_data.join("synced-videos"),
            video_id,
            &report,
        )
        .await
    }

    /// 上传一轮课件图和视频文件（各看各的开关）。返回这一轮是不是被网盘限流了。
    async fn upload_media_if_enabled(&self) -> bool {
        use std::sync::atomic::Ordering::SeqCst;
        if !is_enabled(&self.db).await.unwrap_or(false) {
            return false;
        }
        let on = |key: &'static str| async move {
            get_setting(&self.db, key).await.ok().flatten().as_deref() == Some("true")
        };
        let slides = on(crate::sync::slide_images::SETTING_UPLOAD_SLIDES).await;
        let videos = on(SETTING_UPLOAD_MEDIA).await;
        if !slides && !videos {
            return false;
        }
        let Ok(Some(config)) = saved_config(&self.db).await else {
            return false;
        };
        SLIDES_ALLOWED.store(true, SeqCst);
        UPLOAD_ALLOWED.store(true, SeqCst);
        let report = |kind: UploadKind, video_id: &str, title: &str, sent: u64, total: u64| {
            self.media_state.lock().unwrap().uploading = Some(MediaProgress {
                kind,
                video_id: video_id.into(),
                title: title.into(),
                sent,
                total,
            });
            self.app
                .emit(MEDIA_EVENT, self.media_state.lock().unwrap().clone())
                .ok();
        };
        let result = async {
            // 网盘开了加密、这台设备还没输同步密码：和数据同步一样，一个文件都不写。
            crate::sync::e2ee::gate(&self.db, &config.client()?).await?;
            // 课件图小、别的设备打开就要看，排在视频前面；它出了错不耽误视频（限流除外）。
            let mut failed = None;
            if slides {
                let report = |id: &str, title: &str, sent: u64, total: u64| {
                    report(UploadKind::Slides, id, title, sent, total)
                };
                let pass =
                    crate::sync::slide_images::upload_pass(&self.db, &config, &report, &|| {
                        SLIDES_ALLOWED.load(SeqCst)
                    });
                match pass.await {
                    Err(error) if crate::sync::webdav::is_rate_limited(&error) => {
                        return Err(error)
                    }
                    other => failed = other.err(),
                }
            }
            if videos {
                let report = |id: &str, title: &str, sent: u64, total: u64| {
                    report(UploadKind::Video, id, title, sent, total)
                };
                upload_pass(&self.db, &config, &report, &|| UPLOAD_ALLOWED.load(SeqCst)).await?;
            }
            failed.map_or(Ok(()), Err)
        }
        .await;
        {
            let mut state = self.media_state.lock().unwrap();
            state.uploading = None;
            state.last_error = result.as_ref().err().map(|error| error.to_string());
        }
        self.app
            .emit(MEDIA_EVENT, self.media_state.lock().unwrap().clone())
            .ok();
        matches!(&result, Err(error) if crate::sync::webdav::is_rate_limited(error))
    }

    async fn restore_state(&self) {
        let last_success_at = get_setting(&self.db, SETTING_LAST_SUCCESS)
            .await
            .ok()
            .flatten()
            .and_then(|v| v.parse().ok());
        let last_error = get_setting(&self.db, SETTING_LAST_ERROR)
            .await
            .ok()
            .flatten()
            .filter(|v| !v.is_empty());
        let mut state = self.state.lock().unwrap();
        state.last_success_at = last_success_at;
        state.last_error = last_error;
    }

    fn emit(&self) {
        let snapshot = self.state.lock().unwrap().clone();
        self.app.emit(STATUS_EVENT, snapshot).ok();
    }

    async fn run_if_enabled(&self) -> AppResult<Option<RunReport>> {
        if !is_enabled(&self.db).await? {
            return Ok(None);
        }
        self.run().await.map(Some)
    }

    /// 等到本机有新的待上传改动（只查本地出件箱，不发网络请求），再等半分钟把连着的几下改动攒一起。
    async fn local_change(&self, baseline: i64) {
        loop {
            tokio::time::sleep(LOCAL_CHECK).await;
            let enabled = is_enabled(&self.db).await.unwrap_or(false);
            if !enabled {
                continue;
            }
            // 电脑换了网络（家里 Wi‑Fi ↔ 公司、连上 / 断开 Tailscale）：地址马上写到网盘上，
            // 别让手机拿着旧地址等到下一轮同步（空闲时要半小时）。
            if lan_advert_outdated() {
                return;
            }
            if outbox::pending_count(&self.db).await.unwrap_or(0) > baseline {
                tokio::time::sleep(LOCAL_DEBOUNCE).await;
                return;
            }
        }
    }

    async fn run(&self) -> AppResult<RunReport> {
        let _guard = self.lock.lock().await;
        let config = saved_config(&self.db)
            .await?
            .ok_or_else(|| AppError::Config("还没填网盘地址和账号".into()))?;
        let app_data = self
            .app
            .path()
            .app_data_dir()
            .map_err(|error| AppError::Config(error.to_string()))?;
        let spool_root: PathBuf = app_data.join("sync");
        let video_root = app_data.join("synced-videos");
        self.state.lock().unwrap().running = true;
        self.emit();
        let result = run_once(&self.db, &config, &spool_root, &video_root).await;
        let now = chrono::Utc::now().timestamp_millis();
        {
            let mut state = self.state.lock().unwrap();
            state.running = false;
            match &result {
                Ok(report) => {
                    state.last_success_at = Some(now);
                    state.last_error = None;
                    state.last_report = Some(report.clone());
                }
                Err(error) => state.last_error = Some(error.to_string()),
            }
        }
        match &result {
            Ok(report) => {
                let _ = set_setting(&self.db, SETTING_LAST_SUCCESS, &now.to_string()).await;
                let _ = set_setting(&self.db, SETTING_LAST_ERROR, "").await;
                if report.llm_applied {
                    self.app
                        .emit(crate::sync::llm_config::APPLIED_EVENT, ())
                        .ok();
                }
                if report.applied > 0 {
                    self.app.emit(APPLIED_EVENT, report.applied).ok();
                }
                // 推了改动（可能有新导入的视频）才叫上传任务看一眼网盘；空闲的一轮不去列视频文件夹。
                if report.pushed > 0 {
                    self.media_wake.notify_one();
                }
                // 首次全量一轮传不完：接着传，不等下一个周期。
                if report.pending > 0 && report.pushed > 0 {
                    self.wake.notify_one();
                }
            }
            Err(error) => {
                tracing::warn!(%error, "网盘同步失败");
                let _ = set_setting(&self.db, SETTING_LAST_ERROR, &error.to_string()).await;
            }
        }
        self.emit();
        result
    }
}

#[cfg(test)]
pub(crate) mod test_server {
    //! 测试用的内存 WebDAV 服务器：只实现同步用到的 PROPFIND / MKCOL / PUT / GET。
    use std::collections::{BTreeMap, BTreeSet};
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[derive(Default)]
    pub struct Store {
        pub files: BTreeMap<String, Vec<u8>>,
        pub dirs: BTreeSet<String>,
        /// 服务器时钟相对真实时间的偏移（毫秒），用来测「时钟歪了」。
        pub clock_offset_ms: i64,
        /// 收到的请求（方法 + 路径），用来数一轮同步发了几个请求。
        pub requests: Vec<String>,
        /// 像 OpenList / 群晖那样：有几层不属于任何网盘，在那里写不了东西。
        pub mounts: Option<Mounts>,
    }

    /// 不能写的地方，和服务器怎么拒绝（照 OpenList 4.2 的答复）。
    #[derive(Default)]
    pub struct Mounts {
        /// 不带账号时报的名字；空 = 不报。
        pub realm: &'static str,
        /// 不属于任何网盘的层：建文件夹 405，写文件 404。
        pub outside: Vec<String>,
        /// 只读的网盘：建文件夹 405，写文件 403。
        pub read_only: Vec<String>,
        /// 登录过期的网盘：在里面做什么都是 500。
        pub broken: Vec<String>,
        /// 老 AList：上一级不在也回 405，不回 409。
        pub missing_parent_is_405: bool,
        /// 账号没有 WebDAV 写入权限：写什么都是 403。
        pub forbid_writes: bool,
    }

    /// 挂着几个网盘的服务器自己的规矩；None = 照普通服务器办。
    fn refuse(store: &Store, method: &str, path: &str) -> Option<&'static str> {
        let mounts = store.mounts.as_ref()?;
        if mounts.broken.iter().any(|drive| path.starts_with(drive)) {
            return Some("500 Internal Server Error");
        }
        if !matches!(method, "MKCOL" | "PUT") {
            return None;
        }
        if mounts.forbid_writes {
            return Some("403 Forbidden");
        }
        let parent = parent(path);
        let exists = store
            .dirs
            .contains(&format!("{}/", path.trim_end_matches('/')));
        let blocked = |places: &[String]| places.contains(&parent);
        match method {
            "MKCOL" if exists => None,
            "MKCOL" if blocked(&mounts.outside) || blocked(&mounts.read_only) => {
                Some("405 Method Not Allowed")
            }
            "MKCOL" if mounts.missing_parent_is_405 && !store.dirs.contains(&parent) => {
                Some("405 Method Not Allowed")
            }
            "PUT" if blocked(&mounts.outside) => Some("404 Not Found"),
            "PUT" if blocked(&mounts.read_only) => Some("403 Forbidden"),
            _ => None,
        }
    }

    pub async fn start() -> (String, Arc<Mutex<Store>>) {
        let store = Arc::new(Mutex::new(Store::default()));
        store.lock().unwrap().dirs.insert("/dav/".into());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let shared = store.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                let store = shared.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 65536];
                    let (head, body) = loop {
                        let n = socket.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        let Some(split) = buf.windows(4).position(|w| w == b"\r\n\r\n") else {
                            continue;
                        };
                        let head = String::from_utf8_lossy(&buf[..split]).to_string();
                        let length = head
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                            })
                            .unwrap_or(0);
                        if buf.len() >= split + 4 + length {
                            break (head, buf[split + 4..split + 4 + length].to_vec());
                        }
                    };
                    let mut parts = head.lines().next().unwrap_or("").split_whitespace();
                    let method = parts.next().unwrap_or("").to_string();
                    let path = parts.next().unwrap_or("").to_string();
                    let destination = head
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .starts_with("destination:")
                                .then(|| line[12..].trim().to_string())
                        })
                        .and_then(|url| reqwest::Url::parse(&url).ok())
                        .map(|url| url.path().to_string());
                    let signed_in = head
                        .lines()
                        .any(|line| line.to_ascii_lowercase().starts_with("authorization:"));
                    let (status, response_body) = {
                        let mut store = store.lock().unwrap();
                        store.requests.push(format!("{method} {path}"));
                        if !signed_in && store.mounts.as_ref().is_some_and(|m| !m.realm.is_empty())
                        {
                            ("401 Unauthorized", Vec::new())
                        } else if let Some(status) = refuse(&store, &method, &path) {
                            (status, Vec::new())
                        } else if method == "MOVE" {
                            match (store.files.remove(&path), destination) {
                                (Some(bytes), Some(to)) => {
                                    store.files.insert(to, bytes);
                                    ("201 Created", Vec::new())
                                }
                                _ => ("404 Not Found", Vec::new()),
                            }
                        } else {
                            handle(&mut store, &method, &path, body)
                        }
                    };
                    let offset = store.lock().unwrap().clock_offset_ms;
                    let date = (chrono::Utc::now() + chrono::Duration::milliseconds(offset))
                        .to_rfc2822()
                        .replace("+0000", "GMT");
                    let realm = store
                        .lock()
                        .unwrap()
                        .mounts
                        .as_ref()
                        .filter(|_| status.starts_with("401"))
                        .map(|mounts| {
                            format!("WWW-Authenticate: Basic realm=\"{}\"\r\n", mounts.realm)
                        })
                        .unwrap_or_default();
                    let response = format!(
                        "HTTP/1.1 {status}\r\nDate: {date}\r\n{realm}Content-Length: {}\r\nConnection: close\r\n\r\n",
                        response_body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                    let _ = socket.write_all(&response_body).await;
                });
            }
        });
        (format!("http://{addr}/dav/"), store)
    }

    fn parent(path: &str) -> String {
        let trimmed = path.trim_end_matches('/');
        match trimmed.rfind('/') {
            Some(index) => trimmed[..=index].to_string(),
            None => "/".into(),
        }
    }

    fn handle(
        store: &mut Store,
        method: &str,
        path: &str,
        body: Vec<u8>,
    ) -> (&'static str, Vec<u8>) {
        match method {
            "MKCOL" => {
                let dir = if path.ends_with('/') {
                    path.to_string()
                } else {
                    format!("{path}/")
                };
                if store.dirs.contains(&dir) {
                    ("405 Method Not Allowed", Vec::new())
                } else if !store.dirs.contains(&parent(&dir)) {
                    ("409 Conflict", Vec::new())
                } else {
                    store.dirs.insert(dir);
                    ("201 Created", Vec::new())
                }
            }
            "PUT" => {
                if !store.dirs.contains(&parent(path)) {
                    return ("409 Conflict", Vec::new());
                }
                store.files.insert(path.to_string(), body);
                ("201 Created", Vec::new())
            }
            "DELETE" => {
                let dir = if path.ends_with('/') {
                    path.to_string()
                } else {
                    format!("{path}/")
                };
                if store.files.remove(path).is_some() {
                    ("204 No Content", Vec::new())
                } else if store.dirs.contains(&dir) {
                    store.dirs.retain(|d| !d.starts_with(&dir));
                    store.files.retain(|f, _| !f.starts_with(&dir));
                    ("204 No Content", Vec::new())
                } else {
                    ("404 Not Found", Vec::new())
                }
            }
            "GET" => match store.files.get(path) {
                Some(bytes) => ("200 OK", bytes.clone()),
                None => ("404 Not Found", Vec::new()),
            },
            "PROPFIND" => {
                let dir = if path.ends_with('/') {
                    path.to_string()
                } else {
                    format!("{path}/")
                };
                if !store.dirs.contains(&dir) {
                    return ("404 Not Found", Vec::new());
                }
                let mut xml =
                    String::from(r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">"#);
                xml.push_str(&format!("<d:response><d:href>{dir}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>"));
                for child in store.dirs.iter().filter(|d| *d != &dir && parent(d) == dir) {
                    xml.push_str(&format!("<d:response><d:href>{child}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>"));
                }
                for (file, bytes) in store.files.iter().filter(|(f, _)| parent(f) == dir) {
                    xml.push_str(&format!("<d:response><d:href>{file}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>{}</d:getcontentlength></d:prop></d:propstat></d:response>", bytes.len()));
                }
                xml.push_str("</d:multistatus>");
                ("207 Multi-Status", xml.into_bytes())
            }
            _ => ("405 Method Not Allowed", Vec::new()),
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) struct Device {
        pub(crate) db: Db,
        pub(crate) dir: tempfile::TempDir,
    }

    impl Device {
        pub(crate) async fn new(name: &str) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let db = Db::connect_and_migrate(&dir.path().join(format!("{name}.db")))
                .await
                .unwrap();
            Self { db, dir }
        }

        pub(crate) async fn sync(&self, config: &RemoteConfig) -> AppResult<RunReport> {
            run_once(
                &self.db,
                config,
                &self.dir.path().join("sync"),
                &self.dir.path().join("synced-videos"),
            )
            .await
        }
    }

    pub(crate) fn config(url: &str) -> RemoteConfig {
        RemoteConfig {
            url: url.into(),
            folder: "学习/CoursePilot".into(),
            user: "u".into(),
            password: "p".into(),
            sealer: None,
        }
    }

    async fn progress(db: &Db, video_id: &str) -> Option<i64> {
        sqlx::query_scalar("SELECT position_ms FROM video_progress WHERE video_id=?")
            .bind(video_id)
            .fetch_optional(&db.pool)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn a_pc_and_a_phone_sync_courses_videos_and_progress_both_ways() {
        let (url, store) = test_server::start().await;
        let config = config(&url);
        let pc = Device::new("pc").await;
        let phone = Device::new("phone").await;

        // 电脑上已有的课程、视频和进度（开同步之前就有的）。
        let course = crate::commands::courses::create_course(
            &pc.db,
            "申论".into(),
            pc.dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let file = pc.dir.path().join("01.mp4");
        std::fs::write(&file, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&pc.db, &course.id, file, None)
            .await
            .unwrap();
        crate::commands::stats::save_video_progress(&pc.db, &video.id, 61_000, Some(600_000))
            .await
            .unwrap();

        let report = pc.sync(&config).await.unwrap();
        assert!(report.pushed >= 3, "{report:?}");
        assert_eq!(report.pending, 0);
        assert!(store
            .lock()
            .unwrap()
            .files
            .keys()
            .any(|path| path.contains("/batches/000000000001.json")));

        // 手机第一次同步：课程、视频条目（无媒体文件的占位）、进度都过来了。
        let report = phone.sync(&config).await.unwrap();
        assert!(report.applied >= 3, "{report:?}");
        let title: String = sqlx::query_scalar("SELECT title FROM videos WHERE id=?")
            .bind(&video.id)
            .fetch_one(&phone.db.pool)
            .await
            .unwrap();
        assert_eq!(title, video.title);
        let file_path: String = sqlx::query_scalar("SELECT file_path FROM videos WHERE id=?")
            .bind(&video.id)
            .fetch_one(&phone.db.pool)
            .await
            .unwrap();
        assert_eq!(file_path, "", "手机上没有这个视频文件，是占位");
        assert_eq!(progress(&phone.db, &video.id).await, Some(61_000));
        assert_eq!(known_devices(&phone.db).await.unwrap().len(), 1);

        // 手机上接着看，进度回到电脑。合并时不往回发（回声抑制），电脑那边也不重复收自己的。
        tokio::time::sleep(Duration::from_millis(5)).await;
        crate::commands::stats::save_video_progress(&phone.db, &video.id, 300_000, Some(600_000))
            .await
            .unwrap();
        let report = phone.sync(&config).await.unwrap();
        assert_eq!(report.pushed, 1, "{report:?}");
        pc.sync(&config).await.unwrap();
        assert_eq!(progress(&pc.db, &video.id).await, Some(300_000));

        // 再同步一轮什么都不变：没有新的推送，也没有重复的合并。
        let again = pc.sync(&config).await.unwrap();
        assert_eq!((again.pushed, again.pulled), (0, 0), "{again:?}");
        let again = phone.sync(&config).await.unwrap();
        assert_eq!((again.pushed, again.pulled), (0, 0), "{again:?}");
    }

    #[tokio::test]
    async fn two_devices_translating_one_video_into_different_languages_keep_both() {
        let (url, _store) = test_server::start().await;
        let config = config(&url);
        let pc = Device::new("pc").await;
        let phone = Device::new("phone").await;
        let course = crate::commands::courses::create_course(
            &pc.db,
            "英语听力".into(),
            pc.dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let file = pc.dir.path().join("01.mp4");
        std::fs::write(&file, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&pc.db, &course.id, file, None)
            .await
            .unwrap();
        for i in 0..2 {
            sqlx::query("INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text,words_json) VALUES (?,?,?,?,?,?)")
                .bind(&video.id).bind(i).bind(i * 1000).bind(i * 1000 + 900).bind(format!("line {i}")).bind(Some("[]"))
                .execute(&pc.db.pool).await.unwrap();
        }
        pc.sync(&config).await.unwrap();
        phone.sync(&config).await.unwrap();

        // 两边各自翻成不同语言，谁都还没同步。以前一个视频只有一条记录，后同步的一台会把另一台的整条盖掉。
        let translate = |db: Db, lang: &'static str, text: &'static str| {
            let id = video.id.clone();
            async move {
                for i in 0..2 {
                    sqlx::query("INSERT INTO transcript_translations(video_id,segment_idx,lang,source_text,text) VALUES (?,?,?,?,?)")
                        .bind(&id).bind(i).bind(lang).bind(format!("line {i}")).bind(format!("{text}{i}"))
                        .execute(&db.pool).await.unwrap();
                }
            }
        };
        translate(pc.db.clone(), "zh", "中文").await;
        translate(phone.db.clone(), "ja", "日本語").await;
        pc.sync(&config).await.unwrap();
        phone.sync(&config).await.unwrap();
        pc.sync(&config).await.unwrap();

        for device in [&pc, &phone] {
            for (lang, first) in [("zh", "中文0"), ("ja", "日本語0")] {
                let rows =
                    crate::pipeline::translate::current_translations(&device.db, &video.id, lang)
                        .await
                        .unwrap();
                assert_eq!(
                    rows.first().map(|row| row.text.as_str()),
                    Some(first),
                    "两种语言的译文两台设备上都在（{lang}）"
                );
            }
        }
    }

    #[tokio::test]
    async fn transcripts_and_generated_content_follow_the_video_to_the_phone() {
        let (url, _store) = test_server::start().await;
        let config = config(&url);
        let pc = Device::new("pc").await;
        let phone = Device::new("phone").await;
        let course = crate::commands::courses::create_course(
            &pc.db,
            "申论".into(),
            pc.dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let file = pc.dir.path().join("01.mp4");
        std::fs::write(&file, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&pc.db, &course.id, file, None)
            .await
            .unwrap();
        let exec = |sql: &'static str| {
            let db = pc.db.clone();
            let id = video.id.clone();
            async move {
                sqlx::query(sql).bind(id).execute(&db.pool).await.unwrap();
            }
        };
        for i in 0..3 {
            sqlx::query("INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text,words_json) VALUES (?,?,?,?,?,?)")
                .bind(&video.id).bind(i).bind(i * 1000).bind(i * 1000 + 900).bind(format!("第{i}句")).bind(Some("[]"))
                .execute(&pc.db.pool).await.unwrap();
        }
        // 电脑上把字幕翻成了中文（以前译文不同步，手机上只看得到原文）。
        for i in 0..3 {
            sqlx::query("INSERT INTO transcript_translations(video_id,segment_idx,lang,source_text,text) VALUES (?,?,'zh',?,?)")
                .bind(&video.id).bind(i).bind(format!("第{i}句")).bind(format!("译文{i}"))
                .execute(&pc.db.pool).await.unwrap();
        }
        exec("INSERT INTO summaries(video_id,content_md,generated_at) VALUES (?,'摘要 v1',1)")
            .await;
        exec("INSERT INTO chapters(video_id,title,summary,start_ms,end_ms,order_index) VALUES (?,'开头','引入',0,900,0)").await;
        exec("INSERT INTO quizzes(video_id,questions_json,generated_at) VALUES (?,'[1,2]',1)")
            .await;
        exec("INSERT INTO ai_artifact_sources(video_id,artifact,fingerprint,generated_at,model) VALUES (?,'summary','fp-1',1,'local:qwen3.5-4b')").await;
        sqlx::query("INSERT INTO concepts(id,course_id,name,created_at,explanation,aliases) VALUES ('k1',?,'概括题',1,'讲解','[\"总结题\"]')")
            .bind(&course.id).execute(&pc.db.pool).await.unwrap();
        sqlx::query(
            "INSERT INTO concept_occurrences(concept_id,video_id,start_ms) VALUES ('k1',?,1000)",
        )
        .bind(&video.id)
        .execute(&pc.db.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO concepts(id,course_id,name,created_at) VALUES ('k0',?,'审题',1)")
            .bind(&course.id)
            .execute(&pc.db.pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO concept_prerequisites(concept_id,prereq_id) VALUES ('k1','k0')")
            .execute(&pc.db.pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO concept_prerequisite_runs(course_id,ranked_at) VALUES (?,42)")
            .bind(&course.id)
            .execute(&pc.db.pool)
            .await
            .unwrap();

        pc.sync(&config).await.unwrap();
        let report = phone.sync(&config).await.unwrap();
        assert_eq!(report.parked, 0, "{report:?}");

        let segments: Vec<String> = sqlx::query_scalar(
            "SELECT text FROM transcripts WHERE video_id=? ORDER BY segment_idx",
        )
        .bind(&video.id)
        .fetch_all(&phone.db.pool)
        .await
        .unwrap();
        assert_eq!(segments, ["第0句", "第1句", "第2句"]);
        let translated =
            crate::pipeline::translate::current_translations(&phone.db, &video.id, "zh")
                .await
                .unwrap();
        assert_eq!(
            translated
                .into_iter()
                .map(|row| row.text)
                .collect::<Vec<_>>(),
            ["译文0", "译文1", "译文2"],
            "电脑上翻好的译文到了手机上，原文对得上就显示"
        );
        let summary: String =
            sqlx::query_scalar("SELECT content_md FROM summaries WHERE video_id=?")
                .bind(&video.id)
                .fetch_one(&phone.db.pool)
                .await
                .unwrap();
        assert_eq!(summary, "摘要 v1");
        let (fingerprint, model): (String, Option<String>) = sqlx::query_as(
            "SELECT fingerprint, model FROM ai_artifact_sources WHERE video_id=? AND artifact='summary'",
        )
        .bind(&video.id)
        .fetch_one(&phone.db.pool)
        .await
        .unwrap();
        assert_eq!(fingerprint, "fp-1", "过期判断靠的指纹一起过来");
        assert_eq!(
            model.as_deref(),
            Some("local:qwen3.5-4b"),
            "哪个模型写的也一起过来：在另一台设备上换了在线模型照样能提议重写"
        );
        let chapters: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM chapters WHERE video_id=?")
            .bind(&video.id)
            .fetch_one(&phone.db.pool)
            .await
            .unwrap();
        assert_eq!(chapters, 1);
        let quiz: String =
            sqlx::query_scalar("SELECT questions_json FROM quizzes WHERE video_id=?")
                .bind(&video.id)
                .fetch_one(&phone.db.pool)
                .await
                .unwrap();
        assert_eq!(quiz, "[1,2]");
        let aliases: String = sqlx::query_scalar("SELECT aliases FROM concepts WHERE id='k1'")
            .fetch_one(&phone.db.pool)
            .await
            .unwrap();
        assert_eq!(aliases, r#"["总结题"]"#, "知识点的别名一起过来");
        let edges: Vec<(String, String)> =
            sqlx::query_as("SELECT concept_id,prereq_id FROM concept_prerequisites")
                .fetch_all(&phone.db.pool)
                .await
                .unwrap();
        assert_eq!(
            edges,
            [("k1".to_string(), "k0".to_string())],
            "先修关系一起过来"
        );
        let ranked_at: i64 =
            sqlx::query_scalar("SELECT ranked_at FROM concept_prerequisite_runs WHERE course_id=?")
                .bind(&course.id)
                .fetch_one(&phone.db.pool)
                .await
                .unwrap();
        assert_eq!(ranked_at, 42);
        let occurrence: i64 = sqlx::query_scalar(
            "SELECT start_ms FROM concept_occurrences WHERE concept_id='k1' AND video_id=?",
        )
        .bind(&video.id)
        .fetch_one(&phone.db.pool)
        .await
        .unwrap();
        assert_eq!(occurrence, 1000, "知识点 id 不变，出处指向同一个视频");
        // 合并进来的内容不会再被当成本机改动发回去。
        assert_eq!(
            crate::sync::outbox::pending_count(&phone.db).await.unwrap(),
            0
        );
        // 字幕到了，这条视频在手机上就是「已处理」，不会被再排去识别一遍。
        let status: String = sqlx::query_scalar("SELECT processed_status FROM videos WHERE id=?")
            .bind(&video.id)
            .fetch_one(&phone.db.pool)
            .await
            .unwrap();
        assert_eq!(status, "done");

        // 手机上重新生成摘要，回到电脑；电脑那边的字幕不受影响。
        tokio::time::sleep(Duration::from_millis(5)).await;
        sqlx::query("UPDATE summaries SET content_md='摘要 v2', generated_at=2 WHERE video_id=?")
            .bind(&video.id)
            .execute(&phone.db.pool)
            .await
            .unwrap();
        phone.sync(&config).await.unwrap();
        pc.sync(&config).await.unwrap();
        let summary: String =
            sqlx::query_scalar("SELECT content_md FROM summaries WHERE video_id=?")
                .bind(&video.id)
                .fetch_one(&pc.db.pool)
                .await
                .unwrap();
        assert_eq!(summary, "摘要 v2");
        let segments: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM transcripts WHERE video_id=?")
            .bind(&video.id)
            .fetch_one(&pc.db.pool)
            .await
            .unwrap();
        assert_eq!(segments, 3);
    }

    #[tokio::test]
    async fn a_video_file_goes_up_from_the_pc_and_down_to_the_phone() {
        let (url, store) = test_server::start().await;
        let config = config(&url);
        let pc = Device::new("pc").await;
        let phone = Device::new("phone").await;
        let course = crate::commands::courses::create_course(
            &pc.db,
            "申论".into(),
            pc.dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let file = pc.dir.path().join("01 概括.mp4");
        let content: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(&file, &content).unwrap();
        let video = crate::commands::videos::add_local_video(&pc.db, &course.id, file, None)
            .await
            .unwrap();
        pc.sync(&config).await.unwrap();
        phone.sync(&config).await.unwrap();

        // 手机上还没有指纹（电脑没传过）：说清楚要先在电脑上传。
        let error = download_video(
            &phone.db,
            &config,
            &phone.dir.path().join("synced-videos"),
            &video.id,
            &|_, _| {},
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(error.contains("上传"), "{error}");

        let sent = std::sync::Mutex::new(Vec::new());
        let report =
            |_: &str, _: &str, done: u64, total: u64| sent.lock().unwrap().push((done, total));
        assert_eq!(
            upload_pass(&pc.db, &config, &report, &|| true)
                .await
                .unwrap(),
            1
        );
        assert_eq!(sent.lock().unwrap().last(), Some(&(300_000, 300_000)));
        assert!(store
            .lock()
            .unwrap()
            .files
            .keys()
            .any(|path| path.ends_with("/manifest.json")));
        assert!(
            !store
                .lock()
                .unwrap()
                .files
                .keys()
                .any(|path| path.ends_with(".uploading")),
            "临时名都改成了正式名"
        );
        // 再来一轮：已经在网盘上了，不重传。
        assert_eq!(
            upload_pass(&pc.db, &config, &report, &|| true)
                .await
                .unwrap(),
            0
        );
        // 重启应用（内存里的缓存没了）：确认过的视频记在设置里，不再逐个去 GET 清单——
        // 以前每次启动都要把每个视频问一遍，视频一多就被坚果云限流。
        *UPLOADED.lock().unwrap() = None;
        store.lock().unwrap().requests.clear();
        assert_eq!(
            upload_pass(&pc.db, &config, &report, &|| true)
                .await
                .unwrap(),
            0
        );
        let requests = store.lock().unwrap().requests.clone();
        assert!(
            requests.iter().all(|request| !request.starts_with("GET ")),
            "重启后不再逐个核对已上传的视频：{requests:?}"
        );

        // 指纹随视频条目同步到手机，手机按它下载。
        pc.sync(&config).await.unwrap();
        phone.sync(&config).await.unwrap();
        assert_eq!(
            remote_media_size(&phone.db, &config, &video.id)
                .await
                .unwrap(),
            Some(300_000)
        );
        let path = download_video(
            &phone.db,
            &config,
            &phone.dir.path().join("synced-videos"),
            &video.id,
            &|_, _| {},
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), content);
        assert_eq!(path.extension().and_then(|ext| ext.to_str()), Some("mp4"));
        let file_path: String = sqlx::query_scalar("SELECT file_path FROM videos WHERE id=?")
            .bind(&video.id)
            .fetch_one(&phone.db.pool)
            .await
            .unwrap();
        assert_eq!(file_path, path.to_string_lossy());
        // 挂上文件是本机的事，不往外发。
        assert_eq!(
            crate::sync::outbox::pending_count(&phone.db).await.unwrap(),
            0
        );
    }

    /// 局域网下载到的是电脑转好的 H.264 副本，视频条目里的指纹还是原片（AV1）的。
    /// 上传时要按文件本身算指纹，不能拿原片指纹把不一样的字节传上去。
    #[tokio::test]
    async fn a_lan_downloaded_copy_is_uploaded_under_its_own_fingerprint() {
        let (url, _store) = test_server::start().await;
        let config = config(&url);
        let phone = Device::new("phone").await;
        let course = crate::commands::courses::create_course(
            &phone.db,
            "c".into(),
            phone.dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let file = phone.dir.path().join("01.mp4");
        std::fs::write(&file, b"transcoded-h264-copy").unwrap();
        let video =
            crate::commands::videos::add_local_video(&phone.db, &course.id, file.clone(), None)
                .await
                .unwrap();
        let original = "f".repeat(64);
        sqlx::query("UPDATE videos SET content_fingerprint=? WHERE id=?")
            .bind(&original)
            .bind(&video.id)
            .execute(&phone.db.pool)
            .await
            .unwrap();
        // 先把同步目录建好（平时是正常同步建的），再单独跑上传。
        phone.sync(&config).await.unwrap();

        assert_eq!(
            upload_pass(&phone.db, &config, &|_, _, _, _| {}, &|| true)
                .await
                .unwrap(),
            1
        );
        let actual = crate::sync::media::quick_fingerprint(&file).unwrap();
        let dav = config.client().unwrap();
        assert_ne!(actual, original, "前提：副本和原片不是同一份");
        assert!(
            crate::sync::media::remote_manifest(&dav, &actual)
                .await
                .unwrap()
                .is_some(),
            "按文件真实的指纹传上去"
        );
        assert!(
            crate::sync::media::remote_manifest(&dav, &original)
                .await
                .unwrap()
                .is_none(),
            "没拿原片的指纹传不一样的字节"
        );
    }

    #[test]
    fn large_batches_are_split_into_files_under_the_size_limit() {
        let big = "字".repeat(3 * 1024 * 1024 / 3);
        let envelope = |id: &str| {
            SyncEnvelope::new(
                "Transcript".into(),
                id.into(),
                crate::sync::envelope::SyncOperation::Save,
                crate::sync::envelope::SyncVersion {
                    counter: 1,
                    device: "d".into(),
                },
                1,
                serde_json::json!({"segments": [[0, 0, 1, big]]}),
            )
        };
        let chunks =
            split_by_size(&[envelope("a"), envelope("b"), envelope("c"), envelope("d")]).unwrap();
        assert!(chunks.len() >= 2, "{}", chunks.len());
        assert_eq!(chunks.iter().map(Vec::len).sum::<usize>(), 4);
        for chunk in &chunks {
            assert!(
                serde_json::to_vec(chunk).unwrap().len() <= BATCH_MAX_BYTES + 3 * 1024 * 1024 + 64
            );
        }
    }

    #[test]
    fn idle_rounds_back_off_to_thirty_minutes_and_activity_resets_it() {
        let mut interval = MIN_INTERVAL;
        let mut seen = Vec::new();
        for _ in 0..6 {
            interval = next_interval(interval, false);
            seen.push(interval.as_secs() / 60);
        }
        assert_eq!(seen, [6, 12, 24, 30, 30, 30]);
        assert_eq!(next_interval(MAX_INTERVAL, true), MIN_INTERVAL);
    }

    #[tokio::test]
    async fn an_idle_round_only_lists_the_drive() {
        let (url, store) = test_server::start().await;
        let config = config(&url);
        let pc = Device::new("pc").await;
        let phone = Device::new("phone").await;
        crate::commands::courses::create_course(&pc.db, "a".into(), "/tmp".into())
            .await
            .unwrap();
        pc.sync(&config).await.unwrap();
        phone.sync(&config).await.unwrap();
        pc.sync(&config).await.unwrap();

        store.lock().unwrap().requests.clear();
        let report = pc.sync(&config).await.unwrap();
        assert_eq!((report.pushed, report.pulled), (0, 0));
        let requests = store.lock().unwrap().requests.clone();
        assert!(
            requests
                .iter()
                .all(|request| request.starts_with("PROPFIND")),
            "{requests:?}"
        );
        assert_eq!(
            requests.len(),
            2,
            "列设备 + 列另一台设备的批次：{requests:?}"
        );
    }

    #[tokio::test]
    async fn a_reinstalled_device_keeps_numbering_after_its_existing_batches() {
        let (url, store) = test_server::start().await;
        let config = config(&url);
        let device = Device::new("pc").await;
        crate::commands::courses::create_course(&device.db, "a".into(), "/tmp".into())
            .await
            .unwrap();
        device.sync(&config).await.unwrap();
        // 模拟重装：本地序号丢了。
        set_setting(&device.db, SETTING_NEXT_SEQ, "1")
            .await
            .unwrap();
        crate::commands::courses::create_course(&device.db, "b".into(), "/tmp".into())
            .await
            .unwrap();
        device.sync(&config).await.unwrap();
        let batches: Vec<String> = store
            .lock()
            .unwrap()
            .files
            .keys()
            .filter(|path| path.contains("/batches/"))
            .cloned()
            .collect();
        assert!(
            batches
                .iter()
                .any(|path| path.ends_with("000000000002.json")),
            "{batches:?}"
        );
        assert_eq!(batches.len(), 2, "没有覆盖已有的批次：{batches:?}");
    }

    fn remote_files(store: &Arc<Mutex<test_server::Store>>, device: &str) -> Vec<String> {
        store
            .lock()
            .unwrap()
            .files
            .keys()
            .filter_map(|path| {
                path.split_once(&format!("/devices/{device}/"))
                    .map(|(_, rest)| rest.to_string())
            })
            .collect()
    }

    #[tokio::test]
    async fn switching_to_another_drive_pushes_everything_there_again() {
        let (old_url, _old) = test_server::start().await;
        let (new_url, _new) = test_server::start().await;
        let pc = Device::new("pc").await;
        crate::commands::courses::create_course(&pc.db, "申论".into(), String::new())
            .await
            .unwrap();
        pc.sync(&config(&old_url)).await.unwrap();

        // 换到新网盘：清掉按网盘算的进度，再同步一轮，已有的课程也推过去。
        forget_server_progress(&pc.db).await.unwrap();
        pc.sync(&config(&new_url)).await.unwrap();
        let phone = Device::new("phone").await;
        phone.sync(&config(&new_url)).await.unwrap();
        assert_eq!(course_names(&phone.db).await, ["申论"]);
    }

    async fn course_names(db: &Db) -> Vec<String> {
        sqlx::query_scalar("SELECT name FROM courses WHERE deleted_at IS NULL ORDER BY name")
            .fetch_all(&db.pool)
            .await
            .unwrap()
    }

    async fn device_id(db: &Db) -> String {
        identity::ensure_sync_identity(db).await.unwrap().device_id
    }

    /// 测试里攒 3 批就压缩（正式是 100 批）。
    async fn push_rounds(device: &Device, config: &RemoteConfig, names: &[&str]) {
        for name in names {
            crate::commands::courses::create_course(&device.db, (*name).into(), "/tmp".into())
                .await
                .unwrap();
            device.sync(config).await.unwrap();
        }
    }

    #[tokio::test]
    async fn old_batches_are_folded_into_a_base_and_new_devices_still_get_everything() {
        let (url, store) = test_server::start().await;
        let config = config(&url);
        let pc = Device::new("pc").await;
        let phone = Device::new("phone").await;
        let pc_id = device_id(&pc.db).await;

        // 手机读过第一批，之后一直没同步。
        push_rounds(&pc, &config, &["a"]).await;
        phone.sync(&config).await.unwrap();
        push_rounds(&pc, &config, &["b", "c"]).await;
        // 又改了一次 a（和应用里改名一样，更新时间跟着变）：底稿里 a 只留最新的一份。
        tokio::time::sleep(Duration::from_millis(5)).await;
        sqlx::query("UPDATE courses SET name='a2', updated_at=? WHERE name='a'")
            .bind(chrono::Utc::now().timestamp_millis())
            .execute(&pc.db.pool)
            .await
            .unwrap();
        pc.sync(&config).await.unwrap();

        let files = remote_files(&store, &pc_id);
        assert!(
            files.iter().any(|f| f.starts_with("batches/base-")),
            "压缩出了底稿：{files:?}"
        );
        let remaining: Vec<u64> = files
            .iter()
            .filter_map(|f| compact::batch_seq(f.strip_prefix("batches/")?))
            .collect();
        assert_eq!(
            remaining,
            [4],
            "折进底稿（1~3）的批次删了，之后的那批留着：{files:?}"
        );
        let cached: Vec<String> = std::fs::read_dir(pc.dir.path().join("sync/own/batches"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            cached,
            ["000000000004.json"],
            "本地的批次副本也只留底稿之后的"
        );

        // 新设备：从底稿拿到全部。
        let tablet = Device::new("tablet").await;
        tablet.sync(&config).await.unwrap();
        assert_eq!(course_names(&tablet.db).await, ["a2", "b", "c"]);
        // 落后的手机：中间的批次没了，改读底稿。
        phone.sync(&config).await.unwrap();
        assert_eq!(course_names(&phone.db).await, ["a2", "b", "c"]);

        // 压缩之后接着推的批次，序号接在底稿后面；别的设备照常读。
        push_rounds(&pc, &config, &["d"]).await;
        set_setting(&pc.db, SETTING_NEXT_SEQ, "1").await.unwrap(); // 模拟重装：本地序号丢了
        push_rounds(&pc, &config, &["e"]).await;
        phone.sync(&config).await.unwrap();
        tablet.sync(&config).await.unwrap();
        assert_eq!(course_names(&phone.db).await, ["a2", "b", "c", "d", "e"]);
        assert_eq!(course_names(&tablet.db).await, ["a2", "b", "c", "d", "e"]);
    }

    #[tokio::test]
    async fn compacting_again_only_uploads_the_parts_that_changed() {
        let (url, store) = test_server::start().await;
        let config = config(&url);
        let pc = Device::new("pc").await;
        let pc_id = device_id(&pc.db).await;
        push_rounds(&pc, &config, &["a", "b", "c"]).await;
        let first: Vec<String> = remote_files(&store, &pc_id)
            .into_iter()
            .filter(|f| f.starts_with("base/"))
            .collect();
        assert!(!first.is_empty());

        store.lock().unwrap().requests.clear();
        push_rounds(&pc, &config, &["d", "e", "f"]).await;
        let puts: Vec<String> = store
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter_map(|request| {
                request
                    .strip_prefix("PUT ")?
                    .rsplit_once("/base/")
                    .map(|(_, name)| format!("base/{name}"))
            })
            .collect();
        assert!(!puts.is_empty(), "第二次压缩传了新的份");
        assert!(
            puts.iter().all(|part| !first.contains(part)),
            "网盘上已有的份不重传：{puts:?} vs {first:?}"
        );
        // 网盘上留下的份正好是最新清单里列的那些（不再引用的旧份删了）。
        let files = remote_files(&store, &pc_id);
        let manifest_path = files
            .iter()
            .filter(|f| f.starts_with("batches/base-"))
            .max()
            .unwrap()
            .clone();
        let manifest: compact::Manifest = serde_json::from_slice(
            &store
                .lock()
                .unwrap()
                .files
                .iter()
                .find(|(path, _)| path.ends_with(&manifest_path))
                .unwrap()
                .1
                .clone(),
        )
        .unwrap();
        let mut on_drive: Vec<String> = files
            .iter()
            .filter_map(|f| f.strip_prefix("base/").map(str::to_string))
            .collect();
        let mut listed = manifest.parts.clone();
        on_drive.sort();
        listed.sort();
        assert_eq!(on_drive, listed);
        let tablet = Device::new("tablet").await;
        tablet.sync(&config).await.unwrap();
        assert_eq!(
            course_names(&tablet.db).await,
            ["a", "b", "c", "d", "e", "f"]
        );
    }

    #[tokio::test]
    async fn a_retired_device_disappears_but_its_data_stays_and_it_can_come_back() {
        let (url, store) = test_server::start().await;
        let config = config(&url);
        let pc = Device::new("pc").await;
        let old_phone = Device::new("phone").await;
        let phone_id = device_id(&old_phone.db).await;
        push_rounds(&old_phone, &config, &["只在旧手机上建的课"]).await;
        pc.sync(&config).await.unwrap();
        assert_eq!(known_devices(&pc.db).await.unwrap().len(), 1);

        retire_device(&pc.db, &config, &phone_id).await.unwrap();
        assert!(known_devices(&pc.db).await.unwrap().is_empty());
        let files = remote_files(&store, &phone_id);
        assert!(!files.contains(&"device.json".to_string()), "{files:?}");
        assert!(
            files.iter().any(|f| f.starts_with("batches/base-")),
            "批次折进了底稿：{files:?}"
        );
        assert!(
            retire_device(&pc.db, &config, &device_id(&pc.db).await)
                .await
                .is_err(),
            "不能移除自己"
        );

        // 新设备照样拿到旧手机写过的数据，而且不把它列出来。
        let tablet = Device::new("tablet").await;
        tablet.sync(&config).await.unwrap();
        tablet.sync(&config).await.unwrap();
        assert_eq!(course_names(&tablet.db).await, ["只在旧手机上建的课"]);
        let listed: Vec<String> = known_devices(&tablet.db)
            .await
            .unwrap()
            .into_iter()
            .map(|d| d.device_id)
            .collect();
        assert!(!listed.contains(&phone_id), "{listed:?}");

        // 旧手机其实还在用：下次推送时摘掉标记，重新出现。
        push_rounds(&old_phone, &config, &["又一门"]).await;
        assert!(!remote_files(&store, &phone_id)
            .iter()
            .any(|f| f.ends_with(compact::RETIRED_MARKER)));
        pc.sync(&config).await.unwrap();
        let listed: Vec<String> = known_devices(&pc.db)
            .await
            .unwrap()
            .into_iter()
            .map(|d| d.device_id)
            .collect();
        assert_eq!(listed, [phone_id]);
        assert_eq!(course_names(&pc.db).await, ["又一门", "只在旧手机上建的课"]);
    }

    #[tokio::test]
    async fn video_files_nobody_references_are_removed_after_a_week() {
        let (url, store) = test_server::start().await;
        let config = config(&url);
        let pc = Device::new("pc").await;
        pc.sync(&config).await.unwrap();
        let dav = config.client().unwrap();
        let orphan = "a".repeat(64);
        let used = "b".repeat(64);
        for name in [&orphan, &used] {
            dav.ensure_dir(&format!("{}{name}/", crate::sync::media::MEDIA_DIR))
                .await
                .unwrap();
            dav.put(
                &format!("{}{name}/manifest.json", crate::sync::media::MEDIA_DIR),
                b"{}".to_vec(),
            )
            .await
            .unwrap();
        }
        let course = crate::commands::courses::create_course(&pc.db, "c".into(), "/tmp".into())
            .await
            .unwrap();
        let file = pc.dir.path().join("v.mp4");
        std::fs::write(&file, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&pc.db, &course.id, file, None)
            .await
            .unwrap();
        sqlx::query("UPDATE videos SET content_fingerprint=? WHERE id=?")
            .bind(&used)
            .bind(&video.id)
            .execute(&pc.db.pool)
            .await
            .unwrap();
        set_setting(
            &pc.db,
            SETTING_LAST_SUCCESS,
            &chrono::Utc::now().timestamp_millis().to_string(),
        )
        .await
        .unwrap();
        let present: std::collections::HashSet<String> = [orphan.clone(), used.clone()].into();
        let exists = |name: &str| {
            store
                .lock()
                .unwrap()
                .files
                .keys()
                .any(|path| path.contains(name))
        };

        // 第一次看到没人引用：只记下来，不删。
        assert_eq!(
            collect_media_garbage(&pc.db, &dav, &present, "test")
                .await
                .unwrap(),
            0
        );
        assert!(exists(&orphan));
        // 过了一周还是没人引用：删掉。有人引用的不动。
        let week_ago = chrono::Utc::now().timestamp_millis() - MEDIA_ORPHAN_GRACE_MS - 1;
        set_setting(
            &pc.db,
            SETTING_MEDIA_ORPHANS,
            &serde_json::json!({ orphan.clone(): week_ago }).to_string(),
        )
        .await
        .unwrap();
        assert_eq!(
            collect_media_garbage(&pc.db, &dav, &present, "test")
                .await
                .unwrap(),
            1
        );
        assert!(!exists(&orphan));
        assert!(exists(&used));

        // 本机很久没同步成功：不知道别的设备新加了什么，不删。
        set_setting(&pc.db, SETTING_LAST_SUCCESS, "0")
            .await
            .unwrap();
        sqlx::query("UPDATE videos SET content_fingerprint=NULL")
            .execute(&pc.db.pool)
            .await
            .unwrap();
        set_setting(
            &pc.db,
            SETTING_MEDIA_ORPHANS,
            &serde_json::json!({ used.clone(): week_ago }).to_string(),
        )
        .await
        .unwrap();
        assert_eq!(
            collect_media_garbage(&pc.db, &dav, &present, "test")
                .await
                .unwrap(),
            0
        );
        assert!(exists(&used));
    }

    #[tokio::test]
    async fn the_lan_address_is_published_only_when_it_changes_and_removed_when_sharing_stops() {
        let (url, store) = test_server::start().await;
        let config = config(&url);
        let pc = Device::new("pc").await;
        pc.sync(&config).await.unwrap();
        let pc_id = device_id(&pc.db).await;
        let dav = config.client().unwrap();
        let own_dir = format!("{DEVICES_DIR}{pc_id}/");
        let key = prepared_key(&config, &pc_id);
        let advert = crate::lan_share::Advert {
            addresses: vec!["192.168.1.5".into()],
            port: 47321,
            token: "t".repeat(64),
            cert_sha256: "c".repeat(64),
        };
        let lan_puts = || {
            store
                .lock()
                .unwrap()
                .requests
                .iter()
                .filter(|r| r.ends_with("/lan.json"))
                .count()
        };

        publish_lan(&dav, &own_dir, &key, Some(advert.clone())).await;
        assert!(remote_files(&store, &pc_id).contains(&"lan.json".to_string()));
        publish_lan(&dav, &own_dir, &key, Some(advert.clone())).await;
        assert_eq!(lan_puts(), 1, "没变就不再写");
        let moved = crate::lan_share::Advert {
            addresses: vec!["192.168.1.9".into()],
            ..advert
        };
        publish_lan(&dav, &own_dir, &key, Some(moved)).await;
        assert_eq!(lan_puts(), 2, "地址变了重写");
        publish_lan(&dav, &own_dir, &key, None).await;
        assert!(
            !remote_files(&store, &pc_id).contains(&"lan.json".to_string()),
            "关掉共享后删掉"
        );
    }

    #[tokio::test]
    async fn video_covers_follow_the_video_to_a_device_without_the_file() {
        let (url, _store) = test_server::start().await;
        let config = config(&url);
        let pc = Device::new("pc").await;
        let phone = Device::new("phone").await;
        let course = crate::commands::courses::create_course(
            &pc.db,
            "c".into(),
            pc.dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let mut videos = Vec::new();
        for name in ["01.mp4", "02.mp4"] {
            let file = pc.dir.path().join(name);
            std::fs::write(&file, b"x").unwrap();
            videos.push(
                crate::commands::videos::add_local_video(&pc.db, &course.id, file, None)
                    .await
                    .unwrap(),
            );
        }
        // 第一个视频开同步之前就截好了封面：首次同步补推。
        std::fs::write(
            std::path::Path::new(&videos[0].data_dir).join("cover.jpg"),
            b"cover-one",
        )
        .unwrap();
        pc.sync(&config).await.unwrap();
        // 第二个之后才截（首页显示到它时）：截出来就排进同步。
        std::fs::write(
            std::path::Path::new(&videos[1].data_dir).join("cover.jpg"),
            b"cover-two",
        )
        .unwrap();
        crate::sync::content::enqueue_cover(&pc.db, &videos[1].id)
            .await
            .unwrap();
        pc.sync(&config).await.unwrap();

        // 手机上没有文件也看得到封面。
        phone.sync(&config).await.unwrap();
        for (video, expected) in videos.iter().zip([b"cover-one".as_slice(), b"cover-two"]) {
            let bytes = crate::commands::videos::video_cover_bytes(&phone.db, &video.id)
                .await
                .unwrap();
            assert_eq!(bytes, expected);
        }
        // 收来的封面不再推回去；没有文件、也还没收到封面的视频直接说没有（不去跑 ffmpeg）。
        let again = phone.sync(&config).await.unwrap();
        assert_eq!(again.pushed, 0, "{again:?}");
        let file = pc.dir.path().join("03.mp4");
        std::fs::write(&file, b"x").unwrap();
        let third = crate::commands::videos::add_local_video(&pc.db, &course.id, file, None)
            .await
            .unwrap();
        pc.sync(&config).await.unwrap();
        phone.sync(&config).await.unwrap();
        assert!(
            crate::commands::videos::video_cover_bytes(&phone.db, &third.id)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn a_skewed_clock_stops_the_sync_with_an_explanation() {
        let (url, store) = test_server::start().await;
        store.lock().unwrap().clock_offset_ms = 20 * 60 * 1000;
        let device = Device::new("pc").await;
        let error = device.sync(&config(&url)).await.unwrap_err().to_string();
        assert!(error.contains("时钟"), "{error}");
        assert!(
            store.lock().unwrap().files.is_empty(),
            "时钟不对时什么都不写"
        );
    }

    fn sealed_config(url: &str, sealer: Option<Arc<crate::sync::crypt::Sealer>>) -> RemoteConfig {
        RemoteConfig {
            sealer,
            ..config(url)
        }
    }

    /// 网盘上除了密钥文件，有没有哪个文件里能直接读到这几个字。
    fn plaintext_visible(store: &Arc<Mutex<test_server::Store>>, needle: &str) -> Vec<String> {
        store
            .lock()
            .unwrap()
            .files
            .iter()
            .filter(|(path, bytes)| {
                !path.ends_with(crate::sync::crypt::KEY_FILE)
                    && bytes
                        .windows(needle.len())
                        .any(|window| window == needle.as_bytes())
            })
            .map(|(path, _)| path.clone())
            .collect()
    }

    #[tokio::test]
    async fn end_to_end_encryption_hides_everything_and_locks_out_devices_without_the_passphrase() {
        use crate::sync::e2ee;
        let (url, store) = test_server::start().await;
        let pc = Device::new("pc").await;
        let phone = Device::new("phone").await;
        let pc_id = identity::ensure_sync_identity(&pc.db)
            .await
            .unwrap()
            .device_id;
        let phone_id = identity::ensure_sync_identity(&phone.db)
            .await
            .unwrap()
            .device_id;

        // 开加密之前已经同步过：网盘上是明文。
        let course = crate::commands::courses::create_course(
            &pc.db,
            "申论".into(),
            pc.dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        pc.sync(&config(&url)).await.unwrap();
        assert!(!plaintext_visible(&store, "申论").is_empty());
        let old_plaintext_batch = store
            .lock()
            .unwrap()
            .files
            .iter()
            .find(|(path, _)| path.contains(&format!("/devices/{pc_id}/batches/0")))
            .map(|(_, bytes)| bytes.clone())
            .unwrap();

        // 太短的密码不收；开了以后不能再开一次。
        let dav = config(&url).client().unwrap();
        assert!(e2ee::enable(&pc.db, &dav, "short".into()).await.is_err());
        e2ee::enable(&pc.db, &dav, "correct horse battery".into())
            .await
            .unwrap();
        assert!(e2ee::enable(&pc.db, &dav, "another passphrase".into())
            .await
            .is_err());
        let pc_config = sealed_config(&url, e2ee::local_sealer(&pc.db).await.unwrap());

        // 电脑下一轮把自己文件夹里的旧明文全部重写成密文，设备信息标上 sealed。
        pc.sync(&pc_config).await.unwrap();
        assert!(e2ee::own_folder_sealed(&pc.db).await.unwrap());
        assert_eq!(plaintext_visible(&store, "申论"), Vec::<String>::new());
        assert_eq!(
            plaintext_visible(&store, "\"deviceId\""),
            Vec::<String>::new()
        );
        for (path, bytes) in store.lock().unwrap().files.iter() {
            if !path.ends_with(crate::sync::crypt::KEY_FILE) {
                assert!(crate::sync::crypt::is_sealed(bytes), "{path} 还是明文");
            }
        }
        let status = e2ee::status(&pc.db, &dav).await.unwrap();
        assert_eq!(status.remote, e2ee::RemoteState::On);
        assert!(status.unlocked && status.sealed && !status.mismatch);

        // 手机没输同步密码：整轮不同步，一个文件都不写。
        let error = phone.sync(&config(&url)).await.unwrap_err().to_string();
        assert!(error.contains("同步密码"), "{error}");
        assert!(remote_files(&store, &phone_id).is_empty());
        let status = e2ee::status(&phone.db, &dav).await.unwrap();
        assert!(!status.unlocked && status.remote == e2ee::RemoteState::On);

        // 输错不行；输对了解开，课程过来了。
        let wrong = e2ee::unlock(&phone.db, &dav, "wrong passphrase".into())
            .await
            .unwrap_err()
            .to_string();
        assert!(wrong.contains("同步密码不对"), "{wrong}");
        e2ee::unlock(&phone.db, &dav, "correct horse battery".into())
            .await
            .unwrap();
        let phone_config = sealed_config(&url, e2ee::local_sealer(&phone.db).await.unwrap());
        phone.sync(&phone_config).await.unwrap();
        let name: String = sqlx::query_scalar("SELECT name FROM courses WHERE id=?")
            .bind(&course.id)
            .fetch_one(&phone.db.pool)
            .await
            .unwrap();
        assert_eq!(name, "申论");

        // 手机写的也是密文，电脑收得到。
        let file = pc.dir.path().join("01.mp4");
        std::fs::write(&file, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&pc.db, &course.id, file, None)
            .await
            .unwrap();
        pc.sync(&pc_config).await.unwrap();
        phone.sync(&phone_config).await.unwrap();
        crate::commands::stats::save_video_progress(&phone.db, &video.id, 90_000, Some(600_000))
            .await
            .unwrap();
        phone.sync(&phone_config).await.unwrap();
        assert!(!remote_files(&store, &phone_id).is_empty());
        for (path, bytes) in store.lock().unwrap().files.iter() {
            if path.contains(&format!("/devices/{phone_id}/")) {
                assert!(crate::sync::crypt::is_sealed(bytes), "{path} 还是明文");
            }
        }
        pc.sync(&pc_config).await.unwrap();
        assert_eq!(progress(&pc.db, &video.id).await, Some(90_000));

        // 有人把一份明文批次塞进电脑的文件夹（冒充它）：手机不收，游标不往前走。
        let forged = format!("/devices/{pc_id}/batches/000000000099.json");
        let forged_path = {
            let store = store.lock().unwrap();
            let base = store
                .files
                .keys()
                .find(|path| path.contains(&format!("/devices/{pc_id}/device.json")))
                .unwrap()
                .split_once(&format!("/devices/{pc_id}/"))
                .unwrap()
                .0
                .to_string();
            format!("{base}{forged}")
        };
        store
            .lock()
            .unwrap()
            .files
            .insert(forged_path, old_plaintext_batch);
        phone.sync(&phone_config).await.unwrap();
        let cursor: String =
            sqlx::query_scalar("SELECT last_batch FROM sync_remote_cursors WHERE device_id=?")
                .bind(&pc_id)
                .fetch_one(&phone.db.pool)
                .await
                .unwrap();
        assert_ne!(cursor, "000000000099.json");

        // 改密码：要旧密码；改了以后已经解开的设备照常同步，新密码能解开、旧的不行。
        let changed = e2ee::change_passphrase(
            &pc.db,
            &dav,
            "not the passphrase".into(),
            "new passphrase here".into(),
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(changed.contains("现在的同步密码不对"), "{changed}");
        e2ee::change_passphrase(
            &pc.db,
            &dav,
            "correct horse battery".into(),
            "new passphrase here".into(),
        )
        .await
        .unwrap();
        phone.sync(&phone_config).await.unwrap();
        let tablet = Device::new("tablet").await;
        assert!(
            e2ee::unlock(&tablet.db, &dav, "correct horse battery".into())
                .await
                .is_err()
        );
        e2ee::unlock(&tablet.db, &dav, "new passphrase here".into())
            .await
            .unwrap();
        assert_eq!(
            e2ee::local_key(&tablet.db).await.unwrap(),
            e2ee::local_key(&pc.db).await.unwrap()
        );
    }

    #[tokio::test]
    async fn a_deleted_key_file_is_put_back_instead_of_silently_turning_encryption_off() {
        use crate::sync::e2ee;
        let (url, store) = test_server::start().await;
        let pc = Device::new("pc").await;
        let dav = config(&url).client().unwrap();
        e2ee::enable(&pc.db, &dav, "correct horse battery".into())
            .await
            .unwrap();
        let original = e2ee::read_remote(&dav).await.unwrap().unwrap();
        store
            .lock()
            .unwrap()
            .files
            .retain(|path, _| !path.ends_with(crate::sync::crypt::KEY_FILE));
        assert!(e2ee::read_remote(&dav).await.unwrap().is_none());
        // 状态里仍算开着；下一次核对把本机的副本放回去。
        let status = e2ee::status(&pc.db, &dav).await.unwrap();
        assert_eq!(status.remote, e2ee::RemoteState::On);
        e2ee::gate(&pc.db, &dav).await.unwrap();
        let restored = e2ee::read_remote(&dav).await.unwrap().unwrap();
        assert_eq!(restored.key_id, original.key_id);

        // 网盘上换成了另一把密钥（别处重新设置过）：本机的对不上，不同步。
        let other = Device::new("other").await;
        store
            .lock()
            .unwrap()
            .files
            .retain(|path, _| !path.ends_with(crate::sync::crypt::KEY_FILE));
        e2ee::enable(&other.db, &dav, "a different one".into())
            .await
            .unwrap();
        let error = e2ee::gate(&pc.db, &dav).await.unwrap_err().to_string();
        assert!(error.contains("不一样"), "{error}");
        assert!(e2ee::status(&pc.db, &dav).await.unwrap().mismatch);
    }

    #[tokio::test]
    async fn sealed_media_with_a_plaintext_chunk_swapped_in_is_refused() {
        use crate::sync::e2ee;
        let (url, store) = test_server::start().await;
        let pc = Device::new("pc").await;
        let dav = config(&url).client().unwrap();
        e2ee::enable(&pc.db, &dav, "correct horse battery".into())
            .await
            .unwrap();
        let dav = dav.with_sealer(e2ee::local_sealer(&pc.db).await.unwrap());
        let source = pc.dir.path().join("lecture.mp4");
        std::fs::write(&source, vec![7u8; 3000]).unwrap();
        let fingerprint = crate::sync::media::quick_fingerprint(&source).unwrap();
        crate::sync::media::upload_in_chunks(
            &dav,
            &fingerprint,
            &source,
            1024,
            &|_, _| {},
            &|| true,
        )
        .await
        .unwrap();
        assert!(plaintext_visible(&store, "\"chunkBytes\"").is_empty());
        let out = pc.dir.path().join("out");
        crate::sync::media::download(&dav, &fingerprint, &out, "a", &|_, _| {})
            .await
            .unwrap();

        // 中间那块换成同样长度的明文（指纹只看头尾，核对不出来）。
        {
            let mut store = store.lock().unwrap();
            let middle = store
                .files
                .keys()
                .find(|path| path.ends_with("000001.part"))
                .unwrap()
                .clone();
            store.files.insert(middle, vec![0u8; 1024]);
        }
        let error = crate::sync::media::download(&dav, &fingerprint, &out, "b", &|_, _| {})
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("没加密"), "{error}");
    }

    #[tokio::test]
    async fn the_connection_test_creates_the_folder_and_counts_devices() {
        let (url, _store) = test_server::start().await;
        let config = config(&url);
        assert_eq!(
            test_connection(&config).await.unwrap(),
            ConnectionReport::default()
        );
        Device::new("pc").await.sync(&config).await.unwrap();
        assert_eq!(test_connection(&config).await.unwrap().devices, 1);
    }

    #[tokio::test]
    async fn a_drive_that_expires_mid_run_is_explained_and_recovers() {
        let (url, store) = test_server::start().await;
        {
            let mut store = store.lock().unwrap();
            store.dirs.insert("/dav/baidu/".into());
            store.mounts = Some(test_server::Mounts {
                realm: "openlist",
                outside: vec!["/dav/".into()],
                ..Default::default()
            });
        }
        let mut config = config(&url);
        config.folder = "baidu/CoursePilot".into();
        let device = Device::new("pc").await;
        device.sync(&config).await.unwrap();

        let broken = |drives: Vec<String>| {
            store.lock().unwrap().mounts.as_mut().unwrap().broken = drives;
        };
        broken(vec!["/dav/baidu/".into()]);
        let error = device.sync(&config).await.unwrap_err().to_string();
        assert!(error.contains("登录过期"), "{error}");

        // 重新登录之后接着同步；中间文件夹被删过也会重新建。
        broken(Vec::new());
        store
            .lock()
            .unwrap()
            .dirs
            .retain(|dir| !dir.starts_with("/dav/baidu/CoursePilot/"));
        device.sync(&config).await.unwrap();
        assert!(store
            .lock()
            .unwrap()
            .dirs
            .contains("/dav/baidu/CoursePilot/sync-v1/devices/"));
    }

    #[tokio::test]
    async fn a_folder_outside_every_mounted_drive_is_reported_with_the_choices() {
        let (url, store) = test_server::start().await;
        {
            let mut store = store.lock().unwrap();
            store.dirs.insert("/dav/baidu/".into());
            store.dirs.insert("/dav/ali/".into());
            store.mounts = Some(test_server::Mounts {
                realm: "openlist",
                outside: vec!["/dav/".into()],
                ..Default::default()
            });
        }
        let mut config = config(&url);
        config.folder = DEFAULT_FOLDER.into();
        assert_eq!(
            test_connection(&config).await.unwrap().drives,
            ["ali", "baidu"]
        );
        // 没测就开了同步：同步那一轮也说得清楚，而且一份文件都没写。
        let device = Device::new("pc").await;
        let error = device.sync(&config).await.unwrap_err().to_string();
        assert!(error.contains("没有放进任何一个网盘"), "{error}");
        assert!(store.lock().unwrap().files.is_empty());

        // 选了一个，数据就都在那个网盘里，另一个原封不动。
        config.folder = "baidu/CoursePilot".into();
        device.sync(&config).await.unwrap();
        let store = store.lock().unwrap();
        assert!(!store.files.is_empty());
        assert!(store
            .files
            .keys()
            .all(|path| path.starts_with("/dav/baidu/CoursePilot/")));
    }
}
