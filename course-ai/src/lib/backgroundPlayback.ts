import { addPluginListener, invoke } from "@tauri-apps/api/core";
import { isAndroid, isIOS } from "@/lib/platform";

/**
 * 后台播放（设置 → 学习 → 播放，默认关）：切到别的 App、熄屏时视频的声音接着放。
 *
 * - Android：WebView 切到后台会把视频停掉。这里把「开没开、在不在放、标题」报给原生
 *   （`set_background_playback`），原生在放的时候撑着 WebView、起一个媒体前台服务，
 *   通知栏 / 锁屏 / 耳机按键的播放暂停经插件事件 `backgroundPlayback` 回来。
 * - iPhone / iPad：App 本来就声明了后台播放，只是播放器切走时会主动暂停没进小窗的视频；
 *   开着这项就不停（见播放器里的 visibilitychange）。
 * - 电脑上切走窗口视频本来就接着放，不给这一项。
 */

const KEY = "course-ai-background-playback";

export function backgroundPlaybackSupported(): boolean {
  return isAndroid() || isIOS();
}

export function loadBackgroundPlayback(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

const changeListeners = new Set<() => void>();
// localStorage 写不进去时，这次会话里仍按用户刚点的来。
let sessionOverride: boolean | null = null;

export function persistBackgroundPlayback(enabled: boolean): void {
  try {
    localStorage.setItem(KEY, enabled ? "1" : "0");
  } catch {
    // 存不进去就只在这次会话里生效。
  }
  sessionOverride = enabled;
  for (const listener of changeListeners) listener();
  resend();
}

function enabled(): boolean {
  return sessionOverride ?? loadBackgroundPlayback();
}

export function subscribeBackgroundPlayback(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

export function backgroundPlaybackSnapshot(): boolean {
  return enabled();
}

/** 通知栏、锁屏、耳机按键按了播放 / 暂停：交给现在报状态的那个播放器。 */
export interface PlaybackController {
  play: () => void;
  pause: () => void;
}

interface Reported {
  listen?: boolean;
  title: string;
  playing: boolean;
}

let owner: symbol | null = null;
let ownerState: Reported | null = null;
let controller: PlaybackController | null = null;
let lastSent = "";
let listening: Promise<unknown> | null = null;

/**
 * 播放器报自己的状态。同一时刻只认一个：在放的那个接过来；没在放的只在没人报、
 * 或者本来就是它的时候更新（视频页和小窗交接时不让暂停着的那个抢走）。
 */
export function reportPlayback(id: symbol, state: Reported, control: PlaybackController): void {
  if (owner !== null && owner !== id && !state.playing) return;
  owner = id;
  ownerState = state;
  controller = control;
  resend();
}

// 视频页卸掉、小窗紧接着接过去：晚一点再告诉原生「没有在放的了」，免得服务停了又起、通知闪一下。
const RELEASE_GRACE_MS = 400;
let releaseTimer: ReturnType<typeof setTimeout> | null = null;

/** 播放器卸掉了：是它在报就告诉原生没有在放的了。 */
export function releasePlayback(id: symbol): void {
  if (owner !== id) return;
  owner = null;
  ownerState = null;
  controller = null;
  if (releaseTimer !== null) clearTimeout(releaseTimer);
  releaseTimer = setTimeout(() => {
    releaseTimer = null;
    resend();
  }, RELEASE_GRACE_MS);
}

function resend(): void {
  if (releaseTimer !== null) {
    clearTimeout(releaseTimer);
    releaseTimer = null;
  }
  if (!isAndroid()) return;
  const active = ownerState !== null && (enabled() || ownerState.listen === true);
  const payload = {
    active,
    playing: active && ownerState!.playing,
    title: active ? ownerState!.title : "",
  };
  const key = JSON.stringify(payload);
  if (key === lastSent) return;
  lastSent = key;
  if (active) listenForActions();
  invoke("plugin:mobile-files|set_background_playback", payload).catch(() => {
    // 原生那边不认（老安装包）：只是切走后照旧停下，下次状态变了再试。
    lastSent = "";
  });
}

function listenForActions(): void {
  if (listening) return;
  listening = addPluginListener<{ action?: string }>("mobile-files", "backgroundPlayback", (event) => {
    if (event.action === "play") controller?.play();
    else if (event.action === "pause") controller?.pause();
  }).catch(() => {
    listening = null;
  });
}

/** 测试用：清掉模块里记着的状态。 */
export function resetBackgroundPlaybackForTests(): void {
  if (releaseTimer !== null) clearTimeout(releaseTimer);
  releaseTimer = null;
  owner = null;
  ownerState = null;
  controller = null;
  lastSent = "";
  listening = null;
  sessionOverride = null;
  changeListeners.clear();
}
