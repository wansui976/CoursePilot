import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  bilibiliEmbedUrl,
  bilibiliWatchUrl,
  isOnlineLecture,
  lectureOf,
  markOnlinePosition,
  openBilibili,
} from "./onlineLecture";
import { readPlaybackProgress } from "./playback";
import { usePlayer } from "@/stores/player";

const { invoke, openUrl, android } = vi.hoisted(() => ({
  invoke: vi.fn(() => Promise.resolve()),
  openUrl: vi.fn(() => Promise.resolve()),
  android: { on: false },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));
vi.mock("./platform", async (original) => ({
  ...(await original<typeof import("./platform")>()),
  isAndroid: () => android.on,
}));

const link = "https://www.bilibili.com/video/BV1xx411c7mD?p=3";
const lecture = { source_type: "bilibili" as const, source_uri: link, file_path: "", bilibili_cid: "279786" };

describe("在线看的 B 站讲次", () => {
  beforeEach(() => {
    localStorage.clear();
    android.on = false;
    invoke.mockClear();
    openUrl.mockClear();
  });

  it("只认有 B 站视频页链接、本机没有文件的", () => {
    expect(isOnlineLecture(lecture)).toBe(true);
    expect(isOnlineLecture({ ...lecture, file_path: "/课/03.mp4" })).toBe(false);
    expect(isOnlineLecture({ ...lecture, source_type: "url" })).toBe(false);
    expect(isOnlineLecture({ ...lecture, source_uri: "https://b23.tv/abc" })).toBe(false);
    expect(isOnlineLecture({ ...lecture, source_uri: null })).toBe(false);
    expect(isOnlineLecture(null)).toBe(false);
  });

  it("视频页带上分 P 和秒数，从头看不写时间", () => {
    expect(bilibiliWatchUrl(link, 95_400)).toBe(`${link}&t=95`);
    expect(bilibiliWatchUrl(link)).toBe(link);
    expect(bilibiliWatchUrl("https://example.com/video/BV1xx411c7mD")).toBeNull();
  });

  it("外链播放器只指向 player.bilibili.com，带 BV 号、cid、分 P 和起点", () => {
    const url = new URL(bilibiliEmbedUrl(lecture, 95_400)!);
    expect(url.origin).toBe("https://player.bilibili.com");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      bvid: "BV1xx411c7mD",
      cid: "279786",
      p: "3",
      t: "95",
    });
    const first = new URL(
      bilibiliEmbedUrl({ source_uri: "https://www.bilibili.com/video/BV1xx411c7mD", bilibili_cid: null })!,
    );
    expect(first.searchParams.get("p")).toBe("1");
    expect(first.searchParams.has("cid")).toBe(false);
    expect(first.searchParams.has("t")).toBe(false);
  });

  it("按视频和分 P 认出已经整理过的那一讲", () => {
    const videos = [
      { id: "a", source_type: "bilibili" as const, source_uri: "https://m.bilibili.com/video/BV1xx411c7mD/?p=3&t=9" },
      { id: "b", source_type: "local" as const, source_uri: "https://www.bilibili.com/video/BV1xx411c7mD" },
    ];
    expect(lectureOf(videos, link)?.id).toBe("a");
    expect(lectureOf(videos, "https://www.bilibili.com/video/BV1xx411c7mD")).toBeUndefined();
    expect(lectureOf(undefined, link)).toBeUndefined();
  });

  it("Android 打开 B 站 App，要用浏览器时和别的系统走默认打开方式", async () => {
    await openBilibili(link);
    expect(openUrl).toHaveBeenCalledWith(link);
    android.on = true;
    await openBilibili(link);
    expect(invoke).toHaveBeenCalledWith("plugin:mobile-files|open_bili", { url: link });
    await openBilibili(link, true);
    expect(openUrl).toHaveBeenCalledTimes(2);
  });

  it("记下位置：播放器状态和继续学习用同一个", () => {
    markOnlinePosition("v1", 95_000);
    expect(usePlayer.getState().currentMs).toBe(95_000);
    expect(readPlaybackProgress("v1").positionSec).toBe(95);
  });
});
