// 分享图绘制：笔记长图、脑图、学习周报。直接用 Canvas 2D 画——WKWebView 里把 DOM
// 转成图片（SVG foreignObject）不可靠，脑图节点本身也是 foreignObject，自己画最稳。
// 排版逻辑（拆块、折行、树布局）在 ./layout.ts，这里只负责坐标和样式。

import {
  layoutTree,
  parseNoteBlocks,
  wrapLines,
  type Measure,
  type NoteBlock,
  type TreeInput,
  type TreeLayout,
} from "./layout";
import { marksByLine, type LineMark, type MarkRange } from "./richInline";
import type { HighlightColor } from "@/lib/highlightColors";

/** 逻辑宽度；按 SCALE 倍输出，成图 1080px 宽，适合手机端分享。 */
const WIDTH = 540;
const SCALE = 2;
/** 成图比排版尺寸大几倍：插进 Word 时要除回去。 */
export const CARD_SCALE = SCALE;
const PAD = 32;
const CONTENT = WIDTH - PAD * 2;
/** 长图最高（逻辑像素），再长就截断并提示去 App 里看完整版。 */
const MAX_NOTES_HEIGHT = 5200;

const FONT_STACK =
  '"Instrument Sans Variable", -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
/** 标题用衬线（和应用里一样）；字体已随应用打包，中文落到系统宋体。 */
const SERIF_STACK =
  '"Newsreader Variable", "Songti SC", "STSong", "Noto Serif SC", "Noto Serif CJK SC", Georgia, serif';
const font = (size: number, weight = 400) => `${weight} ${size}px ${FONT_STACK}`;
const serif = (size: number, weight = 500) => `${weight} ${size}px ${SERIF_STACK}`;
/** 正文：和应用里读的内容一样用衬线。 */
const reading = (size: number) => serif(size, 400);
const mono = (size: number) =>
  `400 ${size}px "JetBrains Mono Variable", "JetBrains Mono", Menlo, Consolas, "PingFang SC", monospace`;

// 分享图固定用「纸」配色（不跟应用主题走），与设计系统的令牌同值。
const PAPER = "#fbfbfa";
const INK = "#1b1f1d";
const MUTED = "#5f6762";
const FAINT = "#949c97";
const LINE = "#e4e6e2";
const LINE_STRONG = "#c9cec9";
/** 表头、代码块、类型签的中性淡底。 */
const SOFT = "#f1f2ef";
const BOARD = "#17211c";
const ACCENT = "#1d6b52";
/** 荧光黄只出现在用户自己划的高亮和标识里的播放三角上。 */
const MARKER = "#ffd60a";
/** 笔记高亮（和 `--hl-*` 的「纸」配色同值）。 */
const HIGHLIGHT: Record<HighlightColor, string> = {
  yellow: "rgb(255 214 10 / 0.42)",
  orange: "rgb(208 106 34 / 0.3)",
  pink: "rgb(214 80 143 / 0.28)",
  blue: "rgb(59 125 221 / 0.26)",
  purple: "rgb(138 92 214 / 0.26)",
};
/** 脑图各一级分支的颜色：标签色板的实色。 */
const BRANCH_COLORS = ["#2f9e67", "#3b7ddd", "#d06a22", "#8a5cd6", "#d6508f", "#1f9a94", "#b08400", "#d9493f"];

export interface ShareCardLabels {
  /** 页脚标语。 */
  tagline: string;
  /** 截断时的提示。 */
  truncated: string;
}

export interface CardHeader {
  /** 课程名（可空）。 */
  course: string;
  title: string;
  /** 类型标签，如「课堂笔记」「知识脑图」。 */
  kind: string;
}

function createCanvas(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(width * SCALE);
  canvas.height = Math.ceil(height * SCALE);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas 2d context unavailable");
  ctx.scale(SCALE, SCALE);
  ctx.textBaseline = "alphabetic";
  return { canvas, ctx };
}

/** 用离屏 canvas 测宽，供排版阶段（还不知道画布多高）使用。 */
function makeMeasure(): Measure {
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) throw new Error("canvas 2d context unavailable");
  return (text, f) => {
    ctx.font = f;
    return ctx.measureText(text).width;
  };
}

// ---------------------------------------------------------------- 公共：页眉页脚

interface HeaderLayout {
  height: number;
  courseLine: string | null;
  titleLines: string[];
  kind: string;
}

function layoutHeader(header: CardHeader, measure: Measure, width = CONTENT): HeaderLayout {
  const titleLines = wrapLines(header.title, width, serif(22), measure).slice(0, 3);
  const courseLine = header.course.trim() ? header.course.trim() : null;
  const height = 6 + 28 + (courseLine ? 22 : 0) + titleLines.length * 31 + 26 + 18;
  return { height, courseLine, titleLines, kind: header.kind };
}

function drawHeader(ctx: CanvasRenderingContext2D, layout: HeaderLayout, x: number, width: number) {
  // 顶部一条黑板：分享图也是「板书与荧光笔」。
  ctx.fillStyle = BOARD;
  ctx.fillRect(0, 0, width + x * 2, 6);
  let y = 6 + 28;
  if (layout.courseLine) {
    ctx.font = serif(13, 400);
    ctx.fillStyle = MUTED;
    ctx.fillText(layout.courseLine, x, y);
    y += 22;
  }
  ctx.font = serif(22);
  ctx.fillStyle = INK;
  for (const line of layout.titleLines) {
    y += 24;
    ctx.fillText(line, x, y);
    y += 7;
  }
  // 类型签：中性小签。
  ctx.font = font(12, 500);
  const tagWidth = ctx.measureText(layout.kind).width + 16;
  y += 8;
  roundRect(ctx, x, y, tagWidth, 20, 4);
  ctx.fillStyle = SOFT;
  ctx.fill();
  ctx.fillStyle = MUTED;
  ctx.fillText(layout.kind, x + 8, y + 14);
}

const FOOTER_HEIGHT = 84;

function drawFooter(ctx: CanvasRenderingContext2D, top: number, x: number, width: number, labels: ShareCardLabels) {
  ctx.strokeStyle = LINE;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x, top + 0.5);
  ctx.lineTo(x + width, top + 0.5);
  ctx.stroke();
  // 简化版标识：一小块黑板 + 荧光黄的播放三角。
  const iconY = top + 22;
  roundRect(ctx, x, iconY, 36, 36, 8);
  ctx.fillStyle = BOARD;
  ctx.fill();
  ctx.fillStyle = MARKER;
  ctx.beginPath();
  ctx.moveTo(x + 14, iconY + 11);
  ctx.lineTo(x + 25, iconY + 18);
  ctx.lineTo(x + 14, iconY + 25);
  ctx.closePath();
  ctx.fill();
  ctx.font = serif(16, 500);
  ctx.fillStyle = INK;
  ctx.fillText("CoursePilot", x + 48, iconY + 15);
  ctx.font = font(12);
  ctx.fillStyle = MUTED;
  ctx.fillText(labels.tagline, x + 48, iconY + 33);
  ctx.font = font(11);
  const repo = "github.com/wansui976/CoursePilot";
  ctx.fillText(repo, x + width - ctx.measureText(repo).width, iconY + 33);
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function fillBackground(ctx: CanvasRenderingContext2D, width: number, height: number) {
  ctx.fillStyle = PAPER;
  ctx.fillRect(0, 0, width, height);
}

// ---------------------------------------------------------------- 笔记长图

type DrawOp = (ctx: CanvasRenderingContext2D, top: number) => void;
interface PlacedBlock {
  height: number;
  draw: DrawOp;
}

/** 几行字：先在每行字的下半部划高亮，再写字（和应用里的 `.ca-mark` 同一种画法）。 */
function drawLines(
  ctx: CanvasRenderingContext2D,
  options: { lines: string[]; marks: LineMark[][]; font: string; size: number; color: string; x: number; y: number; lineH: number },
) {
  const { lines, marks, size, x, y, lineH } = options;
  ctx.font = options.font;
  lines.forEach((line, i) => {
    const base = y + i * lineH;
    for (const mark of marks[i] ?? []) {
      const from = ctx.measureText(line.slice(0, mark.start)).width;
      const to = ctx.measureText(line.slice(0, mark.end)).width;
      ctx.fillStyle = HIGHLIGHT[mark.color];
      roundRect(ctx, x + from - 2, base - size * 0.42, to - from + 4, size * 0.62, 2);
      ctx.fill();
    }
    ctx.fillStyle = options.color;
    ctx.fillText(line, x, base);
  });
}

function placeText(
  block: { text: string; marks?: MarkRange[] },
  options: { font: string; size: number; color: string; x: number; width: number; lineH: number },
  measure: Measure,
) {
  const lines = wrapLines(block.text, options.width, options.font, measure);
  const marks = marksByLine(block.text, lines, block.marks ?? []);
  return {
    height: lines.length * options.lineH,
    /** baseline：第一行字的基线。 */
    draw: (ctx: CanvasRenderingContext2D, baseline: number) =>
      drawLines(ctx, { ...options, lines, marks, y: baseline }),
  };
}

function placeBlock(block: NoteBlock, measure: Measure): PlacedBlock {
  switch (block.kind) {
    case "heading": {
      // 层级靠字号和墨色，一级标题底下一道发丝线（和笔记里一样）。
      const size = block.level <= 1 ? 22 : block.level === 2 ? 19 : 17;
      const before = block.level <= 1 ? 20 : 18;
      const lineH = Math.round(size * 1.4);
      const text = placeText(block, { font: serif(size), size, color: INK, x: PAD, width: CONTENT, lineH }, measure);
      const after = block.level <= 1 ? 16 : 8;
      return {
        height: before + text.height + after,
        draw: (ctx, top) => {
          text.draw(ctx, top + before + size);
          if (block.level > 1) return;
          ctx.fillStyle = LINE;
          ctx.fillRect(PAD, top + before + text.height + 6, CONTENT, 1);
        },
      };
    }
    case "bullet": {
      const indent = 20 + block.depth * 20;
      const lineH = 26;
      const text = placeText(
        block,
        { font: reading(16), size: 16, color: INK, x: PAD + indent, width: CONTENT - indent, lineH },
        measure,
      );
      return {
        height: text.height + 4,
        draw: (ctx, top) => {
          ctx.fillStyle = MUTED;
          const markerX = PAD + indent - 16;
          if (block.marker === "•") {
            ctx.beginPath();
            ctx.arc(markerX + 4, top + 13, block.depth === 0 ? 2.5 : 2, 0, Math.PI * 2);
            ctx.fill();
          } else {
            ctx.font = reading(15);
            ctx.fillText(block.marker, markerX - 2, top + 18);
          }
          text.draw(ctx, top + 18);
        },
      };
    }
    case "paragraph": {
      const text = placeText(
        block,
        { font: reading(16), size: 16, color: INK, x: PAD, width: CONTENT, lineH: 27 },
        measure,
      );
      return { height: text.height + 10, draw: (ctx, top) => text.draw(ctx, top + 19) };
    }
    case "quote": {
      // 书页式引用：左边一道细线、字淡一档，不加底色；连着的几行，线接成一条。
      const text = placeText(
        block,
        { font: reading(16), size: 16, color: MUTED, x: PAD + 16, width: CONTENT - 16, lineH: 27 },
        measure,
      );
      return {
        height: text.height + 6,
        draw: (ctx, top) => {
          ctx.fillStyle = LINE_STRONG;
          ctx.fillRect(PAD, top, 2, text.height + 6);
          text.draw(ctx, top + 21);
        },
      };
    }
    case "code": {
      const f = mono(13);
      const lineH = 20;
      const lines = block.lines.flatMap((line) => {
        const pad = /^ */.exec(line)?.[0] ?? "";
        const wrapped = wrapLines(line.trimStart(), CONTENT - 28 - measure(pad, f), f, measure);
        return wrapped.length > 0 ? wrapped.map((one) => pad + one) : [""];
      });
      const height = lines.length * lineH + 20;
      return {
        height: height + 16,
        draw: (ctx, top) => {
          roundRect(ctx, PAD, top + 6, CONTENT, height, 6);
          ctx.fillStyle = SOFT;
          ctx.fill();
          ctx.font = f;
          ctx.fillStyle = INK;
          lines.forEach((line, i) => ctx.fillText(line, PAD + 14, top + 6 + 10 + 14 + i * lineH));
        },
      };
    }
    case "table": {
      const columns = Math.max(block.header.length, ...block.rows.map((r) => r.length));
      const colWidth = CONTENT / Math.max(1, columns);
      const cellPad = 8;
      const lineH = 21;
      const wrapRow = (cells: string[], f: string) =>
        Array.from({ length: columns }, (_, c) =>
          wrapLines(cells[c] ?? "", colWidth - cellPad * 2, f, measure),
        );
      const headerFont = serif(14, 500);
      const cellFont = reading(14);
      const rows = [wrapRow(block.header, headerFont), ...block.rows.map((r) => wrapRow(r, cellFont))];
      const heights = rows.map((cells) => Math.max(1, ...cells.map((l) => l.length)) * lineH + cellPad * 2);
      const total = heights.reduce((a, b) => a + b, 0);
      return {
        height: total + 16,
        draw: (ctx, top) => {
          let y = top + 8;
          roundRect(ctx, PAD, y, CONTENT, total, 6);
          ctx.save();
          ctx.clip();
          rows.forEach((cells, r) => {
            ctx.fillStyle = r === 0 ? SOFT : PAPER;
            ctx.fillRect(PAD, y, CONTENT, heights[r]);
            ctx.font = r === 0 ? headerFont : cellFont;
            ctx.fillStyle = INK;
            cells.forEach((lines, c) =>
              lines.forEach((line, i) =>
                ctx.fillText(line, PAD + c * colWidth + cellPad, y + cellPad + 15 + i * lineH),
              ),
            );
            y += heights[r];
            ctx.strokeStyle = LINE;
            ctx.beginPath();
            ctx.moveTo(PAD, y + 0.5);
            ctx.lineTo(PAD + CONTENT, y + 0.5);
            ctx.stroke();
          });
          ctx.restore();
          roundRect(ctx, PAD, top + 8, CONTENT, total, 6);
          ctx.strokeStyle = LINE;
          ctx.lineWidth = 1;
          ctx.stroke();
        },
      };
    }
  }
}

/** 笔记长图：把笔记 Markdown 排成一张竖版长图。 */
export function renderNotesCard(header: CardHeader, markdown: string, labels: ShareCardLabels): HTMLCanvasElement {
  const measure = makeMeasure();
  const head = layoutHeader(header, measure);
  const placed: PlacedBlock[] = [];
  let contentHeight = 0;
  let truncated = false;
  let previous: NoteBlock["kind"] | null = null;
  for (const block of parseNoteBlocks(markdown)) {
    // 引用和前后的正文之间空一点；连着的几行引用不空，左边那道线接成一条。
    const gap = previous && (previous === "quote") !== (block.kind === "quote") ? 8 : 0;
    previous = block.kind;
    const body = placeBlock(block, measure);
    const item: PlacedBlock = { height: body.height + gap, draw: (ctx, top) => body.draw(ctx, top + gap) };
    if (head.height + contentHeight + item.height > MAX_NOTES_HEIGHT) {
      truncated = true;
      break;
    }
    placed.push(item);
    contentHeight += item.height;
  }
  const noteHeight = truncated ? 40 : 0;
  const height = head.height + contentHeight + noteHeight + 24 + FOOTER_HEIGHT;
  const { canvas, ctx } = createCanvas(WIDTH, height);
  fillBackground(ctx, WIDTH, height);
  drawHeader(ctx, head, PAD, CONTENT);
  let y = head.height;
  for (const item of placed) {
    item.draw(ctx, y);
    y += item.height;
  }
  if (truncated) {
    ctx.font = font(13);
    ctx.fillStyle = MUTED;
    ctx.fillText(labels.truncated, PAD, y + 26);
    y += noteHeight;
  }
  drawFooter(ctx, y + 24, PAD, CONTENT, labels);
  return canvas;
}

// ---------------------------------------------------------------- 脑图

function layoutMindmap(root: TreeInput, measure: Measure): TreeLayout {
  return layoutTree(root, { measure, fontForDepth: mindmapFont, maxTextWidth: 260, rowHeight: 30, columnGap: 44 });
}

function mindmapFont(depth: number): string {
  return depth === 0 ? serif(19) : depth === 1 ? serif(16) : reading(14);
}

/** 把排好的树画在 (ox, oy)：一级分支各一种颜色，节点文字下方一道同色细线。 */
function drawMindmap(ctx: CanvasRenderingContext2D, tree: TreeLayout, ox: number, oy: number) {
  const colorOf = (branch: number) => (branch < 0 ? INK : BRANCH_COLORS[branch % BRANCH_COLORS.length]);
  ctx.lineWidth = 1.6;
  for (const node of tree.nodes) {
    if (!node.parent) continue;
    const parent = node.parent;
    const x1 = ox + parent.x + parent.width + 6;
    const y1 = oy + parent.y;
    const x2 = ox + node.x - 6;
    const y2 = oy + node.y;
    ctx.strokeStyle = colorOf(node.branch);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.bezierCurveTo((x1 + x2) / 2, y1, (x1 + x2) / 2, y2, x2, y2);
    ctx.stroke();
  }
  for (const node of tree.nodes) {
    const x = ox + node.x;
    const y = oy + node.y;
    const color = colorOf(node.branch);
    if (node.depth === 0) {
      roundRect(ctx, x - 10, y - 17, node.width + 20, 34, 6);
      ctx.fillStyle = SOFT;
      ctx.fill();
    }
    ctx.font = mindmapFont(node.depth);
    ctx.fillStyle = node.depth <= 1 ? color : INK;
    ctx.fillText(node.text, x, y + 5);
    if (node.depth > 0) {
      // markmap 风格：文字下方一道同色细线。
      ctx.strokeStyle = color;
      ctx.lineWidth = node.depth === 1 ? 2 : 1.2;
      ctx.beginPath();
      ctx.moveTo(x - 6, y + 10);
      ctx.lineTo(x + node.width + 6, y + 10);
      ctx.stroke();
      ctx.lineWidth = 1.6;
    }
  }
}

/** 脑图：横向树，一级分支各一种颜色。宽度随层级自适应。 */
export function renderMindmapCard(header: CardHeader, root: TreeInput, labels: ShareCardLabels): HTMLCanvasElement {
  const measure = makeMeasure();
  const tree = layoutMindmap(root, measure);
  const width = Math.max(WIDTH, tree.width + PAD * 2);
  const contentWidth = width - PAD * 2;
  const head = layoutHeader(header, measure, Math.min(contentWidth, 640));
  const treeTop = head.height + 8;
  const height = treeTop + tree.height + 24 + FOOTER_HEIGHT;
  const { canvas, ctx } = createCanvas(width, height);
  fillBackground(ctx, width, height);
  drawHeader(ctx, head, PAD, contentWidth);
  drawMindmap(ctx, tree, PAD, treeTop);
  drawFooter(ctx, treeTop + tree.height + 24, PAD, contentWidth, labels);
  return canvas;
}

/** 只有树、没有页眉页脚的脑图，白底：插进 Word 文档里用（标题由文档自己写）。 */
export function renderMindmapFigure(root: TreeInput): HTMLCanvasElement {
  const tree = layoutMindmap(root, makeMeasure());
  const margin = 16;
  const { canvas, ctx } = createCanvas(tree.width + margin * 2, tree.height + margin * 2);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, tree.width + margin * 2, tree.height + margin * 2);
  drawMindmap(ctx, tree, margin, margin);
  return canvas;
}

// ---------------------------------------------------------------- 学习周报

export interface WeeklyReport {
  /** 例如「10/03 – 10/09」。 */
  range: string;
  /** 本周学习总时长（已格式化）。 */
  totalTime: string;
  studiedDays: number;
  reviews: number;
  /** 0..100；没有复习时为 null。 */
  accuracy: number | null;
  streak: number;
  /** 最近 7 天，从早到晚。 */
  days: { label: string; minutes: number }[];
  weakTopics: string[];
}

export interface WeeklyLabels extends ShareCardLabels {
  title: string;
  totalTime: string;
  studiedDays: string;
  reviews: string;
  accuracy: string;
  /** 带 {{days}} 占位的连续学习文案，如「连续学习 {{days}} 天」。 */
  streak: string;
  minutesChart: string;
  weakTopics: string;
  noWeakTopics: string;
}

/** 小节标题：衬线，后面一道发丝线拉到边（和课程知识页一样）。 */
function drawSectionTitle(ctx: CanvasRenderingContext2D, title: string, baseline: number) {
  ctx.font = serif(17);
  ctx.fillStyle = INK;
  ctx.fillText(title, PAD, baseline);
  const from = PAD + ctx.measureText(title).width + 14;
  ctx.fillStyle = LINE;
  ctx.fillRect(from, baseline - 6, Math.max(0, PAD + CONTENT - from), 1);
}

/** 学习周报：四个数字 + 七天柱状图 + 薄弱主题。 */
export function renderWeeklyCard(report: WeeklyReport, labels: WeeklyLabels): HTMLCanvasElement {
  const measure = makeMeasure();
  const head = layoutHeader(
    { course: report.range, title: labels.title, kind: labels.streak.replace("{{days}}", String(report.streak)) },
    measure,
  );
  const statsTop = head.height + 4;
  const statH = 84;
  const chartTop = statsTop + statH * 2 + 56;
  const chartH = 170;
  const weakTop = chartTop + chartH + 36;
  const weakLines = report.weakTopics.length > 0 ? report.weakTopics.slice(0, 4) : [labels.noWeakTopics];
  const height = weakTop + 34 + weakLines.length * 30 + 24 + FOOTER_HEIGHT;
  const { canvas, ctx } = createCanvas(WIDTH, height);
  fillBackground(ctx, WIDTH, height);
  drawHeader(ctx, head, PAD, CONTENT);

  const stats: [string, string][] = [
    [labels.totalTime, report.totalTime],
    [labels.studiedDays, `${report.studiedDays} / 7`],
    [labels.reviews, String(report.reviews)],
    [labels.accuracy, report.accuracy == null ? "—" : `${Math.round(report.accuracy)}%`],
  ];
  // 一张发丝线卡片分成四格，大数字用衬线，和应用里的统计行一致。
  const cellW = CONTENT / 2;
  ctx.strokeStyle = LINE;
  ctx.lineWidth = 1;
  roundRect(ctx, PAD + 0.5, statsTop + 0.5, CONTENT - 1, statH * 2 - 1, 8);
  ctx.stroke();
  ctx.fillStyle = LINE;
  ctx.fillRect(PAD + cellW, statsTop, 1, statH * 2);
  ctx.fillRect(PAD, statsTop + statH, CONTENT, 1);
  stats.forEach(([label, value], i) => {
    const x = PAD + (i % 2) * cellW;
    const y = statsTop + Math.floor(i / 2) * statH;
    ctx.font = font(12);
    ctx.fillStyle = MUTED;
    ctx.fillText(label, x + 18, y + 28);
    ctx.font = serif(28);
    ctx.fillStyle = INK;
    ctx.fillText(value, x + 18, y + 62);
  });

  drawSectionTitle(ctx, labels.minutesChart, chartTop - 8);
  const maxMin = Math.max(1, ...report.days.map((d) => d.minutes));
  const barArea = chartH - 40;
  const slot = CONTENT / Math.max(1, report.days.length);
  report.days.forEach((day, i) => {
    const barH = Math.max(6, (day.minutes / maxMin) * barArea);
    const x = PAD + i * slot + slot * 0.25;
    const w = slot * 0.5;
    const base = chartTop + 12 + barArea;
    if (day.minutes > 0) {
      roundRect(ctx, x, base - barH, w, barH, Math.min(6, w / 2, barH / 2));
      ctx.fillStyle = ACCENT;
      ctx.fill();
    } else {
      // 没学的那天只画一道底线，不画柱。
      ctx.fillStyle = LINE;
      ctx.fillRect(x, base - 2, w, 2);
    }
    ctx.font = font(11);
    ctx.fillStyle = MUTED;
    const label = day.label;
    ctx.fillText(label, x + w / 2 - ctx.measureText(label).width / 2, base + 18);
    if (day.minutes > 0) {
      const value = String(Math.round(day.minutes));
      ctx.fillStyle = INK;
      ctx.fillText(value, x + w / 2 - ctx.measureText(value).width / 2, base - barH - 6);
    }
  });

  drawSectionTitle(ctx, labels.weakTopics, weakTop);
  weakLines.forEach((topic, i) => {
    const y = weakTop + 34 + i * 30;
    const empty = report.weakTopics.length === 0;
    if (!empty) {
      ctx.fillStyle = FAINT;
      ctx.beginPath();
      ctx.arc(PAD + 4, y - 5, 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.font = reading(16);
    ctx.fillStyle = empty ? MUTED : INK;
    ctx.fillText(wrapLines(topic, CONTENT - 20, reading(16), measure)[0] ?? "", empty ? PAD : PAD + 18, y);
  });
  drawFooter(ctx, weakTop + 34 + weakLines.length * 30 + 4, PAD, CONTENT, labels);
  return canvas;
}

/** canvas → PNG 的 base64（不带 data: 前缀），交给后端落盘。 */
export function canvasToPngBase64(canvas: HTMLCanvasElement): string {
  return canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
}
