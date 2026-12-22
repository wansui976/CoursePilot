//! 知识点图谱检索（借鉴 LightRAG 的「实体 + 关系」双层检索）。
//!
//! 节点是课程知识点，出处是它们在各讲里出现的时刻；两个知识点在同一讲里相隔不到三分钟各出现
//! 一次，就算「挨着讲了一次」，次数就是边的权重。问题里点了名的知识点是入口：
//! - 点了两个以上：先找它们挨着讲的地方（关系题最该看的就是这里）；
//! - 每个点名的知识点：自己讲得最集中的两处（不同的讲优先）；
//! - 沿最强的两条边走一步：邻居知识点和它挨着讲的那一处。
//!
//! 再给模型几行「〔知识点〕」摘要：讲的是什么、常和谁一起讲，帮它把分散在各讲的片段串起来。
//! 关键词检索只看字面，问「A 和 B 有什么关系」时常常只捞到各讲各的；这里补的正是「一起讲」的证据。

use crate::db::Db;
use crate::error::AppResult;
use std::collections::{HashMap, HashSet};

/// 同一讲里相隔多久以内算「挨着讲」。
pub const CO_WINDOW_MS: i64 = 180_000;
const OWN_PER_CONCEPT: usize = 2;
const NEIGHBORS_PER_CONCEPT: usize = 2;
const BRIDGES_PER_PAIR: usize = 2;
/// 一次最多补几处片段。
pub const MAX_ANCHORS: usize = 8;
/// 问题里最多认几个知识点：点名再多也只取最先出现的几个。
const MAX_MATCHED: usize = 4;
/// 摘要里知识点讲解截多长。
const GIST_CHARS: usize = 60;

#[derive(Debug, Clone)]
pub struct ConceptNode {
    pub id: String,
    pub name: String,
    /// 其他说法（同义词、缩写、中英文名）：问题里点了这些名字也算点了这个知识点。
    pub aliases: Vec<String>,
    /// 讲解的第一句（截断），给模型知道它讲的是什么。
    pub gist: Option<String>,
    /// (视频 id, 时刻)，按时间排好。
    pub occurrences: Vec<(String, i64)>,
    /// 学它之前要先懂的知识点名（先修关系，排过才有）。
    pub prereqs: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnchorKind {
    /// 两个点名的知识点挨着讲的地方。
    Bridge,
    /// 点名的知识点自己出现的地方。
    Own,
    /// 邻居知识点和它挨着讲的地方。
    Neighbor,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Anchor {
    pub video_id: String,
    pub start_ms: i64,
    pub kind: AnchorKind,
}

#[derive(Debug, Default)]
pub struct GraphEvidence {
    pub anchors: Vec<Anchor>,
    /// 「〔知识点〕…」摘要行。
    pub notes: Vec<String>,
}

pub struct ConceptGraph {
    nodes: Vec<ConceptNode>,
    /// 每个节点的邻居：(节点下标, 挨着讲了几次)，按次数从多到少。
    adjacency: Vec<Vec<(usize, u32)>>,
}

impl ConceptGraph {
    pub fn build(nodes: Vec<ConceptNode>) -> Self {
        // 每一讲里所有出处按时间排开，滑窗数「挨着讲」的次数。
        let mut by_video: HashMap<&str, Vec<(i64, usize)>> = HashMap::new();
        for (index, node) in nodes.iter().enumerate() {
            for (video_id, start_ms) in &node.occurrences {
                by_video
                    .entry(video_id)
                    .or_default()
                    .push((*start_ms, index));
            }
        }
        let mut weights: HashMap<(usize, usize), u32> = HashMap::new();
        for occurrences in by_video.values_mut() {
            occurrences.sort_unstable();
            for (i, &(start, a)) in occurrences.iter().enumerate() {
                for &(other, b) in &occurrences[i + 1..] {
                    if other - start > CO_WINDOW_MS {
                        break;
                    }
                    if a != b {
                        *weights.entry((a.min(b), a.max(b))).or_default() += 1;
                    }
                }
            }
        }
        let mut adjacency = vec![Vec::new(); nodes.len()];
        for ((a, b), weight) in weights {
            adjacency[a].push((b, weight));
            adjacency[b].push((a, weight));
        }
        for list in &mut adjacency {
            list.sort_by(|x, y| y.1.cmp(&x.1).then(x.0.cmp(&y.0)));
        }
        Self { nodes, adjacency }
    }

    pub fn node(&self, index: usize) -> &ConceptNode {
        &self.nodes[index]
    }

    pub fn neighbors(&self, index: usize) -> &[(usize, u32)] {
        &self.adjacency[index]
    }

    /// 问题里点了名的知识点（按在问题里出现的先后）。名字至少两个字；
    /// 一个名字是另一个点名的名字的一部分时（「梯度」和「梯度下降」）只算长的那个；
    /// 「梯度下降（GD）」这种带括注的，括号前的部分也认；归并时记下的别名（「GD」「梯度下降法」）也认，
    /// 英文缩写这类短别名两个字母也算（「GD」），但要整词出现，不认长词里的一截。
    pub fn match_query(&self, query: &str) -> Vec<usize> {
        let mut found = self.match_names(query);
        found.truncate(MAX_MATCHED);
        found
    }

    /// 同 [`Self::match_query`]，不限几个（考纲一条里常常并列五六个知识点）。
    pub fn match_names(&self, query: &str) -> Vec<usize> {
        let query = query.to_lowercase();
        let mut found: Vec<(usize, usize, usize, String)> = Vec::new(); // (位置, 名字字数, 节点, 认出的名字)
        for (index, node) in self.nodes.iter().enumerate() {
            let mut names: Vec<String> = Vec::new();
            for name in std::iter::once(&node.name).chain(&node.aliases) {
                let full = name.trim().to_lowercase();
                let base = full
                    .split(['（', '('])
                    .next()
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                names.push(full);
                names.push(base);
            }
            let hit = names
                .iter()
                .filter(|name| name.chars().count() >= 2)
                .filter_map(|name| {
                    find_name(&query, name).map(|at| (at, name.chars().count(), name))
                })
                .min_by_key(|(at, len, _)| (*at, usize::MAX - len));
            if let Some((at, len, name)) = hit {
                found.push((at, len, index, name.clone()));
            }
        }
        let matched: Vec<(usize, String)> = found
            .iter()
            .map(|(_, _, index, name)| (*index, name.clone()))
            .collect();
        found.retain(|(_, _, index, own)| {
            !matched.iter().any(|(other, name)| {
                other != index && name.len() > own.len() && name.contains(own.as_str())
            })
        });
        found.sort_by_key(|(at, len, _, _)| (*at, usize::MAX - len));
        found.into_iter().map(|(_, _, index, _)| index).collect()
    }

    /// 点名的知识点该补哪几处片段、给模型哪几行摘要。
    pub fn evidence(&self, matched: &[usize]) -> GraphEvidence {
        let mut evidence = GraphEvidence::default();
        if matched.is_empty() {
            return evidence;
        }
        // 同一讲里 20 秒以内的算同一处，不重复补。
        let mut taken: HashSet<(String, i64)> = HashSet::new();
        let mut push = |anchors: &mut Vec<Anchor>, video_id: &str, start_ms: i64, kind| {
            let bucket = start_ms / 20_000;
            if taken.contains(&(video_id.to_string(), bucket))
                || taken.contains(&(video_id.to_string(), bucket - 1))
                || taken.contains(&(video_id.to_string(), bucket + 1))
            {
                return;
            }
            taken.insert((video_id.to_string(), bucket));
            anchors.push(Anchor {
                video_id: video_id.to_string(),
                start_ms,
                kind,
            });
        };

        // 关系：两两之间挨着讲的地方，越近越好。
        for (i, &a) in matched.iter().enumerate() {
            for &b in &matched[i + 1..] {
                for (video_id, start_ms) in self.bridges(a, b).into_iter().take(BRIDGES_PER_PAIR) {
                    push(
                        &mut evidence.anchors,
                        &video_id,
                        start_ms,
                        AnchorKind::Bridge,
                    );
                }
            }
        }
        // 自己：先在不同的讲里各取第一处；只在一讲里出现过的，再补一处离得够远（另一段）的。
        for &a in matched {
            let occurrences = &self.nodes[a].occurrences;
            let mut chosen: Vec<&(String, i64)> = Vec::new();
            let mut videos = HashSet::new();
            for occurrence in occurrences {
                if chosen.len() < OWN_PER_CONCEPT && videos.insert(&occurrence.0) {
                    chosen.push(occurrence);
                }
            }
            for occurrence in occurrences {
                let apart = chosen.iter().all(|(video_id, at)| {
                    *video_id != occurrence.0 || (at - occurrence.1).abs() > CO_WINDOW_MS
                });
                if chosen.len() < OWN_PER_CONCEPT && apart {
                    chosen.push(occurrence);
                }
            }
            for (video_id, start_ms) in chosen {
                push(&mut evidence.anchors, video_id, *start_ms, AnchorKind::Own);
            }
        }
        // 走一步：最强的两个邻居，取它和这个知识点挨得最近的那一处。
        let matched_set: HashSet<usize> = matched.iter().copied().collect();
        for &a in matched {
            for &(b, _) in self
                .neighbors(a)
                .iter()
                .filter(|(b, _)| !matched_set.contains(b))
                .take(NEIGHBORS_PER_CONCEPT)
            {
                if let Some((video_id, start_ms)) = self.bridges(a, b).into_iter().next() {
                    push(
                        &mut evidence.anchors,
                        &video_id,
                        start_ms,
                        AnchorKind::Neighbor,
                    );
                }
            }
        }
        evidence.anchors.truncate(MAX_ANCHORS);

        for &a in matched {
            let node = &self.nodes[a];
            let mut line = format!("〔知识点〕{}", node.name);
            if let Some(gist) = &node.gist {
                line.push_str(&format!("：{gist}"));
            }
            let together: Vec<String> = self
                .neighbors(a)
                .iter()
                .take(3)
                .map(|(b, weight)| format!("{}（{weight} 处）", self.nodes[*b].name))
                .collect();
            if !together.is_empty() {
                line.push_str(&format!("；课上常和它挨着讲的：{}", together.join("、")));
            }
            if !node.prereqs.is_empty() {
                line.push_str(&format!("；学它之前要先懂：{}", node.prereqs.join("、")));
            }
            evidence.notes.push(line);
        }
        evidence
    }

    /// a、b 在同一讲里挨着讲的地方：(视频, 两处里早的那个时刻)，按相隔从近到远，同一讲只留最近的一处。
    fn bridges(&self, a: usize, b: usize) -> Vec<(String, i64)> {
        let mut pairs: Vec<(i64, String, i64)> = Vec::new();
        for (video_a, at_a) in &self.nodes[a].occurrences {
            for (video_b, at_b) in &self.nodes[b].occurrences {
                let gap = (at_a - at_b).abs();
                if video_a == video_b && gap <= CO_WINDOW_MS {
                    pairs.push((gap, video_a.clone(), (*at_a).min(*at_b)));
                }
            }
        }
        pairs.sort_by(|x, y| x.0.cmp(&y.0).then(x.2.cmp(&y.2)));
        let mut seen = HashSet::new();
        pairs
            .into_iter()
            .filter(|(_, video_id, _)| seen.insert(video_id.clone()))
            .map(|(_, video_id, start_ms)| (video_id, start_ms))
            .collect()
    }
}

/// 名字在问题里第一次出现的位置。纯英文字母数字的名字要整词出现（「GD」不认「GDP」里的一截）。
fn find_name(query: &str, name: &str) -> Option<usize> {
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == ' ' || c == '-')
    {
        return query.find(name);
    }
    let mut from = 0;
    while let Some(offset) = query[from..].find(name) {
        let at = from + offset;
        let before = query[..at].chars().next_back();
        let after = query[at + name.len()..].chars().next();
        let boundary = |c: Option<char>| c.is_none_or(|c| !c.is_ascii_alphanumeric());
        if boundary(before) && boundary(after) {
            return Some(at);
        }
        from = at + name.len();
    }
    None
}

fn gist(explanation: Option<String>) -> Option<String> {
    let text = explanation?;
    let first = text
        .split(['。', '\n', '！', '!'])
        .map(str::trim)
        .find(|part| !part.is_empty())?;
    Some(first.chars().take(GIST_CHARS).collect())
}

/// 这些视频里出现过的知识点连同出处（只看这些视频里的出处，删掉的视频不算）。
pub async fn load_for_videos(db: &Db, video_ids: &[String]) -> AppResult<ConceptGraph> {
    if video_ids.is_empty() {
        return Ok(ConceptGraph::build(Vec::new()));
    }
    let rows: Vec<(String, String, String, Option<String>, String, i64)> = sqlx::query_as(
        "SELECT c.id, c.name, c.aliases, c.explanation, o.video_id, o.start_ms
         FROM concept_occurrences o
         JOIN concepts c ON c.id = o.concept_id
         JOIN videos v ON v.id = o.video_id AND v.deleted_at IS NULL
         WHERE o.video_id IN (SELECT value FROM json_each(?))
         ORDER BY c.id, o.video_id, o.start_ms",
    )
    .bind(serde_json::to_string(video_ids)?)
    .fetch_all(&db.pool)
    .await?;
    let mut nodes: Vec<ConceptNode> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for (id, name, aliases, explanation, video_id, start_ms) in rows {
        let at = *index.entry(id.clone()).or_insert_with(|| {
            nodes.push(ConceptNode {
                id,
                name,
                aliases: crate::pipeline::concepts::parse_aliases(&aliases),
                gist: gist(explanation),
                occurrences: Vec::new(),
                prereqs: Vec::new(),
            });
            nodes.len() - 1
        });
        nodes[at].occurrences.push((video_id, start_ms));
    }
    let ids: Vec<&String> = nodes.iter().map(|node| &node.id).collect();
    let prereqs: Vec<(String, String)> = sqlx::query_as(
        "SELECT e.concept_id, p.name FROM concept_prerequisites e
         JOIN concepts p ON p.id = e.prereq_id
         WHERE e.concept_id IN (SELECT value FROM json_each(?))
         ORDER BY e.concept_id, p.name",
    )
    .bind(serde_json::to_string(&ids)?)
    .fetch_all(&db.pool)
    .await?;
    for (concept_id, prereq) in prereqs {
        if let Some(&at) = index.get(&concept_id) {
            nodes[at].prereqs.push(prereq);
        }
    }
    for node in &mut nodes {
        node.occurrences
            .sort_by(|a, b| a.1.cmp(&b.1).then(a.0.cmp(&b.0)));
    }
    Ok(ConceptGraph::build(nodes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(id: &str, name: &str, occurrences: &[(&str, i64)]) -> ConceptNode {
        ConceptNode {
            id: id.into(),
            name: name.into(),
            aliases: Vec::new(),
            gist: None,
            occurrences: occurrences
                .iter()
                .map(|(v, t)| (v.to_string(), *t))
                .collect(),
            prereqs: Vec::new(),
        }
    }

    fn graph() -> ConceptGraph {
        ConceptGraph::build(vec![
            // 梯度下降在 v3 开头讲，v7 里又和反向传播一起讲。
            node("k1", "梯度下降（GD）", &[("v3", 60_000), ("v7", 600_000)]),
            node("k2", "学习率", &[("v3", 120_000), ("v3", 900_000)]),
            node("k3", "反向传播", &[("v7", 660_000), ("v7", 2_000_000)]),
            node("k4", "梯度", &[("v2", 30_000)]),
            node("k5", "过拟合", &[("v8", 100_000)]),
        ])
    }

    #[test]
    fn edges_count_how_often_two_concepts_are_taught_side_by_side() {
        let g = graph();
        // 梯度下降 v3 01:00 和学习率 v3 02:00 挨着；15:00 那次隔太远不算。
        assert_eq!(g.neighbors(0), &[(1, 1), (2, 1)]);
        assert!(g.neighbors(4).is_empty(), "从没和别的知识点挨着讲");
    }

    #[test]
    fn query_matching_reads_stored_aliases_and_whole_word_abbreviations() {
        let mut gd = node("k1", "梯度下降", &[("v1", 0)]);
        gd.aliases = vec!["GD".into(), "梯度下降法".into()];
        let graph = ConceptGraph::build(vec![gd, node("k2", "学习率", &[("v1", 60_000)])]);
        assert_eq!(graph.match_query("GD 和学习率有什么关系"), vec![0, 1]);
        assert_eq!(graph.match_query("用梯度下降法训练时"), vec![0]);
        // 「GDP」里的 GD 不算。
        assert!(graph.match_query("GDP 是什么").is_empty());
    }

    #[test]
    fn query_matching_prefers_the_longer_name_and_reads_bracketed_aliases() {
        let g = graph();
        // 「梯度」是「梯度下降」的一部分：只认长的。括注前的「梯度下降」也认。
        assert_eq!(g.match_query("梯度下降和反向传播是什么关系？"), vec![0, 2]);
        assert_eq!(g.match_query("GD 里的 梯度 是什么"), vec![3]);
        assert!(g.match_query("今天讲什么").is_empty());
    }

    #[test]
    fn evidence_puts_bridges_first_then_own_passages_then_one_hop() {
        let g = graph();
        let evidence = g.evidence(&[0, 2]);
        let kinds: Vec<(AnchorKind, &str, i64)> = evidence
            .anchors
            .iter()
            .map(|a| (a.kind, a.video_id.as_str(), a.start_ms))
            .collect();
        assert_eq!(kinds[0], (AnchorKind::Bridge, "v7", 600_000));
        // 梯度下降自己：v3 那处（v7 那处已经作为两者相会处补过，不重复）。
        assert!(kinds.contains(&(AnchorKind::Own, "v3", 60_000)));
        // 反向传播自己的另一处。
        assert!(kinds.contains(&(AnchorKind::Own, "v7", 2_000_000)));
        // 走一步到学习率：和梯度下降挨着的 v3 01:00 已经补过，不再重复补。
        assert!(!kinds
            .iter()
            .any(|k| k.0 == AnchorKind::Neighbor && k.2 == 60_000 && k.1 == "v3"));
        assert_eq!(
            evidence.notes[0],
            "〔知识点〕梯度下降（GD）；课上常和它挨着讲的：学习率（1 处）、反向传播（1 处）"
        );
    }

    #[test]
    fn gist_is_the_first_sentence() {
        assert_eq!(
            gist(Some("沿负梯度走。每步一小段。".into())).as_deref(),
            Some("沿负梯度走")
        );
        assert_eq!(gist(None), None);
    }

    #[tokio::test]
    async fn loading_reads_only_the_given_videos() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        for (vid, deleted) in [("va", None), ("vb", None), ("vgone", Some(1))] {
            sqlx::query(
                "INSERT INTO videos(id,course_id,title,source_type,file_path,data_dir,created_at,deleted_at)
                 VALUES (?,?,?,'local',?,?,0,?)",
            )
            .bind(vid)
            .bind(&course.id)
            .bind(vid)
            .bind(format!("/tmp/{vid}.mp4"))
            .bind(format!("/tmp/{vid}"))
            .bind(deleted)
            .execute(&db.pool)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO concepts(id,course_id,name,explanation) VALUES
             ('k1',?,'梯度下降','沿负梯度走。'),('k2',?,'学习率',NULL)",
        )
        .bind(&course.id)
        .bind(&course.id)
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO concept_occurrences(concept_id,video_id,start_ms) VALUES
             ('k1','va',1000),('k2','va',5000),('k2','vb',1000),('k1','vgone',1)",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO concept_prerequisites(concept_id,prereq_id) VALUES ('k2','k1')")
            .execute(&db.pool)
            .await
            .unwrap();
        let g = load_for_videos(&db, &["va".into(), "vgone".into()])
            .await
            .unwrap();
        let k1 = (0..2).find(|i| g.node(*i).id == "k1").unwrap();
        let k2 = 1 - k1;
        assert_eq!(g.node(k1).occurrences, vec![("va".to_string(), 1000)]);
        assert_eq!(g.node(k1).gist.as_deref(), Some("沿负梯度走"));
        assert_eq!(g.neighbors(k1).len(), 1);
        // 先修关系写进摘要行，模型答「先学什么」时有依据。
        assert_eq!(g.node(k2).prereqs, vec!["梯度下降"]);
        let notes = g.evidence(&[k2]).notes;
        assert!(notes[0].contains("学它之前要先懂：梯度下降"), "{notes:?}");
    }
}
