//! 笔记互链和反链（借鉴 LogiNote 的笔记互链）：笔记里打 `[[` 链到这门课的另一讲或某个知识点，
//! 存成编辑器里的 `noteLink` 节点（`kind` 是 `video` / `concept`，`id`，`label`）。
//!
//! 反链：这一讲、这个知识点被哪些笔记提到。只看用户编辑过的笔记（`content_json`；AI 原稿里
//! 没有链接）。节点认 id；从 Markdown 转回来的（Obsidian 拉回、粘贴的 `[[名字]]`）没有 id，
//! 按名字认：讲认标题（带不带 .mp4 这类后缀都认），知识点认名字和别名，大小写和首尾空白不计。链到自己的不算。
//! 每篇笔记给一段摘录（链接所在那一段，长了截出链接前后一截）和那一段里第一个时间戳，
//! 点了可以直接跳到那一刻。

use crate::commands::courses::AppState;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::export::display_title;
use crate::pipeline::concepts::parse_aliases;
use serde::Serialize;
use serde_json::Value;
use tauri::State;

/// 摘录最多几个字。
const SNIPPET_CHARS: usize = 90;
/// 链接前面留几个字。
const SNIPPET_BEFORE: usize = 30;

#[derive(Debug, Serialize, Clone, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct NoteBacklink {
    pub video_id: String,
    pub video_title: String,
    /// 第一处提到它的那一段（链接写成它的名字）。
    pub snippet: String,
    /// 这篇笔记里一共链了它几次。
    pub mentions: usize,
    /// 那一段里第一个时间戳（毫秒），没有就空。
    pub ms: Option<i64>,
}

/// 被链的东西：按 id 认，没有 id 的链接按名字认。
struct Target<'a> {
    kind: &'a str,
    id: &'a str,
    names: Vec<String>,
}

fn normalize(name: &str) -> String {
    name.trim().to_lowercase()
}

impl Target<'_> {
    fn matches(&self, node: &Value) -> bool {
        if node.get("type").and_then(Value::as_str) != Some("noteLink") {
            return false;
        }
        let attr = |name: &str| {
            node.pointer(&format!("/attrs/{name}"))
                .and_then(Value::as_str)
        };
        if let Some(kind) = attr("kind").filter(|kind| !kind.is_empty()) {
            if kind != self.kind {
                return false;
            }
        }
        match attr("id").filter(|id| !id.is_empty()) {
            Some(id) => id == self.id,
            None => attr("label").is_some_and(|label| self.names.contains(&normalize(label))),
        }
    }
}

/// 一段（段落、标题）：拼出给人看的字，记下第一处链接的位置、链了几次、第一个时间戳。
struct Block {
    text: String,
    first_match: Option<usize>,
    mentions: usize,
    ms: Option<i64>,
}

fn read_block(node: &Value, target: &Target) -> Block {
    let mut block = Block {
        text: String::new(),
        first_match: None,
        mentions: 0,
        ms: None,
    };
    let inline = node
        .get("content")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    for child in inline {
        let attr = |name: &str| child.pointer(&format!("/attrs/{name}"));
        match child.get("type").and_then(Value::as_str) {
            Some("text") => block
                .text
                .push_str(child.get("text").and_then(Value::as_str).unwrap_or("")),
            Some("noteLink") => {
                if target.matches(child) {
                    block.mentions += 1;
                    block.first_match.get_or_insert(block.text.chars().count());
                }
                let label = attr("label").and_then(Value::as_str).unwrap_or("");
                // 讲名和界面上一样不带文件后缀（从 Markdown 转来的没写种类，也按讲名算）。
                if attr("kind").and_then(Value::as_str) == Some("concept") {
                    block.text.push_str(label);
                } else {
                    block.text.push_str(&display_title(label));
                }
            }
            Some("timestamp") => {
                if block.ms.is_none() {
                    block.ms = attr("ms").and_then(Value::as_i64);
                }
            }
            Some("math") => block
                .text
                .push_str(attr("latex").and_then(Value::as_str).unwrap_or("")),
            Some("hardBreak") => block.text.push(' '),
            _ => {}
        }
    }
    block
}

/// 文档里所有的段落、标题（列表项、引用里的也算），按先后。
fn text_blocks<'a>(node: &'a Value, out: &mut Vec<&'a Value>) {
    match node.get("type").and_then(Value::as_str) {
        Some("paragraph" | "heading") => out.push(node),
        _ => {
            for child in node
                .get("content")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                text_blocks(child, out);
            }
        }
    }
}

/// 长段截出链接前后一截，前后被截掉的地方补「…」。
fn snippet(text: &str, at: usize) -> String {
    let chars: Vec<char> = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .collect();
    if chars.len() <= SNIPPET_CHARS {
        return chars.into_iter().collect();
    }
    let start = at
        .saturating_sub(SNIPPET_BEFORE)
        .min(chars.len() - SNIPPET_CHARS);
    let end = start + SNIPPET_CHARS;
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.extend(&chars[start..end]);
    if end < chars.len() {
        out.push('…');
    }
    out
}

/// 一篇笔记里链到它的情况：没链就 `None`。
fn scan_note(doc: &Value, target: &Target) -> Option<(String, usize, Option<i64>)> {
    let mut blocks = Vec::new();
    text_blocks(doc, &mut blocks);
    let mut first: Option<(String, Option<i64>)> = None;
    let mut mentions = 0;
    for node in blocks {
        let block = read_block(node, target);
        if block.mentions == 0 {
            continue;
        }
        mentions += block.mentions;
        if first.is_none() {
            // 摘录按去掉多余空白之后的字数算位置：前面的空白折叠了，位置也要跟着往前挪。
            let before: String = block
                .text
                .chars()
                .take(block.first_match.unwrap_or(0))
                .collect();
            let at = before
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .count();
            first = Some((snippet(&block.text, at), block.ms));
        }
    }
    first.map(|(text, ms)| (text, mentions, ms))
}

/// 这门课里哪些笔记链到了 `kind`/`target_id`（讲或知识点）。按讲的先后排。
pub async fn note_backlinks(
    db: &Db,
    course_id: &str,
    kind: &str,
    target_id: &str,
) -> AppResult<Vec<NoteBacklink>> {
    let names: Vec<String> = match kind {
        "video" => {
            let title: Option<String> = sqlx::query_scalar("SELECT title FROM videos WHERE id=?")
                .bind(target_id)
                .fetch_optional(&db.pool)
                .await?;
            title
                .into_iter()
                .flat_map(|title| [display_title(&title), title])
                .collect()
        }
        "concept" => {
            let row: Option<(String, Option<String>)> =
                sqlx::query_as("SELECT name, aliases FROM concepts WHERE id=?")
                    .bind(target_id)
                    .fetch_optional(&db.pool)
                    .await?;
            row.map(|(name, aliases)| {
                let mut names = vec![name];
                names.extend(aliases.as_deref().map(parse_aliases).unwrap_or_default());
                names
            })
            .unwrap_or_default()
        }
        other => return Err(AppError::Other(format!("不认识的链接种类：{other}"))),
    };
    let target = Target {
        kind,
        id: target_id,
        names: names.iter().map(|name| normalize(name)).collect(),
    };
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT v.id, v.title, n.content_json FROM notes n JOIN videos v ON v.id = n.video_id
         WHERE v.course_id = ? AND v.deleted_at IS NULL AND n.content_json LIKE '%noteLink%'
         ORDER BY v.order_index, v.created_at",
    )
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?;
    let mut out = Vec::new();
    for (video_id, video_title, json) in rows {
        if kind == "video" && video_id == target_id {
            continue;
        }
        let Ok(doc) = serde_json::from_str::<Value>(&json) else {
            continue;
        };
        if let Some((snippet, mentions, ms)) = scan_note(&doc, &target) {
            out.push(NoteBacklink {
                video_id,
                video_title,
                snippet,
                mentions,
                ms,
            });
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn cmd_note_backlinks(
    state: State<'_, AppState>,
    course_id: String,
    kind: String,
    target_id: String,
) -> AppResult<Vec<NoteBacklink>> {
    note_backlinks(&state.db, &course_id, &kind, &target_id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    async fn fresh_db() -> Db {
        Db::connect_and_migrate(&crate::db::test_db_path("note_links"))
            .await
            .unwrap()
    }

    async fn course(db: &Db) -> String {
        crate::commands::courses::create_course(
            db,
            "c".into(),
            std::env::temp_dir().to_string_lossy().into(),
        )
        .await
        .unwrap()
        .id
    }

    async fn add_video(
        db: &Db,
        course_id: &str,
        title: &str,
        order: i64,
        note: Option<Value>,
    ) -> String {
        let vid = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,source_type,file_path,data_dir,created_at,order_index)
             VALUES (?,?,?,?,?,?,?,?)",
        )
        .bind(&vid)
        .bind(course_id)
        .bind(title)
        .bind("local")
        .bind("/tmp/v.mp4")
        .bind("/tmp/d")
        .bind(0i64)
        .bind(order)
        .execute(&db.pool)
        .await
        .unwrap();
        if let Some(note) = note {
            sqlx::query("INSERT INTO notes(video_id,content_json,user_edited_at) VALUES (?,?,0)")
                .bind(&vid)
                .bind(note.to_string())
                .execute(&db.pool)
                .await
                .unwrap();
        }
        vid
    }

    fn link(kind: &str, id: Option<&str>, label: &str) -> Value {
        json!({"type": "noteLink", "attrs": {"kind": kind, "id": id, "label": label}})
    }

    fn doc(paragraphs: Vec<Vec<Value>>) -> Value {
        json!({"type": "doc", "content": paragraphs.into_iter().map(|inline| json!({"type": "paragraph", "content": inline})).collect::<Vec<_>>()})
    }

    fn text(value: &str) -> Value {
        json!({"type": "text", "text": value})
    }

    #[tokio::test]
    async fn backlinks_to_a_lecture_come_from_other_notes_by_id_or_title_in_course_order() {
        let db = fresh_db().await;
        let course_id = course(&db).await;
        let target = add_video(&db, &course_id, "03 梯度下降", 2, None).await;
        // 第二讲：按 id 链了两次，第一段带时间戳。
        let second = doc(vec![
            vec![
                text("推导见 "),
                link("video", Some(&target), "03 梯度下降"),
                text(" 的后半段"),
                json!({"type": "timestamp", "attrs": {"ms": 135000, "label": "02:15"}}),
            ],
            vec![
                text("再看一次 "),
                link("video", Some(&target), "03 梯度下降"),
            ],
        ]);
        add_video(&db, &course_id, "04 反向传播", 3, Some(second)).await;
        // 第一讲：从 Markdown 拉回来的链接没有 id，按标题认（大小写、空白不计）。
        let first = doc(vec![vec![text("下一讲 "), link("", None, " 03 梯度下降 ")]]);
        add_video(&db, &course_id, "01 引言", 0, Some(first)).await;
        // 链到别的讲、链到自己的都不算。
        let other = add_video(&db, &course_id, "02 线性回归", 1, None).await;
        let unrelated = doc(vec![vec![link("video", Some(&other), "02 线性回归")]]);
        add_video(&db, &course_id, "05 无关", 4, Some(unrelated)).await;
        sqlx::query("INSERT INTO notes(video_id,content_json,user_edited_at) VALUES (?,?,0)")
            .bind(&target)
            .bind(doc(vec![vec![link("video", Some(&target), "03 梯度下降")]]).to_string())
            .execute(&db.pool)
            .await
            .unwrap();

        let links = note_backlinks(&db, &course_id, "video", &target)
            .await
            .unwrap();
        let summary: Vec<_> = links
            .iter()
            .map(|l| (l.video_title.as_str(), l.mentions, l.ms))
            .collect();
        assert_eq!(
            summary,
            vec![("01 引言", 1, None), ("04 反向传播", 2, Some(135000))]
        );
        assert_eq!(links[1].snippet, "推导见 03 梯度下降 的后半段");
    }

    #[tokio::test]
    async fn lecture_links_are_recognised_and_written_without_the_file_suffix() {
        let db = fresh_db().await;
        let course_id = course(&db).await;
        let target = add_video(&db, &course_id, "03 梯度下降.mp4", 1, None).await;
        // 从 Markdown 拉回来的名字不带后缀；早先存下的节点名字里还带着。
        let note = doc(vec![vec![
            text("见 "),
            link("video", Some(&target), "03 梯度下降.mp4"),
            text(" 和 "),
            link("", None, "03 梯度下降"),
        ]]);
        add_video(&db, &course_id, "04 反向传播.mp4", 2, Some(note)).await;
        let links = note_backlinks(&db, &course_id, "video", &target)
            .await
            .unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(
            (links[0].mentions, links[0].snippet.as_str()),
            (2, "见 03 梯度下降 和 03 梯度下降")
        );
    }

    #[tokio::test]
    async fn concept_backlinks_recognise_aliases_and_skip_links_of_another_kind() {
        let db = fresh_db().await;
        let course_id = course(&db).await;
        sqlx::query("INSERT INTO concepts(id,course_id,name,created_at,aliases) VALUES ('k1',?,'梯度下降',0,'[\"GD\"]')")
            .bind(&course_id)
            .execute(&db.pool)
            .await
            .unwrap();
        let note = doc(vec![
            vec![text("先懂 "), link("concept", None, "gd")],
            vec![link("video", None, "梯度下降")],
        ]);
        add_video(&db, &course_id, "01 引言", 0, Some(note)).await;
        let links = note_backlinks(&db, &course_id, "concept", "k1")
            .await
            .unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(
            (links[0].mentions, links[0].snippet.as_str()),
            (1, "先懂 gd")
        );
        assert!(note_backlinks(&db, &course_id, "folder", "k1")
            .await
            .is_err());
    }

    #[test]
    fn long_paragraphs_are_cut_around_the_link() {
        let long = format!("{}链接{}", "前".repeat(100), "后".repeat(100));
        let cut = snippet(&long, 100);
        assert!(cut.starts_with('…') && cut.ends_with('…'));
        assert_eq!(cut.chars().count(), SNIPPET_CHARS + 2);
        assert!(cut.contains("链接"));
        assert_eq!(snippet("短  一段\n话", 0), "短 一段 话");
    }
}
