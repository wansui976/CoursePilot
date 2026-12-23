//! 同学去考试：讲给同学听的那一场判完分，从题库里挑两道和这个话题有关的题让同学做
//! （怎么请模型作答、怎么核对它用的是不是听来的话，见 `pipeline::feynman_exam`）。
//!
//! - 只挑程序能当场判对错的单选、多选、判断。填空不要：同学说的是大白话，一字之差判错冤枉它。
//! - 知识点的题：出处时间归到这个知识点上的（和模拟考、错题归类同一套），或者题面、选项里点了
//!   它的名；一章的题：出处落在这一章里的。
//! - 一道靠近讲到的要点，一道靠近漏掉、讲错的要点，好看出漏的那处真会让人做不出来。
//! - 同学答的不是用户答的：不记学习事件，不进错题本。结果跟着那一场对话存。

use std::collections::HashSet;

use serde_json::Value;
use tauri::State;

use crate::commands::courses::AppState;
use crate::commands::feynman::{provider, usage_scope};
use crate::commands::mock_exam::{normalized_stem, objective_kind, Shuffle};
use crate::commands::srs::{concept_for_card, course_occurrences_by_video, occ_for};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::Provider;
use crate::pipeline::concept_graph;
use crate::pipeline::feynman::{self, quoted_share, FeynmanAttempt, FeynmanResult, FeynmanTopic};
use crate::pipeline::feynman_exam::{sit, ExamQuestion, EXAM_SIZE};

/// 这些视频题库里同学能考的题，题干一样的只留一道。
async fn choice_questions(db: &Db, video_ids: &[String]) -> AppResult<Vec<ExamQuestion>> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT v.id, q.questions_json FROM videos v JOIN quizzes q ON q.video_id = v.id
         WHERE v.deleted_at IS NULL AND v.id IN (SELECT value FROM json_each(?))
         ORDER BY v.order_index, v.created_at",
    )
    .bind(serde_json::to_string(video_ids)?)
    .fetch_all(&db.pool)
    .await?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (video_id, raw) in rows {
        let Ok(Value::Array(questions)) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        for question in questions {
            if !matches!(
                objective_kind(&question),
                Some("single" | "multi" | "judge")
            ) {
                continue;
            }
            let question = ExamQuestion {
                video_id: video_id.clone(),
                question,
            };
            if question.gradable() && seen.insert(normalized_stem(question.stem())) {
                out.push(question);
            }
        }
    }
    Ok(out)
}

fn ref_ms(question: &ExamQuestion) -> Option<i64> {
    question.question["ref_ms"].as_i64()
}

/// 和这个话题有关、同学能考的题。
async fn on_topic(db: &Db, topic: &FeynmanTopic) -> AppResult<Vec<ExamQuestion>> {
    match topic {
        FeynmanTopic::Range {
            video_id,
            start_ms,
            end_ms,
            ..
        }
        | FeynmanTopic::Passage {
            video_id,
            start_ms,
            end_ms,
            ..
        } => {
            let mut questions = choice_questions(db, std::slice::from_ref(video_id)).await?;
            questions.retain(|question| {
                ref_ms(question).is_some_and(|ms| (*start_ms..*end_ms).contains(&ms))
            });
            Ok(questions)
        }
        FeynmanTopic::Concept { concept_id } => {
            let Some(course_id): Option<String> =
                sqlx::query_scalar("SELECT course_id FROM concepts WHERE id=?")
                    .bind(concept_id)
                    .fetch_optional(&db.pool)
                    .await?
            else {
                return Ok(Vec::new());
            };
            let videos: Vec<String> = sqlx::query_scalar(
                "SELECT DISTINCT video_id FROM concept_occurrences WHERE concept_id=?",
            )
            .bind(concept_id)
            .fetch_all(&db.pool)
            .await?;
            let mut questions = choice_questions(db, &videos).await?;
            if questions.is_empty() {
                return Ok(questions);
            }
            let by_video = course_occurrences_by_video(db, &course_id).await?;
            let graph = concept_graph::load_for_videos(db, &videos).await?;
            questions.retain(|question| {
                let occurrences = occ_for(&by_video, Some(&question.video_id));
                concept_for_card(ref_ms(question), occurrences).as_deref() == Some(concept_id)
                    || graph
                        .match_names(&format!(
                            "{}\n{}",
                            question.stem(),
                            question.options().join("\n")
                        ))
                        .into_iter()
                        .any(|at| graph.node(at).id == *concept_id)
            });
            Ok(questions)
        }
    }
}

/// 从 `pool` 里取走和这几个要点最像的那道；一样像时取排在前面的。
fn take_closest(pool: &mut Vec<ExamQuestion>, points: &[&str]) -> Option<ExamQuestion> {
    let closeness = |question: &ExamQuestion| {
        let text = format!(
            "{}\n{}\n{}",
            question.stem(),
            question.options().join("\n"),
            question.question["explanation"]
                .as_str()
                .unwrap_or_default()
        );
        points
            .iter()
            .map(|point| quoted_share(point, &text))
            .fold(0.0, f64::max)
    };
    let mut best: Option<(usize, f64)> = None;
    for (i, question) in pool.iter().enumerate() {
        let score = closeness(question);
        if best.is_none_or(|(_, top)| score > top) {
            best = Some((i, score));
        }
    }
    best.map(|(i, _)| pool.remove(i))
}

/// 挑两道：先一道靠近讲到的，再一道靠近漏掉、讲错的。
fn pick(mut pool: Vec<ExamQuestion>, result: &FeynmanResult, seed: u64) -> Vec<ExamQuestion> {
    Shuffle(seed).shuffle(&mut pool);
    let covered: Vec<&str> = result.covered.iter().map(|c| c.point.as_str()).collect();
    let gaps: Vec<&str> = result
        .missed
        .iter()
        .map(|m| m.point.as_str())
        .chain(result.wrong.iter().map(|w| w.correction.as_str()))
        .collect();
    let first = if covered.is_empty() { &gaps } else { &covered };
    let second = if gaps.is_empty() { &covered } else { &gaps };
    [first, second]
        .into_iter()
        .filter_map(|points| take_closest(&mut pool, points))
        .take(EXAM_SIZE)
        .collect()
}

/// 同一场每次挑出来的都一样，换一场就换一批（一样合适的题里）。
fn seed_of(attempt_id: &str) -> u64 {
    let hex: String = attempt_id
        .chars()
        .filter(char::is_ascii_hexdigit)
        .take(16)
        .collect();
    u64::from_str_radix(&hex, 16).unwrap_or(0)
}

/// 让同学去考：答完存进那一场对话，再点一次只是把存着的拿出来。
pub async fn take_exam(
    db: &Db,
    provider: &Provider,
    model: &str,
    topic: &FeynmanTopic,
    attempt_id: &str,
) -> AppResult<FeynmanAttempt> {
    let gone = || AppError::Other("这一场的记录已经不在了，再讲一遍试试".into());
    let mut attempt = feynman::attempt(db, attempt_id)
        .await?
        .filter(|attempt| attempt.topic_key == topic.key())
        .ok_or_else(gone)?;
    let Some(teach) = attempt.teach.as_mut() else {
        return Err(AppError::Other("这一次没有讲给同学听".into()));
    };
    if teach.exam.is_some() {
        return Ok(attempt);
    }
    let questions = pick(
        on_topic(db, topic).await?,
        &attempt.result,
        seed_of(attempt_id),
    );
    if questions.is_empty() {
        return Err(AppError::Other(
            "题库里还没有和它有关的选择题、判断题，先去练习里出一套".into(),
        ));
    }
    let title = feynman::topic_title(db, topic).await?;
    let believed: Vec<&str> = attempt
        .result
        .wrong
        .iter()
        .map(|wrong| wrong.quote.trim())
        .filter(|quote| !quote.is_empty())
        .collect();
    teach.exam = Some(sit(provider, model, &title, teach, &believed, &questions).await?);
    let saved = sqlx::query("UPDATE feynman_attempts SET dialogue_json=? WHERE id=?")
        .bind(serde_json::to_string(teach)?)
        .bind(attempt_id)
        .execute(&db.pool)
        .await?;
    // 答题期间课程重新分析过，这一场跟着旧知识点一起清掉了。
    if saved.rows_affected() == 0 {
        return Err(gone());
    }
    Ok(attempt)
}

/// 能让同学考几道（最多两道）；一道都没有时界面不给这个钮。
#[tauri::command]
pub async fn cmd_teach_exam_ready(
    state: State<'_, AppState>,
    topic: FeynmanTopic,
) -> AppResult<usize> {
    Ok(on_topic(&state.db, &topic).await?.len().min(EXAM_SIZE))
}

/// 让同学拿听来的去做题，回带着答卷的那次复述。
#[tauri::command]
pub async fn cmd_teach_exam(
    state: State<'_, AppState>,
    topic: FeynmanTopic,
    attempt_id: String,
) -> AppResult<FeynmanAttempt> {
    let (provider, model) = provider(&state).await?;
    crate::usage_log::scoped(
        usage_scope(&topic),
        take_exam(&state.db, &provider, &model, &topic, &attempt_id),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline::feynman::{CoveredPoint, MissedPoint};
    use crate::pipeline::feynman_exam::{ExamOutcome, ExamSource};
    use crate::pipeline::feynman_teach::{TeachKind, TeachRecord, TeachTurn, TeachWho};
    use serde_json::json;

    async fn fresh_db() -> Db {
        Db::connect_and_migrate(&crate::db::test_db_path("teach_exam"))
            .await
            .unwrap()
    }

    fn single(stem: &str, ref_ms: i64) -> Value {
        json!({"type": "single", "stem": stem, "options": ["甲项", "乙项"], "answer": "乙项", "ref_ms": ref_ms})
    }

    /// 一门课一讲：「梯度下降」从 60 秒讲起，「学习率」从 600 秒讲起。
    async fn seed(db: &Db, questions: Value) {
        let course = crate::commands::courses::create_course(
            db,
            "机器学习".into(),
            std::env::temp_dir().to_string_lossy().into(),
        )
        .await
        .unwrap()
        .id;
        sqlx::query(
            "INSERT INTO videos(id,course_id,title,source_type,file_path,data_dir,order_index,created_at)
             VALUES ('v',?,'第一讲','local','/tmp/v.mp4','/tmp/v',0,0)",
        )
        .bind(&course)
        .execute(&db.pool)
        .await
        .unwrap();
        for (id, name, start_ms) in [("gd", "梯度下降", 60_000), ("lr", "学习率", 600_000)] {
            sqlx::query("INSERT INTO concepts(id,course_id,name,created_at) VALUES (?,?,?,0)")
                .bind(id)
                .bind(&course)
                .bind(name)
                .execute(&db.pool)
                .await
                .unwrap();
            sqlx::query(
                "INSERT INTO concept_occurrences(concept_id,video_id,start_ms) VALUES (?,'v',?)",
            )
            .bind(id)
            .bind(start_ms)
            .execute(&db.pool)
            .await
            .unwrap();
        }
        sqlx::query("INSERT INTO quizzes(video_id,questions_json,generated_at) VALUES ('v',?,0)")
            .bind(questions.to_string())
            .execute(&db.pool)
            .await
            .unwrap();
    }

    fn concept(id: &str) -> FeynmanTopic {
        FeynmanTopic::Concept {
            concept_id: id.into(),
        }
    }

    fn stems(questions: &[ExamQuestion]) -> Vec<&str> {
        questions.iter().map(ExamQuestion::stem).collect()
    }

    #[tokio::test]
    async fn questions_belong_to_the_topic_by_time_or_by_name() {
        let db = fresh_db().await;
        seed(
            &db,
            json!([
                single("往 哪走", 70_000),
                single("步长多大", 610_000),
                single("梯度下降和学习率有什么关系", 620_000),
                single("往  哪走", 71_000),
                {"type": "fill", "stem": "填 ____", "answer": "x", "ref_ms": 72_000},
                {"type": "short", "stem": "简答", "answer": "x", "ref_ms": 73_000},
                {"type": "single", "stem": "坏题", "options": ["a", "b"], "answer": "c", "ref_ms": 74_000},
                {"type": "judge", "stem": "没有出处", "answer": true},
            ]),
        )
        .await;
        let gd = on_topic(&db, &concept("gd")).await.unwrap();
        assert_eq!(
            stems(&gd),
            ["往 哪走", "梯度下降和学习率有什么关系"],
            "按出处时间归过来的，加上题面点了名的；填空、简答、坏题、题干重复的不要"
        );
        let lr = on_topic(&db, &concept("lr")).await.unwrap();
        assert_eq!(stems(&lr), ["步长多大", "梯度下降和学习率有什么关系"]);
        let chapter = FeynmanTopic::Range {
            video_id: "v".into(),
            start_ms: 600_000,
            end_ms: 620_000,
            title: "学习率".into(),
        };
        assert_eq!(stems(&on_topic(&db, &chapter).await.unwrap()), ["步长多大"]);
        assert!(on_topic(&db, &concept("没有")).await.unwrap().is_empty());
        sqlx::query("UPDATE videos SET deleted_at=1")
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(on_topic(&db, &concept("gd")).await.unwrap().is_empty());
        assert!(on_topic(&db, &chapter).await.unwrap().is_empty());
    }

    fn result(covered: &[&str], missed: &[&str]) -> FeynmanResult {
        FeynmanResult {
            covered: covered
                .iter()
                .map(|point| CoveredPoint {
                    point: (*point).into(),
                    quote: String::new(),
                })
                .collect(),
            missed: missed
                .iter()
                .map(|point| MissedPoint {
                    point: (*point).into(),
                    video_id: None,
                    ref_ms: None,
                })
                .collect(),
            wrong: Vec::new(),
            comment: String::new(),
        }
    }

    fn pool(stems: &[&str]) -> Vec<ExamQuestion> {
        stems
            .iter()
            .map(|stem| ExamQuestion {
                video_id: "v".into(),
                question: single(stem, 0),
            })
            .collect()
    }

    #[test]
    fn one_question_checks_what_was_taught_and_one_what_was_left_out() {
        let all = [
            "天气怎么样",
            "学习率太大会来回震荡吗",
            "沿着负梯度方向走吗",
            "今天星期几",
        ];
        let judged = result(&["沿负梯度方向更新"], &["学习率太大会震荡"]);
        for seed in 0..8 {
            assert_eq!(
                stems(&pick(pool(&all), &judged, seed)),
                ["沿着负梯度方向走吗", "学习率太大会来回震荡吗"]
            );
        }
        // 全讲到了：两道都考讲到的；只有一道题就考一道。
        let clear = result(&["沿负梯度方向更新", "学习率太大会震荡"], &[]);
        let mut both = pick(pool(&all), &clear, 3);
        both.sort_by(|a, b| a.stem().cmp(b.stem()));
        assert_eq!(
            stems(&both),
            ["学习率太大会来回震荡吗", "沿着负梯度方向走吗"]
        );
        assert_eq!(pick(pool(&all[..1]), &judged, 0).len(), 1);
        assert!(pick(Vec::new(), &judged, 0).is_empty());
    }

    async fn lesson(db: &Db, id: &str, taught: bool) {
        let turn = |who, kind, text: &str| TeachTurn {
            who,
            kind,
            text: text.into(),
        };
        let teach = TeachRecord::new(vec![
            turn(TeachWho::Student, Some(TeachKind::Open), "往哪走呀？"),
            turn(TeachWho::Me, None, "沿着负梯度的方向一步步往下走"),
        ]);
        sqlx::query(
            "INSERT INTO feynman_attempts(id,topic_key,explanation,result_json,dialogue_json,created_at)
             VALUES (?,'concept:gd','x',?,?,0)",
        )
        .bind(id)
        .bind(serde_json::to_string(&result(&["方向"], &[])).unwrap())
        .bind(taught.then(|| serde_json::to_string(&teach).unwrap()))
        .execute(&db.pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn the_paper_is_kept_with_the_lesson_and_taken_once() {
        let db = fresh_db().await;
        seed(&db, json!([single("往哪走", 70_000)])).await;
        lesson(&db, "a", true).await;
        lesson(&db, "solo", false).await;
        let provider = Provider::Mock {
            canned: json!({"answers": [{"n": 1, "basis": "沿着负梯度的方向一步步往下走", "answer": "A", "say": "往下走嘛"}]})
                .to_string(),
        };
        let sat = take_exam(&db, &provider, "m", &concept("gd"), "a")
            .await
            .unwrap();
        let exam = sat.teach.unwrap().exam.unwrap();
        assert_eq!(exam.len(), 1);
        assert_eq!(exam[0].outcome, ExamOutcome::Wrong);
        assert_eq!(exam[0].source, Some(ExamSource::Me));
        // 存下来了；再点一次拿的是存着的那份，不再请求。
        let listed = feynman::attempts(&db, "concept:gd", 5).await.unwrap();
        let saved = listed.iter().find(|one| one.id == "a").unwrap();
        assert_eq!(saved.teach.as_ref().unwrap().exam.as_ref(), Some(&exam));
        let silent = Provider::Mock {
            canned: "不是 JSON".into(),
        };
        let again = take_exam(&db, &silent, "m", &concept("gd"), "a")
            .await
            .unwrap();
        assert_eq!(again.teach.unwrap().exam, Some(exam));
        // 别的话题的、自己讲的、已经不在的，都说清楚。
        for (topic, id) in [("lr", "a"), ("gd", "solo"), ("gd", "没有")] {
            assert!(take_exam(&db, &provider, "m", &concept(topic), id)
                .await
                .is_err());
        }
        // 考试不算用户答的题。
        let events: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM study_events")
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(events, 0);
    }
}
