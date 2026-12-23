//! 课件手写批注：在课件页上用笔写的字、划的重点（表 `slide_ink`）。
//!
//! 一页课件一行，锚在视频的某一刻（`at_ms`），不锚课件 id——课件会整讲重截。坐标按原视频
//! 画面记，前端按每张课件图裁掉的黑边（`slides.crop_*`）换算；这里只管校验、存取和合并。
//!
//! 多设备同步（记录 `SlideInk`，一页一条）按笔画合，不是整条后写胜：两台设备写了同一页，
//! 两边的笔画都在，任一边擦掉的都没了（见 [`PageInk`]）。为此前端存盘只交「多了哪几笔、
//! 擦了哪几笔」，不交整页——它手里那份可能还没读到刚同步来的笔画，整页一盖就把人家的擦了。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{Sqlite, Transaction};
use tauri::State;

use crate::commands::courses::AppState;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::sync::content::ContentOutcome;

/// 坐标量化到 0～16383，压力量化到 0～255；前端 `lib/ink.ts` 有同样的一份。
const COORD_MAX: i64 = 16383;
const PRESSURE_MAX: i64 = 255;
/// 一页笔画最多这么大（存成 JSON 以后）。
const MAX_PAGE_BYTES: usize = 400 * 1024;
const MAX_ID_CHARS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum InkAnchor {
    /// 写在课件页上。
    Slide,
    /// 写在视频画面上（没有课件的那一刻）。
    Frame,
}

impl InkAnchor {
    fn as_str(self) -> &'static str {
        match self {
            Self::Slide => "slide",
            Self::Frame => "frame",
        }
    }

    fn parse(value: &str) -> Self {
        if value == "frame" {
            Self::Frame
        } else {
            Self::Slide
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum InkTool {
    Pen,
    Marker,
}

/// 颜色存名字，画的时候再取 `--ink-pen-*` / `--ink-marker-*`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum InkColor {
    Black,
    Red,
    Blue,
    Yellow,
    Pink,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct InkStroke {
    pub id: String,
    pub tool: InkTool,
    pub color: InkColor,
    /// 粗细三档：1 / 2 / 3。
    pub size: u8,
    /// 平铺的 x, y, 压力。
    pub pts: Vec<i64>,
}

/// 一页课件上的全部笔画。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SlideInkPage {
    pub id: String,
    pub video_id: String,
    pub anchor: InkAnchor,
    pub at_ms: i64,
    /// 写的时候这张图的 64 位差值哈希（16 位十六进制）；重截以后对不上就提示一句。
    pub frame_hash: String,
    pub strokes: Vec<InkStroke>,
}

/// 一页上的一次改动：多了哪几笔（新写的、撤销回来的），擦了哪几笔。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SlideInkChange {
    pub id: String,
    pub video_id: String,
    pub anchor: InkAnchor,
    pub at_ms: i64,
    pub frame_hash: String,
    pub added: Vec<InkStroke>,
    pub erased: Vec<String>,
}

fn id_ok(id: &str) -> bool {
    !id.is_empty() && id.chars().count() <= MAX_ID_CHARS
}

/// 这一笔哪里不对；没问题是 None。
fn stroke_flaw(stroke: &InkStroke) -> Option<&'static str> {
    if !id_ok(&stroke.id) || !(1..=3).contains(&stroke.size) {
        return Some("笔画");
    }
    let color_ok = match stroke.tool {
        InkTool::Pen => matches!(
            stroke.color,
            InkColor::Black | InkColor::Red | InkColor::Blue
        ),
        InkTool::Marker => matches!(
            stroke.color,
            InkColor::Yellow | InkColor::Pink | InkColor::Blue
        ),
    };
    if !color_ok {
        return Some("颜色");
    }
    if stroke.pts.is_empty() || stroke.pts.len() % 3 != 0 {
        return Some("笔画");
    }
    let in_range = stroke.pts.chunks_exact(3).all(|p| {
        (0..=COORD_MAX).contains(&p[0])
            && (0..=COORD_MAX).contains(&p[1])
            && (0..=PRESSURE_MAX).contains(&p[2])
    });
    (!in_range).then_some("坐标")
}

/// 这一页的编号、时间、画面指纹哪里不对。
fn page_flaw(id: &str, at_ms: i64, frame_hash: &str) -> Option<&'static str> {
    if !id_ok(id) {
        return Some("编号");
    }
    if at_ms < 0 {
        return Some("时间");
    }
    let hash_ok = frame_hash.is_empty()
        || (frame_hash.len() == 16 && frame_hash.bytes().all(|b| b.is_ascii_hexdigit()));
    (!hash_ok).then_some("画面指纹")
}

fn check_change(change: &SlideInkChange) -> AppResult<()> {
    let flaw = page_flaw(&change.id, change.at_ms, &change.frame_hash)
        .or_else(|| change.added.iter().find_map(stroke_flaw))
        .or_else(|| (!change.erased.iter().all(|id| id_ok(id))).then_some("笔画"));
    match flaw {
        Some(what) => Err(AppError::Other(format!("手写批注的{what}不对"))),
        None => Ok(()),
    }
}

/// 笔画 id → 毫秒。
type Marks = BTreeMap<String, i64>;

/// 一页的笔画，连同擦掉过、撤销回来过的戳。
///
/// 合并律：笔画写完就不再变，按 id 取并集；两张戳表逐项取大的。一笔擦掉的戳不早于撤销
/// 回来的戳就是擦掉了。每一步都是取并，所以和到达先后、重复几次都没关系，几台设备最后一样
/// （见 docs/2026-08-04-sync-merge-laws.md §1）。擦掉的笔画不留点，只留戳；撤销回来的那台
/// 会把点一起发来。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct PageInk {
    strokes: Vec<InkStroke>,
    erased: Marks,
    restored: Marks,
}

impl PageInk {
    fn has(&self, id: &str) -> bool {
        self.strokes.iter().any(|stroke| stroke.id == id)
    }

    fn is_erased(&self, id: &str) -> bool {
        self.erased
            .get(id)
            .is_some_and(|gone| self.restored.get(id).is_none_or(|back| back <= gone))
    }

    /// 去掉擦掉的，按 id 排好——id 开头是写的时刻，几台设备排出来是同一个先后。
    fn settle(&mut self) {
        let mut strokes = std::mem::take(&mut self.strokes);
        strokes.retain(|stroke| !self.is_erased(&stroke.id));
        strokes.sort_by(|a, b| a.id.cmp(&b.id));
        self.strokes = strokes;
    }

    /// 本机的一次改动。戳总要压过之前那个，哪怕对端的钟快了。
    fn change(&mut self, added: &[InkStroke], erased: &[String], now: i64) {
        for id in erased {
            // 还没存过就擦掉的那几笔，别处也没有，不用记。
            if self.has(id) {
                let at = now.max(self.restored.get(id).copied().unwrap_or(0));
                self.erased.insert(id.clone(), at);
            }
        }
        self.settle();
        for stroke in added {
            if self.has(&stroke.id) {
                continue;
            }
            if let Some(gone) = self.erased.get(&stroke.id) {
                let at = now.max(gone.saturating_add(1));
                self.restored.insert(stroke.id.clone(), at);
            }
            self.strokes.push(stroke.clone());
        }
        self.settle();
    }

    fn merge(&mut self, other: PageInk) {
        for (mine, theirs) in [
            (&mut self.erased, other.erased),
            (&mut self.restored, other.restored),
        ] {
            for (id, at) in theirs {
                let known = mine.entry(id).or_insert(at);
                *known = (*known).max(at);
            }
        }
        for stroke in other.strokes {
            if !self.has(&stroke.id) {
                self.strokes.push(stroke);
            }
        }
        self.settle();
    }
}

fn to_json<T: Serialize>(value: &T) -> AppResult<String> {
    serde_json::to_string(value).map_err(|error| AppError::Other(error.to_string()))
}

/// 库里的一页：在哪个视频上，和上面的笔画。
async fn load(tx: &mut Transaction<'_, Sqlite>, id: &str) -> AppResult<Option<(String, PageInk)>> {
    let row: Option<(String, String, String, String)> = sqlx::query_as(
        "SELECT video_id, strokes_json, erased_json, restored_json FROM slide_ink WHERE id=?",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((video_id, strokes, erased, restored)) = row else {
        return Ok(None);
    };
    let broken = |error: serde_json::Error| AppError::Other(format!("手写批注读不出来：{error}"));
    let ink = PageInk {
        strokes: serde_json::from_str(&strokes).map_err(broken)?,
        erased: serde_json::from_str(&erased).map_err(broken)?,
        restored: serde_json::from_str(&restored).map_err(broken)?,
    };
    Ok(Some((video_id, ink)))
}

/// 一页锚在哪儿：建的时候定下，之后不变。
struct PagePlace<'a> {
    id: &'a str,
    video_id: &'a str,
    anchor: InkAnchor,
    at_ms: i64,
    frame_hash: &'a str,
}

async fn store(
    tx: &mut Transaction<'_, Sqlite>,
    place: PagePlace<'_>,
    ink: &PageInk,
    now: i64,
) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO slide_ink(id, video_id, anchor, at_ms, frame_hash, strokes_json, erased_json, restored_json, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           strokes_json=excluded.strokes_json, erased_json=excluded.erased_json,
           restored_json=excluded.restored_json, updated_at=excluded.updated_at",
    )
    .bind(place.id)
    .bind(place.video_id)
    .bind(place.anchor.as_str())
    .bind(place.at_ms)
    .bind(place.frame_hash)
    .bind(to_json(&ink.strokes)?)
    .bind(to_json(&ink.erased)?)
    .bind(to_json(&ink.restored)?)
    .bind(now)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub async fn list_pages(db: &Db, video_id: &str) -> AppResult<Vec<SlideInkPage>> {
    let rows: Vec<(String, String, i64, String, String)> = sqlx::query_as(
        "SELECT id, anchor, at_ms, frame_hash, strokes_json FROM slide_ink
         WHERE video_id=? ORDER BY at_ms, id",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(id, anchor, at_ms, frame_hash, strokes)| {
            // 读不出来的那一页跳过，不让它挡住别的页。
            let strokes = match serde_json::from_str(&strokes) {
                Ok(strokes) => strokes,
                Err(error) => {
                    tracing::warn!(%id, %error, "手写批注读不出来，跳过这一页");
                    return None;
                }
            };
            Some(SlideInkPage {
                id,
                video_id: video_id.to_string(),
                anchor: InkAnchor::parse(&anchor),
                at_ms,
                frame_hash,
                strokes,
            })
        })
        .collect())
}

/// 写过字的那些时刻（进度条记号用，不带笔画）。擦光了的页不算。
pub async fn list_marks(db: &Db, video_id: &str) -> AppResult<Vec<i64>> {
    Ok(sqlx::query_scalar(
        "SELECT DISTINCT at_ms FROM slide_ink
         WHERE video_id=? AND strokes_json<>'[]' ORDER BY at_ms",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?)
}

/// 存一页上的改动，接在库里那份上（可能刚合进别的设备写的）。同一次改动重复交一遍也没事。
pub async fn save_change(db: &Db, change: &SlideInkChange) -> AppResult<()> {
    check_change(change)?;
    let mut tx = db.begin_write().await?;
    let stored = load(&mut tx, &change.id).await?;
    // 编号被别的视频占着：不能当成存好了。
    if stored
        .as_ref()
        .is_some_and(|(video_id, _)| *video_id != change.video_id)
    {
        return Err(AppError::Other("手写批注没存上：编号重复".into()));
    }
    let before = stored.map(|(_, ink)| ink);
    let mut ink = before.clone().unwrap_or_default();
    let now = chrono::Utc::now().timestamp_millis();
    ink.change(&change.added, &change.erased, now);
    if before.as_ref() == Some(&ink) {
        return Ok(());
    }
    let size = to_json(&ink.strokes)?.len();
    let was = match &before {
        Some(before) => to_json(&before.strokes)?.len(),
        None => 0,
    };
    // 两台设备合起来可能已经超了：照样让人擦，只是不收新的。
    if size > MAX_PAGE_BYTES && size > was {
        return Err(AppError::Other("这一页写满了，存不下更多笔画".into()));
    }
    let place = PagePlace {
        id: &change.id,
        video_id: &change.video_id,
        anchor: change.anchor,
        at_ms: change.at_ms,
        frame_hash: &change.frame_hash,
    };
    store(&mut tx, place, &ink, now).await?;
    tx.commit().await?;
    Ok(())
}

/// 出件：一页的全部笔画和戳。
pub async fn synced_payload(
    tx: &mut Transaction<'_, Sqlite>,
    id: &str,
) -> AppResult<Option<Value>> {
    let Some((video_id, ink)) = load(tx, id).await? else {
        return Ok(None);
    };
    let (anchor, at_ms, frame_hash): (String, i64, String) =
        sqlx::query_as("SELECT anchor, at_ms, frame_hash FROM slide_ink WHERE id=?")
            .bind(id)
            .fetch_one(&mut **tx)
            .await?;
    Ok(Some(json!({
        "videoID": video_id,
        "anchor": anchor,
        "atMs": at_ms,
        "frameHash": frame_hash,
        "strokes": ink.strokes,
        "erased": ink.erased,
        "restored": ink.restored,
    })))
}

/// 收件：和本机这一页合在一起。不比谁新——并集本来就不分先后。
pub async fn apply_synced(
    tx: &mut Transaction<'_, Sqlite>,
    id: &str,
    payload: &Value,
) -> AppResult<ContentOutcome> {
    let text = |key: &str| payload.get(key).and_then(Value::as_str);
    let marks = |key: &str| -> Marks {
        payload
            .get(key)
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
            .filter_map(|(id, at)| Some((id.clone(), at.as_i64()?)))
            .collect()
    };
    let (Some(video_id), Some(at_ms)) =
        (text("videoID"), payload.get("atMs").and_then(Value::as_i64))
    else {
        return Ok(ContentOutcome::Skipped);
    };
    let frame_hash = text("frameHash").unwrap_or_default();
    if page_flaw(id, at_ms, frame_hash).is_some() {
        return Ok(ContentOutcome::Skipped);
    }
    let theirs = PageInk {
        // 认不出来的笔画（以后版本的新工具、新颜色）只丢那一笔。
        strokes: payload
            .get("strokes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|stroke| InkStroke::deserialize(stroke).ok())
            .filter(|stroke| stroke_flaw(stroke).is_none())
            .collect(),
        erased: marks("erased"),
        restored: marks("restored"),
    };
    let known: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM videos WHERE id=?)")
        .bind(video_id)
        .fetch_one(&mut **tx)
        .await?;
    if !known {
        return Ok(ContentOutcome::Parked);
    }
    let stored = load(tx, id).await?;
    if stored.as_ref().is_some_and(|(mine, _)| mine != video_id) {
        return Ok(ContentOutcome::Skipped);
    }
    let before = stored.map(|(_, ink)| ink);
    let mut ink = before.clone().unwrap_or_default();
    ink.merge(theirs);
    if before.as_ref() == Some(&ink) {
        return Ok(ContentOutcome::Skipped);
    }
    let place = PagePlace {
        id,
        video_id,
        anchor: InkAnchor::parse(text("anchor").unwrap_or_default()),
        at_ms,
        frame_hash,
    };
    store(tx, place, &ink, chrono::Utc::now().timestamp_millis()).await?;
    Ok(ContentOutcome::Applied)
}

#[tauri::command]
pub async fn cmd_list_slide_ink(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Vec<SlideInkPage>> {
    list_pages(&state.db, &video_id).await
}

#[tauri::command]
pub async fn cmd_slide_ink_marks(
    state: State<'_, AppState>,
    video_id: String,
) -> AppResult<Vec<i64>> {
    list_marks(&state.db, &video_id).await
}

#[tauri::command]
pub async fn cmd_save_slide_ink(
    state: State<'_, AppState>,
    change: SlideInkChange,
) -> AppResult<()> {
    save_change(&state.db, &change).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::courses::create_course;
    use crate::commands::videos::add_local_video;

    async fn add_video(dir: &tempfile::TempDir, db: &Db, name: &str) -> String {
        let root = dir.path().to_string_lossy().to_string();
        let course = create_course(db, name.into(), root).await.unwrap();
        let media = dir.path().join(format!("{name}.mp4"));
        std::fs::write(&media, name).unwrap();
        add_local_video(db, &course.id, media, None)
            .await
            .unwrap()
            .id
    }

    async fn db_with_video() -> (tempfile::TempDir, Db, String) {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("t.db"))
            .await
            .unwrap();
        let video = add_video(&dir, &db, "高数").await;
        (dir, db, video)
    }

    fn stroke(id: &str, tool: InkTool, color: InkColor) -> InkStroke {
        InkStroke {
            id: id.into(),
            tool,
            color,
            size: 2,
            pts: vec![0, 0, 128, 16383, 16383, 255],
        }
    }

    fn pen(id: &str) -> InkStroke {
        stroke(id, InkTool::Pen, InkColor::Red)
    }

    fn change(
        video_id: &str,
        id: &str,
        at_ms: i64,
        added: Vec<InkStroke>,
        erased: &[&str],
    ) -> SlideInkChange {
        SlideInkChange {
            id: id.into(),
            video_id: video_id.into(),
            anchor: InkAnchor::Slide,
            at_ms,
            frame_hash: "0123456789abcdef".into(),
            added,
            erased: erased.iter().map(|id| id.to_string()).collect(),
        }
    }

    async fn ids(db: &Db, video_id: &str) -> Vec<Vec<String>> {
        list_pages(db, video_id)
            .await
            .unwrap()
            .into_iter()
            .map(|page| page.strokes.into_iter().map(|stroke| stroke.id).collect())
            .collect()
    }

    #[tokio::test]
    async fn changes_add_up_and_an_emptied_page_leaves_no_mark() {
        let (_dir, db, video) = db_with_video().await;
        let marker = stroke("s2", InkTool::Marker, InkColor::Yellow);
        save_change(&db, &change(&video, "p1", 61_000, vec![pen("s1")], &[]))
            .await
            .unwrap();
        save_change(
            &db,
            &change(&video, "p1", 61_000, vec![marker.clone()], &[]),
        )
        .await
        .unwrap();
        save_change(&db, &change(&video, "p0", 5_000, vec![pen("s3")], &[]))
            .await
            .unwrap();

        let pages = list_pages(&db, &video).await.unwrap();
        assert_eq!(pages.len(), 2);
        assert_eq!(pages[0].id, "p0", "按时间排");
        assert_eq!(pages[1].strokes, vec![pen("s1"), marker]);
        assert_eq!(pages[1].frame_hash, "0123456789abcdef");
        assert_eq!(list_marks(&db, &video).await.unwrap(), vec![5_000, 61_000]);

        // 擦光了：进度条上的记号没了，撤销还能回来。
        save_change(&db, &change(&video, "p1", 61_000, vec![], &["s1", "s2"]))
            .await
            .unwrap();
        assert_eq!(list_marks(&db, &video).await.unwrap(), vec![5_000]);
        save_change(&db, &change(&video, "p1", 61_000, vec![pen("s1")], &[]))
            .await
            .unwrap();
        assert_eq!(ids(&db, &video).await, [vec!["s3"], vec!["s1"]]);
    }

    #[tokio::test]
    async fn the_same_change_twice_is_harmless() {
        let (_dir, db, video) = db_with_video().await;
        let written = change(&video, "p1", 1_000, vec![pen("s1"), pen("s2")], &[]);
        let erased = change(&video, "p1", 1_000, vec![pen("s3")], &["s1", "没见过"]);
        for step in [&written, &written, &erased, &erased] {
            save_change(&db, step).await.unwrap();
        }
        assert_eq!(ids(&db, &video).await, [["s2", "s3"]]);
        let marks: String = sqlx::query_scalar("SELECT erased_json FROM slide_ink")
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert!(!marks.contains("没见过"), "没存过的笔画不留戳：{marks}");
    }

    #[tokio::test]
    async fn malformed_strokes_are_refused() {
        let (_dir, db, video) = db_with_video().await;
        let good = pen("s1");
        let cases = [
            InkStroke {
                size: 4,
                ..good.clone()
            },
            InkStroke {
                pts: vec![1, 2],
                ..good.clone()
            },
            InkStroke {
                pts: vec![],
                ..good.clone()
            },
            InkStroke {
                pts: vec![16384, 0, 0],
                ..good.clone()
            },
            InkStroke {
                pts: vec![0, 0, 256],
                ..good.clone()
            },
            // 笔没有黄色，荧光笔没有黑色。
            InkStroke {
                color: InkColor::Yellow,
                ..good.clone()
            },
            stroke("s1", InkTool::Marker, InkColor::Black),
        ];
        for bad in cases {
            let error = save_change(&db, &change(&video, "p1", 0, vec![bad.clone()], &[])).await;
            assert!(matches!(error, Err(AppError::Other(_))), "{bad:?} 应该拒收");
        }
        assert!(list_pages(&db, &video).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn an_overfull_page_takes_no_more_ink_but_can_still_be_erased() {
        let (_dir, db, video) = db_with_video().await;
        let huge = |id: &str| InkStroke {
            pts: [16000, 16000, 200].repeat(14_000),
            ..pen(id)
        };
        save_change(&db, &change(&video, "p1", 0, vec![huge("s1")], &[]))
            .await
            .unwrap();
        let full = save_change(&db, &change(&video, "p1", 0, vec![huge("s2")], &[])).await;
        assert!(matches!(full, Err(AppError::Other(_))));
        assert_eq!(ids(&db, &video).await, [["s1"]]);

        // 另一台设备也写了一大笔，合起来超了：不丢，擦得掉，只是不收新的。
        let theirs = json!({
            "videoID": video, "anchor": "slide", "atMs": 0, "frameHash": "",
            "strokes": [huge("s2"), pen("s3")], "erased": {}, "restored": {},
        });
        let mut tx = db.begin_write().await.unwrap();
        apply_synced(&mut tx, "p1", &theirs).await.unwrap();
        tx.commit().await.unwrap();
        assert_eq!(ids(&db, &video).await, [["s1", "s2", "s3"]]);
        assert!(
            save_change(&db, &change(&video, "p1", 0, vec![pen("s4")], &[]))
                .await
                .is_err()
        );
        save_change(&db, &change(&video, "p1", 0, vec![], &["s3"]))
            .await
            .unwrap();
        assert_eq!(ids(&db, &video).await, [["s1", "s2"]]);
    }

    #[tokio::test]
    async fn ink_survives_re_extracting_slides_and_goes_with_the_video() {
        let (_dir, db, video) = db_with_video().await;
        save_change(&db, &change(&video, "p1", 61_000, vec![pen("s1")], &[]))
            .await
            .unwrap();
        crate::pipeline::slides::store_slides(&db, &video, &[], None)
            .await
            .unwrap();
        assert_eq!(ids(&db, &video).await, [["s1"]]);

        sqlx::query("DELETE FROM videos WHERE id=?")
            .bind(&video)
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(list_pages(&db, &video).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_page_id_cannot_write_into_another_videos_page() {
        let (dir, db, video) = db_with_video().await;
        let other = add_video(&dir, &db, "线代").await;
        save_change(&db, &change(&video, "p1", 0, vec![pen("s1")], &[]))
            .await
            .unwrap();
        let clash = change(&other, "p1", 0, vec![pen("s2")], &[]);
        assert!(save_change(&db, &clash).await.is_err());
        assert_eq!(ids(&db, &video).await, [["s1"]]);
    }

    /// 三台设备各自写、擦、撤销，再按各种先后、重复着合：每次都合成同一份。
    #[test]
    fn merging_does_not_depend_on_order_or_repeats() {
        let mut shared = PageInk::default();
        shared.change(&[pen("a"), pen("b"), pen("c")], &[], 10);
        let gone = |ids: &[&str]| ids.iter().map(|id| id.to_string()).collect::<Vec<_>>();

        let mut phone = shared.clone();
        phone.change(&[pen("d")], &gone(&["a"]), 20);
        let mut tablet = shared.clone();
        tablet.change(&[pen("e")], &gone(&["a", "b"]), 15);
        // 平板上把 b 撤销回来了，a 没有。
        tablet.change(&[pen("b")], &[], 16);
        let mut desk = shared.clone();
        // 电脑的钟慢：擦掉、撤销、再擦掉，最后一下照样算数。
        desk.change(&[], &gone(&["c"]), 5);
        desk.change(&[pen("c")], &[], 5);
        desk.change(&[], &gone(&["c"]), 5);
        assert!(!desk.has("c"));

        let sides = [phone, tablet, desk];
        let mut results = Vec::new();
        for order in [
            vec![0, 1, 2],
            vec![2, 1, 0],
            vec![1, 0, 2, 0],
            vec![2, 2, 0, 1, 1],
        ] {
            let mut merged = shared.clone();
            for index in order {
                merged.merge(sides[index].clone());
            }
            results.push(merged);
        }
        let kept: Vec<_> = results[0].strokes.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(kept, ["b", "d", "e"]);
        assert!(results.iter().all(|one| *one == results[0]));
    }

    #[test]
    fn undoing_an_erase_beats_a_fast_clock_elsewhere() {
        let mut ink = PageInk::default();
        ink.change(&[pen("a")], &[], 10);
        let mut other = ink.clone();
        other.change(&[], &["a".to_string()], 9_000);
        ink.merge(other.clone());
        assert!(!ink.has("a"));
        ink.change(&[pen("a")], &[], 20);
        assert!(ink.has("a"));
        ink.merge(other);
        assert!(ink.has("a"), "旧的擦除再来一遍，撤销回来的还在");
    }
}
