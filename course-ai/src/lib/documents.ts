/**
 * 文字教材（PDF / Word / EPUB）：一本书按章拆成几讲，走和视频同一条流水线。
 *
 * 流水线到处是时间（文稿、章节、题目出处、笔记里能点的时间戳），教材只有页码。
 * 后端把第 N 页映射成一段虚拟时间：`DOC_BASE_MS + (N-1)·PAGE_MS`（见
 * `src-tauri/src/pipeline/document.rs`，两边常数必须一致）。起点在一万亿毫秒之后，
 * 真实视频不可能这么长，所以任何一个时间都分得出是「某一秒」还是「某一页」。
 */

export const DOC_BASE_MS = 1_000_000_000_000;
export const PAGE_MS = 60_000;

export type DocumentKind = "pdf" | "docx" | "epub";

/** 第 page 页（从 1 起）的虚拟起点。 */
export function pageStartMs(page: number): number {
  return DOC_BASE_MS + (Math.max(1, Math.floor(page)) - 1) * PAGE_MS;
}

/** 这个时间落在教材的第几页；不是教材位置时为 null。 */
export function pageOfMs(ms: number): number | null {
  if (!Number.isFinite(ms) || ms < DOC_BASE_MS) return null;
  return Math.floor((ms - DOC_BASE_MS) / PAGE_MS) + 1;
}

export function isDocumentMs(ms: number): boolean {
  return pageOfMs(ms) != null;
}

/** 教材位置的写法：`p.12`。 */
export function pageLabel(page: number): string {
  return `p.${page}`;
}

/** 讲次记号：后端写在 source_uri 上的 `document:pdf:12-40:高等数学.pdf`。 */
export interface DocumentRef {
  kind: DocumentKind;
  firstPage: number;
  lastPage: number;
  fileName: string;
}

export function parseDocumentUri(uri: string | null | undefined): DocumentRef | null {
  if (!uri || !uri.startsWith("document:")) return null;
  const match = /^document:(pdf|docx|epub):(\d+)-(\d+):(.*)$/s.exec(uri);
  if (!match) return null;
  const firstPage = Number(match[2]);
  const lastPage = Number(match[3]);
  if (firstPage < 1 || firstPage > lastPage) return null;
  return { kind: match[1] as DocumentKind, firstPage, lastPage, fileName: match[4] };
}

export function documentOf(video: { source_uri?: string | null } | null | undefined): DocumentRef | null {
  return parseDocumentUri(video?.source_uri);
}

export function isDocumentVideo(video: { source_uri?: string | null } | null | undefined): boolean {
  return documentOf(video) != null;
}

/** 按扩展名认文件类型（.pdf / .docx / .epub）。 */
export function documentKindOfPath(path: string): DocumentKind | null {
  const ext = path.split(/[\\/]/).pop()?.split(".").pop()?.toLowerCase();
  if (ext === "pdf") return "pdf";
  if (ext === "docx") return "docx";
  if (ext === "epub") return "epub";
  return null;
}

/**
 * 跳转目标 → [页, 页内比例]。教材的位置有两种写法：笔记、题目、章节里的是虚拟时间（≥ DOC_BASE_MS），
 * 「继续学习」存的是从这一讲第一页起的相对位置（和视频进度同一套存法，完成度才算得对）。
 */
export function resolveDocumentTarget(doc: DocumentRef, ms: number): [number, number] {
  const clampPage = (page: number) => Math.min(doc.lastPage, Math.max(doc.firstPage, page));
  if (ms >= DOC_BASE_MS) {
    const page = pageOfMs(ms) ?? doc.firstPage;
    const within = page === clampPage(page) ? (ms - pageStartMs(page)) / PAGE_MS : 0;
    return [clampPage(page), Math.min(0.999, Math.max(0, within))];
  }
  const offset = Math.max(0, ms) / PAGE_MS;
  const page = clampPage(doc.firstPage + Math.floor(offset));
  return [page, Math.min(0.999, offset - Math.floor(offset))];
}

/**
 * 「继续学习」存下的位置 → 显示、跳转用的位置。教材存的是相对位置，换回虚拟时间
 * （formatMs 会写成 p.12、章节目录也按它比）；视频原样返回。
 */
export function resumePositionMs(video: { source_uri?: string | null } | null | undefined, positionMs: number): number {
  const doc = documentOf(video);
  if (!doc) return positionMs;
  const [page, fraction] = resolveDocumentTarget(doc, positionMs);
  return pageStartMs(page) + Math.floor(fraction * PAGE_MS);
}

/** 教材一讲的篇幅：p.12–p.20（只有一页时写 p.12）。课程列表里放在视频写时长的地方。不是教材为 null。 */
export function documentRangeLabel(video: { source_uri?: string | null } | null | undefined): string | null {
  const doc = documentOf(video);
  if (!doc) return null;
  return doc.firstPage === doc.lastPage
    ? pageLabel(doc.firstPage)
    : `${pageLabel(doc.firstPage)}–${pageLabel(doc.lastPage)}`;
}

// ---------------------------------------------------------------------------
// 交给后端的整理稿（字段名和 Rust 的 serde 一致：snake_case）

export interface DraftBlock {
  text: string;
  /** 标题级别（1 最大）；正文不写。 */
  heading?: number;
  /** Word、电子书里的一张图（压缩包里的路径）；这一块的文字是「【图】替代文字」。 */
  figure?: string;
}

export interface DraftPage {
  number: number;
  blocks: DraftBlock[];
}

export interface OutlineEntry {
  title: string;
  level: number;
  page: number;
}

export interface DocumentDraft {
  kind: DocumentKind;
  title: string;
  pages: DraftPage[];
  outline: OutlineEntry[];
  estimated_pages?: boolean;
}

export interface SectionPlan {
  title: string;
  first_page: number;
  last_page: number;
}

// ---------------------------------------------------------------------------
// 拆讲：按目录的哪一级分、哪几段默认勾上

export interface ProposedSection extends SectionPlan {
  /** 这一段的字数（预览里显示，也用来判断太短的段）。 */
  chars: number;
  /** 默认勾上：封面、目录、参考文献、索引这类不默认导。 */
  suggested: boolean;
}

export type SectionChoiceKind = "outline" | "pages" | "whole";

export interface SectionChoice {
  id: string;
  kind: SectionChoiceKind;
  /** 按目录分时是第几级。 */
  level?: number;
  sections: ProposedSection[];
}

/** 不默认导入的段：封面、版权、目录、参考文献、索引、致谢。 */
const SKIP_TITLE_RE =
  /^(封面|封底|扉页|版权|目\s*录|内容简介|作者简介|参考文献|参考书目|索引|致\s*谢|后\s*记|cover|copyright|title page|contents|table of contents|index|references|bibliography|acknowledg)/i;
/** 一段少于这么多字就不默认导（多半只是一页标题或插图）。 */
const MIN_SUGGESTED_CHARS = 200;
/** 比这短的段并到下一段里（章标题页 + 一两句导语）。 */
const MERGE_BELOW_CHARS = 400;
/** 没有目录时，按页平均分的每讲字数（大约一讲视频的讲稿量）。 */
const CHARS_PER_PAGE_SECTION = 25_000;
/** 没有目录的书超过这么多字才给「按页数分」。 */
const PAGE_SPLIT_MIN_CHARS = 40_000;
/** 书签前面那几页（封面、版权、目录、前言）合成的一段。 */
const FRONT_MATTER_TITLE = "开头部分";
/** 一次最多拆成几讲（和后端一致）。 */
const MAX_SECTIONS = 300;

export function draftChars(draft: DocumentDraft): number {
  return draft.pages.reduce(
    (sum, page) => sum + page.blocks.reduce((acc, block) => acc + block.text.length, 0),
    0,
  );
}

function pageCharCounts(draft: DocumentDraft): Map<number, number> {
  const counts = new Map<number, number>();
  for (const page of draft.pages) {
    counts.set(
      page.number,
      page.blocks.reduce((acc, block) => acc + block.text.length, 0),
    );
  }
  return counts;
}

function charsIn(counts: Map<number, number>, first: number, last: number): number {
  let total = 0;
  for (const [page, chars] of counts) {
    if (page >= first && page <= last) total += chars;
  }
  return total;
}

function firstPage(draft: DocumentDraft): number {
  return draft.pages[0]?.number ?? 1;
}

function lastPage(draft: DocumentDraft): number {
  return draft.pages[draft.pages.length - 1]?.number ?? 1;
}

function suggestedFor(title: string, chars: number): boolean {
  return chars >= MIN_SUGGESTED_CHARS && !SKIP_TITLE_RE.test(title.trim());
}

/**
 * 按目录第 level 级拆。比它浅的条目也算分界（第一章的导语不该并进上一章的最后一节）；
 * 同一页开始的几条并成一段（标题取这一级的那条），太短的段并进下一段。
 */
export function sectionsAtLevel(
  draft: DocumentDraft,
  level: number,
  frontMatterTitle = FRONT_MATTER_TITLE,
): ProposedSection[] {
  const counts = pageCharCounts(draft);
  const first = firstPage(draft);
  const last = lastPage(draft);
  const boundaries = draft.outline
    .filter((entry) => entry.level <= level && entry.page >= first && entry.page <= last)
    .slice()
    .sort((a, b) => a.page - b.page);
  // 同一页开始的几条：留这一级的那条当标题（没有就留最后一条）。
  const byPage: OutlineEntry[] = [];
  for (const entry of boundaries) {
    const previous = byPage[byPage.length - 1];
    if (previous && previous.page === entry.page) {
      if (previous.level !== level || entry.level === level) byPage[byPage.length - 1] = entry;
      continue;
    }
    byPage.push(entry);
  }
  const raw: ProposedSection[] = [];
  let hasFrontMatter = false;
  if (byPage.length > 0 && byPage[0].page > first) {
    const end = byPage[0].page - 1;
    const chars = charsIn(counts, first, end);
    if (chars > 0) {
      raw.push({
        title: frontMatterTitle,
        first_page: first,
        last_page: end,
        chars,
        // 封面、目录、前言：字多（像是真有一篇前言）才默认导。
        suggested: chars >= 3_000,
      });
      hasFrontMatter = true;
    }
  }
  byPage.forEach((entry, index) => {
    const end = index + 1 < byPage.length ? byPage[index + 1].page - 1 : last;
    const chars = charsIn(counts, entry.page, end);
    raw.push({
      title: entry.title.trim(),
      first_page: entry.page,
      last_page: end,
      chars,
      suggested: suggestedFor(entry.title, chars),
    });
  });
  // 太短的段（章标题页、一两句导语）并进下一段，标题用下一段的。
  const merged: ProposedSection[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const section = raw[index];
    const next = raw[index + 1];
    if (
      next &&
      section.chars < MERGE_BELOW_CHARS &&
      !SKIP_TITLE_RE.test(section.title) &&
      !(index === 0 && hasFrontMatter)
    ) {
      raw[index + 1] = {
        ...next,
        first_page: section.first_page,
        chars: next.chars + section.chars,
        suggested: suggestedFor(next.title, next.chars + section.chars),
      };
      continue;
    }
    merged.push(section);
  }
  return merged.filter((section) => section.chars > 0);
}

/** 没有目录：按页平均分，每讲大约 [`CHARS_PER_PAGE_SECTION`] 字，只在页与页之间断。 */
export function sectionsByPages(draft: DocumentDraft, charsPerSection = CHARS_PER_PAGE_SECTION): ProposedSection[] {
  const out: ProposedSection[] = [];
  let start: number | null = null;
  let chars = 0;
  let end = firstPage(draft);
  const flush = () => {
    if (start == null || chars === 0) return;
    out.push({
      title: `${pageLabel(start)}–${pageLabel(end)}`,
      first_page: start,
      last_page: end,
      chars,
      suggested: true,
    });
    start = null;
    chars = 0;
  };
  for (const page of draft.pages) {
    const pageChars = page.blocks.reduce((acc, block) => acc + block.text.length, 0);
    if (start == null) start = page.number;
    chars += pageChars;
    end = page.number;
    if (chars >= charsPerSection) flush();
  }
  flush();
  return out;
}

/**
 * 预览里给用户挑的几种拆法，第一种是推荐的。
 *
 * - 目录有一级至少两条：按第一级（书只有一个一级条目——书名——时从第二级起）。
 * - 也列出更细一级，章节很长的书可以按「节」拆。
 * - 没有目录、字又多：按页平均分。
 * - 永远有「整本作为一讲」。
 */
export function sectionChoices(
  draft: DocumentDraft,
  frontMatterTitle = FRONT_MATTER_TITLE,
): SectionChoice[] {
  const choices: SectionChoice[] = [];
  const levels = [...new Set(draft.outline.map((entry) => entry.level))].sort((a, b) => a - b);
  for (const level of levels.slice(0, 3)) {
    const entries = draft.outline.filter((entry) => entry.level === level).length;
    if (entries < 2) continue;
    const sections = sectionsAtLevel(draft, level, frontMatterTitle);
    if (sections.length < 2 || sections.length > MAX_SECTIONS) continue;
    choices.push({ id: `outline-${level}`, kind: "outline", level, sections });
    if (choices.length >= 2) break;
  }
  const chars = draftChars(draft);
  if (choices.length === 0 && chars >= PAGE_SPLIT_MIN_CHARS) {
    const sections = sectionsByPages(draft);
    if (sections.length >= 2 && sections.length <= MAX_SECTIONS) {
      choices.push({ id: "pages", kind: "pages", sections });
    }
  }
  choices.push({
    id: "whole",
    kind: "whole",
    sections: [
      {
        title: draft.title.trim() || "教材",
        first_page: firstPage(draft),
        last_page: lastPage(draft),
        chars,
        suggested: true,
      },
    ],
  });
  return choices;
}

// ---------------------------------------------------------------------------
// 公式和插图

/** 文稿里一块以它开头就是一张图（后面是模型看图写的说明，或者原文件里的替代文字）。前后端各一份。 */
export const FIGURE_MARK = "【图】";

/** 一块是不是图：是就返回说明（可能是空串），不是返回 null。 */
export function figureNote(text: string): string | null {
  const trimmed = text.trimStart();
  return trimmed.startsWith(FIGURE_MARK) ? trimmed.slice(FIGURE_MARK.length).trim() : null;
}

/** 文稿里一块是代码（电子书的 `<pre>`，头尾各一行 ```）：返回里面的代码，不是返回 null。前后端各一份。 */
export function bookCode(text: string): string | null {
  return /^```\n([\s\S]*)\n```$/.exec(text.trim())?.[1] ?? null;
}

/** 一页要不要让模型看图重写：排了公式，或者有插图（含扫描页）。 */
export interface VisualPage {
  page: number;
  formula: boolean;
  figure: boolean;
}

/** 选中的几讲里，要看图的页（PDF）。 */
export function visualPagesIn(
  visual: readonly VisualPage[],
  sections: readonly Pick<SectionPlan, "first_page" | "last_page">[],
): VisualPage[] {
  return visual.filter((one) =>
    sections.some((section) => one.page >= section.first_page && one.page <= section.last_page),
  );
}

/** 选中的几讲里，Word、电子书的图有几张。 */
export function figuresIn(
  draft: DocumentDraft,
  sections: readonly Pick<SectionPlan, "first_page" | "last_page">[],
): number {
  return draft.pages
    .filter((page) =>
      sections.some((section) => page.number >= section.first_page && page.number <= section.last_page),
    )
    .reduce((sum, page) => sum + page.blocks.filter((block) => block.figure).length, 0);
}

/** 不看图：把图的路径去掉（后端就不取图），文字里的「【图】替代文字」照留。 */
export function withoutFigures(draft: DocumentDraft): DocumentDraft {
  return {
    ...draft,
    pages: draft.pages.map((page) => ({
      ...page,
      blocks: page.blocks.map(({ figure: _figure, ...block }) => block),
    })),
  };
}
