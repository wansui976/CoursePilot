use crate::error::{AppError, AppResult};
use crate::math::{self, MathCapabilities, MathProblem, MathResult};

#[tauri::command]
pub async fn cmd_math_execute(problem: MathProblem) -> AppResult<MathResult> {
    tokio::task::spawn_blocking(move || math::execute(problem))
        .await
        .map_err(|error| AppError::Other(format!("math worker failed: {error}")))
}

#[tauri::command]
pub fn cmd_math_capabilities() -> MathCapabilities {
    math::capabilities()
}

/// 填空题：字符串对不上的空，看是不是数学上相等（「0.5」和「1/2」）。逐空返回是否算对；
/// 判断不了的空返回 false，前端保持原来的判分。最多等两秒，超时整题按原判分。
#[tauri::command]
pub async fn cmd_fill_equivalent(given: Vec<String>, expected: Vec<Vec<String>>) -> Vec<bool> {
    if given.len() > 10 || expected.len() > 10 {
        return vec![false; given.len()];
    }
    let blanks = given.len();
    let work = tokio::task::spawn_blocking(move || math::fill::grade_blanks(&given, &expected));
    match tokio::time::timeout(std::time::Duration::from_secs(2), work).await {
        Ok(Ok(results)) => results,
        _ => vec![false; blanks],
    }
}
