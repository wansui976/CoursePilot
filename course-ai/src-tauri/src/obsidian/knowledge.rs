//! 课程知识点写进 Obsidian：每个知识点一篇，互相 `[[双链]]`，并链回各讲笔记和视频那一秒；
//! 再加一篇「知识地图」按主题列出全部知识点。在 Obsidian 的关系图里能直接看到整门课的结构。
//!
//! 知识点之间的「相关」由两条规则推出来：同一个主题下的，和在同一讲里都讲到的。
//! 每篇只管「# 知识点（CoursePilot）」那一节，再导出时只替换这一节（见 [`super::export::upsert_managed`]）。

use super::export::upsert_managed;
use super::{format, ObsidianError, ObsidianService};
use crate::pipeline::concepts::{CourseConcept, CourseKnowledge};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const CONCEPT_HEADING: &str = "知识点（CoursePilot）";
pub const MAP_HEADING: &str = "知识地图（CoursePilot）";
/// 每篇最多列这么多相关知识点：再多关系图就成一团了。
const MAX_RELATED: usize = 8;

#[derive(Debug, Default, serde::Serialize, PartialEq, Eq)]
pub struct KnowledgeExportResult {
    /// 知识点笔记所在的目录（vault 相对路径）。
    pub dir: String,
    pub map_path: String,
    pub created: usize,
    pub updated: usize,
    /// 没写成的：知识点名 + 原因（比如同名笔记不是 CoursePilot 建的）。
    pub failed: Vec<(String, String)>,
}

/// 双链目标：vault 相对路径去掉 .md。
fn link_target(path: &str) -> &str {
    path.strip_suffix(".md").unwrap_or(path)
}

fn wikilink(path: &str, label: &str) -> String {
    format!(
        "[[{}|{}]]",
        link_target(path),
        label.replace(['[', ']', '|'], " ")
    )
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

/// 每个知识点的笔记路径（同名的加序号区分）。
pub fn concept_paths(knowledge: &CourseKnowledge, dir: &str) -> BTreeMap<String, String> {
    let mut used: HashSet<String> = HashSet::new();
    let mut out = BTreeMap::new();
    for concept in knowledge.groups.iter().flat_map(|group| &group.concepts) {
        let base = format::path_segment(&concept.name);
        let base = if base.is_empty() {
            "知识点".to_string()
        } else {
            base
        };
        let mut name = base.clone();
        let mut n = 2;
        while !used.insert(name.to_lowercase()) {
            name = format!("{base} ({n})");
            n += 1;
        }
        out.insert(concept.id.clone(), format!("{dir}/{name}.md"));
    }
    out
}

/// 相关知识点：先同主题的，再同一讲里出现过的；按出现先后，去重，最多 [`MAX_RELATED`] 个。
pub fn related_ids(knowledge: &CourseKnowledge, concept_id: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |id: &str, out: &mut Vec<String>| {
        if id != concept_id && !out.iter().any(|known| known == id) && out.len() < MAX_RELATED {
            out.push(id.to_string());
        }
    };
    for group in &knowledge.groups {
        if group.concepts.iter().any(|c| c.id == concept_id) {
            for other in &group.concepts {
                push(&other.id, &mut out);
            }
        }
    }
    let all: Vec<&CourseConcept> = knowledge.groups.iter().flat_map(|g| &g.concepts).collect();
    let videos: HashSet<&str> = all
        .iter()
        .find(|c| c.id == concept_id)
        .map(|c| c.occurrences.iter().map(|o| o.video_id.as_str()).collect())
        .unwrap_or_default();
    for other in &all {
        if other
            .occurrences
            .iter()
            .any(|o| videos.contains(o.video_id.as_str()))
        {
            push(&other.id, &mut out);
        }
    }
    out
}

/// 一个知识点那一节的正文。`lecture_path` 给出某一讲笔记的路径（链回各讲）。
pub fn concept_body(
    knowledge: &CourseKnowledge,
    concept: &CourseConcept,
    paths: &BTreeMap<String, String>,
    lecture_path: &(dyn Fn(&str) -> String + Send + Sync),
) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(summary) = concept.summary.as_deref().filter(|s| !s.trim().is_empty()) {
        parts.push(summary.trim().to_string());
    }
    if let Some(explanation) = concept
        .explanation
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        parts.push(explanation.trim().to_string());
    }
    if !concept.occurrences.is_empty() {
        let mut lines = vec!["## 出现在".to_string()];
        for occurrence in &concept.occurrences {
            let lecture = crate::export::display_title(&occurrence.video_title);
            lines.push(format!(
                "- {} · [{}]({})",
                wikilink(&lecture_path(&lecture), &lecture),
                clock(occurrence.start_ms),
                crate::deep_link::open_url(&occurrence.video_id, occurrence.start_ms)
            ));
        }
        parts.push(lines.join("\n"));
    }
    let names: HashMap<&str, &str> = knowledge
        .groups
        .iter()
        .flat_map(|g| &g.concepts)
        .map(|c| (c.id.as_str(), c.name.as_str()))
        .collect();
    let related: Vec<String> = related_ids(knowledge, &concept.id)
        .iter()
        .filter_map(|id| {
            Some(format!(
                "- {}",
                wikilink(paths.get(id)?, names.get(id.as_str())?)
            ))
        })
        .collect();
    if !related.is_empty() {
        parts.push(format!("## 相关知识点\n{}", related.join("\n")));
    }
    parts.join("\n\n")
}

/// 「知识地图」那一节：课程总览 + 每个主题下的知识点（带一句话说明）。
pub fn map_body(knowledge: &CourseKnowledge, paths: &BTreeMap<String, String>) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(overview) = knowledge
        .overview
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        parts.push(overview.trim().to_string());
    }
    for group in &knowledge.groups {
        let mut lines = vec![format!("## {}", group.title.trim())];
        if let Some(summary) = group.summary.as_deref().filter(|s| !s.trim().is_empty()) {
            lines.push(summary.trim().to_string());
            lines.push(String::new());
        }
        for concept in &group.concepts {
            let Some(path) = paths.get(&concept.id) else {
                continue;
            };
            let summary = concept
                .summary
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| format!(" — {s}"))
                .unwrap_or_default();
            lines.push(format!("- {}{summary}", wikilink(path, &concept.name)));
        }
        parts.push(lines.join("\n"));
    }
    parts.join("\n\n")
}

fn yaml_string(text: &str) -> String {
    format!("\"{}\"", text.replace('\\', "\\\\").replace('"', "\\\""))
}

fn frontmatter(course: &str, kind: &str) -> String {
    frontmatter_with_aliases(course, kind, &[])
}

/// 知识点的其他说法写进 Obsidian 认的 `aliases`：在库里写 [[GD]] 也能链到「梯度下降」那篇。
/// 只在新建时写（再导出只换我们管的那一节，不动用户改过的属性）。
fn frontmatter_with_aliases(course: &str, kind: &str, aliases: &[String]) -> String {
    let mut lines = vec![
        "---".to_string(),
        format!("course: {}", yaml_string(course)),
        format!("tags: [coursepilot, {kind}]"),
    ];
    if !aliases.is_empty() {
        let list: Vec<String> = aliases.iter().map(|alias| yaml_string(alias)).collect();
        lines.push(format!("aliases: [{}]", list.join(", ")));
    }
    lines.push("---".to_string());
    lines.join("\n")
}

/// 整门课导出：先写每个知识点，再写知识地图。单篇失败不影响别的，最后一起报。
pub async fn export_knowledge(
    service: &dyn ObsidianService,
    course: &str,
    knowledge: &CourseKnowledge,
    dir: &str,
    lecture_path: &(dyn Fn(&str) -> String + Send + Sync),
) -> Result<KnowledgeExportResult, ObsidianError> {
    let concepts: Vec<&CourseConcept> = knowledge.groups.iter().flat_map(|g| &g.concepts).collect();
    if concepts.is_empty() {
        return Err(ObsidianError::Message(
            "这门课还没有知识点。先在课程知识页「分析」一遍再导出".into(),
        ));
    }
    let paths = concept_paths(knowledge, dir);
    let map_path = format!("{dir}/{} 知识地图.md", format::path_segment(course));
    let mut result = KnowledgeExportResult {
        dir: dir.to_string(),
        map_path: map_path.clone(),
        ..Default::default()
    };
    for concept in concepts {
        let Some(path) = paths.get(&concept.id) else {
            continue;
        };
        let body = concept_body(knowledge, concept, &paths, lecture_path);
        let concept_frontmatter = frontmatter_with_aliases(course, "知识点", &concept.aliases);
        match upsert_managed(service, path, &concept_frontmatter, CONCEPT_HEADING, &body).await {
            Ok(true) => result.created += 1,
            Ok(false) => result.updated += 1,
            Err(error) => result
                .failed
                .push((concept.name.clone(), error.to_string())),
        }
    }
    let body = map_body(knowledge, &paths);
    match upsert_managed(
        service,
        &map_path,
        &frontmatter(course, "知识地图"),
        MAP_HEADING,
        &body,
    )
    .await
    {
        Ok(true) => result.created += 1,
        Ok(false) => result.updated += 1,
        Err(error) => result.failed.push(("知识地图".into(), error.to_string())),
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::obsidian::memory::MemoryVault;
    use crate::pipeline::concepts::{ConceptOccurrence, CourseKnowledgeGroup};

    fn concept(id: &str, name: &str, videos: &[(&str, i64)]) -> CourseConcept {
        CourseConcept {
            id: id.into(),
            name: name.into(),
            aliases: Vec::new(),
            summary: Some(format!("{name}的一句话")),
            explanation: None,
            occurrences: videos
                .iter()
                .map(|(video, ms)| ConceptOccurrence {
                    video_id: video.to_string(),
                    video_title: format!("{video}.mp4"),
                    start_ms: *ms,
                    end_ms: None,
                    excerpt: None,
                })
                .collect(),
        }
    }

    fn knowledge() -> CourseKnowledge {
        CourseKnowledge {
            overview: Some("整门课讲线性变换".into()),
            groups: vec![
                CourseKnowledgeGroup {
                    title: "特征".into(),
                    summary: None,
                    concepts: vec![
                        concept("a", "特征值", &[("v1", 750_000)]),
                        concept("b", "特征向量", &[("v1", 800_000)]),
                    ],
                },
                CourseKnowledgeGroup {
                    title: "分解".into(),
                    summary: Some("把矩阵拆开".into()),
                    concepts: vec![
                        concept("c", "对角化", &[("v1", 900_000)]),
                        concept("d", "SVD", &[("v2", 0)]),
                    ],
                },
            ],
            generated_at: None,
            covered_videos: 2,
            total_videos: 2,
            stale: false,
            route: Default::default(),
        }
    }

    #[test]
    fn related_points_come_from_the_same_topic_then_the_same_lecture() {
        let k = knowledge();
        assert_eq!(related_ids(&k, "a"), vec!["b", "c"]);
        assert_eq!(related_ids(&k, "d"), vec!["c"]);
    }

    #[tokio::test]
    async fn exports_linked_notes_and_a_map_and_reexports_in_place() {
        let vault = MemoryVault::default();
        let k = knowledge();
        let lecture = |title: &str| format!("CoursePilot/线代/{title}.md");
        let result = export_knowledge(&vault, "线代", &k, "CoursePilot/线代/知识点", &lecture)
            .await
            .unwrap();
        assert_eq!((result.created, result.updated), (5, 0));
        assert!(result.failed.is_empty());

        let note = vault.get("CoursePilot/线代/知识点/特征值.md").unwrap();
        assert!(note.contains("tags: [coursepilot, 知识点]"));
        assert!(note
            .contains("- [[CoursePilot/线代/v1|v1]] · [12:30](coursepilot://open?video=v1&t=750)"));
        assert!(note.contains("- [[CoursePilot/线代/知识点/特征向量|特征向量]]"));
        let map = vault
            .get("CoursePilot/线代/知识点/线代 知识地图.md")
            .unwrap();
        assert!(map.contains(
            "## 分解\n把矩阵拆开\n\n- [[CoursePilot/线代/知识点/对角化|对角化]] — 对角化的一句话"
        ));

        // 用户在知识点笔记里自己记了一节；再导出只更新 CoursePilot 那一节。
        vault.set(
            "CoursePilot/线代/知识点/特征值.md",
            &format!("{note}\n# 我的理解\n像拉伸"),
        );
        let again = export_knowledge(&vault, "线代", &k, "CoursePilot/线代/知识点", &lecture)
            .await
            .unwrap();
        assert_eq!((again.created, again.updated), (0, 5));
        assert!(vault
            .get("CoursePilot/线代/知识点/特征值.md")
            .unwrap()
            .contains("# 我的理解\n像拉伸"));
    }

    #[tokio::test]
    async fn a_same_named_user_note_is_left_alone_and_reported() {
        let vault = MemoryVault::with(&[("K/特征值.md", "用户自己的")]);
        let k = knowledge();
        let result = export_knowledge(&vault, "线代", &k, "K", &|t: &str| format!("L/{t}.md"))
            .await
            .unwrap();
        assert_eq!(result.failed.len(), 1);
        assert_eq!(result.failed[0].0, "特征值");
        assert_eq!(vault.get("K/特征值.md").as_deref(), Some("用户自己的"));
    }
}
