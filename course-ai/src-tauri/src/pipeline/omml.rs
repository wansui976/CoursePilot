//! Word 公式（OMML，`<m:oMath>`）转成 LaTeX。
//!
//! Word 2007 起的公式编辑器把公式存成 OMML：分数、上下标、根号、求和积分、括号、矩阵……
//! 都是有结构的 XML，按结构写成 LaTeX 不用花模型的钱，也不会认错。原来这些地方只把
//! `<m:t>` 里的字拼在一起，`x^2/2` 读出来是「x22」。
//!
//! 只认常见的结构；不认识的元素把里面的内容原样接上，至少字不丢。老版公式编辑器 3.0、
//! MathType 存的是 OLE 对象加一张预览图，不是 OMML，这里管不到（那张图当插图处理）。

/// 公式里的一个元素：只记本地名、`m:val` 属性和文字。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct MathNode {
    pub name: String,
    pub val: Option<String>,
    pub text: String,
    pub children: Vec<MathNode>,
}

impl MathNode {
    pub fn new(name: &str, val: Option<String>) -> MathNode {
        MathNode {
            name: name.to_string(),
            val,
            ..MathNode::default()
        }
    }

    fn child(&self, name: &str) -> Option<&MathNode> {
        self.children.iter().find(|child| child.name == name)
    }

    fn children_named<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a MathNode> + 'a {
        self.children.iter().filter(move |child| child.name == name)
    }

    /// `xxxPr` 里某个属性元素的 `m:val`：`<m:naryPr><m:chr m:val="∑"/></m:naryPr>`。
    fn prop(&self, pr: &str, name: &str) -> Option<&str> {
        self.child(pr)?.child(name)?.val.as_deref()
    }

    /// 开关属性：`<m:degHide/>`、`<m:degHide m:val="1"/>` 算开，`m:val="0" / "off"` 算关。
    fn flag(&self, pr: &str, name: &str) -> bool {
        self.child(pr)
            .and_then(|pr| pr.child(name))
            .is_some_and(|node| !matches!(node.val.as_deref(), Some("0" | "off" | "false")))
    }
}

/// 一整个公式（`m:oMath`）写成 LaTeX，不带 `$`。
pub fn to_latex(math: &MathNode) -> String {
    tidy(&content(math))
}

/// 容器里所有子元素依次写出来（属性元素 `*Pr` 跳过）。
fn content(node: &MathNode) -> String {
    let mut out = String::new();
    for child in &node.children {
        let piece = element(child);
        if piece.is_empty() {
            continue;
        }
        // 命令后面紧跟字母要隔开：`\alpha` + `x` 不能写成 `\alphax`。
        if out.ends_with(|c: char| c.is_ascii_alphabetic())
            && command_tail(&out)
            && piece.starts_with(|c: char| c.is_ascii_alphabetic())
        {
            out.push(' ');
        }
        out.push_str(&piece);
    }
    out
}

/// 结尾是不是一个 `\命令` 的名字（而不是普通字母）。
fn command_tail(out: &str) -> bool {
    let letters = out
        .chars()
        .rev()
        .take_while(|c| c.is_ascii_alphabetic())
        .count();
    out.chars().rev().nth(letters) == Some('\\')
}

fn arg(node: Option<&MathNode>) -> String {
    node.map(content).unwrap_or_default()
}

fn braced(text: &str) -> String {
    format!("{{{text}}}")
}

fn element(node: &MathNode) -> String {
    match node.name.as_str() {
        name if name.ends_with("Pr") => String::new(),
        "r" => run(node),
        "t" => escape_text(&node.text),
        "f" => fraction(node),
        "sSup" => format!(
            "{}^{}",
            base(node.child("e")),
            braced(&arg(node.child("sup")))
        ),
        "sSub" => format!(
            "{}_{}",
            base(node.child("e")),
            braced(&arg(node.child("sub")))
        ),
        "sSubSup" => format!(
            "{}_{}^{}",
            base(node.child("e")),
            braced(&arg(node.child("sub"))),
            braced(&arg(node.child("sup")))
        ),
        "sPre" => format!(
            "{{}}_{}^{}{}",
            braced(&arg(node.child("sub"))),
            braced(&arg(node.child("sup"))),
            base(node.child("e"))
        ),
        "rad" => radical(node),
        "nary" => nary(node),
        "d" => delimiter(node),
        "func" => function(node),
        "limLow" => limit(node, true),
        "limUpp" => limit(node, false),
        "acc" => accent(node),
        "bar" => {
            let pos = node.prop("barPr", "pos").unwrap_or("bot");
            let command = if pos == "top" {
                "\\overline"
            } else {
                "\\underline"
            };
            format!("{command}{}", braced(&arg(node.child("e"))))
        }
        "groupChr" => group_char(node),
        "m" => matrix(node),
        "eqArr" => {
            let rows: Vec<String> = node.children_named("e").map(content).collect();
            format!("\\begin{{aligned}}{}\\end{{aligned}}", join_rows(&rows))
        }
        "borderBox" => format!("\\boxed{}", braced(&arg(node.child("e")))),
        // 其余容器（e、num、den、sub、sup、deg、lim、fName、box、phant、oMath……）：写里面的内容。
        _ => content(node),
    }
}

/// 上下标的底：单个字符或命令直接写，别的加花括号。
fn base(node: Option<&MathNode>) -> String {
    let text = arg(node).trim().to_string();
    let simple = text.chars().count() == 1
        || (text.starts_with('\\')
            && text[1..].chars().all(|c| c.is_ascii_alphabetic())
            && text.len() > 1);
    if simple || text.is_empty() {
        if text.is_empty() {
            "{}".into()
        } else {
            text
        }
    } else {
        braced(&text)
    }
}

fn run(node: &MathNode) -> String {
    let text: String = node
        .children_named("t")
        .map(|t| t.text.as_str())
        .collect::<Vec<_>>()
        .join("");
    if text.is_empty() {
        return String::new();
    }
    // 「普通文字」样式（m:nor）或带汉字的：当正文写进 \text{}。
    let normal = node.child("rPr").and_then(|pr| pr.child("nor")).is_some();
    if normal || text.chars().any(is_cjk) {
        return format!("\\text{{{}}}", escape_in_text(&text));
    }
    let trimmed = text.trim();
    if let Some(command) = function_command(trimmed) {
        return command.to_string();
    }
    if let Some(styled) = letter_style(node, trimmed) {
        return styled;
    }
    escape_text(&text)
}

fn fraction(node: &MathNode) -> String {
    let num = arg(node.child("num"));
    let den = arg(node.child("den"));
    match node.prop("fPr", "type") {
        Some("lin") => format!("{}/{}", base_text(&num), base_text(&den)),
        Some("noBar") => format!(
            "\\genfrac{{}}{{}}{{0pt}}{{}}{}{}",
            braced(&num),
            braced(&den)
        ),
        Some("skw") => format!("{{}}^{}/_{}", braced(&num), braced(&den)),
        _ => format!("\\frac{}{}", braced(&num), braced(&den)),
    }
}

/// 行内分数 `a/b` 的两边：不止一个字就加括号，免得 `x+1/2` 的意思变了。
fn base_text(text: &str) -> String {
    if text.chars().count() <= 1 || text.starts_with('\\') && !text.contains(' ') {
        text.to_string()
    } else {
        format!("({text})")
    }
}

fn radical(node: &MathNode) -> String {
    let body = braced(&arg(node.child("e")));
    let degree = arg(node.child("deg"));
    if node.flag("radPr", "degHide") || degree.is_empty() {
        format!("\\sqrt{body}")
    } else {
        format!("\\sqrt[{degree}]{body}")
    }
}

/// 求和、积分这类带上下限的大运算符。
fn big_operator(chr: &str) -> Option<&'static str> {
    Some(match chr {
        "∑" => "\\sum",
        "∏" => "\\prod",
        "∐" => "\\coprod",
        "∫" => "\\int",
        "∬" => "\\iint",
        "∭" => "\\iiint",
        "∮" => "\\oint",
        "⋃" => "\\bigcup",
        "⋂" => "\\bigcap",
        "⋁" => "\\bigvee",
        "⋀" => "\\bigwedge",
        "⨁" => "\\bigoplus",
        "⨂" => "\\bigotimes",
        _ => return None,
    })
}

pub(crate) fn is_big_operator(text: &str) -> bool {
    big_operator(text).is_some()
}

fn nary(node: &MathNode) -> String {
    let chr = node.prop("naryPr", "chr").unwrap_or("∫");
    let Some(op) = big_operator(chr) else {
        return format!("{}{}", escape_text(chr), arg(node.child("e")));
    };
    let mut out = op.to_string();
    let sub = arg(node.child("sub"));
    let sup = arg(node.child("sup"));
    if !node.flag("naryPr", "subHide") && !sub.is_empty() {
        out.push_str(&format!("_{}", braced(&sub)));
    }
    if !node.flag("naryPr", "supHide") && !sup.is_empty() {
        out.push_str(&format!("^{}", braced(&sup)));
    }
    let body = arg(node.child("e"));
    if !body.is_empty() {
        out.push(' ');
        out.push_str(&body);
    }
    out
}

fn delimiter_char(chr: &str, open: bool) -> String {
    match chr {
        "" => ".".into(),
        "{" => "\\{".into(),
        "}" => "\\}".into(),
        "‖" | "∥" => "\\|".into(),
        "⟨" | "〈" | "\u{2329}" => "\\langle".into(),
        "⟩" | "〉" | "\u{232A}" => "\\rangle".into(),
        "⌊" => "\\lfloor".into(),
        "⌋" => "\\rfloor".into(),
        "⌈" => "\\lceil".into(),
        "⌉" => "\\rceil".into(),
        "[" | "]" | "(" | ")" | "|" | "/" => chr.into(),
        _ => {
            if open {
                "(".into()
            } else {
                ")".into()
            }
        }
    }
}

fn delimiter(node: &MathNode) -> String {
    let begin = node.prop("dPr", "begChr").unwrap_or("(");
    let end = node.prop("dPr", "endChr").unwrap_or(")");
    let separator = node.prop("dPr", "sepChr").unwrap_or("|");
    let separator = if separator == "|" {
        "\\mid ".to_string()
    } else {
        escape_text(separator)
    };
    let parts: Vec<String> = node.children_named("e").map(content).collect();
    // 默认分隔符是竖线：一个 e 时用不上；多个 e 的多半是 (a, b) 这类，Word 里显示的也是逗号时
    // 会存 sepChr=","。
    let inner = parts.join(&separator);
    let open = delimiter_char(begin, true);
    let close = delimiter_char(end, false);
    let left = if open.starts_with('\\') && open.len() > 2 {
        format!("{open} ")
    } else {
        open
    };
    let right = if close.starts_with('\\') && close.len() > 2 {
        format!("{close} ")
    } else {
        close
    };
    format!("\\left{left}{inner}\\right{}", right.trim_end())
}

fn function(node: &MathNode) -> String {
    let name_node = node.child("fName");
    let name = arg(name_node);
    let body = arg(node.child("e"));
    let name = if name.starts_with('\\') || name.contains('_') || name.contains('^') {
        name
    } else if name.chars().all(|c| c.is_ascii_alphabetic()) && !name.is_empty() {
        format!("\\operatorname{{{name}}}")
    } else {
        name
    };
    if body.starts_with("\\left") || body.starts_with('{') {
        format!("{name}{body}")
    } else {
        format!("{name} {body}")
    }
}

fn limit(node: &MathNode, lower: bool) -> String {
    let body = arg(node.child("e"));
    let limit = arg(node.child("lim"));
    let is_operator = matches!(
        body.as_str(),
        "\\lim" | "\\max" | "\\min" | "\\sup" | "\\inf" | "\\limsup" | "\\liminf"
    );
    if is_operator {
        let mark = if lower { '_' } else { '^' };
        return format!("{body}{mark}{}", braced(&limit));
    }
    let command = if lower { "\\underset" } else { "\\overset" };
    format!("{command}{}{}", braced(&limit), braced(&body))
}

fn accent(node: &MathNode) -> String {
    let body = braced(&arg(node.child("e")));
    let command = match node.prop("accPr", "chr").unwrap_or("\u{0302}") {
        "\u{0302}" | "^" => "\\hat",
        "\u{0303}" | "~" => "\\tilde",
        "\u{0304}" | "\u{0305}" | "¯" => "\\bar",
        "\u{20D7}" | "\u{20D1}" | "→" => "\\vec",
        "\u{0307}" | "˙" => "\\dot",
        "\u{0308}" | "¨" => "\\ddot",
        "\u{030C}" | "ˇ" => "\\check",
        "\u{0306}" | "˘" => "\\breve",
        "\u{0301}" | "´" => "\\acute",
        "\u{0300}" | "`" => "\\grave",
        _ => "\\hat",
    };
    format!("{command}{body}")
}

fn group_char(node: &MathNode) -> String {
    let body = braced(&arg(node.child("e")));
    let chr = node.prop("groupChrPr", "chr").unwrap_or("⏟");
    let top = node.prop("groupChrPr", "pos") == Some("top");
    match chr {
        "⏟" => format!("\\underbrace{body}"),
        "⏞" => format!("\\overbrace{body}"),
        other => {
            let command = if top { "\\overset" } else { "\\underset" };
            format!("{command}{}{body}", braced(&escape_text(other)))
        }
    }
}

fn matrix(node: &MathNode) -> String {
    let rows: Vec<String> = node
        .children_named("mr")
        .map(|row| {
            row.children_named("e")
                .map(content)
                .collect::<Vec<_>>()
                .join("&")
        })
        .collect();
    format!("\\begin{{matrix}}{}\\end{{matrix}}", join_rows(&rows))
}

/// 行与行之间写 `\\\\`；下一行以 `[` 开头时垫个空组，不然 `\\\\[…]` 会当成行距。
fn join_rows(rows: &[String]) -> String {
    let mut out = String::new();
    for (index, row) in rows.iter().enumerate() {
        if index > 0 {
            out.push_str("\\\\");
            if row.trim_start().starts_with('[') {
                out.push_str("{}");
            }
        }
        out.push_str(row);
    }
    out
}

/// 粗体、空心、花体的字母（`m:sty`、`m:scr`）：向量和空间常靠字体区分。只管字母，别的照平常写。
fn letter_style(node: &MathNode, text: &str) -> Option<String> {
    let letters = !text.is_empty() && text.chars().all(|c| c.is_ascii_alphabetic());
    let command = match (node.prop("rPr", "scr"), node.prop("rPr", "sty")) {
        (Some("double-struck"), _) if letters => "\\mathbb",
        (Some("script"), _) if letters => "\\mathcal",
        (Some("fraktur"), _) if letters => "\\mathfrak",
        (_, Some("b")) if letters => "\\mathbf",
        (_, Some("b" | "bi")) if text.chars().all(char::is_alphabetic) && !text.is_empty() => {
            "\\boldsymbol"
        }
        _ => return None,
    };
    Some(format!("{command}{{{}}}", escape_text(text).trim_end()))
}

fn function_command(text: &str) -> Option<&'static str> {
    Some(match text {
        "sin" => "\\sin",
        "cos" => "\\cos",
        "tan" => "\\tan",
        "cot" => "\\cot",
        "sec" => "\\sec",
        "csc" => "\\csc",
        "arcsin" => "\\arcsin",
        "arccos" => "\\arccos",
        "arctan" => "\\arctan",
        "sinh" => "\\sinh",
        "cosh" => "\\cosh",
        "tanh" => "\\tanh",
        "log" => "\\log",
        "ln" => "\\ln",
        "lg" => "\\lg",
        "exp" => "\\exp",
        "lim" => "\\lim",
        "max" => "\\max",
        "min" => "\\min",
        "sup" => "\\sup",
        "inf" => "\\inf",
        "det" => "\\det",
        "dim" => "\\dim",
        "ker" => "\\ker",
        "deg" => "\\deg",
        "gcd" => "\\gcd",
        "arg" => "\\arg",
        "Pr" => "\\Pr",
        _ => return None,
    })
}

fn is_cjk(c: char) -> bool {
    matches!(c, '\u{3000}'..='\u{303F}' | '\u{3400}'..='\u{4DBF}' | '\u{4E00}'..='\u{9FFF}' | '\u{FF00}'..='\u{FFEF}')
}

/// 公式里的一段字：LaTeX 的特殊字符转义，常见的 Unicode 数学符号换成命令。
fn escape_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        let mapped: Option<&str> = match c {
            '{' => Some("\\{"),
            '}' => Some("\\}"),
            '%' => Some("\\%"),
            '#' => Some("\\#"),
            '&' => Some("\\&"),
            '$' => Some("\\$"),
            '_' => Some("\\_"),
            '\\' => Some("\\backslash "),
            '^' => Some("\\hat{}"),
            '~' => Some("\\sim "),
            _ => symbol_command(c),
        };
        match mapped {
            Some(command) => {
                // 命令和后面的字母之间要隔开，这里统一在命令后补一个空格，最后再收拾。
                out.push_str(command);
                if command.starts_with('\\')
                    && command[1..].chars().all(|ch| ch.is_ascii_alphabetic())
                {
                    out.push(' ');
                }
            }
            None => out.push(c),
        }
    }
    out
}

/// `\text{…}` 里的字：只转义会坏掉的几个字符。
fn escape_in_text(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '{' => "\\{".to_string(),
            '}' => "\\}".to_string(),
            '%' => "\\%".to_string(),
            '#' => "\\#".to_string(),
            '&' => "\\&".to_string(),
            '$' => "\\$".to_string(),
            '_' => "\\_".to_string(),
            '\\' => "\\textbackslash{}".to_string(),
            other => other.to_string(),
        })
        .collect()
}

fn symbol_command(c: char) -> Option<&'static str> {
    Some(match c {
        'α' => "\\alpha",
        'β' => "\\beta",
        'γ' => "\\gamma",
        'δ' => "\\delta",
        'ε' | 'ϵ' => "\\varepsilon",
        'ζ' => "\\zeta",
        'η' => "\\eta",
        'θ' => "\\theta",
        'ϑ' => "\\vartheta",
        'ι' => "\\iota",
        'κ' => "\\kappa",
        'λ' => "\\lambda",
        'μ' => "\\mu",
        'ν' => "\\nu",
        'ξ' => "\\xi",
        'π' => "\\pi",
        'ρ' => "\\rho",
        'σ' => "\\sigma",
        'ς' => "\\varsigma",
        'τ' => "\\tau",
        'υ' => "\\upsilon",
        'φ' | 'ϕ' => "\\varphi",
        'χ' => "\\chi",
        'ψ' => "\\psi",
        'ω' => "\\omega",
        'Γ' => "\\Gamma",
        'Δ' => "\\Delta",
        'Θ' => "\\Theta",
        'Λ' => "\\Lambda",
        'Ξ' => "\\Xi",
        'Π' => "\\Pi",
        'Σ' => "\\Sigma",
        'Υ' => "\\Upsilon",
        'Φ' => "\\Phi",
        'Ψ' => "\\Psi",
        'Ω' => "\\Omega",
        '∞' => "\\infty",
        '≤' | '⩽' => "\\le",
        '≥' | '⩾' => "\\ge",
        '≠' => "\\ne",
        '≈' => "\\approx",
        '≡' => "\\equiv",
        '∼' => "\\sim",
        '≅' => "\\cong",
        '∝' => "\\propto",
        '±' => "\\pm",
        '∓' => "\\mp",
        '×' => "\\times",
        '÷' => "\\div",
        '·' | '⋅' => "\\cdot",
        '∘' => "\\circ",
        '∗' => "\\ast",
        '…' => "\\ldots",
        '⋯' => "\\cdots",
        '⋮' => "\\vdots",
        '⋱' => "\\ddots",
        '→' => "\\to",
        '←' => "\\leftarrow",
        '↔' => "\\leftrightarrow",
        '⇒' => "\\Rightarrow",
        '⇐' => "\\Leftarrow",
        '⇔' => "\\Leftrightarrow",
        '↦' => "\\mapsto",
        '∈' => "\\in",
        '∉' => "\\notin",
        '∋' => "\\ni",
        '⊂' => "\\subset",
        '⊃' => "\\supset",
        '⊆' => "\\subseteq",
        '⊇' => "\\supseteq",
        '∪' => "\\cup",
        '∩' => "\\cap",
        '∅' => "\\varnothing",
        '∀' => "\\forall",
        '∃' => "\\exists",
        '¬' => "\\neg",
        '∧' => "\\wedge",
        '∨' => "\\vee",
        '∂' => "\\partial",
        '∇' => "\\nabla",
        '√' => "\\surd",
        '∠' => "\\angle",
        '⊥' => "\\perp",
        '∥' => "\\parallel",
        '°' => "^\\circ",
        '′' => "'",
        '″' => "''",
        '−' => "-",
        'ℝ' => "\\mathbb{R}",
        'ℕ' => "\\mathbb{N}",
        'ℤ' => "\\mathbb{Z}",
        'ℚ' => "\\mathbb{Q}",
        'ℂ' => "\\mathbb{C}",
        'ℓ' => "\\ell",
        'ℏ' => "\\hbar",
        _ => return None,
    })
}

/// 收拾空白：多个空格并成一个，花括号、上下标记号两边的空格去掉，首尾去空。`\text{…}` 里的空格留着。
fn tidy(latex: &str) -> String {
    let mut collapsed = String::with_capacity(latex.len());
    let mut space = false;
    let mut words: Option<usize> = None;
    for c in latex.chars() {
        if let Some(depth) = words {
            match c {
                '{' if !collapsed.ends_with('\\') => words = Some(depth + 1),
                '}' if !collapsed.ends_with('\\') => words = depth.checked_sub(1),
                _ => {}
            }
            if !(c.is_whitespace() && collapsed.ends_with(' ')) {
                collapsed.push(if c.is_whitespace() { ' ' } else { c });
            }
            continue;
        }
        if c.is_whitespace() {
            space = !collapsed.is_empty();
            continue;
        }
        if space {
            let previous = collapsed.chars().last().unwrap_or(' ');
            let keep = previous.is_ascii_alphabetic()
                && command_tail(&collapsed)
                && c.is_ascii_alphabetic();
            if keep {
                collapsed.push(' ');
            }
            space = false;
        }
        collapsed.push(c);
        if c == '{' && collapsed.ends_with("\\text{") {
            words = Some(0);
        }
    }
    collapsed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn n(name: &str, children: Vec<MathNode>) -> MathNode {
        MathNode {
            name: name.into(),
            children,
            ..MathNode::default()
        }
    }
    fn v(name: &str, val: &str) -> MathNode {
        MathNode::new(name, Some(val.into()))
    }
    fn r(text: &str) -> MathNode {
        n(
            "r",
            vec![MathNode {
                name: "t".into(),
                text: text.into(),
                ..MathNode::default()
            }],
        )
    }
    fn e(children: Vec<MathNode>) -> MathNode {
        n("e", children)
    }

    #[test]
    fn fractions_scripts_and_roots() {
        let math = n(
            "oMath",
            vec![
                n("f", vec![n("num", vec![r("a+b")]), n("den", vec![r("2")])]),
                r("="),
                n("sSup", vec![e(vec![r("x")]), n("sup", vec![r("2")])]),
                r("+"),
                n(
                    "rad",
                    vec![
                        n("radPr", vec![n("degHide", vec![])]),
                        n("deg", vec![]),
                        e(vec![r("y")]),
                    ],
                ),
            ],
        );
        assert_eq!(to_latex(&math), "\\frac{a+b}{2}=x^{2}+\\sqrt{y}");
    }

    #[test]
    fn sums_with_limits_and_greek() {
        let math = n(
            "oMath",
            vec![n(
                "nary",
                vec![
                    n("naryPr", vec![v("chr", "∑")]),
                    n("sub", vec![r("k=0")]),
                    n("sup", vec![r("∞")]),
                    e(vec![n(
                        "f",
                        vec![
                            n(
                                "num",
                                vec![n("sSup", vec![e(vec![r("λ")]), n("sup", vec![r("k")])])],
                            ),
                            n("den", vec![r("k!")]),
                        ],
                    )]),
                ],
            )],
        );
        assert_eq!(
            to_latex(&math),
            "\\sum_{k=0}^{\\infty}\\frac{\\lambda^{k}}{k!}"
        );
    }

    #[test]
    fn integral_defaults_and_hidden_limits() {
        let math = n(
            "oMath",
            vec![n(
                "nary",
                vec![
                    n("naryPr", vec![n("subHide", vec![]), n("supHide", vec![])]),
                    n("sub", vec![]),
                    n("sup", vec![]),
                    e(vec![r("f(x)dx")]),
                ],
            )],
        );
        assert_eq!(to_latex(&math), "\\int f(x)dx");
    }

    #[test]
    fn delimiters_functions_and_limits() {
        let math = n(
            "oMath",
            vec![
                n("limLow", vec![e(vec![r("lim")]), n("lim", vec![r("x→0")])]),
                n("func", vec![n("fName", vec![r("sin")]), e(vec![r("x")])]),
                r("/"),
                r("x"),
                r("="),
                n(
                    "d",
                    vec![
                        n("dPr", vec![v("begChr", "{"), v("endChr", "")]),
                        e(vec![r("1")]),
                    ],
                ),
            ],
        );
        assert_eq!(
            to_latex(&math),
            "\\lim_{x\\to0}\\sin x/x=\\left\\{1\\right."
        );
    }

    #[test]
    fn matrices_accents_and_chinese_text() {
        let math = n(
            "oMath",
            vec![
                n(
                    "d",
                    vec![e(vec![n(
                        "m",
                        vec![
                            n("mr", vec![e(vec![r("1")]), e(vec![r("0")])]),
                            n("mr", vec![e(vec![r("0")]), e(vec![r("1")])]),
                        ],
                    )])],
                ),
                n(
                    "acc",
                    vec![n("accPr", vec![v("chr", "\u{20D7}")]), e(vec![r("v")])],
                ),
                r("其中"),
            ],
        );
        assert_eq!(
            to_latex(&math),
            "\\left(\\begin{matrix}1&0\\\\0&1\\end{matrix}\\right)\\vec{v}\\text{其中}"
        );
    }

    #[test]
    fn special_characters_are_escaped() {
        let math = n("oMath", vec![r("50%"), r("{a}")]);
        assert_eq!(to_latex(&math), "50\\%\\{a\\}");
    }
}
