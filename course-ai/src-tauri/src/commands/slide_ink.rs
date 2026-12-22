//! 课件手写批注：在课件页上用笔写的字、划的重点（表 `slide_ink`，只存本机）。
//!
//! 一页课件一行，锚在视频的某一刻（`at_ms`），不锚课件 id——课件会整讲重截。坐标按原视频
//! 画面记，前端按每张课件图裁掉的黑边（`slides.crop_*`）换算；这里只管校验和存取。

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::commands::courses::AppState;
use crate::db::Db;
use crate::error::{AppError, AppResult};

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

fn check_page(page: &SlideInkPage) -> AppResult<()> {
    let bad = |what: &str| Err(AppError::Other(format!("手写批注的{what}不对")));
    let id_ok = |id: &str| !id.is_empty() && id.chars().count() <= MAX_ID_CHARS;
    if !id_ok(&page.id) {
        return bad("编号");
    }
    if page.at_ms < 0 {
        return bad("时间");
    }
    let hash = &page.frame_hash;
    if !(hash.is_empty() || (hash.len() == 16 && hash.bytes().all(|b| b.is_ascii_hexdigit()))) {
        return bad("画面指纹");
    }
    for stroke in &page.strokes {
        if !id_ok(&stroke.id) || !(1..=3).contains(&stroke.size) {
            return bad("笔画");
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
            return bad("颜色");
        }
        if stroke.pts.is_empty() || stroke.pts.len() % 3 != 0 {
            return bad("笔画");
        }
        let in_range = stroke.pts.chunks_exact(3).all(|p| {
            (0..=COORD_MAX).contains(&p[0])
                && (0..=COORD_MAX).contains(&p[1])
                && (0..=PRESSURE_MAX).contains(&p[2])
        });
        if !in_range {
            return bad("坐标");
        }
    }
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
                anchor: if anchor == "frame" {
                    InkAnchor::Frame
                } else {
                    InkAnchor::Slide
                },
                at_ms,
                frame_hash,
                strokes,
            })
        })
        .collect())
}

/// 写过字的那些时刻（进度条记号用，不带笔画）。
pub async fn list_marks(db: &Db, video_id: &str) -> AppResult<Vec<i64>> {
    Ok(
        sqlx::query_scalar("SELECT DISTINCT at_ms FROM slide_ink WHERE video_id=? ORDER BY at_ms")
            .bind(video_id)
            .fetch_all(&db.pool)
            .await?,
    )
}

/// 存一页：整页替换；一笔不剩就删掉这一行。
pub async fn save_page(db: &Db, page: &SlideInkPage) -> AppResult<()> {
    check_page(page)?;
    if page.strokes.is_empty() {
        sqlx::query("DELETE FROM slide_ink WHERE id=? AND video_id=?")
            .bind(&page.id)
            .bind(&page.video_id)
            .execute(&db.pool)
            .await?;
        return Ok(());
    }
    let strokes =
        serde_json::to_string(&page.strokes).map_err(|error| AppError::Other(error.to_string()))?;
    if strokes.len() > MAX_PAGE_BYTES {
        return Err(AppError::Other("这一页写满了，存不下更多笔画".into()));
    }
    let saved = sqlx::query(
        "INSERT INTO slide_ink(id, video_id, anchor, at_ms, frame_hash, strokes_json, updated_at)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           anchor=excluded.anchor, at_ms=excluded.at_ms, frame_hash=excluded.frame_hash,
           strokes_json=excluded.strokes_json, updated_at=excluded.updated_at
         WHERE slide_ink.video_id=excluded.video_id",
    )
    .bind(&page.id)
    .bind(&page.video_id)
    .bind(page.anchor.as_str())
    .bind(page.at_ms)
    .bind(&page.frame_hash)
    .bind(&strokes)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(&db.pool)
    .await?;
    // 编号被别的视频占着：不能当成存好了。
    if saved.rows_affected() == 0 {
        return Err(AppError::Other("手写批注没存上：编号重复".into()));
    }
    Ok(())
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
pub async fn cmd_save_slide_ink(state: State<'_, AppState>, page: SlideInkPage) -> AppResult<()> {
    save_page(&state.db, &page).await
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

    fn page(video_id: &str, id: &str, at_ms: i64, strokes: Vec<InkStroke>) -> SlideInkPage {
        SlideInkPage {
            id: id.into(),
            video_id: video_id.into(),
            anchor: InkAnchor::Slide,
            at_ms,
            frame_hash: "0123456789abcdef".into(),
            strokes,
        }
    }

    #[tokio::test]
    async fn a_page_round_trips_and_an_emptied_page_is_removed() {
        let (_dir, db, video) = db_with_video().await;
        let written = page(
            &video,
            "p1",
            61_000,
            vec![
                stroke("s1", InkTool::Pen, InkColor::Red),
                stroke("s2", InkTool::Marker, InkColor::Yellow),
            ],
        );
        save_page(&db, &written).await.unwrap();
        save_page(
            &db,
            &page(
                &video,
                "p0",
                5_000,
                vec![stroke("s3", InkTool::Pen, InkColor::Black)],
            ),
        )
        .await
        .unwrap();

        let pages = list_pages(&db, &video).await.unwrap();
        assert_eq!(pages.len(), 2);
        assert_eq!(pages[0].id, "p0", "按时间排");
        assert_eq!(pages[1], written);
        assert_eq!(list_marks(&db, &video).await.unwrap(), vec![5_000, 61_000]);

        // 擦光了：这一行不留，进度条上的记号也跟着没。
        save_page(&db, &page(&video, "p1", 61_000, vec![]))
            .await
            .unwrap();
        assert_eq!(list_marks(&db, &video).await.unwrap(), vec![5_000]);
    }

    #[tokio::test]
    async fn saving_again_replaces_the_whole_page() {
        let (_dir, db, video) = db_with_video().await;
        let first = page(
            &video,
            "p1",
            1_000,
            vec![stroke("s1", InkTool::Pen, InkColor::Red)],
        );
        save_page(&db, &first).await.unwrap();
        let second = page(
            &video,
            "p1",
            1_000,
            vec![stroke("s2", InkTool::Pen, InkColor::Blue)],
        );
        save_page(&db, &second).await.unwrap();
        assert_eq!(list_pages(&db, &video).await.unwrap(), vec![second]);
    }

    #[tokio::test]
    async fn malformed_strokes_are_refused() {
        let (_dir, db, video) = db_with_video().await;
        let good = stroke("s1", InkTool::Pen, InkColor::Red);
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
            let error = save_page(&db, &page(&video, "p1", 0, vec![bad.clone()])).await;
            assert!(matches!(error, Err(AppError::Other(_))), "{bad:?} 应该拒收");
        }
        assert!(list_pages(&db, &video).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn an_overfull_page_is_refused_and_the_saved_one_stays() {
        let (_dir, db, video) = db_with_video().await;
        let kept = page(
            &video,
            "p1",
            0,
            vec![stroke("s1", InkTool::Pen, InkColor::Red)],
        );
        save_page(&db, &kept).await.unwrap();
        let huge = InkStroke {
            pts: [16000, 16000, 200].repeat(30_000),
            ..stroke("s2", InkTool::Pen, InkColor::Red)
        };
        let error = save_page(&db, &page(&video, "p1", 0, vec![huge])).await;
        assert!(matches!(error, Err(AppError::Other(_))));
        assert_eq!(list_pages(&db, &video).await.unwrap(), vec![kept]);
    }

    #[tokio::test]
    async fn ink_survives_re_extracting_slides_and_goes_with_the_video() {
        let (_dir, db, video) = db_with_video().await;
        let written = page(
            &video,
            "p1",
            61_000,
            vec![stroke("s1", InkTool::Pen, InkColor::Red)],
        );
        save_page(&db, &written).await.unwrap();
        crate::pipeline::slides::store_slides(&db, &video, &[], None)
            .await
            .unwrap();
        assert_eq!(list_pages(&db, &video).await.unwrap(), vec![written]);

        sqlx::query("DELETE FROM videos WHERE id=?")
            .bind(&video)
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(list_pages(&db, &video).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_page_id_cannot_overwrite_another_videos_page() {
        let (dir, db, video) = db_with_video().await;
        let other = add_video(&dir, &db, "线代").await;
        let written = page(
            &video,
            "p1",
            0,
            vec![stroke("s1", InkTool::Pen, InkColor::Red)],
        );
        save_page(&db, &written).await.unwrap();
        let clash = page(
            &other,
            "p1",
            0,
            vec![stroke("s2", InkTool::Pen, InkColor::Blue)],
        );
        assert!(save_page(&db, &clash).await.is_err());
        assert_eq!(list_pages(&db, &video).await.unwrap(), vec![written]);
    }
}
