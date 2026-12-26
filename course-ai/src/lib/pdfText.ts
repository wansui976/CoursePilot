/**
 * 把 pdf.js 取出的文字片段排回一段一段的正文（纯函数，不依赖 pdf.js，方便测试）。
 *
 * PDF 里没有「段落」，只有一个个定位好的字串。这里按内容流的顺序拼成行，
 * 去掉每页重复的页眉页脚和页码，再按行距、缩进、字号把行并成段；
 * 字号明显大于正文的短段当标题，书签（目录）上的条目按书签的级别标成标题。
 */
import type { DraftBlock, DraftPage, OutlineEntry, VisualPage } from "./documents";

/** pdf.js 一个文字片段，坐标是 PDF 用户空间（原点在左下，y 向上）。 */
export interface TextRun {
  str: string;
  x: number;
  y: number;
  width: number;
  /** 字号（取变换矩阵的纵向缩放）。 */
  size: number;
  /** pdf.js 标的「这一片之后换行」。 */
  eol: boolean;
}

export interface TextLine {
  text: string;
  x: number;
  /** 基线。 */
  y: number;
  right: number;
  size: number;
}

/** 排好的一段，还带着字号（判断标题用）。 */
export interface LaidBlock {
  text: string;
  size: number;
  lines: number;
}

const CJK_RE =
  /[\u2e80-\u2fff\u3000-\u303f\u3040-\u30ff\u3100-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/;

function isCjk(char: string | undefined): boolean {
  return char != null && CJK_RE.test(char);
}

/** 两段文字接起来：中文之间直接接，西文之间补空格，行尾连字符断开的词接回去。 */
export function joinText(left: string, right: string): string {
  const a = left.trimEnd();
  const b = right.trimStart();
  if (!a) return b;
  if (!b) return a;
  const last = a[a.length - 1];
  const beforeLast = a[a.length - 2];
  const first = b[0];
  if (last === "-" && /[A-Za-z]/.test(beforeLast ?? "") && /[a-z]/.test(first)) {
    return a.slice(0, -1) + b;
  }
  if (isCjk(last) || isCjk(first)) return a + b;
  return `${a} ${b}`;
}

/** 按内容流顺序把片段拼成行：pdf.js 标了换行，或者基线跳了半个字高，就起新的一行。 */
export function runsToLines(runs: TextRun[]): TextLine[] {
  const lines: TextLine[] = [];
  let current: (TextLine & { sizes: number[] }) | null = null;
  const close = () => {
    if (current && current.text.trim()) {
      const sizes = current.sizes.slice().sort((a, b) => a - b);
      lines.push({
        text: current.text.replace(/\s+/g, " ").trim(),
        x: current.x,
        y: current.y,
        right: current.right,
        size: sizes[Math.floor(sizes.length / 2)] ?? current.size,
      });
    }
    current = null;
  };
  for (const run of runs) {
    const blank = run.str.trim() === "";
    if (current && !blank) {
      const tolerance = Math.max(run.size, current.size) * 0.5;
      if (Math.abs(run.y - current.y) > tolerance) close();
    }
    if (blank) {
      if (current && run.str.length > 0) current.text += " ";
      if (run.eol) close();
      continue;
    }
    if (!current) {
      current = {
        text: run.str,
        x: run.x,
        y: run.y,
        right: run.x + run.width,
        size: run.size,
        sizes: [run.size],
      };
    } else {
      const gap = run.x - current.right;
      const last = current.text[current.text.length - 1];
      const needsSpace =
        gap > run.size * 0.25 && last !== " " && !isCjk(last) && !isCjk(run.str[0]);
      current.text += (needsSpace ? " " : "") + run.str;
      current.right = Math.max(current.right, run.x + run.width);
      current.x = Math.min(current.x, run.x);
      current.sizes.push(run.size);
    }
    if (run.eol) close();
  }
  close();
  return lines;
}

const PAGE_NUMBER_RE =
  /^[\s\-—–·•|[\]()（）]*((第\s*)?\d{1,4}(\s*页)?|[ivxlcdm]{1,7}|page\s*\d{1,4}|\d{1,4}\s*\/\s*\d{1,4})[\s\-—–·•|[\]()（）]*$/i;

/** 页眉页脚比较用的写法：去掉数字和空白（页码、章节号常跟着变）。 */
function headerKey(text: string): string {
  return text.replace(/[\d\s]/g, "").toLowerCase();
}

/**
 * 去掉每页顶上、底下的页码和重复的页眉页脚（书名、章名、出版社）。
 * 只看每页最上面、最下面那一行（行多的页各看两行）；同一行文字在四分之一以上的页上
 * 出现在同一边，才算页眉页脚。
 */
export function stripRunningHeaders(pages: TextLine[][]): TextLine[][] {
  const edges = (lines: TextLine[]) => {
    const sorted = lines.slice().sort((a, b) => b.y - a.y);
    const depth = sorted.length >= 6 ? 2 : 1;
    const top = sorted.slice(0, Math.min(depth, sorted.length));
    const bottom = sorted.slice(Math.max(top.length, sorted.length - depth));
    return { top, bottom };
  };
  const counts = new Map<string, number>();
  if (pages.length >= 4) {
    for (const lines of pages) {
      const seen = new Set<string>();
      const { top, bottom } = edges(lines);
      for (const [side, group] of [["top", top], ["bottom", bottom]] as const) {
        for (const line of group) {
          const key = `${side}:${headerKey(line.text)}`;
          if (headerKey(line.text).length < 2 || seen.has(key)) continue;
          seen.add(key);
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
    }
  }
  const threshold = Math.max(3, Math.ceil(pages.length / 4));
  return pages.map((lines) => {
    const { top, bottom } = edges(lines);
    const side = new Map<TextLine, "top" | "bottom">([
      ...top.map((line) => [line, "top"] as const),
      ...bottom.map((line) => [line, "bottom"] as const),
    ]);
    return lines.filter((line) => {
      const where = side.get(line);
      if (!where) return true;
      if (PAGE_NUMBER_RE.test(line.text)) return false;
      const key = headerKey(line.text);
      return !(key.length >= 2 && (counts.get(`${where}:${key}`) ?? 0) >= threshold);
    });
  });
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** 出现最多的那个值（四舍五入到半磅）。 */
function mode(values: number[]): number {
  const counts = new Map<number, number>();
  let best = values[0] ?? 0;
  let bestCount = 0;
  for (const value of values) {
    const key = Math.round(value * 2) / 2;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (count > bestCount) {
      best = key;
      bestCount = count;
    }
  }
  return best;
}

/**
 * 一页的行并成段。另起一段的信号：字号变了、行距明显拉大、往回跳（换栏）、
 * 首行缩进（中文段首空两格）、上一行没写满（段落最后一行）。
 */
export function linesToBlocks(lines: TextLine[]): LaidBlock[] {
  if (lines.length === 0) return [];
  const leftMargin = mode(lines.map((line) => line.x));
  const pageRight = Math.max(...lines.map((line) => line.right));
  const blocks: LaidBlock[] = [];
  let current: { parts: string[]; sizes: number[] } | null = null;
  let previous: TextLine | null = null;
  const close = () => {
    if (current) {
      const text = current.parts.reduce((acc, part) => joinText(acc, part), "").trim();
      if (text) blocks.push({ text, size: median(current.sizes), lines: current.parts.length });
    }
    current = null;
  };
  for (const line of lines) {
    let fresh = current == null;
    if (previous && current) {
      const size = Math.max(previous.size, line.size);
      const gap = previous.y - line.y;
      const sizeChanged = Math.abs(line.size - previous.size) > previous.size * 0.15;
      const wideGap = gap > size * 1.9;
      const wentUp = gap < -size * 0.5;
      const indented = line.x > leftMargin + line.size * 1.2 && line.x - previous.x > line.size * 0.8;
      const previousShort = previous.right < pageRight - previous.size * 3;
      fresh = sizeChanged || wideGap || wentUp || indented || previousShort;
    }
    if (fresh) close();
    if (!current) current = { parts: [], sizes: [] };
    (current as { parts: string[]; sizes: number[] }).parts.push(line.text);
    (current as { parts: string[]; sizes: number[] }).sizes.push(line.size);
    previous = line;
  }
  close();
  return blocks;
}

const HEADING_MAX_CHARS = 60;
const PATTERN_HEADING_MAX_CHARS = 30;
const CN_NUMERAL = "一二三四五六七八九十百零〇两";

/** 按写法认标题（字号和正文一样的书也常这么写）：第X章 / 第X节 / 1.2 标题 / 一、标题。 */
export function patternHeadingLevel(text: string): number | null {
  const t = text.trim();
  if (t.length > PATTERN_HEADING_MAX_CHARS || /[。，；：:,;]$/.test(t)) return null;
  if (new RegExp(`^第[${CN_NUMERAL}\\d]+[章篇部编]`).test(t)) return 1;
  if (/^(chapter|part)\s+[\dIVXLC]+\b/i.test(t)) return 1;
  if (new RegExp(`^第[${CN_NUMERAL}\\d]+节`).test(t)) return 2;
  if (/^\d+\.\d+\.\d+\s*\S/.test(t)) return 3;
  if (/^\d+\.\d+\s*[^\d.\s]/.test(t)) return 2;
  if (new RegExp(`^[${CN_NUMERAL}]+、\\S`).test(t)) return 3;
  return null;
}

/**
 * 全书一起定标题级别：比正文大两成以上的短段是标题，字号越大级别越高（最多三级）；
 * 字号认不出时按写法认。`offset` 是书签已经占掉的级数（书签认的标题在它之上）。
 */
export function assignHeadings(pages: LaidBlock[][], offset = 0): DraftBlock[][] {
  const weighted: number[] = [];
  for (const blocks of pages) {
    for (const block of blocks) {
      const weight = Math.min(50, Math.ceil(block.text.length / 20));
      for (let i = 0; i < weight; i += 1) weighted.push(block.size);
    }
  }
  const body = mode(weighted);
  const isSizeHeading = (block: LaidBlock) =>
    body > 0 && block.size >= body * 1.2 && block.text.length <= HEADING_MAX_CHARS && block.lines <= 3;
  const headingSizes = [
    ...new Set(
      pages.flatMap((blocks) =>
        blocks.filter(isSizeHeading).map((block) => Math.round(block.size * 2) / 2),
      ),
    ),
  ]
    .sort((a, b) => b - a)
    .slice(0, 3);
  return pages.map((blocks) =>
    blocks.map((block) => {
      const rounded = Math.round(block.size * 2) / 2;
      const rank = isSizeHeading(block) ? headingSizes.indexOf(rounded) : -1;
      if (rank >= 0) return { text: block.text, heading: Math.min(6, offset + rank + 1) };
      const pattern = block.lines === 1 ? patternHeadingLevel(block.text) : null;
      if (pattern != null) return { text: block.text, heading: Math.min(6, offset + pattern) };
      return { text: block.text };
    }),
  );
}

/** 比较标题用：去掉空白和标点。 */
export function titleKey(text: string): string {
  return text.replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();
}

/**
 * 把书签（目录）条目对到正文上：在那一页找开头就是这个标题的段，标成书签的级别；
 * 标题和后面的正文并在了同一段里就拆开。那一页上找不到（标题是图片、或者书签指偏了一页）
 * 就在那一页最前面补一个标题段——阅读器、章节、AI 都靠它看出这里开始了新的一章。
 */
export function applyOutline(pages: DraftPage[], outline: OutlineEntry[]): DraftPage[] {
  const out = pages.map((page) => ({ number: page.number, blocks: page.blocks.slice() }));
  const byNumber = new Map(out.map((page) => [page.number, page]));
  for (const entry of outline) {
    const page = byNumber.get(entry.page);
    const key = titleKey(entry.title);
    if (!page || key.length === 0) continue;
    let matched = false;
    for (let index = 0; index < page.blocks.length; index += 1) {
      const block = page.blocks[index];
      const blockKey = titleKey(block.text);
      if (blockKey.length === 0) continue;
      if (blockKey === key || (blockKey.length >= key.length * 0.6 && key.startsWith(blockKey))) {
        page.blocks[index] = { text: block.text, heading: entry.level };
        matched = true;
        break;
      }
      if (blockKey.startsWith(key) && block.text.length > entry.title.length) {
        // 标题和正文挤在一段：按标题的字数切开。
        const cut = splitAfterTitle(block.text, key);
        if (cut) {
          page.blocks.splice(index, 1, { text: cut[0], heading: entry.level }, { text: cut[1] });
          matched = true;
          break;
        }
      }
    }
    if (!matched) page.blocks.unshift({ text: entry.title.trim(), heading: entry.level });
  }
  return out;
}

/** 在 text 里找到标题 key 结束的位置，切成 [标题, 余下正文]。 */
function splitAfterTitle(text: string, key: string): [string, string] | null {
  let consumed = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (titleKey(text[index]).length > 0) consumed += 1;
    if (consumed === key.length) {
      const head = text.slice(0, index + 1).trim();
      const rest = text.slice(index + 1).trim();
      return rest ? [head, rest] : null;
    }
  }
  return null;
}

/** 整本书的平均每页字数低于这个，多半是扫描件（每页一张图）。 */
export const SCANNED_CHARS_PER_PAGE = 20;

export function looksScanned(pages: DraftPage[]): boolean {
  if (pages.length === 0) return true;
  const chars = pages.reduce(
    (sum, page) => sum + page.blocks.reduce((acc, block) => acc + block.text.length, 0),
    0,
  );
  return chars / pages.length < SCANNED_CHARS_PER_PAGE;
}

/** 认出来的字一行一行给，去掉空行：识别会在行与行之间随手加，折成两行的一句就接不回去了。 */
export function ocrTextToLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * OCR 认出来的一页字（一行一行）排成段：上一行以句末标点结尾、或者明显没写满，就另起一段；
 * 「第X章」这类短行单独成段并标成标题。
 */
export function ocrTextToBlocks(text: string): DraftBlock[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !PAGE_NUMBER_RE.test(line));
  if (lines.length === 0) return [];
  // 写满一行有多长：取偏长的那几行（中位数会被段尾的短行拉低）。
  const lengths = lines
    .filter((line) => patternHeadingLevel(line) == null)
    .map((line) => line.length)
    .sort((a, b) => a - b);
  const typical = lengths[Math.floor(lengths.length * 0.75)] ?? lengths[lengths.length - 1] ?? 0;
  const blocks: DraftBlock[] = [];
  let buffer = "";
  const flush = () => {
    if (buffer.trim()) blocks.push({ text: buffer.trim() });
    buffer = "";
  };
  for (const line of lines) {
    const heading = line.length <= PATTERN_HEADING_MAX_CHARS ? patternHeadingLevel(line) : null;
    if (heading != null) {
      flush();
      blocks.push({ text: line, heading });
      continue;
    }
    buffer = joinText(buffer, line);
    const ended = /[。！？!?；;：:」”』)）]$/.test(line);
    const short = line.length < typical * 0.7;
    if (ended && short) flush();
    else if (short && line.length < typical * 0.5) flush();
  }
  flush();
  return blocks;
}

// ---------------------------------------------------------------------------
// 公式和插图页

/**
 * 取出来就丢了结构的公式记号：∫∑√ 这种大符号（上下限、根号下的东西排不成一行）、
 * 数学斜体字母（Word 导出的 Cambria Math 是 𝑥 这种，说明这是公式编辑器排的）、
 * 私用区的字（公式字体没给 Unicode 映射，取出来是乱码）。
 */
const BIG_OPERATOR_RE = /[\u2210\u220f\u2211\u221a-\u221c\u222b-\u2233\u22c0-\u22c3]/gu;
const MATH_LETTER_RE = /[\u{1d400}-\u{1d7ff}]/gu;
const PRIVATE_USE_RE = /[\ue000-\uf8ff]/gu;
/** 行内也写得清楚的记号（希腊字母、箭头、关系符号）：只算一点点，正文里提一句 λ 不算公式页。 */
const MATH_SYMBOL_RE =
  /[\u0391-\u03a9\u03b1-\u03c9\u2190-\u21ff\u2200-\u22ff\u27c0-\u27ef\u2980-\u29ff\u2a00-\u2aff±×÷∞′″]/gu;

function count(text: string, re: RegExp): number {
  return text.match(re)?.length ?? 0;
}

/**
 * 一页的「公式分」：上下标、大符号、私用区字各 2 分，数学斜体字母 1 分，
 * 其余数学记号 0.25 分。到 FORMULA_SCORE 才算这页排了公式（取出的文字读不明白，值得看图）。
 */
export function formulaScore(runs: readonly TextRun[]): number {
  let strong = 0;
  let weak = 0;
  for (const run of runs) {
    const big = count(run.str, BIG_OPERATOR_RE);
    strong += 2 * big + count(run.str, MATH_LETTER_RE) + 2 * count(run.str, PRIVATE_USE_RE);
    weak += count(run.str, MATH_SYMBOL_RE) - big;
  }
  // 上下标：比所在那行的字明显小、基线又高出或低下去一截的短片段（不含汉字）。
  // 和「上一片正常大小的字」比，∫ 上下限这种连着两个小片段的也认得出。
  let base: TextRun | null = null;
  for (const run of runs) {
    const text = run.str.trim();
    if (!text) continue;
    const shift = base ? Math.abs(run.y - base.y) : 0;
    const script =
      base != null &&
      text.length <= 4 &&
      !CJK_RE.test(text) &&
      run.size < base.size * 0.85 &&
      shift > base.size * 0.15 &&
      shift < base.size * 0.7;
    if (script) strong += 2;
    else base = run;
  }
  return strong + weak / 4;
}

/** 一页的图形：最大一张图占页面的比例，和单独画的路径有几条（函数图像、示意图、表格线）。 */
export interface PageGraphics {
  imageArea: number;
  paths: number;
}

/** 公式分到这么多算「排了公式」：正文里的希腊字母、一两个脚注上标不算。 */
export const FORMULA_SCORE = 8;
/** 一张图占页面 4% 以上算插图（小图标、装饰线不算）。 */
export const FIGURE_IMAGE_AREA = 0.04;
/** 这么多条路径算画了图（或者带框线的表格，一样值得看图重写）。 */
export const FIGURE_PATHS = 40;

export function classifyVisualPage(
  page: number,
  score: number,
  graphics: PageGraphics | null,
): VisualPage | null {
  const formula = score >= FORMULA_SCORE;
  const figure =
    graphics != null && (graphics.imageArea >= FIGURE_IMAGE_AREA || graphics.paths >= FIGURE_PATHS);
  return formula || figure ? { page, formula, figure } : null;
}
