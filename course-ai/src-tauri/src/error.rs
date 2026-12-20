use serde::ser::SerializeStruct;
use serde::{Serialize, Serializer};

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
    #[error("migration error: {0}")]
    Migrate(#[from] sqlx::migrate::MigrateError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("config error: {0}")]
    Config(String),
    #[error("not found: {0}")]
    NotFound(String),
    /// 处理流水线的失败原因本身就是写给用户看的一句话（「volcengine submit 失败：…」），
    /// 会原样出现在处理队列的卡片上，所以不加类型前缀。
    #[error("{0}")]
    Pipeline(String),
    /// 再试一次也是同一个答复：鉴权失败、额度耗尽、请求本身有问题。
    ///
    /// 单独立一个变体是为了让**重试逻辑**能问出「这值得再等一轮吗」。展示文案与
    /// `Other` 完全一致，前端不必区分。
    #[error("{0}")]
    Permanent(String),
    /// 凭据、账号权限或余额导致的永久失败。同一个 Profile 的其他请求也不会成功，
    /// 但路由到别的 Profile 的任务仍应继续。
    #[error("{message}")]
    Account {
        message: String,
        /// 嵌套任务可能单独路由；记录真正发出失败请求的 Profile，避免停错账号。
        profile_id: Option<String>,
    },
    /// 用户自己停掉的。和失败分开，前端据此不把它当成出错来展示。
    ///
    /// 重试语义与 `Other` 相同（不算永久错误），只多了一个能被认出来的类型。
    #[error("{0}")]
    Cancelled(String),
    /// 要改的东西在读取之后被别处改过（如 Obsidian 笔记被外部编辑）。
    /// 原样重试必然再撞上，所以算永久错误；要重新读取后再试。
    #[error("{0}")]
    Conflict(String),
    /// 第三方站点的登录已失效（如超星 Cookie 过期），要用户重新登录。
    ///
    /// 展示文案沿用改动前 `Config` 的样子，前端的 `humanizeError` 会去掉前缀。
    #[error("config error: {0}")]
    LoginExpired(String),
    #[error("{0}")]
    Other(String),
}

impl AppError {
    /// 重试救不了的错误。退避重试是为网络抖动准备的，拿它去撞一个 402
    /// 只是让用户多等几轮，最后拿到同一句话。
    pub fn is_permanent(&self) -> bool {
        matches!(
            self,
            AppError::Permanent(_) | AppError::Account { .. } | AppError::Conflict(_)
        )
    }

    /// 同一个账号/Profile 的其他请求也必然失败，可用于阻止重复付费或重复报错。
    pub fn is_account_failure(&self) -> bool {
        matches!(self, AppError::Account { .. })
    }

    pub fn account(message: String) -> AppError {
        AppError::Account {
            message,
            profile_id: None,
        }
    }

    /// 给账号错误补上实际执行请求的 Profile。已有归属优先，外层不能覆盖内层路由。
    pub fn with_account_profile(self, profile_id: Option<&str>) -> AppError {
        match self {
            AppError::Account {
                message,
                profile_id: existing,
            } => AppError::Account {
                message,
                profile_id: existing.or_else(|| profile_id.map(str::to_owned)),
            },
            other => other,
        }
    }

    pub fn account_profile_id(&self) -> Option<&str> {
        match self {
            AppError::Account { profile_id, .. } => profile_id.as_deref(),
            _ => None,
        }
    }

    /// 换一段说明文字，保留「值不值得重试」这个判断。
    ///
    /// 包装错误时必须走它：外层随手 `format!` 出一个 `Other`，分类就丢了，
    /// 而上层正是靠这个分类决定还要不要接着跑。
    pub fn rewrap(&self, message: String) -> AppError {
        match self {
            AppError::Account { profile_id, .. } => AppError::Account {
                message,
                profile_id: profile_id.clone(),
            },
            AppError::Permanent(_) => AppError::Permanent(message),
            AppError::Cancelled(_) => AppError::Cancelled(message),
            AppError::Conflict(_) => AppError::Conflict(message),
            _ => AppError::Other(message),
        }
    }

    /// 错误的类型，给前端分支用，也写进日志。
    ///
    /// 前端只该按这个判断「是不是取消了」「要不要重新登录」，不要再去匹配中文文案：
    /// 文案会改、会翻译，类型不会。
    pub fn kind(&self) -> &'static str {
        match self {
            AppError::Database(_) => "database",
            AppError::Migrate(_) => "migration",
            AppError::Io(_) => "io",
            AppError::Json(_) => "json",
            AppError::Config(_) => "config",
            AppError::NotFound(_) => "not_found",
            AppError::Pipeline(_) => "pipeline",
            AppError::Permanent(_) => "permanent",
            AppError::Account { .. } => "account",
            AppError::Cancelled(_) => "cancelled",
            AppError::Conflict(_) => "conflict",
            AppError::LoginExpired(_) => "login_expired",
            AppError::Other(_) => "other",
        }
    }
}

/// 传给前端的是 `{ "kind": "cancelled", "message": "分析已取消" }`。
///
/// `message` 与改动前整串返回的文字完全一样，只按文字展示的地方不受影响；
/// 要按错误类型分支的地方看 `kind`（前端 `lib/ipc/error.ts`）。
impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut wire = serializer.serialize_struct("AppError", 2)?;
        wire.serialize_field("kind", self.kind())?;
        wire.serialize_field("message", &self.to_string())?;
        wire.end()
    }
}

pub type AppResult<T> = Result<T, AppError>;

/// 错误连同底下的原因（reqwest 自己只说「error sending request」，DNS、超时、证书这些都在 source 里）。
pub fn error_chain(error: &(dyn std::error::Error + 'static)) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut current = Some(error);
    while let Some(error) = current {
        let text = error.to_string();
        if !parts.iter().any(|part| part.contains(&text)) {
            parts.push(text);
        }
        current = error.source();
    }
    parts.join("：")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_kind_and_the_same_message_as_before() {
        let value = serde_json::to_value(AppError::Cancelled("分析已取消".into())).unwrap();
        assert_eq!(
            value,
            serde_json::json!({ "kind": "cancelled", "message": "分析已取消" })
        );

        let value = serde_json::to_value(AppError::NotFound("video 1".into())).unwrap();
        assert_eq!(
            value,
            serde_json::json!({ "kind": "not_found", "message": "not found: video 1" })
        );
    }

    #[test]
    fn login_expired_keeps_the_config_wording() {
        let error = AppError::LoginExpired("超星登录已失效".into());
        assert_eq!(error.to_string(), "config error: 超星登录已失效");
        assert_eq!(error.kind(), "login_expired");
        assert!(!error.is_permanent());
    }

    #[test]
    fn rewrap_keeps_cancelled_and_conflict() {
        let cancelled = AppError::Cancelled("已取消".into()).rewrap("翻译已取消".into());
        assert_eq!(cancelled.kind(), "cancelled");
        let conflict = AppError::Conflict("改过了".into()).rewrap("笔记被改过".into());
        assert_eq!(conflict.kind(), "conflict");
        assert!(conflict.is_permanent());
        assert!(!AppError::Cancelled("已取消".into()).is_permanent());
    }
}
