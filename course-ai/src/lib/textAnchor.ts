/**
 * 铅笔批注的锚（借鉴 Hypothesis 的 TextQuoteSelector + 模糊重锚）。
 *
 * 一条批注记着它贴的那段原文（quote）和原文前后各最多 32 个字（prefix / suffix），都按
 * 「去掉空白和 Markdown 记号」的写法记——和后端 `note_annotations::plain` 同一个规矩，
 * 所以 `**太大**：在谷底` 这样跨了加粗的原文在渲染后的页面上也找得到。找的时候：
 * 1. 原文一字不差出现的地方都拿出来，出现好几次就看前后文最像哪一处；
 * 2. 一处都没有（笔记改过了），就找差得不多的（差的字不超过四分之一），同样按原文和前后文打分挑最像的。
 *    短原文差一个字就可能意思相反（「太大」→「太小」），所以模糊找到的还要前后文站得住；
 *    没记前后文的老批注，原文至少 8 个字才模糊找。
 */

export interface QuoteSelector {
  quote: string;
  prefix?: string;
  suffix?: string;
}

export interface AnchorMatch {
  /** 在 plain 文字里的位置（含头不含尾）。 */
  start: number;
  end: number;
  /** 原文一字不差；false 表示笔记改过，贴在最像的那段旁边。 */
  exact: boolean;
}

/** 比对时不算的字：空白、Markdown 记号，以及时间戳前面的 ▶（页面上有、Markdown 里没有）。 */
const SKIP = new Set(["*", "_", "#", "`", ">", "[", "]", "▶"]);
const skipped = (ch: string) => SKIP.has(ch) || /\s/.test(ch);

/** 原文和页面文字按同一个规矩去掉不算的字；map[i] 是 plain 第 i 个字在原文里的位置。 */
export function plainProjection(text: string): { plain: string; map: number[] } {
  let plain = "";
  const map: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (skipped(ch)) continue;
    plain += ch;
    map.push(i);
  }
  return { plain, map };
}

export function plainOf(text: string): string {
  return plainProjection(text).plain;
}

/** 编辑距离（只用在几十个字的前后文上）。 */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1), prev[j] + 1, row[j - 1] + 1);
    }
    prev = row;
  }
  return prev[b.length];
}

/**
 * text 里和 pattern 差得不超过 maxErrors 个字的片段（Sellers 算法：编辑距离，片段可以从任何地方开始），
 * 互相重叠的只留差得最少的那个。
 */
export function approxMatches(
  text: string,
  pattern: string,
  maxErrors: number,
): { start: number; end: number; errors: number }[] {
  const m = pattern.length;
  if (!m) return [];
  // 一列一列往右推：cost[i] 是 pattern 前 i 个字对到「到这里为止的某段文字」的最少改动，from[i] 是那段文字从哪开始。
  let cost = new Int32Array(m + 1);
  let from = new Int32Array(m + 1);
  for (let i = 0; i <= m; i++) cost[i] = i;
  const found: { start: number; end: number; errors: number }[] = [];
  for (let j = 1; j <= text.length; j++) {
    const nextCost = new Int32Array(m + 1);
    const nextFrom = new Int32Array(m + 1);
    nextFrom[0] = j;
    const ch = text[j - 1];
    for (let i = 1; i <= m; i++) {
      const diagonal = cost[i - 1] + (pattern[i - 1] === ch ? 0 : 1);
      const up = nextCost[i - 1] + 1; // pattern 多一个字（文字里漏了）
      const left = cost[i] + 1; // 文字多一个字
      if (diagonal <= up && diagonal <= left) {
        nextCost[i] = diagonal;
        nextFrom[i] = from[i - 1];
      } else if (up <= left) {
        nextCost[i] = up;
        nextFrom[i] = nextFrom[i - 1];
      } else {
        nextCost[i] = left;
        nextFrom[i] = from[i];
      }
    }
    cost = nextCost;
    from = nextFrom;
    if (cost[m] <= maxErrors) found.push({ start: from[m], end: j, errors: cost[m] });
  }
  found.sort((a, b) => a.errors - b.errors || a.start - b.start || b.end - a.end);
  const kept: typeof found = [];
  for (const item of found) {
    if (item.end <= item.start) continue;
    if (kept.some((other) => item.start < other.end && other.start < item.end)) continue;
    kept.push(item);
  }
  return kept;
}

function contextScore(expected: string | undefined, actual: string): number | null {
  if (!expected) return null;
  return 1 - editDistance(expected, actual) / Math.max(expected.length, actual.length, 1);
}

/** 在页面文字（已按 plainProjection 处理）里找批注该贴的那段。 */
export function locateQuote(plain: string, selector: QuoteSelector): AnchorMatch | null {
  const quote = plainOf(selector.quote);
  if (quote.length < 2) return null;
  const prefix = selector.prefix ? plainOf(selector.prefix) : "";
  const suffix = selector.suffix ? plainOf(selector.suffix) : "";

  let candidates: { start: number; end: number; errors: number }[] = [];
  for (let at = plain.indexOf(quote); at >= 0; at = plain.indexOf(quote, at + 1)) {
    candidates.push({ start: at, end: at + quote.length, errors: 0 });
  }
  const fuzzy = candidates.length === 0;
  if (fuzzy) {
    const hasContext = Boolean(prefix || suffix);
    if (!hasContext && quote.length < 8) return null;
    const maxErrors = Math.floor(quote.length / 4);
    if (maxErrors < 1) return null;
    candidates = approxMatches(plain, quote, maxErrors);
  }

  let best: { start: number; end: number; score: number } | null = null;
  for (const candidate of candidates) {
    const before = contextScore(prefix, plain.slice(Math.max(0, candidate.start - prefix.length), candidate.start));
    const after = contextScore(suffix, plain.slice(candidate.end, candidate.end + suffix.length));
    if (fuzzy && (prefix || suffix)) {
      // 模糊找到的，前后文至少要有一边对得上大半。
      const support = Math.max(before ?? 0, after ?? 0);
      if (support < 0.5) continue;
    }
    const score = 50 * (1 - candidate.errors / quote.length) + 20 * (before ?? 0) + 20 * (after ?? 0);
    if (!best || score > best.score) best = { start: candidate.start, end: candidate.end, score };
  }
  return best ? { start: best.start, end: best.end, exact: !fuzzy } : null;
}
