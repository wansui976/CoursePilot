use super::*;
use crate::llm::profiles::{LlmProfile, ProviderKind};
use crate::llm::{ChatMessage, ToolCall, ToolSpec};
use std::sync::Mutex;

/// 假服务收到的一次请求。
#[derive(Debug, Clone)]
struct Seen {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: String,
}

/// 一条假路由：方法 + 路径（不含查询串）→ 状态码、Content-Type、应答体（`{base}` 换成假服务地址）。
/// 同一路径给了几条时按顺序一次用一条，最后一条一直用。
type Route = (&'static str, String, u16, &'static str, String);
type Routes = Arc<Mutex<Vec<Route>>>;

fn route(
    method: &'static str,
    path: &str,
    status: u16,
    ctype: &'static str,
    body: impl Into<String>,
) -> Route {
    (method, path.to_string(), status, ctype, body.into())
}

async fn serve(routes: Vec<Route>) -> (String, Arc<Mutex<Vec<Seen>>>, Routes) {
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

fn endpoints(base: &str) -> Endpoints {
    Endpoints {
        auth: base.to_string(),
        api: base.to_string(),
    }
}

fn plain_client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

/// 一个形状对的 JWT（签名不校验）。
fn jwt(claims: Value) -> String {
    let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD;
    format!(
        "{}.{}.sig",
        b64.encode(br#"{"alg":"RS256"}"#),
        b64.encode(claims.to_string())
    )
}

async fn temp_db() -> (Db, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::connect_and_migrate(&dir.path().join("t.db"))
        .await
        .unwrap();
    (db, dir)
}

fn session(expires_at: i64) -> Session {
    Session {
        client_id: "app_123".into(),
        access_token: "at-old".into(),
        refresh_token: "rt-old".into(),
        scope: SCOPE.into(),
        expires_at,
        subject: "user-1".into(),
        email: Some("a@example.com".into()),
        plan_type: Some("plus".into()),
        refresh_dead: false,
    }
}

fn form(body: &str) -> HashMap<String, String> {
    reqwest::Url::parse(&format!("http://x/?{body}"))
        .unwrap()
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}

fn query(url: &str) -> HashMap<String, String> {
    reqwest::Url::parse(url)
        .unwrap()
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}

fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

fn registration(client_id: Option<&str>) -> Registration {
    Registration {
        host_id: "urn:uuid:00000000-0000-4000-8000-000000000001".into(),
        client_id: client_id.map(str::to_string),
        subject: client_id.map(|_| "user-1".to_string()),
    }
}

// ---------- 认配置 ----------

#[test]
fn only_the_chatgpt_host_counts() {
    assert!(is_chatgpt("https://chatgpt.com"));
    assert!(is_chatgpt(" HTTPS://ChatGPT.com/ "));
    assert!(is_chatgpt("https://www.chatgpt.com/backend"));
    for other in [
        "https://api.openai.com/v1",
        "https://chatgpt.com.evil.example",
        "https://evilchatgpt.com",
        "chatgpt.com",
        "",
    ] {
        assert!(!is_chatgpt(other), "{other}");
    }
    let mut profile = LlmProfile {
        kind: ProviderKind::Openai,
        base_url: PRESET_BASE_URL.into(),
        ..LlmProfile::default()
    };
    assert!(is_chatgpt_profile(&profile));
    profile.kind = ProviderKind::Anthropic;
    assert!(!is_chatgpt_profile(&profile));
}

// ---------- 登录 ----------

#[test]
fn first_sign_in_registers_the_app_and_asks_for_the_plan_scope() {
    let flow = Flow::new(&registration(None), LoginMode::Default, 1455);
    let url = flow.authorize_url(&Endpoints::official());
    assert!(url.starts_with("https://auth.openai.com/api/accounts/authorize?"));
    let q = query(&url);
    assert_eq!(q["response_type"], "code");
    assert_eq!(q["client_id"], "dynamic_agent_client");
    assert_eq!(q["agent_name_hint"], "CoursePilot");
    assert_eq!(q["redirect_uri"], "http://127.0.0.1:1455/auth/callback");
    assert_eq!(q["resource"], "https://api.openai.com/v1");
    assert_eq!(
        q["ext_agent_host_id"],
        "urn:uuid:00000000-0000-4000-8000-000000000001"
    );
    assert_eq!(q["code_challenge_method"], "S256");
    assert_eq!(q["state"], flow.state);
    assert_eq!(q["nonce"], flow.nonce);
    let scopes: Vec<&str> = q["scope"].split(' ').collect();
    for wanted in [
        "openid",
        "offline_access",
        "resource.invoke",
        "chatgpt.tokens.use.direct",
    ] {
        assert!(scopes.contains(&wanted), "{wanted}");
    }
    // S256：verifier 的 SHA-256，URL 安全 base64 不补齐。
    let expected = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(sha2::Sha256::digest(flow.verifier.as_bytes()));
    assert_eq!(q["code_challenge"], expected);
    assert!(!q.contains_key("prompt"));
    assert!(!q.contains_key("id_token_hint"));
    // 每次登录的 state、nonce、verifier 都是新的。
    let again = Flow::new(&registration(None), LoginMode::Default, 1455);
    assert_ne!(again.state, flow.state);
    assert_ne!(again.nonce, flow.nonce);
    assert_ne!(again.verifier, flow.verifier);
}

#[test]
fn later_sign_ins_reuse_the_registration_unless_switching_accounts() {
    let reg = registration(Some("app_123"));
    let q = query(&Flow::new(&reg, LoginMode::Default, 1457).authorize_url(&Endpoints::official()));
    assert_eq!(q["client_id"], "app_123");
    assert!(!q.contains_key("agent_name_hint"));
    assert!(!q.contains_key("prompt"));

    let consent = Flow::new(&reg, LoginMode::Consent, 1457);
    assert_eq!(consent.subject.as_deref(), Some("user-1"));
    let q = query(&consent.authorize_url(&Endpoints::official()));
    assert_eq!(q["client_id"], "app_123");
    assert_eq!(q["prompt"], "consent");

    let fresh = Flow::new(&reg, LoginMode::NewAccount, 1457);
    assert_eq!(fresh.client_id, None);
    assert_eq!(fresh.subject, None);
    let q = query(&fresh.authorize_url(&Endpoints::official()));
    assert_eq!(q["client_id"], "dynamic_agent_client");
    assert_eq!(q["agent_name_hint"], "CoursePilot");
    // 设备号不跟着换账号变。
    assert_eq!(q["ext_agent_host_id"], reg.host_id);
}

#[test]
fn callbacks_are_checked_before_anything_is_exchanged() {
    let flow = Flow::new(&registration(None), LoginMode::Default, 1455);
    let state = flow.state.clone();
    let ok = flow.read_callback(&pairs(&[
        ("code", "c-1"),
        ("state", &state),
        ("client_id", "app_new"),
        ("iss", "https://auth.openai.com"),
    ]));
    assert_eq!(ok, Some(Ok(("c-1".into(), "app_new".into()))));

    // 别的 state（旧标签页、扫描）不归这次登录管。
    assert_eq!(
        flow.read_callback(&pairs(&[("code", "c"), ("state", "other")])),
        None
    );
    assert_eq!(flow.read_callback(&pairs(&[("code", "c")])), None);

    let err = |params: &[(&str, &str)]| match flow.read_callback(&pairs(params)) {
        Some(Err(message)) => message,
        other => panic!("{other:?}"),
    };
    let denied = err(&[("state", &state), ("error", "access_denied")]);
    assert!(
        denied.contains("取消") && denied.contains("Plus"),
        "{denied}"
    );
    assert!(err(&[("state", &state), ("error", "server_error")]).contains("server_error"));
    assert!(err(&[("state", &state), ("client_id", "app_new")]).contains("没有授权码"));
    // 新注册却没拿回 OpenAI 发的 client_id（或拿回的还是占位的那个）。
    assert!(err(&[("state", &state), ("code", "c")]).contains("注册没有完成"));
    assert!(err(&[
        ("state", &state),
        ("code", "c"),
        ("client_id", "dynamic_agent_client")
    ])
    .contains("注册没有完成"));
    assert!(err(&[
        ("state", &state),
        ("code", "c"),
        ("client_id", "x"),
        ("iss", "https://evil.example")
    ])
    .contains("不是 OpenAI"));
    assert!(err(&[
        ("state", &state),
        ("code", "c"),
        ("code", "d"),
        ("client_id", "x")
    ])
    .contains("重复"));
    // state 不对、或者 state 本身重复的，带重复参数也不归这次登录管：别的网页让浏览器
    // 请求一次本机回调地址，打断不了正在进行的登录。
    assert_eq!(flow.read_callback(&pairs(&[("a", "1"), ("a", "2")])), None);
    assert_eq!(
        flow.read_callback(&pairs(&[("code", "c"), ("code", "d"), ("state", "other")])),
        None
    );
    assert_eq!(
        flow.read_callback(&pairs(&[
            ("state", &state),
            ("state", &state),
            ("code", "c")
        ])),
        None
    );

    // 沿用注册：回调可以不带 client_id，带了就必须是同一个。
    let reuse = Flow::new(&registration(Some("app_123")), LoginMode::Default, 1455);
    let state = reuse.state.clone();
    assert_eq!(
        reuse.read_callback(&pairs(&[("code", "c"), ("state", &state)])),
        Some(Ok(("c".into(), "app_123".into())))
    );
    assert!(matches!(
        reuse.read_callback(&pairs(&[("code", "c"), ("state", &state), ("client_id", "app_999")])),
        Some(Err(message)) if message.contains("换个账号登录")
    ));
}

#[test]
fn id_tokens_must_be_for_this_login() {
    let now = 1_800_000_000;
    let claims = |aud: Value, nonce: &str, exp: i64| {
        jwt(json!({"iss": ISSUER, "aud": aud, "nonce": nonce, "exp": exp, "sub": "user-1"}))
    };
    assert!(
        validate_id_token(&claims(json!(["app_1"]), "n", now + 600), "app_1", "n", now).is_ok()
    );
    assert!(validate_id_token(&claims(json!("app_1"), "n", now + 600), "app_1", "n", now).is_ok());
    // 时钟差一分钟以内不算过期。
    assert!(validate_id_token(&claims(json!("app_1"), "n", now - 30), "app_1", "n", now).is_ok());

    let reject = |token: String| validate_id_token(&token, "app_1", "n", now).unwrap_err();
    assert!(reject(claims(json!(["app_2"]), "n", now + 600)).contains("不是发给"));
    assert!(reject(claims(json!("app_1"), "other", now + 600)).contains("不是这次登录"));
    assert!(reject(claims(json!("app_1"), "n", now - 600)).contains("过期"));
    assert!(reject(jwt(json!({"iss": "https://evil.example", "aud": "app_1", "nonce": "n", "exp": now + 600, "sub": "u"})))
        .contains("不是 OpenAI"));
    assert!(reject(jwt(
        json!({"iss": ISSUER, "aud": "app_1", "nonce": "n", "exp": now + 600})
    ))
    .contains("没有账号"));
    assert!(reject("not-a-jwt".into()).contains("读不出来"));
}

#[test]
fn only_get_requests_to_the_callback_path_carry_parameters() {
    assert_eq!(
        callback_params("GET", "/auth/callback?code=a%2Bb&state=s&state=t"),
        Some(pairs(&[("code", "a+b"), ("state", "s"), ("state", "t")]))
    );
    assert_eq!(callback_params("GET", "/favicon.ico"), None);
    assert_eq!(callback_params("POST", "/auth/callback?code=a"), None);
    assert!(Page::failed("<script>").render().contains("&lt;script&gt;"));
}

/// 等后台那轮登录给出结论（浏览器拿到页面时它可能还差一步才记下结果）。
async fn wait_for_login(id: &str) -> AppResult<AccountView> {
    for _ in 0..200 {
        if let Some(view) = poll_login(id)? {
            return Ok(view);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("login never finished");
}

async fn visit(url: &str) -> (u16, String) {
    let resp = plain_client().get(url).send().await.unwrap();
    (resp.status().as_u16(), resp.text().await.unwrap())
}

fn token_reply(nonce: &str, aud: &str, sub: &str, scope: &str) -> String {
    json!({
        "access_token": "at-1",
        "refresh_token": "rt-1",
        "token_type": "Bearer",
        "expires_in": 3600,
        "scope": scope,
        "id_token": jwt(json!({
            "iss": ISSUER,
            "aud": [aud],
            "nonce": nonce,
            "exp": now_secs() + 600,
            "sub": sub,
            "email": "student@example.com",
            "https://api.openai.com/auth": {"chatgpt_plan_type": "plus"},
        })),
    })
    .to_string()
}

/// 令牌接口这一轮的应答（换掉上一轮的）。
fn answer_token(routes: &Routes, body: String) {
    let mut routes = routes.lock().unwrap();
    routes.retain(|r| r.1 != "/api/accounts/oauth/token");
    routes.push(route(
        "POST",
        "/api/accounts/oauth/token",
        200,
        "application/json",
        body,
    ));
}

/// 整个登录：浏览器回到本机端口 → 换令牌 → 存下注册和登录状态；之后再登录沿用注册，
/// 换成别的账号时拒掉。各轮登录共用一个全局表，所以放在一个测试里按顺序走。
#[tokio::test]
async fn the_browser_sign_in_round_trip() {
    let (db, _dir) = temp_db().await;
    let (base, seen, routes) = serve(vec![]).await;
    let client = plain_client();

    // 第一轮：新注册，用户允许了用套餐。
    let start = start_login_at(
        &db,
        endpoints(&base),
        client.clone(),
        LoginMode::Default,
        &[0],
    )
    .await
    .unwrap();
    let q = query(&start.url);
    assert!(start
        .url
        .starts_with(&format!("{base}/api/accounts/authorize?")));
    assert_eq!(q["client_id"], "dynamic_agent_client");
    assert_eq!(poll_login(&start.id).unwrap(), None);
    answer_token(
        &routes,
        token_reply(&q["nonce"], "app_new", "user-1", SCOPE),
    );
    let redirect = &q["redirect_uri"];
    // 别的路径、state 不对的回调不打断这一轮。
    let port_root = redirect.trim_end_matches("/auth/callback");
    assert_eq!(visit(&format!("{port_root}/favicon.ico")).await.0, 404);
    assert_eq!(
        visit(&format!("{redirect}?code=c&state=wrong")).await.0,
        400
    );
    assert_eq!(poll_login(&start.id).unwrap(), None);
    let (status, page) = visit(&format!(
        "{redirect}?code=c-1&state={}&client_id=app_new&iss=https%3A%2F%2Fauth.openai.com",
        q["state"]
    ))
    .await;
    assert_eq!(status, 200);
    assert!(page.contains("已连接 ChatGPT"), "{page}");
    let view = wait_for_login(&start.id).await.unwrap();
    assert_eq!(
        view,
        AccountView {
            email: Some("student@example.com".into()),
            plan_type: Some("plus".into()),
            plan_granted: true,
            expired: false,
        }
    );
    // 结论只交一次。
    assert!(poll_login(&start.id).is_err());

    let exchange = seen
        .lock()
        .unwrap()
        .iter()
        .find(|s| s.path == "/api/accounts/oauth/token")
        .cloned()
        .unwrap();
    assert_eq!(exchange.method, "POST");
    let sent = form(&exchange.body);
    assert_eq!(sent["grant_type"], "authorization_code");
    assert_eq!(sent["code"], "c-1");
    assert_eq!(sent["client_id"], "app_new");
    assert_eq!(sent["redirect_uri"], *redirect);
    assert_eq!(sent["resource"], RESOURCE);
    assert!(sent["code_verifier"].len() >= 43);
    assert!(!sent.contains_key("client_secret"));

    let stored = load_session(&db).await.unwrap().unwrap();
    assert_eq!(stored.access_token, "at-1");
    assert_eq!(stored.client_id, "app_new");
    assert_eq!(stored.subject, "user-1");
    let reg = load_registration(&db).await.unwrap();
    assert_eq!(reg.client_id.as_deref(), Some("app_new"));
    assert_eq!(reg.subject.as_deref(), Some("user-1"));

    // 第二轮：沿用注册，但浏览器里登的是另一个账号——不换掉现在的登录。
    let start = start_login_at(
        &db,
        endpoints(&base),
        client.clone(),
        LoginMode::Default,
        &[0],
    )
    .await
    .unwrap();
    let q = query(&start.url);
    assert_eq!(q["client_id"], "app_new");
    assert!(!q.contains_key("agent_name_hint"));
    answer_token(
        &routes,
        token_reply(&q["nonce"], "app_new", "user-2", SCOPE),
    );
    let (_, page) = visit(&format!(
        "{}?code=c-2&state={}",
        q["redirect_uri"], q["state"]
    ))
    .await;
    assert!(page.contains("没有连上"), "{page}");
    let message = wait_for_login(&start.id).await.unwrap_err().to_string();
    assert!(message.contains("另一个 ChatGPT 账号"), "{message}");
    assert_eq!(load_session(&db).await.unwrap().unwrap().subject, "user-1");

    // 第三轮：重新授权时用户没勾套餐——登录留着，标成没允许。
    let start = start_login_at(
        &db,
        endpoints(&base),
        client.clone(),
        LoginMode::Consent,
        &[0],
    )
    .await
    .unwrap();
    let q = query(&start.url);
    assert_eq!(q["prompt"], "consent");
    answer_token(
        &routes,
        token_reply(
            &q["nonce"],
            "app_new",
            "user-1",
            "openid profile email offline_access",
        ),
    );
    let (_, page) = visit(&format!(
        "{}?code=c-3&state={}",
        q["redirect_uri"], q["state"]
    ))
    .await;
    assert!(page.contains("没有允许用套餐"), "{page}");
    let view = wait_for_login(&start.id).await.unwrap();
    assert!(!view.plan_granted);

    // 第四轮：用户在浏览器里点了取消。
    let start = start_login_at(
        &db,
        endpoints(&base),
        client.clone(),
        LoginMode::Default,
        &[0],
    )
    .await
    .unwrap();
    let q = query(&start.url);
    visit(&format!(
        "{}?error=access_denied&state={}",
        q["redirect_uri"], q["state"]
    ))
    .await;
    let message = wait_for_login(&start.id).await.unwrap_err().to_string();
    assert!(
        message.contains("取消") && message.contains("Plus"),
        "{message}"
    );

    // 第五轮：换个账号重新注册，浏览器回来了，换令牌却回 invalid_grant。照接入说明，
    // 丢掉这个授权码，用这次拿到的应用编号再登录一次：编号已经存下，提示也说清楚。
    let start = start_login_at(
        &db,
        endpoints(&base),
        client.clone(),
        LoginMode::NewAccount,
        &[0],
    )
    .await
    .unwrap();
    let q = query(&start.url);
    assert_eq!(q["client_id"], "dynamic_agent_client");
    {
        let mut table = routes.lock().unwrap();
        table.retain(|r| r.1 != "/api/accounts/oauth/token");
        table.push(route(
            "POST",
            "/api/accounts/oauth/token",
            400,
            "application/json",
            r#"{"error":"invalid_grant"}"#,
        ));
    }
    let (_, page) = visit(&format!(
        "{}?code=c-5&state={}&client_id=app_retry&iss=https%3A%2F%2Fauth.openai.com",
        q["redirect_uri"], q["state"]
    ))
    .await;
    assert!(page.contains("再登录一次"), "{page}");
    let message = wait_for_login(&start.id).await.unwrap_err().to_string();
    assert!(message.contains("再登录一次"), "{message}");
    assert!(!message.contains("换取令牌失败"), "{message}");
    assert_eq!(
        load_registration(&db).await.unwrap().client_id.as_deref(),
        Some("app_retry")
    );
    // 原来的登录不受影响。
    assert_eq!(load_session(&db).await.unwrap().unwrap().subject, "user-1");
    let again = start_login_at(
        &db,
        endpoints(&base),
        client.clone(),
        LoginMode::Default,
        &[0],
    )
    .await
    .unwrap();
    let q = query(&again.url);
    assert_eq!(q["client_id"], "app_retry");
    assert!(!q.contains_key("agent_name_hint"));
    cancel_login(&again.id);

    // 重新开始会掐掉还在等的那轮，取消会关掉端口。
    let first = start_login_at(
        &db,
        endpoints(&base),
        client.clone(),
        LoginMode::Default,
        &[0],
    )
    .await
    .unwrap();
    let second = start_login_at(
        &db,
        endpoints(&base),
        client.clone(),
        LoginMode::Default,
        &[0],
    )
    .await
    .unwrap();
    assert!(poll_login(&first.id).is_err());
    assert_eq!(poll_login(&second.id).unwrap(), None);
    cancel_login(&second.id);
    assert!(poll_login(&second.id).is_err());
    let redirect = query(&second.url)["redirect_uri"].clone();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(plain_client().get(&redirect).send().await.is_err());
}

// ---------- 令牌续期 ----------

/// 续期相关的几种情况。冷却时刻是全局的，放在一个测试里按顺序走、每步前清零。
#[tokio::test]
async fn tokens_are_refreshed_before_they_expire() {
    let now = 1_800_000_000;
    let client = plain_client();
    let reset = || async { *REFRESH_STATE.lock().await = None };

    // 没登录：没有凭据。
    let (db, _dir) = temp_db().await;
    let (base, seen, _) = serve(vec![]).await;
    assert_eq!(
        credential_at(&db, &endpoints(&base), &client, now)
            .await
            .unwrap(),
        None
    );

    // 还早：不续，直接用。
    save_session(&db, &session(now + 3000)).await.unwrap();
    let credential = credential_at(&db, &endpoints(&base), &client, now)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(credential.status, CredentialStatus::Ready);
    assert_eq!(credential.access_token, "at-old");
    assert!(seen.lock().unwrap().is_empty());

    // 快到期：续期，应答没写 scope 就沿用原来的授权，新的续期令牌马上存。
    reset().await;
    let (db, _dir) = temp_db().await;
    let (base, seen, _) = serve(vec![route(
        "POST",
        "/api/accounts/oauth/token",
        200,
        "application/json",
        json!({"access_token": "at-new", "refresh_token": "rt-new", "expires_in": 3600})
            .to_string(),
    )])
    .await;
    save_session(&db, &session(now + 60)).await.unwrap();
    let credential = credential_at(&db, &endpoints(&base), &client, now)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(credential.access_token, "at-new");
    assert_eq!(credential.status, CredentialStatus::Ready);
    let stored = load_session(&db).await.unwrap().unwrap();
    assert_eq!(stored.refresh_token, "rt-new");
    assert_eq!(stored.expires_at, now + 3600);
    assert_eq!(stored.scope, SCOPE);
    let sent = form(&seen.lock().unwrap()[0].body);
    assert_eq!(sent["grant_type"], "refresh_token");
    assert_eq!(sent["refresh_token"], "rt-old");
    assert_eq!(sent["client_id"], "app_123");
    assert_eq!(sent["resource"], RESOURCE);
    assert!(!sent.contains_key("scope"));

    // 续期应答收窄了 scope（用户在 ChatGPT 里收回了套餐权限）：照实记，不再发请求。
    reset().await;
    let (db, _dir) = temp_db().await;
    let (base, _, _) = serve(vec![route(
        "POST",
        "/api/accounts/oauth/token",
        200,
        "application/json",
        json!({"access_token": "at-new", "refresh_token": "rt-new", "scope": "openid offline_access"}).to_string(),
    )])
    .await;
    save_session(&db, &session(now + 60)).await.unwrap();
    let credential = credential_at(&db, &endpoints(&base), &client, now)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(credential.status, CredentialStatus::NoPlan);
    assert!(credential
        .ready()
        .unwrap_err()
        .to_string()
        .contains("重新授权"));

    // 续期令牌被拒：标成要重新登录，之后不再拿它去撞。
    reset().await;
    let (db, _dir) = temp_db().await;
    let (base, seen, _) = serve(vec![route(
        "POST",
        "/api/accounts/oauth/token",
        400,
        "application/json",
        json!({"error": "refresh_token_reused", "error_description": "already used"}).to_string(),
    )])
    .await;
    save_session(&db, &session(now - 10)).await.unwrap();
    let credential = credential_at(&db, &endpoints(&base), &client, now)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(credential.status, CredentialStatus::Expired);
    assert!(credential.ready().unwrap_err().is_account_failure());
    assert!(load_session(&db).await.unwrap().unwrap().refresh_dead);
    credential_at(&db, &endpoints(&base), &client, now)
        .await
        .unwrap();
    assert_eq!(seen.lock().unwrap().len(), 1);
    let overview = AccountView::of(&load_session(&db).await.unwrap().unwrap(), now);
    assert!(overview.expired);

    // 续期回来的令牌换了账号：当成续期令牌没用了。
    reset().await;
    let (db, _dir) = temp_db().await;
    let (base, _, _) = serve(vec![route(
        "POST",
        "/api/accounts/oauth/token",
        200,
        "application/json",
        json!({"access_token": "at-x", "refresh_token": "rt-x", "id_token": jwt(json!({"sub": "user-9"}))}).to_string(),
    )])
    .await;
    save_session(&db, &session(now - 10)).await.unwrap();
    let credential = credential_at(&db, &endpoints(&base), &client, now)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(credential.status, CredentialStatus::Expired);
    assert_eq!(
        load_session(&db).await.unwrap().unwrap().access_token,
        "at-old"
    );

    // 一时失败（5xx）：旧令牌还没到期就照用，一分钟内不再试。
    reset().await;
    let (db, _dir) = temp_db().await;
    let (base, seen, _) = serve(vec![route(
        "POST",
        "/api/accounts/oauth/token",
        502,
        "text/plain",
        "bad gateway",
    )])
    .await;
    save_session(&db, &session(now + 60)).await.unwrap();
    let credential = credential_at(&db, &endpoints(&base), &client, now)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(credential.status, CredentialStatus::Ready);
    assert_eq!(credential.access_token, "at-old");
    credential_at(&db, &endpoints(&base), &client, now)
        .await
        .unwrap();
    assert_eq!(seen.lock().unwrap().len(), 1);
    assert!(!load_session(&db).await.unwrap().unwrap().refresh_dead);
    reset().await;
}

#[test]
fn credentials_round_trip_and_garbage_means_signed_out() {
    let credential = Credential {
        access_token: "at".into(),
        status: CredentialStatus::Ready,
    };
    assert_eq!(Credential::decode(&credential.encode()), credential);
    assert_eq!(credential.ready().unwrap(), "at");
    let garbage = Credential::decode("sk-not-json");
    assert_eq!(garbage.status, CredentialStatus::Expired);
    assert!(garbage
        .ready()
        .unwrap_err()
        .to_string()
        .contains("重新登录 ChatGPT"));
    let empty = Credential {
        access_token: String::new(),
        status: CredentialStatus::Ready,
    };
    assert!(empty.ready().is_err());
}

// ---------- 退出、后台 ----------

#[tokio::test]
async fn sign_out_revokes_the_refresh_token_and_keeps_the_registration() {
    let (db, _dir) = temp_db().await;
    let (base, seen, _) = serve(vec![
        route(
            "GET",
            "/.well-known/openid-configuration",
            200,
            "application/json",
            r#"{"issuer":"https://auth.openai.com","revocation_endpoint":"{base}/api/accounts/oauth/revoke"}"#,
        ),
        route("POST", "/api/accounts/oauth/revoke", 200, "application/json", "{}"),
    ])
    .await;
    save_session(&db, &session(now_secs() + 3000))
        .await
        .unwrap();
    save_registration(&db, &registration(Some("app_123")))
        .await
        .unwrap();
    let result = logout_at(&db, &endpoints(&base), &plain_client())
        .await
        .unwrap();
    assert!(result.revoked);
    assert_eq!(load_session(&db).await.unwrap(), None);
    assert_eq!(
        load_registration(&db).await.unwrap().client_id.as_deref(),
        Some("app_123")
    );
    let revoke = seen
        .lock()
        .unwrap()
        .iter()
        .find(|s| s.path == "/api/accounts/oauth/revoke")
        .cloned()
        .unwrap();
    let sent = form(&revoke.body);
    assert_eq!(sent["token"], "rt-old");
    assert_eq!(sent["token_type_hint"], "refresh_token");
    assert_eq!(sent["client_id"], "app_123");

    // 发现文档把吊销地址指向别处：不把续期令牌发过去，本机照样退出。
    let (db, _dir) = temp_db().await;
    let (base, seen, _) = serve(vec![route(
        "GET",
        "/.well-known/openid-configuration",
        200,
        "application/json",
        r#"{"revocation_endpoint":"https://evil.example/revoke"}"#,
    )])
    .await;
    save_session(&db, &session(now_secs() + 3000))
        .await
        .unwrap();
    let result = logout_at(&db, &endpoints(&base), &plain_client())
        .await
        .unwrap();
    assert!(!result.revoked);
    assert_eq!(load_session(&db).await.unwrap(), None);
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn background_work_needs_its_own_consent() {
    let (db, _dir) = temp_db().await;
    let chatgpt = LlmProfile {
        kind: ProviderKind::Openai,
        base_url: PRESET_BASE_URL.into(),
        ..LlmProfile::default()
    };
    let other = LlmProfile {
        kind: ProviderKind::Openai,
        base_url: "https://api.openai.com/v1".into(),
        ..LlmProfile::default()
    };
    assert!(!is_background());
    assert!(usable_here(&db, &chatgpt).await);
    let (inside, other_inside) = in_background(async {
        assert!(is_background());
        (
            usable_here(&db, &chatgpt).await,
            usable_here(&db, &other).await,
        )
    })
    .await;
    assert!(!inside);
    assert!(other_inside);
    assert!(!overview(&db).await.unwrap().background);

    set_background(&db, true).await.unwrap();
    assert!(in_background(usable_here(&db, &chatgpt)).await);
    assert!(overview(&db).await.unwrap().background);
    set_background(&db, false).await.unwrap();
    assert!(!in_background(usable_here(&db, &chatgpt)).await);
}

// ---------- 请求体 ----------

fn request() -> ChatRequest {
    ChatRequest {
        model: "gpt-x".into(),
        system: Some("你是助教".into()),
        cacheable_context: Some("讲稿……".into()),
        messages: vec![
            ChatMessage {
                role: "user".into(),
                content: "看这张图".into(),
                tool_calls: vec![],
                tool_call_id: None,
                images: vec!["data:image/png;base64,AAAA".into()],
            },
            ChatMessage {
                role: "assistant".into(),
                content: String::new(),
                tool_calls: vec![ToolCall {
                    id: "call_1".into(),
                    name: "search".into(),
                    arguments: r#"{"q":"梯度"}"#.into(),
                }],
                tool_call_id: None,
                images: vec![],
            },
            ChatMessage {
                role: "tool".into(),
                content: String::new(),
                tool_calls: vec![],
                tool_call_id: Some("call_1".into()),
                images: vec![],
            },
        ],
        temperature: 0.3,
        tools: vec![ToolSpec {
            name: "search".into(),
            description: "搜课程".into(),
            parameters: json!({"type": "object", "properties": {"q": {"type": "string"}}}),
        }],
        label: "assistant",
    }
}

#[test]
fn requests_follow_the_plan_rules() {
    let body = request_body(&request());
    assert_eq!(body["model"], "gpt-x");
    assert_eq!(body["stream"], true);
    assert_eq!(body["store"], false);
    assert_eq!(body["tool_choice"], "auto");
    for absent in [
        "temperature",
        "max_output_tokens",
        "top_p",
        "metadata",
        "user",
        "tools",
        "instructions",
    ] {
        assert!(body.get(absent).is_none(), "{absent}");
    }
    let input = body["input"].as_array().unwrap();
    assert_eq!(input[0]["type"], "additional_tools");
    assert_eq!(input[0]["role"], "developer");
    assert_eq!(input[0]["tools"][0]["type"], "function");
    assert_eq!(input[0]["tools"][0]["name"], "search");
    assert_eq!(
        input[1],
        json!({"role": "developer", "content": "讲稿……\n\n你是助教"})
    );
    assert_eq!(input[2]["role"], "user");
    assert_eq!(
        input[2]["content"][0],
        json!({"type": "input_text", "text": "看这张图"})
    );
    assert_eq!(
        input[2]["content"][1],
        json!({"type": "input_image", "image_url": "data:image/png;base64,AAAA"})
    );
    assert_eq!(
        input[3],
        json!({"type": "function_call", "call_id": "call_1", "name": "search", "arguments": "{\"q\":\"梯度\"}"})
    );
    assert_eq!(
        input[4],
        json!({"type": "function_call_output", "call_id": "call_1", "output": "(empty)"})
    );
    assert_eq!(input.len(), 5);
    assert!(!body.to_string().contains("\"system\""));

    // 不带工具：没有工具项，也没有 tool_choice。
    let mut plain = request();
    plain.tools.clear();
    plain.cacheable_context = None;
    let body = request_body(&plain);
    assert!(body.get("tool_choice").is_none());
    assert_eq!(
        body["input"][0],
        json!({"role": "developer", "content": "你是助教"})
    );
}

// ---------- 流 ----------

fn sse(events: &[Value]) -> String {
    events
        .iter()
        .map(|event| {
            format!(
                "event: {}\ndata: {}\n\n",
                event["type"].as_str().unwrap_or("message"),
                event
            )
        })
        .collect()
}

fn run_stream(raw: &str, chunk: usize) -> (AppResult<(StreamOutcome, bool)>, String) {
    let mut state = ResponsesStream::new("gpt-x");
    let cancel = AtomicBool::new(false);
    let mut seen = String::new();
    let bytes = raw.as_bytes();
    for piece in bytes.chunks(chunk) {
        let mut on_piece = |p: StreamPiece| {
            if let StreamPiece::Content(text) = p {
                seen.push_str(text);
            }
        };
        if let Err(error) = state.feed(piece, &cancel, &mut on_piece) {
            return (Err(error), seen);
        }
    }
    (state.finish(), seen)
}

#[test]
fn text_streams_in_and_messages_are_kept_apart() {
    let raw = sse(&[
        json!({"type": "response.created", "response": {"id": "r"}}),
        json!({"type": "response.output_item.added", "output_index": 0, "item": {"id": "m1", "type": "message", "phase": "commentary", "content": []}}),
        json!({"type": "response.output_text.delta", "item_id": "m1", "delta": "我查一下"}),
        json!({"type": "response.output_item.done", "output_index": 0, "item": {"id": "m1", "type": "message", "content": [{"type": "output_text", "text": "我查一下"}]}}),
        json!({"type": "response.output_text.delta", "item_id": "m2", "delta": "梯度下降"}),
        json!({"type": "response.output_text.delta", "item_id": "m2", "delta": "是……"}),
        json!({"type": "response.completed", "response": {"status": "completed", "output": [], "usage": {
            "input_tokens": 120, "input_tokens_details": {"cached_tokens": 100},
            "output_tokens": 30, "output_tokens_details": {"reasoning_tokens": 8}}}}),
    ]);
    // 一次一个字节地喂（中文跨块切开）也拼得对。
    for chunk in [1, 7, raw.len()] {
        let (result, seen) = run_stream(&raw, chunk);
        let (outcome, truncated) = result.unwrap();
        assert_eq!(outcome.content, "我查一下\n\n梯度下降是……");
        assert_eq!(seen, outcome.content);
        assert!(!truncated);
        let usage = outcome.usage.unwrap();
        assert_eq!(
            (
                usage.prompt_tokens,
                usage.cached_tokens,
                usage.completion_tokens,
                usage.reasoning_tokens
            ),
            (120, 100, 30, 8)
        );
    }
}

#[test]
fn function_calls_are_assembled_from_deltas_or_the_final_item() {
    let raw = sse(&[
        json!({"type": "response.output_item.added", "output_index": 1, "item": {"id": "fc2", "type": "function_call", "call_id": "call_b", "name": "open_video", "arguments": ""}}),
        json!({"type": "response.output_item.added", "output_index": 0, "item": {"id": "fc1", "type": "function_call", "call_id": "call_a", "name": "search", "arguments": ""}}),
        json!({"type": "response.function_call_arguments.delta", "item_id": "fc1", "delta": "{\"q\":"}),
        json!({"type": "response.function_call_arguments.delta", "item_id": "fc1", "delta": "\"梯度\"}"}),
        json!({"type": "response.function_call_arguments.done", "item_id": "fc2", "arguments": "{\"id\":\"v1\"}"}),
        // 结束包里又带了一遍完整 output：不重复。
        json!({"type": "response.completed", "response": {"output": [
            {"id": "fc1", "type": "function_call", "call_id": "call_a", "name": "search", "arguments": "{\"q\":\"梯度\"}"},
            {"id": "fc2", "type": "function_call", "call_id": "call_b", "name": "open_video", "arguments": "{\"id\":\"v1\"}"}
        ]}}),
    ]);
    let (result, _) = run_stream(&raw, 5);
    let (outcome, _) = result.unwrap();
    assert_eq!(
        outcome.tool_calls,
        vec![
            ToolCall {
                id: "call_a".into(),
                name: "search".into(),
                arguments: "{\"q\":\"梯度\"}".into()
            },
            ToolCall {
                id: "call_b".into(),
                name: "open_video".into(),
                arguments: "{\"id\":\"v1\"}".into()
            },
        ]
    );
    assert_eq!(outcome.content, "");

    // 只在结束包里给出调用（没有增量），参数为空时补成 {}。
    let raw = sse(&[
        json!({"type": "response.completed", "response": {"output": [
            {"id": "fc", "type": "function_call", "call_id": "call_z", "name": "list_clips", "arguments": ""},
            {"id": "m", "type": "message", "content": [{"type": "output_text", "text": "好"}]}
        ]}}),
    ]);
    let (outcome, _) = run_stream(&raw, 64).0.unwrap();
    assert_eq!(outcome.tool_calls[0].arguments, "{}");
    assert_eq!(outcome.content, "好");
}

#[test]
fn broken_or_failed_streams_are_errors() {
    // 没有结束事件就断了：不把半截当完整回答。
    let raw =
        sse(&[json!({"type": "response.output_text.delta", "item_id": "m", "delta": "半截"})]);
    let error = run_stream(&raw, 64).0.unwrap_err().to_string();
    assert!(error.contains("结束标记之前就断了"), "{error}");

    // 没写完就停了（输出上限）：照样交回，标成截断。
    let raw = sse(&[
        json!({"type": "response.output_text.delta", "item_id": "m", "delta": "写到一半"}),
        json!({"type": "response.incomplete", "response": {"status": "incomplete", "incomplete_details": {"reason": "max_output_tokens"}}}),
    ]);
    let (outcome, truncated) = run_stream(&raw, 64).0.unwrap();
    assert_eq!(outcome.content, "写到一半");
    assert!(truncated);

    // 额度在流中间用完：账号级错误，带用量页。
    let raw = sse(&[
        json!({"type": "response.output_text.delta", "item_id": "m", "delta": "先说"}),
        json!({"type": "response.failed", "response": {"status": "failed", "error": {
            "code": "subscription_sharing_usage_limit_exceeded", "message": "limit reached"}}}),
    ]);
    let (result, seen) = run_stream(&raw, 64);
    let error = result.unwrap_err();
    assert!(error.is_account_failure());
    assert!(error.to_string().contains(USAGE_URL));
    assert!(error.to_string().contains("不会自动改用"));
    assert_eq!(seen, "先说");

    let raw = sse(&[json!({"type": "error", "code": "server_error", "message": "boom"})]);
    let error = run_stream(&raw, 64).0.unwrap_err();
    assert!(!error.is_permanent());
    assert!(error.to_string().contains("boom"));

    // 用户停的：交回已有的，不报错。
    let mut state = ResponsesStream::new("gpt-x");
    let cancel = AtomicBool::new(false);
    let raw = sse(&[json!({"type": "response.output_text.delta", "item_id": "m", "delta": "停"})]);
    state.feed(raw.as_bytes(), &cancel, &mut |_| {}).unwrap();
    cancel.store(true, Ordering::SeqCst);
    assert!(state.feed(raw.as_bytes(), &cancel, &mut |_| {}).unwrap());
    assert_eq!(state.finish().unwrap().0.content, "停");
}

// ---------- 错误 ----------

#[test]
fn plan_errors_say_what_to_do() {
    let error = |status: u16, body: Value| {
        http_error(
            reqwest::StatusCode::from_u16(status).unwrap(),
            &body.to_string(),
            "gpt-x",
        )
    };
    let body = |code: &str| json!({"error": {"code": code, "message": "m"}});

    let limit = error(429, body("subscription_sharing_usage_limit_exceeded"));
    assert!(limit.is_account_failure());
    assert!(limit.to_string().contains(USAGE_URL));

    let not_eligible = error(403, body("subscription_sharing_user_not_eligible"));
    assert!(not_eligible.is_account_failure());
    assert!(not_eligible.to_string().contains("Plus"));

    for relogin in [
        error(401, body("subscription_sharing_invalid_user")),
        error(401, json!({"detail": "Unauthorized"})),
    ] {
        assert!(relogin.is_account_failure());
        assert!(
            relogin.to_string().contains("重新登录 ChatGPT"),
            "{relogin}"
        );
    }

    let unavailable = error(503, body("subscription_sharing_usage_unavailable"));
    assert!(!unavailable.is_permanent());

    let capability = error(400, body("subscription_sharing_unsupported_capability"));
    assert!(capability.is_permanent() && !capability.is_account_failure());
    let model = error(404, body("model_not_found"));
    assert!(model.is_permanent());
    assert!(model.to_string().contains("gpt-x"));

    let forbidden = error(403, json!({"error": {"message": "revoked"}}));
    assert!(forbidden.is_account_failure());
    assert!(forbidden.to_string().contains("revoked"));

    // 认不出的照 OpenAI 那套说。
    let other = error(500, json!({"error": {"message": "oops"}}));
    assert!(other.to_string().contains("ChatGPT"));
}

#[tokio::test]
async fn requests_go_out_with_the_token_and_read_the_stream() {
    let raw = sse(&[
        json!({"type": "response.output_text.delta", "item_id": "m", "delta": "你好"}),
        json!({"type": "response.completed", "response": {"output": []}}),
    ]);
    let (base, seen, _) = serve(vec![route(
        "POST",
        "/responses",
        200,
        "text/event-stream",
        raw,
    )])
    .await;
    let credential = Credential {
        access_token: "at-1".into(),
        status: CredentialStatus::Ready,
    };
    let mut req = request();
    req.tools.clear();
    req.messages = vec![ChatMessage::user("你好吗")];
    let response = complete(
        &endpoints(&base).responses_url(),
        &credential,
        &plain_client(),
        &req,
    )
    .await
    .unwrap();
    assert_eq!(response.content, "你好");
    let sent = seen.lock().unwrap()[0].clone();
    assert_eq!(sent.headers["authorization"], "Bearer at-1");
    assert_eq!(sent.headers["accept"], "text/event-stream");
    let body: Value = serde_json::from_str(&sent.body).unwrap();
    assert_eq!(body["stream"], true);

    // 没同意用套餐：请求根本不发。
    let (base, seen, _) = serve(vec![]).await;
    let no_plan = Credential {
        access_token: "at-1".into(),
        status: CredentialStatus::NoPlan,
    };
    let error = complete(
        &endpoints(&base).responses_url(),
        &no_plan,
        &plain_client(),
        &req,
    )
    .await
    .unwrap_err();
    assert!(error.is_account_failure());
    assert!(seen.lock().unwrap().is_empty());

    // 开流之前就被拒（额度用完）。
    let (base, _, _) = serve(vec![route(
        "POST",
        "/responses",
        429,
        "application/json",
        json!({"error": {"code": "subscription_sharing_usage_limit_exceeded", "message": "limit"}})
            .to_string(),
    )])
    .await;
    let error = complete(
        &endpoints(&base).responses_url(),
        &credential,
        &plain_client(),
        &req,
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains(USAGE_URL));
}

// ---------- 模型目录 ----------

#[test]
fn the_plan_catalog_lists_only_usable_chat_models() {
    let models = parse_models(&json!({"models": [
        {"slug": "gpt-a", "display_name": "GPT A", "visibility": "list", "supported_in_api": true,
         "context_window": 272000, "supported_reasoning_levels": [{"effort": "low"}], "input_modalities": ["text", "image"]},
        {"slug": "gpt-hidden", "visibility": "hide"},
        {"slug": "gpt-no-api", "visibility": "list", "supported_in_api": false},
        {"slug": "gpt-image-2", "visibility": "list"},
        {"slug": "gpt-a", "visibility": "list"},
        {"slug": "gpt-b", "display_name": "gpt-b"},
    ]}));
    let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, ["gpt-a", "gpt-b"]);
    assert_eq!(models[0].display_name.as_deref(), Some("GPT A"));
    assert_eq!(models[0].context_window, Some(272000));
    assert!(models[0].capabilities.vision);
    assert!(models[0].capabilities.reasoning);
    assert!(models[0].capabilities.tools);
    assert_eq!(models[1].display_name, None);
    assert!(!models[1].capabilities.vision);

    // 标准的 data[].id 也认。
    let models = parse_models(&json!({"data": [{"id": "gpt-c"}]}));
    assert_eq!(models[0].id, "gpt-c");
}

#[tokio::test]
async fn the_catalog_is_fetched_with_the_token() {
    let (base, seen, _) = serve(vec![route(
        "GET",
        "/models",
        200,
        "application/json",
        json!({"models": [{"slug": "gpt-a", "visibility": "list"}]}).to_string(),
    )])
    .await;
    let credential = Credential {
        access_token: "at-1".into(),
        status: CredentialStatus::Ready,
    };
    let models = fetch_models(&endpoints(&base), &plain_client(), &credential)
        .await
        .unwrap();
    assert_eq!(models[0].id, "gpt-a");
    assert_eq!(
        seen.lock().unwrap()[0].headers["authorization"],
        "Bearer at-1"
    );
}
