//! 课件页上的公式：本地 OCR（Tesseract / 系统 OCR）认公式会认成一串怪字（∑ 认成 E、上下标
//! 和分式拆散），认成乱码的整页还会被判废丢掉，于是讲推导的那几页 AI 反而看不到。
//!
//! 做法：本地认完以后，看着像有公式的页、认成乱码但看得出有字的页，交给用户配的、能看图的
//! 大模型重认一遍，公式写成 LaTeX（`$…$` / `$$…$$`，和笔记、板书同一种写法）。只重认这些页，
//! 不是每页都发；设置里可以关（`slide_formula_vision`）。重认失败就留本地认的字。

use crate::commands::settings::get_setting;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::{ChatMessage, ChatRequest, Provider};
use base64::{engine::general_purpose, Engine as _};
use std::path::Path;

/// 设置键：公式页要不要交给大模型重认（默认开，值为 "false" 才关）。
pub const SETTING: &str = "slide_formula_vision";

/// 一页至少认出这么多个可见字符才考虑重认：空白页、纯图页不发。
const MIN_VISIBLE: usize = 6;

/// 公式里常见、正常文字里少见的符号（含希腊字母）。
fn is_math_symbol(ch: char) -> bool {
    matches!(
        ch,
        '∑' | '∫'
            | '∬'
            | '∮'
            | '∏'
            | '√'
            | '∂'
            | '∞'
            | '≤'
            | '≥'
            | '≠'
            | '≈'
            | '≡'
            | '±'
            | '∓'
            | '×'
            | '÷'
            | '∈'
            | '∉'
            | '⊂'
            | '⊆'
            | '⊃'
            | '∪'
            | '∩'
            | '∀'
            | '∃'
            | '→'
            | '←'
            | '↔'
            | '⇒'
            | '⇐'
            | '⇔'
            | '∝'
            | '∇'
            | '′'
            | '″'
            | '‖'
            | '⟨'
            | '⟩'
            | '∥'
            | '⊥'
            | '∠'
            | '°'
            | '²'
            | '³'
            | '¹'
            | '⁰'
            | '⁴'
            | '⁻'
            | '₀'
            | '₁'
            | '₂'
            | '₃'
            | '₄'
            | '₅'
            | '₆'
            | '₇'
            | '₈'
            | '₉'
    ) || ('\u{0391}'..='\u{03C9}').contains(&ch)
}

fn is_cjk(ch: char) -> bool {
    ('\u{4E00}'..='\u{9FFF}').contains(&ch) || ('\u{3400}'..='\u{4DBF}').contains(&ch)
}

/// 一行像不像公式：有等号、上下标、运算符号之类，字母数字为主、汉字很少。
fn line_looks_like_math(line: &str) -> bool {
    let visible: Vec<char> = line.chars().filter(|ch| !ch.is_whitespace()).collect();
    if visible.len() < 3 {
        return false;
    }
    let cjk = visible.iter().filter(|ch| is_cjk(**ch)).count();
    if cjk * 10 >= visible.len() * 3 {
        return false;
    }
    let has_operator = visible
        .iter()
        .any(|ch| is_math_symbol(*ch) || matches!(ch, '=' | '^' | '_' | '<' | '>'));
    let has_operand = visible.iter().any(|ch| ch.is_ascii_alphanumeric());
    has_operator && has_operand
}

/// 本地 OCR 认出的这页值不值得交给大模型重认：
/// 认成了乱码（但不是空白页），或者至少两行像公式、或者公式符号不少。
pub fn wants_formula_pass(local_text: &str) -> bool {
    let visible = local_text.chars().filter(|ch| !ch.is_whitespace()).count();
    if visible < MIN_VISIBLE {
        return false;
    }
    if !crate::pipeline::ocr::ocr_text_is_usable(local_text) {
        return true;
    }
    let math_lines = local_text
        .lines()
        .filter(|line| line_looks_like_math(line))
        .count();
    let symbols = local_text.chars().filter(|ch| is_math_symbol(*ch)).count();
    math_lines >= 2 || symbols >= 3
}

const SYSTEM: &str = "你把课件截图里的文字原样抄成 Markdown，只输出抄下来的内容。";

const PROMPT: &str = "这是一页课件的截图。把页上的文字按原来的顺序抄下来：\n\
1. 公式一律写成 LaTeX：行内用 $…$，单独成行的用 $$…$$。上下标、分式、求和、积分、矩阵都照原样写全。\n\
2. 其余文字照原样抄，保留换行；标题、列表照原来的层次写成 Markdown。\n\
3. 不翻译、不解释、不补页上没有的内容；看不清的地方宁可省掉，不要猜。\n\
4. 页上没有文字就什么都不输出。";

fn mime_of(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        _ => "image/jpeg",
    }
}

pub fn formula_request(model: &str, image_data_url: String) -> ChatRequest {
    ChatRequest {
        model: model.to_string(),
        system: Some(SYSTEM.to_string()),
        cacheable_context: None,
        messages: vec![ChatMessage::user_with_images(PROMPT, vec![image_data_url])],
        temperature: 0.0,
        tools: Vec::new(),
        label: "slide_formula",
    }
}

/// 收拾模型抄回来的字：去掉整段包着的代码围栏，`\(…\)` / `\[…\]` 统一成 `$…$` / `$$…$$`。
pub fn clean_reply(reply: &str) -> String {
    let mut text = reply.trim();
    if let Some(rest) = text.strip_prefix("```") {
        // 去掉围栏首行的语言名（```markdown）。
        let rest = rest.split_once('\n').map_or("", |(_, body)| body);
        text = rest.trim_end().strip_suffix("```").unwrap_or(rest).trim();
    }
    text.replace("\\[", "$$")
        .replace("\\]", "$$")
        .replace("\\(", "$")
        .replace("\\)", "$")
        .trim()
        .to_string()
}

/// 重认用的模型：开着这个设置、没超预算、「笔记」那一档配的模型按模型目录能看图。
/// 否则返回 None（照旧只用本地 OCR）。
pub async fn vision_model(db: &Db) -> AppResult<Option<(Provider, String)>> {
    if get_setting(db, SETTING).await?.as_deref() == Some("false") {
        return Ok(None);
    }
    if crate::usage_log::over_budget_message(db).await.is_some() {
        return Ok(None);
    }
    let Some((provider, model)) =
        crate::commands::ai::provider_for_db(db, crate::llm::profiles::AiTask::Notes).await?
    else {
        return Ok(None);
    };
    if !model_sees_images(&model) {
        return Ok(None);
    }
    Ok(Some((provider, model)))
}

/// 模型目录说这个模型能看图。目录里查不到的（自建、本地的模型）当它不能看。
pub fn model_sees_images(model: &str) -> bool {
    crate::llm::catalog::lookup(model).is_some_and(|entry| entry.vision)
}

/// 把一页课件截图交给大模型重认，返回带 LaTeX 的文字（可能为空：页上没有字）。
pub async fn recognize(provider: &Provider, model: &str, image: &Path) -> AppResult<String> {
    let bytes = tokio::fs::read(image).await?;
    let data_url = format!(
        "data:{};base64,{}",
        mime_of(image),
        general_purpose::STANDARD.encode(bytes)
    );
    let reply = provider
        .complete(&formula_request(model, data_url))
        .await
        .map_err(|error| AppError::Pipeline(format!("大模型认公式失败：{error}")))?;
    Ok(clean_reply(&reply.content))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flags_pages_with_formulas_or_garbled_text() {
        // Tesseract 把公式认散了：两行像式子。
        assert!(wants_formula_pass(
            "梯度下降\nw = w - n VL(w)\nL(w) = 1/n Y (y_i - w x_i)^2"
        ));
        // 真实的 Tesseract 输出（matplotlib 画的梯度下降那页）：∑ 和分式全丢了。
        assert!(wants_formula_pass(
            "梯度下降\nWe+1 = We — NVL(wWt)\nn\n\nL(w)=4 > (vi-w ' x)?\n\n=1\n\n    n\n\
             VL(w) = 4 2 xi(yi— w ' x)\n\ni=1\n\n学习率太大会在谷底两侧来回震荡"
        ));
        // 带了几个公式符号。
        assert!(wants_formula_pass(
            "贝叶斯公式 P(A|B) ∝ P(B|A)·P(A)，其中 θ ∈ Θ"
        ));
        // 认成乱码、但看得出有一串字。
        assert!(wants_formula_pass("§¥«»~^`|\\@¤¶ ¦¦ ~~"));
    }

    #[test]
    fn leaves_plain_text_and_blank_pages_alone() {
        assert!(!wants_formula_pass(
            "第二章 概率论基础\n条件概率与独立性\n全概率公式"
        ));
        // 中文句子里带一个等号不算公式页。
        assert!(!wants_formula_pass(
            "学习率设为 0.01 时，损失 = 训练误差 + 正则项"
        ));
        // 空白页、只有一两个字的页不发。
        assert!(!wants_formula_pass("  \n"));
        assert!(!wants_formula_pass("§¥"));
    }

    #[test]
    fn reply_is_unfenced_and_uses_dollar_math() {
        assert_eq!(
            clean_reply("```markdown\n## 梯度下降\n\\[ w \\leftarrow w - \\eta \\nabla L \\]\n其中 \\(\\eta\\) 是学习率\n```"),
            "## 梯度下降\n$$ w \\leftarrow w - \\eta \\nabla L $$\n其中 $\\eta$ 是学习率"
        );
        assert_eq!(clean_reply("  $x^2$  "), "$x^2$");
        assert_eq!(clean_reply(""), "");
    }

    #[test]
    fn request_carries_the_image_and_asks_for_latex() {
        let request = formula_request("gpt-4o", "data:image/jpeg;base64,AA==".into());
        assert_eq!(request.model, "gpt-4o");
        assert_eq!(request.label, "slide_formula");
        assert_eq!(request.messages.len(), 1);
        assert_eq!(
            request.messages[0].images,
            vec!["data:image/jpeg;base64,AA==".to_string()]
        );
        assert!(request.messages[0].content.contains("LaTeX"));
        assert!(request.tools.is_empty());
    }

    #[test]
    fn only_catalogued_vision_models_are_used() {
        assert!(model_sees_images("gpt-4o"));
        assert!(!model_sees_images("totally-unknown-local-model"));
        assert_eq!(mime_of(Path::new("/x/page_3.png")), "image/png");
        assert_eq!(mime_of(Path::new("/x/page_3.JPG")), "image/jpeg");
    }

    /// 一次性的 OpenAI 兼容服务：收下整个请求（含几百 KB 的图），回一段固定的回答。
    async fn fake_openai(reply: &'static str) -> (String, tokio::sync::oneshot::Receiver<String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (sent, received) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buf = [0_u8; 8192];
            loop {
                let read = socket.read(&mut buf).await.unwrap();
                request.extend_from_slice(&buf[..read]);
                let text = String::from_utf8_lossy(&request);
                if let Some(head_end) = text.find("\r\n\r\n") {
                    let length = text[..head_end]
                        .lines()
                        .find_map(|line| {
                            let lower = line.to_ascii_lowercase();
                            lower
                                .strip_prefix("content-length:")
                                .map(|value| value.trim().parse::<usize>().unwrap())
                        })
                        .unwrap_or(0);
                    if request.len() >= head_end + 4 + length {
                        break;
                    }
                }
                if read == 0 {
                    break;
                }
            }
            let body = serde_json::json!({
                "choices": [{ "message": { "role": "assistant", "content": reply } }],
                "usage": { "prompt_tokens": 900, "completion_tokens": 40 }
            })
            .to_string();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            let _ = sent.send(String::from_utf8_lossy(&request).into_owned());
        });
        (format!("http://{addr}/v1"), received)
    }

    #[tokio::test]
    async fn sends_the_page_image_and_returns_dollar_latex() {
        let (base_url, request) =
            fake_openai("其中 \\(\\eta\\) 是学习率\n\\[ w \\leftarrow w - \\eta \\nabla L \\]")
                .await;
        let provider = Provider::OpenAi {
            base_url,
            api_key: "test".into(),
            client: reqwest::Client::new(),
            max_tokens: None,
            thinking: false,
        };
        let dir = tempfile::tempdir().unwrap();
        let image = dir.path().join("page_1.png");
        std::fs::write(&image, b"\x89PNG\r\n\x1a\nfake").unwrap();

        let text = recognize(&provider, "gpt-4o", &image).await.unwrap();
        assert_eq!(
            text,
            "其中 $\\eta$ 是学习率\n$$ w \\leftarrow w - \\eta \\nabla L $$"
        );
        let request = request.await.unwrap();
        assert!(
            request.contains("data:image/png;base64,"),
            "图跟着请求发出去"
        );
        assert!(request.contains("LaTeX"));
    }
}
