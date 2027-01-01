//! 本机日志：后端的 `tracing`、界面报上来的错、panic 都落在这里，只存在这台设备上，不上传。
//!
//! 两份轮着写（`coursepilot.log`、`coursepilot.1.log`，各最多 512KB）。每条写之前过
//! [`redact::scrub`](super::redact::scrub)，装着课名、讲名、路径的字段整个不写。

use super::redact::scrub;
use std::collections::VecDeque;
use std::fmt::{self, Write as _};
use std::fs::{File, OpenOptions};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError, TryLockError};
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::layer::{Context, Layer, SubscriberExt as _};
use tracing_subscriber::util::SubscriberInitExt as _;

const FILE: &str = "coursepilot.log";
const OLDER: &str = "coursepilot.1.log";
/// 应用开着时在、正常退出时删。启动时还在，说明上一次没有正常退出。
const RUNNING: &str = "running";
const MAX_BYTES: u64 = 512 * 1024;
/// 知道日志放哪之前（数据库还没打开）先攒着，最多这么多条。
const MAX_PENDING: usize = 200;

/// 这些字段里是课名、讲名、文件位置，不写。
const PRIVATE_FIELDS: &[&str] = &[
    "title", "video", "concept", "path", "dir", "name", "file", "stem", "text", "question",
];

#[derive(Default)]
struct Sink {
    dir: Option<PathBuf>,
    file: Option<File>,
    size: u64,
    pending: VecDeque<String>,
    /// 上一条（不带时间）和它又出现了几次：一直失败的后台任务不把别的挤掉。
    last: String,
    repeats: u32,
}

static SINK: Mutex<Option<Sink>> = Mutex::new(None);

impl Sink {
    fn line(&mut self, line: &str) {
        if line == self.last {
            self.repeats += 1;
            return;
        }
        self.settle_repeats();
        self.last = line.to_string();
        self.put(line);
    }

    fn settle_repeats(&mut self) {
        if self.repeats > 0 {
            let note = format!("（上一条又出现了 {} 次）", self.repeats);
            self.repeats = 0;
            self.put(&note);
        }
    }

    fn put(&mut self, line: &str) {
        let stamped = format!(
            "{} {line}\n",
            chrono::Local::now().format("%Y-%m-%d %H:%M:%S")
        );
        if self.dir.is_none() {
            if self.pending.len() >= MAX_PENDING {
                self.pending.pop_front();
            }
            self.pending.push_back(stamped);
            return;
        }
        self.write(&stamped);
    }

    fn write(&mut self, stamped: &str) {
        if self.size > 0 && self.size + stamped.len() as u64 > MAX_BYTES {
            self.rotate();
        }
        let Some(file) = self.file.as_mut() else {
            return;
        };
        if file.write_all(stamped.as_bytes()).is_ok() {
            self.size += stamped.len() as u64;
        }
    }

    fn open(&mut self) {
        let Some(dir) = &self.dir else { return };
        self.file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join(FILE))
            .ok();
        self.size = self
            .file
            .as_ref()
            .and_then(|file| file.metadata().ok())
            .map_or(0, |meta| meta.len());
    }

    fn rotate(&mut self) {
        // Windows 上开着的文件改不了名，先关掉。
        self.file = None;
        if let Some(dir) = &self.dir {
            let _ = std::fs::rename(dir.join(FILE), dir.join(OLDER));
        }
        self.open();
    }

    fn attach(&mut self, dir: &Path) {
        if std::fs::create_dir_all(dir).is_err() {
            return;
        }
        self.dir = Some(dir.to_path_buf());
        self.open();
        for line in std::mem::take(&mut self.pending) {
            self.write(&line);
        }
    }
}

fn sink() -> MutexGuard<'static, Option<Sink>> {
    SINK.lock().unwrap_or_else(PoisonError::into_inner)
}

/// 记一条。`source` 是哪一块报的（模块名、命令名、「界面」）。
pub fn record(level: &str, source: &str, message: &str) {
    let line = format_line(level, source, message);
    sink().get_or_insert_with(Sink::default).line(&line);
}

fn format_line(level: &str, source: &str, message: &str) -> String {
    // 一条一行：换行收成「 ⏎ 」，读的时候好对上时间。
    let message = scrub(message);
    let message = message
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ⏎ ");
    format!("{level:<5} {source} {message}")
}

/// 日志放在哪。之前攒着的几条补写进去；上一次没有正常退出的话记一句。
pub fn attach(dir: &Path) {
    {
        let mut sink = sink();
        sink.get_or_insert_with(Sink::default).attach(dir);
    }
    // 手机上系统随时会收掉切到后台的应用，那不算出错。
    if cfg!(desktop) {
        let marker = dir.join(RUNNING);
        if marker.exists() {
            record("WARN", "app", "上一次没有正常退出（崩溃、强制退出或关机）");
        }
        let _ = std::fs::write(&marker, env!("CARGO_PKG_VERSION"));
    }
    record(
        "INFO",
        "app",
        &format!("启动 {}", env!("CARGO_PKG_VERSION")),
    );
}

/// 正常退出。
pub fn closed() {
    let mut sink = sink();
    let Some(sink) = sink.as_mut() else { return };
    sink.settle_repeats();
    if let Some(dir) = &sink.dir {
        let _ = std::fs::remove_file(dir.join(RUNNING));
    }
}

/// 日志文件夹（还没定下来就没有）。
pub fn directory() -> Option<PathBuf> {
    sink().as_ref().and_then(|sink| sink.dir.clone())
}

/// 最近的日志，从旧到新。两份接起来读，重复次数先落一下。
pub fn recent(max_lines: usize) -> Vec<String> {
    let mut guard = sink();
    let Some(sink) = guard.as_mut() else {
        return Vec::new();
    };
    sink.settle_repeats();
    // 落过次数之后同一条再来要重新写，不然次数对不上是哪一条。
    sink.last.clear();
    let Some(dir) = sink.dir.clone() else {
        return sink
            .pending
            .iter()
            .map(|line| line.trim_end().to_string())
            .collect();
    };
    drop(guard);
    let mut lines: Vec<String> = [OLDER, FILE]
        .iter()
        .filter_map(|name| std::fs::read(dir.join(name)).ok())
        .flat_map(|bytes| {
            String::from_utf8_lossy(&bytes)
                .lines()
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .collect();
    if lines.len() > max_lines {
        lines.drain(..lines.len() - max_lines);
    }
    lines
}

/// 自己的模块记 INFO 以上，依赖库只记 ERROR（它们的提醒多半和用户无关）。
fn wanted(target: &str, level: &Level) -> bool {
    if target.starts_with("course_ai") {
        *level <= Level::INFO
    } else {
        *level <= Level::ERROR
    }
}

struct FileLayer;

impl<S: Subscriber> Layer<S> for FileLayer {
    fn enabled(&self, metadata: &tracing::Metadata<'_>, _: Context<'_, S>) -> bool {
        wanted(metadata.target(), metadata.level())
    }

    fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
        let meta = event.metadata();
        let mut fields = Fields::default();
        event.record(&mut fields);
        let source = meta.target().trim_start_matches("course_ai_lib::");
        record(meta.level().as_str(), source, &fields.finish());
    }
}

/// 一条日志的正文和字段拼成一行。
#[derive(Default)]
struct Fields {
    message: String,
    rest: String,
}

impl Fields {
    fn add(&mut self, field: &Field, value: fmt::Arguments<'_>) {
        if field.name() == "message" {
            let _ = write!(self.message, "{value}");
        } else if PRIVATE_FIELDS.contains(&field.name()) {
            // 有这一项，但里面是用户的东西。
        } else {
            let _ = write!(self.rest, " {}={value}", field.name());
        }
    }

    fn finish(self) -> String {
        self.message + &self.rest
    }
}

impl Visit for Fields {
    fn record_str(&mut self, field: &Field, value: &str) {
        self.add(field, format_args!("{value}"));
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        self.add(field, format_args!("{value:?}"));
    }
}

/// 装上日志：要在别的事之前，不然最早几条（代理、恢复备份）记不下来。
pub fn install() {
    let registry = tracing_subscriber::registry().with(FileLayer);
    let _ = registry.try_init();
    install_panic_hook();
}

/// panic 也记下来：正式版没有控制台，不记的话用户那边只有「闪退了」三个字。
fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let message = info
            .payload()
            .downcast_ref::<&str>()
            .map(|text| text.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "没有说明".into());
        let place = info
            .location()
            .map(|place| format!("{}:{}", source_file(place.file()), place.line()))
            .unwrap_or_default();
        let line = format_line("PANIC", &place, &message);
        // 正写着日志时 panic 的，锁还在自己手里，等它就卡死了。
        let mut guard = match SINK.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => return previous(info),
        };
        guard.get_or_insert_with(Sink::default).line(&line);
        drop(guard);
        previous(info);
    }));
}

/// 编译机上的路径只留有用的一截：依赖库从库名写起。
fn source_file(path: &str) -> String {
    let path = path.replace('\\', "/");
    match path
        .split_once("/registry/src/")
        .and_then(|(_, rest)| rest.split_once('/'))
    {
        Some((_, rest)) => rest.to_string(),
        None => path,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn read(dir: &Path, name: &str) -> String {
        std::fs::read_to_string(dir.join(name)).unwrap_or_default()
    }

    #[test]
    fn lines_before_the_folder_is_known_are_kept() {
        let dir = tempdir().unwrap();
        let mut sink = Sink::default();
        sink.line("WARN  net_proxy 读代理设置失败");
        sink.attach(dir.path());
        sink.line("INFO  app 启动");
        let log = read(dir.path(), FILE);
        let lines: Vec<&str> = log.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].ends_with("WARN  net_proxy 读代理设置失败"));
        assert!(lines[1].ends_with("INFO  app 启动"));
    }

    #[test]
    fn a_line_that_keeps_coming_back_is_counted() {
        let dir = tempdir().unwrap();
        let mut sink = Sink::default();
        sink.attach(dir.path());
        for _ in 0..5 {
            sink.line("WARN  sync 连不上");
        }
        sink.line("INFO  sync 好了");
        let log = read(dir.path(), FILE);
        assert_eq!(log.lines().count(), 3);
        assert!(log.contains("（上一条又出现了 4 次）"));
    }

    #[test]
    fn the_file_is_rotated_and_never_grows_past_two() {
        let dir = tempdir().unwrap();
        let mut sink = Sink::default();
        sink.attach(dir.path());
        for index in 0..3_000 {
            sink.line(&format!("INFO  test {index} {}", "字".repeat(200)));
        }
        let sizes: Vec<u64> = [FILE, OLDER]
            .iter()
            .map(|name| std::fs::metadata(dir.path().join(name)).unwrap().len())
            .collect();
        assert!(
            sizes.iter().all(|size| *size > 0 && *size <= MAX_BYTES),
            "{sizes:?}"
        );
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
        assert!(read(dir.path(), FILE).contains("test 2999"));
    }

    #[test]
    fn fields_holding_names_are_left_out() {
        use std::sync::{Arc, Mutex as StdMutex};
        // 同一套拼法，写进内存里看。
        struct Probe(Arc<StdMutex<Vec<String>>>);
        impl<S: Subscriber> Layer<S> for Probe {
            fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
                let mut fields = Fields::default();
                event.record(&mut fields);
                self.0.lock().unwrap().push(fields.finish());
            }
        }
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let subscriber = tracing_subscriber::registry().with(Probe(seen.clone()));
        tracing::subscriber::with_default(subscriber, || {
            let title = "高数 第一讲";
            tracing::warn!(video = %title, attempt = 2, error = %"超时", "知识点抽取失败");
        });
        assert_eq!(
            seen.lock().unwrap().as_slice(),
            ["知识点抽取失败 attempt=2 error=超时"]
        );
    }

    #[test]
    fn only_our_own_notes_and_other_peoples_errors() {
        assert!(wanted("course_ai_lib::pipeline", &Level::INFO));
        assert!(!wanted("course_ai_lib::pipeline", &Level::DEBUG));
        assert!(wanted("hyper::client", &Level::ERROR));
        assert!(!wanted("sqlx::query", &Level::WARN));
    }

    #[test]
    fn messages_become_one_scrubbed_line() {
        assert_eq!(
            format_line("ERROR", "cmd_x", "第一行\n\n  第二行 sk-abcdef123 "),
            "ERROR cmd_x 第一行 ⏎ 第二行 ‹隐去›"
        );
    }

    #[test]
    fn panic_places_are_short() {
        assert_eq!(
            source_file("/Users/runner/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/image-0.25.6/src/lib.rs"),
            "image-0.25.6/src/lib.rs"
        );
        assert_eq!(source_file(r"src\pipeline\mod.rs"), "src/pipeline/mod.rs");
    }
}
