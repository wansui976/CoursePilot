//! 用 OpenRouter 账号登录拿 Key（OpenRouter 官方的 OAuth PKCE）：不用去网站上建 Key 再粘贴，
//! 在浏览器里点一下授权，OpenRouter 给这个账号发一把 Key，记在用户自己的 OpenRouter 余额上。
//!
//! 接法照 OpenRouter 的说明（OAuth PKCE）：浏览器打开 `openrouter.ai/auth?callback_url=…&code_challenge=…
//! &code_challenge_method=S256`，用户同意后跳回 `callback_url?code=…`，再拿授权码和 code_verifier
//! POST 到 `/api/v1/auth/keys` 换出 `key`。不用注册应用；回调可以是本机任意端口的 `localhost`。
//!
//! OpenRouter 的回调不带 state，所以把这一轮的随机串放进回调路径（`/openrouter/<随机串>`）：
//! 别的网页猜不到路径，也就打断不了这一轮。拿到的 Key 交给设置页，和用户自己粘贴的 Key 一样存进
//! 这份配置（钥匙串），之后就是普通的 OpenRouter 配置。

use crate::error::{AppError, AppResult};
use crate::llm::loopback::{self, Callbacks, Logins, Page};
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::LazyLock;
use std::time::Duration;

const SITE: &str = "https://openrouter.ai";
const CALLBACK_PORTS: &[u16] = &[0];
const LOGIN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// OpenRouter 用这两个头认出是哪个应用（授权页和用量统计里显示的名字）。
const APP_URL: &str = "https://github.com/wansui976/CoursePilot";
const APP_TITLE: &str = "CoursePilot";

/// 登录要用的地址。测试里换成假服务。
#[derive(Debug, Clone)]
pub(crate) struct Endpoints {
    pub site: String,
}

impl Endpoints {
    pub(crate) fn official() -> Self {
        Self { site: SITE.into() }
    }
    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.site.trim_end_matches('/'))
    }
}

fn client() -> AppResult<reqwest::Client> {
    crate::net_proxy::client_builder()
        .timeout(REQUEST_TIMEOUT)
        .connect_timeout(crate::llm::factory::LLM_CONNECT_TIMEOUT)
        // 换 Key 的接口不跟跳转：跳到别处的地址不该收到授权码。
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| AppError::Other(format!("无法创建网络客户端：{error}")))
}

/// 一次登录要记住的东西。
#[derive(Debug, Clone)]
pub(crate) struct Flow {
    /// 回调路径里的随机串：只有这一轮知道。
    pub state: String,
    pub verifier: String,
    pub port: u16,
}

impl Flow {
    pub(crate) fn new(port: u16) -> Self {
        Self {
            state: loopback::random_token(24),
            verifier: loopback::random_token(64),
            port,
        }
    }

    fn path(&self) -> String {
        format!("/openrouter/{}", self.state)
    }

    /// OpenRouter 的示例回调写的是 `localhost`；浏览器先试哪个回环地址都接得住（见 `loopback::bind`）。
    pub(crate) fn callback_url(&self) -> String {
        format!("http://localhost:{}{}", self.port, self.path())
    }

    pub(crate) fn authorize_url(&self, endpoints: &Endpoints) -> String {
        let mut url = reqwest::Url::parse(&endpoints.url("/auth")).expect("固定地址能解析");
        url.query_pairs_mut()
            .append_pair("callback_url", &self.callback_url())
            .append_pair("code_challenge", &loopback::pkce_challenge(&self.verifier))
            .append_pair("code_challenge_method", "S256");
        url.to_string()
    }

    /// 回调路径已经对上了（就是这一轮）：给出授权码，或者说得清的原因。
    pub(crate) fn read_callback(&self, params: &[(String, String)]) -> Result<String, String> {
        let mut codes = params.iter().filter(|(key, _)| key == "code");
        match (codes.next(), codes.next()) {
            (Some((_, code)), None) if !code.is_empty() => Ok(code.clone()),
            (Some(_), Some(_)) => Err("授权回调的参数重复了，请重新登录".into()),
            _ => Err(match params.iter().find(|(key, _)| key == "error") {
                Some((_, error)) => format!("授权没有完成：{error}"),
                None => "没有拿到授权码：可能在 OpenRouter 页面上取消了，再点一次登录".into(),
            }),
        }
    }
}

/// 拿授权码换 Key。
pub(crate) async fn exchange(
    endpoints: &Endpoints,
    client: &reqwest::Client,
    flow: &Flow,
    code: &str,
) -> Result<String, String> {
    let resp = client
        .post(endpoints.url("/api/v1/auth/keys"))
        .header("HTTP-Referer", APP_URL)
        .header("X-Title", APP_TITLE)
        .json(&json!({
            "code": code,
            "code_verifier": flow.verifier,
            "code_challenge_method": "S256",
        }))
        .send()
        .await
        .map_err(|error| format!("连不上 OpenRouter：{error}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let detail: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
        let detail: String = detail.chars().take(300).collect();
        return Err(match status.as_u16() {
            403 => "授权码无效或已经过期了，再点一次登录".into(),
            400 => format!("OpenRouter 没有接受这次授权（HTTP 400）：{detail}"),
            _ => format!("换 Key 失败（HTTP {status}）：{detail}"),
        });
    }
    serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|value| {
            value
                .get("key")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|key| !key.is_empty())
                .map(str::to_string)
        })
        .ok_or_else(|| "OpenRouter 的应答里没有 Key".to_string())
}

/// 开始登录：浏览器里要打开的授权页，和拿来等结果的编号。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginStart {
    pub id: String,
    pub url: String,
}

/// 登录拿到的 Key：交给设置页，和粘贴的 Key 一样保存。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginKey {
    pub key: String,
}

static LOGINS: LazyLock<Logins<LoginKey>> = LazyLock::new(Logins::new);

pub async fn start_login() -> AppResult<LoginStart> {
    start_login_at(Endpoints::official(), client()?, CALLBACK_PORTS).await
}

pub(crate) async fn start_login_at(
    endpoints: Endpoints,
    client: reqwest::Client,
    ports: &[u16],
) -> AppResult<LoginStart> {
    LOGINS.abort_all();
    let listeners = loopback::bind(ports, true).await?;
    let flow = Flow::new(listeners.port);
    let url = flow.authorize_url(&endpoints);
    let callbacks = Callbacks::listen(listeners, flow.path());
    let id = LOGINS.spawn(
        LOGIN_TIMEOUT,
        "等太久了，浏览器里一直没有完成授权，请重新登录",
        async move { serve_callback(callbacks, flow, &endpoints, &client).await },
    );
    Ok(LoginStart { id, url })
}

pub fn poll_login(id: &str) -> AppResult<Option<LoginKey>> {
    LOGINS.poll(id)
}

pub fn cancel_login(id: &str) {
    LOGINS.cancel(id);
}

async fn serve_callback(
    mut callbacks: Callbacks,
    flow: Flow,
    endpoints: &Endpoints,
    client: &reqwest::Client,
) -> Result<LoginKey, String> {
    let Some((params, reply)) = callbacks.next().await else {
        return Err("接收登录回调的端口意外关了，请重新登录".into());
    };
    let outcome = match flow.read_callback(&params) {
        Ok(code) => exchange(endpoints, client, &flow, &code)
            .await
            .map(|key| LoginKey { key }),
        Err(message) => Err(message),
    };
    let _ = reply.send(match &outcome {
        Ok(_) => Page::done("已连接 OpenRouter", loopback::BACK_TO_APP),
        Err(message) => Page::failed("没有连上 OpenRouter", message),
    });
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::test_server::{plain_client, query, route, serve};

    fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn the_authorize_url_carries_a_secret_callback_path_and_pkce() {
        let flow = Flow::new(51423);
        let url = flow.authorize_url(&Endpoints::official());
        assert!(url.starts_with("https://openrouter.ai/auth?"));
        let q = query(&url);
        assert_eq!(
            q["callback_url"],
            format!("http://localhost:51423/openrouter/{}", flow.state)
        );
        assert_eq!(
            q["code_challenge"],
            loopback::pkce_challenge(&flow.verifier)
        );
        assert_eq!(q["code_challenge_method"], "S256");
        assert!(flow.state.len() >= 32);
        assert_ne!(Flow::new(1).state, flow.state);
    }

    #[test]
    fn the_callback_gives_one_code_or_a_reason() {
        let flow = Flow::new(1);
        assert_eq!(flow.read_callback(&pairs(&[("code", "c")])), Ok("c".into()));
        assert!(flow
            .read_callback(&pairs(&[("code", "a"), ("code", "b")]))
            .unwrap_err()
            .contains("重复"));
        assert!(flow.read_callback(&[]).unwrap_err().contains("取消"));
        assert!(flow
            .read_callback(&pairs(&[("error", "denied")]))
            .unwrap_err()
            .contains("denied"));
    }

    async fn wait_for_login(id: &str) -> AppResult<LoginKey> {
        for _ in 0..200 {
            if let Some(key) = poll_login(id)? {
                return Ok(key);
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("login never finished");
    }

    /// 浏览器回到本机（路径里带这一轮的随机串）→ 换 Key → 交给设置页；猜不到路径的请求打断不了它；
    /// 授权码过期时说清楚。各轮登录共用一张全局表，所以放在一个测试里按顺序走。
    #[tokio::test]
    async fn the_browser_sign_in_round_trip() {
        let (base, seen, routes) = serve(vec![route(
            "POST",
            "/api/v1/auth/keys",
            200,
            "application/json",
            json!({"key": "sk-or-v1-abc", "user_id": "u1"}).to_string(),
        )])
        .await;
        let client = plain_client();
        let start = start_login_at(Endpoints { site: base.clone() }, client.clone(), &[0])
            .await
            .unwrap();
        let q = query(&start.url);
        assert!(start.url.starts_with(&format!("{base}/auth?")));
        // 浏览器可能把 localhost 解析成 127.0.0.1：两种都接得住。
        let callback = q["callback_url"].replace("localhost", "127.0.0.1");
        let port_root = callback.split("/openrouter/").next().unwrap().to_string();
        let get = |url: String| {
            let client = client.clone();
            async move { client.get(url).send().await.unwrap().status().as_u16() }
        };
        assert_eq!(
            get(format!("{port_root}/openrouter/guess?code=x")).await,
            404
        );
        assert_eq!(get(format!("{port_root}/favicon.ico")).await, 404);
        assert_eq!(poll_login(&start.id).unwrap(), None);
        let resp = client
            .get(format!("{callback}?code=code-1"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 200);
        assert!(resp.text().await.unwrap().contains("已连接 OpenRouter"));
        assert_eq!(
            wait_for_login(&start.id).await.unwrap(),
            LoginKey {
                key: "sk-or-v1-abc".into()
            }
        );
        let exchange = seen
            .lock()
            .unwrap()
            .iter()
            .find(|s| s.path == "/api/v1/auth/keys")
            .cloned()
            .unwrap();
        assert_eq!(exchange.method, "POST");
        let body: Value = serde_json::from_str(&exchange.body).unwrap();
        assert_eq!(body["code"], "code-1");
        assert_eq!(body["code_challenge_method"], "S256");
        assert_eq!(
            loopback::pkce_challenge(body["code_verifier"].as_str().unwrap()),
            q["code_challenge"]
        );
        assert_eq!(exchange.headers["x-title"], "CoursePilot");

        // 授权码过期（403）：说清楚，不报一串原始应答。
        {
            let mut routes = routes.lock().unwrap();
            routes.clear();
            routes.push(route(
                "POST",
                "/api/v1/auth/keys",
                403,
                "application/json",
                json!({"error": {"message": "Invalid code"}}).to_string(),
            ));
        }
        let again = start_login_at(Endpoints { site: base.clone() }, client.clone(), &[0])
            .await
            .unwrap();
        let callback = query(&again.url)["callback_url"].replace("localhost", "127.0.0.1");
        assert_eq!(get(format!("{callback}?code=old")).await, 200);
        let error = wait_for_login(&again.id).await.unwrap_err().to_string();
        assert!(error.contains("过期"), "{error}");
    }
}
