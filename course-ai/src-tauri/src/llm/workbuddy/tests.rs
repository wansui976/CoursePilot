use super::*;
use crate::llm::{ChatMessage, ToolCall};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// 假服务收到的一次请求。
#[derive(Debug, Clone)]
struct Seen {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: String,
}

/// 一条假路由：方法 + 路径（不含查询串）→ 状态码、Content-Type、应答体。
/// 同一路径给了几条时按顺序一次用一条，最后一条一直用。
type Route = (&'static str, &'static str, u16, &'static str, String);

async fn serve(routes: Vec<Route>) -> (String, Arc<Mutex<Vec<Seen>>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Arc::new(Mutex::new(Vec::<Seen>::new()));
    let log = seen.clone();
    let routes = Arc::new(Mutex::new(routes));
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let log = log.clone();
            let routes = routes.clone();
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
                    let mut routes = routes.lock().unwrap();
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
                let response = format!(
                    "HTTP/1.1 {} X\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    reply.0,
                    reply.1,
                    reply.2.len(),
                    reply.2
                );
                let _ = socket.write_all(response.as_bytes()).await;
            });
        }
    });
    (format!("http://{addr}"), seen)
}

fn endpoints(base: &str) -> Endpoints {
    Endpoints {
        chat: base.to_string(),
        bill: base.to_string(),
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

fn session(token: &str) -> Session {
    Session {
        access_token: token.into(),
        refresh_token: "rt-1".into(),
        expires_at: 0,
        refresh_expires_at: 0,
        uid: "uid-1234567890".into(),
        domain: "www.workbuddy.cn".into(),
        nickname: Some("小明".into()),
    }
}

async fn temp_db() -> (Db, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::connect_and_migrate(&dir.path().join("t.db"))
        .await
        .unwrap();
    (db, dir)
}

#[test]
fn only_the_chat_host_counts_as_workbuddy() {
    assert!(is_workbuddy("https://copilot.tencent.com/v2"));
    assert!(is_workbuddy(" HTTPS://Copilot.Tencent.com "));
    for other in [
        "https://copilot.tencent.com.evil.example/v2",
        "https://evil.example/copilot.tencent.com",
        "https://copilot.tencent.com@evil.example/v2",
        "https://api.deepseek.com",
        "not a url",
    ] {
        assert!(!is_workbuddy(other), "{other}");
    }
    let profile = crate::llm::profiles::LlmProfile {
        id: "wb".into(),
        name: "WorkBuddy".into(),
        kind: crate::llm::profiles::ProviderKind::Openai,
        base_url: PRESET_BASE_URL.into(),
        model: "deepseek-v4.1-flash".into(),
        ..Default::default()
    };
    assert!(is_workbuddy_profile(&profile));
    assert!(
        !profile.requires_key(),
        "WorkBuddy 不填 Key，用登录拿到的令牌"
    );
    let anthropic = crate::llm::profiles::LlmProfile {
        kind: crate::llm::profiles::ProviderKind::Anthropic,
        ..profile
    };
    assert!(!is_workbuddy_profile(&anthropic));
}

#[test]
fn chat_body_drops_what_workbuddy_rejects() {
    let mut req = ChatRequest::text(
        "glm-5.4",
        Some(String::new()),
        vec![
            ChatMessage::user("讲讲梯度下降"),
            ChatMessage::assistant(""),
            ChatMessage::tool_calls(
                "",
                vec![ToolCall {
                    id: "call_1".into(),
                    name: "seek".into(),
                    arguments: "{}".into(),
                }],
            ),
            ChatMessage::tool_result("call_1", ""),
            ChatMessage::user("  "),
        ],
    );
    req.temperature = 0.3;
    let body = chat_body(&req, Some(4096));
    assert_eq!(body["stream"], json!(true));
    assert!(
        body.get("stream_options").is_none(),
        "它不认 stream_options"
    );
    assert_eq!(body["max_tokens"], json!(4096));
    let messages = body["messages"].as_array().unwrap();
    let roles: Vec<&str> = messages
        .iter()
        .map(|m| m["role"].as_str().unwrap())
        .collect();
    // 空的 system、空的助手话、只有空白的提问都去掉；没话说的工具调用和工具结果留着。
    assert_eq!(roles, ["user", "assistant", "tool"]);
    assert!(messages[1]["content"].is_null());
    assert_eq!(messages[1]["tool_calls"][0]["id"], json!("call_1"));
    assert_eq!(messages[2]["content"], json!("(empty)"));
}

#[test]
fn models_skip_image_and_video_and_cap_the_context() {
    let catalog = json!({"code": 0, "data": {
        "models": [
            {"id": "glm-5.4", "credits": "x0.69 credits", "maxInputTokens": 1000000,
             "maxOutputTokens": 32768, "supportsToolCall": true, "supportsImages": false,
             "reasoning": {"defaultEffort": "medium"}},
            {"id": "deepseek-v4.1-flash", "credits": "x0.11 credits", "maxInputTokens": 64000},
            {"id": "auto"},
            {"id": "hunyuan-image-alpha"},
            {"id": "kling-video-v3"},
            {"id": "glm-5.4"}
        ],
        "agents": [{"name": "cli", "models": ["glm-5.4"]}]
    }});
    let models = parse_models(&catalog);
    let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, ["auto", "deepseek-v4.1-flash", "glm-5.4"]);
    let glm = &models[2];
    assert_eq!(
        glm.context_window,
        Some(CONTEXT_LIMIT_TOKENS),
        "目录写 100 万，实测 10 万"
    );
    assert_eq!(glm.max_output_tokens, Some(32768));
    assert_eq!(glm.credit_multiplier, Some(0.69));
    assert!(glm.capabilities.tools && glm.capabilities.reasoning && !glm.capabilities.vision);
    assert_eq!(models[1].context_window, Some(64000));
    assert_eq!(models[0].credit_multiplier, None, "auto 是浮动价");
    assert_eq!(models[0].context_window, Some(CONTEXT_LIMIT_TOKENS));
    assert!(models.iter().all(|m| m.input_price.is_none()), "不配美元价");
}

#[test]
fn credits_sum_active_packages_and_report_the_earliest_expiry() {
    let meter = json!({"code": 0, "data": {"Response": {"Data": {"Accounts": [
        {"Status": 0, "CapacitySizePrecise": "1500.00000000", "CapacityUsedPrecise": "792.65999921",
         "CapacityRemainPrecise": "707.34000079", "CycleEndTime": "2026-12-20 09:26:28"},
        {"Status": 0, "CapacitySize": 300, "CapacityUsed": 300, "CapacityRemain": 0,
         "CycleEndTime": "2026-12-15 00:00:00"},
        {"Status": 0, "CapacitySize": 1000, "CapacityUsed": 0, "CapacityRemain": 1000,
         "CycleEndTime": "2027-01-01 00:00:00"},
        {"Status": 1, "CapacitySize": 9999, "CapacityUsed": 0, "CapacityRemain": 9999,
         "CycleEndTime": "2026-12-01 00:00:00"}
    ], "TotalCount": 4}}}});
    assert_eq!(
        parse_credits(&meter),
        Some(Credits {
            remain: 1707.34,
            total: 2800.0,
            used: 1092.66,
            // 用光的那包（12-15）不算；失效的包（12-01）也不算。
            expires_at: Some("2026-12-20T09:26:28+08:00".into()),
        })
    );
    assert_eq!(parse_credits(&json!({"code": 0, "data": {}})), None);
}

#[test]
fn checkin_status_reads_the_activity_payload() {
    let data = json!({"active": true, "today_checked_in": false, "streak_days": 23,
        "daily_credit": 100, "today_credit": 0, "end_time": "2026-12-31 23:59:59"});
    assert_eq!(
        parse_checkin(&data),
        Some(Checkin {
            active: true,
            checked_in_today: false,
            streak_days: 23,
            daily_credit: 100.0,
            ends_at: Some("2026-12-31T23:59:59+08:00".into()),
        })
    );
    assert_eq!(parse_checkin(&Value::Null), None);
}

#[test]
fn errors_say_what_to_do() {
    use reqwest::StatusCode;
    let expired = http_error(StatusCode::UNAUTHORIZED, "<html>401</html>", "glm-5.4");
    assert!(matches!(expired, AppError::Account { .. }));
    assert!(expired.to_string().contains("重新登录 WorkBuddy"));

    let too_long = http_error(
        StatusCode::BAD_REQUEST,
        r#"{"code":11115,"msg":"prompt is too long: 100001 tokens > 100000 maximum"}"#,
        "glm-5.4",
    );
    assert!(matches!(too_long, AppError::Permanent(_)));
    assert!(too_long.to_string().contains("10 万"));

    let no_model = http_error(
        StatusCode::BAD_REQUEST,
        r#"{"code":11102,"msg":"model not found","displayMsg":{"zh":"模型不存在"}}"#,
        "glm-4.6",
    );
    assert!(no_model.to_string().contains("「glm-4.6」"));
    assert!(no_model.to_string().contains("模型不存在"));

    let policy = http_error(
        StatusCode::BAD_REQUEST,
        r#"{"code":11140,"displayMsg":{"zh":"内容不合规"}}"#,
        "glm-5.4",
    );
    assert!(policy.to_string().contains("内容策略"));

    let broke = http_error(
        StatusCode::BAD_REQUEST,
        r#"{"code":12000,"msg":"积分不足，请充值"}"#,
        "glm-5.4",
    );
    assert!(matches!(broke, AppError::Account { .. }));
}

#[test]
fn refresh_two_hours_ahead_but_not_with_a_dead_refresh_token() {
    let now = 1_800_000_000;
    let mut s = session("t");
    s.expires_at = now + 3 * 3600;
    assert!(!s.needs_refresh(now));
    s.expires_at = now + 3600;
    assert!(s.needs_refresh(now));
    s.expires_at = 0;
    assert!(s.needs_refresh(now), "不知道什么时候到期就先续一次");
    s.refresh_expires_at = now - 1;
    assert!(!s.needs_refresh(now), "续期令牌过期了，只能重新登录");
    s.refresh_expires_at = 0;
    s.refresh_token.clear();
    assert!(!s.needs_refresh(now));
}

#[tokio::test]
async fn an_expiring_token_is_refreshed_and_the_rotated_tokens_are_kept() {
    let (db, _dir) = temp_db().await;
    let now = chrono::Utc::now().timestamp();
    assert_eq!(
        access_token_at(&db, &endpoints("http://127.0.0.1:9"), now)
            .await
            .unwrap(),
        None,
        "没登录"
    );

    let (base, seen) = serve(vec![(
        "POST",
        "/v2/plugin/auth/token/refresh",
        200,
        "application/json",
        json!({"code": 0, "data": {"accessToken": "at-2", "refreshToken": "rt-2",
            "expiresIn": 2419200, "refreshExpiresIn": 2591999}})
        .to_string(),
    )])
    .await;
    let mut old = session("at-1");
    old.expires_at = now + 60;
    save_session(&db, &old).await.unwrap();

    let token = access_token_at(&db, &endpoints(&base), now).await.unwrap();
    assert_eq!(token.as_deref(), Some("at-2"));
    let stored = load_session(&db).await.unwrap().unwrap();
    assert_eq!(stored.refresh_token, "rt-2", "续期令牌会轮换，旧的作废");
    assert_eq!(stored.expires_at, now + 2_419_200);
    assert_eq!(stored.refresh_expires_at, now + 2_591_999);
    assert_eq!(stored.uid, "uid-1234567890", "账号信息不动");

    let requests = seen.lock().unwrap().clone();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].headers["x-refresh-token"], "rt-1");
    assert_eq!(requests[0].headers["x-auth-refresh-source"], "workbuddy");

    // 还新鲜：不再续。
    let again = access_token_at(&db, &endpoints(&base), now).await.unwrap();
    assert_eq!(again.as_deref(), Some("at-2"));
    assert_eq!(seen.lock().unwrap().len(), 1);

    logout(&db).await.unwrap();
    assert_eq!(load_session(&db).await.unwrap(), None);
}

#[tokio::test]
async fn completion_is_streamed_and_carries_the_official_headers() {
    let sse = [
        r#"data: {"id":"c","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}"#,
        ": heartbeat",
        r#"data: {"id":"c","choices":[{"index":0,"delta":{"content":"梯度"}}]}"#,
        r#"data: {"id":"c","choices":[{"index":0,"delta":{"content":"下降"}}]}"#,
        r#"data: {"id":"c","choices":[{"index":0,"delta":{},"finish_reason":"length"}]}"#,
        r#"data: {"id":"c","choices":[],"usage":{"prompt_tokens":32,"completion_tokens":4,"total_tokens":36,"credit":0.05}}"#,
        "data: [DONE]",
        "",
    ]
    .join("\n\n");
    let (base, seen) = serve(vec![(
        "POST",
        "/v2/chat/completions",
        200,
        "text/event-stream",
        sse,
    )])
    .await;
    let token = jwt(json!({"sub": "uid-9", "iss": "https://www.workbuddy.cn/auth/realms/copilot"}));
    let req = ChatRequest::text(
        "glm-5.4",
        Some("你是助教".into()),
        vec![ChatMessage::user("讲讲")],
    );
    let reply = complete(
        &endpoints(&base).chat_url(),
        &token,
        &plain_client(),
        &req,
        None,
    )
    .await
    .unwrap();
    assert_eq!(reply.content, "梯度下降");
    assert!(reply.truncated, "finish_reason length 是截断");
    let usage = reply.usage.unwrap();
    assert_eq!((usage.prompt_tokens, usage.completion_tokens), (32, 4));

    let request = seen.lock().unwrap()[0].clone();
    assert_eq!(request.method, "POST");
    assert_eq!(request.headers["authorization"], format!("Bearer {token}"));
    assert_eq!(request.headers["user-agent"], USER_AGENT);
    assert_eq!(request.headers["x-domain"], "www.workbuddy.cn");
    assert_eq!(request.headers["x-user-id"], "uid-9");
    assert_eq!(request.headers["x-product"], "WorkBuddy");
    let body: Value = serde_json::from_str(&request.body).unwrap();
    assert_eq!(body["stream"], json!(true));
    assert_eq!(body["model"], json!("glm-5.4"));

    // 同一段对话的会话号不变，请求号每次都新。
    let conv = request.headers["x-conversation-id"].clone();
    assert_eq!(conv, conversation_id(&req).to_string());
    assert_eq!(uuid::Uuid::parse_str(&conv).unwrap().get_version_num(), 4);
    let mut longer = req.clone();
    longer.messages.push(ChatMessage::assistant("好"));
    longer.messages.push(ChatMessage::user("再讲细点"));
    assert_eq!(conversation_id(&longer), conversation_id(&req));
}

#[tokio::test]
async fn a_stream_cut_short_is_an_error_not_half_an_answer() {
    let sse = r#"data: {"id":"c","choices":[{"index":0,"delta":{"content":"一半"}}]}"#.to_string()
        + "\n\n";
    let (base, _) = serve(vec![(
        "POST",
        "/v2/chat/completions",
        200,
        "text/event-stream",
        sse,
    )])
    .await;
    let req = ChatRequest::text("glm-5.4", None, vec![ChatMessage::user("讲讲")]);
    let error = complete(
        &endpoints(&base).chat_url(),
        "t",
        &plain_client(),
        &req,
        None,
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("WorkBuddy 流"), "{error}");
}

#[tokio::test]
async fn upstream_errors_are_mapped_before_streaming() {
    let (base, _) = serve(vec![(
        "POST",
        "/v2/chat/completions",
        401,
        "text/html",
        "<html><body>401 Authorization Required</body></html>".into(),
    )])
    .await;
    let req = ChatRequest::text("glm-5.4", None, vec![ChatMessage::user("讲讲")]);
    let error = complete(
        &endpoints(&base).chat_url(),
        "t",
        &plain_client(),
        &req,
        None,
    )
    .await
    .unwrap_err();
    assert!(matches!(error, AppError::Account { .. }));
}

#[tokio::test]
async fn login_waits_for_the_browser_then_collects_the_account() {
    let token = jwt(json!({"sub": "uid-from-jwt", "nickname": "jwt-name"}));
    let (base, seen) = serve(vec![
        (
            "POST",
            "/v2/plugin/auth/state",
            200,
            "application/json",
            json!({"code": 0, "data": {"state": "st-1", "authUrl": "javascript:alert(1)"}})
                .to_string(),
        ),
        (
            "GET",
            "/v2/plugin/auth/token",
            200,
            "application/json",
            json!({"code": 11217, "msg": "waiting"}).to_string(),
        ),
        (
            "GET",
            "/v2/plugin/auth/token",
            200,
            "application/json",
            json!({"code": 0, "data": {"accessToken": token, "refreshToken": "rt",
                "expiresIn": 100, "refreshExpiresAt": 1_900_000_000_000_i64, "domain": "www.workbuddy.cn"}})
            .to_string(),
        ),
        (
            "GET",
            "/v2/plugin/account",
            200,
            "application/json",
            json!({"code": 0, "data": {"uid": "uid-real", "nickname": "小明"}}).to_string(),
        ),
    ])
    .await;
    let ep = endpoints(&base);
    let client = plain_client();
    let start = start_login_at(&ep, &client).await.unwrap();
    assert_eq!(start.state, "st-1");
    assert_eq!(
        start.url,
        format!("{base}/login?state=st-1"),
        "确认页只认 http(s)"
    );

    assert_eq!(
        poll_login_at(&ep, &client, "st-1", 1000).await.unwrap(),
        None
    );
    let session = poll_login_at(&ep, &client, "st-1", 1000)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(session.uid, "uid-real");
    assert_eq!(session.nickname.as_deref(), Some("小明"));
    assert_eq!(session.expires_at, 1100);
    assert_eq!(session.refresh_expires_at, 1_900_000_000, "毫秒换成秒");
    assert_eq!(session.domain, "www.workbuddy.cn");
    let polls: Vec<String> = seen
        .lock()
        .unwrap()
        .iter()
        .filter(|s| s.path.starts_with("/v2/plugin/auth/token"))
        .map(|s| s.path.clone())
        .collect();
    assert!(
        polls.iter().all(|p| p.ends_with("?state=st-1")),
        "{polls:?}"
    );
    let view = AccountView::of(&session);
    assert_eq!(view.uid_hint, "uid-real");
}

#[tokio::test]
async fn checkin_does_not_claim_twice() {
    let status = |checked: bool| {
        json!({"code": 0, "data": {"active": true, "today_checked_in": checked,
            "streak_days": if checked { 24 } else { 23 }, "daily_credit": 100}})
        .to_string()
    };
    // 今天已经签过：只读状态，不去打领取接口。
    let (base, seen) = serve(vec![(
        "POST",
        "/v2/billing/meter/checkin-activity-status",
        200,
        "application/json",
        status(true),
    )])
    .await;
    let s = session("t");
    let result = claim_checkin(&endpoints(&base), &plain_client(), &s)
        .await
        .unwrap();
    assert!(!result.claimed);
    assert!(seen
        .lock()
        .unwrap()
        .iter()
        .all(|r| r.path != "/v2/billing/meter/daily-checkin"));

    // 还没签：领一次，再读一次状态。
    let (base, seen) = serve(vec![
        (
            "POST",
            "/v2/billing/meter/checkin-activity-status",
            200,
            "application/json",
            status(false),
        ),
        (
            "POST",
            "/v2/billing/meter/checkin-activity-status",
            200,
            "application/json",
            status(true),
        ),
        (
            "POST",
            "/v2/billing/meter/daily-checkin",
            200,
            "application/json",
            json!({"code": 0, "msg": "OK", "data": {}}).to_string(),
        ),
    ])
    .await;
    let result = claim_checkin(&endpoints(&base), &plain_client(), &s)
        .await
        .unwrap();
    assert!(result.claimed);
    assert_eq!(result.credit, 100.0);
    assert_eq!(result.status.unwrap().streak_days, 24);
    let claim = seen
        .lock()
        .unwrap()
        .iter()
        .find(|r| r.path == "/v2/billing/meter/daily-checkin")
        .cloned()
        .unwrap();
    assert_eq!(claim.body, "{}");
    assert_eq!(claim.headers["x-user-id"], "uid-1234567890");

    // 别的设备刚签过：10001 不算失败。
    let (base, _) = serve(vec![
        (
            "POST",
            "/v2/billing/meter/checkin-activity-status",
            200,
            "application/json",
            status(false),
        ),
        (
            "POST",
            "/v2/billing/meter/daily-checkin",
            400,
            "application/json",
            json!({"code": 10001, "msg": "今天已签到，请明天再来"}).to_string(),
        ),
    ])
    .await;
    let result = claim_checkin(&endpoints(&base), &plain_client(), &s)
        .await
        .unwrap();
    assert!(!result.claimed);
}

#[tokio::test]
async fn credits_come_from_the_meter() {
    let (base, seen) = serve(vec![(
        "POST",
        "/v2/billing/meter/get-user-resource",
        200,
        "application/json",
        json!({"code": 0, "data": {"Response": {"Data": {"Accounts": [
            {"Status": 0, "CapacitySize": 500, "CapacityUsed": 120, "CapacityRemain": 380,
             "CycleEndTime": "2026-12-30 12:00:00"}
        ]}}}})
        .to_string(),
    )])
    .await;
    let credits = fetch_credits(&endpoints(&base), &plain_client(), &session("t"))
        .await
        .unwrap();
    assert_eq!(credits.remain, 380.0);
    let request = seen.lock().unwrap()[0].clone();
    assert_eq!(request.body, "{}", "GET 是 404，只能 POST 空对象");
    assert_eq!(request.headers["authorization"], "Bearer t");
}
