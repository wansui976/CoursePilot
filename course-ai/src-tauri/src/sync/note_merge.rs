//! 笔记并发修改的自动合并（借鉴 Loro：两台设备各改各的，两边的改动都留下）。
//!
//! 以前两台设备在同步间隙里都改了同一篇笔记，全序更晚的一方整篇盖掉另一方，败方只躺在
//! 冲突表里。这里改成以「上次一致」的内容为底做三方合并（diff3）：
//!
//! * 按块比（段落、标题、列表的每一项、表格、图片……），只有一边改了的块用改了的那边；
//! * 两边都改了同一块：再往里逐字合（两边改的是这块里不重叠的地方就都留下），
//!   嵌套列表这类容器逐层往下合；
//! * 真撞在一起（同一处改成了不同的字，或一边删了另一边改了）：两边的版本都留下，
//!   较早的在前、较晚的在后，宁可多一段也不丢人写的字。
//!
//! 结果只取决于三份内容和两边的先后，跟在哪台设备上合无关，两台设备各自合出来的一样。
//! 底是 AI 写的 Markdown（还没人改过就同时在两台设备上改了）时，块按去掉记号的文字认，
//! 这时看不出纯格式的改动，只能逐块比、不再往里逐字合。

use serde_json::{Map, Value};

/// 合并的底：上次一致时的笔记。
pub enum Base {
    /// 编辑器存的文档（TipTap JSON）。
    Doc(Value),
    /// 还没人改过的 AI 笔记：Markdown 原文。
    Markdown(String),
}

pub struct Merged {
    pub doc: Value,
    /// 两边撞在同一处、两个版本都留下的地方有几处。
    pub clashes: usize,
}

/// 最长公共子序列的动态规划最多算这么多格，再大就当中间整段都改了。
const MAX_LCS_CELLS: usize = 4_000_000;

/// 三方合并两份文档。`theirs_newer`：对端那份在全序里更晚（撞在一起时排在后面）。
/// 合不了（不是文档）返回 `None`，由调用方照旧按后写胜处理。
pub fn merge_docs(base: &Base, ours: &Value, theirs: &Value, theirs_newer: bool) -> Option<Merged> {
    let ours_units = doc_units(ours)?;
    let theirs_units = doc_units(theirs)?;
    let base_units: Vec<BaseUnit> = match base {
        Base::Doc(doc) => doc_units(doc)?
            .into_iter()
            .map(|unit| BaseUnit {
                key: unit.key.clone(),
                unit: Some(unit),
            })
            .collect(),
        Base::Markdown(md) => markdown_keys(md)
            .into_iter()
            .map(|key| BaseUnit { key, unit: None })
            .collect(),
    };

    let same_as_base = |b: &BaseUnit, u: &Unit| match &b.unit {
        Some(base) => base.node == u.node && base.list == u.list,
        None => b.key == u.key,
    };
    let to_ours = matches(base_units.len(), ours_units.len(), |i, j| {
        same_as_base(&base_units[i], &ours_units[j])
    });
    let to_theirs = matches(base_units.len(), theirs_units.len(), |i, j| {
        same_as_base(&base_units[i], &theirs_units[j])
    });

    let mut clashes = 0;
    let mut out: Vec<Unit> = Vec::new();
    for chunk in diff3(
        base_units.len(),
        ours_units.len(),
        theirs_units.len(),
        &to_ours,
        &to_theirs,
    ) {
        let (o, a, t) = (
            &base_units[chunk.base.clone()],
            &ours_units[chunk.ours.clone()],
            &theirs_units[chunk.theirs.clone()],
        );
        if chunk.stable {
            // 三边按底认是同一块；底是 Markdown 时两边的格式可能不同，取较晚的。
            for (a, t) in a.iter().zip(t) {
                out.push(if a == t || !theirs_newer {
                    a.clone()
                } else {
                    t.clone()
                });
            }
            continue;
        }
        let ours_unchanged = o.len() == a.len() && o.iter().zip(a).all(|(b, u)| same_as_base(b, u));
        let theirs_unchanged =
            o.len() == t.len() && o.iter().zip(t).all(|(b, u)| same_as_base(b, u));
        if ours_unchanged {
            out.extend(t.iter().cloned());
        } else if theirs_unchanged || a == t {
            out.extend(a.iter().cloned());
        } else if let Some(merged) = merge_unit_runs(o, a, t, theirs_newer) {
            out.extend(merged);
        } else {
            // 真撞上了：两个版本都留下，较早的在前；较晚的那边和较早那边一样的块不重复。
            clashes += 1;
            let (first, second) = if theirs_newer { (a, t) } else { (t, a) };
            out.extend(first.iter().cloned());
            out.extend(second.iter().filter(|u| !first.contains(u)).cloned());
        }
    }

    let template = if theirs_newer { theirs } else { ours };
    let mut doc = template.as_object()?.clone();
    doc.insert("content".into(), Value::Array(rebuild(out)));
    Some(Merged {
        doc: Value::Object(doc),
        clashes,
    })
}

// ---------- 块 ----------

/// 合并的单位：顶层的一块，或顶层列表里的一项（列表本身记在 `list` 上，合完再按项拼回去）。
#[derive(Clone, Debug, PartialEq)]
struct Unit {
    node: Value,
    /// 列表项所在的列表（去掉 content 的那个节点）。
    list: Option<Value>,
    /// 按文字认块用的键：种类 + 去掉空白和记号的文字。
    key: String,
}

struct BaseUnit {
    key: String,
    unit: Option<Unit>,
}

const LISTS: [&str; 3] = ["bulletList", "orderedList", "taskList"];

fn doc_units(doc: &Value) -> Option<Vec<Unit>> {
    if doc.get("type")?.as_str()? != "doc" {
        return None;
    }
    let content = match doc.get("content") {
        Some(Value::Array(content)) => content.as_slice(),
        None | Some(Value::Null) => &[],
        Some(_) => return None,
    };
    let mut units = Vec::new();
    for node in content {
        let kind = node_type(node);
        match node.get("content") {
            Some(Value::Array(items)) if LISTS.contains(&kind) => {
                let mut wrapper = node.as_object().cloned().unwrap_or_default();
                wrapper.remove("content");
                let wrapper = Value::Object(wrapper);
                for item in items {
                    units.push(Unit {
                        node: item.clone(),
                        list: Some(wrapper.clone()),
                        key: format!("li:{}", normalize(&node_text(item))),
                    });
                }
            }
            _ => units.push(Unit {
                node: node.clone(),
                list: None,
                key: format!("{}:{}", block_kind(node), normalize(&node_text(node))),
            }),
        }
    }
    Some(units)
}

/// 合并后的块拼回文档：挨着的、属于同一种列表的项合成一个列表。
fn rebuild(units: Vec<Unit>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut open: Option<(Value, Vec<Value>)> = None;
    let close = |open: &mut Option<(Value, Vec<Value>)>, out: &mut Vec<Value>| {
        if let Some((wrapper, items)) = open.take() {
            let mut list = wrapper.as_object().cloned().unwrap_or_default();
            list.insert("content".into(), Value::Array(items));
            out.push(Value::Object(list));
        }
    };
    for unit in units {
        match unit.list {
            Some(wrapper) => match &mut open {
                Some((current, items)) if *current == wrapper => items.push(unit.node),
                _ => {
                    close(&mut open, &mut out);
                    open = Some((wrapper, vec![unit.node]));
                }
            },
            None => {
                close(&mut open, &mut out);
                out.push(unit.node);
            }
        }
    }
    close(&mut open, &mut out);
    out
}

fn node_type(node: &Value) -> &str {
    node.get("type").and_then(Value::as_str).unwrap_or("")
}

fn block_kind(node: &Value) -> String {
    match node_type(node) {
        "heading" => format!(
            "h{}",
            node.pointer("/attrs/level")
                .and_then(Value::as_i64)
                .unwrap_or(1)
        ),
        "paragraph" => "p".into(),
        "blockquote" => "q".into(),
        "codeBlock" => "c".into(),
        "image" => "img".into(),
        "table" => "t".into(),
        "horizontalRule" => "hr".into(),
        other => other.into(),
    }
}

/// 一个节点里人能读到的字：正文、时间戳的标签、公式的 LaTeX、图片的地址。
fn node_text(node: &Value) -> String {
    let mut out = String::new();
    collect_text(node, &mut out);
    out
}

fn collect_text(node: &Value, out: &mut String) {
    let attr = |name: &str| {
        node.pointer(&format!("/attrs/{name}"))
            .and_then(Value::as_str)
    };
    match node_type(node) {
        "text" => out.push_str(node.get("text").and_then(Value::as_str).unwrap_or("")),
        "timestamp" => out.push_str(attr("label").unwrap_or("")),
        "math" => out.push_str(attr("latex").unwrap_or("")),
        "noteLink" => out.push_str(attr("label").unwrap_or("")),
        "image" => out.push_str(attr("src").unwrap_or("")),
        _ => {}
    }
    if let Some(Value::Array(children)) = node.get("content") {
        for child in children {
            collect_text(child, out);
        }
    }
}

/// 去掉空白和 Markdown / 时间戳的记号，只留能比的字。编辑器文档和 Markdown 两边同一个规矩。
fn normalize(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_whitespace() && !"*_#>`[]()$▶|~!-+:\\".contains(*c))
        .collect()
}

// ---------- Markdown 底 ----------

/// AI 写的 Markdown 切成和编辑器文档同样的块，只要每块的键。
fn markdown_keys(md: &str) -> Vec<String> {
    let lines: Vec<&str> = md.lines().collect();
    let mut keys: Vec<String> = Vec::new();
    let mut paragraph: Vec<&str> = Vec::new();
    // 最后一块是列表项时，缩进的行接在它后面（嵌套列表、续行都在同一项里）。
    let mut in_item = false;
    let flush = |paragraph: &mut Vec<&str>, keys: &mut Vec<String>| {
        if !paragraph.is_empty() {
            keys.push(format!("p:{}", md_text(&paragraph.join(""))));
            paragraph.clear();
        }
    };
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim();
        if trimmed.is_empty() {
            flush(&mut paragraph, &mut keys);
            i += 1;
            continue;
        }
        let indented = line.starts_with("  ") || line.starts_with('\t');
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            flush(&mut paragraph, &mut keys);
            let fence = &trimmed[..3];
            let mut body = String::new();
            i += 1;
            while i < lines.len() && !lines[i].trim().starts_with(fence) {
                body.push_str(lines[i]);
                i += 1;
            }
            keys.push(format!("c:{}", normalize(&body)));
            in_item = false;
            i += 1;
            continue;
        }
        if trimmed.starts_with("$$") {
            flush(&mut paragraph, &mut keys);
            let mut body = trimmed.to_string();
            while !(body.len() > 2 && body.ends_with("$$")) && i + 1 < lines.len() {
                i += 1;
                body.push_str(lines[i].trim());
            }
            keys.push(format!("p:{}", md_text(&body)));
            in_item = false;
            i += 1;
            continue;
        }
        if let Some(level) = heading_level(trimmed) {
            flush(&mut paragraph, &mut keys);
            keys.push(format!("h{level}:{}", md_text(&trimmed[level..])));
            in_item = false;
            i += 1;
            continue;
        }
        if is_rule(trimmed) {
            flush(&mut paragraph, &mut keys);
            keys.push("hr:".into());
            in_item = false;
            i += 1;
            continue;
        }
        if let Some(src) = lone_image(trimmed) {
            flush(&mut paragraph, &mut keys);
            keys.push(format!("img:{}", normalize(src)));
            in_item = false;
            i += 1;
            continue;
        }
        if let Some(text) = list_item(trimmed) {
            flush(&mut paragraph, &mut keys);
            if indented && in_item {
                if let Some(last) = keys.last_mut() {
                    last.push_str(&md_text(text));
                }
            } else {
                keys.push(format!("li:{}", md_text(text)));
                in_item = true;
            }
            i += 1;
            continue;
        }
        if indented && in_item && paragraph.is_empty() {
            if let Some(last) = keys.last_mut() {
                last.push_str(&md_text(trimmed));
            }
            i += 1;
            continue;
        }
        if trimmed.starts_with('>') || trimmed.starts_with('|') {
            flush(&mut paragraph, &mut keys);
            let marker = &trimmed[..1];
            let (kind, mut body) = (if marker == ">" { "q" } else { "t" }, String::new());
            while i < lines.len() && lines[i].trim().starts_with(marker) {
                body.push_str(lines[i].trim());
                i += 1;
            }
            keys.push(format!("{kind}:{}", md_text(&body)));
            in_item = false;
            continue;
        }
        in_item = false;
        paragraph.push(trimmed);
        i += 1;
    }
    flush(&mut paragraph, &mut keys);
    keys
}

/// Markdown 行内的字：链接只留文字（`[字](地址)` → `字`），再按同一规矩去记号。
fn md_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("](") {
        out.push_str(&rest[..at]);
        match rest[at..].find(')') {
            Some(close) => rest = &rest[at + close + 1..],
            None => {
                rest = &rest[at..];
                break;
            }
        }
    }
    out.push_str(rest);
    normalize(&out)
}

fn heading_level(line: &str) -> Option<usize> {
    let level = line.chars().take_while(|c| *c == '#').count();
    ((1..=6).contains(&level) && line[level..].starts_with(' ')).then_some(level)
}

fn is_rule(line: &str) -> bool {
    let compact: String = line.chars().filter(|c| !c.is_whitespace()).collect();
    compact.len() >= 3
        && ['-', '*', '_']
            .iter()
            .any(|mark| compact.chars().all(|c| c == *mark))
}

fn lone_image(line: &str) -> Option<&str> {
    let rest = line.strip_prefix("![")?;
    let close = rest.find("](")?;
    let src = rest[close + 2..].strip_suffix(')')?;
    Some(src.split_whitespace().next().unwrap_or(src))
}

/// 列表项去掉记号（`- ` `* ` `+ ` `1. ` `1) `，任务项再去 `[ ] ` / `[x] `）后的正文。
fn list_item(line: &str) -> Option<&str> {
    let rest = if let Some(rest) = line
        .strip_prefix("- ")
        .or_else(|| line.strip_prefix("* "))
        .or_else(|| line.strip_prefix("+ "))
    {
        rest
    } else {
        let digits = line.chars().take_while(char::is_ascii_digit).count();
        if digits == 0 {
            return None;
        }
        line[digits..]
            .strip_prefix(". ")
            .or_else(|| line[digits..].strip_prefix(") "))?
    };
    for task in ["[ ] ", "[x] ", "[X] "] {
        if let Some(text) = rest.strip_prefix(task) {
            return Some(text);
        }
    }
    Some(rest)
}

// ---------- 往里合 ----------

/// 两边都改了、块数又一样的一段：逐块往里合，有一块合不了就整段算撞上。
fn merge_unit_runs(
    o: &[BaseUnit],
    a: &[Unit],
    t: &[Unit],
    theirs_newer: bool,
) -> Option<Vec<Unit>> {
    if o.len() != a.len() || o.len() != t.len() {
        return None;
    }
    o.iter()
        .zip(a.iter().zip(t))
        .map(|(o, (a, t))| {
            let base = o.unit.as_ref()?;
            let node = merge_node(&base.node, &a.node, &t.node, theirs_newer)?;
            let list = pick3(&base.list, &a.list, &t.list, theirs_newer).clone();
            let key = if node == a.node {
                a.key.clone()
            } else {
                t.key.clone()
            };
            Some(Unit { node, list, key })
        })
        .collect()
}

/// 三方取一个值：只有一边改了用那边，两边改成一样的也行，两边改得不一样取较晚的。
fn pick3<'v, T: PartialEq>(o: &'v T, a: &'v T, t: &'v T, theirs_newer: bool) -> &'v T {
    if a == o || (a != t && theirs_newer && t != o) {
        t
    } else {
        a
    }
}

/// 同一个节点两边都改了：属性逐个取，子节点逐个往里合；合不了返回 `None`。
fn merge_node(o: &Value, a: &Value, t: &Value, theirs_newer: bool) -> Option<Value> {
    if a == o {
        return Some(t.clone());
    }
    if t == o || a == t {
        return Some(a.clone());
    }
    let (o_map, a_map, t_map) = (o.as_object()?, a.as_object()?, t.as_object()?);
    if node_type(o) != node_type(a) || node_type(o) != node_type(t) {
        return None;
    }
    let mut merged = Map::new();
    let keys = a_map.keys().chain(t_map.keys()).chain(o_map.keys());
    for key in keys {
        if merged.contains_key(key) || key == "content" {
            continue;
        }
        let (ov, av, tv) = (o_map.get(key), a_map.get(key), t_map.get(key));
        if let Some(value) = pick3(&ov, &av, &tv, theirs_newer) {
            merged.insert(key.clone(), (*value).clone());
        }
    }
    let empty: Vec<Value> = Vec::new();
    fn children<'m>(map: &'m Map<String, Value>, empty: &'m Vec<Value>) -> Option<&'m Vec<Value>> {
        match map.get("content") {
            Some(Value::Array(children)) => Some(children),
            None => Some(empty),
            Some(_) => None,
        }
    }
    let (oc, ac, tc) = (
        children(o_map, &empty)?,
        children(a_map, &empty)?,
        children(t_map, &empty)?,
    );
    let content = if [oc, ac, tc].iter().all(|c| c.iter().all(is_inline)) {
        merge_inline(oc, ac, tc)?
    } else {
        merge_blocks(oc, ac, tc, theirs_newer)?
    };
    if !content.is_empty() || a_map.contains_key("content") || t_map.contains_key("content") {
        merged.insert("content".into(), Value::Array(content));
    }
    Some(Value::Object(merged))
}

/// 容器里的子块（列表项里的段落和嵌套列表、引用里的段落……）三方合；撞上就 `None`。
fn merge_blocks(o: &[Value], a: &[Value], t: &[Value], theirs_newer: bool) -> Option<Vec<Value>> {
    let to_a = matches(o.len(), a.len(), |i, j| o[i] == a[j]);
    let to_t = matches(o.len(), t.len(), |i, j| o[i] == t[j]);
    let mut out = Vec::new();
    for chunk in diff3(o.len(), a.len(), t.len(), &to_a, &to_t) {
        let (oc, ac, tc) = (&o[chunk.base], &a[chunk.ours], &t[chunk.theirs]);
        if chunk.stable || oc == ac {
            out.extend(tc.iter().cloned());
        } else if oc == tc || ac == tc {
            out.extend(ac.iter().cloned());
        } else if oc.len() == ac.len() && oc.len() == tc.len() {
            for ((o, a), t) in oc.iter().zip(ac).zip(tc) {
                out.push(merge_node(o, a, t, theirs_newer)?);
            }
        } else {
            return None;
        }
    }
    Some(out)
}

/// 行内的一个单位：一个字（带它的格式）或一个不可拆的行内节点（时间戳、公式、换行）。
#[derive(Clone, PartialEq)]
enum Atom {
    Char(char, Value),
    Node(Value),
}

fn is_inline(node: &Value) -> bool {
    matches!(
        node_type(node),
        "text" | "timestamp" | "math" | "noteLink" | "hardBreak" | "mention"
    )
}

fn atoms(content: &[Value]) -> Vec<Atom> {
    let mut out = Vec::new();
    for node in content {
        if node_type(node) == "text" {
            let marks = node.get("marks").cloned().unwrap_or(Value::Null);
            let text = node.get("text").and_then(Value::as_str).unwrap_or("");
            out.extend(text.chars().map(|c| Atom::Char(c, marks.clone())));
        } else {
            out.push(Atom::Node(node.clone()));
        }
    }
    out
}

/// 一段话两边都改了：逐字三方合，两边改的地方不重叠就都留下；撞上就 `None`。
fn merge_inline(o: &[Value], a: &[Value], t: &[Value]) -> Option<Vec<Value>> {
    let (o, a, t) = (atoms(o), atoms(a), atoms(t));
    let to_a = matches(o.len(), a.len(), |i, j| o[i] == a[j]);
    let to_t = matches(o.len(), t.len(), |i, j| o[i] == t[j]);
    let mut out: Vec<Atom> = Vec::new();
    for chunk in diff3(o.len(), a.len(), t.len(), &to_a, &to_t) {
        let (oc, ac, tc) = (&o[chunk.base], &a[chunk.ours], &t[chunk.theirs]);
        if chunk.stable || oc == ac {
            out.extend(tc.iter().cloned());
        } else if oc == tc || ac == tc {
            out.extend(ac.iter().cloned());
        } else {
            return None;
        }
    }
    let mut nodes: Vec<Value> = Vec::new();
    let mut run = String::new();
    let mut run_marks = Value::Null;
    let push_run = |run: &mut String, marks: &Value, nodes: &mut Vec<Value>| {
        if run.is_empty() {
            return;
        }
        let mut text = Map::new();
        text.insert("type".into(), Value::String("text".into()));
        text.insert("text".into(), Value::String(std::mem::take(run)));
        if !marks.is_null() {
            text.insert("marks".into(), marks.clone());
        }
        nodes.push(Value::Object(text));
    };
    for atom in out {
        match atom {
            Atom::Char(c, marks) => {
                if marks != run_marks {
                    push_run(&mut run, &run_marks, &mut nodes);
                    run_marks = marks;
                }
                run.push(c);
            }
            Atom::Node(node) => {
                push_run(&mut run, &run_marks, &mut nodes);
                nodes.push(node);
            }
        }
    }
    push_run(&mut run, &run_marks, &mut nodes);
    Some(nodes)
}

// ---------- diff3 ----------

struct Chunk {
    /// 三边一致的一段（否则是至少一边改过的一段）。
    stable: bool,
    base: std::ops::Range<usize>,
    ours: std::ops::Range<usize>,
    theirs: std::ops::Range<usize>,
}

/// 底的每一项在另一边对上的位置（最长公共子序列）。先剥掉两头相同的部分，
/// 中间太大就不算了（中间整段当改过）。
fn matches(n: usize, m: usize, eq: impl Fn(usize, usize) -> bool) -> Vec<Option<usize>> {
    let mut out = vec![None; n];
    let mut head = 0;
    while head < n && head < m && eq(head, head) {
        out[head] = Some(head);
        head += 1;
    }
    let mut tail = 0;
    while tail < n - head && tail < m - head && eq(n - 1 - tail, m - 1 - tail) {
        out[n - 1 - tail] = Some(m - 1 - tail);
        tail += 1;
    }
    let (rows, cols) = (n - head - tail, m - head - tail);
    if rows == 0 || cols == 0 || rows.saturating_mul(cols) > MAX_LCS_CELLS {
        return out;
    }
    // lengths[i][j]：底从 head+i、另一边从 head+j 往后的最长公共子序列长度。
    let width = cols + 1;
    let mut lengths = vec![0u32; (rows + 1) * width];
    for i in (0..rows).rev() {
        for j in (0..cols).rev() {
            lengths[i * width + j] = if eq(head + i, head + j) {
                lengths[(i + 1) * width + j + 1] + 1
            } else {
                lengths[(i + 1) * width + j].max(lengths[i * width + j + 1])
            };
        }
    }
    let (mut i, mut j) = (0, 0);
    while i < rows && j < cols {
        if eq(head + i, head + j) && lengths[i * width + j] == lengths[(i + 1) * width + j + 1] + 1
        {
            out[head + i] = Some(head + j);
            i += 1;
            j += 1;
        } else if lengths[(i + 1) * width + j] >= lengths[i * width + j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    out
}

/// 按两边各自和底对上的位置切段：三边同步对上的是稳定段，夹在中间的是改过的段。
fn diff3(
    nb: usize,
    na: usize,
    nt: usize,
    to_ours: &[Option<usize>],
    to_theirs: &[Option<usize>],
) -> Vec<Chunk> {
    let mut chunks = Vec::new();
    let (mut b, mut a, mut t) = (0, 0, 0);
    loop {
        let mut run = 0;
        while b + run < nb
            && to_ours[b + run] == Some(a + run)
            && to_theirs[b + run] == Some(t + run)
        {
            run += 1;
        }
        if run > 0 {
            chunks.push(Chunk {
                stable: true,
                base: b..b + run,
                ours: a..a + run,
                theirs: t..t + run,
            });
            (b, a, t) = (b + run, a + run, t + run);
            continue;
        }
        let next = (b..nb).find_map(|j| Some((j, to_ours[j]?, to_theirs[j]?)));
        match next {
            Some((j, ja, jt)) => {
                chunks.push(Chunk {
                    stable: false,
                    base: b..j,
                    ours: a..ja,
                    theirs: t..jt,
                });
                (b, a, t) = (j, ja, jt);
            }
            None => {
                if b < nb || a < na || t < nt {
                    chunks.push(Chunk {
                        stable: false,
                        base: b..nb,
                        ours: a..na,
                        theirs: t..nt,
                    });
                }
                return chunks;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn p(text: &str) -> Value {
        json!({"type": "paragraph", "content": [{"type": "text", "text": text}]})
    }
    fn h(level: i64, text: &str) -> Value {
        json!({"type": "heading", "attrs": {"level": level}, "content": [{"type": "text", "text": text}]})
    }
    fn li(text: &str) -> Value {
        json!({"type": "listItem", "content": [p(text)]})
    }
    fn bullets(items: &[&str]) -> Value {
        json!({"type": "bulletList", "content": items.iter().map(|t| li(t)).collect::<Vec<_>>()})
    }
    fn doc(blocks: Vec<Value>) -> Value {
        json!({"type": "doc", "content": blocks})
    }
    fn texts(doc: &Value) -> Vec<String> {
        doc["content"]
            .as_array()
            .unwrap()
            .iter()
            .map(node_text)
            .collect()
    }
    fn both_ways(base: &Base, ours: &Value, theirs: &Value) -> Merged {
        // 同一对改动在两台设备上各合一次：A 看来对端是 B，B 看来对端是 A，结果必须一样。
        let here = merge_docs(base, ours, theirs, true).unwrap();
        let there = merge_docs(base, theirs, ours, false).unwrap();
        assert_eq!(here.doc, there.doc, "两台设备合出来的不一样");
        assert_eq!(here.clashes, there.clashes);
        here
    }

    #[test]
    fn edits_to_different_blocks_both_survive() {
        let base = doc(vec![
            h(2, "梯度下降"),
            p("沿负梯度走。"),
            p("学习率要合适。"),
        ]);
        let ours = doc(vec![
            h(2, "梯度下降"),
            p("沿负梯度方向走一小步。"),
            p("学习率要合适。"),
        ]);
        let theirs = doc(vec![
            h(2, "梯度下降"),
            p("沿负梯度走。"),
            p("学习率要合适。"),
            p("第 5 讲会讲衰减。"),
        ]);
        let merged = both_ways(&Base::Doc(base), &ours, &theirs);
        assert_eq!(merged.clashes, 0);
        assert_eq!(
            texts(&merged.doc),
            [
                "梯度下降",
                "沿负梯度方向走一小步。",
                "学习率要合适。",
                "第 5 讲会讲衰减。"
            ]
        );
    }

    #[test]
    fn edits_inside_the_same_paragraph_merge_character_by_character() {
        let base = doc(vec![p("学习率太大会震荡。")]);
        let ours = doc(vec![p("学习率太大会来回震荡。")]);
        let theirs = doc(vec![p("学习率过大会震荡，甚至发散。")]);
        let merged = both_ways(&Base::Doc(base), &ours, &theirs);
        assert_eq!(merged.clashes, 0);
        assert_eq!(texts(&merged.doc), ["学习率过大会来回震荡，甚至发散。"]);
    }

    #[test]
    fn different_list_items_merge_and_the_list_stays_one_list() {
        let base = doc(vec![bullets(&["太大：震荡", "太小：很慢"])]);
        let ours = doc(vec![bullets(&["太大：来回震荡", "太小：很慢"])]);
        let theirs = doc(vec![bullets(&["太大：震荡", "太小：很慢", "实践：用衰减"])]);
        let merged = both_ways(&Base::Doc(base), &ours, &theirs);
        assert_eq!(merged.clashes, 0);
        let content = merged.doc["content"].as_array().unwrap();
        assert_eq!(content.len(), 1, "还是一个列表");
        let items: Vec<String> = content[0]["content"]
            .as_array()
            .unwrap()
            .iter()
            .map(node_text)
            .collect();
        assert_eq!(items, ["太大：来回震荡", "太小：很慢", "实践：用衰减"]);
    }

    #[test]
    fn a_real_clash_keeps_both_versions_older_first() {
        let base = doc(vec![p("开头。"), p("学习率太大会震荡。")]);
        let ours = doc(vec![p("开头。"), p("学习率太大会发散。")]);
        let theirs = doc(vec![p("开头。"), p("学习率太大会跳。")]);
        // theirs 更晚：ours 的版本在前。
        let merged = both_ways(&Base::Doc(base), &ours, &theirs);
        assert_eq!(merged.clashes, 1);
        assert_eq!(
            texts(&merged.doc),
            ["开头。", "学习率太大会发散。", "学习率太大会跳。"]
        );
    }

    #[test]
    fn deleting_a_block_the_other_side_edited_keeps_the_edit() {
        let base = doc(vec![p("一。"), p("二。"), p("三。")]);
        let ours = doc(vec![p("一。"), p("三。")]);
        let theirs = doc(vec![p("一。"), p("二，补一句。"), p("三。")]);
        let merged = both_ways(&Base::Doc(base), &ours, &theirs);
        assert_eq!(texts(&merged.doc), ["一。", "二，补一句。", "三。"]);
    }

    #[test]
    fn a_deletion_on_one_side_only_is_kept() {
        let base = doc(vec![p("一。"), p("二。"), p("三。")]);
        let ours = doc(vec![p("一。"), p("三。")]);
        let theirs = doc(vec![p("一。"), p("二。"), p("三。"), p("四。")]);
        let merged = both_ways(&Base::Doc(base), &ours, &theirs);
        assert_eq!(texts(&merged.doc), ["一。", "三。", "四。"]);
    }

    #[test]
    fn formatting_and_inline_nodes_survive_a_character_merge() {
        let base = doc(vec![json!({"type": "paragraph", "content": [
            {"type": "text", "text": "沿"},
            {"type": "text", "text": "负梯度", "marks": [{"type": "bold"}]},
            {"type": "text", "text": "走。"},
            {"type": "timestamp", "attrs": {"ms": 135000, "label": "02:15"}}
        ]})]);
        let ours = doc(vec![json!({"type": "paragraph", "content": [
            {"type": "text", "text": "先沿"},
            {"type": "text", "text": "负梯度", "marks": [{"type": "bold"}]},
            {"type": "text", "text": "走。"},
            {"type": "timestamp", "attrs": {"ms": 135000, "label": "02:15"}}
        ]})]);
        let theirs = doc(vec![json!({"type": "paragraph", "content": [
            {"type": "text", "text": "沿"},
            {"type": "text", "text": "负梯度", "marks": [{"type": "bold"}]},
            {"type": "text", "text": "走一小步。"},
            {"type": "timestamp", "attrs": {"ms": 135000, "label": "02:15"}}
        ]})]);
        let merged = both_ways(&Base::Doc(base), &ours, &theirs);
        assert_eq!(
            merged.doc["content"][0]["content"],
            json!([
                {"type": "text", "text": "先沿"},
                {"type": "text", "text": "负梯度", "marks": [{"type": "bold"}]},
                {"type": "text", "text": "走一小步。"},
                {"type": "timestamp", "attrs": {"ms": 135000, "label": "02:15"}}
            ])
        );
    }

    #[test]
    fn a_note_link_is_one_character_in_a_paragraph_merge() {
        let link = json!({"type": "noteLink", "attrs": {"kind": "video", "id": "v3", "label": "03 梯度下降"}});
        let para = |before: &str, after: &str| {
            doc(vec![json!({"type": "paragraph", "content": [
                {"type": "text", "text": before}, link.clone(), {"type": "text", "text": after}
            ]})])
        };
        let merged = both_ways(
            &Base::Doc(para("见", "。")),
            &para("详见", "。"),
            &para("见", "的后半段。"),
        );
        assert_eq!(merged.clashes, 0);
        assert_eq!(
            merged.doc["content"][0]["content"],
            json!([{"type": "text", "text": "详见"}, link, {"type": "text", "text": "的后半段。"}])
        );
    }

    #[test]
    fn an_ai_markdown_base_is_matched_by_its_words() {
        let md = "## 梯度下降\n\n沿**负梯度**走。[02:15]\n\n- 太大：震荡\n- 太小：很慢\n  - 子项\n\n> 一句话";
        assert_eq!(
            markdown_keys(md),
            [
                "h2:梯度下降",
                "p:沿负梯度走。0215",
                "li:太大：震荡",
                "li:太小：很慢子项",
                "q:一句话"
            ]
        );
        let stamp = json!({"type": "timestamp", "attrs": {"ms": 135000, "label": "02:15"}});
        let opening = json!({"type": "paragraph", "content": [
            {"type": "text", "text": "沿"},
            {"type": "text", "text": "负梯度", "marks": [{"type": "bold"}]},
            {"type": "text", "text": "走。"},
            stamp
        ]});
        let nested = json!({"type": "listItem", "content": [p("太小：很慢"), bullets(&["子项"])]});
        let list =
            |first: &str| json!({"type": "bulletList", "content": [li(first), nested.clone()]});
        let quote = json!({"type": "blockquote", "content": [p("一句话")]});
        let ours = doc(vec![
            h(2, "梯度下降"),
            opening.clone(),
            list("太大：来回震荡"),
            quote.clone(),
        ]);
        let theirs = doc(vec![
            h(2, "梯度下降"),
            opening,
            list("太大：震荡"),
            quote,
            p("自己补的一段。"),
        ]);
        let merged = both_ways(&Base::Markdown(md.into()), &ours, &theirs);
        assert_eq!(merged.clashes, 0);
        let all: Vec<String> = texts(&merged.doc);
        assert_eq!(all.len(), 5);
        assert!(all[2].starts_with("太大：来回震荡"), "{all:?}");
        assert_eq!(all[4], "自己补的一段。");
    }

    #[test]
    fn not_a_document_is_left_to_last_writer_wins() {
        let base = Base::Doc(doc(vec![p("一。")]));
        assert!(merge_docs(&base, &json!({"type": "paragraph"}), &doc(vec![]), true).is_none());
    }
}
