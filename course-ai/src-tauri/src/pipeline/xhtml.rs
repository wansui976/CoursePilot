//! 把 XHTML 读成一棵小树，给电子书（`epub.rs`）用。
//!
//! 按 XML 读，但不要求写得完全对：没关的 `<br>`、对不上的结束标签、`&nbsp;` 这类 HTML 实体、
//! 裸着的 `&` 和 `<` 都认，读不懂的地方跳过一个字接着读，不让一处坏标记丢掉半章。

use quick_xml::events::{BytesRef, BytesStart, Event};
use std::borrow::Cow;

/// 嵌套再深就不往下建了：正常的书十几层，几百层的是坏文件。
const MAX_DEPTH: usize = 200;
/// 一份文件里最多跳过这么多处读不懂的地方。
const MAX_RECOVERIES: usize = 500;

/// HTML 里不用关的标签：按 XML 读时会把后面整章都当成它的孩子。
const VOID: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track",
    "wbr",
];

#[derive(Debug, Clone, PartialEq)]
pub enum Node {
    Element(Element),
    Text(String),
}

/// 标签名、属性名都只留本地名（`epub:type` 记成 `type`、`m:mfrac` 记成 `mfrac`），标签名小写。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Element {
    pub name: String,
    pub attrs: Vec<(String, String)>,
    pub children: Vec<Node>,
}

impl Element {
    pub fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    /// 空格隔开的属性（`class`、`epub:type`、`properties`）里有没有这一个词。
    pub fn has_word(&self, attr: &str, word: &str) -> bool {
        self.attr(attr).is_some_and(|value| {
            value
                .split_whitespace()
                .any(|one| one.eq_ignore_ascii_case(word))
        })
    }

    pub fn elements(&self) -> impl Iterator<Item = &Element> {
        self.children.iter().filter_map(|child| match child {
            Node::Element(element) => Some(element),
            Node::Text(_) => None,
        })
    }

    pub fn child(&self, name: &str) -> Option<&Element> {
        self.elements().find(|element| element.name == name)
    }

    /// 从自己起按先后找第一个叫这个名字的。
    pub fn find(&self, name: &str) -> Option<&Element> {
        self.find_by(&|element| element.name == name)
    }

    pub fn find_by(&self, wanted: &dyn Fn(&Element) -> bool) -> Option<&Element> {
        if wanted(self) {
            return Some(self);
        }
        self.elements().find_map(|element| element.find_by(wanted))
    }

    /// 里面所有的字，照先后接起来。
    pub fn text(&self) -> String {
        let mut out = String::new();
        self.push_text(&mut out);
        out
    }

    fn push_text(&self, out: &mut String) {
        for child in &self.children {
            match child {
                Node::Text(text) => out.push_str(text),
                Node::Element(element) => element.push_text(out),
            }
        }
    }
}

/// 读成一棵树；根是个没有名字的元素，装着文件里最外层的几个。
pub fn parse(source: &str) -> Element {
    let source = escape_bare_less_than(source);
    let mut stack = vec![Element::default()];
    let mut rest = source.as_ref();
    for _ in 0..=MAX_RECOVERIES {
        let Some(skip) = read(rest, &mut stack) else {
            break;
        };
        // 出错的地方跳过一个字，从后面接着读。
        let next = rest[skip..]
            .chars()
            .next()
            .map_or(rest.len(), |c| skip + c.len_utf8());
        rest = &rest[next..];
    }
    while stack.len() > 1 {
        close(&mut stack);
    }
    stack.pop().unwrap_or_default()
}

/// 正文里裸着的 `<`（`a < b`）后面跟的不是标签名：换成实体，不然会把后面一截当成标签吃掉。
fn escape_bare_less_than(source: &str) -> Cow<'_, str> {
    let opens = |rest: &str| {
        rest.starts_with(|c: char| c.is_ascii_alphabetic() || matches!(c, '/' | '!' | '?' | '_'))
    };
    if source.split('<').skip(1).all(opens) {
        return Cow::Borrowed(source);
    }
    let mut out = String::with_capacity(source.len() + 16);
    for (index, piece) in source.split('<').enumerate() {
        if index > 0 {
            out.push_str(if opens(piece) { "<" } else { "&lt;" });
        }
        out.push_str(piece);
    }
    Cow::Owned(out)
}

/// 一直读到头返回 None；读不懂时返回卡在哪儿（字节位置）。
fn read(source: &str, stack: &mut Vec<Element>) -> Option<usize> {
    let mut reader = quick_xml::Reader::from_str(source);
    let config = reader.config_mut();
    config.check_end_names = false;
    config.allow_unmatched_ends = true;
    config.allow_dangling_amp = true;
    // 太深的那几层不建，但结束标签要照数对上。
    let mut ignored = 0usize;
    loop {
        match reader.read_event() {
            Ok(Event::Eof) => return None,
            Err(_) => {
                let at = usize::try_from(reader.error_position()).unwrap_or(source.len());
                return (at < source.len() && source.is_char_boundary(at)).then_some(at);
            }
            Ok(Event::Start(tag)) => {
                let element = element(&tag);
                if VOID.contains(&element.name.as_str()) {
                    add(stack, Node::Element(element));
                } else if stack.len() >= MAX_DEPTH {
                    ignored += 1;
                } else {
                    stack.push(element);
                }
            }
            Ok(Event::Empty(tag)) => add(stack, Node::Element(element(&tag))),
            Ok(Event::End(tag)) => {
                if ignored > 0 {
                    ignored -= 1;
                    continue;
                }
                let name = local_name(tag.local_name().as_ref());
                // 对不上的结束标签：外层有同名的就一路关到它，没有就当没看见。
                if let Some(at) = stack.iter().rposition(|open| open.name == name) {
                    while stack.len() > at.max(1) {
                        close(stack);
                    }
                }
            }
            Ok(Event::Text(text)) => {
                push_text(stack, &text.xml_content().unwrap_or_default());
            }
            Ok(Event::CData(data)) => {
                push_text(stack, &String::from_utf8_lossy(&data.into_inner()));
            }
            Ok(Event::GeneralRef(reference)) => push_text(stack, &entity(&reference)),
            Ok(_) => {}
        }
    }
}

fn local_name(name: &[u8]) -> String {
    String::from_utf8_lossy(name).to_ascii_lowercase()
}

fn element(tag: &BytesStart<'_>) -> Element {
    Element {
        name: local_name(tag.local_name().as_ref()),
        attrs: tag
            .html_attributes()
            .with_checks(false)
            .flatten()
            .map(|attr| {
                let value = attr
                    .unescape_value_with(named_entity)
                    .map(|value| value.into_owned())
                    .unwrap_or_else(|_| String::from_utf8_lossy(&attr.value).into_owned());
                (local_name(attr.key.local_name().as_ref()), value)
            })
            .collect(),
        children: Vec::new(),
    }
}

fn add(stack: &mut [Element], node: Node) {
    if let Some(open) = stack.last_mut() {
        open.children.push(node);
    }
}

fn close(stack: &mut Vec<Element>) {
    if let Some(done) = stack.pop() {
        add(stack, Node::Element(done));
    }
}

fn push_text(stack: &mut [Element], text: &str) {
    if text.is_empty() {
        return;
    }
    let Some(open) = stack.last_mut() else { return };
    match open.children.last_mut() {
        Some(Node::Text(last)) => last.push_str(text),
        _ => open.children.push(Node::Text(text.to_string())),
    }
}

fn entity(reference: &BytesRef<'_>) -> String {
    if let Ok(Some(c)) = reference.resolve_char_ref() {
        return c.to_string();
    }
    let Ok(name) = reference.decode() else {
        return String::new();
    };
    named_entity(&name).map_or_else(|| format!("&{name};"), str::to_string)
}

/// XML 自带的五个，加上书里常见的 HTML 实体。别的原样留着。
fn named_entity(name: &str) -> Option<&'static str> {
    Some(match name {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" | "ensp" | "emsp" | "thinsp" => " ",
        "shy" | "zwj" | "zwnj" | "lrm" | "rlm" => "",
        "mdash" => "—",
        "ndash" => "–",
        "hellip" => "…",
        "ldquo" => "“",
        "rdquo" => "”",
        "lsquo" => "‘",
        "rsquo" => "’",
        "laquo" => "«",
        "raquo" => "»",
        "middot" => "·",
        "bull" => "•",
        "copy" => "©",
        "reg" => "®",
        "trade" => "™",
        "deg" => "°",
        "sect" => "§",
        "para" => "¶",
        "times" => "×",
        "divide" => "÷",
        "plusmn" => "±",
        "minus" => "−",
        "frac12" => "½",
        "frac14" => "¼",
        "frac34" => "¾",
        "sup1" => "¹",
        "sup2" => "²",
        "sup3" => "³",
        "le" => "≤",
        "ge" => "≥",
        "ne" => "≠",
        "asymp" => "≈",
        "equiv" => "≡",
        "infin" => "∞",
        "sum" => "∑",
        "prod" => "∏",
        "int" => "∫",
        "radic" => "√",
        "part" => "∂",
        "nabla" => "∇",
        "isin" => "∈",
        "rarr" => "→",
        "larr" => "←",
        "harr" => "↔",
        "rArr" => "⇒",
        "hArr" => "⇔",
        "alpha" => "α",
        "beta" => "β",
        "gamma" => "γ",
        "delta" => "δ",
        "epsilon" => "ε",
        "theta" => "θ",
        "lambda" => "λ",
        "mu" => "μ",
        "pi" => "π",
        "rho" => "ρ",
        "sigma" => "σ",
        "phi" => "φ",
        "omega" => "ω",
        "Delta" => "Δ",
        "Sigma" => "Σ",
        "Omega" => "Ω",
        "eacute" => "é",
        "egrave" => "è",
        "agrave" => "à",
        "ccedil" => "ç",
        "auml" => "ä",
        "ouml" => "ö",
        "uuml" => "ü",
        "szlig" => "ß",
        "ntilde" => "ñ",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_names_attributes_and_entities() {
        let root = parse(
            r#"<?xml version="1.0"?><!DOCTYPE html><html xmlns:epub="x"><body>
               <p epub:type="bodymatter chapter" class="a b">A&nbsp;&amp;&#x4e2d;&foo;</p></body></html>"#,
        );
        let p = root.find("p").unwrap();
        assert!(p.has_word("type", "chapter"));
        assert!(!p.has_word("type", "chap"));
        assert_eq!(p.text(), "A &中&foo;");
    }

    #[test]
    fn sloppy_markup_keeps_the_rest_of_the_chapter() {
        let root = parse(
            "<body><p>第一行<br>第二行</p><img src=a.png><div><b>粗</div></i><p>A & B，若 a < b 则</p><p>最后一段</p></body>",
        );
        let body = root.find("body").unwrap();
        let text = body.text();
        for kept in ["第一行", "第二行", "粗", "A & B", "若 a < b 则", "最后一段"] {
            assert!(text.contains(kept), "{kept} 丢了：{text}");
        }
        assert_eq!(root.find("img").unwrap().attr("src"), Some("a.png"));
        assert!(root.find("br").unwrap().children.is_empty());
    }

    #[test]
    fn very_deep_nesting_does_not_blow_the_stack() {
        let source = format!(
            "{}底{}<p>后面</p>",
            "<div>".repeat(5_000),
            "</div>".repeat(5_000)
        );
        let text = parse(&source).text();
        assert!(text.contains("底") && text.contains("后面"));
    }
}
