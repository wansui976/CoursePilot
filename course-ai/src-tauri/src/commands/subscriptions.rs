use crate::commands::courses::AppState;
use crate::commands::online_lecture;
use crate::commands::settings::get_setting;
use crate::commands::videos::Video;
use crate::error::{AppError, AppResult};
use crate::pipeline::download;
use crate::pipeline::download::PlaylistEpisode;
use crate::pipeline::subscriptions::{self, Subscription, MAX_IMPORTS_PER_CHECK};
use std::time::Duration;
use tauri::{Emitter, Manager};

/// 启动后多久做第一次检查：别和启动时的恢复、同步抢资源。
const FIRST_CHECK_DELAY: Duration = Duration::from_secs(180);
/// 之后每隔多久检查一次。
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
/// 手机上隔多久看一眼有没有到点的（见 [`spawn_scheduler`]）。
const MOBILE_TICK: Duration = Duration::from_secs(10 * 60);
/// 手机上打开应用后多久看第一眼：多半用几分钟就切走了，不能等三分钟。
const MOBILE_FIRST_CHECK_DELAY: Duration = Duration::from_secs(20);
/// 上次没查成的（手机常常没网）多久以后再试。
const RETRY_INTERVAL: Duration = Duration::from_secs(60 * 60);
/// 自动导入的清晰度上限：订阅是无人值守下载，别默认拉 4K。
const AUTO_IMPORT_MAX_HEIGHT: u32 = 1080;
/// 只取字幕的一轮最多试几集：还没有字幕的跳过、下次再试，别让几集一直没字幕的挡住后面的。
const MAX_SUBTITLE_TRIES: usize = 10;

/// 同一时刻只跑一轮检查（定时的和手动点的不并发，免得同一集下两遍）。
fn check_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ImportedEvent {
    course_id: String,
    subscription_id: String,
    count: usize,
}

async fn cookies_for(state: &AppState, url: &str) -> AppResult<Option<String>> {
    if download::is_bilibili_url(url) {
        get_setting(&state.db, "bilibili_cookies").await
    } else {
        Ok(None)
    }
}

const LOGIN_EXPIRED_NOTE: &str =
    "B站登录态已失效，本轮按语音转写导入（自带字幕要登录才拿得到）。重新导入 cookies.txt 后，之后的集会恢复用自带字幕。";

/// 本轮检查要记下的提醒：登录失效的说明在前，某几集导入失败的原因在后。
fn check_note(login_expired: bool, last_error: Option<String>) -> Option<String> {
    match (login_expired, last_error) {
        (true, Some(error)) => Some(format!("{LOGIN_EXPIRED_NOTE}\n{error}")),
        (true, None) => Some(LOGIN_EXPIRED_NOTE.to_string()),
        (false, error) => error,
    }
}

/// 把新的一集整个下载下来。
async fn download_episode(
    app: &tauri::AppHandle,
    subscription: &Subscription,
    episode: &PlaylistEpisode,
) -> AppResult<Video> {
    let cookies = cookies_for(&app.state::<AppState>(), &episode.url).await?;
    // 有自带字幕就用（省一次语音识别），选法与导入对话框的默认值一致。
    let sub_lang = download::probe(&episode.url, cookies.as_deref())
        .await
        .ok()
        .and_then(|probe| download::pick_default_track(&probe.tracks).map(|t| t.lang.clone()));
    // 和手动导入排进同一个下载队列：受同一个并发上限约束，队列页看得到、取消得了。
    crate::downloads::download_and_wait(
        app,
        subscription.course_id.clone(),
        crate::downloads::DownloadRequest {
            url: episode.url.clone(),
            title: episode.title.clone(),
            max_height: Some(AUTO_IMPORT_MAX_HEIGHT),
            sub_lang,
            subtitle_autocorrect: None,
            headers: None,
            user_id: None,
            // 处理由检查那边按订阅设置自己起，这里不让队列代劳。
            auto_process: Some(false),
            import_stages: None,
            subtitle_only: false,
            folder_id: subscription.folder_id.clone(),
        },
        None,
    )
    .await
}

/// 新的一集只取字幕，建一讲在线看的。几秒的事，不进下载队列：刚发的一集多半还没有字幕，
/// 隔几小时再试，不在队列里一条条地攒失败。
async fn fetch_episode(
    app: &tauri::AppHandle,
    subscription: &Subscription,
    episode: &PlaylistEpisode,
) -> AppResult<Video> {
    online_lecture::create_queued(
        app,
        online_lecture::OnlineLectureRequest {
            course_id: subscription.course_id.clone(),
            folder_id: subscription.folder_id.clone(),
            url: episode.url.clone(),
            title: episode.title.clone(),
            ..Default::default()
        },
    )
    .await
}

/// 检查一个订阅：枚举各集，没见过的导入（每次最多 MAX_IMPORTS_PER_CHECK 集），
/// 导入成功的记为见过并按设置开始处理。返回本次导入的集数。
async fn check_one(app: &tauri::AppHandle, subscription: &Subscription) -> AppResult<usize> {
    let state = app.state::<AppState>();
    // 手机上下载不了视频，一律只取字幕。
    let subtitle_only = subscription.subtitle_only || download_unsupported();
    let cookies = cookies_for(&state, &subscription.url).await?;
    // 登录态只查一次（不是每集一次）。和手动导入、助手导入一致：过期了照样导入，
    // 拿不到自带字幕就退回语音转写；但要在订阅记录里说清楚，免得用户以为字幕坏了。
    // 订阅是无人值守的，要是因此停掉，新的一集会一直堆着没人导。
    // （只取字幕的不用先查：要登录的话，取的时候 B 站自己会说。）
    let login_expired = !subtitle_only
        && download::is_bilibili_url(&subscription.url)
        && crate::pipeline::bilibili_extra::login_state_from_setting(cookies.as_deref()).await
            == Some(false);
    let info = match download::probe_playlist(&subscription.url, cookies.as_deref()).await {
        Ok(info) => info,
        Err(error) => {
            subscriptions::record_check(&state.db, &subscription.id, Some(&error.to_string()))
                .await?;
            return Err(error);
        }
    };
    let seen = subscriptions::seen_urls(&state.db, subscription).await?;
    let fresh = subscriptions::unseen(&info.episodes, &seen);
    let mut imported = 0;
    let mut last_error: Option<String> = None;
    let tries = if subtitle_only {
        MAX_SUBTITLE_TRIES
    } else {
        MAX_IMPORTS_PER_CHECK
    };
    for episode in fresh.into_iter().take(tries) {
        if imported == MAX_IMPORTS_PER_CHECK {
            break;
        }
        let video = if subtitle_only {
            fetch_episode(app, subscription, episode).await
        } else {
            download_episode(app, subscription, episode).await
        };
        match video {
            Ok(video) => {
                subscriptions::mark_seen(&state.db, &subscription.id, &episode.url).await?;
                imported += 1;
                // 要语音识别而识别还没配好时不自动开始（同「导入后立刻处理」）。
                let needs_asr = video
                    .subtitle_path
                    .as_deref()
                    .is_none_or(|path| path.trim().is_empty());
                let can_process = !needs_asr || crate::pipeline::asr_ready(app, &state.db).await;
                if subscription.auto_process && can_process {
                    if let Err(error) =
                        crate::pipeline::cmd_process_video(app.clone(), video.id.clone()).await
                    {
                        tracing::warn!("start processing subscribed video failed: {error}");
                    }
                }
            }
            // 没登录：剩下的几集也一样取不到。
            Err(error @ AppError::LoginExpired(_)) => {
                last_error = Some(error.to_string());
                break;
            }
            Err(error) => last_error = Some(format!("{}：{error}", episode.title)),
        }
    }
    let note = check_note(login_expired, last_error);
    subscriptions::record_check(&state.db, &subscription.id, note.as_deref()).await?;
    if imported > 0 {
        let _ = app.emit(
            "subscriptions-imported",
            ImportedEvent {
                course_id: subscription.course_id.clone(),
                subscription_id: subscription.id.clone(),
                count: imported,
            },
        );
        notify_imported(app, &subscription.title, imported);
    }
    Ok(imported)
}

fn notify_imported(app: &tauri::AppHandle, title: &str, count: usize) {
    use tauri_plugin_notification::NotificationExt;
    let _ = app
        .notification()
        .builder()
        .title("CoursePilot")
        .body(format!(
            "「{title}」更新了 {count} 个视频，已导入并开始处理"
        ))
        .show();
}

/// 离上次检查够久了没有。没查成的早点再试。
fn is_due(subscription: &Subscription, now_ms: i64) -> bool {
    let wait = if subscription.last_error.is_some() {
        RETRY_INTERVAL
    } else {
        CHECK_INTERVAL
    };
    subscription
        .last_checked_at
        .is_none_or(|at| now_ms.saturating_sub(at) >= wait.as_millis() as i64)
}

/// 检查所有订阅（定时任务用）；`only_due` 时只看到点的。单个订阅出错只记在它自己身上，
/// 不影响其他。
async fn check_all(app: &tauri::AppHandle, only_due: bool) {
    let _guard = check_lock().lock().await;
    let db = app.state::<AppState>().db.clone();
    let list = match subscriptions::list(&db, None).await {
        Ok(list) => list,
        Err(error) => {
            tracing::warn!("list subscriptions failed: {error}");
            return;
        }
    };
    for subscription in list {
        if only_due && !is_due(&subscription, chrono::Utc::now().timestamp_millis()) {
            continue;
        }
        if let Err(error) = check_one(app, &subscription).await {
            tracing::warn!(subscription = %subscription.id, "check subscription failed: {error}");
        }
    }
}

/// 启动后台定时检查。手机上应用一切走就停，睡了多久不能当真：隔一会儿看一眼，按上次
/// 检查的时刻算到没到点。
pub fn spawn_scheduler(app: tauri::AppHandle) {
    let mobile = download_unsupported();
    let (first, every) = if mobile {
        (MOBILE_FIRST_CHECK_DELAY, MOBILE_TICK)
    } else {
        (FIRST_CHECK_DELAY, CHECK_INTERVAL)
    };
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(first).await;
        loop {
            check_all(&app, mobile).await;
            tokio::time::sleep(every).await;
        }
    });
}

fn download_unsupported() -> bool {
    matches!(std::env::consts::OS, "ios" | "android")
}

/// 订阅一个合集 / 播放列表 / UP 主投稿页。`baseline` 是订阅时已有的各集地址，
/// 记为见过——之后只导入新出现的集。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn cmd_create_subscription(
    state: tauri::State<'_, AppState>,
    course_id: String,
    folder_id: Option<String>,
    url: String,
    title: String,
    baseline: Vec<String>,
    auto_process: bool,
    subtitle_only: Option<bool>,
) -> AppResult<Subscription> {
    subscriptions::create(
        &state.db,
        &course_id,
        folder_id.as_deref(),
        url.trim(),
        title.trim(),
        &baseline,
        auto_process,
        subtitle_only.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn cmd_list_subscriptions(
    state: tauri::State<'_, AppState>,
    course_id: String,
) -> AppResult<Vec<Subscription>> {
    subscriptions::list(&state.db, Some(&course_id)).await
}

#[tauri::command]
pub async fn cmd_delete_subscription(
    state: tauri::State<'_, AppState>,
    id: String,
) -> AppResult<()> {
    subscriptions::delete(&state.db, &id).await
}

/// 立即检查一个订阅，返回本次导入的集数。
#[tauri::command]
pub async fn cmd_check_subscription(app: tauri::AppHandle, id: String) -> AppResult<usize> {
    let _guard = check_lock().lock().await;
    let db = app.state::<AppState>().db.clone();
    let subscription = subscriptions::get(&db, &id).await?;
    check_one(&app, &subscription).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phones_check_again_by_the_clock() {
        const HOUR: i64 = 60 * 60 * 1000;
        let now = 100 * HOUR;
        let subscription = |checked: Option<i64>, error: Option<&str>| Subscription {
            id: "s".into(),
            course_id: "c".into(),
            folder_id: None,
            url: String::new(),
            title: String::new(),
            auto_process: true,
            subtitle_only: true,
            last_checked_at: checked,
            last_error: error.map(str::to_owned),
            created_at: 0,
        };
        assert!(is_due(&subscription(None, None), now));
        assert!(!is_due(&subscription(Some(now - 5 * HOUR), None), now));
        assert!(is_due(&subscription(Some(now - 6 * HOUR), None), now));
        // 上次没查成：一小时后再试。
        assert!(is_due(&subscription(Some(now - HOUR), Some("没网")), now));
        assert!(!is_due(
            &subscription(Some(now - HOUR / 2), Some("没网")),
            now
        ));
    }

    #[test]
    fn an_expired_login_is_noted_without_hiding_episode_errors() {
        assert_eq!(check_note(false, None), None);
        assert_eq!(
            check_note(false, Some("第3集：断流".into())).as_deref(),
            Some("第3集：断流")
        );
        assert_eq!(check_note(true, None).as_deref(), Some(LOGIN_EXPIRED_NOTE));
        let both = check_note(true, Some("第3集：断流".into())).unwrap();
        assert!(both.starts_with(LOGIN_EXPIRED_NOTE));
        assert!(both.ends_with("第3集：断流"));
    }
}
