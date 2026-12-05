//! 批改。
//!
//! - 客观题交卷时当场判：单选、判断全对才给分；多选「全对满分、少选给一半、选错不给」；
//!   填空逐空给分，写法归一和练习面板逐字一致（共用 `src/lib/fillAnswer.cases.json`）。
//! - 主观题（改错、简答、综合）交给 AI 按判分要点给分（0.5 分一档）；没配模型、或 AI 批改失败，
//!   就转成「自己评」：对着参考答案逐条勾答到的要点。
//! - 每道题判定以后记进复习卡：答错（含没答、主观题不到六成）记一次「重来」，收进错题本；
//!   错题本里的题这次答对了记一次「良好」，离赢回来近一步。记过的不再记。

use super::store::{self, AttemptRecord, ExamRecord};
use super::{
    floor_half, round_half, Answers, CardEffect, ExamItem, GradeStatus, GradedBy, Grading,
    ItemAnswer, ItemGrade, ItemKind, ItemOrigin,
};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::Provider;
use crate::pipeline::ai::parse_lenient_json;
use serde::Serialize;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};

/// 比对填空前的写法归一（与前端 `canonicalFillAnswer` 一致）。
pub fn canonical_fill(value: &str) -> String {
    value
        .to_lowercase()
        .chars()
        .map(|c| match c as u32 {
            // 全角 ！到 ～ → 半角
            0xFF01..=0xFF5E => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
            0x3000 => ' ',
            _ => c,
        })
        .filter(|c| {
            !(c.is_whitespace() || ",.;:!?，。；：！？、'\"’“”‘’()（）[]{}<>《》*=".contains(*c))
        })
        .collect()
}

/// 「F=ma / F = ma | kg」→ 每空的等价答案。等价答案只按两边有空白的「 / 」切。
pub fn fill_groups(answer: &str) -> Vec<Vec<String>> {
    answer
        .split('|')
        .map(|group| {
            let chars: Vec<char> = group.chars().collect();
            let mut parts = Vec::new();
            let mut current = String::new();
            let mut i = 0;
            while i < chars.len() {
                let is_sep = i + 2 < chars.len()
                    && chars[i].is_whitespace()
                    && chars[i + 1] == '/'
                    && chars[i + 2].is_whitespace();
                if is_sep {
                    parts.push(std::mem::take(&mut current));
                    i += 3;
                } else {
                    current.push(chars[i]);
                    i += 1;
                }
            }
            parts.push(current);
            parts
                .into_iter()
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty())
                .collect()
        })
        .collect()
}

/// 逐空判对错。
pub fn judge_blanks(answer: &str, blanks: &[String]) -> Vec<bool> {
    fill_groups(answer)
        .into_iter()
        .enumerate()
        .map(|(i, alternatives)| {
            let written = canonical_fill(blanks.get(i).map(String::as_str).unwrap_or(""));
            !written.is_empty() && alternatives.iter().any(|a| canonical_fill(a) == written)
        })
        .collect()
}

fn grade(score: f64, max: f64, status: GradeStatus, by: GradedBy) -> ItemGrade {
    ItemGrade {
        score,
        max,
        status,
        by: Some(by),
        feedback: None,
        missed: Vec::new(),
        hits: None,
        blanks: None,
        error: None,
        card: None,
    }
}

fn status_for(score: f64, max: f64) -> GradeStatus {
    if score >= max - 1e-9 {
        GradeStatus::Correct
    } else if score <= 1e-9 {
        GradeStatus::Wrong
    } else {
        GradeStatus::Partial
    }
}

fn string_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// 判一道客观题；主观题返回 None。
pub fn grade_objective(item: &ExamItem, answer: Option<&ItemAnswer>) -> Option<ItemGrade> {
    if item.kind.subjective() {
        return None;
    }
    let max = item.points;
    let blank = answer.is_none_or(ItemAnswer::is_blank);
    if blank {
        return Some(grade(0.0, max, GradeStatus::Blank, GradedBy::Auto));
    }
    let answer = answer.expect("not blank");
    let q = &item.question;
    let options = string_list(q.get("options"));
    let picked: Vec<&str> = answer
        .choice
        .iter()
        .flatten()
        .filter_map(|i| options.get(*i).map(String::as_str))
        .collect();
    let out = match item.kind {
        ItemKind::Single => {
            let right = q.get("answer").and_then(Value::as_str);
            let ok = picked.len() == 1 && right == Some(picked[0]);
            grade(
                if ok { max } else { 0.0 },
                max,
                if ok {
                    GradeStatus::Correct
                } else {
                    GradeStatus::Wrong
                },
                GradedBy::Auto,
            )
        }
        ItemKind::Multi => {
            let expected = string_list(q.get("answer"));
            let wrong_pick = picked.iter().any(|p| !expected.iter().any(|e| e == p));
            let all = expected.iter().all(|e| picked.contains(&e.as_str()));
            let score = if wrong_pick || picked.is_empty() {
                0.0
            } else if all {
                max
            } else {
                // 少选：给一半（向下取到 0.5 分）。
                floor_half(max / 2.0)
            };
            grade(score, max, status_for(score, max), GradedBy::Auto)
        }
        ItemKind::Judge => {
            let right = q.get("answer").and_then(Value::as_bool);
            let ok = answer.judged.is_some() && answer.judged == right;
            grade(
                if ok { max } else { 0.0 },
                max,
                if ok {
                    GradeStatus::Correct
                } else {
                    GradeStatus::Wrong
                },
                GradedBy::Auto,
            )
        }
        ItemKind::Fill => {
            let reference = q.get("answer").and_then(Value::as_str).unwrap_or("");
            let results = judge_blanks(reference, answer.blanks.as_deref().unwrap_or(&[]));
            let right = results.iter().filter(|r| **r).count();
            let score = if results.is_empty() {
                0.0
            } else if right == results.len() {
                max
            } else {
                floor_half(max * right as f64 / results.len() as f64)
            };
            let mut g = grade(score, max, status_for(score, max), GradedBy::Auto);
            g.blanks = Some(results);
            g
        }
        ItemKind::Correct | ItemKind::Short | ItemKind::Synthesis => unreachable!(),
    };
    Some(out)
}

/// 交卷时的初判：客观题判完，主观题没写的算空、写了的等 AI（没模型就等自己评）。
pub fn initial_grading(exam: &ExamRecord, answers: &Answers, ai_available: bool) -> Grading {
    exam.paper
        .items()
        .map(|item| {
            let answer = answers.get(&item.key);
            let g = grade_objective(item, answer).unwrap_or_else(|| {
                if answer.is_none_or(ItemAnswer::is_blank) {
                    grade(0.0, item.points, GradeStatus::Blank, GradedBy::Auto)
                } else if ai_available {
                    ItemGrade {
                        by: None,
                        ..grade(0.0, item.points, GradeStatus::Pending, GradedBy::Ai)
                    }
                } else {
                    ItemGrade {
                        by: None,
                        ..grade(
                            0.0,
                            item.points,
                            GradeStatus::NeedsSelf,
                            GradedBy::SelfGrade,
                        )
                    }
                }
            });
            (item.key.clone(), g)
        })
        .collect()
}

/// AI 给的分。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AiScore {
    pub score: f64,
    pub hits: Option<Vec<bool>>,
    pub feedback: String,
    pub missed: Vec<String>,
}

pub fn parse_ai_grade(content: &str, max: f64, key_points: usize) -> AppResult<AiScore> {
    let value: Value = parse_lenient_json(content)?;
    let Some(raw) = value.get("score").and_then(|v| {
        v.as_f64()
            .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
    }) else {
        return Err(AppError::Other(format!("阅卷结果里没有分数：{content}")));
    };
    if !raw.is_finite() {
        return Err(AppError::Other(format!("阅卷给的分数不对：{content}")));
    }
    let score = round_half(raw.clamp(0.0, max));
    let hits = value
        .get("hits")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|v| v.as_bool().unwrap_or(false))
                .collect::<Vec<_>>()
        })
        .filter(|hits| hits.len() == key_points && key_points > 0);
    let feedback = value
        .get("feedback")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let mut missed: Vec<String> = string_list(value.get("missed"))
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .take(6)
        .collect();
    if score >= max - 1e-9 {
        missed.clear();
    }
    Ok(AiScore {
        score,
        hits,
        feedback,
        missed,
    })
}

pub fn ai_grade(max: f64, ai: AiScore) -> ItemGrade {
    ItemGrade {
        feedback: (!ai.feedback.is_empty()).then_some(ai.feedback),
        missed: ai.missed,
        hits: ai.hits,
        ..grade(ai.score, max, status_for(ai.score, max), GradedBy::Ai)
    }
}

/// 自己评一道主观题：勾了答到的要点就按比例给分（向下取到 0.5 分）；没有要点的题直接给分。
/// 已经批过的题也能改成自己的判断（AI 判得不公道时）。
pub fn self_grade(
    item: &ExamItem,
    previous: &ItemGrade,
    hits: Option<Vec<bool>>,
    score: Option<f64>,
) -> AppResult<ItemGrade> {
    if !item.kind.subjective() {
        return Err(AppError::Other("客观题是自动判的，不用自己评".into()));
    }
    let max = item.points;
    let points = string_list(item.question.get("key_points")).len();
    let hits = hits.filter(|h| h.len() == points && points > 0);
    let score = match (score, &hits) {
        (Some(s), _) if s.is_finite() => round_half(s.clamp(0.0, max)),
        (_, Some(h)) => floor_half(max * h.iter().filter(|x| **x).count() as f64 / points as f64),
        _ => return Err(AppError::Other("勾上答到的要点，或者直接给个分".into())),
    };
    Ok(ItemGrade {
        hits,
        feedback: previous.feedback.clone(),
        missed: previous.missed.clone(),
        // 已经记过复习卡的不再记第二次。
        card: previous.card,
        ..grade(score, max, status_for(score, max), GradedBy::SelfGrade)
    })
}

/// 这道题该怎么记进复习卡。`in_mistake_book`：它现在是不是错题本里的题。
pub fn card_effect(g: &ItemGrade, in_mistake_book: bool) -> CardEffect {
    match g.status {
        GradeStatus::Wrong | GradeStatus::Blank => CardEffect::Lapse,
        GradeStatus::Partial if g.max > 0.0 && g.score / g.max < 0.6 => CardEffect::Lapse,
        GradeStatus::Correct if in_mistake_book => CardEffect::Won,
        _ => CardEffect::None,
    }
}

/// 模拟考综合题的复习卡 id（只在这张卷子上，不在题库里）。
pub fn exam_card_id(exam_id: &str, key: &str) -> String {
    format!("x:{exam_id}:{key}")
}

/// 确保这道题有复习卡，返回卡 id。讲已经删了之类找不到落脚处时返回 None。
async fn ensure_item_card(
    db: &Db,
    exam: &ExamRecord,
    item: &ExamItem,
    now: i64,
) -> AppResult<Option<String>> {
    let Some(video_id) = item.video_id() else {
        return Ok(None);
    };
    let alive: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM videos WHERE id=? AND deleted_at IS NULL)")
            .bind(video_id)
            .fetch_one(&db.pool)
            .await?;
    if !alive {
        return Ok(None);
    }
    match item.origin {
        ItemOrigin::Bank | ItemOrigin::Topup => {
            let Some(text) = crate::commands::srs::quiz_card_text(&item.question) else {
                return Ok(None);
            };
            let card_id = item
                .card_id
                .clone()
                .unwrap_or_else(|| crate::commands::srs::quiz_card_id(video_id, text.stem));
            crate::commands::srs::ensure_card(
                db,
                &card_id,
                Some(video_id),
                Some(&exam.course_id),
                "quiz",
                &text.front,
                &text.back,
                text.source_ms,
                now,
            )
            .await?;
            Ok(Some(card_id))
        }
        ItemOrigin::Synthesis => {
            let card_id = exam_card_id(&exam.id, &item.key);
            let q = &item.question;
            let mut back = q
                .get("answer")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let points = string_list(q.get("key_points"));
            if !points.is_empty() {
                back.push_str("\n要点：");
                back.push_str(&points.join("；"));
            }
            crate::commands::srs::ensure_card(
                db,
                &card_id,
                Some(video_id),
                Some(&exam.course_id),
                "exam",
                item.stem(),
                &back,
                item.refs.first().and_then(|r| r.ms),
                now,
            )
            .await?;
            Ok(Some(card_id))
        }
    }
}

/// 把已经判定、还没记过的题记进复习卡。改了 `grading` 里每道题的 `card`。
pub async fn apply_card_effects(
    db: &Db,
    exam: &ExamRecord,
    grading: &mut Grading,
    now: i64,
) -> AppResult<()> {
    for item in exam.paper.items() {
        let Some(g) = grading.get_mut(&item.key) else {
            continue;
        };
        if !g.status.is_final() || g.card.is_some() {
            continue;
        }
        let existing = match item.origin {
            ItemOrigin::Synthesis => Some(exam_card_id(&exam.id, &item.key)),
            _ => item.card_id.clone(),
        };
        let in_book = match &existing {
            Some(id) => crate::commands::study_marks::in_mistake_book(db, id).await?,
            None => false,
        };
        let effect = card_effect(g, in_book);
        let applied = match effect {
            CardEffect::None => CardEffect::None,
            CardEffect::Lapse | CardEffect::Won => {
                match ensure_item_card(db, exam, item, now).await? {
                    Some(card_id) => {
                        let rating = if effect == CardEffect::Lapse { 1 } else { 3 };
                        match crate::commands::srs::review_card(db, &card_id, rating, now).await {
                            Ok(()) => effect,
                            Err(error) => {
                                tracing::warn!(%error, card_id, "模拟考的结果没能记进复习卡");
                                CardEffect::None
                            }
                        }
                    }
                    None => CardEffect::None,
                }
            }
        };
        g.card = Some(applied);
    }
    Ok(())
}

/// 交卷：作答收一收，客观题当场判、记进复习卡，主观题标成等 AI（`ai_available`）或等自己评。
/// 返回卷子和交好的作答；有没有题要交给 AI 批看作答里有没有 `Pending`。
pub async fn submit_attempt(
    db: &Db,
    attempt_id: &str,
    answers: Answers,
    elapsed_ms: i64,
    ai_available: bool,
    now: i64,
) -> AppResult<(ExamRecord, AttemptRecord)> {
    let attempt = store::load_attempt(db, attempt_id).await?;
    if attempt.submitted_at.is_some() {
        return Err(AppError::Other("这份卷子已经交过了".into()));
    }
    let exam = store::load_exam(db, &attempt.exam_id).await?;
    let answers = store::sanitize_answers(&exam.paper, answers);
    let mut grading = initial_grading(&exam, &answers, ai_available);
    store::submit(db, attempt_id, &answers, elapsed_ms, &grading, now).await?;
    apply_card_effects(db, &exam, &mut grading, now).await?;
    store::write_grading(db, attempt_id, &grading, now).await?;
    let attempt = store::load_attempt(db, attempt_id).await?;
    Ok((exam, attempt))
}

/// AI 批改的进度。
#[derive(Debug, Clone, Serialize)]
pub struct GradeProgress {
    pub done: usize,
    pub total: usize,
}

/// 依据：题目出处附近的讲稿。综合题每处各取一段（最多三处），前面写上讲名。
async fn excerpt_for(db: &Db, exam: &ExamRecord, item: &ExamItem) -> AppResult<String> {
    let mut parts = Vec::new();
    let many = item.refs.len() > 1;
    for r in item.refs.iter().take(3) {
        let text = crate::pipeline::quiz::excerpt_around(db, &r.video_id, r.ms).await?;
        if text.trim().is_empty() {
            continue;
        }
        if many {
            let title = exam
                .paper
                .lecture(&r.video_id)
                .map(|l| l.title.as_str())
                .unwrap_or("");
            parts.push(format!("【{title}】\n{text}"));
        } else {
            parts.push(text);
        }
    }
    Ok(parts.join("\n\n"))
}

async fn grade_one_with_ai(
    db: &Db,
    provider: &Provider,
    model: &str,
    exam: &ExamRecord,
    item: &ExamItem,
    answer: &str,
) -> AppResult<ItemGrade> {
    let q = &item.question;
    let text = |key: &str| {
        q.get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string()
    };
    let key_points = string_list(q.get("key_points"));
    let excerpt = excerpt_for(db, exam, item).await?;
    let answer: String = answer.trim().chars().take(3000).collect();
    let req = crate::llm::prompts::exam_grade_request(
        model,
        item.kind.id(),
        &text("stem"),
        &text("answer"),
        &key_points,
        &text("explanation"),
        &excerpt,
        &answer,
        item.points,
    );
    let max = item.points;
    let points = key_points.len();
    let ai = crate::pipeline::ai::complete_parsed(provider, &req, |content| {
        parse_ai_grade(content, max, points)
    })
    .await?;
    Ok(ai_grade(max, ai))
}

/// 批改等 AI 的主观题：一次批三道，每批完一道就存一次（界面上能一道道看到红笔批出来），
/// 失败的转成自己评并写明原因。全部批完后把结果记进复习卡。
pub async fn grade_pending(
    db: &Db,
    provider: &Provider,
    model: &str,
    attempt_id: &str,
    cancel: &AtomicBool,
    on_progress: &mut (dyn FnMut(GradeProgress) + Send),
) -> AppResult<AttemptRecord> {
    use futures_util::stream::{self, StreamExt};

    let attempt = store::load_attempt(db, attempt_id).await?;
    let exam = store::load_exam(db, &attempt.exam_id).await?;
    let Some(mut grading) = attempt.grading.clone() else {
        return Err(AppError::Other("这份卷子还没交".into()));
    };
    // 题和作答先拷出来：异步闭包的参数借用卷面的话，放进要求 Send 的后台任务会过不了生命周期检查。
    let pending: Vec<(ExamItem, String)> = exam
        .paper
        .items()
        .filter(|item| {
            grading
                .get(&item.key)
                .is_some_and(|g| g.status == GradeStatus::Pending)
        })
        .map(|item| {
            let text = attempt
                .answers
                .get(&item.key)
                .and_then(|a| a.text.clone())
                .unwrap_or_default();
            (item.clone(), text)
        })
        .collect();
    let total = pending.len();
    on_progress(GradeProgress { done: 0, total });
    let exam_ref = &exam;
    let mut results = stream::iter(pending)
        .map(|(item, text)| async move {
            let result = if cancel.load(Ordering::SeqCst) {
                Err(AppError::Other("批改停下了".into()))
            } else {
                grade_one_with_ai(db, provider, model, exam_ref, &item, &text).await
            };
            (item.key, item.points, result)
        })
        .buffer_unordered(3);
    let mut done = 0;
    while let Some((key, max, result)) = results.next().await {
        let graded = match result {
            Ok(g) => g,
            Err(error) => ItemGrade {
                error: Some(error.to_string()),
                ..grade(0.0, max, GradeStatus::NeedsSelf, GradedBy::SelfGrade)
            },
        };
        // 批改期间用户可能自己评了别的题：每次都在库里最新的一份上只改这一道。
        grading = latest_grading(db, attempt_id).await?.unwrap_or(grading);
        grading.insert(key, graded);
        done += 1;
        store::write_grading(
            db,
            attempt_id,
            &grading,
            chrono::Utc::now().timestamp_millis(),
        )
        .await?;
        on_progress(GradeProgress { done, total });
    }
    drop(results);
    let now = chrono::Utc::now().timestamp_millis();
    let mut grading = latest_grading(db, attempt_id).await?.unwrap_or(grading);
    apply_card_effects(db, &exam, &mut grading, now).await?;
    store::write_grading(db, attempt_id, &grading, now).await?;
    store::load_attempt(db, attempt_id).await
}

async fn latest_grading(db: &Db, attempt_id: &str) -> AppResult<Option<Grading>> {
    Ok(store::load_attempt(db, attempt_id).await?.grading)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline::mock_exam::{ExamPaper, ExamSection, ExamSpec, ItemRef};
    use serde_json::json;

    #[test]
    fn fill_judging_matches_the_frontend_cases() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../../../src/lib/fillAnswer.cases.json"))
                .unwrap();
        for case in fixture["canonical"].as_array().unwrap() {
            let input = case["input"].as_str().unwrap();
            assert_eq!(
                canonical_fill(input),
                case["output"].as_str().unwrap(),
                "归一 {input:?}"
            );
        }
        for case in fixture["judge"].as_array().unwrap() {
            let answer = case["answer"].as_str().unwrap();
            let blanks: Vec<String> = serde_json::from_value(case["blanks"].clone()).unwrap();
            let expected: Vec<bool> = serde_json::from_value(case["results"].clone()).unwrap();
            assert_eq!(
                judge_blanks(answer, &blanks),
                expected,
                "{answer:?} {blanks:?}"
            );
        }
    }

    fn item(kind: ItemKind, question: Value, points: f64) -> ExamItem {
        ExamItem {
            key: "i1".into(),
            kind,
            question,
            points,
            refs: vec![ItemRef {
                video_id: "v1".into(),
                ms: Some(1000),
            }],
            card_id: None,
            concept_id: None,
            concept: None,
            origin: ItemOrigin::Bank,
        }
    }

    fn choose(indexes: &[usize]) -> ItemAnswer {
        ItemAnswer {
            choice: Some(indexes.to_vec()),
            ..Default::default()
        }
    }

    #[test]
    fn single_choice_is_all_or_nothing() {
        let q = item(
            ItemKind::Single,
            json!({"type":"single","stem":"?","options":["甲","乙","丙","丁"],"answer":"丙"}),
            2.0,
        );
        assert_eq!(grade_objective(&q, Some(&choose(&[2]))).unwrap().score, 2.0);
        let wrong = grade_objective(&q, Some(&choose(&[1]))).unwrap();
        assert_eq!((wrong.score, wrong.status), (0.0, GradeStatus::Wrong));
        assert_eq!(
            grade_objective(&q, None).unwrap().status,
            GradeStatus::Blank
        );
        assert_eq!(
            grade_objective(&q, Some(&choose(&[9]))).unwrap().score,
            0.0,
            "越界的下标不算选了对的"
        );
    }

    #[test]
    fn multi_choice_gives_half_for_missing_one_and_nothing_for_a_wrong_pick() {
        let q = item(
            ItemKind::Multi,
            json!({"type":"multi","stem":"?","options":["A","B","C","D"],"answer":["A","C","D"]}),
            3.0,
        );
        assert_eq!(
            grade_objective(&q, Some(&choose(&[0, 2, 3])))
                .unwrap()
                .status,
            GradeStatus::Correct
        );
        let partial = grade_objective(&q, Some(&choose(&[0, 2]))).unwrap();
        assert_eq!((partial.score, partial.status), (1.5, GradeStatus::Partial));
        assert_eq!(
            grade_objective(&q, Some(&choose(&[0, 1]))).unwrap().score,
            0.0
        );
    }

    #[test]
    fn judge_and_fill() {
        let judge = item(
            ItemKind::Judge,
            json!({"type":"judge","stem":"?","answer":false}),
            1.0,
        );
        let said_false = ItemAnswer {
            judged: Some(false),
            ..Default::default()
        };
        assert_eq!(
            grade_objective(&judge, Some(&said_false)).unwrap().score,
            1.0
        );
        let fill = item(
            ItemKind::Fill,
            json!({"type":"fill","stem":"____ 与 ____ 与 ____","answer":"a | b | c"}),
            2.0,
        );
        let two_of_three = ItemAnswer {
            blanks: Some(vec!["A".into(), "x".into(), "c".into()]),
            ..Default::default()
        };
        let g = grade_objective(&fill, Some(&two_of_three)).unwrap();
        assert_eq!(g.blanks, Some(vec![true, false, true]));
        assert_eq!(
            (g.score, g.status),
            (1.0, GradeStatus::Partial),
            "2/3 × 2 分向下取到 1 分"
        );
    }

    fn exam_with(items: Vec<ExamItem>) -> ExamRecord {
        let mut sections: Vec<ExamSection> = Vec::new();
        for (i, mut it) in items.into_iter().enumerate() {
            it.key = format!("i{}", i + 1);
            match sections.iter_mut().find(|s| s.kind == it.kind) {
                Some(s) => s.items.push(it),
                None => sections.push(ExamSection {
                    kind: it.kind,
                    items: vec![it],
                }),
            }
        }
        ExamRecord {
            id: "e1".into(),
            course_id: "c1".into(),
            title: "t".into(),
            spec: ExamSpec {
                title: String::new(),
                video_ids: vec![],
                duration_min: 60,
                mix: Default::default(),
                focus_weak: false,
                ai_fill: false,
                exam_plan_id: None,
                followup_of: None,
                seed: None,
            },
            paper: ExamPaper {
                sections,
                lectures: vec![],
                notes: vec![],
            },
            duration_min: 60,
            total_points: 0.0,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn written_answers_wait_for_the_ai_or_for_the_student() {
        let exam = exam_with(vec![
            item(
                ItemKind::Judge,
                json!({"type":"judge","stem":"?","answer":true}),
                1.0,
            ),
            item(
                ItemKind::Short,
                json!({"type":"short","stem":"为什么？","answer":"因为……"}),
                10.0,
            ),
            item(
                ItemKind::Short,
                json!({"type":"short","stem":"怎么做？","answer":"这样"}),
                10.0,
            ),
        ]);
        let mut answers = Answers::new();
        answers.insert(
            "i2".into(),
            ItemAnswer {
                text: Some("我的回答".into()),
                ..Default::default()
            },
        );
        let with_ai = initial_grading(&exam, &answers, true);
        assert_eq!(with_ai["i1"].status, GradeStatus::Blank);
        assert_eq!(with_ai["i2"].status, GradeStatus::Pending);
        assert_eq!(
            with_ai["i3"].status,
            GradeStatus::Blank,
            "没写的主观题不用麻烦 AI"
        );
        let without = initial_grading(&exam, &answers, false);
        assert_eq!(without["i2"].status, GradeStatus::NeedsSelf);
    }

    #[test]
    fn ai_scores_are_clamped_and_snapped() {
        let s = parse_ai_grade(
            r#"{"score": 7.3, "hits":[true,false,true], "feedback":"漏了一点","missed":["条件"]}"#,
            10.0,
            3,
        )
        .unwrap();
        assert_eq!(s.score, 7.5);
        assert_eq!(s.hits, Some(vec![true, false, true]));
        let over =
            parse_ai_grade(r#"{"score": "12", "hits":[true], "missed":["x"]}"#, 10.0, 3).unwrap();
        assert_eq!(over.score, 10.0);
        assert_eq!(over.hits, None, "要点数对不上就不要");
        assert!(over.missed.is_empty(), "满分不留「没答到」");
        assert!(parse_ai_grade(r#"{"feedback":"好"}"#, 10.0, 0).is_err());
        let g = ai_grade(10.0, parse_ai_grade(r#"{"score":0}"#, 10.0, 0).unwrap());
        assert_eq!(g.status, GradeStatus::Wrong);
    }

    #[test]
    fn self_grading_counts_ticked_points() {
        let q = item(
            ItemKind::Short,
            json!({"type":"short","stem":"?","answer":"a","key_points":["一","二","三"]}),
            7.0,
        );
        let prev = grade(0.0, 7.0, GradeStatus::NeedsSelf, GradedBy::SelfGrade);
        let g = self_grade(&q, &prev, Some(vec![true, true, false]), None).unwrap();
        assert_eq!(
            (g.score, g.status),
            (4.5, GradeStatus::Partial),
            "2/3 × 7 = 4.67，向下取到 4.5"
        );
        let typed = self_grade(&q, &prev, None, Some(6.2)).unwrap();
        assert_eq!(typed.score, 6.0);
        assert!(self_grade(&q, &prev, None, None).is_err());
        let objective = item(
            ItemKind::Judge,
            json!({"type":"judge","stem":"?","answer":true}),
            1.0,
        );
        assert!(self_grade(&objective, &prev, None, Some(1.0)).is_err());
    }

    #[test]
    fn what_goes_into_the_mistake_book() {
        let g = |score, max, status| grade(score, max, status, GradedBy::Auto);
        assert_eq!(
            card_effect(&g(0.0, 2.0, GradeStatus::Wrong), false),
            CardEffect::Lapse
        );
        assert_eq!(
            card_effect(&g(0.0, 2.0, GradeStatus::Blank), false),
            CardEffect::Lapse
        );
        assert_eq!(
            card_effect(&g(5.0, 10.0, GradeStatus::Partial), false),
            CardEffect::Lapse
        );
        assert_eq!(
            card_effect(&g(7.0, 10.0, GradeStatus::Partial), false),
            CardEffect::None
        );
        assert_eq!(
            card_effect(&g(2.0, 2.0, GradeStatus::Correct), false),
            CardEffect::None
        );
        assert_eq!(
            card_effect(&g(2.0, 2.0, GradeStatus::Correct), true),
            CardEffect::Won
        );
    }
}
