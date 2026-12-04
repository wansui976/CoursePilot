//! 把课程内容写进 Obsidian：一讲的笔记（「发送到 Obsidian」）。
//!
//! 写进去的笔记分两块：开头的 frontmatter（课程、讲次、来源、回到这一讲的链接、标签），
//! 和一节「# 课堂笔记（CoursePilot）」。再发一次只替换这一节，用户在 Obsidian 里
//! 自己加在别处的内容（别的标题下）原样保留。

use super::{format, ObsidianError, ObsidianService, PatchOp, WRITE_MAX_BYTES};

/// CoursePilot 管的那一节的标题。再发送时按它找到要替换的范围。
pub const NOTES_HEADING: &str = "课堂笔记（CoursePilot）";

pub struct LectureMeta<'a> {
    pub video_id: &'a str,
    pub course: &'a str,
    pub lecture: &'a str,
    pub source: Option<&'a str>,
}

#[derive(Debug, serde::Serialize, PartialEq, Eq)]
pub struct SendResult {
    pub path: String,
    /// true = 新建了这篇；false = 更新了已有笔记里 CoursePilot 那一节。
    pub created: bool,
    /// 图片太大没带上（正文超过单次写入上限时去掉了内嵌图片）。
    pub images_dropped: bool,
}

/// YAML 里的字符串一律加双引号并转义，标题里有冒号、引号都不会把 frontmatter 写坏。
fn yaml_string(value: &str) -> String {
    let escaped = value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', " ");
    format!("\"{escaped}\"")
}

pub fn frontmatter(meta: &LectureMeta) -> String {
    let mut lines = vec![
        "---".to_string(),
        format!("course: {}", yaml_string(meta.course)),
        format!("lecture: {}", yaml_string(meta.lecture)),
    ];
    if let Some(source) = meta.source.filter(|value| !value.trim().is_empty()) {
        lines.push(format!("source: {}", yaml_string(source)));
    }
    lines.push(format!(
        "coursepilot: {}",
        yaml_string(&crate::deep_link::open_url(meta.video_id, 0))
    ));
    lines.push("tags: [coursepilot]".into());
    lines.push("---".into());
    lines.join("\n")
}

/// 笔记正文放进「# 课堂笔记」一节：笔记里自己的标题全部降一级（# → ##），
/// 这样它们都落在这一节里面，再发送时整节替换不会漏掉、也不会多删。
pub fn section_body(markdown: &str) -> String {
    let mut in_fence = false;
    markdown
        .trim()
        .lines()
        .map(|line| {
            let trimmed = line.trim_start();
            if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
                in_fence = !in_fence;
                return line.to_string();
            }
            if in_fence {
                return line.to_string();
            }
            let hashes = trimmed.chars().take_while(|c| *c == '#').count();
            let is_heading =
                (1..=6).contains(&hashes) && trimmed[hashes..].starts_with([' ', '\t']);
            if is_heading && hashes < 6 {
                format!("#{trimmed}")
            } else {
                line.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 去掉内嵌的 data: 图片（太大写不进去时的退路），换成一句说明。
pub fn drop_inline_images(markdown: &str, placeholder: &str) -> (String, bool) {
    let mut out = String::with_capacity(markdown.len());
    let mut rest = markdown;
    let mut dropped = false;
    while let Some(start) = rest.find("![") {
        let Some(open) = rest[start..].find("](data:") else {
            break;
        };
        let open = start + open;
        let Some(close) = rest[open..].find(')') else {
            break;
        };
        out.push_str(&rest[..start]);
        out.push_str(placeholder);
        rest = &rest[open + close + 1..];
        dropped = true;
    }
    out.push_str(rest);
    (out, dropped)
}

/// 发送一讲笔记：没有就新建（frontmatter + 这一节），有就只替换这一节。
/// `markdown` 已经内嵌了图片、时间戳已是 coursepilot:// 链接。
pub async fn send_notes(
    service: &dyn ObsidianService,
    path: &str,
    meta: &LectureMeta<'_>,
    markdown: &str,
) -> Result<SendResult, ObsidianError> {
    let mut body = section_body(markdown);
    let mut images_dropped = false;
    if body.len() + 1024 > WRITE_MAX_BYTES {
        let (stripped, dropped) =
            drop_inline_images(&body, "（图片太大没有带上，请在 CoursePilot 里看）");
        body = stripped;
        images_dropped = dropped;
    }
    if body.len() + 1024 > WRITE_MAX_BYTES {
        return Err(ObsidianError::Message(format!(
            "这一讲的笔记有 {} KB，超过单次写入 {} KB 的上限",
            body.len() / 1024,
            WRITE_MAX_BYTES / 1024
        )));
    }
    let created = upsert_managed(service, path, &frontmatter(meta), NOTES_HEADING, &body).await?;
    Ok(SendResult {
        path: path.to_string(),
        created,
        images_dropped,
    })
}

/// 写一篇「CoursePilot 管一节」的笔记：不存在就新建（frontmatter + 这一节），存在就只替换这一节。
/// 找不到这一节时不覆盖（那篇可能是用户自己的笔记，恰好同名）。返回是否新建。
pub async fn upsert_managed(
    service: &dyn ObsidianService,
    path: &str,
    frontmatter: &str,
    heading: &str,
    body: &str,
) -> Result<bool, ObsidianError> {
    match service.read(path).await {
        Err(ObsidianError::NotFound(_)) => {
            let document = format!("{frontmatter}\n\n# {heading}\n\n{body}\n");
            service.create(path, &document).await?;
            Ok(true)
        }
        Ok(doc) => {
            format::extract_section(&doc.content, heading).map_err(|_| {
                ObsidianError::Message(format!(
                    "《{path}》里找不到「# {heading}」这一节，没有覆盖。把这个标题加回去再发送，\
                     或者在设置里换一个笔记路径"
                ))
            })?;
            service
                .update_section(path, heading, PatchOp::Replace, body)
                .await?;
            Ok(false)
        }
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::obsidian::memory::MemoryVault;

    fn meta() -> LectureMeta<'static> {
        LectureMeta {
            video_id: "v1",
            course: "线性代数",
            lecture: "03 特征值: \"直觉\"",
            source: Some("https://www.bilibili.com/video/BV1"),
        }
    }

    #[test]
    fn frontmatter_quotes_everything() {
        let fm = frontmatter(&meta());
        assert!(fm.starts_with("---\ncourse: \"线性代数\"\n"));
        assert!(fm.contains("lecture: \"03 特征值: \\\"直觉\\\"\""));
        assert!(fm.contains("coursepilot: \"coursepilot://open?video=v1&t=0\""));
        assert!(fm.ends_with("tags: [coursepilot]\n---"));
    }

    #[test]
    fn note_headings_move_under_the_managed_section() {
        let body = section_body("# 标题\n## 小节\n```\n# 代码注释\n```\n正文");
        assert_eq!(body, "## 标题\n### 小节\n```\n# 代码注释\n```\n正文");
    }

    #[test]
    fn oversized_images_are_dropped() {
        let (out, dropped) = drop_inline_images("前![图](data:image/png;base64,AAAA)后", "[图]");
        assert_eq!(out, "前[图]后");
        assert!(dropped);
    }

    #[tokio::test]
    async fn first_send_creates_and_later_sends_only_replace_our_section() {
        let vault = MemoryVault::default();
        let path = "CoursePilot/线性代数/03 特征值.md";
        let first = send_notes(
            &vault,
            path,
            &meta(),
            "## 定义\n- 旧 [00:10](coursepilot://x)",
        )
        .await
        .unwrap();
        assert!(first.created);
        let created = vault.get(path).unwrap();
        assert!(created.starts_with("---\ncourse:"));
        assert!(created.contains("# 课堂笔记（CoursePilot）\n\n### 定义"));

        // 用户在 Obsidian 里自己加了一节。
        vault.set(path, &format!("{created}\n# 我的补充\n自己写的"));
        let second = send_notes(&vault, path, &meta(), "## 定义\n- 新")
            .await
            .unwrap();
        assert!(!second.created);
        let updated = vault.get(path).unwrap();
        assert!(updated.contains("### 定义\n- 新"));
        assert!(!updated.contains("- 旧"));
        assert!(updated.contains("# 我的补充\n自己写的"));
        assert!(updated.starts_with("---\ncourse:"));
    }

    #[tokio::test]
    async fn refuses_to_touch_a_note_without_our_section() {
        let vault = MemoryVault::with(&[("a.md", "# 别人的笔记\n内容")]);
        let error = send_notes(&vault, "a.md", &meta(), "正文")
            .await
            .unwrap_err();
        assert!(error.to_string().contains("找不到"), "{error}");
        assert_eq!(vault.get("a.md").as_deref(), Some("# 别人的笔记\n内容"));
    }
}
