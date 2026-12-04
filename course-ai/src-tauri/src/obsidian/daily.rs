//! 学习记录写进 Obsidian 的日记：「## CoursePilot 学习记录」一节，写今天学了多久、看了哪几讲
//! （每讲一个回到视频的链接）、复习了几张记得几张。
//!
//! 同一天反复写只替换这一节。日记已经有、但还没有这一节时，接在最后一个标题那一节的末尾
//! （服务器只能按标题改，没有「追加到文件末尾」）；整篇连一个标题都没有就不动它、说明原因。

use super::{format, ObsidianError, ObsidianService, PatchOp};

pub const DAILY_HEADING: &str = "CoursePilot 学习记录";
pub const DEFAULT_DAILY_TEMPLATE: &str = "{date}.md";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LectureWatched {
    pub video_id: String,
    pub title: String,
    pub course: String,
    pub watched_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DayLog {
    pub watched_ms: i64,
    pub lectures: Vec<LectureWatched>,
    pub reviews: i64,
    pub good_reviews: i64,
}

fn minutes(ms: i64) -> i64 {
    (ms as f64 / 60_000.0).round() as i64
}

/// 这一节的正文；这天什么都没学时返回 None（不往日记里写一句「今天没学」）。
pub fn day_body(log: &DayLog) -> Option<String> {
    if log.watched_ms < 60_000 && log.reviews == 0 {
        return None;
    }
    let mut lines = Vec::new();
    if log.watched_ms >= 60_000 {
        let lectures: Vec<String> = log
            .lectures
            .iter()
            .map(|lecture| {
                format!(
                    "  - [{}]({}) · {} · {} 分钟",
                    lecture.title.replace(['[', ']'], " "),
                    crate::deep_link::open_url(&lecture.video_id, 0),
                    lecture.course,
                    minutes(lecture.watched_ms).max(1)
                )
            })
            .collect();
        lines.push(format!("- 看课 {} 分钟", minutes(log.watched_ms)));
        lines.extend(lectures);
    }
    if log.reviews > 0 {
        let rate = (log.good_reviews as f64 / log.reviews as f64 * 100.0).round() as i64;
        lines.push(format!(
            "- 复习 {} 张，记得 {} 张（{rate}%）",
            log.reviews, log.good_reviews
        ));
    }
    Some(lines.join("\n"))
}

#[derive(Debug, serde::Serialize, PartialEq, Eq)]
pub struct DailyWriteResult {
    pub path: String,
    /// false = 这天没学什么，没有写。
    pub written: bool,
}

/// 写进日记：没有就新建一篇只有这一节的；有这一节就替换；没有就接在最后一个标题那节末尾。
pub async fn write_day(
    service: &dyn ObsidianService,
    path: &str,
    body: &str,
) -> Result<(), ObsidianError> {
    match service.read(path).await {
        Err(ObsidianError::NotFound(_)) => {
            service
                .create(path, &format!("## {DAILY_HEADING}\n\n{body}\n"))
                .await
        }
        Ok(doc) => {
            if format::extract_section(&doc.content, DAILY_HEADING).is_ok() {
                return service
                    .update_section(path, DAILY_HEADING, PatchOp::Replace, body)
                    .await;
            }
            let last = last_heading(&doc.content).ok_or_else(|| {
                ObsidianError::Message(format!(
                    "《{path}》里一个标题都没有，没法把学习记录接进去。给日记加个标题（比如「## 今天」）再试"
                ))
            })?;
            service
                .update_section(
                    path,
                    &last,
                    PatchOp::Append,
                    &format!("## {DAILY_HEADING}\n\n{body}"),
                )
                .await
        }
        Err(error) => Err(error),
    }
}

/// 文档里最后一个标题（代码块里的不算）。
fn last_heading(content: &str) -> Option<String> {
    let mut in_fence = false;
    let mut last = None;
    for line in content.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let hashes = trimmed.chars().take_while(|c| *c == '#').count();
        if (1..=6).contains(&hashes) && trimmed[hashes..].starts_with([' ', '\t']) {
            last = Some(
                trimmed[hashes..]
                    .trim()
                    .trim_end_matches('#')
                    .trim()
                    .to_string(),
            );
        }
    }
    last
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::obsidian::memory::MemoryVault;

    fn log() -> DayLog {
        DayLog {
            watched_ms: 46 * 60_000,
            lectures: vec![LectureWatched {
                video_id: "v1".into(),
                title: "03 梯度下降".into(),
                course: "机器学习".into(),
                watched_ms: 30 * 60_000,
            }],
            reviews: 34,
            good_reviews: 28,
        }
    }

    #[test]
    fn body_lists_time_lectures_and_reviews() {
        let body = day_body(&log()).unwrap();
        assert_eq!(
            body,
            "- 看课 46 分钟\n  - [03 梯度下降](coursepilot://open?video=v1&t=0) · 机器学习 · 30 分钟\n\
             - 复习 34 张，记得 28 张（82%）"
        );
        assert!(day_body(&DayLog::default()).is_none());
    }

    #[tokio::test]
    async fn creates_replaces_and_appends_without_touching_the_rest() {
        let vault = MemoryVault::default();
        write_day(&vault, "2026-12-04.md", "- 第一版")
            .await
            .unwrap();
        write_day(&vault, "2026-12-04.md", "- 第二版")
            .await
            .unwrap();
        let note = vault.get("2026-12-04.md").unwrap();
        assert!(note.starts_with("## CoursePilot 学习记录"));
        assert!(note.trim_end().ends_with("- 第二版"));
        assert!(!note.contains("第一版"));

        let existing =
            MemoryVault::with(&[("d.md", "# 12 月 4 日\n今天的计划\n\n## 读书\n读了两章")]);
        write_day(&existing, "d.md", "- 看课 10 分钟")
            .await
            .unwrap();
        let note = existing.get("d.md").unwrap();
        assert!(note.starts_with("# 12 月 4 日\n今天的计划\n\n## 读书\n读了两章"));
        assert!(note.contains("## CoursePilot 学习记录\n\n- 看课 10 分钟"));
        // 再写一次只替换这一节。
        write_day(&existing, "d.md", "- 看课 20 分钟")
            .await
            .unwrap();
        let again = existing.get("d.md").unwrap();
        assert!(again.contains("- 看课 20 分钟"));
        assert!(!again.contains("- 看课 10 分钟"));
        assert!(again.contains("读了两章"));

        let bare = MemoryVault::with(&[("b.md", "没有标题的日记")]);
        assert!(write_day(&bare, "b.md", "- x").await.is_err());
        assert_eq!(bare.get("b.md").as_deref(), Some("没有标题的日记"));
    }
}
