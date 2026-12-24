//! 考纲对照第二步：每一条对到这门课的知识点，对不上的到讲稿和课件里找。
//!
//! 先在本机按名字对：条目里点到的知识点名（含别名）把这条的主干都占满了，就不用问模型。
//! 剩下的一批 60 条请模型挑，它回的名字只认课程里真有的。还没对上的按主干去讲稿里找，
//! 找得到是「讲到过，但没成知识点」，找不到就是缺口。
//!
//! 对应关系按知识点**名字**存：重新分析课程以后 id 会变，名字和别名大多还在。

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::{ChatMessage, ChatRequest, Provider};
use crate::pipeline::ai::{complete_parsed, parse_lenient_json};
use crate::pipeline::concept_graph::{ConceptGraph, ConceptNode};
use crate::pipeline::concepts::{normalize_name, parse_aliases};
use crate::pipeline::rag;
use crate::pipeline::syllabus::{core_phrases, SyllabusItem};

/// 一次请模型对多少条；几批同时问。
const BATCH: usize = 60;
const CONCURRENCY: usize = 3;
/// 知识点太多时只给最常出现的这些，清单别把上下文撑爆。
const MAX_CONCEPTS: usize = 600;
/// 清单里每个知识点的简介截多长。
const HINT_CHARS: usize = 40;
/// 一条最多对几个知识点（模型给的）、存几处讲稿出处。
const MAX_PICKED: usize = 3;
pub const MAX_HITS: usize = 3;
/// 逐字找不到时，一句讲稿里至少要有这么多成的词，才算讲到过。
const TERM_SHARE: f64 = 0.6;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Coverage {
    /// 对上的知识点把这一条都讲全了。
    Full,
    Partial,
    #[default]
    None,
}

/// 讲稿或课件里提到它的一处。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hit {
    pub video_id: String,
    pub ms: i64,
}

/// 一条考纲对到了什么。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Mapped {
    #[serde(default)]
    pub concepts: Vec<String>,
    #[serde(default)]
    pub coverage: Coverage,
    /// 用户手动改过的，重新对的时候不动。
    #[serde(default)]
    pub manual: bool,
    #[serde(default)]
    pub hits: Vec<Hit>,
}

/// 条目 id → 对到了什么。没有这一项就是还没对过。
pub type Mapping = BTreeMap<String, Mapped>;

/// 另一门课里的同一个知识点。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ConceptTwin {
    pub id: String,
    pub course_id: String,
}

/// 一个知识点：对条目只要名字、别名和一句简介。
#[derive(Debug, Clone)]
pub struct CourseConceptName {
    pub id: String,
    pub course_id: String,
    pub name: String,
    pub aliases: Vec<String>,
    pub hint: String,
    /// 课上讲到几处。
    pub mentions: i64,
    /// 另外几门课里也有它（名字对得上）。
    pub twins: Vec<ConceptTwin>,
}

/// 这几门课的知识点，讲到得多的在前。后面的课里和前面重名的（对得上名字或别名）不再列一遍，
/// 记进前面那个的 `twins`；同一门课里的分析课程时已经合并过，不再合。
pub async fn course_concepts(db: &Db, course_ids: &[String]) -> AppResult<Vec<CourseConceptName>> {
    let mut concepts: Vec<CourseConceptName> = Vec::new();
    for course_id in course_ids {
        let rows: Vec<(String, String, String, Option<String>, i64)> = sqlx::query_as(
            "SELECT c.id, c.name, c.aliases, c.explanation, COUNT(o.concept_id)
             FROM concepts c LEFT JOIN concept_occurrences o ON o.concept_id = c.id
             WHERE c.course_id = ?
             GROUP BY c.id",
        )
        .bind(course_id)
        .fetch_all(&db.pool)
        .await?;
        let earlier = name_index(&concepts);
        for (id, name, aliases, explanation, mentions) in rows {
            if let Some(&at) = earlier.get(&normalize_name(&name)) {
                let same = &mut concepts[at];
                same.twins.push(ConceptTwin {
                    id,
                    course_id: course_id.clone(),
                });
                same.mentions += mentions;
                for alias in parse_aliases(&aliases) {
                    if !same.aliases.contains(&alias) {
                        same.aliases.push(alias);
                    }
                }
                continue;
            }
            concepts.push(CourseConceptName {
                id,
                course_id: course_id.clone(),
                name,
                aliases: parse_aliases(&aliases),
                hint: explanation
                    .unwrap_or_default()
                    .split(['\n', '。'])
                    .next()
                    .unwrap_or_default()
                    .chars()
                    .take(HINT_CHARS)
                    .collect(),
                mentions,
                twins: Vec::new(),
            });
        }
    }
    concepts.sort_by(|a, b| {
        b.mentions
            .cmp(&a.mentions)
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(concepts)
}

/// 名字和别名（规范化过）→ 第几个知识点。名字压过别名。
pub fn name_index(concepts: &[CourseConceptName]) -> HashMap<String, usize> {
    let mut index = HashMap::new();
    for (at, concept) in concepts.iter().enumerate() {
        index.entry(normalize_name(&concept.name)).or_insert(at);
    }
    for (at, concept) in concepts.iter().enumerate() {
        for alias in &concept.aliases {
            index.entry(normalize_name(alias)).or_insert(at);
        }
    }
    index
}

/// 按名字对的结果：点到的知识点，和它们是不是把这一条占满了。
struct NameMatch {
    names: Vec<String>,
    full: bool,
}

fn match_by_name(graph: &ConceptGraph, text: &str) -> Option<NameMatch> {
    let found = graph.match_names(text);
    if found.is_empty() {
        return None;
    }
    let mut said: Vec<String> = Vec::new();
    for &at in &found {
        let node = graph.node(at);
        for name in std::iter::once(&node.name).chain(&node.aliases) {
            let full = normalize_name(name);
            // 「梯度下降（GD）」括注前的部分也算它的名字。
            let base = full
                .split(['（', '('])
                .next()
                .unwrap_or_default()
                .trim()
                .to_string();
            said.push(full);
            said.push(base);
        }
    }
    let phrases = core_phrases(text);
    let full = !phrases.is_empty()
        && phrases
            .iter()
            .all(|phrase| said.contains(&normalize_name(phrase)));
    Some(NameMatch {
        names: found
            .into_iter()
            .map(|at| graph.node(at).name.clone())
            .collect(),
        full,
    })
}

#[derive(Debug, Deserialize)]
struct Picked {
    n: usize,
    #[serde(default)]
    concepts: Vec<String>,
    #[serde(default)]
    coverage: String,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum Reply {
    Wrapped { items: Vec<Picked> },
    Bare(Vec<Picked>),
}

fn request(
    model: &str,
    catalog: &str,
    batch: &[(&SyllabusItem, Option<NameMatch>)],
) -> ChatRequest {
    let lines: Vec<String> = batch
        .iter()
        .enumerate()
        .map(|(index, (item, _))| {
            if item.section.is_empty() {
                format!("{}. {}", index + 1, item.text)
            } else {
                format!("{}. 〔{}〕{}", index + 1, item.section, item.text)
            }
        })
        .collect();
    ChatRequest {
        model: model.to_string(),
        system: Some(
            "你在帮学生把考试大纲对到一门课的知识点上，看哪些考点课里讲过。\
             对每一条考纲，从知识点清单里挑出讲的就是它的那几个：\
             学会了这几个知识点，就答得出这一条考的内容。\
             只是同一章、只是相关、只是用得上，都不算。最多挑 3 个，挑不出就给空数组，不要硬凑。\
             只写知识点的名字，从清单里原样照抄，不带括号里的别名和冒号后面的说明。只输出 JSON，不要解释或代码围栏。"
                .into(),
        ),
        cacheable_context: Some(format!("知识点清单：\n{catalog}")),
        messages: vec![ChatMessage::user(format!(
            "考纲条目（〔〕里是它所在的小节）：\n{}\n\n\
             每一条都要写。输出结构：\
             {{\"items\":[{{\"n\":1,\"concepts\":[\"知识点名\"],\"coverage\":\"full\"}}]}}。\
             n 是条目的编号；coverage：这几个知识点把这一条都讲到了写 full，只讲到一部分写 partial。",
            lines.join("\n")
        ))],
        temperature: 0.1,
        tools: Vec::new(),
        label: "syllabus_map",
    }
}

/// 模型写的名字是哪个知识点。小一点的模型常把清单里那一行整行抄回来
/// （「- 间断点（也叫：断点）：不连续的点」）：整个对不上就从后往前一截一截去掉，
/// 先认长的，名字里本来就带冒号、括号的也对得上。
fn look_up(said: &str, index: &HashMap<String, usize>) -> Option<usize> {
    let said = said.trim().trim_start_matches(['-', '•']).trim();
    let find = |name: &str| index.get(&normalize_name(name)).copied();
    find(said).or_else(|| {
        said.rmatch_indices(['：', ':', '（', '('])
            .find_map(|(at, _)| find(&said[..at]))
    })
}

/// 模型回的换成对应关系：不认识的名字、重复的丢掉，编号超界的不要。
/// 它漏写的条目：名字点到过知识点的按「一部分」留着，其余当没对上。
fn settle(
    batch: Vec<(&SyllabusItem, Option<NameMatch>)>,
    reply: Vec<Picked>,
    concepts: &[CourseConceptName],
    index: &HashMap<String, usize>,
) -> Vec<(String, Mapped)> {
    let mut picked: HashMap<usize, Mapped> = HashMap::new();
    for pick in reply {
        let mut names: Vec<String> = Vec::new();
        for name in &pick.concepts {
            if let Some(at) = look_up(name, index) {
                let name = &concepts[at].name;
                if !names.contains(name) && names.len() < MAX_PICKED {
                    names.push(name.clone());
                }
            }
        }
        let coverage = match (names.is_empty(), pick.coverage.trim()) {
            (true, _) => Coverage::None,
            (false, "full") => Coverage::Full,
            (false, _) => Coverage::Partial,
        };
        picked.entry(pick.n).or_insert(Mapped {
            concepts: names,
            coverage,
            ..Mapped::default()
        });
    }
    batch
        .into_iter()
        .enumerate()
        .map(|(at, (item, named))| {
            let mapped = picked.remove(&(at + 1)).unwrap_or_else(|| match named {
                Some(named) => Mapped {
                    concepts: named.names,
                    coverage: Coverage::Partial,
                    ..Mapped::default()
                },
                None => Mapped::default(),
            });
            (item.id.clone(), mapped)
        })
        .collect()
}

async fn ask_batch(
    provider: &Provider,
    model: &str,
    catalog: &str,
    batch: Vec<(&SyllabusItem, Option<NameMatch>)>,
    concepts: &[CourseConceptName],
    index: &HashMap<String, usize>,
) -> AppResult<Vec<(String, Mapped)>> {
    let request = request(model, catalog, &batch);
    let reply = complete_parsed(provider, &request, |content| {
        Ok(match parse_lenient_json::<Reply>(content)? {
            Reply::Wrapped { items } | Reply::Bare(items) => items,
        })
    })
    .await?;
    Ok(settle(batch, reply, concepts, index))
}

/// 对一批条目。`provider` 只有本机按名字对不完时才用得着。
///
/// 一批失败不拖累别批：对好的照样返回，没对上的下次再对；一条都没对成才报错。
/// 中途取消时返回已经对好的。
pub async fn map_items(
    db: &Db,
    provider: Option<&(Provider, String)>,
    course_ids: &[String],
    items: &[SyllabusItem],
    cancel: &AtomicBool,
    on_progress: &mut (dyn FnMut(usize, usize) + Send),
) -> AppResult<Vec<(String, Mapped)>> {
    let concepts = course_concepts(db, course_ids).await?;
    let index = name_index(&concepts);
    let graph = ConceptGraph::build(
        concepts
            .iter()
            .map(|concept| ConceptNode {
                id: concept.id.clone(),
                name: concept.name.clone(),
                aliases: concept.aliases.clone(),
                gist: None,
                occurrences: Vec::new(),
                prereqs: Vec::new(),
            })
            .collect(),
    );

    let mut done: Vec<(String, Mapped)> = Vec::new();
    let mut ask: Vec<(&SyllabusItem, Option<NameMatch>)> = Vec::new();
    for item in items {
        match match_by_name(&graph, &item.text) {
            Some(NameMatch { names, full: true }) => done.push((
                item.id.clone(),
                Mapped {
                    concepts: names,
                    coverage: Coverage::Full,
                    ..Mapped::default()
                },
            )),
            named => ask.push((item, named)),
        }
    }
    on_progress(done.len(), items.len());

    let mut failure: Option<AppError> = None;
    if concepts.is_empty() {
        done.extend(
            ask.drain(..)
                .map(|(item, _)| (item.id.clone(), Mapped::default())),
        );
    }
    if !ask.is_empty() {
        let (provider, model) = provider
            .ok_or_else(|| AppError::Config("尚未配置可用的大模型（设置 → 大模型）".into()))?;
        let catalog = concepts
            .iter()
            .take(MAX_CONCEPTS)
            .map(|concept| {
                let mut line = format!("- {}", concept.name);
                if !concept.aliases.is_empty() {
                    line.push_str(&format!("（也叫：{}）", concept.aliases.join("、")));
                }
                if !concept.hint.is_empty() {
                    line.push_str(&format!("：{}", concept.hint));
                }
                line
            })
            .collect::<Vec<_>>()
            .join("\n");
        let mut batches: Vec<Vec<(&SyllabusItem, Option<NameMatch>)>> = Vec::new();
        while !ask.is_empty() {
            let rest = ask.split_off(ask.len().min(BATCH));
            batches.push(std::mem::replace(&mut ask, rest));
        }
        // 一批一个 future 先排好，不用闭包现造：闭包借着引用时命令的 future 过不了 Send 检查。
        let mut jobs = Vec::with_capacity(batches.len());
        for batch in batches {
            jobs.push(ask_batch(
                provider, model, &catalog, batch, &concepts, &index,
            ));
        }
        let mut stream = futures_util::stream::iter(jobs).buffer_unordered(CONCURRENCY);
        loop {
            tokio::select! {
                next = stream.next() => match next {
                    Some(Ok(mapped)) => {
                        done.extend(mapped);
                        on_progress(done.len(), items.len());
                    }
                    Some(Err(error)) => {
                        tracing::warn!(%error, "考纲有一批没对上");
                        failure = Some(error);
                    }
                    None => break,
                },
                _ = tokio::time::sleep(Duration::from_millis(200)) => {
                    if cancel.load(Ordering::SeqCst) {
                        break;
                    }
                }
            }
        }
    }
    if let (true, Some(error)) = (done.is_empty(), failure) {
        return Err(error);
    }

    let videos = course_videos(db, course_ids).await?;
    let texts: HashMap<&str, &str> = items
        .iter()
        .map(|item| (item.id.as_str(), item.text.as_str()))
        .collect();
    for (id, mapped) in &mut done {
        if mapped.concepts.is_empty() {
            if let Some(text) = texts.get(id.as_str()) {
                mapped.hits = find_in_course(db, &videos, text).await?;
            }
        }
    }
    Ok(done)
}

async fn course_videos(db: &Db, course_ids: &[String]) -> AppResult<Vec<(String, String)>> {
    let mut videos = Vec::new();
    for course_id in course_ids {
        videos.extend(
            sqlx::query_as::<_, (String, String)>(
                "SELECT id, title FROM videos WHERE course_id=? AND deleted_at IS NULL ORDER BY order_index",
            )
            .bind(course_id)
            .fetch_all(&db.pool)
            .await?,
        );
    }
    Ok(videos)
}

/// 单独找一条讲在哪（用户说「哪个知识点都不对」的时候）。只在本机找，不请模型。
pub async fn find_item(db: &Db, course_ids: &[String], text: &str) -> AppResult<Vec<Hit>> {
    find_in_course(db, &course_videos(db, course_ids).await?, text).await
}

/// 到讲稿和课件里找这一条讲在哪，最多三处；找不到就是空的。
///
/// 每个主干先逐字找；没有再找「有六成词落在同一句里」的。不用语义检索：
/// 向量总能凑出几条最像的，「课里没讲」就永远不会出现了。
async fn find_in_course(db: &Db, videos: &[(String, String)], text: &str) -> AppResult<Vec<Hit>> {
    let mut phrases = core_phrases(text);
    if phrases.is_empty() {
        return Ok(Vec::new());
    }
    phrases.truncate(4);
    let mut hits: Vec<Hit> = Vec::new();
    // 几个主干轮流各出一处，别让第一个占满。
    let mut found: Vec<Vec<Hit>> = Vec::new();
    for phrase in &phrases {
        found.push(find_phrase(db, videos, phrase).await?);
    }
    for round in 0..MAX_HITS {
        for list in &found {
            let Some(hit) = list.get(round) else { continue };
            let near = hits
                .iter()
                .any(|kept| kept.video_id == hit.video_id && (kept.ms - hit.ms).abs() < 60_000);
            if !near && hits.len() < MAX_HITS {
                hits.push(hit.clone());
            }
        }
    }
    Ok(hits)
}

async fn find_phrase(db: &Db, videos: &[(String, String)], phrase: &str) -> AppResult<Vec<Hit>> {
    // 「函数的有界性」老师多半只说「有界性」：整个找不到，再找最后一个「的」后面那截。
    let tail = phrase
        .rsplit_once('的')
        .map(|(_, tail)| tail)
        .filter(|tail| tail.chars().count() >= 3);
    for wanted in std::iter::once(phrase).chain(tail) {
        let hits = spread(rag::phrase_hits(db, videos, wanted).await?);
        if !hits.is_empty() {
            return Ok(hits);
        }
    }
    let terms = crate::pipeline::search_terms::query_terms(phrase);
    // 只切出一两个词的，逐字找过就够了。
    if terms.len() < 3 {
        return Ok(Vec::new());
    }
    let candidates = rag::keyword_search_scope(db, videos, phrase, 5).await?;
    Ok(spread(
        candidates
            .into_iter()
            .filter(|citation| {
                let said = citation.text.to_lowercase();
                let shared = terms.iter().filter(|term| said.contains(*term)).count();
                shared as f64 >= terms.len() as f64 * TERM_SHARE
            })
            .collect(),
    ))
}

/// 挑几处隔得开的：同一讲里一分钟内的算一处。
fn spread(citations: Vec<rag::Citation>) -> Vec<Hit> {
    let mut hits: Vec<Hit> = Vec::new();
    for citation in citations {
        let Some(video_id) = citation.video_id else {
            continue;
        };
        let ms = citation.start_ms;
        if hits
            .iter()
            .all(|kept| kept.video_id != video_id || (kept.ms - ms).abs() >= 60_000)
        {
            hits.push(Hit { video_id, ms });
        }
        if hits.len() == MAX_HITS {
            break;
        }
    }
    hits
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::courses::create_course;
    use crate::pipeline::syllabus::parse_syllabus;
    use std::slice::from_ref;

    fn concept(id: &str, name: &str, aliases: &[&str]) -> CourseConceptName {
        CourseConceptName {
            id: id.into(),
            course_id: "c".into(),
            name: name.into(),
            aliases: aliases.iter().map(|alias| alias.to_string()).collect(),
            hint: String::new(),
            mentions: 0,
            twins: Vec::new(),
        }
    }

    fn graph(names: &[(&str, &[&str])]) -> ConceptGraph {
        ConceptGraph::build(
            names
                .iter()
                .map(|(name, aliases)| ConceptNode {
                    id: name.to_string(),
                    name: name.to_string(),
                    aliases: aliases.iter().map(|alias| alias.to_string()).collect(),
                    gist: None,
                    occurrences: Vec::new(),
                    prereqs: Vec::new(),
                })
                .collect(),
        )
    }

    #[test]
    fn a_name_match_is_complete_only_when_it_covers_the_whole_item() {
        let graph = graph(&[
            ("极限", &[]),
            ("梯度下降（GD）", &["最速下降法"]),
            ("梯度", &[]),
            ("反函数", &[]),
            ("复合函数", &[]),
        ]);
        let check = |text: &str| {
            match_by_name(&graph, text).map(|found| (found.names.join("+"), found.full))
        };
        assert_eq!(check("理解极限的概念"), Some(("极限".into(), true)));
        assert_eq!(
            check("掌握极限的四则运算法则"),
            Some(("极限".into(), false))
        );
        assert_eq!(
            check("掌握复合函数、反函数的概念"),
            Some(("复合函数+反函数".into(), true))
        );
        // 长名压短名，别名和英文缩写也认，英文要整词。
        assert_eq!(check("掌握梯度下降"), Some(("梯度下降（GD）".into(), true)));
        assert_eq!(
            check("了解最速下降法"),
            Some(("梯度下降（GD）".into(), true))
        );
        assert_eq!(check("了解 GDP 的核算"), None);
        assert_eq!(check("了解行列式"), None);
    }

    #[test]
    fn a_name_copied_with_its_note_still_counts() {
        let index = name_index(&[
            concept("k1", "间断点", &["断点"]),
            concept("k2", "TCP", &[]),
            concept("k3", "TCP：三次握手", &[]),
        ]);
        assert_eq!(look_up("间断点", &index), Some(0));
        assert_eq!(
            look_up("- 间断点（也叫：断点）：不连续的点", &index),
            Some(0)
        );
        assert_eq!(look_up("TCP：三次握手：建立连接", &index), Some(2));
        assert_eq!(look_up("TCP: 传输层协议", &index), Some(1));
        assert_eq!(look_up("渐近线：无限靠近的线", &index), None);
    }

    #[test]
    fn only_known_names_survive_the_models_reply() {
        let concepts = [
            concept("k1", "极限", &["limit"]),
            concept("k2", "连续", &[]),
        ];
        let index = name_index(&concepts);
        let items = parse_syllabus("掌握夹逼准则\n理解连续性\n了解渐近线\n会用极限").items;
        let batch: Vec<_> = items
            .iter()
            .enumerate()
            .map(|(at, item)| {
                let named = (at == 3).then(|| NameMatch {
                    names: vec!["极限".into()],
                    full: false,
                });
                (item, named)
            })
            .collect();
        let reply = vec![
            Picked {
                n: 1,
                concepts: vec!["Limit".into(), "极限".into(), "夹逼准则".into()],
                coverage: "partial".into(),
            },
            Picked {
                n: 2,
                concepts: vec!["连续".into()],
                coverage: "full".into(),
            },
            Picked {
                n: 3,
                concepts: vec!["渐近线".into()],
                coverage: "full".into(),
            },
            Picked {
                n: 9,
                concepts: vec!["极限".into()],
                coverage: "full".into(),
            },
        ];
        let got: Vec<(Vec<String>, Coverage)> = settle(batch, reply, &concepts, &index)
            .into_iter()
            .map(|(_, mapped)| (mapped.concepts, mapped.coverage))
            .collect();
        assert_eq!(
            got,
            [
                (vec!["极限".to_string()], Coverage::Partial),
                (vec!["连续".to_string()], Coverage::Full),
                (vec![], Coverage::None),
                // 模型漏写的第 4 条：名字点到过，按一部分留着。
                (vec!["极限".to_string()], Coverage::Partial),
            ]
        );
    }

    async fn seed() -> (Db, String) {
        let db = Db::connect_and_migrate(&crate::db::test_db_path("syllabus_map"))
            .await
            .unwrap();
        let course = create_course(&db, "高等数学".into(), "/tmp".into())
            .await
            .unwrap()
            .id;
        for (id, name) in [("k1", "极限"), ("k2", "夹逼定理")] {
            sqlx::query("INSERT INTO concepts(id,course_id,name,created_at) VALUES (?,?,?,0)")
                .bind(id)
                .bind(&course)
                .bind(name)
                .execute(&db.pool)
                .await
                .unwrap();
        }
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,file_path,source_type,data_dir,order_index,processed_status,created_at)
             VALUES ('v1',?,'第一讲','','local','',0,'done',0)",
        )
        .bind(&course)
        .execute(&db.pool)
        .await
        .unwrap();
        for (idx, (ms, text)) in [
            (10_000, "这个函数的单调性我们看图像"),
            (20_000, "单调性就是一直往上走"),
            (400_000, "再说一遍单调性"),
            (500_000, "所以无穷大量和无穷小量是倒数的关系"),
        ]
        .into_iter()
        .enumerate()
        {
            sqlx::query(
                "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES ('v1',?,?,?,?)",
            )
            .bind(idx as i64)
            .bind(ms)
            .bind(ms + 5_000)
            .bind(text)
            .execute(&db.pool)
            .await
            .unwrap();
        }
        (db, course)
    }

    #[tokio::test]
    async fn items_go_to_concepts_then_the_transcript_then_become_gaps() {
        let (db, course) = seed().await;
        let items = parse_syllabus(
            "理解极限的概念\n掌握夹逼准则\n了解函数的有界性、单调性\n会求曲线的渐近线\n了解无穷大量与无穷小量的倒数关系",
        )
        .items;
        assert_eq!(items.len(), 5);
        let provider = (
            Provider::Mock {
                canned: r#"{"items":[{"n":1,"concepts":["夹逼定理"],"coverage":"full"},{"n":2,"concepts":[]},{"n":3,"concepts":[]},{"n":4,"concepts":[]}]}"#.into(),
            },
            "m".to_string(),
        );
        let mut progress = Vec::new();
        let mapped: HashMap<String, Mapped> = map_items(
            &db,
            Some(&provider),
            from_ref(&course),
            &items,
            &AtomicBool::new(false),
            &mut |done, total| progress.push((done, total)),
        )
        .await
        .unwrap()
        .into_iter()
        .collect();
        let at = |index: usize| &mapped[&items[index].id];
        assert_eq!(at(0).concepts, ["极限"]);
        assert_eq!(
            (at(1).concepts.as_slice(), at(1).coverage),
            (&["夹逼定理".to_string()][..], Coverage::Full)
        );
        // 同一讲一分钟内的两句算一处。
        assert_eq!(
            at(2).hits.iter().map(|hit| hit.ms).collect::<Vec<_>>(),
            [10_000, 400_000]
        );
        assert!(at(3).hits.is_empty(), "渐近线课里没讲");
        assert_eq!(at(4).hits[0].ms, 500_000);
        assert_eq!(progress, [(1, 5), (5, 5)]);
    }

    #[tokio::test]
    async fn names_alone_need_no_model_and_the_rest_says_so() {
        let (db, course) = seed().await;
        let idle = AtomicBool::new(false);
        let simple = parse_syllabus("理解极限的概念").items;
        let mapped = map_items(&db, None, from_ref(&course), &simple, &idle, &mut |_, _| {})
            .await
            .unwrap();
        assert_eq!(mapped[0].1.coverage, Coverage::Full);

        let hard = parse_syllabus("掌握等价代换").items;
        let error = map_items(&db, None, from_ref(&course), &hard, &idle, &mut |_, _| {})
            .await
            .unwrap_err();
        assert!(matches!(error, AppError::Config(_)));

        // 模型回的看不懂：一条都没对成就报错，不当成「课里没讲」。
        let broken = (
            Provider::Mock {
                canned: "这些都很重要".into(),
            },
            "m".to_string(),
        );
        assert!(map_items(
            &db,
            Some(&broken),
            from_ref(&course),
            &hard,
            &idle,
            &mut |_, _| {}
        )
        .await
        .is_err());
    }
}
