//! 出题的风格、用户出题要求、多套题的合并，以及改错 / 简答题的判分。
//!
//! 一个视频的题仍然存在 `quizzes.questions_json` 这一个数组里（复习卡、Anki 导出、
//! 过期标记都按它读），「再出一套」只是把新题打上套别追加在后面；前端按 `set_id` 分组。

use serde::Serialize;
use serde_json::Value;

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::Provider;
use crate::pipeline::ai::{parse_lenient_json, QuizQuestion};

/// 出题风格。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "lowercase"))]
pub enum QuizStyle {
    /// 记忆巩固：考课上讲的定义、结论、步骤。
    Recall,
    /// 理解应用：课上没出现过的新情境，用课上的原理判断。
    Apply,
    /// 找错改错：给一段带一处错误的陈述，指出并改正。
    Correct,
    /// 易混辨析：围绕容易混淆的概念出题。
    Contrast,
    /// 考理解：比较、反事实、诊断、预测、找证据缺口，每题标一种推理（借鉴 LogiNote）。
    Reason,
    /// 写代码：照这一讲的代码出，在本机跑测试判对错。走 `code_quiz`，不是换一份提示词的事。
    Code,
}

impl QuizStyle {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "recall" => Some(Self::Recall),
            "apply" => Some(Self::Apply),
            "correct" => Some(Self::Correct),
            "contrast" => Some(Self::Contrast),
            "reason" => Some(Self::Reason),
            "code" => Some(Self::Code),
            _ => None,
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Recall => "recall",
            Self::Apply => "apply",
            Self::Correct => "correct",
            Self::Contrast => "contrast",
            Self::Reason => "reason",
            Self::Code => "code",
        }
    }
}

/// 设置里的键：默认出题风格、全局出题要求。
pub const DEFAULT_STYLE_KEY: &str = "quiz_default_style";
pub const GLOBAL_PROMPT_KEY: &str = "quiz_custom_prompt";

/// 某门课的出题要求存在 settings 里的键。
pub fn course_rules_key(course_id: &str) -> String {
    format!("quiz_rules:{course_id}")
}

/// 一个视频最多留几套题；再多就把最早的一套挤掉，免得题库无限长。
pub const MAX_SETS: usize = 6;

/// 出这套题要用的风格和用户要求。
pub struct QuizPrefs {
    pub style: QuizStyle,
    /// 全局要求 + 本课程要求，拼好的一段（可能为空）。
    pub extra: String,
}

async fn setting(db: &Db, key: &str) -> AppResult<Option<String>> {
    crate::commands::settings::get_setting(db, key).await
}

/// 读出这次出题的风格（传了就用传的，否则用设置里的默认）和要求（全局 + 视频所在课程）。
pub async fn load_prefs(db: &Db, video_id: &str, style: Option<&str>) -> AppResult<QuizPrefs> {
    let style = match style.and_then(QuizStyle::parse) {
        Some(style) => style,
        None => setting(db, DEFAULT_STYLE_KEY)
            .await?
            .as_deref()
            .and_then(QuizStyle::parse)
            // 写代码的题不自动出：不是每一讲都有代码。
            .filter(|style| *style != QuizStyle::Code)
            .unwrap_or(QuizStyle::Recall),
    };
    let global = setting(db, GLOBAL_PROMPT_KEY).await?.unwrap_or_default();
    let course_id: Option<String> = sqlx::query_scalar("SELECT course_id FROM videos WHERE id=?")
        .bind(video_id)
        .fetch_optional(&db.pool)
        .await?;
    let course = match course_id {
        Some(id) => setting(db, &course_rules_key(&id))
            .await?
            .unwrap_or_default(),
        None => String::new(),
    };
    Ok(QuizPrefs {
        style,
        extra: join_rules(&global, &course),
    })
}

fn join_rules(global: &str, course: &str) -> String {
    let mut parts = Vec::new();
    if !global.trim().is_empty() {
        parts.push(global.trim().to_string());
    }
    if !course.trim().is_empty() {
        parts.push(format!("本课程：{}", course.trim()));
    }
    parts.join("\n")
}

/// 把一套题写进这一讲的题库；`append` 为假就替换掉原来的全部。
pub async fn store_set(
    db: &Db,
    video_id: &str,
    fresh: Vec<QuizQuestion>,
    style: &str,
    append: bool,
) -> AppResult<()> {
    let now = chrono::Utc::now().timestamp_millis();
    let mut tx = db.begin_write().await?;
    let existing: Option<String> =
        sqlx::query_scalar("SELECT questions_json FROM quizzes WHERE video_id=?")
            .bind(video_id)
            .fetch_optional(&mut *tx)
            .await?;
    let json = merge_set_as(existing.as_deref(), fresh, style, now, append)?;
    sqlx::query(
        "INSERT INTO quizzes(video_id,questions_json,generated_at) VALUES (?,?,?)
         ON CONFLICT(video_id) DO UPDATE SET questions_json=excluded.questions_json, generated_at=excluded.generated_at",
    )
    .bind(video_id)
    .bind(json)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// 给新出的一套题打上套别，然后接在已有题目后面（`append`），或者替换掉全部。
/// 套数超过 [`MAX_SETS`] 时丢掉最早的几套；旧题库里没有套别的题算作同一套。
pub fn merge_set(
    existing: Option<&str>,
    fresh: Vec<QuizQuestion>,
    style: QuizStyle,
    at_ms: i64,
    append: bool,
) -> AppResult<String> {
    merge_set_as(existing, fresh, style.id(), at_ms, append)
}

/// 同 [`merge_set`]，套别风格直接给字符串（手动导入的那套记为 `imported`）。
pub fn merge_set_as(
    existing: Option<&str>,
    mut fresh: Vec<QuizQuestion>,
    style: &str,
    at_ms: i64,
    append: bool,
) -> AppResult<String> {
    let set_id = uuid::Uuid::new_v4().to_string();
    for question in &mut fresh {
        question.set_id = Some(set_id.clone());
        question.style = Some(style.to_string());
        question.set_at = Some(at_ms);
    }
    let mut items: Vec<Value> = if append {
        existing
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .and_then(|value| value.as_array().cloned())
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    for question in fresh {
        items.push(serde_json::to_value(question)?);
    }
    Ok(serde_json::to_string(&prune_sets(items))?)
}

fn set_key(item: &Value) -> String {
    item.get("set_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

/// 按套别出现的先后，只留最新的 MAX_SETS 套。
fn prune_sets(items: Vec<Value>) -> Vec<Value> {
    let mut order: Vec<String> = Vec::new();
    for item in &items {
        let key = set_key(item);
        if !order.contains(&key) {
            order.push(key);
        }
    }
    if order.len() <= MAX_SETS {
        return items;
    }
    let keep: std::collections::HashSet<String> = order
        .split_off(order.len() - MAX_SETS)
        .into_iter()
        .collect();
    items
        .into_iter()
        .filter(|item| keep.contains(&set_key(item)))
        .collect()
}

/// 删掉一套题。`set_id` 为空串表示旧题库里那批没有套别的题。删光了返回 None。
pub fn remove_set(existing: &str, set_id: &str) -> AppResult<Option<String>> {
    let items: Vec<Value> = serde_json::from_str(existing)?;
    let kept: Vec<Value> = items
        .into_iter()
        .filter(|item| set_key(item) != set_id)
        .collect();
    if kept.is_empty() {
        return Ok(None);
    }
    Ok(Some(serde_json::to_string(&kept)?))
}

/// 删掉这一套之后不再出现的题干（别的套里还有同样题干的不算）。删套时用它清掉对应的复习卡。
pub fn orphaned_stems(existing: &str, set_id: &str) -> AppResult<Vec<String>> {
    let items: Vec<Value> = serde_json::from_str(existing)?;
    let stem = |item: &Value| item.get("stem").and_then(Value::as_str).map(str::to_string);
    let kept: std::collections::HashSet<String> = items
        .iter()
        .filter(|item| set_key(item) != set_id)
        .filter_map(stem)
        .collect();
    let mut gone: Vec<String> = items
        .iter()
        .filter(|item| set_key(item) == set_id)
        .filter_map(stem)
        .filter(|s| !kept.contains(s))
        .collect();
    gone.dedup();
    Ok(gone)
}

/// 改错 / 简答题的判分结果。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct QuizGrade {
    /// correct / partial / wrong
    #[cfg_attr(test, ts(type = "\"correct\" | \"partial\" | \"wrong\""))]
    pub verdict: String,
    pub feedback: String,
    pub missed: Vec<String>,
    /// 交的是照片时，模型从照片里认出的解答（让人看出它读错了没有）。
    #[cfg_attr(test, ts(optional))]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read: Option<String>,
}

/// 照片里认出的字最多留这么长：再长就不是一道题的解答了。
const READ_MAX_CHARS: usize = 1500;

/// 解析判分结果。`photo` 时多认一个 `unreadable`（照片看不清、拍的不是这道题）：
/// 那不算答错，报错让人重拍，不进错题本。
pub fn parse_grade(content: &str, photo: bool) -> AppResult<QuizGrade> {
    let value: Value = parse_lenient_json(content)?;
    let feedback = value
        .get("feedback")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let verdict = match value.get("verdict").and_then(Value::as_str).map(str::trim) {
        Some(v @ ("correct" | "partial" | "wrong")) => v.to_string(),
        Some("unreadable") if photo => {
            let why = if feedback.is_empty() {
                String::new()
            } else {
                format!("：{}", feedback.trim_end_matches(['。', '.']))
            };
            return Err(AppError::Other(format!(
                "照片里认不出这道题的解答{why}。只拍这一道、拍正、光线亮一点再试。"
            )));
        }
        _ => return Err(AppError::Other(format!("判分结果格式不对：{content}"))),
    };
    let missed = value
        .get("missed")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .take(6)
                .collect()
        })
        .unwrap_or_default();
    let read = photo
        .then(|| value.get("read").and_then(Value::as_str))
        .flatten()
        .map(|text| text.trim().replace("\\n", "\n"))
        .filter(|text| !text.is_empty())
        .map(|text| text.chars().take(READ_MAX_CHARS).collect());
    Ok(QuizGrade {
        verdict,
        feedback,
        missed,
        read,
    })
}

/// 交上来的照片只收 data URL 形式的位图，太大的不收（前端已经压到长边 2048）。
const PHOTO_MAX_BYTES: usize = 12 * 1024 * 1024;

pub(crate) fn check_photo(photo: &str) -> AppResult<()> {
    let ok = ["png", "jpeg", "webp", "gif"]
        .iter()
        .any(|kind| photo.starts_with(&format!("data:image/{kind};base64,")));
    if !ok {
        return Err(AppError::Other("图片格式不对，换一张试试".into()));
    }
    if photo.len() > PHOTO_MAX_BYTES {
        return Err(AppError::Other("图片太大了，换一张小一点的".into()));
    }
    Ok(())
}

/// 看照片判分用哪个模型（按出题、助手、笔记的顺序传进来的模型名）。
#[derive(Debug, PartialEq, Eq)]
pub enum PhotoGrader {
    /// 模型目录说它能看图。
    Sees(usize),
    /// 目录里查不到（自建、本地、刚出的模型）：照样试一次，不行再说。
    Untested(usize),
    /// 目录里明说都看不了图。
    Blind,
}

pub fn pick_photo_grader(models: &[&str]) -> PhotoGrader {
    if let Some(i) = models
        .iter()
        .position(|model| crate::pipeline::slide_formula::model_sees_images(model))
    {
        return PhotoGrader::Sees(i);
    }
    match models
        .iter()
        .position(|model| crate::llm::catalog::lookup(model).is_none())
    {
        Some(i) => PhotoGrader::Untested(i),
        None => PhotoGrader::Blind,
    }
}

/// 依据附近的讲稿：前后各两分钟，最多 60 行。
pub(crate) async fn excerpt_around(
    db: &Db,
    video_id: &str,
    ref_ms: Option<i64>,
) -> AppResult<String> {
    let Some(ms) = ref_ms else {
        return Ok(String::new());
    };
    let rows: Vec<(i64, String)> = sqlx::query_as(
        "SELECT start_ms, text FROM transcripts WHERE video_id=? AND start_ms BETWEEN ? AND ?
         ORDER BY start_ms LIMIT 60",
    )
    .bind(video_id)
    .bind(ms - 120_000)
    .bind(ms + 120_000)
    .fetch_all(&db.pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(start, text)| format!("[{}] {}", crate::pipeline::rag::mmss(start), text.trim()))
        .collect::<Vec<_>>()
        .join("\n"))
}

/// 给一道改错 / 简答题判分。`question` 是题库里那道题的原始 JSON。
pub async fn grade_answer(
    db: &Db,
    provider: &Provider,
    model: &str,
    video_id: &str,
    question: &Value,
    answer: &str,
    photo: Option<&str>,
) -> AppResult<QuizGrade> {
    let answer: String = answer.trim().chars().take(2000).collect();
    match photo {
        Some(photo) => check_photo(photo)?,
        None if answer.chars().count() < 2 => {
            return Err(AppError::Other("先写点答案再提交吧".into()));
        }
        None => {}
    }
    let text = |key: &str| {
        question
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string()
    };
    let kind = text("type");
    if kind != "correct" && kind != "short" {
        return Err(AppError::Other("只有改错题和简答题需要判分".into()));
    }
    let key_points: Vec<String> = question
        .get("key_points")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let excerpt =
        excerpt_around(db, video_id, question.get("ref_ms").and_then(Value::as_i64)).await?;
    let req = crate::llm::prompts::quiz_grade_request(
        model,
        &crate::llm::prompts::QuizGradeInput {
            kind: &kind,
            question: &text("stem"),
            reference: &text("answer"),
            key_points: &key_points,
            explanation: &text("explanation"),
            excerpt: &excerpt,
            answer: &answer,
            photo,
        },
    );
    let content = provider.complete(&req).await?.content;
    parse_grade(&content, photo.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline::ai::validate_quiz;

    fn questions(stems: &[&str]) -> Vec<QuizQuestion> {
        let raw: Vec<Value> = stems
            .iter()
            .map(|stem| serde_json::json!({"type": "judge", "stem": stem, "answer": true}))
            .collect();
        validate_quiz(&serde_json::to_string(&raw).unwrap()).unwrap()
    }

    fn sets_of(raw: &str) -> Vec<String> {
        let items: Vec<Value> = serde_json::from_str(raw).unwrap();
        let mut order = Vec::new();
        for item in &items {
            let key = set_key(item);
            if !order.contains(&key) {
                order.push(key);
            }
        }
        order
    }

    #[test]
    fn a_new_set_is_appended_after_the_old_questions() {
        // 旧题库：没有套别。
        let legacy = r#"[{"type":"judge","stem":"旧题","answer":true}]"#;
        let merged = merge_set(
            Some(legacy),
            questions(&["新题1", "新题2"]),
            QuizStyle::Apply,
            42,
            true,
        )
        .unwrap();
        let items: Vec<Value> = serde_json::from_str(&merged).unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["stem"], "旧题");
        assert!(items[0].get("set_id").is_none(), "旧题原样保留");
        assert_eq!(items[1]["style"], "apply");
        assert_eq!(items[1]["set_at"], 42);
        assert_eq!(items[1]["set_id"], items[2]["set_id"]);
    }

    #[test]
    fn replacing_drops_the_old_sets() {
        let first = merge_set(None, questions(&["a"]), QuizStyle::Recall, 1, true).unwrap();
        let replaced =
            merge_set(Some(&first), questions(&["b"]), QuizStyle::Recall, 2, false).unwrap();
        let items: Vec<Value> = serde_json::from_str(&replaced).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["stem"], "b");
    }

    #[test]
    fn only_the_newest_sets_are_kept() {
        let mut raw: Option<String> = None;
        for i in 0..(MAX_SETS + 2) {
            let stem = format!("第{i}套");
            raw = Some(
                merge_set(
                    raw.as_deref(),
                    questions(&[&stem]),
                    QuizStyle::Recall,
                    i as i64,
                    true,
                )
                .unwrap(),
            );
        }
        let raw = raw.unwrap();
        assert_eq!(sets_of(&raw).len(), MAX_SETS);
        let items: Vec<Value> = serde_json::from_str(&raw).unwrap();
        assert_eq!(items[0]["stem"], "第2套", "最早的两套被挤掉");
    }

    #[test]
    fn removing_a_set_keeps_the_others() {
        let a = merge_set(None, questions(&["a"]), QuizStyle::Recall, 1, true).unwrap();
        let ab = merge_set(Some(&a), questions(&["b"]), QuizStyle::Correct, 2, true).unwrap();
        let first = sets_of(&ab)[0].clone();
        let left = remove_set(&ab, &first).unwrap().unwrap();
        let items: Vec<Value> = serde_json::from_str(&left).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["stem"], "b");
        let second = sets_of(&left)[0].clone();
        assert_eq!(remove_set(&left, &second).unwrap(), None, "删光了返回 None");
        // 删一套时，只有别的套里没有的题干才算没了（复习卡跟着删）。
        let dup = r#"[{"type":"judge","stem":"同一道","answer":true,"set_id":"a"},
                     {"type":"judge","stem":"只在 b","answer":true,"set_id":"b"},
                     {"type":"judge","stem":"同一道","answer":true,"set_id":"b"}]"#;
        assert_eq!(
            orphaned_stems(dup, "b").unwrap(),
            vec!["只在 b".to_string()]
        );
        // 旧题库那批没有套别的题，用空串删。
        let legacy = r#"[{"type":"judge","stem":"旧","answer":true}]"#;
        assert_eq!(remove_set(legacy, "").unwrap(), None);
    }

    #[test]
    fn rules_are_joined_with_the_course_ones_labelled() {
        assert_eq!(join_rules("", ""), "");
        assert_eq!(join_rules(" 多出计算题 ", ""), "多出计算题");
        assert_eq!(
            join_rules("多出计算题", "按考研真题风格"),
            "多出计算题\n本课程：按考研真题风格"
        );
    }

    #[test]
    fn a_grade_must_have_a_known_verdict() {
        let grade = parse_grade(
            r#"{"verdict":"partial","feedback":"错处找对了，改法不完整","missed":["应改为……",""]}"#,
            false,
        )
        .unwrap();
        assert_eq!(grade.verdict, "partial");
        assert_eq!(grade.missed, vec!["应改为……".to_string()]);
        assert_eq!(grade.read, None);
        assert!(parse_grade(r#"{"verdict":"maybe"}"#, false).is_err());
        // 打字作答时不认 unreadable。
        assert!(parse_grade(r#"{"verdict":"unreadable"}"#, false).is_err());
    }

    #[test]
    fn a_photo_grade_keeps_what_was_read_and_refuses_unreadable_photos() {
        let grade = parse_grade(
            r#"{"verdict":"wrong","feedback":"第二步求导漏了链式法则。","missed":["链式法则"],"read":"f'(x)=2x\\ng'(x)=cos x"}"#,
            true,
        )
        .unwrap();
        assert_eq!(grade.verdict, "wrong");
        assert_eq!(grade.read.as_deref(), Some("f'(x)=2x\ng'(x)=cos x"));
        // 打字作答时就算模型带了 read 也不要。
        let typed = parse_grade(
            r#"{"verdict":"correct","feedback":"","missed":[],"read":"x"}"#,
            false,
        )
        .unwrap();
        assert_eq!(typed.read, None);

        let error = parse_grade(
            r#"{"verdict":"unreadable","feedback":"照片太暗，右半边看不清。"}"#,
            true,
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("照片太暗，右半边看不清"), "{error}");
        assert!(error.contains("再试"), "{error}");
    }

    #[test]
    fn a_photo_goes_out_with_the_grading_request() {
        use crate::llm::prompts::{quiz_grade_request, QuizGradeInput};
        let points = vec!["链式法则".to_string()];
        let input = |answer, photo| QuizGradeInput {
            kind: "short",
            question: "求 sin(x^2) 的导数",
            reference: "2x cos(x^2)",
            key_points: &points,
            explanation: "",
            excerpt: "",
            answer,
            photo,
        };
        let typed = quiz_grade_request("m", &input("2x cos(x^2)", None));
        assert!(typed.messages[0].images.is_empty());
        assert!(typed.messages[0]
            .content
            .contains("学生的回答：2x cos(x^2)"));
        assert!(!typed.messages[0].content.contains("unreadable"));

        let photo = "data:image/jpeg;base64,/9j/4AAQ";
        let shot = quiz_grade_request("m", &input("第二步用了链式法则", Some(photo)));
        assert_eq!(shot.messages[0].images, vec![photo.to_string()]);
        let text = &shot.messages[0].content;
        assert!(text.contains("拍了照片"), "{text}");
        assert!(text.contains("另外补了一句：第二步用了链式法则"), "{text}");
        assert!(
            text.contains("unreadable") && text.contains("\"read\""),
            "{text}"
        );
        // 只交照片、没补说明时不写「补了一句」。
        let bare = quiz_grade_request("m", &input("", Some(photo)));
        assert!(!bare.messages[0].content.contains("补了一句"));
    }

    #[tokio::test]
    async fn a_photo_alone_is_enough_to_be_graded() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let provider = Provider::Mock {
            canned: r#"{"verdict":"correct","feedback":"推导完整。","missed":[],"read":"y' = 2x cos(x^2)"}"#
                .into(),
        };
        let question =
            serde_json::json!({"type": "short", "stem": "求导", "answer": "2x cos(x^2)"});
        // 没拍照又没写字：照旧拦下。
        assert!(
            grade_answer(&db, &provider, "m", "v1", &question, " ", None)
                .await
                .is_err()
        );
        // 拍的不是位图 data URL：拦下。
        assert!(grade_answer(
            &db,
            &provider,
            "m",
            "v1",
            &question,
            "",
            Some("file:///a.png")
        )
        .await
        .is_err());
        let grade = grade_answer(
            &db,
            &provider,
            "m",
            "v1",
            &question,
            "",
            Some("data:image/png;base64,iVBOR"),
        )
        .await
        .unwrap();
        assert_eq!(grade.verdict, "correct");
        assert_eq!(grade.read.as_deref(), Some("y' = 2x cos(x^2)"));
    }

    #[test]
    fn only_bitmap_data_urls_are_accepted_as_photos() {
        assert!(check_photo("data:image/jpeg;base64,/9j/4AAQ").is_ok());
        assert!(check_photo("data:image/png;base64,iVBOR").is_ok());
        assert!(check_photo("data:image/svg+xml;base64,PHN2Zz4=").is_err());
        assert!(check_photo("https://example.com/a.png").is_err());
        let huge = format!("data:image/png;base64,{}", "A".repeat(PHOTO_MAX_BYTES));
        assert!(check_photo(&huge).is_err());
    }

    #[test]
    fn photo_grading_uses_the_first_model_that_sees_images() {
        // 出题用的看不了图，助手用的能看：用助手那个。
        assert_eq!(
            pick_photo_grader(&["deepseek-chat", "gpt-4o"]),
            PhotoGrader::Sees(1)
        );
        // 都不在目录里能看图，但有一个目录里查不到：试那个。
        assert_eq!(
            pick_photo_grader(&["deepseek-chat", "my-local-vl"]),
            PhotoGrader::Untested(1)
        );
        // 目录里明说都看不了图。
        assert_eq!(pick_photo_grader(&["deepseek-chat"]), PhotoGrader::Blind);
        assert_eq!(pick_photo_grader(&[]), PhotoGrader::Blind);
    }

    #[test]
    fn styles_round_trip() {
        for style in [
            QuizStyle::Recall,
            QuizStyle::Apply,
            QuizStyle::Correct,
            QuizStyle::Contrast,
            QuizStyle::Reason,
        ] {
            assert_eq!(QuizStyle::parse(style.id()), Some(style));
        }
        assert_eq!(QuizStyle::parse("nope"), None);
    }

    /// 真模型试一遍：拿一份数据库副本出两套题（理解应用、找错改错），再给一道改错题判分。
    /// `CP_LIVE_DB=<副本> CP_LIVE_VIDEO=<视频 id> cargo test --lib live_quiz -- --ignored --nocapture`
    #[tokio::test]
    #[ignore = "需要网络、已配置大模型的数据库副本"]
    async fn live_quiz_styles_and_grading() {
        let db =
            Db::connect_and_migrate(std::path::Path::new(&std::env::var("CP_LIVE_DB").unwrap()))
                .await
                .unwrap();
        let video = std::env::var("CP_LIVE_VIDEO").unwrap();
        let (provider, model) =
            crate::commands::ai::provider_for_db(&db, crate::llm::profiles::AiTask::Quiz)
                .await
                .unwrap()
                .expect("configured model");
        for style in ["apply", "correct"] {
            crate::pipeline::ai::generate_quiz_with(
                &db,
                &provider,
                &model,
                &video,
                Some(style),
                true,
                None,
            )
            .await
            .unwrap();
        }
        let raw: String = sqlx::query_scalar("SELECT questions_json FROM quizzes WHERE video_id=?")
            .bind(&video)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        let items: Vec<Value> = serde_json::from_str(&raw).unwrap();
        for item in &items {
            eprintln!("\n[{} / {}] {}", item["style"], item["type"], item["stem"]);
            if let Some(options) = item["options"].as_array() {
                for (i, option) in options.iter().enumerate() {
                    let note = item["option_notes"]
                        .get(i)
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    eprintln!(
                        "   {}. {}   —— {}",
                        (b'A' + i as u8) as char,
                        option.as_str().unwrap_or(""),
                        note
                    );
                }
            }
            eprintln!("   答案：{}  ref_ms={}", item["answer"], item["ref_ms"]);
            eprintln!("   解析：{}", item["explanation"].as_str().unwrap_or(""));
        }
        let fix = items
            .iter()
            .find(|q| q["type"] == "correct")
            .expect("a correction question");
        let grade = grade_answer(
            &db,
            &provider,
            &model,
            &video,
            fix,
            "这句话说得太绝对了",
            None,
        )
        .await
        .unwrap();
        eprintln!("\n判分（敷衍的回答）：{grade:?}");
        let good = fix["answer"].as_str().unwrap_or("");
        let grade = grade_answer(&db, &provider, &model, &video, fix, good, None)
            .await
            .unwrap();
        eprintln!("判分（照参考答案写）：{grade:?}");
        assert_eq!(grade.verdict, "correct");
    }
}
