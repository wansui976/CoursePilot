use crate::llm::{ChatMessage, ChatRequest};

/// 公式写法：笔记、摘要、出题统一用 LaTeX 定界符，前端（笔记、题目、字幕、文稿）都按 KaTeX 渲染。
macro_rules! formula_rule {
    () => {
        "数学、物理、化学公式写成 LaTeX：行内用 \\( ... \\)，独立的长公式用 \\[ ... \\]；\
         只把公式部分写成 LaTeX，其余照常写中文，不要整句包成公式。"
    };
}

/// 同一条公式规则，给不在本文件里拼提示词的地方用（宏只在本文件可见）。
pub const FORMULA_RULE: &str = formula_rule!();

/// 一节课的讲稿作为请求最前面的共享前缀。
///
/// 摘要、章节、笔记、出题、脑图和这节课的问答都用它，而且必须**逐字节相同**：
/// 服务商按前缀命中缓存，差一个字后面整段都要按全价重算。改这里的措辞会让所有
/// 已热的缓存失效一次——不是不能改，但要知道代价。
///
/// 板书行与讲稿行的可信度不同，得让模型知道该信谁：定义/公式常常写在片子上，
/// 老师念的时候会省略或口误；反过来 OCR 也可能认错字，明显不通时以讲稿为准。
pub fn lecture_cacheable_context(transcript: &str) -> String {
    format!("{VIDEO_CONTEXT_HEADER}{transcript}")
}

const VIDEO_CONTEXT_HEADER: &str =
    "以下是课程视频的完整内容（每行格式 [mm:ss] 文本）。标了 (板书) 的行是课件页上\
     认出来的文字，其余是老师讲的话。定义、公式、术语的写法以板书为准，\
     理解、举例与推导以讲稿为准；板书文字可能有识别错漏，明显不通就以讲稿为准：\n";

/// 文字教材的共享前缀：和 [`lecture_cacheable_context`] 一样要逐字节稳定（同一份教材的
/// 摘要、笔记、出题、脑图和问答共用它）。
const DOCUMENT_CONTEXT_HEADER: &str = "以下是一份文字教材的完整内容（每行格式 [p.页码] 文本，页码是原书的第几页；\
     以 # 开头的行是书里的标题，# 越多级别越低；公式写成 LaTeX（$…$、$$…$$）；以「【图】」开头的行是书里的一张图，\
     后面是看图写的说明）。下面说到「讲稿」「字幕」「视频」「老师」时，指的都是这份教材：\n";

pub fn document_cacheable_context(transcript: &str) -> String {
    format!("{DOCUMENT_CONTEXT_HEADER}{transcript}")
}

/// 按这一讲是视频还是教材选共享前缀。
pub fn cacheable_context_for(transcript: &str, is_document: bool) -> String {
    if is_document {
        document_cacheable_context(transcript)
    } else {
        lecture_cacheable_context(transcript)
    }
}

/// 任务说明里写给视频的说法，换成教材的说法。按顺序替换：长的、具体的先换。
///
/// 只改**任务说明**（系统提示和用户那句话），从不碰教材正文——正文在共享前缀里，
/// 书里本来就可能写着「视频」「老师」。
///
/// 改了内置提示词里的说法，旧说法要留着：设置里改过的提示词存的是整段，还是改之前的字。
const DOCUMENT_WORDING: &[(&str, &str)] = &[
    (
        "ref_ms（依据所在讲稿行的毫秒时间，整数；把行首的 [mm:ss] 换算成毫秒，如 [01:13] 写成 73000，不要写成字符串或 mm:ss）",
        "ref_page（依据所在那一行行首 [p.页码] 里的页码，整数，照抄，不要编造）",
    ),
    // 上面这句改之前的说法。
    (
        "ref_ms（依据所在讲稿行的毫秒时间，照抄，不要编造）",
        "ref_page（依据所在那一行行首 [p.页码] 里的页码，整数，照抄，不要编造）",
    ),
    (
        "ref_ms 指向讲这条原理的那一行",
        "ref_page 指向讲这条原理的那一页",
    ),
    ("ref_ms", "ref_page"),
    ("[mm:ss]", "[p.页码]"),
    ("课程视频", "教材"),
    ("视频", "教材"),
    ("讲稿", "教材原文"),
    ("字幕", "教材原文"),
    ("老师", "教材"),
    ("课上", "教材里"),
    ("这节课", "这部分教材"),
    ("网课", "教材"),
    ("时间戳", "页码"),
    ("时间", "页码"),
];

/// 附在教材任务说明末尾：设置里自己改过的提示词可能还写着「视频」「[mm:ss]」，靠这句兜住。
const DOCUMENT_NOTE: &str =
    "\n\n（注意：上面的材料是一份文字教材，不是视频。凡是要求写 [mm:ss] 时间的地方，\
     一律改写成和行首一样的 [p.页码]；JSON 里要填 ref_ms 的，改填 ref_page（页码整数）。）";

fn document_wording(text: &str) -> String {
    DOCUMENT_WORDING
        .iter()
        .fold(text.to_string(), |acc, (from, to)| acc.replace(from, to))
}

/// 把一条按视频写的生成请求改成给教材用：共享前缀换成教材的开头，任务说明换说法、补一句提醒。
pub fn for_document(mut req: ChatRequest) -> ChatRequest {
    if let Some(context) = req.cacheable_context.take() {
        req.cacheable_context = Some(match context.strip_prefix(VIDEO_CONTEXT_HEADER) {
            Some(transcript) => document_cacheable_context(transcript),
            None => context,
        });
    }
    req.system = req.system.map(|system| document_wording(&system));
    if let Some(message) = req.messages.iter_mut().rev().find(|m| m.role == "user") {
        message.content = format!("{}{DOCUMENT_NOTE}", document_wording(&message.content));
    }
    req
}

/// 教材没有自己的小标题可分时，请模型按页分章节。
pub fn document_chapters_request(model: &str, transcript: &str) -> ChatRequest {
    ChatRequest {
        model: model.to_string(),
        system: Some("你是教材结构分析助手。只输出 JSON 数组，不要任何解释或代码围栏。".into()),
        cacheable_context: Some(document_cacheable_context(transcript)),
        messages: vec![ChatMessage::user(
            "通读这份教材，按内容主题的自然切换分成 3-8 个章节，覆盖从头到尾、不留空档。\
             输出 JSON 数组，每项 {\"title\":不超过 14 字的精炼标题,\"summary\":一句话说明这一部分讲了什么,\
             \"start_page\":整数}。要求：\
             1. 按页码升序排列，第一章从第一行的页码开始。\
             2. start_page 照抄这一部分第一行行首 [p.页码] 里的数字，不要编造。\
             3. 标题要具体，写出这一部分的主题，避免「介绍」「内容」这类空泛词。",
        )],
        temperature: 0.3,
        tools: Vec::new(),
        label: "chapters",
    }
}

/// 用户在设置里改过的任务提示词存在 settings 表里的键：JSON 对象，任务 id -> 整段任务说明。
/// 缺失、空串、损坏的 JSON 都当作没改，用内置提示词。
pub const PROMPT_OVERRIDES_KEY: &str = "ai_prompt_overrides";

/// 设置里能改的任务提示词 id，顺序即设置页展示顺序。
/// 出题按风格拆开：风格选择仍然有效，改某一个风格不会影响另外三个。
pub const EDITABLE_PROMPTS: &[&str] = &[
    "chapters",
    "summary",
    "notes",
    "mindmap",
    "highlights",
    "quiz_recall",
    "quiz_apply",
    "quiz_correct",
    "quiz_contrast",
    "quiz_reason",
];

/// 从设置表的 JSON 里取某个任务的自定义提示词。空串与损坏的值都当没改。
pub fn prompt_override_from_json(raw: Option<&str>, id: &str) -> Option<String> {
    let map: std::collections::HashMap<String, String> = serde_json::from_str(raw?).ok()?;
    map.get(id)
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

/// 自定义提示词优先；空白或未设置时用内置文案。
fn custom_or_default(custom: Option<&str>, default: impl FnOnce() -> String) -> String {
    match custom.map(str::trim).filter(|text| !text.is_empty()) {
        Some(text) => text.to_string(),
        None => default(),
    }
}

fn chapters_prompt() -> String {
    "通读整篇字幕，按讲解主题的自然切换把视频划分为 4-8 个章节，覆盖从开头到结尾、不留空档。\
     输出 JSON 数组，每项 \
     {\"title\":不超过 14 字的精炼标题,\"summary\":一句话说明这一段具体讲了什么,\
     \"start_ms\":整数,\"end_ms\":整数}。要求：\
     1. 章节按时间升序排列，互不重叠；前一章的 end_ms 等于后一章的 start_ms。\
     2. 第一章 start_ms 从视频开头附近开始，最后一章 end_ms 接近视频结尾。\
     3. start_ms/end_ms 取自字幕里对应句子的毫秒时间，不要凭空编造。\
     4. 标题要具体，写出该段的主题，避免「介绍」「内容」这类空泛词。"
        .to_string()
}

fn notes_prompt() -> String {
    concat!(
        "写给「课后复习 + 考前速查」的人看：他没时间重看视频，要能直接拿去用。\
         规则：\
         1. 只写视频真讲过的。每一条都要能在讲稿里找到出处，找不到就不写；\
            宁可整节缺失，也不要用常识补一个看起来合理的说法。\
         2. 每条要点末尾附 [mm:ss]，取自讲稿里该内容所在行的时间，不要编造时间。\
         3. 用「## 主题」分节，节内用「- 」列要点。要点写成可执行的动作或可判断的结论，\
            不要写成「介绍了 X」这类目录式空话。\
         4. 老师给的口诀、答题模板、固定表述、判分点，**逐字保留**，不要改写成同义句\
            ——这些是拿分的东西，换个说法就废了。\
         5. 例题只在老师完整讲了解法时才写，固定三行：题目 → 关键判断（他是怎么看出\
            该用这个方法的）→ 答法。不要抄整道题面。\
         6. 结尾写一节「## 速查表」，Markdown 表格，列为：考点 | 怎么判 | 怎么答。\
            只收本视频真正讲到的考点，三到八行。\
         7. ",
        formula_rule!()
    )
    .to_string()
}

fn mindmap_prompt() -> String {
    "把视频知识结构整理成层级脑图（Markdown 大纲）。要求：\
     1. 用一个一级标题（# 视频主题）作根节点；二级标题（##）是主要模块，对应各章节/大主题。\
     2. 在每个模块下用 - 列表展开具体知识点，必要时再嵌套子列表，整体保持 3-4 层。\
     3. 每个节点用精炼短语（不超过 14 字，不要整句、不要标点结尾）。\
     4. 只放讲稿真讲过的内容；宁可少一个分支，不要为了对称补一个。\
     5. 最底层的叶子节点（具体知识点）末尾空一格附 [mm:ss]，照抄讲稿里讲到这一点那一行行首的时间，\
        便于点击跳转；标题节点不加时间，找不到对应行就不加，不要编造。"
        .to_string()
}

fn highlights_prompt() -> String {
    "找出这节课里的「水分段」，输出 JSON 数组，每项 {\"start\":\"mm:ss\",\"end\":\"mm:ss\",\
     \"kind\":类型,\"level\":1到3,\"reason\":\"不超过 12 字的理由\"}。要求：\
     1. kind 只能是：admin（课务通知、点名、布置作业）、chitchat（闲聊、离题故事）、\
        repeat（把刚讲过的内容原样再讲一遍）、filler（长段过渡、口头禅、等待、调试设备）、offtopic（与本课主题无关的展开）。\
     2. 绝对不要标：定义、公式与推导、第一次出现的例子、结论与总结、易错点提醒、老师强调「这里要考」的地方。\
     3. level：1 = 很确定可以跳；2 = 大概率可以；3 = 可能可以（例如同一知识点的第二个类似例子）。\
     4. start / end 照抄讲稿里该段第一行与最后一行行首的时间，不要编造；每段至少 10 秒。\
     5. 宁可少标，不要错标；整节课都很紧凑就输出 []。"
        .to_string()
}

fn summary_prompt() -> String {
    concat!(
        "为这段课程视频写一份整体摘要，帮助学习者快速把握全貌。结构：\
         先用 2-3 句话概括视频主旨与讲了什么（一段文字，写清主题和落点）；\
         再用 ## 核心要点 列出 4-8 条最重要的知识点，每条一行短句、用名词性短语写清「讲了什么/结论是什么」，\
         并在每条末尾附上该要点对应的 [mm:ss] 时间戳（照抄字幕里那一行行首的时间，便于点击跳转）。\
         只讲内容本身，紧扣字幕、不展开无关知识，不要寒暄。",
        formula_rule!()
    )
    .to_string()
}

/// 出题输出格式与校验要求。自定义风格提示词时仍要原样保留这一部分，
/// 否则解析不出题目。
fn quiz_output_rules() -> String {
    format!(
        "输出 JSON 数组，每项字段：\
         type（single 单选 | multi 多选 | judge 判断 | fill 填空 | correct 找错改错 | short 简答）、stem 题干、\
         options（只有 single / multi 有，字符串数组）、\
         answer（single 为选项原文字符串，multi 为选项原文数组，judge 为 true 或 false，fill 为按空位顺序排列的答案组字符串，correct / short 为一段文字）、\
         option_notes（只有 single / multi 有，与 options 一一对应，每项一句：对的为什么对，错的错在哪、对应哪种误解）、\
         key_points（只有 correct / short 有，1-3 条判分要点）、\
         explanation（一句话，指出依据在讲稿的哪个说法上；不要复述题干，不要展开教学）、\
         ref_ms（依据所在讲稿行的毫秒时间，整数；把行首的 [mm:ss] 换算成毫秒，如 [01:13] 写成 73000，不要写成字符串或 mm:ss）。\n\
         要求：\
         1. 每道题的答案都必须能从讲稿推出来；讲稿依据不了的题不要出。\
         2. 干扰项要「像真的」：是学这部分时真会产生的误解或易混点（可以不是老师原话，但讲稿内容要能判它错）；\
            和正确项长短、句式、专业程度相近；不要用「以上都对 / 以上都不对」，不要只有错误项带「一定、总是、从不」这类绝对词；\
            正确项的位置要分散。造不出像样干扰项的考点，改出判断题或跳过——不要编一眼能排除的选项凑数。\
         3. single 至少 4 个选项；multi 有 2 个及以上正确项；judge、fill、correct、short 不要给 options。\
         4. fill 题干每个空用连续 4 个下划线 ____ 标记，每题 1-3 个空；answer 按空位顺序给出，\
            同一空的等价答案用「 / 」分隔，不同空用「 | 」分隔；不得漏空或多空。\
         5. answer 必须与 options 完全一致（用选项原文，不要用字母 A/B/C）。\
         6. 题干、选项、解析里的{formula}JSON 字符串里的反斜杠要写成两个（\\\\）。",
        formula = formula_rule!(),
    )
}

fn quiz_prompt(style: &str) -> String {
    format!("{}\n\n{}", quiz_style_rules(style), quiz_output_rules())
}

/// 某个设置项 id 对应的内置提示词；未知 id 返回 None。
pub fn default_prompt(id: &str) -> Option<String> {
    match id {
        "chapters" => Some(chapters_prompt()),
        "summary" => Some(summary_prompt()),
        "notes" => Some(notes_prompt()),
        "mindmap" => Some(mindmap_prompt()),
        "highlights" => Some(highlights_prompt()),
        "quiz_recall" => Some(quiz_prompt("recall")),
        "quiz_apply" => Some(quiz_prompt("apply")),
        "quiz_correct" => Some(quiz_prompt("correct")),
        "quiz_contrast" => Some(quiz_prompt("contrast")),
        "quiz_reason" => Some(quiz_prompt("reason")),
        _ => None,
    }
}

/// 设置页要展示的全部默认提示词。
pub fn editable_prompt_templates() -> Vec<(&'static str, String)> {
    EDITABLE_PROMPTS
        .iter()
        .filter_map(|id| default_prompt(id).map(|prompt| (*id, prompt)))
        .collect()
}

fn base(
    label: &'static str,
    model: &str,
    system: &str,
    transcript: &str,
    user: &str,
) -> ChatRequest {
    ChatRequest {
        model: model.to_string(),
        system: Some(system.to_string()),
        cacheable_context: Some(lecture_cacheable_context(transcript)),
        messages: vec![ChatMessage::user(user)],
        temperature: 0.3,
        tools: Vec::new(),
        label,
    }
}

pub fn chapters_request(model: &str, transcript: &str, custom: Option<&str>) -> ChatRequest {
    base(
        "chapters",
        model,
        "你是课程结构分析助手。只输出 JSON 数组，不要任何解释或代码围栏。",
        transcript,
        &custom_or_default(custom, chapters_prompt),
    )
}

/// 章节已经分好了（UP 主自己分的），只请模型给每章写一句讲了什么。
pub fn describe_chapters_request(
    model: &str,
    transcript: &str,
    chapters: &[crate::pipeline::ai::ChapterDraft],
) -> ChatRequest {
    let list: Vec<String> = chapters
        .iter()
        .enumerate()
        .map(|(index, chapter)| {
            format!(
                "{}. {}–{} {}",
                index + 1,
                crate::pipeline::rag::mmss(chapter.start_ms),
                crate::pipeline::rag::mmss(chapter.end_ms),
                chapter.title
            )
        })
        .collect();
    base(
        "chapters",
        model,
        "你是课程结构分析助手。只输出 JSON 数组，不要任何解释或代码围栏。",
        transcript,
        &format!(
            "这个视频已经分好了 {} 章：\n{}\n\n\
             按这个顺序，给每一章写一句话，说明这一段具体讲了什么。\
             输出 JSON 数组，每章一个字符串，个数和顺序与上面一致。要求：\
             只写讲稿里这段时间真讲过的；不要重复章节名，不要写「本章介绍了」这类空话。",
            chapters.len(),
            list.join("\n")
        ),
    )
}

pub fn notes_request(model: &str, transcript: &str, custom: Option<&str>) -> ChatRequest {
    notes_request_with(model, transcript, custom, None)
}

/// 用户这次重新生成另外提的要求最多留多少字：一两句话的口头要求，不是第二份提示词。
pub const NOTES_INSTRUCTION_MAX_CHARS: usize = 300;

/// 和 [`notes_request`] 一样，另外带上用户这次重新生成时随手写的要求（「更简洁」「多加例题」）。
///
/// 要求接在规则后面、只影响这一次；讲稿仍在可缓存的上下文里，不打断前缀缓存。
/// 「只写视频真讲过的」「时间戳取自讲稿」压过这句要求：用户要「多加例题」，
/// 也只能多写课上真讲过的例题。
pub fn notes_request_with(
    model: &str,
    transcript: &str,
    custom: Option<&str>,
    instruction: Option<&str>,
) -> ChatRequest {
    let mut user = custom_or_default(custom, notes_prompt);
    if let Some(extra) = tidy_notes_instruction(instruction) {
        user.push_str(
            "\n\n这一次用户另外提了要求，照它调整写法、详略和取舍；\
             但仍然只写视频真讲过的内容、时间戳照旧取自讲稿，要求和这两条冲突时以这两条为准。\n\
             用户的要求：",
        );
        user.push_str(&extra);
    }
    base(
        "notes",
        model,
        "你是应试类网课的笔记助手。输出 Markdown，不要代码围栏。",
        transcript,
        &user,
    )
}

/// 去掉首尾空白、把换行压成空格、截到上限；空的当没写。
pub fn tidy_notes_instruction(instruction: Option<&str>) -> Option<String> {
    let text = instruction?
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if text.is_empty() {
        return None;
    }
    Some(text.chars().take(NOTES_INSTRUCTION_MAX_CHARS).collect())
}

/// 助手把「整理成笔记」的请求落成一段可追加进视频笔记的 Markdown。
///
/// 输入是助手从对话/检索里整理好的要点，不是整篇讲稿——
/// 所以约束是「别编造」，而不是全视频笔记的「每条都要有出处」。
pub fn note_snippet_request(model: &str, topic: &str, points: &str) -> ChatRequest {
    ChatRequest {
        model: model.to_string(),
        system: Some(
            concat!(
                "你是应试类网课的笔记助手。输出 Markdown，不要代码围栏。\
             这段笔记会追加到用户该视频的笔记里，供课后复习和考前速查。规则：\
             1. 只写用户要求整理的这段内容，不要扩写成整节视频的笔记。\
             2. 用「## 主题」分节，节内用「- 」列要点；要点写成可执行的动作或可判断的结论，\
                不要写成「介绍了 X」这类目录式空话。\
             3. 用户给的口诀、模板、固定表述逐字保留，不要改写成同义句。\
             4. 只依据用户给出的要点整理，不编造要点之外的内容。\
             5. ",
                formula_rule!()
            )
            .to_string(),
        ),
        cacheable_context: None,
        messages: vec![ChatMessage::user(format!(
            "把下面的内容整理成一段 Markdown 笔记。\n主题：{topic}\n要点：\n{points}"
        ))],
        temperature: 0.3,
        tools: Vec::new(),
        label: "note_snippet",
    }
}

/// 各出题风格要考什么、出哪些题型。键与 `pipeline::quiz::QuizStyle::id` 一致。
fn quiz_style_rules(style: &str) -> &'static str {
    match style {
        "apply" => "风格：理解应用。出 5-7 道题，题型用 single / multi / judge / fill，可以有 1-2 道 short。\
                    fill 每题 1-3 个空，答案必须能从讲稿推导。题干要设置**课上没出现过的新情境**（新例子、新数据、换一个领域的类比），\
                    但判断依据必须是课上讲过的原理：学生只靠回忆老师的原话答不出来，理解了原理才答得对。\
                    ref_ms 指向讲这条原理的那一行，explanation 说明怎样用这条原理推出答案。",
        "correct" => "风格：找错改错。出 4-6 道 correct 题，再加 1-2 道 judge。\
                      correct 的题干是一段**只含一处错误**的陈述，错误要是学这部分时真会犯的：\
                      概念混淆、条件遗漏、因果颠倒、公式或步骤用错、把特例当通例。不要错在错别字或无关细节上。\
                      answer 写改正后的完整说法；key_points 写 1-3 条判分要点（错在哪、应改成什么）；\
                      explanation 一句话说明错因。",
        "contrast" => "风格：易混辨析。出 5-7 道题，题型用 single / multi / judge / fill。\
                       fill 用于辨析术语、条件或方法的关键差异；每道题围绕课上一组容易混淆的概念、条件或方法，问在具体情形下该用哪个、两者差在哪；\
                       干扰项就是它的「近亲」。",
        "reason" => "风格：考理解。出 5-7 道题，题型用 single / multi / judge，可以有 1-2 道 short；不出 fill。\
                     每道题只考一种推理，写在 skill 字段里（照抄英文词）：\
                     compare（比较：两种概念或方法放进同一个具体情形，差在哪、哪个更合适、为什么）、\
                     counterfactual（反事实：去掉或改掉课上讲的某个条件、假设或步骤，结果会怎么变）、\
                     diagnose（诊断：给一个出了问题的结果或现象，最可能是哪一步、哪个条件出了错）、\
                     predict（预测：给一个课上没讲过的新情形，按课上的原理会发生什么）、\
                     gap（找证据缺口：给一段结论和推理，还缺哪个条件或证据才成立，或哪一步推不出来）。\
                     五种尽量都覆盖，同一种不超过两题；讲稿撑不起的那种就跳过，不要硬凑。\
                     题干只给情形，不点明该用哪条原理；判断依据必须是课上讲过的原理，靠背老师原话答不出来。\
                     ref_ms 指向讲这条原理的那一行，explanation 写清从哪条原理、怎么推到答案。",
        // recall：记忆巩固
        _ => "风格：记忆巩固。出 5-8 道题，题型用 single / multi / judge / fill，覆盖不同章节，\
              fill 用于考查关键术语、公式和结论；考定义、结论、条件和步骤的准确理解；题干尽量给具体情境，问该怎么判断或怎么处理。",
    }
}

/// 出题。`style` 见 [`quiz_style_rules`]；`extra` 是用户写的出题要求（全局 + 本课程），可为空。
/// `custom` 是设置里改过的整段任务说明（含输出格式），为空时按风格用内置文案。
pub fn quiz_request(
    model: &str,
    transcript: &str,
    style: &str,
    extra: &str,
    custom: Option<&str>,
) -> ChatRequest {
    let extra = extra.trim();
    let extra = if extra.is_empty() {
        String::new()
    } else {
        format!(
            "\n\n用户的出题要求（优先满足；但不能违反上面的输出格式，也不能出讲稿依据不了的题）：\n{extra}"
        )
    };
    let user = format!(
        "{}{extra}",
        custom_or_default(custom, || quiz_prompt(style))
    );
    base(
        "quiz",
        model,
        "你是网课的出题助手，出的题要逼学生动脑，而不是只考记不记得老师说过什么。只输出 JSON 数组，不要解释或代码围栏。",
        transcript,
        &user,
    )
}

/// 一道改错 / 简答题的判分材料。
pub struct QuizGradeInput<'a> {
    /// correct / short
    pub kind: &'a str,
    pub question: &'a str,
    pub reference: &'a str,
    pub key_points: &'a [String],
    pub explanation: &'a str,
    /// 题目依据附近的讲稿（可为空）。
    pub excerpt: &'a str,
    /// 打的字。交了照片时是补充的一句说明，可为空。
    pub answer: &'a str,
    /// 拍的手写解答（data URL）。
    pub photo: Option<&'a str>,
}

/// 给改错 / 简答题判分。交了照片时先认字再判，认不出来回 `unreadable`。
pub fn quiz_grade_request(model: &str, input: &QuizGradeInput) -> ChatRequest {
    let task = if input.kind == "correct" {
        "这是一道找错改错题：学生要指出题干里那处错误，并给出正确说法。没指出真正的错处就是 wrong；\
         指出了错处但改得不对或不完整是 partial。"
    } else {
        "这是一道简答题：按判分要点看学生答到了几条。全答到是 correct，答到一部分是 partial，没答到或说错是 wrong。"
    };
    let points = if input.key_points.is_empty() {
        "（无，按参考答案判）".to_string()
    } else {
        input
            .key_points
            .iter()
            .map(|p| format!("- {p}"))
            .collect::<Vec<_>>()
            .join("\n")
    };
    let excerpt = if input.excerpt.trim().is_empty() {
        String::new()
    } else {
        format!("\n\n课程原文（判分以此为准）：\n{}", input.excerpt)
    };
    let material = format!(
        "{task}\n\n题目：{}\n参考答案：{}\n判分要点：\n{points}\n解析：{}{excerpt}",
        input.question, input.reference, input.explanation
    );
    let message = match input.photo {
        None => ChatMessage::user(format!(
            "{material}\n\n学生的回答：{}\n\n\
             输出 {{\"verdict\":\"correct\"|\"partial\"|\"wrong\",\"feedback\":\"一两句：对在哪、错在哪\",\"missed\":[\"没答到或答错的要点\"]}}。\
             feedback 直接对学生说，不要复述题目；答对了 missed 给空数组。",
            input.answer
        )),
        Some(photo) => {
            let note = if input.answer.trim().is_empty() {
                String::new()
            } else {
                format!("，另外补了一句：{}", input.answer.trim())
            };
            ChatMessage::user_with_images(
                format!(
                    "{material}\n\n学生的解答写在纸上，拍了照片（见图）{note}。\
                     先逐行认出写的内容（划掉的不算作答），认不出的字别猜；再按认出来的判分，\
                     字迹、版式、步骤的写法不扣分，只看意思和推导对不对。\
                     图里不是这道题的解答，或者大半认不出来时，verdict 写 \"unreadable\"，feedback 说清哪里看不清。\n\n\
                     输出 {{\"verdict\":\"correct\"|\"partial\"|\"wrong\"|\"unreadable\",\"feedback\":\"一两句：对在哪、错在哪\",\
                     \"missed\":[\"没答到或答错的要点\"],\"read\":\"从照片认出的解答，照抄，公式写成 $…$，分行用 \\n\"}}。\
                     feedback 直接对学生说，不要复述题目；答对了 missed 给空数组。"
                ),
                vec![photo.to_string()],
            )
        }
    };
    ChatRequest {
        model: model.to_string(),
        system: Some(
            "你是阅卷老师。只依据题目、参考答案和课程原文判分；意思对就算对，不抠字眼和措辞。只输出 JSON，不要代码围栏。".into(),
        ),
        cacheable_context: None,
        messages: vec![message],
        temperature: 0.0,
        tools: Vec::new(),
        label: "quiz_grade",
    }
}

pub fn mindmap_request(model: &str, transcript: &str, custom: Option<&str>) -> ChatRequest {
    base(
        "mindmap",
        model,
        "你是脑图助手。只输出 Markmap 兼容的 Markdown（多级 # 标题 + - 列表），不要代码围栏。",
        transcript,
        &custom_or_default(custom, mindmap_prompt),
    )
}

/// 精华压缩版：标出可以快放 / 跳过的段落。宁可漏标，不可错标——标错一段讲解，
/// 用户就会在不知情的情况下漏掉真正要学的内容。
pub fn highlights_request(model: &str, transcript: &str, custom: Option<&str>) -> ChatRequest {
    base(
        "highlights",
        model,
        "你是课程剪辑助手，帮学习者找出一节课里可以快放或跳过、又不影响学懂的段落。只输出 JSON 数组，不要代码围栏。",
        transcript,
        &custom_or_default(custom, highlights_prompt),
    )
}

pub fn summary_request(model: &str, transcript: &str, custom: Option<&str>) -> ChatRequest {
    base(
        "summary",
        model,
        "你是课程摘要助手。输出简洁的 Markdown，不要代码围栏。",
        transcript,
        &custom_or_default(custom, summary_prompt),
    )
}

/// 长视频的分块提要：把一块讲稿压成要点 + 少量代表性原句。
///
/// 只在讲稿超出输入预算时用。目标是让后续的笔记/出题/脑图仍能看到「讲了什么、
/// 老师的原话怎么说」，同时把体量压下来——所以既要要点，也要留几条逐字原句：
/// 应试类网课的价值大量在原话里（口诀、模板、判分点），全改写成概括就没用了。
/// 教材的分块提要：和 [`digest_request`] 同一个格式，只是说法换成教材、引用写页码。
/// 不能拿 [`for_document`] 去改 `digest_request`：那里教材正文就在用户消息里，换说法会改到正文。
pub fn document_digest_request(model: &str, chunk: &str) -> ChatRequest {
    ChatRequest {
        model: model.to_string(),
        system: Some("你是教材压缩助手。输出纯文本，不要代码围栏、不要任何解释。".into()),
        cacheable_context: None,
        messages: vec![ChatMessage::user(format!(
            "把下面这段教材压缩成提要。格式固定为两部分：\n\
                 第一部分「要点」：不超过 300 字，说清这一段讲了什么、给了什么定义、方法或结论；\
                 保留这一段里的小标题层次。\n\
                 第二部分「原句」：摘 3 条最值得逐字保留的句子，每条一行，\
                 行首照抄该句在原文里的 [p.页码]。\n\
                 优先摘定义、定理、公式、口诀、判定条件和例题的关键步骤——\
                 这些换成同义句就失效了。没有这类句子时摘信息量最大的三句。\n\
                 只用原文里有的内容，不要补充、不要评论。\n\n原文：\n{chunk}"
        ))],
        temperature: 0.2,
        tools: Vec::new(),
        label: "digest",
    }
}

pub fn digest_request(model: &str, chunk: &str) -> ChatRequest {
    ChatRequest {
        model: model.to_string(),
        system: Some("你是课程讲稿压缩助手。输出纯文本，不要代码围栏、不要任何解释。".into()),
        cacheable_context: None,
        messages: vec![ChatMessage::user(format!(
            "把下面这段课程讲稿压缩成提要。格式固定为两部分：\n\
                 第一部分「要点」：不超过 300 字，说清这一段讲了什么、给了什么方法或结论。\n\
                 第二部分「原句」：摘 3 条最值得逐字保留的句子，每条一行，\
                 行首照抄该句在讲稿里的 [mm:ss] 时间戳。\n\
                 优先摘老师给的口诀、答题模板、固定表述、判分点、以及例题的关键判断——\
                 这些换成同义句就失效了。没有这类句子时摘信息量最大的三句。\n\
                 只用讲稿里有的内容，不要补充、不要评论。\n\n讲稿：\n{chunk}"
        ))],
        temperature: 0.2,
        tools: Vec::new(),
        label: "digest",
    }
}

/// 长对话的早段压缩：把更早的提问与答复压成一条要点摘要。
///
/// 对话历史没有讲稿版 `digest_request` 要摘的 [mm:ss] 原句，直接复用会让模型在
/// 历史里找不存在的行首时间戳；这里只保留「用户问过什么、查到过什么、达成了什么」——
/// 后续轮次真正需要的上下文，分成概要 / 约束 / 已确认 / 待继续四项，约束（用户说过「用英文答」之类）单列，压几次都不丢。
pub fn history_digest_request(model: &str, history: &str) -> ChatRequest {
    ChatRequest {
        model: model.to_string(),
        system: Some(
            "你是对话压缩助手。只输出一个 JSON 对象，不要代码围栏、不要任何解释。".into(),
        ),
        cacheable_context: None,
        messages: vec![ChatMessage::user(format!(
            "把下面这段更早的用户与助手对话压成要点，之后的对话只能看到这份要点：\n{history}\n\n\
                 输出格式：{{\"summary\":\"…\",\"constraints\":[…],\"confirmed_facts\":[…],\"open_threads\":[…]}}\n\
                 - summary：按时间顺序一段话说清用户问过什么、助手查到过什么、得出过什么结论；\n\
                 - constraints：用户提过的、之后回答还要继续遵守的要求和偏好\
                   （如「用英文回答」「别给代码」「只看第三章」），原话照录要点；\n\
                 - confirmed_facts：已经查实或用户确认过的事实，带上具体名词\
                   （课程名、视频名、时间点、搜索结果）；\n\
                 - open_threads：还没做完的事（待确认的重命名/删除提案、说好下次接着讲的内容）；\n\
                 - 对话开头若已有一份更早的要点摘要，把它的各项并进来，约束不要丢；\n\
                 - 没有的项给空数组；总共不超过 400 字；只用对话里有的内容，不要补充，丢掉寒暄和过程。"
        ))],
        temperature: 0.2,
        tools: Vec::new(),
        label: "history_digest",
    }
}

/// 把学生的口语提问改写成讲师可能说出口的术语。
///
/// 只在讲稿和课件都一无所获时才调。要解决的是「问的词和讲的词不是同一个词」：
/// 学生问「为什么会卡住」，老师说的是「陷入局部极小值」——二字组一个都对不上，
/// 于是明明讲过的内容被判成没讲过。这是关键词检索最真实的短板，也是稠密向量最能赢
/// 的那一点；先用一次很小的调用去够它，比为此引入整套嵌入便宜得多。
///
/// 只要词，不要句子：返回的东西直接进检索，成句只会切出一堆没用的二字组。
pub fn query_expansion_request(model: &str, query: &str) -> ChatRequest {
    ChatRequest {
        model: model.to_string(),
        system: Some(
            "你把学生的提问改写成课堂上可能出现的说法。只输出词，不要句子、不要解释、不要标点。"
                .into(),
        ),
        cacheable_context: None,
        messages: vec![ChatMessage::user(format!(
            "学生在问一节网课里的内容：{query}\n\n\
                 请写出 3 到 5 个「老师讲这段时最可能说出口」的中文专业术语或固定说法，\
                 用空格分隔，写在一行里。\n\
                 要具体到能在讲稿里搜到的程度：写学科术语的标准叫法，\
                 不要写「公式」「定义」「例子」「方法」这类哪节课都有的空泛词。\n\
                 拿不准是哪门学科时，就把问题里的口语换成更书面的同义说法。"
        ))],
        temperature: 0.3,
        tools: Vec::new(),
        label: "query_expansion",
    }
}

/// 按意思重新断句：模型只回每行末尾的几个字，程序在原文里找到再断（字不改，回得也少）。
pub fn transcript_resegment_request(model: &str, text: &str) -> ChatRequest {
    ChatRequest {
        model: model.to_string(),
        system: Some(
            "你是课程文稿断句助手。只输出 JSON，不要任何解释、标题或代码围栏。\
             输入是一段讲课的识别文字，原来是按停顿或画面分行的，常在半句话中间断开，或者一行太长。\
             请按意思重新分行：每行是一句完整的话或一个完整的分句，\
             不在词语、术语、人名、数字、公式中间断开；\
             一行最好不超过 25 个字（英文约 15 个词），长句在逗号、连词等自然停顿处再分，\
             但不要切出只有两三个字的碎行。不改字、不加标点、不删内容。\
             输出 {\"ends\":[\"…\",\"…\"]}：按顺序给出每一行末尾的 6 到 10 个字\
             （英文给最后 3 到 6 个词），必须和原文一字不差（原文里有标点就照抄），\
             程序靠它们在原文里找断开的位置；最后一行不用给。"
                .into(),
        ),
        cacheable_context: None,
        messages: vec![ChatMessage::user(format!(
            "按意思重新分行下面这段文字，只回 ends：\n{text}"
        ))],
        temperature: 0.1,
        tools: Vec::new(),
        label: "resegment",
    }
}

pub fn transcript_correction_request(model: &str, batch_json: &str) -> ChatRequest {
    ChatRequest {
        model: model.to_string(),
        system: Some(
            "你是课程字幕纠错助手。只输出 JSON 数组，不要任何解释、标题或代码围栏。\
             只修正识别错误、病句和口语赘词；不要补充视频里没说过的内容。\
             删除口语里无实义的语气词、口头禅与重复赘语，让句子更精炼通顺，\
             例如「额、呃、嗯、啊、哦、那个、这个、就是、然后然后、对吧、是吧、对不对、\
             你知道吧、呢、嘛、啦」等；但只删纯语气/填充词，凡有实际含义的字词一律保留，\
             不要改变原意，疑问句末尾真正表疑问的「吗/呢」要保留。\
             不要添加原文没有的标点符号：字幕本来就按时间分段，加标点只会让画面更碎。\
             把零碎、粘连或断错的口语文本理顺成通顺的句子，首字不丢；\
             但每段只在本段内纠正，不要跨段搬移文字、不要合并或拆分分段。\
             把被识别成文字的数学/物理/化学表达还原成 LaTeX 公式，用行内定界符 \\( ... \\) 包裹\
             （较长的独立公式可用 \\[ ... \\]）：\
             例如「m 零」→ \\(m_0\\)、「v 方」→ \\(v^2\\)、「c 的平方」→ \\(c^2\\)、\
             「根号下一减 v 方比 c 方」→ \\(\\sqrt{1-v^2/c^2}\\)，「比/除以」用分式或 /。\
             只把公式部分写成 LaTeX，其余仍是普通中文文本，不要整段包成公式；含义不确定时保留原文。\
             只返回需要修改的分段；不需要修改的分段不要返回。\
             输入每项有 id、text 两个字段。id 原样照抄该分段输入的 id\
             （仅用于定位，切勿改动或编造，更不要用时间戳）。\
             输出优先用「局部替换」：{\"id\":<原 id>,\"from\":\"要替换掉的原文片段\",\"to\":\"改成什么\"}。\
             from 必须是该分段原文里**一字不差**的一小截，并且在该段中只出现一次——\
             只出现一次是硬要求，若那几个字在段里重复出现，就把 from 向左右各扩几个字\
             直到唯一为止。对不上原文或不唯一的替换会被丢弃，等于这处没改。\
             to 写替换后的文本，删掉某几个字就给空串 \"\"。同一段有多处要改就回多条，\
             每条的 from 各自独立、互不重叠，且都按**原文**来写（不要按改完之后的样子写）。\
             只有当整段几乎全要重写（比如断句整体重排）时才改用\
             {\"id\":<原 id>,\"replacedtext\":\"整段纠正后的文本\"}；\
             若整段都是无实义语气词，用 replacedtext 给空串 \"\" 表示删除整段。\
             同一段不要同时给这两种形式。\
             不要输出 start_ms、end_ms、originaltext 或整段原文。\
             若本批没有需要修改的内容，输出空数组 []。"
                .into(),
        ),
        cacheable_context: None,
        messages: vec![ChatMessage::user(format!(
                "下面是带 id 的分段，找出需要修改的地方。\
                 每处改动只回被改的那一小截：[{{\"id\":<原 id>,\"from\":\"原文片段\",\"to\":\"改成什么\"}}]，\
                 from 一字不差照抄原文且在该段中唯一；整段几乎全要重写时才回 replacedtext。\
                 id 照抄，不要回原文整段：\n{batch_json}"
        ))],
        temperature: 0.1,
        tools: Vec::new(),
        label: "correction",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn document_requests_speak_of_the_textbook_but_leave_its_text_alone() {
        // 教材正文里本来就有「视频」「老师」这类词，不能被换掉。
        let transcript = "[p.12] # 第三章 传播学\n[p.12] 老师在课堂上播放视频，学生记笔记。\n";
        let mut requests = vec![
            notes_request("m", transcript, None),
            summary_request("m", transcript, None),
            mindmap_request("m", transcript, None),
        ];
        for style in ["recall", "apply", "correct", "contrast"] {
            requests.push(quiz_request("m", transcript, style, "", None));
        }
        for request in requests {
            let adapted = for_document(request);
            let context = adapted.cacheable_context.as_deref().unwrap();
            assert_eq!(context, document_cacheable_context(transcript));
            assert!(context.ends_with(transcript));
            let user = &adapted.messages.last().unwrap().content;
            let instructions = user.split("（注意：").next().unwrap();
            for leftover in ["[mm:ss]", "视频", "讲稿", "字幕", "老师", "ref_ms", "毫秒"]
            {
                assert!(
                    !instructions.contains(leftover),
                    "{} 的任务说明里还有「{leftover}」：{instructions}",
                    adapted.label
                );
            }
            assert!(user.contains("[p.页码]"), "{}", adapted.label);
            assert!(!adapted.system.as_deref().unwrap().contains("网课"));
        }
    }

    #[test]
    fn document_quiz_asks_for_the_source_page() {
        let adapted = for_document(quiz_request("m", "[p.1] 正文\n", "recall", "", None));
        let user = &adapted.messages[0].content;
        assert!(
            user.contains("ref_page（依据所在那一行行首 [p.页码] 里的页码"),
            "{user}"
        );
    }

    #[test]
    fn quiz_prompts_saved_before_the_wording_changed_still_ask_for_the_page() {
        let saved = "出几道题。ref_ms（依据所在讲稿行的毫秒时间，照抄，不要编造）。";
        let adapted = for_document(quiz_request("m", "[p.1] 正文\n", "recall", "", Some(saved)));
        let user = &adapted.messages[0].content;
        assert!(
            user.contains("ref_page（依据所在那一行行首 [p.页码] 里的页码"),
            "{user}"
        );
        assert!(!user.contains("毫秒"), "{user}");
    }

    #[test]
    fn custom_prompts_get_the_document_note() {
        let adapted = for_document(notes_request(
            "m",
            "[p.1] 正文\n",
            Some("每条后面写 [mm:ss]"),
        ));
        let user = &adapted.messages[0].content;
        assert!(user.starts_with("每条后面写 [p.页码]"));
        assert!(user.contains("一律改写成和行首一样的 [p.页码]"));
    }

    #[test]
    fn video_requests_are_untouched_by_the_document_helpers() {
        let request = notes_request("m", "[00:05] 讲稿\n", None);
        assert_eq!(
            request.cacheable_context.as_deref(),
            Some(cacheable_context_for("[00:05] 讲稿\n", false).as_str())
        );
        assert!(request
            .cacheable_context
            .unwrap()
            .starts_with("以下是课程视频的完整内容"));
    }

    #[test]
    fn all_prompts_embed_transcript_as_cacheable() {
        let t = "[00:01] hello";
        for req in [
            chapters_request("m", t, None),
            notes_request("m", t, None),
            quiz_request("m", t, "recall", "", None),
            mindmap_request("m", t, None),
            summary_request("m", t, None),
        ] {
            assert!(req.cacheable_context.as_ref().unwrap().contains("hello"));
            assert_eq!(req.model, "m");
            assert!(req.system.is_some());
        }
    }

    #[test]
    fn notes_instruction_rides_after_the_rules_and_is_tidied() {
        let plain = notes_request("m", "[00:01] 概括对策题", None);
        let req = notes_request_with(
            "m",
            "[00:01] 概括对策题",
            None,
            Some("  更简洁\n 多加例题  "),
        );
        let user = &req.messages[0].content;
        assert!(
            user.starts_with(plain.messages[0].content.as_str()),
            "规则照旧在前"
        );
        assert!(user.ends_with("用户的要求：更简洁 多加例题"), "{user}");
        assert!(
            user.contains("只写视频真讲过的内容"),
            "出处规则压过这句要求"
        );
        // 讲稿留在可缓存的上下文里，系统提示不变。
        assert_eq!(req.system, plain.system);
        assert_eq!(req.cacheable_context, plain.cacheable_context);

        // 空白当没写；太长截到上限。
        let blank = notes_request_with("m", "t", None, Some(" \n "));
        assert_eq!(
            blank.messages[0].content,
            notes_request("m", "t", None).messages[0].content
        );
        let long = "简".repeat(NOTES_INSTRUCTION_MAX_CHARS + 50);
        assert_eq!(
            tidy_notes_instruction(Some(&long)).unwrap().chars().count(),
            NOTES_INSTRUCTION_MAX_CHARS
        );
        // 设置里改过的笔记提示词也接得上。
        let custom = notes_request_with("m", "t", Some("我的规则"), Some("加表格"));
        assert!(custom.messages[0].content.starts_with("我的规则"));
        assert!(custom.messages[0].content.ends_with("加表格"));
    }

    #[test]
    fn notes_prompt_lets_content_decide_the_structure() {
        let req = notes_request("m", "[00:01] 概括对策题", None);
        // 详细规则放在任务说明里（设置里能改的是这一段），系统提示只留角色与输出格式。
        let user = &req.messages[0].content;

        // 关键约束：有依据才写、原话逐字保留、结尾速查表。
        for required in ["找不到就不写", "逐字保留", "速查表", "[mm:ss]"] {
            assert!(
                user.contains(required),
                "notes prompt should mention {required}"
            );
        }
        // 原来有七个固定小节（题型定位/审题方法/方法论/答案示范…）。硬结构会逼着模型
        // 在字幕没讲的地方编一个填满——这与「找不到就不写」是互相拉扯的，已去掉。
        for gone in ["题型定位", "审题方法", "答案示范", "AI生成的图文笔记"] {
            assert!(!user.contains(gone), "不该再要求固定小节 {gone}");
        }
    }

    #[test]
    fn quiz_styles_allow_fill_questions_without_forcing_them() {
        for style in ["recall", "apply", "contrast"] {
            assert!(
                quiz_style_rules(style).contains("fill"),
                "{style} should permit fill questions"
            );
        }
        assert!(
            quiz_style_rules("correct").contains("correct"),
            "correction style keeps its dedicated question type"
        );
    }

    #[test]
    fn quiz_prompt_would_rather_skip_than_pad() {
        let req = quiz_request("m", "[00:01] 讲了两个易混概念", "recall", "", None);
        let user = &req.messages[0].content;
        // 造不出像样的干扰项就降级或跳过，不要为了凑题数编一眼能排除的选项。
        assert!(user.contains("一眼能排除"));
        assert!(user.contains("跳过"));
        // 答案必须能从讲稿推出来——放宽干扰项来源之后，这条是防编造的底线。
        assert!(user.contains("必须能从讲稿推出来"));
        // 每个选项各一句解析，答错时告诉学生错在哪。
        assert!(user.contains("option_notes"));
        assert!(!user.contains("用户的出题要求"), "没写要求时不该出现这一段");
    }

    #[test]
    fn quiz_styles_and_user_rules_reach_the_prompt() {
        let apply = quiz_request("m", "t", "apply", "", None);
        assert!(apply.messages[0].content.contains("课上没出现过的新情境"));
        let fix = quiz_request("m", "t", "correct", "", None);
        assert!(fix.messages[0].content.contains("只含一处错误"));
        let contrast = quiz_request("m", "t", "contrast", "", None);
        assert!(contrast.messages[0].content.contains("易混辨析"));
        let custom = quiz_request("m", "t", "recall", "多出计算题\n按考研真题风格", None);
        let user = &custom.messages[0].content;
        assert!(user.contains("用户的出题要求"));
        assert!(user.contains("多出计算题"));
        assert!(user.contains("不能违反上面的输出格式"));
    }

    #[test]
    fn highlights_prompt_never_marks_core_content_and_prefers_missing_to_wrong() {
        let req = highlights_request("m", "[00:01] 主题", None);
        let user = &req.messages[0].content;
        assert!(user.contains("绝对不要标"));
        assert!(user.contains("宁可少标"));
        assert!(user.contains("mm:ss"));
        assert!(req.cacheable_context.as_ref().unwrap().contains("主题"));
    }

    #[test]
    fn mindmap_prompt_caps_node_length_and_budget() {
        let req = mindmap_request("m", "[00:01] 主题", None);
        let user = &req.messages[0].content;
        assert!(user.contains("不超过 14 字"));
        assert!(user.contains("不要为了对称补一个"));
        // 叶子节点带时间戳，界面才能点节点跳回视频；时间只能照抄讲稿行首。
        assert!(user.contains("[mm:ss]"));
        assert!(user.contains("不要编造"));
    }

    #[test]
    fn every_generation_task_has_a_default_prompt_that_users_can_reset_to() {
        let templates = editable_prompt_templates();
        assert_eq!(templates.len(), EDITABLE_PROMPTS.len());
        for (id, prompt) in &templates {
            assert!(!prompt.trim().is_empty(), "{id}");
            assert_eq!(default_prompt(id).as_deref(), Some(prompt.as_str()));
        }
        assert!(default_prompt("unknown").is_none());
    }

    #[test]
    fn a_custom_prompt_replaces_the_default_but_keeps_the_shared_context() {
        let req = mindmap_request("m", "[00:01] 主题", Some("按 5 层展开，节点不超过 8 字"));
        let user = &req.messages[0].content;
        assert!(user.contains("按 5 层展开"));
        assert!(!user.contains("不超过 14 字"), "默认要求应被整段替换");
        assert!(req.cacheable_context.unwrap().contains("主题"));
    }

    #[test]
    fn blank_or_broken_prompt_overrides_fall_back_to_defaults() {
        assert_eq!(prompt_override_from_json(None, "mindmap"), None);
        assert_eq!(prompt_override_from_json(Some("not json"), "mindmap"), None);
        assert_eq!(
            prompt_override_from_json(Some(r#"{"mindmap":"   "}"#), "mindmap"),
            None
        );
        assert_eq!(
            prompt_override_from_json(Some(r#"{"mindmap":"  自定义脑图  "}"#), "mindmap"),
            Some("自定义脑图".into())
        );
        // 只有空白字符的自定义也回退到内置文案。
        let req = summary_request("m", "t", Some("  "));
        assert_eq!(req.messages[0].content, summary_prompt());
    }

    #[test]
    fn a_custom_quiz_prompt_keeps_the_user_rules_and_skips_style_rules() {
        let req = quiz_request("m", "t", "apply", "多出计算题", Some("围绕公式推导出题"));
        let user = &req.messages[0].content;
        assert!(user.starts_with("围绕公式推导出题"));
        assert!(!user.contains("课上没出现过的新情境"));
        assert!(user.contains("多出计算题"));
    }

    #[test]
    fn transcript_correction_prompt_requires_compact_json_output() {
        let req = transcript_correction_request(
            "m",
            r#"[{"start_ms":0,"end_ms":1000,"text":"嗯 今天讲概率"}]"#,
        );
        let system = req.system.unwrap();
        let user = &req.messages[0].content;

        for required in [
            "只输出 JSON",
            "id",
            "replacedtext",
            "不要补充视频里没说过的内容",
        ] {
            assert!(
                system.contains(required) || user.contains(required),
                "correction prompt should mention {required}"
            );
        }
    }

    #[test]
    fn transcript_correction_prompt_asks_for_local_patches_not_whole_segments() {
        // 输出是这条链路上最贵的部分。一段四十字的话里认错两个字，回整段就要付四十字。
        let req = transcript_correction_request("m", "[]");
        let system = req.system.unwrap();
        let user = &req.messages[0].content;

        for required in ["from", "to", "局部替换"] {
            assert!(
                system.contains(required),
                "correction prompt should mention {required}"
            );
        }
        // 唯一匹配是硬要求：对不上或不唯一的替换会被丢弃，模型得知道这一点，
        // 才会主动把片段扩到唯一，而不是随手给两个字。
        assert!(system.contains("只出现一次"));
        assert!(system.contains("一字不差"));
        // 整段重写留作例外，不是默认。
        assert!(system.contains("只有当整段几乎全要重写"));
        assert!(user.contains("不要回原文整段"));
    }

    #[test]
    fn transcript_correction_prompt_does_not_ask_for_punctuation() {
        let system = transcript_correction_request("m", "[]").system.unwrap();
        // 字幕本来就按时间分段，再加标点只会让画面更碎。
        assert!(system.contains("不要添加原文没有的标点符号"));
        assert!(!system.contains("正确使用中文逗号"), "不该再要求补标点");
    }

    #[test]
    fn study_material_prompts_ask_for_latex_formulas() {
        let notes = notes_request("m", "t", None);
        let quiz = quiz_request("m", "t", "recall", "", None);
        let summary = summary_request("m", "t", None);
        let snippet = note_snippet_request("m", "topic", "points");
        for text in [
            notes.messages[0].content.as_str(),
            quiz.messages[0].content.as_str(),
            summary.messages[0].content.as_str(),
            snippet.system.as_deref().unwrap(),
        ] {
            assert!(text.contains("LaTeX"), "{text}");
            assert!(text.contains(r"\( ... \)"), "{text}");
        }
        assert!(quiz.messages[0].content.contains(r"\\"));
    }

    #[test]
    fn transcript_correction_prompt_restores_math_as_latex() {
        let system = transcript_correction_request("m", "[]").system.unwrap();
        // 必须指示把口述的数学/物理表达还原成 LaTeX 行内公式。
        for required in ["数学", "LaTeX", r"\(", r"\sqrt", r"m_0"] {
            assert!(
                system.contains(required),
                "correction prompt should mention {required}"
            );
        }
    }

    #[test]
    fn reason_style_asks_for_one_tagged_reasoning_skill_per_question() {
        let req = quiz_request("m", "t", "reason", "", None);
        let user = &req.messages[0].content;
        for skill in crate::pipeline::ai::QUIZ_SKILLS {
            assert!(user.contains(skill), "提示词里要列出 {skill}");
        }
        assert!(user.contains("不出 fill"));
        assert!(default_prompt("quiz_reason").is_some());
        assert!(EDITABLE_PROMPTS.contains(&"quiz_reason"));
        // 别的风格不要求 skill：老提示词一个字都不变。
        assert!(!quiz_request("m", "t", "apply", "", None).messages[0]
            .content
            .contains("skill"));
    }
}
