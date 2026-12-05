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
