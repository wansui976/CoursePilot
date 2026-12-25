//! 编程练习题：把 `pipeline::code_quiz` 接到真的运行环境上，出好的一套写进题库。

use tauri::AppHandle;

use crate::code_runner::{
    self, CodeCheck, CodeLang, CodeOutput, CodeRequest, CodeResult, CodeTable,
};
use crate::commands::code_run::{ensure_python, python_root};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::Provider;
use crate::pipeline::code_quiz::{self, Judge, Judged, VERIFY_LIMIT_MS};
use crate::pipeline::quiz::{self, QuizStyle};

/// 真的在隐藏窗口里跑，不打断用户自己正在跑的代码。
struct AppJudge<'a> {
    app: &'a AppHandle,
    db: &'a Db,
}

impl Judge for AppJudge<'_> {
    async fn judge(&self, lang: CodeLang, code: &str, check: CodeCheck) -> AppResult<Judged> {
        let request = CodeRequest {
            lang,
            code: code.to_string(),
            stdin: String::new(),
            before: Vec::new(),
            check: Some(check),
            limit_ms: VERIFY_LIMIT_MS,
        };
        let python = python_root(self.app, self.db, lang).await?;
        let (result, output) = code_runner::run_quiet(self.app, request, python).await?;
        Ok(collect(result, output))
    }
}

fn collect(result: CodeResult, output: Vec<CodeOutput>) -> Judged {
    let mut checks = Vec::new();
    let mut tables: Vec<CodeTable> = Vec::new();
    for one in output {
        match one {
            CodeOutput::Check(check) => checks.push(check),
            CodeOutput::Table(table) => tables.push(table),
            CodeOutput::Chunks(_) | CodeOutput::Image(_) => {}
        }
    }
    Judged {
        result,
        checks,
        tables,
    }
}

/// 照这一讲的代码出一套编程题：在本机验过的才写进题库。
pub async fn generate(
    app: &AppHandle,
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    append: bool,
) -> AppResult<()> {
    if !code_runner::SUPPORTED {
        return Err(AppError::Config(
            "写代码的题要在电脑上出：每道都得先跑一遍才知道对不对".into(),
        ));
    }
    let pieces = code_quiz::pieces(db, video_id).await?;
    if pieces.is_empty() {
        return Err(AppError::Config(
            "这一讲还没有能运行的代码：先到「更多 → 代码」里把课件上的代码抄出来".into(),
        ));
    }
    // 没装 Python、没下用到的包，就别先花钱问模型。
    let python: Vec<&str> = pieces
        .iter()
        .filter(|piece| piece.lang == CodeLang::Python)
        .map(|piece| piece.code.as_str())
        .collect();
    if !python.is_empty() {
        ensure_python(app, db, &python).await?;
    }
    let prefs = quiz::load_prefs(db, video_id, Some(QuizStyle::Code.id())).await?;
    let judge = AppJudge { app, db };
    let questions = code_quiz::generate(provider, model, &pieces, &prefs.extra, &judge).await?;
    quiz::store_set(db, video_id, questions, QuizStyle::Code.id(), append).await
}
