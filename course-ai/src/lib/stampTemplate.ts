/**
 * 「记一笔」和截图下面那行写什么（借鉴 Obsidian Media Extended 的时间戳 / 截图模板）。
 * 模板是一行字，里面的占位符换成这一刻的内容；`{{time}}` 换成可点的时间戳，其余换成纯文字。
 * 模板里没写 `{{time}}` 时，时间戳放在最前面——「记一笔」记的首先是时间。
 */

export const STAMP_VARIABLES = ["time", "title", "chapter", "sentence", "date"] as const;
export type StampVariable = (typeof STAMP_VARIABLES)[number];

export const DEFAULT_STAMP_TEMPLATE = "{{time}} ";
export const DEFAULT_FRAME_TEMPLATE = "{{time}} ";
/** 模板最长多少字：一行写不下的东西不该是每次都自动插的。 */
export const MAX_TEMPLATE_CHARS = 120;

export interface StampContext {
  ms: number;
  /** 视频名。 */
  title: string | null;
  /** 这一刻所在的章节名。 */
  chapter: string | null;
  /** 这一刻正在讲的那句。 */
  sentence: string | null;
  /** 记的那天（本地日期，YYYY-MM-DD）。 */
  date: string;
}

export type StampInline =
  | { type: "timestamp"; attrs: { ms: number } }
  | { type: "text"; text: string };

const PLACEHOLDER = /\{\{\s*(\w+)\s*\}\}/g;

/** 存之前收拾一下：去掉换行（模板只有一行），截到上限；空了就用默认的。 */
export function normalizeTemplate(template: string, fallback = DEFAULT_STAMP_TEMPLATE): string {
  const oneLine = template.replace(/[\r\n]+/g, " ").slice(0, MAX_TEMPLATE_CHARS);
  return oneLine.trim() ? oneLine : fallback;
}

/** 本地日期 YYYY-MM-DD。 */
export function localDate(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * 按模板生成要插进笔记的一串行内内容。不认识的占位符原样留着（写错了看得见）；
 * 没有值的（没有章节、没有文稿）换成空，连带它后面紧跟的一个空格一起去掉，免得留下两个空格。
 * 结尾是时间戳时补一个空格，光标停在后面接着写。
 */
export function renderStampTemplate(template: string, context: StampContext): StampInline[] {
  const source = normalizeTemplate(template);
  const withTime = /\{\{\s*time\s*\}\}/.test(source) ? source : `{{time}} ${source}`;
  const out: StampInline[] = [];
  const pushText = (text: string) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last?.type === "text") last.text += text;
    else out.push({ type: "text", text });
  };
  let at = 0;
  for (const match of withTime.matchAll(PLACEHOLDER)) {
    pushText(withTime.slice(at, match.index));
    at = match.index + match[0].length;
    const name = match[1] as StampVariable;
    if (name === "time") {
      out.push({ type: "timestamp", attrs: { ms: Math.max(0, Math.round(context.ms)) } });
      continue;
    }
    if (!(STAMP_VARIABLES as readonly string[]).includes(name)) {
      pushText(match[0]);
      continue;
    }
    const value = (context[name] ?? "").replace(/\s+/g, " ").trim();
    if (value) pushText(value);
    else if (withTime[at] === " ") at += 1;
  }
  pushText(withTime.slice(at));
  if (out[out.length - 1]?.type !== "text") out.push({ type: "text", text: " " });
  return out;
}
