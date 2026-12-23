//! `coursepilot://` 链接：笔记导出到 Obsidian 等地方时，时间戳写成
//! `coursepilot://open?video=<id>&t=<秒>`，点一下就打开 CoursePilot 跳到那一秒。
//!
//! 链接可能在界面还没加载好时就到了（被链接冷启动）。所以这里先把解析好的目标排进队列，
//! 再发一个 `deep-link` 事件提醒前端来取；前端挂载时也主动取一次。取走即清空，不会重复跳。

use serde::Serialize;
use std::sync::Mutex;

pub const SCHEME: &str = "coursepilot";
/// 前端监听的事件：只是「有新链接了」的提醒，内容用 [`take_pending`] 取。
pub const EVENT: &str = "deep-link";
/// 「试一下」发出的 coursepilot://ping 绕系统一圈回来了：设置页据此说「链接能用」。
pub const PING_EVENT: &str = "deep-link-ping";
pub const PING_URL: &str = "coursepilot://ping";

/// 是不是「试一下」发出的那条。
pub fn is_ping(url: &str) -> bool {
    reqwest::Url::parse(url.trim())
        .map(|parsed| {
            parsed.scheme() == SCHEME
                && (parsed.host_str() == Some("ping") || parsed.path().trim_matches('/') == "ping")
        })
        .unwrap_or(false)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OpenTarget {
    pub video_id: String,
    /// 跳到哪（毫秒）；链接里没给时间就是 0。
    pub ms: i64,
}

static PENDING: Mutex<Vec<OpenTarget>> = Mutex::new(Vec::new());

/// 这一刻的链接。`t` 用秒（人看得懂、也短），小数秒舍掉。
pub fn open_url(video_id: &str, ms: i64) -> String {
    format!(
        "{SCHEME}://open?video={}&t={}",
        url_encode(video_id),
        ms.max(0) / 1000
    )
}

fn url_encode(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// 解析 `coursepilot://open?video=…&t=…`。`t` 接受秒数（`750`）或钟点（`12:30`、`1:02:03`）。
/// 别的 scheme、别的动作、缺 video 一律 None——链接是外部来的，不认识就不动。
pub fn parse(url: &str) -> Option<OpenTarget> {
    let parsed = reqwest::Url::parse(url.trim()).ok()?;
    if parsed.scheme() != SCHEME {
        return None;
    }
    // coursepilot://open?… 里 open 是 host；也认 coursepilot:open?… 和 coursepilot:///open?…
    let action = parsed
        .host_str()
        .filter(|host| !host.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| parsed.path().trim_matches('/').to_string());
    if action != "open" {
        return None;
    }
    let mut video = None;
    let mut ms = 0i64;
    for (key, value) in parsed.query_pairs() {
        match key.as_ref() {
            "video" => video = Some(value.to_string()),
            "t" => ms = parse_time(&value).unwrap_or(0),
            _ => {}
        }
    }
    let video_id = video.filter(|id| !id.trim().is_empty() && id.len() <= 128)?;
    Some(OpenTarget { video_id, ms })
}

pub(crate) fn parse_time(value: &str) -> Option<i64> {
    let value = value.trim();
    if let Ok(seconds) = value.parse::<f64>() {
        return (seconds.is_finite() && (0.0..=MAX_SECONDS as f64).contains(&seconds))
            .then(|| (seconds * 1000.0) as i64);
    }
    let parts: Vec<i64> = value
        .split(':')
        .map(|part| part.parse::<i64>().ok().filter(|n| *n >= 0))
        .collect::<Option<_>>()?;
    if !(2..=3).contains(&parts.len()) {
        return None;
    }
    // 链接是外部来的：数字大到乘不下就当没写时间，不让它溢出成负数（调试版直接崩）。
    let seconds = parts
        .iter()
        .try_fold(0i64, |acc, n| acc.checked_mul(60)?.checked_add(*n))?;
    (seconds <= MAX_SECONDS).then(|| seconds * 1000)
}

/// 链接里的时间最多认到这么多秒（100 万小时），再大就是写坏了。
const MAX_SECONDS: i64 = 3_600_000_000;

/// 收到一个链接：认得就排进队列，返回是否认得。
pub fn enqueue(url: &str) -> bool {
    match parse(url) {
        Some(target) => {
            PENDING.lock().unwrap().push(target);
            true
        }
        None => false,
    }
}

/// 取走排队的链接（前端挂载时、收到提醒时调用）。
pub fn take_pending() -> Vec<OpenTarget> {
    std::mem::take(&mut *PENDING.lock().unwrap())
}

/// 交给界面的一条：链接要打开的视频在哪门课；视频已经删了（或在回收站）时 course_id 为 None，
/// 界面据此说「找不到这个视频」，而不是悄悄没反应。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ResolvedLink {
    pub video_id: String,
    pub ms: i64,
    pub course_id: Option<String>,
}

pub async fn resolve(db: &crate::db::Db, targets: Vec<OpenTarget>) -> Vec<ResolvedLink> {
    let mut out = Vec::with_capacity(targets.len());
    for target in targets {
        let course_id: Option<String> =
            sqlx::query_scalar("SELECT course_id FROM videos WHERE id=? AND deleted_at IS NULL")
                .bind(&target.video_id)
                .fetch_optional(&db.pool)
                .await
                .ok()
                .flatten();
        out.push(ResolvedLink {
            video_id: target.video_id,
            ms: target.ms,
            course_id,
        });
    }
    out
}

/// 时间戳链接在这台电脑上能不能用（设置页「时间戳链接」那一行）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LinkSupport {
    /// 已注册（Windows / Linux 查得到），或是打包安装好的 macOS 应用。
    Ready,
    /// macOS 上直接跑的开发版：系统只认打包后 .app 里登记的 scheme，链接点了没人接。
    MacosDevBuild,
    /// Windows / Linux 上没注册上（可以点「重新注册」）。
    NotRegistered,
    /// 手机等不支持的平台。
    Unsupported,
}

/// macOS：可执行文件在不在 .app 包里。只有打包的 .app 才会被系统登记成 coursepilot:// 的处理程序。
pub fn running_from_app_bundle(exe: &std::path::Path) -> bool {
    exe.to_string_lossy().contains(".app/Contents/MacOS/")
}

#[cfg(desktop)]
#[tauri::command]
pub fn cmd_deep_link_status(app: tauri::AppHandle) -> LinkSupport {
    #[cfg(target_os = "macos")]
    {
        let _ = &app;
        let bundled = std::env::current_exe()
            .map(|exe| running_from_app_bundle(&exe))
            .unwrap_or(false);
        return if bundled {
            LinkSupport::Ready
        } else {
            LinkSupport::MacosDevBuild
        };
    }
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    {
        use tauri_plugin_deep_link::DeepLinkExt;
        return match app.deep_link().is_registered(SCHEME) {
            Ok(true) => LinkSupport::Ready,
            _ => LinkSupport::NotRegistered,
        };
    }
    #[allow(unreachable_code)]
    {
        let _ = app;
        LinkSupport::Unsupported
    }
}

#[cfg(not(desktop))]
#[tauri::command]
pub fn cmd_deep_link_status() -> LinkSupport {
    LinkSupport::Unsupported
}

/// Windows / Linux：把 coursepilot:// 重新登记给这个程序（换了安装位置、用的是没装好的 AppImage 时）。
#[cfg(desktop)]
#[tauri::command]
pub fn cmd_register_deep_link(app: tauri::AppHandle) -> crate::error::AppResult<()> {
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    {
        use tauri_plugin_deep_link::DeepLinkExt;
        return app.deep_link().register_all().map_err(|error| {
            crate::error::AppError::Other(format!("注册 coursepilot:// 失败：{error}"))
        });
    }
    #[allow(unreachable_code)]
    {
        let _ = app;
        Err(crate::error::AppError::Other(
            "macOS 上的链接由打包安装好的应用（.app）自己登记，不需要手动注册".into(),
        ))
    }
}

#[cfg(not(desktop))]
#[tauri::command]
pub fn cmd_register_deep_link() -> crate::error::AppResult<()> {
    Err(crate::error::AppError::Other("这台设备不支持".into()))
}

/// 「试一下」：让系统打开 coursepilot://ping。系统把它交回给本程序时会发 [`PING_EVENT`]；
/// 几秒内没回来，说明系统不知道谁来处理这种链接。
#[cfg(desktop)]
#[tauri::command]
pub fn cmd_test_deep_link(app: tauri::AppHandle) -> crate::error::AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(PING_URL, None::<&str>)
        .map_err(|error| crate::error::AppError::Other(format!("系统打不开 {PING_URL}：{error}")))
}

#[cfg(not(desktop))]
#[tauri::command]
pub fn cmd_test_deep_link() -> crate::error::AppResult<()> {
    Err(crate::error::AppError::Other("这台设备不支持".into()))
}

#[tauri::command]
pub async fn cmd_take_deep_links(
    state: tauri::State<'_, crate::commands::courses::AppState>,
) -> crate::error::AppResult<Vec<ResolvedLink>> {
    Ok(resolve(&state.db, take_pending()).await)
}

/// 把 Markdown 里的 `[mm:ss]` / `[hh:mm:ss]` 时间戳写成指向这一讲那一秒的链接：
/// `[12:30](coursepilot://open?video=…&t=750)`。在 Obsidian、Typora 里看是一样的 12:30，一点就跳回来。
/// 已经是链接的（后面紧跟 `(`）、代码块和行内代码里的不动。
pub fn linkify_timestamps(markdown: &str, video_id: &str) -> String {
    let mut out = String::with_capacity(markdown.len() + 64);
    let mut in_fence = false;
    for (index, line) in markdown.split('\n').enumerate() {
        if index > 0 {
            out.push('\n');
        }
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            out.push_str(line);
            continue;
        }
        if in_fence {
            out.push_str(line);
            continue;
        }
        linkify_line(line, video_id, &mut out);
    }
    out
}

pub(crate) fn linkify_line(line: &str, video_id: &str, out: &mut String) {
    let bytes = line.as_bytes();
    let mut i = 0;
    let mut in_code = false;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'`' {
            in_code = !in_code;
        }
        if !in_code && b == b'[' && (i == 0 || bytes[i - 1] != b'!') {
            if let Some(close) = line[i + 1..].find(']') {
                let inner = &line[i + 1..i + 1 + close];
                let after = i + 1 + close + 1;
                let already_link = bytes.get(after) == Some(&b'(');
                if !already_link && is_clock(inner) {
                    if let Some(ms) = parse_time(inner) {
                        out.push_str(&format!("[{inner}]({})", open_url(video_id, ms)));
                        i = after;
                        continue;
                    }
                }
            }
        }
        // 按字符推进（中文是多字节）。
        let ch = line[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
}

/// `m:ss` / `mm:ss` / `mmm:ss` / `h:mm:ss`：和应用里笔记时间戳同一种写法。
pub(crate) fn is_clock(text: &str) -> bool {
    let parts: Vec<&str> = text.split(':').collect();
    if !(2..=3).contains(&parts.len()) {
        return false;
    }
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    parts.iter().all(|part| digits(part))
        && parts[0].len() <= 3
        && parts[1..].iter().all(|part| part.len() == 2)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_round_trip() {
        let url = open_url("a1b2-c3", 750_400);
        assert_eq!(url, "coursepilot://open?video=a1b2-c3&t=750");
        assert_eq!(
            parse(&url),
            Some(OpenTarget {
                video_id: "a1b2-c3".into(),
                ms: 750_000
            })
        );
    }

    #[test]
    fn accepts_clock_times_and_other_spellings() {
        assert_eq!(
            parse("coursepilot://open?video=v&t=12:30").unwrap().ms,
            750_000
        );
        assert_eq!(
            parse("coursepilot://open?video=v&t=1:02:03").unwrap().ms,
            3_723_000
        );
        assert_eq!(parse("coursepilot://open?video=v").unwrap().ms, 0);
        assert_eq!(parse("coursepilot:///open?video=v&t=5").unwrap().ms, 5_000);
    }

    #[test]
    fn ignores_anything_it_does_not_understand() {
        assert!(parse("https://open?video=v").is_none());
        assert!(parse("coursepilot://delete?video=v").is_none());
        assert!(parse("coursepilot://open?t=5").is_none());
        assert!(parse("coursepilot://open?video=&t=5").is_none());
        // 时间写坏了：照样打开视频，从头放。
        assert_eq!(parse("coursepilot://open?video=v&t=abc").unwrap().ms, 0);
        // 大到乘不下、或者大得离谱：同样从头放，不溢出成负数。
        assert_eq!(
            parse("coursepilot://open?video=v&t=9223372036854775807:59")
                .unwrap()
                .ms,
            0
        );
        assert_eq!(parse("coursepilot://open?video=v&t=1e300").unwrap().ms, 0);
        assert_eq!(parse_time("99999999999:00:00"), None);
    }

    #[test]
    fn queued_links_are_taken_once() {
        take_pending();
        assert!(enqueue("coursepilot://open?video=v&t=3"));
        assert!(!enqueue("coursepilot://nope"));
        assert_eq!(take_pending().len(), 1);
        assert!(take_pending().is_empty());
    }

    #[test]
    fn timestamps_in_markdown_become_links() {
        let md = "## 学习率\n- 太大会震荡 [07:10]\n- 衰减 [1:02:03] 和 [链接](https://x)\n\
                  ```\n代码里的 [00:01] 不动\n```\n行内 `[00:02]` 不动，已是链接的 [00:03](coursepilot://open?video=v&t=3) 不动";
        let out = linkify_timestamps(md, "v1");
        assert!(out.contains("[07:10](coursepilot://open?video=v1&t=430)"));
        assert!(out.contains("[1:02:03](coursepilot://open?video=v1&t=3723)"));
        assert!(out.contains("[链接](https://x)"));
        assert!(out.contains("代码里的 [00:01] 不动"));
        assert!(out.contains("`[00:02]`"));
        assert!(out.contains("[00:03](coursepilot://open?video=v&t=3) 不动"));
        assert!(!out.contains("[00:03](coursepilot://open?video=v1"));
    }

    #[test]
    fn recognises_the_self_test_link_and_app_bundles() {
        assert!(is_ping("coursepilot://ping"));
        assert!(!is_ping("coursepilot://open?video=v"));
        assert!(parse(PING_URL).is_none());
        assert!(running_from_app_bundle(std::path::Path::new(
            "/Applications/CoursePilot.app/Contents/MacOS/course-ai"
        )));
        assert!(!running_from_app_bundle(std::path::Path::new(
            "/Users/me/CoursePilot/course-ai/src-tauri/target/debug/course-ai"
        )));
    }
}
