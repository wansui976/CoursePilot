//! 同步文件夹落在哪：建好、核对，建不了时说清楚为什么、能选什么。
//!
//! OpenList / AList 把几个网盘挂在同一个地址下面，最上层只是一张「有哪些网盘」的单子，
//! 不属于任何网盘：在那里建 `CoursePilot/` 存不下来，得写成 `百度网盘/CoursePilot`。
//! 群晖的最上层是共享文件夹，也不让在那里建。这里认出这种情况，把能选的列出来。
//!
//! 实测（OpenList 4.2、AList 3 的源码）：
//! - 在不属于任何网盘的一层建文件夹回 405——和「已经有了」同一个码，所以建完要真去看一眼；
//! - 往那一层写文件回 404，往只读的网盘（挂的是分享链接）里写回 403，靠它分得开；
//! - 登录过期的网盘照样列在最上层，进去做什么都是 500。

use crate::error::{AppError, AppResult};
use crate::sync::webdav::{encode_path, is_forbidden, is_refused, is_server_broken, Entry, WebDav};
use reqwest::StatusCode;

/// 试写用的文件名。只在建文件夹被拒以后才写，正常情况下写不进去；真写进去了马上删掉。
const CHECK_FILE: &str = ".coursepilot-check";
/// 报错里最多点几个名字。
const NAMES_IN_MESSAGE: usize = 4;

/// 同步文件夹用不了。
#[derive(Debug)]
pub enum Refusal {
    /// 没落进任何一个网盘（或共享文件夹）：从 `drives` 里选一个，都是相对服务地址的路径。
    Pick {
        folder: String,
        drives: Vec<String>,
        /// 这些是 OpenList / AList 挂的网盘；不是的话只说「文件夹」。
        mounted: bool,
    },
    Failed(AppError),
}

impl From<Refusal> for AppError {
    fn from(refusal: Refusal) -> Self {
        match refusal {
            Refusal::Failed(error) => error,
            Refusal::Pick {
                folder,
                drives,
                mounted,
            } => {
                let noun = if mounted { "网盘" } else { "文件夹" };
                let names: String = drives
                    .iter()
                    .take(NAMES_IN_MESSAGE)
                    .map(|name| format!("「{name}」"))
                    .collect();
                let more = if drives.len() > NAMES_IN_MESSAGE {
                    "等"
                } else {
                    ""
                };
                // Config：前端原样显示，不按关键词改写。
                AppError::Config(format!(
                    "同步文件夹「{folder}」没有放进任何一个{noun}，存不下来。这个地址下面有{names}{more}：到设置 → 多设备同步里选一个再保存"
                ))
            }
        }
    }
}

/// 建好同步文件夹和里面的 `dir`，确认它真的在。返回 `dir` 里现有的东西。
pub async fn prepare(dav: &WebDav, dir: &str) -> Result<Vec<Entry>, Refusal> {
    let made = async {
        dav.ensure_root().await?;
        dav.ensure_dir(dir).await?;
        dav.list(dir).await
    }
    .await;
    match made {
        Ok(Some(entries)) => Ok(entries),
        Ok(None) => Err(diagnose(dav, None).await),
        Err(error) if explainable(&error) => Err(diagnose(dav, Some(error)).await),
        Err(error) => Err(Refusal::Failed(error)),
    }
}

/// 查得出原因的错误。密码不对、连不上、限流这些本来就说得清，不去多问服务器。
pub fn explainable(error: &AppError) -> bool {
    is_refused(error) || is_server_broken(error)
}

/// 查得出原因的，换成说得清下一步的报错；别的错误原样交回。
pub async fn explain(dav: &WebDav, error: AppError) -> AppError {
    if explainable(&error) {
        diagnose(dav, Some(error)).await.into()
    } else {
        error
    }
}

/// 服务地址下面第一层的文件夹：OpenList 上就是挂着的网盘。
pub async fn top_folders(base: &WebDav) -> AppResult<Vec<String>> {
    match base.list("").await {
        Ok(Some(entries)) => Ok(folders_in(&[], &entries)),
        Ok(None) => Err(wrong_address()),
        Err(error) => Err(explain(base, error).await),
    }
}

fn wrong_address() -> AppError {
    AppError::Config("地址不对：这里找不到 WebDAV 服务。OpenList 的地址以 /dav/ 结尾".into())
}

fn folders_in(inside: &[String], entries: &[Entry]) -> Vec<String> {
    entries
        .iter()
        .filter(|entry| entry.is_dir && !entry.name.starts_with('.'))
        .map(|entry| {
            let mut path = inside.to_vec();
            path.push(entry.name.clone());
            path.join("/")
        })
        .collect()
}

/// 沿着用户填的文件夹往里走，走到哪一层还在。返回那一层的路径和里面的东西。
async fn deepest_existing(base: &WebDav, folder: &str) -> AppResult<(Vec<String>, Vec<Entry>)> {
    let mut entries = base.list("").await?.ok_or_else(wrong_address)?;
    let mut inside = Vec::new();
    for part in folder.split('/').filter(|part| !part.is_empty()) {
        if !entries
            .iter()
            .any(|entry| entry.is_dir && entry.name == part)
        {
            break;
        }
        inside.push(part.to_string());
        entries = base
            .list(&encode_path(&format!("{}/", inside.join("/"))))
            .await?
            .unwrap_or_default();
    }
    Ok((inside, entries))
}

/// 建不了同步文件夹：弄清楚是没选网盘、没有写入权限，还是选的网盘只读、登录过期了。
/// `error` 是服务器当时的答复；None = 说建好了，去看却没有。
async fn diagnose(dav: &WebDav, error: Option<AppError>) -> Refusal {
    let base = dav.at_base();
    let folder = dav.folder().to_string();
    let forbidden = error.as_ref().is_some_and(is_forbidden);
    let mounted_by = base.mounting_server().await;
    if let (true, Some(server)) = (forbidden, mounted_by) {
        return Refusal::Failed(AppError::Config(format!(
            "{server} 没让这个账号写入：到 {server} 管理页的「用户」里编辑它，勾上「WebDAV 读取」「WebDAV 管理」「写入内容」「重命名」「删除」再试"
        )));
    }
    if error.as_ref().is_some_and(is_server_broken) {
        return Refusal::Failed(match (mounted_by, error) {
            (Some(server), _) if !folder.is_empty() => AppError::Config(format!(
                "「{folder}」所在的网盘现在用不了，多半是登录过期了：到 {server} 管理页的「存储」里看看它的状态，重新登录后再试"
            )),
            (_, error) => error.expect("checked above"),
        });
    }
    let (inside, entries) = match deepest_existing(&base, &folder).await {
        Ok(found) => found,
        Err(found) => return Refusal::Failed(error.unwrap_or(found)),
    };
    let place = inside.join("/");
    let drives = folders_in(&inside, &entries);
    if let Some(server) = mounted_by {
        let mut check = inside.clone();
        check.push(CHECK_FILE.into());
        return match base.try_write(&encode_path(&check.join("/"))).await {
            Ok(StatusCode::NOT_FOUND) if drives.is_empty() => Refusal::Failed(AppError::Config(
                format!("{server} 里还没有挂上网盘：先在它的管理页「存储」里添加一个"),
            )),
            Ok(StatusCode::NOT_FOUND) => Refusal::Pick {
                folder,
                drives,
                mounted: true,
            },
            Ok(status) if status.is_success() => Refusal::Failed(AppError::Config(format!(
                "「{folder}」建不出来：先在 {server} 的网页里手动新建这个文件夹，再试一次"
            ))),
            Ok(_) => Refusal::Failed(AppError::Config(format!(
                "{}是只读的（比如挂的是分享链接），存不进去：换一个网盘",
                if place.is_empty() {
                    format!("{server} 里挂的网盘")
                } else {
                    format!("「{place}」")
                }
            ))),
            // 连试写都不行（断线了），说不准，照原来的报。
            Err(found) => Refusal::Failed(error.unwrap_or(found)),
        };
    }
    if inside.is_empty() && !drives.is_empty() {
        return Refusal::Pick {
            folder,
            drives,
            mounted: false,
        };
    }
    Refusal::Failed(AppError::Config(if place.is_empty() {
        format!("网盘不让这个账号建「{folder}」文件夹：换一个文件夹，或者给它开写入权限")
    } else {
        format!("网盘不让这个账号在「{place}」里写东西：换一个文件夹，或者给它开写入权限")
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::remote::test_server::{self, Mounts};

    /// 一台 OpenList：`/百度网盘`、`/阿里云盘`、`/网盘/一`、`/网盘/二`，外加一个只读的分享。
    async fn openlist() -> (String, std::sync::Arc<std::sync::Mutex<test_server::Store>>) {
        let (url, store) = test_server::start().await;
        {
            let mut store = store.lock().unwrap();
            for dir in [
                "百度网盘/",
                "阿里云盘/",
                "网盘/",
                "网盘/一/",
                "网盘/二/",
                "别人的分享/",
            ] {
                store.dirs.insert(format!("/dav/{}", encode_path(dir)));
            }
            store.mounts = Some(Mounts {
                realm: "openlist",
                outside: vec!["/dav/".into(), format!("/dav/{}", encode_path("网盘/"))],
                read_only: vec![format!("/dav/{}", encode_path("别人的分享/"))],
                ..Default::default()
            });
        }
        (url, store)
    }

    fn at(url: &str, folder: &str) -> WebDav {
        WebDav::new(url, folder, "u", "p").unwrap()
    }

    async fn refused(url: &str, folder: &str) -> Refusal {
        prepare(&at(url, folder), "sync-v1/devices/")
            .await
            .unwrap_err()
    }

    #[tokio::test]
    async fn a_folder_outside_every_drive_offers_the_drives() {
        let (url, store) = openlist().await;
        let refusal = refused(&url, "CoursePilot").await;
        let Refusal::Pick {
            drives, mounted, ..
        } = &refusal
        else {
            panic!("{refusal:?}");
        };
        assert!(mounted);
        let mut names = drives.clone();
        names.sort();
        let mut expected = vec!["百度网盘", "阿里云盘", "网盘", "别人的分享"];
        expected.sort();
        assert_eq!(names, expected);
        let message = AppError::from(refusal).to_string();
        assert!(
            message.contains("「CoursePilot」没有放进任何一个网盘"),
            "{message}"
        );
        assert!(message.contains("「百度网盘」"), "{message}");
        assert!(store.lock().unwrap().files.is_empty(), "试写不留东西");
    }

    #[tokio::test]
    async fn a_folder_inside_a_drive_is_created_there() {
        let (url, store) = openlist().await;
        let dav = at(&url, "百度网盘/CoursePilot");
        assert!(prepare(&dav, "sync-v1/devices/").await.unwrap().is_empty());
        let made = format!(
            "/dav/{}sync-v1/devices/",
            encode_path("百度网盘/CoursePilot/")
        );
        assert!(store.lock().unwrap().dirs.contains(&made));
        // 第二次（文件夹已经在）照样通过。
        prepare(&dav, "sync-v1/devices/").await.unwrap();
    }

    #[tokio::test]
    async fn drives_mounted_one_level_down_are_offered_with_their_full_path() {
        let (url, _store) = openlist().await;
        for folder in ["网盘/CoursePilot", "网盘"] {
            let Refusal::Pick { mut drives, .. } = refused(&url, folder).await else {
                panic!("{folder}");
            };
            drives.sort();
            assert_eq!(drives, ["网盘/一", "网盘/二"], "{folder}");
        }
    }

    #[tokio::test]
    async fn a_read_only_drive_is_not_mistaken_for_a_list_of_drives() {
        let (url, _store) = openlist().await;
        let message = AppError::from(refused(&url, "别人的分享/CoursePilot").await).to_string();
        assert!(message.contains("「别人的分享」是只读的"), "{message}");
    }

    #[tokio::test]
    async fn alist_saying_405_to_everything_is_not_taken_as_success() {
        let (url, store) = openlist().await;
        {
            let mut store = store.lock().unwrap();
            let mounts = store.mounts.as_mut().unwrap();
            mounts.realm = "alist";
            mounts.missing_parent_is_405 = true;
        }
        assert!(matches!(
            refused(&url, "CoursePilot").await,
            Refusal::Pick { .. }
        ));
    }

    #[tokio::test]
    async fn a_user_without_webdav_write_is_told_which_boxes_to_tick() {
        let (url, store) = openlist().await;
        store.lock().unwrap().mounts.as_mut().unwrap().forbid_writes = true;
        let message = AppError::from(refused(&url, "百度网盘/CoursePilot").await).to_string();
        assert!(message.contains("「WebDAV 管理」"), "{message}");
    }

    #[tokio::test]
    async fn a_drive_whose_login_expired_is_told_apart_from_a_wrong_folder() {
        let (url, store) = openlist().await;
        store.lock().unwrap().mounts.as_mut().unwrap().broken =
            vec![format!("/dav/{}", encode_path("百度网盘/"))];
        let message = AppError::from(refused(&url, "百度网盘/CoursePilot").await).to_string();
        assert!(message.contains("登录过期"), "{message}");
        assert!(message.contains("「百度网盘/CoursePilot」"), "{message}");
        // 别的网盘不受影响。
        prepare(&at(&url, "阿里云盘/CoursePilot"), "sync-v1/devices/")
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn an_openlist_without_any_drive_says_so() {
        let (url, store) = openlist().await;
        store.lock().unwrap().dirs = ["/dav/".to_string()].into();
        let message = AppError::from(refused(&url, "CoursePilot").await).to_string();
        assert!(message.contains("还没有挂上网盘"), "{message}");
    }

    #[tokio::test]
    async fn a_nas_that_only_allows_writing_in_shares_offers_the_shares() {
        let (url, store) = test_server::start().await;
        {
            let mut store = store.lock().unwrap();
            store.dirs.insert("/dav/homes/".into());
            store.dirs.insert("/dav/video/".into());
            store.mounts = Some(Mounts {
                outside: vec!["/dav/".into()],
                ..Default::default()
            });
        }
        let refusal = refused(&url, "CoursePilot").await;
        let Refusal::Pick {
            drives, mounted, ..
        } = &refusal
        else {
            panic!("{refusal:?}");
        };
        assert!(!mounted);
        assert_eq!(drives, &["homes", "video"]);
        assert!(AppError::from(refusal)
            .to_string()
            .contains("没有放进任何一个文件夹"));
        prepare(&at(&url, "homes/CoursePilot"), "sync-v1/devices/")
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn the_top_level_lists_the_mounted_drives() {
        let (url, _store) = openlist().await;
        let mut drives = top_folders(&at(&url, "")).await.unwrap();
        drives.sort();
        let mut expected = vec!["百度网盘", "阿里云盘", "网盘", "别人的分享"];
        expected.sort();
        assert_eq!(drives, expected);
    }

    #[tokio::test]
    async fn an_address_without_webdav_mentions_the_dav_suffix() {
        let (url, _store) = openlist().await;
        let outside = url.replace("/dav/", "/nothing/");
        let message = top_folders(&at(&outside, ""))
            .await
            .unwrap_err()
            .to_string();
        assert!(message.contains("/dav/ 结尾"), "{message}");
    }
}
