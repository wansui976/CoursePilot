//! 电子书（.epub）：压缩包里一章一份 XHTML，加一份目录，整理成和 PDF、Word 一样的 [`DocumentDraft`]。
//!
//! - 正文按 OPF 里 spine 排的先后读；目录用 EPUB 3 的 nav，没有就用老的 NCX。
//! - 电子书没有固定页码：每份正文、目录里前两级的每一条都另起一页，其余按字数估（和没有分页
//!   记号的 Word 同一个量），所以按章、按小节拆讲时刀口正好落在页与页之间。
//! - 目录对得上的那一行当标题（中文书常用 `<p class="…">` 排章名，不用 `<h1>`）；标题排成了图、
//!   正文里没有这行字的，照目录补一行。
//! - 公式（MathML）写成 LaTeX，插图和 Word 一样记成「【图】」、导入时再取，代码块留着换行和缩进。

use super::document::{
    is_epub_media_path, normalize_block_text, text_weight, DocumentDraft, DocumentKind, DraftBlock,
    DraftPage, OutlineEntry, CODE_FENCE, ESTIMATED_PAGE_WEIGHT, FIGURE_MARK, MAX_HEADING_CHARS,
};
use super::mathml;
use super::xhtml::{self, Element, Node};
use crate::error::{AppError, AppResult};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::Read;

/// 一份正文解压后的上限，和整本书正文加起来的上限：防压缩炸弹。
const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 256 * 1024 * 1024;
/// 量图的大小时最多读这么多。
const MAX_IMAGE_BYTES: u64 = 16 * 1024 * 1024;
/// 目录前两级的条目多过这个数（词典、题集）就只在第一级换页。
const MAX_PAGE_BREAK_ENTRIES: usize = 2_000;
/// 目录指着的地方往后找几块，看标题写在哪一行。
const TITLE_LOOKAHEAD: usize = 6;

type Archive<'a> = zip::ZipArchive<std::io::Cursor<&'a [u8]>>;

/// 读一本 .epub。`fallback_title` 是文件名（书里没写书名时用）。
pub fn parse_epub(bytes: &[u8], fallback_title: &str) -> AppResult<DocumentDraft> {
    let mut book = Book::open(bytes)?;
    book.refuse_drm()?;
    let package = book.package()?;
    let skipped: HashSet<String> = package.cover.iter().cloned().collect();
    let mut files = Vec::with_capacity(package.spine.len());
    for path in &package.spine {
        let Some(source) = book.text(path)? else {
            tracing::warn!("电子书目录里列着的一份正文不在压缩包里，跳过");
            continue;
        };
        let root = xhtml::parse(&source);
        let body = root.find("body").unwrap_or(&root);
        let mut walker = Walker::new(&mut book, dir_of(path), &skipped);
        walker.children(body);
        walker.flush();
        files.push(BookFile {
            path: path.clone(),
            blocks: walker.blocks,
            anchors: walker.anchors,
        });
    }
    drop_ornaments(&mut files);
    let toc = book.toc(&package)?;
    let title = [package.title.as_str(), fallback_title]
        .into_iter()
        .map(normalize_block_text)
        .find(|title| !title.is_empty())
        .unwrap_or_else(|| "教材".into());
    let (pages, outline) = lay_out(files, toc);
    DocumentDraft {
        kind: DocumentKind::Epub,
        title,
        pages,
        outline,
        estimated_pages: true,
    }
    .sanitized()
}

// ---------------------------------------------------------------------------
// 压缩包、OPF、目录

struct Book<'a> {
    archive: Archive<'a>,
    /// 小写路径 → 包里真正的名字：有的书目录里写的大小写和文件对不上。
    names: HashMap<String, String>,
    read: u64,
    sizes: HashMap<String, Option<(u32, u32)>>,
}

#[derive(Default)]
struct Package {
    title: String,
    /// 正文，按读的先后。
    spine: Vec<String>,
    nav: Option<String>,
    ncx: Option<String>,
    cover: Option<String>,
}

struct TocEntry {
    title: String,
    level: u8,
    path: String,
    fragment: Option<String>,
}

fn not_epub() -> AppError {
    AppError::Other("打不开这本电子书：不是 .epub 格式，或者文件没下载完整".into())
}

impl<'a> Book<'a> {
    fn open(bytes: &'a [u8]) -> AppResult<Book<'a>> {
        let archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|_| not_epub())?;
        let names = archive
            .file_names()
            .flatten()
            .map(|name| (name.to_lowercase(), name.to_string()))
            .collect();
        Ok(Book {
            archive,
            names,
            read: 0,
            sizes: HashMap::new(),
        })
    }

    fn real_name(&self, path: &str) -> Option<String> {
        self.names.get(&path.to_lowercase()).cloned()
    }

    fn text(&mut self, path: &str) -> AppResult<Option<String>> {
        let Some(name) = self.real_name(path) else {
            return Ok(None);
        };
        let broken = |error: String| AppError::Other(format!("读这本电子书时出错：{error}"));
        let file = self
            .archive
            .by_name(&name)
            .map_err(|error| broken(error.to_string()))?;
        let mut bytes = Vec::new();
        file.take(MAX_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| broken(error.to_string()))?;
        self.read += bytes.len() as u64;
        if bytes.len() as u64 > MAX_FILE_BYTES || self.read > MAX_TOTAL_BYTES {
            return Err(AppError::Other("这本电子书太大，超过了导入上限".into()));
        }
        Ok(Some(super::subtitle::decode_subtitle_bytes(&bytes)))
    }

    /// 加了密的书（DRM）打得开压缩包、读出来是乱码，先说清楚。只把字体混淆了的不算。
    fn refuse_drm(&mut self) -> AppResult<()> {
        let locked = || {
            AppError::Other("这本电子书加了密（DRM），只能在买它的那个应用里看，读不出文字".into())
        };
        if self.real_name("META-INF/rights.xml").is_some() {
            return Err(locked());
        }
        let Some(source) = self.text("META-INF/encryption.xml")? else {
            return Ok(());
        };
        let root = xhtml::parse(&source);
        let list = root.find("encryption").unwrap_or(&root);
        let content_locked = list.elements().any(|item| {
            let method = item
                .find("encryptionmethod")
                .and_then(|method| method.attr("algorithm"))
                .unwrap_or_default();
            item.name == "encrypteddata"
                && !method.contains("idpf.org/2008/embedding")
                && !method.contains("ns.adobe.com/pdf/enc")
        });
        if content_locked {
            Err(locked())
        } else {
            Ok(())
        }
    }

    fn package(&mut self) -> AppResult<Package> {
        let container = self.text("META-INF/container.xml")?.ok_or_else(not_epub)?;
        let opf_path = xhtml::parse(&container)
            .find("rootfile")
            .and_then(|root| root.attr("full-path"))
            .map(|path| resolve("", path).0)
            .ok_or_else(not_epub)?;
        let opf = xhtml::parse(&self.text(&opf_path)?.ok_or_else(not_epub)?);
        let dir = dir_of(&opf_path);
        let mut package = Package::default();
        let mut cover_id = None;
        if let Some(metadata) = opf.find("metadata") {
            package.title = metadata
                .find("title")
                .map(Element::text)
                .unwrap_or_default();
            cover_id = metadata
                .find_by(&|meta| meta.name == "meta" && meta.attr("name") == Some("cover"))
                .and_then(|meta| meta.attr("content"))
                .map(str::to_string);
        }
        let mut items: HashMap<&str, String> = HashMap::new();
        for item in opf.find("manifest").into_iter().flat_map(Element::elements) {
            let (Some(id), Some(href)) = (item.attr("id"), item.attr("href")) else {
                continue;
            };
            let path = resolve(&dir, href).0;
            if item.has_word("properties", "nav") {
                package.nav = Some(path.clone());
            }
            if item.attr("media-type") == Some("application/x-dtbncx+xml") {
                package.ncx = Some(path.clone());
            }
            if item.has_word("properties", "cover-image") || cover_id.as_deref() == Some(id) {
                package.cover = Some(path.clone());
            }
            items.insert(id, path);
        }
        package.spine = opf
            .find("spine")
            .into_iter()
            .flat_map(Element::elements)
            // linear="no"：弹出的注释、答案卡这类，不在从头读到尾的那条线上。
            .filter(|item| item.name == "itemref" && item.attr("linear") != Some("no"))
            .filter_map(|item| items.get(item.attr("idref")?).cloned())
            .collect();
        if package.spine.is_empty() {
            return Err(not_epub());
        }
        Ok(package)
    }

    fn toc(&mut self, package: &Package) -> AppResult<Vec<TocEntry>> {
        let mut entries = Vec::new();
        if let Some(path) = &package.nav {
            if let Some(source) = self.text(path)? {
                let root = xhtml::parse(&source);
                let nav = root
                    .find_by(&|nav| nav.name == "nav" && nav.has_word("type", "toc"))
                    .or_else(|| root.find("nav"));
                if let Some(list) = nav.and_then(|nav| nav.find("ol")) {
                    read_nav(list, 1, &dir_of(path), &mut entries);
                }
            }
        }
        if entries.is_empty() {
            if let Some(path) = &package.ncx {
                if let Some(source) = self.text(path)? {
                    let root = xhtml::parse(&source);
                    if let Some(map) = root.find("navmap") {
                        read_ncx(map, 1, &dir_of(path), &mut entries);
                    }
                }
            }
        }
        Ok(entries)
    }

    /// 图的像素大小；认不出的格式（SVG、EMF……）是 None。
    fn image_size(&mut self, name: &str) -> Option<(u32, u32)> {
        if let Some(size) = self.sizes.get(name) {
            return *size;
        }
        let size = self.archive.by_name(name).ok().and_then(|file| {
            let mut bytes = Vec::new();
            file.take(MAX_IMAGE_BYTES).read_to_end(&mut bytes).ok()?;
            image::ImageReader::new(std::io::Cursor::new(bytes))
                .with_guessed_format()
                .ok()?
                .into_dimensions()
                .ok()
        });
        self.sizes.insert(name.to_string(), size);
        size
    }
}

fn read_nav(list: &Element, level: u8, dir: &str, out: &mut Vec<TocEntry>) {
    for item in list.elements().filter(|item| item.name == "li") {
        let nested = item.child("ol");
        let label = item
            .elements()
            .find(|child| child.name != "ol")
            .map(|label| normalize_block_text(&label.text()))
            .unwrap_or_default();
        // 没有链接的一条（只是个分组名）：指到它下面第一条指的地方。
        let href = item
            .elements()
            .filter(|child| child.name != "ol")
            .find_map(|child| child.find("a"))
            .or_else(|| nested.and_then(|nested| nested.find("a")))
            .and_then(|link| link.attr("href"));
        push_entry(label, level, href, dir, out);
        if let Some(nested) = nested {
            read_nav(nested, level.saturating_add(1), dir, out);
        }
    }
}

fn read_ncx(parent: &Element, level: u8, dir: &str, out: &mut Vec<TocEntry>) {
    for point in parent.elements().filter(|point| point.name == "navpoint") {
        let label = point
            .child("navlabel")
            .map(|label| normalize_block_text(&label.text()))
            .unwrap_or_default();
        let href = point
            .child("content")
            .and_then(|content| content.attr("src"));
        push_entry(label, level, href, dir, out);
        read_ncx(point, level.saturating_add(1), dir, out);
    }
}

fn push_entry(title: String, level: u8, href: Option<&str>, dir: &str, out: &mut Vec<TocEntry>) {
    let Some(href) = href.filter(|_| !title.is_empty()) else {
        return;
    };
    let (path, fragment) = resolve(dir, href);
    out.push(TocEntry {
        title,
        level: level.min(6),
        path,
        fragment,
    });
}

fn dir_of(path: &str) -> String {
    path.rsplit_once('/')
        .map(|(dir, _)| dir.to_string())
        .unwrap_or_default()
}

/// 相对链接换成压缩包里的路径，和它的锚点。
fn resolve(dir: &str, href: &str) -> (String, Option<String>) {
    let decode = |text: &str| {
        percent_encoding::percent_decode_str(text)
            .decode_utf8_lossy()
            .into_owned()
    };
    let (path, fragment) = match href.split_once('#') {
        Some((path, fragment)) => (path, Some(decode(fragment)).filter(|id| !id.is_empty())),
        None => (href, None),
    };
    let path = decode(path.split('?').next().unwrap_or_default());
    let mut parts: Vec<&str> = if path.starts_with('/') {
        Vec::new()
    } else {
        dir.split('/').filter(|part| !part.is_empty()).collect()
    };
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    (parts.join("/"), fragment)
}

// ---------------------------------------------------------------------------
// 一份正文

struct BookFile {
    path: String,
    blocks: Vec<DraftBlock>,
    /// 锚点 → 它在第几块。
    anchors: HashMap<String, usize>,
}

/// `<br>` 先记成这个字：源码里的换行只是空白，不能和它混在一起。
const LINE_BREAK: char = '\u{2028}';

/// 自己成一段的标签：前后都断开。
const BLOCK_TAGS: &[&str] = &[
    "address",
    "article",
    "aside",
    "blockquote",
    "body",
    "caption",
    "center",
    "dd",
    "details",
    "div",
    "dl",
    "dt",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "header",
    "hr",
    "li",
    "main",
    "ol",
    "p",
    "section",
    "summary",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "ul",
];
const SILENT_TAGS: &[&str] = &[
    "audio", "head", "nav", "noscript", "object", "rp", "rt", "script", "style", "template",
    "title", "video",
];

struct Walker<'b, 'a> {
    book: &'b mut Book<'a>,
    dir: String,
    /// 不当插图的几张（书的封面）。
    skipped: &'b HashSet<String>,
    blocks: Vec<DraftBlock>,
    anchors: HashMap<String, usize>,
    text: String,
    /// 列表的「1. 」「• 」：加在这一项的第一段前面。
    marker: Option<String>,
    heading: Option<u8>,
}

impl<'b, 'a> Walker<'b, 'a> {
    fn new(book: &'b mut Book<'a>, dir: String, skipped: &'b HashSet<String>) -> Self {
        Walker {
            book,
            dir,
            skipped,
            blocks: Vec::new(),
            anchors: HashMap::new(),
            text: String::new(),
            marker: None,
            heading: None,
        }
    }

    fn push(&mut self, text: String, heading: Option<u8>, figure: Option<String>) {
        self.blocks.push(DraftBlock {
            text,
            heading,
            figure,
        });
    }

    /// 正写着的一段收成一块。
    fn flush(&mut self) {
        let raw = std::mem::take(&mut self.text);
        let text = normalize_block_text(&raw.replace(LINE_BREAK, "\n"));
        if text.is_empty() {
            return;
        }
        let text = match self.marker.take() {
            Some(marker) => format!("{marker}{text}"),
            None => text,
        };
        // 整段只有一个公式：独立成行。
        let text = match lone_formula(&text) {
            Some(latex) => format!("$${latex}$$"),
            None => text,
        };
        let heading = self
            .heading
            .filter(|_| text.chars().count() <= MAX_HEADING_CHARS);
        self.push(text, heading, None);
    }

    fn children(&mut self, element: &Element) {
        for child in &element.children {
            match child {
                Node::Text(text) => self.text.push_str(text),
                Node::Element(element) => self.element(element),
            }
        }
    }

    fn element(&mut self, element: &Element) {
        let hidden = element.attr("hidden").is_some()
            || element
                .attr("style")
                .is_some_and(|style| style.replace(' ', "").contains("display:none"));
        if hidden || element.has_word("type", "pagebreak") {
            return;
        }
        for id in ["id", "name"].iter().filter_map(|key| element.attr(key)) {
            self.anchors
                .entry(id.to_string())
                .or_insert(self.blocks.len());
        }
        let name = element.name.as_str();
        match name {
            _ if SILENT_TAGS.contains(&name) => {}
            "br" => self.line_break(),
            "img" | "image" => self.image(element),
            "svg" => self.drawing(element),
            "math" => self.math(element),
            // 同一处给了几种写法：有公式就只要公式，不要那张图。
            "switch" => {
                let math = element
                    .elements()
                    .find(|one| one.name == "case" && one.find("math").is_some());
                match math.or_else(|| element.child("default")) {
                    Some(one) => self.children(one),
                    None => self.children(element),
                }
            }
            "a" if is_note_mark(element) => {}
            "sup" | "sub" => self.script(element, name == "sup"),
            "pre" => self.code(element),
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                self.flush();
                self.marker = None;
                self.heading = Some(name.as_bytes()[1] - b'0');
                self.children(element);
                self.flush();
                self.heading = None;
            }
            "ul" | "ol" => {
                self.flush();
                let mut number = element
                    .attr("start")
                    .and_then(|start| start.parse::<i64>().ok())
                    .unwrap_or(1);
                for child in element.elements() {
                    if child.name == "li" {
                        self.marker = Some(if name == "ol" {
                            format!("{number}. ")
                        } else {
                            "• ".to_string()
                        });
                        number += 1;
                    }
                    self.element(child);
                    self.marker = None;
                }
            }
            "table" => self.table(element),
            _ if BLOCK_TAGS.contains(&name) => {
                self.flush();
                self.children(element);
                self.flush();
            }
            _ => self.children(element),
        }
    }

    /// 一个换行接着写，两个换行另起一段（有的书整章只有一个 `<p>`）。标题里的换行是空格。
    fn line_break(&mut self) {
        if self.heading.is_some() {
            self.text.push(' ');
            return;
        }
        let written = self
            .text
            .trim_end_matches(|c: char| c.is_whitespace() && c != LINE_BREAK);
        if written.ends_with(LINE_BREAK) {
            self.flush();
        } else {
            self.text.push(LINE_BREAK);
        }
    }

    /// 插图另起一块；行里的小图（多半是排成图的符号、公式）只留它的替代文字。
    fn image(&mut self, element: &Element) {
        let Some(source) = element.attr("src").or_else(|| element.attr("href")) else {
            return;
        };
        let path = resolve(&self.dir, source).0;
        if self.skipped.contains(&path) {
            return;
        }
        let alt = element.attr("alt").map(useful_alt).unwrap_or_default();
        let Some(name) = self.book.real_name(&path) else {
            return;
        };
        let size = self.book.image_size(&name);
        if size.is_some_and(|(width, height)| width.max(height) < 120 || width.min(height) < 48) {
            self.text.push_str(&alt);
            return;
        }
        // 看不了的格式（SVG）又没有替代文字：写个「【图】」占着位置，读的人知道这里有张图。
        let figure = (size.is_some() && is_epub_media_path(&name)).then_some(name);
        self.flush();
        self.push(format!("{FIGURE_MARK}{alt}"), None, figure);
    }

    /// 内嵌的 SVG：包着一张位图的当插图；自己画的只在写了说明时留一行。
    fn drawing(&mut self, element: &Element) {
        if let Some(image) = element.find("image") {
            self.image(image);
            return;
        }
        let note = ["title", "desc"]
            .iter()
            .filter_map(|name| element.find(name))
            .map(|note| useful_alt(&note.text()))
            .find(|note| !note.is_empty());
        if let Some(note) = note {
            self.flush();
            self.push(format!("{FIGURE_MARK}{note}"), None, None);
        }
    }

    fn math(&mut self, element: &Element) {
        match mathml::to_latex(element) {
            Some((true, latex)) => {
                self.flush();
                self.push(format!("$${latex}$$"), None, None);
            }
            Some((false, latex)) => self.text.push_str(&format!("${latex}$")),
            None => {}
        }
    }

    /// 上下标：注释的编号不要，能写成 Unicode 上下标的写成那样，别的照平常的字写。
    fn script(&mut self, element: &Element, up: bool) {
        let only_link =
            element.elements().count() == 1 && element.elements().next().is_some_and(is_note_mark);
        if only_link {
            return;
        }
        if element.find("math").is_some() || element.find("img").is_some() {
            self.children(element);
            return;
        }
        let text = element.text();
        let trimmed = text.trim();
        // 「1st」「2nd」不是指数。
        let ordinal = up
            && self.text.ends_with(|c: char| c.is_ascii_digit())
            && trimmed.chars().all(|c| c.is_ascii_alphabetic());
        let mapped: Option<String> = trimmed
            .chars()
            .map(|c| if up { superscript(c) } else { subscript(c) })
            .collect();
        match mapped.filter(|_| !ordinal) {
            Some(mapped) => self.text.push_str(&mapped),
            None => self.text.push_str(trimmed),
        }
    }

    fn code(&mut self, element: &Element) {
        self.flush();
        self.marker = None;
        let mut raw = String::new();
        push_code(element, &mut raw);
        let raw = raw
            .replace("\r\n", "\n")
            .replace('\t', "    ")
            .replace('\u{a0}', " ");
        let lines: Vec<&str> = raw.lines().map(str::trim_end).collect();
        let Some(first) = lines.iter().position(|line| !line.is_empty()) else {
            return;
        };
        let last = lines
            .iter()
            .rposition(|line| !line.is_empty())
            .unwrap_or(first);
        let code = lines[first..=last].join("\n");
        // 有的书一行代码一个 <pre>：接着上一块写。
        if let Some(previous) = self.blocks.last_mut() {
            if let Some(before) = super::document::code_of(&previous.text) {
                previous.text = format!("{CODE_FENCE}\n{before}\n{code}\n{CODE_FENCE}");
                return;
            }
        }
        self.push(format!("{CODE_FENCE}\n{code}\n{CODE_FENCE}"), None, None);
    }

    /// 一行一块、格子之间「 | 」（和 Word 的表格一样）。只有一列的、装着代码的是排版用的表格，照正文读。
    fn table(&mut self, element: &Element) {
        self.flush();
        let mut rows = Vec::new();
        table_rows(element, &mut rows);
        let columns = rows.iter().map(|row| row.len()).max().unwrap_or(0);
        if columns < 2 || element.find("pre").is_some() {
            self.children(element);
            self.flush();
            return;
        }
        if let Some(caption) = element.child("caption") {
            self.element(caption);
        }
        for row in rows {
            let mark = self.blocks.len();
            let mut cells = Vec::with_capacity(row.len());
            let mut figures = Vec::new();
            for cell in row {
                self.element(cell);
                let mut text = Vec::new();
                for block in self.blocks.drain(mark..) {
                    if block.figure.is_some() {
                        figures.push(block);
                    } else {
                        text.push(block.text);
                    }
                }
                cells.push(text.join(" "));
            }
            // 格子里的锚点跟着这一行走。
            for at in self.anchors.values_mut() {
                *at = (*at).min(mark);
            }
            if cells.iter().any(|cell| !cell.is_empty()) {
                self.push(cells.join(" | "), None, None);
            }
            self.blocks.extend(figures);
        }
    }
}

fn lone_formula(text: &str) -> Option<&str> {
    let latex = text.strip_prefix('$')?.strip_suffix('$')?;
    (!latex.is_empty() && !latex.contains('$')).then_some(latex)
}

/// 这张表自己的行（不进里面套着的表）。
fn table_rows<'e>(element: &'e Element, out: &mut Vec<Vec<&'e Element>>) {
    for child in element.elements() {
        match child.name.as_str() {
            "tr" => out.push(
                child
                    .elements()
                    .filter(|cell| matches!(cell.name.as_str(), "td" | "th"))
                    .collect(),
            ),
            "thead" | "tbody" | "tfoot" => table_rows(child, out),
            _ => {}
        }
    }
}

fn push_code(element: &Element, out: &mut String) {
    for child in &element.children {
        match child {
            Node::Text(text) => out.push_str(text),
            Node::Element(element) if element.name == "br" => out.push('\n'),
            Node::Element(element) => push_code(element, out),
        }
    }
}

/// 正文里指向注释的那个小号（`[1]`、`①`、`*`）：读出来只是插在句子中间的数字。
fn is_note_mark(element: &Element) -> bool {
    if element.name != "a" {
        return false;
    }
    if element.has_word("type", "noteref") || element.attr("role") == Some("doc-noteref") {
        return true;
    }
    let text: String = element
        .text()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    let inner = text.trim_matches([
        '[', ']', '(', ')', '〔', '〕', '［', '］', '（', '）', '【', '】',
    ]);
    let mark = !inner.is_empty()
        && inner.chars().count() <= 4
        && inner
            .chars()
            .all(|c| c.is_ascii_digit() || matches!(c, '*' | '†' | '‡' | '①'..='⑳' | '❶'..='❿'));
    mark && element.attr("href").is_some_and(|href| href.contains('#'))
}

/// 替代文字里真说了点什么的才要：文件名、「image」这类不要。
fn useful_alt(alt: &str) -> String {
    let alt = normalize_block_text(alt);
    let lower = alt.to_lowercase();
    let file_name = [
        ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".bmp", ".tif",
    ]
    .iter()
    .any(|extension| lower.ends_with(extension));
    let empty_word = matches!(
        lower.as_str(),
        "image" | "img" | "picture" | "figure" | "images" | "图" | "图片" | "图像" | "插图"
    );
    if file_name || empty_word {
        return String::new();
    }
    alt.chars().take(200).collect()
}

fn superscript(c: char) -> Option<char> {
    Some(match c {
        '0' => '⁰',
        '1' => '¹',
        '2' => '²',
        '3' => '³',
        '4'..='9' => char::from_u32('⁴' as u32 + (c as u32 - '4' as u32))?,
        '+' => '⁺',
        '-' | '−' | '–' => '⁻',
        '=' => '⁼',
        '(' => '⁽',
        ')' => '⁾',
        'n' => 'ⁿ',
        'i' => 'ⁱ',
        'k' => 'ᵏ',
        'm' => 'ᵐ',
        't' => 'ᵗ',
        'x' => 'ˣ',
        'T' => 'ᵀ',
        _ => return None,
    })
}

fn subscript(c: char) -> Option<char> {
    Some(match c {
        '0'..='9' => char::from_u32('₀' as u32 + (c as u32 - '0' as u32))?,
        '+' => '₊',
        '-' | '−' | '–' => '₋',
        '=' => '₌',
        '(' => '₍',
        ')' => '₎',
        'i' => 'ᵢ',
        'j' => 'ⱼ',
        'k' => 'ₖ',
        'm' => 'ₘ',
        'n' => 'ₙ',
        't' => 'ₜ',
        'x' => 'ₓ',
        _ => return None,
    })
}

/// 每章开头都出现的同一张花边、题头：不是插图，不留。
fn drop_ornaments(files: &mut [BookFile]) {
    const REPEATS: usize = 4;
    let mut uses: HashMap<String, usize> = HashMap::new();
    for path in files
        .iter()
        .flat_map(|file| &file.blocks)
        .filter_map(|block| block.figure.as_ref())
    {
        *uses.entry(path.clone()).or_default() += 1;
    }
    for block in files.iter_mut().flat_map(|file| &mut file.blocks) {
        let repeated = block
            .figure
            .as_ref()
            .is_some_and(|path| uses[path] >= REPEATS);
        if repeated && block.text == FIGURE_MARK {
            // 只清空、不抽走：锚点记的是第几块。空块分页时跳过。
            *block = DraftBlock {
                text: String::new(),
                heading: None,
                figure: None,
            };
        }
    }
}

// ---------------------------------------------------------------------------
// 目录对上正文，再分页

fn lay_out(files: Vec<BookFile>, toc: Vec<TocEntry>) -> (Vec<DraftPage>, Vec<OutlineEntry>) {
    // 几份正文接成一串；每份从哪儿开始、锚点在哪儿都换成总的序号。
    let mut blocks: Vec<DraftBlock> = Vec::new();
    let mut starts: HashMap<String, usize> = HashMap::new();
    let mut anchors: HashMap<(String, String), usize> = HashMap::new();
    let mut breaks: BTreeSet<usize> = BTreeSet::new();
    for file in files {
        let start = blocks.len();
        breaks.insert(start);
        let key = file.path.to_lowercase();
        for (id, at) in file.anchors {
            anchors.insert((key.clone(), id), start + at);
        }
        starts.entry(key).or_insert(start);
        blocks.extend(file.blocks);
    }

    let mut entries: Vec<(usize, TocEntry)> = toc
        .into_iter()
        .filter_map(|entry| {
            let key = entry.path.to_lowercase();
            let at = entry
                .fragment
                .as_ref()
                .and_then(|id| anchors.get(&(key.clone(), id.clone())))
                .or_else(|| starts.get(&key))?;
            Some((*at, entry))
        })
        .filter(|(at, _)| *at < blocks.len())
        .collect();
    // 目录照书的先后排；偶尔有往回指的（附录放在前面），按正文的先后来。
    entries.sort_by_key(|(at, _)| *at);
    if entries.len() < 2 {
        // 没有目录：每个标题就是一条。
        return paginate(blocks, &breaks, Vec::new());
    }

    let break_levels =
        if entries.iter().filter(|(_, entry)| entry.level <= 2).count() > MAX_PAGE_BREAK_ENTRIES {
            1
        } else {
            2
        };
    // 标题写在哪一行：找得到就标上级别；找不到（标题是张图）照目录补一行。
    let mut marks: Vec<Mark> = Vec::with_capacity(entries.len());
    let mut claimed: Option<usize> = None;
    for index in 0..entries.len() {
        let (at, entry) = &entries[index];
        // 上一条已经占到这里（章和它的第一节指着同一处）：从它后面找。
        let shared = claimed.is_some_and(|claimed| claimed >= *at);
        let from = claimed.map_or(*at, |claimed| (*at).max(claimed + 1));
        let next = entries[index + 1..]
            .iter()
            .map(|(next, _)| *next)
            .find(|next| next > at)
            .unwrap_or(blocks.len());
        let until = next.min(from + TITLE_LOOKAHEAD).min(blocks.len());
        // 先找一字不差的，再找差几个字的；「第一章」「函数与极限」排成两行的接起来比。
        let mut title_at = [title_equals as fn(&str, &str) -> bool, title_resembles]
            .iter()
            .find_map(|same| {
                (from..until).find_map(|i| {
                    if same(&blocks[i].text, &entry.title) {
                        return Some((i, false));
                    }
                    let next = blocks.get(i + 1).filter(|_| i + 1 < until)?;
                    let two_lines = format!("{} {}", blocks[i].text, next.text);
                    same(&two_lines, &entry.title).then_some((i, true))
                })
            })
            .map(|(i, two_lines)| {
                if two_lines {
                    blocks[i].text = entry.title.clone();
                    blocks[i + 1].text.clear();
                }
                i
            });
        // 开头那一行只写着标题的后半截（目录写「第一章 集合」，正文只有「集合」）：照目录写全。
        // 只写着前半截的，是标题才算。
        if title_at.is_none() {
            let first = (from..until).find(|i| could_be_title(&blocks[*i].text));
            title_at = first.filter(|i| {
                let (text, title) = (title_key(&blocks[*i].text), title_key(&entry.title));
                if text.chars().count() < 2 {
                    return false;
                }
                if title.ends_with(&text) {
                    blocks[*i].text = entry.title.clone();
                    return true;
                }
                blocks[*i].heading.is_some() && title.starts_with(&text)
            });
        }
        if let Some(i) = title_at {
            blocks[i].heading = Some(entry.level);
            claimed = Some(i);
        }
        // 章名前面的题图、引言算这一章的；和上一条指着同一处的从标题那行算起。
        let start = if shared {
            title_at.unwrap_or(from)
        } else {
            *at
        };
        marks.push(Mark {
            start,
            title: entry.title.clone(),
            level: entry.level,
            insert: title_at.is_none(),
        });
        if entry.level <= break_levels {
            breaks.insert(start);
        }
    }
    demote_other_headings(&mut blocks, &marks);
    paginate(blocks, &breaks, marks)
}

/// 目录里的一条落在正文的哪一块。
struct Mark {
    start: usize,
    title: String,
    level: u8,
    /// 正文里没有这行字，要照目录补一行标题。
    insert: bool,
}

/// 目录里没有的小标题一律比它所在的那条目录低：有的书把每个小标题都写成 `<h1>`。
fn demote_other_headings(blocks: &mut [DraftBlock], marks: &[Mark]) {
    let mut marks = marks.iter().peekable();
    let mut inside: Option<u8> = None;
    let mut titles: HashSet<String> = HashSet::new();
    for (index, block) in blocks.iter_mut().enumerate() {
        while let Some(mark) = marks.next_if(|mark| mark.start <= index) {
            inside = Some(mark.level);
            titles.insert(title_key(&mark.title));
        }
        if let (Some(heading), Some(level)) = (block.heading, inside) {
            if !titles.contains(&title_key(&block.text)) {
                block.heading = Some(heading.max(level + 1).min(6));
            }
        }
    }
}

fn title_key(text: &str) -> String {
    text.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// 目录里的写法和正文里的那行一个字不差（标点、空格、大小写不计）。
fn title_equals(text: &str, title: &str) -> bool {
    let title = title_key(title);
    !title.is_empty() && could_be_title(text) && title_key(text) == title
}

/// 一边多几个字（编号、副标题）也算同一个标题。
fn title_resembles(text: &str, title: &str) -> bool {
    let (text, title) = match could_be_title(text) {
        true => (title_key(text), title_key(title)),
        false => return false,
    };
    let (short, long) = if text.len() < title.len() {
        (&text, &title)
    } else {
        (&title, &text)
    };
    !short.is_empty()
        && long.contains(short.as_str())
        && short.chars().count() * 5 >= long.chars().count() * 3
}

fn could_be_title(text: &str) -> bool {
    !text.is_empty() && text.chars().count() <= MAX_HEADING_CHARS && !text.starts_with(FIGURE_MARK)
}

fn paginate(
    blocks: Vec<DraftBlock>,
    breaks: &BTreeSet<usize>,
    marks: Vec<Mark>,
) -> (Vec<DraftPage>, Vec<OutlineEntry>) {
    let from_headings = marks.is_empty();
    let mut pages = vec![DraftPage {
        number: 1,
        blocks: Vec::new(),
    }];
    let mut outline = Vec::new();
    let mut weight = 0.0;
    let mut marks = marks.into_iter().peekable();
    for (index, block) in blocks.into_iter().enumerate() {
        let block_weight = text_weight(&block.text);
        let current = pages.last().expect("至少一页");
        let overflow = weight + block_weight > ESTIMATED_PAGE_WEIGHT;
        if !current.blocks.is_empty() && (breaks.contains(&index) || overflow) {
            let number = current.number + 1;
            pages.push(DraftPage {
                number,
                blocks: Vec::new(),
            });
            weight = 0.0;
        }
        let page = pages.last_mut().expect("至少一页");
        while let Some(mark) = marks.next_if(|mark| mark.start <= index) {
            if mark.insert {
                page.blocks.push(DraftBlock {
                    text: mark.title.clone(),
                    heading: Some(mark.level),
                    figure: None,
                });
            }
            outline.push(OutlineEntry {
                title: mark.title,
                level: mark.level,
                page: page.number,
            });
        }
        if block.text.is_empty() {
            continue;
        }
        if let (true, Some(level)) = (from_headings, block.heading) {
            outline.push(OutlineEntry {
                title: block.text.clone(),
                level,
                page: page.number,
            });
        }
        weight += block_weight;
        page.blocks.push(block);
    }
    (pages, outline)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::pipeline::document::code_of;
    use std::io::Write;

    pub(crate) fn zip_of(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut buffer = std::io::Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut buffer);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            for (name, bytes) in files {
                zip.start_file(*name, options).unwrap();
                zip.write_all(bytes).unwrap();
            }
            zip.finish().unwrap();
        }
        buffer.into_inner()
    }

    pub(crate) fn png(width: u32, height: u32) -> Vec<u8> {
        let mut out = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(width, height, image::Rgb([20, 90, 60]))
            .write_to(&mut out, image::ImageFormat::Png)
            .unwrap();
        out.into_inner()
    }

    const CONTAINER: &str = r#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#;

    /// 一本书：`chapters` 依次是 (文件名, body 里的内容)，`toc` 是 nav 里 `<ol>` 的内容。
    pub(crate) fn book(
        title: &str,
        chapters: &[(&str, &str)],
        toc: Option<&str>,
        extra: &[(&str, &[u8])],
    ) -> Vec<u8> {
        let mut manifest = String::from(
            r#"<item id="cover-img" href="Images/cover.png" media-type="image/png" properties="cover-image"/>"#,
        );
        let mut spine = String::new();
        for (index, (name, _)) in chapters.iter().enumerate() {
            manifest.push_str(&format!(
                r#"<item id="c{index}" href="Text/{name}" media-type="application/xhtml+xml"/>"#
            ));
            spine.push_str(&format!(r#"<itemref idref="c{index}"/>"#));
        }
        if toc.is_some() {
            manifest.push_str(
                r#"<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>"#,
            );
        }
        let opf = format!(
            r#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>{title}</dc:title></metadata><manifest>{manifest}</manifest><spine>{spine}</spine></package>"#
        );
        let nav = format!(
            r#"<html xmlns:epub="x"><body><nav epub:type="landmarks"><ol><li><a href="Text/x.xhtml">封面</a></li></ol></nav><nav epub:type="toc"><h1>目录</h1><ol>{}</ol></nav></body></html>"#,
            toc.unwrap_or_default()
        );
        let pages: Vec<(String, String)> = chapters
            .iter()
            .map(|(name, body)| {
                (
                    format!("OEBPS/Text/{}", name.replace("%20", " ")),
                    format!(
                        r#"<?xml version="1.0" encoding="utf-8"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head><title>不是正文</title><style>p{{}}</style></head><body>{body}</body></html>"#
                    ),
                )
            })
            .collect();
        let mut files: Vec<(&str, &[u8])> = vec![
            ("mimetype", b"application/epub+zip"),
            ("META-INF/container.xml", CONTAINER.as_bytes()),
            ("OEBPS/content.opf", opf.as_bytes()),
        ];
        if toc.is_some() {
            files.push(("OEBPS/nav.xhtml", nav.as_bytes()));
        }
        files.extend(
            pages
                .iter()
                .map(|(name, body)| (name.as_str(), body.as_bytes())),
        );
        files.extend_from_slice(extra);
        zip_of(&files)
    }

    fn texts(draft: &DocumentDraft) -> Vec<(u32, Option<u8>, String)> {
        draft
            .pages
            .iter()
            .flat_map(|page| {
                page.blocks
                    .iter()
                    .map(|block| (page.number, block.heading, block.text.clone()))
            })
            .collect()
    }

    fn blocks_of(body: &str) -> Vec<String> {
        let bytes = book("书", &[("a.xhtml", body)], None, &[]);
        texts(&parse_epub(&bytes, "f").unwrap())
            .into_iter()
            .map(|(_, _, text)| text)
            .collect()
    }

    fn outline(draft: &DocumentDraft) -> Vec<(&str, u8, u32)> {
        draft
            .outline
            .iter()
            .map(|entry| (entry.title.as_str(), entry.level, entry.page))
            .collect()
    }

    #[test]
    fn chapters_and_sections_start_their_own_page() {
        let bytes = book(
            "概率论 &amp; 数理统计",
            &[
                (
                    "ch1.xhtml",
                    r#"<h1>第一章 随机事件</h1><p>开头。</p><h2 id="s1">1.1 样本空间</h2><p>样本空间是全体结果。</p><h2 id="s2">1.2 事件</h2><p>事件是子集。</p>"#,
                ),
                (
                    "ch%202.xhtml",
                    "<h1>第二章 随机变量</h1><p>随机变量是函数。</p>",
                ),
            ],
            Some(
                r#"<li><a href="Text/ch1.xhtml">第一章 随机事件</a><ol><li><a href="Text/ch1.xhtml#s1">1.1 样本空间</a></li><li><a href="Text/ch1.xhtml#s2">1.2 事件</a></li></ol></li><li><a href="Text/ch%202.xhtml">第二章 随机变量</a></li>"#,
            ),
            &[],
        );
        let draft = parse_epub(&bytes, "文件名").unwrap();
        assert_eq!(draft.title, "概率论 & 数理统计");
        assert_eq!(draft.kind, DocumentKind::Epub);
        assert!(draft.estimated_pages);
        assert_eq!(
            outline(&draft),
            [
                ("第一章 随机事件", 1, 1),
                ("1.1 样本空间", 2, 2),
                ("1.2 事件", 2, 3),
                ("第二章 随机变量", 1, 4)
            ]
        );
        assert_eq!(
            texts(&draft)[..4],
            [
                (1, Some(1), "第一章 随机事件".into()),
                (1, None, "开头。".into()),
                (2, Some(2), "1.1 样本空间".into()),
                (2, None, "样本空间是全体结果。".into()),
            ]
        );
    }

    #[test]
    fn titles_set_as_plain_paragraphs_are_found_through_the_toc() {
        let bytes = book(
            "书",
            &[
                (
                    "a.xhtml",
                    r#"<p class="t1">第一章</p><p class="t2">函数与极限</p><p>正文甲。</p>"#,
                ),
                (
                    "b.xhtml",
                    r#"<p class="t">第二章　导数 与 微分</p><p>正文乙。</p><h1>小标题</h1><p>丙。</p>"#,
                ),
                ("c.xhtml", r#"<p>正文丁。</p>"#),
                ("d.xhtml", r#"<p class="t">级数</p><p>正文戊。</p>"#),
            ],
            Some(
                r#"<li><a href="Text/a.xhtml">第一章 函数与极限</a></li><li><a href="Text/b.xhtml">第二章 导数与微分</a></li><li><a href="Text/c.xhtml">第三章 积分</a></li><li><a href="Text/d.xhtml">第四章 级数</a></li>"#,
            ),
            &[],
        );
        let draft = parse_epub(&bytes, "f").unwrap();
        assert_eq!(
            texts(&draft),
            [
                (1, Some(1), "第一章 函数与极限".into()),
                (1, None, "正文甲。".into()),
                (2, Some(1), "第二章　导数 与 微分".into()),
                (2, None, "正文乙。".into()),
                // 目录里没有的小标题排在它那一章下面，不和章平级。
                (2, Some(2), "小标题".into()),
                (2, None, "丙。".into()),
                // 标题排成了图的章：照目录补一行。
                (3, Some(1), "第三章 积分".into()),
                (3, None, "正文丁。".into()),
                (4, Some(1), "第四章 级数".into()),
                (4, None, "正文戊。".into()),
            ]
        );
    }

    #[test]
    fn a_chapter_and_its_first_section_can_share_a_place() {
        let bytes = book(
            "书",
            &[
                (
                    "a.xhtml",
                    "<h1>第一章 集合</h1><h2>1.1 概念</h2><p>甲。</p>",
                ),
                ("b.xhtml", "<h1>第二章</h1><p>乙。</p>"),
            ],
            Some(
                r#"<li><a href="Text/a.xhtml">第一章 集合</a><ol><li><a href="Text/a.xhtml">1.1 概念</a></li></ol></li><li><a href="Text/b.xhtml">第二章</a></li>"#,
            ),
            &[],
        );
        let draft = parse_epub(&bytes, "f").unwrap();
        assert_eq!(
            outline(&draft),
            [("第一章 集合", 1, 1), ("1.1 概念", 2, 2), ("第二章", 1, 3)]
        );
        assert_eq!(
            texts(&draft)
                .iter()
                .filter(|(_, _, text)| text == "1.1 概念")
                .count(),
            1
        );
    }

    #[test]
    fn old_books_use_the_ncx() {
        let ncx = r#"<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap>
            <navPoint id="1"><navLabel><text>第一章</text></navLabel><content src="a.html"/>
              <navPoint id="2"><navLabel><text>第一节</text></navLabel><content src="a.html#x"/></navPoint></navPoint>
            <navPoint id="3"><navLabel><text>第二章</text></navLabel><content src="b.html"/></navPoint></navMap></ncx>"#;
        let opf = r#"<package><metadata><dc:title></dc:title></metadata><manifest>
            <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
            <item id="a" href="a.html" media-type="text/html"/><item id="b" href="B.html" media-type="text/html"/>
            <item id="n" href="notes.html" media-type="text/html"/></manifest>
            <spine toc="ncx"><itemref idref="a"/><itemref idref="b"/><itemref idref="n" linear="no"/></spine></package>"#;
        let (gbk, _, _) = encoding_rs::GBK
            .encode("<html><body><h2>第二章</h2><p>国标编码的一章</p></body></html>");
        let bytes = zip_of(&[
            (
                "META-INF/container.xml",
                CONTAINER
                    .replace("OEBPS/content.opf", "content.opf")
                    .as_bytes(),
            ),
            ("content.opf", opf.as_bytes()),
            ("toc.ncx", ncx.as_bytes()),
            (
                "a.html",
                "<html><body><h2>第一章</h2><p>甲</p><h3 id='x'>第一节</h3><p>乙</p></body></html>"
                    .as_bytes(),
            ),
            ("b.html", &gbk),
            (
                "notes.html",
                "<html><body><p>弹出的注释</p></body></html>".as_bytes(),
            ),
        ]);
        let draft = parse_epub(&bytes, "老书").unwrap();
        assert_eq!(draft.title, "老书");
        assert_eq!(
            outline(&draft),
            [("第一章", 1, 1), ("第一节", 2, 2), ("第二章", 1, 3)]
        );
        let all: String = texts(&draft).into_iter().map(|(_, _, text)| text).collect();
        assert!(all.contains("国标编码的一章"), "{all}");
        assert!(!all.contains("弹出的注释"));
    }

    #[test]
    fn long_chapters_are_cut_by_length_and_headings_make_the_outline() {
        let body = format!(
            "<h1>甲</h1>{}<h1>乙</h1><p>完。</p>",
            format!("<p>{}</p>", "字".repeat(400)).repeat(5)
        );
        let draft = parse_epub(&book("书", &[("a.xhtml", &body)], None, &[]), "f").unwrap();
        assert_eq!(draft.pages.len(), 3);
        assert_eq!(outline(&draft), [("甲", 1, 1), ("乙", 1, 3)]);
    }

    #[test]
    fn inline_marks_read_like_the_page() {
        assert_eq!(
            blocks_of(
                r##"<p>水是 H<sub>2</sub>O，<ruby>漢<rt>かん</rt></ruby>字，e<sup>x+y</sup>，第 1<sup>st</sup> 名，
                   见注<sup><a href="#n1">[1]</a></sup>和<a epub:type="noteref" href="#n2">注二</a>，<a href="b.xhtml">链接</a>。<span style="display: none">藏着</span></p>
                   <ol start="3"><li>第三</li><li><p>第四</p><p>接着写</p></li></ol><ul><li>一点</li></ul>
                   <p>第一行<br/>第二行<br/><br/>另一段</p><blockquote><p>引文</p></blockquote><script>x()</script>"##
            ),
            [
                "水是 H₂O，漢字，ex+y，第 1st 名，见注和，链接。",
                "3. 第三",
                "4. 第四",
                "接着写",
                "• 一点",
                "第一行第二行",
                "另一段",
                "引文",
            ]
        );
    }

    #[test]
    fn formulas_tables_and_code() {
        let blocks = blocks_of(
            r#"<p><math><mi>S</mi></math></p><p>面积是 <math><mi>π</mi><msup><mi>r</mi><mn>2</mn></msup></math>。</p>
               <math display="block"><mfrac><mn>1</mn><mn>2</mn></mfrac></math>
               <table><caption>表 1</caption><thead><tr><th>名</th><th>值</th></tr></thead><tbody><tr><td><p>甲</p></td><td>1</td></tr></tbody></table>
               <table><tr><td><p>只为排版的表</p></td></tr></table>
               <pre><code>def f(x):
    if x &lt; 0:
        return -x

    return x</code></pre>"#,
        );
        assert_eq!(blocks[0], "$$S$$");
        assert_eq!(blocks[1], r"面积是 $\pi r^{2}$。");
        assert_eq!(blocks[2], r"$$\frac{1}{2}$$");
        assert_eq!(blocks[3..7], ["表 1", "名 | 值", "甲 | 1", "只为排版的表"]);
        assert_eq!(
            code_of(&blocks[7]),
            Some("def f(x):\n    if x < 0:\n        return -x\n\n    return x")
        );
    }

    #[test]
    fn figures_keep_their_place_and_small_marks_do_not() {
        let (large, small) = (png(600, 400), png(20, 20));
        let ornament = r#"<img src="../Images/line.png" alt=""/>"#;
        let body = format!(
            r#"<p>看图。</p><p><img src="../Images/fig%201.png" alt="散点图"/></p><p>点 <img src="../Images/dot.png" alt="•"/> 是符号。</p>
               <p><img src="../Images/cover.png"/></p><svg><image xlink:href="../Images/fig%201.png"/></svg><img src="../Images/none.png" alt="没有这张"/>{}"#,
            ornament.repeat(4)
        );
        let bytes = book(
            "书",
            &[("a.xhtml", &body)],
            None,
            &[
                ("OEBPS/Images/fig 1.png", &large),
                ("OEBPS/Images/cover.png", &large),
                ("OEBPS/Images/line.png", &png(600, 60)),
                ("OEBPS/Images/dot.png", &small),
            ],
        );
        let draft = parse_epub(&bytes, "f").unwrap();
        let blocks: Vec<(&str, Option<&str>)> = draft.pages[0]
            .blocks
            .iter()
            .map(|block| (block.text.as_str(), block.figure.as_deref()))
            .collect();
        assert_eq!(
            blocks,
            [
                ("看图。", None),
                ("【图】散点图", Some("OEBPS/Images/fig 1.png")),
                ("点 • 是符号。", None),
                ("【图】", Some("OEBPS/Images/fig 1.png")),
            ]
        );
    }

    #[test]
    fn books_that_cannot_be_read_say_why() {
        let locked = r#"<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><enc:EncryptedData xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptionMethod Algorithm="ALGO"/></enc:EncryptedData></encryption>"#;
        let with = |algorithm: &str| {
            let source = locked.replace("ALGO", algorithm);
            book(
                "书",
                &[("a.xhtml", "<p>字</p>")],
                None,
                &[("META-INF/encryption.xml", source.as_bytes())],
            )
        };
        let error = |bytes: &[u8]| parse_epub(bytes, "f").unwrap_err().to_string();
        assert!(error(&with("http://www.w3.org/2001/04/xmlenc#aes128-cbc")).contains("DRM"));
        // 只混淆了字体的照常读。
        assert!(parse_epub(&with("http://www.idpf.org/2008/embedding"), "f").is_ok());
        assert!(error(b"not a zip").contains(".epub"));
        assert!(error(&zip_of(&[("word/document.xml", b"<w/>")])).contains(".epub"));
        assert!(error(&book("书", &[("a.xhtml", "<p> </p>")], None, &[])).contains("没有读到文字"));
    }

    #[test]
    fn links_resolve_inside_the_book() {
        for (dir, href, path, fragment) in [
            (
                "OEBPS/Text",
                "../Images/a%20b.png",
                "OEBPS/Images/a b.png",
                None,
            ),
            (
                "OEBPS",
                "Text/ch1.xhtml#p-2",
                "OEBPS/Text/ch1.xhtml",
                Some("p-2"),
            ),
            ("", "./a.xhtml?x=1#", "a.xhtml", None),
            ("OEBPS", "/Text/a.xhtml", "Text/a.xhtml", None),
            ("a", "../../../etc/passwd", "etc/passwd", None),
        ] {
            assert_eq!(
                resolve(dir, href),
                (path.to_string(), fragment.map(str::to_string))
            );
        }
    }

    /// 拿一本真书看看读成什么样：`COURSEPILOT_EPUB=/a.epub:/b.epub cargo test --lib read_real_book -- --ignored --nocapture`。
    #[test]
    #[ignore]
    fn read_real_book() {
        for path in std::env::var("COURSEPILOT_EPUB").unwrap().split(':') {
            let bytes = std::fs::read(path).unwrap();
            let started = std::time::Instant::now();
            let draft = match parse_epub(&bytes, "f") {
                Ok(draft) => draft,
                Err(error) => {
                    println!("== {path}: {error}");
                    continue;
                }
            };
            println!(
                "== {path}: 《{}》{} 页，目录 {} 条，{:?}",
                draft.title,
                draft.pages.len(),
                draft.outline.len(),
                started.elapsed()
            );
            for entry in &draft.outline {
                println!("  [{}] p.{} {}", entry.level, entry.page, entry.title);
            }
            for (page, heading, text) in texts(&draft) {
                println!(
                    "{page:>4} {:>2} {text}",
                    heading.map(|h| h.to_string()).unwrap_or_default()
                );
            }
        }
    }
}
