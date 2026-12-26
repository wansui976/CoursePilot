//! 「跟着敲」：一讲里出现过的代码（怎么认见 `pipeline::code_snippets`），点了才请模型去抄。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use futures_util::StreamExt;
use serde::Serialize;
use tauri::{Emitter, State};

use crate::commands::ai::{refuse_images, vision_model};
use crate::commands::courses::AppState;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::profiles::AiTask;
use crate::llm::Provider;
use crate::pipeline::code_snippets::{self as code, Page, Snippet, Spot};

/// 同时抄几处。
const CONCURRENCY: usize = 3;

#[derive(Debug, Clone, PartialEq, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CodeSnippet {
    /// 重新认一遍后，同一段的 id 不变。
    pub id: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub start_ms: i64,
    #[cfg_attr(test, ts(type = "number"))]
    pub end_ms: i64,
    /// Markdown 围栏上的语言名，认不出是空的。
    pub lang: String,
    pub code: String,
    /// 从识别出的文字里来的：缩进可能不对。
    pub from_ocr: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct LectureCode {
    pub snippets: Vec<CodeSnippet>,
    /// 课件里有几处像代码：认的时候一处发一次图。
    #[cfg_attr(test, ts(type = "number"))]
    pub spots: usize,
    /// 认过没有。认过而 `snippets` 是空的，就是没认出代码。
    pub scanned: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CodeScanReport {
    /// 有几处没抄成，用的是识别出的文字。
    #[cfg_attr(test, ts(type = "number"))]
    pub failed: usize,
    /// 第一个原因。
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CodeScanProgress {
    #[cfg_attr(test, ts(type = "number"))]
    pub done: usize,
    #[cfg_attr(test, ts(type = "number"))]
    pub total: usize,
}

async fn spots(db: &Db, video_id: &str) -> AppResult<Vec<Spot>> {
    let pages: Vec<Page> = sqlx::query_as(
        "SELECT start_ms, end_ms, image_path, ocr_text FROM slides
         WHERE video_id=? AND ocr_text IS NOT NULL AND ocr_text<>'' ORDER BY start_ms, page_no",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?;
    Ok(code::code_pages(&pages))
}

pub async fn lecture_code(db: &Db, video_id: &str) -> AppResult<LectureCode> {
    let snippets = sqlx::query_as(
        "SELECT id, start_ms, end_ms, lang, code, source='ocr' AS from_ocr FROM code_snippets
         WHERE video_id=? ORDER BY start_ms, rowid",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?;
    let scanned =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM code_snippet_scans WHERE video_id=?)")
            .bind(video_id)
            .fetch_one(&db.pool)
            .await?;
    Ok(LectureCode {
        snippets,
        spots: spots(db, video_id).await?.len(),
        scanned,
    })
}

async fn save(db: &Db, video_id: &str, snippets: &[Snippet]) -> AppResult<()> {
    let mut tx = db.begin_write().await?;
    sqlx::query("DELETE FROM code_snippets WHERE video_id=?")
        .bind(video_id)
        .execute(&mut *tx)
        .await?;
    let mut previous = (i64::MIN, 0);
    for snippet in snippets {
        let nth = if snippet.start_ms == previous.0 {
            previous.1 + 1
        } else {
            0
        };
        previous = (snippet.start_ms, nth);
        sqlx::query(
            "INSERT INTO code_snippets(id, video_id, start_ms, end_ms, lang, code, source)
             VALUES (?,?,?,?,?,?,?)",
        )
        .bind(format!("{}-{nth}", snippet.start_ms))
        .bind(video_id)
        .bind(snippet.start_ms)
        .bind(snippet.end_ms)
        .bind(&snippet.lang)
        .bind(&snippet.code)
        .bind(if snippet.vision { "vision" } else { "ocr" })
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query(
        "INSERT INTO code_snippet_scans(video_id, scanned_at) VALUES (?,?)
         ON CONFLICT(video_id) DO UPDATE SET scanned_at=excluded.scanned_at",
    )
    .bind(video_id)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn canceled(cancel: &AtomicBool) {
    while !cancel.load(Ordering::SeqCst) {
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

/// 认一遍，写好才换掉旧的。`vision` 是能看图的模型，没有就用识别出的文字。
async fn scan(
    db: &Db,
    video_id: &str,
    vision: Option<(&Provider, &str)>,
    cancel: &AtomicBool,
    on_progress: &mut (dyn FnMut(CodeScanProgress) + Send),
) -> AppResult<CodeScanReport> {
    if vision.is_some() {
        // 课件从别的设备同步来时没带图，看图抄之前先补上；补不上的那处退回识别出的文字。
        if let Err(error) =
            crate::sync::slide_images::ensure_with_saved_config(db, video_id, &|_, _| {}).await
        {
            tracing::warn!(%video_id, %error, "课件图没取全");
        }
    }
    let spots = spots(db, video_id).await?;
    let mut report = CodeScanReport {
        failed: 0,
        error: None,
    };
    let Some((provider, model)) = vision else {
        let read = spots.iter().filter_map(code::ocr_snippet).collect();
        save(db, video_id, &code::join(read)).await?;
        return Ok(report);
    };

    // 图不在这台设备上的（从别的设备同步来，还没取到）没法请模型看，用识别出的文字，不算失败。
    let seen: Vec<(usize, &code::Spot)> = spots
        .iter()
        .enumerate()
        .filter(|(_, spot)| !spot.page.image_path.is_empty())
        .collect();
    let total = seen.len();
    on_progress(CodeScanProgress { done: 0, total });
    let mut read: Vec<Option<Vec<Snippet>>> = vec![None; spots.len()];
    {
        let mut jobs = Vec::with_capacity(total);
        for (i, spot) in seen {
            jobs.push(async move { (i, code::vision_snippets(provider, model, spot).await) });
        }
        let mut stream = futures_util::stream::iter(jobs).buffer_unordered(CONCURRENCY);
        let mut done = 0;
        loop {
            let next = tokio::select! {
                next = stream.next() => next,
                _ = canceled(cancel) => return Err(AppError::Cancelled("已停止".into())),
            };
            let Some((i, result)) = next else { break };
            match result {
                Ok(snippets) => read[i] = Some(snippets),
                // 账号出了问题、头一处就被拒（模型看不了图）：换哪一页都是同一个结局。
                Err(error)
                    if error.is_account_failure()
                        || error.is_permanent() && read.iter().all(Option::is_none) =>
                {
                    return Err(error)
                }
                Err(error) => {
                    report.failed += 1;
                    report.error.get_or_insert(error.to_string());
                }
            }
            done += 1;
            on_progress(CodeScanProgress { done, total });
        }
    }
    // 一处都没抄成：旧的留着，把原因说出来。
    if total > 0 && report.failed == total {
        return Err(AppError::Other(report.error.unwrap_or_default()));
    }
    let snippets = spots
        .iter()
        .zip(read)
        .flat_map(|(spot, read)| {
            read.unwrap_or_else(|| code::ocr_snippet(spot).into_iter().collect())
        })
        .collect();
    save(db, video_id, &code::join(snippets)).await?;
    Ok(report)
}

#[tauri::command]
pub async fn cmd_lecture_code(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<LectureCode> {
    lecture_code(&state.db, &video_id).await
}

fn task_id(video_id: &str) -> String {
    format!("code-scan:{video_id}")
}

/// 进度走 `code-scan:<videoId>`，`cmd_cancel_code_scan` 叫停；停下时旧的都还在。
#[tauri::command]
pub async fn cmd_scan_lecture_code(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<CodeScanReport> {
    const TASKS: [AiTask; 3] = [AiTask::Notes, AiTask::Assistant, AiTask::Quiz];
    let task = task_id(&video_id);
    let registration = state
        .register_task_if_free(&task)
        .ok_or_else(|| AppError::Conflict("正在认这一讲的代码".into()))?;
    let cancel = registration.cancel_token();
    let vision = match vision_model(&state.db, &TASKS, "笔记").await {
        Ok(found) => Some(found),
        // 没配模型、配的都看不了图：用识别出的文字。
        Err(AppError::Config(_)) => None,
        Err(error) => return Err(error),
    };
    let result = crate::usage_log::scoped(
        crate::usage_log::UsageScope::video(&video_id),
        scan(
            &state.db,
            &video_id,
            vision
                .as_ref()
                .map(|(provider, model, _)| (provider, model.as_str())),
            &cancel,
            &mut |progress| {
                let _ = app.emit(&task, progress);
            },
        ),
    )
    .await;
    match &vision {
        Some((_, model, tested)) => refuse_images(result, model, *tested, "笔记"),
        None => result,
    }
}

#[tauri::command]
pub async fn cmd_cancel_code_scan(state: State<'_, AppState>, video_id: String) -> AppResult<()> {
    state.cancel(&task_id(&video_id));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::ChatResponse;

    const TYPED: &str = "def f(x):\nreturn x + 1\nprint(f(1))";

    /// 一讲，几页课件：`(开始秒, 识别出的文字)`，截图都在。
    async fn lecture(pages: &[(i64, &str)]) -> (Db, tempfile::TempDir) {
        let db = Db::connect_and_migrate(&crate::db::test_db_path("code_snippets"))
            .await
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let course = crate::commands::courses::create_course(&db, "Python".into(), "/tmp".into())
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,file_path,source_type,data_dir,order_index,processed_status,created_at)
             VALUES ('v',?,'函数','','local','',0,'done',0)",
        )
        .bind(&course.id)
        .execute(&db.pool)
        .await
        .unwrap();
        for (n, (start, text)) in pages.iter().enumerate() {
            let image = dir.path().join(format!("{n}.jpg"));
            std::fs::write(&image, b"jpg").unwrap();
            sqlx::query(
                "INSERT INTO slides(video_id,image_path,start_ms,end_ms,page_no,ocr_text) VALUES ('v',?,?,?,?,?)",
            )
            .bind(image.to_string_lossy().to_string())
            .bind(start * 1000)
            .bind(start * 1000 + 30_000)
            .bind(n as i64 + 1)
            .bind(text)
            .execute(&db.pool)
            .await
            .unwrap();
        }
        (db, dir)
    }

    fn says(reply: &str) -> ChatResponse {
        ChatResponse {
            content: reply.into(),
            ..Default::default()
        }
    }

    async fn run(db: &Db, provider: Option<&Provider>) -> AppResult<CodeScanReport> {
        scan(
            db,
            "v",
            provider.map(|provider| (provider, "m")),
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .await
    }

    #[tokio::test]
    async fn a_lecture_offers_its_code_before_anything_is_sent() {
        let (db, _dir) = lecture(&[(0, "函数是什么"), (60, TYPED)]).await;
        let found = lecture_code(&db, "v").await.unwrap();
        assert_eq!((found.spots, found.scanned), (1, false));
        assert!(found.snippets.is_empty());
    }

    #[tokio::test]
    async fn copies_replace_the_old_ones_and_keep_their_ids() {
        let (db, dir) = lecture(&[
            (60, TYPED),
            (200, "SELECT a\nFROM t\nWHERE a > 1;\nSELECT b FROM t;"),
        ])
        .await;
        // 没有能看图的模型：用识别出的文字，标上缩进可能不对。
        run(&db, None).await.unwrap();
        let before = lecture_code(&db, "v").await.unwrap();
        assert!(before.scanned && before.snippets.iter().all(|s| s.from_ocr));
        assert_eq!(before.snippets.len(), 2);

        // 几页是同时问的，谁先拿到剧本里的哪一句不一定；第二页的图读不出来，就只有第一页会问到模型。
        std::fs::remove_file(dir.path().join("1.jpg")).unwrap();
        let model = Provider::Scripted {
            steps: std::sync::Mutex::new(vec![says(
                "```python\ndef f(x):\n    return x + 1\nprint(f(1))\n```\n```python\nimport os\nos.getcwd()\n```",
            )]),
        };
        let report = run(&db, Some(&model)).await.unwrap();
        assert_eq!(report.failed, 1);
        let after = lecture_code(&db, "v").await.unwrap().snippets;
        let ids: Vec<&str> = after.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["60000-0", "60000-1", "200000-0"]);
        assert_eq!(ids[0], before.snippets[0].id);
        assert_eq!(after[0].code, "def f(x):\n    return x + 1\nprint(f(1))");
        assert_eq!(
            after.iter().map(|s| s.from_ocr).collect::<Vec<_>>(),
            [false, false, true]
        );
    }

    #[tokio::test]
    async fn a_page_that_fails_falls_back_and_a_dead_model_changes_nothing() {
        let (db, dir) = lecture(&[(60, TYPED), (200, "const a = 1;\nconsole.log(a);")]).await;
        std::fs::remove_file(dir.path().join("0.jpg")).unwrap();
        let model = Provider::Mock {
            canned: "```js\nconst a = 1;\nconsole.log(a);\n```".into(),
        };
        let report = run(&db, Some(&model)).await.unwrap();
        assert_eq!(report.failed, 1);
        assert!(report.error.unwrap().contains("读不出来"));
        let kept = lecture_code(&db, "v").await.unwrap().snippets;
        assert_eq!(
            kept.iter().map(|s| s.from_ocr).collect::<Vec<_>>(),
            [true, false]
        );

        // 模型看不了图：第一处被拒就停，之前认的还在。
        let blind = Provider::Failing {
            permanent: true,
            message: "HTTP 400".into(),
            calls: Default::default(),
        };
        std::fs::write(dir.path().join("0.jpg"), b"jpg").unwrap();
        assert!(run(&db, Some(&blind)).await.is_err());
        assert_eq!(lecture_code(&db, "v").await.unwrap().snippets, kept);
    }

    #[tokio::test]
    async fn finding_nothing_is_remembered() {
        let (db, _dir) = lecture(&[(60, TYPED)]).await;
        let model = Provider::Mock {
            canned: "没有".into(),
        };
        run(&db, Some(&model)).await.unwrap();
        let found = lecture_code(&db, "v").await.unwrap();
        assert!(found.scanned && found.snippets.is_empty());
    }

    #[tokio::test]
    async fn stopping_keeps_what_was_there() {
        let (db, _dir) = lecture(&[(60, TYPED)]).await;
        run(&db, None).await.unwrap();
        let before = lecture_code(&db, "v").await.unwrap();
        // 一个不回话的模型。
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let silent = Provider::OpenAi {
            base_url: format!("http://{}/v1", listener.local_addr().unwrap()),
            api_key: "k".into(),
            client: reqwest::Client::builder().no_proxy().build().unwrap(),
            max_tokens: None,
            thinking: false,
        };
        let stopped = scan(
            &db,
            "v",
            Some((&silent, "m")),
            &AtomicBool::new(true),
            &mut |_| {},
        )
        .await;
        assert_eq!(stopped.unwrap_err().kind(), "cancelled");
        assert_eq!(lecture_code(&db, "v").await.unwrap(), before);
    }
}
