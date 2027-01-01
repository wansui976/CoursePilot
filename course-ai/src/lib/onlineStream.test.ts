import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OnlineStream } from "@/lib/ipc/types";
import {
  isStreamSource,
  loadStreamQuality,
  persistStreamQuality,
  pickQuality,
  qualityName,
  startQuality,
  streamEntry,
  streamManifest,
  streamSource,
} from "./onlineStream";

const { device, networkInfo } = vi.hoisted(() => ({ device: { mobile: true }, networkInfo: vi.fn() }));
vi.mock("@/lib/platform", () => ({ isMobile: () => device.mobile }));
vi.mock("@/lib/ipc", () => ({ ipc: { app: { networkInfo } } }));

const track = (id: string, quality: number, extra = {}) => ({
  id,
  quality,
  mime: "video/mp4",
  codecs: "avc1.640032",
  bandwidth: 1000 * quality,
  width: 1920,
  height: 1080,
  initRange: "0-937",
  indexRange: "938-1949",
  ...extra,
});

const stream: OnlineStream = {
  durationMs: 600_500,
  video: [track("v80", 80), track("v32", 32, { width: 852, height: 480 })],
  audio: track("a30280", 30280, { mime: "audio/mp4", codecs: "mp4a.40.2", width: 0, height: 0 }),
  loginQuality: null,
};

describe("onlineStream", () => {
  beforeEach(() => localStorage.clear());

  it("清单里每档清晰度一条画面、另加一条声音，字节范围照抄 B 站的", () => {
    const doc = new DOMParser().parseFromString(streamManifest({ videoId: "v1", stream }), "application/xml");
    expect(doc.querySelector("parsererror")).toBeNull();
    expect(doc.documentElement.getAttribute("mediaPresentationDuration")).toBe("PT600.5S");
    const sets = [...doc.querySelectorAll("AdaptationSet")];
    expect(sets.map((set) => set.getAttribute("contentType"))).toEqual(["video", "audio"]);
    const [hd, sd] = [...sets[0].querySelectorAll("Representation")];
    expect(hd.getAttribute("id")).toBe("80");
    expect(sd.getAttribute("height")).toBe("480");
    expect(hd.querySelector("BaseURL")?.textContent).toBe("bilitrack://v1/v80");
    expect(hd.querySelector("SegmentBase")?.getAttribute("indexRange")).toBe("938-1949");
    expect(hd.querySelector("Initialization")?.getAttribute("range")).toBe("0-937");
    expect(sets[1].querySelector("Representation")?.hasAttribute("width")).toBe(false);
  });

  it("没有声音的视频只写画面；别人写的字符不会冲坏清单", () => {
    const odd = { ...stream, audio: null, video: [track("v80", 80, { codecs: 'avc1"><x' })] };
    const doc = new DOMParser().parseFromString(streamManifest({ videoId: "v1", stream: odd }), "application/xml");
    expect(doc.querySelector("parsererror")).toBeNull();
    expect(doc.querySelectorAll("AdaptationSet")).toHaveLength(1);
    expect(doc.querySelector("Representation")?.getAttribute("codecs")).toBe('avc1"><x');
  });

  it("登录后多了几档，播放地址才变（播放器才重挂）", () => {
    const src = streamSource("v1", stream);
    expect(isStreamSource(src)).toBe(true);
    expect(isStreamSource("http://127.0.0.1:1234/m/v1")).toBe(false);
    expect(streamSource("v1", { ...stream })).toBe(src);
    expect(streamSource("v1", { ...stream, video: stream.video.slice(1) })).not.toBe(src);
    expect(streamEntry(src)?.videoId).toBe("v1");
  });

  it("取不超过想要的那档；都超过就给最低的", () => {
    expect(pickQuality([116, 80, 64, 32], 80)).toBe(80);
    expect(pickQuality([64, 32], 80)).toBe(64);
    expect(pickQuality([80, 64], 16)).toBe(64);
    expect(pickQuality([], 80)).toBeUndefined();
  });

  it("没选过要 1080P，选过就记着；存坏了的不认", () => {
    expect(qualityName(loadStreamQuality())).toBe("1080P");
    persistStreamQuality(32);
    expect(loadStreamQuality()).toBe(32);
    localStorage.setItem("course-ai-online-quality", "abc");
    expect(loadStreamQuality()).toBe(80);
  });

  it("没选过、手机用着流量时先放 480P；选过的照选的，查不出网络就当不是流量", async () => {
    networkInfo.mockResolvedValue({ metered: true });
    expect(await startQuality()).toBe(32);
    // 「存到本机」另外会问一句，照旧存 1080P。
    expect(loadStreamQuality()).toBe(80);
    networkInfo.mockResolvedValue({ metered: false });
    expect(await startQuality()).toBe(80);
    networkInfo.mockRejectedValue("没有这个命令");
    expect(await startQuality()).toBe(80);

    networkInfo.mockClear().mockResolvedValue({ metered: true });
    persistStreamQuality(80);
    expect(await startQuality()).toBe(80);
    localStorage.clear();
    device.mobile = false;
    expect(await startQuality()).toBe(80);
    expect(networkInfo).not.toHaveBeenCalled();
    device.mobile = true;
  });
});
