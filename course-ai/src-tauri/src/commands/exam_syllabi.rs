//! 考纲对照：给一场考试导入考纲，对到它考的课的知识点上，看哪些讲过、哪些课里没讲。
//!
//! 拆条在 `pipeline::syllabus`，对知识点在 `pipeline::syllabus_map`；这里管存取、同步和命令。
//! 一场考试一份（表 exam_syllabi，主键就是考试 id），作为 ExamSyllabus 记录整条后写胜；
//! 考试删掉时一起删（`exam_plans::delete_plan`）。学会没学会按掌握依据现算，不在这里存：
//! 页面上前端算（`lib/syllabus`），助手的 `get_syllabus_coverage` 用这里的 `standing`，同一套规矩。
//!
//! 一场考试可以考几门课：几门课里重名的知识点算一个（`SyllabusConcept::twins`），
//! 在哪门课里学会的都算会。
//!
//! 对得不对的地方可以手动改（`set_match`）：改过的标 `manual`，重新对照时不动它。
//! 模拟考按考纲抽题也从这里拿每个知识点要求到什么程度（`concept_ranks`）。

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use serde_json::{json, Value};
use sqlx::{Sqlite, Transaction};
use tauri::{Emitter, State};

use crate::commands::courses::AppState;
use crate::commands::exam_plans::live_courses;
use crate::commands::study_marks::{concept_mastery, ConceptMastery};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::pipeline::concepts::normalize_name;
use crate::pipeline::syllabus::{
    clean_items, core_phrases, parse_syllabus, says_level, SyllabusItem, SyllabusLevel,
    SyllabusPreview, MAX_SOURCE_CHARS,
};
use crate::pipeline::syllabus_map::{self, ConceptTwin, Coverage, Mapped, Mapping, MAX_HITS};

/// 收进来的对应关系里，一条最多几个知识点、名字最长多少。
const MAX_SYNCED_CONCEPTS: usize = 20;
const MAX_NAME_CHARS: usize = 120;
/// 考试后来又加了课：`mapped_at` 写成 0，当时没对上、只对上一部分的重新对一遍。
const COURSES_ADDED: i64 = 0;

/// 一条考纲现在的情形。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum SyllabusState {
    /// 还没对过。
    Pending,
    /// 对过，但那几个知识点（或讲稿出处）现在都找不到了，要重新对。
    Lost,
    /// 对上了知识点。
    Concepts,
    /// 讲稿或课件里讲到过，但没成知识点。
    Mentioned,
    /// 课里没讲。
    Gap,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SyllabusConcept {
    pub id: String,
    /// 在哪门课里。
    pub course_id: String,
    pub name: String,
    /// 这场考试的另外几门课里也有它。
    pub twins: Vec<ConceptTwin>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SyllabusHit {
    pub course_id: String,
    pub video_id: String,
    pub video_title: String,
    pub start_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SyllabusEntry {
    pub id: String,
    pub section: String,
    pub text: String,
    pub level: Option<SyllabusLevel>,
    /// 原文开头就写着程度（「理解…」），不用再另挂一个。
    pub level_in_text: bool,
    /// 去掉「理解」「的概念」剩下的主干，拿去问助手、去 B 站搜。
    pub topic: String,
    pub state: SyllabusState,
    /// 对上的知识点只讲到了这一条的一部分。
    pub partial: bool,
    pub concepts: Vec<SyllabusConcept>,
    pub hits: Vec<SyllabusHit>,
    /// 对应的知识点是用户自己改的，重新对照时不动。
    pub manual: bool,
}

/// 这场考试考的一门课。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SyllabusCourse {
    pub id: String,
    pub name: String,
    /// 分析出了几个知识点；0 时先去分析这门课。
    pub concepts: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SyllabusView {
    pub exam_plan_id: String,
    pub courses: Vec<SyllabusCourse>,
    pub source_text: String,
    pub items: Vec<SyllabusEntry>,
    pub mapped_at: Option<i64>,
    /// 点「开始对照 / 重新对一遍」会对几条。
    pub to_map: usize,
    /// 正在对照。
    pub running: bool,
}

/// 哪几场考试有考纲（考试倒数每行的按钮、课程知识页页头用）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SyllabusBrief {
    pub exam_plan_id: String,
    pub items: i64,
}

fn task_id(exam_plan_id: &str) -> String {
    format!("syllabus:{exam_plan_id}")
}

pub async fn list_briefs(db: &Db) -> AppResult<Vec<SyllabusBrief>> {
    let rows: Vec<(String, i64)> = sqlx::query_as(
        "SELECT exam_plan_id, json_array_length(items_json) FROM exam_syllabi ORDER BY exam_plan_id",
    )
    .fetch_all(&db.pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(exam_plan_id, items)| SyllabusBrief {
            exam_plan_id,
            items,
        })
        .collect())
}

/// 导入（或换掉）一场考试的考纲。原来对好的条目，字没变的留着结果。
pub async fn save_syllabus(
    db: &Db,
    exam_plan_id: &str,
    source: &str,
    items: Vec<SyllabusItem>,
) -> AppResult<()> {
    let items = clean_items(items, true);
    if items.is_empty() {
        return Err(AppError::Other("一条考点都没有，先粘进考纲".into()));
    }
    let source: String = source.chars().take(MAX_SOURCE_CHARS).collect();
    let now = chrono::Utc::now().timestamp_millis();
    let mut tx = db.begin_write().await?;
    let exam: Option<i64> = sqlx::query_scalar("SELECT 1 FROM exam_plans WHERE id=?")
        .bind(exam_plan_id)
        .fetch_optional(&mut *tx)
        .await?;
    if exam.is_none() {
        return Err(AppError::NotFound("这场考试已经被删掉了".into()));
    }
    let mut mapping = load_mapping(&mut tx, exam_plan_id).await?;
    let ids: HashSet<&str> = items.iter().map(|item| item.id.as_str()).collect();
    mapping.retain(|id, _| ids.contains(id.as_str()));
    sqlx::query(
        "INSERT INTO exam_syllabi(exam_plan_id,source_text,items_json,mapping_json,created_at,updated_at)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(exam_plan_id) DO UPDATE SET source_text=excluded.source_text,
           items_json=excluded.items_json, mapping_json=excluded.mapping_json, updated_at=excluded.updated_at",
    )
    .bind(exam_plan_id)
    .bind(&source)
    .bind(serde_json::to_string(&items)?)
    .bind(serde_json::to_string(&mapping)?)
    .bind(now)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

pub async fn delete_syllabus(db: &Db, exam_plan_id: &str) -> AppResult<()> {
    sqlx::query("DELETE FROM exam_syllabi WHERE exam_plan_id=?")
        .bind(exam_plan_id)
        .execute(&db.pool)
        .await?;
    Ok(())
}

async fn load_mapping(tx: &mut Transaction<'_, Sqlite>, exam_plan_id: &str) -> AppResult<Mapping> {
    let stored: Option<String> =
        sqlx::query_scalar("SELECT mapping_json FROM exam_syllabi WHERE exam_plan_id=?")
            .bind(exam_plan_id)
            .fetch_optional(&mut **tx)
            .await?;
    Ok(stored
        .and_then(|json| serde_json::from_str(&json).ok())
        .unwrap_or_default())
}

fn course_ids(courses: &[SyllabusCourse]) -> Vec<String> {
    courses.iter().map(|course| course.id.clone()).collect()
}

/// 这场考试又加了课：对照过的考纲里没对上的，该到新加的那门里再找一遍。
pub(crate) async fn courses_added(
    tx: &mut Transaction<'_, Sqlite>,
    exam_plan_id: &str,
    now: i64,
) -> AppResult<()> {
    sqlx::query(
        "UPDATE exam_syllabi SET mapped_at=?, updated_at=?
         WHERE exam_plan_id=? AND mapped_at IS NOT NULL",
    )
    .bind(COURSES_ADDED)
    .bind(now)
    .bind(exam_plan_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// 读出来的一份：给界面的样子，加上「重新对」该对哪几条。
struct Loaded {
    view: SyllabusView,
    to_map: Vec<SyllabusItem>,
}

async fn load(db: &Db, exam_plan_id: &str) -> AppResult<Option<Loaded>> {
    let row: Option<(String, String, String, Option<i64>)> = sqlx::query_as(
        "SELECT s.source_text, s.items_json, s.mapping_json, s.mapped_at
         FROM exam_syllabi s JOIN exam_plans e ON e.id = s.exam_plan_id
         WHERE s.exam_plan_id=?",
    )
    .bind(exam_plan_id)
    .fetch_optional(&db.pool)
    .await?;
    let Some((source_text, items, mapping, mapped_at)) = row else {
        return Ok(None);
    };
    let items: Vec<SyllabusItem> = serde_json::from_str(&items).unwrap_or_default();
    let mapping: Mapping = serde_json::from_str(&mapping).unwrap_or_default();

    let mut courses = Vec::new();
    let mut videos: HashMap<String, SyllabusHit> = HashMap::new();
    let mut analyzed_at: Option<i64> = None;
    for (id, name) in live_courses(db, exam_plan_id).await? {
        let (concepts, at): (i64, Option<i64>) =
            sqlx::query_as("SELECT COUNT(*), MAX(created_at) FROM concepts WHERE course_id=?")
                .bind(&id)
                .fetch_one(&db.pool)
                .await?;
        analyzed_at = analyzed_at.max(at);
        let rows: Vec<(String, String)> =
            sqlx::query_as("SELECT id, title FROM videos WHERE course_id=? AND deleted_at IS NULL")
                .bind(&id)
                .fetch_all(&db.pool)
                .await?;
        videos.extend(rows.into_iter().map(|(video_id, video_title)| {
            let hit = SyllabusHit {
                course_id: id.clone(),
                video_id: video_id.clone(),
                video_title,
                start_ms: 0,
            };
            (video_id, hit)
        }));
        courses.push(SyllabusCourse { id, name, concepts });
    }
    let concepts = syllabus_map::course_concepts(db, &course_ids(&courses)).await?;
    let index = syllabus_map::name_index(&concepts);
    // 上次对完以后课程重新分析过：当时没对上的，现在可能有知识点了。
    let newer = matches!((analyzed_at, mapped_at), (Some(at), Some(mapped)) if at > mapped);

    let mut to_map = Vec::new();
    let mut entries = Vec::with_capacity(items.len());
    for item in items {
        let mapped = mapping.get(&item.id);
        let mut found: Vec<SyllabusConcept> = Vec::new();
        let mut hits: Vec<SyllabusHit> = Vec::new();
        let state = match mapped {
            None => SyllabusState::Pending,
            Some(mapped) => {
                for name in &mapped.concepts {
                    if let Some(&at) = index.get(&normalize_name(name)) {
                        let concept = &concepts[at];
                        if found.iter().all(|kept| kept.id != concept.id) {
                            found.push(SyllabusConcept {
                                id: concept.id.clone(),
                                course_id: concept.course_id.clone(),
                                name: concept.name.clone(),
                                twins: concept.twins.clone(),
                            });
                        }
                    }
                }
                hits.extend(mapped.hits.iter().filter_map(|hit| {
                    Some(SyllabusHit {
                        start_ms: hit.ms,
                        ..videos.get(&hit.video_id)?.clone()
                    })
                }));
                if !found.is_empty() {
                    SyllabusState::Concepts
                } else if !mapped.concepts.is_empty() {
                    SyllabusState::Lost
                } else if !hits.is_empty() {
                    SyllabusState::Mentioned
                } else if !mapped.hits.is_empty() {
                    SyllabusState::Lost
                } else {
                    SyllabusState::Gap
                }
            }
        };
        let manual = mapped.is_some_and(|mapped| mapped.manual);
        let partial = state == SyllabusState::Concepts
            && mapped.is_some_and(|mapped| {
                mapped.coverage != Coverage::Full || found.len() < mapped.concepts.len()
            });
        let again = match state {
            SyllabusState::Pending | SyllabusState::Lost => true,
            SyllabusState::Mentioned | SyllabusState::Gap => newer,
            SyllabusState::Concepts => partial && newer && mapped_at == Some(COURSES_ADDED),
        };
        if again && !manual {
            to_map.push(item.clone());
        }
        let topic = core_phrases(&item.text).join(" ");
        entries.push(SyllabusEntry {
            level_in_text: says_level(&item.text),
            topic: if topic.is_empty() {
                item.text.clone()
            } else {
                topic
            },
            id: item.id,
            section: item.section,
            text: item.text,
            level: item.level,
            state,
            partial,
            concepts: found,
            hits,
            manual,
        });
    }
    Ok(Some(Loaded {
        view: SyllabusView {
            exam_plan_id: exam_plan_id.to_string(),
            courses,
            source_text,
            items: entries,
            mapped_at,
            to_map: to_map.len(),
            running: false,
        },
        to_map,
    }))
}

/// 把对好的写回去。等模型期间考纲可能换过：条目没了的不写，手动改过的不动。
///
/// `as_of` 是开始对照的时刻：对的时候课程又分析过一遍的，那之后的知识点还没看过。
/// 只对完一部分（`complete` 为假：中途停下，或有一批失败）时不往前推：推了的话，
/// 剩下那些「课里没讲」就再也等不到用新知识点重新对了。
async fn store_mapped(
    db: &Db,
    exam_plan_id: &str,
    mapped: Vec<(String, Mapped)>,
    as_of: i64,
    complete: bool,
) -> AppResult<()> {
    let mut tx = db.begin_write().await?;
    let items: Option<String> =
        sqlx::query_scalar("SELECT items_json FROM exam_syllabi WHERE exam_plan_id=?")
            .bind(exam_plan_id)
            .fetch_optional(&mut *tx)
            .await?;
    let Some(items) = items else {
        return Ok(());
    };
    let items: Vec<SyllabusItem> = serde_json::from_str(&items).unwrap_or_default();
    let ids: HashSet<&str> = items.iter().map(|item| item.id.as_str()).collect();
    let mut mapping = load_mapping(&mut tx, exam_plan_id).await?;
    for (id, result) in mapped {
        let manual = mapping.get(&id).is_some_and(|kept| kept.manual);
        if ids.contains(id.as_str()) && !manual {
            mapping.insert(id, result);
        }
    }
    let now = chrono::Utc::now().timestamp_millis();
    sqlx::query(
        "UPDATE exam_syllabi SET mapping_json=?,
           mapped_at=CASE WHEN ? OR mapped_at IS NULL THEN ? ELSE mapped_at END, updated_at=?
         WHERE exam_plan_id=?",
    )
    .bind(serde_json::to_string(&mapping)?)
    .bind(complete)
    .bind(as_of)
    .bind(now)
    .bind(exam_plan_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// 用户自己改一条对上了哪些知识点。`concept_ids` 为 None 是不自己改了：去掉这条的结果，
/// 下次对照重新算。一个都不选也算改过（「哪个都不对」）：当场到讲稿里找找讲没讲到。
pub async fn set_match(
    db: &Db,
    exam_plan_id: &str,
    item_id: &str,
    concept_ids: Option<Vec<String>>,
    partial: bool,
) -> AppResult<()> {
    let gone = || AppError::NotFound("这一条已经不在考纲里了".into());

    let picked = match concept_ids {
        None => None,
        Some(ids) => {
            // 界面交的是 id，存的是名字：重新分析过的课，这个 id 可能已经没了。
            let courses: Vec<String> = live_courses(db, exam_plan_id)
                .await?
                .into_iter()
                .map(|(id, _)| id)
                .collect();
            let by_id: HashMap<String, String> = syllabus_map::course_concepts(db, &courses)
                .await?
                .into_iter()
                .flat_map(|concept| {
                    // 挑的是另一门课里重名的那个也认，存的都是同一个名字。
                    let name = concept.name;
                    std::iter::once(concept.id)
                        .chain(concept.twins.into_iter().map(|twin| twin.id))
                        .map(move |id| (id, name.clone()))
                })
                .collect();
            let mut names: Vec<String> = Vec::new();
            for id in ids.iter().take(MAX_SYNCED_CONCEPTS) {
                let name = by_id.get(id).ok_or_else(|| {
                    AppError::NotFound("课程刚重新分析过，知识点变了，重新选一次".into())
                })?;
                if !names.contains(name) {
                    names.push(name.clone());
                }
            }
            let hits = if names.is_empty() {
                let text = item_text(db, exam_plan_id, item_id)
                    .await?
                    .ok_or_else(gone)?;
                syllabus_map::find_item(db, &courses, &text).await?
            } else {
                Vec::new()
            };
            Some(Mapped {
                coverage: match (names.is_empty(), partial) {
                    (true, _) => Coverage::None,
                    (false, true) => Coverage::Partial,
                    (false, false) => Coverage::Full,
                },
                concepts: names,
                manual: true,
                hits,
            })
        }
    };

    let mut tx = db.begin_write().await?;
    let items: Option<String> =
        sqlx::query_scalar("SELECT items_json FROM exam_syllabi WHERE exam_plan_id=?")
            .bind(exam_plan_id)
            .fetch_optional(&mut *tx)
            .await?;
    let items: Vec<SyllabusItem> = items
        .and_then(|json| serde_json::from_str(&json).ok())
        .unwrap_or_default();
    if items.iter().all(|item| item.id != item_id) {
        return Err(gone());
    }
    let mut mapping = load_mapping(&mut tx, exam_plan_id).await?;
    match picked {
        Some(mapped) => mapping.insert(item_id.to_string(), mapped),
        None => mapping.remove(item_id),
    };
    sqlx::query("UPDATE exam_syllabi SET mapping_json=?, updated_at=? WHERE exam_plan_id=?")
        .bind(serde_json::to_string(&mapping)?)
        .bind(chrono::Utc::now().timestamp_millis())
        .bind(exam_plan_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

async fn item_text(db: &Db, exam_plan_id: &str, item_id: &str) -> AppResult<Option<String>> {
    let items: Option<String> =
        sqlx::query_scalar("SELECT items_json FROM exam_syllabi WHERE exam_plan_id=?")
            .bind(exam_plan_id)
            .fetch_optional(&db.pool)
            .await?;
    let items: Vec<SyllabusItem> = items
        .and_then(|json| serde_json::from_str(&json).ok())
        .unwrap_or_default();
    Ok(items
        .into_iter()
        .find(|item| item.id == item_id)
        .map(|item| item.text))
}

/// 考纲对这几门课的每个知识点要求到什么程度，数字小的先考：0 掌握 / 会用，1 理解（没写程度的
/// 也算这档），2 了解。一个知识点出现在几条里取要求最高的；考纲没提到的不在表里。
/// 考试不考这几门课，或者还没对照过，是空表。
pub async fn concept_ranks(
    db: &Db,
    exam_plan_id: &str,
    courses: &[String],
) -> AppResult<HashMap<String, u8>> {
    let mut ranks: HashMap<String, u8> = HashMap::new();
    let Some(loaded) = load(db, exam_plan_id).await? else {
        return Ok(ranks);
    };
    if !loaded
        .view
        .courses
        .iter()
        .any(|course| courses.contains(&course.id))
    {
        return Ok(ranks);
    }
    for entry in loaded.view.items {
        let rank = match entry.level {
            Some(SyllabusLevel::Master | SyllabusLevel::Apply) => 0,
            Some(SyllabusLevel::Understand) | None => 1,
            Some(SyllabusLevel::Know) => 2,
        };
        for concept in entry.concepts {
            for id in concept_ids(&concept) {
                ranks
                    .entry(id.clone())
                    .and_modify(|kept| *kept = rank.min(*kept))
                    .or_insert(rank);
            }
        }
    }
    Ok(ranks)
}

/// 一条考纲学到哪了。和前端 `lib/syllabus` 的 `syllabusStatus` 同一套规矩，只看事实。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Standing {
    Gap,
    Untouched,
    Practiced,
    Mentioned,
    Mastered,
    /// 还没对照，或者当时对上的现在找不到了。
    Unmapped,
}

/// 这个知识点在各门课里的 id。
fn concept_ids(concept: &SyllabusConcept) -> impl Iterator<Item = &String> + Clone {
    std::iter::once(&concept.id).chain(concept.twins.iter().map(|twin| &twin.id))
}

/// 一个知识点的学习记录。几门课里都有它时按学得最好的那门算；都没学过是 None。
fn best_record<'a>(
    concept: &SyllabusConcept,
    mastery: &'a HashMap<String, ConceptMastery>,
) -> Option<&'a ConceptMastery> {
    let mut records = concept_ids(concept).filter_map(|id| mastery.get(id));
    records
        .clone()
        .find(|record| record.is_solid())
        .or_else(|| records.find(|record| record.is_practiced()))
}

/// 对上的知识点都掌握了、而且把这一条讲全了才算「掌握了」。
fn standing(entry: &SyllabusEntry, mastery: &HashMap<String, ConceptMastery>) -> Standing {
    match entry.state {
        SyllabusState::Pending | SyllabusState::Lost => Standing::Unmapped,
        SyllabusState::Gap => Standing::Gap,
        SyllabusState::Mentioned => Standing::Mentioned,
        SyllabusState::Concepts => {
            let mut records = entry
                .concepts
                .iter()
                .map(|concept| best_record(concept, mastery));
            if !entry.partial
                && records
                    .clone()
                    .all(|record| record.is_some_and(ConceptMastery::is_solid))
            {
                Standing::Mastered
            } else if records.any(|record| record.is_some_and(ConceptMastery::is_practiced)) {
                Standing::Practiced
            } else {
                Standing::Untouched
            }
        }
    }
}

/// 一场考试的考纲，每条带上现在学到哪了。没导入过是 None。
pub async fn coverage(
    db: &Db,
    exam_plan_id: &str,
    now: i64,
) -> AppResult<Option<Vec<(SyllabusEntry, Standing)>>> {
    let Some(loaded) = load(db, exam_plan_id).await? else {
        return Ok(None);
    };
    let mut mastery: HashMap<String, ConceptMastery> = HashMap::new();
    for course in &loaded.view.courses {
        let records = concept_mastery(db, &course.id, now).await?;
        mastery.extend(records.into_iter().map(|one| (one.concept_id.clone(), one)));
    }
    Ok(Some(
        loaded
            .view
            .items
            .into_iter()
            .map(|entry| {
                let at = standing(&entry, &mastery);
                (entry, at)
            })
            .collect(),
    ))
}

// ---------------------------------------------------------------------------
// 同步

pub async fn synced_payload(
    tx: &mut Transaction<'_, Sqlite>,
    id: &str,
) -> AppResult<Option<Value>> {
    let row: Option<(String, String, String, Option<i64>, i64)> = sqlx::query_as(
        "SELECT source_text, items_json, mapping_json, mapped_at, created_at
         FROM exam_syllabi WHERE exam_plan_id=?",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((source, items, mapping, mapped_at, created_at)) = row else {
        return Ok(None);
    };
    let items: Value = serde_json::from_str(&items).unwrap_or_else(|_| json!([]));
    let mapping: Value = serde_json::from_str(&mapping).unwrap_or_else(|_| json!({}));
    Ok(Some(json!({
        "examID": id, "source": source, "items": items, "mapping": mapping,
        "mappedAt": mapped_at, "createdAt": created_at,
    })))
}

/// 别的设备送来的同样不可信：条目按本机的规矩再理一遍，对应关系只留认得的条目、限长。
fn validate_synced(payload: &Value) -> Option<(String, Vec<SyllabusItem>, Mapping)> {
    let source: String = payload
        .get("source")?
        .as_str()?
        .chars()
        .take(MAX_SOURCE_CHARS)
        .collect();
    let items: Vec<SyllabusItem> = serde_json::from_value(payload.get("items")?.clone()).ok()?;
    // id 用对端给的：两边版本不同、算 id 的办法变了，对应关系也还对得上。
    let items = clean_items(items, false);
    if items.is_empty() {
        return None;
    }
    let ids: HashSet<&str> = items.iter().map(|item| item.id.as_str()).collect();
    let mut mapping: Mapping = payload
        .get("mapping")
        .and_then(|value| serde_json::from_value(value.clone()).ok())
        .unwrap_or_default();
    mapping.retain(|id, _| ids.contains(id.as_str()));
    for mapped in mapping.values_mut() {
        mapped
            .concepts
            .retain(|name| !name.trim().is_empty() && name.chars().count() <= MAX_NAME_CHARS);
        mapped.concepts.truncate(MAX_SYNCED_CONCEPTS);
        mapped.hits.truncate(MAX_HITS);
    }
    Some((source, items, mapping))
}

/// 落一条收进来的考纲；内容不对就跳过（返回 false）。
pub async fn apply_synced(
    tx: &mut Transaction<'_, Sqlite>,
    id: &str,
    payload: &Value,
    updated_at: i64,
) -> AppResult<bool> {
    let Some((source, items, mapping)) = validate_synced(payload) else {
        return Ok(false);
    };
    sqlx::query(
        "INSERT INTO exam_syllabi(exam_plan_id,source_text,items_json,mapping_json,mapped_at,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(exam_plan_id) DO UPDATE SET source_text=excluded.source_text,
           items_json=excluded.items_json, mapping_json=excluded.mapping_json,
           mapped_at=excluded.mapped_at, created_at=excluded.created_at, updated_at=excluded.updated_at",
    )
    .bind(id)
    .bind(source)
    .bind(serde_json::to_string(&items)?)
    .bind(serde_json::to_string(&mapping)?)
    .bind(payload.get("mappedAt").and_then(Value::as_i64))
    .bind(payload.get("createdAt").and_then(Value::as_i64).unwrap_or(0))
    .bind(updated_at)
    .execute(&mut **tx)
    .await?;
    Ok(true)
}

// ---------------------------------------------------------------------------
// 命令

/// 边打边预览：认出哪几条、跳过了几行。
#[tauri::command]
pub async fn cmd_preview_syllabus(text: String) -> AppResult<SyllabusPreview> {
    Ok(parse_syllabus(&text))
}

/// 读一份 Word 考纲的文字（内容走原始请求体）。标题写成 `#`，好认出层级：
/// Word 自动编号的「一、」不在文字里，只剩标题样式能看出哪行是小节。
#[tauri::command]
pub async fn cmd_syllabus_docx_text(request: tauri::ipc::Request<'_>) -> AppResult<String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(AppError::Other("Word 内容应以二进制传入".into()));
    };
    let bytes = bytes.clone();
    let draft = tauri::async_runtime::spawn_blocking(move || {
        crate::pipeline::document::parse_docx(&bytes, "")
    })
    .await
    .map_err(|error| AppError::Other(format!("解析文档时出错：{error}")))??;
    let mut lines: Vec<String> = Vec::new();
    for block in draft.pages.iter().flat_map(|page| &page.blocks) {
        match block.heading {
            Some(level) => lines.push(format!(
                "{} {}",
                "#".repeat(usize::from(level.clamp(1, 4))),
                block.text.replace('\n', " ")
            )),
            None => lines.push(block.text.clone()),
        }
    }
    Ok(lines.join("\n"))
}

#[tauri::command]
pub async fn cmd_syllabus_briefs(state: State<'_, AppState>) -> AppResult<Vec<SyllabusBrief>> {
    list_briefs(&state.db).await
}

#[tauri::command]
pub async fn cmd_save_syllabus(
    state: State<'_, AppState>,
    exam_plan_id: String,
    source: String,
    items: Vec<SyllabusItem>,
) -> AppResult<()> {
    save_syllabus(&state.db, &exam_plan_id, &source, items).await
}

#[tauri::command]
pub async fn cmd_delete_syllabus(
    state: State<'_, AppState>,
    exam_plan_id: String,
) -> AppResult<()> {
    delete_syllabus(&state.db, &exam_plan_id).await
}

/// 一场考试的考纲对照；没导入过是 null。
#[tauri::command]
pub async fn cmd_syllabus(
    state: State<'_, AppState>,
    exam_plan_id: String,
) -> AppResult<Option<SyllabusView>> {
    let running = state.is_running(&task_id(&exam_plan_id));
    Ok(load(&state.db, &exam_plan_id)
        .await?
        .map(|loaded| SyllabusView {
            running,
            ..loaded.view
        }))
}

/// 手动改一条对上了哪些知识点；`concept_ids` 给 null 是恢复自动对照。
#[tauri::command]
pub async fn cmd_set_syllabus_match(
    state: State<'_, AppState>,
    exam_plan_id: String,
    item_id: String,
    concept_ids: Option<Vec<String>>,
    partial: bool,
) -> AppResult<()> {
    set_match(&state.db, &exam_plan_id, &item_id, concept_ids, partial).await
}

#[derive(Debug, Clone, Copy, Serialize)]
struct MapProgress {
    done: usize,
    total: usize,
}

/// 对照：没对过的、找不到了的，课程重新分析过的话加上当时没对上的。全对好了就什么都不做。
/// 进度走 `syllabus-map:<考试 id>` 事件；离开页面也接着跑，回来还看得到进度。
#[tauri::command]
pub async fn cmd_map_syllabus(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    exam_plan_id: String,
) -> AppResult<()> {
    let registration = state
        .register_task_if_free(&task_id(&exam_plan_id))
        .ok_or_else(|| AppError::Conflict("正在对照这份考纲".into()))?;
    let cancel = registration.cancel_token();
    let started = chrono::Utc::now().timestamp_millis();
    let loaded = load(&state.db, &exam_plan_id)
        .await?
        .ok_or_else(|| AppError::NotFound("这场考试还没有考纲".into()))?;
    if loaded.to_map.is_empty() {
        return Ok(());
    }
    let courses = &loaded.view.courses;
    let Some(first) = courses.iter().find(|course| course.concepts > 0) else {
        return Err(AppError::Other(
            "课程里还没有知识点，先在课程知识页分析课程".into(),
        ));
    };
    // 名字全对得上时用不着模型，没配也不拦；真要用时 map_items 会报「尚未配置」。
    let provider =
        crate::commands::ai::provider_for_db(&state.db, crate::llm::profiles::AiTask::Analysis)
            .await?;
    let event = format!("syllabus-map:{exam_plan_id}");
    let mapped = crate::usage_log::scoped(
        // 用量按课程记：考几门课的记在第一门有知识点的课上。
        crate::usage_log::UsageScope::course(&first.id),
        syllabus_map::map_items(
            &state.db,
            provider.as_ref(),
            &course_ids(courses),
            &loaded.to_map,
            &cancel,
            &mut |done, total| {
                let _ = app.emit(&event, MapProgress { done, total });
            },
        ),
    )
    .await?;
    if mapped.is_empty() {
        return Ok(());
    }
    let complete = mapped.len() == loaded.to_map.len();
    store_mapped(&state.db, &exam_plan_id, mapped, started, complete).await
}

#[tauri::command]
pub async fn cmd_cancel_map_syllabus(
    state: State<'_, AppState>,
    exam_plan_id: String,
) -> AppResult<()> {
    state.cancel(&task_id(&exam_plan_id));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::courses::create_course;
    use crate::commands::exam_plans::{delete_plan, save_plan};
    use crate::pipeline::syllabus_map::Hit;
    use std::slice::from_ref;

    async fn seed() -> (Db, String, String) {
        let db = Db::connect_and_migrate(&crate::db::test_db_path("exam_syllabi"))
            .await
            .unwrap();
        let course = create_course(&db, "高等数学".into(), "/tmp".into())
            .await
            .unwrap()
            .id;
        let exam = save_plan(&db, None, from_ref(&course), "期末考试", "2027-01-10")
            .await
            .unwrap()
            .id;
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,file_path,source_type,data_dir,order_index,processed_status,created_at)
             VALUES ('v1',?,'第一讲','','local','',0,'done',0)",
        )
        .bind(&course)
        .execute(&db.pool)
        .await
        .unwrap();
        (db, course, exam)
    }

    async fn concept(db: &Db, course: &str, id: &str, name: &str, aliases: &str, at: i64) {
        sqlx::query(
            "INSERT INTO concepts(id,course_id,name,aliases,created_at) VALUES (?,?,?,?,?)",
        )
        .bind(id)
        .bind(course)
        .bind(name)
        .bind(aliases)
        .bind(at)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    fn to(names: &[&str], hits: &[(&str, i64)]) -> Mapped {
        Mapped {
            concepts: names.iter().map(|name| name.to_string()).collect(),
            coverage: if names.is_empty() {
                Coverage::None
            } else {
                Coverage::Full
            },
            manual: false,
            hits: hits
                .iter()
                .map(|(video_id, ms)| Hit {
                    video_id: video_id.to_string(),
                    ms: *ms,
                })
                .collect(),
        }
    }

    /// 一次对完了的。
    async fn stored(db: &Db, exam: &str, mapped: Vec<(String, Mapped)>) -> AppResult<()> {
        let now = chrono::Utc::now().timestamp_millis();
        store_mapped(db, exam, mapped, now, true).await
    }

    async fn states(db: &Db, exam: &str) -> (Vec<SyllabusState>, usize) {
        let view = load(db, exam).await.unwrap().unwrap().view;
        (
            view.items.iter().map(|item| item.state).collect(),
            view.to_map,
        )
    }

    #[tokio::test]
    async fn results_follow_concept_names_through_a_reanalysis() {
        use SyllabusState::*;
        let (db, course, exam) = seed().await;
        concept(&db, &course, "k1", "极限", "[]", 10).await;
        concept(&db, &course, "k2", "连续", "[]", 10).await;
        let items = parse_syllabus("理解极限\n理解连续\n了解单调性\n了解渐近线").items;
        save_syllabus(&db, &exam, "原文", items.clone())
            .await
            .unwrap();
        assert_eq!(states(&db, &exam).await, (vec![Pending; 4], 4));

        stored(
            &db,
            &exam,
            vec![
                (items[0].id.clone(), to(&["极限"], &[])),
                (items[1].id.clone(), to(&["连续"], &[])),
                (items[2].id.clone(), to(&[], &[("v1", 5_000)])),
                (items[3].id.clone(), to(&[], &[])),
                ("不在考纲里的".into(), to(&["极限"], &[])),
            ],
        )
        .await
        .unwrap();
        assert_eq!(
            states(&db, &exam).await,
            (vec![Concepts, Concepts, Mentioned, Gap], 0)
        );
        assert_eq!(
            load(&db, &exam).await.unwrap().unwrap().view.items[3].topic,
            "渐近线"
        );

        // 重新分析：id 全换了；「极限」成了别名，「连续」没了。
        sqlx::query("DELETE FROM concepts")
            .execute(&db.pool)
            .await
            .unwrap();
        let later = chrono::Utc::now().timestamp_millis() + 60_000;
        concept(&db, &course, "n1", "函数极限", r#"["极限"]"#, later).await;
        let view = load(&db, &exam).await.unwrap().unwrap();
        assert_eq!(view.view.items[0].concepts[0].id, "n1");
        assert_eq!(view.view.items[1].state, Lost);
        // 找不到的要重新对；当时没对上的，知识点变了也再对一遍。
        assert_eq!(
            view.to_map
                .iter()
                .map(|item| item.text.as_str())
                .collect::<Vec<_>>(),
            ["理解连续", "了解单调性", "了解渐近线"]
        );

        // 重新对到一半停了：剩下的还等着；对完了才算数。
        let first = vec![(items[1].id.clone(), to(&["函数极限"], &[]))];
        store_mapped(&db, &exam, first, later + 1, false)
            .await
            .unwrap();
        assert_eq!(states(&db, &exam).await.1, 2);
        let rest = vec![
            (items[2].id.clone(), to(&[], &[("v1", 5_000)])),
            (items[3].id.clone(), to(&[], &[])),
        ];
        store_mapped(&db, &exam, rest, later + 1, true)
            .await
            .unwrap();
        assert_eq!(states(&db, &exam).await.1, 0);

        // 那一讲删了，「讲到过」也得重新找。
        sqlx::query("UPDATE videos SET deleted_at=1")
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(states(&db, &exam).await.0[2], Lost);
    }

    #[tokio::test]
    async fn importing_again_keeps_what_did_not_change() {
        let (db, course, exam) = seed().await;
        concept(&db, &course, "k1", "极限", "[]", 10).await;
        let items = parse_syllabus("理解极限\n了解渐近线").items;
        save_syllabus(&db, &exam, "一", items.clone())
            .await
            .unwrap();
        stored(&db, &exam, vec![(items[0].id.clone(), to(&["极限"], &[]))])
            .await
            .unwrap();

        // 预览里改过字的条目换了 id，要重新对；没动的留着。
        let mut edited = items.clone();
        edited[1].text = "会求渐近线".into();
        save_syllabus(&db, &exam, "二", edited).await.unwrap();
        let view = load(&db, &exam).await.unwrap().unwrap().view;
        assert_eq!(view.source_text, "二");
        assert_eq!(view.items[0].state, SyllabusState::Concepts);
        assert_ne!(view.items[1].id, items[1].id);
        assert_eq!(
            (view.items[1].state, view.to_map),
            (SyllabusState::Pending, 1)
        );

        assert!(save_syllabus(&db, &exam, "三", Vec::new()).await.is_err());
        assert!(save_syllabus(&db, "没这场", "三", items).await.is_err());
        assert_eq!(list_briefs(&db).await.unwrap()[0].items, 2);

        delete_plan(&db, &exam).await.unwrap();
        assert!(
            list_briefs(&db).await.unwrap().is_empty(),
            "考试删了考纲跟着删"
        );
    }

    #[tokio::test]
    async fn a_hand_picked_match_is_never_redone() {
        let (db, _course, exam) = seed().await;
        let items = parse_syllabus("理解极限").items;
        save_syllabus(&db, &exam, "", items.clone()).await.unwrap();
        let mut picked = to(&["没了的知识点"], &[]);
        picked.manual = true;
        stored(&db, &exam, vec![(items[0].id.clone(), picked)])
            .await
            .unwrap();
        stored(&db, &exam, vec![(items[0].id.clone(), to(&["别的"], &[]))])
            .await
            .unwrap();
        let mut tx = db.begin_write().await.unwrap();
        let mapping = load_mapping(&mut tx, &exam).await.unwrap();
        assert_eq!(mapping[&items[0].id].concepts, ["没了的知识点"]);
        drop(tx);
        assert_eq!(states(&db, &exam).await, (vec![SyllabusState::Lost], 0));
    }

    #[tokio::test]
    async fn matches_changed_by_hand_stick_until_the_user_lets_go() {
        use SyllabusState::*;
        let (db, course, exam) = seed().await;
        concept(&db, &course, "k1", "极限", "[]", 10).await;
        concept(&db, &course, "k2", "连续", "[]", 10).await;
        sqlx::query("INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text) VALUES ('v1',0,8000,9000,'单调性就是一直往上走')")
            .execute(&db.pool)
            .await
            .unwrap();
        let items = parse_syllabus("理解极限\n了解单调性\n了解渐近线").items;
        let id = |at: usize| items[at].id.as_str();
        save_syllabus(&db, &exam, "", items.clone()).await.unwrap();
        stored(
            &db,
            &exam,
            items
                .iter()
                .map(|item| (item.id.clone(), to(&["极限"], &[])))
                .collect(),
        )
        .await
        .unwrap();
        let view = || async { load(&db, &exam).await.unwrap().unwrap().view };

        // 换成两个知识点，只讲到一部分。
        let two = vec!["k2".to_string(), "k1".to_string(), "k2".to_string()];
        set_match(&db, &exam, id(0), Some(two), true).await.unwrap();
        let first = view().await.items.remove(0);
        assert_eq!(
            (first.state, first.partial, first.manual),
            (Concepts, true, true)
        );
        assert_eq!(
            first
                .concepts
                .iter()
                .map(|one| one.id.as_str())
                .collect::<Vec<_>>(),
            ["k2", "k1"]
        );

        // 「哪个都不对」：讲稿里提过的写讲到过，没提过的才是课里没讲。
        for at in [1, 2] {
            set_match(&db, &exam, id(at), Some(Vec::new()), false)
                .await
                .unwrap();
        }
        let now = view().await;
        assert_eq!(now.items[1].state, Mentioned);
        assert_eq!(now.items[1].hits[0].start_ms, 8_000);
        assert_eq!(now.items[2].state, Gap);
        assert!(!now.items[2].partial);

        // 重新分析、重新对照都不动它；恢复自动以后才重新对。
        stored(&db, &exam, vec![(items[2].id.clone(), to(&["极限"], &[]))])
            .await
            .unwrap();
        assert_eq!(
            states(&db, &exam).await,
            (vec![Concepts, Mentioned, Gap], 0)
        );
        set_match(&db, &exam, id(2), None, false).await.unwrap();
        assert_eq!(
            states(&db, &exam).await,
            (vec![Concepts, Mentioned, Pending], 1)
        );

        // 知识点、条目已经不在了：说清楚，不写半截。
        assert!(
            set_match(&db, &exam, id(0), Some(vec!["没了".into()]), false)
                .await
                .is_err()
        );
        assert!(
            set_match(&db, &exam, "没这条", Some(vec!["k1".into()]), false)
                .await
                .is_err()
        );
        assert!(set_match(&db, &exam, "没这条", Some(Vec::new()), false)
            .await
            .is_err());
        assert!(set_match(&db, "没这场", id(0), None, false).await.is_err());
        assert_eq!(view().await.items[0].concepts.len(), 2);
    }

    #[tokio::test]
    async fn a_concept_is_asked_for_at_its_strictest_level() {
        let (db, course, exam) = seed().await;
        for (id, name) in [
            ("k1", "极限"),
            ("k2", "连续"),
            ("k3", "导数"),
            ("k4", "级数"),
        ] {
            concept(&db, &course, id, name, "[]", 10).await;
        }
        let items = parse_syllabus("了解极限\n会求极限\n理解连续\n了解导数").items;
        save_syllabus(&db, &exam, "", items.clone()).await.unwrap();
        assert!(
            concept_ranks(&db, &exam, from_ref(&course))
                .await
                .unwrap()
                .is_empty(),
            "还没对照"
        );
        let names = ["极限", "极限", "连续", "导数"];
        stored(
            &db,
            &exam,
            items
                .iter()
                .zip(names)
                .map(|(item, name)| (item.id.clone(), to(&[name], &[])))
                .collect(),
        )
        .await
        .unwrap();
        let ranks = concept_ranks(&db, &exam, from_ref(&course)).await.unwrap();
        let expected = [("k1", 0), ("k2", 1), ("k3", 2)];
        assert_eq!(
            ranks,
            HashMap::from(expected.map(|(id, rank)| (id.to_string(), rank)))
        );
        assert!(concept_ranks(&db, &exam, &["别的课".into()])
            .await
            .unwrap()
            .is_empty());
        assert!(concept_ranks(&db, "没这场", from_ref(&course))
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn an_exam_over_two_courses_is_read_across_both() {
        use SyllabusState::*;
        let (db, calculus, exam) = seed().await;
        let algebra = create_course(&db, "线性代数".into(), "/tmp".into())
            .await
            .unwrap()
            .id;
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,file_path,source_type,data_dir,order_index,processed_status,created_at)
             VALUES ('v2',?,'行列式','','local','',0,'done',0)",
        )
        .bind(&algebra)
        .execute(&db.pool)
        .await
        .unwrap();
        concept(&db, &calculus, "k1", "极限", "[]", 10).await;
        concept(&db, &calculus, "k2", "方程组", r#"["线性方程组"]"#, 10).await;
        concept(&db, &algebra, "k3", "线性方程组", "[]", 10).await;
        concept(&db, &algebra, "k4", "行列式", "[]", 10).await;
        let items = parse_syllabus("理解极限\n掌握线性方程组\n掌握行列式\n了解特征值").items;
        save_syllabus(&db, &exam, "", items.clone()).await.unwrap();
        let id = |index: usize| items[index].id.clone();
        let mut half = to(&["方程组"], &[]);
        half.coverage = Coverage::Partial;
        stored(
            &db,
            &exam,
            vec![
                (id(0), to(&["极限"], &[])),
                (id(1), half),
                (id(2), to(&[], &[])),
                (id(3), to(&[], &[])),
            ],
        )
        .await
        .unwrap();
        assert_eq!(
            states(&db, &exam).await,
            (vec![Concepts, Concepts, Gap, Gap], 0)
        );

        // 加了一门课：当时没对上的、只对上一部分的要到新课里再找一遍，对全了的不动。
        let both = [calculus.clone(), algebra.clone()];
        save_plan(&db, Some(&exam), &both, "考研数学", "2027-01-10")
            .await
            .unwrap();
        assert_eq!(states(&db, &exam).await.1, 3);
        let mut matched = to(&["行列式"], &[]);
        matched.hits.clear();
        stored(
            &db,
            &exam,
            vec![
                (id(1), to(&["方程组"], &[])),
                (id(2), matched),
                (id(3), to(&[], &[("v2", 5_000)])),
            ],
        )
        .await
        .unwrap();
        let view = load(&db, &exam).await.unwrap().unwrap().view;
        assert_eq!(view.to_map, 0);
        assert_eq!(
            view.courses
                .iter()
                .map(|course| (course.name.as_str(), course.concepts))
                .collect::<Vec<_>>(),
            [("高等数学", 2), ("线性代数", 2)]
        );
        // 两门课里都有的只列一个，另一门课里的 id 跟着它。
        let shared = &view.items[1].concepts;
        assert_eq!(shared.len(), 1);
        assert_eq!(
            (shared[0].id.as_str(), &shared[0].course_id),
            ("k2", &calculus)
        );
        let twin = ConceptTwin {
            id: "k3".into(),
            course_id: algebra.clone(),
        };
        assert_eq!(shared[0].twins, [twin]);
        // 自己改时挑了线代里重名的那个，存的还是同一个。
        set_match(&db, &exam, &id(3), Some(vec!["k3".into()]), false)
            .await
            .unwrap();
        let by_hand = load(&db, &exam).await.unwrap().unwrap().view;
        assert_eq!(&by_hand.items[3].concepts, shared);
        set_match(&db, &exam, &id(3), None, false).await.unwrap();
        stored(&db, &exam, vec![(id(3), to(&[], &[("v2", 5_000)]))])
            .await
            .unwrap();
        assert_eq!(view.items[2].concepts[0].course_id, algebra);
        assert_eq!(view.items[3].hits[0].course_id, algebra);

        // 只抽线代的卷子也认得那个重名的。
        let ranks = concept_ranks(&db, &exam, from_ref(&algebra)).await.unwrap();
        assert_eq!((ranks["k2"], ranks["k3"], ranks["k4"]), (0, 0, 0));

        // 只改名字、改日期不用重新对。
        save_plan(&db, Some(&exam), &both, "考研数学一", "2027-01-11")
            .await
            .unwrap();
        assert_eq!(states(&db, &exam).await.1, 0);
        // 线代进了回收站：它的知识点、出处都不算了。
        sqlx::query("UPDATE courses SET deleted_at=1 WHERE id=?")
            .bind(&algebra)
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(
            states(&db, &exam).await,
            (vec![Concepts, Concepts, Lost, Lost], 2)
        );
    }

    #[test]
    fn standing_only_looks_at_facts() {
        // 和前端 `lib/syllabus.test.ts` 的几组一一对上。
        let entry = |state, ids: &[&str], partial| SyllabusEntry {
            id: "s".into(),
            section: String::new(),
            text: "理解极限".into(),
            level: None,
            level_in_text: true,
            topic: "极限".into(),
            state,
            partial,
            concepts: ids
                .iter()
                .map(|id| SyllabusConcept {
                    id: id.to_string(),
                    course_id: "c".into(),
                    name: id.to_string(),
                    twins: vec![ConceptTwin {
                        id: format!("{id}2"),
                        course_id: "c2".into(),
                    }],
                })
                .collect(),
            hits: Vec::new(),
            manual: false,
        };
        let record =
            |id: &str, clear: bool, retention: Option<f64>, open_mistakes| ConceptMastery {
                concept_id: id.into(),
                cards: 1,
                reviewed: i64::from(retention.is_some()),
                retention,
                last_reviewed: None,
                open_mistakes,
                feynman: clear.then(|| crate::commands::study_marks::FeynmanEvidence {
                    covered: 4,
                    total: 4,
                    wrong: 0,
                    clear: true,
                    asked: 0,
                    at: 0,
                }),
                guessed_right: 0,
                sure_wrong: 0,
                variants: 0,
                variants_right: 0,
            };
        let at = |entry: SyllabusEntry, records: Vec<ConceptMastery>| {
            let by_id = records
                .into_iter()
                .map(|one| (one.concept_id.clone(), one))
                .collect();
            standing(&entry, &by_id)
        };
        use SyllabusState::*;
        let one = || entry(Concepts, &["a"], false);
        assert_eq!(
            at(one(), vec![record("a", true, None, 0)]),
            Standing::Mastered
        );
        assert_eq!(
            at(one(), vec![record("a", false, Some(0.7), 0)]),
            Standing::Mastered
        );
        assert_eq!(
            at(one(), vec![record("a", false, Some(0.69), 0)]),
            Standing::Practiced
        );
        assert_eq!(
            at(one(), vec![record("a", false, None, 0)]),
            Standing::Untouched
        );
        assert_eq!(at(one(), Vec::new()), Standing::Untouched);
        assert_eq!(
            at(one(), vec![record("a", true, None, 1)]),
            Standing::Practiced
        );
        // 另一门课里的同一个知识点：在哪门课里学会的都算会。
        assert_eq!(
            at(
                one(),
                vec![
                    record("a", false, Some(0.4), 0),
                    record("a2", true, None, 0)
                ]
            ),
            Standing::Mastered
        );
        assert_eq!(
            at(one(), vec![record("a2", false, Some(0.4), 0)]),
            Standing::Practiced
        );
        let partly = entry(Concepts, &["a"], true);
        assert_eq!(
            at(partly, vec![record("a", true, None, 0)]),
            Standing::Practiced
        );
        let two = entry(Concepts, &["a", "b"], false);
        assert_eq!(
            at(two, vec![record("a", true, None, 0)]),
            Standing::Practiced
        );
        assert_eq!(
            at(entry(Mentioned, &[], false), Vec::new()),
            Standing::Mentioned
        );
        assert_eq!(at(entry(Gap, &[], false), Vec::new()), Standing::Gap);
        assert_eq!(at(entry(Lost, &[], false), Vec::new()), Standing::Unmapped);
    }

    #[test]
    fn synced_syllabi_are_checked_before_they_land() {
        let good = json!({
            "source": "原文",
            "items": [{"id":"a","section":"","text":"理解极限","level":"understand"},
                      {"id":"a","section":"","text":"重复的 id","level":null}],
            "mapping": {"a":{"concepts":["极限",""],"coverage":"full","hits":[]},
                        "b":{"concepts":["没这条"]}},
        });
        let (_, items, mapping) = validate_synced(&good).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "a", "id 用对端给的");
        assert_eq!(mapping.len(), 1);
        assert_eq!(mapping["a"].concepts, ["极限"]);
        assert!(validate_synced(&json!({"source":"", "items":[]})).is_none());
        assert!(validate_synced(&json!({"items":"坏的"})).is_none());
    }
}
