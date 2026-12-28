use crate::commands::courses::AppState;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use tauri::State;

/// 密钥存储自己用的键前缀（实际存系统钥匙串，见 `llm::keychain`；
/// 钥匙串不可用时的回退也落在这两个前缀下）。这两组前缀下的值必须挡在通用设置接口之外。
const SECRET_PREFIXES: &[&str] = &["llm_key_", "secret_"];

/// 历史包袱：旧版本把这几项凭证的明文直接存在同名设置里，新版本改存到 `secret_*`
/// 并把旧值清空，但老库里可能还留着。名字一并挡掉。
const LEGACY_SECRET_KEYS: &[&str] = &[
    "dashscope_api_key",
    "volcengine_asr_access_token",
    "aliyun_ocr_access_key_secret",
    // 局域网共享的 TLS 私钥与访问口令：旧版本直接存在同名设置里。
    "lan_share_key",
    "lan_share_token",
];

/// 这个键是否装着凭证。
///
/// 为什么需要它：设置页读写设置走的是一个**键名任意**的通用接口，而凭证就在同一张
/// 表里。于是「保存密钥」那边再怎么克制（`cmd_has_secret` 只回布尔、从不回读明文）
/// 都没用——注入到 WebView 里的脚本换个键名从通用接口就把明文取走了。
/// 密钥的读取只允许发生在 Rust 侧（调用大模型/ASR/OCR 时），不给前端任何回读路径。
pub fn is_secret_key(key: &str) -> bool {
    SECRET_PREFIXES.iter().any(|prefix| key.starts_with(prefix))
        || LEGACY_SECRET_KEYS.contains(&key)
}

fn reject_secret_key(key: &str) -> AppResult<()> {
    if is_secret_key(key) {
        return Err(AppError::Other(format!(
            "设置项 {key} 装着凭证，不能通过通用设置接口读写（保存请用专门的凭证接口）"
        )));
    }
    Ok(())
}

/// 不含密钥、但决定「已存的 Key 会发到哪」的配置键。
///
/// 它们只能由 `cmd_save_llm_profiles` 写：通用写接口要是能改 `llm_profiles` 的
/// base_url，注入脚本就可以改完地址再触发一次 AI 任务，把钥匙串里的 Key 发到
/// 自己指定的主机——和直接读 `llm_key_*` 等价。读取仍允许，设置页要读路由。
///
/// `obsidian_config` 同理：里面的 MCP 地址一变，`secret_obsidian_token` 就会被发到
/// 另一台主机，所以只能走 `cmd_save_obsidian_config`。
///
/// `network_proxy` 也是：代理决定请求（连同 Key）先经过谁，只能走 `cmd_network_proxy_save`。
const WRITE_PROTECTED_KEYS: &[&str] = &[
    "llm_profiles",
    "llm_task_routing",
    "obsidian_config",
    crate::net_proxy::SETTING,
    // 「后台任务也用 ChatGPT 套餐」要用户自己在设置页打开：助手的设置工具、通用接口都改不了它。
    crate::llm::chatgpt::BACKGROUND_SETTING,
    // 把 API Key 传到网盘上，只能由用户在设置页打开；改动时间决定哪边的配置算数。
    crate::sync::llm_config::SETTING_ENABLED,
    crate::sync::llm_config::SETTING_STATE,
];

fn reject_protected_write(key: &str) -> AppResult<()> {
    reject_secret_key(key)?;
    if WRITE_PROTECTED_KEYS.contains(&key) {
        return Err(AppError::Other(format!(
            "设置项 {key} 需要通过专用配置接口保存，不能走通用设置接口"
        )));
    }
    Ok(())
}

pub async fn set_setting(db: &Db, key: &str, value: &str) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO settings(key,value) VALUES(?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .bind(key)
    .bind(value)
    .execute(&db.pool)
    .await?;
    Ok(())
}

pub async fn get_setting(db: &Db, key: &str) -> AppResult<Option<String>> {
    Ok(
        sqlx::query_scalar::<_, String>("SELECT value FROM settings WHERE key=?")
            .bind(key)
            .fetch_optional(&db.pool)
            .await?,
    )
}

#[tauri::command]
pub async fn cmd_set_setting(
    state: State<'_, AppState>,
    key: String,
    value: String,
) -> AppResult<()> {
    // 写也挡：从通用接口塞一个 `llm_key_*` 进去会绕过密钥存储该做的事
    // （清掉同名的历史明文），也让前端多出一条能往凭证里写东西的路。
    // 大模型配置也挡：改 base_url 等于改「已存 Key 会发到哪」。
    reject_protected_write(&key)?;
    set_setting(&state.db, &key, &value).await
}

#[tauri::command]
pub async fn cmd_get_setting(state: State<'_, AppState>, key: String) -> AppResult<Option<String>> {
    reject_secret_key(&key)?;
    get_setting(&state.db, &key).await
}

/// 保存一项敏感凭证（ASR/OCR 密钥）到密钥存储，与 LLM key 同一套机制。
#[tauri::command]
pub async fn cmd_set_secret(
    state: State<'_, AppState>,
    name: String,
    value: String,
) -> AppResult<()> {
    crate::llm::keychain::set_secret(&state.db, &name, &value).await
}

/// 是否已配置某项敏感凭证：只回布尔、不回读明文，供设置页显示「已配置」。
#[tauri::command]
pub async fn cmd_has_secret(state: State<'_, AppState>, name: String) -> AppResult<bool> {
    crate::llm::keychain::has_secret_or_legacy(&state.db, &name).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[tokio::test]
    async fn upsert_round_trip() {
        let dir = tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("test.db"))
            .await
            .unwrap();
        assert_eq!(get_setting(&db, "x").await.unwrap(), None);
        set_setting(&db, "x", "v1").await.unwrap();
        set_setting(&db, "x", "v2").await.unwrap();
        assert_eq!(get_setting(&db, "x").await.unwrap(), Some("v2".into()));
    }

    #[test]
    fn credential_keys_are_off_limits_to_the_generic_setting_api() {
        // 大模型 Key 与 ASR/OCR 凭证在同一张设置表里，键前缀是它们唯一的标记。
        assert!(is_secret_key("llm_key_p1"));
        assert!(is_secret_key("secret_dashscope_api_key"));
        // 旧版本把明文存在同名设置里，老库里可能还留着。
        assert!(is_secret_key("dashscope_api_key"));
        assert!(is_secret_key("volcengine_asr_access_token"));
        assert!(is_secret_key("aliyun_ocr_access_key_secret"));
        assert!(is_secret_key("lan_share_key"));
        assert!(is_secret_key("lan_share_token"));
        // 证书是公开材料，设置页照常可读。
        assert!(!is_secret_key("lan_share_cert"));

        // 设置页真正要读写的那些不能被误伤：AccessKey ID、AppID 是标识不是密钥，
        // 少了它们「已配置」的判断和 ASR 请求都会散架。
        for key in [
            "aliyun_ocr_access_key_id",
            "aliyun_ocr_type",
            "volcengine_asr_app_id",
            "volcengine_asr_hotwords",
            "llm_profiles",
            "llm_task_routing",
            "asr_backend",
            "slides_auto_extract",
            "subtitle_autocorrect",
        ] {
            assert!(!is_secret_key(key), "{key} 被误判成凭证了");
        }
    }

    #[test]
    fn rejection_message_does_not_leak_the_value() {
        let error = reject_secret_key("llm_key_p1").unwrap_err().to_string();
        assert!(error.contains("llm_key_p1"));
        assert!(reject_secret_key("asr_backend").is_ok());
    }

    #[test]
    fn generic_setting_writes_cannot_rewrite_llm_profiles_or_routing() {
        // 这两个键不含密钥，但决定已存的 Key 发到哪：允许通用写接口改 profile 的
        // base_url，等于给了注入脚本一条把 Key 发出去的等价路径。
        assert!(reject_protected_write("llm_profiles").is_err());
        assert!(reject_protected_write("llm_task_routing").is_err());
        assert!(reject_protected_write("network_proxy").is_err());
        assert!(reject_protected_write("remote_sync_llm").is_err());
        // 其他设置照常可写；读取路由仍允许（设置页与助手都要读）。
        assert!(reject_protected_write("asr_backend").is_ok());
        assert!(reject_secret_key("llm_task_routing").is_ok());
    }
}
