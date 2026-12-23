//! 手写转文字：把课件、画面上圈出来的手写字交给能看图的大模型认成文字。
//!
//! 前端只把圈里的笔迹画在白底上送来，不带课件：模型不会把印在课件上的字也抄进去。
//! 这页课件上本来印着的字另外给一份，只拿来分辨写得潦草的术语和符号。

use sqlx::SqlitePool;

use crate::error::{AppError, AppResult};
use crate::llm::{ChatMessage, ChatRequest, Provider};

/// 一个字都没认出来时模型回的话。
const NOTHING: &str = "（没有）";
/// 课件上的字最多带这么多。
const CONTEXT_CHARS: usize = 600;
/// 一页手写不会比这更长；再长多半是模型停不下来。
const MAX_CHARS: usize = 4000;

const SYSTEM: &str = "你把手写的字照抄成文字，只输出抄下来的内容。";

fn request(model: &str, image: &str, printed: &str) -> ChatRequest {
    let printed: String = printed.trim().chars().take(CONTEXT_CHARS).collect();
    let context = if printed.is_empty() {
        String::new()
    } else {
        format!(
            "\n\n这些字写在一页课件上，课件上印着下面这些内容。只用来分辨写得潦草的术语和符号，\
             手写里没有的不要抄：\n{printed}"
        )
    };
    ChatRequest {
        model: model.to_string(),
        system: Some(SYSTEM.into()),
        cacheable_context: None,
        messages: vec![ChatMessage::user_with_images(
            format!(
                "图里是学生手写的笔记（白底黑字）。照原样抄下来：\n\
                 1. 按写的顺序，一行一行抄；公式写成 LaTeX：行内用 $…$，单独成行的用 $$…$$。\n\
                 2. 不翻译、不解释、不改错、不补没写的内容。\n\
                 3. 圈、箭头、下划线、随手画的线不用抄；划掉的字不抄。\n\
                 4. 认不准的字按最像的写；一个字都认不出来就只输出{NOTHING}。{context}"
            ),
            vec![image.to_string()],
        )],
        temperature: 0.0,
        tools: Vec::new(),
        label: "handwriting",
    }
}

/// 模型抄回来的字：去掉代码围栏和首尾空行；没认出来、长得离谱都当没认出。
fn parse(reply: &str) -> AppResult<String> {
    let text = crate::pipeline::ai::strip_markdown_fence(reply).trim();
    let bare = text.trim_matches(|c: char| "（）()。.".contains(c)).trim();
    if text.is_empty() || bare == "没有" {
        return Err(AppError::Other(
            "没认出字来。写得大一点、圈得完整一点再试。".into(),
        ));
    }
    if text.chars().count() > MAX_CHARS {
        return Err(AppError::Other(
            "这一块认出来的内容不对，少圈一点再试。".into(),
        ));
    }
    Ok(text.to_string())
}

/// `at_ms` 那一刻放的是哪页课件，那页上印着什么字。没截课件、没认过字就是空的。
async fn printed_text(pool: &SqlitePool, video_id: &str, at_ms: i64) -> AppResult<String> {
    let text: Option<Option<String>> = sqlx::query_scalar(
        "SELECT ocr_text FROM slides WHERE video_id=? AND start_ms<=? AND (end_ms IS NULL OR end_ms>=?)
         ORDER BY start_ms DESC LIMIT 1",
    )
    .bind(video_id)
    .bind(at_ms)
    .bind(at_ms)
    .fetch_optional(pool)
    .await?;
    Ok(text.flatten().unwrap_or_default())
}

pub async fn read(
    pool: &SqlitePool,
    provider: &Provider,
    model: &str,
    video_id: &str,
    at_ms: i64,
    image: &str,
) -> AppResult<String> {
    crate::pipeline::quiz::check_photo(image)?;
    let printed = printed_text(pool, video_id, at_ms).await?;
    parse(
        &provider
            .complete(&request(model, image, &printed))
            .await?
            .content,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const IMAGE: &str = "data:image/png;base64,iVBOR";

    #[test]
    fn only_the_ink_is_copied_and_the_slide_is_a_hint() {
        let req = request("m", IMAGE, "  梯度下降：沿负梯度方向更新参数  ");
        assert_eq!(req.label, "handwriting");
        assert_eq!(req.messages[0].images, vec![IMAGE.to_string()]);
        let text = &req.messages[0].content;
        assert!(text.contains("不补没写的内容") && text.contains("$…$"));
        assert!(text.contains("梯度下降：沿负梯度方向更新参数"));
        assert!(text.contains("手写里没有的不要抄"));

        // 没有课件文字就不提课件；太长的只带开头。
        assert!(!request("m", IMAGE, " \n").messages[0]
            .content
            .contains("课件"));
        let long = "甲".repeat(CONTEXT_CHARS * 2);
        let sent = request("m", IMAGE, &long).messages[0].content.clone();
        assert_eq!(sent.matches('甲').count(), CONTEXT_CHARS);
    }

    #[test]
    fn a_reply_is_unwrapped_and_an_empty_one_is_an_error() {
        assert_eq!(
            parse("```markdown\n$\\eta$ 太大\n会来回跳\n```").unwrap(),
            "$\\eta$ 太大\n会来回跳"
        );
        for nothing in ["", "  \n", NOTHING, "没有", "(没有)。"] {
            assert!(parse(nothing).is_err(), "{nothing:?}");
        }
        assert!(parse(&"啊".repeat(MAX_CHARS + 1)).is_err());
        // 「没有」只是写的字里的一部分时照收。
        assert_eq!(parse("没有动量项").unwrap(), "没有动量项");
    }

    #[tokio::test]
    async fn the_hint_comes_from_the_slide_on_screen() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let root = dir.path().to_string_lossy().to_string();
        let course = crate::commands::courses::create_course(&db, "课".into(), root)
            .await
            .unwrap();
        let file = dir.path().join("一.mp4");
        std::fs::write(&file, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&db, &course.id, file, None)
            .await
            .unwrap();
        for (page, start, end, text) in [
            (0, 0, Some(60_000), Some("第一页")),
            (1, 60_000, None, None),
        ] {
            sqlx::query("INSERT INTO slides(video_id,image_path,start_ms,end_ms,page_no,ocr_text) VALUES(?,?,?,?,?,?)")
                .bind(&video.id)
                .bind(format!("/{page}.jpg"))
                .bind(start)
                .bind(end)
                .bind(page)
                .bind(text)
                .execute(&db.pool)
                .await
                .unwrap();
        }
        assert_eq!(
            printed_text(&db.pool, &video.id, 30_000).await.unwrap(),
            "第一页"
        );
        // 没认过字、别的视频都是空的。
        assert_eq!(printed_text(&db.pool, &video.id, 90_000).await.unwrap(), "");
        assert_eq!(printed_text(&db.pool, "other", 0).await.unwrap(), "");
    }
}
