pub mod anki;
pub mod backup;
pub mod cloud_sync;
pub mod code_runner;
pub mod commands;
pub mod db;
pub mod deep_link;
pub mod device_backup;
pub mod diagnostics;
pub mod docx;
pub mod downloads;
pub mod error;
pub mod export;
pub mod jobs;
pub mod keep_alive;
pub mod lan_share;
pub mod llm;
pub mod math;
pub mod mcp_server;
pub mod media_server;
pub mod mobile_files;
pub mod net_proxy;
pub mod obsidian;
#[cfg(test)]
mod perf_bench;
pub mod pipeline;
pub mod quark;
pub mod sidecar;
pub mod storage;
pub mod sync;
pub mod text_spacing;
#[cfg(test)]
mod ts_bindings;
mod usage_log;
pub mod webdav_import;

use crate::commands::ai::{
    cmd_ai_prompt_templates, cmd_delete_quiz_set, cmd_detect_ollama, cmd_generate_ai,
    cmd_get_chapters, cmd_get_highlights, cmd_get_llm_profiles, cmd_get_mindmap, cmd_get_notes,
    cmd_get_quiz, cmd_get_quiz_course_rules, cmd_get_summary, cmd_grade_quiz_answer,
    cmd_has_api_key, cmd_list_models, cmd_read_handwriting, cmd_save_llm_profiles,
    cmd_save_mindmap, cmd_save_notes, cmd_set_api_key, cmd_set_quiz_course_rules,
    cmd_stale_ai_artifacts,
};
use crate::commands::anki_export::cmd_export_anki_deck;
use crate::commands::app::{
    cmd_check_update, cmd_check_update_from_release, cmd_exit_app, cmd_updater_check,
    cmd_updater_install,
};
use crate::commands::assistant::{cmd_assistant_ask, cmd_cancel_assistant};
use crate::commands::assistant_repair::cmd_assistant_import_repair;
use crate::commands::assistant_skills::{
    cmd_assistant_skills, cmd_delete_assistant_skill, cmd_save_assistant_skill,
};
use crate::commands::backup::{
    cmd_backup_database, cmd_cancel_pending_restore, cmd_pending_restore_status,
    cmd_restore_database,
};
use crate::commands::bilibili_login::{cmd_bilibili_qr_poll, cmd_bilibili_qr_start};
use crate::commands::board_note::{cmd_board_discussion, cmd_board_note};
use crate::commands::calendar_export::{cmd_review_forecast, cmd_save_calendar_file};
use crate::commands::chaoxing::{
    cmd_chaoxing_course_videos, cmd_chaoxing_courses, cmd_chaoxing_login, cmd_chaoxing_logout,
    cmd_chaoxing_set_cookies, cmd_chaoxing_status,
};
use crate::commands::chatgpt::{
    cmd_chatgpt_login_cancel, cmd_chatgpt_login_poll, cmd_chatgpt_login_start, cmd_chatgpt_logout,
    cmd_chatgpt_overview, cmd_chatgpt_set_background,
};
use crate::commands::client_store::{cmd_client_store_load, cmd_client_store_put};
use crate::commands::clips::{cmd_add_clip, cmd_delete_clip, cmd_list_clips, cmd_update_clip};
use crate::commands::code_run::{
    cmd_code_missing, cmd_code_python_delete, cmd_code_python_download, cmd_code_run,
    cmd_code_runtime_status, cmd_code_stop,
};
use crate::commands::code_snippets::{
    cmd_cancel_code_scan, cmd_lecture_code, cmd_scan_lecture_code,
};
use crate::commands::concepts::{
    cmd_analyze_course_concepts, cmd_cancel_course_analysis, cmd_course_knowledge_chat_stream,
    cmd_generate_course_knowledge, cmd_get_course_knowledge, cmd_list_course_concepts,
    cmd_rank_prerequisites,
};
use crate::commands::course_covers::{
    cmd_classify_course_cover, cmd_course_covers, cmd_set_course_cover_kind,
};
use crate::commands::courses::{
    cmd_create_course, cmd_delete_course, cmd_list_courses, cmd_relink_course_root,
    cmd_rename_course, cmd_reorder_courses, cmd_set_course_color, AppState,
};
use crate::commands::danmaku::{cmd_get_comments, cmd_get_danmaku};
use crate::commands::diagnostics::{
    cmd_diagnostics_report, cmd_log_client_errors, cmd_save_diagnostics,
};
use crate::commands::documents::{
    cmd_document_file, cmd_import_document, cmd_parse_document, cmd_process_document_imports,
    cmd_read_document_file, cmd_save_document_cover, cmd_save_document_page_image,
};
use crate::commands::exam_plans::{cmd_delete_exam_plan, cmd_exam_plans, cmd_save_exam_plan};
use crate::commands::export::{
    cmd_export_handout, cmd_export_mindmap, cmd_export_notes, cmd_export_notes_docx,
    cmd_export_notes_print, cmd_export_quiz, cmd_export_subtitles, cmd_save_share_image,
};
use crate::commands::folders::{
    cmd_create_folder, cmd_delete_folder, cmd_list_folders, cmd_move_items, cmd_rename_folder,
    cmd_reorder_container, cmd_set_folder_color,
};
use crate::commands::huggingface::{
    cmd_huggingface_account, cmd_huggingface_login_cancel, cmd_huggingface_login_poll,
    cmd_huggingface_login_start, cmd_huggingface_logout,
};
use crate::commands::lan_share::{
    cmd_lan_download_video, cmd_lan_share_set_enabled, cmd_lan_share_status, cmd_lan_stream_url,
    cmd_remote_stream_problem,
};
use crate::commands::local_llm::{
    cmd_local_llm_delete, cmd_local_llm_download, cmd_local_llm_speed_test, cmd_local_llm_status,
};
use crate::commands::local_rewrite::{
    cmd_cancel_local_rewrite, cmd_dismiss_local_rewrite, cmd_local_rewrite_offer,
    cmd_rewrite_local_artifacts,
};
use crate::commands::math::{cmd_fill_equivalent, cmd_math_capabilities, cmd_math_execute};
use crate::commands::mcp::{cmd_mcp_reset_token, cmd_mcp_set_enabled, cmd_mcp_status};
use crate::commands::mistake_variants::{
    cmd_answer_variant, cmd_prepare_variant, cmd_request_variant,
};
use crate::commands::mock_exam::{
    cmd_draw_mock_exam, cmd_mock_exam_fresh_count, cmd_mock_exam_history, cmd_submit_mock_exam,
};
use crate::commands::network::{
    cmd_network_proxy_get, cmd_network_proxy_save, cmd_network_proxy_test,
};
use crate::commands::note_annotations::{
    cmd_annotate_notes, cmd_erase_note_annotation, cmd_note_annotations,
};
use crate::commands::note_history::cmd_list_note_versions;
use crate::commands::note_images::{
    cmd_fetch_remote_image, cmd_read_note_image, cmd_save_note_image,
};
use crate::commands::note_links::cmd_note_backlinks;
use crate::commands::notify::cmd_notify;
use crate::commands::obsidian::{
    cmd_get_obsidian_config, cmd_obsidian_apply_edit, cmd_obsidian_status, cmd_obsidian_undo_edit,
    cmd_save_obsidian_config, cmd_test_obsidian,
};
use crate::commands::online_study::{
    cmd_online_study_add_links, cmd_online_study_delete, cmd_online_study_list,
    cmd_online_study_resolve_short, cmd_online_study_save, cmd_online_study_search,
};
use crate::commands::openrouter::{
    cmd_openrouter_login_cancel, cmd_openrouter_login_poll, cmd_openrouter_login_start,
};
use crate::commands::qoder::{cmd_qoder_login, cmd_qoder_logout, cmd_qoder_overview};
use crate::commands::quiz_answers::{cmd_quiz_calibration, cmd_record_quiz_answer};
use crate::commands::rag::{
    cmd_cancel_rag_query, cmd_rag_query, cmd_rag_query_stream, cmd_search_transcript,
};
use crate::commands::remote_sync::{
    cmd_ensure_slide_images, cmd_remote_sync_download_video, cmd_remote_sync_drives,
    cmd_remote_sync_e2ee_change, cmd_remote_sync_e2ee_enable, cmd_remote_sync_e2ee_status,
    cmd_remote_sync_e2ee_unlock, cmd_remote_sync_media_size, cmd_remote_sync_now,
    cmd_remote_sync_nudge, cmd_remote_sync_retire_device, cmd_remote_sync_save,
    cmd_remote_sync_set_enabled, cmd_remote_sync_set_llm, cmd_remote_sync_set_upload_media,
    cmd_remote_sync_set_upload_slides, cmd_remote_sync_status, cmd_remote_sync_test,
};
use crate::commands::review_book::{
    cmd_cancel_review_book, cmd_generate_review_book, cmd_get_review_book, cmd_review_book_running,
    cmd_review_podcast,
};
use crate::commands::search::{cmd_search_all, cmd_search_course};
use crate::commands::semantic::{
    cmd_semantic_delete_model, cmd_semantic_download_model, cmd_semantic_rebuild,
    cmd_semantic_resume, cmd_semantic_save, cmd_semantic_save_rerank, cmd_semantic_status,
    cmd_semantic_test, cmd_semantic_test_rerank,
};
use crate::commands::settings::{cmd_get_setting, cmd_has_secret, cmd_set_secret, cmd_set_setting};
use crate::commands::setup::cmd_setup_lecture_estimate;
use crate::commands::silence::cmd_video_skips;
use crate::commands::slides::{
    cmd_cancel_slides_extract, cmd_cancel_slides_ocr, cmd_capture_frame, cmd_capture_frame_image,
    cmd_extract_slides, cmd_get_screenshots, cmd_get_slides, cmd_import_pptx, cmd_ocr_slides,
    cmd_read_slide_image, cmd_remove_slide_deck, cmd_slide_deck_status, cmd_slide_formula_status,
};
use crate::commands::srs::{
    cmd_add_card, cmd_card_box, cmd_concept_due_counts, cmd_count_due, cmd_due_by_course,
    cmd_due_cards, cmd_due_cards_by_concept, cmd_generate_cards, cmd_generate_cards_for_concept,
    cmd_import_cards, cmd_import_quiz, cmd_preview_card_import, cmd_preview_quiz_import,
    cmd_review_card, cmd_weak_concepts,
};
use crate::commands::srs_params::{cmd_srs_optimize, cmd_srs_params_info, cmd_srs_reset_params};
use crate::commands::stats::{
    cmd_continue_learning, cmd_course_totals, cmd_course_video_ids, cmd_daily_totals,
    cmd_log_watch, cmd_next_due_at, cmd_save_video_progress, cmd_video_progress,
};
use crate::commands::storage::{cmd_cleanup_orphan_media, cmd_storage_usage};
use crate::commands::study_marks::{
    cmd_card_history, cmd_card_marks, cmd_concept_mastery, cmd_mistake_cards, cmd_review_mistake,
};
use crate::commands::subscriptions::{
    cmd_check_subscription, cmd_create_subscription, cmd_delete_subscription,
    cmd_list_subscriptions,
};
use crate::commands::sync::{
    cmd_sync_now, cmd_sync_probe, cmd_sync_probe_confirm_account_change, cmd_sync_probe_send,
    cmd_sync_probe_status, cmd_sync_probe_stop, cmd_sync_set_enabled, cmd_sync_start,
    cmd_sync_status,
};
use crate::commands::tools::{
    cmd_bilibili_login_state, cmd_cancel_bilibili_favorite_probe, cmd_find_explanations,
    cmd_has_bilibili_cookies, cmd_import_bilibili, cmd_list_bilibili_favorites, cmd_ocr_image,
    cmd_ocr_region, cmd_probe_bilibili, cmd_probe_bilibili_favorite, cmd_probe_playlist,
    cmd_search_bilibili, cmd_set_bilibili_cookies, cmd_start_bilibili_favorite_probe,
};
use crate::commands::trae::{
    cmd_trae_import_json, cmd_trae_import_local, cmd_trae_logout, cmd_trae_overview,
};
use crate::commands::transcode::{cmd_start_transcode, cmd_transcode_status};
use crate::commands::transcripts::{
    cmd_cancel_hard_subtitles, cmd_extract_hard_subtitles, cmd_import_subtitle,
    cmd_list_transcripts, cmd_resegment_transcript, cmd_update_transcript,
};
use crate::commands::translate::{
    cmd_cancel_translation, cmd_get_glossary, cmd_get_translations, cmd_save_glossary,
    cmd_translate_transcript,
};
use crate::commands::videos::{
    cmd_add_local_batch, cmd_add_local_video, cmd_cancel_crop_detect, cmd_delete_video,
    cmd_dismiss_subtitle_missing, cmd_ensure_crop, cmd_ensure_playable, cmd_list_trash,
    cmd_list_videos, cmd_media_url, cmd_purge_trash, cmd_purge_video, cmd_restore_video,
    cmd_scan_folder, cmd_update_video_title, cmd_video_codec, cmd_video_cover,
    cmd_video_file_present,
};
use crate::commands::weather::{cmd_weather_find_place, cmd_weather_now};
use crate::commands::webdav_import::{
    cmd_webdav_browse, cmd_webdav_download_video, cmd_webdav_import_stream,
    cmd_webdav_source_delete, cmd_webdav_source_save, cmd_webdav_source_test, cmd_webdav_sources,
    cmd_webdav_stream_url,
};
use crate::commands::whisper::{
    cmd_delete_asr_model, cmd_delete_legacy_models, cmd_delete_paddle_ocr, cmd_download_paddle_ocr,
    cmd_download_whisper_model, cmd_get_models_dir, cmd_list_whisper_models, cmd_paddle_ocr_status,
    cmd_set_models_dir,
};
use crate::commands::workbuddy::{
    cmd_workbuddy_checkin, cmd_workbuddy_login_poll, cmd_workbuddy_login_start,
    cmd_workbuddy_logout, cmd_workbuddy_overview,
};
use crate::db::Db;
use crate::downloads::{
    cmd_cancel_all_downloads, cmd_cancel_download, cmd_enqueue_downloads, cmd_list_downloads,
    cmd_remove_download, cmd_retry_download, DownloadQueue,
};
use crate::jobs::cmd_list_jobs;
use crate::pipeline::{
    cmd_asr_ready, cmd_cancel_processing, cmd_dismiss_processing_video, cmd_list_processing_videos,
    cmd_list_recent_processed_videos, cmd_prioritize_processing, cmd_process_video,
    cmd_recorrect_transcript, ProcessingTasks,
};
use crate::usage_log::{
    cmd_ai_usage_summary, cmd_clear_llm_usage, cmd_llm_usage, cmd_provider_balances,
    cmd_video_ai_usage,
};
use tauri::Manager;

/// 启动时无法继续：先告诉用户原因再退出。setup 跑在不能 unwind 的回调里，
/// 直接 panic 会被转成 abort，用户只看到「一打开就闪退」，原因只留在崩溃报告里。
fn fatal_startup_error(message: &str) -> ! {
    tracing::error!("{message}");
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    {
        // 打不开就进不了「设置 → 关于」导诊断信息，把日志在哪儿写在这里。
        let description = match crate::diagnostics::log_file::directory() {
            Some(dir) => format!("{message}\n\n日志位置：{}", dir.display()),
            None => message.to_string(),
        };
        rfd::MessageDialog::new()
            .set_level(rfd::MessageLevel::Error)
            .set_title("CoursePilot 无法启动")
            .set_description(description)
            .set_buttons(rfd::MessageButtons::Ok)
            .show();
        std::process::exit(1);
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    panic!("{message}");
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 最先装上：后面哪一步出错都要留得下记录（正式版没有控制台）。
    crate::diagnostics::log_file::install();
    let builder = tauri::Builder::default();
    // 必须最先注册。再次双击图标时把已打开的窗口提到前面，而不是再起一个进程——
    // 两个进程同时读写同一个 SQLite 库、同时跑处理任务，会互相踩数据。
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }));
    // coursepilot:// 链接（Obsidian 里点笔记的时间戳）：交给 deep_link 排队，界面来取。
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_deep_link::init());
    // 应用内自动更新（只有桌面）。
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    // 「跟着敲」跑代码的隐藏窗口：它的协议和状态。窗口用到才开。
    code_runner::register(builder)
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(cloud_sync::init())
        .plugin(mobile_files::init())
        .manage(ProcessingTasks::default())
        .manage(DownloadQueue::default())
        .setup(|app| {
            #[cfg(desktop)]
            {
                use tauri::Emitter;
                use tauri_plugin_deep_link::DeepLinkExt;
                // Windows / Linux 要在运行时把 scheme 注册到系统（macOS 由 Info.plist 声明）。
                #[cfg(any(target_os = "windows", target_os = "linux"))]
                if let Err(error) = app.deep_link().register_all() {
                    tracing::warn!("register coursepilot:// scheme failed: {error}");
                }
                let deep_link_handle = app.handle().clone();
                let accept = move |urls: Vec<String>| {
                    let mut any = false;
                    for url in urls {
                        if crate::deep_link::is_ping(&url) {
                            // 设置页「试一下」：链接绕系统一圈回来了，不打开任何视频。
                            let _ = deep_link_handle.emit(crate::deep_link::PING_EVENT, ());
                            continue;
                        }
                        any |= crate::deep_link::enqueue(&url);
                    }
                    if any {
                        if let Some(window) = deep_link_handle.get_webview_window("main") {
                            let _ = window.unminimize();
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                        let _ = deep_link_handle.emit(crate::deep_link::EVENT, ());
                    }
                };
                // 被链接冷启动：先把启动时那条排进队列，界面挂载后来取。
                if let Ok(Some(urls)) = app.deep_link().get_current() {
                    accept(urls.iter().map(|url| url.to_string()).collect());
                }
                app.deep_link().on_open_url(move |event| {
                    accept(event.urls().iter().map(|url| url.to_string()).collect());
                });
            }
            let handle = app.handle().clone();
            tauri::async_runtime::block_on(async move {
                let data_dir = handle.path().app_data_dir().expect("app_data_dir");
                std::fs::create_dir_all(&data_dir).expect("create app data dir");
                let log_dir = handle.path().app_log_dir().unwrap_or_else(|_| data_dir.join("logs"));
                crate::diagnostics::log_file::attach(&log_dir);
                crate::pipeline::model_store::remember_app_data(&data_dir);
                let db_path = data_dir.join("courseai.db");
                match crate::backup::apply_pending_restore(&data_dir, &db_path).await {
                    Ok(true) => tracing::info!("applied pending database restore before opening SQLite"),
                    Ok(false) => {}
                    Err(error) => {
                        // The restore implementation leaves the current database untouched on
                        // every pre-replacement failure, so startup can safely continue here.
                        tracing::error!("apply pending database restore failed: {error}");
                        // 记下原因：设置页据此告诉用户没恢复成、为什么，并可以取消这次恢复。
                        crate::backup::record_restore_failure(&data_dir, &error);
                    }
                }
                let database_existed = db_path.is_file();
                let db = match Db::connect_and_migrate(&db_path).await {
                    Ok(db) => db,
                    Err(error) => fatal_startup_error(&format!(
                        "打开数据库失败：{error}\n\n数据库位置：{}",
                        db_path.display()
                    )),
                };
                crate::usage_log::attach_db(db.clone());
                // 代理要在任何联网请求之前装上（同步、下载队列、模型目录都在后面起）。
                if let Err(error) = crate::net_proxy::load(&db).await {
                    tracing::warn!(%error, "读代理设置失败，按跟随系统处理");
                }
                if let Err(error) = crate::usage_log::prune(&db).await {
                    tracing::warn!(%error, "清理一年前的大模型用量记录失败");
                }
                // iOS 每次更新 / 重装应用，沙盒路径里的 UUID 都会变，库里存的绝对路径要跟着改。
                #[cfg(target_os = "ios")]
                if let Some(current_root) =
                    data_dir.to_str().and_then(crate::storage::ios_container_root)
                {
                    match crate::storage::rebase_ios_container_paths(&db, current_root).await {
                        Ok(0) => {}
                        Ok(changed) => tracing::info!(changed, "已把旧沙盒路径改到当前沙盒"),
                        Err(error) => tracing::warn!("rebase iOS container paths failed: {error}"),
                    }
                }
                // 能重新下载的视频和识别模型不进系统备份；从备份恢复过来的，文件不在的几讲照实记。
                #[cfg(target_os = "ios")]
                {
                    match crate::device_backup::forget_missing(&db, &data_dir).await {
                        Ok(0) => {}
                        Ok(forgotten) => tracing::info!(forgotten, "没进备份的视频，等重新下载"),
                        Err(error) => tracing::warn!(%error, "核对下载的视频还在不在失败"),
                    }
                    let (db, data_dir) = (db.clone(), data_dir.clone());
                    tauri::async_runtime::spawn(async move {
                        if let Err(error) =
                            crate::device_backup::exclude_existing(&db, &data_dir).await
                        {
                            tracing::warn!(%error, "没能把下载的视频和模型标成不备份");
                        }
                    });
                }
                if let Err(error) = crate::sync::identity::ensure_sync_identity(&db).await {
                    tracing::warn!("initialize sync identity failed: {error}");
                }
                if let Err(error) = crate::pipeline::recover_interrupted_processing(&db).await {
                    tracing::warn!("recover interrupted processing failed: {error}");
                }
                // 讲稿口径变更后改写仍然对得上的产物指纹，避免用户一开视频就看到
                // 五个产物全标「已过期」（内容其实没问题）。只跑一次，见函数注释。
                match crate::pipeline::ai::migrate_context_fingerprints(&db).await {
                    Ok(0) => {}
                    Ok(rewritten) => tracing::info!(rewritten, "已按新讲稿口径改写产物指纹"),
                    Err(error) => tracing::warn!("migrate context fingerprints failed: {error}"),
                }
                // 复习排期从 FSRS-4.5 换成 FSRS-6：升级后第一次启动换算一次，之后什么都不做。
                // 要在同步开始收发之前做完，否则对端的事件会按新算法重放到旧排期上。
                match crate::commands::srs_params::migrate_from_fsrs45(
                    &db,
                    chrono::Utc::now().timestamp_millis(),
                )
                .await
                {
                    Ok((0, 0)) => {}
                    Ok((pinned, refolded)) => {
                        tracing::info!(pinned, refolded, "复习排期已换算成 FSRS-6")
                    }
                    Err(error) => tracing::warn!("换算复习排期失败：{error}"),
                }
                let app_state = AppState::new(db.clone());
                let sync_transition = app_state.sync_transition.clone();
                handle.manage(app_state);
                let probe_handle = handle.clone();
                let probe_db = db.clone();
                tauri::async_runtime::spawn(async move {
                    let expiry_transition = sync_transition.clone();
                    let _transition = sync_transition.lock().await;
                    if let Err(error) = crate::commands::sync::resume_probe_engine(
                        &probe_handle,
                        &probe_db,
                        expiry_transition,
                    )
                    .await
                    {
                        tracing::warn!("resume CloudKit transport probe failed: {error}");
                    }
                });
                handle.manage(std::sync::Arc::new(
                    crate::commands::transcode::TranscodeJobs::default(),
                ));
                // 调试用：Documents/transcode-now.txt 里写一个 video_id，启动时就转它。
                // 真机验证转码链路时用——否则每改一版都要人拿手指点一次视频。
                // 只在调试构建里读：正式版里一个遗留文件就会让应用启动即重转。
                #[cfg(all(target_os = "ios", debug_assertions))]
                {
                    let probe_handle = handle.clone();
                    tauri::async_runtime::spawn(async move {
                        crate::commands::transcode::run_debug_trigger(&probe_handle).await;
                    });
                }
                // 语义检索的后台建索引：没开就什么都不做。
                crate::pipeline::semantic::init(handle.clone(), db.clone());
                // 本机小模型请求时要按设置找模型存放目录。
                crate::llm::local::init(db.clone());
                // 网盘同步（WebDAV）的后台轮询：没开就只是定时看一眼设置。
                crate::sync::remote::init(handle.clone(), db.clone());
                let media = crate::media_server::start()
                    .await
                    .expect("media server start");
                handle.manage(media);
                // 局域网直连播放：上次开着的话接着开（只有电脑上有）。
                if crate::lan_share::supported() && crate::lan_share::is_enabled(&db).await {
                    let lan_db = db.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(error) = crate::lan_share::start(lan_db).await {
                            tracing::warn!(%error, "局域网直连播放没能打开");
                        }
                    });
                }
                // 给本机 AI 工具用的 MCP 接口：上次开着的话接着开（只有电脑上有）。
                if crate::mcp_server::supported() && crate::mcp_server::is_enabled(&db).await {
                    let mcp_db = db.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(error) = crate::mcp_server::start(mcp_db).await {
                            tracing::warn!(%error, "MCP 接口没能打开");
                        }
                    });
                }
                // 窗口要等 setup 跑完才出现，慢的善后放到后台，别拖慢启动。
                // 启动快照用 VACUUM INTO，与并发写入互不影响。
                let owned_media_roots =
                    crate::storage::owned_media_roots(&handle).unwrap_or_default();
                tauri::async_runtime::spawn(async move {
                    if database_existed {
                        match crate::backup::create_startup_snapshot(&db, &data_dir).await {
                            Ok(path) => tracing::info!(path = %path.display(), "created startup database snapshot"),
                            Err(error) => {
                                tracing::warn!("create startup database snapshot failed: {error}")
                            }
                        }
                    }
                    // 启动时清理过期回收站（超过保留期的视频永久删除）。
                    if let Err(error) =
                        crate::commands::videos::purge_expired_trash(&db, &owned_media_roots).await
                    {
                        tracing::warn!("purge expired trash failed: {error}");
                    }
                });
                // 订阅的合集 / 播放列表：后台定时检查新视频并自动导入。
                crate::commands::subscriptions::spawn_scheduler(handle.clone());
            });
            // 配置里的窗口标了 create: false，到这里状态都挂好了才建。Tauri 默认在 setup 之前
            // 建窗口：桌面端主线程被 setup 占着，前端请求会等；移动端网页照常加载，请求和初始化
            // 并行，Android 正式版一启动 cmd_list_processing_videos 就因「state() called
            // before manage()」panic，课程列表的请求也一直不返回。
            for window in app.config().app.windows.iter().filter(|window| !window.create) {
                tauri::WebviewWindowBuilder::from_config(app.handle(), window)?.build()?;
            }
            Ok(())
        })
        .on_window_event(code_runner::on_window_event)
        // 只有主界面的窗口能调命令（见 code_runner::guard）。
        .invoke_handler(code_runner::guard(tauri::generate_handler![
            cmd_exit_app,
            cmd_check_update,
            cmd_check_update_from_release,
            cmd_updater_check,
            cmd_updater_install,
            cmd_create_course,
            cmd_list_courses,
            cmd_delete_course,
            cmd_rename_course,
            cmd_reorder_courses,
            cmd_list_folders,
            cmd_create_folder,
            cmd_rename_folder,
            cmd_set_folder_color,
            cmd_delete_folder,
            cmd_move_items,
            cmd_reorder_container,
            cmd_search_course,
            cmd_search_all,
            cmd_set_course_color,
            cmd_relink_course_root,
            cmd_restore_video,
            cmd_purge_video,
            cmd_purge_trash,
            cmd_list_trash,
            cmd_add_local_video,
            cmd_parse_document,
            cmd_read_document_file,
            cmd_document_file,
            cmd_import_document,
            cmd_save_document_cover,
            cmd_save_document_page_image,
            cmd_process_document_imports,
            cmd_scan_folder,
            cmd_add_local_batch,
            cmd_list_videos,
            cmd_update_video_title,
            cmd_dismiss_subtitle_missing,
            cmd_delete_video,
            cmd_ensure_playable,
            cmd_ensure_crop,
            cmd_cancel_crop_detect,
            cmd_media_url,
            cmd_video_codec,
            cmd_video_file_present,
            cmd_transcode_status,
            cmd_start_transcode,
            cmd_video_cover,
            cmd_set_setting,
            cmd_get_setting,
            cmd_set_secret,
            cmd_has_secret,
            cmd_get_obsidian_config,
            cmd_save_obsidian_config,
            cmd_test_obsidian,
            cmd_obsidian_apply_edit,
            cmd_obsidian_undo_edit,
            cmd_obsidian_status,
            crate::commands::obsidian::cmd_send_notes_to_obsidian,
            crate::commands::obsidian::cmd_obsidian_note_sync_status,
            crate::commands::obsidian::cmd_obsidian_note_mark_synced,
            crate::commands::obsidian::cmd_export_mindmap_canvas,
            crate::commands::obsidian::cmd_export_knowledge_to_obsidian,
            crate::commands::obsidian::cmd_import_obsidian_cards,
            crate::commands::obsidian::cmd_export_mistakes_to_obsidian,
            crate::commands::obsidian::cmd_write_daily_log,
            crate::commands::obsidian::cmd_save_clip_to_obsidian,
            crate::deep_link::cmd_take_deep_links,
            crate::deep_link::cmd_deep_link_status,
            crate::deep_link::cmd_register_deep_link,
            crate::deep_link::cmd_test_deep_link,
            cmd_storage_usage,
            cmd_cleanup_orphan_media,
            cmd_llm_usage,
            cmd_ai_usage_summary,
            cmd_video_ai_usage,
            cmd_provider_balances,
            cmd_clear_llm_usage,
            cmd_list_whisper_models,
            cmd_download_whisper_model,
            cmd_get_models_dir,
            cmd_set_models_dir,
            cmd_delete_legacy_models,
            cmd_delete_asr_model,
            cmd_paddle_ocr_status,
            cmd_download_paddle_ocr,
            cmd_delete_paddle_ocr,
            cmd_list_jobs,
            cmd_process_video,
            cmd_prioritize_processing,
            cmd_asr_ready,
            cmd_cancel_processing,
            cmd_dismiss_processing_video,
            cmd_list_processing_videos,
            cmd_list_recent_processed_videos,
            cmd_recorrect_transcript,
            cmd_list_transcripts,
            cmd_update_transcript,
            cmd_import_subtitle,
            cmd_extract_hard_subtitles,
            cmd_resegment_transcript,
            cmd_cancel_hard_subtitles,
            cmd_add_clip,
            cmd_list_clips,
            crate::commands::online_study::cmd_online_study_generate,
            crate::commands::online_study::cmd_online_study_bind,
            crate::commands::online_lecture::cmd_create_online_lecture,
            crate::commands::online_lecture::cmd_online_stream,
            crate::commands::online_lecture::cmd_online_stream_bytes,
            crate::commands::online_offline::cmd_online_offline_save,
            crate::commands::online_offline::cmd_online_offline_stop,
            crate::commands::online_offline::cmd_online_offline_list,
            crate::commands::online_offline::cmd_online_offline_remove,
            cmd_online_study_list,
            cmd_online_study_resolve_short,
            cmd_online_study_save,
            cmd_online_study_delete,
            cmd_online_study_add_links,
            cmd_online_study_search,
            cmd_update_clip,
            cmd_delete_clip,
            cmd_get_llm_profiles,
            cmd_list_models,
            cmd_detect_ollama,
            cmd_save_llm_profiles,
            cmd_set_api_key,
            cmd_has_api_key,
            cmd_get_chapters,
            cmd_get_notes,
            cmd_save_notes,
            cmd_list_note_versions,
            cmd_save_note_image,
            cmd_fetch_remote_image,
            cmd_read_note_image,
            cmd_get_quiz,
            cmd_delete_quiz_set,
            cmd_grade_quiz_answer,
            cmd_read_handwriting,
            cmd_get_quiz_course_rules,
            cmd_set_quiz_course_rules,
            cmd_get_mindmap,
            cmd_save_mindmap,
            cmd_ai_prompt_templates,
            cmd_get_highlights,
            crate::commands::feynman::cmd_transcribe_clip,
            crate::commands::feynman::cmd_feynman_evaluate,
            crate::commands::feynman::cmd_teach_turn,
            crate::commands::teach_exam::cmd_teach_exam_ready,
            crate::commands::teach_exam::cmd_teach_exam,
            crate::commands::feynman::cmd_feynman_attempts,
            crate::commands::feynman::cmd_feynman_mastered,
            crate::commands::feynman::cmd_feynman_mastery_summary,
            cmd_get_summary,
            cmd_stale_ai_artifacts,
            cmd_generate_ai,
            cmd_extract_slides,
            cmd_cancel_slides_extract,
            cmd_video_skips,
            cmd_ocr_slides,
            cmd_slide_formula_status,
            cmd_cancel_slides_ocr,
            cmd_get_slides,
            cmd_import_pptx,
            cmd_slide_deck_status,
            cmd_remove_slide_deck,
            cmd_read_slide_image,
            cmd_capture_frame,
            cmd_capture_frame_image,
            cmd_get_screenshots,
            crate::commands::slide_ink::cmd_list_slide_ink,
            crate::commands::slide_ink::cmd_slide_ink_marks,
            crate::commands::slide_ink::cmd_save_slide_ink,
            cmd_export_subtitles,
            cmd_export_notes,
            cmd_export_notes_docx,
            cmd_export_notes_print,
            cmd_export_quiz,
            cmd_export_anki_deck,
            cmd_setup_lecture_estimate,
            cmd_mcp_status,
            cmd_mcp_set_enabled,
            cmd_mcp_reset_token,
            cmd_export_mindmap,
            cmd_export_handout,
            cmd_save_share_image,
            cmd_translate_transcript,
            cmd_cancel_translation,
            cmd_get_translations,
            cmd_get_glossary,
            cmd_save_glossary,
            cmd_create_subscription,
            cmd_list_subscriptions,
            cmd_delete_subscription,
            cmd_check_subscription,
            cmd_backup_database,
            cmd_restore_database,
            cmd_pending_restore_status,
            cmd_cancel_pending_restore,
            cmd_rag_query,
            cmd_rag_query_stream,
            cmd_assistant_ask,
            cmd_assistant_import_repair,
            cmd_cancel_assistant,
            cmd_math_execute,
            cmd_fill_equivalent,
            cmd_math_capabilities,
            cmd_cancel_rag_query,
            cmd_search_transcript,
            cmd_ocr_region,
            cmd_ocr_image,
            cmd_find_explanations,
            cmd_import_bilibili,
            cmd_enqueue_downloads,
            cmd_cancel_download,
            cmd_cancel_all_downloads,
            cmd_retry_download,
            cmd_remove_download,
            cmd_list_downloads,
            cmd_probe_bilibili,
            cmd_probe_playlist,
            cmd_search_bilibili,
            cmd_list_bilibili_favorites,
            cmd_probe_bilibili_favorite,
            cmd_start_bilibili_favorite_probe,
            cmd_cancel_bilibili_favorite_probe,
            cmd_bilibili_login_state,
            cmd_set_bilibili_cookies,
            crate::commands::bilibili_login::cmd_bili_logout,
            cmd_bilibili_qr_start,
            cmd_bilibili_qr_poll,
            cmd_get_danmaku,
            cmd_get_comments,
            cmd_log_watch,
            cmd_daily_totals,
            cmd_course_totals,
            cmd_continue_learning,
            cmd_course_video_ids,
            cmd_next_due_at,
            cmd_save_video_progress,
            cmd_video_progress,
            cmd_client_store_load,
            cmd_client_store_put,
            cmd_local_llm_status,
            cmd_local_llm_download,
            cmd_local_llm_delete,
            cmd_local_llm_speed_test,
            cmd_lecture_code,
            cmd_scan_lecture_code,
            cmd_cancel_code_scan,
            cmd_code_runtime_status,
            cmd_code_run,
            cmd_code_stop,
            cmd_code_missing,
            cmd_code_python_download,
            cmd_code_python_delete,
            cmd_local_rewrite_offer,
            cmd_rewrite_local_artifacts,
            cmd_cancel_local_rewrite,
            cmd_dismiss_local_rewrite,
            cmd_semantic_status,
            cmd_semantic_save,
            cmd_semantic_download_model,
            cmd_semantic_delete_model,
            cmd_semantic_test,
            cmd_semantic_rebuild,
            cmd_semantic_resume,
            cmd_semantic_save_rerank,
            cmd_chaoxing_status,
            cmd_chaoxing_login,
            cmd_chaoxing_set_cookies,
            cmd_chaoxing_logout,
            cmd_chaoxing_courses,
            cmd_chaoxing_course_videos,
            cmd_semantic_test_rerank,
            cmd_remote_sync_status,
            cmd_remote_sync_test,
            cmd_remote_sync_drives,
            cmd_remote_sync_save,
            cmd_remote_sync_set_enabled,
            cmd_remote_sync_now,
            cmd_remote_sync_nudge,
            cmd_remote_sync_set_upload_media,
            cmd_remote_sync_set_llm,
            cmd_remote_sync_set_upload_slides,
            cmd_ensure_slide_images,
            cmd_remote_sync_media_size,
            cmd_remote_sync_download_video,
            cmd_remote_sync_retire_device,
            cmd_remote_sync_e2ee_status,
            cmd_remote_sync_e2ee_enable,
            cmd_remote_sync_e2ee_unlock,
            cmd_remote_sync_e2ee_change,
            cmd_lan_share_status,
            cmd_webdav_sources,
            cmd_webdav_source_save,
            cmd_webdav_source_delete,
            cmd_webdav_source_test,
            cmd_webdav_browse,
            cmd_webdav_import_stream,
            cmd_webdav_stream_url,
            cmd_webdav_download_video,
            cmd_lan_share_set_enabled,
            cmd_lan_stream_url,
            cmd_remote_stream_problem,
            cmd_lan_download_video,
            cmd_analyze_course_concepts,
            cmd_cancel_course_analysis,
            cmd_list_course_concepts,
            cmd_get_course_knowledge,
            cmd_generate_course_knowledge,
            cmd_rank_prerequisites,
            cmd_course_knowledge_chat_stream,
            cmd_get_review_book,
            cmd_generate_review_book,
            cmd_cancel_review_book,
            cmd_review_podcast,
            cmd_review_book_running,
            cmd_generate_cards,
            cmd_generate_cards_for_concept,
            cmd_due_cards,
            cmd_count_due,
            cmd_card_box,
            cmd_review_card,
            cmd_srs_params_info,
            cmd_srs_optimize,
            cmd_srs_reset_params,
            cmd_concept_due_counts,
            cmd_due_cards_by_concept,
            cmd_weak_concepts,
            cmd_card_marks,
            cmd_card_history,
            cmd_mistake_cards,
            cmd_prepare_variant,
            cmd_request_variant,
            cmd_answer_variant,
            cmd_record_quiz_answer,
            cmd_quiz_calibration,
            cmd_draw_mock_exam,
            cmd_submit_mock_exam,
            cmd_mock_exam_history,
            cmd_mock_exam_fresh_count,
            cmd_note_backlinks,
            cmd_review_mistake,
            cmd_concept_mastery,
            cmd_course_covers,
            cmd_classify_course_cover,
            cmd_set_course_cover_kind,
            cmd_assistant_skills,
            cmd_save_assistant_skill,
            cmd_delete_assistant_skill,
            crate::commands::assistant_memory::cmd_assistant_memories,
            crate::commands::assistant_memory::cmd_save_assistant_memory,
            crate::commands::assistant_memory::cmd_delete_assistant_memory,
            crate::commands::assistant_memory::cmd_set_assistant_memory_enabled,
            cmd_exam_plans,
            cmd_save_exam_plan,
            cmd_delete_exam_plan,
            crate::commands::exam_syllabi::cmd_preview_syllabus,
            crate::commands::exam_syllabi::cmd_syllabus_docx_text,
            crate::commands::exam_syllabi::cmd_syllabus_briefs,
            crate::commands::exam_syllabi::cmd_syllabus,
            crate::commands::exam_syllabi::cmd_save_syllabus,
            crate::commands::exam_syllabi::cmd_delete_syllabus,
            crate::commands::exam_syllabi::cmd_set_syllabus_match,
            crate::commands::exam_syllabi::cmd_map_syllabus,
            crate::commands::exam_syllabi::cmd_cancel_map_syllabus,
            cmd_note_annotations,
            cmd_annotate_notes,
            cmd_board_note,
            cmd_board_discussion,
            cmd_erase_note_annotation,
            cmd_weather_now,
            cmd_network_proxy_get,
            cmd_network_proxy_save,
            cmd_network_proxy_test,
            cmd_review_forecast,
            cmd_save_calendar_file,
            cmd_log_client_errors,
            cmd_diagnostics_report,
            cmd_save_diagnostics,
            cmd_weather_find_place,
            cmd_chatgpt_login_start,
            cmd_chatgpt_login_poll,
            cmd_chatgpt_login_cancel,
            cmd_chatgpt_overview,
            cmd_chatgpt_set_background,
            cmd_chatgpt_logout,
            cmd_huggingface_login_start,
            cmd_huggingface_login_poll,
            cmd_huggingface_login_cancel,
            cmd_huggingface_account,
            cmd_huggingface_logout,
            cmd_openrouter_login_start,
            cmd_openrouter_login_poll,
            cmd_openrouter_login_cancel,
            cmd_workbuddy_login_start,
            cmd_workbuddy_login_poll,
            cmd_workbuddy_overview,
            cmd_workbuddy_checkin,
            cmd_workbuddy_logout,
            cmd_qoder_login,
            cmd_qoder_overview,
            cmd_qoder_logout,
            cmd_trae_import_local,
            cmd_trae_import_json,
            cmd_trae_overview,
            cmd_trae_logout,
            cmd_due_by_course,
            cmd_add_card,
            cmd_preview_quiz_import,
            cmd_import_quiz,
            cmd_preview_card_import,
            cmd_import_cards,
            cmd_notify,
            cmd_sync_status,
            cmd_sync_start,
            cmd_sync_set_enabled,
            cmd_sync_now,
            cmd_sync_probe,
            cmd_sync_probe_confirm_account_change,
            cmd_sync_probe_send,
            cmd_sync_probe_status,
            cmd_sync_probe_stop,
            cmd_has_bilibili_cookies
        ]))
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|_app, event| {
            if let tauri::RunEvent::Exit = event {
                // 按需起的 llama-server（本机小模型、本地嵌入、Qwen3-ASR）跟着应用一起退出。
                crate::sidecar::kill_all_servers();
                crate::diagnostics::log_file::closed();
            }
        });
}
