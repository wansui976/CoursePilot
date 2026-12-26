//! 「跟着敲」第三步：编程练习题。照这一讲的代码（`code_snippets`）请模型出几道，
//! 每道带参考写法和测试；**先在本机拿参考写法跑一遍测试**，跑不过的退回去改一次，再不过就不要——
//! 模型写错的题不给用户看。判分也是同一套测试，在同一个隔离窗口里跑（见 `code_runner`）。

use std::future::Future;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::code_runner::{
    CodeCheck, CodeCheckResult, CodeLang, CodeResult, CodeStatus, CodeTable, CodeTest,
};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::llm::{ChatMessage, ChatRequest, Provider};
use crate::pipeline::ai::{validate_question, QuizAnswer, QuizKind, QuizQuestion};

/// 一段代码最多多少字：起点、参考写法、建表各算各的。
const MAX_CODE_CHARS: usize = 4_000;
/// 一条测试的式子、输入、应该得到的最多多少字。
const MAX_TEST_CHARS: usize = 500;
const MAX_TESTS: usize = 8;
/// 给模型看几段、一段最多几个字、旁边的讲解最多几个字。
const MAX_PIECES: usize = 12;
const MAX_PIECE_CHARS: usize = 2_000;
const MAX_SAID_CHARS: usize = 500;
/// 讲解取代码出现前后各多久。
const SAID_AROUND_MS: i64 = 45_000;
/// 验题一次最多跑多久。
pub const VERIFY_LIMIT_MS: u64 = 5_000;

/// 一道编程题里判分要用的，存在题的 `code` 里；参考写法是题的 `answer`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CodeTask {
    pub lang: CodeLang,
    /// 一开始摆在编辑框里的：函数头，或者要改的那段。可以是空的。
    #[serde(default)]
    pub starter: String,
    /// SQL：先建好的表和数据。
    #[serde(default)]
    pub setup: String,
    /// SQL 没有：和参考写法查出来的比。
    #[serde(default)]
    pub tests: Vec<CodeTest>,
}

impl CodeTask {
    /// 判分时交给运行环境的那一份。
    pub fn check(&self, solution: &str) -> CodeCheck {
        CodeCheck {
            tests: self.tests.clone(),
            setup: self.setup.clone(),
            solution: if self.lang == CodeLang::Sql {
                solution.to_string()
            } else {
                String::new()
            },
        }
    }
}

pub fn runnable_lang(name: &str) -> Option<CodeLang> {
    match name.trim().to_ascii_lowercase().as_str() {
        "python" | "py" | "python3" => Some(CodeLang::Python),
        "javascript" | "js" | "node" => Some(CodeLang::Js),
        "sql" | "mysql" | "sqlite" => Some(CodeLang::Sql),
        _ => None,
    }
}

fn fence(lang: CodeLang) -> &'static str {
    match lang {
        CodeLang::Python => "python",
        CodeLang::Js => "javascript",
        CodeLang::Sql => "sql",
    }
}

/// 去掉模型多包的一层围栏、行尾空白；超长不要。
fn code_text(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.replace("\r\n", "\n");
    let text = text.trim_matches('\n').trim_end();
    let text = match text.strip_prefix("```") {
        Some(rest) => rest
            .split_once('\n')
            .map(|(_, body)| body)
            .unwrap_or_default()
            .trim_end()
            .trim_end_matches("```")
            .trim_end(),
        None => text,
    };
    (text.chars().count() <= MAX_CODE_CHARS).then(|| text.to_string())
}

/// 题的 `code`：语言认得、测试写得齐才收。`answer` 是参考写法。
pub(crate) fn parse_task(raw: &Value, solution: &str) -> Option<CodeTask> {
    let lang = runnable_lang(raw.get("lang")?.as_str()?)?;
    if solution.trim().is_empty() || solution.chars().count() > MAX_CODE_CHARS {
        return None;
    }
    let optional = |key: &str| match raw.get(key) {
        None | Some(Value::Null) => Some(String::new()),
        value => code_text(value),
    };
    let starter = optional("starter")?;
    let setup = optional("setup")?;
    if lang == CodeLang::Sql {
        return (!setup.trim().is_empty()).then_some(CodeTask {
            lang,
            starter,
            setup,
            tests: Vec::new(),
        });
    }
    let raw_tests = raw.get("tests")?.as_array()?;
    let tests: Vec<CodeTest> = raw_tests.iter().filter_map(|one| test(one, lang)).collect();
    // 两种写法混着的不要：读输入的程序从头跑，算式子的只跑一遍，混不到一起。
    let inputs = tests.iter().filter(|one| one.input.is_some()).count();
    if tests.is_empty()
        || tests.len() != raw_tests.len()
        || tests.len() > MAX_TESTS
        || inputs != 0 && inputs != tests.len()
    {
        return None;
    }
    Some(CodeTask {
        lang,
        starter,
        setup: String::new(),
        tests,
    })
}

fn test(raw: &Value, lang: CodeLang) -> Option<CodeTest> {
    let text = |key: &str| {
        raw.get(key)
            .and_then(Value::as_str)
            .filter(|text| text.chars().count() <= MAX_TEST_CHARS)
            .map(str::to_string)
    };
    let expect = text("expect")?;
    let call = text("call").filter(|call| !call.trim().is_empty());
    match call {
        Some(call) => Some(CodeTest {
            call: Some(call.trim().to_string()),
            input: None,
            // 算出来是空字符串的，常忘了写那对引号。
            expect: match expect.trim() {
                "" => "''".into(),
                expect => expect.to_string(),
            },
        }),
        None if lang == CodeLang::Python => Some(CodeTest {
            call: None,
            input: Some(text("input")?),
            expect,
        }),
        None => None,
    }
}

// ---------- 验题 ----------

/// 跑一遍的结果。
#[derive(Debug, Clone)]
pub struct Judged {
    pub result: CodeResult,
    pub checks: Vec<CodeCheckResult>,
    pub tables: Vec<CodeTable>,
}

/// 能跑代码的地方：真的是隐藏窗口（`commands::code_quiz`），测试里是假的。
pub trait Judge: Sync {
    fn judge(
        &self,
        lang: CodeLang,
        code: &str,
        check: CodeCheck,
    ) -> impl Future<Output = AppResult<Judged>> + Send;
}

/// 验一道题：能用的原样还回来（起点写成了答案的换一个），不能用的说出原因，
/// 写给模型看，让它照着改。
async fn checked(
    judge: &impl Judge,
    question: &QuizQuestion,
    pieces: &[Piece],
) -> AppResult<Result<QuizQuestion, String>> {
    if let Some(reason) = problem(judge, question).await? {
        return Ok(Err(reason));
    }
    let (Some(task), QuizAnswer::One(solution)) = (&question.code, &question.answer) else {
        return Ok(Err("缺 solution".into()));
    };
    if task.starter.trim().is_empty()
        || starts(judge, task, solution, &task.starter).await? != Start::Answer
    {
        return Ok(Ok(question.clone()));
    }
    // 一个字不改就全过的，不算题。题和参考写法都是好的，不必为起点再请一次模型。
    let piece = pieces
        .iter()
        .find(|piece| Some(piece.start_ms) == question.ref_ms);
    for starter in starters(task, solution, piece) {
        if starter.is_empty() || starts(judge, task, solution, &starter).await? == Start::Unfinished
        {
            let mut question = question.clone();
            question.code = Some(CodeTask {
                starter,
                ..task.clone()
            });
            return Ok(Ok(question));
        }
    }
    Ok(Err("starter 不用改就过了全部测试".into()))
}

#[derive(Debug, PartialEq)]
enum Start {
    /// 跑得起来，测试没全过：正好是道题。
    Unfinished,
    /// 一个字不改就全过。
    Answer,
    /// 自己就跑不起来（课件上认来的，缩进可能不对）。
    Broken,
}

async fn starts(
    judge: &impl Judge,
    task: &CodeTask,
    solution: &str,
    code: &str,
) -> AppResult<Start> {
    let check = task.check(solution);
    let count = check.count(task.lang);
    let judged = judge.judge(task.lang, code, check).await?;
    Ok(
        if judged.checks.len() == count && judged.checks.iter().all(|one| one.ok) {
            Start::Answer
        } else if judged.result.error.is_some() {
            Start::Broken
        } else {
            Start::Unfinished
        },
    )
}

/// 可以换上的起点：老师那段代码里就有这个函数的，用老师的；不然只留函数头。
/// 查询和读输入的程序从空白写起；拆不出函数头的（写成类、箭头函数的）没有。
fn starters(task: &CodeTask, solution: &str, piece: Option<&Piece>) -> Vec<String> {
    let calls: Vec<&str> = task
        .tests
        .iter()
        .filter_map(|test| test.call.as_deref())
        .collect();
    if calls.is_empty() {
        return vec![String::new()];
    }
    let (word, end, body) = match task.lang {
        CodeLang::Python => ("def ", ':', "\n    # 在这里写\n    pass"),
        _ => ("function ", '{', "\n  // 在这里写\n}"),
    };
    // 测试里用到的那几个；参考写法里自己加的小帮手不露出来。
    let heads: Vec<&str> = solution
        .lines()
        .map(str::trim_end)
        .filter(|line| line.ends_with(end))
        .filter(|line| {
            line.strip_prefix(word)
                .and_then(|rest| rest.split_once('('))
                .is_some_and(|(name, _)| calls.iter().any(|call| call.contains(name.trim())))
        })
        .collect();
    if heads.is_empty() {
        return Vec::new();
    }
    let name = |head: &str| head.split('(').next().unwrap_or(head).to_string() + "(";
    let mut found = Vec::new();
    if let Some(piece) = piece {
        // 太长截断过的不用。
        let whole = piece.code.chars().count() < MAX_PIECE_CHARS;
        if whole
            && piece.lang == task.lang
            && heads.iter().all(|head| piece.code.contains(&name(head)))
        {
            found.push(piece.code.clone());
        }
    }
    let stubs: Vec<String> = heads.iter().map(|head| format!("{head}{body}")).collect();
    found.push(stubs.join("\n\n"));
    found
}

/// 没过的原因。
async fn problem(judge: &impl Judge, question: &QuizQuestion) -> AppResult<Option<String>> {
    let ran = failed_run(judge, question).await?;
    let words = wavers(&question.stem)
        .then(|| "题面里留着自己跟自己改口的话，重写题面：只写最后定下来的要求和例子".to_string());
    Ok(match (ran, words) {
        (Some(ran), Some(words)) => Some(format!("{ran}；{words}")),
        (ran, words) => ran.or(words),
    })
}

/// 小模型边写边算例子，算错了会在题面里接着改口：「……结果为空？不对，修正例子：……」。
fn wavers(stem: &str) -> bool {
    [
        "修正例子",
        "更正例子",
        "重新举例",
        "例子有误",
        "例子不对",
        "？不对",
        "?不对",
        "等等，",
    ]
    .iter()
    .any(|words| stem.contains(words))
}

/// 在本机跑一遍，看参考写法过不过。
async fn failed_run(judge: &impl Judge, question: &QuizQuestion) -> AppResult<Option<String>> {
    let (Some(task), QuizAnswer::One(solution)) = (&question.code, &question.answer) else {
        return Ok(Some("缺 solution".into()));
    };
    let check = task.check(solution);
    let count = check.count(task.lang);
    let judged = judge.judge(task.lang, solution, check).await?;
    if let Some(error) = &judged.result.error {
        return Ok(Some(format!("solution 跑起来报错：{}", last_line(error))));
    }
    if judged.result.status != CodeStatus::Ok {
        return Ok(Some("solution 几秒内没跑完".into()));
    }
    for (i, one) in judged.checks.iter().enumerate() {
        if one.ok {
            continue;
        }
        let what = task.tests.get(i).map_or_else(String::new, |test| {
            let given = test.call.as_ref().or(test.input.as_ref());
            format!("（{}）", given.map_or("", String::as_str))
        });
        let got = match (&one.error, &one.got) {
            (Some(error), _) => format!("报错 {error}"),
            (None, Some(got)) => format!("得到 {got}"),
            (None, None) => "对不上".into(),
        };
        return Ok(Some(format!(
            "拿 solution 跑第 {} 条测试{what}{got}，和 expect 不一样",
            i + 1
        )));
    }
    if judged.checks.len() < count {
        return Ok(Some("solution 没查出结果".into()));
    }
    if task.lang == CodeLang::Sql
        && judged
            .tables
            .last()
            .is_none_or(|table| table.rows.is_empty())
    {
        return Ok(Some("solution 查出来是空的，看不出写得对不对".into()));
    }
    Ok(None)
}

fn last_line(error: &str) -> &str {
    error.trim_end().lines().last().unwrap_or_default()
}

// ---------- 出题 ----------

/// 出题的依据：一段老师的代码，和讲它那会儿说的话。
#[derive(Debug, Clone, PartialEq)]
pub struct Piece {
    pub start_ms: i64,
    pub lang: CodeLang,
    pub code: String,
    pub said: String,
}

/// 这一讲能在本机跑的代码；多了就匀着挑，不光挑开头的。
pub async fn pieces(db: &Db, video_id: &str) -> AppResult<Vec<Piece>> {
    let rows: Vec<(i64, i64, String, String)> = sqlx::query_as(
        "SELECT start_ms, end_ms, lang, code FROM code_snippets
         WHERE video_id=? ORDER BY start_ms, rowid",
    )
    .bind(video_id)
    .fetch_all(&db.pool)
    .await?;
    let rows: Vec<_> = rows
        .into_iter()
        .filter_map(|(start, end, lang, code)| Some((start, end, runnable_lang(&lang)?, code)))
        .collect();
    let count = rows.len().min(MAX_PIECES);
    let mut pieces = Vec::with_capacity(count);
    for i in 0..count {
        let (start_ms, end_ms, lang, code) = &rows[i * rows.len() / count];
        let said: Vec<String> = sqlx::query_scalar(
            "SELECT text FROM transcripts WHERE video_id=? AND start_ms BETWEEN ? AND ?
             ORDER BY start_ms",
        )
        .bind(video_id)
        .bind(start_ms - SAID_AROUND_MS)
        .bind(end_ms + SAID_AROUND_MS)
        .fetch_all(&db.pool)
        .await?;
        pieces.push(Piece {
            start_ms: *start_ms,
            lang: *lang,
            code: code.chars().take(MAX_PIECE_CHARS).collect(),
            said: said.join(" ").chars().take(MAX_SAID_CHARS).collect(),
        });
    }
    Ok(pieces)
}

const SYSTEM: &str = "你是编程课的出题助手。你出的题会在学生电脑上自动判分：\
     测试先拿你的 solution 真跑一遍，过不了的题就作废，所以 solution 和 expect 都要自己算准。\
     只输出 JSON 数组，不要解释或代码围栏。";

/// 老师的代码用到的包，题里也能用；画图的不出（没法判）。
fn packages_used(pieces: &[Piece]) -> Vec<&'static str> {
    let mut used = Vec::new();
    for piece in pieces.iter().filter(|piece| piece.lang == CodeLang::Python) {
        for package in crate::code_runner::packages::imported(&piece.code) {
            if package.name != "matplotlib" && !used.contains(&package.name) {
                used.push(package.name);
            }
        }
    }
    used
}

fn rules(langs: &[CodeLang], packages: &[&str]) -> String {
    let mut text = String::from(
        "照上面这些代码出 2～4 道编程题，先易后难：第一道在老师的代码上改一处（改条件、改顺序、\
         补一个功能），后面的换一个课上没出现过的小问题，但用的还是课上这几段的写法。\
         几道各考一样，不要换个条件又来一道；每道单独看得懂，不提「上一题」。\
         代码少、撑不起的就少出，不要硬凑。每道是一个对象：\n\
         - piece：照第几段出的，写编号。\n\
         - lang：和那一段一样。\n\
         - stem：中文题面。写清要做什么，举一个例子（先算好再写，不留推敲的过程）；\
         代码、名字用反引号括起来，里面的字符串用单引号。不要透露写法。\n\
         - starter：给学生的起点：函数头加一行注释，或者要改的那段老师的代码。不能本来就是对的。\n\
         - solution：参考写法，完整、能直接跑，包括 starter 里已经有的部分；写法和老师的一个路子。\n\
         - explanation：一两句，关键在哪一步、最容易错在哪。\n",
    );
    if langs.iter().any(|lang| *lang != CodeLang::Sql) {
        text.push_str(
            "- tests：3～5 条，至少一条边界情况。题面里写清函数名、参数、返回什么（返回，不是打印）。\
             每条写 {\"call\": \"count([3, 1, 3], 3)\", \"expect\": \"2\"}：call 是一个能算出值的式子，\
             expect 是它应该等于的值，都是能直接跑的代码。返回数写 \"2\"，返回数组写 \"[1, 2]\"，\
             返回字符串才带引号写 \"'abc'\"；小数在 call 里先取整到两位。\n",
        );
    }
    if langs.contains(&CodeLang::Python) {
        text.push_str(
            "  课上还没讲函数、程序是读输入再打印的（只限 python），每条改写 \
             {\"input\": \"3\\n5\\n\", \"expect\": \"8\"}：input 是一行行的输入，expect 是应该打印的全部内容，\
             题面里写清打印什么；一道题里两种写法不混用。\n",
        );
    }
    if langs.contains(&CodeLang::Sql) {
        text.push_str(
            "- setup：只有 sql 的题写，不写 tests：建表和插数据的语句，每张表 5～10 行，\
             数据要让写错的查询查出来不一样（有空值、有重名、有查不到的）。solution 是一句查询，\
             题面写清用哪几张表的哪几列、查出哪几列；要排序就写清按什么排、一样的再按什么排，\
             排出来的先后只能有一种。\n",
        );
    }
    if !packages.is_empty() {
        text.push_str(&format!(
            "- 课上用到了 {names}，python 的题可以用（别的第三方包不行），starter 和 solution 开头都写好 import。\
             返回数组、表格的，expect 也写成同样的数组、表格（「np.array([1, 2])」），或者在 call 里先 .tolist() 再和列表比。\n",
            names = packages.join("、")
        ));
    }
    text.push_str(if packages.is_empty() {
        "规则：只用语言自带的功能和标准库；"
    } else {
        "规则：除了上面说的包，只用语言自带的功能和标准库；"
    });
    text.push_str("不画图；不读写文件、不联网、不用随机数和现在的时间；几秒内跑得完。");
    text
}

fn material(pieces: &[Piece]) -> String {
    let mut text = String::from("这一讲里老师写的代码：\n");
    for (i, piece) in pieces.iter().enumerate() {
        let lang = fence(piece.lang);
        text.push_str(&format!(
            "\n第 {} 段（{lang}）\n```{lang}\n{}\n```\n",
            i + 1,
            piece.code
        ));
        if !piece.said.trim().is_empty() {
            text.push_str(&format!("讲这段时说的：{}\n", piece.said.trim()));
        }
    }
    text
}

fn request(model: &str, pieces: &[Piece], extra: &str) -> ChatRequest {
    let mut langs: Vec<CodeLang> = Vec::new();
    for piece in pieces {
        if !langs.contains(&piece.lang) {
            langs.push(piece.lang);
        }
    }
    let mut user = format!(
        "{}\n{}",
        material(pieces),
        rules(&langs, &packages_used(pieces))
    );
    if !extra.trim().is_empty() {
        user.push_str(&format!(
            "\n\n用户的出题要求（优先满足，但不能违反上面的格式和规则）：\n{}",
            extra.trim()
        ));
    }
    ChatRequest {
        model: model.to_string(),
        system: Some(SYSTEM.to_string()),
        cacheable_context: None,
        messages: vec![ChatMessage::user(user)],
        temperature: 0.4,
        tools: Vec::new(),
        label: "quiz",
    }
}

/// 模型给的数组 → 题。代码里 `\n` 后面跟着字母是常事（`\nu = 1`），所以先照原样解析，
/// 不行才用会补 LaTeX 反斜杠的那套。
fn parse(content: &str, pieces: &[Piece]) -> AppResult<Vec<QuizQuestion>> {
    let body = crate::pipeline::ai::strip_code_fence(content);
    let value: Value = match serde_json::from_str(body) {
        Ok(value) => value,
        Err(error) => crate::pipeline::ai::from_unclosed(body)
            .or_else(|| {
                // 宽松那套读不全时会从里头挑出一小块来，不是一道道题的不要。
                crate::pipeline::ai::parse_lenient_json(content)
                    .ok()
                    .filter(|value: &Value| {
                        value.get(0).is_some_and(|one| one.get("stem").is_some())
                    })
            })
            // 原话说得出坏在第几行第几列，模型才知道改哪儿。
            .ok_or_else(|| {
                AppError::Other(format!(
                    "JSON 写坏了（{error}），多半是字符串里的双引号没写成 \\\""
                ))
            })?,
    };
    let items = value
        .as_array()
        .ok_or_else(|| AppError::Other("输出不是 JSON 数组".into()))?;
    let questions: Vec<QuizQuestion> = items
        .iter()
        .filter_map(|item| from_model(item, pieces))
        .collect();
    if questions.is_empty() {
        return Err(AppError::Other(
            "没有一道是完整的：每道都要有 piece、lang、stem、solution，还有 tests（sql 是 setup）"
                .into(),
        ));
    }
    Ok(questions)
}

fn from_model(item: &Value, pieces: &[Piece]) -> Option<QuizQuestion> {
    let piece = item
        .get("piece")
        .and_then(Value::as_u64)
        .and_then(|n| pieces.get(usize::try_from(n).ok()?.checked_sub(1)?));
    // 没写照哪一段的，只有一段时就是它；不然没有出处。
    let piece = piece.or(match pieces {
        [only] => Some(only),
        _ => None,
    });
    let lang = item
        .get("lang")
        .cloned()
        .or_else(|| piece.map(|piece| json!(piece.lang)))?;
    validate_question(
        &json!({
            "type": "code",
            "stem": item.get("stem"),
            "answer": code_text(item.get("solution"))?,
            "explanation": item.get("explanation"),
            "ref_ms": piece.map(|piece| piece.start_ms),
            "code": {
                "lang": lang,
                "starter": item.get("starter"),
                "setup": item.get("setup"),
                "tests": item.get("tests"),
            },
        }),
        None,
    )
    .filter(|question| question.kind == QuizKind::Code)
}

/// 让模型改没过的那几道。
fn repair_request(first: &ChatRequest, failed: &[(usize, &QuizQuestion, String)]) -> ChatRequest {
    let mut text = String::from(
        "下面几道在本机一跑就露馅了，照原因改好再给一遍：是 solution 错就改 solution，\
         是 expect 算错就改 expect，说题面的就重写 stem。只输出改好的这几道，还是同样的 JSON 数组，顺序不变。\n",
    );
    for (_, question, reason) in failed {
        let task = question.code.as_ref();
        let draft = json!({
            "stem": question.stem,
            "starter": task.map(|task| &task.starter),
            "solution": question.answer,
            "tests": task.map(|task| &task.tests),
            "setup": task.map(|task| &task.setup),
        });
        text.push_str(&format!("\n原因：{reason}\n{draft}\n"));
    }
    let mut request = first.clone();
    if let Some(message) = request.messages.first_mut() {
        message.content.push_str("\n\n");
        message.content.push_str(&text);
    }
    request
}

/// 出一套编程题：出好、验过的才返回，一道都没过报错。
pub async fn generate(
    provider: &Provider,
    model: &str,
    pieces: &[Piece],
    extra: &str,
    judge: &impl Judge,
) -> AppResult<Vec<QuizQuestion>> {
    let request = request(model, pieces, extra);
    let drafts =
        crate::pipeline::ai::complete_parsed(provider, &request, |content| parse(content, pieces))
            .await?;
    let mut kept: Vec<(usize, QuizQuestion)> = Vec::new();
    let mut failed: Vec<(usize, &QuizQuestion, String)> = Vec::new();
    for (i, question) in drafts.iter().enumerate() {
        match checked(judge, question, pieces).await? {
            Ok(question) => kept.push((i, question)),
            Err(reason) => {
                tracing::info!(%reason, "编程题没过验题");
                failed.push((i, question, reason));
            }
        }
    }
    if !failed.is_empty() {
        let done: Vec<&str> = kept.iter().map(|(_, one)| one.stem.as_str()).collect();
        match repaired(provider, &request, &failed, &done, pieces, judge).await {
            Ok(fixed) => kept.extend(fixed),
            // 已经有能用的了，就不为改不好的那几道把整套丢掉。
            Err(error) if !kept.is_empty() => tracing::warn!(%error, "没过的编程题没改成"),
            Err(error) => return Err(error),
        }
    }
    if kept.is_empty() {
        return Err(AppError::Other(
            "这次没出成：模型给的参考写法过不了它自己写的测试。再试一次，或换个模型。".into(),
        ));
    }
    kept.sort_by_key(|(i, _)| *i);
    Ok(kept.into_iter().map(|(_, question)| question).collect())
}

async fn repaired(
    provider: &Provider,
    first: &ChatRequest,
    failed: &[(usize, &QuizQuestion, String)],
    done: &[&str],
    pieces: &[Piece],
    judge: &impl Judge,
) -> AppResult<Vec<(usize, QuizQuestion)>> {
    let response = provider.complete(&repair_request(first, failed)).await?;
    let mut fixed = Vec::new();
    // 有的模型把整套都再给一遍：已经过了的不重复收，剩下的才按先后对上。
    let again = parse(&response.content, pieces)
        .unwrap_or_default()
        .into_iter()
        .filter(|question| !done.contains(&question.stem.as_str()));
    for (question, (i, before, _)) in again.zip(failed) {
        let question = QuizQuestion {
            // 改的时候常忘了写照哪一段出的。
            ref_ms: question.ref_ms.or(before.ref_ms),
            ..question
        };
        if let Ok(question) = checked(judge, &question, pieces).await? {
            fixed.push((*i, question));
        }
    }
    Ok(fixed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn piece(lang: CodeLang, code: &str) -> Piece {
        Piece {
            start_ms: 750_000,
            lang,
            code: code.into(),
            said: "冒泡排序每一轮把最大的换到最后".into(),
        }
    }

    fn draft(name: &str) -> Value {
        json!({
            "piece": 1, "lang": "python",
            "stem": format!("写 `{name}(xs)`，从大到小排。"),
            "starter": format!("def {name}(xs):\n    ..."),
            "solution": format!("def {name}(xs):\n    return sorted(xs, reverse=True)"),
            "tests": [
                {"call": format!("{name}([3, 1, 2])"), "expect": "[3, 2, 1]"},
                {"call": format!("{name}([])"), "expect": "[]"},
            ],
            "explanation": "比较号反过来。",
        })
    }

    /// 假的运行环境：代码里有「sorted」就全过，有「boom」就报错。
    struct Fake(Mutex<Vec<String>>);
    impl Judge for Fake {
        async fn judge(&self, lang: CodeLang, code: &str, check: CodeCheck) -> AppResult<Judged> {
            self.0.lock().unwrap().push(code.to_string());
            let ok = code.contains("sorted") || code.contains("ORDER BY");
            let error = code.contains("boom").then(|| {
                "Traceback (most recent call last):\nNameError: name 'boom' is not defined"
                    .to_string()
            });
            let checks = if error.is_some() {
                Vec::new()
            } else {
                (0..check.count(lang))
                    .map(|_| CodeCheckResult {
                        ok,
                        got: Some("None".into()),
                        ..Default::default()
                    })
                    .collect()
            };
            Ok(Judged {
                result: CodeResult {
                    status: if error.is_some() {
                        CodeStatus::Error
                    } else {
                        CodeStatus::Ok
                    },
                    error,
                    line: None,
                    missing: None,
                    prepared: Vec::new(),
                    ms: 1,
                },
                checks,
                tables: vec![CodeTable {
                    columns: vec!["name".into()],
                    rows: vec![vec![Some("甲".into())]],
                    more: false,
                }],
            })
        }
    }

    /// 每问一次都回这一份。
    fn canned(reply: Value) -> Provider {
        Provider::Mock {
            canned: reply.to_string(),
        }
    }

    #[tokio::test]
    async fn keeps_what_the_reference_solution_passes_and_drops_the_rest() {
        let fake = Fake(Mutex::default());
        let mut broken = draft("bad");
        broken["solution"] = json!("def bad(xs):\n    return boom(xs)");
        let provider = canned(json!([draft("down"), broken]));
        let pieces = [piece(CodeLang::Python, "def bubble(xs): ...")];
        let questions = generate(&provider, "m", &pieces, "", &fake).await.unwrap();
        assert_eq!(questions.len(), 1);
        let one = &questions[0];
        assert_eq!(one.kind, QuizKind::Code);
        assert_eq!(one.ref_ms, Some(750_000));
        let task = one.code.as_ref().unwrap();
        assert_eq!(task.lang, CodeLang::Python);
        assert_eq!(task.tests.len(), 2);
        assert_eq!(task.tests[1].call.as_deref(), Some("down([])"));
        // 参考写法先跑，过了再看起点是不是本来就对。
        let ran = fake.0.lock().unwrap();
        assert!(ran[0].contains("sorted") && ran[1].contains("..."));
    }

    #[tokio::test]
    async fn a_starter_that_gives_the_answer_away_is_swapped() {
        let mut given = draft("easy");
        given["starter"] = given["solution"].clone();
        let pieces = |code| [piece(CodeLang::Python, code)];
        let starter = |questions: Vec<QuizQuestion>| {
            assert_eq!(questions.len(), 1);
            questions[0].code.as_ref().unwrap().starter.clone()
        };
        let fake = Fake(Mutex::default());
        // 老师那段里就有这个函数：用老师的。
        let teacher = "def easy(xs):\n    return xs";
        let provider = canned(json!([given]));
        let got = generate(&provider, "m", &pieces(teacher), "", &fake).await;
        assert_eq!(starter(got.unwrap()), teacher);
        // 没有、本来就是答案、自己跑不起来、太长截断过的：只留函数头。
        let long = format!(
            "def easy(xs):\n    return xs\n{}",
            "#".repeat(MAX_PIECE_CHARS)
        );
        for code in [
            "def bubble(xs): ...",
            "def easy(xs):\n    return sorted(xs)",
            "def easy(xs):\n    return boom(xs)",
            &long,
        ] {
            let got = generate(&provider, "m", &pieces(code), "", &fake).await;
            assert_eq!(
                starter(got.unwrap()),
                "def easy(xs):\n    # 在这里写\n    pass"
            );
        }
    }

    #[test]
    fn stubs_keep_only_the_functions_the_tests_call() {
        let task = |lang: &str, tests: Value, solution: &str| {
            let raw = json!({"lang": lang, "setup": "CREATE TABLE t(a);", "tests": tests});
            starters(&parse_task(&raw, solution).unwrap(), solution, None)
        };
        let js =
            "function helper(x) {\n  return x;\n}\nfunction top(text) {\n  return helper(text);\n}";
        assert_eq!(
            task("js", json!([{"call": "top('a')", "expect": "'a'"}]), js),
            ["function top(text) {\n  // 在这里写\n}"]
        );
        let arrow = "const top = (text) => text;";
        assert!(task("js", json!([{"call": "top('a')", "expect": "'a'"}]), arrow).is_empty());
        let program = "print(input())";
        assert_eq!(
            task("python", json!([{"input": "1", "expect": "1"}]), program),
            [""]
        );
        assert_eq!(task("sql", json!([]), "SELECT a FROM t"), [""]);
    }

    #[tokio::test]
    async fn a_stem_that_argues_with_itself_is_sent_back() {
        let fake = Fake(Mutex::default());
        let mut muddled = draft("muddled");
        // 真的小模型写过这样的题面。
        muddled["stem"] = json!("输入 `'a b a c'`，应返回 `{ a: 2 }`（因为 2 是偶数，所以 a 被排除，结果为空？不对，例子中 2 是偶数。修正例子：……");
        let provider = canned(json!([muddled, draft("clear")]));
        let pieces = [piece(CodeLang::Python, "def bubble(xs): ...")];
        let questions = generate(&provider, "m", &pieces, "", &fake).await.unwrap();
        assert_eq!(questions.len(), 1);
        assert!(questions[0].stem.contains("clear"));
        assert!(!wavers(
            "这段代码的结果不对，请改正：`total` 应该从 0 开始。"
        ));
        let mut both = questions[0].clone();
        both.answer = QuizAnswer::One("def x(xs):\n    return boom(xs)".into());
        both.stem = "等等，换一个例子".into();
        let reason = problem(&fake, &both).await.unwrap().unwrap();
        assert!(reason.contains("boom") && reason.contains("重写题面"));
    }

    #[tokio::test]
    async fn a_failed_one_gets_one_more_try_and_keeps_its_place() {
        let mut broken = draft("first");
        broken["solution"] = json!("def first(xs):\n    return boom(xs)");
        // 改的时候只给这一道，还忘了写照哪一段出的。
        let mut fixed = draft("first");
        fixed.as_object_mut().unwrap().remove("piece");
        let reply = |value: Value| crate::llm::ChatResponse {
            content: value.to_string(),
            ..Default::default()
        };
        let provider = Provider::Scripted {
            steps: Mutex::new(vec![
                reply(json!([broken, draft("second")])),
                reply(json!([fixed])),
            ]),
        };
        let pieces = [
            piece(CodeLang::Python, "def bubble(xs): ..."),
            piece(CodeLang::Python, "print(1)"),
        ];
        let questions = generate(&provider, "m", &pieces, "", &Fake(Mutex::default()))
            .await
            .unwrap();
        let stems: Vec<&str> = questions.iter().map(|one| one.stem.as_str()).collect();
        assert!(
            stems[0].contains("first") && stems[1].contains("second"),
            "{stems:?}"
        );
        assert_eq!(questions[0].ref_ms, Some(750_000));
    }

    #[tokio::test]
    async fn says_so_when_nothing_passes() {
        let mut broken = draft("bad");
        broken["solution"] = json!("boom()");
        let provider = canned(json!([broken]));
        let error = generate(
            &provider,
            "m",
            &[piece(CodeLang::Python, "x = 1")],
            "",
            &Fake(Mutex::default()),
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("没出成"), "{error}");
    }

    #[test]
    fn the_failed_ones_go_back_with_the_reason() {
        let pieces = [piece(CodeLang::Python, "def bubble(xs): ...")];
        let questions = parse(&json!([draft("down")]).to_string(), &pieces).unwrap();
        let first = request("m", &pieces, "多出边界情况");
        let text = &first.messages[0].content;
        assert!(text.contains("def bubble") && text.contains("冒泡排序每一轮"));
        assert!(text.contains("多出边界情况"));
        assert!(!text.contains("setup"), "没有 SQL 就不提建表");
        let again = repair_request(&first, &[(0, &questions[0], "第 1 条测试得到 None".into())]);
        let text = &again.messages[0].content;
        assert!(text.contains("def bubble"), "照的那段代码还得带着");
        assert!(text.contains("第 1 条测试得到 None") && text.contains("reverse=True"));
    }

    #[test]
    fn newlines_before_letters_are_not_latex() {
        let pieces = [piece(CodeLang::Python, "x = 1")];
        let mut item = draft("down");
        item["solution"] = json!("def down(xs):\n    pass\nu = 1\nabla = 2");
        let questions = parse(&json!([item]).to_string(), &pieces).unwrap();
        let QuizAnswer::One(solution) = &questions[0].answer else {
            panic!()
        };
        assert_eq!(solution.lines().count(), 4);
        // 漏写了最外层的右方括号，写全了的题照收，代码也不能动。
        let unclosed = json!([item, draft("up")]).to_string();
        let again = parse(unclosed.trim_end_matches(']'), &pieces).unwrap();
        assert_eq!(again.len(), 2);
        assert_eq!(json!(again[0]), json!(questions[0]));
        // 题面里的双引号没转义：说得出坏在哪，不从里头随便挑一块当答案。
        let quoted = json!([item]).to_string().replace("down(xs)", "down(\"a\")");
        let error = parse(&quoted, &pieces).unwrap_err().to_string();
        assert!(
            error.contains("column") && error.contains("双引号"),
            "{error}"
        );
    }

    #[test]
    fn tasks_with_half_the_parts_are_refused() {
        let ok = json!({"lang": "py", "starter": "", "tests": [{"input": "3\n", "expect": "9"}]});
        assert_eq!(
            parse_task(&ok, "print(int(input()) ** 2)").unwrap().lang,
            CodeLang::Python
        );
        for bad in [
            // 不认识的语言、没有测试、缺答案、两种写法混着、JS 没有读输入这种。
            json!({"lang": "java", "tests": [{"call": "f(1)", "expect": "1"}]}),
            json!({"lang": "python", "tests": []}),
            json!({"lang": "python", "tests": [{"call": "f(1)"}]}),
            json!({"lang": "python", "tests": [{"call": "f(1)", "expect": "1"}, {"input": "1", "expect": "1"}]}),
            json!({"lang": "js", "tests": [{"input": "1", "expect": "1"}]}),
            json!({"lang": "sql", "tests": [{"call": "SELECT 1", "expect": "1"}]}),
        ] {
            assert!(parse_task(&bad, "x").is_none(), "{bad}");
        }
        assert!(parse_task(&ok, "  ").is_none());
        let empty = json!({"lang": "js", "tests": [{"call": "f(\"\")", "expect": ""}]});
        assert_eq!(parse_task(&empty, "x").unwrap().tests[0].expect, "''");
        let sql =
            json!({"lang": "mysql", "setup": "```sql\nCREATE TABLE t(a INT);\n```", "tests": [1]});
        let task = parse_task(&sql, "SELECT a FROM t").unwrap();
        assert_eq!(task.setup, "CREATE TABLE t(a INT);");
        assert_eq!(task.check("SELECT a FROM t").count(task.lang), 1);
    }
}
