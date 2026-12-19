//! 笔记双向同步：「发送到 Obsidian」时记下两边的指纹；之后打开这一讲的笔记，读一下 Obsidian 那一节，
//! 改过就把它还原成本机笔记的写法交给前端，让学生看改动、拉回来或忽略。
//!
//! 还原（发送时的反操作）：去掉末尾我们接上的「课件」一小节；标题升回一级；
//! `[12:30](coursepilot://open?…)` 还原成 `[12:30]`；我们写进附件目录的 `![[…/<id>.png]]` 还原成笔记图片引用。

use super::attachments::lecture_dir;
use super::format::sha256_hex;

/// 指纹：统一换行、去掉行尾空白和首尾空行后算 sha256，Obsidian 存盘时顺手改掉的空白不算改动。
pub fn content_hash(text: &str) -> String {
    let normalized = text
        .replace("\r\n", "\n")
        .lines()
        .map(str::trim_end)
        .collect::<Vec<_>>()
        .join("\n");
    sha256_hex(normalized.trim())
}

/// Obsidian 那一节 → 本机笔记的 Markdown。
pub fn to_local_markdown(section: &str, video_id: &str, attachment_dir: &str) -> String {
    let body = strip_slides(section);
    let dir = lecture_dir(attachment_dir, video_id);
    let mut in_fence = false;
    body.lines()
        .map(|line| {
            let trimmed = line.trim_start();
            if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
                in_fence = !in_fence;
                return line.to_string();
            }
            if in_fence {
                return line.to_string();
            }
            // 发送时只把真正的标题（2–6 个 # 后面跟空格）降了一级，拉回来也只升这些：
            // `##tag`、`###` 这种不是标题的照原样，行首缩进也留着。
            let hashes = trimmed.chars().take_while(|c| *c == '#').count();
            let is_heading =
                (2..=6).contains(&hashes) && trimmed[hashes..].starts_with([' ', '\t']);
            let line = if is_heading {
                let indent = &line[..line.len() - trimmed.len()];
                format!("{indent}{}", &trimmed[1..])
            } else {
                line.to_string()
            };
            restore_images(&unlink_timestamps(&line), &dir)
        })
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

/// 我们接在末尾的「课件」一小节：从最后一个「课件」标题到结尾全是嵌图、跳回链接和空行才去掉。
/// 标题级别不固定——发送时正文标题会统一降一级（`## 课件` → `### 课件`），这里都认。
fn strip_slides(section: &str) -> String {
    let lines: Vec<&str> = section.lines().collect();
    let Some(start) = lines.iter().rposition(|line| is_slides_heading(line)) else {
        return section.to_string();
    };
    let ours = lines[start + 1..].iter().all(|l| {
        let t = l.trim();
        t.is_empty()
            || t.starts_with("![[")
            || (t.starts_with("[第 ") && t.contains("](coursepilot://"))
    });
    if ours {
        lines[..start].join("\n")
    } else {
        section.to_string()
    }
}

/// 二级及更深的「课件」标题（发送后被降级成 `###`，用户自己也可能写成别的级别）。
fn is_slides_heading(line: &str) -> bool {
    let trimmed = line.trim();
    let hashes = trimmed.chars().take_while(|c| *c == '#').count();
    (2..=6).contains(&hashes) && trimmed[hashes..].trim() == "课件"
}

/// `[label](coursepilot://open?video=…&t=…)` → `[label]`（label 是钟点时）。
fn unlink_timestamps(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(pos) = rest.find("](coursepilot://open?") {
        let Some(open) = rest[..pos].rfind('[') else {
            out.push_str(&rest[..pos + 2]);
            rest = &rest[pos + 2..];
            continue;
        };
        let label = &rest[open + 1..pos];
        let Some(close) = rest[pos..].find(')') else {
            break;
        };
        let is_clock = !label.is_empty()
            && label.chars().all(|c| c.is_ascii_digit() || c == ':')
            && label.contains(':');
        if is_clock {
            out.push_str(&rest[..open]);
            out.push_str(&format!("[{label}]"));
        } else {
            out.push_str(&rest[..pos + close + 1]);
        }
        rest = &rest[pos + close + 1..];
    }
    out.push_str(rest);
    out
}

/// `![[<附件目录>/<视频>/<id>.<ext>]]` → `![](note-image:<id>)`；课件页（slide-*）和别处的嵌入不动。
fn restore_images(line: &str, dir: &str) -> String {
    let prefix = format!("![[{dir}/");
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(pos) = rest.find(&prefix) {
        let start = pos + prefix.len();
        let Some(len) = rest[start..].find("]]") else {
            break;
        };
        let file = &rest[start..start + len];
        let id = file.rsplit_once('.').map(|(stem, _)| stem).unwrap_or(file);
        out.push_str(&rest[..pos]);
        if id.starts_with("slide-") || id.contains('/') {
            out.push_str(&rest[pos..start + len + 2]);
        } else {
            out.push_str(&format!("![](note-image:{id})"));
        }
        rest = &rest[start + len + 2..];
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_restores_headings_timestamps_and_images() {
        let section = "## 学习率\n太大会震荡 [07:10](coursepilot://open?video=v1&t=430)\n\n![[附件/CoursePilot/v1/abc.png]]\n```\n## 代码里的不动\n```\n我在 Obsidian 里加的一句\n\n## 课件\n\n![[附件/CoursePilot/v1/slide-001.jpg]]\n[第 1 页 · 00:00](coursepilot://open?video=v1&t=0)\n";
        assert_eq!(
            to_local_markdown(section, "v1", "附件/CoursePilot"),
            "# 学习率\n太大会震荡 [07:10]\n\n![](note-image:abc)\n```\n## 代码里的不动\n```\n我在 Obsidian 里加的一句"
        );
    }

    #[test]
    fn a_courseware_heading_written_by_the_user_is_kept() {
        let section = "## 课件\n我自己写的总结";
        assert_eq!(
            to_local_markdown(section, "v1", ""),
            "# 课件\n我自己写的总结"
        );
    }

    #[test]
    fn a_demoted_courseware_heading_is_still_stripped() {
        // 发送时正文标题统一降一级，我们接上的「## 课件」在 Obsidian 里是「### 课件」。
        let section = "## 学习率\n内容\n\n### 课件\n\n![[a/slide-001.jpg]]\n[第 1 页 · 00:00](coursepilot://open?video=v1&t=0)\n";
        assert_eq!(to_local_markdown(section, "v1", ""), "# 学习率\n内容");
    }

    #[test]
    fn only_real_headings_are_promoted_back() {
        // ##tag 不是标题（# 后面没空格），发送时没降级，拉回来也不能少一个 #。
        let section = "## 学习率\n##tag 和 ###问题\n  ### 缩进的标题\n####### 七个不是标题";
        assert_eq!(
            to_local_markdown(section, "v1", ""),
            "# 学习率\n##tag 和 ###问题\n  ## 缩进的标题\n####### 七个不是标题"
        );
    }

    #[test]
    fn hash_ignores_trailing_whitespace_and_crlf() {
        assert_eq!(content_hash("a  \r\nb\n\n"), content_hash("a\nb"));
        assert_ne!(content_hash("a\nb"), content_hash("a\nc"));
    }
}
