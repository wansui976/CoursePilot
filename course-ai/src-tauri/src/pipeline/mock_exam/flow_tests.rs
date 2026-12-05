//! 整条路走一遍（真库，不调模型）：出卷 → 作答 → 自动保存 → 交卷判分 → 错题进错题本 →
//! 试卷分析 → 针对丢分再出一张。

use super::assemble::{assemble, load_material};
use super::store::{self, ExamRecord};
use super::{grading, report, AttemptStatus, ExamMix, ExamSpec, ItemAnswer, ItemKind};
use crate::db::Db;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::atomic::AtomicBool;

async fn fresh_db() -> Db {
    Db::connect_and_migrate(&crate::db::test_db_path("mock_exam"))
        .await
        .unwrap()
}

async fn seed_lecture(db: &Db, course_id: &str, title: &str, order: i64, minutes: i64) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO videos(id,course_id,title,source_type,file_path,data_dir,created_at,order_index,duration_ms)
         VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .bind(&id)
    .bind(course_id)
    .bind(title)
    .bind("local")
    .bind("/tmp/v.mp4")
    .bind("/tmp/data")
    .bind(0i64)
    .bind(order)
    .bind(minutes * 60_000)
    .execute(&db.pool)
    .await
    .unwrap();
    let mut questions = Vec::new();
    for n in 0..6 {
        questions.push(json!({"type": "single", "stem": format!("{title} 单选 {n}"), "options": ["甲", "乙", "丙", "丁"], "answer": "乙", "ref_ms": n * 60_000}));
    }
    for n in 0..4 {
        questions.push(json!({"type": "judge", "stem": format!("{title} 判断 {n}"), "answer": n % 2 == 0, "ref_ms": n * 90_000}));
    }
    for n in 0..3 {
        questions.push(json!({"type": "fill", "stem": format!("{title} 填空 {n} ____"), "answer": "特征值 / 本征值", "ref_ms": n * 120_000}));
    }
    sqlx::query("INSERT INTO quizzes(video_id,questions_json,generated_at) VALUES (?,?,?)")
        .bind(&id)
        .bind(Value::Array(questions).to_string())
        .bind(0i64)
        .execute(&db.pool)
        .await
        .unwrap();
    id
}

fn spec(duration_min: i64) -> ExamSpec {
    ExamSpec {
        title: String::new(),
        video_ids: vec![],
        duration_min,
        mix: ExamMix::Objective,
        focus_weak: false,
        ai_fill: false,
        exam_plan_id: None,
        followup_of: None,
        seed: Some(5),
    }
}

/// 照标准答案作答；`wrong` 里的题故意答错。
fn answer_sheet(exam: &ExamRecord, wrong: &[&str]) -> BTreeMap<String, ItemAnswer> {
    exam.paper
        .items()
        .map(|item| {
            let q = &item.question;
            let miss = wrong.contains(&item.key.as_str());
            let answer = match item.kind {
                ItemKind::Single => {
                    let options: Vec<&str> = q["options"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|o| o.as_str().unwrap())
                        .collect();
                    let right = options
                        .iter()
                        .position(|o| Some(*o) == q["answer"].as_str())
                        .unwrap();
                    ItemAnswer {
                        choice: Some(vec![if miss { (right + 1) % 4 } else { right }]),
                        ms: 20_000,
                        ..Default::default()
                    }
                }
                ItemKind::Judge => ItemAnswer {
                    judged: Some(q["answer"].as_bool().unwrap() ^ miss),
                    ..Default::default()
                },
                ItemKind::Fill => ItemAnswer {
                    blanks: Some(vec![if miss {
                        "行列式".into()
                    } else {
                        "本征值".into()
                    }]),
                    ..Default::default()
                },
                other => panic!("客观卷里不该有 {other:?}"),
            };
            (item.key.clone(), answer)
        })
        .collect()
}

#[tokio::test]
async fn sit_grade_review_and_follow_up() {
    let db = fresh_db().await;
    let course = crate::commands::courses::create_course(&db, "线代".into(), "/tmp".into())
        .await
        .unwrap()
        .id;
    let first = seed_lecture(&db, &course, "矩阵.mp4", 0, 40).await;
    let _second = seed_lecture(&db, &course, "特征值", 1, 60).await;
    let cancel = AtomicBool::new(false);
    let noop = |_: f64, _: &str| {};

    let exam = assemble(&db, None, &course, spec(30), &cancel, &noop)
        .await
        .unwrap();
    assert_eq!(exam.title, "线代模拟卷（一）");
    assert_eq!(exam.paper.lectures[0].title, "矩阵", "讲名去掉扩展名");
    assert!(
        (exam.total_points - 100.0).abs() <= 2.0,
        "客观卷凑近 100 分：{}",
        exam.total_points
    );
    assert!(exam.paper.items().all(|i| i.card_id.is_some()));
    assert_eq!(exam.spec.seed, Some(5));
    let listed = store::list_exams(&db, &course).await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].item_count, exam.paper.items().count());

    // 开始作答；再开一次接着同一份。
    let attempt = store::open_attempt(&db, &exam.id, 1000).await.unwrap();
    assert_eq!(
        store::open_attempt(&db, &exam.id, 2000).await.unwrap().id,
        attempt.id
    );
    let wrong_key = exam.paper.sections[0].items[0].key.clone();
    let wrong_card = exam.paper.sections[0].items[0].card_id.clone().unwrap();
    let sheet = answer_sheet(&exam, &[&wrong_key]);
    let mut half = sheet.clone();
    half.insert(
        "ghost".into(),
        ItemAnswer {
            text: Some("卷子上没有这道".into()),
            ..Default::default()
        },
    );
    let saved = store::save_answers(&db, &attempt.id, half, 60_000, 3000)
        .await
        .unwrap();
    assert!(!saved.answers.contains_key("ghost"), "卷子上没有的题不存");
    let saved = store::save_answers(&db, &attempt.id, sheet.clone(), 30_000, 4000)
        .await
        .unwrap();
    assert_eq!(saved.elapsed_ms, 60_000, "已用时间不倒退");

    let (_, done) = grading::submit_attempt(&db, &attempt.id, sheet.clone(), 600_000, false, 5000)
        .await
        .unwrap();
    assert_eq!(done.status, AttemptStatus::Graded, "客观卷交了就批完");
    let lost = exam.paper.item(&wrong_key).unwrap().points;
    assert!((done.score.unwrap() - (exam.total_points - lost)).abs() < 1e-9);
    assert!(
        store::save_answers(&db, &attempt.id, sheet.clone(), 1, 6000)
            .await
            .is_err(),
        "交了不能再改"
    );
    assert!(
        grading::submit_attempt(&db, &attempt.id, sheet, 1, false, 6000)
            .await
            .is_err(),
        "不能交两次"
    );

    // 答错的进错题本，答对的复习卡不动。
    let book = crate::commands::study_marks::mistake_cards(&db, Some(&course))
        .await
        .unwrap();
    assert_eq!(
        book.iter().map(|c| c.card_id.clone()).collect::<Vec<_>>(),
        vec![wrong_card.clone()]
    );
    assert_eq!(book[0].video_id.as_deref(), Some(first.as_str()));

    let history = store::course_history(&db, &course).await.unwrap();
    let r = report::build(&exam, &done, history);
    assert_eq!((r.lapses, r.won, r.unsettled), (1, 0, 0));
    assert_eq!(r.history.len(), 1);
    let lost_lecture = r.lectures.iter().find(|l| !l.lost.is_empty()).unwrap();
    assert_eq!(lost_lecture.video_id, first);
    assert_eq!(lost_lecture.lost[0].key, wrong_key);

    // 助手读到的成绩单：丢分落在哪一讲、第几题。
    let told = store::describe_for_assistant(&db, &course, 8)
        .await
        .unwrap()
        .unwrap();
    assert!(told.contains("线代模拟卷（一）"), "{told}");
    assert!(told.contains("第 1 讲《矩阵》丢"), "{told}");
    assert!(store::describe_for_assistant(&db, "nope", 8)
        .await
        .unwrap()
        .is_none());

    // 针对丢分再出一张：只出丢了分的那一讲，卷名接着原卷。
    let follow = report::followup_spec(&exam, &attempt.id, &r);
    assert_eq!(follow.video_ids, vec![first.clone()]);
    let material = load_material(&db, &course, &follow, 7000).await.unwrap();
    assert_eq!(material.lectures.len(), 1);
    assert!(material.mistakes.contains(&wrong_card));
    assert!(
        material.lectures[0].weakness > 0.0,
        "错题和失分让这一讲变「薄弱」"
    );
    assert_eq!(material.history.used.get(&wrong_card), Some(&1));
    let again = assemble(&db, None, &course, follow, &cancel, &noop)
        .await
        .unwrap();
    assert_eq!(again.title, "线代模拟卷（一） · 查漏补缺");
    assert!(again
        .paper
        .items()
        .all(|i| i.video_id() == Some(first.as_str())));

    // 错题这次答对了：离赢回来近一步。
    let attempt2 = store::open_attempt(&db, &again.id, 8000).await.unwrap();
    let (_, done2) =
        grading::submit_attempt(&db, &attempt2.id, answer_sheet(&again, &[]), 1, false, 9000)
            .await
            .unwrap();
    let won = done2
        .grading
        .unwrap()
        .values()
        .filter(|g| g.card == Some(super::CardEffect::Won))
        .count();
    let had_mistake = again
        .paper
        .items()
        .any(|i| i.card_id.as_deref() == Some(wrong_card.as_str()));
    assert_eq!(won, usize::from(had_mistake));

    // 删卷子连作答一起删。
    store::delete_exam(&db, &exam.id).await.unwrap();
    assert!(store::load_attempt(&db, &attempt.id).await.is_err());
}

#[tokio::test]
async fn written_answers_wait_for_self_grading_without_a_model() {
    let db = fresh_db().await;
    let course = crate::commands::courses::create_course(&db, "政治".into(), "/tmp".into())
        .await
        .unwrap()
        .id;
    let video = seed_lecture(&db, &course, "第一讲", 0, 45).await;
    let raw: String = sqlx::query_scalar("SELECT questions_json FROM quizzes WHERE video_id=?")
        .bind(&video)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    let mut questions: Vec<Value> = serde_json::from_str(&raw).unwrap();
    for n in 0..3 {
        questions.push(json!({"type": "short", "stem": format!("简述 {n}"), "answer": "要点甲；要点乙", "key_points": ["要点甲", "要点乙"]}));
    }
    sqlx::query("UPDATE quizzes SET questions_json=? WHERE video_id=?")
        .bind(Value::Array(questions).to_string())
        .bind(&video)
        .execute(&db.pool)
        .await
        .unwrap();
    let cancel = AtomicBool::new(false);
    let mut s = spec(60);
    s.mix = ExamMix::Written;
    let exam = assemble(&db, None, &course, s, &cancel, &|_, _| {})
        .await
        .unwrap();
    let shorts: Vec<String> = exam
        .paper
        .items()
        .filter(|i| i.kind == ItemKind::Short)
        .map(|i| i.key.clone())
        .collect();
    assert!(!shorts.is_empty());
    let attempt = store::open_attempt(&db, &exam.id, 0).await.unwrap();
    let mut sheet = BTreeMap::new();
    sheet.insert(
        shorts[0].clone(),
        ItemAnswer {
            text: Some("只答了要点甲".into()),
            ..Default::default()
        },
    );
    let (exam, done) = grading::submit_attempt(&db, &attempt.id, sheet, 1, false, 10)
        .await
        .unwrap();
    assert_eq!(done.status, AttemptStatus::NeedsSelf);
    let g = &done.grading.as_ref().unwrap()[&shorts[0]];
    assert_eq!(g.status, super::GradeStatus::NeedsSelf);
    assert_eq!(g.card, None, "还没评的不记复习卡");
    if shorts.len() > 1 {
        assert_eq!(
            done.grading.as_ref().unwrap()[&shorts[1]].status,
            super::GradeStatus::Blank,
            "没写的直接算空"
        );
    }

    // 自己评：勾了一条要点，得一半分，没到六成收进错题本。
    let item = exam.paper.item(&shorts[0]).unwrap();
    let graded = grading::self_grade(item, g, Some(vec![true, false]), None).unwrap();
    let mut all = done.grading.clone().unwrap();
    all.insert(shorts[0].clone(), graded);
    grading::apply_card_effects(&db, &exam, &mut all, 20)
        .await
        .unwrap();
    store::write_grading(&db, &attempt.id, &all, 20)
        .await
        .unwrap();
    let after = store::load_attempt(&db, &attempt.id).await.unwrap();
    assert_eq!(after.status, AttemptStatus::Graded);
    let g = &after.grading.unwrap()[&shorts[0]];
    assert_eq!(g.score, super::floor_half(item.points / 2.0));
    assert_eq!(g.card, Some(super::CardEffect::Lapse));
}
