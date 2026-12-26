//! Python 运行环境：Pyodide（CPython 编成 WebAssembly，MPL-2.0）。
//!
//! 不进安装包：第一次跑 Python 时问一句再下（约 6.5MB），放在模型存放目录的 `code/` 下，
//! 换存放位置时跟着搬。下的是官方 npm 包，国内走 npmmirror 的同一份，按 SHA-256 核对，
//! 只解出用得到的几个文件。

use std::io::Read;
use std::path::{Path, PathBuf};

use crate::error::{AppError, AppResult};
use crate::pipeline::local_asr::ModelFile;

/// 模型存放目录下的子目录（`model_store::MODEL_SUBDIRS`）。
pub const SUBDIR: &str = "code";
/// Pyodide 的版本：头三位跟着 Python 走（3.14）。
pub const VERSION: &str = "314.0.8";
pub const PYTHON_VERSION: &str = "3.14";
pub const DISPLAY_NAME: &str = "Python 运行环境";
const DIR: &str = "pyodide-314.0.8";

/// npm 包。国内镜像在前、官方源兜底，两边给的是同一份（哈希对得上才用）。
pub static ARCHIVE: ModelFile = ModelFile {
    path: "pyodide-314.0.8.tgz",
    sha256: "9a52704e0ae5b07aaacb8e4fed9f1658e8024694a078695ea45ac79dee4cefcb",
    size: 6_487_361,
    urls: &[
        "https://registry.npmmirror.com/pyodide/-/pyodide-314.0.8.tgz",
        "https://registry.npmjs.org/pyodide/-/pyodide-314.0.8.tgz",
    ],
};

/// 用得到的文件和它们的类型。`pyodide.js` 是入口，别的由它去要。
const FILES: [(&str, &str); 5] = [
    ("pyodide.js", "text/javascript; charset=utf-8"),
    ("pyodide.asm.mjs", "text/javascript; charset=utf-8"),
    ("pyodide.asm.wasm", "application/wasm"),
    ("python_stdlib.zip", "application/zip"),
    ("pyodide-lock.json", "application/json"),
];

/// 跑代码的窗口能要哪些文件：只有上面这几个，路径里带斜杠的一概不认。
pub(super) fn served_file(name: &str) -> Option<(&'static str, &'static str)> {
    FILES.iter().copied().find(|(file, _)| *file == name)
}

pub fn dir(models_root: &Path) -> PathBuf {
    models_root.join(SUBDIR).join(DIR)
}

pub fn archive_path(models_root: &Path) -> PathBuf {
    models_root.join(SUBDIR).join(ARCHIVE.path)
}

pub fn is_installed(models_root: &Path) -> bool {
    let dir = dir(models_root);
    FILES.iter().all(|(name, _)| dir.join(name).is_file())
}

/// 占了多少地方（连同下了一半的包）。
pub fn size_on_disk(models_root: &Path) -> u64 {
    fn size(path: &Path) -> u64 {
        std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
    }
    let dir = dir(models_root);
    let installed: u64 = FILES.iter().map(|(name, _)| size(&dir.join(name))).sum();
    installed + size(&archive_path(models_root)) + size(&part_path(models_root))
}

fn part_path(models_root: &Path) -> PathBuf {
    let mut part = archive_path(models_root).into_os_string();
    part.push(".part");
    PathBuf::from(part)
}

/// 删掉装好的和下了一半的。目录里只有我们自己解出来的文件。
pub fn remove(models_root: &Path) -> AppResult<()> {
    let dir = dir(models_root);
    if dir.exists() {
        std::fs::remove_dir_all(&dir)?;
    }
    for file in [archive_path(models_root), part_path(models_root)] {
        if file.exists() {
            std::fs::remove_file(file)?;
        }
    }
    Ok(())
}

/// 下载并装好（已经装了就什么都不做）。`progress` 收已经下了多少字节。
pub async fn install(models_root: &Path, progress: impl Fn(u64)) -> AppResult<()> {
    use crate::commands::whisper::{download_client, download_files, DOWNLOAD_STALL_TIMEOUT};
    if is_installed(models_root) {
        return Ok(());
    }
    let client = download_client(DOWNLOAD_STALL_TIMEOUT)?;
    let archive = archive_path(models_root);
    if !archive.is_file() {
        download_files(&client, DISPLAY_NAME, vec![(archive, &ARCHIVE)], progress).await?;
    }
    let root = models_root.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let done = unpack(&root);
        if done.is_err() {
            // 包是坏的就别留着，下次重新下。
            let _ = std::fs::remove_file(archive_path(&root));
        }
        done
    })
    .await
    .map_err(|error| AppError::Other(error.to_string()))?
}

/// 从下好的包里解出用得到的文件，都写全了才换成正式目录，然后删掉包。
pub fn unpack(models_root: &Path) -> AppResult<()> {
    let archive = archive_path(models_root);
    let target = dir(models_root);
    let staging = target.with_extension("part");
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging)?;
    let found = extract(std::fs::File::open(&archive)?, &staging)?;
    if found != FILES.len() {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::Other(format!(
            "{DISPLAY_NAME}的安装包里少了文件（{found} / {}）",
            FILES.len()
        )));
    }
    let _ = std::fs::remove_dir_all(&target);
    std::fs::rename(&staging, &target)?;
    let _ = std::fs::remove_file(&archive);
    Ok(())
}

/// npm 包是 gzip 压的 tar，东西都在 `package/` 下。只写认得的名字，别的跳过。
fn extract(archive: impl Read, into: &Path) -> AppResult<usize> {
    let mut found = 0;
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(archive));
    for entry in tar.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        let Some(name) = path
            .strip_prefix("package")
            .ok()
            .and_then(Path::to_str)
            .and_then(served_file)
            .map(|(name, _)| name)
        else {
            continue;
        };
        let mut file = std::fs::File::create(into.join(name))?;
        std::io::copy(&mut entry, &mut file)?;
        found += 1;
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn package(names: &[&str]) -> Vec<u8> {
        let mut tar = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::fast(),
        ));
        for name in names {
            let body = format!("body of {name}");
            let mut header = tar::Header::new_gnu();
            header.set_size(body.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            tar.append_data(&mut header, name, body.as_bytes()).unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap()
    }

    #[test]
    fn unpacks_only_the_files_it_knows() {
        let root = tempfile::tempdir().unwrap();
        let mut names: Vec<String> = FILES
            .iter()
            .map(|(name, _)| format!("package/{name}"))
            .collect();
        names.push("package/console.html".into());
        names.push("package/sub/pyodide.js".into());
        let names: Vec<&str> = names.iter().map(String::as_str).collect();
        std::fs::create_dir_all(root.path().join(SUBDIR)).unwrap();
        std::fs::write(archive_path(root.path()), package(&names)).unwrap();
        assert!(!is_installed(root.path()));
        unpack(root.path()).unwrap();
        assert!(is_installed(root.path()));
        assert!(!archive_path(root.path()).exists());
        let mut left: Vec<String> = std::fs::read_dir(dir(root.path()))
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        left.sort();
        let mut want: Vec<&str> = FILES.iter().map(|(name, _)| *name).collect();
        want.sort_unstable();
        assert_eq!(left, want);
        assert!(size_on_disk(root.path()) > 0);
        remove(root.path()).unwrap();
        assert!(!is_installed(root.path()));
        assert_eq!(size_on_disk(root.path()), 0);
    }

    #[test]
    fn a_package_with_missing_files_is_not_installed() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join(SUBDIR)).unwrap();
        std::fs::write(archive_path(root.path()), package(&["package/pyodide.js"])).unwrap();
        assert!(unpack(root.path()).is_err());
        assert!(!is_installed(root.path()));
    }

    #[test]
    fn serves_no_other_paths() {
        assert!(served_file("pyodide.js").is_some());
        for path in [
            "",
            "../courseai.db",
            "/etc/passwd",
            "sub/pyodide.js",
            "pyodide.js/",
        ] {
            assert!(served_file(path).is_none(), "{path}");
        }
    }

    #[test]
    fn the_download_is_pinned() {
        assert_eq!(ARCHIVE.sha256.len(), 64);
        assert!(ARCHIVE.path.contains(VERSION) && DIR.contains(VERSION));
        for url in ARCHIVE.urls {
            assert!(url.starts_with("https://") && url.ends_with(ARCHIVE.path));
        }
    }
}
