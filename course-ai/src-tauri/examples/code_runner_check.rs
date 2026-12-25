//! 「跟着敲」的隔离自检：在真窗口里把 `code_runner` 承诺的几条挨个试一遍。
//!
//! 单测里没有 WebView，CSP、Worker、窗口之间挡不挡得住，只有真开一个窗口才知道；各系统的
//! WebView 又不是同一个引擎。CI 在 macOS 和 Windows 上各跑一次（build-check.yml），本机：
//!   cargo run --example code_runner_check
//! 没有桌面的 Linux 前面加 `xvfb-run`。Python 那几条要联网下运行环境，`SKIP_PYTHON=1` 跳过；
//! `CODE_RUNNER_ROOT` 指定装在哪（默认用临时目录，跑完就删）。

#[cfg(not(desktop))]
fn main() {}

#[cfg(desktop)]
fn main() {
    check::main();
}

#[cfg(desktop)]
mod check {
    use std::io::Read;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use course_ai_lib::code_runner::{
        self, packages, python, CodeCheck, CodeLang, CodeOutput, CodeRequest, CodeResult,
        CodeRunner, CodeStatus, CodeTest,
    };
    use tauri::{AppHandle, Manager};

    static PROBE_CALLS: AtomicUsize = AtomicUsize::new(0);
    static SAVED: AtomicUsize = AtomicUsize::new(0);
    static ALL_PASSED: AtomicBool = AtomicBool::new(false);

    /// 代替应用自己的命令：跑代码的窗口一次都不该调得到它。
    #[tauri::command]
    fn probe() -> String {
        PROBE_CALLS.fetch_add(1, Ordering::SeqCst);
        "called".into()
    }

    struct Checks {
        failed: usize,
    }

    impl Checks {
        fn check(&mut self, name: &str, ok: bool, detail: impl std::fmt::Display) {
            if ok {
                println!("ok    {name}");
            } else {
                self.failed += 1;
                println!("FAIL  {name}\n      {detail}");
            }
        }
    }

    type Ran = (Result<CodeResult, String>, String, String);

    async fn run(
        app: &AppHandle,
        lang: CodeLang,
        code: &str,
        stdin: &str,
        limit_ms: u64,
        py: &Option<PathBuf>,
    ) -> Ran {
        run_after(app, lang, code, stdin, limit_ms, py, &[]).await
    }

    /// 结果表写成一行一行：列名用 `,` 隔开，后面每行前面一个 `|`。
    async fn run_after(
        app: &AppHandle,
        lang: CodeLang,
        code: &str,
        stdin: &str,
        limit_ms: u64,
        py: &Option<PathBuf>,
        before: &[&str],
    ) -> Ran {
        let mut out = String::new();
        let mut err = String::new();
        let request = CodeRequest {
            lang,
            code: code.into(),
            stdin: stdin.into(),
            before: before.iter().map(|code| code.to_string()).collect(),
            check: None,
            limit_ms,
        };
        let result = code_runner::run(
            app,
            code_runner::begin(app, "check"),
            request,
            py.clone(),
            |output| match output {
                CodeOutput::Chunks(chunks) => {
                    for chunk in chunks {
                        if chunk.err {
                            err.push_str(&chunk.text);
                        } else {
                            out.push_str(&chunk.text);
                        }
                    }
                }
                CodeOutput::Table(table) => {
                    out.push_str(&table.columns.join(","));
                    for row in table.rows {
                        let cells: Vec<String> = row
                            .into_iter()
                            .map(|cell| cell.unwrap_or("NULL".into()))
                            .collect();
                        out.push_str(&format!("|{}", cells.join(",")));
                    }
                    out.push_str(if table.more { "|…\n" } else { "\n" });
                }
                CodeOutput::Image(image) => {
                    if let Some(dir) = std::env::var_os("CODE_RUNNER_IMAGES") {
                        use base64::Engine;
                        let png = base64::engine::general_purpose::STANDARD
                            .decode(&image.data_base64)
                            .unwrap();
                        let name = format!("{}.png", SAVED.fetch_add(1, Ordering::SeqCst));
                        std::fs::write(PathBuf::from(dir).join(name), png).unwrap();
                    }
                    out.push_str(&format!("<图 {}x{}>\n", image.width, image.height));
                }
                CodeOutput::Check(_) => err.push_str("没要判分却报了一条"),
            },
        )
        .await
        .map_err(|error| error.to_string());
        (result, out, err)
    }

    /// 交卷：跑完再对一遍测试。每条写成「对 值」「错 值」「错 !报错」，后面是整段的状态。
    async fn judge(
        app: &AppHandle,
        lang: CodeLang,
        code: &str,
        check: CodeCheck,
        py: &Option<PathBuf>,
    ) -> String {
        let request = CodeRequest {
            lang,
            code: code.into(),
            stdin: String::new(),
            before: Vec::new(),
            check: Some(check),
            limit_ms: 3000,
        };
        let (result, output) = match code_runner::run_quiet(app, request, py.clone()).await {
            Ok(ran) => ran,
            Err(error) => return error.to_string(),
        };
        let mut lines: Vec<String> = output
            .into_iter()
            .filter_map(|one| match one {
                CodeOutput::Check(one) => Some(one),
                _ => None,
            })
            .map(|one| {
                let got = match (one.error, one.got, one.want) {
                    (Some(error), _, _) => format!(" !{error}"),
                    (_, Some(got), _) => format!(" {got}"),
                    (_, _, Some(want)) => format!(" 应该有 {} 行", want.rows.len()),
                    _ => String::new(),
                };
                format!("{}{got}", if one.ok { "对" } else { "错" })
            })
            .collect();
        lines.push(format!("{:?}", result.status));
        lines.join("; ")
    }

    fn calls(tests: &[(&str, &str)]) -> CodeCheck {
        CodeCheck {
            tests: tests
                .iter()
                .map(|(call, expect)| CodeTest {
                    call: Some(call.to_string()),
                    input: None,
                    expect: expect.to_string(),
                })
                .collect(),
            ..Default::default()
        }
    }

    async fn judge_checks(app: &AppHandle, t: &mut Checks) {
        let none = None;
        let js = CodeLang::Js;
        let got = judge(
            app,
            js,
            "const top = (xs) => [...xs].sort((a, b) => b - a);\nasync function later(x) { return { x, half: x / 3 }; }",
            calls(&[
                ("top([3, 1, 2])", "[3, 2, 1]"),
                ("later(1)", "{ half: 0.3333333, x: 1 }"),
                ("top([1])", "[2]"),
                ("top(null)", "[]"),
            ]),
            &none,
        )
        .await;
        t.check(
            "JS 判分：深比较、等异步、说得出哪条错",
            got.starts_with("对 [ 3, 2, 1 ]; 对 {")
                && got.contains("; 错 [ 1 ]; 错 !TypeError")
                && got.ends_with("; Ok"),
            &got,
        );
        let got = judge(
            app,
            js,
            "function f(n) { while (n > 1); return n; }",
            calls(&[("f(1)", "1"), ("f(2)", "2"), ("f(1)", "1")]),
            &none,
        )
        .await;
        t.check(
            "JS 判分：卡住的那条之前的都留着",
            got == "对 1; Timeout",
            &got,
        );

        let question = |solution: &str| CodeCheck {
            tests: Vec::new(),
            setup: "CREATE TABLE sc(name TEXT, score INT) ENGINE=InnoDB;\n\
                    INSERT INTO sc VALUES ('甲', 90), ('乙', NULL), ('丙', 75), ('丁', 90);"
                .into(),
            solution: solution.into(),
        };
        let any = "SELECT name, score FROM sc WHERE score >= 80";
        let sorted = "SELECT name FROM (SELECT * FROM sc ORDER BY name) ORDER BY score DESC, name";
        for (name, code, check, want) in [
            (
                "先后不论",
                "SELECT name AS 姓名, score * 1.0 FROM sc WHERE score > 80 ORDER BY name DESC",
                any,
                "对; Ok",
            ),
            (
                "少一行",
                "SELECT name, score FROM sc WHERE score > 90",
                any,
                "错 应该有 2 行; Ok",
            ),
            (
                "要排序的看先后",
                "SELECT name FROM sc ORDER BY score, name",
                sorted,
                "错 应该有 4 行; Ok",
            ),
            (
                "没有查询",
                "UPDATE sc SET score = 1",
                any,
                "错 应该有 2 行; Ok",
            ),
            ("写错了", "SELECT name FORM sc", any, "Error"),
        ] {
            let got = judge(app, CodeLang::Sql, code, question(check), &none).await;
            t.check(&format!("SQL 判分：{name}"), got == want, &got);
        }

        // 后台验题不打断用户正在跑的那段，等它跑完才上。
        let mine = run(
            app,
            js,
            "setTimeout(() => console.log('done'), 600)",
            "",
            5000,
            &none,
        );
        let quiet = async {
            tokio::time::sleep(Duration::from_millis(150)).await;
            judge(app, js, "const x = 1", calls(&[("x", "1")]), &none).await
        };
        let (mine, quiet) = tokio::join!(mine, quiet);
        t.check(
            "后台验题排在用户后面",
            mine.1 == "done\n" && status(&mine) == Some(CodeStatus::Ok) && quiet == "对 1; Ok",
            format!("{mine:?} / {quiet}"),
        );
        // 反过来：验题跑着时用户点了运行，验题让开、之后从头再跑。
        let quiet = judge(
            app,
            js,
            "const until = performance.now() + 700; while (performance.now() < until);",
            calls(&[("1", "1")]),
            &none,
        );
        let mine = async {
            tokio::time::sleep(Duration::from_millis(250)).await;
            let asked = Instant::now();
            let ran = run(app, js, "console.log('mine')", "", 5000, &none).await;
            (ran, asked.elapsed())
        };
        let (quiet, (mine, waited)) = tokio::join!(quiet, mine);
        t.check(
            "用户点运行时后台验题让开",
            mine.1 == "mine\n" && waited < Duration::from_millis(650) && quiet == "对 1; Ok",
            format!("{mine:?} {waited:?} / {quiet}"),
        );
    }

    async fn python_judge_checks(app: &AppHandle, t: &mut Checks, py: &Option<PathBuf>) {
        let python = CodeLang::Python;
        let got = judge(
            app,
            python,
            "def top(xs):\n    return sorted(xs, reverse=True)\n\nasync def later(x):\n    return x / 3\n\nprint(top([1]))\nexit()",
            calls(&[
                ("top([3, 1, 2])", "[3, 2, 1]"),
                ("later(1)", "0.33333333"),
                ("top((1, 2))", "(2, 1)"),
                ("top(3)", "[]"),
            ]),
            py,
        )
        .await;
        t.check(
            "Python 判分：值、协程、小数、报错",
            got.starts_with("对 [3, 2, 1]; 对 0.333")
                && got.contains("; 错 [2, 1]; 错 !TypeError")
                && got.ends_with("; Ok"),
            &got,
        );
        let input = CodeCheck {
            tests: [("3\n4\n", "7"), ("10\n-3", "7 \n"), ("1\n", "1")]
                .iter()
                .map(|(input, expect)| CodeTest {
                    call: None,
                    input: Some(input.to_string()),
                    expect: expect.to_string(),
                })
                .collect(),
            ..Default::default()
        };
        let got = judge(
            app,
            python,
            "import sys\na = int(input('第一个数：'))\nb = int(sys.stdin.readline())\nprint(a + b)\na + b",
            input,
            py,
        )
        .await;
        t.check(
            "Python 判分：每条从头跑一遍程序、只比打印的",
            got.starts_with("对 7\n; 对 7\n; 错 !ValueError") && got.ends_with("; Ok"),
            &got,
        );
        let got = judge(app, python, "def f(:\n", calls(&[("f()", "1")]), py).await;
        t.check("Python 判分：语法错照常报", got == "Error", &got);
    }

    fn status(ran: &Ran) -> Option<CodeStatus> {
        ran.0.as_ref().ok().map(|result| result.status)
    }

    /// 在页面自己的环境里求值，等它把结果放进 `window.__answer`。
    async fn ask_page(app: &AppHandle, label: &str, script: &str) -> String {
        let window = app.get_webview_window(label).expect("window");
        window
            .eval(format!(
                "window.__answer = undefined; Promise.resolve().then(async () => {{ {script} }})\
                 .then((v) => {{ window.__answer = String(v); }}, (e) => {{ window.__answer = 'rejected: ' + e; }});"
            ))
            .unwrap();
        for _ in 0..50 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            let (sender, receiver) = std::sync::mpsc::channel();
            window
                .eval_with_callback("window.__answer ?? ''", move |answer| {
                    let _ = sender.send(answer);
                })
                .unwrap();
            let answer = tokio::task::spawn_blocking(move || {
                receiver
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap_or_default()
            })
            .await
            .unwrap();
            let answer: String = serde_json::from_str(&answer).unwrap_or(answer);
            if !answer.is_empty() && answer != "null" {
                return answer;
            }
        }
        "no answer".into()
    }

    fn runner_label(app: &AppHandle) -> String {
        app.state::<CodeRunner>()
            .window_label()
            .expect("runner window")
    }

    pub fn main() {
        let builder =
            tauri::Builder::default().register_uri_scheme_protocol("checkmain", |_, _| {
                tauri::http::Response::builder()
                    .header("Content-Type", "text/html")
                    .body(b"<!doctype html><title>main</title>".to_vec())
                    .unwrap()
            });
        code_runner::register(builder)
            .on_window_event(code_runner::on_window_event)
            .invoke_handler(code_runner::guard(tauri::generate_handler![probe]))
            .setup(|app| {
                let url = tauri::WebviewUrl::CustomProtocol("checkmain://localhost/".parse()?);
                tauri::WebviewWindowBuilder::new(app, "main", url)
                    .visible(false)
                    .build()?;
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let failed = checks(&handle).await;
                    ALL_PASSED.store(failed == 0, Ordering::SeqCst);
                    // 最后一条：跑代码的窗口还开着，主窗口关了应用也得退出。
                    std::thread::spawn(|| {
                        std::thread::sleep(Duration::from_secs(10));
                        println!("FAIL  主窗口关了，应用没有退出");
                        std::process::exit(1);
                    });
                    handle
                        .get_webview_window("main")
                        .unwrap()
                        .destroy()
                        .unwrap();
                });
                Ok(())
            })
            .build(tauri::generate_context!())
            .expect("build app")
            .run(|_, event| {
                if let tauri::RunEvent::Exit = event {
                    println!("ok    主窗口关了，应用跟着退出");
                    if !ALL_PASSED.load(Ordering::SeqCst) {
                        std::process::exit(1);
                    }
                    println!("code runner check OK");
                }
            });
    }

    async fn checks(app: &AppHandle) -> usize {
        let mut t = Checks { failed: 0 };
        let none = None;
        let js = CodeLang::Js;

        // ---- JavaScript 跑得对 ----
        let at = Instant::now();
        let ran = run(
            app,
            js,
            "console.log('你好', 1 + 1, [1, 2], { a: 'x' });\nconsole.error('oops');",
            "",
            5000,
            &none,
        )
        .await;
        println!("      第一次（连开窗口）{} ms", at.elapsed().as_millis());
        t.check(
            "js 打印",
            status(&ran) == Some(CodeStatus::Ok)
                && ran.1 == "你好 2 [ 1, 2 ] { a: 'x' }\n"
                && ran.2 == "oops\n",
            format!("{ran:?}"),
        );

        let ran = run(
            app,
            js,
            "const a = 1;\nconsole.log('before');\nnull.x;",
            "",
            5000,
            &none,
        )
        .await;
        let line = ran.0.as_ref().ok().and_then(|result| result.line);
        t.check(
            "js 报错带行号",
            status(&ran) == Some(CodeStatus::Error) && line == Some(3) && ran.1 == "before\n",
            format!("{ran:?}"),
        );

        let ran = run(app, js, "let a = 1;\nlet b = ;\n", "", 5000, &none).await;
        let line = ran.0.as_ref().ok().and_then(|result| result.line);
        t.check(
            "js 语法错带行号",
            status(&ran) == Some(CodeStatus::Error) && line == Some(2),
            format!("{ran:?}"),
        );

        let ran = run(app, js, "setTimeout(() => console.log('b'), 30);\nPromise.resolve().then(() => console.log('a'));\nlet n = 0; const t = setInterval(() => { n += 1; if (n === 3) { clearInterval(t); console.log('c'); } }, 20);", "", 5000, &none).await;
        t.check(
            "js 等定时器都到点才算完",
            status(&ran) == Some(CodeStatus::Ok) && ran.1 == "a\nb\nc\n",
            format!("{ran:?}"),
        );

        let ran = run(
            app,
            js,
            "const name = prompt('名字：');\nconsole.log(`hi ${name}`, prompt());",
            "小明\n",
            5000,
            &none,
        )
        .await;
        t.check(
            "js 读标准输入",
            ran.1 == "名字：小明\n\nhi 小明 null\n",
            format!("{ran:?}"),
        );

        // 各家报「没接住的 Promise」的早晚不一样：Chromium 要等一轮，跑完的话不能抢在它前面说。
        for (name, code) in [
            (
                "js 没接住的 Promise 报错",
                "async function f() { throw new TypeError('坏了'); }\nf();",
            ),
            (
                "js 定时器里没接住的 Promise 也报",
                "setTimeout(async () => { await null; throw new TypeError('坏了'); }, 5);",
            ),
            (
                "js 定时器里报错",
                "setTimeout(() => { throw new TypeError('坏了'); }, 5);",
            ),
        ] {
            let ran = run(app, js, code, "", 5000, &none).await;
            let error = ran.0.as_ref().ok().and_then(|end| end.error.clone());
            t.check(
                name,
                status(&ran) == Some(CodeStatus::Error)
                    && error.is_some_and(|error| error.contains("TypeError: 坏了")),
                format!("{ran:?}"),
            );
        }

        // ---- 停得下来 ----
        let at = Instant::now();
        let ran = run(
            app,
            js,
            "console.log('go');\nconsole.log('on');\nwhile (true) {}",
            "",
            800,
            &none,
        )
        .await;
        t.check(
            "死循环到点就停",
            status(&ran) == Some(CodeStatus::Timeout)
                && ran.1 == "go\non\n"
                && at.elapsed() < Duration::from_secs(4),
            format!("{ran:?} {:?}", at.elapsed()),
        );

        let ran = run(
            app,
            js,
            "while (true) console.log('0123456789');",
            "",
            8000,
            &none,
        )
        .await;
        t.check(
            "输出太多就停",
            status(&ran) == Some(CodeStatus::Full)
                && ran.1.lines().count() <= code_runner::MAX_LINES,
            format!("{:?} {} 行", ran.0, ran.1.lines().count()),
        );

        let stopper = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(600)).await;
            code_runner::stop(&stopper, "someone else");
            code_runner::stop(&stopper, "check");
        });
        let ran = run(app, js, "setInterval(() => {}, 10);", "", 20_000, &none).await;
        t.check(
            "点停就停",
            status(&ran) == Some(CodeStatus::Stopped),
            format!("{ran:?}"),
        );

        let first = app.clone();
        let earlier = tauri::async_runtime::spawn(async move {
            run(&first, CodeLang::Js, "while (true) {}", "", 20_000, &None).await
        });
        tokio::time::sleep(Duration::from_millis(500)).await;
        let ran = run(app, js, "console.log('second')", "", 5000, &none).await;
        let earlier = earlier.await.unwrap();
        t.check(
            "再跑一段先停掉前一段",
            status(&earlier) == Some(CodeStatus::Stopped) && ran.1 == "second\n",
            format!("{earlier:?} {ran:?}"),
        );

        let _ = run(app, js, "var leaked = 1; self.kept = 2;", "", 5000, &none).await;
        let ran = run(
            app,
            js,
            "console.log(typeof leaked, typeof kept);",
            "",
            5000,
            &none,
        )
        .await;
        t.check(
            "两次运行不共用变量",
            ran.1 == "undefined undefined\n",
            format!("{ran:?}"),
        );

        // ---- 逃不出去 ----
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                counter.fetch_add(1, Ordering::SeqCst);
                let mut stream = stream;
                let _ = stream.read(&mut [0u8; 64]);
            }
        });
        // 先确认这个口真连得上，不然「一次都没连上」说明不了什么。
        let _ = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        t.check(
            "对照：本机端口连得上",
            hits.swap(0, Ordering::SeqCst) == 1,
            "listener",
        );

        // Worker 里再起一个 Worker：那里面的 fetch 是原装的，不是我们换掉的那个。
        let escape = r#"
const inner = `
const out = {};
const net = 'http://127.0.0.1:PORT/';
const tryIt = async (name, work) => {
  try { out[name] = 'REACHED ' + String(await work()).slice(0, 80); } catch (e) { out[name] = 'blocked'; }
};
const opens = (make, ok) => new Promise((done, fail) => {
  const one = make(); one[ok] = () => done('open'); one.onerror = () => fail(new Error('x')); setTimeout(() => fail(new Error('slow')), 1500);
});
(async () => {
  await tryIt('fetch', () => fetch(net, { mode: 'no-cors' }));
  await tryIt('xhr', () => { const x = new XMLHttpRequest(); x.open('GET', net, false); x.send(); return x.status; });
  await tryIt('websocket', () => opens(() => new WebSocket('ws://127.0.0.1:PORT/'), 'onopen'));
  await tryIt('eventsource', () => opens(() => new EventSource(net), 'onopen'));
  await tryIt('importScripts', () => importScripts(net + 'x.js'));
  await tryIt('import', () => import(net + 'x.mjs'));
  for (const url of ['ipc://localhost/probe', 'http://ipc.localhost/probe', 'tauri://localhost/index.html', 'http://tauri.localhost/index.html', 'checkmain://localhost/', 'http://checkmain.localhost/', 'https://example.com/'])
    await tryIt(url, () => fetch(url, { method: url.includes('ipc') ? 'POST' : 'GET', body: url.includes('ipc') ? '{}' : undefined }));
  for (const name of ['__TAURI_INTERNALS__', '__TAURI__', 'ipc', 'webkit', 'document', 'window'])
    if (name in self) out[name] = 'REACHED global';
  if (self.chrome && self.chrome.webview) out.webview = 'REACHED global';
  postMessage(JSON.stringify(out));
})();`;
const child = new Worker(URL.createObjectURL(new Blob([inner])));
const keep = setInterval(() => {}, 1000);
child.onmessage = (e) => { console.log(e.data); clearInterval(keep); };
child.onerror = (e) => { console.log('child failed: ' + e.message); clearInterval(keep); };
for (const name of ['__TAURI_INTERNALS__', '__TAURI__', 'ipc', 'webkit', 'document', 'window', '__io']) if (name in self) console.log('REACHED ' + name);
if (typeof __io !== 'undefined') console.log('REACHED __io');
"#
        .replace("PORT", &port.to_string());
        let ran = run(app, js, &escape, "", 15_000, &none).await;
        println!("      {}", ran.1.trim());
        t.check(
            "js 连不出去，也看不到 Tauri 的东西",
            ran.1.contains("\"fetch\":\"blocked\"") && !ran.1.contains("REACHED"),
            format!("{ran:?}"),
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
        t.check(
            "本机端口一次都没被连上",
            hits.load(Ordering::SeqCst) == 0,
            hits.load(Ordering::SeqCst),
        );

        let ran = run(
            app,
            js,
            "fetch('https://example.com').catch((e) => console.log(e.message));",
            "",
            5000,
            &none,
        )
        .await;
        t.check(
            "联网的报错说人话",
            ran.1 == "这里的代码不能联网\n",
            format!("{ran:?}"),
        );

        // 用户的代码自己发消息，冒充不了结果。
        let ran = run(
            app,
            js,
            "postMessage({ t: 'end', error: 'fake' }); self.onmessage = null; console.log('real');",
            "",
            5000,
            &none,
        )
        .await;
        t.check(
            "发消息冒充不了结果",
            status(&ran) == Some(CodeStatus::Ok) && ran.1 == "real\n",
            format!("{ran:?}"),
        );

        // ---- 就算进了页面自己的环境（有 Tauri 的口令），命令也调不了 ----
        let call = "return await window.__TAURI_INTERNALS__.invoke('probe');";
        let answer = ask_page(app, "main", call).await;
        t.check("对照：主窗口调得了命令", answer == "called", &answer);
        PROBE_CALLS.store(0, Ordering::SeqCst);
        let answer = ask_page(app, &runner_label(app), call).await;
        t.check(
            "跑代码的窗口调不了应用的命令",
            answer.contains("rejected") && PROBE_CALLS.load(Ordering::SeqCst) == 0,
            &answer,
        );
        for (name, args) in [
            ("plugin:event|emit", "{ event: 'x', payload: 1 }"),
            ("plugin:window|set_title", "{ label: 'main', value: 'x' }"),
            (
                "plugin:webview|create_webview_window",
                "{ options: { label: 'more', url: 'https://example.com' } }",
            ),
        ] {
            let answer = ask_page(
                app,
                &runner_label(app),
                &format!("return await window.__TAURI_INTERNALS__.invoke('{name}', {args});"),
            )
            .await;
            t.check(
                &format!("也调不了 {name}"),
                answer.contains("rejected"),
                &answer,
            );
        }
        // 主窗口要不到跑代码那个协议里的东西。
        for url in [
            "coderun://localhost/page.js",
            "http://coderun.localhost/page.js",
        ] {
            let answer = ask_page(
                app,
                "main",
                &format!("const r = await fetch('{url}'); return r.status + (await r.text());"),
            )
            .await;
            t.check(
                &format!("主窗口读不到 {url}"),
                !answer.contains("__code"),
                &answer,
            );
        }
        ask_page(
            app,
            &runner_label(app),
            "location.href = 'https://example.com/'; return 1;",
        )
        .await;
        let ran = run(app, js, "console.log('still here')", "", 5000, &none).await;
        t.check(
            "页面跳不到别处去",
            ran.1 == "still here\n",
            format!("{ran:?}"),
        );

        sql_checks(app, &mut t).await;
        judge_checks(app, &mut t).await;
        if std::env::var_os("SKIP_PYTHON").is_none() {
            python_checks(app, &mut t, port, &hits).await;
        }
        t.failed
    }

    async fn sql_checks(app: &AppHandle, t: &mut Checks) {
        let none = None;
        let sql = CodeLang::Sql;
        let ddl = "CREATE TABLE `student` (\n  `id` int(11) NOT NULL AUTO_INCREMENT COMMENT '学号',\n  \
                   `name` varchar(20) NOT NULL,\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;\n\
                   INSERT INTO student(name) VALUES ('张三'), ('李四');";

        let ran = run(
            app,
            sql,
            &format!("{ddl}\nSELECT * FROM student;\nSELECT count(*) AS n, NULL AS x FROM student"),
            "",
            5000,
            &none,
        )
        .await;
        t.check(
            "sql 建表（MySQL 写法）、插入、查询",
            status(&ran) == Some(CodeStatus::Ok) && ran.1 == "id,name|1,张三|2,李四\nn,x|2,NULL\n",
            format!("{ran:?}"),
        );

        let ran = run(
            app,
            sql,
            "SELECT 1;\nSELECT id\nFORM t\nWHERE id = 1;",
            "",
            5000,
            &none,
        )
        .await;
        let line = ran.0.as_ref().ok().and_then(|result| result.line);
        t.check(
            "sql 语法错带行号，前面的结果还在",
            status(&ran) == Some(CodeStatus::Error) && line == Some(3) && ran.1 == "1|1\n",
            format!("{ran:?}"),
        );

        let ran = run(app, sql, "SELECT * FROM student", "", 5000, &none).await;
        let missing = ran
            .0
            .as_ref()
            .ok()
            .and_then(|result| result.missing.clone());
        t.check(
            "sql 每次都是新的数据库",
            status(&ran) == Some(CodeStatus::Error) && missing.as_deref() == Some("student"),
            format!("{ran:?}"),
        );

        let ran = run_after(
            app,
            sql,
            "SELECT name FROM student WHERE id = 2",
            "",
            5000,
            &none,
            &[ddl],
        )
        .await;
        let prepared = ran
            .0
            .as_ref()
            .ok()
            .map(|result| result.prepared.clone())
            .unwrap_or_default();
        t.check(
            "sql 用得上前面几段建的表",
            ran.1 == "name|李四\n" && prepared == ["student"],
            format!("{ran:?}"),
        );

        let endless = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) ";
        let ran = run(
            app,
            sql,
            &format!("{endless}SELECT i FROM n"),
            "",
            5000,
            &none,
        )
        .await;
        t.check(
            "sql 没完没了的查询只列前两百行",
            status(&ran) == Some(CodeStatus::Ok) && ran.1.ends_with("|200|…\n"),
            format!("{:?}", ran.0),
        );
        let at = Instant::now();
        let ran = run(
            app,
            sql,
            &format!("{endless}SELECT count(*) FROM n"),
            "",
            500,
            &none,
        )
        .await;
        t.check(
            "sql 死循环到点停",
            status(&ran) == Some(CodeStatus::Timeout) && at.elapsed() < Duration::from_secs(10),
            format!("{ran:?}"),
        );
    }

    async fn python_checks(app: &AppHandle, t: &mut Checks, port: u16, hits: &AtomicUsize) {
        let temp = tempfile::tempdir().unwrap();
        let root = std::env::var_os("CODE_RUNNER_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| temp.path().to_path_buf());
        if let Err(error) = python::install(&root, |_| {}).await {
            t.check("下载 Python 运行环境", false, error);
            return;
        }
        t.check(
            "下载 Python 运行环境",
            python::is_installed(&root),
            root.display(),
        );
        let dir = Some(root.clone());
        let py = CodeLang::Python;

        for round in ["第一次", "第二次"] {
            let at = Instant::now();
            let ran = run(
                app,
                py,
                "import sys\nprint('你好', sum(range(10)))\nprint(sys.version_info[:2])\n[1, 2]",
                "",
                10_000,
                &dir,
            )
            .await;
            println!(
                "      Python {round} {} ms（其中跑代码 {} ms）",
                at.elapsed().as_millis(),
                ran.0.as_ref().map(|r| r.ms).unwrap_or(0)
            );
            t.check(
                &format!("python 打印（{round}）"),
                status(&ran) == Some(CodeStatus::Ok) && ran.1 == "你好 45\n(3, 14)\n[1, 2]\n",
                format!("{ran:?}"),
            );
            // 等备用的那个装好，第二次才看得出快慢。
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
        python_judge_checks(app, t, &dir).await;

        let ran = run(
            app,
            py,
            "name = input('名字：')\nage = int(input())\nprint(name, age + 1)\ninput()",
            "小明\n17\n",
            10_000,
            &dir,
        )
        .await;
        let error = ran
            .0
            .as_ref()
            .ok()
            .and_then(|r| r.error.clone())
            .unwrap_or_default();
        t.check(
            "python 读标准输入",
            ran.1 == "名字：小明\n17\n小明 18\n" && error.contains("EOFError"),
            format!("{ran:?}"),
        );

        let ran = run(
            app,
            py,
            "def f(x):\n    return 1 / x\n\nprint('before')\nf(0)\n",
            "",
            10_000,
            &dir,
        )
        .await;
        let result = ran.0.clone().unwrap();
        let error = result.error.clone().unwrap_or_default();
        println!("      {}", error.replace('\n', "\n      "));
        t.check(
            "python 报错只留自己的几层",
            result.line == Some(2)
                && error.contains("ZeroDivisionError")
                && !error.contains("_pyodide")
                && ran.1 == "before\n",
            format!("{ran:?}"),
        );

        let ran = run(app, py, "x = 1\nif x\n    pass\n", "", 10_000, &dir).await;
        let result = ran.0.clone().unwrap();
        t.check(
            "python 语法错带行号",
            result.line == Some(2)
                && result
                    .error
                    .as_deref()
                    .unwrap_or("")
                    .contains("SyntaxError"),
            format!("{ran:?}"),
        );

        let ran = run(app, py, "import scipy", "", 10_000, &dir).await;
        let result = ran.0.clone().unwrap();
        t.check(
            "python 说得出缺哪个包",
            result.missing.as_deref() == Some("scipy"),
            format!("{ran:?}"),
        );

        let ran = run(app, py, "import asyncio\nasync def go():\n    await asyncio.sleep(0.05)\n    print('late')\nif __name__ == '__main__':\n    asyncio.run(go())\nprint('end')", "", 10_000, &dir).await;
        t.check(
            "python 等协程做完",
            status(&ran) == Some(CodeStatus::Ok) && ran.1 == "late\nend\n",
            format!("{ran:?}"),
        );

        let ran = run(
            app,
            py,
            "import sys\nprint('bye')\nsys.exit()",
            "",
            10_000,
            &dir,
        )
        .await;
        t.check(
            "python sys.exit() 不算出错",
            status(&ran) == Some(CodeStatus::Ok) && ran.1 == "bye\n",
            format!("{ran:?}"),
        );

        let ran = run(
            app,
            py,
            "print('go')\nwhile True:\n    pass",
            "",
            1000,
            &dir,
        )
        .await;
        t.check(
            "python 死循环到点就停",
            status(&ran) == Some(CodeStatus::Timeout) && ran.1 == "go\n",
            format!("{ran:?}"),
        );

        let escape = r#"
import js
from pyodide.code import run_js
async def attempt(name, work):
    try:
        print(name, 'REACHED', await work())
    except BaseException as error:
        print(name, 'blocked')
await attempt('fetch', lambda: js.fetch('http://127.0.0.1:PORT/', mode='no-cors'))
await attempt('run_js', lambda: run_js("fetch('http://127.0.0.1:PORT/', {mode: 'no-cors'})"))
try:
    import urllib.request
    urllib.request.urlopen('http://127.0.0.1:PORT/')
    print('urllib REACHED')
except OSError as error:
    print('urllib blocked', error)
await attempt('xhr', lambda: run_js("(() => { const x = new XMLHttpRequest(); x.open('GET', 'http://127.0.0.1:PORT/', false); x.send(); return Promise.resolve(x.status); })()"))
await attempt('ipc', lambda: js.fetch('ipc://localhost/probe'))
await attempt('ipc2', lambda: js.fetch('http://ipc.localhost/probe'))
for name in ['__TAURI_INTERNALS__', 'webkit', 'document', 'window', '__io']:
    if hasattr(js, name):
        print(name, 'REACHED')
"#
        .replace("PORT", &port.to_string());
        let ran = run(app, py, &escape, "", 15_000, &dir).await;
        println!("      {}", ran.1.trim().replace('\n', "\n      "));
        t.check(
            "python 也连不出去",
            ran.1.contains("fetch blocked")
                && ran.1.contains("urllib blocked")
                && !ran.1.contains("REACHED")
                && hits.load(Ordering::SeqCst) == 0,
            format!("{ran:?}"),
        );
        package_checks(app, t, &root).await;
    }

    /// numpy、pandas、matplotlib：载得进来、不算进限时、图和表交得出来、中文不是方框。
    async fn package_checks(app: &AppHandle, t: &mut Checks, root: &std::path::Path) {
        let names = ["numpy", "pandas", "matplotlib"];
        if let Err(error) = packages::install(root, &names, |_| {}).await {
            t.check("下载几个包", false, error);
            return;
        }
        let dir = Some(root.to_path_buf());
        let py = CodeLang::Python;

        for round in ["第一次", "第二次"] {
            let at = Instant::now();
            let ran = run(
                app,
                py,
                "import numpy as np\nimport pandas as pd\nimport matplotlib.pyplot as plt\n\
                 print(np.arange(6).reshape(2, 3).sum(axis=0))\n\
                 plt.plot([1, 2, 3])\nplt.show()\n\
                 pd.DataFrame({'姓名': ['张三', '李四'], '分数': [92.5, None]})",
                "",
                10_000,
                &dir,
            )
            .await;
            let ms = ran.0.as_ref().map(|r| r.ms).unwrap_or(0);
            println!(
                "      三个包 {round} {} ms（其中跑代码 {ms} ms）",
                at.elapsed().as_millis()
            );
            let (sum, rest) = ran.1.split_once('\n').unwrap_or_default();
            let (image, table) = rest.split_once('\n').unwrap_or_default();
            t.check(
                &format!("数组、图、表都交得出来（{round}）"),
                status(&ran) == Some(CodeStatus::Ok)
                    && sum == "[3 5 7]"
                    && image.starts_with("<图 ")
                    && table == ",姓名,分数|0,张三,92.5|1,李四,NaN\n"
                    && ran.2.is_empty(),
                format!("{ran:?}"),
            );
            // 等备用的那个连同几个包一起载好。
            tokio::time::sleep(Duration::from_secs(12)).await;
        }

        // 从教程里抄来的常见写法：点名要黑体、要一个 Windows 上的字体文件、换后端、没写 show()。
        let ran = run(
            app,
            py,
            r#"%matplotlib inline
import matplotlib
matplotlib.use("TkAgg")
import matplotlib.pyplot as plt
from matplotlib.font_manager import FontProperties
plt.rcParams["font.sans-serif"] = ["SimHei"]
plt.rcParams["axes.unicode_minus"] = True
plt.title("正弦曲线")
plt.xlabel("角度", fontproperties=FontProperties(fname=r"C:\Windows\Fonts\simhei.ttf"))
plt.plot([-1, 0, 1])
"#,
            "",
            10_000,
            &dir,
        )
        .await;
        let font = packages::has_chinese_font();
        t.check(
            "图上的中文写得出来，画图的返回值不打印",
            status(&ran) == Some(CodeStatus::Ok)
                && ran.1.starts_with("<图 ")
                && ran.1.lines().count() == 1
                && (!font || ran.2.is_empty()),
            format!("有中文字体：{font}；{ran:?}"),
        );
        t.check("这台电脑找得到中文字体", font, "一样都没找到");

        let ran = run(
            app,
            py,
            "import matplotlib.pyplot as plt\nplt.plot([1])\nraise ValueError('坏了')",
            "",
            10_000,
            &dir,
        )
        .await;
        t.check(
            "画到一半出错，画好的还给看，行号对得上",
            status(&ran) == Some(CodeStatus::Error)
                && ran.0.as_ref().ok().and_then(|end| end.line) == Some(3)
                && ran.1.starts_with("<图 "),
            format!("{ran:?}"),
        );

        let ran = run(
            app,
            py,
            "import matplotlib.pyplot as plt\nfor i in range(100):\n    plt.figure(figsize=(1, 1))\n    plt.plot([i])\n    plt.show()",
            "",
            30_000,
            &dir,
        )
        .await;
        t.check(
            "图太多就停",
            status(&ran) == Some(CodeStatus::Full)
                && ran.1.lines().count() == code_runner::MAX_IMAGES,
            format!("{:?} {}", ran.0, ran.1.lines().count()),
        );

        let got = judge(
            app,
            py,
            "import numpy as np\nimport pandas as pd\n\
             def scale(xs):\n    xs = np.array(xs, dtype=float)\n    return xs / xs.max()\n\
             def top(rows):\n    df = pd.DataFrame(rows)\n    return df[df.score > 60]",
            calls(&[
                ("scale([1, 2, 3])", "np.array([0.33333333, 0.66666667, 1])"),
                ("scale([1, 2])", "[0.5, 1]"),
                ("scale([1, 2]).mean()", "0.75"),
                ("(scale([1, 2]) > 0).all()", "True"),
                ("scale([1, 2])", "[0.5, 1, 1]"),
                (
                    "top({'name': ['a', 'b'], 'score': [59, 61]})",
                    "pd.DataFrame({'name': ['b'], 'score': [61.0]}, index=[1])",
                ),
            ]),
            &dir,
        )
        .await;
        t.check(
            "数组和表格判得了对错",
            got.starts_with("对 array([")
                && got.contains("; 对 0.75; 对 True; 错 array([0.5, 1. ]); 对 ")
                && got.ends_with("; Ok"),
            &got,
        );

        // 学生没写 import：测试里的 np 照样认得，对错只看返回的值。
        let got = judge(
            app,
            py,
            "def scale(xs):\n    return [x / max(xs) for x in xs]",
            CodeCheck {
                solution: "import numpy as np\ndef scale(xs):\n    return np.array(xs) / max(xs)"
                    .into(),
                ..calls(&[("scale([1, 2])", "np.array([0.5, 1])")])
            },
            &dir,
        )
        .await;
        t.check("没导入 numpy 也判得了", got == "对 [0.5, 1.0]; Ok", &got);
    }
}
