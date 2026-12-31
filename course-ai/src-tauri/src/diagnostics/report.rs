//! 拼诊断信息的正文。

use super::log_file;
use super::redact::{host_note, scrub, shorten, Known};
use crate::commands::settings::get_setting;
use crate::db::Db;
use crate::downloads::DownloadJob;
use crate::error::AppResult;
use crate::sidecar;
use chrono::{Local, TimeZone as _};
use serde::Deserialize;
use std::fmt::Write as _;

/// 正文第一行，存文件时也靠它认。
pub const HEADING: &str = "CoursePilot 诊断信息";
/// GitHub 一条 issue 最多 65536 个字符：整份贴得进去，还给用户自己的描述留一点。
const MAX_REPORT_CHARS: usize = 60_000;
const MAX_LOG_LINES: usize = 400;
const MAX_FAILURES: i64 = 20;

/// 只有界面知道的几样。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct UiInfo {
    pub language: String,
    pub theme: String,
    /// 「1280×820 @2x」。
    pub window: String,
    pub user_agent: String,
}

pub async fn build(db: &Db, ui: &UiInfo, downloads: &[DownloadJob]) -> AppResult<String> {
    let known = known_names(db).await?;
    let log = log_file::recent(MAX_LOG_LINES);
    let mut head = String::new();
    let now = Local::now();
    let _ = writeln!(head, "{HEADING}");
    let _ = writeln!(head, "{}", now.format("%Y-%m-%d %H:%M %:z"));
    let _ = writeln!(
        head,
        "课程、视频和文件的名字，文件位置，自己的服务器地址，账号和 Key 都已去掉。"
    );
    section(&mut head, "应用", &app_lines(db, ui).await?);
    section(&mut head, "设置", &setting_lines(db).await?);
    section(&mut head, "没处理成的", &failure_lines(db, &known).await?);
    section(&mut head, "没下成的", &download_lines(downloads, &known));
    section(&mut head, "同步", &sync_lines(db, &known).await?);
    Ok(with_log(
        head,
        log.iter().map(|line| known.hide(line)).collect(),
    ))
}

/// 日志接在最后，放不下就从最旧的开始去掉：最近的几条才说得清刚才出了什么事。
fn with_log(mut head: String, log: Vec<String>) -> String {
    let budget = MAX_REPORT_CHARS.saturating_sub(head.chars().count() + 40);
    let mut used = 0;
    let mut from = log.len();
    while from > 0 {
        let size = log[from - 1].chars().count() + 1;
        if used + size > budget {
            break;
        }
        used += size;
        from -= 1;
    }
    let _ = writeln!(head, "\n## 日志（{} 条）", log.len() - from);
    for line in &log[from..] {
        let _ = writeln!(head, "{line}");
    }
    head
}

/// 空的一节不写。
fn section(out: &mut String, title: &str, lines: &[String]) {
    if lines.is_empty() {
        return;
    }
    let _ = writeln!(out, "\n## {title}");
    for line in lines {
        let _ = writeln!(out, "{line}");
    }
}

async fn app_lines(db: &Db, ui: &UiInfo) -> AppResult<Vec<String>> {
    let schema: Option<i64> = sqlx::query_scalar("SELECT MAX(version) FROM _sqlx_migrations")
        .fetch_one(&db.pool)
        .await?;
    let size: i64 = sqlx::query_scalar(
        "SELECT page_count * page_size FROM pragma_page_count(), pragma_page_size()",
    )
    .fetch_one(&db.pool)
    .await?;
    let (courses, videos, online, documents): (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM courses WHERE deleted_at IS NULL),
                COUNT(*),
                COALESCE(SUM(source_type='bilibili' AND COALESCE(file_path,'')=''),0),
                COALESCE(SUM(COALESCE(source_uri,'') LIKE 'document:%'),0)
         FROM videos WHERE deleted_at IS NULL",
    )
    .fetch_one(&db.pool)
    .await?;
    let mut lines = vec![
        format!(
            "版本 {}{} · 资料库版本 {}",
            env!("CARGO_PKG_VERSION"),
            if cfg!(debug_assertions) {
                "（开发版）"
            } else {
                ""
            },
            schema.unwrap_or(0),
        ),
        format!("系统 {} · {}", system_name(), std::env::consts::ARCH),
        format!(
            "内存 {}",
            crate::llm::local::total_memory_bytes().map_or("不知道".into(), |bytes| {
                format!("{:.0} GB", bytes as f64 / 1_073_741_824.0)
            })
        ),
        format!("界面 {} · {} · {}", ui.language, ui.theme, ui.window),
    ];
    if let Ok(version) = tauri::webview_version() {
        lines.push(format!("网页引擎 {version}"));
    }
    if !ui.user_agent.is_empty() {
        lines.push(shorten(&ui.user_agent, 300));
    }
    lines.push(format!(
        "资料 {courses} 门课，{videos} 讲（在线看 {online}，教材 {documents}）· 资料库 {:.0} MB",
        size as f64 / 1_048_576.0
    ));
    Ok(lines)
}

/// 直接写出值的设置：都是几选一或开关，里面没有用户自己填的东西。
const PLAIN_SETTINGS: &[(&str, &str)] = &[
    ("asr_backend", "语音识别"),
    ("asr_model", "识别模型"),
    ("asr_language", "识别语言"),
    ("asr_gpu", "识别用显卡"),
    ("ocr_backend", "课件认字"),
    ("semantic_backend", "语义检索"),
    ("auto_process_imports", "导入后立刻处理"),
    ("subtitle_autocorrect", "字幕纠错"),
    ("slides_auto_extract", "自动提取课件"),
    ("slide_formula_vision", "公式页交给大模型"),
];

async fn setting_lines(db: &Db) -> AppResult<Vec<String>> {
    let mut lines = Vec::new();
    let mut plain = Vec::new();
    for (key, label) in PLAIN_SETTINGS {
        if let Some(value) = get_setting(db, key)
            .await?
            .filter(|value| !value.trim().is_empty())
        {
            plain.push(format!("{label} {}", scrub(&shorten(&value, 60))));
        }
    }
    lines.push(if plain.is_empty() {
        "识别、课件、检索都是默认设置".into()
    } else {
        plain.join(" · ")
    });

    // 坏掉的配置本身就是线索，照实写，不让整份导不出来。
    match crate::llm::profiles::parse_profiles(get_setting(db, "llm_profiles").await?.as_deref()) {
        Err(error) => lines.push(format!("大模型配置读不懂：{}", scrub(&error.to_string()))),
        Ok(profiles) if profiles.is_empty() => lines.push("大模型 没配".into()),
        Ok(profiles) => {
            for profile in &profiles {
                let key = if !profile.requires_key() {
                    "不用 Key"
                } else if crate::llm::keychain::has_api_key(db, &profile.id)
                    .await
                    .unwrap_or(false)
                {
                    "有 Key"
                } else {
                    "没有 Key"
                };
                lines.push(format!(
                    "大模型 {:?} · {} · {} · {key}",
                    profile.kind,
                    url_host(&profile.base_url),
                    scrub(&shorten(&profile.model, 80)),
                ));
            }
        }
    }

    let proxy = crate::net_proxy::active();
    lines.push(format!("代理 {:?}", proxy.settings.mode));

    if cfg!(desktop) {
        let tools = [
            &sidecar::FFMPEG,
            &sidecar::YTDLP,
            &sidecar::LLAMA_SERVER,
            &sidecar::TESSERACT,
        ];
        let found: Vec<String> = tools
            .iter()
            .map(|spec| {
                let there = sidecar::resolve(spec, None).is_ok();
                format!("{} {}", spec.name, if there { "有" } else { "没找到" })
            })
            .collect();
        lines.push(format!("附带的程序 {}", found.join(" · ")));
    }
    Ok(lines)
}

async fn failure_lines(db: &Db, known: &Known) -> AppResult<Vec<String>> {
    let rows: Vec<(
        String,
        Option<String>,
        Option<i64>,
        String,
        Option<String>,
        Option<i64>,
    )> = sqlx::query_as(
        "SELECT j.stage, j.message, j.finished_at, v.source_type, v.source_uri, v.duration_ms
             FROM processing_jobs j JOIN videos v ON v.id = j.video_id
             WHERE j.status = 'failed' AND v.deleted_at IS NULL
             ORDER BY j.finished_at DESC LIMIT ?",
    )
    .bind(MAX_FAILURES)
    .fetch_all(&db.pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(stage, message, at, source, uri, duration)| {
            let kind = match uri.as_deref().and_then(|uri| uri.strip_prefix("document:")) {
                Some(rest) => format!("教材 {}", rest.split(':').next().unwrap_or("")),
                None => source,
            };
            let minutes = duration.map_or(String::new(), |ms| format!(" {} 分钟", ms / 60_000));
            format!(
                "{} {stage} · {kind}{minutes} · {}",
                when(at),
                known
                    .hide(&scrub(message.as_deref().unwrap_or("没有写原因")))
                    .replace('\n', " ⏎ ")
            )
        })
        .collect())
}

fn download_lines(downloads: &[DownloadJob], known: &Known) -> Vec<String> {
    downloads
        .iter()
        .filter_map(|job| {
            let error = job.error.as_deref()?;
            Some(format!(
                "{} · {}",
                url_host(&job.url),
                known.hide(&scrub(error)).replace('\n', " ⏎ ")
            ))
        })
        .take(MAX_FAILURES as usize)
        .collect()
}

async fn sync_lines(db: &Db, known: &Known) -> AppResult<Vec<String>> {
    use crate::sync::remote;
    if !remote::is_enabled(db).await? {
        return Ok(Vec::new());
    }
    let state = remote::state();
    let url = get_setting(db, remote::SETTING_URL)
        .await?
        .unwrap_or_default();
    let mut lines = vec![format!(
        "网盘 {} · 上次成功 {}",
        url_host(&url),
        when(state.last_success_at)
    )];
    if let Some(error) = &state.last_error {
        lines.push(format!("上次没成 {}", known.hide(&scrub(error))));
    }
    let (waiting, conflicts): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM sync_outbox), (SELECT COUNT(*) FROM sync_conflicts)",
    )
    .fetch_one(&db.pool)
    .await?;
    lines.push(format!("等着发 {waiting} 条，冲突 {conflicts} 条"));
    Ok(lines)
}

/// 这台设备上真有的名字，日志里碰到就换掉。
async fn known_names(db: &Db) -> AppResult<Known> {
    let mut known = Known::default();
    // 每张表各查一次；哪张读不出来就当没有，后面还有按样子过滤的那一道。
    for (sql, label) in [
        ("SELECT name FROM courses", "‹课程›"),
        ("SELECT name FROM folders", "‹文件夹›"),
        ("SELECT title FROM videos", "‹视频›"),
        ("SELECT title FROM online_study_videos", "‹视频›"),
        ("SELECT title FROM subscriptions", "‹订阅›"),
        ("SELECT name FROM exam_plans", "‹考试›"),
        ("SELECT name FROM assistant_skills", "‹技能›"),
        ("SELECT name FROM concepts", "‹知识点›"),
    ] {
        for name in sqlx::query_scalar::<_, String>(sql)
            .fetch_all(&db.pool)
            .await?
        {
            if label == "‹视频›" {
                known.add(&crate::export::display_title(&name), label);
            }
            known.add(&name, label);
        }
    }
    for key in [
        crate::sync::remote::SETTING_USER,
        crate::sync::remote::SETTING_FOLDER,
    ] {
        if let Some(value) = get_setting(db, key).await? {
            known.add(&value, "‹账号›");
        }
    }
    if let Ok(profiles) =
        crate::llm::profiles::parse_profiles(get_setting(db, "llm_profiles").await?.as_deref())
    {
        for profile in &profiles {
            known.add(&profile.name, "‹模型配置›");
        }
    }
    known.sort();
    Ok(known)
}

fn url_host(url: &str) -> String {
    reqwest::Url::parse(url.trim())
        .ok()
        .and_then(|url| url.host_str().map(host_note))
        .unwrap_or_else(|| "‹地址›".into())
}

fn when(at: Option<i64>) -> String {
    at.and_then(|ms| Local.timestamp_millis_opt(ms).single())
        .map_or("没有时间".into(), |at| {
            at.format("%m-%d %H:%M").to_string()
        })
}

/// 「macOS 15.2」「Windows 10.0.22631」；手机上只有系统名，版本在界面那行里。
fn system_name() -> String {
    let version = system_version().unwrap_or_default();
    let name = match std::env::consts::OS {
        "macos" => "macOS",
        "windows" => "Windows",
        "ios" => "iOS",
        "android" => "Android",
        other => other,
    };
    format!("{name} {version}").trim_end().to_string()
}

#[cfg(target_os = "macos")]
fn system_version() -> Option<String> {
    let plist = std::fs::read_to_string("/System/Library/CoreServices/SystemVersion.plist").ok()?;
    let after = plist.split("<key>ProductVersion</key>").nth(1)?;
    let value = after.split("<string>").nth(1)?.split("</string>").next()?;
    Some(value.trim().to_string())
}

#[cfg(target_os = "windows")]
fn system_version() -> Option<String> {
    use std::os::windows::process::CommandExt as _;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    // 中文系统上是「Microsoft Windows [版本 10.0.22631.4602]」、GBK 编码，只取里面的数字。
    let output = std::process::Command::new("cmd")
        .args(["/C", "ver"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout).into_owned();
    text.split(|c: char| !(c.is_ascii_digit() || c == '.'))
        .find(|part| part.matches('.').count() >= 2)
        .map(str::to_string)
}

#[cfg(target_os = "linux")]
fn system_version() -> Option<String> {
    let release = std::fs::read_to_string("/etc/os-release").ok()?;
    release
        .lines()
        .find_map(|line| line.strip_prefix("PRETTY_NAME="))
        .map(|value| value.trim_matches('"').to_string())
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
fn system_version() -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::settings::set_setting;
    use tempfile::tempdir;

    async fn library() -> (tempfile::TempDir, Db) {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "张三的高数".into(),
            "/Users/zhangsan/高数".into(),
        )
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,source_type,file_path,duration_ms,order_index,data_dir,processed_status,created_at)
             VALUES('v1',?,'第三讲 洛必达法则.mp4','local','/Users/zhangsan/高数/第三讲 洛必达法则.mp4',2700000,0,'/tmp/v1','failed',0)",
        )
        .bind(&course.id)
        .execute(&db.pool)
        .await
        .unwrap();
        (dir, db)
    }

    #[tokio::test]
    async fn the_report_names_no_course_file_server_or_key() {
        let (_dir, db) = library().await;
        sqlx::query(
            "INSERT INTO processing_jobs(id,video_id,stage,status,progress,message,finished_at)
             VALUES('j1','v1','asr','failed',0,
               '第三讲 洛必达法则 没识别成：/Users/zhangsan/高数/第三讲 洛必达法则.mp4: Invalid data',1700000000000)",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        set_setting(
            &db,
            "llm_profiles",
            r#"[{"id":"p1","name":"我的中转","kind":"openai","base_url":"https://llm.zhangsan.com/v1","model":"deepseek-chat"}]"#,
        )
        .await
        .unwrap();
        set_setting(&db, "remote_sync_enabled", "1").await.unwrap();
        set_setting(&db, "remote_sync_url", "https://pan.zhangsan.com/dav/")
            .await
            .unwrap();
        set_setting(&db, "remote_sync_user", "zhangsan@example.com")
            .await
            .unwrap();

        let report = build(&db, &UiInfo::default(), &[]).await.unwrap();
        for private in ["zhangsan", "张三", "高数", "洛必达", "我的中转", "第三讲"] {
            assert!(!report.contains(private), "带出了「{private}」：\n{report}");
        }
        // 查问题要看的都在。
        assert!(report.starts_with(HEADING));
        assert!(report.contains("Invalid data"));
        assert!(report.contains("asr · local 45 分钟"));
        assert!(report.contains("deepseek-chat · 没有 Key"));
        assert!(report.contains("1 门课，1 讲"));
        assert!(report.contains(env!("CARGO_PKG_VERSION")));
    }

    #[tokio::test]
    async fn a_broken_config_does_not_stop_the_export() {
        let (_dir, db) = library().await;
        set_setting(&db, "llm_profiles", "{坏了").await.unwrap();
        let report = build(&db, &UiInfo::default(), &[]).await.unwrap();
        assert!(report.contains("大模型配置读不懂"));
    }

    #[test]
    fn a_long_log_loses_its_oldest_lines() {
        let log: Vec<String> = (0..2_000)
            .map(|i| format!("{i} {}", "字".repeat(100)))
            .collect();
        let report = with_log("头\n".into(), log);
        assert!(report.chars().count() <= MAX_REPORT_CHARS);
        assert!(report.contains("\n1999 "));
        assert!(!report.contains("\n0 "));
    }
}
