import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { createContext, useContext } from "react";
import type { Video } from "@/lib/types";
import { ipc, type OnlineLectureResult } from "./ipc";
import { bilibiliVideoKey } from "./bilibiliOnlineStudy";
import { isAndroid } from "./platform";
import { bilibiliShare, bilibiliVideoUrl } from "./sourceUrl";
import { hydratePlaybackProgress, writePlaybackPosition } from "./playback";
import { usePlayer } from "@/stores/player";

/**
 * 在线看的 B 站讲次：有视频页链接、本机没有文件，画面向 B 站要，文稿来自字幕。
 * 别的设备下载过、这台还没有文件的也算——同一个视频，照样能在 B 站看。
 */
export function isOnlineLecture(
  video: Pick<Video, "source_type" | "source_uri" | "file_path"> | null | undefined,
): boolean {
  return (
    video?.source_type === "bilibili" &&
    video.file_path === "" &&
    bilibiliVideoUrl(video.source_uri ?? "") !== null
  );
}

/** 选字幕文件时能认的几种：SRT / VTT / ASS，和 B 站自己的 JSON（浏览器插件常存成这种）。 */
export const SUBTITLE_ACCEPT = ".srt,.vtt,.ass,.ssa,.json";

/** 工作台里：这一讲是在线看的，本机没有视频文件。 */
export const OnlineLectureContext = createContext(false);
export const useIsOnlineLecture = () => useContext(OnlineLectureContext);

const seconds = (ms: number) => String(Math.max(0, Math.floor(ms / 1000)));

/** B 站视频页，从 ms 那一刻开始。 */
export function bilibiliWatchUrl(source: string | null | undefined, ms = 0): string | null {
  const url = bilibiliVideoUrl(source ?? "");
  if (!url) return null;
  if (ms >= 1000) url.searchParams.set("t", seconds(ms));
  return url.href;
}

/** 分享文案里的 b23.tv 短链码（只认字母数字，后端再校验一遍）。 */
function shortLinkCode(text: string) {
  return text.trim().match(/(?:^|[\s】])https?:\/\/b23\.tv\/([A-Za-z0-9]{1,32})(?=[?/#\s，。！？）]|$)/i)?.[1];
}

/** 看上去是 B 站的一个视频（短链也算）：可以不下载、只要字幕。 */
export const canStudyOnline = (link: string) =>
  bilibiliShare(link) !== null || shortLinkCode(link) !== undefined;

/**
 * 分享文案、链接、BV 号都认，给出干净的视频页链接，写着从哪一刻看起的留着；
 * b23.tv 短链请后端展开（只问 b23.tv、不跟随跳转）。认不出返回 null。
 */
export async function resolveBilibiliLink(text: string): Promise<string | null> {
  const code = bilibiliShare(text) ? undefined : shortLinkCode(text);
  const link = code ? await ipc.onlineStudy.resolveShort(code) : text;
  const share = link && bilibiliShare(link);
  return share ? bilibiliWatchUrl(share.url.href, share.startMs) : null;
}

/** 不下载，取字幕建一讲在线看的。链接里写着时间的，第一次打开就从那儿开始。 */
export async function createOnlineLecture(
  courseId: string,
  link: { url: string; title: string; single?: boolean },
  subtitle?: Blob,
  folderId?: string | null,
): Promise<OnlineLectureResult> {
  const result = await ipc.onlineStudy.createLecture(courseId, link, subtitle, folderId);
  // 从哪儿开始是后端记的，接着就可能打开：先合进本地那份。
  if (result.status === "created" && bilibiliShare(link.url)?.startMs) await hydratePlaybackProgress();
  return result;
}

/** B 站官方的外链播放器（分享里的「嵌入代码」就是它），从 ms 那一刻起自动播放。 */
export function bilibiliEmbedUrl(
  video: Pick<Video, "source_uri" | "bilibili_cid">,
  ms = 0,
): string | null {
  const page = bilibiliVideoUrl(video.source_uri ?? "");
  if (!page) return null;
  const url = new URL("https://player.bilibili.com/player.html");
  url.searchParams.set("isOutside", "true");
  url.searchParams.set("bvid", page.pathname.slice("/video/".length));
  if (video.bilibili_cid) url.searchParams.set("cid", video.bilibili_cid);
  url.searchParams.set("p", page.searchParams.get("p") ?? "1");
  url.searchParams.set("autoplay", "1");
  url.searchParams.set("danmaku", "0");
  if (ms >= 1000) url.searchParams.set("t", seconds(ms));
  return url.href;
}

/** 记下看到哪了：文稿跟随、「记一笔」、问 AI、继续学习都用这一个位置。 */
export function markOnlinePosition(videoId: string, ms: number) {
  usePlayer.getState().setCurrentMs(ms);
  writePlaybackPosition(videoId, Math.max(0.5, ms / 1000));
}

/** 去 B 站看：Android 上打开 B 站 App（external 时用浏览器），别的用系统默认的打开方式。 */
export function openBilibili(href: string, external = false): Promise<unknown> {
  return isAndroid() && !external
    ? invoke("plugin:mobile-files|open_bili", { url: href })
    : openUrl(href);
}

/** 这门课里来自同一个 B 站视频（同一 P）的那一讲：在线整理的、下载过的都算。 */
export function lectureOf<V extends Pick<Video, "source_type" | "source_uri">>(
  videos: V[] | undefined,
  link: string,
): V | undefined {
  const key = bilibiliVideoKey(link);
  if (!key) return undefined;
  return videos?.find((video) => video.source_type === "bilibili" && bilibiliVideoKey(video.source_uri) === key);
}
