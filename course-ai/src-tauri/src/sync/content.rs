//! 字幕和 AI 生成内容的同步记录：每个视频一条字幕 / 字幕译文 / 章节 / 摘要 / 练习题 / 脑图 / 精华，
//! 每门课一条知识点（含讲解、出处和课程概览）。
//!
//! 合并律：这些都是**生成出来的整块内容**，没有「两边各改一半」这回事——用户要么重新识别、
//! 要么重新生成，结果整份换掉。所以按（墙钟, 设备）后写胜、整条替换。这是全序上的 max，
//! 交换、结合、幂等，满足同步内核对合并函数的要求（docs/2026-08-04-sync-merge-laws.md §1）。
//!
//! 本机的戳在 sync_content_stamps：本机改动由触发器记，合并对端版本时这里记成对端的戳。
//! 「过期」标记靠的生成指纹（ai_artifact_sources）随内容一起带过去，两边判断一致。
//!
//! 助手技能（AssistantSkill，用户自己定义的「名字 + 指令」）也走这里：同样是整条替换。
//! 考试日（ExamPlan，一门课的一场考试：名字 + 日期）和它的考纲（ExamSyllabus）也一样。
//!
//! 例外是课件手写批注（SlideInk，一页一条）：两台设备写同一页时两边的笔画都要在，
//! 所以按笔画取并集，不比戳（见 `commands/slide_ink.rs`）。
//!
//! 视频封面（Cover）也走这里：它是从视频文件截出来的一帧，没有文件的设备自己截不出来。
//! 课件（Slides、SlideDeck）也按戳后写胜，但换的时候要留住本机的图和认过的字，见
//! [`crate::sync::slides`]。
//!
//! 封面不在表里，而是数据目录里的 cover.jpg——所以不靠触发器入队，截出新封面时由
//! `enqueue_cover` 直接排进出件箱；收到时写进本机这个视频的数据目录。

use crate::error::AppResult;
use crate::sync::envelope::SyncEnvelope;
use crate::sync::slides::{self, SLIDES, SLIDE_DECK};
use serde_json::{json, Value};
use sqlx::{Sqlite, Transaction};

/// 同步导出用的一行知识点：id、名字、创建时间、解释、解释来源、别名 JSON。
type ConceptRow = (String, String, i64, Option<String>, Option<String>, String);
/// 助手记忆：内容、谁写的、课程、到期日、记下的时间。
type MemoryRow = (String, String, Option<String>, Option<String>, i64);

/// 按视频的内容记录：（记录类型, 生成指纹里的产物名）。
const VIDEO_TYPES: &[(&str, Option<&str>)] = &[
    ("Transcript", None),
    (TRANSLATION, None),
    ("Chapters", Some("chapters")),
    ("Summary", Some("summary")),
    ("Quiz", Some("quiz")),
    ("Mindmap", Some("mindmap")),
    ("Highlights", Some("highlights")),
    ("Cover", None),
];

pub const COVER: &str = "Cover";
/// 字幕译文：每个视频的每种目标语言一条，记录 id 是 `视频id:语言`（如 `v1:zh`）。
///
/// 0.4.3 发出去的是旧格式：id 就是视频 id、一条里装着这个视频所有语言。那样两台设备把同一个
/// 视频翻成不同语言时，后同步的一台会把另一台的译文整条盖掉；翻到一半同步出去的半截也会盖掉
/// 对端完整的译文。现在按语言各管各的。旧格式的记录照样能收：按语言逐个合并，只覆盖本机比它旧的。
pub const TRANSLATION: &str = "Translation";

/// 新格式的译文记录 id 拆成（视频, 语言）；旧格式（只有视频 id）返回 None。
fn translation_key(id: &str) -> Option<(&str, &str)> {
    let (video, lang) = id.rsplit_once(':')?;
    let lang_ok = !lang.is_empty()
        && lang.len() <= 20
        && lang
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    (!video.is_empty() && lang_ok).then_some((video, lang))
}

/// 记录挂在哪个视频 / 课程上。
fn owner_id<'a>(record_type: &str, id: &'a str) -> &'a str {
    if record_type == TRANSLATION {
        if let Some((video, _)) = translation_key(id) {
            return video;
        }
    }
    id
}
/// 封面比这还大就不同步（正常的封面几十 KB，这么大多半是出了什么问题）。
const COVER_MAX_BYTES: u64 = 1024 * 1024;

pub const COURSE_KNOWLEDGE: &str = "CourseKnowledge";

/// 课程的黑板封面（AI 判断的学科、关键术语、AI 画的图，或手动选的学科）。
/// 整条后写胜；AI 自动判断的结果戳是 1（弱），手动选择和「重新判断」用真实时间。
pub const COURSE_COVER: &str = "CourseCover";

/// 用户在助手里定义的技能（名字 + 指令），按技能一条，整条后写胜。不挂在课程或视频下面。
pub const ASSISTANT_SKILL: &str = "AssistantSkill";

/// 助手的长期记忆（关于用户的一句话），按条整条后写胜（见 `commands/assistant_memory.rs`）。
pub const ASSISTANT_MEMORY: &str = "AssistantMemory";

/// 用户设的考试日（课程 + 名字 + 日期），按考试一条，整条后写胜。
/// 不等课程到了再落：课程没同步过来时界面上只是不显示这场考试。
pub const EXAM_PLAN: &str = "ExamPlan";

/// 一场考试的考纲（原文、条目、对到哪些知识点），记录 id 就是考试的 id，整条后写胜。
/// 不等考试到了再落：考试还没同步过来时没有入口看它（见 `commands/exam_syllabi.rs`）。
pub const EXAM_SYLLABUS: &str = "ExamSyllabus";

/// 一页课件上的手写批注，记录 id 就是 `slide_ink.id`，挂在 `videoID` 那个视频下面。
/// 不是后写胜：笔画取并集，擦掉的按戳去掉。删除信封不照做——笔迹跟着本机的视频走。
pub const SLIDE_INK: &str = "SlideInk";

/// 复习排期的 FSRS-6 参数（按用户的复习记录训练出来的那组），只有一条（id `default`），
/// 整条后写胜；恢复默认就是删掉它。收到以后所有卡按新参数重排（见 `commands/srs_params.rs`）。
pub const SRS_PARAMS: &str = "SrsParams";

/// B 站在线学习存的一个视频（链接、名字、起播时间、带时间的笔记），按视频一条，整条后写胜。
/// 记录 id 是「课程 id:BV 号:分 P」，挂在课程下面（见 `commands/online_study.rs`）。
pub const ONLINE_STUDY: &str = "OnlineStudy";

/// 在线学习记录挂在哪门课上：id 的第一段。
fn online_study_course(id: &str) -> &str {
    id.split(':').next().unwrap_or(id)
}

/// 字幕翻译的术语表（课程 + 目标语言一份），整条后写胜。记录 id 是「课程 id:语言」，
/// 挂在课程下面（见 `pipeline/glossary.rs`）。
pub const TRANSLATION_GLOSSARY: &str = "TranslationGlossary";

fn glossary_course(id: &str) -> &str {
    crate::pipeline::glossary::record_key(id).map_or(id, |(course, _)| course)
}

/// 自动判断结果的戳：比任何真实写入都旧，只用来填空白。
pub const WEAK_STAMP: i64 = 1;

pub fn is_content(record_type: &str) -> bool {
    record_type == COURSE_KNOWLEDGE
        || record_type == COURSE_COVER
        || record_type == ASSISTANT_SKILL
        || record_type == ASSISTANT_MEMORY
        || record_type == ONLINE_STUDY
        || record_type == SRS_PARAMS
        || record_type == TRANSLATION_GLOSSARY
        || record_type == EXAM_PLAN
        || record_type == EXAM_SYLLABUS
        || record_type == SLIDE_INK
        || record_type == SLIDES
        || record_type == SLIDE_DECK
        || VIDEO_TYPES.iter().any(|(name, _)| *name == record_type)
}

/// 首次开启同步时要排进出件箱的内容记录：（记录类型, 表, 键列或键的 SQL 表达式）。
const SNAPSHOT_SOURCES: &[(&str, &str, &str)] = &[
    ("Transcript", "transcripts", "video_id"),
    (
        TRANSLATION,
        "transcript_translations",
        "video_id || ':' || lang",
    ),
    ("Chapters", "chapters", "video_id"),
    ("Summary", "summaries", "video_id"),
    ("Quiz", "quizzes", "video_id"),
    ("Mindmap", "mindmaps", "video_id"),
    ("Highlights", "video_highlights", "video_id"),
    ("CourseKnowledge", "concepts", "course_id"),
    ("CourseKnowledge", "course_knowledge_overviews", "course_id"),
    (ASSISTANT_SKILL, "assistant_skills", "id"),
    (ASSISTANT_MEMORY, "assistant_memories", "id"),
    (ONLINE_STUDY, "online_study_videos", "id"),
    (SRS_PARAMS, "srs_params", "id"),
    (
        TRANSLATION_GLOSSARY,
        "translation_glossaries",
        "course_id || ':' || lang",
    ),
    (EXAM_PLAN, "exam_plans", "id"),
    (EXAM_SYLLABUS, "exam_syllabi", "exam_plan_id"),
    (SLIDE_INK, "slide_ink", "id"),
];

/// 把本机已有的字幕和生成内容全部排进出件箱（开同步后只跑一次）。
///
/// 本机戳一并记成同一时刻：发出去的版本和本地记着的版本必须是同一个戳，
/// 否则之后比先后时，本机会把自己已经发出的内容当成更旧的。
pub async fn enqueue_snapshot(db: &crate::db::Db) -> AppResult<()> {
    let now = chrono::Utc::now().timestamp_millis();
    let mut tx = db.begin_write().await?;
    let device: String =
        sqlx::query_scalar("SELECT device_id FROM sync_device_state WHERE singleton=1")
            .fetch_optional(&mut *tx)
            .await?
            .unwrap_or_default();
    for (record_type, table, id_column) in SNAPSHOT_SOURCES {
        sqlx::query(&format!(
            "INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
             SELECT DISTINCT ?, {id_column}, 'save', ? FROM {table} WHERE {id_column} IS NOT NULL
             ON CONFLICT(record_type,record_id) DO UPDATE SET changed_at=excluded.changed_at,
               leased_at=NULL, version_counter=NULL, version_device=NULL"
        ))
        .bind(record_type)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        sqlx::query(&format!(
            "INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
             SELECT DISTINCT ?, {id_column}, ?, ? FROM {table} WHERE {id_column} IS NOT NULL
             ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device"
        ))
        .bind(record_type)
        .bind(now)
        .bind(&device)
        .execute(&mut *tx)
        .await?;
    }
    // 封面：手动选的用它自己的时间，AI 自动判断的用弱戳——开同步那一刻不能把自动结果变「新」，
    // 否则会盖掉别的设备上更早手动选好的封面。
    sqlx::query(
        "INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
         SELECT ?, course_id, 'save', CASE source WHEN 'user' THEN updated_at ELSE ? END FROM course_covers
         WHERE true
         ON CONFLICT(record_type,record_id) DO UPDATE SET changed_at=excluded.changed_at,
           leased_at=NULL, version_counter=NULL, version_device=NULL",
    )
    .bind(COURSE_COVER)
    .bind(WEAK_STAMP)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
         SELECT ?, course_id, CASE source WHEN 'user' THEN updated_at ELSE ? END, ? FROM course_covers
         WHERE true
         ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device",
    )
    .bind(COURSE_COVER)
    .bind(WEAK_STAMP)
    .bind(&device)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

fn artifact_of(record_type: &str) -> Option<&'static str> {
    VIDEO_TYPES
        .iter()
        .find(|(name, _)| *name == record_type)
        .and_then(|(_, artifact)| *artifact)
}

async fn source_of(
    tx: &mut Transaction<'_, Sqlite>,
    video_id: &str,
    artifact: Option<&str>,
) -> AppResult<Value> {
    let Some(artifact) = artifact else {
        return Ok(Value::Null);
    };
    // 哪个模型写的（`model`）是后加的：老版本不认识、也不会发，没有就当在线模型写的。
    let row: Option<(String, i64, Option<String>)> = sqlx::query_as(
        "SELECT fingerprint, generated_at, model FROM ai_artifact_sources WHERE video_id=? AND artifact=?",
    )
    .bind(video_id)
    .bind(artifact)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row
        .map(|(fingerprint, generated_at, model)| {
            json!({"fingerprint": fingerprint, "generatedAt": generated_at, "model": model})
        })
        .unwrap_or(Value::Null))
}

/// 本机有文件的视频的封面路径（没有文件的设备不往外发封面：它的封面本来就是收来的）。
/// 只在线看的 B 站讲次哪台设备都没有文件，封面是取字幕时从 B 站拿的，有就发。
async fn local_cover_path(
    tx: &mut Transaction<'_, Sqlite>,
    video_id: &str,
) -> AppResult<Option<std::path::PathBuf>> {
    let data_dir: Option<String> = sqlx::query_scalar(
        "SELECT data_dir FROM videos
         WHERE id=? AND data_dir<>''
           AND (file_path<>'' OR (source_type='bilibili' AND content_fingerprint IS NULL))",
    )
    .bind(video_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(data_dir.map(|dir| std::path::Path::new(&dir).join("cover.jpg")))
}

/// 截出了新封面：排进出件箱（和触发器做的一样：入队 + 记本机戳）。
pub async fn enqueue_cover(db: &crate::db::Db, video_id: &str) -> AppResult<()> {
    let now = chrono::Utc::now().timestamp_millis();
    let mut tx = db.begin_write().await?;
    enqueue_covers_in(&mut tx, &[video_id.to_string()], now).await?;
    tx.commit().await?;
    Ok(())
}

/// 本机已经截好的封面全部排进出件箱（封面是后来才纳入同步的，已经开着同步的设备补推一次）。
pub async fn enqueue_cover_snapshot(db: &crate::db::Db) -> AppResult<usize> {
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT id, data_dir FROM videos WHERE deleted_at IS NULL AND file_path<>'' AND data_dir<>''")
            .fetch_all(&db.pool)
            .await?;
    let ids: Vec<String> = rows
        .into_iter()
        .filter(|(_, data_dir)| std::path::Path::new(data_dir).join("cover.jpg").is_file())
        .map(|(id, _)| id)
        .collect();
    let mut tx = db.begin_write().await?;
    enqueue_covers_in(&mut tx, &ids, chrono::Utc::now().timestamp_millis()).await?;
    tx.commit().await?;
    Ok(ids.len())
}

async fn enqueue_covers_in(
    tx: &mut Transaction<'_, Sqlite>,
    ids: &[String],
    now: i64,
) -> AppResult<()> {
    let device: String =
        sqlx::query_scalar("SELECT device_id FROM sync_device_state WHERE singleton=1")
            .fetch_optional(&mut **tx)
            .await?
            .unwrap_or_default();
    for id in ids {
        sqlx::query(
            "INSERT INTO sync_outbox(record_type,record_id,operation,changed_at) VALUES (?,?,'save',?)
             ON CONFLICT(record_type,record_id) DO UPDATE SET operation='save',changed_at=excluded.changed_at,
               attempts=0,leased_at=NULL,last_error=NULL,version_counter=NULL,version_device=NULL",
        )
        .bind(COVER)
        .bind(id)
        .bind(now)
        .execute(&mut **tx)
        .await?;
        sqlx::query(
            "INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device) VALUES (?,?,?,?)
             ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device",
        )
        .bind(COVER)
        .bind(id)
        .bind(now)
        .bind(&device)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

/// 出件：从本地表拼出整条记录。记录已经不存在（内容被删光）时返回 None，外发会转成删除。
pub async fn payload(
    tx: &mut Transaction<'_, Sqlite>,
    record_type: &str,
    id: &str,
) -> AppResult<Option<Value>> {
    if record_type == COVER {
        let Some(path) = local_cover_path(tx, id).await? else {
            return Ok(None);
        };
        let size = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
        if size == 0 || size > COVER_MAX_BYTES {
            return Ok(None);
        }
        let bytes = std::fs::read(&path)?;
        use base64::Engine as _;
        return Ok(Some(
            json!({"videoID": id, "jpeg": base64::engine::general_purpose::STANDARD.encode(bytes)}),
        ));
    }
    if record_type == SLIDES || record_type == SLIDE_DECK {
        return slides::payload(tx, record_type, id).await;
    }
    let source = source_of(tx, id, artifact_of(record_type)).await?;
    let value = match record_type {
        "Transcript" => {
            let rows: Vec<(i64, i64, i64, String, Option<String>)> = sqlx::query_as(
                "SELECT segment_idx,start_ms,end_ms,text,words_json FROM transcripts WHERE video_id=? ORDER BY segment_idx",
            )
            .bind(id)
            .fetch_all(&mut **tx)
            .await?;
            if rows.is_empty() {
                return Ok(None);
            }
            let segments: Vec<Value> = rows
                .into_iter()
                .map(|(idx, start, end, text, words)| json!([idx, start, end, text, words]))
                .collect();
            json!({"videoID": id, "segments": segments})
        }
        TRANSLATION => {
            // 新格式只装这一种语言；旧格式（本机升级前排进出件箱、还没发出去的）装全部语言。
            let (video, lang) = match translation_key(id) {
                Some((video, lang)) => (video, Some(lang)),
                None => (id, None),
            };
            let rows: Vec<(i64, String, String, String)> = sqlx::query_as(
                "SELECT segment_idx,lang,source_text,text FROM transcript_translations
                 WHERE video_id=? AND (? IS NULL OR lang=?) ORDER BY lang, segment_idx",
            )
            .bind(video)
            .bind(lang)
            .bind(lang)
            .fetch_all(&mut **tx)
            .await?;
            if rows.is_empty() {
                return Ok(None);
            }
            // 带上翻译时的原文：对端据此和自己的字幕比对，原文对不上的译文不显示（和本机一样）。
            let rows: Vec<Value> = rows
                .into_iter()
                .map(|(idx, lang, source, text)| json!([idx, lang, source, text]))
                .collect();
            json!({"videoID": video, "rows": rows})
        }
        "Chapters" => {
            let rows: Vec<(String, Option<String>, i64, i64, i64)> = sqlx::query_as(
                "SELECT title,summary,start_ms,end_ms,order_index FROM chapters WHERE video_id=? ORDER BY order_index, start_ms",
            )
            .bind(id)
            .fetch_all(&mut **tx)
            .await?;
            if rows.is_empty() {
                return Ok(None);
            }
            let chapters: Vec<Value> = rows
                .into_iter()
                .map(|(title, summary, start, end, order)| {
                    json!([title, summary, start, end, order])
                })
                .collect();
            json!({"videoID": id, "chapters": chapters, "source": source})
        }
        "Summary" | "Quiz" | "Mindmap" | "Highlights" => {
            let (table, column) = single_table(record_type);
            let row: Option<(String, i64)> = sqlx::query_as(&format!(
                "SELECT {column}, generated_at FROM {table} WHERE video_id=?"
            ))
            .bind(id)
            .fetch_optional(&mut **tx)
            .await?;
            let Some((content, generated_at)) = row else {
                return Ok(None);
            };
            json!({"videoID": id, "content": content, "generatedAt": generated_at, "source": source})
        }
        COURSE_COVER => {
            let row: Option<(String, String, Option<String>, String)> = sqlx::query_as(
                "SELECT kind, terms_json, art_json, source FROM course_covers WHERE course_id=?",
            )
            .bind(id)
            .fetch_optional(&mut **tx)
            .await?;
            let Some((kind, terms, art, source)) = row else {
                return Ok(None);
            };
            json!({"courseID": id, "kind": kind, "termsJson": terms, "artJson": art, "source": source})
        }
        ASSISTANT_SKILL => {
            let row: Option<(String, String, i64)> = sqlx::query_as(
                "SELECT name, instruction, created_at FROM assistant_skills WHERE id=?",
            )
            .bind(id)
            .fetch_optional(&mut **tx)
            .await?;
            let Some((name, instruction, created_at)) = row else {
                return Ok(None);
            };
            json!({"skillID": id, "name": name, "instruction": instruction, "createdAt": created_at})
        }
        ASSISTANT_MEMORY => {
            let row: Option<MemoryRow> = sqlx::query_as(
                "SELECT content, origin, course_id, expires_on, created_at FROM assistant_memories WHERE id=?",
            )
            .bind(id)
            .fetch_optional(&mut **tx)
            .await?;
            let Some((content, origin, course_id, expires_on, created_at)) = row else {
                return Ok(None);
            };
            // courseID、expiresOn 总是写上（所有课程、一直有效写 null）：收的一方靠「有没有这一项」分辨老版本。
            json!({"memoryID": id, "content": content, "origin": origin, "courseID": course_id, "expiresOn": expires_on, "createdAt": created_at})
        }
        ONLINE_STUDY => {
            let row: Option<(String, String, String, Option<i64>, String, i64)> = sqlx::query_as(
                "SELECT course_id, url, title, start_ms, notes_json, created_at FROM online_study_videos WHERE id=?",
            )
            .bind(id)
            .fetch_optional(&mut **tx)
            .await?;
            let Some((course_id, url, title, start_ms, notes_json, created_at)) = row else {
                return Ok(None);
            };
            let notes: Value = serde_json::from_str(&notes_json).unwrap_or_else(|_| json!([]));
            json!({"courseID": course_id, "url": url, "title": title, "startMs": start_ms, "notes": notes, "createdAt": created_at})
        }
        SRS_PARAMS => {
            let Some(payload) = crate::commands::srs_params::synced_payload(tx).await? else {
                return Ok(None);
            };
            payload
        }
        TRANSLATION_GLOSSARY => {
            let Some(payload) = crate::pipeline::glossary::synced_payload(tx, id).await? else {
                return Ok(None);
            };
            payload
        }
        EXAM_PLAN => {
            let Some(payload) = crate::commands::exam_plans::synced_payload(tx, id).await? else {
                return Ok(None);
            };
            payload
        }
        EXAM_SYLLABUS => {
            let Some(payload) = crate::commands::exam_syllabi::synced_payload(tx, id).await? else {
                return Ok(None);
            };
            payload
        }
        SLIDE_INK => {
            let Some(payload) = crate::commands::slide_ink::synced_payload(tx, id).await? else {
                return Ok(None);
            };
            payload
        }
        COURSE_KNOWLEDGE => {
            let concepts: Vec<ConceptRow> = sqlx::query_as(
                "SELECT id,name,created_at,explanation,explanation_source,aliases FROM concepts WHERE course_id=? ORDER BY id",
            )
            .bind(id)
            .fetch_all(&mut **tx)
            .await?;
            let occurrences: Vec<(String, String, i64)> = sqlx::query_as(
                "SELECT o.concept_id,o.video_id,o.start_ms FROM concept_occurrences o
                 JOIN concepts c ON c.id=o.concept_id WHERE c.course_id=? ORDER BY 1,2,3",
            )
            .bind(id)
            .fetch_all(&mut **tx)
            .await?;
            let overview: Option<(String, String, i64)> = sqlx::query_as(
                "SELECT content_json,source_fingerprint,generated_at FROM course_knowledge_overviews WHERE course_id=?",
            )
            .bind(id)
            .fetch_optional(&mut **tx)
            .await?;
            if concepts.is_empty() && overview.is_none() {
                return Ok(None);
            }
            let ranked_at: Option<i64> = sqlx::query_scalar(
                "SELECT ranked_at FROM concept_prerequisite_runs WHERE course_id=?",
            )
            .bind(id)
            .fetch_optional(&mut **tx)
            .await?;
            let edges: Vec<(String, String)> = sqlx::query_as(
                "SELECT p.concept_id,p.prereq_id FROM concept_prerequisites p
                 JOIN concepts c ON c.id=p.concept_id WHERE c.course_id=? ORDER BY 1,2",
            )
            .bind(id)
            .fetch_all(&mut **tx)
            .await?;
            // 先修关系是后加的：排过才带这一项；老版本不认识，收到也不出错。
            let prerequisites = ranked_at.map(|at| {
                json!({
                    "rankedAt": at,
                    "edges": edges.into_iter().map(|(c, p)| json!([c, p])).collect::<Vec<_>>(),
                })
            });
            json!({
                "courseID": id,
                // 第 6 项别名是后加的：老版本只读前 5 项，收到也不出错。
                "concepts": concepts.into_iter().map(|(cid, name, created, explanation, source, aliases)| json!([cid, name, created, explanation, source, crate::pipeline::concepts::parse_aliases(&aliases)])).collect::<Vec<_>>(),
                "occurrences": occurrences.into_iter().map(|(cid, vid, at)| json!([cid, vid, at])).collect::<Vec<_>>(),
                "overview": overview.map(|(content, fingerprint, generated)| json!({"contentJson": content, "sourceFingerprint": fingerprint, "generatedAt": generated})),
                "prerequisites": prerequisites,
            })
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}

fn single_table(record_type: &str) -> (&'static str, &'static str) {
    match record_type {
        "Summary" => ("summaries", "content_md"),
        "Quiz" => ("quizzes", "questions_json"),
        "Mindmap" => ("mindmaps", "markmap_md"),
        _ => ("video_highlights", "segments_json"),
    }
}

/// 合并结果：Parked = 依赖的视频 / 课程还没到，留着下一轮再试。
pub enum ContentOutcome {
    Applied,
    Skipped,
    Parked,
}

async fn local_stamp(
    tx: &mut Transaction<'_, Sqlite>,
    record_type: &str,
    id: &str,
) -> AppResult<(i64, String)> {
    Ok(sqlx::query_as(
        "SELECT updated_at, device FROM sync_content_stamps WHERE record_type=? AND record_id=?",
    )
    .bind(record_type)
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?
    .unwrap_or((0, String::new())))
}

async fn set_stamp(tx: &mut Transaction<'_, Sqlite>, envelope: &SyncEnvelope) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device) VALUES (?,?,?,?)
         ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device",
    )
    .bind(&envelope.record_type)
    .bind(&envelope.record_id)
    .bind(envelope.updated_at)
    .bind(&envelope.version.device)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// 合并时本机又往里添了东西（或者清掉了作废的）：当成本机的改动再发出去。触发器在合并时关着，
/// 所以自己入队、自己记戳。戳只比 `after` 大 1，压不过别处更晚的真改动。
async fn enqueue_merged(
    tx: &mut Transaction<'_, Sqlite>,
    record_type: &str,
    id: &str,
    after: i64,
) -> AppResult<()> {
    let device: String =
        sqlx::query_scalar("SELECT device_id FROM sync_device_state WHERE singleton=1")
            .fetch_optional(&mut **tx)
            .await?
            .unwrap_or_default();
    sqlx::query(
        "INSERT INTO sync_outbox(record_type,record_id,operation,changed_at) VALUES (?,?,'save',?)
         ON CONFLICT(record_type,record_id) DO UPDATE SET operation='save',changed_at=excluded.changed_at,
           attempts=0,leased_at=NULL,last_error=NULL,version_counter=NULL,version_device=NULL",
    )
    .bind(record_type)
    .bind(id)
    .bind(after + 1)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device) VALUES (?,?,?,?)
         ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device",
    )
    .bind(record_type)
    .bind(id)
    .bind(after + 1)
    .bind(&device)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// 换了或移除了 PPT，本机课件页上旧 PPT 的字清掉了。对端那份课件页（清过的）比本机的新，它会
/// 跟着来；本机的更新，就得由本机把清过的这份发出去，不然对端留着作废的字。
async fn after_deck_text_cleared(
    tx: &mut Transaction<'_, Sqlite>,
    video_id: &str,
    deck_changed_at: i64,
) -> AppResult<()> {
    let (stamp, _) = local_stamp(tx, SLIDES, video_id).await?;
    if stamp > deck_changed_at {
        enqueue_merged(tx, SLIDES, video_id, stamp).await?;
    }
    Ok(())
}

/// 对端的版本比本地新吗？（墙钟, 设备）字典序比较，两台设备得出同一个胜者。
async fn remote_wins(tx: &mut Transaction<'_, Sqlite>, envelope: &SyncEnvelope) -> AppResult<bool> {
    let (local_ms, local_device) =
        local_stamp(tx, &envelope.record_type, &envelope.record_id).await?;
    Ok((envelope.updated_at, envelope.version.device.as_str()) > (local_ms, local_device.as_str()))
}

async fn exists(tx: &mut Transaction<'_, Sqlite>, table: &str, id: &str) -> AppResult<bool> {
    Ok(
        sqlx::query_scalar(&format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE id=?)"))
            .bind(id)
            .fetch_one(&mut **tx)
            .await?,
    )
}

async fn write_source(
    tx: &mut Transaction<'_, Sqlite>,
    video_id: &str,
    record_type: &str,
    source: Option<&Value>,
) -> AppResult<()> {
    let Some(artifact) = artifact_of(record_type) else {
        return Ok(());
    };
    match source.filter(|value| !value.is_null()) {
        Some(source) => {
            let fingerprint = source
                .get("fingerprint")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let generated_at = source
                .get("generatedAt")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            sqlx::query(
                "INSERT INTO ai_artifact_sources(video_id,artifact,fingerprint,generated_at,model) VALUES (?,?,?,?,?)
                 ON CONFLICT(video_id,artifact) DO UPDATE SET fingerprint=excluded.fingerprint,
                   generated_at=excluded.generated_at, model=excluded.model",
            )
            .bind(video_id)
            .bind(artifact)
            .bind(fingerprint)
            .bind(generated_at)
            .bind(source.get("model").and_then(Value::as_str))
            .execute(&mut **tx)
            .await?;
        }
        None => {
            sqlx::query("DELETE FROM ai_artifact_sources WHERE video_id=? AND artifact=?")
                .bind(video_id)
                .bind(artifact)
                .execute(&mut **tx)
                .await?;
        }
    }
    Ok(())
}

/// 合并一条保存信封（调用方已经在回声抑制的事务里）。
pub async fn save(
    tx: &mut Transaction<'_, Sqlite>,
    envelope: &SyncEnvelope,
) -> AppResult<ContentOutcome> {
    let id = envelope.record_id.as_str();
    let payload = &envelope.payload;
    // 手写批注按笔画合，不比先后，也不记戳。
    if envelope.record_type == SLIDE_INK {
        return crate::commands::slide_ink::apply_synced(tx, id, payload).await;
    }
    let owner_ready = match envelope.record_type.as_str() {
        COURSE_KNOWLEDGE | COURSE_COVER => exists(tx, "courses", id).await?,
        // 技能不挂在任何东西下面，随到随落。
        ASSISTANT_SKILL | ASSISTANT_MEMORY => true,
        // 考试日也随到随落：课程没同步过来时界面上只是先不显示。
        EXAM_PLAN | EXAM_SYLLABUS => true,
        // 参数也不挂在任何东西下面。
        SRS_PARAMS => true,
        ONLINE_STUDY => exists(tx, "courses", online_study_course(id)).await?,
        TRANSLATION_GLOSSARY => exists(tx, "courses", glossary_course(id)).await?,
        _ => exists(tx, "videos", owner_id(&envelope.record_type, id)).await?,
    };
    if !owner_ready {
        return Ok(ContentOutcome::Parked);
    }
    // 旧格式的整条译文：按语言逐个比先后、逐个合并，不能整条后写胜（见 TRANSLATION）。
    if envelope.record_type == TRANSLATION && translation_key(id).is_none() {
        merge_legacy_translations(tx, envelope, Some(payload)).await?;
        set_stamp(tx, envelope).await?;
        return Ok(ContentOutcome::Applied);
    }
    if !remote_wins(tx, envelope).await? {
        return Ok(ContentOutcome::Skipped);
    }
    match envelope.record_type.as_str() {
        SLIDES => match slides::apply(tx, id, payload).await? {
            None => return Ok(ContentOutcome::Skipped),
            Some(true) => {
                enqueue_merged(tx, SLIDES, id, envelope.updated_at).await?;
                return Ok(ContentOutcome::Applied);
            }
            Some(false) => {}
        },
        SLIDE_DECK => match slides::apply_deck(tx, id, payload).await? {
            None => return Ok(ContentOutcome::Skipped),
            Some(cleared) => {
                if cleared {
                    after_deck_text_cleared(tx, id, envelope.updated_at).await?;
                }
            }
        },
        COVER => {
            use base64::Engine as _;
            let row: Option<(String, String)> =
                sqlx::query_as("SELECT file_path, data_dir FROM videos WHERE id=?")
                    .bind(id)
                    .fetch_optional(&mut **tx)
                    .await?;
            let Some((file_path, data_dir)) = row.filter(|(_, data_dir)| !data_dir.is_empty())
            else {
                return Ok(ContentOutcome::Skipped);
            };
            let cover = std::path::Path::new(&data_dir).join("cover.jpg");
            // 本机有文件、也已经截过封面：用自己的（同一个文件截出来的，没必要换）。
            if !file_path.is_empty() && cover.is_file() {
                return Ok(ContentOutcome::Skipped);
            }
            let Some(bytes) = payload
                .get("jpeg")
                .and_then(Value::as_str)
                .and_then(|text| base64::engine::general_purpose::STANDARD.decode(text).ok())
                .filter(|bytes| !bytes.is_empty())
            else {
                return Ok(ContentOutcome::Skipped);
            };
            // 写不进（数据目录在没接上的移动硬盘上、没有写权限）：封面只是个缩略图，
            // 跳过就好。报错的话这条信封会一直留在进件目录里重试。
            let temporary = cover.with_extension("jpg.sync-tmp");
            let written = std::fs::create_dir_all(&data_dir)
                .and_then(|()| std::fs::write(&temporary, &bytes))
                .and_then(|()| std::fs::rename(&temporary, &cover));
            if let Err(error) = written {
                tracing::warn!(video_id = %id, %error, "同步来的封面写不进数据目录，跳过");
                let _ = std::fs::remove_file(&temporary);
                return Ok(ContentOutcome::Skipped);
            }
        }
        "Transcript" => {
            sqlx::query("DELETE FROM transcripts WHERE video_id=?")
                .bind(id)
                .execute(&mut **tx)
                .await?;
            for segment in payload
                .get("segments")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                sqlx::query(
                    "INSERT INTO transcripts(video_id,segment_idx,start_ms,end_ms,text,words_json) VALUES (?,?,?,?,?,?)",
                )
                .bind(id)
                .bind(segment.get(0).and_then(Value::as_i64).unwrap_or(0))
                .bind(segment.get(1).and_then(Value::as_i64).unwrap_or(0))
                .bind(segment.get(2).and_then(Value::as_i64).unwrap_or(0))
                .bind(segment.get(3).and_then(Value::as_str).unwrap_or_default())
                .bind(segment.get(4).and_then(Value::as_str))
                .execute(&mut **tx)
                .await?;
            }
            // 字幕到了，这台设备就不必再处理这个视频（同步过来的条目原本是「待处理」）。
            sqlx::query("UPDATE videos SET processed_status='done' WHERE id=? AND processed_status IN ('pending','failed')")
                .bind(id)
                .execute(&mut **tx)
                .await?;
        }
        TRANSLATION => {
            let Some((video, lang)) = translation_key(id) else {
                return Ok(ContentOutcome::Skipped);
            };
            replace_translation(tx, video, lang, payload).await?;
        }
        "Chapters" => {
            sqlx::query("DELETE FROM chapters WHERE video_id=?")
                .bind(id)
                .execute(&mut **tx)
                .await?;
            for chapter in payload
                .get("chapters")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                sqlx::query(
                    "INSERT INTO chapters(video_id,title,summary,start_ms,end_ms,order_index) VALUES (?,?,?,?,?,?)",
                )
                .bind(id)
                .bind(chapter.get(0).and_then(Value::as_str).unwrap_or_default())
                .bind(chapter.get(1).and_then(Value::as_str))
                .bind(chapter.get(2).and_then(Value::as_i64).unwrap_or(0))
                .bind(chapter.get(3).and_then(Value::as_i64).unwrap_or(0))
                .bind(chapter.get(4).and_then(Value::as_i64).unwrap_or(0))
                .execute(&mut **tx)
                .await?;
            }
            write_source(tx, id, "Chapters", payload.get("source")).await?;
        }
        "Summary" | "Quiz" | "Mindmap" | "Highlights" => {
            let (table, column) = single_table(&envelope.record_type);
            sqlx::query(&format!(
                "INSERT INTO {table}(video_id,{column},generated_at) VALUES (?,?,?)
                 ON CONFLICT(video_id) DO UPDATE SET {column}=excluded.{column}, generated_at=excluded.generated_at"
            ))
            .bind(id)
            .bind(payload.get("content").and_then(Value::as_str).unwrap_or_default())
            .bind(payload.get("generatedAt").and_then(Value::as_i64).unwrap_or(envelope.updated_at))
            .execute(&mut **tx)
            .await?;
            write_source(tx, id, &envelope.record_type, payload.get("source")).await?;
        }
        COURSE_COVER => {
            // 内容在写进来之前再校验一遍：别的设备（或旧版本）送来的东西同样不可信。
            let Some(cover) = crate::commands::course_covers::validate_synced(payload) else {
                return Ok(ContentOutcome::Skipped);
            };
            sqlx::query(
                "INSERT INTO course_covers(course_id,kind,terms_json,art_json,source,updated_at) VALUES (?,?,?,?,?,?)
                 ON CONFLICT(course_id) DO UPDATE SET kind=excluded.kind, terms_json=excluded.terms_json,
                   art_json=excluded.art_json, source=excluded.source, updated_at=excluded.updated_at",
            )
            .bind(id)
            .bind(&cover.kind)
            .bind(serde_json::to_string(&cover.terms)?)
            .bind(cover.art.as_ref().map(serde_json::to_string).transpose()?)
            .bind(&cover.source)
            .bind(envelope.updated_at)
            .execute(&mut **tx)
            .await?;
        }
        ASSISTANT_SKILL => {
            let Some((name, instruction, created_at)) =
                crate::commands::assistant_skills::validate_synced(payload)
            else {
                return Ok(ContentOutcome::Skipped);
            };
            sqlx::query(
                "INSERT INTO assistant_skills(id,name,instruction,created_at,updated_at) VALUES (?,?,?,?,?)
                 ON CONFLICT(id) DO UPDATE SET name=excluded.name, instruction=excluded.instruction,
                   created_at=excluded.created_at, updated_at=excluded.updated_at",
            )
            .bind(id)
            .bind(&name)
            .bind(&instruction)
            .bind(created_at)
            .bind(envelope.updated_at)
            .execute(&mut **tx)
            .await?;
        }
        ASSISTANT_MEMORY => {
            let Some(memory) = crate::commands::assistant_memory::validate_synced(payload) else {
                return Ok(ContentOutcome::Skipped);
            };
            // 老版本发来的没有 courseID / expiresOn：本机已有这条就留着它的范围，新来的当所有课程、一直有效。
            let knows_course = memory.course_id.is_some();
            let knows_expiry = memory.expires_on.is_some();
            sqlx::query(
                "INSERT INTO assistant_memories(id,content,origin,course_id,expires_on,created_at,updated_at) VALUES (?,?,?,?,?,?,?)
                 ON CONFLICT(id) DO UPDATE SET content=excluded.content, origin=excluded.origin,
                   course_id=CASE WHEN ? THEN excluded.course_id ELSE assistant_memories.course_id END,
                   expires_on=CASE WHEN ? THEN excluded.expires_on ELSE assistant_memories.expires_on END,
                   created_at=excluded.created_at, updated_at=excluded.updated_at",
            )
            .bind(id)
            .bind(&memory.content)
            .bind(memory.origin)
            .bind(memory.course_id.flatten())
            .bind(memory.expires_on.flatten())
            .bind(memory.created_at)
            .bind(envelope.updated_at)
            .bind(knows_course)
            .bind(knows_expiry)
            .execute(&mut **tx)
            .await?;
        }
        EXAM_PLAN => {
            if !crate::commands::exam_plans::apply_synced(tx, id, payload, envelope.updated_at)
                .await?
            {
                return Ok(ContentOutcome::Skipped);
            }
        }
        EXAM_SYLLABUS => {
            if !crate::commands::exam_syllabi::apply_synced(tx, id, payload, envelope.updated_at)
                .await?
            {
                return Ok(ContentOutcome::Skipped);
            }
        }
        SRS_PARAMS => {
            if !crate::commands::srs_params::apply_synced(tx, payload, envelope.updated_at).await? {
                return Ok(ContentOutcome::Skipped);
            }
        }
        TRANSLATION_GLOSSARY => {
            let (Some((course, lang)), Some((terms, extracted))) = (
                crate::pipeline::glossary::record_key(id),
                crate::pipeline::glossary::validate_synced(payload),
            ) else {
                return Ok(ContentOutcome::Skipped);
            };
            sqlx::query(
                "INSERT INTO translation_glossaries(course_id,lang,terms_json,extracted_json,updated_at) VALUES (?,?,?,?,?)
                 ON CONFLICT(course_id,lang) DO UPDATE SET terms_json=excluded.terms_json,
                   extracted_json=excluded.extracted_json, updated_at=excluded.updated_at",
            )
            .bind(course)
            .bind(lang)
            .bind(&terms)
            .bind(&extracted)
            .bind(envelope.updated_at)
            .execute(&mut **tx)
            .await?;
        }
        ONLINE_STUDY => {
            let Some((course_id, url, title, start_ms, notes_json, created_at)) =
                crate::commands::online_study::validate_synced(id, payload)
            else {
                return Ok(ContentOutcome::Skipped);
            };
            sqlx::query(
                "INSERT INTO online_study_videos(id,course_id,url,title,start_ms,notes_json,created_at,updated_at)
                 VALUES (?,?,?,?,?,?,?,?)
                 ON CONFLICT(id) DO UPDATE SET title=excluded.title, start_ms=excluded.start_ms,
                   notes_json=excluded.notes_json, created_at=excluded.created_at, updated_at=excluded.updated_at",
            )
            .bind(id)
            .bind(&course_id)
            .bind(&url)
            .bind(&title)
            .bind(start_ms)
            .bind(&notes_json)
            .bind(created_at)
            .bind(envelope.updated_at)
            .execute(&mut **tx)
            .await?;
        }
        COURSE_KNOWLEDGE => {
            // 知识点 id 跨设备保持不变：费曼复述的记录按「concept:<id>」引用它们。
            // 删知识点只会级联删出处和先修边（下面整份重写），不会碰到用户自己的东西。
            // 老版本发来的不带先修关系：先记下本机的边，知识点重写完再按原 id 连回去。
            let kept_edges: Vec<(String, String)> = sqlx::query_as(
                "SELECT p.concept_id,p.prereq_id FROM concept_prerequisites p
                 JOIN concepts c ON c.id=p.concept_id WHERE c.course_id=?",
            )
            .bind(id)
            .fetch_all(&mut **tx)
            .await?;
            sqlx::query("DELETE FROM concepts WHERE course_id=?")
                .bind(id)
                .execute(&mut **tx)
                .await?;
            for concept in payload
                .get("concepts")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                // 老版本发来的没有第 6 项别名：当没有。
                let aliases = concept
                    .get(5)
                    .filter(|value| value.is_array())
                    .map(Value::to_string)
                    .unwrap_or_else(|| "[]".to_string());
                sqlx::query(
                    "INSERT INTO concepts(id,course_id,name,created_at,explanation,explanation_source,aliases) VALUES (?,?,?,?,?,?,?)
                     ON CONFLICT(id) DO UPDATE SET course_id=excluded.course_id, name=excluded.name,
                       created_at=excluded.created_at, explanation=excluded.explanation,
                       explanation_source=excluded.explanation_source, aliases=excluded.aliases",
                )
                .bind(concept.get(0).and_then(Value::as_str).unwrap_or_default())
                .bind(id)
                .bind(concept.get(1).and_then(Value::as_str).unwrap_or_default())
                .bind(concept.get(2).and_then(Value::as_i64).unwrap_or(0))
                .bind(concept.get(3).and_then(Value::as_str))
                .bind(concept.get(4).and_then(Value::as_str))
                .bind(aliases)
                .execute(&mut **tx)
                .await?;
            }
            // 出处指向的视频这台设备上可能还没有（还没同步到）：只记有的，等视频到了下一轮整条再来。
            for occurrence in payload
                .get("occurrences")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                sqlx::query(
                    "INSERT OR IGNORE INTO concept_occurrences(concept_id,video_id,start_ms)
                     SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM videos WHERE id=?) AND EXISTS(SELECT 1 FROM concepts WHERE id=?)",
                )
                .bind(occurrence.get(0).and_then(Value::as_str).unwrap_or_default())
                .bind(occurrence.get(1).and_then(Value::as_str).unwrap_or_default())
                .bind(occurrence.get(2).and_then(Value::as_i64).unwrap_or(0))
                .bind(occurrence.get(1).and_then(Value::as_str).unwrap_or_default())
                .bind(occurrence.get(0).and_then(Value::as_str).unwrap_or_default())
                .execute(&mut **tx)
                .await?;
            }
            let prerequisites = payload
                .get("prerequisites")
                .filter(|value| value.is_object());
            let edges: Vec<(String, String)> = match prerequisites {
                Some(value) => value
                    .get("edges")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|edge| {
                        Some((
                            edge.get(0)?.as_str()?.to_string(),
                            edge.get(1)?.as_str()?.to_string(),
                        ))
                    })
                    .collect(),
                None => kept_edges,
            };
            for (concept, prereq) in &edges {
                sqlx::query(
                    "INSERT OR IGNORE INTO concept_prerequisites(concept_id,prereq_id)
                     SELECT ?,? WHERE ? <> ?
                       AND EXISTS(SELECT 1 FROM concepts WHERE id=? AND course_id=?)
                       AND EXISTS(SELECT 1 FROM concepts WHERE id=? AND course_id=?)",
                )
                .bind(concept)
                .bind(prereq)
                .bind(concept)
                .bind(prereq)
                .bind(concept)
                .bind(id)
                .bind(prereq)
                .bind(id)
                .execute(&mut **tx)
                .await?;
            }
            if let Some(at) = prerequisites
                .and_then(|value| value.get("rankedAt"))
                .and_then(Value::as_i64)
            {
                sqlx::query(
                    "INSERT INTO concept_prerequisite_runs(course_id,ranked_at) VALUES (?,?)
                     ON CONFLICT(course_id) DO UPDATE SET ranked_at=excluded.ranked_at",
                )
                .bind(id)
                .bind(at)
                .execute(&mut **tx)
                .await?;
            }
            match payload.get("overview").filter(|value| !value.is_null()) {
                Some(overview) => {
                    sqlx::query(
                        "INSERT INTO course_knowledge_overviews(course_id,content_json,source_fingerprint,generated_at) VALUES (?,?,?,?)
                         ON CONFLICT(course_id) DO UPDATE SET content_json=excluded.content_json,
                           source_fingerprint=excluded.source_fingerprint, generated_at=excluded.generated_at",
                    )
                    .bind(id)
                    .bind(overview.get("contentJson").and_then(Value::as_str).unwrap_or_default())
                    .bind(overview.get("sourceFingerprint").and_then(Value::as_str).unwrap_or_default())
                    .bind(overview.get("generatedAt").and_then(Value::as_i64).unwrap_or(0))
                    .execute(&mut **tx)
                    .await?;
                }
                None => {
                    sqlx::query("DELETE FROM course_knowledge_overviews WHERE course_id=?")
                        .bind(id)
                        .execute(&mut **tx)
                        .await?;
                }
            }
        }
        _ => return Ok(ContentOutcome::Skipped),
    }
    set_stamp(tx, envelope).await?;
    Ok(ContentOutcome::Applied)
}

/// 用对端的内容整个换掉本机某视频某语言的译文。只收这个语言的行。
async fn replace_translation(
    tx: &mut Transaction<'_, Sqlite>,
    video: &str,
    lang: &str,
    payload: &Value,
) -> AppResult<()> {
    sqlx::query("DELETE FROM transcript_translations WHERE video_id=? AND lang=?")
        .bind(video)
        .bind(lang)
        .execute(&mut **tx)
        .await?;
    for row in payload
        .get("rows")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let (Some(idx), Some(row_lang)) = (
            row.get(0).and_then(Value::as_i64),
            row.get(1).and_then(Value::as_str),
        ) else {
            continue;
        };
        if row_lang != lang {
            continue;
        }
        sqlx::query(
            "INSERT INTO transcript_translations(video_id,segment_idx,lang,source_text,text) VALUES (?,?,?,?,?)
             ON CONFLICT(video_id,segment_idx,lang) DO UPDATE SET source_text=excluded.source_text, text=excluded.text",
        )
        .bind(video)
        .bind(idx)
        .bind(lang)
        .bind(row.get(2).and_then(Value::as_str).unwrap_or_default())
        .bind(row.get(3).and_then(Value::as_str).unwrap_or_default())
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

/// 收旧格式（0.4.3）的整条译文：逐个语言和本机这个语言的戳比，对端更新才换掉这个语言，
/// 并把这个语言的戳记成对端的。`payload` 为 None 是旧格式的删除：本机比它旧的语言删掉。
/// 旧格式里没有的语言一律不动——它不知道别的设备后来翻了什么。
async fn merge_legacy_translations(
    tx: &mut Transaction<'_, Sqlite>,
    envelope: &SyncEnvelope,
    payload: Option<&Value>,
) -> AppResult<()> {
    let video = envelope.record_id.as_str();
    let mut langs: Vec<String> = match payload {
        Some(payload) => payload
            .get("rows")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|row| row.get(1).and_then(Value::as_str).map(str::to_string))
            .collect(),
        None => {
            sqlx::query_scalar("SELECT DISTINCT lang FROM transcript_translations WHERE video_id=?")
                .bind(video)
                .fetch_all(&mut **tx)
                .await?
        }
    };
    langs.sort();
    langs.dedup();
    for lang in langs {
        let key = format!("{video}:{lang}");
        let (local_ms, local_device) = local_stamp(tx, TRANSLATION, &key).await?;
        if (envelope.updated_at, envelope.version.device.as_str())
            <= (local_ms, local_device.as_str())
        {
            continue;
        }
        match payload {
            Some(payload) => replace_translation(tx, video, &lang, payload).await?,
            None => {
                sqlx::query("DELETE FROM transcript_translations WHERE video_id=? AND lang=?")
                    .bind(video)
                    .bind(&lang)
                    .execute(&mut **tx)
                    .await?;
            }
        }
        sqlx::query(
            "INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device) VALUES (?,?,?,?)
             ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device",
        )
        .bind(TRANSLATION)
        .bind(&key)
        .bind(envelope.updated_at)
        .bind(&envelope.version.device)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

/// 合并一条删除信封：对端更新地删掉了（比如清空重来），本地没有更晚的版本就跟着删。
pub async fn delete(
    tx: &mut Transaction<'_, Sqlite>,
    envelope: &SyncEnvelope,
) -> AppResult<ContentOutcome> {
    // 对端把视频彻底删了，笔迹行才会没。这边的视频还在就留着，也要删的话会跟着视频走。
    if envelope.record_type == SLIDE_INK || !remote_wins(tx, envelope).await? {
        return Ok(ContentOutcome::Skipped);
    }
    let id = envelope.record_id.as_str();
    match envelope.record_type.as_str() {
        SLIDES | SLIDE_DECK => {
            if slides::delete(tx, &envelope.record_type, id).await? {
                after_deck_text_cleared(tx, id, envelope.updated_at).await?;
            }
        }
        "Transcript" => {
            sqlx::query("DELETE FROM transcripts WHERE video_id=?")
                .bind(id)
                .execute(&mut **tx)
                .await?;
        }
        TRANSLATION => match translation_key(id) {
            Some((video, lang)) => {
                sqlx::query("DELETE FROM transcript_translations WHERE video_id=? AND lang=?")
                    .bind(video)
                    .bind(lang)
                    .execute(&mut **tx)
                    .await?;
            }
            // 旧格式的删除：只删本机比它旧的语言。
            None => merge_legacy_translations(tx, envelope, None).await?,
        },
        "Chapters" => {
            sqlx::query("DELETE FROM chapters WHERE video_id=?")
                .bind(id)
                .execute(&mut **tx)
                .await?;
            write_source(tx, id, "Chapters", None).await?;
        }
        "Summary" | "Quiz" | "Mindmap" | "Highlights" => {
            let (table, _) = single_table(&envelope.record_type);
            sqlx::query(&format!("DELETE FROM {table} WHERE video_id=?"))
                .bind(id)
                .execute(&mut **tx)
                .await?;
            write_source(tx, id, &envelope.record_type, None).await?;
        }
        COURSE_COVER => {
            sqlx::query("DELETE FROM course_covers WHERE course_id=?")
                .bind(id)
                .execute(&mut **tx)
                .await?;
        }
        ASSISTANT_SKILL => {
            sqlx::query("DELETE FROM assistant_skills WHERE id=?")
                .bind(id)
                .execute(&mut **tx)
                .await?;
        }
        ASSISTANT_MEMORY => {
            sqlx::query("DELETE FROM assistant_memories WHERE id=?")
                .bind(id)
                .execute(&mut **tx)
                .await?;
        }
        EXAM_PLAN => {
            sqlx::query("DELETE FROM exam_plans WHERE id=?")
                .bind(id)
                .execute(&mut **tx)
                .await?;
        }
        EXAM_SYLLABUS => {
            sqlx::query("DELETE FROM exam_syllabi WHERE exam_plan_id=?")
                .bind(id)
                .execute(&mut **tx)
                .await?;
        }
        SRS_PARAMS => crate::commands::srs_params::apply_synced_delete(tx).await?,
        TRANSLATION_GLOSSARY => {
            if let Some((course, lang)) = crate::pipeline::glossary::record_key(id) {
                sqlx::query("DELETE FROM translation_glossaries WHERE course_id=? AND lang=?")
                    .bind(course)
                    .bind(lang)
                    .execute(&mut **tx)
                    .await?;
            }
        }
        ONLINE_STUDY => {
            sqlx::query("DELETE FROM online_study_videos WHERE id=?")
                .bind(id)
                .execute(&mut **tx)
                .await?;
        }
        COURSE_KNOWLEDGE => {
            sqlx::query("DELETE FROM concepts WHERE course_id=?")
                .bind(id)
                .execute(&mut **tx)
                .await?;
            sqlx::query("DELETE FROM course_knowledge_overviews WHERE course_id=?")
                .bind(id)
                .execute(&mut **tx)
                .await?;
        }
        _ => return Ok(ContentOutcome::Skipped),
    }
    set_stamp(tx, envelope).await?;
    Ok(ContentOutcome::Applied)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::envelope::{SyncEnvelope, SyncOperation, SyncVersion};

    #[test]
    fn translation_ids_split_into_video_and_language() {
        assert_eq!(translation_key("v1:zh"), Some(("v1", "zh")));
        assert_eq!(translation_key("v1:zh-Hans"), Some(("v1", "zh-Hans")));
        assert_eq!(translation_key("v1"), None, "0.4.3 的旧格式只有视频 id");
        assert_eq!(translation_key("v1:"), None);
        assert_eq!(owner_id(TRANSLATION, "v1:zh"), "v1");
        assert_eq!(owner_id("Summary", "v1"), "v1");
    }

    /// 老版本发来的课程知识不带先修关系：本机排好的边按原 id 留着；新版本带了就整份换掉。
    #[tokio::test]
    async fn course_knowledge_from_an_old_version_keeps_local_prerequisites() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        for (id, name) in [("k0", "审题"), ("k1", "概括题"), ("k2", "细节题")] {
            sqlx::query("INSERT INTO concepts(id,course_id,name,created_at) VALUES (?,?,?,1)")
                .bind(id)
                .bind(&course.id)
                .bind(name)
                .execute(&db.pool)
                .await
                .unwrap();
        }
        sqlx::query("INSERT INTO concept_prerequisites(concept_id,prereq_id) VALUES ('k1','k0')")
            .execute(&db.pool)
            .await
            .unwrap();
        let concepts = json!([
            ["k0", "审题", 1, null, null],
            ["k1", "概括题", 1, null, null],
            ["k2", "细节题", 1, null, null]
        ]);
        let envelope = |at: i64, payload: Value| {
            SyncEnvelope::new(
                COURSE_KNOWLEDGE.into(),
                course.id.clone(),
                SyncOperation::Save,
                SyncVersion {
                    counter: at,
                    device: "phone".into(),
                },
                at,
                payload,
            )
        };
        let edges = |db: crate::db::Db| async move {
            sqlx::query_as::<_, (String, String)>(
                "SELECT concept_id,prereq_id FROM concept_prerequisites ORDER BY 1",
            )
            .fetch_all(&db.pool)
            .await
            .unwrap()
        };

        let mut tx = db.begin_write().await.unwrap();
        sqlx::query("UPDATE sync_apply_guard SET applying=1 WHERE singleton=1")
            .execute(&mut *tx)
            .await
            .unwrap();
        save(
            &mut tx,
            &envelope(
                i64::MAX / 4,
                json!({ "concepts": concepts, "occurrences": [] }),
            ),
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(edges(db.clone()).await, [("k1".into(), "k0".into())]);

        let mut tx = db.begin_write().await.unwrap();
        save(
            &mut tx,
            &envelope(
                i64::MAX / 2,
                json!({
                    "concepts": concepts,
                    "occurrences": [],
                    "prerequisites": { "rankedAt": 7, "edges": [["k2", "k0"], ["k2", "k2"], ["k9", "k0"]] },
                }),
            ),
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(
            edges(db.clone()).await,
            [("k2".into(), "k0".into())],
            "自指和不认识的知识点丢掉"
        );
    }

    /// 0.4.3 发出去的整条译文：只覆盖本机比它旧的语言，它没有的语言不动。
    #[tokio::test]
    async fn a_legacy_whole_video_record_only_replaces_older_languages() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let course = crate::commands::courses::create_course(
            &db,
            "c".into(),
            dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let path = dir.path().join("a.mp4");
        std::fs::write(&path, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&db, &course.id, path, None)
            .await
            .unwrap();
        let mut tx = db.begin_write().await.unwrap();
        sqlx::query("UPDATE sync_apply_guard SET applying=1 WHERE singleton=1")
            .execute(&mut *tx)
            .await
            .unwrap();
        let envelope = |id: String, at: i64, rows: Value| {
            SyncEnvelope::new(
                TRANSLATION.into(),
                id,
                SyncOperation::Save,
                SyncVersion {
                    counter: at,
                    device: "pc".into(),
                },
                at,
                json!({ "rows": rows }),
            )
        };
        // 本机：中文是新格式、时间 200 的；英文是新格式、时间 50 的。
        save(
            &mut tx,
            &envelope(
                format!("{}:zh", video.id),
                200,
                json!([[0, "zh", "a", "新中文"]]),
            ),
        )
        .await
        .unwrap();
        save(
            &mut tx,
            &envelope(
                format!("{}:en", video.id),
                50,
                json!([[0, "en", "a", "old en"]]),
            ),
        )
        .await
        .unwrap();
        // 旧格式（时间 100）带着中文和英文：中文本机更新，不动；英文本机更旧，换掉。日文本机没有，收下。
        save(
            &mut tx,
            &envelope(
                video.id.clone(),
                100,
                json!([
                    [0, "zh", "a", "旧中文"],
                    [0, "en", "a", "new en"],
                    [0, "ja", "a", "日本語"]
                ]),
            ),
        )
        .await
        .unwrap();
        let text = |lang: &'static str| {
            let id = video.id.clone();
            let pool = db.pool.clone();
            async move {
                sqlx::query_scalar::<_, String>(
                    "SELECT text FROM transcript_translations WHERE video_id=? AND lang=?",
                )
                .bind(id)
                .bind(lang)
                .fetch_optional(&pool)
                .await
                .unwrap()
            }
        };
        tx.commit().await.unwrap();
        assert_eq!(text("zh").await.as_deref(), Some("新中文"));
        assert_eq!(text("en").await.as_deref(), Some("new en"));
        assert_eq!(text("ja").await.as_deref(), Some("日本語"));
    }
}
