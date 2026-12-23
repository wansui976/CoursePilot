/** 卡片里的围栏代码：编程题的起点和参考写法（后端 `srs::card_front` / `card_back` 写的）。 */
export const CARD_FENCE = /^```[^\n]*\n([\s\S]*?)\n?```$/gm;

/** 只要题面，不要代码：错题本那种小卡放不下。 */
export function cardHeadline(text: string): string {
  return text.replace(CARD_FENCE, "").trim() || text;
}
