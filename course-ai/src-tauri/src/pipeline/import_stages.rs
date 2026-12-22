//! 导入时选定的步骤仅作用于这次导入的视频，包括稍后开始处理和失败重试。
use crate::commands::videos::Video;
use crate::db::Db;
use crate::error::AppResult;

#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ImportStages {
    pub slides: bool,
    pub slides_ocr: bool,
    pub chapters: bool,
}

pub async fn save(db: &Db, videos: &[Video], stages: Option<ImportStages>) -> AppResult<()> {
    let Some(mut stages) = stages else {
        return Ok(());
    };
    stages.slides_ocr &= stages.slides;
    let raw = serde_json::to_string(&stages)?;
    for chunk in videos.chunks(256) {
        let mut query = sqlx::QueryBuilder::new("UPDATE videos SET import_stages=");
        query
            .push_bind(&raw)
            .push(" WHERE processed_status='pending' AND id IN (");
        let mut ids = query.separated(",");
        for video in chunk {
            ids.push_bind(&video.id);
        }
        query.push(")").build().execute(&db.pool).await?;
    }
    Ok(())
}

pub async fn load(db: &Db, id: &str) -> Option<ImportStages> {
    let raw: Option<String> = sqlx::query_scalar("SELECT import_stages FROM videos WHERE id=?")
        .bind(id)
        .fetch_optional(&db.pool)
        .await
        .ok()?;
    serde_json::from_str(&raw?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::{courses::create_course, videos::add_local_video};

    #[tokio::test]
    async fn choices_are_scoped_to_one_video_and_ocr_needs_slides() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::connect_and_migrate(&dir.path().join("choices.db"))
            .await
            .unwrap();
        let course = create_course(&db, "c".into(), "/x".into()).await.unwrap();
        let mut videos = Vec::new();
        for name in ["a.mp4", "b.mp4"] {
            let path = dir.path().join(name);
            std::fs::write(&path, b"x").unwrap();
            videos.push(add_local_video(&db, &course.id, path, None).await.unwrap());
        }
        let stages = ImportStages {
            slides: false,
            slides_ocr: true,
            chapters: false,
        };
        save(&db, &videos[..1], Some(stages)).await.unwrap();
        assert_eq!(
            load(&db, &videos[0].id).await,
            Some(ImportStages {
                slides_ocr: false,
                ..stages
            })
        );
        assert_eq!(load(&db, &videos[1].id).await, None);
    }
}
