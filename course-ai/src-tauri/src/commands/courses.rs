use crate::db::Db;
use crate::error::{AppError, AppResult};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use tauri::State;
use uuid::Uuid;

#[derive(Clone)]
pub struct AppState {
    pub db: Db,
    /// Active background task ID → cancellation token. Stop requests set the token.
    pub task_cancels: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    /// 串行化 CloudKit 生命周期切换，避免 stop/start 交错复活原生引擎。
    pub sync_transition: Arc<tokio::sync::Mutex<()>>,
    /// Obsidian MCP 连接缓存（仅桌面端真正建连；移动端返回不支持）。
    pub obsidian: Arc<crate::obsidian::ObsidianManager>,
}

impl AppState {
    pub fn new(db: Db) -> Self {
        Self {
            db,
            task_cancels: Arc::new(Mutex::new(HashMap::new())),
            sync_transition: Arc::new(tokio::sync::Mutex::new(())),
            obsidian: Arc::new(crate::obsidian::ObsidianManager::default()),
        }
    }

    /// 登记一个任务（同 id 已有登记就顶掉它，旧任务收尾时不会误删新登记）。
    /// 返回的登记离开作用域就注销：正常结束、报错、panic、任务被中止都一样。
    pub fn register_task(&self, id: &str) -> TaskRegistration {
        TaskRegistration {
            state: self.clone(),
            id: id.to_owned(),
            cancel: self.register_cancel(id),
        }
    }

    /// Register a task only when its idempotency key is not already active.
    pub fn register_task_if_free(&self, id: &str) -> Option<TaskRegistration> {
        let cancel = self.register_cancel_if_free(id)?;
        Some(TaskRegistration {
            state: self.clone(),
            id: id.to_owned(),
            cancel,
        })
    }

    /// 登记一个新请求的取消标志并返回它（供流式循环轮询）。
    pub fn register_cancel(&self, id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        self.task_cancels
            .lock()
            .unwrap()
            .insert(id.to_string(), flag.clone());
        flag
    }

    /// 同 id 已有任务在跑时返回 None，供调用方避免重复起一趟同样的活
    /// （黑边探测这种「解码几十秒画面」的活，重复一趟就是白占一份 CPU 和磁盘）。
    pub fn register_cancel_if_free(&self, id: &str) -> Option<Arc<AtomicBool>> {
        let mut cancels = self.task_cancels.lock().unwrap();
        if cancels.contains_key(id) {
            return None;
        }
        let flag = Arc::new(AtomicBool::new(false));
        cancels.insert(id.to_string(), flag.clone());
        Some(flag)
    }

    /// 这个 id 的任务是否还在跑（离开页面再回来时，界面据此接上进度）。
    pub fn is_running(&self, id: &str) -> bool {
        self.task_cancels.lock().unwrap().contains_key(id)
    }

    /// 置位对应请求的取消标志（通用；不存在则忽略）。问答与课程知识分析共用此登记表。
    pub fn cancel(&self, id: &str) {
        if let Some(flag) = self.task_cancels.lock().unwrap().get(id) {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }

    /// 置位对应问答请求的取消标志（不存在则忽略）。
    pub fn cancel_rag(&self, id: &str) {
        self.cancel(id);
    }

    /// 请求结束后仅移除自己的登记，避免同 id 的新请求被旧任务收尾误删。
    pub fn unregister_cancel(&self, id: &str, expected: &Arc<AtomicBool>) {
        let mut cancels = self.task_cancels.lock().unwrap();
        let is_current = cancels
            .get(id)
            .map(|flag| Arc::ptr_eq(flag, expected))
            .unwrap_or(false);
        if is_current {
            cancels.remove(id);
        }
    }
}

/// RAII owner for one cancellation-registry entry. The pointer check in
/// unregister_cancel prevents an older task from unregistering a newer task
/// that happens to reuse the same request ID.
pub struct TaskRegistration {
    state: AppState,
    id: String,
    cancel: Arc<AtomicBool>,
}

impl TaskRegistration {
    pub fn cancel_token(&self) -> Arc<AtomicBool> {
        self.cancel.clone()
    }
}

impl Drop for TaskRegistration {
    fn drop(&mut self) {
        self.state.unregister_cancel(&self.id, &self.cancel);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Course {
    pub id: String,
    pub name: String,
    pub root_path: String,
    pub cover_image: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    /// 课程下的视频数（未删除）。列表查询时聚合，新建时恒为 0。
    pub video_count: i64,
    /// 手动排序位置，越小越靠前；None = 还没排过（新建或旧版本同步来的），排最前。
    pub sort_order: Option<i64>,
    /// 颜色标记，取值见 COURSE_COLORS；None = 不标。
    #[cfg_attr(test, ts(as = "Option<CourseColor>"))]
    pub color: Option<String>,
    /// 课程里的文件夹数。侧栏据此决定要不要给展开箭头。
    pub folder_count: i64,
}

/// 课程颜色标记的预设色板（前端按键名映射到具体色值）。
pub const COURSE_COLORS: &[&str] = &[
    "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink",
];

/// `COURSE_COLORS` 给前端看的样子（只用来生成类型，见下方测试保证两边一致）。
#[cfg(test)]
#[derive(ts_rs::TS, serde::Serialize)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum CourseColor {
    Red,
    Orange,
    Yellow,
    Green,
    Teal,
    Blue,
    Purple,
    Pink,
}

pub async fn create_course(db: &Db, name: String, root_path: String) -> AppResult<Course> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::Other("课程名称不能为空".into()));
    }
    let now = Utc::now().timestamp_millis();
    let id = Uuid::new_v4().to_string();
    // 新课程排在最前：比现有最小的位置再小 1。
    let sort_order: i64 = sqlx::query_scalar(
        "INSERT INTO courses (id,name,root_path,created_at,updated_at,sort_order)
         VALUES (?,?,?,?,?,(SELECT COALESCE(MIN(sort_order), 0) - 1 FROM courses))
         RETURNING sort_order",
    )
    .bind(&id)
    .bind(name)
    .bind(&root_path)
    .bind(now)
    .bind(now)
    .fetch_one(&db.pool)
    .await?;
    Ok(Course {
        id,
        name: name.to_string(),
        root_path,
        cover_image: None,
        created_at: now,
        updated_at: now,
        video_count: 0,
        sort_order: Some(sort_order),
        color: None,
        folder_count: 0,
    })
}

pub async fn list_courses(db: &Db) -> AppResult<Vec<Course>> {
    Ok(sqlx::query_as::<_, Course>(
        "SELECT c.id,c.name,c.root_path,c.cover_image,c.created_at,c.updated_at,
                (SELECT COUNT(*) FROM videos v WHERE v.course_id=c.id AND v.deleted_at IS NULL)
                AS video_count,
                c.sort_order,c.color,
                (SELECT COUNT(*) FROM folders f WHERE f.course_id=c.id) AS folder_count
         FROM courses c WHERE c.deleted_at IS NULL
         ORDER BY c.sort_order IS NOT NULL, c.sort_order, c.updated_at DESC",
    )
    .fetch_all(&db.pool)
    .await?)
}

pub async fn ensure_active_course(db: &Db, id: &str) -> AppResult<()> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM courses WHERE id=? AND deleted_at IS NULL)",
    )
    .bind(id)
    .fetch_one(&db.pool)
    .await?;
    if !exists {
        return Err(AppError::NotFound(format!("course {id}")));
    }
    Ok(())
}

/// 删除课程：把课程的视频移入回收站（软删除），并软删除课程本身。
/// 不直接 DELETE 课程行，否则 FK 级联会把回收站里的视频一并硬删除。
pub async fn delete_course(db: &Db, id: String) -> AppResult<()> {
    let now = Utc::now().timestamp_millis();
    let mut tx = db.begin_write().await?;
    sqlx::query(
        "UPDATE videos SET deleted_at=?, trash_changed_at=? WHERE course_id=? AND deleted_at IS NULL",
    )
    .bind(now)
    .bind(now)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    let result = sqlx::query(
        "UPDATE courses SET deleted_at=?, trash_changed_at=? WHERE id=? AND deleted_at IS NULL",
    )
    .bind(now)
    .bind(now)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("course {id}")));
    }
    tx.commit().await?;
    Ok(())
}

pub async fn rename_course(db: &Db, id: String, name: String) -> AppResult<()> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::Other("课程名称不能为空".into()));
    }
    let result =
        sqlx::query("UPDATE courses SET name=?, updated_at=? WHERE id=? AND deleted_at IS NULL")
            .bind(name)
            .bind(Utc::now().timestamp_millis())
            .bind(&id)
            .execute(&db.pool)
            .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("course {id}")));
    }
    Ok(())
}

/// 按拖放后的顺序重排课程。要求提交全部未删除课程，防止过期列表覆盖别处的新课程。
/// 只改位置变了的课程，并拨它们的 updated_at（意图组的同步时钟）。
pub async fn reorder_courses(db: &Db, ordered_ids: Vec<String>) -> AppResult<()> {
    let mut tx = db.begin_write().await?;
    let current: Vec<(String, Option<i64>)> =
        sqlx::query_as("SELECT id, sort_order FROM courses WHERE deleted_at IS NULL")
            .fetch_all(&mut *tx)
            .await?;
    let mut current_ids: Vec<&str> = current.iter().map(|(id, _)| id.as_str()).collect();
    let mut requested: Vec<&str> = ordered_ids.iter().map(String::as_str).collect();
    current_ids.sort_unstable();
    requested.sort_unstable();
    if current_ids != requested {
        return Err(AppError::Other("课程列表已变化，请刷新后重试".into()));
    }
    let old: HashMap<&str, Option<i64>> = current
        .iter()
        .map(|(id, order)| (id.as_str(), *order))
        .collect();
    let now = Utc::now().timestamp_millis();
    for (index, id) in ordered_ids.iter().enumerate() {
        let index = index as i64;
        if old.get(id.as_str()).copied().flatten() == Some(index) {
            continue;
        }
        sqlx::query("UPDATE courses SET sort_order=?, updated_at=? WHERE id=?")
            .bind(index)
            .bind(now)
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// 设置或清除课程的颜色标记。
pub async fn set_course_color(db: &Db, id: String, color: Option<String>) -> AppResult<()> {
    if let Some(color) = &color {
        if !COURSE_COLORS.contains(&color.as_str()) {
            return Err(AppError::Other(format!("未知的颜色：{color}")));
        }
    }
    let result =
        sqlx::query("UPDATE courses SET color=?, updated_at=? WHERE id=? AND deleted_at IS NULL")
            .bind(&color)
            .bind(Utc::now().timestamp_millis())
            .bind(&id)
            .execute(&db.pool)
            .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("course {id}")));
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RelinkResult {
    pub total: usize,
    pub relinked: usize,
    pub ambiguous: Vec<String>,
    pub missing: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum MatchOutcome {
    Relinked(PathBuf),
    Ambiguous,
    Missing,
}

pub struct VideoKey {
    pub id: String,
    pub title: String,
    pub basename_lower: String,
    /// 原路径的各级目录名（小写，从文件往上数，不含文件名本身）。
    /// 同名文件不止一份时，靠它挑出目录结构对得上的那份。
    pub parent_dirs_lower: Vec<String>,
}

impl VideoKey {
    pub fn from_path(id: String, title: String, file_path: &str) -> Self {
        let path = Path::new(file_path);
        Self {
            id,
            title,
            basename_lower: path
                .file_name()
                .and_then(|n| n.to_str())
                .map(|s| s.to_lowercase())
                .unwrap_or_default(),
            parent_dirs_lower: path
                .parent()
                .map(dir_names_lower_from_leaf)
                .unwrap_or_default(),
        }
    }
}

/// 路径里的普通目录名，小写，从最里层往外排。
fn dir_names_lower_from_leaf(dir: &Path) -> Vec<String> {
    dir.components()
        .rev()
        .filter_map(|c| match c {
            std::path::Component::Normal(name) => name.to_str().map(str::to_lowercase),
            _ => None,
        })
        .collect()
}

/// 候选文件和原路径从文件往上有几级目录名一样。
fn shared_parent_depth(video: &VideoKey, candidate: &Path) -> usize {
    let Some(parent) = candidate.parent() else {
        return 0;
    };
    dir_names_lower_from_leaf(parent)
        .iter()
        .zip(&video.parent_dirs_lower)
        .take_while(|(a, b)| a == b)
        .count()
}

/// 按文件名（大小写不敏感）把视频对应到扫描出的文件：
/// 唯一命中 → Relinked(新绝对路径)；没命中 → Missing。
/// 同名文件不止一份（`第1章/01.mp4`、`第2章/01.mp4` 很常见）时，挑上层目录名和原路径
/// 对得最多的那份；最多的不止一份，或者连一级目录都对不上 → Ambiguous。
pub fn match_videos_to_files(
    videos: &[VideoKey],
    scanned: &[PathBuf],
) -> Vec<(String, MatchOutcome)> {
    let mut by_name: HashMap<String, Vec<PathBuf>> = HashMap::new();
    for path in scanned {
        if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            by_name
                .entry(name.to_lowercase())
                .or_default()
                .push(path.clone());
        }
    }
    videos
        .iter()
        .map(|v| {
            let outcome = match by_name.get(&v.basename_lower) {
                Some(paths) if paths.len() == 1 => MatchOutcome::Relinked(paths[0].clone()),
                Some(paths) => {
                    let scored: Vec<(usize, &PathBuf)> = paths
                        .iter()
                        .map(|p| (shared_parent_depth(v, p), p))
                        .collect();
                    let best = scored.iter().map(|(d, _)| *d).max().unwrap_or(0);
                    let mut winners = scored.iter().filter(|(d, _)| *d == best);
                    match (best, winners.next(), winners.next()) {
                        (1.., Some((_, p)), None) => MatchOutcome::Relinked((*p).clone()),
                        _ => MatchOutcome::Ambiguous,
                    }
                }
                None => MatchOutcome::Missing,
            };
            (v.id.clone(), outcome)
        })
        .collect()
}

/// 视频搬了家：原来放在 `old_base` 下面、现在原处已经没有了的路径，换到 `new_base` 下面。
/// 原处还在（复制而不是搬走）、不在 `old_base` 下面、或者两处一样时返回 None，原样不动。
fn rebase_moved_path(path: &str, old_base: &Path, new_base: &Path) -> Option<String> {
    if path.is_empty() || old_base == new_base {
        return None;
    }
    let old = Path::new(path);
    if old.exists() {
        return None;
    }
    let rest = old.strip_prefix(old_base).ok()?;
    Some(new_base.join(rest).to_string_lossy().to_string())
}

/// 递归收集 root 下所有普通文件的绝对路径。root 不是可读目录 → 报错；
/// 子目录读不动则跳过（best-effort），不影响整体。
fn scan_files_recursive(root: &Path) -> AppResult<Vec<PathBuf>> {
    if !root.is_dir() {
        return Err(AppError::NotFound(format!(
            "不是有效目录: {}",
            root.display()
        )));
    }
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_dir() {
                // 视频旁边的 `.courseai`（数据目录）和下载中转目录里也有同名文件，跳过，
                // 不然会和真正的视频撞名，算成「有多份」。
                let is_app_dir = entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.starts_with(".courseai"));
                if !is_app_dir {
                    stack.push(path);
                }
            } else if file_type.is_file() {
                out.push(path);
            }
        }
    }
    Ok(out)
}

/// 把课程根目录改到 new_root，并按文件名把该课程下的视频重连到新位置。
/// root_path 与命中的 file_path 在同一事务里更新。
pub async fn relink_course_root(
    db: &Db,
    course_id: &str,
    new_root: String,
) -> AppResult<RelinkResult> {
    ensure_active_course(db, course_id).await?;
    let root = PathBuf::from(&new_root);
    let scanned = scan_files_recursive(&root)?;

    let videos: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT id, title, file_path FROM videos
         WHERE course_id=? AND deleted_at IS NULL",
    )
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?;

    let keys: Vec<VideoKey> = videos
        .iter()
        .map(|(id, title, fp)| VideoKey::from_path(id.clone(), title.clone(), fp))
        .collect();
    let old_file_of: HashMap<&str, &str> = videos
        .iter()
        .map(|(id, _, fp)| (id.as_str(), fp.as_str()))
        .collect();
    let (old_root, old_cover): (String, Option<String>) = sqlx::query_as(
        "SELECT root_path, cover_image FROM courses WHERE id=? AND deleted_at IS NULL",
    )
    .bind(course_id)
    .fetch_one(&db.pool)
    .await?;

    let outcomes = match_videos_to_files(&keys, &scanned);
    let title_of: HashMap<&str, &str> = videos
        .iter()
        .map(|(id, t, _)| (id.as_str(), t.as_str()))
        .collect();

    let now = Utc::now().timestamp_millis();
    let mut tx = db.begin_write().await?;
    let result = sqlx::query(
        "UPDATE courses SET root_path=?, updated_at=?
         WHERE id=? AND deleted_at IS NULL",
    )
    .bind(&new_root)
    .bind(now)
    .bind(course_id)
    .execute(&mut *tx)
    .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("course {course_id}")));
    }

    let mut relinked = 0usize;
    let mut ambiguous = Vec::new();
    let mut missing = Vec::new();
    for (id, outcome) in &outcomes {
        match outcome {
            MatchOutcome::Relinked(path) => {
                // 指向的是用户自己文件夹里的文件：不再算应用下载的，永久删除时不能删它。
                sqlx::query("UPDATE videos SET file_path=?, app_owned_file=0 WHERE id=?")
                    .bind(path.to_string_lossy().to_string())
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
                // 数据目录、字幕、课件图、截图默认放在视频旁边的 `.courseai` 里，
                // 跟着视频一起搬走了；库里存的是绝对路径，得一起改，不然转好的可播放版本、
                // 课件图都找不到，后面处理还会写回旧位置。
                if let (Some(old_dir), Some(new_dir)) = (
                    old_file_of
                        .get(id.as_str())
                        .and_then(|fp| Path::new(fp).parent()),
                    path.parent(),
                ) {
                    rebase_video_paths(&mut tx, id, old_dir, new_dir).await?;
                }
                relinked += 1;
            }
            MatchOutcome::Ambiguous => {
                ambiguous.push(title_of.get(id.as_str()).copied().unwrap_or("").to_string());
            }
            MatchOutcome::Missing => {
                missing.push(title_of.get(id.as_str()).copied().unwrap_or("").to_string());
            }
        }
    }
    if let Some(cover) = old_cover.as_deref().and_then(|c| {
        rebase_moved_path(c, Path::new(&old_root), &root).filter(|p| Path::new(p).is_file())
    }) {
        sqlx::query("UPDATE courses SET cover_image=? WHERE id=?")
            .bind(cover)
            .bind(course_id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;

    Ok(RelinkResult {
        total: outcomes.len(),
        relinked,
        ambiguous,
        missing,
    })
}

/// 把这一讲存的其它绝对路径（数据目录、字幕、课件图、截图）从 old_dir 换到 new_dir 下。
/// 只改原处已经不在的，见 [`rebase_moved_path`]。
async fn rebase_video_paths(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    video_id: &str,
    old_dir: &Path,
    new_dir: &Path,
) -> AppResult<()> {
    for (table, column, key) in [
        ("videos", "data_dir", "id"),
        ("videos", "subtitle_path", "id"),
        ("slides", "image_path", "video_id"),
        ("slides", "composed_path", "video_id"),
        ("screenshots", "image_path", "video_id"),
    ] {
        let rows: Vec<(i64, String)> = sqlx::query_as(&format!(
            "SELECT rowid, {column} FROM {table} WHERE {key}=? AND {column} IS NOT NULL"
        ))
        .bind(video_id)
        .fetch_all(&mut **tx)
        .await?;
        for (rowid, value) in rows {
            if let Some(rebased) = rebase_moved_path(&value, old_dir, new_dir) {
                sqlx::query(&format!("UPDATE {table} SET {column}=? WHERE rowid=?"))
                    .bind(rebased)
                    .bind(rowid)
                    .execute(&mut **tx)
                    .await?;
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn cmd_relink_course_root(
    state: State<'_, AppState>,
    course_id: String,
    new_root: String,
) -> AppResult<RelinkResult> {
    relink_course_root(&state.db, &course_id, new_root).await
}

#[tauri::command]
pub async fn cmd_create_course(
    state: State<'_, AppState>,
    name: String,
    root_path: String,
) -> AppResult<Course> {
    create_course(&state.db, name, root_path).await
}

#[tauri::command]
pub async fn cmd_list_courses(state: State<'_, AppState>) -> AppResult<Vec<Course>> {
    list_courses(&state.db).await
}

#[tauri::command]
pub async fn cmd_delete_course(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> AppResult<()> {
    let video_ids: Vec<String> =
        sqlx::query_scalar("SELECT id FROM videos WHERE course_id=? AND deleted_at IS NULL")
            .bind(&id)
            .fetch_all(&state.db.pool)
            .await?;
    for video_id in video_ids {
        crate::pipeline::cancel_processing(&app, &video_id).await?;
        crate::commands::online_offline::stop(&video_id);
    }
    delete_course(&state.db, id).await
}

#[tauri::command]
pub async fn cmd_rename_course(
    state: State<'_, AppState>,
    id: String,
    name: String,
) -> AppResult<()> {
    rename_course(&state.db, id, name).await
}

#[tauri::command]
pub async fn cmd_reorder_courses(
    state: State<'_, AppState>,
    ordered_ids: Vec<String>,
) -> AppResult<()> {
    reorder_courses(&state.db, ordered_ids).await
}

#[tauri::command]
pub async fn cmd_set_course_color(
    state: State<'_, AppState>,
    id: String,
    color: Option<String>,
) -> AppResult<()> {
    set_course_color(&state.db, id, color).await
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn fresh_db() -> Db {
        let db_path = crate::db::test_db_path("courses");
        Db::connect_and_migrate(&db_path).await.unwrap()
    }

    async fn names(db: &Db) -> Vec<String> {
        list_courses(db)
            .await
            .unwrap()
            .into_iter()
            .map(|course| course.name)
            .collect()
    }

    #[tokio::test]
    async fn new_courses_go_first_and_manual_order_sticks() {
        let db = fresh_db().await;
        let a = create_course(&db, "A".into(), "/a".into()).await.unwrap();
        let b = create_course(&db, "B".into(), "/b".into()).await.unwrap();
        let c = create_course(&db, "C".into(), "/c".into()).await.unwrap();
        assert_eq!(names(&db).await, ["C", "B", "A"]);

        reorder_courses(&db, vec![a.id.clone(), c.id.clone(), b.id.clone()])
            .await
            .unwrap();
        assert_eq!(names(&db).await, ["A", "C", "B"]);
        // 改名不再把课程顶到最前。
        rename_course(&db, b.id.clone(), "B2".into()).await.unwrap();
        assert_eq!(names(&db).await, ["A", "C", "B2"]);
        // 之后新建的仍在最前。
        create_course(&db, "D".into(), "/d".into()).await.unwrap();
        assert_eq!(names(&db).await, ["D", "A", "C", "B2"]);
    }

    #[tokio::test]
    async fn reorder_rejects_stale_list() {
        let db = fresh_db().await;
        let a = create_course(&db, "A".into(), "/a".into()).await.unwrap();
        create_course(&db, "B".into(), "/b".into()).await.unwrap();
        let err = reorder_courses(&db, vec![a.id]).await.unwrap_err();
        assert!(err.to_string().contains("课程列表已变化"), "{err}");
        assert_eq!(names(&db).await, ["B", "A"]);
    }

    #[tokio::test]
    async fn course_color_is_validated_and_clearable() {
        let db = fresh_db().await;
        let a = create_course(&db, "A".into(), "/a".into()).await.unwrap();
        set_course_color(&db, a.id.clone(), Some("blue".into()))
            .await
            .unwrap();
        assert_eq!(
            list_courses(&db).await.unwrap()[0].color.as_deref(),
            Some("blue")
        );
        assert!(set_course_color(&db, a.id.clone(), Some("#fff".into()))
            .await
            .is_err());
        set_course_color(&db, a.id.clone(), None).await.unwrap();
        assert_eq!(list_courses(&db).await.unwrap()[0].color, None);
        assert!(set_course_color(&db, "missing".into(), None).await.is_err());
    }

    #[tokio::test]
    async fn register_then_cancel_sets_flag() {
        use std::sync::atomic::Ordering;
        let state = AppState::new(fresh_db().await);
        let flag = state.register_cancel("req-1");
        assert!(!flag.load(Ordering::SeqCst));
        state.cancel_rag("req-1");
        assert!(flag.load(Ordering::SeqCst));
        state.unregister_cancel("req-1", &flag);
        // 注销后再取消不 panic、也不影响旧 flag。
        state.cancel_rag("req-1");
    }

    #[tokio::test]
    async fn shared_task_registration_is_idempotent_and_raii_cleaned() {
        use std::sync::atomic::Ordering;
        let state = AppState::new(fresh_db().await);

        let first = state
            .register_task_if_free("workflow:video-1:notes")
            .unwrap();
        let cancel = first.cancel_token();
        assert!(state
            .register_task_if_free("workflow:video-1:notes")
            .is_none());

        state.cancel("workflow:video-1:notes");
        assert!(cancel.load(Ordering::SeqCst));

        drop(first);
        let next = state.register_task_if_free("workflow:video-1:notes");
        assert!(next.is_some());
    }

    #[tokio::test]
    async fn replacing_registration_keeps_the_newer_task_registered() {
        use std::sync::atomic::Ordering;
        let state = AppState::new(fresh_db().await);

        // 同 id 再登记（重新提取课件、重新翻译）：顶掉旧的，取消只落到新的上。
        let old = state.register_task("slides:video-1");
        let current = state.register_task("slides:video-1");
        state.cancel("slides:video-1");
        assert!(!old.cancel_token().load(Ordering::SeqCst));
        assert!(current.cancel_token().load(Ordering::SeqCst));

        // 旧任务收尾不能把新任务的登记删掉。
        drop(old);
        assert!(state.is_running("slides:video-1"));
        drop(current);
        assert!(!state.is_running("slides:video-1"));
    }

    #[tokio::test]
    async fn aborted_task_releases_its_registration() {
        // 「取消处理」直接中止整个任务：登记跟着任务一起释放，不会一直挡着下一次。
        let state = AppState::new(fresh_db().await);
        let registration = state.register_task_if_free("crop:video-1").unwrap();
        let task = tokio::spawn(async move {
            let _registration = registration;
            std::future::pending::<()>().await;
        });
        tokio::task::yield_now().await;
        assert!(state.is_running("crop:video-1"));
        task.abort();
        let _ = task.await;
        assert!(!state.is_running("crop:video-1"));
        assert!(state.register_task_if_free("crop:video-1").is_some());
    }

    #[tokio::test]
    async fn stale_request_cannot_unregister_new_cancel_flag() {
        use std::sync::atomic::Ordering;
        let state = AppState::new(fresh_db().await);
        let old = state.register_cancel("req-1");
        let current = state.register_cancel("req-1");

        state.unregister_cancel("req-1", &old);
        state.cancel_rag("req-1");

        assert!(!old.load(Ordering::SeqCst));
        assert!(current.load(Ordering::SeqCst));
        state.unregister_cancel("req-1", &current);
    }

    #[tokio::test]
    async fn create_then_list_returns_one() {
        let db = fresh_db().await;
        let course = create_course(&db, "申论".into(), "/tmp/shenlun".into())
            .await
            .unwrap();
        let list = list_courses(&db).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, course.id);
        assert_eq!(list[0].name, "申论");
        // 新建课程还没有视频，video_count 聚合应为 0。
        assert_eq!(list[0].video_count, 0);
    }

    #[tokio::test]
    async fn create_and_rename_reject_blank_course_names() {
        let db = fresh_db().await;
        let err = create_course(&db, "   ".into(), "/tmp/x".into())
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::Other(_)));

        let course = create_course(&db, "  旧名  ".into(), "/tmp/x".into())
            .await
            .unwrap();
        let list = list_courses(&db).await.unwrap();
        assert_eq!(list[0].name, "旧名");

        let err = rename_course(&db, course.id.clone(), "  ".into())
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::Other(_)));

        rename_course(&db, course.id, "  新名  ".into())
            .await
            .unwrap();
        let list = list_courses(&db).await.unwrap();
        assert_eq!(list[0].name, "新名");
    }

    #[tokio::test]
    async fn delete_removes_course() {
        let db = fresh_db().await;
        let course = create_course(&db, "x".into(), "/tmp/x".into())
            .await
            .unwrap();
        crate::commands::online_study::save(
            &db,
            &course.id,
            "https://www.bilibili.com/video/BV1xx411c7mD",
            "",
            None,
            vec![],
        )
        .await
        .unwrap();
        let online = |db: Db, id: String| async move {
            crate::commands::online_study::list(&db, &id)
                .await
                .unwrap()
                .len()
        };

        delete_course(&db, course.id.clone()).await.unwrap();

        assert_eq!(list_courses(&db).await.unwrap().len(), 0);
        // 进回收站还能恢复：B 站在线学习存的视频和笔记要留着。
        assert_eq!(online(db.clone(), course.id.clone()).await, 1);
        // 清空回收站、课程行真被删掉时才跟着删。
        crate::commands::videos::purge_trash(&db, &[])
            .await
            .unwrap();
        assert_eq!(online(db.clone(), course.id.clone()).await, 0);
    }

    #[tokio::test]
    async fn delete_trashes_videos_and_course_together() {
        // 复现：删课程后视频进了回收站、课程却还在。删除必须在同一事务里同时软删两者。
        let dir = tempfile::tempdir().unwrap();
        let db = fresh_db().await;
        let course = create_course(&db, "申论".into(), dir.path().to_string_lossy().into())
            .await
            .unwrap();
        let vpath = dir.path().join("a.mp4");
        std::fs::write(&vpath, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&db, &course.id, vpath, None)
            .await
            .unwrap();

        delete_course(&db, course.id.clone()).await.unwrap();

        // 课程从活跃列表消失，视频也从活跃列表消失（都进了回收站）。
        assert!(list_courses(&db).await.unwrap().is_empty());
        let active = crate::commands::videos::list_videos(&db, &course.id)
            .await
            .unwrap();
        assert!(active.is_empty());
        // 课程行本身确实被软删了（而不是只在列表层面漏掉）。
        let deleted: Option<i64> = sqlx::query_scalar("SELECT deleted_at FROM courses WHERE id=?")
            .bind(&course.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert!(deleted.is_some(), "课程行必须被软删");
        let v_deleted: Option<i64> = sqlx::query_scalar("SELECT deleted_at FROM videos WHERE id=?")
            .bind(&video.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert!(v_deleted.is_some(), "视频行必须被软删");
    }

    #[tokio::test]
    async fn delete_missing_course_reports_not_found() {
        let db = fresh_db().await;
        let err = delete_course(&db, "missing".into()).await.unwrap_err();
        assert!(matches!(err, AppError::NotFound(_)));
    }

    #[tokio::test]
    async fn relink_rejects_deleted_course() {
        let db = fresh_db().await;
        let course = create_course(&db, "c".into(), "/tmp/x".into())
            .await
            .unwrap();
        delete_course(&db, course.id.clone()).await.unwrap();
        let root = tempfile::tempdir().unwrap();

        let err = relink_course_root(&db, &course.id, root.path().to_string_lossy().to_string())
            .await
            .unwrap_err();

        assert!(matches!(err, AppError::NotFound(_)));
    }

    #[tokio::test]
    async fn rename_updates_course_name() {
        let db = fresh_db().await;
        let course = create_course(&db, "旧名".into(), "/tmp/x".into())
            .await
            .unwrap();
        rename_course(&db, course.id.clone(), "新名".into())
            .await
            .unwrap();
        let list = list_courses(&db).await.unwrap();
        assert_eq!(list[0].name, "新名");
    }

    #[test]
    fn matcher_handles_unique_missing_ambiguous_and_case() {
        let videos = vec![
            VideoKey {
                id: "u".into(),
                title: "u".into(),
                basename_lower: "a.mp4".into(),
                parent_dirs_lower: vec![],
            },
            VideoKey {
                id: "m".into(),
                title: "m".into(),
                basename_lower: "b.mp4".into(),
                parent_dirs_lower: vec![],
            },
            VideoKey {
                id: "d".into(),
                title: "d".into(),
                basename_lower: "c.mp4".into(),
                parent_dirs_lower: vec![],
            },
            VideoKey {
                id: "ci".into(),
                title: "ci".into(),
                basename_lower: "e.mp4".into(),
                parent_dirs_lower: vec![],
            },
        ];
        let scanned = vec![
            PathBuf::from("/x/a.mp4"),
            PathBuf::from("/x/c.mp4"),
            PathBuf::from("/y/c.mp4"),
            PathBuf::from("/z/E.MP4"),
        ];
        let out = match_videos_to_files(&videos, &scanned);
        let get = |id: &str| out.iter().find(|(i, _)| i == id).unwrap().1.clone();
        assert_eq!(get("u"), MatchOutcome::Relinked(PathBuf::from("/x/a.mp4")));
        assert_eq!(get("m"), MatchOutcome::Missing);
        assert_eq!(get("d"), MatchOutcome::Ambiguous);
        assert_eq!(get("ci"), MatchOutcome::Relinked(PathBuf::from("/z/E.MP4")));
    }

    #[cfg(unix)]
    #[test]
    fn scanner_does_not_follow_directory_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let sub = tmp.path().join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(sub.join("a.mp4"), b"x").unwrap();
        std::os::unix::fs::symlink(tmp.path(), sub.join("loop")).unwrap();

        let files = scan_files_recursive(tmp.path()).unwrap();

        assert_eq!(files, vec![sub.join("a.mp4")]);
    }

    #[tokio::test]
    async fn relink_updates_matched_paths_and_root() {
        let db = fresh_db().await;
        let course = create_course(&db, "ml".into(), "/old".into())
            .await
            .unwrap();
        for (vid, fp) in [("v1", "/old/a.mp4"), ("v2", "/old/b.mp4")] {
            sqlx::query(
                "INSERT INTO videos (id,course_id,title,source_type,file_path,data_dir,created_at)
                 VALUES (?,?,?,?,?,?,?)",
            )
            .bind(vid)
            .bind(&course.id)
            .bind(vid)
            .bind("local")
            .bind(fp)
            .bind("/old/.courseai")
            .bind(0i64)
            .execute(&db.pool)
            .await
            .unwrap();
        }

        let tmp = tempfile::tempdir().unwrap();
        let sub = tmp.path().join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(sub.join("a.mp4"), b"x").unwrap();

        let res = relink_course_root(&db, &course.id, tmp.path().to_string_lossy().to_string())
            .await
            .unwrap();

        assert_eq!(res.total, 2);
        assert_eq!(res.relinked, 1);
        assert_eq!(res.missing, vec!["v2".to_string()]);

        let a_path: String = sqlx::query_scalar("SELECT file_path FROM videos WHERE id='v1'")
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(a_path, sub.join("a.mp4").to_string_lossy());

        let root: String = sqlx::query_scalar("SELECT root_path FROM courses WHERE id=?")
            .bind(&course.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(root, tmp.path().to_string_lossy());
    }

    #[test]
    fn matcher_picks_same_named_files_by_their_folders() {
        let videos = vec![
            VideoKey::from_path("c1".into(), "c1".into(), "/old/课/第1章/01.mp4"),
            VideoKey::from_path("c2".into(), "c2".into(), "/old/课/第2章/01.mp4"),
            VideoKey::from_path("x".into(), "x".into(), "/old/别处/02.mp4"),
        ];
        let scanned = vec![
            PathBuf::from("/new/课/第1章/01.mp4"),
            PathBuf::from("/new/课/第2章/01.mp4"),
            PathBuf::from("/new/a/02.mp4"),
            PathBuf::from("/new/b/02.mp4"),
        ];
        let out = match_videos_to_files(&videos, &scanned);
        let get = |id: &str| out.iter().find(|(i, _)| i == id).unwrap().1.clone();
        assert_eq!(
            get("c1"),
            MatchOutcome::Relinked(PathBuf::from("/new/课/第1章/01.mp4"))
        );
        assert_eq!(
            get("c2"),
            MatchOutcome::Relinked(PathBuf::from("/new/课/第2章/01.mp4"))
        );
        // 目录名一级都对不上：猜不出是哪份。
        assert_eq!(get("x"), MatchOutcome::Ambiguous);
    }

    #[test]
    fn scanner_skips_app_data_folders() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("a.mp4"), b"x").unwrap();
        for dir in [".courseai/v1", ".courseai-import/job"] {
            let d = tmp.path().join(dir);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("a.mp4"), b"x").unwrap();
        }

        let files = scan_files_recursive(tmp.path()).unwrap();

        assert_eq!(files, vec![tmp.path().join("a.mp4")]);
    }

    #[test]
    fn rebases_only_paths_that_moved_away() {
        let tmp = tempfile::tempdir().unwrap();
        let old = tmp.path().join("old");
        let new = tmp.path().join("new");
        let gone = old.join(".courseai/v1").to_string_lossy().to_string();
        assert_eq!(
            rebase_moved_path(&gone, &old, &new),
            Some(new.join(".courseai/v1").to_string_lossy().to_string())
        );
        // 原处还在（是复制不是搬走）就不动。
        std::fs::create_dir_all(old.join(".courseai/v1")).unwrap();
        assert_eq!(rebase_moved_path(&gone, &old, &new), None);
        // 不在旧目录下面的（比如另选了存储位置）不动。
        assert_eq!(rebase_moved_path("/elsewhere/v1", &old, &new), None);
        assert_eq!(rebase_moved_path("", &old, &new), None);
    }

    #[tokio::test]
    async fn relink_moves_data_dir_and_slides_along_with_the_video() {
        let db = fresh_db().await;
        let tmp = tempfile::tempdir().unwrap();
        let old_root = tmp.path().join("旧位置");
        let new_root = tmp.path().join("新位置");
        let course = create_course(&db, "c".into(), old_root.to_string_lossy().to_string())
            .await
            .unwrap();
        let old_dir = old_root.join("第1章");
        let p = |path: PathBuf| path.to_string_lossy().to_string();
        sqlx::query(
            "INSERT INTO videos (id,course_id,title,source_type,file_path,data_dir,subtitle_path,created_at)
             VALUES ('v1',?,'第一讲','local',?,?,?,0)",
        )
        .bind(&course.id)
        .bind(p(old_dir.join("01.mp4")))
        .bind(p(old_dir.join(".courseai/v1")))
        .bind(p(old_dir.join("01.srt")))
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO slides(video_id,image_path,composed_path,start_ms,page_no) VALUES ('v1',?,NULL,0,1)",
        )
        .bind(p(old_dir.join(".courseai/v1/slides/0001.jpg")))
        .execute(&db.pool)
        .await
        .unwrap();

        // 整个文件夹搬到了新位置（旧位置已经没有了）。
        let new_dir = new_root.join("第1章");
        std::fs::create_dir_all(new_dir.join(".courseai/v1/slides")).unwrap();
        std::fs::write(new_dir.join("01.mp4"), b"x").unwrap();
        std::fs::write(new_dir.join(".courseai/v1/slides/0001.jpg"), b"x").unwrap();

        let res = relink_course_root(&db, &course.id, p(new_root.clone()))
            .await
            .unwrap();
        assert_eq!(res.relinked, 1);

        let (file, data_dir, subtitle): (String, String, String) =
            sqlx::query_as("SELECT file_path, data_dir, subtitle_path FROM videos WHERE id='v1'")
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(file, p(new_dir.join("01.mp4")));
        assert_eq!(data_dir, p(new_dir.join(".courseai/v1")));
        assert_eq!(subtitle, p(new_dir.join("01.srt")));
        let (slide, composed): (String, Option<String>) =
            sqlx::query_as("SELECT image_path, composed_path FROM slides WHERE video_id='v1'")
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(slide, p(new_dir.join(".courseai/v1/slides/0001.jpg")));
        assert_eq!(composed, None);
    }
}
