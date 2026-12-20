//! 复习播客（借鉴 open-notebook 的「把笔记做成播客」）：复习资料的一章改写成两个人的对谈——
//! 主讲讲要点，一起复习的同学替听众发问、复述、偶尔说出一个容易想错的地方让主讲纠正。
//! 前端用系统语音分两个声音念，不联网合成音频、不额外花钱；稿子按那一章正文的指纹缓存在本机。

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::{ChatMessage, ChatRequest, Provider};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

const MIN_LINES: usize = 4;
const MAX_LINES: usize = 40;
const MAX_LINE_CHARS: usize = 160;
/// 送给模型的那一章正文最多这么长（复习资料一章通常两三千字）。
const MAX_CHAPTER_CHARS: usize = 12_000;

/// 谁在说。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum PodcastSpeaker {
    /// 主讲。
    Host,
    /// 一起复习的同学。
    Guest,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PodcastLine {
    pub speaker: PodcastSpeaker,
    /// 写出来的样子：公式用 $…$，句末可以带这一章正文里的出处标记 `[N017 12:30]`。
    pub text: String,
    /// 嘴上怎么说：公式念成话，没有出处标记。
    pub say: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ReviewPodcast {
    pub chapter_idx: i64,
    pub lines: Vec<PodcastLine>,
    pub generated_at: i64,
}

#[derive(Deserialize)]
struct RawScript {
    lines: Vec<RawLine>,
}

#[derive(Deserialize)]
struct RawLine {
    #[serde(default)]
    who: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    say: String,
}

/// 那一章正文的指纹：章节重写过，旧稿就不再用。
pub fn fingerprint(content_md: &str) -> String {
    let digest = Sha256::digest(content_md.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// 去掉公式符号和出处标记，至少不把它们念出来（模型没给 say 时兜底）。
pub fn speakable(text: &str) -> String {
    let without_sources = strip_sources(text, &HashSet::new());
    without_sources
        .chars()
        .filter(|c| *c != '$' && *c != '\\')
        .collect::<String>()
        .trim()
        .to_string()
}

/// 只留 `known` 里有的出处标记（`[N017 12:30]` 这种，编号是方括号里第一个词），编的去掉。
pub fn strip_sources(text: &str, known: &HashSet<String>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(open) = rest.find("[N") {
        out.push_str(&rest[..open]);
        let after = &rest[open..];
        let Some(close) = after.find(']') else {
            out.push_str(after);
            return out;
        };
        let tag = &after[..=close];
        let id: String = tag[1..tag.len() - 1]
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect();
        if known.contains(&id) {
            out.push_str(tag);
        } else if out.ends_with(' ') {
            out.pop();
        }
        rest = &after[close + 1..];
    }
    out.push_str(rest);
    out
}

fn clip(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

fn podcast_request(
    model: &str,
    course: &str,
    number: usize,
    title: &str,
    content: &str,
) -> ChatRequest {
    let content = clip(content, MAX_CHAPTER_CHARS);
    let user = format!(
        "这是课程「{course}」复习资料的第 {number} 章「{title}」：\n\n{content}\n\n\
         把这一章改写成一段两个人的复习播客对谈，让人不看书、只听也能把这一章复习一遍。\n\
         - host：主讲，把每个要点讲清楚；\n\
         - guest：一起复习的同学，替听众问关键的问题、用自己的话复述确认，偶尔说出一个容易想错的地方让主讲纠正。\n\
         只输出 JSON，不要代码围栏：\n\
         {{\"lines\": [{{\"who\": \"host\", \"text\": \"写出来的样子\", \"say\": \"嘴上怎么说\"}}]}}\n\
         1. 16 到 30 句，念下来三到五分钟。第一句点题，最后由主讲用两三句话小结。\n\
         2. 按这一章原来的顺序讲，覆盖每个小节的要点；只用这一章里有的内容，不补充。\n\
         3. 每句不超过 80 个字，口语，不念列表符号，不说「这一章写道」。\n\
         4. text 里公式用 $…$；讲到用了出处的内容时，把原文里的出处标记（如 [N017 12:30]）原样抄在这句末尾。\n\
         5. say 是嘴上怎么说：不写出处标记，公式念成话（比如「w 减去学习率乘梯度」），不念符号名和美元符号。"
    );
    ChatRequest {
        model: model.to_string(),
        system: Some("你是课程助教，只输出 JSON。".to_string()),
        cacheable_context: None,
        messages: vec![ChatMessage::user(user)],
        temperature: 0.4,
        tools: Vec::new(),
        label: "review_podcast",
    }
}

/// 解析稿子：认不出是谁说的、空的句子丢掉；出处只留这一章真有的；say 不带出处、
/// 没给就用 text 去掉符号兜底。少于 4 句当没写成。
pub fn parse_script(content: &str, known_sources: &HashSet<String>) -> AppResult<Vec<PodcastLine>> {
    let bad = || AppError::Other("播客稿格式不对".into());
    let start = content.find('{').ok_or_else(bad)?;
    let end = content.rfind('}').ok_or_else(bad)?;
    if end <= start {
        return Err(bad());
    }
    let raw: RawScript = serde_json::from_str(&content[start..=end]).map_err(|_| bad())?;
    let lines: Vec<PodcastLine> = raw
        .lines
        .into_iter()
        .filter_map(|line| {
            let speaker = match line.who.trim() {
                "host" => PodcastSpeaker::Host,
                "guest" => PodcastSpeaker::Guest,
                _ => return None,
            };
            let text = clip(
                strip_sources(line.text.trim(), known_sources).trim(),
                MAX_LINE_CHARS,
            );
            if text.is_empty() {
                return None;
            }
            let say = match speakable(line.say.trim()) {
                said if said.is_empty() => speakable(&text),
                said => clip(&said, MAX_LINE_CHARS),
            };
            Some(PodcastLine { speaker, text, say })
        })
        .take(MAX_LINES)
        .collect();
    if lines.len() < MIN_LINES {
        return Err(AppError::Other("播客稿太短，再试一次".into()));
    }
    Ok(lines)
}

struct ChapterMaterial {
    course: String,
    title: String,
    content: String,
    sources: HashSet<String>,
}

async fn load_chapter(db: &Db, course_id: &str, idx: i64) -> AppResult<ChapterMaterial> {
    let row: Option<(String, String, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT co.name, ch.title, ch.content_md, ch.sources_json
         FROM course_review_chapters ch JOIN courses co ON co.id = ch.course_id
         WHERE ch.course_id=? AND ch.idx=?",
    )
    .bind(course_id)
    .bind(idx)
    .fetch_optional(&db.pool)
    .await?;
    let (course, title, content, sources) =
        row.ok_or_else(|| AppError::NotFound("没有这一章".into()))?;
    let content = content
        .filter(|content| !content.trim().is_empty())
        .ok_or_else(|| AppError::Other("这一章还没写成".into()))?;
    let sources: HashSet<String> = sources
        .and_then(|json| {
            serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&json).ok()
        })
        .map(|map| map.keys().cloned().collect())
        .unwrap_or_default();
    Ok(ChapterMaterial {
        course,
        title,
        content,
        sources,
    })
}

/// 缓存里和这一章当前正文对得上的稿子。
pub async fn cached(db: &Db, course_id: &str, idx: i64) -> AppResult<Option<ReviewPodcast>> {
    let chapter = match load_chapter(db, course_id, idx).await {
        Ok(chapter) => chapter,
        Err(AppError::NotFound(_)) => return Ok(None),
        Err(AppError::Other(_)) => return Ok(None),
        Err(error) => return Err(error),
    };
    let row: Option<(String, String, i64)> = sqlx::query_as(
        "SELECT fingerprint, lines_json, generated_at FROM review_podcasts
         WHERE course_id=? AND chapter_idx=?",
    )
    .bind(course_id)
    .bind(idx)
    .fetch_optional(&db.pool)
    .await?;
    Ok(row.and_then(|(saved, json, generated_at)| {
        if saved != fingerprint(&chapter.content) {
            return None;
        }
        let lines = serde_json::from_str(&json).ok()?;
        Some(ReviewPodcast {
            chapter_idx: idx,
            lines,
            generated_at,
        })
    }))
}

/// 写一份新稿子并存下（覆盖这一章原来的）。
pub async fn generate(
    db: &Db,
    provider: &Provider,
    model: &str,
    course_id: &str,
    idx: i64,
) -> AppResult<ReviewPodcast> {
    let chapter = load_chapter(db, course_id, idx).await?;
    let req = podcast_request(
        model,
        &chapter.course,
        idx as usize + 1,
        &chapter.title,
        &chapter.content,
    );
    let scope = crate::usage_log::UsageScope::course(course_id);
    let content = crate::usage_log::scoped(scope, provider.complete(&req))
        .await?
        .content;
    let lines = parse_script(&content, &chapter.sources)?;
    let generated_at = chrono::Utc::now().timestamp_millis();
    sqlx::query(
        "INSERT INTO review_podcasts(course_id, chapter_idx, fingerprint, lines_json, generated_at)
         VALUES (?,?,?,?,?)
         ON CONFLICT(course_id, chapter_idx) DO UPDATE SET
           fingerprint=excluded.fingerprint, lines_json=excluded.lines_json,
           generated_at=excluded.generated_at",
    )
    .bind(course_id)
    .bind(idx)
    .bind(fingerprint(&chapter.content))
    .bind(serde_json::to_string(&lines)?)
    .bind(generated_at)
    .execute(&db.pool)
    .await?;
    Ok(ReviewPodcast {
        chapter_idx: idx,
        lines,
        generated_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn known(ids: &[&str]) -> HashSet<String> {
        ids.iter().map(|id| id.to_string()).collect()
    }

    #[test]
    fn sources_keep_only_real_ids_and_never_get_spoken() {
        let ids = known(&["N017"]);
        assert_eq!(
            strip_sources("学习率太大会震荡 [N017 12:30][N999 01:00]", &ids),
            "学习率太大会震荡 [N017 12:30]"
        );
        assert_eq!(strip_sources("编的 [N404]", &ids), "编的");
        assert_eq!(
            strip_sources("没闭合 [N017 12:30", &ids),
            "没闭合 [N017 12:30"
        );
        assert_eq!(speakable("$\\eta$ 是学习率 [N017 12:30]"), "eta 是学习率");
    }

    #[test]
    fn script_keeps_two_speakers_and_falls_back_to_text_for_speech() {
        let script = r#"```json
        {"lines": [
          {"who": "host", "text": "今天复习梯度下降。", "say": "今天复习梯度下降"},
          {"who": "guest", "text": "梯度指向哪儿？", "say": "梯度指向哪儿"},
          {"who": "narrator", "text": "（音乐）"},
          {"who": "host", "text": "指向增长最快的方向，所以要沿 $-\\nabla L$ 走 [N017 03:00]", "say": ""},
          {"who": "guest", "text": "  "},
          {"who": "guest", "text": "那学习率越大越好？", "say": "那学习率越大越好 [N017 07:00]"},
          {"who": "host", "text": "太大会震荡。小结：方向看梯度，步子看学习率。", "say": "太大会震荡"}
        ]}
        ```"#;
        let lines = parse_script(script, &known(&["N017"])).unwrap();
        let speakers: Vec<PodcastSpeaker> = lines.iter().map(|line| line.speaker).collect();
        assert_eq!(
            speakers,
            vec![
                PodcastSpeaker::Host,
                PodcastSpeaker::Guest,
                PodcastSpeaker::Host,
                PodcastSpeaker::Guest,
                PodcastSpeaker::Host
            ]
        );
        assert!(lines[2].text.ends_with("[N017 03:00]"));
        assert_eq!(lines[2].say, "指向增长最快的方向，所以要沿 -nabla L 走");
        assert_eq!(lines[3].say, "那学习率越大越好");

        let short = r#"{"lines": [{"who": "host", "text": "一句"}]}"#;
        assert!(parse_script(short, &known(&[])).is_err());
        assert!(parse_script("不是 JSON", &known(&[])).is_err());
    }

    #[test]
    fn prompt_asks_for_two_roles_grounded_in_the_chapter() {
        let req = podcast_request("m", "机器学习", 2, "优化", "## 梯度下降\n正文");
        let prompt = &req.messages[0].content;
        assert!(prompt.contains("第 2 章「优化」"));
        assert!(prompt.contains("只用这一章里有的内容"));
        assert!(prompt.contains("公式念成话"));
        assert_eq!(req.label, "review_podcast");
    }

    #[tokio::test]
    async fn the_cached_script_is_dropped_once_the_chapter_is_rewritten() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "机器学习".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO course_review_chapters(course_id, idx, title, content_md, sources_json)
             VALUES (?, 0, '优化', '## 梯度下降\n正文', '{\"N017\":{}}')",
        )
        .bind(&course.id)
        .execute(&db.pool)
        .await
        .unwrap();
        assert!(cached(&db, &course.id, 0).await.unwrap().is_none());
        let lines = vec![PodcastLine {
            speaker: PodcastSpeaker::Host,
            text: "今天复习梯度下降。".into(),
            say: "今天复习梯度下降".into(),
        }];
        sqlx::query(
            "INSERT INTO review_podcasts(course_id, chapter_idx, fingerprint, lines_json, generated_at)
             VALUES (?, 0, ?, ?, 7)",
        )
        .bind(&course.id)
        .bind(fingerprint("## 梯度下降\n正文"))
        .bind(serde_json::to_string(&lines).unwrap())
        .execute(&db.pool)
        .await
        .unwrap();
        let hit = cached(&db, &course.id, 0).await.unwrap().unwrap();
        assert_eq!((hit.lines, hit.generated_at), (lines, 7));

        sqlx::query(
            "UPDATE course_review_chapters SET content_md='## 梯度下降\n重写过' WHERE course_id=?",
        )
        .bind(&course.id)
        .execute(&db.pool)
        .await
        .unwrap();
        assert!(
            cached(&db, &course.id, 0).await.unwrap().is_none(),
            "章节重写过就不用旧稿"
        );
        assert!(cached(&db, &course.id, 5).await.unwrap().is_none());
    }
}
