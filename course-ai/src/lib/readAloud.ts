/**
 * 朗读笔记时把正文切成一句一句（借鉴 Readest 的「念到哪句标到哪句」，只借思路）：
 * 每句带一个 DOM Range，界面拿它画高亮、滚到眼前、点哪句从哪句念。不改笔记内容。
 */

export interface ReadSentence {
  /** 念出来的字（空白收成一个空格）。 */
  text: string;
  range: Range;
}

/** 一段字所在的块：句子不跨块（标题、段落、列表项、表格格子各念各的）。 */
const BLOCKS = "p, h1, h2, h3, h4, h5, h6, li, td, th, blockquote, figcaption";
/** 不念的：代码块、公式、时间戳、图片这类原子节点。 */
const SKIP = 'pre, [data-math], .ca-time, [contenteditable="false"], script, style';
/** 句末：中英文句号、问号、叹号、分号、省略号；后面紧跟的引号、括号算这一句的。 */
const ENDS = "。！？!?；;…";
const CLOSERS = "」』”’\"')）】》";
/** 一句太长（念起来喘不过气、高亮一大片）就在逗号处再切。 */
const MAX_CHARS = 140;
const SOFT_BREAKS = "，,、：:";

interface Piece {
  node: Text;
  start: number;
}

function hasWords(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

/** 一段字里的句子起止（半开区间）。 */
export function sentenceSpans(text: string, maxChars = MAX_CHARS): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let start = 0;
  const close = (end: number) => {
    if (end > start) spans.push([start, end]);
    start = end;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\n") {
      close(i);
      start = i + 1;
      continue;
    }
    const after = text[i + 1];
    const englishStop = c === "." && (after === undefined || /\s/.test(after) || CLOSERS.includes(after));
    if (ENDS.includes(c) || englishStop) {
      let end = i + 1;
      while (end < text.length && (ENDS.includes(text[end]) || CLOSERS.includes(text[end]))) end++;
      close(end);
      i = end - 1;
    }
  }
  close(text.length);
  // 太长的在逗号处切开（找不到逗号就硬切）。
  const out: Array<[number, number]> = [];
  for (const [s, e] of spans) {
    let from = s;
    while (e - from > maxChars) {
      let cut = -1;
      for (let j = from + maxChars; j > from + maxChars / 3; j--) {
        if (SOFT_BREAKS.includes(text[j - 1])) {
          cut = j;
          break;
        }
      }
      if (cut < 0) cut = from + maxChars;
      out.push([from, cut]);
      from = cut;
    }
    out.push([from, e]);
  }
  return out;
}

function locate(pieces: Piece[], offset: number, isEnd: boolean): [Text, number] {
  for (let i = pieces.length - 1; i >= 0; i--) {
    const piece = pieces[i];
    const length = piece.node.data.length;
    const inside = isEnd
      ? offset > piece.start && offset <= piece.start + length
      : offset >= piece.start && offset < piece.start + length;
    if (inside) return [piece.node, offset - piece.start];
  }
  const last = pieces[pieces.length - 1];
  return [last.node, last.node.data.length];
}

/** 把一块正文（编辑器的根节点）切成要念的句子。 */
export function readableSentences(root: Element, maxChars = MAX_CHARS): ReadSentence[] {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest(SKIP) || !(node as Text).data) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const groups: Array<{ block: Element; pieces: Piece[]; text: string }> = [];
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const block = node.parentElement?.closest(BLOCKS) ?? root;
    let group = groups[groups.length - 1];
    if (!group || group.block !== block) {
      group = { block, pieces: [], text: "" };
      groups.push(group);
    }
    group.pieces.push({ node, start: group.text.length });
    group.text += node.data;
  }

  const sentences: ReadSentence[] = [];
  for (const group of groups) {
    for (const [rawStart, rawEnd] of sentenceSpans(group.text, maxChars)) {
      let start = rawStart;
      let end = rawEnd;
      while (start < end && /\s/.test(group.text[start])) start++;
      while (end > start && /\s/.test(group.text[end - 1])) end--;
      const text = group.text.slice(start, end).replace(/\s+/g, " ");
      if (!hasWords(text)) continue;
      const range = doc.createRange();
      range.setStart(...locate(group.pieces, start, false));
      range.setEnd(...locate(group.pieces, end, true));
      sentences.push({ text, range });
    }
  }
  return sentences;
}

/** 这个位置落在哪一句（落在两句之间就算后面那句）；不在正文里返回 -1。 */
export function sentenceAt(sentences: ReadSentence[], node: Node, offset: number): number {
  for (let i = 0; i < sentences.length; i++) {
    const range = sentences[i].range;
    try {
      if (range.comparePoint(node, offset) <= 0) return i;
    } catch {
      return -1;
    }
  }
  return -1;
}
