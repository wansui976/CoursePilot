/** 底部浮出的提示离底多高：让开底栏（横屏手机矮到 44px，按 --bottom-tab-h）、
 *  小窗播放条和安全区，不写死 56。 */
export function noticeBottom(overBottomTab: boolean) {
  return overBottomTab
    ? "calc(var(--bottom-tab-h) + var(--safe-bottom) + var(--mini-player-offset, 0px) + 16px)"
    : "calc(var(--safe-bottom) + 16px)";
}
