//! 后台下载队列：用户关掉导入弹窗、切换页面后下载继续跑。
//!
//! 单次 `cmd_import_bilibili` 是「前台下载」——进度只发到某个 request_id、结果由弹窗
//! 等待。这里把下载改成后端持有的任务：入队立刻返回快照，进度推全局事件
//! `download:update`，队列页与课程列表据此显示。任务只活在本进程里：退出应用即中断
//! （暂存目录会在下次入队时留给用户手动清理，不做跨重启续传）。

use crate::commands::courses::AppState;
use crate::commands::videos::{get_video, Video};
use crate::error::{AppError, AppResult};
use crate::pipeline::download::{DownloadEvent, DOWNLOAD_CANCELED_MESSAGE};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::Semaphore;
use uuid::Uuid;

/// 同时下几个。B 站单条链路不稳，2 个是速度与稳定性的折中。
const MAX_CONCURRENT: usize = 2;
/// 一批下完后同时跑几条处理流水线。每条都要抽音频、语音识别、调大模型，
/// 一口气全起会把机器和模型接口的限流一起打满。
const BATCH_PROCESS_CONCURRENCY: usize = 2;
/// 等前面的流水线跑完时多久看一次。
const BATCH_PROCESS_POLL: std::time::Duration = std::time::Duration::from_secs(2);
pub const EVENT_UPDATE: &str = "download:update";
pub const EVENT_BATCH_DONE: &str = "download:batch-done";
/// 批量下完后排着的视频轮到、起了流水线：前端据此刷新处理队列（这时 batch-done 早就发过了）。
pub const EVENT_PROCESSING_STARTED: &str = "download:processing-started";

/// 下载任务 `status` 的取值（只用来生成前端类型）。
#[cfg(test)]
#[derive(ts_rs::TS, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub enum DownloadStatus {
    Queued,
    Downloading,
    Merging,
    /// 已下完，正在挪进课程目录、写库；这一段不能取消。
    Importing,
    Done,
    Failed,
    Canceled,
}

/// 下载任务 `subtitle` 的取值（只用来生成前端类型）。
#[cfg(test)]
#[derive(ts_rs::TS, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub enum DownloadSubtitleState {
    Fetching,
    Waiting,
    Skipped,
    RateLimited,
    Failed,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct DownloadJob {
    pub id: String,
    pub batch_id: String,
    pub course_id: String,
    /// 下完放进课程的哪个文件夹（None = 根目录），占位卡也画在那一层。
    pub folder_id: Option<String>,
    pub url: String,
    pub title: String,
    /// queued | downloading | merging | importing | done | failed | canceled
    ///
    /// importing：文件已下完，正在挪进课程目录、写库。这一段不能取消。
    #[cfg_attr(test, ts(as = "DownloadStatus"))]
    pub status: String,
    pub downloaded: u64,
    pub total: Option<u64>,
    /// 字节/秒
    pub speed: Option<f64>,
    /// 剩余秒数
    pub eta: Option<u64>,
    /// 视频流中途断开、正在降到这一档清晰度重下；正常进度时为空。
    /// 只给数字，提示文案由前端按界面语言写。
    pub retry_height: Option<u32>,
    /// 字幕这一步（视频下完后单独下）：fetching 正在下 | waiting 被限流、等着重试 |
    /// skipped 这一集没有该语言的字幕 | rateLimited 一直被限流、放弃了 |
    /// failed 别的原因没下成。后三种都改用语音识别。
    #[cfg_attr(test, ts(as = "Option<DownloadSubtitleState>"))]
    pub subtitle: Option<String>,
    /// waiting 时还要等几秒。
    pub subtitle_wait: Option<u64>,
    pub error: Option<String>,
    pub video_id: Option<String>,
    /// 第几次尝试；断流降档重下时 +1，前端据此重置进度条。
    pub attempt: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
// 只由前端传进来：缺省的字段前端可以不传。
#[cfg_attr(test, derive(ts_rs::TS), ts(export, optional_fields = nullable))]
pub struct DownloadRequest {
    pub url: String,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<String>", optional))]
    pub title: String,
    pub max_height: Option<u32>,
    pub sub_lang: Option<String>,
    pub subtitle_autocorrect: Option<bool>,
    /// 小鹅通等需要防盗链的站点：用户从浏览器复制的 Cookie / Referer。
    #[serde(default)]
    pub headers: Option<crate::pipeline::xiaoe::RequestHeaders>,
    /// 小鹅通 HLS：key 可能与 userId 逐字节 XOR。
    #[serde(default)]
    pub user_id: Option<String>,
    /// 这一集下完后是否自动跑流水线。不给（None）就按设置「导入后立刻处理」；
    /// 订阅、助手这类自己决定要不要处理的调用方给明确的值。
    #[serde(default)]
    pub auto_process: Option<bool>,
    pub import_stages: Option<crate::pipeline::import_stages::ImportStages>,
    /// 只取 B 站字幕、不下载视频：建一讲「在线看」的（见 `commands::online_lecture`）。
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub subtitle_only: bool,
    /// 下完放进课程的哪个文件夹（点「导入」时所在的那个）；不给就放课程根目录。
    #[serde(default)]
    pub folder_id: Option<String>,
}

/// 设置「导入后立刻处理」：导入视频后马上跑流水线。没设置过算开。
pub async fn auto_process_imports(db: &crate::db::Db) -> bool {
    crate::commands::settings::get_setting(db, "auto_process_imports")
        .await
        .ok()
        .flatten()
        .is_none_or(|value| value != "false")
}

#[derive(Clone)]
struct JobSpec {
    staging: PathBuf,
    /// 用户（或助手）给的标题，没给就是空串。队列里显示的标题没给时会用（打码的）链接充数，
    /// 不能拿它当文件名：下载器见到空标题才会从链接里挑一段像样的名字。
    requested_title: String,
    max_height: Option<u32>,
    sub_lang: Option<String>,
    subtitle_autocorrect: Option<bool>,
    headers: Option<crate::pipeline::xiaoe::RequestHeaders>,
    user_id: Option<String>,
    auto_process: bool,
    import_stages: Option<crate::pipeline::import_stages::ImportStages>,
    subtitle_only: bool,
    /// 另外把进度推到这个事件名（助手导入这类自己等结果的调用方）。
    progress_event: Option<String>,
}

#[derive(Default)]
struct Inner {
    jobs: HashMap<String, DownloadJob>,
    specs: HashMap<String, JobSpec>,
    /// 展示顺序（先入队的在前）。
    order: Vec<String>,
    tasks: HashMap<String, tauri::async_runtime::JoinHandle<()>>,
    batches: HashMap<String, Vec<String>>,
    /// 等着某个任务结果的调用方（订阅、助手导入）：任务结束时收到视频 id 或错误。
    waiters: HashMap<String, tokio::sync::oneshot::Sender<Result<String, String>>>,
}

pub struct DownloadQueue {
    inner: Mutex<Inner>,
    semaphore: Arc<Semaphore>,
    /// 「全部取消」的代次：每按一次 +1。下完后排着等处理的视频据此知道用户已经
    /// 不想要了，不再起流水线。
    cancel_epoch: AtomicU64,
}

impl Default for DownloadQueue {
    fn default() -> Self {
        Self {
            inner: Mutex::new(Inner::default()),
            semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT)),
            cancel_epoch: AtomicU64::new(0),
        }
    }
}

fn is_terminal(status: &str) -> bool {
    matches!(status, "done" | "failed" | "canceled")
}

fn is_mobile_os() -> bool {
    matches!(std::env::consts::OS, "android" | "ios")
}

fn emit_job(app: &AppHandle, job: &DownloadJob) {
    let _ = app.emit(EVENT_UPDATE, job);
}

impl DownloadQueue {
    /// 当前队列快照。已完成的从界面上立刻消失（视频行马上由真实视频接管），
    /// 已取消的也不再展示；失败的留着让用户看到原因。
    pub(crate) fn snapshot(&self) -> Vec<DownloadJob> {
        let inner = self.inner.lock().unwrap();
        inner
            .order
            .iter()
            .filter_map(|id| inner.jobs.get(id))
            .filter(|job| job.status != "done" && job.status != "canceled")
            .cloned()
            .collect()
    }

    /// 把 yt-dlp 的事件折进任务。返回更新后的快照，供调用方推给前端。
    fn apply_event(&self, id: &str, event: DownloadEvent) -> Option<DownloadJob> {
        let mut inner = self.inner.lock().unwrap();
        let job = inner.jobs.get_mut(id)?;
        // 取消后子进程被杀前可能还吐出几行进度，别把任务改回「下载中」。
        if job.status == "canceled" {
            return None;
        }
        match event {
            DownloadEvent::Progress {
                downloaded,
                total,
                speed,
                eta,
            } => {
                job.status = "downloading".into();
                job.downloaded = downloaded;
                job.total = total;
                job.speed = speed;
                job.eta = eta;
                job.retry_height = None;
            }
            DownloadEvent::Merging => {
                job.status = "merging".into();
                job.downloaded = job.total.unwrap_or(job.downloaded);
                job.speed = None;
                job.eta = None;
                job.retry_height = None;
            }
            DownloadEvent::Retrying { max_height } => {
                // 这是一次全新的尝试（换低一档清晰度重下），进度归零。
                job.attempt += 1;
                job.status = "downloading".into();
                job.downloaded = 0;
                job.total = None;
                job.speed = None;
                job.eta = None;
                job.retry_height = Some(max_height);
                job.subtitle = None;
                job.subtitle_wait = None;
            }
            DownloadEvent::Subtitles => {
                // 视频已经下完：单文件下载（不经过合并）最后一次进度可能停在 97%，补满。
                if let Some(total) = job.total.filter(|total| *total > 0) {
                    job.downloaded = total;
                }
                job.speed = None;
                job.eta = None;
                job.subtitle = Some("fetching".into());
                job.subtitle_wait = None;
            }
            DownloadEvent::SubtitlesWaiting { seconds } => {
                job.subtitle = Some("waiting".into());
                job.subtitle_wait = Some(seconds);
            }
            DownloadEvent::SubtitlesSkipped {
                rate_limited,
                failed,
            } => {
                let state = if rate_limited {
                    "rateLimited"
                } else if failed {
                    "failed"
                } else {
                    "skipped"
                };
                job.subtitle = Some(state.into());
                job.subtitle_wait = None;
            }
        }
        Some(job.clone())
    }

    /// 下完、入库之前：任务没被取消就转入 importing 并返回 true，此后取消是空操作；
    /// 已被取消则返回 false，下载方据此放弃入库。和取消在同一把锁下判定，两边不会
    /// 各自以为自己赢了。
    fn begin_import(&self, id: &str) -> Option<DownloadJob> {
        let mut inner = self.inner.lock().unwrap();
        let job = inner.jobs.get_mut(id)?;
        if job.status == "canceled" {
            return None;
        }
        job.status = "importing".into();
        job.downloaded = job.total.unwrap_or(job.downloaded);
        job.speed = None;
        job.eta = None;
        job.retry_height = None;
        Some(job.clone())
    }

    /// 把一批请求登记成排队中的任务（同一批共用一个 batch_id），返回快照。
    fn register(
        &self,
        course_id: &str,
        root: &std::path::Path,
        items: Vec<(DownloadRequest, Option<String>)>,
    ) -> Vec<DownloadJob> {
        let batch_id = Uuid::new_v4().to_string();
        let mut inner = self.inner.lock().unwrap();
        let mut created = Vec::new();
        for (item, progress_event) in items {
            let id = Uuid::new_v4().to_string();
            let staging = root.join(".courseai-import").join(&id);
            let title = if item.title.trim().is_empty() {
                // 小鹅通直链带签名，别把整条 URL 显示在队列里。
                if crate::pipeline::xiaoe::is_xiaoe_url(&item.url) {
                    crate::pipeline::xiaoe::redacted_url(&item.url)
                } else {
                    item.url.clone()
                }
            } else {
                item.title.trim().to_string()
            };
            let job = DownloadJob {
                id: id.clone(),
                batch_id: batch_id.clone(),
                course_id: course_id.to_string(),
                folder_id: item.folder_id,
                url: item.url,
                title,
                status: "queued".into(),
                downloaded: 0,
                total: None,
                speed: None,
                eta: None,
                retry_height: None,
                subtitle: None,
                subtitle_wait: None,
                error: None,
                video_id: None,
                attempt: 1,
            };
            inner.jobs.insert(id.clone(), job.clone());
            inner.specs.insert(
                id.clone(),
                JobSpec {
                    staging,
                    requested_title: item.title.trim().to_string(),
                    max_height: item.max_height,
                    sub_lang: item.sub_lang,
                    subtitle_autocorrect: item.subtitle_autocorrect,
                    headers: item.headers,
                    user_id: item.user_id,
                    auto_process: item.auto_process.unwrap_or(false),
                    import_stages: item.import_stages,
                    subtitle_only: item.subtitle_only,
                    progress_event,
                },
            );
            inner.order.push(id.clone());
            inner
                .batches
                .entry(batch_id.clone())
                .or_default()
                .push(id.clone());
            created.push(job);
        }
        created
    }

    /// 把一个失败的任务重新排进队列（换成单独一批：原来那批早已结束、清掉了）。
    /// 下完后是否自动处理沿用原来的设置。不是失败状态的返回 None。
    fn requeue_failed(&self, id: &str) -> Option<DownloadJob> {
        let mut inner = self.inner.lock().unwrap();
        let job = inner.jobs.get_mut(id)?;
        if job.status != "failed" {
            return None;
        }
        let batch_id = Uuid::new_v4().to_string();
        job.batch_id = batch_id.clone();
        job.status = "queued".into();
        job.error = None;
        job.downloaded = 0;
        job.total = None;
        job.speed = None;
        job.eta = None;
        job.retry_height = None;
        job.attempt += 1;
        let snapshot = job.clone();
        inner.batches.insert(batch_id, vec![id.to_string()]);
        Some(snapshot)
    }

    /// 任务已结束时，把结果交给等着它的调用方（见 `download_and_wait`）。
    fn settle_waiter(&self, id: &str) {
        let mut inner = self.inner.lock().unwrap();
        let outcome = match inner.jobs.get(id) {
            Some(job) if job.status == "done" => job
                .video_id
                .clone()
                .ok_or_else(|| "下载完成但没有登记到视频".to_string()),
            Some(job) if job.status == "failed" => {
                Err(job.error.clone().unwrap_or_else(|| "下载失败".into()))
            }
            Some(job) if job.status == "canceled" => Err(DOWNLOAD_CANCELED_MESSAGE.into()),
            _ => return,
        };
        if let Some(waiter) = inner.waiters.remove(id) {
            let _ = waiter.send(outcome);
        }
    }

    /// 把一个任务标成已取消，交回它的后台任务句柄与暂存目录供调用方收拾。
    /// 已结束的、以及正在入库的（中途中止会留下只登记了一半的视频）返回 None。
    #[allow(clippy::type_complexity)]
    fn mark_canceled(
        &self,
        id: &str,
    ) -> Option<(
        DownloadJob,
        Option<tauri::async_runtime::JoinHandle<()>>,
        Option<PathBuf>,
    )> {
        let mut inner = self.inner.lock().unwrap();
        let job = inner.jobs.get_mut(id)?;
        if is_terminal(&job.status) || job.status == "importing" {
            return None;
        }
        job.status = "canceled".into();
        job.retry_height = None;
        job.speed = None;
        job.eta = None;
        let snapshot = job.clone();
        let handle = inner.tasks.remove(id);
        let staging = inner.specs.get(id).map(|spec| spec.staging.clone());
        Some((snapshot, handle, staging))
    }

    fn set_status(
        &self,
        id: &str,
        status: &str,
        error: Option<String>,
        video_id: Option<String>,
    ) -> Option<DownloadJob> {
        let mut inner = self.inner.lock().unwrap();
        let job = inner.jobs.get_mut(id)?;
        // 已取消的任务不能被事后的「完成 / 失败」改回来（取消与任务收尾可能同时发生）。
        if job.status == "canceled" {
            return None;
        }
        job.status = status.into();
        if status == "done" {
            job.downloaded = job.total.unwrap_or(job.downloaded);
            job.speed = None;
            job.eta = None;
            job.retry_height = None;
        }
        job.error = error;
        job.video_id = video_id;
        Some(job.clone())
    }
}

fn cleanup_staging(staging: PathBuf) {
    tauri::async_runtime::spawn(async move {
        // abort 之后子进程才被 kill；留一点时间让 yt-dlp 把手上的句柄放掉。
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        for _ in 0..5 {
            if std::fs::remove_dir_all(&staging).is_ok() || !staging.exists() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    });
}

async fn run_job(app: AppHandle, job_id: String) {
    // 排队等待配额：状态保持 queued，用户在队列页能看到「排队中」。
    let semaphore = app.state::<DownloadQueue>().semaphore.clone();
    let Ok(_permit) = semaphore.acquire().await else {
        return;
    };
    let (job, spec) = {
        let queue = app.state::<DownloadQueue>();
        let inner = queue.inner.lock().unwrap();
        (
            inner.jobs.get(&job_id).cloned(),
            inner.specs.get(&job_id).cloned(),
        )
    };
    // 排队期间被取消/移除。
    let (Some(job), Some(spec)) = (job, spec) else {
        return;
    };
    if job.status != "queued" {
        return;
    }
    let _keep_alive =
        crate::keep_alive::hold(crate::keep_alive::Kind::Download, &job_id, &job.title);

    if let Some(updated) =
        app.state::<DownloadQueue>()
            .set_status(&job_id, "downloading", None, None)
    {
        emit_job(&app, &updated);
    }

    let state = app.state::<AppState>();
    let progress_app = app.clone();
    let progress_id = job_id.clone();
    let progress_event = spec.progress_event.clone();
    let on_event = move |event: DownloadEvent| {
        if let DownloadEvent::Progress {
            downloaded,
            total: Some(total),
            ..
        } = &event
        {
            if *total > 0 {
                let fraction = *downloaded as f64 / *total as f64;
                let detail = format!("下载 {}%", (fraction * 100.0).round() as i64);
                crate::keep_alive::report(&progress_id, "download", fraction, &detail);
            }
        }
        if let Some(name) = &progress_event {
            let _ = progress_app.emit(name, event.clone());
        }
        let queue = progress_app.state::<DownloadQueue>();
        if let Some(updated) = queue.apply_event(&progress_id, event) {
            emit_job(&progress_app, &updated);
        }
    };
    let import_app = app.clone();
    let import_id = job_id.clone();
    let begin_import = move || match import_app.state::<DownloadQueue>().begin_import(&import_id) {
        Some(updated) => {
            emit_job(&import_app, &updated);
            true
        }
        None => false,
    };
    let result = if spec.subtitle_only {
        on_event(DownloadEvent::Subtitles);
        crate::commands::online_lecture::create_queued(
            &app,
            crate::commands::online_lecture::OnlineLectureRequest {
                course_id: job.course_id.clone(),
                folder_id: job.folder_id.clone(),
                url: job.url.clone(),
                title: spec.requested_title.clone(),
                prefer_lang: spec.sub_lang.clone(),
                autocorrect: spec.subtitle_autocorrect,
                ..Default::default()
            },
        )
        .await
    } else {
        crate::commands::tools::import_url_with(
            app.clone(),
            &state,
            job.course_id.clone(),
            job.folder_id.clone(),
            job.url.clone(),
            spec.requested_title.clone(),
            spec.max_height,
            spec.sub_lang.clone(),
            spec.subtitle_autocorrect,
            spec.headers.clone(),
            spec.user_id.clone(),
            Some(spec.staging.clone()),
            &on_event,
            &begin_import,
        )
        .await
    };

    let result = match result {
        Ok(video) => crate::pipeline::import_stages::save(
            &state.db,
            std::slice::from_ref(&video),
            spec.import_stages,
        )
        .await
        .map(|_| video),
        Err(error) => Err(error),
    };
    let batch_id = job.batch_id.clone();
    match result {
        Ok(video) => {
            if let Some(updated) =
                app.state::<DownloadQueue>()
                    .set_status(&job_id, "done", None, Some(video.id))
            {
                emit_job(&app, &updated);
            }
        }
        Err(error) => {
            let message = error.to_string();
            if let Some(updated) =
                app.state::<DownloadQueue>()
                    .set_status(&job_id, "failed", Some(message), None)
            {
                emit_job(&app, &updated);
            }
        }
    }
    app.state::<DownloadQueue>()
        .inner
        .lock()
        .unwrap()
        .tasks
        .remove(&job_id);
    app.state::<DownloadQueue>().settle_waiter(&job_id);
    finish_batch(&app, &batch_id).await;
}

/// 一批全部结束（成功/失败/取消都算）后：
/// 1) 把完成的从队列里移除（视频已经入库）；
/// 2) 给需要自动处理的视频起流水线；
/// 3) 通知前端刷新视频列表与处理队列。
async fn finish_batch(app: &AppHandle, batch_id: &str) {
    let (course_id, videos) = {
        let queue = app.state::<DownloadQueue>();
        let mut inner = queue.inner.lock().unwrap();
        let Some(members) = inner.batches.get(batch_id).cloned() else {
            return;
        };
        let settled = members.iter().all(|id| {
            inner
                .jobs
                .get(id)
                .map(|job| is_terminal(&job.status))
                .unwrap_or(true)
        });
        if !settled {
            return;
        }
        let videos: Vec<String> = members
            .iter()
            .filter_map(|id| inner.jobs.get(id))
            .filter(|job| job.status == "done")
            .filter(|job| {
                inner
                    .specs
                    .get(&job.id)
                    .map(|spec| spec.auto_process)
                    .unwrap_or(false)
            })
            .filter_map(|job| job.video_id.clone())
            .collect();
        let course_id = members
            .iter()
            .find_map(|id| inner.jobs.get(id).map(|job| job.course_id.clone()));
        for id in &members {
            let removable = inner
                .jobs
                .get(id)
                .map(|job| job.status == "done" || job.status == "canceled")
                .unwrap_or(true);
            if removable {
                inner.jobs.remove(id);
                inner.specs.remove(id);
            }
        }
        let Inner {
            jobs,
            order,
            batches,
            ..
        } = &mut *inner;
        order.retain(|id| jobs.contains_key(id));
        batches.remove(batch_id);
        (course_id, videos)
    };

    // 全部下完再处理，但不一口气全起（见 spawn_batch_processing）。
    spawn_batch_processing(app.clone(), videos);
    if let Some(course_id) = course_id {
        let _ = app.emit(
            EVENT_BATCH_DONE,
            serde_json::json!({ "courseId": course_id }),
        );
    }
}

/// 依次给一批刚下完的视频起处理流水线，同时最多跑 BATCH_PROCESS_CONCURRENCY 条，
/// 跑完一条再起下一条。用户「全部取消」后不再起新的，并停掉这里起的、还在跑的。
pub(crate) fn spawn_batch_processing(app: AppHandle, videos: Vec<String>) {
    if videos.is_empty() {
        return;
    }
    let epoch = app
        .state::<DownloadQueue>()
        .cancel_epoch
        .load(Ordering::SeqCst);
    tauri::async_runtime::spawn(async move {
        let canceled = |app: &AppHandle| {
            app.state::<DownloadQueue>()
                .cancel_epoch
                .load(Ordering::SeqCst)
                != epoch
        };
        let mut running: Vec<String> = Vec::new();
        for video_id in videos {
            loop {
                if canceled(&app) {
                    for id in running {
                        let _ = crate::pipeline::cancel_processing(&app, &id).await;
                    }
                    return;
                }
                running.retain(|id| crate::pipeline::is_processing(&app, id));
                if running.len() < BATCH_PROCESS_CONCURRENCY {
                    break;
                }
                tokio::time::sleep(BATCH_PROCESS_POLL).await;
            }
            if !awaiting_processing(&app, &video_id).await {
                continue;
            }
            // 要语音识别（没带字幕、也还没有文稿）而识别还没配好：不自动开始，免得报一条失败；
            // 视频留在「未处理」，配好后用户自己点开始。界面上另有提示（cmd_asr_ready）。
            if !has_text(&app, &video_id).await && !asr_ready(&app).await {
                tracing::info!("语音识别未配好，导入的视频 {video_id} 不自动处理");
                continue;
            }
            // 某个视频起流水线失败不该影响其他视频。
            match crate::pipeline::cmd_process_video(app.clone(), video_id.clone()).await {
                Ok(()) => {
                    let _ = app.emit(
                        EVENT_PROCESSING_STARTED,
                        serde_json::json!({ "videoId": video_id }),
                    );
                    running.push(video_id);
                }
                Err(error) => {
                    tracing::warn!("start processing downloaded video {video_id} failed: {error}")
                }
            }
        }
    });
}

async fn has_text(app: &AppHandle, video_id: &str) -> bool {
    let db = app.state::<AppState>().db.clone();
    lecture_has_text(&db, video_id).await
}

/// 处理时不用语音识别：带着自带字幕（导入时下到了或旁边有 .srt），或者已经有文稿
/// （教材的文字、在线整理过之后又把视频下载了）。
async fn lecture_has_text(db: &crate::db::Db, video_id: &str) -> bool {
    sqlx::query_scalar::<_, bool>(
        "SELECT COALESCE(TRIM(subtitle_path),'')<>''
                OR EXISTS(SELECT 1 FROM transcripts WHERE video_id=videos.id)
         FROM videos WHERE id=?",
    )
    .bind(video_id)
    .fetch_optional(&db.pool)
    .await
    .ok()
    .flatten()
    .unwrap_or(false)
}

async fn asr_ready(app: &AppHandle) -> bool {
    let db = app.state::<AppState>().db.clone();
    crate::pipeline::asr_ready(app, &db).await
}

/// 排着的视频轮到时是否还需要起流水线：等待期间用户可能已经手动点了「开始处理」
/// （再起一遍会把跑了一半的重来），或者把视频删了。
async fn awaiting_processing(app: &AppHandle, video_id: &str) -> bool {
    if crate::pipeline::is_processing(app, video_id) {
        return false;
    }
    let db = app.state::<AppState>().db.clone();
    let status: Option<String> =
        sqlx::query_scalar("SELECT processed_status FROM videos WHERE id=? AND deleted_at IS NULL")
            .bind(video_id)
            .fetch_optional(&db.pool)
            .await
            .ok()
            .flatten();
    status.as_deref() == Some("pending")
}

/// 入队一批下载，立刻返回任务快照；真正的下载在后台跑。
#[tauri::command]
pub async fn cmd_enqueue_downloads(
    app: AppHandle,
    state: State<'_, AppState>,
    course_id: String,
    items: Vec<DownloadRequest>,
) -> AppResult<Vec<DownloadJob>> {
    if items.is_empty() {
        return Ok(Vec::new());
    }
    // 整批都是网盘（WebDAV）上的文件、或者只取字幕：不用 yt-dlp，手机上也能下。
    let mut plain_http = true;
    for item in &items {
        if !item.subtitle_only && !crate::webdav_import::is_drive_url(&state.db, &item.url).await? {
            plain_http = false;
            break;
        }
    }
    let root_path = download_root(&app, &state, &course_id, plain_http).await?;
    let auto_process = auto_process_imports(&state.db).await;
    let created = app.state::<DownloadQueue>().register(
        &course_id,
        &root_path,
        items
            .into_iter()
            .map(|mut item| {
                item.auto_process.get_or_insert(auto_process);
                (item, None)
            })
            .collect(),
    );
    start_jobs(&app, &created);
    Ok(created)
}

/// 入队并等这一个任务结束，返回入库的视频。给需要拿到结果接着干活的调用方用
/// （订阅自动导入、助手导入）：它们也排进同一个队列，受同一个并发上限约束，
/// 在队列页看得到、取消得了。`progress_event` 给了时，进度另外推到这个事件名上。
pub async fn download_and_wait(
    app: &AppHandle,
    course_id: String,
    request: DownloadRequest,
    progress_event: Option<String>,
) -> AppResult<Video> {
    let state = app.state::<AppState>();
    let plain_http = request.subtitle_only
        || crate::webdav_import::is_drive_url(&state.db, &request.url).await?;
    let root_path = download_root(app, &state, &course_id, plain_http).await?;
    let queue = app.state::<DownloadQueue>();
    let (tx, rx) = tokio::sync::oneshot::channel();
    let created = queue.register(&course_id, &root_path, vec![(request, progress_event)]);
    {
        let mut inner = queue.inner.lock().unwrap();
        if let Some(job) = created.first() {
            inner.waiters.insert(job.id.clone(), tx);
        }
    }
    start_jobs(app, &created);
    match rx.await {
        Ok(Ok(video_id)) => get_video(&state.db, &video_id).await,
        Ok(Err(message)) => Err(AppError::Pipeline(message)),
        // 等待方被丢掉（任务记录被移除）：按取消处理。
        Err(_) => Err(AppError::Pipeline(DOWNLOAD_CANCELED_MESSAGE.into())),
    }
}

/// 下载要落到的目录（课程没有目录时是应用数据目录下的一个子目录）；
/// 移动端不支持网络视频下载（网盘文件、只取字幕的除外，它们不用 yt-dlp）。
async fn download_root(
    app: &AppHandle,
    state: &AppState,
    course_id: &str,
    plain_http: bool,
) -> AppResult<PathBuf> {
    if is_mobile_os() && !plain_http {
        return Err(AppError::Config(
            "移动端暂不支持 B 站 / 网络视频下载，请先在桌面端导入后同步到移动端".into(),
        ));
    }
    let root_path: String =
        sqlx::query_scalar("SELECT root_path FROM courses WHERE id=? AND deleted_at IS NULL")
            .bind(course_id)
            .fetch_optional(&state.db.pool)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("course {course_id}")))?;
    crate::commands::tools::course_download_dir(app, course_id, &root_path)
}

/// 推出入队快照并给每个任务起后台下载。
fn start_jobs(app: &AppHandle, created: &[DownloadJob]) {
    for job in created {
        emit_job(app, job);
    }
    for job in created {
        let job_id = job.id.clone();
        let task_app = app.clone();
        let handle = tauri::async_runtime::spawn(async move {
            run_job(task_app, job_id).await;
        });
        let queue = app.state::<DownloadQueue>();
        let mut inner = queue.inner.lock().unwrap();
        // 任务可能已经瞬间结束并自行清掉了记录：别把过期的 handle 塞回去。
        let still_active = inner
            .jobs
            .get(&job.id)
            .map(|job| !is_terminal(&job.status))
            .unwrap_or(false);
        if still_active {
            inner.tasks.insert(job.id.clone(), handle);
        }
    }
}

/// 取消一个下载（排队中或下载中）。已结束的任务是空操作。
#[tauri::command]
pub async fn cmd_cancel_download(app: AppHandle, id: String) -> AppResult<()> {
    let Some((job, handle, staging)) = app.state::<DownloadQueue>().mark_canceled(&id) else {
        return Ok(());
    };
    app.state::<DownloadQueue>().settle_waiter(&id);
    emit_job(&app, &job);
    if let Some(handle) = handle {
        handle.abort();
    }
    if let Some(staging) = staging {
        cleanup_staging(staging);
    }
    finish_batch(&app, &job.batch_id).await;
    Ok(())
}

/// 全部取消：取消所有排队中 / 下载中的任务，并且不再给任何一批起处理流水线——
/// 包括已经下完、正排着等处理的视频。逐个调 `cmd_cancel_download` 做不到这一点：
/// 最后一个任务被取消时整批算「结束」，反而会把已下完的那些送去处理。
#[tauri::command]
pub async fn cmd_cancel_all_downloads(app: AppHandle) -> AppResult<()> {
    let queue = app.state::<DownloadQueue>();
    queue.cancel_epoch.fetch_add(1, Ordering::SeqCst);
    let ids: Vec<String> = {
        let mut inner = queue.inner.lock().unwrap();
        for spec in inner.specs.values_mut() {
            spec.auto_process = false;
        }
        inner.order.clone()
    };
    let mut batches: Vec<String> = Vec::new();
    for id in ids {
        let Some((job, handle, staging)) = queue.mark_canceled(&id) else {
            continue;
        };
        queue.settle_waiter(&id);
        emit_job(&app, &job);
        if let Some(handle) = handle {
            handle.abort();
        }
        if let Some(staging) = staging {
            cleanup_staging(staging);
        }
        if !batches.contains(&job.batch_id) {
            batches.push(job.batch_id);
        }
    }
    for batch_id in batches {
        finish_batch(&app, &batch_id).await;
    }
    Ok(())
}

/// 重试一个失败的下载（例如重新导入 B 站 cookies 之后）。
#[tauri::command]
pub async fn cmd_retry_download(app: AppHandle, id: String) -> AppResult<()> {
    if let Some(job) = app.state::<DownloadQueue>().requeue_failed(&id) {
        start_jobs(&app, &[job]);
    }
    Ok(())
}

/// 从队列里移除一条已结束（失败）的记录。
#[tauri::command]
pub async fn cmd_remove_download(app: AppHandle, id: String) -> AppResult<()> {
    let queue = app.state::<DownloadQueue>();
    let mut inner = queue.inner.lock().unwrap();
    let terminal = inner
        .jobs
        .get(&id)
        .map(|job| is_terminal(&job.status))
        .unwrap_or(true);
    if !terminal {
        return Ok(());
    }
    inner.jobs.remove(&id);
    inner.specs.remove(&id);
    inner.tasks.remove(&id);
    inner.order.retain(|job_id| job_id != &id);
    for members in inner.batches.values_mut() {
        members.retain(|job_id| job_id != &id);
    }
    Ok(())
}

/// 当前下载队列（含排队、下载中、失败；不含已完成/已取消）。
#[tauri::command]
pub async fn cmd_list_downloads(app: AppHandle) -> AppResult<Vec<DownloadJob>> {
    Ok(app.state::<DownloadQueue>().snapshot())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_job(id: &str) -> DownloadJob {
        DownloadJob {
            id: id.into(),
            batch_id: "b1".into(),
            course_id: "c1".into(),
            folder_id: None,
            url: "u".into(),
            title: "t".into(),
            status: "queued".into(),
            downloaded: 0,
            total: None,
            speed: None,
            eta: None,
            retry_height: None,
            subtitle: None,
            subtitle_wait: None,
            error: None,
            video_id: None,
            attempt: 1,
        }
    }

    fn queue_with(job: DownloadJob) -> DownloadQueue {
        let queue = DownloadQueue::default();
        queue.inner.lock().unwrap().jobs.insert(job.id.clone(), job);
        queue
    }

    #[test]
    fn a_job_canceled_before_import_is_never_imported() {
        let queue = queue_with(sample_job("j1"));
        assert!(queue.mark_canceled("j1").is_some());
        // 下载方随后到达入库关口：必须放弃，不能把视频登记进库。
        assert!(queue.begin_import("j1").is_none());
        // 收尾时的「失败 / 完成」也不能把已取消改回去。
        assert!(queue
            .set_status("j1", "failed", Some("下载已取消".into()), None)
            .is_none());
        assert!(queue
            .set_status("j1", "done", None, Some("v1".into()))
            .is_none());
        assert_eq!(queue.inner.lock().unwrap().jobs["j1"].status, "canceled");
    }

    #[test]
    fn a_job_that_started_importing_can_no_longer_be_canceled() {
        let queue = queue_with(sample_job("j1"));
        let importing = queue.begin_import("j1").unwrap();
        assert_eq!(importing.status, "importing");
        assert!(queue.mark_canceled("j1").is_none());
        let done = queue
            .set_status("j1", "done", None, Some("v1".into()))
            .unwrap();
        assert_eq!(done.status, "done");
    }

    #[test]
    fn late_progress_does_not_revive_a_canceled_job() {
        let queue = queue_with(sample_job("j1"));
        queue.mark_canceled("j1");
        assert!(queue
            .apply_event(
                "j1",
                DownloadEvent::Progress {
                    downloaded: 1,
                    total: Some(2),
                    speed: None,
                    eta: None,
                },
            )
            .is_none());
    }

    fn request(url: &str) -> DownloadRequest {
        DownloadRequest {
            url: url.into(),
            title: String::new(),
            max_height: None,
            sub_lang: None,
            subtitle_autocorrect: None,
            headers: None,
            user_id: None,
            auto_process: None,
            import_stages: None,
            subtitle_only: false,
            folder_id: None,
        }
    }

    /// 有自带字幕、或者已经有文稿（教材、在线整理过之后又把视频下载了）的，
    /// 没配语音识别也照样自动处理。
    #[tokio::test]
    async fn a_lecture_with_text_does_not_wait_for_speech_recognition() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        for (id, subtitle) in [("bare", None), ("subtitled", Some("/a.srt")), ("written", None)] {
            sqlx::query(
                "INSERT INTO videos(id,course_id,title,source_type,file_path,order_index,data_dir,
                                    subtitle_path,created_at)
                 VALUES (?,?,'v','local',?,1,'',?,1)",
            )
            .bind(id)
            .bind(&course.id)
            .bind(id)
            .bind(subtitle)
            .execute(&db.pool)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES ('written',0,0,1,'字')",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        assert!(!lecture_has_text(&db, "bare").await);
        assert!(lecture_has_text(&db, "subtitled").await);
        assert!(lecture_has_text(&db, "written").await);
        assert!(!lecture_has_text(&db, "没有这个视频").await);
    }

    #[test]
    fn stores_import_credentials_for_the_job() {
        let queue = DownloadQueue::default();
        let mut item = request("https://cdn.example.com/a.m3u8");
        item.headers = Some(crate::pipeline::xiaoe::RequestHeaders {
            cookie: Some("a=b".into()),
            referer: None,
        });
        item.user_id = Some("u1".into());
        item.folder_id = Some("f1".into());
        let jobs = queue.register(
            "c1",
            std::path::Path::new("/tmp/course"),
            vec![(item, None)],
        );
        // 要放进的文件夹跟着任务走，界面据此把占位卡画在那一层。
        assert_eq!(jobs[0].folder_id.as_deref(), Some("f1"));
        let inner = queue.inner.lock().unwrap();
        let spec = &inner.specs[&jobs[0].id];
        assert_eq!(spec.user_id.as_deref(), Some("u1"));
        assert_eq!(
            spec.headers
                .as_ref()
                .and_then(|headers| headers.cookie.as_deref()),
            Some("a=b")
        );
    }

    #[test]
    fn a_waiting_caller_gets_the_video_or_the_reason_it_did_not_arrive() {
        let queue = DownloadQueue::default();
        let jobs = queue.register(
            "c1",
            std::path::Path::new("/tmp/course"),
            vec![(request("u1"), None), (request("u2"), None)],
        );
        // 没给标题时用链接占位，同一批共用 batch_id。
        assert_eq!(jobs[0].title, "u1");
        assert_eq!(jobs[0].batch_id, jobs[1].batch_id);
        let (done_tx, mut done_rx) = tokio::sync::oneshot::channel();
        let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel();
        {
            let mut inner = queue.inner.lock().unwrap();
            inner.waiters.insert(jobs[0].id.clone(), done_tx);
            inner.waiters.insert(jobs[1].id.clone(), cancel_tx);
        }

        // 还没结束：不打扰等待方。
        queue.settle_waiter(&jobs[0].id);
        assert!(done_rx.try_recv().is_err());

        queue.begin_import(&jobs[0].id);
        queue.set_status(&jobs[0].id, "done", None, Some("v1".into()));
        queue.settle_waiter(&jobs[0].id);
        assert_eq!(done_rx.try_recv().unwrap(), Ok("v1".to_string()));

        queue.mark_canceled(&jobs[1].id);
        queue.settle_waiter(&jobs[1].id);
        assert_eq!(
            cancel_rx.try_recv().unwrap(),
            Err(DOWNLOAD_CANCELED_MESSAGE.to_string())
        );
    }

    #[test]
    fn a_failed_job_is_requeued_as_its_own_batch() {
        let queue = DownloadQueue::default();
        let jobs = queue.register(
            "c1",
            std::path::Path::new("/tmp/course"),
            vec![(request("u1"), None)],
        );
        let id = jobs[0].id.clone();
        assert!(queue.requeue_failed(&id).is_none(), "只有失败的才能重试");
        queue.set_status(&id, "failed", Some("HTTP Error 412".into()), None);

        let retried = queue.requeue_failed(&id).unwrap();
        assert_eq!(retried.status, "queued");
        assert_eq!(retried.error, None);
        assert_eq!(retried.attempt, 2);
        assert_ne!(retried.batch_id, jobs[0].batch_id);
        let inner = queue.inner.lock().unwrap();
        assert_eq!(inner.batches[&retried.batch_id], vec![id]);
    }

    #[test]
    fn progress_is_folded_into_the_job() {
        let queue = DownloadQueue::default();
        queue
            .inner
            .lock()
            .unwrap()
            .jobs
            .insert("j1".into(), sample_job("j1"));
        let updated = queue
            .apply_event(
                "j1",
                DownloadEvent::Progress {
                    downloaded: 25,
                    total: Some(100),
                    speed: Some(10.0),
                    eta: Some(7),
                },
            )
            .unwrap();
        assert_eq!(updated.status, "downloading");
        assert_eq!(updated.downloaded, 25);
        assert_eq!(updated.total, Some(100));
        assert_eq!(updated.speed, Some(10.0));
        assert_eq!(updated.eta, Some(7));
    }

    #[test]
    fn a_retry_restarts_the_attempt_and_clears_progress() {
        let queue = DownloadQueue::default();
        queue
            .inner
            .lock()
            .unwrap()
            .jobs
            .insert("j1".into(), sample_job("j1"));
        queue.apply_event(
            "j1",
            DownloadEvent::Progress {
                downloaded: 90,
                total: Some(100),
                speed: None,
                eta: None,
            },
        );
        let updated = queue
            .apply_event("j1", DownloadEvent::Retrying { max_height: 720 })
            .unwrap();
        assert_eq!(updated.attempt, 2);
        assert_eq!(updated.downloaded, 0);
        assert_eq!(updated.total, None);
        assert_eq!(updated.retry_height, Some(720));
    }

    #[tokio::test]
    async fn imports_are_processed_right_away_unless_turned_off() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        // 没设置过算开。
        assert!(auto_process_imports(&db).await);
        crate::commands::settings::set_setting(&db, "auto_process_imports", "false")
            .await
            .unwrap();
        assert!(!auto_process_imports(&db).await);
        crate::commands::settings::set_setting(&db, "auto_process_imports", "true")
            .await
            .unwrap();
        assert!(auto_process_imports(&db).await);
    }

    #[test]
    fn requests_without_auto_process_follow_the_setting() {
        // 导入对话框不再传 autoProcess：解析成 None，由入队时按设置补上。
        let request: DownloadRequest =
            serde_json::from_str(r#"{"url":"https://example.com/v"}"#).unwrap();
        assert_eq!(request.auto_process, None);
        let explicit: DownloadRequest =
            serde_json::from_str(r#"{"url":"u","autoProcess":false}"#).unwrap();
        assert_eq!(explicit.auto_process, Some(false));
    }

    #[test]
    fn subtitle_steps_are_tracked_without_failing_the_job() {
        let queue = DownloadQueue::default();
        queue.inner.lock().unwrap().jobs.insert(
            "j1".into(),
            DownloadJob {
                downloaded: 97,
                total: Some(100),
                ..sample_job("j1")
            },
        );
        let fetching = queue.apply_event("j1", DownloadEvent::Subtitles).unwrap();
        assert_eq!(fetching.subtitle.as_deref(), Some("fetching"));
        // 视频已经下完，进度条不该停在 97%。
        assert_eq!(fetching.downloaded, 100);
        let waiting = queue
            .apply_event("j1", DownloadEvent::SubtitlesWaiting { seconds: 10 })
            .unwrap();
        assert_eq!(waiting.subtitle.as_deref(), Some("waiting"));
        assert_eq!(waiting.subtitle_wait, Some(10));
        let skipped = queue
            .apply_event(
                "j1",
                DownloadEvent::SubtitlesSkipped {
                    rate_limited: true,
                    failed: false,
                },
            )
            .unwrap();
        assert_eq!(skipped.subtitle.as_deref(), Some("rateLimited"));
        assert_eq!(skipped.subtitle_wait, None);
        // 字幕没拿到不算失败：任务状态不动，error 仍为空。
        assert_ne!(skipped.status, "failed");
        assert_eq!(skipped.error, None);
        let failed = queue
            .apply_event(
                "j1",
                DownloadEvent::SubtitlesSkipped {
                    rate_limited: false,
                    failed: true,
                },
            )
            .unwrap();
        assert_eq!(failed.subtitle.as_deref(), Some("failed"));
    }

    #[test]
    fn merging_marks_the_job_and_finishes_the_progress() {
        let queue = DownloadQueue::default();
        queue
            .inner
            .lock()
            .unwrap()
            .jobs
            .insert("j1".into(), sample_job("j1"));
        queue.apply_event(
            "j1",
            DownloadEvent::Progress {
                downloaded: 100,
                total: Some(100),
                speed: Some(1.0),
                eta: Some(0),
            },
        );
        let updated = queue.apply_event("j1", DownloadEvent::Merging).unwrap();
        assert_eq!(updated.status, "merging");
        assert_eq!(updated.downloaded, 100);
        assert_eq!(updated.speed, None);
    }

    #[test]
    fn finished_and_canceled_jobs_disappear_from_the_snapshot() {
        let queue = DownloadQueue::default();
        {
            let mut inner = queue.inner.lock().unwrap();
            for (id, status) in [("a", "downloading"), ("b", "done"), ("c", "canceled")] {
                let mut job = sample_job(id);
                job.status = status.into();
                inner.jobs.insert(id.into(), job);
                inner.order.push(id.into());
            }
        }
        let ids: Vec<String> = queue.snapshot().into_iter().map(|job| job.id).collect();
        assert_eq!(ids, vec!["a"]);
    }
}
