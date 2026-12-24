import { breaksAtPunctuation as clauseBreak, emWidth } from "@/lib/clauseBreak";

/** 字幕字号拟合：先按框高给出上限，再按框宽估算折行，放不下就逐步缩小。 */

export const CAPTION_SAFE_LINES = 2;
export const CAPTION_LINE_HEIGHT = 1.375; // Tailwind `leading-snug`
export const CAPTION_SAFE_HEIGHT_RATIO = 0.9;
/** 双语时译文行按原文的 0.82 倍字号排。 */
export const TRANSLATION_SCALE = 0.82;
/** 字幕按钮左右内边距（px-3 × 2）。 */
const PADDING_X = 24;
/** 逐行字幕底左右各 0.32em 的内边距（见 .ca-caption-line）。 */
const LINE_PADDING_EM = 0.64;
const MAX_FONT = 120;

function estimatedLines(text: string, fontSize: number, widthPx: number): number {
  const width = widthPx - LINE_PADDING_EM * fontSize;
  if (width <= 0) return 1;
  return Math.max(1, Math.ceil((emWidth(text) * fontSize) / width));
}

/**
 * 给定字幕框的像素尺寸与文字，返回字号。
 *
 * 上限沿用原先的高度公式（原文预留两行、双语再加一行 0.82 倍的译文），正常长度的
 * 字幕结果不变；只有按宽度估算会折成更多行、超出框高时才继续缩小——窄屏（手机竖屏）
 * 上的长译文原先会被字幕框裁掉。量不到宽度（jsdom、首帧）时跳过宽度这一步。
 */
export function fitCaptionFontSize({
  boxWidthPx,
  boxHeightPx,
  primary,
  translation,
}: {
  boxWidthPx: number;
  boxHeightPx: number;
  primary: string;
  /** 双语模式下的译文；单语传 undefined。 */
  translation?: string;
}): number {
  const available = boxHeightPx * CAPTION_SAFE_HEIGHT_RATIO;
  const min = translation ? 10 : 12;
  const safeLines = CAPTION_SAFE_LINES + (translation ? TRANSLATION_SCALE : 0);
  let fontSize = Math.min(MAX_FONT, Math.max(min, available / (safeLines * CAPTION_LINE_HEIGHT)));

  const textWidth = boxWidthPx - PADDING_X;
  if (textWidth <= 0) return fontSize;
  while (fontSize > min) {
    const lines =
      estimatedLines(primary, fontSize, textWidth) +
      (translation
        ? TRANSLATION_SCALE * estimatedLines(translation, fontSize * TRANSLATION_SCALE, textWidth)
        : 0);
    if (lines * fontSize * CAPTION_LINE_HEIGHT <= available) break;
    fontSize -= 0.5;
  }
  return Math.max(min, fontSize);
}

/** 这句字幕折成两行时能不能在标点后面断（见 lib/clauseBreak）；字幕框和逐行字幕底的内边距先扣掉。 */
export function breaksAtPunctuation(text: string, fontSize: number, boxWidthPx: number): boolean {
  return clauseBreak(text, fontSize, boxWidthPx - PADDING_X - LINE_PADDING_EM * fontSize);
}

/**
 * 按给定字号估算字幕内容需要的框高（像素，含安全余量）。字号已到下限仍放不下时
 * （手机竖屏的矮舞台），字幕框据此向上长高，而不是把字裁掉。量不到宽度时返回 0。
 */
export function captionRequiredHeight({
  fontSize,
  boxWidthPx,
  primary,
  translation,
}: {
  fontSize: number;
  boxWidthPx: number;
  primary: string;
  translation?: string;
}): number {
  const textWidth = boxWidthPx - PADDING_X;
  if (textWidth <= 0) return 0;
  const lines =
    estimatedLines(primary, fontSize, textWidth) +
    (translation
      ? TRANSLATION_SCALE * estimatedLines(translation, fontSize * TRANSLATION_SCALE, textWidth)
      : 0);
  return (lines * fontSize * CAPTION_LINE_HEIGHT) / CAPTION_SAFE_HEIGHT_RATIO;
}

/** 预留稳定高度，避免短暂静音或下一句换行时视频反复缩放。 */
export function stripHeight(scale: number, bilingual: boolean) {
  return bilingual
    ? `clamp(${64 * scale}px, 10vh, ${104 * scale}px)`
    : `clamp(${42 * scale}px, 7vh, ${76 * scale}px)`;
}
