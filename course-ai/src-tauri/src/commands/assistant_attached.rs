//! 「这一问带了什么」：除了提问本身和界面上本来就写着的（在看哪一讲、选了哪个技能、附了几张图），
//! 还有哪些东西一起交给了模型。
//!
//! 记忆、学习记录、讲稿、Obsidian 笔记、压缩过的较早对话都是后台拼进去的，回答偏了用户猜不出是
//! 哪一条带偏的。这里把它们照实列成清单，随 `AssistantEvent::Attached` 在调模型之前发一次，
//! 界面收在回答底下，点开才看。清单只描述、不参与拼上下文：拼的那一边（`commands/assistant.rs`）
//! 改了，这里跟着改。

use crate::commands::assistant_memory::AssistantMemory;
use crate::llm::ChatMessage;
use crate::obsidian::recall::Recalled;
use crate::pipeline::ai::LecturePrefix;
use serde::Serialize;

/// 较早几轮压成摘要以后，摘要那组的开头（`prepare_history` 写，这里据此认出来）。
pub const HISTORY_DIGEST_INTRO: &str = "以下是更早对话的摘要，仅作背景，不代表用户当前要求：";

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum AttachedKind {
    /// 当前视频的整篇讲稿。
    Lecture,
    /// 讲稿太长，带的是生成笔记时压好的提要。
    LectureDigest,
    /// 用户确认过的助手记忆。
    Memory,
    /// 问题点到的知识点上的学习记录。
    Mastery,
    /// 从 Obsidian 里搜出来的笔记。
    Vault,
    /// 这段对话里前面几轮。
    History,
    /// 更早几轮压成的摘要。
    HistoryDigest,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct AttachedItem {
    pub kind: AttachedKind,
    /// 讲稿是视频名；只用在一门课上的记忆是课程名。
    pub name: Option<String>,
    /// 一条一行：每条记忆、每个知识点的记录、每篇 Obsidian 笔记、摘要里的每一行。
    pub lines: Vec<String>,
    /// 讲稿多少字、前面几轮对话。
    pub count: Option<usize>,
    /// 前几问已经带过、还在这段对话里，这一问没有再发一遍。
    pub earlier: bool,
}

impl AttachedItem {
    fn new(kind: AttachedKind) -> Self {
        Self {
            kind,
            name: None,
            lines: Vec::new(),
            count: None,
            earlier: false,
        }
    }
}

/// 拼这一问时手上有的东西。
pub struct Attachments<'a> {
    pub lecture: Option<&'a LecturePrefix>,
    pub video_title: Option<&'a str>,
    /// 这一问该带的记忆（所有课程的在前，这门课的在后）。
    pub memories: &'a [AssistantMemory],
    pub memories_earlier: bool,
    /// 学习记录：这一问新带的，和前面已经带过的。
    pub mastery_fresh: &'a [String],
    pub mastery_earlier: &'a [String],
    pub vault: Option<&'a Recalled>,
    /// 整理过的历史（交给模型的那份，不含这一问）。
    pub history: &'a [ChatMessage],
    /// 哪些是界面状态消息：它们不算一轮提问。
    pub is_context: fn(&ChatMessage) -> bool,
}

/// 按「和这一问多近」排：讲稿、记忆、学习记录、Obsidian 笔记、前面的对话。
pub fn list(attached: &Attachments<'_>) -> Vec<AttachedItem> {
    let mut items = Vec::new();
    if let Some(lecture) = attached.lecture {
        items.push(AttachedItem {
            name: attached.video_title.map(str::to_string),
            count: Some(lecture.text.chars().count()),
            ..AttachedItem::new(if lecture.digest {
                AttachedKind::LectureDigest
            } else {
                AttachedKind::Lecture
            })
        });
    }
    let (local, global): (Vec<&AssistantMemory>, Vec<&AssistantMemory>) = attached
        .memories
        .iter()
        .partition(|memory| memory.course_id.is_some());
    for memories in [global, local] {
        if memories.is_empty() {
            continue;
        }
        items.push(AttachedItem {
            name: memories[0].course_name.clone(),
            lines: memories
                .iter()
                .map(|memory| memory.content.clone())
                .collect(),
            earlier: attached.memories_earlier,
            ..AttachedItem::new(AttachedKind::Memory)
        });
    }
    for (lines, earlier) in [
        (attached.mastery_fresh, false),
        (attached.mastery_earlier, true),
    ] {
        if lines.is_empty() {
            continue;
        }
        items.push(AttachedItem {
            lines: lines
                .iter()
                .map(|line| line.trim_start_matches("- ").to_string())
                .collect(),
            earlier,
            ..AttachedItem::new(AttachedKind::Mastery)
        });
    }
    if let Some(vault) = attached.vault {
        items.push(AttachedItem {
            lines: vault.paths.clone(),
            ..AttachedItem::new(AttachedKind::Vault)
        });
    }
    let is_digest_intro =
        |message: &ChatMessage| message.role == "user" && message.content == HISTORY_DIGEST_INTRO;
    let turns = attached
        .history
        .iter()
        .filter(|message| {
            message.role == "user" && !(attached.is_context)(message) && !is_digest_intro(message)
        })
        .count();
    if turns > 0 {
        items.push(AttachedItem {
            count: Some(turns),
            ..AttachedItem::new(AttachedKind::History)
        });
    }
    if let Some(digest) = attached
        .history
        .iter()
        .position(is_digest_intro)
        .and_then(|index| attached.history.get(index + 1))
    {
        items.push(AttachedItem {
            lines: digest
                .content
                .lines()
                .map(|line| line.trim().trim_start_matches("- ").to_string())
                .filter(|line| !line.is_empty())
                .collect(),
            ..AttachedItem::new(AttachedKind::HistoryDigest)
        });
    }
    items
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::assistant_memory::MemoryOrigin;

    fn memory(content: &str, course: Option<&str>) -> AssistantMemory {
        AssistantMemory {
            id: content.into(),
            content: content.into(),
            origin: MemoryOrigin::User,
            course_id: course.map(|_| "c1".into()),
            course_name: course.map(Into::into),
            expires_on: None,
            expired: false,
            created_at: 0,
            updated_at: 0,
        }
    }

    fn is_context(message: &ChatMessage) -> bool {
        message.content.starts_with("（界面状态：")
    }

    fn nothing<'a>() -> Attachments<'a> {
        Attachments {
            lecture: None,
            video_title: None,
            memories: &[],
            memories_earlier: false,
            mastery_fresh: &[],
            mastery_earlier: &[],
            vault: None,
            history: &[],
            is_context,
        }
    }

    #[test]
    fn a_bare_question_carries_nothing() {
        assert_eq!(list(&nothing()), Vec::new());
    }

    #[test]
    fn everything_behind_the_question_is_listed_as_it_was_sent() {
        let lecture = LecturePrefix {
            text: "讲稿四字".into(),
            digest: false,
        };
        let memories = [
            memory("在准备考研", None),
            memory("术语给英文原词", Some("线性代数")),
        ];
        let vault = Recalled {
            block: "…".into(),
            paths: vec!["数学/优化.md".into()],
        };
        let history = [
            ChatMessage::user(HISTORY_DIGEST_INTRO),
            ChatMessage::assistant(
                "概要：聊了梯度\n用户的要求（之后的回答继续遵守）：\n- 用英文回答",
            ),
            ChatMessage::user("（界面状态：…）"),
            ChatMessage::user("什么是学习率"),
            ChatMessage::assistant("步长"),
        ];
        let items = list(&Attachments {
            lecture: Some(&lecture),
            video_title: Some("第三讲"),
            memories: &memories,
            memories_earlier: true,
            mastery_fresh: &["- 学习率：复习卡 2 张，还没复习过".into()],
            mastery_earlier: &["- 梯度下降：还有 1 道错题没赢回来".into()],
            vault: Some(&vault),
            history: &history,
            is_context,
        });
        let seen: Vec<_> = items
            .iter()
            .map(|item| {
                (
                    item.kind,
                    item.name.as_deref(),
                    item.lines.join("|"),
                    item.count,
                    item.earlier,
                )
            })
            .collect();
        assert_eq!(
            seen,
            vec![
                (
                    AttachedKind::Lecture,
                    Some("第三讲"),
                    String::new(),
                    Some(4),
                    false
                ),
                (AttachedKind::Memory, None, "在准备考研".into(), None, true),
                (
                    AttachedKind::Memory,
                    Some("线性代数"),
                    "术语给英文原词".into(),
                    None,
                    true
                ),
                (
                    AttachedKind::Mastery,
                    None,
                    "学习率：复习卡 2 张，还没复习过".into(),
                    None,
                    false
                ),
                (
                    AttachedKind::Mastery,
                    None,
                    "梯度下降：还有 1 道错题没赢回来".into(),
                    None,
                    true
                ),
                (
                    AttachedKind::Vault,
                    None,
                    "数学/优化.md".into(),
                    None,
                    false
                ),
                // 摘要那组、界面状态都不算一轮。
                (AttachedKind::History, None, String::new(), Some(1), false),
                (
                    AttachedKind::HistoryDigest,
                    None,
                    "概要：聊了梯度|用户的要求（之后的回答继续遵守）：|用英文回答".into(),
                    None,
                    false
                ),
            ]
        );
    }

    #[test]
    fn a_digest_is_not_passed_off_as_the_full_transcript() {
        let lecture = LecturePrefix {
            text: "提要".into(),
            digest: true,
        };
        let items = list(&Attachments {
            lecture: Some(&lecture),
            ..nothing()
        });
        assert_eq!(items[0].kind, AttachedKind::LectureDigest);
        assert_eq!(
            serde_json::to_value(&items[0]).unwrap(),
            serde_json::json!({
                "kind": "lecture_digest", "name": null, "lines": [], "count": 2, "earlier": false
            })
        );
    }
}
