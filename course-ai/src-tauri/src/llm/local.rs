//! 本机小模型：没配任何在线模型的人，下一个 1～3GB 的 Qwen3.5 就能让章节、摘要、脑图先跑起来。
//!
//! 引擎是安装包里本来就带着的 llama.cpp `llama-server`（本地识别 Qwen3-ASR、本地嵌入都在用它），
//! 不多带东西。只在电脑上有：手机没有 llama-server，也跑不动。
//!
//! 在模型配置里它是一份普通的 `openai` 协议配置，地址是一个认得出来的占位地址
//! [`LOCAL_BASE_URL`]，不加新的 `ProviderKind`（老版本照样读得出配置，只是连不上）。
//! 真正的端口每次请求时现找：服务第一次要用时启动，闲置两分钟退出，所以端口会变。
//!
//! 能力有限，只接压缩和整理类的活儿：章节、摘要、脑图、长讲稿的分块提要（[`supports`]）。
//! 笔记、出题、纠错、问答、助手要靠得住的引用和推理，小模型做不好，这几步照旧要在线模型。
//!
//! 和 Qwen3-ASR 不同时加载：两个模型一起占内存，8GB 的电脑会卡死。识别开始前拿
//! [`exclusive`] 把小模型停掉、等它手上的请求做完；识别期间要用小模型的步骤排队等着。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::profiles::{AiTask, LlmProfile, ProviderKind};
use crate::llm::{ChatRequest, ChatResponse, StreamOutcome, StreamPiece};
use crate::pipeline::local_asr::ModelFile;

/// 本机小模型那份配置的地址。只用来认出它，不会真的去连（真实端口见 [`ensure_server`]）。
pub const LOCAL_BASE_URL: &str = "http://127.0.0.1/coursepilot-local";

/// 这台设备能不能跑。手机上没有 llama-server。
pub const SUPPORTED: bool = cfg!(not(any(target_os = "android", target_os = "ios")));

/// 给模型开的上下文（token）。Qwen3.5 是混合注意力，只有四分之一的层存 KV，32K 也只占几百 MB。
/// 讲稿预算按它的六成算（[`context_budget_chars`]），更长的讲稿先压提要。
pub const CONTEXT_TOKENS: usize = 32_768;

/// 没配输出上限时给的上限。小模型偶尔会一直重复下去，不设上限会写满整个上下文。
const DEFAULT_MAX_TOKENS: u32 = 4096;

/// 一个可下载的本机小模型。
pub struct LocalLlm {
    /// 写进配置 `model` 字段的名字。带 `local:` 前缀，免得和目录里同名的在线模型混在一起。
    pub id: &'static str,
    /// `light` / `standard`：设置里「轻 / 标准」两档。
    pub tier: &'static str,
    pub display_name: &'static str,
    pub file: ModelFile,
    /// 内存少于这么多（GB）时不推荐这一档。
    pub recommended_ram_gb: u64,
}

macro_rules! urls {
    ($($url:expr),+ $(,)?) => { &[$($url),+] };
}

/// 轻：Qwen3.5-2B，约 1.3GB。8GB 内存的电脑也跑得动。
pub const LIGHT: LocalLlm = LocalLlm {
    id: "local:qwen3.5-2b",
    tier: "light",
    display_name: "Qwen3.5 2B",
    file: ModelFile {
        path: "Qwen3.5-2B-Q4_K_M.gguf",
        sha256: "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
        size: 1_280_835_840,
        urls: urls![
            "https://modelscope.cn/models/unsloth/Qwen3.5-2B-GGUF/resolve/master/Qwen3.5-2B-Q4_K_M.gguf",
            "https://hf-mirror.com/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf",
            "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf",
        ],
    },
    recommended_ram_gb: 8,
};

/// 标准：Qwen3.5-4B，约 2.7GB。16GB 内存起推荐。
pub const STANDARD: LocalLlm = LocalLlm {
    id: "local:qwen3.5-4b",
    tier: "standard",
    display_name: "Qwen3.5 4B",
    file: ModelFile {
        path: "Qwen3.5-4B-Q4_K_M.gguf",
        sha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
        size: 2_740_937_888,
        urls: urls![
            "https://modelscope.cn/models/unsloth/Qwen3.5-4B-GGUF/resolve/master/Qwen3.5-4B-Q4_K_M.gguf",
            "https://hf-mirror.com/unsloth/Qwen3.5-4B-GGUF/resolve/e87f176479d0855a907a41277aca2f8ee7a09523/Qwen3.5-4B-Q4_K_M.gguf",
            "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/e87f176479d0855a907a41277aca2f8ee7a09523/Qwen3.5-4B-Q4_K_M.gguf",
        ],
    },
    recommended_ram_gb: 16,
};

pub const MODELS: &[&LocalLlm] = &[&LIGHT, &STANDARD];

pub fn find(id: &str) -> Option<&'static LocalLlm> {
    MODELS.iter().copied().find(|model| model.id == id.trim())
}

/// 模型存放目录下装小模型的子目录。换存放目录时跟着搬（`model_store::MODEL_SUBDIRS`）。
pub const SUBDIR: &str = "llm";

pub fn model_path(models_root: &Path, model: &LocalLlm) -> PathBuf {
    models_root.join(SUBDIR).join(model.file.path)
}

/// 下全了没有（只核对大小；哈希在下载时核过）。
pub fn is_installed(models_root: &Path, model: &LocalLlm) -> bool {
    std::fs::metadata(model_path(models_root, model))
        .is_ok_and(|meta| meta.len() == model.file.size)
}

/// 这份配置是不是本机小模型。
pub fn is_local_profile(profile: &LlmProfile) -> bool {
    profile.kind == ProviderKind::Openai && is_local_base_url(&profile.base_url)
}

pub fn is_local_base_url(base_url: &str) -> bool {
    base_url.trim().trim_end_matches('/') == LOCAL_BASE_URL
}

/// 本机小模型接哪些活儿：摘要、脑图、长讲稿的分块提要两档都接；章节要照抄讲稿里的时间，
/// 2B 常把几章写在同一时刻，只给标准档。笔记要逐条带出处、出题和纠错要稳定的结构化输出、
/// 问答和助手要推理和调工具，这么小的模型做出来不可靠，宁可不做也不给半对的东西。
/// 手机上跑不动，什么都不接（从电脑的备份恢复过来会带着这份配置）。
pub fn supports(model_id: &str, task: AiTask) -> bool {
    if !SUPPORTED {
        return false;
    }
    match task {
        AiTask::Summary | AiTask::Mindmap | AiTask::Digest => true,
        AiTask::Chapters => model_id.trim() == STANDARD.id,
        AiTask::Notes
        | AiTask::Quiz
        | AiTask::Rag
        | AiTask::Correction
        | AiTask::Assistant
        | AiTask::Analysis => false,
    }
}

/// 自动生成走到本机小模型不接的那一步时写的话（像 `chatgpt::BACKGROUND_OFF_MESSAGE`）。
/// 带「未配置 … 大模型」：界面据此给「去配置大模型」。
pub const SKIPPED_MESSAGE: &str =
    "本机小模型做不了这一步，还未配置在线大模型，已跳过（设置 → 大模型）";

/// 有人点了要用本机小模型做它不接的事（问答、助手、翻译…）时的报错。
pub const UNSUPPORTED_MESSAGE: &str =
    "本机小模型做不了这件事，还未配置能用的在线大模型（设置 → 大模型）";

/// 讲稿进 Prompt 的字符预算：上下文的六成（中文按 1 字 ≈ 1 token 保守算），其余留给提示和输出。
pub const fn context_budget_chars() -> usize {
    CONTEXT_TOKENS * 3 / 5
}

// ---------------------------------------------------------------------------
// 运行时

/// 闲置多久退出：一个视频的几步之间隔不了这么久；用完就关又要多等一次加载。
const IDLE_EXIT: Duration = Duration::from_secs(120);
/// 加载最多等这么久（3GB 从机械盘读、GPU 编着色器）。
const STARTUP_TIMEOUT: Duration = Duration::from_secs(180);
/// 一次请求最多等这么久。纯 CPU 的老电脑上，一万多字的讲稿读进去就要几分钟。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30 * 60);

static DB: OnceLock<Db> = OnceLock::new();

/// 启动时交给它数据库：请求时要按设置找模型存放目录。
pub fn init(db: Db) {
    let _ = DB.set(db);
}

struct Server {
    model_id: &'static str,
    child: crate::sidecar::ServerProcess,
    base: String,
    /// 跑在哪块显卡上；None = CPU。
    device: Option<String>,
    log: Arc<Mutex<Vec<String>>>,
}

static SERVER: tokio::sync::Mutex<Option<Server>> = tokio::sync::Mutex::const_new(None);
static LAST_USED: Mutex<Option<Instant>> = Mutex::new(None);
static REAPER: OnceLock<()> = OnceLock::new();
/// 一次只跑一个请求（服务本来就只开一个槽位）：换档位要换进程，不能把别人正在跑的那个杀掉。
/// Qwen3-ASR 识别、删模型、搬模型时也拿着它，见 [`exclusive`]。
static TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .connect_timeout(Duration::from_secs(5))
            .no_proxy()
            .build()
            .unwrap_or_default()
    })
}

fn touch() {
    *LAST_USED.lock().unwrap() = Some(Instant::now());
}

/// 轮到自己跑一次请求。丢弃时记下用完的时间，闲置从这时算起。
struct Turn {
    _guard: tokio::sync::MutexGuard<'static, ()>,
}

async fn turn() -> Turn {
    Turn {
        _guard: TURN.lock().await,
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        touch();
    }
}

fn ensure_reaper() {
    REAPER.get_or_init(|| {
        tokio::spawn(async {
            loop {
                tokio::time::sleep(Duration::from_secs(20)).await;
                // 有请求在跑（或正拿着它识别、搬模型）就不动。
                let Ok(_turn) = TURN.try_lock() else {
                    continue;
                };
                let idle = LAST_USED
                    .lock()
                    .unwrap()
                    .is_some_and(|at| at.elapsed() >= IDLE_EXIT);
                if !idle {
                    continue;
                }
                if let Some(server) = SERVER.lock().await.take() {
                    tracing::info!("本机小模型闲置，退出");
                    server.child.kill().await;
                }
            }
        });
    });
}

fn free_port() -> AppResult<u16> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    Ok(listener.local_addr()?.port())
}

/// 用一半核数（2–8）：留给界面和别的处理。
fn threads() -> usize {
    std::thread::available_parallelism()
        .map(|n| (n.get() / 2).clamp(2, 8))
        .unwrap_or(4)
}

async fn spawn(model: &'static LocalLlm, path: &Path, use_gpu: bool) -> AppResult<Server> {
    let binary = crate::sidecar::resolve(&crate::sidecar::LLAMA_SERVER, None)?;
    let port = free_port()?;
    let mut command = crate::sidecar::command(&binary);
    command
        .arg("-m")
        .arg(path)
        .args(["--host", "127.0.0.1", "--port", &port.to_string()])
        // 一个槽位：流水线的几步本来就一步步来，多开只多占内存。
        .args(["-np", "1"])
        .args(["-c", &CONTEXT_TOKENS.to_string()])
        .args(["-t", &threads().to_string()])
        // 请求里的 chat_template_kwargs（关思考）要 Jinja 模板才认。
        .arg("--jinja")
        // 日志级别 4 才会打出「using device …」。
        .args(["-lv", "4"])
        .arg("--no-webui");
    if use_gpu {
        command.args(["-ngl", "999"]);
    } else {
        command.args(["-ngl", "0", "--device", "none"]);
    }
    let mut child = command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| AppError::Pipeline(format!("启动本机小模型失败：{error}")))?;
    let stderr = child.stderr.take();
    let child = crate::sidecar::ServerProcess::new(child);
    let log = Arc::new(Mutex::new(Vec::new()));
    if let Some(stderr) = stderr {
        let log = log.clone();
        tokio::spawn(async move {
            use tokio::io::AsyncBufReadExt;
            let mut lines = tokio::io::BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let mut log = log.lock().unwrap();
                log.push(line);
                let excess = log.len().saturating_sub(200);
                log.drain(..excess);
            }
        });
    }
    let base = format!("http://127.0.0.1:{port}");
    let probe = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .no_proxy()
        .build()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    loop {
        if let Ok(response) = probe.get(format!("{base}/health")).send().await {
            if response.status().is_success() {
                break;
            }
        }
        if !child.is_running() || Instant::now() >= deadline {
            child.kill().await;
            let tail = {
                let log = log.lock().unwrap();
                log[log.len().saturating_sub(6)..].join(" | ")
            };
            return Err(AppError::Pipeline(format!(
                "本机小模型没能启动（模型文件可能损坏，可在 设置 → 大模型 删掉重下）：{tail}"
            )));
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    let device = crate::pipeline::llama_asr::gpu_device_from_log(&log.lock().unwrap());
    Ok(Server {
        model_id: model.id,
        child,
        base,
        device,
        log,
    })
}

/// 先试 GPU，起不来（显卡驱动太老、显存不够）再用 CPU。
async fn start(model: &'static LocalLlm, path: &Path) -> AppResult<Server> {
    match spawn(model, path, true).await {
        Ok(server) => Ok(server),
        Err(error) => {
            tracing::warn!(%error, "本机小模型用 GPU 起不来，改用 CPU");
            spawn(model, path, false).await
        }
    }
}

/// 这份请求要的模型装好了没有，装在哪。
async fn installed_path(model: &'static LocalLlm) -> AppResult<PathBuf> {
    if !SUPPORTED {
        return Err(AppError::Config("本机小模型只能在电脑上用".into()));
    }
    let db = DB
        .get()
        .ok_or_else(|| AppError::Config("本机小模型还没准备好".into()))?;
    let root = crate::pipeline::model_store::current_models_root(db).await?;
    if !is_installed(&root, model) {
        return Err(AppError::Config(format!(
            "本机小模型 {} 还没下载（设置 → 大模型）",
            model.display_name
        )));
    }
    Ok(model_path(&root, model))
}

/// 拿到在跑的服务地址：没起就起，换了模型就换进程，进程死了就重起。
async fn ensure_server(model: &'static LocalLlm) -> AppResult<String> {
    ensure_reaper();
    let path = installed_path(model).await?;
    let mut guard = SERVER.lock().await;
    let alive = guard
        .as_ref()
        .is_some_and(|server| server.model_id == model.id && server.child.is_running());
    if !alive {
        if let Some(old) = guard.take() {
            old.child.kill().await;
        }
        *guard = Some(start(model, &path).await?);
    }
    touch();
    Ok(guard.as_ref().expect("just started").base.clone())
}

/// 请求失败时看服务是不是退出了：退出了就交回它最后几行日志（好写进日志里查原因），
/// 还活着是 None（是请求本身的错，不重试）。
async fn server_died() -> Option<String> {
    let guard = SERVER.lock().await;
    let server = guard.as_ref()?;
    if server.child.is_running() {
        return None;
    }
    let log = server.log.lock().unwrap();
    Some(log[log.len().saturating_sub(6)..].join(" | "))
}

/// Qwen3-ASR 识别、删模型、换存放目录期间拿着它：先等小模型手上的请求做完、把它停掉
/// （腾出内存、放开文件）；期间要用小模型的步骤排队，放开以后再接着来。
pub async fn exclusive() -> tokio::sync::MutexGuard<'static, ()> {
    let turn = TURN.lock().await;
    if let Some(server) = SERVER.lock().await.take() {
        server.child.kill().await;
    }
    turn
}

/// 小模型照着通用提示词写，有几处做不到：
/// - 章节要的 `start_ms` 是毫秒，它不会把 `[01:40]` 换算成 100000，而是写成 140；
/// - 时间戳爱写成时间段（`[00:12 - 05:22]`）、单独占一行，脑图的叶子常常干脆不带。
///
/// 所以发出去之前按它的能力改一下要求（[`adapt`]），回来再整理成通用的格式（[`finish`]）：
/// 章节改要「照抄行首的 mm:ss」，换算交给程序；Markdown 补一句时间戳的写法，回来把时间段收成起点。
/// 提示词本身（包括用户改过的）不动，只在最后一条用户消息后面补一句。
#[derive(Debug, Clone, PartialEq)]
enum Shape {
    Plain,
    /// 视频的章节：模型写 `start: "mm:ss"`，程序算出 start_ms / end_ms。`last_ms` 是讲稿里最晚的时间，
    /// `starts` 是讲稿里出现过的时间：只许从里面挑，不然它会把 40:05 抄成 04:05。
    VideoChapters {
        last_ms: i64,
        starts: Vec<String>,
    },
    /// 教材的章节（start_page 是整数页码，照抄就行）：只限定成 JSON 数组。
    DocumentChapters,
    Markdown,
}

const VIDEO_CHAPTERS_HINT: &str = "\n\n（写法改一下：每项只写 {\"title\":…,\"summary\":…,\"start\":\"mm:ss\"}，\
     start 照抄这一章第一行行首的时间（带冒号），不要写 start_ms、end_ms；每章的结束由程序按下一章开头算。）";
const SUMMARY_HINT: &str =
    "\n\n（时间戳的写法：每条要点末尾只写一个 [mm:ss]，照抄讲到它那一行行首的时间，\
     和这一条写在同一行；不要写成时间段。）";
const MINDMAP_HINT: &str =
    "\n\n（时间戳的写法：每个最底层的叶子节点末尾都带一个 [mm:ss]，照抄讲到它那一行行首的时间，\
     和节点写在同一行；不要写成时间段。）";

fn adapt(req: &ChatRequest) -> (ChatRequest, Shape) {
    let mut req = req.clone();
    let hint = |req: &mut ChatRequest, hint: &str| {
        if let Some(last) = req
            .messages
            .iter_mut()
            .rev()
            .find(|message| message.role == "user")
        {
            last.content.push_str(hint);
        }
    };
    let asks_ms = req
        .messages
        .iter()
        .any(|message| message.role == "user" && message.content.contains("start_ms"));
    let shape = match req.label {
        "chapters" if asks_ms => {
            hint(&mut req, VIDEO_CHAPTERS_HINT);
            let context = req.cacheable_context.as_deref().unwrap_or_default();
            Shape::VideoChapters {
                last_ms: last_clock_ms(context).unwrap_or(0),
                starts: clocks(context).map(str::to_string).collect(),
            }
        }
        "chapters" => Shape::DocumentChapters,
        "summary" => {
            hint(&mut req, SUMMARY_HINT);
            Shape::Markdown
        }
        "mindmap" => {
            hint(&mut req, MINDMAP_HINT);
            Shape::Markdown
        }
        _ => Shape::Plain,
    };
    (req, shape)
}

/// 章节的 `start`：讲稿行首的时间。超过 100 分钟的课写成 `105:20`（分钟不进位成小时）。
const CLOCK_PATTERN: &str = "^([0-9]{1,3}:[0-9]{2}|[0-9]{1,2}:[0-9]{2}:[0-9]{2})$";

/// 讲稿里的时间多到这个数就不逐个列了（语法太大），退回只管格式。讲稿按 45 秒合并一行，
/// 预算两万字，实际到不了；列 400 个实测不拖慢。
const MAX_LISTED_STARTS: usize = 400;

/// `start` 只能是讲稿里真有的时间；一个都没有或太多时只限定格式。
fn start_schema(starts: &[String]) -> Value {
    let mut seen = std::collections::HashSet::new();
    let listed: Vec<&String> = starts.iter().filter(|start| seen.insert(*start)).collect();
    if listed.is_empty() || listed.len() > MAX_LISTED_STARTS {
        json!({ "type": "string", "pattern": CLOCK_PATTERN })
    } else {
        json!({ "type": "string", "enum": listed })
    }
}

/// 本机小模型的请求体：在通用的 OpenAI 请求体上关掉思考、按 Qwen 推荐的非思考参数采样，
/// 章节这种只收 JSON 的再用语法把输出限定住。
fn request_body(shape: &Shape, base: Value) -> Value {
    let mut body = base;
    // Qwen3.5 默认先想再答：想的那段对整理讲稿没用，还要多等好几倍。
    body["chat_template_kwargs"] = json!({ "enable_thinking": false });
    body["top_p"] = json!(0.8);
    body["top_k"] = json!(20);
    body["min_p"] = json!(0.0);
    let schema = match shape {
        // 小模型时不时在 JSON 前后加一句话、漏个括号、把时间写错格式：用语法把它限定住。
        Shape::VideoChapters { starts, .. } => Some(json!({
            "type": "array",
            "minItems": 1,
            "maxItems": 12,
            "items": {
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "summary": { "type": "string" },
                    "start": start_schema(starts),
                },
                "required": ["title", "summary", "start"],
                "additionalProperties": false,
            },
        })),
        Shape::DocumentChapters => Some(json!({
            "type": "array",
            "minItems": 1,
            "maxItems": 12,
            "items": { "type": "object" },
        })),
        Shape::Markdown | Shape::Plain => None,
    };
    if let Some(schema) = schema {
        body["response_format"] = json!({
            "type": "json_schema",
            "json_schema": { "name": "chapters", "schema": schema },
        });
    } else {
        // 写 Markdown 时小模型容易一句话来回说；Qwen 给非思考模式的建议是 1.5，
        // 这里压一半：摘要和脑图里 [mm:ss] 这类记号本来就要反复出现。
        body["presence_penalty"] = json!(0.75);
    }
    body
}

/// 把模型的回答整理回通用格式。整理不了（不是想要的 JSON）就原样交回，让调用方照常报错、重问。
fn finish(shape: &Shape, content: String) -> String {
    match shape {
        Shape::VideoChapters { last_ms, .. } => {
            video_chapters(&content, *last_ms).unwrap_or(content)
        }
        Shape::Markdown => tidy_timestamps(&content),
        Shape::DocumentChapters | Shape::Plain => content,
    }
}

/// `[{title, summary, start: "mm:ss"}]` → `[{title, summary, start_ms, end_ms}]`：每章结束在下一章开头，
/// 最后一章结束在讲稿最后一个时间之后一分钟（存的时候按视频时长截）。
/// 起点相同的几章只留先写的那章（空区间会让整份章节作废）；全挤在同一时刻就当没分好，让调用方重问。
fn video_chapters(content: &str, last_ms: i64) -> Option<String> {
    let items: Vec<Value> = serde_json::from_str(content.trim()).ok()?;
    let mut chapters: Vec<(i64, String, String)> = items
        .iter()
        .filter_map(|item| {
            let start = parse_clock(item.get("start")?.as_str()?)?;
            let title = item.get("title")?.as_str()?.trim().to_string();
            let summary = item
                .get("summary")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string();
            Some((start, title, summary))
        })
        .collect();
    if chapters.is_empty() || chapters.len() != items.len() {
        return None;
    }
    let written = chapters.len();
    chapters.sort_by_key(|(start, _, _)| *start);
    chapters.dedup_by_key(|(start, _, _)| *start);
    if written > 1 && chapters.len() == 1 {
        return None;
    }
    let starts: Vec<i64> = chapters.iter().map(|(start, _, _)| *start).collect();
    let out: Vec<Value> = chapters
        .into_iter()
        .enumerate()
        .map(|(index, (start, title, summary))| {
            let end = starts
                .get(index + 1)
                .copied()
                .unwrap_or_else(|| (last_ms + 60_000).max(start + 1_000));
            json!({ "title": title, "summary": summary, "start_ms": start, "end_ms": end })
        })
        .collect();
    serde_json::to_string(&out).ok()
}

/// `mm:ss`（分钟可以到三位）/ `hh:mm:ss`（可以带方括号）→ 毫秒。
fn parse_clock(text: &str) -> Option<i64> {
    let text = text
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim();
    let parts: Vec<&str> = text.split(':').collect();
    if !(2..=3).contains(&parts.len()) {
        return None;
    }
    let mut total: i64 = 0;
    for (index, part) in parts.iter().enumerate() {
        let most = if index == 0 && parts.len() == 2 { 3 } else { 2 };
        if part.is_empty() || part.len() > most || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let value: i64 = part.parse().ok()?;
        if index > 0 && value >= 60 {
            return None;
        }
        total = total * 60 + value;
    }
    Some(total * 1000)
}

/// 讲稿里方括号中的时间，照原样、按出现的先后。长讲稿喂的是分块提要，时间不一定在行首
/// （「1. [58:10] …」），所以不只看行首。
fn clocks(context: &str) -> impl Iterator<Item = &str> {
    context
        .split('[')
        .skip(1)
        .filter_map(|rest| rest.split_once(']').map(|(inner, _)| inner))
        .filter(|inner| parse_clock(inner).is_some())
}

/// 讲稿里最晚的那个时间。
fn last_clock_ms(context: &str) -> Option<i64> {
    clocks(context).filter_map(parse_clock).max()
}

/// 时间段收成起点（`[00:12 - 05:22]` → `[00:12]`），单独占一行的时间戳接回上一行末尾。
fn tidy_timestamps(markdown: &str) -> String {
    let collapsed = collapse_ranges(markdown);
    let mut lines: Vec<String> = Vec::new();
    for line in collapsed.lines() {
        let bare = line.trim();
        let only_stamps = !bare.is_empty()
            && bare.starts_with('[')
            && bare.split_whitespace().all(|word| {
                word.starts_with('[') && word.ends_with(']') && parse_clock(word).is_some()
            });
        if only_stamps {
            if let Some(previous) = lines.iter_mut().rev().find(|line| !line.trim().is_empty()) {
                previous.truncate(previous.trim_end().len());
                previous.push(' ');
                previous.push_str(bare);
                continue;
            }
        }
        lines.push(line.to_string());
    }
    let mut out = lines.join("\n");
    if markdown.ends_with('\n') {
        out.push('\n');
    }
    out
}

fn collapse_ranges(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(open) = rest.find('[') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let Some(close) = after.find(']') else {
            out.push_str(&rest[open..]);
            return out;
        };
        let inner = &after[..close];
        let first = inner
            .split(['-', '–', '—', '~', '～', '至', '到'])
            .map(str::trim)
            .collect::<Vec<_>>();
        if first.len() == 2 && first.iter().all(|part| parse_clock(part).is_some()) {
            out.push('[');
            out.push_str(first[0]);
            out.push(']');
        } else {
            out.push('[');
            out.push_str(inner);
            out.push(']');
        }
        rest = &after[close + 1..];
    }
    out.push_str(rest);
    out
}

fn find_model(req: &ChatRequest) -> AppResult<&'static LocalLlm> {
    find(&req.model).ok_or_else(|| {
        AppError::Config(format!(
            "本机小模型里没有「{}」，在 设置 → 大模型 重新选一档",
            req.model
        ))
    })
}

/// 非流式请求。服务中途死了（内存不够被系统杀掉）就重起再试一次，连着两次失败才报错。
pub async fn complete(req: &ChatRequest, max_tokens: Option<u32>) -> AppResult<ChatResponse> {
    let model = find_model(req)?;
    let (req, shape) = adapt(req);
    let _turn = turn().await;
    let body = request_body(
        &shape,
        crate::llm::openai::build_complete_body(
            &req,
            Some(max_tokens.unwrap_or(DEFAULT_MAX_TOKENS)),
            false,
        ),
    );
    let mut attempt = 0;
    loop {
        let base = ensure_server(model).await?;
        let url = format!("{base}/v1/chat/completions");
        let result = crate::llm::openai::complete_body_at(
            &url,
            crate::llm::openai::Auth::None,
            http(),
            &req,
            &body,
            "本机小模型",
        )
        .await;
        match result {
            Ok(mut response) => {
                response.content = finish(&shape, response.content);
                return Ok(response);
            }
            Err(error) if attempt == 0 => match server_died().await {
                Some(tail) => {
                    tracing::warn!(%error, %tail, "本机小模型中途退出，重起再试一次");
                    attempt += 1;
                }
                None => return Err(error),
            },
            Err(error) => return Err(error),
        }
    }
}

/// 流式请求。流水线用不着，测试连接、以后的笔记要用；中途断了不重试（半截已经交出去了）。
pub async fn complete_stream(
    req: &ChatRequest,
    cancel: &std::sync::atomic::AtomicBool,
    on_piece: &mut (dyn FnMut(StreamPiece) + Send),
    max_tokens: Option<u32>,
) -> AppResult<StreamOutcome> {
    let model = find_model(req)?;
    let _turn = turn().await;
    let body = request_body(
        &Shape::Plain,
        crate::llm::openai::build_streaming_body(
            req,
            Some(max_tokens.unwrap_or(DEFAULT_MAX_TOKENS)),
        ),
    );
    let base = ensure_server(model).await?;
    let url = format!("{base}/v1/chat/completions");
    crate::llm::openai::stream_body_at(
        &url,
        crate::llm::openai::Auth::None,
        http(),
        req,
        &body,
        cancel,
        on_piece,
        "本机小模型",
    )
    .await
}

// ---------------------------------------------------------------------------
// 测速与硬件

/// 测一次速度的结果，存在本机设置 [`SPEED_SETTING`] 里（按模型一条），设置页那一行写出来。
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename = "LocalLlmSpeed"))]
pub struct SpeedReport {
    pub model_id: String,
    /// 每秒写多少 token。
    pub tokens_per_second: f64,
    /// 每秒读多少 token（讲稿读进去的速度，长讲稿主要花在这）。
    pub prompt_tokens_per_second: f64,
    /// 起服务、把模型读进内存花了多久（毫秒）。已经在跑就是 0。
    pub load_ms: u64,
    /// 跑在哪：「GPU：Apple M2」或「CPU」。
    pub device: String,
    pub measured_at: i64,
}

/// 测速结果存在这里：JSON 对象，模型 id → [`SpeedReport`]。只在本机。
pub const SPEED_SETTING: &str = "local_llm_speed";

/// 慢于这个（token/秒）就建议换轻一档或在线模型：一讲的摘要要写十几分钟。
pub const SLOW_TOKENS_PER_SECOND: f64 = 8.0;

/// 读进去一段讲稿、写一小段，量出读和写的速度。
pub async fn speed_test(model_id: &str) -> AppResult<SpeedReport> {
    let model = find(model_id)
        .ok_or_else(|| AppError::Config(format!("本机小模型里没有「{model_id}」")))?;
    let _turn = turn().await;
    let started = Instant::now();
    let already = {
        let guard = SERVER.lock().await;
        guard
            .as_ref()
            .is_some_and(|server| server.model_id == model.id && server.child.is_running())
    };
    let base = ensure_server(model).await?;
    let load_ms = if already {
        0
    } else {
        started.elapsed().as_millis() as u64
    };
    let req = ChatRequest {
        model: model.id.to_string(),
        system: Some("你是课程笔记助手。".into()),
        cacheable_context: None,
        messages: vec![crate::llm::ChatMessage::user(SPEED_PROMPT)],
        temperature: 0.3,
        tools: Vec::new(),
        label: "local_speed_test",
    };
    let mut body = request_body(
        &Shape::Plain,
        crate::llm::openai::build_complete_body(&req, Some(160), false),
    );
    // 测速不看内容：别让它提前写完，量不准。
    body["ignore_eos"] = json!(true);
    let response = http()
        .post(format!("{base}/v1/chat/completions"))
        .json(&body)
        .send()
        .await
        .map_err(crate::llm::openai::request_error)?;
    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(crate::llm::openai::http_error("本机小模型", status, &text));
    }
    let value: Value = response
        .json()
        .await
        .map_err(|error| AppError::Other(error.to_string()))?;
    let (prompt_tps, predicted_tps) =
        parse_timings(&value).ok_or_else(|| AppError::Other("本机小模型没有报速度".into()))?;
    let device = {
        let guard = SERVER.lock().await;
        crate::pipeline::llama_asr::device_label(
            guard.as_ref().and_then(|server| server.device.as_deref()),
        )
    };
    Ok(SpeedReport {
        model_id: model.id.to_string(),
        tokens_per_second: round1(predicted_tps),
        prompt_tokens_per_second: round1(prompt_tps),
        load_ms,
        device,
        measured_at: chrono::Utc::now().timestamp_millis(),
    })
}

/// 测速用的一小段讲稿：够让它读一会儿，又不至于在慢机器上等太久。
const SPEED_PROMPT: &str = "下面是一段课堂讲稿，请用三五句话概括它讲了什么。\n\n\
[00:00] 今天我们讲一阶线性微分方程。先看它的标准形式，y 一撇加 P(x) 乘 y 等于 Q(x)。\n\
[00:18] 解这一类方程，最常用的办法是常数变易法，也可以直接套积分因子的公式。\n\
[00:41] 积分因子就是 e 的 P(x) 的积分次方。两边同时乘上它，左边正好凑成一个乘积的导数。\n\
[01:07] 然后两边积分，再除回去，就得到通解。注意别漏了积分常数 C，考试里这一步最容易丢分。\n\
[01:32] 我们来做一道例题：y 一撇加 y 除以 x 等于 x 的平方。这里 P(x) 是一除以 x，Q(x) 是 x 平方。\n\
[02:05] 积分因子是 e 的 ln x 次方，也就是 x。两边乘 x，左边变成 x 乘 y 的导数，右边是 x 的三次方。\n\
[02:36] 两边积分，x 乘 y 等于四分之一 x 的四次方加 C，所以 y 等于四分之一 x 的三次方加 C 除以 x。\n\
[03:02] 最后提醒一下，遇到伯努利方程，先做变量代换把它化成线性方程，再用今天的方法。";

fn parse_timings(value: &Value) -> Option<(f64, f64)> {
    let timings = value.get("timings")?;
    let prompt = timings.get("prompt_per_second")?.as_f64()?;
    let predicted = timings.get("predicted_per_second")?.as_f64()?;
    (predicted.is_finite() && predicted > 0.0).then_some((prompt.max(0.0), predicted))
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

/// 这台电脑的物理内存（字节）。拿不到就是 None（界面就不提内存）。
pub fn total_memory_bytes() -> Option<u64> {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        let mut size: u64 = 0;
        let mut len = std::mem::size_of::<u64>();
        let name = c"hw.memsize";
        // SAFETY: 名字是 NUL 结尾的常量，输出缓冲区就是一个 u64、长度如实给出。
        let ok = unsafe {
            libc::sysctlbyname(
                name.as_ptr(),
                (&mut size as *mut u64).cast(),
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        } == 0;
        ok.then_some(size).filter(|size| *size > 0)
    }
    #[cfg(target_os = "windows")]
    {
        windows_memory::total()
    }
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        // SAFETY: sysconf 只读系统参数。
        let (pages, page_size) = unsafe {
            (
                libc::sysconf(libc::_SC_PHYS_PAGES),
                libc::sysconf(libc::_SC_PAGESIZE),
            )
        };
        (pages > 0 && page_size > 0).then(|| pages as u64 * page_size as u64)
    }
    #[cfg(not(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "windows",
        target_os = "linux",
        target_os = "android"
    )))]
    {
        None
    }
}

#[cfg(target_os = "windows")]
mod windows_memory {
    #[repr(C)]
    struct MemoryStatusEx {
        length: u32,
        memory_load: u32,
        total_phys: u64,
        avail_phys: u64,
        total_page_file: u64,
        avail_page_file: u64,
        total_virtual: u64,
        avail_virtual: u64,
        avail_extended_virtual: u64,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(buffer: *mut MemoryStatusEx) -> i32;
    }

    pub fn total() -> Option<u64> {
        let mut status = MemoryStatusEx {
            length: std::mem::size_of::<MemoryStatusEx>() as u32,
            memory_load: 0,
            total_phys: 0,
            avail_phys: 0,
            total_page_file: 0,
            avail_page_file: 0,
            total_virtual: 0,
            avail_virtual: 0,
            avail_extended_virtual: 0,
        };
        // SAFETY: 结构体按 MEMORYSTATUSEX 的布局排、dwLength 如实填好，系统只往里写。
        let ok = unsafe { GlobalMemoryStatusEx(&mut status) } != 0;
        (ok && status.total_phys > 0).then_some(status.total_phys)
    }
}

/// 按内存推荐哪一档：16GB 起推荐标准，8GB 起推荐轻，再少就不推荐用（界面写一句会很卡）。
pub fn recommended_tier(total_memory: Option<u64>) -> Option<&'static str> {
    const GB: u64 = 1024 * 1024 * 1024;
    // 标称 16GB 的电脑系统报出来常常差一点（核显占走一块），按 15GB 算。
    match total_memory {
        None => Some(LIGHT.tier),
        Some(bytes) if bytes >= (STANDARD.recommended_ram_gb - 1) * GB => Some(STANDARD.tier),
        Some(bytes) if bytes >= (LIGHT.recommended_ram_gb - 1) * GB => Some(LIGHT.tier),
        Some(_) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(label: &'static str) -> ChatRequest {
        ChatRequest {
            model: LIGHT.id.into(),
            system: Some("s".into()),
            cacheable_context: None,
            messages: vec![crate::llm::ChatMessage::user("u")],
            temperature: 0.3,
            tools: Vec::new(),
            label,
        }
    }

    #[test]
    fn registry_files_are_pinned_and_mirrored_in_china() {
        for model in MODELS {
            assert!(model.id.starts_with("local:"));
            assert_eq!(model.file.sha256.len(), 64);
            assert!(model.file.size > 1_000_000_000);
            assert!(model.file.urls[0].starts_with("https://modelscope.cn/"));
            assert!(model
                .file
                .urls
                .iter()
                .any(|url| url.starts_with("https://hf-mirror.com/")));
            // Hugging Face 上的源钉在某一版提交上：同名文件以后换了内容，哈希也对不上。
            for url in model
                .file
                .urls
                .iter()
                .filter(|url| url.contains("huggingface.co"))
            {
                assert!(!url.contains("/resolve/main/"), "{url}");
            }
            // 本机模型的名字不能撞上目录里的在线模型，否则上下文预算会按在线模型的窗口算。
            assert!(crate::llm::catalog::lookup(model.id).is_none());
        }
        assert_eq!(find("local:qwen3.5-4b").unwrap().tier, "standard");
        assert!(find("qwen3.5-4b").is_none());
    }

    #[test]
    fn recognizes_the_local_profile_by_its_placeholder_address() {
        let mut profile = LlmProfile {
            id: "local".into(),
            name: "本机小模型".into(),
            kind: ProviderKind::Openai,
            base_url: format!("{LOCAL_BASE_URL}/"),
            model: STANDARD.id.into(),
            ..Default::default()
        };
        assert!(is_local_profile(&profile));
        profile.kind = ProviderKind::Ollama;
        assert!(!is_local_profile(&profile));
        profile.kind = ProviderKind::Openai;
        profile.base_url = "http://127.0.0.1:11434/v1".into();
        assert!(!is_local_profile(&profile));
    }

    #[test]
    fn only_takes_the_summarizing_tasks() {
        for model in MODELS {
            for task in [AiTask::Summary, AiTask::Mindmap, AiTask::Digest] {
                assert!(supports(model.id, task), "{} {task:?}", model.id);
            }
            for task in [
                AiTask::Notes,
                AiTask::Quiz,
                AiTask::Rag,
                AiTask::Correction,
                AiTask::Assistant,
                AiTask::Analysis,
            ] {
                assert!(!supports(model.id, task), "{} {task:?}", model.id);
            }
        }
        assert!(supports(STANDARD.id, AiTask::Chapters));
        assert!(!supports(LIGHT.id, AiTask::Chapters));
    }

    #[test]
    fn request_body_turns_thinking_off_and_constrains_chapters_to_a_json_array() {
        let base = json!({"model": "m", "messages": []});
        let chapters = request_body(
            &Shape::VideoChapters {
                last_ms: 0,
                starts: vec!["00:00".into(), "105:20".into(), "00:00".into()],
            },
            base.clone(),
        );
        assert_eq!(chapters["chat_template_kwargs"]["enable_thinking"], false);
        let schema = &chapters["response_format"]["json_schema"]["schema"];
        assert_eq!(schema["type"], "array");
        assert_eq!(
            schema["items"]["required"],
            json!(["title", "summary", "start"])
        );
        assert!(chapters.get("presence_penalty").is_none());
        // 开始时间只能从讲稿里真有的挑；讲稿里没有时间才只管格式。
        assert_eq!(
            schema["items"]["properties"]["start"]["enum"],
            json!(["00:00", "105:20"])
        );
        assert_eq!(start_schema(&[])["pattern"], CLOCK_PATTERN);

        let document = request_body(&Shape::DocumentChapters, base.clone());
        assert_eq!(
            document["response_format"]["json_schema"]["schema"]["items"],
            json!({"type": "object"})
        );

        let summary = request_body(&Shape::Markdown, base);
        assert_eq!(summary["chat_template_kwargs"]["enable_thinking"], false);
        assert!(summary.get("response_format").is_none());
        assert!(summary["presence_penalty"].as_f64().unwrap() > 0.0);
    }

    #[test]
    fn video_chapters_ask_for_clock_times_and_come_back_in_milliseconds() {
        let prompt = crate::llm::prompts::chapters_request(
            LIGHT.id,
            "[00:00] 开场\n[01:40] 讲需求\n[14:55] 下课",
            None,
        );
        let (adapted, shape) = adapt(&prompt);
        assert_eq!(
            shape,
            Shape::VideoChapters {
                last_ms: 895_000,
                starts: vec!["00:00".into(), "01:40".into(), "14:55".into()],
            }
        );
        assert!(adapted
            .messages
            .last()
            .unwrap()
            .content
            .ends_with(VIDEO_CHAPTERS_HINT));
        // 共享的讲稿前缀不动。
        assert_eq!(adapted.cacheable_context, prompt.cacheable_context);

        let answer = r#"[{"title":"需求","summary":"讲需求","start":"01:40"},
                        {"title":"开场","summary":"","start":"00:00"}]"#;
        let parsed = crate::pipeline::ai::parse_chapters(&finish(&shape, answer.into())).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!((parsed[0].start_ms, parsed[0].end_ms), (0, 100_000));
        assert_eq!((parsed[1].start_ms, parsed[1].end_ms), (100_000, 955_000));
        // 不是想要的形状就原样交回，让调用方带着错误重问。
        assert_eq!(finish(&shape, "不是 JSON".into()), "不是 JSON");
    }

    #[test]
    fn summaries_and_mindmaps_get_a_timestamp_hint_and_other_requests_stay_as_they_are() {
        for (label, hint) in [("summary", SUMMARY_HINT), ("mindmap", MINDMAP_HINT)] {
            let (adapted, shape) = adapt(&request(label));
            assert_eq!(shape, Shape::Markdown);
            assert_eq!(adapted.messages.last().unwrap().content, format!("u{hint}"));
            assert_eq!(adapted.system.as_deref(), Some("s"));
        }
        let (adapted, shape) = adapt(&request("digest"));
        assert_eq!(shape, Shape::Plain);
        assert_eq!(adapted.messages.last().unwrap().content, "u");
        // 不是 Markdown 的回答原样交回。
        assert_eq!(
            finish(&Shape::Plain, "[00:12 - 05:22]".into()),
            "[00:12 - 05:22]"
        );
    }

    /// 讲稿行首的分钟不进位成小时：100 分钟以后是三位数。
    #[test]
    fn lectures_past_a_hundred_minutes_keep_their_times() {
        assert_eq!(parse_clock("[105:20]"), Some(6_320_000));
        assert_eq!(parse_clock("1050:20"), None);
        assert_eq!(parse_clock("105:20:10"), None);
        assert_eq!(
            tidy_timestamps("- 小结 [105:20 - 110:00]"),
            "- 小结 [105:20]"
        );
        let shape = Shape::VideoChapters {
            last_ms: 7_200_000,
            starts: Vec::new(),
        };
        let answer = r#"[{"title":"前半","summary":"","start":"00:00"},
                        {"title":"后半","summary":"","start":"105:20"}]"#;
        let parsed = crate::pipeline::ai::parse_chapters(&finish(&shape, answer.into())).unwrap();
        assert_eq!((parsed[0].start_ms, parsed[0].end_ms), (0, 6_320_000));
        assert_eq!(parsed[1].end_ms, 7_260_000);
    }

    #[test]
    fn the_last_time_is_found_in_digests_too() {
        assert_eq!(last_clock_ms("[00:00] 开场\n[14:55] 下课"), Some(895_000));
        // 分块提要里时间不在行首，也不一定按先后排。
        assert_eq!(
            last_clock_ms("要点：…\n1. [58:10] 原句\n- [57:00] 原句 [注]"),
            Some(3_490_000)
        );
        assert_eq!(last_clock_ms("没有时间"), None);
    }

    #[test]
    fn chapters_that_start_together_collapse_instead_of_voiding_the_answer() {
        let shape = Shape::VideoChapters {
            last_ms: 600_000,
            starts: Vec::new(),
        };
        let answer = r#"[{"title":"A","summary":"","start":"00:00"},
                        {"title":"B","summary":"","start":"05:10"},
                        {"title":"C","summary":"","start":"05:10"}]"#;
        let parsed = crate::pipeline::ai::parse_chapters(&finish(&shape, answer.into())).unwrap();
        let titles: Vec<_> = parsed.iter().map(|one| one.title.as_str()).collect();
        assert_eq!(titles, ["A", "B"]);
        assert!(parsed.iter().all(|one| one.end_ms > one.start_ms));
        // 全挤在同一时刻：原样交回，让调用方重问。
        let stuck = r#"[{"title":"A","summary":"","start":"00:00"},{"title":"B","summary":"","start":"00:00"}]"#;
        assert_eq!(finish(&shape, stuck.into()), stuck);
    }

    /// 真的起 llama-server 跑一遍（PATH 里要有它，`LOCAL_LLM_ROOT/llm/` 下放好两档的模型文件）：
    /// 章节过 100 分钟、两档同时要也不互相杀、退出时载入中的进程也收得掉。
    /// `cargo test --lib real_local_llm -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn real_local_llm() {
        let root = PathBuf::from(std::env::var("LOCAL_LLM_ROOT").unwrap());
        let db = Db::connect_and_migrate(&crate::db::test_db_path("real_local_llm"))
            .await
            .unwrap();
        crate::pipeline::model_store::remember_app_data(&root);
        init(db);
        let transcript = "[00:00] 今天讲一阶线性微分方程，先看标准形式。\n\
                          [02:10] 标准形式是 y 撇加 P(x) y 等于 Q(x)。\n\
                          [40:05] 接下来讲积分因子法，两边乘上 e 的 P 积分次方。\n\
                          [41:30] 左边正好是一个乘积的导数。\n\
                          [105:20] 休息完我们讲伯努利方程，先做变量代换。\n\
                          [107:45] 代换以后就化成线性方程，再用积分因子。";
        let mut chapters = crate::llm::prompts::chapters_request(STANDARD.id, transcript, None);
        chapters.model = STANDARD.id.into();
        let (written, speed) = tokio::join!(complete(&chapters, None), speed_test(LIGHT.id));
        let written = written.unwrap().content;
        eprintln!("{written}\n{:?}", speed.unwrap());
        let parsed = crate::pipeline::ai::parse_chapters(&written).unwrap();
        let spoken: Vec<i64> = clocks(transcript).filter_map(parse_clock).collect();
        assert!(parsed.iter().all(|one| spoken.contains(&one.start_ms)));
        assert!(parsed.iter().all(|one| one.end_ms > one.start_ms));

        // 还在载入时退出：进程也要收掉。
        drop(exclusive().await);
        let loading = tokio::spawn(speed_test(STANDARD.id));
        tokio::time::sleep(Duration::from_millis(500)).await;
        crate::sidecar::kill_all_servers();
        assert!(loading.await.unwrap().is_err());
        assert!(SERVER.lock().await.is_none());
    }

    #[test]
    fn document_chapters_keep_their_page_numbers() {
        let prompt = crate::llm::prompts::document_chapters_request(LIGHT.id, "[p.1] 第一章");
        let (adapted, shape) = adapt(&prompt);
        assert_eq!(shape, Shape::DocumentChapters);
        assert_eq!(
            adapted.messages.last().unwrap().content,
            prompt.messages.last().unwrap().content
        );
    }

    #[test]
    fn markdown_timestamps_collapse_ranges_and_rejoin_their_line() {
        let raw = "## 核心要点\n\n*   **需求**：价格越高需求量越少。\n    [00:12 - 05:22]\n\
                   *   **均衡**：交点 [07:41～09:13]\n- 弹性 [13:49]\n[注] 不是时间\n";
        assert_eq!(
            tidy_timestamps(raw),
            "## 核心要点\n\n*   **需求**：价格越高需求量越少。 [00:12]\n\
             *   **均衡**：交点 [07:41]\n- 弹性 [13:49]\n[注] 不是时间\n"
        );
        assert_eq!(parse_clock("1:02:03"), Some(3_723_000));
        assert_eq!(parse_clock("[00:61]"), None);
    }

    #[test]
    fn reads_speed_from_llama_server_timings() {
        let value =
            json!({"timings": {"prompt_per_second": 210.44, "predicted_per_second": 17.26}});
        assert_eq!(parse_timings(&value), Some((210.44, 17.26)));
        assert_eq!(parse_timings(&json!({})), None);
        assert_eq!(
            parse_timings(
                &json!({"timings": {"prompt_per_second": 1.0, "predicted_per_second": 0.0}})
            ),
            None
        );
    }

    #[test]
    fn recommends_a_tier_by_memory() {
        const GB: u64 = 1024 * 1024 * 1024;
        assert_eq!(recommended_tier(Some(32 * GB)), Some("standard"));
        assert_eq!(recommended_tier(Some(15 * GB + GB / 2)), Some("standard"));
        assert_eq!(recommended_tier(Some(8 * GB)), Some("light"));
        assert_eq!(recommended_tier(Some(4 * GB)), None);
        assert_eq!(recommended_tier(None), Some("light"));
    }

    #[test]
    fn context_budget_leaves_room_for_prompt_and_output() {
        assert!(context_budget_chars() < CONTEXT_TOKENS);
        assert!(context_budget_chars() > 10_000);
    }
}
