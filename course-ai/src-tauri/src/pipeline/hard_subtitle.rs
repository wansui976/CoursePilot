//! 硬字幕（烧进画面里的字幕）→ 文稿。
//!
//! 做法借鉴 video-subtitle-extractor（只借思路，代码是自己的）：
//! 1. 找位置（[`locate_band`]）：在整段视频里均匀截几十帧的下半部分，逐行数「陡的横向亮度
//!    跳变」（字的笔画两侧都是），找出在很多帧里都有居中文字、而且字在变的那几行，就是字幕条。
//!    角落水印不居中，台标、固定标语不变，都排除掉。
//! 2. 扫一遍（[`RunTracker`]）：每秒两帧只采字幕条，记下字的边落在哪些小格子里当指纹，
//!    指纹变了才算换了一句，一句只留一帧去认。
//! 3. 认字：留下的帧先收拾成白底黑字（[`prepare_for_ocr`]：亮字黑描边的字幕直接二值化，
//!    描边不再被认成笔画），交给本机 OCR。
//! 4. 合并（[`merge_runs`]）：相邻几次认出来差不多的（编辑距离近，或者逐字长出来的滚动字幕）
//!    合成一句，取停留最久的那种写法，带上时间轴。
//!
//! 只用本机 OCR（设置里选的 PaddleOCR / 系统自带 / Tesseract）：一讲要认几百次，云端按次
//! 计费太贵。手机上没有 ffmpeg，原生抽帧又是整段一次性返回，先不支持。

use crate::pipeline::subtitle::SubSegment;
use image::{GrayImage, Luma};
use serde::Serialize;

/// 在画面下方多大范围里找字幕：从整帧高度的这个位置往下。
pub const SEARCH_TOP: f64 = 0.55;
/// 找位置时均匀截几帧。
pub const LOCATE_SAMPLES: usize = 36;
/// 找位置时截图缩到这个宽度。
pub const LOCATE_WIDTH: u32 = 640;
/// 采样间隔：每秒两帧。一句字幕通常停 1～4 秒。
pub const SCAN_INTERVAL_MS: i64 = 500;

/// 相邻两个像素亮度差到这么多算一道「陡的跳变」。压缩噪点和渐变到不了，字的笔画和描边都过。
const EDGE_STEP: i16 = 48;
/// 字的边亮的那一侧至少这么亮。
const TEXT_SIDE: u8 = 150;
/// 一行里跳变占宽度的比例到这么多，才可能是一行字（3 个汉字的短句也够）。
const ROW_EDGE_DENSITY: f64 = 0.03;
/// 一行字的重心离画面中线不超过宽度的这么多：字幕居中，课件正文、角落水印不居中。
const ROW_CENTER_TOLERANCE: f64 = 0.12;
/// 一行字至少横跨宽度的这么多（约两个字）。
const ROW_MIN_SPAN: f64 = 0.06;
/// 某行在多少比例的采样帧里像一行居中的字，才考虑它是字幕条。
const MIN_CAPTION_SHARE: f64 = 0.12;
/// 同一位置的字在相邻采样帧之间变了的比例不到这么多，就是固定的字（台标、标语），不是字幕。
/// 采样隔得比一句字幕停留的时间（约 3 秒）还近时（很短的视频），按比例放低。
const MIN_CHANGING_SHARE: f64 = 0.34;
const TYPICAL_CAPTION_MS: f64 = 3000.0;
/// 两张指纹不同的格子占两边有字格子的比例超过这么多，算换了一句。同一句字前后两帧只差压缩
/// 噪点（实测一两成），换一句笔画位置几乎全对不上（六成以上）。
const FINGERPRINT_CHANGE: f64 = 0.45;
/// 字幕条里亮到这个程度的像素算字（白字、黄字、浅灰字都过）。
const BRIGHT_TEXT: u8 = 180;
/// 两次认出的字隔着不超过这么多帧（1 秒）的空白或乱码，仍可以合成一句。
const MERGE_GAP_FRAMES: usize = 2;
/// 两句字编辑相似度到这么多算同一句（认字有一两个字的出入）。
const SAME_CAPTION_SIMILARITY: f64 = 0.75;
/// 扫描时把字幕的一行字缩放到大约这么高（像素）：本地 OCR 在这个字号上最稳。
const TARGET_LINE_PX: f64 = 32.0;
const SCAN_WIDTH_MIN: f64 = 640.0;
const SCAN_WIDTH_MAX: f64 = 1920.0;

/// 进度：找位置（截了几帧）→ 扫描（读了几帧）→ 认字（认了几句）→ AI 纠错。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "phase", rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum HardSubProgress {
    Locate {
        done: usize,
        total: usize,
    },
    Scan {
        done: usize,
        total: usize,
    },
    Read {
        done: usize,
        total: usize,
    },
    /// 认完存进文稿后交给大模型纠错（形近字），done / total 是百分比。
    Correct {
        done: usize,
        total: usize,
    },
}

// ---------------------------------------------------------------- 找字幕条

#[derive(Debug, Clone, Copy, Default)]
struct RowStat {
    density: f64,
    center: f64,
    span: f64,
}

/// 一道「字的边」：亮度陡变，而且有一侧够亮。白字黄字黑描边、白底框上的黑字都有亮的一侧；
/// 深色画面里的纹理、压缩噪点两侧都暗，不算。
fn is_edge(left: u8, right: u8) -> bool {
    (i16::from(right) - i16::from(left)).abs() >= EDGE_STEP && left.max(right) >= TEXT_SIDE
}

fn row_stat(image: &GrayImage, y: u32) -> RowStat {
    let width = image.width() as usize;
    let start = y as usize * width;
    let row = &image.as_raw()[start..start + width];
    let (mut count, mut sum, mut min, mut max) = (0_usize, 0_usize, usize::MAX, 0_usize);
    for x in 0..width.saturating_sub(1) {
        if is_edge(row[x], row[x + 1]) {
            count += 1;
            sum += x;
            min = min.min(x);
            max = max.max(x);
        }
    }
    if count == 0 {
        return RowStat::default();
    }
    let width = width as f64;
    RowStat {
        density: count as f64 / width,
        center: sum as f64 / count as f64 / width,
        span: (max - min) as f64 / width,
    }
}

/// 这一行像不像一行居中的字：跳变够密、重心在中间、横跨一段距离。
fn row_is_caption(stat: RowStat) -> bool {
    stat.density >= ROW_EDGE_DENSITY
        && (stat.center - 0.5).abs() <= ROW_CENTER_TOLERANCE
        && stat.span >= ROW_MIN_SPAN
}

/// 字幕条在找位置用的截图里占哪几行（`top..bottom`，已经上下留了余量）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Band {
    pub top: u32,
    pub bottom: u32,
    /// 一行字大约多高（像素），用来决定扫描时放多大。
    pub line_height: u32,
}

struct RowGroup {
    top: usize,
    bottom: usize,
    line_height: usize,
    weight: f64,
}

/// 一组行里字的边落在哪些 2×2 像素格：同一句字前后两帧几乎重合，换一句就对不上。
/// （汉字很密，按列或按粗格子比，长短差不多的两句话看起来一样。）
fn group_mask(image: &GrayImage, top: usize, bottom: usize) -> Vec<bool> {
    let width = image.width() as usize;
    let columns = width / 2 + 1;
    let rows = (bottom - top) / 2 + 1;
    let mut cells = vec![false; columns * rows];
    for y in top..bottom {
        let start = y * width;
        let row = &image.as_raw()[start..start + width];
        for x in 0..width.saturating_sub(1) {
            if is_edge(row[x], row[x + 1]) {
                cells[(y - top) / 2 * columns + x / 2] = true;
            }
        }
    }
    cells
}

fn mask_change(a: &[bool], b: &[bool]) -> f64 {
    let (mut union, mut differ) = (0_usize, 0_usize);
    for (left, right) in a.iter().zip(b) {
        if *left || *right {
            union += 1;
        }
        if left != right {
            differ += 1;
        }
    }
    if union == 0 {
        0.0
    } else {
        differ as f64 / union as f64
    }
}

/// 在一串同样大小的截图（画面下半部分，按时间先后、每张隔 `spacing_ms`）里找字幕条；
/// 找不到返回 None。
pub fn locate_band(frames: &[GrayImage], spacing_ms: i64) -> Option<Band> {
    let (width, height) = frames.first()?.dimensions();
    let frames: Vec<&GrayImage> = frames
        .iter()
        .filter(|frame| frame.dimensions() == (width, height))
        .collect();
    if frames.len() < 4 || width < 64 || height < 8 {
        return None;
    }
    let rows = height as usize;
    let captions: Vec<Vec<bool>> = frames
        .iter()
        .map(|frame| {
            (0..height)
                .map(|y| row_is_caption(row_stat(frame, y)))
                .collect()
        })
        .collect();
    let count = frames.len() as f64;
    let score: Vec<f64> = (0..rows)
        .map(|y| captions.iter().filter(|frame| frame[y]).count() as f64 / count)
        .collect();
    let peak = score.iter().copied().fold(0.0, f64::max);
    if peak < MIN_CAPTION_SHARE {
        return None;
    }
    // 字的上下沿跳变少，门槛按峰值放低一些，才能把整个字高圈进来。
    let threshold = (peak * 0.35).max(MIN_CAPTION_SHARE * 0.6);

    // 连续的行（中间断一行也算连着）成一段，一段大约是一行字。
    let mut runs: Vec<(usize, usize)> = Vec::new();
    for (y, share) in score.iter().enumerate() {
        if *share < threshold {
            continue;
        }
        match runs.last_mut() {
            Some((_, end)) if y <= *end + 1 => *end = y + 1,
            _ => runs.push((y, y + 1)),
        }
    }
    // 挨得近的几段合成一组：两行字幕（双语、长句折行）之间的空隙不到一行字高。
    let mut groups: Vec<RowGroup> = Vec::new();
    for (start, end) in runs {
        let height = end - start;
        match groups.last_mut() {
            Some(group)
                if start - group.bottom
                    <= ((group.line_height.max(height)) as f64 * 0.8).ceil() as usize =>
            {
                group.bottom = end;
                group.line_height = group.line_height.max(height);
            }
            _ => groups.push(RowGroup {
                top: start,
                bottom: end,
                line_height: height,
                weight: 0.0,
            }),
        }
    }
    for group in &mut groups {
        group.weight = score[group.top..group.bottom].iter().sum();
    }
    groups.sort_by(|a, b| b.weight.total_cmp(&a.weight));

    groups.into_iter().find_map(|group| {
        if group.line_height < 3 {
            return None;
        }
        // 这组行在哪些帧里有字：至少三分之一的行像字。
        let group_rows = group.bottom - group.top;
        let present: Vec<Vec<bool>> = frames
            .iter()
            .zip(&captions)
            .filter(|(_, rows)| {
                rows[group.top..group.bottom]
                    .iter()
                    .filter(|row| **row)
                    .count()
                    * 3
                    >= group_rows
            })
            .map(|(frame, _)| group_mask(frame, group.top, group.bottom))
            .collect();
        // 前后两帧字的笔画对不上了才是字幕；一直不变的是台标、标语。
        let pairs = present.len().saturating_sub(1);
        if pairs >= 3 {
            let changing = present
                .windows(2)
                .filter(|pair| mask_change(&pair[0], &pair[1]) > FINGERPRINT_CHANGE)
                .count();
            let expected = (spacing_ms as f64 / TYPICAL_CAPTION_MS).min(1.0);
            if changing == 0 || (changing as f64) < pairs as f64 * MIN_CHANGING_SHARE * expected {
                return None;
            }
        }
        let pad = ((group.line_height as f64 * 0.35).ceil() as usize).max(2);
        Some(Band {
            top: group.top.saturating_sub(pad) as u32,
            bottom: (group.bottom + pad).min(rows) as u32,
            line_height: group.line_height as u32,
        })
    })
}

/// 扫描时字幕条在整帧里的位置（比例）和要缩放成的像素大小。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ScanGeometry {
    /// 字幕条上沿，占整帧高度的比例。
    pub top: f64,
    /// 字幕条高度，占整帧高度的比例。
    pub height: f64,
    pub width_px: u32,
    pub height_px: u32,
}

fn even(value: f64) -> u32 {
    ((value / 2.0).round() as u32).max(1) * 2
}

/// 找位置截图（整帧下面 `1 - SEARCH_TOP` 那一截，缩到 `LOCATE_WIDTH` 宽）里的字幕条
/// 换算成整帧比例，并按字高决定扫描时放多大，让一行字大约 [`TARGET_LINE_PX`] 高。
pub fn scan_geometry(band: Band, locate_width: u32, locate_height: u32) -> ScanGeometry {
    let search = 1.0 - SEARCH_TOP;
    let locate_height = f64::from(locate_height.max(1));
    let top = SEARCH_TOP + f64::from(band.top) / locate_height * search;
    let height = (f64::from(band.bottom - band.top) / locate_height * search).max(0.01);
    // 整帧高宽比：截图那一截的高宽比再除以它占整帧的比例。
    let aspect = locate_height / f64::from(locate_width.max(1)) / search;
    let width = (f64::from(locate_width) * TARGET_LINE_PX / f64::from(band.line_height.max(1)))
        .clamp(SCAN_WIDTH_MIN, SCAN_WIDTH_MAX);
    ScanGeometry {
        top,
        height,
        width_px: even(width),
        height_px: even(width * height * aspect).max(16),
    }
}

// ---------------------------------------------------------------- 扫描：字变了才认

/// 字幕条的指纹：字的边落在哪些 2×2 像素格。
#[derive(Debug, Clone, PartialEq)]
pub struct Fingerprint {
    cells: Vec<bool>,
    columns: usize,
    active: usize,
    active_columns: usize,
}

pub fn fingerprint(image: &GrayImage) -> Fingerprint {
    let (width, height) = image.dimensions();
    let cells = group_mask(image, 0, height as usize);
    let columns = width as usize / 2 + 1;
    let rows = cells.len() / columns;
    let active = cells.iter().filter(|cell| **cell).count();
    let active_columns = (0..columns)
        .filter(|column| (0..rows).any(|row| cells[row * columns + column]))
        .count();
    Fingerprint {
        cells,
        columns,
        active,
        active_columns,
    }
}

impl Fingerprint {
    /// 这一帧字幕条上没字。
    pub fn is_blank(&self) -> bool {
        self.active < 12 || (self.active_columns as f64) < self.columns as f64 * 0.02
    }

    /// 和另一帧比是不是换了一句。
    pub fn differs_from(&self, other: &Fingerprint) -> bool {
        self.cells.len() != other.cells.len()
            || mask_change(&self.cells, &other.cells) > FINGERPRINT_CHANGE
    }
}

/// 一句字幕在采样序列里停留的那几帧（`start..end`），和留下来去认的那一帧。
#[derive(Debug, Clone)]
pub struct FinishedRun {
    pub start: usize,
    pub end: usize,
    pub frame: GrayImage,
}

struct OpenRun {
    start: usize,
    reference: Fingerprint,
    frame: GrayImage,
    frames: usize,
}

/// 逐帧喂字幕条，一句结束时交出这一句。
#[derive(Default)]
pub struct RunTracker {
    current: Option<OpenRun>,
    index: usize,
}

impl RunTracker {
    pub fn push(&mut self, frame: GrayImage) -> Option<FinishedRun> {
        let index = self.index;
        self.index += 1;
        let print = fingerprint(&frame);
        if print.is_blank() {
            return self.close(index);
        }
        match &mut self.current {
            // 和这一句开头那帧比，不和上一帧比：滚动字幕一点点长出来，攒够了也算换句。
            Some(open) if !open.reference.differs_from(&print) => {
                open.frames += 1;
                // 留第二帧去认：一句刚出来那一帧常是淡入的半透明字。
                if open.frames == 2 {
                    open.frame = frame;
                }
                None
            }
            _ => {
                let finished = self.close(index);
                self.current = Some(OpenRun {
                    start: index,
                    reference: print,
                    frame,
                    frames: 1,
                });
                finished
            }
        }
    }

    pub fn finish(&mut self) -> Option<FinishedRun> {
        let end = self.index;
        self.close(end)
    }

    fn close(&mut self, end: usize) -> Option<FinishedRun> {
        self.current.take().map(|open| FinishedRun {
            start: open.start,
            end,
            frame: open.frame,
        })
    }
}

/// 字幕条里的字：亮的、连成一块不碰字幕条边框、也不比两个字还宽的那些像素。
///
/// 字幕是亮字带黑描边：描边把每一笔的亮芯和背景隔开，所以笔画是一块块不碰边的小亮块；
/// 白底课件、亮色画面也是亮的，但连成一大片、碰到字幕条边框，整块去掉。剩下的太少（黑字
/// 白框的字幕、没有亮字）返回 None。
fn bright_text_mask(image: &GrayImage) -> Option<Vec<bool>> {
    let (width, height) = (image.width() as usize, image.height() as usize);
    let raw = image.as_raw();
    let bright: Vec<bool> = raw.iter().map(|value| *value >= BRIGHT_TEXT).collect();
    let max_width = ((height as f64) * 2.5).max(8.0) as usize;
    let mut keep = vec![false; bright.len()];
    let mut seen = vec![false; bright.len()];
    let mut stack = Vec::new();
    let mut component = Vec::new();
    for origin in 0..bright.len() {
        if !bright[origin] || seen[origin] {
            continue;
        }
        seen[origin] = true;
        stack.push(origin);
        component.clear();
        let (mut left, mut right, mut touches) = (usize::MAX, 0, false);
        while let Some(index) = stack.pop() {
            component.push(index);
            let (x, y) = (index % width, index / width);
            left = left.min(x);
            right = right.max(x);
            touches |= x == 0 || y == 0 || x + 1 == width || y + 1 == height;
            let mut visit = |next: usize| {
                if bright[next] && !seen[next] {
                    seen[next] = true;
                    stack.push(next);
                }
            };
            if x > 0 {
                visit(index - 1);
            }
            if x + 1 < width {
                visit(index + 1);
            }
            if y > 0 {
                visit(index - width);
            }
            if y + 1 < height {
                visit(index + width);
            }
        }
        if !touches && right - left < max_width {
            for index in &component {
                keep[*index] = true;
            }
        }
    }
    let kept = keep.iter().filter(|pixel| **pixel).count();
    (kept as f64 >= (width * height) as f64 * 0.004).then_some(keep)
}

/// 收拾成白底黑字再交给 OCR，四周留白。亮字黑描边的字幕只留亮的笔画芯（[`bright_text_mask`]）：
/// Tesseract 会把描边当笔画（「等于」认成「2575」），白底课件和亮色画面会把字淹掉。
/// 认不出亮字（黑字白框的字幕）就原样交出去，OCR 自己能认深色字。
pub fn prepare_for_ocr(image: &GrayImage) -> GrayImage {
    const PAD: u32 = 12;
    let (width, height) = image.dimensions();
    let mut out = GrayImage::from_pixel(width + PAD * 2, height + PAD * 2, Luma([255]));
    let mask = bright_text_mask(image);
    for (x, y, pixel) in image.enumerate_pixels() {
        let value = match &mask {
            Some(mask) if mask[(y * width + x) as usize] => 0,
            Some(_) => 255,
            None => pixel.0[0],
        };
        out.put_pixel(x + PAD, y + PAD, Luma([value]));
    }
    out
}

// ---------------------------------------------------------------- 认出的字

fn is_cjk(ch: char) -> bool {
    matches!(ch,
        '\u{3000}'..='\u{303F}' // 中文标点
        | '\u{3040}'..='\u{30FF}' // 假名
        | '\u{3400}'..='\u{4DBF}'
        | '\u{4E00}'..='\u{9FFF}'
        | '\u{F900}'..='\u{FAFF}'
        | '\u{FF00}'..='\u{FFEF}' // 全角
        | '\u{AC00}'..='\u{D7AF}') // 谚文
}

/// OCR 常把描边、竖线认成这些，挂在一行两头的一律去掉。
fn is_edge_junk(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, '|' | '丨' | '_' | '~' | '`' | '¦' | '‖' | '︱')
}

fn tidy_line(line: &str) -> String {
    let line = line.trim_matches(is_edge_junk);
    let chars: Vec<char> = line.chars().collect();
    let mut out = String::new();
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        if !ch.is_whitespace() {
            out.push(ch);
            index += 1;
            continue;
        }
        let mut next = index;
        while next < chars.len() && chars[next].is_whitespace() {
            next += 1;
        }
        // 汉字之间的空格是 OCR 加的（Tesseract 中文常逐字隔开）；挨着西文的留一个。
        let before = out.chars().last();
        let after = chars.get(next).copied();
        let between_cjk = matches!((before, after), (Some(a), Some(b)) if is_cjk(a) && is_cjk(b));
        if !between_cjk && before.is_some() && after.is_some() {
            out.push(' ');
        }
        index = next;
    }
    out
}

/// 把 OCR 的输出收拾成一句：逐行去掉两头的竖线、汉字间多余的空格，再接成一行
/// （汉字和汉字直接接，挨着西文的加空格）。
pub fn tidy_text(raw: &str) -> String {
    let mut out = String::new();
    for line in raw.lines().map(tidy_line).filter(|line| !line.is_empty()) {
        let joins_cjk = matches!(
            (out.chars().last(), line.chars().next()),
            (Some(a), Some(b)) if is_cjk(a) && is_cjk(b)
        );
        if !out.is_empty() && !joins_cjk {
            out.push(' ');
        }
        out.push_str(&line);
    }
    out
}

/// 认出的一句值不值得留：至少两个字，像正常文字的字符占多数。
pub fn caption_is_usable(text: &str) -> bool {
    let visible: Vec<char> = text.chars().filter(|ch| !ch.is_whitespace()).collect();
    if visible.len() < 2 || !visible.iter().any(|ch| ch.is_alphanumeric()) {
        return false;
    }
    let meaningful = visible
        .iter()
        .filter(|ch| crate::pipeline::ocr::is_meaningful_char(**ch))
        .count();
    meaningful as f64 / visible.len() as f64 >= 0.6
}

/// 比较用的写法：只留字母、数字、汉字，西文转小写。
fn comparable(text: &str) -> Vec<char> {
    text.chars()
        .filter(|ch| ch.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

pub(crate) fn edit_distance(a: &[char], b: &[char]) -> usize {
    let mut previous: Vec<usize> = (0..=b.len()).collect();
    let mut current = vec![0; b.len() + 1];
    for (i, left) in a.iter().enumerate() {
        current[0] = i + 1;
        for (j, right) in b.iter().enumerate() {
            let substitute = previous[j] + usize::from(left != right);
            current[j + 1] = substitute.min(previous[j + 1] + 1).min(current[j] + 1);
        }
        std::mem::swap(&mut previous, &mut current);
    }
    previous[b.len()]
}

/// 两次认出的字是不是同一句：一样、差一两个字，或者一句是另一句逐字长出来的开头。
pub fn same_caption(a: &str, b: &str) -> bool {
    let (a, b) = (comparable(a), comparable(b));
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a == b {
        return true;
    }
    let (short, long) = if a.len() <= b.len() {
        (&a, &b)
    } else {
        (&b, &a)
    };
    if short.len() >= 4 && long.starts_with(short) {
        return true;
    }
    let distance = edit_distance(&a, &b) as f64;
    1.0 - distance / a.len().max(b.len()) as f64 >= SAME_CAPTION_SIMILARITY
}

/// 认过字的一句（`text` 为 None 是没认出能用的字）。
#[derive(Debug, Clone, PartialEq)]
pub struct ReadRun {
    pub start: usize,
    pub end: usize,
    pub text: Option<String>,
}

struct Merged {
    start: usize,
    end: usize,
    /// 各种写法和各自停留的帧数，按出现先后。
    variants: Vec<(String, usize)>,
}

impl Merged {
    fn add(&mut self, text: &str, frames: usize) {
        match self.variants.iter_mut().find(|(seen, _)| seen == text) {
            Some((_, total)) => *total += frames,
            None => self.variants.push((text.to_string(), frames)),
        }
    }

    /// 停留最久的写法；滚动字幕逐字长出来的，取长全了的那句。
    fn best_text(&self) -> String {
        let Some((best, _)) = self.variants.iter().max_by(|a, b| {
            a.1.cmp(&b.1)
                .then(a.0.chars().count().cmp(&b.0.chars().count()))
        }) else {
            return String::new();
        };
        let stem = comparable(best);
        self.variants
            .iter()
            .filter(|(text, _)| {
                let full = comparable(text);
                stem.len() >= 4 && full.len() > stem.len() && full.starts_with(&stem)
            })
            .max_by_key(|(text, _)| text.chars().count())
            .map(|(text, _)| text.clone())
            .unwrap_or_else(|| best.clone())
    }
}

/// 把一句句认过字的帧合成带时间轴的字幕：相邻（中间空白或乱码不超过 1 秒）而且字差不多的
/// 合成一句。
pub fn merge_runs(runs: &[ReadRun], interval_ms: i64) -> Vec<SubSegment> {
    let mut merged: Vec<Merged> = Vec::new();
    for run in runs {
        let Some(text) = run.text.as_deref() else {
            continue;
        };
        let frames = run.end.saturating_sub(run.start).max(1);
        if let Some(last) = merged.last_mut() {
            let close = run.start.saturating_sub(last.end) <= MERGE_GAP_FRAMES;
            let latest = last.variants.last().map(|(text, _)| text.as_str());
            if close && latest.is_some_and(|latest| same_caption(latest, text)) {
                last.end = last.end.max(run.end);
                last.add(text, frames);
                continue;
            }
        }
        let mut group = Merged {
            start: run.start,
            end: run.end.max(run.start + 1),
            variants: Vec::new(),
        };
        group.add(text, frames);
        merged.push(group);
    }
    merged
        .into_iter()
        .map(|group| SubSegment {
            start_ms: group.start as i64 * interval_ms,
            end_ms: group.end as i64 * interval_ms,
            text: group.best_text(),
        })
        .filter(|segment| !segment.text.is_empty())
        .collect()
}

// ---------------------------------------------------------------- 桌面：ffmpeg 采帧 + 本机 OCR

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop {
    use super::*;
    use crate::db::Db;
    use crate::error::{AppError, AppResult};
    use crate::sidecar::{resolve, FFMPEG};
    use futures_util::StreamExt;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::io::AsyncReadExt;

    /// 找位置时同时截几帧。
    const LOCATE_CONCURRENCY: usize = 4;
    /// 同时认几句：OCR 吃 CPU，留点给播放。
    const READ_CONCURRENCY: usize = 3;

    fn cancelled() -> AppError {
        AppError::Other("已停止".into())
    }

    /// 截一帧，按滤镜处理后以灰度图读回（PNG 走管道，不落地）。
    async fn grab_gray(video: &Path, at_ms: i64, filters: &str) -> AppResult<GrayImage> {
        let ffmpeg = resolve(&FFMPEG, None)?;
        let output = crate::sidecar::command(&ffmpeg)
            .args(["-hide_banner", "-nostdin", "-loglevel", "error", "-ss"])
            .arg(format!("{:.3}", at_ms as f64 / 1000.0))
            .arg("-i")
            .arg(video)
            .args(["-an", "-sn", "-frames:v", "1", "-vf", filters])
            .args(["-f", "image2pipe", "-c:v", "png", "pipe:1"])
            .kill_on_drop(true)
            .output()
            .await
            .map_err(|error| AppError::Pipeline(format!("ffmpeg spawn: {error}")))?;
        if !output.status.success() || output.stdout.is_empty() {
            return Err(AppError::Pipeline(format!(
                "ffmpeg 截帧失败：{}",
                String::from_utf8_lossy(&output.stderr).trim()
            )));
        }
        let image = image::load_from_memory_with_format(&output.stdout, image::ImageFormat::Png)
            .map_err(|error| AppError::Pipeline(format!("读不了截图：{error}")))?;
        Ok(image.to_luma8())
    }

    /// 在整段视频里均匀截几十帧的下半部分，找出字幕条。
    async fn locate(
        video: &Path,
        duration_ms: i64,
        cancel: &AtomicBool,
        on_progress: &mut (dyn FnMut(HardSubProgress) + Send),
    ) -> AppResult<Option<ScanGeometry>> {
        let filters = format!(
            "crop=iw:ih*{search:.4}:0:ih*{SEARCH_TOP:.4},scale={LOCATE_WIDTH}:-2,format=gray",
            search = 1.0 - SEARCH_TOP
        );
        // 避开开头结尾各 3%：片头片尾常是整屏的字。
        let times: Vec<i64> = (0..LOCATE_SAMPLES)
            .map(|index| {
                let share = 0.03 + 0.94 * (index as f64 + 0.5) / LOCATE_SAMPLES as f64;
                (duration_ms as f64 * share) as i64
            })
            .collect();
        let total = times.len();
        let mut grabs = futures_util::stream::iter(
            times
                .into_iter()
                .map(|at_ms| grab_gray(video, at_ms, &filters)),
        )
        .buffered(LOCATE_CONCURRENCY);
        let mut frames = Vec::new();
        let mut last_error = None;
        let mut done = 0;
        while let Some(frame) = grabs.next().await {
            if cancel.load(Ordering::SeqCst) {
                return Err(cancelled());
            }
            done += 1;
            on_progress(HardSubProgress::Locate { done, total });
            match frame {
                Ok(frame) => frames.push(frame),
                Err(error) => last_error = Some(error),
            }
        }
        if frames.is_empty() {
            return Err(last_error.unwrap_or_else(|| AppError::Pipeline("截不到画面".into())));
        }
        let (width, height) = frames[0].dimensions();
        let spacing_ms = (duration_ms as f64 * 0.94 / LOCATE_SAMPLES as f64) as i64;
        Ok(locate_band(&frames, spacing_ms).map(|band| scan_geometry(band, width, height)))
    }

    /// 一句字幕和存在临时目录里、收拾好待认的那一帧。
    struct RunFile {
        start: usize,
        end: usize,
        path: PathBuf,
    }

    /// 从头到尾每秒两帧只采字幕条，字变了才留一帧。`hwaccel` 打开时交给硬件解码。
    async fn scan_once(
        video: &Path,
        geometry: ScanGeometry,
        hwaccel: bool,
        work_dir: &Path,
        total_hint: usize,
        cancel: &AtomicBool,
        on_progress: &mut (dyn FnMut(HardSubProgress) + Send),
    ) -> AppResult<Vec<RunFile>> {
        let ffmpeg = resolve(&FFMPEG, None)?;
        let (width, height) = (geometry.width_px, geometry.height_px);
        let filters = format!(
            "fps={fps},crop=iw:ih*{h:.4}:0:ih*{y:.4},scale={width}:{height},format=gray",
            fps = 1000 / SCAN_INTERVAL_MS,
            h = geometry.height,
            y = geometry.top,
        );
        let mut command = crate::sidecar::command(&ffmpeg);
        command.args(["-hide_banner", "-nostdin"]);
        if hwaccel {
            command.args(["-hwaccel", "auto"]);
        }
        let mut child = command
            .arg("-i")
            .arg(video)
            .args(["-an", "-sn", "-vf", &filters, "-f", "rawvideo", "pipe:1"])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| AppError::Pipeline(format!("ffmpeg spawn: {error}")))?;
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| AppError::Pipeline("ffmpeg stdout unavailable".into()))?;

        let frame_size = width as usize * height as usize;
        let mut buffer = vec![0_u8; frame_size];
        let mut tracker = RunTracker::default();
        let mut runs = Vec::new();
        let mut read = 0_usize;
        let save = |run: FinishedRun, runs: &mut Vec<RunFile>| -> AppResult<()> {
            let path = work_dir.join(format!("run_{:06}.png", run.start));
            prepare_for_ocr(&run.frame)
                .save(&path)
                .map_err(|error| AppError::Pipeline(format!("存不了待认的帧：{error}")))?;
            runs.push(RunFile {
                start: run.start,
                end: run.end,
                path,
            });
            Ok(())
        };
        loop {
            if cancel.load(Ordering::SeqCst) {
                let _ = child.kill().await;
                return Err(cancelled());
            }
            match stdout.read_exact(&mut buffer).await {
                Ok(_) => {
                    let frame = GrayImage::from_raw(width, height, buffer.clone())
                        .ok_or_else(|| AppError::Pipeline("帧大小不对".into()))?;
                    if let Some(run) = tracker.push(frame) {
                        save(run, &mut runs)?;
                    }
                    read += 1;
                    if read.is_multiple_of(20) {
                        on_progress(HardSubProgress::Scan {
                            done: read.min(total_hint),
                            total: total_hint,
                        });
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
                Err(error) => return Err(AppError::Pipeline(format!("ffmpeg read: {error}"))),
            }
        }
        if let Some(run) = tracker.finish() {
            save(run, &mut runs)?;
        }
        let status = child.wait().await;
        if !matches!(&status, Ok(status) if status.success()) {
            return Err(AppError::Pipeline(format!(
                "ffmpeg 扫描画面中途退出：{status:?}"
            )));
        }
        on_progress(HardSubProgress::Scan {
            done: total_hint,
            total: total_hint,
        });
        Ok(runs)
    }

    /// 先试硬件解码，解不动（中途退出）再软解重来。
    async fn scan(
        video: &Path,
        geometry: ScanGeometry,
        work_dir: &Path,
        total_hint: usize,
        cancel: &AtomicBool,
        on_progress: &mut (dyn FnMut(HardSubProgress) + Send),
    ) -> AppResult<Vec<RunFile>> {
        match scan_once(
            video,
            geometry,
            true,
            work_dir,
            total_hint,
            cancel,
            on_progress,
        )
        .await
        {
            Ok(runs) => Ok(runs),
            Err(_) if !cancel.load(Ordering::SeqCst) => {
                scan_once(
                    video,
                    geometry,
                    false,
                    work_dir,
                    total_hint,
                    cancel,
                    on_progress,
                )
                .await
            }
            Err(error) => Err(error),
        }
    }

    /// 认出视频里烧进画面的字幕，返回带时间轴的句子（按时间排）。
    /// 没找到字幕条返回空表；`work_dir` 放待认的帧，用完删掉。
    pub async fn extract(
        db: &Db,
        video: &Path,
        work_dir: &Path,
        duration_ms: i64,
        cancel: &AtomicBool,
        on_progress: &mut (dyn FnMut(HardSubProgress) + Send),
    ) -> AppResult<Vec<SubSegment>> {
        let Some(geometry) = locate(video, duration_ms, cancel, on_progress).await? else {
            return Ok(Vec::new());
        };
        let _ = tokio::fs::remove_dir_all(work_dir).await;
        tokio::fs::create_dir_all(work_dir).await?;
        let result = read_all(
            db,
            video,
            geometry,
            work_dir,
            duration_ms,
            cancel,
            on_progress,
        )
        .await;
        let _ = tokio::fs::remove_dir_all(work_dir).await;
        result
    }

    async fn read_all(
        db: &Db,
        video: &Path,
        geometry: ScanGeometry,
        work_dir: &Path,
        duration_ms: i64,
        cancel: &AtomicBool,
        on_progress: &mut (dyn FnMut(HardSubProgress) + Send),
    ) -> AppResult<Vec<SubSegment>> {
        let total_frames = (duration_ms / SCAN_INTERVAL_MS).max(1) as usize;
        let runs = scan(video, geometry, work_dir, total_frames, cancel, on_progress).await?;
        let langs = crate::commands::tools::ocr_langs(db).await;
        let total = runs.len();
        on_progress(HardSubProgress::Read { done: 0, total });
        let mut reads = futures_util::stream::iter(runs.into_iter().map(|run| {
            let langs = langs.clone();
            async move {
                let text = crate::commands::tools::run_local_ocr(db, &run.path, &langs).await;
                (run, text)
            }
        }))
        .buffered(READ_CONCURRENCY);
        let mut read = Vec::with_capacity(total);
        let mut first_error = None;
        while let Some((run, text)) = reads.next().await {
            if cancel.load(Ordering::SeqCst) {
                return Err(cancelled());
            }
            let text = match text {
                Ok(text) => Some(tidy_text(&text)).filter(|text| caption_is_usable(text)),
                Err(error) => {
                    first_error.get_or_insert(error);
                    None
                }
            };
            read.push(ReadRun {
                start: run.start,
                end: run.end,
                text,
            });
            on_progress(HardSubProgress::Read {
                done: read.len(),
                total,
            });
        }
        // 一句都没认出来而且 OCR 报过错（没装、模型没下），把原因报出去，别说成「没有字幕」。
        if read.iter().all(|run| run.text.is_none()) {
            if let Some(error) = first_error {
                return Err(error);
            }
        }
        Ok(merge_runs(&read, SCAN_INTERVAL_MS))
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub use desktop::extract;

#[cfg(test)]
mod tests {
    use super::*;

    /// 一张深色底、中间一条白「字」的图：每个「字」是几道竖笔画。
    fn caption_frame(width: u32, height: u32, rows: std::ops::Range<u32>, seed: u32) -> GrayImage {
        let mut image = GrayImage::from_pixel(width, height, Luma([40]));
        let text_width = width / 2;
        let left = (width - text_width) / 2;
        for y in rows {
            for x in left..left + text_width {
                // 笔画位置随 seed 变：不同的句子笔画排布不同。
                let phase = (x - left + seed * 7) % 11;
                if phase < 3 || (seed % 2 == 1 && phase == 6) {
                    image.put_pixel(x, y, Luma([235]));
                }
            }
        }
        image
    }

    #[test]
    fn finds_a_centered_changing_caption_band() {
        let frames: Vec<GrayImage> = (0..12)
            .map(|index| caption_frame(640, 160, 120..140, index * 3))
            .collect();
        let band = locate_band(&frames, 60_000).expect("band");
        assert!(band.top <= 120 && band.top >= 110, "{band:?}");
        assert!(band.bottom >= 140 && band.bottom <= 150, "{band:?}");
        assert_eq!(band.line_height, 20);
    }

    #[test]
    fn ignores_a_static_logo_and_left_aligned_text() {
        // 居中但一直不变的台标。
        let logo: Vec<GrayImage> = (0..12)
            .map(|_| caption_frame(640, 160, 60..76, 5))
            .collect();
        assert_eq!(locate_band(&logo, 60_000), None);
        // 左对齐的课件正文：重心不在中间。
        let left: Vec<GrayImage> = (0..12)
            .map(|index| {
                let mut image = GrayImage::from_pixel(640, 160, Luma([40]));
                for y in 100..120 {
                    for x in 20..240 {
                        if (x + index * 5) % 9 < 3 {
                            image.put_pixel(x, y, Luma([235]));
                        }
                    }
                }
                image
            })
            .collect();
        assert_eq!(locate_band(&left, 60_000), None);
        // 画面下方什么都没有。
        let blank: Vec<GrayImage> = (0..12)
            .map(|_| GrayImage::from_pixel(640, 160, Luma([40])))
            .collect();
        assert_eq!(locate_band(&blank, 60_000), None);
    }

    #[test]
    fn two_line_captions_become_one_band() {
        let frames: Vec<GrayImage> = (0..12)
            .map(|index| {
                let mut image = caption_frame(640, 200, 120..138, index * 3);
                let second = caption_frame(640, 200, 148..166, index * 5 + 1);
                for y in 148..166 {
                    for x in 0..640 {
                        image.put_pixel(x, y, *second.get_pixel(x, y));
                    }
                }
                image
            })
            .collect();
        let band = locate_band(&frames, 60_000).expect("band");
        assert!(band.top <= 120 && band.bottom >= 166, "{band:?}");
    }

    #[test]
    fn geometry_scales_the_line_to_a_readable_height() {
        // 16:9 的整帧，下面 45% 截成 640×162；字幕条在 130..150，一行 14 像素高。
        let geometry = scan_geometry(
            Band {
                top: 130,
                bottom: 150,
                line_height: 14,
            },
            640,
            162,
        );
        assert!((geometry.top - (0.55 + 130.0 / 162.0 * 0.45)).abs() < 1e-9);
        assert!((geometry.height - 20.0 / 162.0 * 0.45).abs() < 1e-9);
        // 640 × 32 / 14 ≈ 1463。
        assert_eq!(geometry.width_px, 1462);
        assert_eq!(geometry.width_px % 2, 0);
        assert_eq!(geometry.height_px % 2, 0);
        // 字幕条在整帧里的高宽比不变：20 / 640 × (1462 / 1) ≈ 46。
        assert!((44..=48).contains(&geometry.height_px), "{geometry:?}");
        // 很大的字不会缩到 640 以下，很小的字不会放到 1920 以上。
        let big = scan_geometry(
            Band {
                top: 0,
                bottom: 60,
                line_height: 50,
            },
            640,
            162,
        );
        assert_eq!(big.width_px, 640);
        let tiny = scan_geometry(
            Band {
                top: 0,
                bottom: 10,
                line_height: 4,
            },
            640,
            162,
        );
        assert_eq!(tiny.width_px, 1920);
    }

    #[test]
    fn tracker_keeps_one_frame_per_caption() {
        let mut tracker = RunTracker::default();
        let blank = GrayImage::from_pixel(640, 40, Luma([40]));
        let first = caption_frame(640, 40, 10..30, 1);
        let second = caption_frame(640, 40, 10..30, 4);
        let mut finished = Vec::new();
        let sequence = [
            &blank, &first, &first, &first, &second, &second, &blank, &blank, &second,
        ];
        for frame in sequence {
            finished.extend(tracker.push(frame.clone()));
        }
        finished.extend(tracker.finish());
        let spans: Vec<(usize, usize)> = finished.iter().map(|run| (run.start, run.end)).collect();
        assert_eq!(spans, vec![(1, 4), (4, 6), (8, 9)]);
    }

    #[test]
    fn fingerprint_tolerates_noise_but_not_a_new_line() {
        let base = caption_frame(640, 40, 10..30, 2);
        let mut noisy = base.clone();
        for (index, pixel) in noisy.pixels_mut().enumerate() {
            if index % 97 == 0 {
                pixel.0[0] = pixel.0[0].saturating_add(20);
            }
        }
        assert!(!fingerprint(&base).differs_from(&fingerprint(&noisy)));
        let other = caption_frame(640, 40, 10..30, 7);
        assert!(fingerprint(&base).differs_from(&fingerprint(&other)));
        assert!(fingerprint(&GrayImage::from_pixel(640, 40, Luma([40]))).is_blank());
    }

    /// 一个「口」字形的亮笔画，外面一圈黑描边，画在 `background` 上。
    fn outlined_glyph(background: u8) -> GrayImage {
        let mut image = GrayImage::from_pixel(60, 24, Luma([background]));
        for y in 4..20 {
            for x in 20..40 {
                image.put_pixel(x, y, Luma([10]));
            }
        }
        for y in 6..18 {
            for x in 22..38 {
                let stroke = !(9..15).contains(&y) || !(25..35).contains(&x);
                image.put_pixel(x, y, Luma([if stroke { 240 } else { 10 }]));
            }
        }
        image
    }

    #[test]
    fn keeps_only_the_outlined_strokes_for_ocr() {
        const PAD: u32 = 12;
        for background in [40, 245] {
            let prepared = prepare_for_ocr(&outlined_glyph(background));
            assert_eq!(prepared.dimensions(), (84, 48));
            let at = |x: u32, y: u32| prepared.get_pixel(x + PAD, y + PAD).0[0];
            assert_eq!(at(23, 7), 0, "笔画变黑（底色 {background}）");
            assert_eq!(at(21, 5), 255, "描边变白（底色 {background}）");
            assert_eq!(at(30, 12), 255, "口字中间变白（底色 {background}）");
            assert_eq!(at(5, 5), 255, "背景变白（底色 {background}）");
        }
        // 白框黑字：没有亮字，原样交出去让 OCR 认深色字。
        let mut boxed = GrayImage::from_pixel(60, 24, Luma([230]));
        boxed.put_pixel(30, 12, Luma([20]));
        let prepared = prepare_for_ocr(&boxed);
        assert_eq!(prepared.get_pixel(42, 24).0[0], 20);
        assert_eq!(prepared.get_pixel(20, 20).0[0], 230);
    }

    #[test]
    fn tidies_ocr_spacing_and_edge_junk() {
        assert_eq!(tidy_text("今 天 我 们 来 讲\n"), "今天我们来讲");
        assert_eq!(tidy_text("| P(A|B) 等于 A 和 B |"), "P(A|B) 等于 A 和 B");
        assert_eq!(tidy_text("这一步很多同学\n会搞混"), "这一步很多同学会搞混");
        assert_eq!(
            tidy_text("贝叶斯定理\nBayes' theorem"),
            "贝叶斯定理 Bayes' theorem"
        );
        assert_eq!(tidy_text("  丨  \n"), "");
    }

    #[test]
    fn usable_captions_need_real_text() {
        assert!(caption_is_usable("好的"));
        assert!(caption_is_usable("P(A|B) 等于 A 和 B"));
        assert!(!caption_is_usable("。"));
        assert!(!caption_is_usable("—·"));
        assert!(!caption_is_usable("§¥«»~^`"));
    }

    #[test]
    fn same_caption_allows_small_ocr_differences_and_growth() {
        assert!(same_caption(
            "今天我们来讲贝叶斯定理",
            "今天我们来讲贝叶斯定理。"
        ));
        assert!(same_caption(
            "今天我们来讲贝叶斯定理",
            "今天我们来讲贝叶靳定理"
        ));
        assert!(same_caption("今天我们来", "今天我们来讲贝叶斯定理"));
        assert!(!same_caption(
            "今天我们来讲贝叶斯定理",
            "先回顾一下条件概率的定义"
        ));
        assert!(!same_caption("好的", "好吧"));
    }

    #[test]
    fn merges_neighbouring_reads_of_the_same_caption() {
        let run = |start, end, text: Option<&str>| ReadRun {
            start,
            end,
            text: text.map(str::to_string),
        };
        let runs = vec![
            run(2, 3, Some("今天我们来讲贝叶靳定理")),
            run(3, 8, Some("今天我们来讲贝叶斯定理")),
            run(8, 9, None),
            run(9, 10, Some("今天我们来讲贝叶斯定理")),
            run(10, 16, Some("先回顾一下条件概率的定义")),
            // 隔了 3 秒又出现同一句：是另一次说的，不合并。
            run(22, 26, Some("先回顾一下条件概率的定义")),
            // 滚动字幕：逐字长出来。
            run(30, 32, Some("我们看一个")),
            run(32, 35, Some("我们看一个具体的例子")),
        ];
        let merged = merge_runs(&runs, 500);
        let simple: Vec<(i64, i64, &str)> = merged
            .iter()
            .map(|segment| (segment.start_ms, segment.end_ms, segment.text.as_str()))
            .collect();
        assert_eq!(
            simple,
            vec![
                (1000, 5000, "今天我们来讲贝叶斯定理"),
                (5000, 8000, "先回顾一下条件概率的定义"),
                (11000, 13000, "先回顾一下条件概率的定义"),
                (15000, 17500, "我们看一个具体的例子"),
            ]
        );
    }

    /// 端到端：拿 ffmpeg 现做一段烧了中文字幕的视频，跑一遍找位置、扫描、认字、合并。
    /// 需要 ffmpeg（带 libass）、tesseract 和中文字库：`cargo test hard_subtitle -- --ignored`。
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[tokio::test]
    #[ignore]
    async fn reads_burned_in_subtitles_end_to_end() {
        let dir = std::env::temp_dir().join(format!("hardsub-e2e-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let srt = dir.join("subs.srt");
        std::fs::write(
            &srt,
            "1\n00:00:01,000 --> 00:00:04,000\n今天我们来讲贝叶斯定理\n\n\
             2\n00:00:04,000 --> 00:00:07,500\n先回顾一下条件概率的定义\n\n\
             3\n00:00:08,500 --> 00:00:12,000\n这一步很多同学会搞混\n\n\
             4\n00:00:13,000 --> 00:00:17,000\n我们看一个具体的例子\n",
        )
        .unwrap();
        let video = dir.join("lecture.mp4");
        let status = std::process::Command::new("ffmpeg")
            .current_dir(&dir)
            .args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i"])
            .arg("color=c=0x2a3b4c:s=1280x720:d=18,drawbox=x=80:y=200:w=600:h=300:color=0x445566:t=fill")
            .args(["-vf", "subtitles=subs.srt:force_style='FontName=WenQuanYi Zen Hei,FontSize=22,Outline=2'"])
            .args(["-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "25"])
            .arg(&video)
            .status()
            .unwrap();
        assert!(status.success());

        let db = crate::db::Db::connect_and_migrate(&dir.join("t.db"))
            .await
            .unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let mut phases = Vec::new();
        let segments = extract(
            &db,
            &video,
            &dir.join("work"),
            18_000,
            &cancel,
            &mut |progress| phases.push(progress),
        )
        .await
        .unwrap();
        // 本机 OCR 偶尔认错一两个字（「搞」认成「摘」），按同一句比。
        let expected = [
            "今天我们来讲贝叶斯定理",
            "先回顾一下条件概率的定义",
            "这一步很多同学会搞混",
            "我们看一个具体的例子",
        ];
        assert_eq!(segments.len(), expected.len(), "{segments:?}");
        for (segment, expected) in segments.iter().zip(expected) {
            assert!(same_caption(&segment.text, expected), "{segments:?}");
        }
        assert!((500..=1500).contains(&segments[0].start_ms), "{segments:?}");
        assert!((7000..=8000).contains(&segments[1].end_ms), "{segments:?}");
        assert!(phases
            .iter()
            .any(|phase| matches!(phase, HardSubProgress::Read { .. })));
        assert!(!dir.join("work").exists(), "临时帧用完删掉");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
