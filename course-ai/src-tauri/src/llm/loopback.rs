//! 在浏览器里登录、回调回到本机的那一段：ChatGPT 套餐、Hugging Face、OpenRouter 三处共用。
//!
//! - **端口**只开在回环地址上（RFC 8252 §7.3：本地应用用回环地址接授权码，端口可以随便挑）。
//!   回调地址写 `localhost` 的（OpenRouter），浏览器可能先试 `::1`，所以能开就在 `[::1]` 的同一个端口
//!   再听一份；开不了也不要紧，浏览器会退回 127.0.0.1。
//! - **每个连接单独处理**：浏览器会预连接、会顺手要 favicon，一个连上了不说话的连接不能挡住真正的回调。
//!   只有 `GET <约定的路径>` 才把查询参数交给登录那边，由它判断是不是这一轮的（state 对不对），
//!   再由它决定浏览器里显示哪一页。
//! - **一轮登录**在后台等（有超时），前端隔两秒来问一次结果；结论只交一次。同一种登录同一时刻只留一轮：
//!   重新开始会掐掉旧的（它占着回调端口）。

use crate::error::{AppError, AppResult};
use base64::Engine as _;
use rand::RngCore as _;
use sha2::Digest as _;
use std::collections::HashMap;
use std::future::Future;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// 随机串（URL 安全的 base64）：state、nonce、PKCE 的 code_verifier。
pub(crate) fn random_token(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buf)
}

/// PKCE（S256）：code_verifier 的 SHA-256，URL 安全的 base64、不补等号。
pub(crate) fn pkce_challenge(verifier: &str) -> String {
    let digest = sha2::Sha256::digest(verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
}

/// 开好的回调端口。
pub(crate) struct Listeners {
    pub port: u16,
    sockets: Vec<tokio::net::TcpListener>,
}

/// 按顺序试这几个端口（0 = 让系统挑），在 127.0.0.1 上开第一个开得了的。
/// `also_ipv6`：回调地址写的是 `localhost` 时，再在 `[::1]` 的同一个端口听一份。
pub(crate) async fn bind(ports: &[u16], also_ipv6: bool) -> AppResult<Listeners> {
    for port in ports {
        let Ok(v4) = tokio::net::TcpListener::bind(("127.0.0.1", *port)).await else {
            continue;
        };
        let port = v4.local_addr()?.port();
        let mut sockets = vec![v4];
        if also_ipv6 {
            if let Ok(v6) = tokio::net::TcpListener::bind(("::1", port)).await {
                sockets.push(v6);
            }
        }
        return Ok(Listeners { port, sockets });
    }
    Err(AppError::Other(
        "本机开不了接收登录回调的端口（127.0.0.1），请稍后再试".into(),
    ))
}

/// 一次回调：查询参数，和拿来回一页给浏览器的通道。
pub(crate) type Callback = (Vec<(String, String)>, tokio::sync::oneshot::Sender<Page>);

/// 在回调端口上收浏览器回来的请求。丢掉它就关掉端口。
pub(crate) struct Callbacks {
    rx: tokio::sync::mpsc::Receiver<Callback>,
    _accept: Vec<AbortOnDrop>,
}

impl Callbacks {
    /// `path`：只认这个路径（比如 `/auth/callback`），别的一律 404。
    pub(crate) fn listen(listeners: Listeners, path: impl Into<String>) -> Self {
        let path: std::sync::Arc<str> = path.into().into();
        let (tx, rx) = tokio::sync::mpsc::channel::<Callback>(4);
        let accept = listeners
            .sockets
            .into_iter()
            .map(|listener| {
                let (tx, path) = (tx.clone(), path.clone());
                let task = tokio::spawn(async move {
                    loop {
                        match listener.accept().await {
                            Ok((socket, _)) => {
                                tokio::spawn(handle_connection(socket, tx.clone(), path.clone()));
                            }
                            Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
                        }
                    }
                });
                AbortOnDrop(task.abort_handle())
            })
            .collect();
        Self {
            rx,
            _accept: accept,
        }
    }

    pub(crate) async fn next(&mut self) -> Option<Callback> {
        self.rx.recv().await
    }
}

/// 回调连接：读请求行，路径对上就把参数交给登录那边、等它给出页面；别的路径 404。
async fn handle_connection(
    mut socket: tokio::net::TcpStream,
    tx: tokio::sync::mpsc::Sender<Callback>,
    path: std::sync::Arc<str>,
) {
    let mut raw = Vec::new();
    let mut buf = [0u8; 2048];
    let read = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let n = socket.read(&mut buf).await.unwrap_or(0);
            if n == 0 {
                return false;
            }
            raw.extend_from_slice(&buf[..n]);
            if raw.windows(4).any(|w| w == b"\r\n\r\n") {
                return true;
            }
            if raw.len() > 16 * 1024 {
                return false;
            }
        }
    })
    .await;
    if !matches!(read, Ok(true)) {
        return;
    }
    let head = String::from_utf8_lossy(&raw);
    let mut start = head.lines().next().unwrap_or_default().split(' ');
    let method = start.next().unwrap_or_default();
    let target = start.next().unwrap_or_default();
    let page = match callback_params(method, target, &path) {
        Some(params) => {
            let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
            if tx.send((params, reply_tx)).await.is_err() {
                Page::stale()
            } else {
                reply_rx.await.unwrap_or_else(|_| Page::stale())
            }
        }
        None => Page::not_found(),
    };
    let _ = socket.write_all(page.render().as_bytes()).await;
    let _ = socket.shutdown().await;
}

/// `GET <path>?…` 的查询参数（保留重复的，交给登录那边判断）；别的方法、别的路径是 None。
pub(crate) fn callback_params(
    method: &str,
    target: &str,
    path: &str,
) -> Option<Vec<(String, String)>> {
    if method != "GET" {
        return None;
    }
    let url = reqwest::Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
    if url.path() != path {
        return None;
    }
    Some(
        url.query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect(),
    )
}

/// 浏览器里那一页。
pub(crate) struct Page {
    status: &'static str,
    title: String,
    /// 已经是 HTML（调用方负责转义自己拼进去的东西）。
    body: String,
}

impl Page {
    /// 登录成功（或说得清的结果）：标题 + 一段说明（HTML）。
    pub(crate) fn done(title: impl Into<String>, body_html: impl Into<String>) -> Self {
        Self {
            status: "200 OK",
            title: title.into(),
            body: body_html.into(),
        }
    }

    /// 没连上：标题 + 原因（纯文本，这里转义）。
    pub(crate) fn failed(title: impl Into<String>, message: &str) -> Self {
        Self {
            status: "200 OK",
            title: title.into(),
            body: html_escape(message),
        }
    }

    /// 不是这一轮的回调（state 不对），或者这一轮已经结束了。
    pub(crate) fn stale() -> Self {
        Self {
            status: "400 Bad Request",
            title: "这个登录链接已经用过或过期了".into(),
            body: "回到 CoursePilot 重新登录。".into(),
        }
    }

    fn not_found() -> Self {
        Self {
            status: "404 Not Found",
            title: "CoursePilot".into(),
            body: String::new(),
        }
    }

    pub(crate) fn render(&self) -> String {
        let html = format!(
            "<!doctype html><html lang=\"zh\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>CoursePilot</title><body style=\"font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.6;color:#222\"><h2 style=\"font-weight:600\">{}</h2><p>{}</p></body></html>",
            html_escape(&self.title),
            self.body
        );
        format!(
            "HTTP/1.1 {}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            self.status,
            html.len(),
            html
        )
    }
}

/// 回到应用的那句话（中英各一句）。
pub(crate) const BACK_TO_APP: &str =
    "可以关掉这个页面，回到 CoursePilot。<br>You can close this tab and return to CoursePilot.";

pub(crate) fn html_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub(crate) struct AbortOnDrop(pub tokio::task::AbortHandle);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

struct Pending<T> {
    outcome: Option<Result<T, String>>,
    abort: Option<tokio::task::AbortHandle>,
}

/// 进行中的登录（某一种登录一张表）。前端拿编号来问结果。
pub(crate) struct Logins<T> {
    map: std::sync::Mutex<HashMap<String, Pending<T>>>,
}

impl<T: Send + 'static> Logins<T> {
    pub(crate) fn new() -> Self {
        Self {
            map: std::sync::Mutex::new(HashMap::new()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Pending<T>>> {
        self.map.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 掐掉还在等的那轮，把它占着的端口让出来。开新端口之前先调它。
    pub(crate) fn abort_all(&self) {
        for (_, entry) in self.lock().drain() {
            if let Some(abort) = entry.abort {
                abort.abort();
            }
        }
    }

    /// 在后台等这一轮登录（超时就算失败，`timeout_message` 是给用户看的原因），返回编号。
    pub(crate) fn spawn<F>(
        &'static self,
        timeout: Duration,
        timeout_message: &'static str,
        login: F,
    ) -> String
    where
        F: Future<Output = Result<T, String>> + Send + 'static,
    {
        let id = uuid::Uuid::new_v4().to_string();
        self.lock().insert(
            id.clone(),
            Pending {
                outcome: None,
                abort: None,
            },
        );
        let task_id = id.clone();
        let task = tokio::spawn(async move {
            let outcome = match tokio::time::timeout(timeout, login).await {
                Ok(outcome) => outcome,
                Err(_) => Err(timeout_message.to_string()),
            };
            if let Some(entry) = self.lock().get_mut(&task_id) {
                entry.outcome = Some(outcome);
                entry.abort = None;
            }
        });
        // 这一轮可能已经有结论了（立刻失败）：那就不用再记着怎么掐掉它。
        if let Some(entry) = self.lock().get_mut(&id) {
            if entry.outcome.is_none() {
                entry.abort = Some(task.abort_handle());
            }
        }
        id
    }

    /// 完了返回结果；还在等是 None（前端隔两秒再问）；失败报原因。结论只交一次。
    pub(crate) fn poll(&self, id: &str) -> AppResult<Option<T>> {
        let mut pending = self.lock();
        let Some(entry) = pending.get(id) else {
            return Err(AppError::Other("这次登录已经结束了，请重新登录".into()));
        };
        if entry.outcome.is_none() {
            return Ok(None);
        }
        match pending.remove(id).and_then(|entry| entry.outcome) {
            Some(Ok(value)) => Ok(Some(value)),
            Some(Err(message)) => Err(AppError::Other(message)),
            None => Ok(None),
        }
    }

    /// 不等了：关掉回调端口。
    pub(crate) fn cancel(&self, id: &str) {
        if let Some(entry) = self.lock().remove(id) {
            if let Some(abort) = entry.abort {
                abort.abort();
            }
        }
    }
}

/// 发现文档这类地方给的地址，只在和登录服务同一个源（协议 + 主机 + 端口）时才用。
pub(crate) fn same_origin(url: &str, base: &str) -> bool {
    match (reqwest::Url::parse(url), reqwest::Url::parse(base)) {
        (Ok(a), Ok(b)) => a.origin() == b.origin(),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::LazyLock;

    fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn only_get_requests_to_the_callback_path_carry_parameters() {
        assert_eq!(
            callback_params(
                "GET",
                "/auth/callback?code=a%2Bb&state=s&state=t",
                "/auth/callback"
            ),
            Some(pairs(&[("code", "a+b"), ("state", "s"), ("state", "t")]))
        );
        assert_eq!(
            callback_params("GET", "/favicon.ico", "/auth/callback"),
            None
        );
        assert_eq!(
            callback_params("POST", "/auth/callback?code=a", "/auth/callback"),
            None
        );
        // 路径要整段对上：前缀、多一段都不算。
        assert_eq!(callback_params("GET", "/cb/abc/x?code=1", "/cb/abc"), None);
        assert_eq!(
            callback_params("GET", "/cb/abc?code=1", "/cb/abc"),
            Some(pairs(&[("code", "1")]))
        );
    }

    #[test]
    fn pages_escape_what_they_did_not_write() {
        assert!(Page::failed("没连上", "<script>")
            .render()
            .contains("&lt;script&gt;"));
        assert!(Page::done("<b>", "x").render().contains("&lt;b&gt;"));
        let page = Page::done("好了", BACK_TO_APP).render();
        assert!(page.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(page.contains("Cache-Control: no-store"));
        assert!(Page::stale().render().starts_with("HTTP/1.1 400"));
    }

    #[test]
    fn pkce_challenge_matches_the_rfc_example() {
        // RFC 7636 附录 B 的例子。
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        let token = random_token(32);
        assert_eq!(token.len(), 43);
        assert_ne!(token, random_token(32));
    }

    #[test]
    fn same_origin_compares_scheme_host_and_port() {
        assert!(same_origin(
            "https://auth.openai.com/oauth/revoke",
            "https://auth.openai.com"
        ));
        assert!(!same_origin(
            "https://evil.example/revoke",
            "https://auth.openai.com"
        ));
        assert!(!same_origin(
            "http://auth.openai.com/revoke",
            "https://auth.openai.com"
        ));
        assert!(!same_origin("not a url", "https://auth.openai.com"));
    }

    static TEST_LOGINS: LazyLock<Logins<u32>> = LazyLock::new(Logins::new);

    /// 一轮登录：回调到了之前问是 None，到了交一次结论；取消、超时都说清楚。
    #[tokio::test]
    async fn a_login_reports_its_outcome_once() {
        let listeners = bind(&[0], true).await.unwrap();
        let port = listeners.port;
        let mut callbacks = Callbacks::listen(listeners, "/cb");
        let id = TEST_LOGINS.spawn(Duration::from_secs(5), "超时了", async move {
            while let Some((params, reply)) = callbacks.next().await {
                if !params.iter().any(|(k, v)| k == "state" && v == "ok") {
                    let _ = reply.send(Page::stale());
                    continue;
                }
                let _ = reply.send(Page::done("好了", BACK_TO_APP));
                return Ok(7);
            }
            Err("端口关了".into())
        });
        assert_eq!(TEST_LOGINS.poll(&id).unwrap(), None);
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let get = |path: String| {
            let client = client.clone();
            async move {
                let resp = client.get(path).send().await.unwrap();
                (resp.status().as_u16(), resp.text().await.unwrap())
            }
        };
        assert_eq!(
            get(format!("http://127.0.0.1:{port}/favicon.ico")).await.0,
            404
        );
        assert_eq!(
            get(format!("http://127.0.0.1:{port}/cb?state=bad")).await.0,
            400
        );
        assert_eq!(TEST_LOGINS.poll(&id).unwrap(), None);
        let (status, page) = get(format!("http://127.0.0.1:{port}/cb?state=ok")).await;
        assert_eq!(status, 200);
        assert!(page.contains("好了"));
        let mut outcome = None;
        for _ in 0..200 {
            if let Some(value) = TEST_LOGINS.poll(&id).unwrap() {
                outcome = Some(value);
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(outcome, Some(7));
        assert!(TEST_LOGINS.poll(&id).is_err());

        let slow = TEST_LOGINS.spawn(Duration::from_millis(20), "超时了", async {
            std::future::pending::<Result<u32, String>>().await
        });
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(TEST_LOGINS.poll(&slow).unwrap_err().to_string(), "超时了");

        let cancelled = TEST_LOGINS.spawn(Duration::from_secs(5), "超时了", async {
            std::future::pending::<Result<u32, String>>().await
        });
        TEST_LOGINS.cancel(&cancelled);
        assert!(TEST_LOGINS.poll(&cancelled).is_err());
    }
}
