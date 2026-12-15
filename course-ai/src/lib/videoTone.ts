/**
 * 黑板主题下的「视频画面」变暗（设置 → 外观 → 视频画面，`stores/lookPrefs` 的 `videoTone`）。
 *
 * 白底课件、白底讲义在深色界面里一亮一大片，界面换了黑板，画面还是一张白纸。这里把画面的
 * 明暗反过来、颜色不变：白底变成近黑、黑字变成近白，红字还是红、蓝图还是蓝。
 *
 * 用的是 CSS 滤镜 `invert(1) hue-rotate(180deg)`：invert 把每个通道 c 变成 1 − c，
 * hue-rotate(180°) 的矩阵（规范里按 Rec.709 亮度权重 0.213 / 0.715 / 0.072 写的）正好是
 * c ↦ 2Y − c。两步合起来 c ↦ 1 − 2Y + c = (1 − Y) + (c − Y)：亮度 Y 换成 1 − Y，
 * 色度（c − Y）原样留着。再用 contrast 把两头收一收（白底落在 9% 灰、黑字落在 91% 灰），
 * 不出纯黑纯白。纯 CSS 滤镜在 Chromium 和 WebKit 上都走 GPU，不用 SVG 滤镜。
 *
 * 「自动」只在画面大半是白底时变暗：讲课视频常在拍人的镜头和课件之间切，拍人的镜头反过来
 * 像底片。判断靠每秒取一次 32×18 的小样（`paperShare`），连着两次够白才变暗、连着两次
 * 不够白才变回来（`nextTone`），跳转后按一次取样直接定，免得来回闪。
 *
 * 思路来自社区 PR（借鉴 B 站 UP 主渚月_NagiLune 的 BiliFocus 扩展的「保色度反相亮度」），
 * 这里只借了思路，滤镜和判断都是自己推的。
 */

export type VideoTone = "original" | "auto" | "dark";

export const VIDEO_TONES: VideoTone[] = ["original", "auto", "dark"];

/** 亮度反过来、颜色不变，两头收到 9% / 91%。 */
export const VIDEO_DARK_FILTER = "invert(1) hue-rotate(180deg) contrast(0.82)";

/** 取样的尺寸：够分辨白底和拍人的镜头，又小到每秒一次也不费事。 */
export const SAMPLE_WIDTH = 32;
export const SAMPLE_HEIGHT = 18;

/** 算「纸」的像素：够亮、又几乎没有颜色（白底、浅灰底）。 */
const PAPER_LUMA = 0.7;
const PAPER_CHROMA = 0.15;
/** 近黑的像素：画进视频里的黑边。缩到 32×18 后课件上的黑字早被平均成灰了，落不到这里。 */
const BLACK_LUMA = 0.08;

/** 够白就变暗、不够白才变回来，两条线隔开一段，免得在边上来回跳。 */
export const TONE_ON = 0.5;
export const TONE_OFF = 0.35;
/** 画面里近黑超过这么多（多半是画进视频里的黑边）就不变暗：反过来黑边会变成两条亮带。 */
export const TONE_MAX_BLACK = 0.2;
/** 连着几次取样都这样才切换。 */
const TONE_STREAK = 2;

export interface FrameStats {
  /** 「纸」像素的占比。 */
  paper: number;
  /** 近黑像素的占比。 */
  black: number;
}

/** 一帧 RGBA 像素（`getImageData().data`）里纸和近黑各占多少。 */
export function frameStats(rgba: ArrayLike<number>): FrameStats {
  const pixels = Math.floor(rgba.length / 4);
  if (pixels === 0) return { paper: 0, black: 0 };
  let paper = 0;
  let black = 0;
  for (let i = 0; i < pixels * 4; i += 4) {
    const r = rgba[i] / 255;
    const g = rgba[i + 1] / 255;
    const b = rgba[i + 2] / 255;
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    if (luma >= PAPER_LUMA && chroma <= PAPER_CHROMA) paper += 1;
    else if (luma < BLACK_LUMA) black += 1;
  }
  return { paper: paper / pixels, black: black / pixels };
}

/** 这一帧单看像不像白底课件。 */
export function looksLikePaper(stats: FrameStats): boolean {
  return stats.paper >= TONE_ON && stats.black < TONE_MAX_BLACK;
}

export interface ToneState {
  dark: boolean;
  /** 连着几次取样和现在的状态不一样。 */
  streak: number;
}

export const TONE_START: ToneState = { dark: false, streak: 0 };

/**
 * 按这一次取样推下一个状态。`immediate`（刚打开、刚跳转）时一次就定；
 * 平常要连着两次才切，镜头一晃、翻页那一下的白场不会让画面闪一下。
 */
export function nextTone(state: ToneState, stats: FrameStats, immediate = false): ToneState {
  if (immediate) return { dark: looksLikePaper(stats), streak: 0 };
  const wantsChange = state.dark
    ? stats.paper < TONE_OFF || stats.black >= TONE_MAX_BLACK
    : looksLikePaper(stats);
  if (!wantsChange) return { dark: state.dark, streak: 0 };
  const streak = state.streak + 1;
  return streak >= TONE_STREAK ? { dark: !state.dark, streak: 0 } : { dark: state.dark, streak };
}

/**
 * 取样只取画面上看得见的那块：去黑边裁掉的四边（占比）不算，不然画进视频里的黑边
 * 会把白底课件判成「有黑边，别变暗」。
 */
export function sampleRect(
  videoWidth: number,
  videoHeight: number,
  insets: { top: number; right: number; bottom: number; left: number } | null | undefined,
): { x: number; y: number; width: number; height: number } {
  const clamp = (value: number) => (Number.isFinite(value) ? Math.min(0.45, Math.max(0, value)) : 0);
  const top = clamp(insets?.top ?? 0);
  const right = clamp(insets?.right ?? 0);
  const bottom = clamp(insets?.bottom ?? 0);
  const left = clamp(insets?.left ?? 0);
  return {
    x: videoWidth * left,
    y: videoHeight * top,
    width: Math.max(1, videoWidth * (1 - left - right)),
    height: Math.max(1, videoHeight * (1 - top - bottom)),
  };
}
