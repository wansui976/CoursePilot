//! 「跟着敲」：在本机跑课上的代码。
//!
//! 代码来自课件识别和 AI，一律当不可信代码处理，所以不在主界面里跑，跑在一个**隐藏的独立窗口**里：
//!
//! - 窗口开的是自己的协议 `coderun:`，页面、几个 Worker、SQLite 和 Python 环境的文件都由 [`register`] 的处理函数给，
//!   别的窗口要不到；用户的代码只在 Worker 里跑，Worker 里没有 DOM，也没有 Tauri 注入的对象和口令。
//! - 命令一律拒绝：能力文件（capabilities）只给 `main`，插件命令本来就调不了；但应用自己的命令
//!   Tauri 默认**对所有窗口开放**，要靠 [`guard`] 按窗口挡下来。
//! - 不能联网：每个应答都带 [`CSP`]，`connect-src` 只有它自己的协议。
//! - 限时、限输出：页面到点就掐掉 Worker；页面自己卡死时后端把整个窗口关掉（[`GRACE`]）。
//!
//! 输出经 `POST /report` 一条条报回来（同一个协议），不走 Tauri 的命令通道。
//! `examples/code_runner_check.rs` 在真窗口里把上面几条挨个试一遍，CI 在 macOS、Windows 上跑它。

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::ipc::Invoke;
use tauri::{AppHandle, Manager, Runtime};
use tokio::sync::{mpsc, watch, Notify};

use crate::error::{AppError, AppResult};

pub mod packages;
pub mod python;

/// 跑代码的窗口的标签：每开一次换一个号（`code-runner-3`）。关窗口不是马上的事，
/// 卡死的那个还没关干净，就能另开一个。能力文件里没有它们。
const LABEL_PREFIX: &str = "code-runner-";
pub const SCHEME: &str = "coderun";
/// 主界面的窗口：只有它能调命令。
const MAIN_LABEL: &str = "main";

/// 电脑上才有独立窗口；手机上 Tauri 的第二个窗口是另一个界面，不能藏起来。
pub const SUPPORTED: bool = cfg!(desktop);

/// 只放行跑代码要的：自己协议里的脚本、用户代码做成的 blob、WebAssembly、`eval`。
/// 这里本来就是跑任意代码的地方，要挡住的是联网——`connect-src` 只有自己。
const CSP: &str = "default-src 'none'; \
     script-src 'self' blob: 'wasm-unsafe-eval' 'unsafe-eval'; \
     worker-src 'self' blob:; connect-src 'self'; \
     base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// 一次运行最多留多少输出，再多就停。
pub const MAX_CHARS: usize = 200_000;
pub const MAX_LINES: usize = 2_000;
/// 一次运行最多交出几张图，每张图的 PNG 最多多大。
pub const MAX_IMAGES: usize = 20;
const MAX_IMAGE_BYTES: usize = 6 * 1024 * 1024;
/// 默认跑多久（毫秒）；用户可以选再跑久一点。
pub const DEFAULT_LIMIT_MS: u64 = 10_000;
pub const MAX_LIMIT_MS: u64 = 120_000;
/// 一段代码最多多长。
const MAX_CODE_CHARS: usize = 200_000;
/// 等页面起来、等 Python 环境和用到的包装进内存最多多久。
const BOOT_TIMEOUT: Duration = Duration::from_secs(60);
/// 到点以后再等页面这么久；还没动静就是页面自己卡死了，把窗口整个关掉。
const GRACE: Duration = Duration::from_secs(5);
/// 后台要跑的让开几次就算了。
const QUIET_TRIES: usize = 600;
/// 这么久没再跑就把窗口关掉，还内存。
const IDLE: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum CodeLang {
    Js,
    Python,
    Sql,
}

/// 一段输出：`err` 是写到标准错误的（`console.error`、Python 的警告）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CodeChunk {
    pub err: bool,
    pub text: String,
}

/// 一句查询的结果，或者 pandas 的一张表。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CodeTable {
    pub columns: Vec<String>,
    /// 一格一格的字；空值（NULL）是 `null`。
    pub rows: Vec<Vec<Option<String>>>,
    /// 后面还有，没列完。
    pub more: bool,
}

/// 画出来的一张图（matplotlib）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CodeImage {
    /// PNG。
    pub data_base64: String,
    pub width: u32,
    pub height: u32,
}

impl CodeImage {
    /// 页面报上来的东西不信它的话：不是 PNG、太大的不要，宽高从文件头里读。
    fn from_report(data_base64: String) -> Option<Self> {
        if data_base64.len() > MAX_IMAGE_BYTES / 3 * 4 + 4 {
            return None;
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&data_base64)
            .ok()?;
        let head = bytes.get(..24)?;
        if !head.starts_with(b"\x89PNG\r\n\x1a\n") || &head[12..16] != b"IHDR" {
            return None;
        }
        let number = |at: usize| u32::from_be_bytes(head[at..at + 4].try_into().expect("4 bytes"));
        Some(Self {
            data_base64,
            width: number(16),
            height: number(20),
        })
    }
}

/// 编程题的一条测试，两种写法选一种：算一个式子（`call`），或者给一段输入、看打印了什么（`input`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CodeTest {
    /// 「bubble([3, 1, 2])」。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub call: Option<String>,
    /// 一行行交进去的输入（只有 Python）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub input: Option<String>,
    /// `call` 应该等于的值，写成这种语言的式子；`input` 时是应该打印的全部内容。
    pub expect: String,
}

/// 跑完再对一遍：编程题判分、出题时验题。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CodeCheck {
    pub tests: Vec<CodeTest>,
    /// SQL：先建好的表和数据。
    pub setup: String,
    /// SQL：参考写法，和它查出来的比。别的语言不看。
    pub solution: String,
}

impl CodeCheck {
    /// 跑到底会报回来几条结果：SQL 只有「查得对不对」这一条。
    pub fn count(&self, lang: CodeLang) -> usize {
        if lang == CodeLang::Sql {
            1
        } else {
            self.tests.len()
        }
    }
}

/// 一条测试的结果，按 [`CodeCheck::tests`] 的先后一条条报。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CodeCheckResult {
    pub ok: bool,
    /// 实际得到的（打印内容、或者值的写法）；报错了就没有。
    #[serde(default)]
    pub got: Option<String>,
    /// 这一条报的错，一行。
    #[serde(default)]
    pub error: Option<String>,
    /// 错在代码的第几行；不知道就没有。
    #[serde(default)]
    pub line: Option<u32>,
    /// SQL：应该查出来的，没对上才给。
    #[serde(default)]
    pub want: Option<CodeTable>,
}

/// 跑着的时候一样样送出来的东西。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodeOutput {
    Chunks(Vec<CodeChunk>),
    Table(CodeTable),
    Image(CodeImage),
    Check(CodeCheckResult),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum CodeStatus {
    /// 跑完了，没出错。
    Ok,
    /// 代码出错。
    Error,
    /// 到点还没跑完，停了。
    Timeout,
    /// 用户点了停，或者又跑了别的。
    Stopped,
    /// 输出太多，停了。
    Full,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CodeResult {
    pub status: CodeStatus,
    /// 报错的原文（Python 是整段 Traceback）。
    pub error: Option<String>,
    /// 出错在第几行（从 1 数）；不知道就没有。
    pub line: Option<u32>,
    /// Python 缺哪个模块（`import` 的顶层名字）；SQL 缺哪张表。
    pub missing: Option<String>,
    /// SQL：这几张表是照前面几段（[`CodeRequest::before`]）先建好的。
    pub prepared: Vec<String>,
    /// 跑了多久（毫秒，不算装环境的时间）。
    pub ms: u64,
}

impl CodeResult {
    /// 没有等到页面报结果、由后端收的尾。
    fn ended(status: CodeStatus, ms: u64) -> Self {
        Self {
            status,
            error: None,
            line: None,
            missing: None,
            prepared: Vec::new(),
            ms,
        }
    }
}

#[derive(Debug, Clone)]
pub struct CodeRequest {
    pub lang: CodeLang,
    pub code: String,
    pub stdin: String,
    /// SQL：同一处前面的几段。这段用到它们建的表，就先照着建好。
    pub before: Vec<String>,
    /// 跑完再对一遍测试（编程题）。
    pub check: Option<CodeCheck>,
    pub limit_ms: u64,
}

/// 页面报上来的一件事。
#[derive(Debug, PartialEq, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Event {
    /// 页面起来了（id 是 0）。
    Hello,
    /// 环境装好，代码开始跑。
    Start,
    Out {
        items: Vec<(String, String)>,
    },
    /// 一张结果表（SQL 的查询、pandas 的表）。
    Table(CodeTable),
    /// 一张图：PNG 的 base64（matplotlib）。
    Image {
        png: String,
    },
    /// 一条测试的结果（编程题）。
    Check(CodeCheckResult),
    End {
        status: CodeStatus,
        #[serde(default)]
        error: Option<String>,
        #[serde(default)]
        line: u32,
        #[serde(default)]
        missing: Option<String>,
        #[serde(default)]
        prepared: Vec<String>,
        #[serde(default)]
        ms: u64,
    },
}

#[derive(Debug, Deserialize)]
struct Report {
    id: u64,
    #[serde(flatten)]
    event: Event,
}

/// 最近一次要跑的：再点一次「运行」就叫停它，换成新的。
struct Current {
    run_id: String,
    id: u64,
    stop: watch::Sender<bool>,
}

struct Active {
    id: u64,
    events: mpsc::UnboundedSender<Event>,
}

struct Page {
    label: String,
    /// 页面报过「起来了」。
    ready: bool,
}

/// 挂在应用上的状态。一次只跑一段。
#[derive(Default)]
pub struct CodeRunner {
    next_id: AtomicU64,
    active: Mutex<Option<Active>>,
    /// 现在用的窗口；关掉就没有了。
    page: Mutex<Option<Page>>,
    next_window: AtomicU64,
    page_woke: Notify,
    current: Mutex<Option<Current>>,
    /// 排队：后一段先叫停前一段，等它收完尾再上。
    turn: tokio::sync::Mutex<()>,
    /// Python 环境和几个包装在哪个模型存放目录下；这次不跑 Python 就没有。
    python_root: Mutex<Option<PathBuf>>,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl CodeRunner {
    /// 现在用的那个窗口的标签（自检要进它的页面里试）。
    pub fn window_label(&self) -> Option<String> {
        lock(&self.page).as_ref().map(|page| page.label.clone())
    }

    /// 发一个号，换掉（叫停）原来那段。
    fn issue(&self, current: &mut Option<Current>, run_id: &str) -> Ticket {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let (stop, stopped) = watch::channel(false);
        let earlier = current.replace(Current {
            run_id: run_id.to_string(),
            id,
            stop,
        });
        if let Some(earlier) = earlier {
            let _ = earlier.stop.send(true);
        }
        Ticket { id, stopped }
    }

    fn is_page_ready(&self, label: &str) -> bool {
        lock(&self.page)
            .as_ref()
            .is_some_and(|page| page.ready && page.label == label)
    }

    /// 页面报上来的：给正在等的那一次；不是它的（已经停掉的那次的尾巴、已经不用的窗口）就丢掉。
    fn accept(&self, label: &str, report: Report) {
        {
            let mut page = lock(&self.page);
            let Some(page) = page.as_mut().filter(|page| page.label == label) else {
                return;
            };
            if report.event == Event::Hello {
                page.ready = true;
                self.page_woke.notify_waiters();
                return;
            }
        }
        if let Some(active) = lock(&self.active).as_ref() {
            if active.id == report.id {
                let _ = active.events.send(report.event);
            }
        }
    }
}

/// 只让主界面的窗口调命令。Tauri 的能力文件只管插件命令，应用自己的命令默认谁都能调；
/// 跑代码的窗口用的是我们自己注册的协议，在 Tauri 眼里也算「本地」页面。
pub fn guard<R: Runtime>(
    handler: impl Fn(Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        if invoke.message.webview_ref().label() == MAIN_LABEL {
            return handler(invoke);
        }
        invoke.resolver.reject("这个窗口不能调用应用的命令");
        true
    }
}

/// 挂上状态和 `coderun:` 协议。
pub fn register<R: Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder
        .manage(CodeRunner::default())
        .register_asynchronous_uri_scheme_protocol(SCHEME, |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            // 别的窗口（主界面）要不到这里的东西，也报不了假的结果。
            let label = ctx.webview_label().to_string();
            if !label.starts_with(LABEL_PREFIX) {
                responder.respond(reply(403, "text/plain", Vec::new()));
                return;
            }
            let runner = app.state::<CodeRunner>();
            let path = request.uri().path().to_string();
            if request.method() == http::Method::POST && path == "/report" {
                match serde_json::from_slice::<Report>(request.body()) {
                    Ok(report) => runner.accept(&label, report),
                    Err(error) => tracing::warn!(%error, "跑代码的窗口报上来的读不懂"),
                }
                responder.respond(reply(204, "text/plain", Vec::new()));
                return;
            }
            if let Some((mime, body)) = page_file(&path) {
                responder.respond(reply(200, mime, body.to_vec()));
                return;
            }
            let root = lock(&runner.python_root).clone();
            let file = root.and_then(|root| python_file(&root, &path));
            let Some((file, mime)) = file else {
                responder.respond(reply(404, "text/plain", Vec::new()));
                return;
            };
            // 十来兆的文件，别占着界面线程读。
            tauri::async_runtime::spawn(async move {
                match tokio::fs::read(&file).await {
                    Ok(bytes) => responder.respond(reply(200, mime, bytes)),
                    Err(error) => {
                        tracing::warn!(%error, path = %file.display(), "读不了 Python 环境的文件");
                        responder.respond(reply(404, "text/plain", Vec::new()));
                    }
                }
            });
        })
}

/// Python 环境、几个包和中文字体在本机的哪个文件：只认得这几样。
fn python_file(root: &std::path::Path, path: &str) -> Option<(PathBuf, &'static str)> {
    if path == "/chinese-font" {
        return packages::chinese_font().map(|font| (font, "application/octet-stream"));
    }
    let name = path.strip_prefix("/pyodide/")?;
    if let Some((name, mime)) = python::served_file(name) {
        return Some((python::dir(root).join(name), mime));
    }
    let name = packages::served_file(name)?;
    Some((packages::dir(root).join(name), "application/zip"))
}

fn page_file(path: &str) -> Option<(&'static str, &'static [u8])> {
    const SCRIPT: &str = "text/javascript; charset=utf-8";
    Some(match path {
        "/" | "/index.html" => ("text/html; charset=utf-8", include_bytes!("web/page.html")),
        "/page.js" => (SCRIPT, include_bytes!("web/page.js")),
        "/io.js" => (SCRIPT, include_bytes!("web/io.js")),
        "/js-worker.js" => (SCRIPT, include_bytes!("web/js-worker.js")),
        "/py-worker.js" => (SCRIPT, include_bytes!("web/py-worker.js")),
        "/packages.py" => (
            "text/plain; charset=utf-8",
            include_bytes!("web/packages.py"),
        ),
        "/sql-worker.js" => (SCRIPT, include_bytes!("web/sql-worker.js")),
        "/sql-mysql.js" => (SCRIPT, include_bytes!("web/sql-mysql.js")),
        // sql.js 1.17.0（SQLite，MIT）：`dist/sql-wasm-browser.{js,wasm}` 原样放在这里，手机上用不到就不带。
        #[cfg(desktop)]
        "/sqlite/sql-wasm.js" => (SCRIPT, include_bytes!("web/sqlite/sql-wasm.js")),
        #[cfg(desktop)]
        "/sqlite/sql-wasm.wasm" => (
            "application/wasm",
            include_bytes!("web/sqlite/sql-wasm.wasm"),
        ),
        _ => return None,
    })
}

fn reply(status: u16, mime: &str, body: Vec<u8>) -> http::Response<Vec<u8>> {
    http::Response::builder()
        .status(status)
        .header("Content-Type", mime)
        .header("Content-Security-Policy", CSP)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .body(body)
        .expect("static response")
}

/// 主窗口关了就把跑代码的窗口也关掉，否则应用以为还有窗口开着、不退出。
pub fn on_window_event<R: Runtime>(window: &tauri::Window<R>, event: &tauri::WindowEvent) {
    if window.label() == MAIN_LABEL && matches!(event, tauri::WindowEvent::Destroyed) {
        close(window.app_handle());
    }
}

/// 把跑代码的窗口整个关掉。没有窗口就什么都不做。
pub fn close<R: Runtime>(app: &AppHandle<R>) {
    let page = app.try_state::<CodeRunner>().and_then(|runner| {
        // 正在等输出的那次随之收到「窗口关了」，不用干等到点。
        lock(&runner.active).take();
        lock(&runner.page).take()
    });
    #[cfg(desktop)]
    if let Some(window) = page.and_then(|page| app.get_webview_window(&page.label)) {
        if let Err(error) = window.destroy() {
            tracing::warn!(%error, "跑代码的窗口关不掉");
        }
    }
    #[cfg(not(desktop))]
    let _ = page;
}

/// 叫停这一次运行。已经跑完了、或者现在跑的是别的，就什么都不做。
pub fn stop<R: Runtime>(app: &AppHandle<R>, run_id: &str) {
    let runner = app.state::<CodeRunner>();
    if let Some(current) = lock(&runner.current).as_ref() {
        if current.run_id == run_id {
            let _ = current.stop.send(true);
        }
    };
}

#[cfg(desktop)]
async fn open<R: Runtime>(app: &AppHandle<R>) -> AppResult<tauri::WebviewWindow<R>> {
    let runner = app.state::<CodeRunner>();
    if let Some(label) = runner.window_label() {
        if let Some(window) = app.get_webview_window(&label) {
            if runner.is_page_ready(&label) {
                return Ok(window);
            }
        }
        close(app);
    }
    let label = format!(
        "{LABEL_PREFIX}{}",
        runner.next_window.fetch_add(1, Ordering::Relaxed) + 1
    );
    *lock(&runner.page) = Some(Page {
        label: label.clone(),
        ready: false,
    });
    let url = format!("{SCHEME}://localhost/")
        .parse()
        .map_err(|error| AppError::Other(format!("{error}")))?;
    let window =
        tauri::WebviewWindowBuilder::new(app, &label, tauri::WebviewUrl::CustomProtocol(url))
            .title("CoursePilot")
            .visible(false)
            .focused(false)
            .skip_taskbar(true)
            .inner_size(200.0, 120.0)
            // 自己一份、不落盘的浏览数据，和主界面的互不相干。Linux（只用来开发）上这样开的窗口
            // 接不上自定义协议：Tauri 把协议登记在共用的上下文里，这种窗口却另起一个。
            .incognito(!cfg!(target_os = "linux"))
            // 藏着的窗口默认会被系统放慢甚至停住。
            .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
            .on_navigation(|url| {
                url.scheme() == SCHEME || url.host_str() == Some("coderun.localhost")
            })
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
            .on_download(|_, _| false)
            .build()
            .map_err(|error| {
                lock(&runner.page).take();
                AppError::Other(format!("跑代码的窗口没能打开：{error}"))
            })?;
    let ready = async {
        loop {
            let woke = runner.page_woke.notified();
            if runner.is_page_ready(&label) {
                break;
            }
            // `notified()` 建好之后才报的也收得到；隔一会儿再看一眼兜底。
            let _ = tokio::time::timeout(Duration::from_millis(200), woke).await;
        }
    };
    if tokio::time::timeout(BOOT_TIMEOUT, ready).await.is_err() {
        close(app);
        return Err(AppError::Other("跑代码的窗口没有反应".into()));
    }
    Ok(window)
}

/// 排上号的一次运行，交给 [`run`]。
pub struct Ticket {
    id: u64,
    stopped: watch::Receiver<bool>,
}

/// 排上号：从这时起 [`stop`] 就认得它。正在跑别的就先叫停那一段。
pub fn begin<R: Runtime>(app: &AppHandle<R>, run_id: &str) -> Ticket {
    let runner = app.state::<CodeRunner>();
    let mut current = lock(&runner.current);
    runner.issue(&mut current, run_id)
}

/// 没人点、后台自己要跑的（出题时验题）：不打断正在跑的，轮到了才上；
/// 跑着的时候用户点了「运行」就让开，回头从头再跑。
#[cfg(desktop)]
pub async fn run_quiet<R: Runtime>(
    app: &AppHandle<R>,
    request: CodeRequest,
    python_root: Option<PathBuf>,
) -> AppResult<(CodeResult, Vec<CodeOutput>)> {
    let runner = app.state::<CodeRunner>();
    for _ in 0..QUIET_TRIES {
        let turn = runner.turn.lock().await;
        let ticket = {
            let mut current = lock(&runner.current);
            // 用户的那段排着号就先让它上。
            current
                .is_none()
                .then(|| runner.issue(&mut current, "quiet"))
        };
        let Some(ticket) = ticket else {
            drop(turn);
            tokio::time::sleep(Duration::from_millis(100)).await;
            continue;
        };
        let mut output = Vec::new();
        let result = run_in_turn(app, ticket, request.clone(), python_root.clone(), |one| {
            output.push(one)
        })
        .await?;
        drop(turn);
        if result.status != CodeStatus::Stopped {
            return Ok((result, output));
        }
    }
    Err(AppError::Other("一直在跑别的代码，没轮上".into()))
}

/// 跑一段代码，`on_output` 一段段收输出，跑完（或停掉）返回结果。
#[cfg(desktop)]
pub async fn run<R: Runtime>(
    app: &AppHandle<R>,
    ticket: Ticket,
    request: CodeRequest,
    python_root: Option<PathBuf>,
    on_output: impl FnMut(CodeOutput),
) -> AppResult<CodeResult> {
    let runner = app.state::<CodeRunner>();
    let _turn = runner.turn.lock().await;
    run_in_turn(app, ticket, request, python_root, on_output).await
}

/// 轮到了（拿着 `turn`）才调。
#[cfg(desktop)]
async fn run_in_turn<R: Runtime>(
    app: &AppHandle<R>,
    ticket: Ticket,
    request: CodeRequest,
    python_root: Option<PathBuf>,
    mut on_output: impl FnMut(CodeOutput),
) -> AppResult<CodeResult> {
    let runner = app.state::<CodeRunner>();
    let Ticket { id, mut stopped } = ticket;
    let chars = |code: &String| code.chars().count();
    let outcome = if chars(&request.code) + request.before.iter().map(chars).sum::<usize>()
        > MAX_CODE_CHARS
    {
        Err(AppError::Config("代码太长了，分成几段跑".into()))
    } else {
        run_now(app, id, request, python_root, &mut stopped, &mut on_output).await
    };
    *lock(&runner.active) = None;
    if outcome.is_err() {
        close(app);
    }
    let mut current = lock(&runner.current);
    if current.as_ref().is_some_and(|current| current.id == id) {
        *current = None;
    }
    drop(current);
    close_when_idle(app, id);
    outcome
}

#[cfg(desktop)]
async fn run_now<R: Runtime>(
    app: &AppHandle<R>,
    id: u64,
    request: CodeRequest,
    python_root: Option<PathBuf>,
    stopped: &mut watch::Receiver<bool>,
    on_output: &mut impl FnMut(CodeOutput),
) -> AppResult<CodeResult> {
    let runner = app.state::<CodeRunner>();
    // 排队的时候又有更新的一段要跑，或者窗口还没开好就点了停。
    if *stopped.borrow() {
        return Ok(CodeResult::ended(CodeStatus::Stopped, 0));
    }
    // 用到的包（编程题连同参考写法用到的）先载入再开始算时间；没下的不管，跑到 `import` 那行照常报错。
    let packages: Vec<&str> = match &python_root {
        Some(root) if request.lang == CodeLang::Python => {
            let ready = packages::installed(root);
            packages::imported(&request.code)
                .into_iter()
                .chain(
                    request
                        .check
                        .iter()
                        .flat_map(|check| packages::imported(&check.solution)),
                )
                .map(|package| package.name)
                .filter(|name| ready.iter().any(|package| package.name == *name))
                .collect()
        }
        _ => Vec::new(),
    };
    *lock(&runner.python_root) = python_root;
    let window = open(app).await?;
    let limit_ms = request.limit_ms.clamp(100, MAX_LIMIT_MS);
    let (sender, mut events) = mpsc::unbounded_channel();
    *lock(&runner.active) = Some(Active { id, events: sender });
    let payload = serde_json::json!({
        "id": id,
        "lang": request.lang,
        "code": request.code,
        "stdin": request.stdin,
        "before": request.before,
        "check": request.check,
        "packages": packages,
        "limitMs": limit_ms,
        "maxChars": MAX_CHARS,
        "maxLines": MAX_LINES,
        "maxImages": MAX_IMAGES,
    });
    window
        .eval(format!("window.__code.run({payload})"))
        .map_err(|error| AppError::Other(format!("代码没能交给窗口：{error}")))?;
    watch_run(app, &window, id, limit_ms, &mut events, stopped, on_output).await
}

#[cfg(not(desktop))]
pub async fn run_quiet<R: Runtime>(
    _app: &AppHandle<R>,
    _request: CodeRequest,
    _python_root: Option<PathBuf>,
) -> AppResult<(CodeResult, Vec<CodeOutput>)> {
    Err(AppError::Config("现在只有电脑上能运行代码".into()))
}

/// 手机上还没有：Tauri 的第二个窗口在手机上藏不起来。
#[cfg(not(desktop))]
pub async fn run<R: Runtime>(
    _app: &AppHandle<R>,
    _ticket: Ticket,
    _request: CodeRequest,
    _python_root: Option<PathBuf>,
    _on_output: impl FnMut(CodeOutput),
) -> AppResult<CodeResult> {
    Err(AppError::Config("现在只有电脑上能运行代码".into()))
}

#[cfg(desktop)]
async fn watch_run<R: Runtime>(
    app: &AppHandle<R>,
    window: &tauri::WebviewWindow<R>,
    id: u64,
    limit_ms: u64,
    events: &mut mpsc::UnboundedReceiver<Event>,
    stopped: &mut watch::Receiver<bool>,
    on_output: &mut impl FnMut(CodeOutput),
) -> AppResult<CodeResult> {
    let mut deadline = tokio::time::Instant::now() + BOOT_TIMEOUT;
    let mut started = None;
    let mut stopping = false;
    let mut chars = 0;
    let mut images = 0;
    loop {
        let event = tokio::select! {
            event = events.recv() => event,
            _ = stopped.wait_for(|stop| *stop), if !stopping => {
                stopping = true;
                let _ = window.eval(format!("window.__code.stop({id})"));
                deadline = deadline.min(tokio::time::Instant::now() + GRACE);
                continue;
            }
            _ = tokio::time::sleep_until(deadline) => {
                // 页面自己也没动静了：整个窗口关掉，下次重新开。
                close(app);
                let ms = started
                    .map(|at: tokio::time::Instant| at.elapsed().as_millis() as u64)
                    .unwrap_or(0);
                if started.is_none() && !stopping {
                    return Err(AppError::Other("运行环境一直没装好，再点一次运行".into()));
                }
                let status = if stopping {
                    CodeStatus::Stopped
                } else {
                    CodeStatus::Timeout
                };
                return Ok(CodeResult::ended(status, ms));
            }
        };
        match event {
            None => return Err(AppError::Other("跑代码的窗口关了".into())),
            Some(Event::Hello) => {}
            Some(Event::Start) => {
                let now = tokio::time::Instant::now();
                started = Some(now);
                if !stopping {
                    deadline = now + Duration::from_millis(limit_ms) + GRACE;
                }
            }
            Some(Event::Out { items }) => {
                // 页面那边已经掐过一次；它要是被改坏了，这里也不多收。
                let mut chunks = Vec::with_capacity(items.len());
                for (stream, text) in items {
                    if chars >= MAX_CHARS * 2 {
                        break;
                    }
                    chars += text.chars().count();
                    chunks.push(CodeChunk {
                        err: stream == "err",
                        text,
                    });
                }
                if !chunks.is_empty() {
                    on_output(CodeOutput::Chunks(chunks));
                }
            }
            Some(Event::Table(table)) => {
                if chars < MAX_CHARS * 2 {
                    chars += table_chars(&table);
                    on_output(CodeOutput::Table(table));
                }
            }
            Some(Event::Image { png }) => {
                images += 1;
                match CodeImage::from_report(png) {
                    Some(image) if images <= MAX_IMAGES => on_output(CodeOutput::Image(image)),
                    _ => tracing::warn!("跑代码的窗口报上来的图不能要"),
                }
            }
            Some(Event::Check(check)) => on_output(CodeOutput::Check(check)),
            Some(Event::End {
                status,
                error,
                line,
                missing,
                prepared,
                ms,
            }) => {
                return Ok(CodeResult {
                    status,
                    error: error.filter(|text| !text.trim().is_empty()),
                    line: (line > 0).then_some(line),
                    missing,
                    prepared,
                    ms,
                });
            }
        }
    }
}

#[cfg(desktop)]
fn table_chars(table: &CodeTable) -> usize {
    let cells = table.rows.iter().flatten().flatten();
    table
        .columns
        .iter()
        .chain(cells)
        .map(|text| text.chars().count())
        .sum()
}

/// 过一会儿没有再跑新的，就把窗口关掉。
#[cfg(desktop)]
fn close_when_idle<R: Runtime>(app: &AppHandle<R>, id: u64) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(IDLE).await;
        let runner = app.state::<CodeRunner>();
        let _turn = runner.turn.lock().await;
        if runner.next_id.load(Ordering::Relaxed) == id {
            close(&app);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_runner_page_can_reach_nothing_but_itself() {
        let policy: std::collections::BTreeMap<&str, Vec<&str>> = CSP
            .split(';')
            .map(|part| {
                let mut words = part.split_whitespace();
                (words.next().unwrap(), words.collect())
            })
            .collect();
        assert_eq!(policy["default-src"], ["'none'"]);
        assert_eq!(policy["connect-src"], ["'self'"]);
        assert_eq!(policy["worker-src"], ["'self'", "blob:"]);
        for (name, sources) in &policy {
            for source in sources {
                assert!(
                    !source.contains('*') && !source.contains("//") && !source.ends_with("http:"),
                    "{name} 放行了外面的地址：{source}"
                );
            }
        }
        for path in [
            "/",
            "/page.js",
            "/io.js",
            "/js-worker.js",
            "/py-worker.js",
            "/packages.py",
            "/sql-worker.js",
            "/sql-mysql.js",
            "/sqlite/sql-wasm.js",
            "/sqlite/sql-wasm.wasm",
        ] {
            let (mime, body) = page_file(path).unwrap();
            let response = reply(200, mime, body.to_vec());
            assert_eq!(response.headers()["Content-Security-Policy"], CSP);
        }
        assert!(page_file("/../mod.rs").is_none());
    }

    /// 能力文件一旦写成对所有窗口开放，插件命令（读写文件、打开链接）就漏给跑代码的窗口了。
    #[test]
    fn capabilities_name_the_main_window_only() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let text = std::fs::read_to_string(entry.path()).unwrap();
            let file: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert_eq!(
                file["windows"],
                serde_json::json!([MAIN_LABEL]),
                "{}",
                entry.path().display()
            );
            assert!(file.get("webviews").is_none());
        }
    }

    #[test]
    fn reads_what_the_page_reports() {
        let read = |text: &str| serde_json::from_str::<Report>(text).map(|r| (r.id, r.event));
        assert_eq!(read(r#"{"id":0,"t":"hello"}"#).unwrap(), (0, Event::Hello));
        assert_eq!(
            read(r#"{"id":3,"t":"out","items":[["out","1\n"],["err","!"]]}"#).unwrap(),
            (
                3,
                Event::Out {
                    items: vec![("out".into(), "1\n".into()), ("err".into(), "!".into())]
                }
            )
        );
        assert_eq!(
            read(r#"{"id":3,"t":"end","ms":12,"status":"timeout"}"#).unwrap(),
            (
                3,
                Event::End {
                    status: CodeStatus::Timeout,
                    error: None,
                    line: 0,
                    missing: None,
                    prepared: Vec::new(),
                    ms: 12
                }
            )
        );
        assert_eq!(
            read(r#"{"id":3,"t":"table","columns":["a"],"rows":[["1"],[null]],"more":true}"#)
                .unwrap(),
            (
                3,
                Event::Table(CodeTable {
                    columns: vec!["a".into()],
                    rows: vec![vec![Some("1".into())], vec![None]],
                    more: true
                })
            )
        );
        assert_eq!(
            read(r#"{"id":3,"t":"image","png":"AAAA"}"#).unwrap(),
            (3, Event::Image { png: "AAAA".into() })
        );
        assert!(read(r#"{"id":3,"t":"invoke","cmd":"cmd_list_courses"}"#).is_err());
    }

    #[test]
    fn only_a_real_png_is_shown() {
        let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
        let mut png = Vec::new();
        image::DynamicImage::new_rgb8(3, 2)
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let shown = CodeImage::from_report(encode(&png)).unwrap();
        assert_eq!((shown.width, shown.height), (3, 2));
        assert!(CodeImage::from_report(encode(b"<svg onload='alert(1)'/>")).is_none());
        assert!(CodeImage::from_report(encode(&png[..20])).is_none());
        assert!(CodeImage::from_report("not base64!".into()).is_none());
        png.resize(MAX_IMAGE_BYTES + 10, 0);
        assert!(CodeImage::from_report(encode(&png)).is_none());
    }

    #[test]
    fn python_files_come_from_a_fixed_list() {
        let root = std::path::Path::new("/models");
        let (file, _) = python_file(root, "/pyodide/pyodide.js").unwrap();
        assert_eq!(file, python::dir(root).join("pyodide.js"));
        let wheel = "six-1.17.0-py2.py3-none-any.whl";
        let (file, _) = python_file(root, &format!("/pyodide/{wheel}")).unwrap();
        assert_eq!(file, packages::dir(root).join(wheel));
        for path in [
            "/pyodide/",
            "/pyodide/../courseai.db",
            "/chinese-font/x",
            "/six",
        ] {
            assert!(python_file(root, path).is_none(), "{path}");
        }
    }

    #[test]
    fn a_late_report_from_a_stopped_run_is_dropped() {
        let runner = CodeRunner::default();
        let (events, mut received) = mpsc::unbounded_channel();
        *lock(&runner.active) = Some(Active { id: 2, events });
        *lock(&runner.page) = Some(Page {
            label: "code-runner-2".into(),
            ready: false,
        });
        let report = |id, event| Report { id, event };
        runner.accept("code-runner-2", report(1, Event::Start));
        assert!(received.try_recv().is_err());
        runner.accept("code-runner-2", report(2, Event::Start));
        assert_eq!(received.try_recv().unwrap(), Event::Start);
        // 已经换掉的窗口：报什么都不算。
        runner.accept("code-runner-1", report(2, Event::Start));
        runner.accept("code-runner-1", report(0, Event::Hello));
        assert!(received.try_recv().is_err());
        assert!(!runner.is_page_ready("code-runner-2"));
        runner.accept("code-runner-2", report(0, Event::Hello));
        assert!(runner.is_page_ready("code-runner-2"));
    }
}
