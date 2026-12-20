//! 知识点先修关系和学习路线（借鉴 learnharness、Study-Mate、unyra 的先修图，只借思路）。
//!
//! 请模型标「学 Y 之前要先懂 X」，程序把它校验成不绕圈的图：名字只认这门课的知识点
//! （别名也认），自己指自己的、会绕成圈的边丢掉，每个知识点最多留 3 个前置，最后去掉
//! 「A→B→C 已经连着，A→C 多余」的边。学习顺序按先修在前排，同一层按课上第一次讲的先后。

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::{ChatMessage, ChatRequest, Provider};
use crate::pipeline::ai::parse_lenient_json;
use crate::pipeline::concepts::{normalize_name, parse_aliases};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};

/// 每个知识点最多几个前置：多了就不是「先要懂」而是「相关」了。
pub const MAX_PREREQS: usize = 3;
/// 一次最多拿多少个知识点去排（按出现次数取前面的）。
const MAX_CONCEPTS: usize = 160;
/// 每个知识点附几个字的解释开头，帮模型分清同名的两回事。
const HINT_CHARS: usize = 40;

/// 一门课的先修关系和建议的学习顺序。
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ConceptRoute {
    /// 什么时候排的；没排过是 None。
    pub ranked_at: Option<i64>,
    /// [知识点 id, 它的前置 id]。
    pub edges: Vec<(String, String)>,
    /// 建议的学习顺序（知识点 id）：先修在前，同一层按课上第一次讲的先后。
    pub order: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct Proposal {
    #[serde(default)]
    concept: String,
    #[serde(default)]
    needs: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum ProposalReply {
    Wrapped { edges: Vec<Proposal> },
    Bare(Vec<Proposal>),
}

/// 从 `from` 沿「学完能接着学」的方向走，能不能走到 `to`。`skip` 是不许走的那条边。
fn reachable(
    after: &HashMap<String, Vec<String>>,
    from: &str,
    to: &str,
    skip: Option<(&str, &str)>,
) -> bool {
    let mut stack = vec![from.to_string()];
    let mut seen: HashSet<String> = HashSet::new();
    while let Some(at) = stack.pop() {
        if !seen.insert(at.clone()) {
            continue;
        }
        for next in after.get(&at).into_iter().flatten() {
            if skip == Some((at.as_str(), next.as_str())) {
                continue;
            }
            if next == to {
                return true;
            }
            stack.push(next.clone());
        }
    }
    false
}

/// 把模型给的「知识点 → 前置」（已换成 id）校验成不绕圈的图，返回 [知识点, 前置]。
/// 按给出的先后收边：后来的边要是会绕成圈就丢掉。最后去掉多余的直连边。
pub(crate) fn build_dag(proposals: &[(String, Vec<String>)]) -> Vec<(String, String)> {
    // after[前置] = 学完它能接着学的。
    let mut after: HashMap<String, Vec<String>> = HashMap::new();
    let mut edges: Vec<(String, String)> = Vec::new();
    let mut per_concept: HashMap<String, usize> = HashMap::new();
    for (concept, needs) in proposals {
        for prereq in needs {
            if prereq == concept || edges.iter().any(|(c, p)| c == concept && p == prereq) {
                continue;
            }
            if per_concept.get(concept).copied().unwrap_or(0) >= MAX_PREREQS {
                break;
            }
            // 加上「前置 → 知识点」会不会绕圈：知识点已经能走到前置就会。
            if reachable(&after, concept, prereq, None) {
                continue;
            }
            after
                .entry(prereq.clone())
                .or_default()
                .push(concept.clone());
            edges.push((concept.clone(), prereq.clone()));
            *per_concept.entry(concept.clone()).or_default() += 1;
        }
    }
    // 去掉多余的直连边：不走这条边也能从前置走到知识点，就不必再画它。
    let redundant: HashSet<(String, String)> = edges
        .iter()
        .filter(|(concept, prereq)| {
            reachable(
                &after,
                prereq,
                concept,
                Some((prereq.as_str(), concept.as_str())),
            )
        })
        .cloned()
        .collect();
    edges.retain(|edge| !redundant.contains(edge));
    edges
}

/// 学习顺序：拓扑排序，能学的里头先挑课上先讲的（`rank` 里没有的排最后，再按 id）。
pub(crate) fn learning_order(
    ids: &[String],
    edges: &[(String, String)],
    rank: &HashMap<String, usize>,
) -> Vec<String> {
    let known: HashSet<&str> = ids.iter().map(String::as_str).collect();
    let mut waiting: HashMap<&str, usize> = ids.iter().map(|id| (id.as_str(), 0)).collect();
    let mut after: HashMap<&str, Vec<&str>> = HashMap::new();
    for (concept, prereq) in edges {
        if known.contains(concept.as_str()) && known.contains(prereq.as_str()) {
            *waiting.entry(concept.as_str()).or_default() += 1;
            after
                .entry(prereq.as_str())
                .or_default()
                .push(concept.as_str());
        }
    }
    let key = |id: &str| (rank.get(id).copied().unwrap_or(usize::MAX), id.to_string());
    let mut ready: BTreeSet<(usize, String)> = waiting
        .iter()
        .filter(|(_, count)| **count == 0)
        .map(|(id, _)| key(id))
        .collect();
    let mut order = Vec::with_capacity(ids.len());
    while let Some(first) = ready.pop_first() {
        let id = first.1;
        for next in after.get(id.as_str()).into_iter().flatten() {
            if let Some(count) = waiting.get_mut(next) {
                *count -= 1;
                if *count == 0 {
                    ready.insert(key(next));
                }
            }
        }
        order.push(id);
    }
    order
}

fn hint(explanation: Option<&str>) -> String {
    explanation
        .unwrap_or_default()
        .split(['\n', '。'])
        .next()
        .unwrap_or_default()
        .chars()
        .take(HINT_CHARS)
        .collect()
}

pub(crate) fn prerequisites_request(model: &str, catalog: &str) -> ChatRequest {
    ChatRequest {
        model: model.to_string(),
        system: Some(
            "你是课程的学习顺序顾问。下面是一门课的知识点清单，每个名字后面附一句课上的解释。\
             标出「学这个之前必须先懂哪几个」：不懂前一个就听不懂后一个，才算前置。\
             只是相关、经常一起讲、并列的两种方法、举的例子，都不算前置；\
             课程开头就能直接学的不用写。每个知识点最多写 3 个前置，挑最直接的。\
             名字只能从清单里原样照抄。只输出 JSON，不要解释或代码围栏。"
                .into(),
        ),
        cacheable_context: Some(format!("知识点清单：\n{catalog}")),
        messages: vec![ChatMessage::user(
            "输出结构：{\"edges\":[{\"concept\":\"知识点名\",\"needs\":[\"它的前置\"]}]}。",
        )],
        temperature: 0.1,
        tools: Vec::new(),
        label: "concept_prerequisites",
    }
}

/// 这门课的知识点：(id, 名字, 别名 JSON, 解释)，按出现次数从多到少。
async fn course_concepts(
    db: &Db,
    course_id: &str,
) -> AppResult<Vec<(String, String, String, Option<String>)>> {
    Ok(sqlx::query_as(
        "SELECT c.id, c.name, c.aliases, c.explanation
         FROM concepts c LEFT JOIN concept_occurrences o ON o.concept_id = c.id
         WHERE c.course_id = ?
         GROUP BY c.id
         ORDER BY COUNT(o.concept_id) DESC, c.name",
    )
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?)
}

/// 请模型排一遍这门课的先修关系，校验后整份换掉。返回留下的边数。
/// 等模型期间知识点变了（重新分析过）就不写。
pub async fn rank_prerequisites(
    db: &Db,
    provider: &Provider,
    model: &str,
    course_id: &str,
    cancel: &AtomicBool,
) -> AppResult<usize> {
    let mut concepts = course_concepts(db, course_id).await?;
    if concepts.len() < 2 {
        return Ok(0);
    }
    concepts.truncate(MAX_CONCEPTS);
    let mut by_name: HashMap<String, String> = HashMap::new();
    let mut lines = Vec::with_capacity(concepts.len());
    for (id, name, aliases, explanation) in &concepts {
        by_name.insert(normalize_name(name), id.clone());
        for alias in parse_aliases(aliases) {
            by_name.entry(normalize_name(&alias)).or_insert(id.clone());
        }
        let said = hint(explanation.as_deref());
        lines.push(if said.is_empty() {
            format!("- {name}")
        } else {
            format!("- {name}：{said}")
        });
    }
    let snapshot: BTreeSet<String> = concepts.iter().map(|row| row.0.clone()).collect();

    if cancel.load(Ordering::SeqCst) {
        return Err(AppError::Other("分析已取消".into()));
    }
    let request = prerequisites_request(model, &lines.join("\n"));
    let content = provider.complete(&request).await?.content;
    if cancel.load(Ordering::SeqCst) {
        return Err(AppError::Other("分析已取消".into()));
    }
    let proposals = match parse_lenient_json::<ProposalReply>(&content) {
        Ok(ProposalReply::Wrapped { edges }) | Ok(ProposalReply::Bare(edges)) => edges,
        Err(_) => return Err(AppError::Other("模型回的先修关系看不懂，请再试一次".into())),
    };
    let resolved: Vec<(String, Vec<String>)> = proposals
        .into_iter()
        .filter_map(|proposal| {
            let concept = by_name.get(&normalize_name(&proposal.concept))?.clone();
            let needs = proposal
                .needs
                .iter()
                .filter_map(|name| by_name.get(&normalize_name(name)).cloned())
                .collect();
            Some((concept, needs))
        })
        .collect();
    let edges = build_dag(&resolved);

    let mut tx = db.begin_write().await?;
    let current: BTreeSet<String> = sqlx::query_scalar(
        "SELECT id FROM concepts WHERE course_id = ? AND id IN (SELECT value FROM json_each(?))",
    )
    .bind(course_id)
    .bind(serde_json::to_string(&snapshot)?)
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .collect();
    if current != snapshot {
        return Err(AppError::Other(
            "排学习先后期间知识点变了，请再排一次".into(),
        ));
    }
    sqlx::query(
        "DELETE FROM concept_prerequisites
         WHERE concept_id IN (SELECT id FROM concepts WHERE course_id = ?)",
    )
    .bind(course_id)
    .execute(&mut *tx)
    .await?;
    for (concept, prereq) in &edges {
        sqlx::query(
            "INSERT OR IGNORE INTO concept_prerequisites(concept_id, prereq_id) VALUES (?, ?)",
        )
        .bind(concept)
        .bind(prereq)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query(
        "INSERT INTO concept_prerequisite_runs(course_id, ranked_at) VALUES (?, ?)
         ON CONFLICT(course_id) DO UPDATE SET ranked_at = excluded.ranked_at",
    )
    .bind(course_id)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(edges.len())
}

/// 这门课存着的先修边：[知识点 id, 前置 id]。
pub async fn course_edges(db: &Db, course_id: &str) -> AppResult<Vec<(String, String)>> {
    Ok(sqlx::query_as(
        "SELECT p.concept_id, p.prereq_id FROM concept_prerequisites p
         JOIN concepts c ON c.id = p.concept_id
         WHERE c.course_id = ?
         ORDER BY p.concept_id, p.prereq_id",
    )
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?)
}

/// 读出一门课的学习路线。`ids` 是这门课全部知识点，`rank` 是课上第一次讲的先后。
pub async fn load_route(
    db: &Db,
    course_id: &str,
    ids: &[String],
    rank: &HashMap<String, usize>,
) -> AppResult<ConceptRoute> {
    let ranked_at: Option<i64> =
        sqlx::query_scalar("SELECT ranked_at FROM concept_prerequisite_runs WHERE course_id = ?")
            .bind(course_id)
            .fetch_optional(&db.pool)
            .await?;
    let edges = course_edges(db, course_id).await?;
    let order = if edges.is_empty() {
        Vec::new()
    } else {
        learning_order(ids, &edges, rank)
    };
    Ok(ConceptRoute {
        ranked_at,
        edges,
        order,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(value: &str) -> String {
        value.to_string()
    }

    fn proposal(concept: &str, needs: &[&str]) -> (String, Vec<String>) {
        (s(concept), needs.iter().map(|one| s(one)).collect())
    }

    #[test]
    fn cycles_self_loops_and_extra_prereqs_are_dropped() {
        let edges = build_dag(&[
            proposal("梯度下降", &["导数", "梯度下降"]),
            proposal("导数", &["梯度下降"]), // 会绕回去：丢
            proposal(
                "反向传播",
                &["链式法则", "梯度下降", "导数", "矩阵", "向量"],
            ),
        ]);
        assert!(edges.contains(&(s("梯度下降"), s("导数"))));
        assert!(!edges.iter().any(|(c, p)| c == "导数" && p == "梯度下降"));
        assert!(!edges.iter().any(|(c, p)| c == p));
        // 最多 3 个前置；「导数」经梯度下降已经连着，直连那条多余。
        let back: Vec<&String> = edges
            .iter()
            .filter(|(c, _)| c == "反向传播")
            .map(|(_, p)| p)
            .collect();
        assert_eq!(back, vec!["链式法则", "梯度下降"]);
    }

    #[test]
    fn learning_order_puts_prereqs_first_then_follows_the_course() {
        let ids = vec![s("a"), s("b"), s("c"), s("d")];
        // 课上讲的先后：c, a, d, b；但 c 要先懂 b。
        let rank: HashMap<String, usize> = [("c", 0), ("a", 1), ("d", 2), ("b", 3)]
            .into_iter()
            .map(|(k, v)| (s(k), v))
            .collect();
        let edges = vec![(s("c"), s("b"))];
        assert_eq!(
            learning_order(&ids, &edges, &rank),
            vec!["a", "d", "b", "c"]
        );
    }

    async fn seed(db: &Db) -> String {
        let dir = std::env::temp_dir();
        let course =
            crate::commands::courses::create_course(db, "c".into(), dir.to_string_lossy().into())
                .await
                .unwrap();
        for (id, name, aliases) in [
            ("k1", "导数", "[]"),
            ("k2", "梯度下降", "[\"GD\"]"),
            ("k3", "反向传播", "[]"),
        ] {
            sqlx::query(
                "INSERT INTO concepts(id,course_id,name,aliases,created_at) VALUES (?,?,?,?,0)",
            )
            .bind(id)
            .bind(&course.id)
            .bind(name)
            .bind(aliases)
            .execute(&db.pool)
            .await
            .unwrap();
        }
        course.id
    }

    #[tokio::test]
    async fn ranking_stores_a_validated_graph_and_the_route_reads_it_back() {
        let db = Db::connect_and_migrate(&crate::db::test_db_path("concept_route"))
            .await
            .unwrap();
        let course_id = seed(&db).await;
        let provider = Provider::Mock {
            canned: r#"{"edges":[{"concept":"GD","needs":["导数","不存在的"]},{"concept":"反向传播","needs":["梯度下降"]},{"concept":"导数","needs":["反向传播"]}]}"#.into(),
        };
        let cancel = AtomicBool::new(false);
        let count = rank_prerequisites(&db, &provider, "m", &course_id, &cancel)
            .await
            .unwrap();
        assert_eq!(count, 2);

        let ids = vec![s("k1"), s("k2"), s("k3")];
        let rank: HashMap<String, usize> = [("k3", 0), ("k2", 1), ("k1", 2)]
            .into_iter()
            .map(|(k, v)| (s(k), v))
            .collect();
        let route = load_route(&db, &course_id, &ids, &rank).await.unwrap();
        assert!(route.ranked_at.is_some());
        assert_eq!(route.edges, vec![(s("k2"), s("k1")), (s("k3"), s("k2"))]);
        assert_eq!(route.order, vec!["k1", "k2", "k3"]);

        // 知识点删了，边跟着没了。
        sqlx::query("DELETE FROM concepts WHERE id='k1'")
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(
            course_edges(&db, &course_id).await.unwrap(),
            vec![(s("k3"), s("k2"))]
        );
    }

    #[tokio::test]
    async fn an_unreadable_reply_leaves_the_old_graph_alone() {
        let db = Db::connect_and_migrate(&crate::db::test_db_path("concept_route"))
            .await
            .unwrap();
        let course_id = seed(&db).await;
        sqlx::query("INSERT INTO concept_prerequisites(concept_id,prereq_id) VALUES ('k2','k1')")
            .execute(&db.pool)
            .await
            .unwrap();
        let provider = Provider::Mock {
            canned: "我觉得都挺重要的".into(),
        };
        let cancel = AtomicBool::new(false);
        assert!(rank_prerequisites(&db, &provider, "m", &course_id, &cancel)
            .await
            .is_err());
        assert_eq!(
            course_edges(&db, &course_id).await.unwrap(),
            vec![(s("k2"), s("k1"))]
        );
    }
}
