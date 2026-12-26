import { useLayoutEffect, type RefObject } from "react";

// 全角范围：谚文字母、中日韩部首至彝文、谚文音节、兼容汉字、竖排标点、全角形式。
const WIDE_CHAR = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/;

/** 一段文字以 1em 为单位的估算宽度：中日韩全角字约 1em，其余（拉丁、数字、空格）约 0.55em。 */
export function emWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += WIDE_CHAR.test(ch) ? 1 : 0.55;
  return width;
}

/** 句中可以断开的标点（西文的要后面跟空格，免得拆开「3.14」「10:20」）。 */
const CLAUSE_END = /[，。；：、！？]|[,.;:!?](?=\s)/g;
/** 标点断出来的短行至少占全句这么多，不然「好，」单独一行还不如照字数折。 */
const MIN_CLAUSE_SHARE = 0.3;

/**
 * 一句话要折成两行时，能不能就在标点后面断（「接下来看随机梯度下降：／每次只用一个小批量…」）。
 * 能就给这一行加 `break-keep`，浏览器只在标点处折；不能就照字数折，免得多折出一行。
 */
export function breaksAtPunctuation(text: string, fontSize: number, widthPx: number): boolean {
  const total = emWidth(text);
  const lineEm = widthPx / fontSize;
  if (!(lineEm > 0) || total <= lineEm || total > lineEm * 2) return false;
  for (const match of text.matchAll(CLAUSE_END)) {
    const at = match.index + 1;
    const head = emWidth(text.slice(0, at));
    const tail = emWidth(text.slice(at).trim());
    if (Math.min(head, tail) < total * MIN_CLAUSE_SHARE) continue;
    if (head <= lineEm && tail <= lineEm) return true;
  }
  return false;
}

/** 给一块居中的短句（复习卡的题面）用：量出字号和宽度，能在标点后面断就断，宽度变了重算。 */
export function useClauseBreak(ref: RefObject<HTMLElement | null>, text: string) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      // 公式的字宽估不出来、代码自己分行，都照浏览器自己折。
      const keep =
        !el.querySelector(".katex, .ca-card-code") &&
        breaksAtPunctuation(el.textContent?.trim() ?? "", parseFloat(getComputedStyle(el).fontSize), el.clientWidth);
      el.classList.toggle("break-keep", keep);
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, text]);
}
