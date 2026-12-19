//! 测试用的假服务（只在测试里编译）：按「方法 + 路径」回固定应答，记下收到的每个请求。
//! 登录、令牌、模型目录这类接口的测试共用。

use crate::db::Db;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// 假服务收到的一次请求。
#[derive(Debug, Clone)]
pub(crate) struct Seen {
    pub method: String,
    pub path: String,
    pub headers: HashMap<String, String>,
    pub body: String,
}

/// 一条假路由：方法 + 路径（不含查询串）→ 状态码、Content-Type、应答体（`{base}` 换成假服务地址）。
/// 同一路径给了几条时按顺序一次用一条，最后一条一直用。
pub(crate) type Route = (&'static str, String, u16, &'static str, String);
pub(crate) type Routes = Arc<Mutex<Vec<Route>>>;

pub(crate) fn route(
    method: &'static str,
    path: &str,
    status: u16,
    ctype: &'static str,
    body: impl Into<String>,
) -> Route {
    (method, path.to_string(), status, ctype, body.into())
}

pub(crate) async fn serve(routes: Vec<Route>) -> (String, Arc<Mutex<Vec<Seen>>>, Routes) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::<Seen>::new()));
    let routes: Routes = Arc::new(Mutex::new(routes));
    let (log, table, origin) = (seen.clone(), routes.clone(), base.clone());
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let (log, table, origin) = (log.clone(), table.clone(), origin.clone());
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                let header_end = loop {
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    if let Some(at) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        break at + 4;
                    }
                };
                let head = String::from_utf8_lossy(&raw[..header_end]).to_string();
                let mut lines = head.split("\r\n");
                let mut start = lines.next().unwrap_or_default().split(' ');
                let method = start.next().unwrap_or_default().to_string();
                let path = start.next().unwrap_or_default().to_string();
                let headers: HashMap<String, String> = lines
                    .filter_map(|line| line.split_once(':'))
                    .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
                    .collect();
                let length: usize = headers
                    .get("content-length")
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
                while raw.len() < header_end + length {
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                }
                let body = String::from_utf8_lossy(&raw[header_end..]).to_string();
                let bare = path.split('?').next().unwrap_or_default().to_string();
                let reply = {
                    let mut routes = table.lock().unwrap();
                    let matching: Vec<usize> = routes
                        .iter()
                        .enumerate()
                        .filter(|(_, r)| r.0 == method && r.1 == bare)
                        .map(|(i, _)| i)
                        .collect();
                    match matching.as_slice() {
                        [] => (404, "text/plain", "no route".to_string()),
                        [only] => {
                            let r = &routes[*only];
                            (r.2, r.3, r.4.clone())
                        }
                        [first, ..] => {
                            let r = routes.remove(*first);
                            (r.2, r.3, r.4)
                        }
                    }
                };
                log.lock().unwrap().push(Seen {
                    method,
                    path,
                    headers,
                    body,
                });
                let text = reply.2.replace("{base}", &origin);
                let response = format!(
                    "HTTP/1.1 {} X\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    reply.0,
                    reply.1,
                    text.len(),
                    text
                );
                let _ = socket.write_all(response.as_bytes()).await;
            });
        }
    });
    (base, seen, routes)
}

pub(crate) fn plain_client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

pub(crate) async fn temp_db() -> (Db, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::connect_and_migrate(&dir.path().join("t.db"))
        .await
        .unwrap();
    (db, dir)
}

pub(crate) fn form(body: &str) -> HashMap<String, String> {
    reqwest::Url::parse(&format!("http://x/?{body}"))
        .unwrap()
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}

pub(crate) fn query(url: &str) -> HashMap<String, String> {
    reqwest::Url::parse(url)
        .unwrap()
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}
