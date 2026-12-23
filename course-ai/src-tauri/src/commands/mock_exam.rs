//! 模拟考：从一门课各讲的练习题里抽一套卷子，限时作答，交卷前不判对错。
//!
//! - 只抽能当场判分的题（单选、多选、判断、填空）；改错和简答要模型判，不进卷子。
//! - 按知识点抽：先把题按出处时间归到知识点上，同一知识点的题打乱后轮流各取一道，
//!   让一套卷子尽量多覆盖几个知识点；还有错题没赢回来、记得不牢的知识点先轮到，
//!   从没复习过的其次。归不到知识点的题按讲各算一组。题干一样的只留一道。
//! - 卷面按题型分大题（单选、多选、判断、填空），每道题按题型给建议用时，加起来就是限时。
//! - 交卷时前端已经判好每道题（填空要问计算引擎，和练习同一套判法），后端只管记：
//!   每道答了的题走练习同一条路（`record_quiz_answer`：记学习事件，答错、对一部分的进错题本），
//!   没答的不算知识上的证据，不进错题本；成绩存 `mock_exams`，只存本机。

use crate::commands::courses::AppState;
use crate::commands::quiz_answers::record_quiz_answer;
use crate::commands::srs::{concept_for_card, course_occurrences_by_video, occ_for};
use crate::commands::study_marks::concept_mastery;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use tauri::State;

/// 一套卷子能选的题数。
pub const PAPER_SIZES: [usize; 3] = [10, 20, 30];
/// 能当场判分、进得了卷子的题型，也是卷面上大题的先后。
const OBJECTIVE_KINDS: [&str; 4] = ["single", "multi", "judge", "fill"];
/// 前置知识点「记得不牢」的界线，和知识点页的提醒一致。
const WEAK_RETENTION: f64 = 0.7;
const OUTCOMES: [&str; 4] = ["correct", "partial", "wrong", "blank"];
/// 历次成绩最多列几次。
const HISTORY_LIMIT: i64 = 20;

/// 卷子上的一道题。题目原样带上（前端和练习同一套清洗、渲染、判分）。
#[derive(Debug, Serialize, Clone)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PaperQuestion {
    pub video_id: String,
    pub video_title: String,
    pub concept_id: Option<String>,
    pub concept_name: Option<String>,
    pub question: Value,
    /// 这道题的建议用时。
    pub time_ms: i64,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct MockExamPaper {
    pub course_id: String,
    /// 这门课一共有几道能进卷子的题（去重后）。
    pub available: usize,
    pub questions: Vec<PaperQuestion>,
    pub time_limit_ms: i64,
}

/// 交卷时每道题的结果。outcome 为 correct / partial / wrong / blank（没答）。
#[derive(Debug, Deserialize)]
pub struct MockAnswer {
    pub video_id: String,
    pub stem: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub outcome: String,
    pub elapsed_ms: i64,
    pub concept_id: Option<String>,
    /// 答的是什么（没答是空）。
    #[serde(default)]
    pub answer: Option<String>,
}

#[derive(Debug, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct MockExamSummary {
    pub id: String,
    pub name: Option<String>,
    pub started_at: i64,
    pub finished_at: i64,
    pub time_limit_ms: i64,
    pub total: i64,
    pub correct: i64,
    pub partial: i64,
    pub wrong: i64,
    pub blank: i64,
    /// 百分制：答对算一题，对一部分算半题。
    pub score: i64,
}

#[derive(Debug, Serialize, PartialEq)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct MockExamResult {
    pub summary: MockExamSummary,
    /// 这次收进错题本的题数。
    pub filed: i64,
    /// 上一次的分数，第一次考没有。
    pub previous_score: Option<i64>,
}

/// 每道题的建议用时：判断、单选一分钟，多选、填空一分半。
fn suggested_time_ms(kind: &str) -> i64 {
    match kind {
        "multi" | "fill" => 90_000,
        _ => 60_000,
    }
}

pub(crate) fn normalized_stem(stem: &str) -> String {
    stem.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 能进卷子的题：题型认得、有题干、答案形状对得上（选择题要有选项，填空答案是字符串）。
pub(crate) fn objective_kind(question: &Value) -> Option<&'static str> {
    let kind = question
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("single");
    let kind = OBJECTIVE_KINDS.iter().copied().find(|one| *one == kind)?;
    let stem = question.get("stem").and_then(Value::as_str)?.trim();
    if stem.is_empty() {
        return None;
    }
    let answer = question.get("answer")?;
    let options_ok = question
        .get("options")
        .and_then(Value::as_array)
        .is_some_and(|options| options.len() >= 2 && options.iter().all(Value::is_string));
    let ok = match kind {
        "single" => options_ok && answer.is_string(),
        "multi" => options_ok && (answer.is_array() || answer.is_string()),
        "judge" => answer.is_boolean(),
        "fill" => answer.as_str().is_some_and(|text| !text.trim().is_empty()),
        _ => false,
    };
    ok.then_some(kind)
}

/// 可复现的小随机数（splitmix64）：测试里给定种子，卷子就是固定的那一套。
pub(crate) struct Shuffle(pub(crate) u64);

impl Shuffle {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    pub(crate) fn shuffle<T>(&mut self, items: &mut [T]) {
        for i in (1..items.len()).rev() {
            let j = (self.next() % (i as u64 + 1)) as usize;
            items.swap(i, j);
        }
    }
}

/// 一门课里所有能进卷子的题（题干去重，按讲的先后）。
async fn course_objective_questions(db: &Db, course_id: &str) -> AppResult<Vec<PaperQuestion>> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT v.id, v.title, q.questions_json
         FROM videos v JOIN quizzes q ON q.video_id = v.id
         WHERE v.course_id = ? AND v.deleted_at IS NULL
         ORDER BY v.order_index, v.created_at",
    )
    .bind(course_id)
    .fetch_all(&db.pool)
    .await?;
    let by_video = course_occurrences_by_video(db, course_id).await?;
    let names: HashMap<String, String> =
        sqlx::query_as::<_, (String, String)>("SELECT id, name FROM concepts WHERE course_id = ?")
            .bind(course_id)
            .fetch_all(&db.pool)
            .await?
            .into_iter()
            .collect();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (video_id, title, raw) in rows {
        let Ok(Value::Array(questions)) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        for question in questions {
            let Some(kind) = objective_kind(&question) else {
                continue;
            };
            let stem = question["stem"].as_str().unwrap_or_default();
            if !seen.insert(normalized_stem(stem)) {
                continue;
            }
            let ref_ms = question.get("ref_ms").and_then(Value::as_i64);
            let concept_id = concept_for_card(ref_ms, occ_for(&by_video, Some(&video_id)));
            out.push(PaperQuestion {
                video_id: video_id.clone(),
                video_title: title.clone(),
                concept_name: concept_id.as_ref().and_then(|id| names.get(id).cloned()),
                concept_id,
                question,
                time_ms: suggested_time_ms(kind),
            });
        }
    }
    Ok(out)
}

/// 抽一套：按知识点分组、组内打乱，薄弱的组先轮到，轮流各取一道直到够数；再按题型排成大题。
pub async fn draw_paper(
    db: &Db,
    course_id: &str,
    size: usize,
    seed: u64,
    now: i64,
) -> AppResult<MockExamPaper> {
    if !PAPER_SIZES.contains(&size) {
        return Err(AppError::Other(format!("unsupported paper size: {size}")));
    }
    let pool = course_objective_questions(db, course_id).await?;
    let available = pool.len();
    // 0：有错题没赢回来或记得不牢；1：从没复习过（或没有依据）；2：复习过、记得住。
    let priority: HashMap<String, u8> = concept_mastery(db, course_id, now)
        .await?
        .into_iter()
        .map(|item| {
            let weak = item.open_mistakes > 0
                || item
                    .retention
                    .is_some_and(|retention| retention < WEAK_RETENTION);
            let level = if weak {
                0
            } else if item.reviewed == 0 {
                1
            } else {
                2
            };
            (item.concept_id, level)
        })
        .collect();

    let mut groups: Vec<(String, Vec<PaperQuestion>)> = Vec::new();
    for question in pool {
        let key = question
            .concept_id
            .clone()
            .unwrap_or_else(|| format!("video:{}", question.video_id));
        match groups.iter_mut().find(|(one, _)| *one == key) {
            Some((_, items)) => items.push(question),
            None => groups.push((key, vec![question])),
        }
    }
    let mut rng = Shuffle(seed);
    for (_, items) in groups.iter_mut() {
        rng.shuffle(items);
    }
    rng.shuffle(&mut groups);
    // 稳定排序：同一档里保留上面打乱后的先后。
    groups.sort_by_key(|(key, _)| priority.get(key).copied().unwrap_or(1));

    let mut picked = Vec::new();
    let mut round = 0;
    while picked.len() < size {
        let mut took = false;
        for (_, items) in &groups {
            if picked.len() >= size {
                break;
            }
            if let Some(question) = items.get(round) {
                picked.push(question.clone());
                took = true;
            }
        }
        if !took {
            break;
        }
        round += 1;
    }
    picked.sort_by_key(|question| {
        let kind = objective_kind(&question.question).unwrap_or("single");
        OBJECTIVE_KINDS
            .iter()
            .position(|one| *one == kind)
            .unwrap_or(0)
    });
    let time_limit_ms = picked.iter().map(|question| question.time_ms).sum();
    Ok(MockExamPaper {
        course_id: course_id.to_string(),
        available,
        questions: picked,
        time_limit_ms,
    })
}

fn score_of(total: i64, correct: i64, partial: i64) -> i64 {
    if total == 0 {
        return 0;
    }
    ((correct as f64 + partial as f64 * 0.5) / total as f64 * 100.0).round() as i64
}

/// 交卷：答了的题逐道记成练习作答（错的进错题本），成绩存一行。
pub async fn submit_paper(
    db: &Db,
    course_id: &str,
    name: Option<&str>,
    started_at: i64,
    time_limit_ms: i64,
    answers: &[MockAnswer],
    now: i64,
) -> AppResult<MockExamResult> {
    if answers.is_empty() {
        return Err(AppError::Other("empty mock exam".into()));
    }
    if let Some(bad) = answers
        .iter()
        .find(|answer| !OUTCOMES.contains(&answer.outcome.as_str()))
    {
        return Err(AppError::Other(format!(
            "unknown mock exam outcome: {}",
            bad.outcome
        )));
    }
    let previous_score: Option<i64> = sqlx::query_scalar(
        "SELECT score FROM mock_exams WHERE course_id = ? ORDER BY finished_at DESC LIMIT 1",
    )
    .bind(course_id)
    .fetch_optional(&db.pool)
    .await?;

    let mut filed = 0;
    for answer in answers.iter().filter(|answer| answer.outcome != "blank") {
        let recorded = record_quiz_answer(
            db,
            &answer.video_id,
            &answer.stem,
            &answer.outcome,
            None,
            answer.answer.as_deref(),
            now,
        )
        .await?;
        if recorded.mistake {
            filed += 1;
        }
    }
    let count = |outcome: &str| answers.iter().filter(|a| a.outcome == outcome).count() as i64;
    let total = answers.len() as i64;
    let (correct, partial, wrong, blank) = (
        count("correct"),
        count("partial"),
        count("wrong"),
        count("blank"),
    );
    let detail: Vec<Value> = answers
        .iter()
        .map(|answer| {
            json!({
                "videoId": answer.video_id,
                "stem": answer.stem,
                "type": answer.kind,
                "outcome": answer.outcome,
                "elapsedMs": answer.elapsed_ms.max(0),
                "conceptId": answer.concept_id,
            })
        })
        .collect();
    let summary = MockExamSummary {
        id: uuid::Uuid::new_v4().to_string(),
        name: name
            .map(str::trim)
            .filter(|one| !one.is_empty())
            .map(String::from),
        started_at,
        finished_at: now,
        time_limit_ms,
        total,
        correct,
        partial,
        wrong,
        blank,
        score: score_of(total, correct, partial),
    };
    sqlx::query(
        "INSERT INTO mock_exams(id, course_id, name, started_at, finished_at, time_limit_ms,
                                total, correct, partial, wrong, blank, score, detail_json)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(&summary.id)
    .bind(course_id)
    .bind(&summary.name)
    .bind(summary.started_at)
    .bind(summary.finished_at)
    .bind(summary.time_limit_ms)
    .bind(total)
    .bind(correct)
    .bind(partial)
    .bind(wrong)
    .bind(blank)
    .bind(summary.score)
    .bind(Value::Array(detail).to_string())
    .execute(&db.pool)
    .await?;
    Ok(MockExamResult {
        summary,
        filed,
        previous_score,
    })
}

pub async fn exam_history(db: &Db, course_id: &str) -> AppResult<Vec<MockExamSummary>> {
    type Row = (
        String,
        Option<String>,
        i64,
        i64,
        i64,
        i64,
        i64,
        i64,
        i64,
        i64,
        i64,
    );
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT id, name, started_at, finished_at, time_limit_ms, total, correct, partial, wrong, blank, score
         FROM mock_exams WHERE course_id = ? ORDER BY finished_at DESC LIMIT ?",
    )
    .bind(course_id)
    .bind(HISTORY_LIMIT)
    .fetch_all(&db.pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(
                id,
                name,
                started_at,
                finished_at,
                time_limit_ms,
                total,
                correct,
                partial,
                wrong,
                blank,
                score,
            )| {
                MockExamSummary {
                    id,
                    name,
                    started_at,
                    finished_at,
                    time_limit_ms,
                    total,
                    correct,
                    partial,
                    wrong,
                    blank,
                    score,
                }
            },
        )
        .collect())
}

#[tauri::command]
pub async fn cmd_draw_mock_exam(
    state: State<'_, AppState>,
    course_id: String,
    size: usize,
) -> AppResult<MockExamPaper> {
    let now = chrono::Utc::now().timestamp_millis();
    draw_paper(&state.db, &course_id, size, now as u64, now).await
}

#[tauri::command]
pub async fn cmd_submit_mock_exam(
    state: State<'_, AppState>,
    course_id: String,
    name: Option<String>,
    started_at: i64,
    time_limit_ms: i64,
    answers: Vec<MockAnswer>,
) -> AppResult<MockExamResult> {
    submit_paper(
        &state.db,
        &course_id,
        name.as_deref(),
        started_at,
        time_limit_ms,
        &answers,
        chrono::Utc::now().timestamp_millis(),
    )
    .await
}

#[tauri::command]
pub async fn cmd_mock_exam_history(
    state: State<'_, AppState>,
    course_id: String,
) -> AppResult<Vec<MockExamSummary>> {
    exam_history(&state.db, &course_id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::study_marks::mistake_cards;

    async fn fresh_db() -> Db {
        Db::connect_and_migrate(&crate::db::test_db_path("mock_exam"))
            .await
            .unwrap()
    }

    async fn add_video(
        db: &Db,
        course_id: &str,
        title: &str,
        order: i64,
        questions: &str,
    ) -> String {
        let vid = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,source_type,file_path,data_dir,created_at,order_index)
             VALUES (?,?,?,?,?,?,?,?)",
        )
        .bind(&vid)
        .bind(course_id)
        .bind(title)
        .bind("local")
        .bind("/tmp/v.mp4")
        .bind("/tmp/d")
        .bind(0i64)
        .bind(order)
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO quizzes(video_id,questions_json,generated_at) VALUES (?,?,?)")
            .bind(&vid)
            .bind(questions)
            .bind(0i64)
            .execute(&db.pool)
            .await
            .unwrap();
        vid
    }

    async fn add_concept(
        db: &Db,
        course_id: &str,
        id: &str,
        name: &str,
        video: &str,
        start_ms: i64,
    ) {
        sqlx::query("INSERT INTO concepts(id,course_id,name,created_at) VALUES (?,?,?,0)")
            .bind(id)
            .bind(course_id)
            .bind(name)
            .execute(&db.pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO concept_occurrences(concept_id,video_id,start_ms) VALUES (?,?,?)")
            .bind(id)
            .bind(video)
            .bind(start_ms)
            .execute(&db.pool)
            .await
            .unwrap();
    }

    async fn course(db: &Db) -> String {
        crate::commands::courses::create_course(
            db,
            "c".into(),
            std::env::temp_dir().to_string_lossy().into(),
        )
        .await
        .unwrap()
        .id
    }

    fn single(stem: &str, ref_ms: i64) -> Value {
        json!({"type": "single", "stem": stem, "options": ["A", "B"], "answer": "A", "ref_ms": ref_ms})
    }

    #[tokio::test]
    async fn a_paper_spreads_over_concepts_skips_written_questions_and_groups_by_type() {
        let db = fresh_db().await;
        let course_id = course(&db).await;
        // 第一讲：知识点甲（0 秒起）四道单选，知识点乙（60 秒起）一道判断、一道填空；
        // 还有一道简答、一道坏题、和第二讲重复的一道。
        let first = json!([
            single("甲1", 1_000),
            single("甲2", 2_000),
            single("甲3", 3_000),
            single("甲4", 4_000),
            {"type": "judge", "stem": "乙判断", "answer": true, "ref_ms": 61_000},
            {"type": "fill", "stem": "乙填空 ____", "answer": "F=ma", "ref_ms": 62_000},
            {"type": "short", "stem": "简答", "answer": "参考答案", "ref_ms": 63_000},
            {"type": "single", "stem": "没选项", "answer": "A"},
            single("重复  的题", 5_000),
        ]);
        let v1 = add_video(&db, &course_id, "第一讲", 0, &first.to_string()).await;
        let v2 = add_video(
            &db,
            &course_id,
            "第二讲",
            1,
            &json!([single("重复 的题", 1_000)]).to_string(),
        )
        .await;
        add_concept(&db, &course_id, "ka", "甲", &v1, 0).await;
        add_concept(&db, &course_id, "kb", "乙", &v1, 60_000).await;
        // 第二讲那道和第一讲题干只差空白，只留先出现的那道。
        assert!(!v2.is_empty());

        let paper = draw_paper(&db, &course_id, 10, 7, 0).await.unwrap();
        // 4 道甲、2 道乙、重复的那道（只算一次）：简答和坏题不进。
        assert_eq!(paper.available, 7);
        assert_eq!(paper.questions.len(), 7);
        let kinds: Vec<&str> = paper
            .questions
            .iter()
            .map(|q| q.question["type"].as_str().unwrap())
            .collect();
        // 单选在前，判断、填空在后。
        assert_eq!(
            kinds,
            ["single", "single", "single", "single", "single", "judge", "fill"]
        );
        assert_eq!(paper.time_limit_ms, 5 * 60_000 + 60_000 + 90_000);
        let judge = &paper.questions[5];
        assert_eq!(judge.concept_id.as_deref(), Some("kb"));
        assert_eq!(judge.concept_name.as_deref(), Some("乙"));

        // 题不够一套时全收；卷子只有 10 / 20 / 30 道三种。
        assert!(draw_paper(&db, &course_id, 7, 1, 0).await.is_err());
    }

    #[tokio::test]
    async fn round_robin_covers_every_concept_before_repeating_one() {
        let db = fresh_db().await;
        let course_id = course(&db).await;
        let mut questions = Vec::new();
        // 十二个知识点，甲有十二道题，其余每个一道：10 道的卷子里每个知识点至多一道……
        for i in 0..12 {
            questions.push(single(&format!("甲{i}"), 1_000 + i));
        }
        for k in 1..12 {
            questions.push(single(&format!("其他{k}"), k * 60_000 + 1_000));
        }
        let vid = add_video(&db, &course_id, "一讲", 0, &json!(questions).to_string()).await;
        add_concept(&db, &course_id, "k0", "甲", &vid, 0).await;
        for k in 1..12 {
            add_concept(
                &db,
                &course_id,
                &format!("k{k}"),
                &format!("知识点{k}"),
                &vid,
                k * 60_000,
            )
            .await;
        }
        let paper = draw_paper(&db, &course_id, 10, 3, 0).await.unwrap();
        let concepts: HashSet<_> = paper
            .questions
            .iter()
            .map(|q| q.concept_id.clone().unwrap())
            .collect();
        // ……十道题来自十个不同的知识点，甲不会因为题多就占满卷子。
        assert_eq!(concepts.len(), 10);
        // 同一个种子抽出同一套。
        let again = draw_paper(&db, &course_id, 10, 3, 0).await.unwrap();
        let stems = |p: &MockExamPaper| {
            p.questions
                .iter()
                .map(|q| q.question["stem"].as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        };
        assert_eq!(stems(&paper), stems(&again));
    }

    #[tokio::test]
    async fn concepts_with_open_mistakes_always_make_the_paper() {
        let db = fresh_db().await;
        let course_id = course(&db).await;
        // 十二个知识点各一道题，卷子只放十道：答错过的那个知识点每次都得在里面。
        let questions: Vec<Value> = (0..12)
            .map(|k| single(&format!("题{k}"), k * 60_000 + 1_000))
            .collect();
        let vid = add_video(&db, &course_id, "一讲", 0, &json!(questions).to_string()).await;
        for k in 0..12 {
            add_concept(
                &db,
                &course_id,
                &format!("k{k}"),
                &format!("知识点{k}"),
                &vid,
                k * 60_000,
            )
            .await;
        }
        let now = chrono::Utc::now().timestamp_millis();
        record_quiz_answer(&db, &vid, "题11", "wrong", None, None, now)
            .await
            .unwrap();
        for seed in 0..8 {
            let paper = draw_paper(&db, &course_id, 10, seed, now).await.unwrap();
            assert!(
                paper
                    .questions
                    .iter()
                    .any(|q| q.concept_id.as_deref() == Some("k11")),
                "seed {seed} left out the weak concept"
            );
        }
    }

    #[tokio::test]
    async fn submitting_scores_the_paper_files_wrong_answers_and_keeps_history() {
        let db = fresh_db().await;
        let course_id = course(&db).await;
        let questions = json!([
            single("Q1", 1_000),
            single("Q2", 2_000),
            single("Q3", 3_000),
            single("Q4", 4_000)
        ]);
        let vid = add_video(&db, &course_id, "一讲", 0, &questions.to_string()).await;
        let answer = |stem: &str, outcome: &str| MockAnswer {
            video_id: vid.clone(),
            stem: stem.into(),
            kind: "single".into(),
            outcome: outcome.into(),
            elapsed_ms: 30_000,
            concept_id: None,
            answer: None,
        };
        let now = chrono::Utc::now().timestamp_millis();
        let first = submit_paper(
            &db,
            &course_id,
            Some("期中考试"),
            now - 600_000,
            240_000,
            &[
                answer("Q1", "correct"),
                answer("Q2", "partial"),
                answer("Q3", "wrong"),
                answer("Q4", "blank"),
            ],
            now,
        )
        .await
        .unwrap();
        // (1 + 0.5) / 4 = 37.5 → 38。
        assert_eq!(first.summary.score, 38);
        assert_eq!(first.previous_score, None);
        // 答错和对一部分的进错题本；没答的不算。
        assert_eq!(first.filed, 2);
        let mistakes = mistake_cards(&db, Some(&course_id)).await.unwrap();
        assert_eq!(mistakes.len(), 2);
        // 答了的三道各记一条练习事件。
        let events: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM study_events WHERE kind = 'quiz'")
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(events, 3);

        let second = submit_paper(
            &db,
            &course_id,
            None,
            now,
            240_000,
            &[
                answer("Q1", "correct"),
                answer("Q2", "correct"),
                answer("Q3", "correct"),
                answer("Q4", "correct"),
            ],
            now + 1,
        )
        .await
        .unwrap();
        assert_eq!(second.summary.score, 100);
        assert_eq!(second.previous_score, Some(38));
        let history = exam_history(&db, &course_id).await.unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].score, 100);
        assert_eq!(history[1].name.as_deref(), Some("期中考试"));
        assert_eq!(history[1].blank, 1);

        let bad = submit_paper(&db, &course_id, None, now, 0, &[answer("Q1", "maybe")], now).await;
        assert!(bad.is_err());
    }
}
