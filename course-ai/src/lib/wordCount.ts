/**
 * 笔记字数：中文按字数（一个汉字、假名、全角标点外的 CJK 字符算一个），西文按词数，两者相加——
 * 和常见中文编辑器「字数」的算法一致。标点和空白不算。
 */
const CJK = /[㐀-䶿一-鿿豈-﫿぀-ヿ가-힯]/g;
const WORD = /[A-Za-z0-9À-ɏ]+(?:['’.-][A-Za-z0-9À-ɏ]+)*/g;

export function countWords(text: string): number {
  const cjk = text.match(CJK)?.length ?? 0;
  const words = text.replace(CJK, " ").match(WORD)?.length ?? 0;
  return cjk + words;
}

/** 读完大约几分钟：中文每分钟约 400 字（西文词按同一速度粗算），至少 1 分钟。 */
export function readingMinutes(count: number): number {
  return Math.max(1, Math.round(count / 400));
}
