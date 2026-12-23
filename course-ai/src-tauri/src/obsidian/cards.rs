//! 复习卡和 Obsidian 互通。
//!
//! 导入：认 Obsidian Spaced Repetition 插件的写法——单行 `问题::答案`、`问题:::答案`（正反两张）、
//! 多行 `问题\n?\n答案`（问题和答案之间单独一行 `?`，答案到空行为止）。代码块里的不算。
//! 导出：错题本按课程分组写成一篇，每题带答案、错了几次、回看视频那一秒的链接。

use crate::commands::study_marks::MistakeCard;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Flashcard {
    pub front: String,
    pub back: String,
}

/// 去掉行首的列表符号、引用符号：`- 问题::答案` 也认。
fn strip_marker(line: &str) -> &str {
    let line = line.trim();
    let line = line.strip_prefix("> ").unwrap_or(line);
    for marker in ["- ", "* ", "+ "] {
        if let Some(rest) = line.strip_prefix(marker) {
            return rest.trim();
        }
    }
    line
}

fn card(front: &str, back: &str) -> Option<Flashcard> {
    let front = front.trim().trim_end_matches("#flashcard").trim();
    let back = back.trim();
    (!front.is_empty() && !back.is_empty()).then(|| Flashcard {
        front: front.to_string(),
        back: back.to_string(),
    })
}

pub fn parse_flashcards(markdown: &str) -> Vec<Flashcard> {
    let lines: Vec<&str> = markdown.lines().collect();
    let mut out = Vec::new();
    let mut in_fence = false;
    let mut i = 0;
    while i < lines.len() {
        let raw = lines[i];
        let trimmed = raw.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            i += 1;
            continue;
        }
        if in_fence {
            i += 1;
            continue;
        }
        let line = strip_marker(raw);
        if let Some((front, back)) = line.split_once(":::") {
            out.extend(card(front, back));
            out.extend(card(back, front));
        } else if let Some((front, back)) = line.split_once("::") {
            // 不把 Markdown 链接、时间戳里的冒号当分隔：两边都得有字。
            out.extend(card(front, back));
        } else if i + 1 < lines.len() && lines[i + 1].trim() == "?" && !line.is_empty() {
            let front = line.trim_start_matches('#').trim();
            let mut answer = Vec::new();
            let mut j = i + 2;
            while j < lines.len() && !lines[j].trim().is_empty() {
                answer.push(lines[j].trim());
                j += 1;
            }
            out.extend(card(front, &answer.join("\n")));
            i = j;
            continue;
        }
        i += 1;
    }
    // 同一篇里重复写的只留一张。
    let mut seen = std::collections::HashSet::new();
    out.retain(|card| seen.insert(card.front.clone()));
    out
}

fn clock(ms: i64) -> String {
    // 文字教材的位置是页码（见 pipeline::document）。
    if let Some(label) = crate::pipeline::document::page_label(ms) {
        return label;
    }
    let total = ms.max(0) / 1000;
    let (h, m, s) = (total / 3600, (total % 3600) / 60, total % 60);
    if h > 0 {
        format!("{h:02}:{m:02}:{s:02}")
    } else {
        format!("{m:02}:{s:02}")
    }
}

/// 错题本那一节：按课程分组（课程名由调用方查好给进来），每题一条。
/// 题面写成 `题面::答案`，装了 Spaced Repetition 插件的话在 Obsidian 里也能刷。
pub fn mistakes_body(
    cards: &[MistakeCard],
    course_name: &dyn Fn(Option<&str>) -> String,
) -> String {
    let mut groups: Vec<(String, Vec<&MistakeCard>)> = Vec::new();
    for card in cards {
        let name = course_name(card.course_id.as_deref());
        match groups.iter_mut().find(|(known, _)| *known == name) {
            Some((_, list)) => list.push(card),
            None => groups.push((name, vec![card])),
        }
    }
    let mut parts = vec![format!(
        "共 {} 道还没过关的题（连续答对 3 次才会离开错题本）。",
        cards.len()
    )];
    for (name, list) in groups {
        let mut lines = vec![format!("## {name}")];
        for card in list {
            let front = card.front.replace('\n', " ");
            let back = card.back.replace('\n', " ");
            let mut meta = vec![format!("错了 {} 次", card.lapses.max(1))];
            if let (Some(video), Some(ms)) = (card.video_id.as_deref(), card.source_ms) {
                meta.push(format!(
                    "[回看 {}]({})",
                    clock(ms),
                    crate::deep_link::open_url(video, ms)
                ));
            }
            lines.push(format!("- {front}::{back}\n  {}", meta.join(" · ")));
        }
        parts.push(lines.join("\n"));
    }
    parts.join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_spaced_repetition_flashcards() {
        let md = "# 线代\n- 特征值的定义::满足 Av=λv 的 λ\n正交:::转置等于逆\n\n\
                  什么是对角化？ #flashcard\n?\n写成 PDP⁻¹\n且 D 是对角阵\n\n\
                  ```\n代码::不算\n```\n普通一行没有分隔\n- 特征值的定义::重复的一条";
        let cards = parse_flashcards(md);
        let fronts: Vec<&str> = cards.iter().map(|c| c.front.as_str()).collect();
        assert_eq!(
            fronts,
            vec!["特征值的定义", "正交", "转置等于逆", "什么是对角化？"]
        );
        assert_eq!(cards[0].back, "满足 Av=λv 的 λ");
        assert_eq!(cards[3].back, "写成 PDP⁻¹\n且 D 是对角阵");
    }

    #[test]
    fn ignores_empty_sides() {
        assert!(parse_flashcards("::答案\n问题::\n").is_empty());
    }

    #[test]
    fn mistakes_are_grouped_by_course_with_links_back() {
        let cards = vec![
            MistakeCard {
                card_id: "1".into(),
                video_id: Some("v1".into()),
                course_id: Some("c1".into()),
                front: "学习率太大会怎样".into(),
                back: "震荡".into(),
                source_ms: Some(430_000),
                lapses: 2,
                streak: 0,
                needs_variant: false,
                can_variant: false,
                question_type: None,
                options: None,
                correct_options: None,
            },
            MistakeCard {
                card_id: "2".into(),
                video_id: None,
                course_id: Some("c2".into()),
                front: "SVD 是什么".into(),
                back: "奇异值分解".into(),
                source_ms: None,
                lapses: 0,
                streak: 1,
                needs_variant: false,
                can_variant: false,
                question_type: None,
                options: None,
                correct_options: None,
            },
        ];
        let body = mistakes_body(&cards, &|id| match id {
            Some("c1") => "机器学习".into(),
            _ => "线代".into(),
        });
        assert!(body.starts_with("共 2 道"));
        assert!(body.contains("## 机器学习\n- 学习率太大会怎样::震荡\n  错了 2 次 · [回看 07:10](coursepilot://open?video=v1&t=430)"));
        assert!(body.contains("## 线代\n- SVD 是什么::奇异值分解\n  错了 1 次"));
    }
}
