//! numpy、pandas、matplotlib：Pyodide 编好的那一套，用到哪个下哪个。
//!
//! 和 Python 环境分开放（`code/packages-<版本>/`），删 Python 时一起删。版本和哈希照
//! 那一版 Pyodide 的 `pyodide-lock.json` 钉死。文件只有 Pyodide 自己的发布地址（jsDelivr）上有，
//! 国内的 npm、PyPI 镜像都没有这一份；几个地址是 jsDelivr 的不同线路，内容对得上哈希才收。

use std::path::{Path, PathBuf};

use super::python;
use crate::error::AppResult;
use crate::pipeline::local_asr::ModelFile;

const DIR: &str = "packages-314.0.8";

macro_rules! wheel {
    ($path:literal, $sha256:literal, $size:literal) => {
        ModelFile {
            path: $path,
            sha256: $sha256,
            size: $size,
            urls: &[
                concat!("https://cdn.jsdelivr.net/pyodide/v314.0.8/full/", $path),
                concat!("https://fastly.jsdelivr.net/pyodide/v314.0.8/full/", $path),
                concat!("https://gcore.jsdelivr.net/pyodide/v314.0.8/full/", $path),
            ],
        }
    };
}

/// 一个能用的包。
#[derive(Debug)]
pub struct Package {
    /// 代码里 `import` 的名字，也是界面上写的名字。
    pub name: &'static str,
    pub version: &'static str,
    /// 它要用到的别的包（在 [`PACKAGES`] 里排在它前面）。
    needs: &'static [&'static str],
    /// 它自己和只有它用的那些；几个包都要的重复写着，下的时候只下一份。
    files: &'static [&'static ModelFile],
}

static DATEUTIL: ModelFile = wheel!(
    "python_dateutil-2.9.0.post0-py2.py3-none-any.whl",
    "9b13365edf9c188f570baf9c540bbb3029ada2a2dacb9694b3659941693ee9e5",
    229_892
);
static PYTZ: ModelFile = wheel!(
    "pytz-2026.1.post1-py2.py3-none-any.whl",
    "b8249d6450146e0b61e6d710dc02ebb35a904796c4c2f97fe87d4ac5872db36a",
    510_489
);
static SIX: ModelFile = wheel!(
    "six-1.17.0-py2.py3-none-any.whl",
    "228c50f73aa7addf2c2ccf2979c256802a59ab69cad8152b31b9443cc8140f42",
    11_050
);

pub static PACKAGES: [Package; 3] = [
    Package {
        name: "numpy",
        version: "2.4.6",
        needs: &[],
        files: &[&wheel!(
            "numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl",
            "a292c1f5d7d8a2208cd5e94fc467604c131cabcd2fc14fed6eefde121e7fabdf",
            2_960_568
        )],
    },
    Package {
        name: "pandas",
        version: "3.0.2",
        needs: &["numpy"],
        files: &[
            &wheel!(
                "pandas-3.0.2-cp314-cp314-pyemscripten_2026_0_wasm32.whl",
                "45ff57772cc2f366a8582c7d3097cc4e6676342ecd5a3c08184a43462d5a02ae",
                4_177_749
            ),
            &DATEUTIL,
            &PYTZ,
            &SIX,
        ],
    },
    Package {
        name: "matplotlib",
        version: "3.10.8",
        needs: &["numpy"],
        files: &[
            &wheel!(
                "matplotlib-3.10.8-cp314-cp314-pyemscripten_2026_0_wasm32.whl",
                "722857932f8f62eac64f8439af15c94d427f9fb945f9590cd242805c983d2d54",
                6_982_033
            ),
            &wheel!(
                "contourpy-1.3.3-cp314-cp314-pyemscripten_2026_0_wasm32.whl",
                "0ac15ebf9f820d2d1c3526388aa2818b631cb6c4aae1682efd6b4cc12c1f302c",
                118_874
            ),
            &wheel!(
                "cycler-0.12.1-py3-none-any.whl",
                "8ee450085f15b47f78b034d60059af6a3649e98fa5dde073363437742cc0b4ea",
                8_321
            ),
            &wheel!(
                "fonttools-4.62.1-py3-none-any.whl",
                "0d1516e073fd0a8d8e6d9af46417b6a26209a42518024a18f7085e72d2599605",
                1_152_647
            ),
            &wheel!(
                "kiwisolver-1.5.0-cp314-cp314-pyemscripten_2026_0_wasm32.whl",
                "47781998156721147c128a3c74547d5703e0e3cc454d8203e629339368308a93",
                36_616
            ),
            &wheel!(
                "packaging-26.1-py3-none-any.whl",
                "565acbbea54da30348b6d68b6a54373e6f777987db9f1db6966b4b3a5060d303",
                95_852
            ),
            &wheel!(
                "pillow-12.2.0-cp314-cp314-pyemscripten_2026_0_wasm32.whl",
                "e29838b7a756e4ee0f27a9cfa9a387ee0dfa2e9dd44be2dd595130b9f9d93ac3",
                1_037_806
            ),
            &wheel!(
                "pyparsing-3.3.2-py3-none-any.whl",
                "f0dd8225b5f8e945980b400bd465b4b90cb0498a2eede0d9dbea98372f6110c5",
                122_781
            ),
            &DATEUTIL,
            &PYTZ,
            &SIX,
        ],
    },
];

pub fn dir(models_root: &Path) -> PathBuf {
    models_root.join(python::SUBDIR).join(DIR)
}

/// 点了名的几个连同它们要用到的，照 [`PACKAGES`] 的先后。不认识的名字不管。
fn with_needs(names: &[&str]) -> Vec<&'static Package> {
    let wanted = |package: &Package| {
        names.contains(&package.name)
            || PACKAGES
                .iter()
                .any(|other| names.contains(&other.name) && other.needs.contains(&package.name))
    };
    PACKAGES.iter().filter(|package| wanted(package)).collect()
}

fn files(packages: &[&'static Package]) -> Vec<&'static ModelFile> {
    let mut files: Vec<&'static ModelFile> = Vec::new();
    for file in packages.iter().flat_map(|package| package.files) {
        if !files.iter().any(|one| one.path == file.path) {
            files.push(file);
        }
    }
    files
}

fn has(models_root: &Path, package: &Package) -> bool {
    let dir = dir(models_root);
    package
        .files
        .iter()
        .all(|file| dir.join(file.path).is_file())
}

/// 这段代码 `import` 了哪几个包（连同它们要用到的）。只看写法，不真的解析：
/// 注释不算；写在字符串里的认错了，也只是多问一句要不要下。
pub fn imported(code: &str) -> Vec<&'static Package> {
    let mut names = Vec::new();
    for statement in code
        .lines()
        .flat_map(|line| line.split('#').next().unwrap_or_default().split(';'))
    {
        let mut words = statement.split_whitespace();
        let modules = match words.next() {
            Some("import") => statement
                .trim_start()
                .strip_prefix("import")
                .unwrap_or_default(),
            Some("from") => words.next().unwrap_or_default(),
            _ => continue,
        };
        for module in modules.split(',') {
            names.extend(
                module
                    .split_whitespace()
                    .next()
                    .and_then(|path| path.split('.').next()),
            );
        }
    }
    with_needs(&names)
}

/// 装齐了的。
pub fn installed(models_root: &Path) -> Vec<&'static Package> {
    PACKAGES
        .iter()
        .filter(|package| {
            with_needs(&[package.name])
                .iter()
                .all(|one| has(models_root, one))
        })
        .collect()
}

/// 还要下的（连同要用到的）和一共多少字节。
pub fn missing(models_root: &Path, names: &[&str]) -> (Vec<&'static str>, u64) {
    let lacking: Vec<&'static Package> = with_needs(names)
        .into_iter()
        .filter(|package| !has(models_root, package))
        .collect();
    let size = to_download(models_root, &lacking)
        .iter()
        .map(|file| file.size)
        .sum();
    (lacking.iter().map(|package| package.name).collect(), size)
}

fn to_download(models_root: &Path, packages: &[&'static Package]) -> Vec<&'static ModelFile> {
    let dir = dir(models_root);
    files(packages)
        .into_iter()
        .filter(|file| !dir.join(file.path).is_file())
        .collect()
}

/// 下好这几个（装过的跳过）。`progress` 收这一次已经下了多少字节。
pub async fn install(models_root: &Path, names: &[&str], progress: impl Fn(u64)) -> AppResult<()> {
    use crate::commands::whisper::{download_client, download_files, DOWNLOAD_STALL_TIMEOUT};
    let files = to_download(models_root, &with_needs(names));
    if files.is_empty() {
        return Ok(());
    }
    let dir = dir(models_root);
    let files = files
        .into_iter()
        .map(|file| (dir.join(file.path), file))
        .collect();
    let client = download_client(DOWNLOAD_STALL_TIMEOUT)?;
    download_files(&client, &names.join("、"), files, progress).await
}

/// 占了多少地方（连同下了一半的）。
pub fn size_on_disk(models_root: &Path) -> u64 {
    std::fs::read_dir(dir(models_root))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.metadata().ok())
        .map(|meta| meta.len())
        .sum()
}

pub fn remove(models_root: &Path) -> AppResult<()> {
    let dir = dir(models_root);
    if dir.exists() {
        std::fs::remove_dir_all(dir)?;
    }
    Ok(())
}

/// 跑代码的窗口能要哪些文件：只有上面这些，按名字一字不差地认。
pub(super) fn served_file(name: &str) -> Option<&'static str> {
    PACKAGES
        .iter()
        .flat_map(|package| package.files)
        .map(|file| file.path)
        .find(|path| *path == name)
}

/// 电脑自带的中文字体，画图用（matplotlib 自己的字体没有中文）。一样都没有就不管，图上的中文是方框。
pub(super) fn chinese_font() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    let candidates = [
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "/System/Library/Fonts/STHeiti Light.ttc",
        "/System/Library/Fonts/STHeiti Medium.ttc",
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/Supplemental/Songti.ttc",
        "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    ]
    .map(PathBuf::from);
    #[cfg(windows)]
    let candidates = {
        let fonts =
            PathBuf::from(std::env::var_os("WINDIR").unwrap_or("C:\\Windows".into())).join("Fonts");
        [
            "msyh.ttc",
            "msyh.ttf",
            "simhei.ttf",
            "Deng.ttf",
            "simsun.ttc",
            "msjh.ttc",
        ]
        .map(|name| fonts.join(name))
    };
    #[cfg(not(any(target_os = "macos", windows)))]
    let candidates = [
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
        "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    ]
    .map(PathBuf::from);
    candidates.into_iter().find(|path| path.is_file())
}

/// 这台电脑上有没有找到中文字体（自检用）。
pub fn has_chinese_font() -> bool {
    chinese_font().is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(code: &str) -> Vec<&'static str> {
        imported(code).iter().map(|package| package.name).collect()
    }

    #[test]
    fn finds_what_the_code_imports() {
        assert_eq!(names("import numpy as np"), ["numpy"]);
        assert_eq!(names("import os, pandas as pd"), ["numpy", "pandas"]);
        assert_eq!(
            names("def f():\n    from matplotlib import pyplot as plt"),
            ["numpy", "matplotlib"]
        );
        assert_eq!(
            names("import matplotlib.pyplot as plt; import pandas"),
            ["numpy", "pandas", "matplotlib"]
        );
        assert_eq!(names("from numpy.linalg import inv"), ["numpy"]);
        for code in [
            "",
            "import os",
            "# import numpy",
            "x = 1  # import numpy",
            "import numpydoc",
            "important = 'numpy'",
            "from . import numpy",
            "import",
        ] {
            assert!(names(code).is_empty(), "{code}");
        }
    }

    #[test]
    fn asks_for_the_missing_files_only() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let (all, size) = missing(root, &["pandas"]);
        assert_eq!(all, ["numpy", "pandas"]);
        assert_eq!(size, 2_960_568 + 4_177_749 + 229_892 + 510_489 + 11_050);
        assert!(installed(root).is_empty());

        std::fs::create_dir_all(dir(root)).unwrap();
        for file in files(&with_needs(&["pandas"])) {
            std::fs::write(dir(root).join(file.path), "x").unwrap();
        }
        assert_eq!(missing(root, &["pandas"]), (vec![], 0));
        let ready: Vec<_> = installed(root).iter().map(|package| package.name).collect();
        assert_eq!(ready, ["numpy", "pandas"]);
        // 几个包都要的那几份已经有了，不再算。
        let (more, size) = missing(root, &["matplotlib"]);
        assert_eq!(more, ["matplotlib"]);
        let own: u64 = PACKAGES[2].files.iter().map(|file| file.size).sum();
        assert_eq!(size, own - 229_892 - 510_489 - 11_050);
        // numpy 没了，靠它的也不算装好。
        std::fs::remove_file(dir(root).join(PACKAGES[0].files[0].path)).unwrap();
        assert!(installed(root).is_empty());
        assert!(size_on_disk(root) > 0);
        remove(root).unwrap();
        assert_eq!(size_on_disk(root), 0);
        assert_eq!(missing(root, &["os"]), (vec![], 0));
    }

    #[test]
    fn the_downloads_are_pinned() {
        assert!(DIR.contains(python::VERSION));
        for package in &PACKAGES {
            assert!(package.files[0]
                .path
                .starts_with(&format!("{}-{}-", package.name, package.version)));
            for file in package.files {
                assert_eq!(file.sha256.len(), 64);
                for url in file.urls {
                    assert!(
                        url.contains(".jsdelivr.net/pyodide/v") && url.contains(python::VERSION)
                    );
                    assert!(url.starts_with("https://") && url.ends_with(file.path));
                }
            }
        }
    }

    #[test]
    fn serves_no_other_paths() {
        assert!(served_file(PACKAGES[0].files[0].path).is_some());
        for path in [
            "",
            "numpy",
            "../courseai.db",
            "sub/numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl",
        ] {
            assert!(served_file(path).is_none(), "{path}");
        }
    }
}
