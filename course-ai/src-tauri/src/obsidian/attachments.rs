//! 图片和课件页作为附件写进 vault。
//!
//! MCP 只能写文本、一次 64 KB，图片内嵌成 data: 很快就超限。设置里填了 vault 在本机的文件夹时，
//! 图片直接写成文件放进附件目录（`<附件目录>/<视频 id>/…`），笔记里用 Obsidian 的 `![[…]]` 嵌入；
//! 每讲的课件页也一页一张带过去，旁边一个跳回那一秒的链接。没填文件夹就照旧内嵌（太大时省略）。

use std::path::{Component, Path, PathBuf};

/// 附件目录的默认值（vault 内的相对路径）。
pub const DEFAULT_ATTACHMENT_DIR: &str = "附件/CoursePilot";

/// vault 里的一个相对路径落到本机哪个文件：不许绝对路径、`..`，vault 文件夹得真的存在。
pub fn vault_file(vault_dir: &str, relative: &str) -> Result<PathBuf, String> {
    let root = Path::new(vault_dir.trim());
    if vault_dir.trim().is_empty() || !root.is_dir() {
        return Err("设置里的 vault 文件夹不存在".into());
    }
    let rel = Path::new(relative);
    if rel.is_absolute() || rel.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(format!("附件路径不对：{relative}"));
    }
    Ok(root.join(rel))
}

/// 写一个附件（父目录不存在就建）。
pub async fn write_attachment(vault_dir: &str, relative: &str, bytes: &[u8]) -> Result<(), String> {
    let path = vault_file(vault_dir, relative)?;
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("建附件目录失败：{e}"))?;
    }
    tokio::fs::write(&path, bytes)
        .await
        .map_err(|e| format!("写附件失败：{e}"))
}

/// 附件目录（vault 相对、去掉首尾斜杠）下这一讲的子目录。
pub fn lecture_dir(attachment_dir: &str, video_id: &str) -> String {
    let base = attachment_dir.trim().trim_matches('/');
    let base = if base.is_empty() {
        DEFAULT_ATTACHMENT_DIR
    } else {
        base
    };
    let safe_id: String = video_id
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!("{base}/{safe_id}")
}

pub fn extension_for_mime(mime: &str) -> &'static str {
    match mime {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        _ => "png",
    }
}

/// 笔记里的 `![说明](note-image:<id>)` 换成 `![[附件路径]]`。返回改好的正文和要写的附件（路径, id）。
/// 只换图片语法里的引用；其它地方出现的同样字样不动。
pub fn externalize_image_refs(
    markdown: &str,
    dir: &str,
    ext_for: impl Fn(&str) -> Option<&'static str>,
) -> (String, Vec<(String, String)>) {
    let needle = "](note-image:";
    let mut out = String::with_capacity(markdown.len());
    let mut files = Vec::new();
    let mut rest = markdown;
    while let Some(pos) = rest.find(needle) {
        let Some(open) = rest[..pos].rfind("![") else {
            out.push_str(&rest[..pos + needle.len()]);
            rest = &rest[pos + needle.len()..];
            continue;
        };
        let id_start = pos + needle.len();
        let Some(id_len) = rest[id_start..].find(')') else {
            break;
        };
        let id = &rest[id_start..id_start + id_len];
        match ext_for(id) {
            Some(ext) => {
                let path = format!("{dir}/{id}.{ext}");
                out.push_str(&rest[..open]);
                out.push_str(&format!("![[{path}]]"));
                files.push((path, id.to_string()));
            }
            None => out.push_str(&rest[..id_start + id_len + 1]),
        }
        rest = &rest[id_start + id_len + 1..];
    }
    out.push_str(rest);
    (out, files)
}

/// 正文里图片引用到的笔记图片 id（去重、按出现顺序）。
pub fn note_image_ids(markdown: &str) -> Vec<String> {
    let needle = "](note-image:";
    let mut ids: Vec<String> = Vec::new();
    let mut rest = markdown;
    while let Some(pos) = rest.find(needle) {
        let start = pos + needle.len();
        let Some(len) = rest[start..].find(')') else {
            break;
        };
        let id = rest[start..start + len].to_string();
        if !ids.contains(&id) {
            ids.push(id);
        }
        rest = &rest[start + len + 1..];
    }
    ids
}

/// 「课件」一小节：每页一张图 + 「第 N 页 · mm:ss」跳回链接。
/// `pages` 是 (给用户看的页码，从 1 起, 出现时刻毫秒, 附件路径)。
pub fn slides_section(pages: &[(i64, i64, String)], video_id: &str) -> String {
    let mut out = String::from("## 课件\n");
    for (page, ms, path) in pages {
        let clock = clock(*ms);
        out.push_str(&format!(
            "\n![[{path}]]\n[第 {page} 页 · {clock}]({})\n",
            crate::deep_link::open_url(video_id, *ms)
        ));
    }
    out
}

fn clock(ms: i64) -> String {
    // 文字教材的位置是页码（见 pipeline::document）。
    if let Some(label) = crate::pipeline::document::page_label(ms) {
        return label;
    }
    let total = ms.max(0) / 1000;
    let (h, m, s) = (total / 3600, total / 60 % 60, total % 60);
    if h > 0 {
        format!("{h:02}:{m:02}:{s:02}")
    } else {
        format!("{m:02}:{s:02}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_refs_become_wiki_embeds_and_unknown_ones_stay() {
        let md = "看图 ![板书](note-image:abc) 还有 ![](note-image:gone) 和 [链接](note-image:x)";
        let (out, files) = externalize_image_refs(md, "附件/CoursePilot/v1", |id| {
            (id == "abc").then_some("png")
        });
        assert_eq!(
            out,
            "看图 ![[附件/CoursePilot/v1/abc.png]] 还有 ![](note-image:gone) 和 [链接](note-image:x)"
        );
        assert_eq!(
            files,
            vec![("附件/CoursePilot/v1/abc.png".into(), "abc".into())]
        );
    }

    #[test]
    fn vault_paths_cannot_escape() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_string_lossy().to_string();
        assert!(vault_file(&root, "附件/a.png").is_ok());
        assert!(vault_file(&root, "../a.png").is_err());
        assert!(vault_file(&root, "/etc/passwd").is_err());
        assert!(vault_file("/no/such/dir", "a.png").is_err());
        assert_eq!(lecture_dir(" /附件/x/ ", "v/1"), "附件/x/v_1");
        assert_eq!(lecture_dir("", "v1"), "附件/CoursePilot/v1");
    }

    #[test]
    fn slides_section_links_back_to_each_page() {
        let s = slides_section(
            &[(1, 0, "a/1.jpg".into()), (2, 3_725_000, "a/2.jpg".into())],
            "v1",
        );
        assert!(s.starts_with("## 课件\n"));
        assert!(
            s.contains("![[a/2.jpg]]\n[第 2 页 · 01:02:05](coursepilot://open?video=v1&t=3725)")
        );
    }
}
