import type { OnlineStream, StreamTrack } from "@/lib/ipc/types";
import { onMeteredNetwork } from "@/lib/metered";
import { isMobile } from "@/lib/platform";

/**
 * 在线看的 B 站讲次在应用自己的播放器里放：B 站给的 1080P 是画面、声音分开的两路，
 * 浏览器的 `<video>` 直接放不了，要用 MSE 拼起来（`features/player/useStreamSource`）。
 * 这里是和播放引擎无关的部分：播放地址、清单、清晰度。
 */

/** 清单里画面和声音的地址用的协议名，后面是「视频 id/哪一路」。取数据走后端。 */
export const STREAM_SCHEME = "bilitrack";
const SOURCE_PREFIX = "bilistream:";

export interface StreamEntry {
  videoId: string;
  stream: OnlineStream;
}

/** 播放地址只是个名字（换了清晰度的档数，名字才变、播放器才重挂），内容记在这里。 */
const entries = new Map<string, StreamEntry>();

/** 记下一讲的画面和声音，返回给播放器当 `src` 用的名字。 */
export function streamSource(videoId: string, stream: OnlineStream): string {
  const src = `${SOURCE_PREFIX}${videoId}?q=${stream.video.map((track) => track.quality).join(",")}`;
  entries.set(src, { videoId, stream });
  return src;
}

export const isStreamSource = (src: string): boolean => src.startsWith(SOURCE_PREFIX);
export const streamEntry = (src: string): StreamEntry | undefined => entries.get(src);

/** 这台设备能不能这么放。iPhone 从 iOS 17.1 起才行（ManagedMediaSource）。 */
export function canPlayStreams(): boolean {
  return "MediaSource" in window || "ManagedMediaSource" in window;
}

const escapeXml = (text: string) =>
  text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

function representation(videoId: string, track: StreamTrack): string {
  const size = track.width > 0 && track.height > 0 ? ` width="${track.width}" height="${track.height}"` : "";
  return (
    `<Representation id="${track.quality}" codecs="${escapeXml(track.codecs)}" bandwidth="${Math.max(1, track.bandwidth)}"${size}>` +
    `<BaseURL>${STREAM_SCHEME}://${escapeXml(videoId)}/${escapeXml(track.id)}</BaseURL>` +
    `<SegmentBase indexRange="${escapeXml(track.indexRange)}"><Initialization range="${escapeXml(track.initRange)}"/></SegmentBase>` +
    `</Representation>`
  );
}

/** 写成一份 DASH 清单（MPD）：每档清晰度一条画面，加一条声音。 */
export function streamManifest({ videoId, stream }: StreamEntry): string {
  const set = (kind: "video" | "audio", tracks: StreamTrack[]) =>
    tracks.length === 0
      ? ""
      : `<AdaptationSet contentType="${kind}" mimeType="${escapeXml(tracks[0].mime)}" segmentAlignment="true" startWithSAP="1">` +
        tracks.map((track) => representation(videoId, track)).join("") +
        `</AdaptationSet>`;
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"` +
    ` mediaPresentationDuration="PT${stream.durationMs / 1000}S" minBufferTime="PT1.5S"><Period>` +
    set("video", stream.video) +
    set("audio", stream.audio ? [stream.audio] : []) +
    `</Period></MPD>`
  );
}

/** B 站清晰度编号的叫法。 */
const QUALITY_NAMES: Record<number, string> = {
  127: "8K",
  126: "HDR",
  125: "HDR",
  120: "4K",
  116: "1080P60",
  112: "1080P+",
  80: "1080P",
  74: "720P60",
  64: "720P",
  32: "480P",
  16: "360P",
  6: "240P",
};
export const qualityName = (quality: number): string => QUALITY_NAMES[quality] ?? String(quality);

const QUALITY_KEY = "course-ai-online-quality";
/** 没选过时要 1080P：再往上要大会员，课件也看不出差别。 */
const DEFAULT_QUALITY = 80;
/** 没选过、又用着流量时先放 480P：1080P 一小时要几百 MB。 */
const METERED_QUALITY = 32;

function chosenQuality(): number | null {
  try {
    const stored = Number(localStorage.getItem(QUALITY_KEY));
    return stored in QUALITY_NAMES ? stored : null;
  } catch {
    return null;
  }
}

export const loadStreamQuality = (): number => chosenQuality() ?? DEFAULT_QUALITY;

/** 点播放时先放哪一档：自己选过的就照选的，不管用的是什么网。 */
export async function startQuality(): Promise<number> {
  const chosen = chosenQuality();
  if (chosen !== null) return chosen;
  return isMobile() && (await onMeteredNetwork()) ? METERED_QUALITY : DEFAULT_QUALITY;
}

export function persistStreamQuality(quality: number): void {
  try {
    localStorage.setItem(QUALITY_KEY, String(quality));
  } catch {
    // 存不进去就只在这次播放里生效。
  }
}

/** 不超过想要的那一档里最清晰的；都超过就给最低的。 */
export function pickQuality(available: number[], wanted: number): number | undefined {
  const sorted = [...available].sort((a, b) => b - a);
  return sorted.find((quality) => quality <= wanted) ?? sorted[sorted.length - 1];
}
