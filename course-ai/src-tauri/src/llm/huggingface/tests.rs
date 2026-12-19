use super::*;
use crate::llm::profiles::{LlmProfile, ProviderKind};
use crate::llm::test_server::{form, plain_client, query, route, serve, temp_db, Routes};

fn endpoints(base: &str) -> Endpoints {
    Endpoints { hub: base.into() }
}

fn profile(base_url: &str) -> LlmProfile {
    LlmProfile {
        id: "hf".into(),
        name: "Hugging Face".into(),
        kind: ProviderKind::Openai,
        base_url: base_url.into(),
        model: "deepseek-ai/DeepSeek-V4.1-Flash".into(),
        ..Default::default()
    }
}

#[test]
fn only_the_https_router_host_counts_as_hugging_face() {
    assert!(is_huggingface_profile(&profile(PRESET_BASE_URL)));
    assert!(is_huggingface_profile(&profile(
        "https://ROUTER.huggingface.co/v1/"
    )));
    assert!(!is_huggingface_profile(&profile(
        "http://router.huggingface.co/v1"
    )));
    assert!(!is_huggingface_profile(&profile(
        "https://huggingface.co/v1"
    )));
    assert!(!is_huggingface_profile(&profile(
        "https://router.huggingface.co.evil.example/v1"
    )));
    assert!(!is_huggingface_profile(&profile("not a url")));
    let mut anthropic = profile(PRESET_BASE_URL);
    anthropic.kind = ProviderKind::Anthropic;
    assert!(!is_huggingface_profile(&anthropic));
}

#[test]
fn the_authorize_url_asks_for_inference_with_pkce() {
    let reg = Registration {
        client_id: "cid".into(),
    };
    let flow = Flow::new(&reg, 54321);
    let url = flow.authorize_url(&Endpoints::official());
    assert!(url.starts_with("https://huggingface.co/oauth/authorize?"));
    let q = query(&url);
    assert_eq!(q["client_id"], "cid");
    assert_eq!(q["response_type"], "code");
    assert_eq!(q["redirect_uri"], "http://127.0.0.1:54321/callback");
    assert_eq!(q["scope"], "openid profile inference-api");
    assert_eq!(q["state"], flow.state);
    assert_eq!(q["code_challenge_method"], "S256");
    assert_eq!(
        q["code_challenge"],
        loopback::pkce_challenge(&flow.verifier)
    );
    // 每次登录的 state、verifier 都是新的。
    let again = Flow::new(&reg, 54321);
    assert_ne!(again.state, flow.state);
    assert_ne!(again.verifier, flow.verifier);
}

fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

#[test]
fn callbacks_from_another_login_are_ignored() {
    let flow = Flow::new(
        &Registration {
            client_id: "cid".into(),
        },
        1,
    );
    let state = flow.state.clone();
    assert_eq!(
        flow.read_callback(&pairs(&[("code", "c"), ("state", &state)])),
        Some(Ok("c".into()))
    );
    assert_eq!(
        flow.read_callback(&pairs(&[("code", "c"), ("state", "x")])),
        None
    );
    assert_eq!(flow.read_callback(&pairs(&[("code", "c")])), None);
    assert_eq!(
        flow.read_callback(&pairs(&[("state", &state), ("state", &state)])),
        None
    );
    let err = |params: &[(&str, &str)]| match flow.read_callback(&pairs(params)) {
        Some(Err(message)) => message,
        other => panic!("{other:?}"),
    };
    assert!(err(&[("error", "access_denied"), ("state", &state)]).contains("取消"));
    assert!(err(&[("error", "server_error"), ("state", &state)]).contains("server_error"));
    assert!(err(&[("state", &state)]).contains("没有授权码"));
    assert!(err(&[("code", "a"), ("code", "b"), ("state", &state)]).contains("重复"));
}

fn token_reply(scope: &str) -> String {
    json!({
        "access_token": "hf_oauth_at1",
        "refresh_token": "hf_oauth_rt1",
        "token_type": "bearer",
        "expires_in": 28800,
        "scope": scope,
    })
    .to_string()
}

fn userinfo_reply() -> String {
    json!({
        "sub": "u1",
        "preferred_username": "student",
        "name": "A Student",
        "isPro": true,
        "canPay": false,
    })
    .to_string()
}

fn answer(routes: &Routes, method: &'static str, path: &str, status: u16, body: String) {
    let mut routes = routes.lock().unwrap();
    routes.retain(|r| r.1 != path);
    routes.push(route(method, path, status, "application/json", body));
}

async fn visit(url: &str) -> (u16, String) {
    let resp = plain_client().get(url).send().await.unwrap();
    (resp.status().as_u16(), resp.text().await.unwrap())
}

async fn wait_for_login(id: &str) -> AppResult<AccountView> {
    for _ in 0..200 {
        if let Some(view) = poll_login(id)? {
            return Ok(view);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("login never finished");
}

/// 整个登录：第一次先动态注册 → 浏览器回到本机端口 → 换令牌 → 读账号 → 存下；
/// 再登录沿用注册；注册在那边没了就忘掉它。各轮登录共用一张全局表，所以放在一个测试里按顺序走。
#[tokio::test]
async fn the_browser_sign_in_round_trip() {
    let (db, _dir) = temp_db().await;
    let (base, seen, routes) = serve(vec![
        route(
            "POST",
            "/oauth/register",
            201,
            "application/json",
            json!({"client_id": "cid-1", "token_endpoint_auth_method": "none"}).to_string(),
        ),
        route(
            "GET",
            "/oauth/userinfo",
            200,
            "application/json",
            userinfo_reply(),
        ),
    ])
    .await;
    let client = plain_client();

    let start = start_login_at(&db, endpoints(&base), client.clone(), &[0])
        .await
        .unwrap();
    let q = query(&start.url);
    assert_eq!(q["client_id"], "cid-1");
    let register = seen
        .lock()
        .unwrap()
        .iter()
        .find(|s| s.path == "/oauth/register")
        .cloned()
        .unwrap();
    let body: Value = serde_json::from_str(&register.body).unwrap();
    assert_eq!(body["redirect_uris"], json!(["http://127.0.0.1/callback"]));
    assert_eq!(body["token_endpoint_auth_method"], "none");
    assert_eq!(body["scope"], SCOPE);
    assert_eq!(poll_login(&start.id).unwrap(), None);

    answer(&routes, "POST", "/oauth/token", 200, token_reply(SCOPE));
    let redirect = &q["redirect_uri"];
    assert_eq!(
        visit(&format!("{redirect}?code=c&state=wrong")).await.0,
        400
    );
    assert_eq!(poll_login(&start.id).unwrap(), None);
    let (status, page) = visit(&format!("{redirect}?code=c-1&state={}", q["state"])).await;
    assert_eq!(status, 200);
    assert!(page.contains("已连接 Hugging Face"), "{page}");
    let view = wait_for_login(&start.id).await.unwrap();
    assert_eq!(
        view,
        AccountView {
            username: "student".into(),
            name: Some("A Student".into()),
            is_pro: true,
            can_pay: false,
            inference_granted: true,
            expired: false,
        }
    );
    let exchange = seen
        .lock()
        .unwrap()
        .iter()
        .find(|s| s.path == "/oauth/token")
        .cloned()
        .unwrap();
    let sent = form(&exchange.body);
    assert_eq!(sent["grant_type"], "authorization_code");
    assert_eq!(sent["code"], "c-1");
    assert_eq!(sent["client_id"], "cid-1");
    assert_eq!(sent["redirect_uri"], *redirect);
    assert!(sent["code_verifier"].len() >= 43);
    assert!(!sent.contains_key("client_secret"));
    let info = seen
        .lock()
        .unwrap()
        .iter()
        .find(|s| s.path == "/oauth/userinfo")
        .cloned()
        .unwrap();
    assert_eq!(info.headers["authorization"], "Bearer hf_oauth_at1");
    assert_eq!(account(&db).await.unwrap(), Some(view));
    assert!(signed_in(&db).await);

    // 再登录：沿用这次注册，不再注册一次。
    let registrations = || {
        seen.lock()
            .unwrap()
            .iter()
            .filter(|s| s.path == "/oauth/register")
            .count()
    };
    let again = start_login_at(&db, endpoints(&base), client.clone(), &[0])
        .await
        .unwrap();
    assert_eq!(query(&again.url)["client_id"], "cid-1");
    assert_eq!(registrations(), 1);

    // 授权里没有 inference-api：不存，说清楚。
    answer(
        &routes,
        "POST",
        "/oauth/token",
        200,
        token_reply("openid profile"),
    );
    let q = query(&again.url);
    visit(&format!(
        "{}?code=c-2&state={}",
        q["redirect_uri"], q["state"]
    ))
    .await;
    let error = wait_for_login(&again.id).await.unwrap_err().to_string();
    assert!(error.contains("inference-api"), "{error}");

    // 注册在那边没了（invalid_client）：忘掉它，下次登录重新注册。
    let third = start_login_at(&db, endpoints(&base), client.clone(), &[0])
        .await
        .unwrap();
    answer(
        &routes,
        "POST",
        "/oauth/token",
        401,
        json!({"error": "invalid_client"}).to_string(),
    );
    let q = query(&third.url);
    visit(&format!(
        "{}?code=c-3&state={}",
        q["redirect_uri"], q["state"]
    ))
    .await;
    let error = wait_for_login(&third.id).await.unwrap_err().to_string();
    assert!(error.contains("重新注册"), "{error}");
    assert_eq!(load_registration(&db).await.unwrap(), None);
    let fourth = start_login_at(&db, endpoints(&base), client.clone(), &[0])
        .await
        .unwrap();
    assert_eq!(registrations(), 2);
    cancel_login(&fourth.id);

    // 退出：令牌删掉，注册留着。
    logout(&db).await.unwrap();
    assert_eq!(account(&db).await.unwrap(), None);
    assert!(load_registration(&db).await.unwrap().is_some());
}

fn session(expires_at: Option<i64>, refresh_token: Option<&str>) -> Session {
    Session {
        client_id: "cid".into(),
        access_token: "at-old".into(),
        refresh_token: refresh_token.map(str::to_string),
        scope: SCOPE.into(),
        expires_at,
        username: "student".into(),
        name: None,
        is_pro: false,
        can_pay: true,
        refresh_dead: false,
    }
}

/// 快到期就续期（续期令牌没轮换就接着用旧的）；一时续不了先用旧的；续期令牌被拒、又过期了就要重新登录。
#[tokio::test]
async fn tokens_are_refreshed_before_they_expire() {
    let (db, _dir) = temp_db().await;
    let (base, seen, routes) = serve(vec![]).await;
    let client = plain_client();
    // 用真实的钟：`account` 按现在的时间判断过没过期。
    let now = chrono::Utc::now().timestamp();
    let eps = endpoints(&base);

    assert_eq!(
        access_token_at(&db, &eps, &client, now).await.unwrap(),
        None
    );

    // 还早：不续，直接用。
    save_session(&db, &session(Some(now + 3600), Some("rt-old")))
        .await
        .unwrap();
    assert_eq!(
        access_token_at(&db, &eps, &client, now).await.unwrap(),
        Some("at-old".into())
    );
    assert!(seen.lock().unwrap().is_empty());

    // 快到期：续期，没给新续期令牌就留着旧的。
    save_session(&db, &session(Some(now + 60), Some("rt-old")))
        .await
        .unwrap();
    answer(
        &routes,
        "POST",
        "/oauth/token",
        200,
        json!({"access_token": "at-new", "expires_in": 3600}).to_string(),
    );
    assert_eq!(
        access_token_at(&db, &eps, &client, now).await.unwrap(),
        Some("at-new".into())
    );
    let sent = form(&seen.lock().unwrap().last().unwrap().body);
    assert_eq!(sent["grant_type"], "refresh_token");
    assert_eq!(sent["refresh_token"], "rt-old");
    assert_eq!(sent["client_id"], "cid");
    let stored = load_session(&db).await.unwrap().unwrap();
    assert_eq!(stored.refresh_token.as_deref(), Some("rt-old"));
    assert_eq!(stored.expires_at, Some(now + 3600));

    // 续期令牌被拒：记下来；访问令牌过期了就要重新登录（账号级错误）。
    *REFRESH_STATE.lock().await = None;
    save_session(&db, &session(Some(now - 10), Some("rt-old")))
        .await
        .unwrap();
    answer(
        &routes,
        "POST",
        "/oauth/token",
        400,
        json!({"error": "invalid_grant"}).to_string(),
    );
    let error = access_token_at(&db, &eps, &client, now).await.unwrap_err();
    assert!(error.is_account_failure());
    assert!(error.to_string().contains("重新登录"), "{error}");
    assert!(load_session(&db).await.unwrap().unwrap().refresh_dead);
    assert_eq!(
        account(&db).await.unwrap().map(|view| view.expired),
        Some(true)
    );

    // 应答没写到期时间：不主动续期，也不当过期。
    *REFRESH_STATE.lock().await = None;
    save_session(&db, &session(None, None)).await.unwrap();
    assert_eq!(
        access_token_at(&db, &eps, &client, now).await.unwrap(),
        Some("at-old".into())
    );

    // 一时续不了（5xx）：先用旧的，一分钟内不再试。
    *REFRESH_STATE.lock().await = None;
    save_session(&db, &session(Some(now + 60), Some("rt-old")))
        .await
        .unwrap();
    answer(&routes, "POST", "/oauth/token", 503, "busy".into());
    let before = seen.lock().unwrap().len();
    assert_eq!(
        access_token_at(&db, &eps, &client, now).await.unwrap(),
        Some("at-old".into())
    );
    assert_eq!(
        access_token_at(&db, &eps, &client, now).await.unwrap(),
        Some("at-old".into())
    );
    assert_eq!(seen.lock().unwrap().len(), before + 1);
    *REFRESH_STATE.lock().await = None;
}
