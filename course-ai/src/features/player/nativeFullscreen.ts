import { invoke } from "@tauri-apps/api/core";
import { applyNativeInsets } from "@/lib/nativeInsets";
import { isAndroid } from "@/lib/platform";

/**
 * Android 视频全屏（#59）：播放器自己用 CSS 铺满视口，但手机竖着拿时画面只是竖着放大，
 * `getCurrentWindow().setFullscreen` 在手机上也不转屏。这里请原生（MobileFilesPlugin 的
 * `set_video_fullscreen`）把横向的视频转成横屏，并收起状态栏和导航栏；退出时放开方向
 * （回到跟随系统）、系统栏放回来。其它平台什么都不做。
 */
export function setNativeVideoFullscreen(active: boolean, landscape: boolean): void {
  if (!isAndroid()) return;
  invoke("plugin:mobile-files|set_video_fullscreen", { active, landscape })
    // 系统栏收起 / 放回不一定触发 resize：等它们动完重取一次边距，控制栏别还让着看不见的导航栏。
    .then(() => window.setTimeout(() => void applyNativeInsets(), 300))
    .catch(() => {
      // 原生那边失败也无妨：CSS 已经让视频铺满当前屏幕。
    });
}

/** 横向的视频（宽不小于高）全屏时转横屏；竖拍的、纯音频、还没拿到尺寸的照当前方向放。 */
export function wantsLandscapeFullscreen(videoWidth: number, videoHeight: number): boolean {
  return videoWidth > 0 && videoHeight > 0 && videoWidth >= videoHeight;
}
