//! 笔记导出成 Word（.docx）。
//!
//! 输入是编辑器文档（TipTap JSON），前端先经 `lib/noteDocx` 补好三样只有它算得出的东西：
//! 公式的 Word 写法（`omml`）、时间戳显示的字（`label`）、示意图换成的文字大纲。
//! 这里负责排版和打包：标题走 Word 自带的「标题 1～6」（导航窗格、目录都认），列表是真的
//! 编号，公式双击能改，图片嵌在文件里，时间戳是跳回这一讲的链接。脑图单独占最后一页。
//!
//! OOXML 对子元素的先后有规定，写错次序 Word 会说「文件损坏」：`pPr`、`rPr` 只在
//! [`Para::props`] 和 [`run_props`] 两处拼，新加属性照那里的次序插。

use crate::anki::ZipWriter;
use crate::commands::note_images::IMAGE_REF_PREFIX;
use crate::error::{AppError, AppResult};
use serde_json::Value;
use std::collections::HashMap;
use std::fmt::Write as _;

/// 缇（1/20 磅）→ EMU，和 96 dpi 下一个像素的 EMU。
const EMU_PER_TWIP: f64 = 635.0;
const EMU_PER_PX: f64 = 9525.0;

/// A4，四边 25 毫米。
const PAGE_SHORT: i64 = 11906;
const PAGE_LONG: i64 = 16838;
const MARGIN: i64 = 1418;
const TEXT_WIDTH: i64 = PAGE_SHORT - MARGIN * 2;
/// 正文里一张图最高占到这么多，免得一张竖图独占一页。
const IMAGE_MAX_HEIGHT: i64 = 9000;
/// 脑图那一页标题占掉的高度。
const MINDMAP_HEADING: i64 = 1000;

/// 列表每深一层缩进多少。
const INDENT: i64 = 420;

const BREAK: &str = "<w:r><w:br/></w:r>";

pub struct NoteImage {
    pub mime: String,
    pub bytes: Vec<u8>,
}

pub struct Mindmap {
    pub heading: String,
    pub png: Vec<u8>,
    /// 图按几倍像素画的（清晰度），排版时除回去。
    pub scale: f64,
}

pub struct NoteDocx<'a> {
    pub title: &'a str,
    pub course: &'a str,
    pub video_id: &'a str,
    pub doc: &'a Value,
    pub images: &'a HashMap<String, NoteImage>,
    pub mindmap: Option<&'a Mindmap>,
}

/// 文档里引用到的本地图片 id（按出现的先后，不重复）。
pub fn image_ids(doc: &Value) -> Vec<String> {
    fn walk(node: &Value, out: &mut Vec<String>) {
        if node["type"] == "image" {
            if let Some(id) = node["attrs"]["src"]
                .as_str()
                .and_then(|src| src.strip_prefix(IMAGE_REF_PREFIX))
            {
                if !out.iter().any(|seen| seen == id) {
                    out.push(id.to_string());
                }
            }
        }
        for child in children(node) {
            walk(child, out);
        }
    }
    let mut out = Vec::new();
    walk(doc, &mut out);
    out
}

/// 有没有写进去的内容（全是空段落不算）。
pub fn has_content(node: &Value) -> bool {
    let own = match node_type(node) {
        "text" => node["text"].as_str().is_some_and(|t| !t.trim().is_empty()),
        "image" | "math" | "timestamp" | "noteLink" | "table" => true,
        _ => false,
    };
    own || children(node).iter().any(has_content)
}

pub fn build(input: &NoteDocx) -> AppResult<Vec<u8>> {
    let mut writer = Writer {
        video_id: input.video_id,
        images: input.images,
        body: String::new(),
        rels: Vec::new(),
        links: HashMap::new(),
        media: Vec::new(),
        ordered: Vec::new(),
        drawings: 0,
    };
    if !input.course.trim().is_empty() {
        writer.plain("Course", input.course);
    }
    writer.plain("Title", input.title);

    let mut blocks = children(input.doc);
    // 笔记开头那个和讲名一样的大标题不重复写。
    if let Some(first) = blocks.first() {
        if node_type(first) == "heading" && plain_text(first).trim() == input.title.trim() {
            blocks = &blocks[1..];
        }
    }
    writer.blocks(blocks, Ctx::default());

    let portrait = section(false);
    let last_section = match input.mindmap {
        Some(mindmap) => writer.mindmap(mindmap, &portrait)?,
        None => portrait,
    };
    writer.package(input, &last_section)
}

fn node_type(node: &Value) -> &str {
    node["type"].as_str().unwrap_or("")
}

fn children(node: &Value) -> &[Value] {
    node["content"].as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn plain_text(node: &Value) -> String {
    match node_type(node) {
        "text" => node["text"].as_str().unwrap_or("").to_string(),
        "math" => node["attrs"]["latex"].as_str().unwrap_or("").to_string(),
        "timestamp" | "noteLink" => node["attrs"]["label"].as_str().unwrap_or("").to_string(),
        _ => children(node).iter().map(plain_text).collect(),
    }
}

/// XML 转义；XML 1.0 不许出现的控制字符去掉，留着 Word 会说文件损坏。
fn esc(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\t' | '\n' | '\r' => out.push(c),
            c if (c as u32) < 0x20 || matches!(c, '\u{fffe}' | '\u{ffff}') => {}
            c => out.push(c),
        }
    }
    out
}

/// 一段字：换行写成 `<w:br/>`，制表符写成 `<w:tab/>`。
fn run(props: &str, text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let props = if props.is_empty() {
        String::new()
    } else {
        format!("<w:rPr>{props}</w:rPr>")
    };
    let mut out = format!("<w:r>{props}");
    for (index, line) in text.split('\n').enumerate() {
        if index > 0 {
            out.push_str("<w:br/>");
        }
        for (index, piece) in line.trim_end_matches('\r').split('\t').enumerate() {
            if index > 0 {
                out.push_str("<w:tab/>");
            }
            if !piece.is_empty() {
                let _ = write!(out, "<w:t xml:space=\"preserve\">{}</w:t>", esc(piece));
            }
        }
    }
    out.push_str("</w:r>");
    out
}

/// 高亮的底色：应用里那几种半透明的笔叠在白纸上的颜色（`--hl-*`）。
fn highlight_fill(color: &str) -> &'static str {
    match color {
        "orange" => "F1D2BD",
        "pink" => "F4CEE0",
        "blue" => "C8DBF5",
        "purple" => "DED1F4",
        _ => "FFEE98",
    }
}

/// 字的格式。元素次序按 CT_RPr：rStyle、b、i、strike、color、u、shd。
fn run_props(node: &Value, link: bool) -> String {
    let marks = node["marks"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    let mark = |name: &str| marks.iter().find(|mark| mark["type"] == name);
    let mut out = String::new();
    // 一段字只能有一个字符样式：代码优先，链接的颜色和下划线直接写出来。
    if mark("code").is_some() {
        out.push_str("<w:rStyle w:val=\"CodeChar\"/>");
    } else if link {
        out.push_str("<w:rStyle w:val=\"Hyperlink\"/>");
    }
    if mark("bold").is_some() {
        out.push_str("<w:b/><w:bCs/>");
    }
    if mark("italic").is_some() {
        out.push_str("<w:i/><w:iCs/>");
    }
    if mark("strike").is_some() {
        out.push_str("<w:strike/>");
    }
    if mark("underline").is_some() {
        out.push_str("<w:u w:val=\"single\"/>");
    }
    if let Some(highlight) = mark("highlight") {
        let _ = write!(
            out,
            "<w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"{}\"/>",
            highlight_fill(highlight["attrs"]["color"].as_str().unwrap_or(""))
        );
    }
    out
}

/// 块所在的位置：在第几层列表里、缩进多少、是不是在引用里、默认用哪种段落样式。
#[derive(Clone, Copy)]
struct Ctx {
    level: usize,
    indent: i64,
    width: i64,
    quote: bool,
    style: &'static str,
}

impl Default for Ctx {
    fn default() -> Self {
        Self {
            level: 0,
            indent: 0,
            width: TEXT_WIDTH,
            quote: false,
            style: "",
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Para<'a> {
    style: &'a str,
    /// 列表编号：numId 和层级。
    num: Option<(usize, usize)>,
    indent: i64,
    quote: bool,
    keep_next: bool,
    align: &'a str,
}

impl Para<'_> {
    /// 元素次序按 CT_PPr：pStyle、keepNext、numPr、pBdr、ind、jc。
    fn props(&self) -> String {
        let mut out = String::new();
        if !self.style.is_empty() {
            let _ = write!(out, "<w:pStyle w:val=\"{}\"/>", self.style);
        }
        if self.keep_next {
            out.push_str("<w:keepNext/>");
        }
        if let Some((id, level)) = self.num {
            let _ = write!(
                out,
                "<w:numPr><w:ilvl w:val=\"{level}\"/><w:numId w:val=\"{id}\"/></w:numPr>"
            );
        }
        if self.quote {
            out.push_str(
                "<w:pBdr><w:left w:val=\"single\" w:sz=\"12\" w:space=\"8\" w:color=\"D9DCD6\"/></w:pBdr>",
            );
        }
        if self.num.is_some() {
            let _ = write!(
                out,
                "<w:ind w:left=\"{}\" w:hanging=\"{INDENT}\"/>",
                self.indent
            );
        } else if self.indent > 0 {
            let _ = write!(out, "<w:ind w:left=\"{}\"/>", self.indent);
        }
        if !self.align.is_empty() {
            let _ = write!(out, "<w:jc w:val=\"{}\"/>", self.align);
        }
        if out.is_empty() {
            out
        } else {
            format!("<w:pPr>{out}</w:pPr>")
        }
    }

    fn wrap(&self, content: &str) -> String {
        format!("<w:p>{}{content}</w:p>", self.props())
    }
}

/// 固定的几种编号：圆点、没勾的框、勾上的框；有序列表每个一份，从 4 起（各数各的）。
const NUM_BULLET: usize = 1;
const NUM_UNCHECKED: usize = 2;
const NUM_CHECKED: usize = 3;
const NUM_ORDERED: usize = 4;

struct Rel {
    kind: &'static str,
    target: String,
    external: bool,
}

struct Writer<'a> {
    video_id: &'a str,
    images: &'a HashMap<String, NoteImage>,
    body: String,
    rels: Vec<Rel>,
    links: HashMap<String, String>,
    media: Vec<(String, Vec<u8>)>,
    /// 每个有序列表的（层级，从几开始数）。
    ordered: Vec<(usize, i64)>,
    drawings: usize,
}

impl Writer<'_> {
    fn plain(&mut self, style: &str, text: &str) {
        let para = Para {
            style,
            ..Para::default()
        };
        self.body.push_str(&para.wrap(&run("", text)));
    }

    fn rel(&mut self, kind: &'static str, target: String, external: bool) -> String {
        self.rels.push(Rel {
            kind,
            target,
            external,
        });
        // 前两个留给样式和编号。
        format!("rId{}", self.rels.len() + 2)
    }

    /// 外链。地址不合规时 Word 打不开整份文件，所以先过一遍解析，不行就只留文字。
    fn link(&mut self, url: &str, content: &str) -> String {
        if content.is_empty() {
            return String::new();
        }
        let parsed = reqwest::Url::parse(url.trim()).ok().filter(|url| {
            matches!(
                url.scheme(),
                "http" | "https" | "mailto" | crate::deep_link::SCHEME
            )
        });
        let Some(parsed) = parsed else {
            return content.to_string();
        };
        let url = parsed.to_string();
        let id = match self.links.get(&url) {
            Some(id) => id.clone(),
            None => {
                let id = self.rel("hyperlink", url.clone(), true);
                self.links.insert(url, id.clone());
                id
            }
        };
        format!("<w:hyperlink r:id=\"{id}\">{content}</w:hyperlink>")
    }

    fn blocks(&mut self, nodes: &[Value], ctx: Ctx) {
        for node in nodes {
            self.block(node, ctx);
        }
    }

    fn para(&self, ctx: Ctx) -> Para<'static> {
        Para {
            style: ctx.style,
            indent: ctx.indent,
            quote: ctx.quote,
            ..Para::default()
        }
    }

    fn block(&mut self, node: &Value, ctx: Ctx) {
        match node_type(node) {
            // 空段落不写：段距由样式管，编辑器末尾那个空行也不带过去。
            "paragraph" => {
                if !children(node).is_empty() {
                    self.paragraph(children(node), self.para(ctx));
                }
            }
            "heading" => {
                const STYLES: [&str; 6] = [
                    "Heading1", "Heading2", "Heading3", "Heading4", "Heading5", "Heading6",
                ];
                let level = node["attrs"]["level"].as_u64().unwrap_or(1).clamp(1, 6) as usize;
                if has_content(node) {
                    let para = Para {
                        style: STYLES[level - 1],
                        ..self.para(ctx)
                    };
                    self.paragraph(children(node), para);
                }
            }
            "bulletList" | "orderedList" | "taskList" => self.list(node, ctx),
            "blockquote" => {
                let step = if ctx.quote { INDENT } else { 240 };
                self.blocks(
                    children(node),
                    Ctx {
                        quote: true,
                        indent: ctx.indent + step,
                        width: ctx.width - step,
                        ..ctx
                    },
                );
            }
            "codeBlock" => {
                let para = Para {
                    style: "Code",
                    ..self.para(ctx)
                };
                let xml = para.wrap(&run("", &plain_text(node)));
                self.body.push_str(&xml);
            }
            "horizontalRule" => self.body.push_str(
                "<w:p><w:pPr><w:pBdr><w:bottom w:val=\"single\" w:sz=\"4\" w:space=\"1\" w:color=\"D9DCD6\"/></w:pBdr></w:pPr></w:p>",
            ),
            "image" => self.image(node, ctx),
            "table" => self.table(node, ctx),
            _ => self.blocks(children(node), ctx),
        }
    }

    /// 一段行内内容。行间公式在 Word 里得自己占一段，所以会把一段切成几段；只有第一段带编号。
    fn paragraph(&mut self, nodes: &[Value], mut para: Para) {
        let mut runs = String::new();
        // 刚写完一个行间公式：紧跟着的换行不要，公式本来就另起一行（前面的换行同理）。
        let mut after_formula = false;
        for node in nodes {
            let display = node_type(node) == "math" && node["attrs"]["display"] == true;
            if let Some(omml) = node["attrs"]["omml"].as_str().filter(|_| display) {
                while let Some(rest) = runs.strip_suffix(BREAK) {
                    runs.truncate(rest.len());
                }
                if !runs.is_empty() {
                    self.body.push_str(&para.wrap(&runs));
                    para.num = None;
                    runs.clear();
                }
                self.body.push_str(&para.wrap(&format!(
                    "<m:oMathPara><m:oMathParaPr><m:jc m:val=\"center\"/></m:oMathParaPr><m:oMath>{omml}</m:oMath></m:oMathPara>"
                )));
                para.num = None;
                after_formula = true;
            } else if !(after_formula && runs.is_empty() && node_type(node) == "hardBreak") {
                let xml = self.inline(node);
                runs.push_str(&xml);
            }
        }
        if !runs.is_empty() || !after_formula {
            self.body.push_str(&para.wrap(&runs));
        }
    }

    fn inline(&mut self, node: &Value) -> String {
        let attrs = &node["attrs"];
        let label = attrs["label"].as_str().unwrap_or("").trim();
        match node_type(node) {
            "text" => {
                let href = node["marks"]
                    .as_array()
                    .and_then(|marks| marks.iter().find(|mark| mark["type"] == "link"))
                    .and_then(|mark| mark["attrs"]["href"].as_str());
                let text = node["text"].as_str().unwrap_or("");
                match href {
                    Some(href) => self.link(href, &run(&run_props(node, true), text)),
                    None => run(&run_props(node, false), text),
                }
            }
            "hardBreak" => BREAK.to_string(),
            "timestamp" => {
                let ms = attrs["ms"].as_f64().unwrap_or(0.0) as i64;
                let url = crate::deep_link::open_url(self.video_id, ms);
                let text = format!("[{label}]");
                self.link(&url, &run("<w:rStyle w:val=\"Timestamp\"/>", &text))
            }
            // 链到另一讲的点了打开那一讲；知识点没有对应的链接，只写名字。
            "noteLink" => match attrs["id"].as_str().filter(|_| attrs["kind"] == "video") {
                Some(id) => {
                    let url = crate::deep_link::open_url(id, 0);
                    self.link(&url, &run("<w:rStyle w:val=\"Hyperlink\"/>", label))
                }
                None => run("", label),
            },
            "math" => match attrs["omml"].as_str() {
                Some(omml) => format!("<m:oMath>{omml}</m:oMath>"),
                // KaTeX 读不懂的公式写原文，不悄悄丢掉。
                None => {
                    let latex = attrs["latex"].as_str().unwrap_or("");
                    let mark = if attrs["display"] == true { "$$" } else { "$" };
                    run(
                        "<w:rStyle w:val=\"CodeChar\"/>",
                        &format!("{mark}{latex}{mark}"),
                    )
                }
            },
            _ => children(node)
                .iter()
                .map(|child| self.inline(child))
                .collect(),
        }
    }

    fn list(&mut self, node: &Value, ctx: Ctx) {
        let level = ctx.level.min(8);
        let kind = node_type(node);
        let ordered = (kind == "orderedList").then(|| {
            let start = node["attrs"]["start"].as_i64().unwrap_or(1).max(0);
            self.ordered.push((level, start));
            NUM_ORDERED + self.ordered.len() - 1
        });
        let inner = Ctx {
            level: ctx.level + 1,
            indent: ctx.indent + INDENT,
            width: ctx.width - INDENT,
            ..ctx
        };
        for item in children(node) {
            let num = ordered.unwrap_or(match (kind, item["attrs"]["checked"] == true) {
                ("taskList", true) => NUM_CHECKED,
                ("taskList", false) => NUM_UNCHECKED,
                _ => NUM_BULLET,
            });
            let blocks = children(item);
            // 编号挂在第一段上；第一块不是文字（图、表、嵌套列表）时给编号单独留一行。
            let (first, rest) = match blocks.split_first() {
                Some((first, rest)) if node_type(first) == "paragraph" => (children(first), rest),
                _ => (&[][..], blocks),
            };
            let para = Para {
                style: if ctx.style.is_empty() {
                    "ListParagraph"
                } else {
                    ctx.style
                },
                num: Some((num, level)),
                ..self.para(inner)
            };
            self.paragraph(first, para);
            self.blocks(rest, inner);
        }
    }

    fn image(&mut self, node: &Value, ctx: Ctx) {
        let attrs = &node["attrs"];
        let src = attrs["src"].as_str().unwrap_or("");
        let alt = attrs["alt"].as_str().unwrap_or("").trim();
        let para = Para {
            align: "center",
            ..self.para(ctx)
        };
        let content = match src.strip_prefix(IMAGE_REF_PREFIX) {
            Some(id) => self
                .images
                .get(id)
                .and_then(|image| embeddable(&image.mime, &image.bytes))
                .map(|(ext, bytes, width, height)| {
                    let (cx, cy) = fit(
                        width as f64 * EMU_PER_PX,
                        height as f64 * EMU_PER_PX,
                        ctx.width,
                        IMAGE_MAX_HEIGHT,
                    );
                    self.drawing(ext, bytes, cx, cy, alt)
                })
                .unwrap_or_else(|| {
                    let name = if alt.is_empty() { "图片" } else { alt };
                    run(
                        "<w:color w:val=\"5F6762\"/>",
                        &format!("[{name}：没能读出来]"),
                    )
                }),
            // 还留着网址的图（当时没下成）：给个能点的链接。
            None => {
                let name = if alt.is_empty() { src } else { alt };
                let label = run(
                    "<w:rStyle w:val=\"Hyperlink\"/>",
                    &format!("[图片：{name}]"),
                );
                self.link(src, &label)
            }
        };
        let xml = para.wrap(&content);
        self.body.push_str(&xml);
    }

    fn drawing(&mut self, ext: &str, bytes: Vec<u8>, cx: i64, cy: i64, alt: &str) -> String {
        self.drawings += 1;
        let id = self.drawings;
        let file = format!("image{id}.{ext}");
        let rel = self.rel("image", format!("media/{file}"), false);
        self.media.push((file, bytes));
        format!(
            "<w:r><w:drawing><wp:inline distT=\"0\" distB=\"0\" distL=\"0\" distR=\"0\">\
             <wp:extent cx=\"{cx}\" cy=\"{cy}\"/><wp:docPr id=\"{id}\" name=\"图片 {id}\" descr=\"{}\"/>\
             <a:graphic><a:graphicData uri=\"http://schemas.openxmlformats.org/drawingml/2006/picture\">\
             <pic:pic><pic:nvPicPr><pic:cNvPr id=\"{id}\" name=\"图片 {id}\"/><pic:cNvPicPr/></pic:nvPicPr>\
             <pic:blipFill><a:blip r:embed=\"{rel}\"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>\
             <pic:spPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"{cx}\" cy=\"{cy}\"/></a:xfrm>\
             <a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>\
             </a:graphicData></a:graphic></wp:inline></w:drawing></w:r>",
            esc(alt)
        )
    }

    fn table(&mut self, node: &Value, ctx: Ctx) {
        let rows = children(node);
        let grid = TableGrid::new(rows);
        if grid.columns == 0 {
            return;
        }
        let widths = grid.widths(ctx.width);
        let indent = if ctx.indent > 0 {
            format!("<w:tblInd w:w=\"{}\" w:type=\"dxa\"/>", ctx.indent)
        } else {
            String::new()
        };
        let _ = write!(
            self.body,
            "<w:tbl><w:tblPr><w:tblStyle w:val=\"TableGrid\"/><w:tblW w:w=\"{}\" w:type=\"dxa\"/>{indent}\
             <w:tblLayout w:type=\"fixed\"/></w:tblPr><w:tblGrid>",
            widths.iter().sum::<i64>()
        );
        for width in &widths {
            let _ = write!(self.body, "<w:gridCol w:w=\"{width}\"/>");
        }
        self.body.push_str("</w:tblGrid>");
        for (index, slots) in grid.rows.iter().enumerate() {
            let header = index == 0
                && slots.iter().all(|slot| {
                    slot.cell
                        .is_some_and(|cell| node_type(cell) == "tableHeader")
                });
            self.body.push_str("<w:tr><w:trPr><w:cantSplit/>");
            if header {
                self.body.push_str("<w:tblHeader/>");
            }
            self.body.push_str("</w:trPr>");
            for slot in slots {
                let width: i64 = widths[slot.column..slot.column + slot.span].iter().sum();
                let heading = slot
                    .cell
                    .is_some_and(|cell| node_type(cell) == "tableHeader");
                let _ = write!(
                    self.body,
                    "<w:tc><w:tcPr><w:tcW w:w=\"{width}\" w:type=\"dxa\"/>"
                );
                if slot.span > 1 {
                    let _ = write!(self.body, "<w:gridSpan w:val=\"{}\"/>", slot.span);
                }
                match (slot.cell, slot.tall) {
                    (Some(_), true) => self.body.push_str("<w:vMerge w:val=\"restart\"/>"),
                    (None, true) => self.body.push_str("<w:vMerge/>"),
                    _ => {}
                }
                if heading {
                    self.body
                        .push_str("<w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"F2F3F0\"/>");
                }
                self.body.push_str("</w:tcPr>");
                let start = self.body.len();
                if let Some(cell) = slot.cell {
                    self.blocks(
                        children(cell),
                        Ctx {
                            width: width - 240,
                            style: if heading { "TableHeading" } else { "TableText" },
                            ..Ctx::default()
                        },
                    );
                }
                // 单元格必须以一个段落收尾。
                if !self.body[start..].ends_with("</w:p>") {
                    self.body
                        .push_str("<w:p><w:pPr><w:pStyle w:val=\"TableText\"/></w:pPr></w:p>");
                }
                self.body.push_str("</w:tc>");
            }
            self.body.push_str("</w:tr>");
        }
        // 表格后面垫一个窄段落：不垫的话紧挨着的两张表会被 Word 并成一张。
        self.body
            .push_str("</w:tbl><w:p><w:pPr><w:pStyle w:val=\"TableGap\"/></w:pPr></w:p>");
    }

    /// 脑图单独占最后一页，横着放更大就横过来。返回最后一节的页面设置。
    fn mindmap(&mut self, mindmap: &Mindmap, portrait: &str) -> AppResult<String> {
        let (ext, bytes, width, height) = embeddable("image/png", &mindmap.png)
            .ok_or_else(|| AppError::Other("脑图图片读不出来".into()))?;
        let natural = EMU_PER_PX / mindmap.scale.max(1.0);
        let (width, height) = (width as f64 * natural, height as f64 * natural);
        let size = |landscape: bool| {
            let (page_w, page_h) = if landscape {
                (PAGE_LONG, PAGE_SHORT)
            } else {
                (PAGE_SHORT, PAGE_LONG)
            };
            fit(
                width,
                height,
                page_w - MARGIN * 2,
                page_h - MARGIN * 2 - MINDMAP_HEADING,
            )
        };
        let landscape = size(true).0 as f64 > size(false).0 as f64 * 1.1;
        let (cx, cy) = size(landscape);

        // 正文那一节在这里收尾；下一节默认另起一页。
        let _ = write!(
            self.body,
            "<w:p><w:pPr><w:pStyle w:val=\"TableGap\"/>{portrait}</w:pPr></w:p>"
        );
        let heading = Para {
            style: "Heading1",
            keep_next: true,
            ..Para::default()
        };
        self.body
            .push_str(&heading.wrap(&run("", &mindmap.heading)));
        let drawing = self.drawing(ext, bytes, cx, cy, &mindmap.heading);
        let para = Para {
            align: "center",
            ..Para::default()
        };
        self.body.push_str(&para.wrap(&drawing));
        Ok(section(landscape))
    }

    fn package(self, input: &NoteDocx, last_section: &str) -> AppResult<Vec<u8>> {
        let document = format!(
            "{XML_HEAD}<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\" \
             xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" \
             xmlns:m=\"http://schemas.openxmlformats.org/officeDocument/2006/math\" \
             xmlns:wp=\"http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing\" \
             xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" \
             xmlns:pic=\"http://schemas.openxmlformats.org/drawingml/2006/picture\">\
             <w:body>{}{last_section}</w:body></w:document>",
            self.body
        );
        let mut rels = format!(
            "{XML_HEAD}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
             <Relationship Id=\"rId1\" Type=\"{REL}/styles\" Target=\"styles.xml\"/>\
             <Relationship Id=\"rId2\" Type=\"{REL}/numbering\" Target=\"numbering.xml\"/>"
        );
        for (index, rel) in self.rels.iter().enumerate() {
            let _ = write!(
                rels,
                "<Relationship Id=\"rId{}\" Type=\"{REL}/{}\" Target=\"{}\"{}/>",
                index + 3,
                rel.kind,
                esc(&rel.target),
                if rel.external {
                    " TargetMode=\"External\""
                } else {
                    ""
                }
            );
        }
        let _ = write!(
            rels,
            "<Relationship Id=\"rId{}\" Type=\"{REL}/settings\" Target=\"settings.xml\"/></Relationships>",
            self.rels.len() + 3
        );
        let core = format!(
            "{XML_HEAD}<cp:coreProperties xmlns:cp=\"http://schemas.openxmlformats.org/package/2006/metadata/core-properties\" \
             xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:dcterms=\"http://purl.org/dc/terms/\" \
             xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\"><dc:title>{}</dc:title><dc:subject>{}</dc:subject>\
             <dc:creator>CoursePilot</dc:creator><dcterms:created xsi:type=\"dcterms:W3CDTF\">{}</dcterms:created>\
             </cp:coreProperties>",
            esc(input.title),
            esc(input.course),
            chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ")
        );

        let mut zip = ZipWriter::new();
        zip.add("[Content_Types].xml", CONTENT_TYPES.as_bytes())?;
        zip.add("_rels/.rels", ROOT_RELS.as_bytes())?;
        zip.add("word/document.xml", document.as_bytes())?;
        zip.add("word/_rels/document.xml.rels", rels.as_bytes())?;
        zip.add("word/styles.xml", styles().as_bytes())?;
        zip.add("word/numbering.xml", numbering(&self.ordered).as_bytes())?;
        zip.add("word/settings.xml", SETTINGS.as_bytes())?;
        zip.add("docProps/core.xml", core.as_bytes())?;
        for (file, bytes) in &self.media {
            zip.add(&format!("word/media/{file}"), bytes)?;
        }
        Ok(zip.finish())
    }
}

/// 按比例缩进给定的框（框是缇，结果是 EMU），不放大。
fn fit(width: f64, height: f64, max_width: i64, max_height: i64) -> (i64, i64) {
    let scale = (max_width as f64 * EMU_PER_TWIP / width)
        .min(max_height as f64 * EMU_PER_TWIP / height)
        .min(1.0);
    (
        (width * scale).round().max(1.0) as i64,
        (height * scale).round().max(1.0) as i64,
    )
}

/// 能直接放进 Word 的图原样放，量出尺寸；WebP 老版本 Word 不认，转成 PNG。读不出来返回 None。
fn embeddable(mime: &str, bytes: &[u8]) -> Option<(&'static str, Vec<u8>, u32, u32)> {
    let ext = match mime {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpeg"),
        "image/gif" => Some("gif"),
        _ => None,
    };
    if let Some(ext) = ext {
        let reader = image::ImageReader::new(std::io::Cursor::new(bytes))
            .with_guessed_format()
            .ok()?;
        let (width, height) = reader.into_dimensions().ok()?;
        return (width > 0 && height > 0).then(|| (ext, bytes.to_vec(), width, height));
    }
    let decoded = image::load_from_memory(bytes).ok()?;
    let mut png = std::io::Cursor::new(Vec::new());
    decoded.write_to(&mut png, image::ImageFormat::Png).ok()?;
    Some(("png", png.into_inner(), decoded.width(), decoded.height()))
}

/// 一行里的一格。`cell` 为空是上一行竖着合并下来的，或者这一行缺的格。
struct Slot<'a> {
    cell: Option<&'a Value>,
    column: usize,
    span: usize,
    /// 竖着跨了几行（起头的那格和续着的格都算）。
    tall: bool,
}

/// 把带 colspan / rowspan 的表摊成整齐的格子：Word 要求每行的格加起来一样宽。
struct TableGrid<'a> {
    rows: Vec<Vec<Slot<'a>>>,
    columns: usize,
}

impl<'a> TableGrid<'a> {
    fn new(rows: &'a [Value]) -> Self {
        let span = |cell: &Value, key: &str| cell["attrs"][key].as_u64().unwrap_or(1).clamp(1, 63);
        let mut out: Vec<Vec<Slot>> = Vec::new();
        // 起始列 → (占几列, 还要往下续几行)。
        let mut hanging: std::collections::BTreeMap<usize, (usize, u64)> = Default::default();
        for row in rows {
            let mut slots = Vec::new();
            let mut column = 0;
            let continue_down =
                |slots: &mut Vec<Slot<'a>>,
                 column: &mut usize,
                 hanging: &mut std::collections::BTreeMap<usize, (usize, u64)>| {
                    while let Some((width, left)) = hanging.get(column).copied() {
                        slots.push(Slot {
                            cell: None,
                            column: *column,
                            span: width,
                            tall: true,
                        });
                        if left <= 1 {
                            hanging.remove(column);
                        } else {
                            hanging.insert(*column, (width, left - 1));
                        }
                        *column += width;
                    }
                };
            for cell in children(row) {
                continue_down(&mut slots, &mut column, &mut hanging);
                let width = span(cell, "colspan") as usize;
                let height = span(cell, "rowspan");
                if height > 1 {
                    // 这一行自己不算，从下一行续起；先记在旁边，免得这一行又碰到它。
                    hanging.insert(column, (width, height - 1));
                }
                slots.push(Slot {
                    cell: Some(cell),
                    column,
                    span: width,
                    tall: height > 1,
                });
                column += width;
            }
            continue_down(&mut slots, &mut column, &mut hanging);
            if !slots.is_empty() {
                out.push(slots);
            }
        }
        let columns = out
            .iter()
            .flat_map(|slots| slots.iter().map(|slot| slot.column + slot.span))
            .max()
            .unwrap_or(0);
        for slots in &mut out {
            let end = slots
                .last()
                .map(|slot| slot.column + slot.span)
                .unwrap_or(0);
            if end < columns {
                slots.push(Slot {
                    cell: None,
                    column: end,
                    span: columns - end,
                    tall: false,
                });
            }
        }
        Self { rows: out, columns }
    }

    /// 列宽按每列最长的那格分：短的列（序号、名字）窄，长的列宽，都不至于太极端。
    fn widths(&self, total: i64) -> Vec<i64> {
        let mut weights = vec![8_i64; self.columns];
        for slot in self.rows.iter().flatten().filter(|slot| slot.span == 1) {
            if let Some(cell) = slot.cell {
                let length: i64 = plain_text(cell)
                    .chars()
                    .map(|c| if c.is_ascii() { 1 } else { 2 })
                    .sum();
                weights[slot.column] = weights[slot.column].max((length + 2).min(48));
            }
        }
        let sum: i64 = weights.iter().sum();
        weights.iter().map(|weight| total * weight / sum).collect()
    }
}

// ---------------------------------------------------------------- 固定的部分

const XML_HEAD: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n";
const REL: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

const CONTENT_TYPES: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\
<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
<Default Extension=\"xml\" ContentType=\"application/xml\"/>\
<Default Extension=\"png\" ContentType=\"image/png\"/>\
<Default Extension=\"jpeg\" ContentType=\"image/jpeg\"/>\
<Default Extension=\"gif\" ContentType=\"image/gif\"/>\
<Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/>\
<Override PartName=\"/word/styles.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml\"/>\
<Override PartName=\"/word/numbering.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml\"/>\
<Override PartName=\"/word/settings.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml\"/>\
<Override PartName=\"/docProps/core.xml\" ContentType=\"application/vnd.openxmlformats-package.core-properties+xml\"/>\
</Types>";

const ROOT_RELS: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"/>\
<Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties\" Target=\"docProps/core.xml\"/>\
</Relationships>";

/// compatibilityMode 15：不写的话 Word 会按「兼容模式」打开，标题栏挂一行提示。
const SETTINGS: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
<w:settings xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\">\
<w:compat><w:compatSetting w:name=\"compatibilityMode\" w:uri=\"http://schemas.microsoft.com/office/word\" w:val=\"15\"/></w:compat>\
</w:settings>";

fn section(landscape: bool) -> String {
    let size = if landscape {
        format!("<w:pgSz w:w=\"{PAGE_LONG}\" w:h=\"{PAGE_SHORT}\" w:orient=\"landscape\"/>")
    } else {
        format!("<w:pgSz w:w=\"{PAGE_SHORT}\" w:h=\"{PAGE_LONG}\"/>")
    };
    format!(
        "<w:sectPr>{size}<w:pgMar w:top=\"{MARGIN}\" w:right=\"{MARGIN}\" w:bottom=\"{MARGIN}\" \
         w:left=\"{MARGIN}\" w:header=\"720\" w:footer=\"720\" w:gutter=\"0\"/></w:sectPr>"
    )
}

/// 样式：正文、标题用宋体配 Times New Roman（Windows、macOS 的 Word 和 WPS 都有），墨色和应用里一致。
fn styles() -> String {
    let mut out = format!(
        "{XML_HEAD}<w:styles xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\">\
         <w:docDefaults><w:rPrDefault><w:rPr>\
         <w:rFonts w:ascii=\"Times New Roman\" w:hAnsi=\"Times New Roman\" w:eastAsia=\"宋体\" w:cs=\"Times New Roman\"/>\
         <w:color w:val=\"1B1F1D\"/><w:sz w:val=\"22\"/><w:szCs w:val=\"22\"/>\
         <w:lang w:val=\"en-US\" w:eastAsia=\"zh-CN\"/></w:rPr></w:rPrDefault>\
         <w:pPrDefault><w:pPr><w:spacing w:after=\"120\" w:line=\"340\" w:lineRule=\"auto\"/></w:pPr></w:pPrDefault></w:docDefaults>\
         <w:style w:type=\"paragraph\" w:default=\"1\" w:styleId=\"Normal\"><w:name w:val=\"Normal\"/><w:qFormat/></w:style>\
         <w:style w:type=\"character\" w:default=\"1\" w:styleId=\"DefaultParagraphFont\"><w:name w:val=\"Default Paragraph Font\"/></w:style>\
         <w:style w:type=\"table\" w:default=\"1\" w:styleId=\"TableNormal\"><w:name w:val=\"Normal Table\"/>\
         <w:tblPr><w:tblCellMar><w:top w:w=\"0\" w:type=\"dxa\"/><w:left w:w=\"108\" w:type=\"dxa\"/>\
         <w:bottom w:w=\"0\" w:type=\"dxa\"/><w:right w:w=\"108\" w:type=\"dxa\"/></w:tblCellMar></w:tblPr></w:style>"
    );
    let mut paragraph = |id: &str, name: &str, ppr: &str, rpr: &str| {
        let _ = write!(
            out,
            "<w:style w:type=\"paragraph\" w:styleId=\"{id}\"><w:name w:val=\"{name}\"/><w:basedOn w:val=\"Normal\"/>\
             <w:next w:val=\"Normal\"/><w:qFormat/><w:pPr>{ppr}</w:pPr><w:rPr>{rpr}</w:rPr></w:style>"
        );
    };
    paragraph(
        "Course",
        "Course",
        "<w:keepNext/><w:spacing w:after=\"40\" w:line=\"240\" w:lineRule=\"auto\"/>",
        "<w:color w:val=\"5F6762\"/><w:sz w:val=\"20\"/><w:szCs w:val=\"20\"/>",
    );
    paragraph(
        "Title",
        "Title",
        "<w:keepNext/><w:pBdr><w:bottom w:val=\"single\" w:sz=\"4\" w:space=\"8\" w:color=\"1B1F1D\"/></w:pBdr>\
         <w:spacing w:after=\"280\" w:line=\"288\" w:lineRule=\"auto\"/>",
        "<w:b/><w:bCs/><w:sz w:val=\"40\"/><w:szCs w:val=\"40\"/>",
    );
    for (index, (size, before)) in [
        (32, 360),
        (28, 300),
        (25, 240),
        (23, 200),
        (22, 180),
        (22, 180),
    ]
    .into_iter()
    .enumerate()
    {
        let level = index + 1;
        paragraph(
            &format!("Heading{level}"),
            &format!("heading {level}"),
            &format!(
                "<w:keepNext/><w:keepLines/><w:spacing w:before=\"{before}\" w:after=\"100\" w:line=\"288\" \
                 w:lineRule=\"auto\"/><w:outlineLvl w:val=\"{index}\"/>"
            ),
            &format!("<w:b/><w:bCs/><w:sz w:val=\"{size}\"/><w:szCs w:val=\"{size}\"/>"),
        );
    }
    paragraph(
        "ListParagraph",
        "List Paragraph",
        "<w:spacing w:after=\"60\"/>",
        "",
    );
    paragraph(
        "Code",
        "Code",
        "<w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"F2F3F0\"/><w:spacing w:before=\"60\" w:line=\"264\" w:lineRule=\"auto\"/>",
        "<w:rFonts w:ascii=\"Consolas\" w:hAnsi=\"Consolas\" w:cs=\"Consolas\"/><w:noProof/><w:sz w:val=\"19\"/><w:szCs w:val=\"19\"/>",
    );
    paragraph(
        "TableText",
        "Table Text",
        "<w:spacing w:before=\"40\" w:after=\"40\" w:line=\"288\" w:lineRule=\"auto\"/>",
        "<w:sz w:val=\"20\"/><w:szCs w:val=\"20\"/>",
    );
    paragraph(
        "TableHeading",
        "Table Heading",
        "<w:spacing w:before=\"40\" w:after=\"40\" w:line=\"288\" w:lineRule=\"auto\"/>",
        "<w:b/><w:bCs/><w:sz w:val=\"20\"/><w:szCs w:val=\"20\"/>",
    );
    paragraph(
        "TableGap",
        "Table Gap",
        "<w:spacing w:after=\"0\" w:line=\"160\" w:lineRule=\"exact\"/>",
        "<w:sz w:val=\"8\"/><w:szCs w:val=\"8\"/>",
    );
    out.push_str(
        "<w:style w:type=\"character\" w:styleId=\"Hyperlink\"><w:name w:val=\"Hyperlink\"/>\
         <w:rPr><w:color w:val=\"1A6A50\"/><w:u w:val=\"single\"/></w:rPr></w:style>\
         <w:style w:type=\"character\" w:customStyle=\"1\" w:styleId=\"Timestamp\"><w:name w:val=\"Timestamp\"/>\
         <w:rPr><w:rFonts w:ascii=\"Consolas\" w:hAnsi=\"Consolas\" w:cs=\"Consolas\"/><w:color w:val=\"1A6A50\"/>\
         <w:sz w:val=\"18\"/><w:szCs w:val=\"18\"/></w:rPr></w:style>\
         <w:style w:type=\"character\" w:customStyle=\"1\" w:styleId=\"CodeChar\"><w:name w:val=\"Code Char\"/>\
         <w:rPr><w:rFonts w:ascii=\"Consolas\" w:hAnsi=\"Consolas\" w:cs=\"Consolas\"/><w:noProof/><w:sz w:val=\"20\"/><w:szCs w:val=\"20\"/>\
         <w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"F2F3F0\"/></w:rPr></w:style>\
         <w:style w:type=\"table\" w:styleId=\"TableGrid\"><w:name w:val=\"Table Grid\"/><w:basedOn w:val=\"TableNormal\"/>\
         <w:tblPr><w:tblBorders>",
    );
    for side in ["top", "left", "bottom", "right", "insideH", "insideV"] {
        let _ = write!(
            out,
            "<w:{side} w:val=\"single\" w:sz=\"4\" w:space=\"0\" w:color=\"C9CDC6\"/>"
        );
    }
    out.push_str("</w:tblBorders></w:tblPr></w:style></w:styles>");
    out
}

fn numbering(ordered: &[(usize, i64)]) -> String {
    let mut out = format!(
        "{XML_HEAD}<w:numbering xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\">"
    );
    let mut define = |id: usize, format: &str, text: &dyn Fn(usize) -> String, props: &str| {
        let _ = write!(
            out,
            "<w:abstractNum w:abstractNumId=\"{id}\"><w:multiLevelType w:val=\"hybridMultilevel\"/>"
        );
        for level in 0..9 {
            let _ = write!(
                out,
                "<w:lvl w:ilvl=\"{level}\"><w:start w:val=\"1\"/><w:numFmt w:val=\"{format}\"/>\
                 <w:lvlText w:val=\"{}\"/><w:lvlJc w:val=\"left\"/>\
                 <w:pPr><w:ind w:left=\"{}\" w:hanging=\"{INDENT}\"/></w:pPr>{props}</w:lvl>",
                text(level),
                INDENT * (level as i64 + 1)
            );
        }
        out.push_str("</w:abstractNum>");
    };
    let symbols = "<w:rPr><w:rFonts w:ascii=\"Segoe UI Symbol\" w:hAnsi=\"Segoe UI Symbol\" \
                   w:eastAsia=\"Segoe UI Symbol\" w:cs=\"Segoe UI Symbol\"/></w:rPr>";
    define(0, "bullet", &|level| ["•", "◦", "▪"][level % 3].into(), "");
    define(1, "bullet", &|_| "☐".into(), symbols);
    define(2, "bullet", &|_| "☑".into(), symbols);
    define(3, "decimal", &|level| format!("%{}.", level + 1), "");
    for (num, definition) in [(NUM_BULLET, 0), (NUM_UNCHECKED, 1), (NUM_CHECKED, 2)] {
        let _ = write!(
            out,
            "<w:num w:numId=\"{num}\"><w:abstractNumId w:val=\"{definition}\"/></w:num>"
        );
    }
    for (index, (level, start)) in ordered.iter().enumerate() {
        let _ = write!(
            out,
            "<w:num w:numId=\"{}\"><w:abstractNumId w:val=\"3\"/><w:lvlOverride w:ilvl=\"{level}\">\
             <w:startOverride w:val=\"{start}\"/></w:lvlOverride></w:num>",
            NUM_ORDERED + index
        );
    }
    out.push_str("</w:numbering>");
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Read as _;

    fn part(docx: &[u8], name: &str) -> String {
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(docx)).unwrap();
        let mut out = String::new();
        zip.by_name(name).unwrap().read_to_string(&mut out).unwrap();
        out
    }

    /// 每个部件都得是格式良好的 XML，引用到的编号、链接、图片都得有。
    fn check(docx: &[u8]) {
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(docx)).unwrap();
        let names: Vec<String> = zip
            .file_names()
            .map(|name| name.unwrap().into_owned())
            .collect();
        for name in names.iter().filter(|name| !name.contains("/media/")) {
            let mut xml = String::new();
            zip.by_name(name).unwrap().read_to_string(&mut xml).unwrap();
            let mut reader = quick_xml::Reader::from_str(&xml);
            let mut open = 0;
            loop {
                match reader
                    .read_event()
                    .unwrap_or_else(|e| panic!("{name}: {e}"))
                {
                    quick_xml::events::Event::Start(_) => open += 1,
                    quick_xml::events::Event::End(_) => open -= 1,
                    quick_xml::events::Event::Eof => break,
                    _ => {}
                }
            }
            assert_eq!(open, 0, "{name}");
        }
        let document = part(docx, "word/document.xml");
        let rels = part(docx, "word/_rels/document.xml.rels");
        let numbering = part(docx, "word/numbering.xml");
        let styles = part(docx, "word/styles.xml");
        let refs = |xml: &str, key: &str| -> Vec<String> {
            xml.split(key)
                .skip(1)
                .map(|rest| rest.split('"').next().unwrap().to_string())
                .collect()
        };
        for key in ["r:id=\"", "r:embed=\""] {
            for id in refs(&document, key) {
                assert!(rels.contains(&format!("Id=\"{id}\"")), "{id}");
            }
        }
        for id in refs(&document, "<w:numId w:val=\"") {
            assert!(numbering.contains(&format!("w:numId=\"{id}\"")), "{id}");
        }
        for key in ["<w:pStyle w:val=\"", "<w:rStyle w:val=\""] {
            for id in refs(&document, key) {
                assert!(styles.contains(&format!("w:styleId=\"{id}\"")), "{id}");
            }
        }
        for target in refs(&rels, "Target=\"media/") {
            assert!(names.contains(&format!("word/media/{target}")), "{target}");
        }
    }

    fn text(value: &str) -> Value {
        json!({"type":"text","text":value})
    }

    fn para(content: Value) -> Value {
        json!({"type":"paragraph","content":content})
    }

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut out = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(width, height)
            .write_to(&mut out, image::ImageFormat::Png)
            .unwrap();
        out.into_inner()
    }

    fn export_with(
        blocks: Value,
        images: &HashMap<String, NoteImage>,
        mindmap: Option<&Mindmap>,
    ) -> Vec<u8> {
        let docx = build(&NoteDocx {
            title: "第 1 讲 <梯度下降>",
            course: "机器学习 & 数学",
            video_id: "v1",
            doc: &json!({"type":"doc","content":blocks}),
            images,
            mindmap,
        })
        .unwrap();
        check(&docx);
        docx
    }

    fn document(blocks: Value) -> String {
        part(
            &export_with(blocks, &HashMap::new(), None),
            "word/document.xml",
        )
    }

    #[test]
    fn headings_use_the_builtin_word_styles() {
        let xml = document(json!([
            {"type":"heading","attrs":{"level":1},"content":[text("第 1 讲 <梯度下降>")]},
            {"type":"heading","attrs":{"level":2},"content":[text("学习率")]},
            {"type":"paragraph"},
        ]));
        assert!(xml.contains("机器学习 &amp; 数学"));
        // 和讲名一样的大标题只写一次。
        assert_eq!(xml.matches("第 1 讲 &lt;梯度下降&gt;").count(), 1);
        assert!(xml.contains("<w:pStyle w:val=\"Heading2\"/>"));
        assert!(!xml.contains("<w:p></w:p>"));
    }

    #[test]
    fn marks_timestamps_and_links_become_runs_and_hyperlinks() {
        let docx = export_with(
            json!([para(json!([
                {"type":"text","text":"重点\u{0}","marks":[{"type":"bold"},{"type":"highlight","attrs":{"color":"blue"}}]},
                {"type":"timestamp","attrs":{"ms":135400,"label":"02:15"}},
                {"type":"text","text":"官网","marks":[{"type":"link","attrs":{"href":"https://example.com/a b?x=1&y=2"}}]},
                {"type":"text","text":"坏链接","marks":[{"type":"link","attrs":{"href":"javascript:alert(1)"}}]},
                {"type":"noteLink","attrs":{"kind":"video","id":"v2","label":"第 2 讲"}},
                {"type":"noteLink","attrs":{"kind":"concept","id":"c1","label":"学习率"}},
            ]))]),
            &HashMap::new(),
            None,
        );
        let xml = part(&docx, "word/document.xml");
        let rels = part(&docx, "word/_rels/document.xml.rels");
        assert!(xml
            .contains("<w:b/><w:bCs/><w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"C8DBF5\"/>"));
        assert!(xml.contains(">重点</w:t>"));
        assert!(xml.contains("[02:15]"));
        assert!(rels
            .contains("Target=\"coursepilot://open?video=v1&amp;t=135\" TargetMode=\"External\""));
        assert!(rels.contains("https://example.com/a%20b?x=1&amp;y=2"));
        assert!(rels.contains("coursepilot://open?video=v2&amp;t=0"));
        assert!(!rels.contains("javascript"));
        assert!(xml.contains("坏链接"));
        assert_eq!(xml.matches("<w:hyperlink").count(), 3);
    }

    #[test]
    fn every_ordered_list_counts_on_its_own() {
        let item = |blocks: Value| json!({"type":"listItem","content":blocks});
        let docx = export_with(
            json!([
                {"type":"orderedList","attrs":{"start":3},"content":[
                    item(json!([
                        para(json!([text("三")])),
                        {"type":"orderedList","content":[item(json!([para(json!([text("内层")]))]))]},
                    ])),
                ]},
                {"type":"orderedList","content":[item(json!([para(json!([text("重新数")]))]))]},
                {"type":"taskList","content":[
                    {"type":"taskItem","attrs":{"checked":true},"content":[para(json!([text("做完")]))]},
                    {"type":"taskItem","attrs":{"checked":false},"content":[para(json!([text("没做")]))]},
                ]},
            ]),
            &HashMap::new(),
            None,
        );
        let xml = part(&docx, "word/document.xml");
        let numbering = part(&docx, "word/numbering.xml");
        assert!(numbering.contains("<w:num w:numId=\"4\"><w:abstractNumId w:val=\"3\"/><w:lvlOverride w:ilvl=\"0\"><w:startOverride w:val=\"3\"/>"));
        assert!(numbering.contains("<w:num w:numId=\"5\"><w:abstractNumId w:val=\"3\"/><w:lvlOverride w:ilvl=\"1\"><w:startOverride w:val=\"1\"/>"));
        for (level, id) in [(0, 4), (1, 5), (0, 6), (0, NUM_CHECKED), (0, NUM_UNCHECKED)] {
            assert!(xml.contains(&format!(
                "<w:ilvl w:val=\"{level}\"/><w:numId w:val=\"{id}\"/>"
            )));
        }
    }

    #[test]
    fn display_formulas_get_their_own_paragraph() {
        let math = |omml: Value, display: bool| json!({"type":"math","attrs":{"latex":"x<1","display":display,"omml":omml}});
        let run = "<m:r><m:t>x</m:t></m:r>";
        let xml = document(json!([
            {"type":"bulletList","content":[{"type":"listItem","content":[para(json!([
                text("前面"),
                {"type":"hardBreak"},
                math(json!(run), true),
                {"type":"hardBreak"},
                text("后面"),
                math(json!(run), false),
                math(Value::Null, false),
            ]))]}]},
        ]));
        assert_eq!(xml.matches("<m:oMathPara>").count(), 1);
        assert_eq!(xml.matches("<m:oMath>").count(), 2);
        assert!(!xml.contains("<w:br/>"));
        // 编号只挂在第一段上。
        assert_eq!(xml.matches("<w:numPr>").count(), 1);
        // 读不懂的公式写原文。
        assert!(xml.contains("$x&lt;1$"));
    }

    #[test]
    fn tables_keep_merged_cells_square() {
        let cell = |kind: &str, value: &str, attrs: Value| json!({"type":kind,"attrs":attrs,"content":[para(json!([text(value)]))]});
        let xml = document(json!([
            {"type":"table","content":[
                {"type":"tableRow","content":[cell("tableHeader","名称",json!({})),cell("tableHeader","一段长得多的说明文字",json!({})),cell("tableHeader","备注",json!({}))]},
                {"type":"tableRow","content":[cell("tableCell","甲",json!({"rowspan":2})),cell("tableCell","横跨",json!({"colspan":2}))]},
                {"type":"tableRow","content":[cell("tableCell","乙",json!({}))]},
            ]},
        ]));
        assert!(xml.contains("<w:tblHeader/>"));
        assert!(xml.contains("<w:gridSpan w:val=\"2\"/>"));
        assert_eq!(xml.matches("<w:vMerge w:val=\"restart\"/>").count(), 1);
        assert_eq!(xml.matches("<w:vMerge/>").count(), 1);
        let widths: Vec<i64> = xml
            .split("<w:gridCol w:w=\"")
            .skip(1)
            .map(|rest| rest.split('"').next().unwrap().parse().unwrap())
            .collect();
        assert_eq!(widths.len(), 3);
        assert!(widths[1] > widths[0] && widths.iter().sum::<i64>() <= TEXT_WIDTH);
        // 每行的格加起来都一样宽，缺的格补上了。
        for row in xml.split("<w:tr>").skip(1) {
            let row = row.split("</w:tr>").next().unwrap();
            let total: i64 = row
                .split("<w:tcW w:w=\"")
                .skip(1)
                .map(|rest| rest.split('"').next().unwrap().parse::<i64>().unwrap())
                .sum();
            assert_eq!(total, widths.iter().sum::<i64>());
        }
    }

    #[test]
    fn images_are_embedded_and_scaled_to_the_page() {
        let mut webp = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(20, 10)
            .write_to(&mut webp, image::ImageFormat::WebP)
            .unwrap();
        let images = HashMap::from([
            (
                "big".to_string(),
                NoteImage {
                    mime: "image/png".into(),
                    bytes: png(1920, 1080),
                },
            ),
            (
                "webp".to_string(),
                NoteImage {
                    mime: "image/webp".into(),
                    bytes: webp.into_inner(),
                },
            ),
        ]);
        let blocks = json!([
            {"type":"image","attrs":{"src":"note-image:big","alt":"板书 \"一\""}},
            {"type":"image","attrs":{"src":"note-image:webp"}},
            {"type":"image","attrs":{"src":"note-image:gone","alt":"课件"}},
            {"type":"image","attrs":{"src":"https://example.com/a.png"}},
        ]);
        assert_eq!(
            image_ids(&json!({"type":"doc","content":blocks})),
            ["big", "webp", "gone"]
        );
        let docx = export_with(blocks, &images, None);
        let xml = part(&docx, "word/document.xml");
        let full = (TEXT_WIDTH as f64 * EMU_PER_TWIP) as i64;
        assert!(xml.contains(&format!("<wp:extent cx=\"{full}\"")));
        // 小图不放大。
        assert!(xml.contains("<wp:extent cx=\"190500\" cy=\"95250\"/>"));
        assert!(xml.contains("descr=\"板书 &quot;一&quot;\""));
        assert!(xml.contains("[课件：没能读出来]"));
        assert!(xml.contains("[图片：https://example.com/a.png]"));
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(docx)).unwrap();
        assert!(zip.by_name("word/media/image2.png").is_ok());
    }

    #[test]
    fn a_wide_mindmap_gets_a_landscape_page_of_its_own() {
        let map = |width, height| Mindmap {
            heading: "知识脑图".into(),
            png: png(width, height),
            scale: 2.0,
        };
        let blocks = json!([para(json!([text("正文")]))]);
        let wide = export_with(blocks.clone(), &HashMap::new(), Some(&map(3000, 900)));
        let xml = part(&wide, "word/document.xml");
        assert_eq!(xml.matches("<w:sectPr>").count(), 2);
        assert_eq!(xml.matches("w:orient=\"landscape\"").count(), 1);
        assert!(xml.find("正文").unwrap() < xml.find("知识脑图").unwrap());
        let tall = export_with(blocks, &HashMap::new(), Some(&map(900, 3000)));
        assert!(!part(&tall, "word/document.xml").contains("landscape"));
    }

    #[test]
    fn empty_notes_are_recognised() {
        assert!(!has_content(
            &json!({"type":"doc","content":[{"type":"paragraph"},para(json!([text("  ")]))]})
        ));
        assert!(has_content(
            &json!({"type":"doc","content":[para(json!([{"type":"math","attrs":{}}]))]})
        ));
    }
}
