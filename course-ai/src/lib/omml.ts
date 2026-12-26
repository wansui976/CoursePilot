import katex from "katex";

/**
 * LaTeX → Word 原生公式（OMML），导出 Word 时用。
 *
 * KaTeX 本来就能给出 MathML（和笔记里画公式同一套解析，画得出来的就转得了），
 * 这里把 MathML 逐个节点换成 OMML。Word 里双击就能接着改，不是图片。
 * 返回 `<m:oMath>` 里面的内容；KaTeX 读不懂的返回 null，由导出那边写成原文。
 */
export function latexToOmml(latex: string, display = false): string | null {
  if (!latex.trim()) return null;
  try {
    const html = katex.renderToString(latex, {
      output: "mathml",
      displayMode: display,
      throwOnError: true,
      strict: "ignore",
    });
    const doc = new DOMParser().parseFromString(html, "application/xml");
    const semantics = doc.getElementsByTagNameNS("*", "semantics")[0];
    const body = semantics?.firstElementChild;
    return body ? convertAll([body]) || null : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- 基本件

/** Word 会给空的位置画一个虚线框；放一个零宽空格就不画了。 */
const EMPTY = "\u200b";

const FONT = '<w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/></w:rPr>';

function escapeXml(value: string): string {
  return (
    value
      // XML 1.0 不许出现的控制字符：留着 Word 会说文件损坏。
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
  );
}

function run(text: string, props = ""): string {
  if (!text) return "";
  const mathProps = props ? `<m:rPr>${props}</m:rPr>` : "";
  return `<m:r>${mathProps}${FONT}<m:t xml:space="preserve">${escapeXml(text)}</m:t></m:r>`;
}

function chr(value: string): string {
  return `<m:chr m:val="${escapeXml(value)}"/>`;
}

const UPRIGHT = '<m:sty m:val="p"/>';

/** KaTeX 的 mathvariant → Word 的字体和字形。 */
const VARIANTS: Record<string, string> = {
  normal: UPRIGHT,
  bold: '<m:sty m:val="b"/>',
  "bold-italic": '<m:sty m:val="bi"/>',
  "double-struck": `<m:scr m:val="double-struck"/>${UPRIGHT}`,
  script: `<m:scr m:val="script"/>${UPRIGHT}`,
  "bold-script": '<m:scr m:val="script"/><m:sty m:val="b"/>',
  fraktur: `<m:scr m:val="fraktur"/>${UPRIGHT}`,
  "bold-fraktur": '<m:scr m:val="fraktur"/><m:sty m:val="b"/>',
  "sans-serif": `<m:scr m:val="sans-serif"/>${UPRIGHT}`,
  "bold-sans-serif": '<m:scr m:val="sans-serif"/><m:sty m:val="b"/>',
  "sans-serif-italic": '<m:scr m:val="sans-serif"/><m:sty m:val="i"/>',
  monospace: `<m:scr m:val="monospace"/>${UPRIGHT}`,
};

/** 求和、积分这类大运算符：上下限跟着它走，后面那一项算它的运算对象。 */
const NARY = new Set([..."∑∏∐∫∬∭⨌∮∯∰⋂⋃⋀⋁⨀⨁⨂⨄⨆"]);

/** 头上的记号 → Word 的组合字符。 */
const ACCENTS: Record<string, string> = {
  "^": "\u0302",
  "ˆ": "\u0302",
  "~": "\u0303",
  "˜": "\u0303",
  "ˉ": "\u0305",
  "˙": "\u0307",
  "¨": "\u0308",
  "ˊ": "\u0301",
  "´": "\u0301",
  "ˋ": "\u0300",
  "`": "\u0300",
  "˘": "\u0306",
  "ˇ": "\u030c",
  "˚": "\u030a",
  "⃗": "\u20d7",
  "→": "\u20d7",
  "←": "\u20d6",
  "↔": "\u20e1",
};
const OVERLINE = new Set(["‾", "¯", "_"]);
const BRACES = new Set(["⏞", "⏟", "⏠", "⏡", "⎴", "⎵"]);
const ARROWS = new Set([..."→←↔⇒⇐⇔↦⇀⇁↼↽⇌⇋↠↞↪↩"]);

// ---------------------------------------------------------------- 遍历

function kids(element: Element): Element[] {
  return Array.from(element.children);
}

function name(element: Element | undefined): string {
  return element?.localName ?? "";
}

function text(element: Element | undefined): string {
  // U+2061 / 2062 / 2063 是「函数应用」「不可见乘号 / 逗号」，Word 里会显示成方块。
  return (element?.textContent ?? "").replace(/[\u2061-\u2064]/g, "");
}

/** 只起包裹作用的层（mrow、mstyle、mpadded），里面只有一个时剥掉。 */
function unwrap(element: Element | undefined): Element | undefined {
  let current = element;
  while (current && ["mrow", "mstyle", "mpadded", "semantics"].includes(name(current))) {
    const inner = kids(current).filter((child) => name(child) !== "annotation");
    if (inner.length !== 1) return current;
    current = inner[0];
  }
  return current;
}

/** 这个节点就是一个符号时，返回它。 */
function symbol(element: Element | undefined): string {
  const inner = unwrap(element);
  return name(inner) === "mo" && inner!.children.length === 0 ? text(inner).trim() : "";
}

function isNary(element: Element | undefined): boolean {
  return NARY.has(symbol(element));
}

/** 必须有内容的位置（分子、底数……）。 */
function arg(tag: string, content: string): string {
  return `<m:${tag}>${content || run(EMPTY)}</m:${tag}>`;
}

function argOf(tag: string, element: Element | undefined): string {
  return arg(tag, element ? convertAll([element]) : "");
}

function convertAll(elements: Element[]): string {
  let out = "";
  let index = 0;
  while (index < elements.length) {
    const [xml, next] = convertAt(elements, index);
    out += xml;
    index = next;
  }
  return out;
}

/** 转第 index 个；大运算符会把后面一项也吃进去，所以连同「接着从哪转」一起返回。 */
function convertAt(elements: Element[], index: number): [string, number] {
  const element = elements[index];
  const nary = naryParts(element);
  if (nary) {
    const following = elements[index + 1];
    // 后面是另一个符号（等号、加号、括号）就不算运算对象。
    const operand = following && !["mspace", ""].includes(name(following)) && (!symbol(following) || isNary(following));
    const [body, next] = operand ? convertAt(elements, index + 1) : ["", index + 1];
    return [naryXml(nary, body), next];
  }
  return [convert(element), index + 1];
}

interface Nary {
  op: string;
  sub?: Element;
  sup?: Element;
  /** 上下限写在正上正下（行间的 ∑），不然写在右边（积分、行内的 ∑）。 */
  stacked: boolean;
}

function naryParts(element: Element): Nary | null {
  const tag = name(element);
  if (tag === "mo") return isNary(element) ? { op: symbol(element), stacked: false } : null;
  const [base, first, second] = kids(element);
  if (!isNary(base)) return null;
  const op = symbol(base);
  switch (tag) {
    case "munderover":
      return { op, sub: first, sup: second, stacked: true };
    case "munder":
      return { op, sub: first, stacked: true };
    case "mover":
      return { op, sup: first, stacked: true };
    case "msubsup":
      return { op, sub: first, sup: second, stacked: false };
    case "msub":
      return { op, sub: first, stacked: false };
    case "msup":
      return { op, sup: first, stacked: false };
    default:
      return null;
  }
}

function naryXml({ op, sub, sup, stacked }: Nary, body: string): string {
  const hide = `${sub ? "" : '<m:subHide m:val="1"/>'}${sup ? "" : '<m:supHide m:val="1"/>'}`;
  return (
    `<m:nary><m:naryPr>${chr(op)}<m:limLoc m:val="${stacked ? "undOvr" : "subSup"}"/>${hide}</m:naryPr>` +
    `<m:sub>${sub ? convertAll([sub]) : ""}</m:sub><m:sup>${sup ? convertAll([sup]) : ""}</m:sup>` +
    `${arg("e", body)}</m:nary>`
  );
}

function convert(element: Element): string {
  const children = kids(element);
  switch (name(element)) {
    case "mrow":
      // aligned 里等号左边的空组：留个占位，不然 LibreOffice 会把「= b」标成缺左边的错误公式。
      return children.length ? (fenced(children) ?? convertAll(children)) : run(EMPTY);
    case "mi": {
      const value = text(element);
      const variant = VARIANTS[element.getAttribute("mathvariant") ?? ""];
      // 多个字母连在一起的是函数名（sin、softmax），正体；单个字母默认斜体。
      return run(value, variant ?? ([...value].length > 1 ? UPRIGHT : ""));
    }
    case "mn":
      return run(text(element), VARIANTS[element.getAttribute("mathvariant") ?? ""] ?? "");
    case "mo":
      // \overset 这类会把整个结构塞进 mo 里。
      return children.length ? convertAll(children) : run(text(element));
    case "mtext":
      return run(text(element), "<m:nor/>");
    case "mspace":
      return space(element);
    case "msup":
      return `<m:sSup>${argOf("e", children[0])}${argOf("sup", children[1])}</m:sSup>`;
    case "msub":
      return `<m:sSub>${argOf("e", children[0])}${argOf("sub", children[1])}</m:sSub>`;
    case "msubsup":
      return `<m:sSubSup>${argOf("e", children[0])}${argOf("sub", children[1])}${argOf("sup", children[2])}</m:sSubSup>`;
    case "mfrac": {
      const noBar = /^0(?:[a-z%]|$)/.test(element.getAttribute("linethickness") ?? "");
      const props = noBar ? '<m:fPr><m:type m:val="noBar"/></m:fPr>' : "";
      return `<m:f>${props}${argOf("num", children[0])}${argOf("den", children[1])}</m:f>`;
    }
    case "msqrt":
      return `<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/>${arg("e", convertAll(children))}</m:rad>`;
    case "mroot":
      return `<m:rad>${argOf("deg", children[1])}${argOf("e", children[0])}</m:rad>`;
    case "mover":
      return over(children[0], children[1]);
    case "munder":
      return under(children[0], children[1]);
    case "munderover":
      return limit("limUpp", limit("limLow", convertAll([children[0]]), children[1]), children[2]);
    case "mtable":
      return table(element);
    case "mphantom":
      return `<m:phant><m:phantPr><m:show m:val="0"/></m:phantPr>${arg("e", convertAll(children))}</m:phant>`;
    case "menclose":
      return enclosed(element);
    case "annotation":
      return "";
    default:
      // mstyle、mpadded、mtd…… 只取里面的内容。
      return children.length ? convertAll(children) : run(text(element));
  }
}

/** \quad 这类间距换成对应宽度的空格；负的和太窄的不要。 */
function space(element: Element): string {
  if (element.getAttribute("linebreak") === "newline") return "<m:r><w:br/></m:r>";
  const width = parseFloat(element.getAttribute("width") ?? "0");
  if (!(width > 0.1)) return "";
  if (width < 0.2) return run("\u2009");
  if (width < 0.5) return run("\u2005");
  return run("\u2003".repeat(Math.min(4, Math.max(1, Math.round(width)))));
}

/** `\left( … \right)`：括号跟着内容长高。`\middle|` 把里面分成几段；只有一边的（cases）另一边留空。 */
function fenced(children: Element[]): string | null {
  const isFence = (element: Element) => name(element) === "mo" && element.getAttribute("fence") === "true";
  const opens = children.length > 1 && isFence(children[0]);
  const closes = children.length > 1 && isFence(children[children.length - 1]);
  if (!opens && !closes) return null;
  const inner = children.slice(opens ? 1 : 0, closes ? -1 : undefined);
  const parts: Element[][] = [[]];
  let separator = "";
  for (const child of inner) {
    if (isFence(child)) {
      separator ||= fenceChar(child);
      parts.push([]);
    } else parts[parts.length - 1].push(child);
  }
  const props =
    `<m:begChr m:val="${opens ? escapeXml(fenceChar(children[0])) : ""}"/>` +
    (separator ? `<m:sepChr m:val="${escapeXml(separator)}"/>` : "") +
    `<m:endChr m:val="${closes ? escapeXml(fenceChar(children[children.length - 1])) : ""}"/>`;
  return `<m:d><m:dPr>${props}</m:dPr>${parts.map((part) => arg("e", convertAll(part))).join("")}</m:d>`;
}

function fenceChar(element: Element): string {
  const value = text(element).trim();
  if (value === "∣") return "|";
  if (value === "∥") return "‖";
  return value;
}

function limit(tag: "limLow" | "limUpp", base: string, lim: Element | undefined): string {
  return `<m:${tag}>${arg("e", base)}${argOf("lim", lim)}</m:${tag}>`;
}

function groupChr(value: string, pos: "top" | "bot", base: string): string {
  const vertical = pos === "top" ? "bot" : "top";
  return (
    `<m:groupChr><m:groupChrPr>${chr(value)}<m:pos m:val="${pos}"/><m:vertJc m:val="${vertical}"/></m:groupChrPr>` +
    `${arg("e", base)}</m:groupChr>`
  );
}

function over(base: Element | undefined, mark: Element | undefined): string {
  const sign = symbol(mark);
  const content = base ? convertAll([base]) : "";
  if (OVERLINE.has(sign)) {
    return `<m:bar><m:barPr><m:pos m:val="top"/></m:barPr>${arg("e", content)}</m:bar>`;
  }
  if (BRACES.has(sign)) return groupChr(sign, "top", content);
  if (ACCENTS[sign] && !ARROWS.has(symbol(base))) {
    return `<m:acc><m:accPr>${chr(ACCENTS[sign])}</m:accPr>${arg("e", content)}</m:acc>`;
  }
  // \xrightarrow{k}：箭头跟着上面的字拉长。
  if (ARROWS.has(symbol(base)) && mark) {
    return (
      `<m:groupChr><m:groupChrPr>${chr(symbol(base))}<m:vertJc m:val="bot"/></m:groupChrPr>` +
      `${argOf("e", mark)}</m:groupChr>`
    );
  }
  return limit("limUpp", content, mark);
}

function under(base: Element | undefined, mark: Element | undefined): string {
  const sign = symbol(mark);
  const content = base ? convertAll([base]) : "";
  if (OVERLINE.has(sign)) {
    return `<m:bar><m:barPr><m:pos m:val="bot"/></m:barPr>${arg("e", content)}</m:bar>`;
  }
  if (BRACES.has(sign)) return groupChr(sign, "bot", content);
  return limit("limLow", content, mark);
}

/** 矩阵、cases、aligned。Word 的矩阵画不了格线，`array` 里的竖线、横线略去。 */
function table(element: Element): string {
  const rows = kids(element).map(kids);
  // `\tag{1}`：KaTeX 用一行表把编号推到右边；Word 里写在公式后面。
  if (element.getAttribute("width") === "100%") {
    return rows
      .map((cells) =>
        cells
          .map((cell) => convertAll(kids(cell)))
          .filter(Boolean)
          .join(run("\u2003")),
      )
      .join("<m:r><w:br/></m:r>");
  }
  const columns = Math.max(1, ...rows.map((cells) => cells.length));
  const aligns = (element.getAttribute("columnalign") ?? "").split(/\s+/);
  const columnProps = Array.from({ length: columns }, (_, index) => {
    const align = ["left", "right"].includes(aligns[index]) ? aligns[index] : "center";
    return `<m:mc><m:mcPr><m:count m:val="1"/><m:mcJc m:val="${align}"/></m:mcPr></m:mc>`;
  }).join("");
  // aligned 的两列紧挨着（等号贴着左边那列），默认的列距会把式子拉开。
  const tight = /^0(?:em|px)?\b/.test(element.getAttribute("columnspacing") ?? "");
  const gap = tight ? '<m:cGpRule m:val="3"/><m:cGp m:val="60"/>' : "";
  const body = rows
    .map((cells) => {
      const filled = Array.from({ length: columns }, (_, index) =>
        arg("e", cells[index] ? convertAll(kids(cells[index])) : ""),
      );
      return `<m:mr>${filled.join("")}</m:mr>`;
    })
    .join("");
  return `<m:m><m:mPr><m:plcHide m:val="1"/>${gap}<m:mcs>${columnProps}</m:mcs></m:mPr>${body}</m:m>`;
}

/** \boxed 是整圈框；\cancel 这类只留划掉的那道线。 */
function enclosed(element: Element): string {
  const notation = (element.getAttribute("notation") ?? "").split(/\s+/);
  const strikes = [
    notation.includes("horizontalstrike") ? '<m:strikeH m:val="1"/>' : "",
    notation.includes("verticalstrike") ? '<m:strikeV m:val="1"/>' : "",
    notation.includes("updiagonalstrike") ? '<m:strikeBLTR m:val="1"/>' : "",
    notation.includes("downdiagonalstrike") ? '<m:strikeTLBR m:val="1"/>' : "",
  ].join("");
  const hidden = notation.includes("box")
    ? ""
    : '<m:hideTop m:val="1"/><m:hideBot m:val="1"/><m:hideLeft m:val="1"/><m:hideRight m:val="1"/>';
  return (
    `<m:borderBox><m:borderBoxPr>${hidden}${strikes}</m:borderBoxPr>` +
    `${arg("e", convertAll(kids(element)))}</m:borderBox>`
  );
}
