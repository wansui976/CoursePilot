//! 电子书里的公式（MathML）转成 LaTeX。
//!
//! 带着 TeX 原文（`<annotation encoding="application/x-tex">`）的直接用原文；没有的把 MathML
//! 换成 Word 公式（OMML）的样子，交给 [`omml::to_latex`](super::omml::to_latex) 写出来：
//! 两种都是同一套分数、上下标、根号、矩阵，符号表和转义只留一份。

use super::omml::{self, MathNode};
use super::xhtml::{Element, Node};

/// 一个 `<math>`：是不是独立成行，和它的 LaTeX（不带 `$`）。写不出东西时返回 None。
pub fn to_latex(math: &Element) -> Option<(bool, String)> {
    let display = math.attr("display") == Some("block") || math.attr("mode") == Some("display");
    let latex = match tex_annotation(math) {
        Some(tex) => tex,
        None => omml::to_latex(&group("oMath", convert_all(math))),
    };
    let latex = latex.trim().trim_matches('$').trim().to_string();
    (!latex.is_empty()).then_some((display, latex))
}

fn tex_annotation(math: &Element) -> Option<String> {
    let annotation = math.find_by(&|element| {
        element.name == "annotation"
            && element
                .attr("encoding")
                .is_some_and(|encoding| encoding.to_ascii_lowercase().contains("tex"))
    })?;
    // 换行在行内公式里会把一段拆开。
    let tex = annotation
        .text()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    // 「{\displaystyle …}」是导出工具套的壳。
    let tex = tex
        .strip_prefix("{\\displaystyle ")
        .and_then(|inner| inner.strip_suffix('}'))
        .map_or(tex.clone(), |inner| inner.trim().to_string());
    (!tex.is_empty()).then_some(tex)
}

fn group(name: &str, children: Vec<MathNode>) -> MathNode {
    MathNode {
        name: name.into(),
        children,
        ..MathNode::default()
    }
}

/// 一个字母、数字或符号；`mathvariant` 换成 Word 那边的粗体（`sty`）、字形（`scr`）。
fn symbol(element: &Element, text: &str) -> MathNode {
    let style = match element.attr("mathvariant") {
        Some("bold") => prop("sty", "b"),
        Some("bold-italic") => prop("sty", "bi"),
        Some(shape @ ("double-struck" | "script" | "fraktur")) => prop("scr", shape),
        Some("bold-script") => prop("scr", "script"),
        Some("bold-fraktur") => prop("scr", "fraktur"),
        _ => return run(text, false),
    };
    let mut node = run(text, false);
    node.children.insert(0, group("rPr", vec![style]));
    node
}

fn run(text: &str, normal: bool) -> MathNode {
    let mut children = Vec::new();
    if normal {
        children.push(group("rPr", vec![MathNode::new("nor", None)]));
    }
    children.push(MathNode {
        name: "t".into(),
        text: text.into(),
        ..MathNode::default()
    });
    group("r", children)
}

/// `<m:xxxPr>` 里的一项设置。
fn prop(name: &str, val: &str) -> MathNode {
    MathNode::new(name, Some(val.into()))
}

fn convert_all(element: &Element) -> Vec<MathNode> {
    let children: Vec<&Element> = element.elements().collect();
    if let Some(fenced) = fenced_table(&children) {
        return vec![fenced];
    }
    children.into_iter().filter_map(convert).collect()
}

/// `( 矩阵 )`、`{ 分段函数`：括号要跟着矩阵一起长高。
fn fenced_table(children: &[&Element]) -> Option<MathNode> {
    let (first, rest) = children.split_first()?;
    let open =
        operator(first).filter(|text| matches!(text.as_str(), "(" | "[" | "{" | "|" | "‖"))?;
    let (table, tail) = rest.split_first()?;
    let is_table = |element: &Element| {
        element.name == "mtable"
            || (element.name == "mrow"
                && element.elements().count() == 1
                && element.child("mtable").is_some())
    };
    if !is_table(table) {
        return None;
    }
    let close = match tail {
        [] => String::new(),
        [last] => operator(last)
            .filter(|text| matches!(text.as_str(), ")" | "]" | "}" | "|" | "‖" | ""))?,
        _ => return None,
    };
    Some(delimited(
        &open,
        &close,
        ',',
        vec![group("e", convert(table).into_iter().collect())],
    ))
}

fn delimited(open: &str, close: &str, separator: char, parts: Vec<MathNode>) -> MathNode {
    let mut children = vec![group(
        "dPr",
        vec![
            prop("begChr", open),
            prop("endChr", close),
            prop("sepChr", &separator.to_string()),
        ],
    )];
    children.extend(parts);
    group("d", children)
}

fn operator(element: &Element) -> Option<String> {
    (element.name == "mo").then(|| token(element))
}

/// 一个字、一个数、一个符号里的文字：看不见的乘号、函数作用这类记号不要。
fn token(element: &Element) -> String {
    element
        .text()
        .chars()
        .filter(|c| !matches!(c, '\u{2061}'..='\u{2064}' | '\u{200b}' | '\u{feff}'))
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// 第几个孩子换成名叫 `name` 的一格。
fn slot(name: &str, element: &Element, index: usize) -> MathNode {
    group(
        name,
        element
            .elements()
            .nth(index)
            .and_then(convert)
            .into_iter()
            .collect(),
    )
}

fn convert(element: &Element) -> Option<MathNode> {
    Some(match element.name.as_str() {
        "mi" | "mn" | "mo" => {
            let text = token(element);
            if text.is_empty() {
                return None;
            }
            symbol(element, &text)
        }
        "mtext" | "ms" => {
            let text = element.text();
            if text.trim().is_empty() {
                return None;
            }
            run(&text, true)
        }
        "mfrac" => {
            let mut children = Vec::new();
            if element
                .attr("linethickness")
                .is_some_and(|width| width.starts_with('0'))
            {
                children.push(group("fPr", vec![prop("type", "noBar")]));
            }
            children.push(slot("num", element, 0));
            children.push(slot("den", element, 1));
            group("f", children)
        }
        "msqrt" => group("rad", vec![group("e", convert_all(element))]),
        "mroot" => group("rad", vec![slot("deg", element, 1), slot("e", element, 0)]),
        "msup" | "msub" | "msubsup" | "munder" | "mover" | "munderover" => scripts(element),
        "mfenced" => {
            let parts: Vec<MathNode> = element.elements().filter_map(convert).collect();
            // 分隔符没写就是逗号；写成空的是「中间什么都不加」。
            let separator = element
                .attr("separators")
                .map_or(Some(','), |list| list.chars().find(|c| !c.is_whitespace()));
            let parts = match separator {
                Some(_) => parts
                    .into_iter()
                    .map(|part| group("e", vec![part]))
                    .collect(),
                None => vec![group("e", parts)],
            };
            delimited(
                element.attr("open").unwrap_or("("),
                element.attr("close").unwrap_or(")"),
                separator.unwrap_or(','),
                parts,
            )
        }
        "mtable" => table(element),
        "menclose" => match element.attr("notation") {
            Some("box") => group("borderBox", vec![group("e", convert_all(element))]),
            _ => group("box", convert_all(element)),
        },
        // 第一个孩子是公式，后面的是注解（TeX 原文上面已经找过了）。
        "semantics" => return element.elements().next().and_then(convert),
        "annotation" | "annotation-xml" | "mspace" | "mphantom" | "none" | "mprescripts"
        | "maligngroup" | "malignmark" => return None,
        // mrow、mstyle、mpadded、merror……：写里面的内容。没有子元素、直接写着字的也留住。
        _ => {
            let mut children = convert_all(element);
            if children.is_empty() {
                let text: String = element
                    .children
                    .iter()
                    .filter_map(|child| match child {
                        Node::Text(text) => Some(text.trim()),
                        Node::Element(_) => None,
                    })
                    .collect();
                if text.is_empty() {
                    return None;
                }
                children.push(run(&text, false));
            }
            group("box", children)
        }
    })
}

/// 矩阵、对齐的几行算式。右边整列都空着的（排版留的）去掉。
fn table(element: &Element) -> MathNode {
    let rows: Vec<Vec<Vec<MathNode>>> = element
        .elements()
        .filter(|row| matches!(row.name.as_str(), "mtr" | "mlabeledtr"))
        .map(|row| {
            let cells = row.elements().filter(|cell| cell.name == "mtd");
            cells.map(convert_all).collect()
        })
        .collect();
    let columns = rows
        .iter()
        .filter_map(|row| row.iter().rposition(|cell| !cell.is_empty()))
        .max()
        .map_or(0, |last| last + 1);
    let rows = rows.into_iter().map(|row| {
        let cells = row.into_iter().take(columns);
        group("mr", cells.map(|cell| group("e", cell)).collect())
    });
    group("m", rows.collect())
}

/// 上标、下标和压在上下的：求和积分带上下限，`lim` 带下限，帽子和箭头是重音，其余照样子写。
fn scripts(element: &Element) -> MathNode {
    let name = element.name.as_str();
    let (sub, sup) = match name {
        "msub" | "munder" => (Some(1), None),
        "msup" | "mover" => (None, Some(1)),
        _ => (Some(1), Some(2)),
    };
    let base = element.elements().next();
    let symbol = base.map(|base| token(base)).unwrap_or_default();
    if omml::is_big_operator(&symbol) {
        let mut children = vec![group("naryPr", vec![prop("chr", &symbol)])];
        children.extend(sub.map(|index| slot("sub", element, index)));
        children.extend(sup.map(|index| slot("sup", element, index)));
        return group("nary", children);
    }
    match name {
        "msup" => group("sSup", vec![slot("e", element, 0), slot("sup", element, 1)]),
        "msub" => group("sSub", vec![slot("e", element, 0), slot("sub", element, 1)]),
        "msubsup" => group(
            "sSubSup",
            vec![
                slot("e", element, 0),
                slot("sub", element, 1),
                slot("sup", element, 2),
            ],
        ),
        "munder" => {
            let mark = element.elements().nth(1).map(token).unwrap_or_default();
            match mark.as_str() {
                "_" | "¯" | "\u{332}" | "―" => group("bar", vec![slot("e", element, 0)]),
                "⏟" => group(
                    "groupChr",
                    vec![
                        group("groupChrPr", vec![prop("chr", "⏟")]),
                        slot("e", element, 0),
                    ],
                ),
                _ => group(
                    "limLow",
                    vec![slot("e", element, 0), slot("lim", element, 1)],
                ),
            }
        }
        "mover" => {
            let mark = element.elements().nth(1).map(token).unwrap_or_default();
            match mark.as_str() {
                "¯" | "‾" | "―" | "_" | "\u{305}" => group(
                    "bar",
                    vec![
                        group("barPr", vec![prop("pos", "top")]),
                        slot("e", element, 0),
                    ],
                ),
                "⏞" => group(
                    "groupChr",
                    vec![
                        group("groupChrPr", vec![prop("chr", "⏞")]),
                        slot("e", element, 0),
                    ],
                ),
                "\u{300}" | "\u{301}" | "\u{302}" | "\u{303}" | "\u{304}" | "\u{306}"
                | "\u{307}" | "\u{308}" | "\u{30c}" | "^" | "ˆ" | "~" | "˜" | "→" | "⃗" | "˙"
                | "¨" | "ˇ" | "˘" | "´" | "`" | "." => {
                    let chr = match mark.as_str() {
                        "ˆ" => "^",
                        "˜" => "~",
                        "." => "˙",
                        "⃗" => "→",
                        other => other,
                    };
                    group(
                        "acc",
                        vec![
                            group("accPr", vec![prop("chr", chr)]),
                            slot("e", element, 0),
                        ],
                    )
                }
                _ => group(
                    "limUpp",
                    vec![slot("e", element, 0), slot("lim", element, 1)],
                ),
            }
        }
        // munderover：先压下面的，再压上面的。
        _ => group(
            "limUpp",
            vec![
                group(
                    "e",
                    vec![group(
                        "limLow",
                        vec![slot("e", element, 0), slot("lim", element, 1)],
                    )],
                ),
                slot("lim", element, 2),
            ],
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline::xhtml;

    fn latex(source: &str) -> String {
        let root = xhtml::parse(source);
        to_latex(root.find("math").unwrap())
            .map(|(_, latex)| latex)
            .unwrap_or_default()
    }

    #[test]
    fn structure_becomes_latex() {
        for (source, expected) in [
            (
                "<math><mfrac><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow><mn>2</mn></mfrac></math>",
                r"\frac{x+1}{2}",
            ),
            ("<math><msup><mi>e</mi><mrow><mo>−</mo><mi>x</mi></mrow></msup></math>", "e^{-x}"),
            ("<math><msubsup><mi>a</mi><mi>i</mi><mn>2</mn></msubsup></math>", "a_{i}^{2}"),
            ("<math><mroot><mi>x</mi><mn>3</mn></mroot></math>", r"\sqrt[3]{x}"),
            (
                "<math><msqrt><mi>a</mi><mo>+</mo><mi>b</mi></msqrt></math>",
                r"\sqrt{a+b}",
            ),
            (
                "<math><munderover><mo>∑</mo><mrow><mi>i</mi><mo>=</mo><mn>1</mn></mrow><mi>n</mi></munderover><msub><mi>x</mi><mi>i</mi></msub></math>",
                r"\sum_{i=1}^{n}x_{i}",
            ),
            (
                "<math><munder><mi>lim</mi><mrow><mi>x</mi><mo>→</mo><mn>0</mn></mrow></munder><mi>f</mi></math>",
                r"\lim_{x\to0}f",
            ),
            (
                "<math><mi>sin</mi><mo>\u{2061}</mo><mi>θ</mi></math>",
                r"\sin\theta",
            ),
            ("<math><mover><mi>v</mi><mo>→</mo></mover></math>", r"\vec{v}"),
            (
                "<math><mfenced><mi>a</mi><mi>b</mi></mfenced></math>",
                r"\left(a,b\right)",
            ),
        ] {
            assert_eq!(latex(source), expected, "{source}");
        }
    }

    #[test]
    fn brackets_around_a_matrix_grow_with_it() {
        let rows = "<mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>0</mn></mtd></mtr><mtr><mtd><mn>0</mn></mtd><mtd><mn>1</mn></mtd></mtr></mtable>";
        assert_eq!(
            latex(&format!(
                "<math><mrow><mo>(</mo>{rows}<mo>)</mo></mrow></math>"
            )),
            r"\left(\begin{matrix}1&0\\0&1\end{matrix}\right)"
        );
        assert_eq!(
            latex(&format!(
                "<math><mi>A</mi><mo>=</mo><mrow><mo>{{</mo>{rows}</mrow></math>"
            )),
            r"A=\left\{\begin{matrix}1&0\\0&1\end{matrix}\right."
        );
    }

    #[test]
    fn letter_shapes_words_and_layout_columns() {
        for (source, expected) in [
            (
                r#"<math><mi mathvariant="bold">u</mi><mo>∈</mo><msup><mi mathvariant="double-struck">R</mi><mn>4</mn></msup></math>"#,
                r"\mathbf{u}\in{\mathbb{R}}^{4}",
            ),
            (r#"<math><mi mathvariant="bold">α</mi></math>"#, r"\boldsymbol{\alpha}"),
            (
                "<math><mi>x</mi><mo>=</mo><mn>1</mn><mtext> Definition  IP</mtext></math>",
                r"x=1\text{ Definition IP}",
            ),
            ("<math><mover><mi>A</mi><mo>\u{302}</mo></mover></math>", r"\hat{A}"),
            // 右边空着的列去掉；下一行以方括号开头时不当成行距。
            (
                "<math><mtable><mtr><mtd><mi>a</mi></mtd><mtd/></mtr><mtr><mtd><mo>[</mo><mi>b</mi><mo>]</mo></mtd><mtd/></mtr></mtable></math>",
                r"\begin{matrix}a\\{}[b]\end{matrix}",
            ),
            (
                r#"<math><mfenced separators=""><mi>a</mi><mo>+</mo><mi>b</mi></mfenced></math>"#,
                r"\left(a+b\right)",
            ),
            (
                "<math><mfenced open='\u{2329}' close='\u{232a}'><mi>S</mi></mfenced></math>",
                r"\left\langle S\right\rangle",
            ),
        ] {
            assert_eq!(latex(source), expected, "{source}");
        }
    }

    #[test]
    fn the_authors_own_tex_wins() {
        let source = r#"<math display="block"><semantics><mrow><mi>E</mi></mrow>
            <annotation encoding="application/x-tex">{\displaystyle E = mc^2}</annotation></semantics></math>"#;
        let root = xhtml::parse(source);
        assert_eq!(
            to_latex(root.find("math").unwrap()),
            Some((true, "E = mc^2".into()))
        );
    }

    #[test]
    fn namespaced_and_empty_formulas() {
        let root = xhtml::parse("<m:math><m:msup><m:mi>x</m:mi><m:mn>2</m:mn></m:msup></m:math>");
        assert_eq!(
            to_latex(root.find("math").unwrap()),
            Some((false, "x^{2}".into()))
        );
        assert_eq!(latex("<math><mspace/></math>"), "");
    }
}
