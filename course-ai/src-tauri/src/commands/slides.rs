use crate::commands::courses::AppState;
use crate::commands::online_lecture;
use crate::commands::tools::{
    aliyun_ocr_config, deepseek_ocr_config, ocr_langs, resolve_ocr_backend,
};
use crate::commands::videos::Video;
use crate::error::{AppError, AppResult};
use crate::pipeline::audio::TempAudio;
use crate::pipeline::bilibili_stream::Saved;
use crate::pipeline::crop_detect::{CropInsets, NO_CROP};
use crate::pipeline::{aliyun_ocr, deepseek_ocr, ocr, slide_formula, slides};
use serde::Serialize;
use std::path::Path;
use tauri::{Emitter, State};
use uuid::Uuid;

#[derive(Serialize, sqlx::FromRow)]
pub struct SlideRow {
    pub id: i64,
    pub video_id: String,
    pub image_path: String,
    pub composed_path: Option<String>,
    pub start_ms: i64,
    pub end_ms: Option<i64>,
    pub page_no: i64,
    pub ocr_text: Option<String>,
    /// 文字换成了导入的 PPT 第几页的原文（从 1 起）；NULL 是 OCR 认的或还没认。
    pub deck_page: Option<i64>,
    /// 截这张图时裁掉的黑边（原视频画面的四边占比）；NULL 是没裁。手写批注按它换算坐标。
    pub crop_top: Option<f64>,
    pub crop_right: Option<f64>,
    pub crop_bottom: Option<f64>,
    pub crop_left: Option<f64>,
}

#[derive(Serialize, sqlx::FromRow)]
pub struct ScreenshotRow {
    pub id: i64,
    pub video_id: String,
    pub image_path: String,
    pub at_ms: i64,
    pub created_at: i64,
}

/// 库里存的黑边四边占比（导入时 cropdetect 探测）；未探测或无黑边时为 None。
fn video_crop(video: &Video) -> Option<CropInsets> {
    let insets = CropInsets {
        top: video.crop_top?,
        right: video.crop_right?,
        bottom: video.crop_bottom?,
        left: video.crop_left?,
    };
    (insets != NO_CROP).then_some(insets)
}

async fn load_video(state: &AppState, video_id: &str) -> AppResult<Video> {
    sqlx::query_as("SELECT * FROM videos WHERE id=? AND deleted_at IS NULL")
        .bind(video_id)
        .fetch_optional(&state.db.pool)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("video {video_id}")))
}

async fn current_slide_paths(state: &AppState, video_id: &str) -> AppResult<Vec<String>> {
    Ok(sqlx::query_scalar(
        "SELECT image_path FROM slides WHERE video_id=?
         UNION
         SELECT composed_path FROM slides WHERE video_id=? AND composed_path IS NOT NULL",
    )
    .bind(video_id)
    .bind(video_id)
    .fetch_all(&state.db.pool)
    .await?)
}

fn remove_files(paths: &[String]) {
    for path in paths {
        let _ = std::fs::remove_file(path);
    }
}

async fn image_path_is_registered(
    state: &AppState,
    video_id: &str,
    image_path: &str,
) -> AppResult<bool> {
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM (
            SELECT image_path FROM slides WHERE video_id=? AND image_path=?
            UNION ALL
            SELECT image_path FROM screenshots WHERE video_id=? AND image_path=?
        )",
    )
    .bind(video_id)
    .bind(image_path)
    .bind(video_id)
    .bind(image_path)
    .fetch_one(&state.db.pool)
    .await?;
    Ok(count > 0)
}

/// 课件提取的进度/结束事件，走 `slides-extract:<request_id>`（与知识点分析同一套约定）。
#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ExtractEvent {
    Progress {
        phase: String,
        done: usize,
        total: usize,
    },
}

/// 课件从哪个文件里截。
///
/// iOS 上 AV1 原件 AVFoundation 打不开（截帧报「Cannot Open」，整次提取作废），而导入时已经在转
/// `data_dir/playable.mp4`：等它转完就用它截。转码失败或没转起来就直说原因，不要甩一个 AVFoundation 错误码。
/// 其他平台（以及不需要转码的视频）直接用原件。
async fn slide_source(
    app: &tauri::AppHandle,
    video: &crate::commands::videos::Video,
    cancel: &std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> AppResult<std::path::PathBuf> {
    let original = std::path::PathBuf::from(&video.file_path);
    #[cfg(target_os = "ios")]
    if let Some(target) = crate::commands::transcode::plan(&original, &video.data_dir) {
        use crate::commands::transcode::{ensure_transcode, transcoded_ready, TranscodeJobs};
        use tauri::Manager;
        let jobs = app
            .try_state::<std::sync::Arc<TranscodeJobs>>()
            .map(|jobs| jobs.inner().clone());
        if let Some(jobs) = &jobs {
            let _ = ensure_transcode(
                jobs.clone(),
                &video.id,
                &video.file_path,
                &video.data_dir,
                false,
            );
        }
        loop {
            if transcoded_ready(&target) {
                return Ok(target);
            }
            if cancel.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(AppError::Pipeline("已取消".into()));
            }
            if !jobs.as_ref().is_some_and(|jobs| jobs.is_running(&video.id)) {
                return Err(AppError::Pipeline(
                    "这个视频是 AV1 编码，这台设备直接解不了；端上转码没成功，课件截不出来。\
                     在视频页重试转码，转好后再提取课件"
                        .into(),
                ));
            }
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        }
    }
    let _ = (app, cancel);
    Ok(original)
}

/// 提取课件页的核心流程，供命令与导入后的自动流水线共用：调用方给取消标志与进度回调，
/// 这里只管「按帧变化找页 → 落盘 → 写库 → 清理旧页」。
pub async fn extract_slides_for_video(
    app: &tauri::AppHandle,
    state: &AppState,
    video_id: &str,
    threshold: Option<f64>,
    cancel: &std::sync::Arc<std::sync::atomic::AtomicBool>,
    on_progress: &mut (dyn FnMut(slides::ExtractProgress) + Send),
) -> AppResult<usize> {
    let mut video = load_video(state, video_id).await?;
    let online = online_lecture::streams(&video);
    if online && cfg!(any(target_os = "android", target_os = "ios")) {
        return Err(AppError::Pipeline(
            "在线看的讲次要在电脑上提取课件，提取好了会同步过来".into(),
        ));
    }
    let previous_paths = current_slide_paths(state, video_id).await?;
    // 每次提取写进独立目录。旧页只有在新文件和数据库都成功后才会被清理。
    let extraction_root = Path::new(&video.data_dir)
        .join("slide-extractions")
        .join(Uuid::new_v4().to_string());
    // 在线看的讲次没有文件：先把最小的一路画面取下来找翻页，用完就删；每页的图另外取清楚的。
    let skim = extraction_root.join("skim.mp4");
    let _skim = TempAudio::file(&skim);
    let source = if online {
        tokio::fs::create_dir_all(&extraction_root).await?;
        let fetched = online_lecture::save(&state.db, &video, Saved::Skim, &skim, |done, total| {
            if cancel.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(slides::cancelled());
            }
            on_progress(slides::ExtractProgress::fetch(done, total));
            Ok(())
        });
        if let Err(error) = fetched.await {
            let _ = std::fs::remove_dir_all(&extraction_root);
            return Err(error);
        }
        skim.clone()
    } else {
        slide_source(app, &video, cancel).await?
    };
    // 黑边探测结果本来由导入时写库、播放器兜底补测。播放器那边的「去黑边」已经
    // 撤掉，课件提取成了唯一的消费者——所以缺就自己补一次，否则老视频截出来的
    // 课件页会一直带着黑边。测完写库，下次直接用。
    if video.crop_top.is_none() {
        let picture = if online {
            source.clone()
        } else {
            std::path::PathBuf::from(&video.file_path)
        };
        crate::commands::videos::apply_detected_crop(&state.db, &mut video, picture).await;
    }
    let clip_at = |at_ms: i64| -> futures_util::future::BoxFuture<'_, _> {
        Box::pin(online_lecture::clip_at(&state.db, &video, at_ms))
    };
    let extracted = slides::extract_slides(
        &source,
        &extraction_root,
        slides::ExtractOptions {
            block_delta: threshold,
            duration_ms: video.duration_ms,
            crop: video_crop(&video),
        },
        online.then_some(&clip_at),
        cancel,
        on_progress,
    )
    .await;
    let frames = match extracted {
        Ok(frames) => frames,
        Err(error) => {
            let _ = std::fs::remove_dir_all(&extraction_root);
            return Err(error);
        }
    };
    let crop = slides::applied_crop(video_crop(&video));
    match slides::store_slides(&state.db, video_id, &frames, crop).await {
        Ok(count) => {
            remove_files(&previous_paths);
            Ok(count)
        }
        Err(error) => {
            let _ = std::fs::remove_dir_all(&extraction_root);
            Err(error)
        }
    }
}

/// 提取课件页。耗时以「通读整段视频」为大头，因此过程中按 `request_id` 推进度事件、
/// 并可用 `cmd_cancel_slides_extract` 中断；命令本身仍返回落库的页数（不给 request_id
/// 也能用，只是没有进度）。
#[tauri::command]
pub async fn cmd_extract_slides(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    video_id: String,
    threshold: Option<f64>,
    request_id: Option<String>,
) -> AppResult<usize> {
    // 没给 request_id 时用一个不会被取消的空标志，保持老调用方可用。
    let registration = request_id.as_deref().map(|id| state.register_task(id));
    let cancel = registration
        .as_ref()
        .map(|registration| registration.cancel_token())
        .unwrap_or_default();
    let event_name = request_id
        .as_deref()
        .map(|id| format!("slides-extract:{id}"));
    let mut on_progress = |progress: slides::ExtractProgress| {
        if let Some(name) = &event_name {
            let _ = app.emit(
                name,
                ExtractEvent::Progress {
                    phase: progress.phase,
                    done: progress.done,
                    total: progress.total,
                },
            );
        }
    };
    let result = extract_slides_for_video(
        &app,
        &state,
        &video_id,
        threshold,
        &cancel,
        &mut on_progress,
    )
    .await;
    drop(registration);
    result
}

/// 课件页 OCR 的进度事件，走 `slides-ocr:<request_id>`。
#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum OcrEvent {
    Progress { done: usize, total: usize },
}

// 同时最多识别几页。云端是网络往返、本地是 CPU 进程，都不宜放开跑。
const OCR_CONCURRENCY: usize = 3;

/// 单页 OCR 的总时限（各引擎自己的超时之外再兜一层）。一批三页是一起等的：任何一页
/// 卡住不返回，整批、整条课件支线、以及排在它后面的 AI 步骤就全卡住，用户看到的是
/// 「课件做完就停在 50%」。云端视觉模型自己给了 120 秒，这里留一点余量。
const OCR_PAGE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(150);

/// 一次批量识别的结果。
///
/// 原来这里只返回「认出文字的页数」，于是**部分失败根本传不出去**：只要有一页成功，
/// 函数就返回成功，界面弹一个绿色的「已识别 9 页」——哪怕后面 90 页全因为额度耗尽
/// 失败了。失败页数当时是统计了的，只是没参与任何判断。
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OcrBatchOutcome {
    /// 认出可用文字、已写库的页数。
    pub recognized: usize,
    /// 引擎执行失败的页数（识别成功但内容判为不可用的不算在内）。
    pub failed: usize,
    /// 本次需要处理的总页数。
    pub total: usize,
    /// 实际向 OCR 引擎提交过的页数。提前停止时小于 total。
    pub attempted: usize,
    /// 因引擎整体不可用而提前停止，仍有页面未尝试。
    pub stopped_early: bool,
    /// 用户中途叫停。
    pub canceled: bool,
    /// 首个失败原因，用于在界面上说清「为什么失败」。
    pub error: Option<String>,
    /// 其中有几页像有公式（或本地认成了乱码），交给能看图的大模型重认成了带 LaTeX 的字。
    pub formulas: usize,
}

/// 识别课件页上的文字的核心流程，供命令与导入后的自动流水线共用。
/// 已有文字的页跳过，所以可以续跑；识别不像正常文本的结果整页丢弃，不写库。
/// 引擎按设置选，默认走本地 OCR。返回本次新识别出文字的页数。
pub async fn ocr_slides_for_video(
    state: &AppState,
    video_id: &str,
    force: bool,
    cancel: &std::sync::Arc<std::sync::atomic::AtomicBool>,
    on_progress: &mut (dyn FnMut(usize, usize) + Send),
) -> AppResult<OcrBatchOutcome> {
    // 课件从别的设备同步来时没带图：先补上（都在的话只查一遍）。补不上的那几页下面照实报失败。
    if let Err(error) =
        crate::sync::slide_images::ensure_with_saved_config(&state.db, video_id, &|_, _| {}).await
    {
        tracing::warn!(%video_id, %error, "课件图没取全");
    }
    let pages: Vec<(i64, String, Option<String>)> = sqlx::query_as(
        // 文字来自导入的 PPT 的页不再认：原文比 OCR 准，「重新识别」也不该盖掉它。
        "SELECT id,image_path,ocr_text FROM slides WHERE video_id=? AND deck_page IS NULL ORDER BY page_no",
    )
    .bind(video_id)
    .fetch_all(&state.db.pool)
    .await?;
    // force 时重认全部（换了引擎想重跑），否则只认**从没认过**的页。
    //
    // 「认过了但没认出可用文字」现在记为空串，与还没认过的 NULL 分开。原来两者
    // 在库里长得一模一样，后果是纯图页、封面页每次重跑都要再认一遍（云端 OCR 就是
    // 重复付费），而且面板上「还有 N 页没认」永远清不掉。
    let todo: Vec<(i64, String)> = pages
        .into_iter()
        .filter(|(_, _, text)| needs_ocr(force, text.as_deref()))
        .map(|(id, path, _)| (id, path))
        .collect();
    let total = todo.len();
    if total == 0 {
        return Ok(OcrBatchOutcome::default());
    }
    // 任务一开始就发 0/n，让前端立即进入明确的进度态，不必等首批 OCR 请求结束。
    on_progress(0, total);

    let backend = resolve_ocr_backend(&state.db).await;
    let aliyun = if backend == "aliyun" {
        Some(aliyun_ocr_config(&state.db).await?)
    } else {
        None
    };
    let deepseek = if backend == "deepseek" {
        Some(deepseek_ocr_config(&state.db).await?)
    } else {
        None
    };
    let langs = ocr_langs(&state.db).await;
    // 本地 OCR 认不好公式：像有公式、认成乱码的页再交给能看图的大模型（云端引擎自己会认）。
    let formula_model = if aliyun.is_none() && deepseek.is_none() {
        slide_formula::vision_model(&state.db).await.unwrap_or(None)
    } else {
        None
    };

    let mut recognized = 0;
    let mut formulas = 0;
    let mut executed = 0;
    let mut failed = 0;
    let mut first_error = None;
    let mut done = 0;
    let mut canceled = false;
    let mut hopeless = false;
    for chunk in todo.chunks(OCR_CONCURRENCY) {
        if cancel.load(std::sync::atomic::Ordering::SeqCst) {
            canceled = true;
            break; // 已识别的页留在库里，下次续跑
        }
        let jobs = chunk.iter().map(|(id, path)| {
            let aliyun = aliyun.as_ref();
            let deepseek = deepseek.as_ref();
            let langs = langs.as_str();
            let formula_model = formula_model.as_ref();
            async move {
                let recognize = async {
                    if path.is_empty() {
                        return Err(AppError::Pipeline("这页的课件图不在这台设备上".into()));
                    }
                    if let Some(config) = deepseek {
                        match tokio::fs::read(path).await {
                            Ok(bytes) => {
                                deepseek_ocr::run_deepseek_ocr(
                                    &bytes,
                                    &config.api_key,
                                    &config.base_url,
                                    &config.model,
                                )
                                .await
                            }
                            Err(error) => Err(AppError::Io(error)),
                        }
                    } else if let Some(config) = aliyun {
                        match tokio::fs::read(path).await {
                            Ok(bytes) => {
                                aliyun_ocr::run_aliyun_ocr(
                                    &bytes,
                                    &config.access_key_id,
                                    &config.access_key_secret,
                                    &config.ocr_type,
                                )
                                .await
                            }
                            Err(error) => Err(AppError::Io(error)),
                        }
                    } else {
                        crate::commands::tools::run_local_ocr(&state.db, Path::new(path), langs)
                            .await
                    }
                };
                let text = tokio::time::timeout(OCR_PAGE_TIMEOUT, recognize)
                    .await
                    .unwrap_or_else(|_| {
                        Err(AppError::Pipeline(format!(
                            "识别这一页超过 {} 秒没有结果，先跳过",
                            OCR_PAGE_TIMEOUT.as_secs()
                        )))
                    });
                // 公式页重认：失败、超时、抄回来是空的，都留本地认的字。
                let mut by_model = false;
                let text = match (text, formula_model) {
                    (Ok(local), Some((provider, model)))
                        if slide_formula::wants_formula_pass(&local) =>
                    {
                        let retry = crate::usage_log::scoped(
                            crate::usage_log::UsageScope::video(video_id),
                            slide_formula::recognize(provider, model, Path::new(path)),
                        );
                        match tokio::time::timeout(OCR_PAGE_TIMEOUT, retry).await {
                            Ok(Ok(latex)) if !latex.trim().is_empty() => {
                                by_model = true;
                                Ok(latex)
                            }
                            Ok(Err(error)) => {
                                tracing::warn!(slide_id = id, %error, "课件公式页重认失败，留本地 OCR 的字");
                                Ok(local)
                            }
                            _ => Ok(local),
                        }
                    }
                    (text, _) => text,
                };
                (*id, path.as_str(), text, by_model)
            }
        });
        // 零星单页失败（网络抖动、某张图坏了）跳过继续；整批引擎不可用则在下方报错。
        let mut chunk_failed = 0;
        for (id, path, text, by_model) in futures_util::future::join_all(jobs).await {
            done += 1;
            let text = match text {
                Ok(text) => {
                    executed += 1;
                    text
                }
                Err(error) => {
                    failed += 1;
                    chunk_failed += 1;
                    // 账号级的失败（鉴权、欠费、没开通服务）对剩下几十页是同一个结局。
                    // 接着跑只是把同一个拒绝重复几十遍，云端引擎还每次都要走一趟网络。
                    if error.is_permanent() {
                        hopeless = true;
                    }
                    if first_error.is_none() {
                        first_error = Some(error.to_string());
                    }
                    tracing::warn!(slide_id = id, image_path = %path, %error, "课件页 OCR 失败");
                    continue;
                }
            };
            // 认过了就留个记号，哪怕认出来的是乱码：空串表示「这页认过，没有可用文字」。
            // 不留记号的话它和「还没认过」在库里没有区别，下次重跑还要再认一遍。
            // 大模型抄回来的带 LaTeX（\frac{…}），不按本地 OCR 的乱码规则判。
            let usable = by_model || ocr::ocr_text_is_usable(&text);
            sqlx::query("UPDATE slides SET ocr_text=? WHERE id=?")
                .bind(if usable { text.trim() } else { "" })
                .bind(id)
                .execute(&state.db.pool)
                .await?;
            if usable {
                recognized += 1;
            }
            if by_model {
                formulas += 1;
            }
        }
        on_progress(done, total);

        // 用户可能在这一批请求进行期间点停止。最后一批之后没有下一轮循环，
        // 因此必须在请求收口后再读一次，不能只在每批开始前检查。
        if cancel.load(std::sync::atomic::Ordering::SeqCst) {
            canceled = true;
            break;
        }

        // 同一批三页全部执行失败且此前一次都没成功过，通常表示引擎整体不可用。
        if hopeless || (executed == 0 && chunk_failed == chunk.len()) {
            break;
        }
    }
    let stopped_early = !canceled && done < total;
    // 导入过 PPT 的话，新认出字的页这时才能和 PPT 对上。对不上不算识别失败。
    if recognized > 0 {
        if let Err(e) = crate::pipeline::pptx::apply_deck(&state.db, video_id).await {
            tracing::warn!("slides ocr: matching imported pptx failed: {e}");
        }
    }
    Ok(OcrBatchOutcome {
        formulas,
        ..finish_ocr_batch(
            recognized,
            failed,
            done,
            total,
            canceled,
            stopped_early,
            first_error,
        )
    })
}

/// 这一页要不要（重新）识别。
///
/// 三种状态必须分开：NULL 是还没认过，空串是认过了但没认出可用文字，非空是已有文字。
/// 原来空串和 NULL 一样都会被重新排进队列，于是纯图页、封面页每次重跑都要再认一遍
/// （云端 OCR 就是重复付费），面板上「还有 N 页没认」也永远清不掉。
fn needs_ocr(force: bool, ocr_text: Option<&str>) -> bool {
    force || ocr_text.is_none()
}

/// 把这一轮的计数收成结果。
///
/// 不在这里把「全部失败」压成字符串错误：批次结果还要携带 attempted/total，
/// 让自动流水线和手动面板都能说清还有多少页根本没尝试。调用方再按是否全部失败、
/// 是否提前停止决定 failed 或 warning；已经写库的部分结果始终保留。
fn finish_ocr_batch(
    recognized: usize,
    failed: usize,
    attempted: usize,
    total: usize,
    canceled: bool,
    stopped_early: bool,
    first_error: Option<String>,
) -> OcrBatchOutcome {
    OcrBatchOutcome {
        recognized,
        failed,
        total,
        attempted,
        stopped_early,
        canceled,
        error: first_error,
        formulas: 0,
    }
}

/// 设置里「公式页交给大模型重认」那一行要说的情况：开没开、用哪个模型、它能不能看图。
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SlideFormulaStatus {
    pub enabled: bool,
    /// 「笔记」那一档配的模型；还没配大模型时为 None。
    pub model: Option<String>,
    /// 按模型目录，这个模型能看图。
    pub vision: bool,
}

#[tauri::command]
pub async fn cmd_slide_formula_status(state: State<'_, AppState>) -> AppResult<SlideFormulaStatus> {
    let enabled = crate::commands::settings::get_setting(&state.db, slide_formula::SETTING)
        .await?
        .as_deref()
        != Some("false");
    let model =
        crate::commands::ai::provider_for_db(&state.db, crate::llm::profiles::AiTask::Notes)
            .await?
            .map(|(_, model)| model);
    let vision = model
        .as_deref()
        .is_some_and(slide_formula::model_sees_images);
    Ok(SlideFormulaStatus {
        enabled,
        model,
        vision,
    })
}

/// 识别课件页上的文字（板书/公式/定义常常写在片子上却没被念出来，字幕里根本不存在）。
/// 进度走 `slides-ocr:<request_id>`，可用 `cmd_cancel_slides_ocr` 中断。
#[tauri::command]
pub async fn cmd_ocr_slides(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    video_id: String,
    request_id: Option<String>,
    force: Option<bool>,
) -> AppResult<OcrBatchOutcome> {
    let registration = request_id.as_deref().map(|id| state.register_task(id));
    let cancel = registration
        .as_ref()
        .map(|registration| registration.cancel_token())
        .unwrap_or_default();
    let event_name = request_id.as_deref().map(|id| format!("slides-ocr:{id}"));
    let mut on_progress = |done: usize, total: usize| {
        if let Some(name) = &event_name {
            let _ = app.emit(name, OcrEvent::Progress { done, total });
        }
    };
    let result = ocr_slides_for_video(
        &state,
        &video_id,
        force.unwrap_or(false),
        &cancel,
        &mut on_progress,
    )
    .await;
    drop(registration);
    result
}

/// 取消进行中的课件页 OCR：已识别的页留在库里，下次接着认。
#[tauri::command]
pub async fn cmd_cancel_slides_ocr(
    state: State<'_, AppState>,
    request_id: String,
) -> AppResult<()> {
    state.cancel(&request_id);
    Ok(())
}

/// 取消进行中的课件提取：置位取消标志，采样循环会杀掉 ffmpeg、截图循环会在下一页前停下。
#[tauri::command]
pub async fn cmd_cancel_slides_extract(
    state: State<'_, AppState>,
    request_id: String,
) -> AppResult<()> {
    state.cancel(&request_id);
    Ok(())
}

#[tauri::command]
pub async fn cmd_get_slides(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Vec<SlideRow>> {
    Ok(
        sqlx::query_as("SELECT * FROM slides WHERE video_id=? ORDER BY page_no")
            .bind(&video_id)
            .fetch_all(&state.db.pool)
            .await?,
    )
}

#[tauri::command]
pub async fn cmd_capture_frame(
    state: State<'_, AppState>,
    video_id: String,
    at_ms: i64,
) -> AppResult<ScreenshotRow> {
    let video = load_video(&state, &video_id).await?;
    let data_dir = Path::new(&video.data_dir);
    let path = match online_lecture::clip_at(&state.db, &video, at_ms).await? {
        Some(clip) => {
            let shot = slides::capture_frame(&clip.path, &clip.dir, clip.at_ms).await?;
            let shots = data_dir.join("screenshots");
            tokio::fs::create_dir_all(&shots).await?;
            let path = shots.join(format!("{at_ms}.jpg"));
            tokio::fs::copy(&shot, &path).await?;
            path
        }
        None => slides::capture_frame(Path::new(&video.file_path), data_dir, at_ms).await?,
    };
    let now = chrono::Utc::now().timestamp_millis();
    let path_str = path.to_string_lossy().to_string();
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO screenshots(video_id,image_path,at_ms,created_at) VALUES (?,?,?,?)
         RETURNING id",
    )
    .bind(&video_id)
    .bind(&path_str)
    .bind(at_ms)
    .bind(now)
    .fetch_one(&state.db.pool)
    .await?;
    Ok(ScreenshotRow {
        id,
        video_id,
        image_path: path_str,
        at_ms,
        created_at: now,
    })
}

/// 截一帧给笔记用：只返回图片字节，不登记到课件页的「我的截图」。
/// （笔记里「截取当前画面」原先走 cmd_capture_frame，每截一张，课件页就无故多出一张截图。）
#[tauri::command]
pub async fn cmd_capture_frame_image(
    state: State<'_, AppState>,
    video_id: String,
    at_ms: i64,
) -> AppResult<tauri::ipc::Response> {
    let video = load_video(&state, &video_id).await?;
    if let Some(clip) = online_lecture::clip_at(&state.db, &video, at_ms).await? {
        let shot = slides::capture_frame(&clip.path, &clip.dir, clip.at_ms).await?;
        return Ok(tauri::ipc::Response::new(tokio::fs::read(&shot).await?));
    }
    let source = crate::pipeline::playable::cached_playable(
        Path::new(&video.file_path),
        Path::new(&video.data_dir),
    );
    let scratch = std::env::temp_dir()
        .join("courseai-note-frames")
        .join(Uuid::new_v4().to_string());
    let bytes = match slides::capture_frame(&source, &scratch, at_ms).await {
        Ok(path) => tokio::fs::read(&path).await.map_err(AppError::from),
        Err(error) => Err(error),
    };
    let _ = std::fs::remove_dir_all(&scratch);
    Ok(tauri::ipc::Response::new(bytes?))
}

#[tauri::command]
pub async fn cmd_get_screenshots(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Vec<ScreenshotRow>> {
    Ok(
        sqlx::query_as("SELECT * FROM screenshots WHERE video_id=? ORDER BY at_ms")
            .bind(&video_id)
            .fetch_all(&state.db.pool)
            .await?,
    )
}

// 返回 ipc::Response（原始二进制），避免 Vec<u8> 被序列化成 JSON 数字数组（见 cmd_video_cover）。
#[tauri::command]
pub async fn cmd_read_slide_image(
    state: State<'_, AppState>,
    video_id: String,
    image_path: String,
) -> AppResult<tauri::ipc::Response> {
    if !image_path_is_registered(&state, &video_id, &image_path).await? {
        return Err(AppError::NotFound("slide image".into()));
    }
    Ok(tauri::ipc::Response::new(
        tokio::fs::read(image_path).await?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::courses::create_course;
    use crate::commands::videos::add_local_video;
    use crate::db::Db;
    use tempfile::tempdir;

    #[test]
    fn batch_ocr_reports_unattempted_pages_when_the_engine_never_runs() {
        let outcome = finish_ocr_batch(0, 3, 3, 35, false, true, Some("鉴权失败".into()));

        assert_eq!(outcome.failed, 3);
        assert_eq!(outcome.attempted, 3);
        assert_eq!(outcome.total, 35);
        assert!(outcome.stopped_early);
        assert_eq!(outcome.error.as_deref(), Some("鉴权失败"));
    }

    #[test]
    fn batch_ocr_can_finish_with_no_usable_text_after_successful_execution() {
        let outcome = finish_ocr_batch(0, 0, 3, 3, false, false, None);
        assert_eq!(outcome.recognized, 0);
        assert_eq!(outcome.failed, 0);
    }

    #[test]
    fn a_partial_failure_carries_the_failed_count_and_reason_out() {
        // 这是原来漏掉的那一格：有页成功、有页失败。只要成功过一页，旧实现就返回
        // 一个成功的页数，失败页数统计了却不参与任何判断——额度在第 10 页耗尽，
        // 界面照样弹绿色的「已识别 9 页」，另外 90 页的失败无处可查。
        let outcome = finish_ocr_batch(9, 90, 99, 99, false, false, Some("余额不足".into()));

        assert_eq!(outcome.recognized, 9, "认出来的页确实写进库了，不能算失败");
        assert_eq!(outcome.failed, 90);
        assert_eq!(outcome.error.as_deref(), Some("余额不足"));
    }

    #[test]
    fn an_early_stop_reports_unattempted_pages() {
        let outcome = finish_ocr_batch(9, 3, 12, 99, false, true, Some("余额不足".into()));

        assert_eq!(outcome.attempted, 12);
        assert_eq!(outcome.total, 99);
        assert!(outcome.stopped_early);
    }

    #[test]
    fn a_page_that_was_checked_and_yielded_nothing_is_not_queued_again() {
        // 认过、判为不可用 → 空串。它和「还没认过」在库里长得几乎一样，
        // 混为一谈的话，一张纯图页会在每一次重跑里被重新认一遍，永远认不出东西。
        assert!(needs_ocr(false, None), "还没认过的要认");
        assert!(!needs_ocr(false, Some("")), "认过但没文字的不该再排队");
        assert!(
            !needs_ocr(false, Some("贝叶斯定理")),
            "已有文字的不该再排队"
        );
        // 换了引擎想重跑时全都要认，包括上次判为不可用的那些。
        assert!(needs_ocr(true, Some("")));
        assert!(needs_ocr(true, Some("贝叶斯定理")));
    }

    #[test]
    fn cancelling_is_not_the_same_as_finishing() {
        // 叫停走的也是成功路径，但界面要说得出「是你停的」——原来两者返回值一模一样，
        // 按下停止弹的是「识别完成」。
        let stopped = finish_ocr_batch(4, 0, 4, 40, true, false, None);
        assert!(stopped.canceled);
        assert_eq!(stopped.recognized, 4);

        assert!(!finish_ocr_batch(4, 0, 4, 4, false, false, None).canceled);
    }

    #[tokio::test]
    async fn only_registered_slide_images_are_readable() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let state = AppState::new(db);
        let course = create_course(&state.db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("v.mp4");
        std::fs::write(&video_path, b"x").unwrap();
        let video = add_local_video(&state.db, &course.id, video_path, None)
            .await
            .unwrap();
        let image_path = dir.path().join("slide.jpg");
        std::fs::write(&image_path, b"jpeg").unwrap();
        sqlx::query(
            "INSERT INTO slides(video_id,image_path,start_ms,end_ms,page_no)
             VALUES (?,?,?,?,?)",
        )
        .bind(&video.id)
        .bind(image_path.to_string_lossy().to_string())
        .bind(0_i64)
        .bind(None::<i64>)
        .bind(0_i64)
        .execute(&state.db.pool)
        .await
        .unwrap();

        assert!(
            image_path_is_registered(&state, &video.id, &image_path.to_string_lossy())
                .await
                .unwrap()
        );
        assert!(
            !image_path_is_registered(&state, &video.id, "/tmp/not-registered.jpg")
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn soft_deleted_video_cannot_be_loaded_for_slide_commands() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        let state = AppState::new(db);
        let course = create_course(&state.db, "c".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let video_path = dir.path().join("v.mp4");
        std::fs::write(&video_path, b"x").unwrap();
        let video = add_local_video(&state.db, &course.id, video_path, None)
            .await
            .unwrap();
        sqlx::query("UPDATE videos SET deleted_at=1 WHERE id=?")
            .bind(&video.id)
            .execute(&state.db.pool)
            .await
            .unwrap();

        assert!(matches!(
            load_video(&state, &video.id).await,
            Err(AppError::NotFound(_))
        ));
    }
}

/// 给这一讲导入一份 PPT（.pptx）：读出每页文字和演讲者备注，和课件页对一遍。
/// 文件内容走原始请求体（PPT 常有几十 MB，转成 JSON 数字数组太慢）；视频 id、文件名
/// 放在请求头 `x-video-id` / `x-file-name` 里（前端 encodeURIComponent 过）。
#[tauri::command]
pub async fn cmd_import_pptx(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> AppResult<crate::pipeline::pptx::DeckStatus> {
    let header = |name: &str| -> AppResult<String> {
        let raw = request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| AppError::Other(format!("缺少请求头 {name}")))?;
        Ok(percent_encoding::percent_decode_str(raw)
            .decode_utf8_lossy()
            .into_owned())
    };
    let video_id = header("x-video-id")?;
    let file_name = header("x-file-name").unwrap_or_default();
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(AppError::Other("PPT 内容应以二进制传入".into()));
    };
    crate::pipeline::pptx::import_deck(&state.db, &video_id, &file_name, bytes).await
}

/// 这一讲导入的 PPT 现在对上了几页；没导入过是 null。
#[tauri::command]
pub async fn cmd_slide_deck_status(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Option<crate::pipeline::pptx::DeckStatus>> {
    crate::pipeline::pptx::deck_status(&state.db, &video_id).await
}

/// 去掉这一讲导入的 PPT：换成 PPT 原文的课件页回到「没认过」。
#[tauri::command]
pub async fn cmd_remove_slide_deck(state: State<'_, AppState>, video_id: String) -> AppResult<()> {
    crate::pipeline::pptx::remove_deck(&state.db, &video_id).await
}
