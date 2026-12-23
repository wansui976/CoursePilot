// 分享图里的一行字：把行内 Markdown 变成能直接画的纯文本，高亮（`==…==` / `<mark>`）留下位置，
// 由 ./render.ts 在字底下划一道。公式画不了 KaTeX，换成读得懂的写法。

import { highlightColor, type HighlightColor } from "@/lib/highlightColors";

export interface MarkRange {
  /** 在文字里的起止（字符串下标，含头不含尾）。 */
  start: number;
  end: number;
  color: HighlightColor;
}

export interface RichText {
  text: string;
  marks: MarkRange[];
}

/** 临时顶替的字用私有区编码：受保护的字从 E100 起，高亮的开头 E000 + 颜色序号，收尾 E00F。 */
const PROTECT_BASE = 0xe100;
const MARK_BASE = 0xe000;
const MARK_CLOSE = "\ue00f";
/** 公式里的符号和后面的字紧挨着。 */
const GLUE = "\ue0ff";
const COLORS: HighlightColor[] = ["yellow", "orange", "pink", "blue", "purple"];

/** 公式、代码、转义过的字里的记号不再当 Markdown 解析：先换成私有区的字，最后换回来。 */
function protect(text: string): string {
  return text.replace(/[!-/:-@[-`{-~]/g, (ch) => String.fromCharCode(PROTECT_BASE + ch.charCodeAt(0)));
}

function unprotect(text: string): string {
  return text.replace(/[\ue121-\ue17e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - PROTECT_BASE));
}

const SYMBOLS: Record<string, string> = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ", eta: "η",
  theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π",
  rho: "ρ", sigma: "σ", tau: "τ", upsilon: "υ", phi: "φ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  nabla: "∇", partial: "∂", sum: "∑", prod: "∏", int: "∫", infty: "∞", ell: "ℓ",
  forall: "∀", exists: "∃", emptyset: "∅", angle: "∠", triangle: "△", top: "ᵀ", prime: "′",
};
/** 两边留空格的运算符和箭头。 */
const OPERATORS: Record<string, string> = {
  leftarrow: "←", gets: "←", rightarrow: "→", to: "→", Rightarrow: "⇒", Leftarrow: "⇐", iff: "⇔",
  Leftrightarrow: "⇔", leftrightarrow: "↔", implies: "⇒", mapsto: "↦", times: "×", div: "÷", pm: "±", mp: "∓",
  leq: "≤", le: "≤", geq: "≥", ge: "≥", neq: "≠", ne: "≠", approx: "≈", equiv: "≡", sim: "∼", propto: "∝",
  ll: "≪", gg: "≫", in: "∈", notin: "∉", subset: "⊂", subseteq: "⊆", cup: "∪", cap: "∩", land: "∧", lor: "∨",
  perp: "⊥", parallel: "∥", mid: "|",
};
/** 不占空格的点、省略号。 */
const TIGHT: Record<string, string> = { cdot: "·", cdots: "…", ldots: "…", dots: "…", vdots: "…" };

const SUPERSCRIPT = "0⁰1¹2²3³4⁴5⁵6⁶7⁷8⁸9⁹+⁺-⁻=⁼(⁽)⁾nⁿiⁱ";
const SUBSCRIPT = "0₀1₁2₂3₃4₄5₅6₆7₇8₈9₉+₊-₋=₌(₍)₎aₐeₑiᵢjⱼkₖnₙoₒtₜxₓ";

function script(body: string, table: string, mark: "^" | "_"): string {
  const compact = body.replace(/\s+/g, "");
  if (/^[′ᵀ]+$/.test(compact)) return compact;
  if (mark === "^" && compact === "T") return "ᵀ";
  const chars = [...table];
  const mapped = [...compact].map((ch) => {
    const at = chars.findIndex((one, i) => i % 2 === 0 && one === ch);
    return at < 0 ? null : chars[at + 1];
  });
  if (mapped.every((ch) => ch != null)) return mapped.join("");
  return [...compact].length > 1 ? `${mark}(${compact})` : `${mark}${compact}`;
}

const atomic = (part: string) => (/^√?[\p{L}\p{N}.°′ᵀ⁰¹²³⁴-⁹₀-₉]*$/u.test(part.trim()) ? part.trim() : `(${part.trim()})`);

/** LaTeX 换成读得懂的一行字：`\theta \leftarrow \theta - \eta \nabla L` → `θ ← θ - η ∇L`。 */
export function readableMath(latex: string): string {
  let out = latex
    .replace(/\\(?:left|right|big|Big|bigl|bigr|displaystyle|limits|nolimits|quad|qquad)(?![a-zA-Z])/g, " ")
    .replace(/\\begin\{[^}]*\}|\\end\{[^}]*\}/g, " ")
    .replace(/\\\\|&/g, " ")
    .replace(/\\[,;:! ]/g, " ")
    .replace(/\\([a-zA-Z]+)/g, (whole, name: string) => {
      if (name in OPERATORS) return ` ${OPERATORS[name]} `;
      // 命令后面的空格只是用来断开的，符号紧挨着后面的字。
      if (name === "circ" || name === "degree") return "°";
      return name in SYMBOLS ? `${SYMBOLS[name]}${GLUE}` : name in TIGHT ? `${TIGHT[name]}${GLUE}` : whole;
    })
    .replace(/\ue0ff\s+(?=[\p{L}\p{N}∇∂∑∏∫(\\])/gu, "")
    .replace(/\ue0ff/g, "")
    .replace(/\^\s*°/g, "°")
    .replace(/\^([0-9a-zA-Z′ᵀ])/g, (_, body: string) => script(body, SUPERSCRIPT, "^"))
    .replace(/_([0-9a-zA-Z])/g, (_, body: string) => script(body, SUBSCRIPT, "_"));
  // 带花括号的从里往外拆，几层都行。
  for (let round = 0; round < 8; round++) {
    const next = out
      .replace(/\^\{([^{}]*)\}/g, (_, body: string) => script(body, SUPERSCRIPT, "^"))
      .replace(/_\{([^{}]*)\}/g, (_, body: string) => script(body, SUBSCRIPT, "_"))
      .replace(/\\[dt]?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, (_, a: string, b: string) => `${atomic(a)}/${atomic(b)}`)
      .replace(/\\sqrt\s*\{([^{}]*)\}/g, (_, body: string) => `√${atomic(body)}`)
      .replace(/\\(?![dt]?frac\b|sqrt\b)[a-zA-Z]+\s*\{([^{}]*)\}/g, "$1");
    if (next === out) break;
    out = next;
  }
  return out
    .replace(/\\([{}%$#&_|])/g, "$1")
    .replace(/\\([a-zA-Z]+)/g, "$1")
    .replace(/[{}]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const math = (_: string, latex: string) => protect(readableMath(latex));
const HTML_TAG = /<\/?(?:mark|br|u|b|i|em|strong|sub|sup|span|div|p|del|s|kbd|small|font|a)(?:\s+[a-z-]+=[^<>]*)?\s*\/?>/gi;

/** 去掉行内 Markdown 记号与时间戳（分享图里没法点），高亮留下位置和颜色。 */
export function richInline(source: string): RichText {
  const flat = source
    .replace(/\\\(([\s\S]+?)\\\)/g, math)
    .replace(/\\\[([\s\S]+?)\\\]/g, math)
    .replace(/\$\$([^$]+)\$\$/g, math)
    .replace(/\$([^\s$](?:[^$\n]*[^\s$\\])?)\$(?!\d)/g, math)
    .replace(/`((?:[^`\\]|\\.)+)`/g, (_, code: string) => protect(code.replace(/\\`/g, "`")))
    .replace(/\\([\\`*_~=[\]()#>+.!-])/g, (_, ch: string) => protect(ch))
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    // 课件、网页图这类嵌入不画；互链只写名字。
    .replace(/!\[\[[^\]]*\]\]/g, "")
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, name: string, alias?: string) => alias ?? name)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/▶?\s*\[(?:\d{1,3}:\d{2}(?::\d{2})?|p\.\d+)\]/g, "")
    .replace(/<mark(?:\s+data-color="([a-z]+)")?[^>]*>([\s\S]*?)<\/mark>/gi, (_, color: string, body: string) => {
      const index = COLORS.indexOf(highlightColor(color));
      return `${String.fromCharCode(MARK_BASE + index)}${body}${MARK_CLOSE}`;
    })
    .replace(/==([^=\s](?:[^=\n]*[^=\s])?)==/g, `${String.fromCharCode(MARK_BASE)}$1${MARK_CLOSE}`)
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1$2")
    .replace(/(^|[^\p{L}\p{N}_])_([^_\s](?:[^_]*[^_\s])?)_(?![\p{L}\p{N}_])/gu, "$1$2")
    .replace(HTML_TAG, "")
    .replace(/\s+/g, " ")
    .trim();
  let text = "";
  let open: MarkRange | null = null;
  const marks: MarkRange[] = [];
  for (const ch of unprotect(flat)) {
    const code = ch.charCodeAt(0);
    if (ch === MARK_CLOSE) {
      if (open && text.length > open.start) marks.push({ ...open, end: text.length });
      open = null;
    } else if (code >= MARK_BASE && code < MARK_BASE + COLORS.length) {
      open = { start: text.length, end: text.length, color: COLORS[code - MARK_BASE] };
    } else {
      text += ch;
    }
  }
  return { text, marks };
}

export interface LineMark {
  /** 在这一行里的起止。 */
  start: number;
  end: number;
  color: HighlightColor;
}

/** 折行后每一行上要划的高亮。折行只会丢掉断开处的空格，所以按先后找得回每行的位置。 */
export function marksByLine(text: string, lines: string[], marks: MarkRange[]): LineMark[][] {
  let cursor = 0;
  return lines.map((line) => {
    const at = Math.max(cursor, text.indexOf(line, cursor));
    cursor = at + line.length;
    return marks
      .map((mark) => ({ ...mark, start: Math.max(mark.start, at) - at, end: Math.min(mark.end, cursor) - at }))
      .filter((mark) => mark.end > mark.start);
  });
}
