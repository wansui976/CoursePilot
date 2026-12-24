/**
 * pdf.js 的接线：打开 PDF、取书签和每页文字、把页画到画布上。
 *
 * pdf.js 和它的 worker 有一兆多，只在导入教材、打开教材阅读器时才按需加载。
 * 用 legacy 构建：老一点的 macOS / iOS WebView 也能跑。
 * 预定义 CMap（中文 PDF 常用）、标准字体、解图用的 wasm 由 vite 插件放在 `/pdfjs/` 下。
 */
import type { DocumentDraft, DraftPage, OutlineEntry, VisualPage } from "./documents";
import {
  applyOutline,
  assignHeadings,
  classifyVisualPage,
  formulaScore,
  linesToBlocks,
  looksScanned,
  ocrTextToBlocks,
  ocrTextToLines,
  runsToLines,
  stripRunningHeaders,
  SCANNED_CHARS_PER_PAGE,
  type PageGraphics,
  type TextLine,
  type TextRun,
} from "./pdfText";

type PdfJs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
export type PdfDocument = Awaited<ReturnType<PdfJs["getDocument"]>["promise"]>;
export type PdfPage = Awaited<ReturnType<PdfDocument["getPage"]>>;

let pdfjsPromise: Promise<PdfJs> | null = null;

export function loadPdfJs(): Promise<PdfJs> {
  if (!pdfjsPromise) {
    pdfjsPromise = Promise.all([
      import("pdfjs-dist/legacy/build/pdf.mjs"),
      import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url"),
    ])
      .then(([pdfjs, worker]) => {
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
        return pdfjs;
      })
      .catch((error) => {
        pdfjsPromise = null;
        throw error;
      });
  }
  return pdfjsPromise;
}

function assetUrl(dir: string): string {
  return new URL(`/pdfjs/${dir}/`, window.location.href).href;
}

/** 打不开时给人话：加了密码、文件坏了。 */
export class PdfOpenError extends Error {
  constructor(
    message: string,
    readonly reason: "password" | "invalid" | "pages" | "other",
  ) {
    super(message);
    this.name = "PdfOpenError";
  }
}

export async function openPdf(data: ArrayBuffer | Uint8Array): Promise<PdfDocument> {
  const pdfjs = await loadPdfJs();
  const task = pdfjs.getDocument({
    // pdf.js 会把这块内存转给 worker（调用方之后不能再用它）。
    data: data instanceof Uint8Array ? data : new Uint8Array(data),
    cMapUrl: assetUrl("cmaps"),
    cMapPacked: true,
    standardFontDataUrl: assetUrl("standard_fonts"),
    wasmUrl: assetUrl("wasm"),
    iccUrl: assetUrl("iccs"),
    useWorkerFetch: false,
    enableXfa: false,
    verbosity: 0,
  });
  // 加了打开密码的书：不弹密码框，直接说清楚。
  task.onPassword = () => {
    void task.destroy();
  };
  try {
    return await task.promise;
  } catch (error) {
    const name = (error as { name?: string } | null)?.name ?? "";
    if (name === "PasswordException" || /password/i.test(String(error))) {
      throw new PdfOpenError("password", "password");
    }
    if (name === "InvalidPDFException") throw new PdfOpenError("invalid", "invalid");
    throw error;
  }
}

// ---------------------------------------------------------------------------
// 书签

type OutlineNode = Awaited<ReturnType<PdfDocument["getOutline"]>>[number];

const MAX_OUTLINE_ENTRIES = 3_000;
const MAX_OUTLINE_LEVEL = 6;

async function destinationPage(doc: PdfDocument, dest: OutlineNode["dest"]): Promise<number | null> {
  try {
    const explicit = typeof dest === "string" ? await doc.getDestination(dest) : dest;
    if (!Array.isArray(explicit) || explicit.length === 0) return null;
    const ref = explicit[0] as unknown;
    if (typeof ref === "number" && Number.isInteger(ref)) return ref + 1;
    if (ref && typeof ref === "object") {
      return (await doc.getPageIndex(ref as Parameters<PdfDocument["getPageIndex"]>[0])) + 1;
    }
  } catch {
    // 指向不存在的目标：这一条不要了。
  }
  return null;
}

/** 书签树摊平成 [标题, 级别, 页码]（级别从 1 起）。指不到页的条目丢掉，子条目照收。 */
export async function readOutline(doc: PdfDocument): Promise<OutlineEntry[]> {
  const root = await doc.getOutline().catch(() => null);
  if (!root || root.length === 0) return [];
  const out: OutlineEntry[] = [];
  const walk = async (nodes: OutlineNode[], level: number) => {
    for (const node of nodes) {
      if (out.length >= MAX_OUTLINE_ENTRIES) return;
      const title = (node.title ?? "").replace(/\s+/g, " ").trim();
      const page = await destinationPage(doc, node.dest);
      if (title && page != null && page >= 1 && page <= doc.numPages) {
        out.push({ title, level, page });
      }
      if (node.items?.length && level < MAX_OUTLINE_LEVEL) await walk(node.items, level + 1);
    }
  };
  await walk(root, 1);
  return out;
}

// ---------------------------------------------------------------------------
// 文字

/** 一页的文字片段，坐标换到页面旋转之后（这样横放的页也按行读）。 */
export async function pageRuns(pdfjs: PdfJs, page: PdfPage): Promise<TextRun[]> {
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  const runs: TextRun[] = [];
  for (const item of content.items) {
    if (!("str" in item)) continue;
    const m = pdfjs.Util.transform(viewport.transform, item.transform);
    const size = Math.hypot(m[2], m[3]) || Math.hypot(m[0], m[1]) || item.height;
    runs.push({
      str: item.str,
      x: m[4],
      // 换回 y 向上（pdfText 按 PDF 的习惯：越往下 y 越小）。
      y: viewport.height - m[5],
      width: item.width,
      size,
      eol: item.hasEOL,
    });
  }
  return runs;
}

/**
 * 一页画了什么：最大一张图占页面多大、单独画了几条路径。读的是 pdf.js 的绘图指令，
 * 跟着变换矩阵（save / restore / transform、表单对象）算图实际画多大。
 */
export async function pageGraphics(pdfjs: PdfJs, page: PdfPage): Promise<PageGraphics> {
  const { OPS, Util } = pdfjs;
  const list = await page.getOperatorList();
  const [x0, y0, x1, y1] = page.view;
  const pageArea = Math.abs((x1 - x0) * (y1 - y0)) || 1;
  type Matrix = [number, number, number, number, number, number];
  let ctm: Matrix = [1, 0, 0, 1, 0, 0];
  const stack: Matrix[] = [];
  let imageArea = 0;
  let paths = 0;
  for (let index = 0; index < list.fnArray.length; index += 1) {
    const args = list.argsArray[index] as unknown[] | null;
    switch (list.fnArray[index]) {
      case OPS.save:
      case OPS.paintFormXObjectBegin:
        stack.push(ctm);
        if (list.fnArray[index] === OPS.paintFormXObjectBegin && Array.isArray(args?.[0])) {
          ctm = Util.transform(ctm, args[0] as Matrix) as Matrix;
        }
        break;
      case OPS.restore:
      case OPS.paintFormXObjectEnd:
        ctm = stack.pop() ?? ctm;
        break;
      case OPS.transform:
        if (args && args.length >= 6) ctm = Util.transform(ctm, args as Matrix) as Matrix;
        break;
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject:
      case OPS.paintImageMaskXObject:
      case OPS.paintImageXObjectRepeat: {
        // 图画在单位正方形上，实际大小就是变换矩阵的行列式。
        const area = Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]) / pageArea;
        imageArea = Math.max(imageArea, Math.min(1, area));
        break;
      }
      case OPS.constructPath:
        paths += 1;
        break;
      default:
        break;
    }
  }
  return { imageArea, paths };
}

export interface PdfExtractProgress {
  phase: "text" | "ocr";
  done: number;
  total: number;
}

export interface PdfExtractOptions {
  onProgress?: (progress: PdfExtractProgress) => void;
  signal?: AbortSignal;
  /**
   * 扫描件（每页只有一张图）怎么认字：传一个 OCR 函数（收 JPEG data URL，回文字）。
   * 不传就不认，整理稿里那些页是空的（后端会说这是扫描件）。
   */
  ocr?: (jpegDataUrl: string) => Promise<string>;
}

export interface PdfExtractResult {
  draft: DocumentDraft;
  /** 靠 OCR 认出来的页数（预览里提醒用户：文字可能有错字）。 */
  ocrPages: number;
  /** 排了公式、有插图的页：导入后画成图，让模型看图重写。 */
  visual: VisualPage[];
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("aborted", "AbortError");
}

/** 读整本 PDF：书签 + 每页排好的段落；扫描件按需 OCR。 */
export async function extractPdfDraft(
  data: ArrayBuffer | Uint8Array,
  title: string,
  options: PdfExtractOptions = {},
): Promise<PdfExtractResult> {
  const { onProgress, signal, ocr } = options;
  const pdfjs = await loadPdfJs();
  const doc = await openPdf(data);
  try {
    const total = doc.numPages;
    const outline = await readOutline(doc);
    throwIfAborted(signal);
    const linesByPage: TextLine[][] = [];
    const visual: VisualPage[] = [];
    for (let number = 1; number <= total; number += 1) {
      throwIfAborted(signal);
      const page = await doc.getPage(number);
      let score = 0;
      try {
        const runs = await pageRuns(pdfjs, page);
        score = formulaScore(runs);
        linesByPage.push(runsToLines(runs));
      } catch {
        // 这一页的文字取不出来（字体坏了）：当空页，别让整本书失败。
        linesByPage.push([]);
      }
      let graphics: PageGraphics | null = null;
      try {
        graphics = await pageGraphics(pdfjs, page);
      } catch {
        // 绘图指令读不出来：只按文字判断。
      } finally {
        page.cleanup();
      }
      const flagged = classifyVisualPage(number, score, graphics);
      if (flagged) visual.push(flagged);
      if (number % 4 === 0 || number === total) onProgress?.({ phase: "text", done: number, total });
    }
    const laid = stripRunningHeaders(linesByPage).map(linesToBlocks);
    const outlineDepth = outline.reduce((max, entry) => Math.max(max, entry.level), 0);
    const headed = assignHeadings(laid, outlineDepth);
    let pages: DraftPage[] = headed.map((blocks, index) => ({ number: index + 1, blocks }));

    let ocrPages = 0;
    if (ocr && looksScanned(pages)) {
      const targets = pages.filter(
        (page) => page.blocks.reduce((sum, block) => sum + block.text.length, 0) < SCANNED_CHARS_PER_PAGE,
      );
      for (let index = 0; index < targets.length; index += 1) {
        throwIfAborted(signal);
        onProgress?.({ phase: "ocr", done: index, total: targets.length });
        const target = targets[index];
        const page = await doc.getPage(target.number);
        try {
          const canvas = await renderPage(page, OCR_RENDER_WIDTH);
          const text = await ocr(canvas.toDataURL("image/jpeg", 0.9));
          releaseCanvas(canvas);
          const blocks = ocrTextToBlocks(text);
          if (blocks.length > 0) {
            target.blocks = blocks;
            ocrPages += 1;
          }
        } finally {
          page.cleanup();
        }
      }
      onProgress?.({ phase: "ocr", done: targets.length, total: targets.length });
    }

    pages = applyOutline(pages, outline);
    return {
      draft: { kind: "pdf", title, pages, outline },
      ocrPages,
      visual,
    };
  } finally {
    void doc.loadingTask.destroy();
  }
}

/**
 * 一份 PDF 的文字，照排版一行一行给（考纲用：哪行接哪行由拆条那边按编号判断，
 * 并成段反而会把两条粘在一起）。扫描件按需 OCR。页数超过 `maxPages` 就不读：
 * 多半是整本书，读完也没用，扫描的还要认很久的字。
 */
export async function extractPdfLines(
  data: ArrayBuffer | Uint8Array,
  { maxPages, ocr }: { maxPages: number; ocr?: (jpegDataUrl: string) => Promise<string> },
): Promise<string> {
  const pdfjs = await loadPdfJs();
  const doc = await openPdf(data);
  try {
    if (doc.numPages > maxPages) throw new PdfOpenError(`${doc.numPages} pages`, "pages");
    const pages: TextLine[][] = [];
    for (let number = 1; number <= doc.numPages; number += 1) {
      const page = await doc.getPage(number);
      try {
        pages.push(runsToLines(await pageRuns(pdfjs, page)));
      } catch {
        pages.push([]);
      } finally {
        page.cleanup();
      }
    }
    const texts = stripRunningHeaders(pages).map((lines) => lines.map((line) => line.text));
    const chars = texts.flat().reduce((sum, line) => sum + line.length, 0);
    if (ocr && chars < doc.numPages * SCANNED_CHARS_PER_PAGE) {
      for (let index = 0; index < texts.length; index += 1) {
        const page = await doc.getPage(index + 1);
        try {
          const canvas = await renderPage(page, OCR_RENDER_WIDTH);
          const text = await ocr(canvas.toDataURL("image/jpeg", 0.9));
          releaseCanvas(canvas);
          texts[index] = ocrTextToLines(text);
        } finally {
          page.cleanup();
        }
      }
    }
    return texts.flat().join("\n");
  } finally {
    void doc.loadingTask.destroy();
  }
}

// ---------------------------------------------------------------------------
// 画页

/** OCR 用的宽度：字够清楚，图又不至于大到传得慢。 */
const OCR_RENDER_WIDTH = 1_600;
/** 画布最多这么多像素（iOS WebView 的画布上限约 1677 万像素，留出余量）。 */
const MAX_CANVAS_PIXELS = 12_000_000;

/** 把一页画成宽 `width` 像素的画布（白底）。 */
export async function renderPage(page: PdfPage, width: number): Promise<HTMLCanvasElement> {
  const base = page.getViewport({ scale: 1 });
  let scale = width / base.width;
  if (base.width * base.height * scale * scale > MAX_CANVAS_PIXELS) {
    scale = Math.sqrt(MAX_CANVAS_PIXELS / (base.width * base.height));
  }
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  await page.render({ canvas, viewport }).promise;
  return canvas;
}

/** 画完就放掉画布的内存（Safari 不放，几十页之后画布就画不出来了）。 */
export function releaseCanvas(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  canvas.height = 0;
}

/** 给模型看的整页图：公式里的上下标要看得清。 */
const VISUAL_RENDER_WIDTH = 1_400;

/**
 * 把要看图的页一页页画成 JPEG（base64，不带 data: 前缀）交给 `save`。画一页存一页，
 * 不在内存里攒一整本书的图。画不出来的页跳过（那页照旧用取出的文字）。
 */
export async function renderPageImages(
  data: ArrayBuffer | Uint8Array,
  pages: readonly number[],
  save: (page: number, jpegBase64: string) => Promise<void>,
  options: { onProgress?: (done: number, total: number) => void; signal?: AbortSignal } = {},
): Promise<number> {
  const { onProgress, signal } = options;
  const doc = await openPdf(data);
  let saved = 0;
  try {
    const targets = [...new Set(pages)].filter((number) => number >= 1 && number <= doc.numPages);
    for (let index = 0; index < targets.length; index += 1) {
      throwIfAborted(signal);
      onProgress?.(index, targets.length);
      const page = await doc.getPage(targets[index]);
      try {
        const canvas = await renderPage(page, VISUAL_RENDER_WIDTH);
        const url = canvas.toDataURL("image/jpeg", 0.85);
        releaseCanvas(canvas);
        const base64 = url.slice(url.indexOf(",") + 1);
        if (base64) {
          await save(targets[index], base64);
          saved += 1;
        }
      } catch (error) {
        if ((error as DOMException | null)?.name === "AbortError") throw error;
      } finally {
        page.cleanup();
      }
    }
    onProgress?.(targets.length, targets.length);
  } finally {
    void doc.loadingTask.destroy();
  }
  return saved;
}

/** 封面：每讲第一页画成小图（JPEG base64，不带 data: 前缀）。 */
export async function renderCovers(
  data: ArrayBuffer | Uint8Array,
  pages: number[],
  width = 480,
): Promise<Map<number, string>> {
  const doc = await openPdf(data);
  const out = new Map<number, string>();
  try {
    for (const number of new Set(pages)) {
      if (number < 1 || number > doc.numPages) continue;
      const page = await doc.getPage(number);
      try {
        const canvas = await renderPage(page, width);
        const url = canvas.toDataURL("image/jpeg", 0.85);
        releaseCanvas(canvas);
        const base64 = url.slice(url.indexOf(",") + 1);
        if (base64) out.set(number, base64);
      } catch {
        // 画不出来就没有封面（课程卡退回黑板），不影响导入。
      } finally {
        page.cleanup();
      }
    }
  } finally {
    void doc.loadingTask.destroy();
  }
  return out;
}
