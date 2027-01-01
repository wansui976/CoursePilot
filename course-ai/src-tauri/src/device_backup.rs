//! iPhone / iPad 上哪些文件不进系统备份（iCloud 备份和连电脑做的备份）。
//!
//! 应用数据整个都会被备份，视频和识别模型动辄几个 G，很快就把 iCloud 空间占满。能重新下载的
//! 标成不备份：识别模型、「存到本机」的在线视频、从电脑或网盘下到这台设备的视频（连同转码的
//! 那一份）。自己拷进来、选进来的视频只有这一份，照旧备份；学习通、小鹅通下的也备份：课程关了、
//! 链接过期了就再也下不到。
//!
//! 别的系统上什么都不做：Android 关了系统备份，电脑上的文件由用户自己管。

use crate::commands::online_offline;
use crate::db::Db;
use crate::error::AppResult;
use crate::pipeline::model_store;
use crate::pipeline::playable::cached_playable;
use std::path::{Path, PathBuf};

/// 应用数据目录下的这个文件夹里，一讲一个子文件夹，放从别的设备、网盘来的东西。
const SYNCED: &str = "synced-videos";

/// 标成不备份。文件夹标一次就行，里面后来写的也不备份。没标上只是多占些备份空间，不算出错。
pub fn exclude(path: &Path) {
    #[cfg(target_os = "ios")]
    if let Err(error) = exclude_on_ios(path) {
        tracing::warn!(%error, path = %path.display(), "没能标成不备份");
    }
    #[cfg(not(target_os = "ios"))]
    let _ = path;
}

#[cfg(target_os = "ios")]
fn exclude_on_ios(path: &Path) -> Result<(), String> {
    use objc2::rc::autoreleasepool;
    use objc2_foundation::{NSNumber, NSString, NSURLIsExcludedFromBackupKey, NSURL};

    autoreleasepool(|_| {
        let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
        let yes = NSNumber::numberWithBool(true);
        // SAFETY: 这个键要的值就是一个布尔的 NSNumber。
        unsafe { url.setResourceValue_forKey_error(Some(&yes), NSURLIsExcludedFromBackupKey) }
            .map_err(|error| error.localizedDescription().to_string())
    })
}

/// 启动时把已经在这台设备上的都标一遍：以前下的，还有刚转好码的。
pub async fn exclude_existing(db: &Db, app_data: &Path) -> AppResult<()> {
    let paths = replaceable(db, app_data).await?;
    tokio::task::spawn_blocking(move || paths.iter().for_each(|path| exclude(path)))
        .await
        .map_err(|error| crate::error::AppError::Other(error.to_string()))
}

/// 这台设备上现有的、能重新下载的文件和文件夹。
async fn replaceable(db: &Db, app_data: &Path) -> AppResult<Vec<PathBuf>> {
    let mut paths = model_store::model_dirs(&model_store::models_root(db, app_data).await?);
    let videos: Vec<(String, String, bool, Option<String>)> =
        sqlx::query_as("SELECT file_path,data_dir,app_owned_file,source_uri FROM videos")
            .fetch_all(&db.pool)
            .await?;
    for (file, data_dir, app_owned, source) in videos {
        if !data_dir.is_empty() {
            paths.push(online_offline::folder(&data_dir));
        }
        let again = Path::new(&file).starts_with(app_data.join(SYNCED))
            || match source {
                Some(url) if app_owned && !file.is_empty() => {
                    crate::webdav_import::is_drive_url(db, &url).await?
                }
                _ => false,
            };
        if again {
            paths.push(PathBuf::from(file));
            paths.push(Path::new(&data_dir).join("playable.mp4"));
        }
    }
    paths.retain(|path| path.exists());
    Ok(paths)
}

/// 从备份恢复到新手机以后，没进备份的视频文件就不在了，库里却还记着：清掉，这几讲回到
/// 「这台设备上没有」，照常能接着在线看、重新下载，不会停在「找不到这个视频文件」。
/// 要在路径换到当前沙盒之后跑。返回清了几个。
pub async fn forget_missing(db: &Db, app_data: &Path) -> AppResult<usize> {
    let videos: Vec<(String, String, String, bool)> = sqlx::query_as(
        "SELECT id,file_path,data_dir,app_owned_file FROM videos WHERE file_path<>''",
    )
    .fetch_all(&db.pool)
    .await?;
    let mut forgotten = 0;
    for (id, file, data_dir, app_owned) in videos {
        let file = Path::new(&file);
        let downloaded = app_owned || file.starts_with(app_data.join(SYNCED));
        if !downloaded || cached_playable(file, Path::new(&data_dir)).is_file() {
            continue;
        }
        sqlx::query("UPDATE videos SET file_path='', app_owned_file=0 WHERE id=?")
            .bind(&id)
            .execute(&db.pool)
            .await?;
        forgotten += 1;
    }
    Ok(forgotten)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    struct Phone {
        dir: tempfile::TempDir,
        db: Db,
        course: String,
    }

    impl Phone {
        async fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let db = Db::connect_and_migrate(&dir.path().join("test.db"))
                .await
                .unwrap();
            let course = crate::commands::courses::create_course(&db, "高数".into(), String::new())
                .await
                .unwrap()
                .id;
            Self { dir, db, course }
        }

        fn write(&self, path: &str) -> PathBuf {
            let path = self.dir.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, b"x").unwrap();
            path
        }

        async fn lecture(&self, id: &str, file: &str, source: Option<&str>) {
            let at = |path: &str| self.dir.path().join(path).to_string_lossy().to_string();
            let file_path = if file.is_empty() {
                String::new()
            } else {
                at(file)
            };
            sqlx::query(
                "INSERT INTO videos(id,course_id,title,source_type,source_uri,file_path,data_dir,
                                    app_owned_file,order_index,created_at)
                 VALUES (?,?,?,?,?,?,?,?,0,0)",
            )
            .bind(id)
            .bind(&self.course)
            .bind(id)
            .bind(if source.is_some() { "url" } else { "local" })
            .bind(source)
            .bind(file_path)
            .bind(at(&format!("synced-videos/{id}")))
            .bind(source.is_some())
            .execute(&self.db.pool)
            .await
            .unwrap();
        }

        async fn file_path(&self, id: &str) -> String {
            sqlx::query_scalar("SELECT file_path FROM videos WHERE id=?")
                .bind(id)
                .fetch_one(&self.db.pool)
                .await
                .unwrap()
        }
    }

    #[tokio::test]
    async fn only_what_can_be_downloaded_again_stays_out_of_the_backup() {
        let phone = Phone::new().await;
        crate::webdav_import::save_source(
            &phone.db,
            None,
            crate::webdav_import::KIND_WEBDAV.into(),
            "网盘".into(),
            "https://pan.example.com/dav".into(),
            "me".into(),
            None,
        )
        .await
        .unwrap();
        let mut expected = BTreeSet::new();

        // 从电脑、网盘同步来的，连同转码的那一份。
        phone
            .lecture("synced", "synced-videos/synced/第1讲.mp4", None)
            .await;
        expected.insert(phone.write("synced-videos/synced/第1讲.mp4"));
        expected.insert(phone.write("synced-videos/synced/playable.mp4"));
        phone.write("synced-videos/synced/slides/1.jpg");
        // 从网盘下到课程目录里的。
        let drive = "https://pan.example.com/dav/课/02.mp4";
        phone
            .lecture("drive", "downloads/c/02.mp4", Some(drive))
            .await;
        expected.insert(phone.write("downloads/c/02.mp4"));
        // 「存到本机」的在线视频：整个文件夹。
        phone.lecture("online", "", None).await;
        phone.write("synced-videos/online/offline/picture.mp4");
        phone.write("synced-videos/online/online-chapters.json");
        expected.insert(phone.dir.path().join("synced-videos/online/offline"));
        // 识别模型。
        phone.write("asr/sense-voice/model.int8.onnx");
        expected.insert(phone.dir.path().join("asr"));

        // 数据线拷进来的只有这一份；学习通下的，课程关了就再也下不到。
        phone.lecture("cable", "picked/videos/03.mp4", None).await;
        phone.write("picked/videos/03.mp4");
        phone.write("synced-videos/cable/playable.mp4");
        let closing = "https://mooc1.chaoxing.com/course/1";
        phone
            .lecture("chaoxing", "downloads/c/04.mp4", Some(closing))
            .await;
        phone.write("downloads/c/04.mp4");

        let paths = replaceable(&phone.db, phone.dir.path()).await.unwrap();
        assert_eq!(paths.into_iter().collect::<BTreeSet<_>>(), expected);
    }

    #[tokio::test]
    async fn a_restored_phone_can_download_the_missing_videos_again() {
        let phone = Phone::new().await;
        let drive = "https://pan.example.com/dav/课/02.mp4";
        phone
            .lecture("synced", "synced-videos/synced/01.mp4", None)
            .await;
        phone
            .lecture("drive", "downloads/c/02.mp4", Some(drive))
            .await;
        // 文件还在、或者还有转好码的那一份：不动。
        phone
            .lecture("here", "synced-videos/here/03.mp4", None)
            .await;
        phone.write("synced-videos/here/03.mp4");
        phone
            .lecture("converted", "synced-videos/converted/04.mp4", None)
            .await;
        phone.write("synced-videos/converted/playable.mp4");
        // 自己拷进来的不见了：照旧说清楚是文件不见了。
        phone.lecture("cable", "picked/videos/05.mp4", None).await;

        let forgotten = forget_missing(&phone.db, phone.dir.path()).await.unwrap();
        assert_eq!(forgotten, 2);
        assert_eq!(phone.file_path("synced").await, "");
        assert_eq!(phone.file_path("drive").await, "");
        for kept in ["here", "converted", "cable"] {
            assert_ne!(phone.file_path(kept).await, "", "{kept}");
        }
        assert_eq!(
            forget_missing(&phone.db, phone.dir.path()).await.unwrap(),
            0
        );
    }
}
