//! 课件的同步记录：每讲一条 `Slides`（各页的页码、时间、识别出的文字、对上了第几页 PPT、裁掉的
//! 黑边），导入的 PPT 另记一条 `SlideDeck`。都按（墙钟, 设备）后写胜；课件图不在里面，见
//! [`crate::sync::slide_images`]。
//!
//! 比字幕多出来的几条规矩：
//!
//! - **本机截好的图不丢。** 换成对端那份时，时间对得上的页留着本机的图，对不上的先空着，
//!   用到时从本机视频截或从网盘下。
//! - **认过的字不丢。** 赢的那份某页还没认过字（NULL），而本机同一时刻的那页认过，就把本机的字
//!   填进去，合好的那份再排进出件（戳 = 收到的 + 1）。空着的只会越填越少，来回几趟就停。
//! - **补推老数据用弱戳**（[`WEAK_STAMP`] + 认过字的页数）：两台设备早就各自截过同一讲时，认得多的
//!   那份赢，也压不过升级以后的任何一次真改动。
//! - PPT 单独一条：没导入过 PPT 的设备重认了几页字，不该把别人导入的 PPT 冲掉。换了一份或移除了
//!   PPT，旧 PPT 写进课件页的字跟着作废（和本机移除时一样，那些页回到「没认过」）。

use serde_json::{json, Value};
use sqlx::{Sqlite, Transaction};

use crate::db::Db;
use crate::error::AppResult;
use crate::sync::content::WEAK_STAMP;

pub const SLIDES: &str = "Slides";
pub const SLIDE_DECK: &str = "SlideDeck";

/// 两台设备各截各的，同一页的起点差这么多以内算同一页（采样是一秒一帧）。
const SAME_PAGE_MS: i64 = 1000;
/// 裁掉的黑边差这么多以内算一样。
const SAME_CROP: f64 = 0.005;
/// 一讲再多也不会有这么多页：更多的当坏数据，不收。
const MAX_PAGES: usize = 5000;

/// 上、右、下、左各裁掉多少（占比）。
pub type Crop = [f64; 4];

#[derive(Debug, Clone, PartialEq)]
struct SyncedPage {
    page_no: i64,
    start_ms: i64,
    end_ms: Option<i64>,
    text: Option<String>,
    deck_page: Option<i64>,
    capture_ms: Option<i64>,
    crop: Option<Crop>,
}

#[derive(Debug, sqlx::FromRow)]
struct LocalPage {
    id: i64,
    page_no: i64,
    start_ms: i64,
    end_ms: Option<i64>,
    image_path: String,
    composed_path: Option<String>,
    ocr_text: Option<String>,
    deck_page: Option<i64>,
    capture_ms: Option<i64>,
    crop_top: Option<f64>,
    crop_right: Option<f64>,
    crop_bottom: Option<f64>,
    crop_left: Option<f64>,
}

/// 四个占比收成一份；没裁过（或都是 0）是 None。
pub fn crop_of(
    top: Option<f64>,
    right: Option<f64>,
    bottom: Option<f64>,
    left: Option<f64>,
) -> Option<Crop> {
    let crop = [top, right, bottom, left].map(|side| side.unwrap_or(0.0));
    crop.iter().any(|side| *side > 0.0).then_some(crop)
}

fn same_crop(a: Option<Crop>, b: Option<Crop>) -> bool {
    let (a, b) = (a.unwrap_or_default(), b.unwrap_or_default());
    a.iter().zip(b).all(|(x, y)| (x - y).abs() <= SAME_CROP)
}

impl LocalPage {
    fn crop(&self) -> Option<Crop> {
        crop_of(
            self.crop_top,
            self.crop_right,
            self.crop_bottom,
            self.crop_left,
        )
    }
}

impl SyncedPage {
    fn to_json(&self) -> Value {
        json!([
            self.page_no,
            self.start_ms,
            self.end_ms,
            self.text,
            self.deck_page,
            self.capture_ms,
            self.crop
        ])
    }

    fn from_json(value: &Value) -> Option<Self> {
        let number = |index: usize| value.get(index).and_then(Value::as_i64);
        let crop = value
            .get(6)
            .and_then(Value::as_array)
            .and_then(|sides| {
                let sides: Vec<f64> = sides.iter().filter_map(Value::as_f64).collect();
                Crop::try_from(sides).ok()
            })
            // 裁剪占比来自别的设备：离谱的当没裁，免得拿去截图时把画面裁没了。
            .filter(|crop| {
                crop.iter().all(|side| (0.0..1.0).contains(side))
                    && crop[0] + crop[2] < 0.9
                    && crop[1] + crop[3] < 0.9
            });
        Some(Self {
            page_no: number(0).filter(|page| *page >= 0)?,
            start_ms: number(1).filter(|ms| *ms >= 0)?,
            end_ms: number(2),
            text: value.get(3).and_then(Value::as_str).map(str::to_string),
            deck_page: number(4),
            capture_ms: number(5).filter(|ms| *ms >= 0),
            crop: crop.and_then(|[t, r, b, l]| crop_of(Some(t), Some(r), Some(b), Some(l))),
        })
    }
}

async fn local_pages(
    tx: &mut Transaction<'_, Sqlite>,
    video_id: &str,
) -> AppResult<Vec<LocalPage>> {
    Ok(sqlx::query_as(
        "SELECT id,page_no,start_ms,end_ms,image_path,composed_path,ocr_text,deck_page,capture_ms,
                crop_top,crop_right,crop_bottom,crop_left
         FROM slides WHERE video_id=? ORDER BY page_no, start_ms",
    )
    .bind(video_id)
    .fetch_all(&mut **tx)
    .await?)
}

/// 出件：一讲的全部课件页；一页都没有返回 None（外发转成删除）。
pub async fn payload(
    tx: &mut Transaction<'_, Sqlite>,
    record_type: &str,
    video_id: &str,
) -> AppResult<Option<Value>> {
    if record_type == SLIDE_DECK {
        let row: Option<(String, String, i64)> = sqlx::query_as(
            "SELECT file_name, pages, imported_at FROM slide_decks WHERE video_id=?",
        )
        .bind(video_id)
        .fetch_optional(&mut **tx)
        .await?;
        return Ok(row.map(|(file_name, pages, imported_at)| {
            json!({
                "videoID": video_id,
                "fileName": file_name,
                "pagesJson": pages,
                "importedAt": imported_at
            })
        }));
    }
    let pages: Vec<Value> = local_pages(tx, video_id)
        .await?
        .into_iter()
        .map(|page| {
            let crop = page.crop();
            SyncedPage {
                page_no: page.page_no,
                start_ms: page.start_ms,
                end_ms: page.end_ms,
                text: page.ocr_text,
                deck_page: page.deck_page,
                capture_ms: page.capture_ms,
                crop,
            }
            .to_json()
        })
        .collect();
    // 发出去的这份知不知道有 PPT：对端据此判断空着的页是「没认过」还是「旧 PPT 的字作废了」。
    let deck = deck_stamp(tx, video_id).await?;
    Ok((!pages.is_empty())
        .then(|| json!({"videoID": video_id, "pages": pages, "deckImportedAt": deck})))
}

/// 本机这一讲的 PPT 是什么时候导入的；没有是 None。
async fn deck_stamp(tx: &mut Transaction<'_, Sqlite>, video_id: &str) -> AppResult<Option<i64>> {
    Ok(
        sqlx::query_scalar("SELECT imported_at FROM slide_decks WHERE video_id=?")
            .bind(video_id)
            .fetch_optional(&mut **tx)
            .await?,
    )
}

/// 给对端的每一页找本机同一时刻的那页（最近的、没被别的页占走的）。
fn pair_up(remote: &[SyncedPage], local: &[LocalPage]) -> Vec<Option<usize>> {
    let mut used = vec![false; local.len()];
    remote
        .iter()
        .map(|page| {
            let found = local
                .iter()
                .enumerate()
                .filter(|(index, _)| !used[*index])
                .map(|(index, row)| (index, (row.start_ms - page.start_ms).abs()))
                .filter(|(_, distance)| *distance <= SAME_PAGE_MS)
                .min_by_key(|(_, distance)| *distance)
                .map(|(index, _)| index);
            if let Some(index) = found {
                used[index] = true;
            }
            found
        })
        .collect()
}

/// 用对端那份换掉本机这一讲的课件页（调用方已经比过先后，也在回声抑制的事务里）。
/// 返回 None：载荷不对，没动。返回 Some(true)：填进了本机认过的字，要再发出去。
pub async fn apply(
    tx: &mut Transaction<'_, Sqlite>,
    video_id: &str,
    payload: &Value,
) -> AppResult<Option<bool>> {
    let Some(raw) = payload.get("pages").and_then(Value::as_array) else {
        return Ok(None);
    };
    let mut pages: Vec<SyncedPage> = raw.iter().filter_map(SyncedPage::from_json).collect();
    if pages.is_empty() || pages.len() != raw.len() || pages.len() > MAX_PAGES {
        return Ok(None);
    }
    pages.sort_by_key(|page| (page.page_no, page.start_ms));

    let local = local_pages(tx, video_id).await?;
    let pairs = pair_up(&pages, &local);
    // 本机导入了 PPT、对端还不知道：PPT 写进去的字照样留着。对端知道有 PPT 却空着的页，是换了
    // 一份 PPT、旧的字作废了，不能填回去；PPT 已经移除的（SlideDeck 排在前面先落地）也一样。
    let keep_deck_text = payload
        .get("deckImportedAt")
        .and_then(Value::as_i64)
        .is_none()
        && deck_stamp(tx, video_id).await?.is_some();
    let mut filled = false;
    for (page, pair) in pages.iter_mut().zip(&pairs) {
        let Some(row) = pair.map(|index| &local[index]) else {
            continue;
        };
        if page.text.is_none()
            && row.ocr_text.is_some()
            && (row.deck_page.is_none() || keep_deck_text)
        {
            page.text = row.ocr_text.clone();
            page.deck_page = row.deck_page;
            filled = true;
        }
        if page.capture_ms.is_none() && page.start_ms == row.start_ms {
            page.capture_ms = row.capture_ms;
        }
    }
    let reusable = |page: &SyncedPage, pair: Option<usize>| {
        pair.map(|index| &local[index])
            .filter(|row| same_crop(row.crop(), page.crop))
    };

    // 页数、页码、时间都没变（对端只是认了字）：就地改，行的 id 不变，开着的大图不会被关掉。
    let same_shape = pages.len() == local.len()
        && pages
            .iter()
            .zip(&pairs)
            .enumerate()
            .all(|(index, (page, pair))| {
                *pair == Some(index)
                    && local[index].page_no == page.page_no
                    && local[index].start_ms == page.start_ms
            });
    let mut kept: std::collections::HashSet<&str> = std::collections::HashSet::new();
    if !same_shape {
        sqlx::query("DELETE FROM slides WHERE video_id=?")
            .bind(video_id)
            .execute(&mut **tx)
            .await?;
    }
    for (page, pair) in pages.iter().zip(&pairs) {
        let row = reusable(page, *pair);
        let image = row.map(|row| row.image_path.as_str()).unwrap_or_default();
        let composed = row.and_then(|row| row.composed_path.as_deref());
        kept.insert(image);
        kept.extend(composed);
        let crop = page.crop;
        let query = if same_shape {
            "UPDATE slides SET page_no=?,start_ms=?,end_ms=?,ocr_text=?,deck_page=?,capture_ms=?,
                    crop_top=?,crop_right=?,crop_bottom=?,crop_left=?,image_path=?,composed_path=?
             WHERE id=?"
        } else {
            "INSERT INTO slides(page_no,start_ms,end_ms,ocr_text,deck_page,capture_ms,
                    crop_top,crop_right,crop_bottom,crop_left,image_path,composed_path,video_id)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)"
        };
        let query = sqlx::query(query)
            .bind(page.page_no)
            .bind(page.start_ms)
            .bind(page.end_ms)
            .bind(&page.text)
            .bind(page.deck_page)
            .bind(page.capture_ms)
            .bind(crop.map(|c| c[0]))
            .bind(crop.map(|c| c[1]))
            .bind(crop.map(|c| c[2]))
            .bind(crop.map(|c| c[3]))
            .bind(image)
            .bind(composed);
        match pair.filter(|_| same_shape) {
            Some(index) => query.bind(local[index].id),
            None => query.bind(video_id),
        }
        .execute(&mut **tx)
        .await?;
    }
    remove_images(
        local
            .iter()
            .filter(|row| !kept.contains(row.image_path.as_str())),
    );
    Ok(Some(filled))
}

/// 没人再用的课件图。删不掉不要紧；事务要是没提交成，那几页也只是没了图，用到时会再截、再下。
fn remove_images<'a>(rows: impl Iterator<Item = &'a LocalPage>) {
    for row in rows {
        for path in [Some(&row.image_path), row.composed_path.as_ref()]
            .into_iter()
            .flatten()
            .filter(|path| !path.is_empty())
        {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// 旧 PPT 写进课件页的字作废，那些页回到「没认过」。返回动了没有。
async fn clear_deck_text(tx: &mut Transaction<'_, Sqlite>, video_id: &str) -> AppResult<bool> {
    let cleared = sqlx::query(
        "UPDATE slides SET ocr_text=NULL, deck_page=NULL WHERE video_id=? AND deck_page IS NOT NULL",
    )
    .bind(video_id)
    .execute(&mut **tx)
    .await?;
    Ok(cleared.rows_affected() > 0)
}

/// 收到对端导入的 PPT。返回 None：载荷不对，没动。返回 Some(true)：换了一份，旧的字清掉了。
/// 和课件页重新对一遍由调用方在提交以后做（`pptx::apply_deck`）。
pub async fn apply_deck(
    tx: &mut Transaction<'_, Sqlite>,
    video_id: &str,
    payload: &Value,
) -> AppResult<Option<bool>> {
    let (Some(file_name), Some(pages)) = (
        payload.get("fileName").and_then(Value::as_str),
        payload.get("pagesJson").and_then(Value::as_str),
    ) else {
        return Ok(None);
    };
    // 读不出来的不存：之后生成笔记每次都要解析它，一份坏的会让那一讲什么都生成不了。
    if serde_json::from_str::<Vec<crate::pipeline::pptx::DeckPage>>(pages).is_err() {
        return Ok(None);
    }
    let imported_at = payload
        .get("importedAt")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let cleared = deck_stamp(tx, video_id).await? != Some(imported_at)
        && clear_deck_text(tx, video_id).await?;
    sqlx::query(
        "INSERT INTO slide_decks(video_id,file_name,pages,imported_at) VALUES (?,?,?,?)
         ON CONFLICT(video_id) DO UPDATE SET file_name=excluded.file_name, pages=excluded.pages,
           imported_at=excluded.imported_at",
    )
    .bind(video_id)
    .bind(file_name)
    .bind(pages)
    .bind(imported_at)
    .execute(&mut **tx)
    .await?;
    Ok(Some(cleared))
}

/// 对端把这一讲的课件页 / PPT 去掉了。返回 true：移除 PPT 时清掉了它写进课件页的字。
pub async fn delete(
    tx: &mut Transaction<'_, Sqlite>,
    record_type: &str,
    video_id: &str,
) -> AppResult<bool> {
    if record_type == SLIDE_DECK {
        sqlx::query("DELETE FROM slide_decks WHERE video_id=?")
            .bind(video_id)
            .execute(&mut **tx)
            .await?;
        return clear_deck_text(tx, video_id).await;
    }
    let local = local_pages(tx, video_id).await?;
    sqlx::query("DELETE FROM slides WHERE video_id=?")
        .bind(video_id)
        .execute(&mut **tx)
        .await?;
    remove_images(local.iter());
    Ok(false)
}

/// 本机已有的课件和 PPT 排进出件箱（课件是后来才纳入同步的，每个网盘补推一次）。
/// 已经有戳的（升级以后改过、从别处收来的）照它自己的戳，不变「新」。
pub async fn enqueue_snapshot(db: &Db) -> AppResult<()> {
    let mut tx = db.begin_write().await?;
    let device: String =
        sqlx::query_scalar("SELECT device_id FROM sync_device_state WHERE singleton=1")
            .fetch_optional(&mut *tx)
            .await?
            .unwrap_or_default();
    // 弱戳：认过字的页越多越靠前；PPT 有自己的导入时间。
    for (record_type, table, stamp) in [
        (
            SLIDES,
            "slides",
            format!(
                "{WEAK_STAMP} + SUM(CASE WHEN TRIM(COALESCE(ocr_text,''))<>'' THEN 1 ELSE 0 END)"
            ),
        ),
        (SLIDE_DECK, "slide_decks", "MAX(imported_at)".to_string()),
    ] {
        sqlx::query(&format!(
            "INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
             SELECT ?, video_id, {stamp}, ? FROM {table} WHERE true GROUP BY video_id
             ON CONFLICT(record_type,record_id) DO NOTHING"
        ))
        .bind(record_type)
        .bind(&device)
        .execute(&mut *tx)
        .await?;
        sqlx::query(&format!(
            "INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
             SELECT s.record_type, s.record_id, 'save', s.updated_at FROM sync_content_stamps s
             WHERE s.record_type=? AND EXISTS(SELECT 1 FROM {table} t WHERE t.video_id=s.record_id)
             ON CONFLICT(record_type,record_id) DO UPDATE SET operation='save',changed_at=excluded.changed_at,
               attempts=0,leased_at=NULL,last_error=NULL,version_counter=NULL,version_device=NULL"
        ))
        .bind(record_type)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline::slides::{store_slides, SlideFrame};
    use crate::sync::remote::tests::{config, Device};
    use crate::sync::remote::{test_server, RemoteConfig};

    /// 电脑上一讲，网盘上同步过一轮，手机上也有了这个条目（没有文件）。
    async fn two_devices() -> (Device, Device, RemoteConfig, String) {
        let (url, _store) = test_server::start().await;
        let config = config(&url);
        let pc = Device::new("pc").await;
        let phone = Device::new("phone").await;
        let course = crate::commands::courses::create_course(
            &pc.db,
            "数据结构".into(),
            pc.dir.path().to_string_lossy().into(),
        )
        .await
        .unwrap();
        let file = pc.dir.path().join("01.mp4");
        std::fs::write(&file, b"x").unwrap();
        let video = crate::commands::videos::add_local_video(&pc.db, &course.id, file, None)
            .await
            .unwrap();
        pc.sync(&config).await.unwrap();
        phone.sync(&config).await.unwrap();
        (pc, phone, config, video.id)
    }

    /// 截好的几页（图是一个小文件），`starts` 是各页出现的秒数。
    async fn extract(device: &Device, video_id: &str, starts: &[i64]) -> Vec<String> {
        let dir = device
            .dir
            .path()
            .join("slides")
            .join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&dir).unwrap();
        let frames: Vec<SlideFrame> = starts
            .iter()
            .enumerate()
            .map(|(page, start)| {
                let image = dir.join(format!("{page}.jpg"));
                std::fs::write(&image, [0xff, 0xd8, 0xff, page as u8]).unwrap();
                SlideFrame {
                    page_no: page as i64,
                    image_path: image.to_string_lossy().into(),
                    start_ms: start * 1000,
                    capture_ms: start * 1000 + 1500,
                }
            })
            .collect();
        store_slides(&device.db, video_id, &frames, None)
            .await
            .unwrap();
        frames.into_iter().map(|frame| frame.image_path).collect()
    }

    async fn write_text(device: &Device, video_id: &str, page_no: i64, text: Option<&str>) {
        sqlx::query("UPDATE slides SET ocr_text=? WHERE video_id=? AND page_no=?")
            .bind(text)
            .bind(video_id)
            .bind(page_no)
            .execute(&device.db.pool)
            .await
            .unwrap();
    }

    async fn texts(device: &Device, video_id: &str) -> Vec<Option<String>> {
        sqlx::query_scalar("SELECT ocr_text FROM slides WHERE video_id=? ORDER BY page_no")
            .bind(video_id)
            .fetch_all(&device.db.pool)
            .await
            .unwrap()
    }

    async fn images(device: &Device, video_id: &str) -> Vec<(i64, String)> {
        sqlx::query_as("SELECT id, image_path FROM slides WHERE video_id=? ORDER BY page_no")
            .bind(video_id)
            .fetch_all(&device.db.pool)
            .await
            .unwrap()
    }

    /// 两边轮流同步到都没有东西要传；来回发个不停就会在这里断言失败。
    async fn settle(a: &Device, b: &Device, config: &RemoteConfig) {
        for _ in 0..5 {
            let first = a.sync(config).await.unwrap();
            let second = b.sync(config).await.unwrap();
            if first.pushed + first.applied + second.pushed + second.applied == 0 {
                return;
            }
        }
        panic!("两台设备一直在来回发");
    }

    /// 装成「升级以前就有的课件」：没有戳，也没排过队。
    async fn as_if_before_the_upgrade(device: &Device) {
        for sql in [
            "DELETE FROM sync_content_stamps WHERE record_type IN ('Slides','SlideDeck')",
            "DELETE FROM sync_outbox WHERE record_type IN ('Slides','SlideDeck')",
            "DELETE FROM settings WHERE key='remote_sync_slides_snapshot'",
        ] {
            sqlx::query(sql).execute(&device.db.pool).await.unwrap();
        }
    }

    fn deck_json() -> String {
        serde_json::json!([
            {"page": 1, "title": "二叉树", "text": "二叉树\n遍历", "notes": "", "hidden": false}
        ])
        .to_string()
    }

    async fn import_deck(device: &Device, video_id: &str, imported_at: i64) {
        sqlx::query(
            "INSERT INTO slide_decks(video_id,file_name,pages,imported_at) VALUES (?,'树.pptx',?,?)",
        )
        .bind(video_id)
        .bind(deck_json())
        .bind(imported_at)
        .execute(&device.db.pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn the_phone_gets_pages_times_text_and_the_deck_but_no_images() {
        let (pc, phone, config, video) = two_devices().await;
        extract(&pc, &video, &[0, 40, 90]).await;
        write_text(&pc, &video, 0, Some("二叉树的遍历")).await;
        write_text(&pc, &video, 1, Some("")).await;
        sqlx::query("UPDATE slides SET crop_top=0.1, crop_bottom=0.1 WHERE video_id=?")
            .bind(&video)
            .execute(&pc.db.pool)
            .await
            .unwrap();
        import_deck(&pc, &video, 5).await;
        settle(&pc, &phone, &config).await;

        type Row = (
            i64,
            i64,
            Option<i64>,
            Option<i64>,
            String,
            Option<String>,
            Option<f64>,
        );
        let rows: Vec<Row> = sqlx::query_as(
            "SELECT page_no,start_ms,end_ms,capture_ms,image_path,ocr_text,crop_top
             FROM slides WHERE video_id=? ORDER BY page_no",
        )
        .bind(&video)
        .fetch_all(&phone.db.pool)
        .await
        .unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].1, 0);
        assert_eq!(rows[0].2, Some(40_000));
        assert_eq!(
            rows[1].3,
            Some(41_500),
            "截图时刻也带过去：手机照着它从视频里截"
        );
        assert!(rows.iter().all(|row| row.4.is_empty()), "图不在记录里");
        // 同步来的 PPT 和认出的字当场对上了：那一页换成 PPT 原文。
        assert_eq!(rows[0].5.as_deref(), Some("二叉树\n遍历"));
        assert_eq!(
            rows[1].5.as_deref(),
            Some(""),
            "认过、没有字，和没认过分得开"
        );
        assert_eq!(rows[2].5, None);
        assert_eq!(rows[0].6, Some(0.1));
        let deck: (String, i64) =
            sqlx::query_as("SELECT file_name, imported_at FROM slide_decks WHERE video_id=?")
                .bind(&video)
                .fetch_one(&phone.db.pool)
                .await
                .unwrap();
        assert_eq!(deck, ("树.pptx".into(), 5));
    }

    #[tokio::test]
    async fn later_text_lands_in_place_and_keeps_the_images_already_there() {
        let (pc, phone, config, video) = two_devices().await;
        extract(&pc, &video, &[0, 40]).await;
        settle(&pc, &phone, &config).await;
        // 手机已经把图取回来了。登记图不算改动，不该往外发。
        let image = phone.dir.path().join("p1.jpg");
        std::fs::write(&image, b"jpeg").unwrap();
        sqlx::query("UPDATE slides SET image_path=? WHERE video_id=? AND page_no=0")
            .bind(image.to_string_lossy().as_ref())
            .bind(&video)
            .execute(&phone.db.pool)
            .await
            .unwrap();
        assert_eq!(
            crate::sync::outbox::pending_count(&phone.db).await.unwrap(),
            0
        );
        let before = images(&phone, &video).await;

        write_text(&pc, &video, 0, Some("栈")).await;
        settle(&pc, &phone, &config).await;
        assert_eq!(texts(&phone, &video).await, [Some("栈".into()), None]);
        assert_eq!(images(&phone, &video).await, before, "行的 id 和图都没变");
        assert!(image.is_file());

        // 电脑重新提取：第一页还在原处，图接着用；第二页换了时间，图要重新取。
        extract(&pc, &video, &[0, 55, 80]).await;
        settle(&pc, &phone, &config).await;
        let after = images(&phone, &video).await;
        assert_eq!(after.len(), 3);
        assert_eq!(after[0].1, image.to_string_lossy());
        assert!(after[1].1.is_empty() && after[2].1.is_empty());
        assert!(image.is_file());
        // 手机认过的字，电脑重新提取以后没认过的那页接着用，两边都有。
        assert_eq!(texts(&phone, &video).await[0].as_deref(), Some("栈"));
        assert_eq!(texts(&pc, &video).await[0].as_deref(), Some("栈"));

        // 电脑把课件去掉了（重新提取一页都没有）：手机上的图跟着清掉。
        store_slides(&pc.db, &video, &[], None).await.unwrap();
        settle(&pc, &phone, &config).await;
        assert!(images(&phone, &video).await.is_empty());
        assert!(!image.is_file());
    }

    #[tokio::test]
    async fn older_slides_are_sent_once_and_the_better_read_copy_wins() {
        // 两台设备升级以前各自截过同一讲：哪台先同步都一样，认过字的那份赢。
        for phone_first in [true, false] {
            let (pc, phone, config, video) = two_devices().await;
            extract(&pc, &video, &[0, 40]).await;
            write_text(&pc, &video, 0, Some("队列")).await;
            write_text(&pc, &video, 1, Some("循环队列")).await;
            let own = extract(&phone, &video, &[0, 41]).await;
            as_if_before_the_upgrade(&pc).await;
            as_if_before_the_upgrade(&phone).await;
            if phone_first {
                settle(&phone, &pc, &config).await;
            } else {
                settle(&pc, &phone, &config).await;
            }
            for device in [&pc, &phone] {
                assert_eq!(
                    texts(device, &video).await,
                    [Some("队列".into()), Some("循环队列".into())]
                );
            }
            // 差一秒也认得是同一页：手机自己截的图留着用。
            let kept: Vec<String> = images(&phone, &video)
                .await
                .into_iter()
                .map(|(_, path)| path)
                .collect();
            assert_eq!(kept, own);
            assert!(own.iter().all(|path| std::path::Path::new(path).is_file()));
        }
    }

    #[tokio::test]
    async fn text_read_on_either_device_survives_a_newer_copy_without_it() {
        let (pc, phone, config, video) = two_devices().await;
        extract(&pc, &video, &[0, 40]).await;
        settle(&pc, &phone, &config).await;
        // 离线时各认了一页。
        write_text(&phone, &video, 0, Some("手机认的")).await;
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        write_text(&pc, &video, 1, Some("电脑认的")).await;
        settle(&phone, &pc, &config).await;
        for device in [&pc, &phone] {
            assert_eq!(
                texts(device, &video).await,
                [Some("手机认的".into()), Some("电脑认的".into())]
            );
        }
    }

    #[tokio::test]
    async fn removing_the_deck_takes_its_text_out_everywhere() {
        let (pc, phone, config, video) = two_devices().await;
        extract(&pc, &video, &[0, 40]).await;
        write_text(&pc, &video, 0, Some("二叉树遍历")).await;
        settle(&pc, &phone, &config).await;
        // PPT 是在手机上导入的，电脑那边不知道。
        import_deck(&phone, &video, 7).await;
        assert_eq!(
            crate::pipeline::pptx::apply_deck(&phone.db, &video)
                .await
                .unwrap(),
            1
        );
        settle(&phone, &pc, &config).await;
        for device in [&pc, &phone] {
            assert_eq!(
                texts(device, &video).await[0].as_deref(),
                Some("二叉树\n遍历")
            );
        }
        crate::pipeline::pptx::remove_deck(&phone.db, &video)
            .await
            .unwrap();
        settle(&phone, &pc, &config).await;
        for device in [&pc, &phone] {
            assert_eq!(texts(device, &video).await, [None, None]);
            let decks: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM slide_decks")
                .fetch_one(&device.db.pool)
                .await
                .unwrap();
            assert_eq!(decks, 0);
        }
    }

    #[tokio::test]
    async fn broken_payloads_change_nothing() {
        let (pc, _phone, _config, video) = two_devices().await;
        extract(&pc, &video, &[0, 40]).await;
        let before = images(&pc, &video).await;
        let mut tx = pc.db.pool.begin().await.unwrap();
        for bad in [
            json!({}),
            json!({"pages": []}),
            json!({"pages": [[0, 0, null, null, null, null, null], "x"]}),
            json!({"pages": [[-1, 0, null, null, null, null, null]]}),
        ] {
            assert_eq!(apply(&mut tx, &video, &bad).await.unwrap(), None, "{bad}");
        }
        assert_eq!(
            apply_deck(&mut tx, &video, &json!({"fileName": "a", "pagesJson": "{"}))
                .await
                .unwrap(),
            None
        );
        tx.commit().await.unwrap();
        assert_eq!(images(&pc, &video).await, before);
        // 离谱的裁剪占比当没裁。
        let page = SyncedPage::from_json(&json!([0, 0, null, null, null, null, [0.6, 0, 0.6, 0]]))
            .unwrap();
        assert_eq!(page.crop, None);
    }
}
