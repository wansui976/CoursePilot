//! B站收藏夹读取：只读取用户自己的收藏夹与视频元数据，不修改收藏夹内容。
//!
//! API：
//! - /x/web-interface/nav：验证登录态并读取当前 UID
//! - /x/v3/fav/folder/created/list-all：列出用户创建的收藏夹
//! - /x/v3/fav/resource/list：按 has_more 完整分页读取收藏夹条目
//!
//! 分页请求串行执行并稍作间隔，避免大收藏夹连续请求触发限流。仅返回可下载的普通视频；
//! 已失效条目与非视频资源计入 skipped_count，不会伪装成「空收藏夹」。

use crate::error::{AppError, AppResult};
use reqwest::{Client, StatusCode};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;
use std::time::Duration;

const API_BASE: &str = "https://api.bilibili.com";
const BILIBILI_REFERER: &str = "https://www.bilibili.com/";
const BROWSER_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
     (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const PAGE_SIZE: u32 = 20;
/// 防止接口异常时 has_more 永远为 true；到达上限会明确报错，不会静默返回不完整清单。
const MAX_PAGES: u32 = 10_000;
const MAX_ITEMS: usize = 200_000;
const PAGE_DELAY: Duration = Duration::from_millis(350);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(25);

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct FavoriteFolder {
    /// 收藏夹完整 media_id（不是短 fid）。
    pub id: String,
    pub title: String,
    pub media_count: i64,
    pub is_private: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct FavoriteMedia {
    pub bvid: String,
    pub url: String,
    pub title: String,
    pub uploader: Option<String>,
    pub duration_ms: Option<i64>,
    /// B站资源列表的 page 字段：该稿件的分 P 总数。
    pub page_count: u32,
    pub fav_time: Option<i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct FavoriteInfo {
    pub folder_id: String,
    pub title: String,
    /// 收藏夹元数据中的总条目数，包含失效/非视频资源。
    pub total_count: i64,
    /// 可导入的普通视频条目。
    pub items: Vec<FavoriteMedia>,
    /// 已失效或非视频条目数；避免把过滤后的列表误报成收藏夹总量。
    pub skipped_count: usize,
}

/// 收藏夹分页读取进度。只包含计数与页码，不包含 Cookie 或账号凭据。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct FavoriteProgress {
    pub page: u32,
    pub fetched_count: usize,
    pub total_count: i64,
    pub skipped_count: usize,
    pub has_more: bool,
}

#[derive(Debug)]
struct FavoritePage {
    title: String,
    total_count: i64,
    items: Vec<FavoriteMedia>,
    skipped_count: usize,
    has_more: bool,
}

fn client() -> AppResult<Client> {
    crate::net_proxy::client_builder()
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|error| AppError::Pipeline(format!("构造 B 站 HTTP 客户端失败：{error}")))
}

async fn request_json(
    client: &Client,
    path: &str,
    params: &[(&str, String)],
    cookies: &str,
) -> AppResult<(StatusCode, Value)> {
    let response = client
        .get(format!("{API_BASE}{path}"))
        .query(params)
        .header(reqwest::header::USER_AGENT, BROWSER_USER_AGENT)
        .header(reqwest::header::REFERER, BILIBILI_REFERER)
        .header(reqwest::header::ACCEPT, "application/json, text/plain, */*")
        .header(reqwest::header::COOKIE, cookies)
        .send()
        .await
        .map_err(|error| AppError::Pipeline(format!("B 站收藏夹请求失败：{error}")))?;

    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|error| AppError::Pipeline(format!("读取 B 站收藏夹响应失败：{error}")))?;
    let json: Value = serde_json::from_str(&body)
        .map_err(|error| AppError::Pipeline(format!("B 站收藏夹响应不是有效 JSON：{error}")))?;
    Ok((status, json))
}

fn api_code_error(code: i64, message: &str) -> AppError {
    let detail = if message.trim().is_empty() {
        format!("B站接口返回错误码 {code}")
    } else {
        format!("B站接口返回错误码 {code}：{message}")
    };
    if matches!(code, -101 | -102 | -111 | -403) {
        AppError::Config(format!("{detail}。请重新导入有效的 B 站 cookies.txt"))
    } else {
        AppError::Pipeline(detail)
    }
}

fn check_api_response(status: StatusCode, json: &Value) -> AppResult<&Value> {
    if !status.is_success() {
        return Err(AppError::Pipeline(format!("B 站接口 HTTP {status}")));
    }
    let code = json.get("code").and_then(Value::as_i64).unwrap_or(-1);
    if code != 0 {
        return Err(api_code_error(
            code,
            json.get("message").and_then(Value::as_str).unwrap_or(""),
        ));
    }
    json.get("data")
        .ok_or_else(|| AppError::Pipeline("B 站接口响应缺少 data 字段，接口可能已变更".into()))
}

fn json_id(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| value.as_i64().map(|value| value.to_string()))
        .or_else(|| value.as_u64().map(|value| value.to_string()))
}

async fn current_user_mid(client: &Client, cookies: &str) -> AppResult<String> {
    let (status, json) = request_json(client, "/x/web-interface/nav", &[], cookies).await?;
    if !status.is_success() {
        return Err(AppError::Pipeline(format!("B 站登录态检查 HTTP {status}")));
    }
    let data = json
        .get("data")
        .ok_or_else(|| AppError::Pipeline("B 站登录态响应缺少 data，无法确认账号".into()))?;
    if data.get("isLogin").and_then(Value::as_bool) != Some(true) {
        return Err(AppError::Config(
            "B 站登录态无效或已过期，请重新导入 cookies.txt".into(),
        ));
    }
    let mid = data
        .get("mid")
        .and_then(json_id)
        .ok_or_else(|| AppError::Pipeline("B 站已返回登录态，但 nav 响应缺少用户 UID".into()))?;
    Ok(mid)
}

fn parse_folders(data: &Value) -> AppResult<Vec<FavoriteFolder>> {
    let Some(rows) = data.get("list").and_then(Value::as_array) else {
        // 已登录但没有创建任何收藏夹时，B站会返回 list=null。
        return Ok(Vec::new());
    };
    let mut folders = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(id) = row.get("id").and_then(json_id) else {
            return Err(AppError::Pipeline(
                "B 站收藏夹列表中出现缺少 id 的条目，接口可能已变更".into(),
            ));
        };
        let title = row
            .get("title")
            .and_then(Value::as_str)
            .filter(|title| !title.trim().is_empty())
            .unwrap_or("未命名收藏夹")
            .to_string();
        let media_count = row
            .get("media_count")
            .and_then(Value::as_i64)
            .or_else(|| row.get("media_count").and_then(Value::as_str)?.parse().ok())
            .unwrap_or(0)
            .max(0);
        let attr = row.get("attr").and_then(Value::as_i64).unwrap_or(0);
        folders.push(FavoriteFolder {
            id,
            title,
            media_count,
            // B站收藏夹 attr 的 bit 1 表示私有；私有夹仍可由本人登录后读取。
            is_private: attr & 2 != 0,
        });
    }
    Ok(folders)
}

fn valid_bvid(value: &str) -> bool {
    value.starts_with("BV")
        && value.len() >= 10
        && value.len() <= 16
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn parse_media(row: &Value) -> Option<FavoriteMedia> {
    // type=2 是普通视频稿件；其他资源类型暂不走视频下载队列。
    if row.get("type").and_then(Value::as_i64).unwrap_or(2) != 2 {
        return None;
    }
    // attr 非 0 的资源通常已失效/被屏蔽；保留在 skipped_count，不生成不可用下载任务。
    if row.get("attr").and_then(Value::as_i64).unwrap_or(0) != 0 {
        return None;
    }
    let bvid = row
        .get("bvid")
        .and_then(Value::as_str)
        .or_else(|| row.get("bv_id").and_then(Value::as_str))?
        .trim()
        .to_string();
    if !valid_bvid(&bvid) {
        return None;
    }
    let title = row
        .get("title")
        .and_then(Value::as_str)
        .filter(|title| !title.trim().is_empty())
        .unwrap_or("未命名视频")
        .to_string();
    let uploader = row
        .pointer("/upper/name")
        .and_then(Value::as_str)
        .filter(|name| !name.trim().is_empty())
        .map(str::to_string);
    let duration_ms = row
        .get("duration")
        .and_then(Value::as_f64)
        .filter(|seconds| *seconds > 0.0)
        .map(|seconds| (seconds * 1000.0) as i64);
    let page_count = row
        .get("page")
        .and_then(Value::as_i64)
        .filter(|count| *count > 0)
        .unwrap_or(1)
        .clamp(1, 1000) as u32;
    let fav_time = row
        .get("fav_time")
        .and_then(Value::as_i64)
        .filter(|time| *time > 0);
    Some(FavoriteMedia {
        bvid: bvid.clone(),
        url: format!("https://www.bilibili.com/video/{bvid}"),
        title,
        uploader,
        duration_ms,
        page_count,
        fav_time,
    })
}

fn parse_favorite_page(data: &Value, fallback_title: &str) -> AppResult<FavoritePage> {
    let null = Value::Null;
    let info = data.get("info").unwrap_or(&null);
    let title = info
        .get("title")
        .and_then(Value::as_str)
        .filter(|title| !title.trim().is_empty())
        .unwrap_or(fallback_title)
        .to_string();
    let total_count = info
        .get("media_count")
        .and_then(Value::as_i64)
        .or_else(|| {
            info.get("media_count")
                .and_then(Value::as_str)?
                .parse()
                .ok()
        })
        .unwrap_or(0)
        .max(0);
    let has_more = data
        .get("has_more")
        .and_then(Value::as_bool)
        .ok_or_else(|| {
            AppError::Pipeline("B 站收藏夹响应缺少 has_more，不能确认分页是否完整".into())
        })?;
    let rows = data
        .get("medias")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if rows.is_empty() && has_more {
        return Err(AppError::Pipeline(
            "B 站收藏夹返回空页但 has_more=true，已停止以避免生成不完整清单".into(),
        ));
    }

    let mut items = Vec::new();
    let mut skipped_count = 0;
    for row in &rows {
        match parse_media(row) {
            Some(item) => items.push(item),
            None => skipped_count += 1,
        }
    }
    Ok(FavoritePage {
        title,
        total_count,
        items,
        skipped_count,
        has_more,
    })
}

/// 获取当前登录用户创建的收藏夹。需要有效 SESSDATA 登录态。
pub async fn list_folders(cookies: &str) -> AppResult<Vec<FavoriteFolder>> {
    let client = client()?;
    let mid = current_user_mid(&client, cookies).await?;
    let params = [("up_mid", mid), ("platform", "web".to_string())];
    let (status, json) = request_json(
        &client,
        "/x/v3/fav/folder/created/list-all",
        &params,
        cookies,
    )
    .await?;
    let data = check_api_response(status, &json)?;
    parse_folders(data)
}

/// 兼容旧调用方的完整分页读取接口。
pub async fn list_folder_items(cookies: &str, media_id: &str) -> AppResult<FavoriteInfo> {
    list_folder_items_with_progress(cookies, media_id, || false, |_| {}).await
}

/// 完整分页读取收藏夹；按 has_more 终止，支持取消与逐页进度回调。
///
/// 取消检查覆盖分页请求及页间等待，最多约 100ms 响应延迟；登录态初始校验仍受
/// HTTP 超时约束。不会把中途取消或接口异常返回为一个看似完整的收藏夹。
pub async fn list_folder_items_with_progress<F, C>(
    cookies: &str,
    media_id: &str,
    is_cancelled: C,
    mut on_progress: F,
) -> AppResult<FavoriteInfo>
where
    F: FnMut(FavoriteProgress) + Send + 'static,
    C: Fn() -> bool + Send + 'static,
{
    let media_id = media_id.trim();
    if media_id.is_empty() || !media_id.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(AppError::Config("收藏夹 ID 无效".into()));
    }

    if is_cancelled() {
        return Err(AppError::Other("收藏夹读取已取消".into()));
    }

    let client = client()?;
    // 先验证当前登录账号，避免私有收藏夹请求被当成空结果。
    let _mid = current_user_mid(&client, cookies).await?;
    if is_cancelled() {
        return Err(AppError::Other("收藏夹读取已取消".into()));
    }

    let mut page = 1_u32;
    let mut title = format!("收藏夹 {media_id}");
    let mut total_count = 0_i64;
    let mut skipped_count = 0_usize;
    let mut items = Vec::new();
    let mut seen = HashSet::new();

    loop {
        if is_cancelled() {
            return Err(AppError::Other("收藏夹读取已取消".into()));
        }
        if page > MAX_PAGES {
            return Err(AppError::Pipeline(format!(
                "收藏夹超过安全分页上限（{MAX_PAGES} 页），已停止；当前清单未被当作完整结果"
            )));
        }
        let params = [
            ("media_id", media_id.to_string()),
            ("pn", page.to_string()),
            ("ps", PAGE_SIZE.to_string()),
            ("order", "mtime".to_string()),
            ("type", "0".to_string()),
            ("platform", "web".to_string()),
        ];

        // 不让一个卡住的网络请求阻止用户取消整个读取任务。
        let request = request_json(&client, "/x/v3/fav/resource/list", &params, cookies);
        tokio::pin!(request);
        let (status, json) = loop {
            tokio::select! {
                result = &mut request => break result?,
                _ = tokio::time::sleep(Duration::from_millis(100)) => {
                    if is_cancelled() {
                        return Err(AppError::Other("收藏夹读取已取消".into()));
                    }
                }
            }
        };

        let data = check_api_response(status, &json)?;
        let parsed = parse_favorite_page(data, &title)?;
        if !parsed.title.trim().is_empty() {
            title = parsed.title;
        }
        if parsed.total_count > 0 {
            total_count = parsed.total_count;
        }
        skipped_count += parsed.skipped_count;
        for item in parsed.items {
            if seen.insert(item.bvid.clone()) {
                items.push(item);
            }
            // 分页期间收藏夹被修改可能导致相邻页重复；只去重，不计入失效/非视频条目。
        }
        if items.len().saturating_add(skipped_count) > MAX_ITEMS {
            return Err(AppError::Pipeline(format!(
                "收藏夹条目超过安全上限（{MAX_ITEMS}），已停止；请分批整理收藏夹后重试"
            )));
        }

        on_progress(FavoriteProgress {
            page,
            fetched_count: items.len().saturating_add(skipped_count),
            total_count,
            skipped_count,
            has_more: parsed.has_more,
        });

        if !parsed.has_more {
            break;
        }
        page += 1;
        let page_delay = tokio::time::sleep(PAGE_DELAY);
        tokio::pin!(page_delay);
        loop {
            tokio::select! {
                _ = &mut page_delay => break,
                _ = tokio::time::sleep(Duration::from_millis(100)) => {
                    if is_cancelled() {
                        return Err(AppError::Other("收藏夹读取已取消".into()));
                    }
                }
            }
        }
    }

    if is_cancelled() {
        return Err(AppError::Other("收藏夹读取已取消".into()));
    }

    Ok(FavoriteInfo {
        folder_id: media_id.to_string(),
        title,
        total_count: total_count.max((items.len() + skipped_count) as i64),
        items,
        skipped_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_created_folders_using_complete_media_id() {
        let data = serde_json::json!({
            "count": 2,
            "list": [
                {"id": 44233921, "fid": 442339, "title": "默认收藏夹", "media_count": 85, "attr": 0},
                {"id": 936347621, "fid": 9363476, "title": "私有学习夹", "media_count": 12, "attr": 22}
            ]
        });
        let folders = parse_folders(&data).unwrap();
        assert_eq!(folders.len(), 2);
        assert_eq!(folders[0].id, "44233921");
        assert_eq!(folders[0].media_count, 85);
        assert!(!folders[0].is_private);
        assert!(folders[1].is_private);
    }

    #[test]
    fn empty_folder_list_is_a_valid_empty_result() {
        let data = serde_json::json!({"count": 0, "list": null});
        assert!(parse_folders(&data).unwrap().is_empty());
    }

    #[test]
    fn parses_video_metadata_and_multi_page_count() {
        let row = serde_json::json!({
            "type": 2,
            "attr": 0,
            "bvid": "BV1Et411j72N",
            "title": "数学基础课",
            "upper": {"name": "课程老师"},
            "duration": 1247,
            "page": 3,
            "fav_time": 1770000000
        });
        let item = parse_media(&row).unwrap();
        assert_eq!(item.url, "https://www.bilibili.com/video/BV1Et411j72N");
        assert_eq!(item.uploader.as_deref(), Some("课程老师"));
        assert_eq!(item.duration_ms, Some(1_247_000));
        assert_eq!(item.page_count, 3);
    }

    #[test]
    fn invalid_and_non_video_resources_are_not_downloadable() {
        let invalid = serde_json::json!({"type": 2, "attr": 1, "bvid": "BV1Et411j72N"});
        let audio = serde_json::json!({"type": 12, "attr": 0, "id": 123});
        assert!(parse_media(&invalid).is_none());
        assert!(parse_media(&audio).is_none());
    }

    #[test]
    fn pagination_requires_has_more_and_never_silently_truncates() {
        let missing = serde_json::json!({"info": {"title": "学习"}, "medias": []});
        assert!(parse_favorite_page(&missing, "学习").is_err());

        let empty_more = serde_json::json!({
            "info": {"title": "学习"},
            "medias": [],
            "has_more": true
        });
        assert!(parse_favorite_page(&empty_more, "学习").is_err());
    }

    #[test]
    fn parses_last_page_and_counts_unavailable_entries() {
        let data = serde_json::json!({
            "info": {"title": "学习收藏夹", "media_count": 2},
            "medias": [
                {"type": 2, "attr": 0, "bvid": "BV1Et411j72N", "title": "可用视频", "page": 1},
                {"type": 2, "attr": 1, "bvid": "BV1Et411j72M", "title": "已失效视频"}
            ],
            "has_more": false
        });
        let page = parse_favorite_page(&data, "fallback").unwrap();
        assert_eq!(page.title, "学习收藏夹");
        assert_eq!(page.total_count, 2);
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.skipped_count, 1);
        assert!(!page.has_more);
    }
}
