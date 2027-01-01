import { act, render, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OnlineStream } from "@/lib/ipc/types";
import { streamSource } from "@/lib/onlineStream";
import { useStreamSource, type StreamQualities } from "./useStreamSource";

const { bytes, fake, phone } = vi.hoisted(() => {
  type Plugin = (uri: string, request: { headers: Record<string, string> }) => { promise: Promise<unknown> };
  class ShakaError {
    constructor(
      public severity: number,
      public category: number,
      public code: number,
      ...data: unknown[]
    ) {
      this.data = data;
    }
    data: unknown[];
    static Severity = { RECOVERABLE: 1 };
    static Category = { NETWORK: 1, MEDIA: 3 };
    static Code = { HTTP_ERROR: 1002 };
  }
  const state = {
    ShakaError,
    plugin: null as unknown as Plugin,
    players: [] as FakePlayer[],
    loadError: null as unknown,
  };
  class FakePlayer {
    listeners: ((event: unknown) => void)[] = [];
    config: Record<string, never> = {};
    active = 80;
    manifest = "";
    destroy = vi.fn(() => Promise.resolve());
    attach = vi.fn(() => Promise.resolve());
    configure = vi.fn();
    retryStreaming = vi.fn();
    selectVariantTrack = vi.fn();
    constructor() {
      state.players.push(this);
    }
    addEventListener(_: string, listener: (event: unknown) => void) {
      this.listeners.push(listener);
    }
    fail(detail: unknown) {
      for (const listener of this.listeners) listener({ detail });
    }
    load = vi.fn(async (uri: string, _start: number, _mime: string) => {
      const { data } = (await state.plugin(uri, { headers: {} }).promise) as { data: ArrayBuffer };
      this.manifest = new TextDecoder().decode(data);
      if (state.loadError) throw state.loadError;
    });
    getVariantTracks = () => [32, 80].map((q) => ({ originalVideoId: String(q), active: q === this.active }));
  }
  return {
    bytes: vi.fn((..._: unknown[]) => Promise.resolve(new ArrayBuffer(4))),
    fake: { ...{ FakePlayer }, state },
    phone: { on: false, networkInfo: vi.fn(() => Promise.resolve({ metered: true })) },
  };
});
vi.mock("@/lib/ipc", () => ({
  ipc: { onlineStudy: { streamBytes: bytes }, app: { networkInfo: phone.networkInfo } },
}));
vi.mock("@/lib/platform", () => ({ isMobile: () => phone.on }));
vi.mock("shaka-player/dist/shaka-player.dash-es2021.js", () => ({
  default: {
    Player: fake.FakePlayer,
    polyfill: { MediaSource: { install: vi.fn() }, MediaCapabilities: { install: vi.fn() } },
    net: {
      NetworkingEngine: {
        registerScheme: (_: string, plugin: typeof fake.state.plugin) => {
          fake.state.plugin = plugin;
        },
      },
    },
    util: {
      Error: fake.state.ShakaError,
      AbortableOperation: { notAbortable: (promise: Promise<unknown>) => ({ promise }) },
    },
  },
}));

const track = (id: string, quality: number, bandwidth: number) => ({
  id,
  quality,
  mime: "video/mp4",
  codecs: "avc1.640032",
  bandwidth,
  width: 0,
  height: 0,
  initRange: "0-9",
  indexRange: "10-19",
});
const stream: OnlineStream = {
  durationMs: 600_000,
  video: [track("v80", 80, 900), track("v32", 32, 300)],
  audio: track("a1", 30280, 50),
  loginQuality: null,
};

let qualities: StreamQualities | null = null;
const onProblem = vi.fn();

function Host({ src, limit, start = 0 }: { src: string; limit?: number; start?: number }) {
  const ref = useRef<HTMLVideoElement>(null);
  qualities = useStreamSource(ref, src, { mountKey: src, limit, startAt: () => start, onProblem });
  return <video ref={ref} />;
}
const player = () => fake.state.players[fake.state.players.length - 1];
const ready = (value: number) =>
  Object.defineProperty(document.querySelector("video")!, "readyState", { value, configurable: true });

describe("useStreamSource", () => {
  beforeEach(() => {
    localStorage.clear();
    qualities = null;
    onProblem.mockClear();
    bytes.mockClear();
    fake.state.players.length = 0;
    fake.state.loadError = null;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  it("别的播放地址不碰", async () => {
    render(<Host src="http://127.0.0.1:1/m/v1" />);
    await act(async () => undefined);
    expect(fake.state.players).toHaveLength(0);
    expect(qualities).toBeNull();
  });

  it("从接着看的地方载入，照选的清晰度放，换档记住", async () => {
    const { unmount } = render(<Host src={streamSource("v1", stream)} start={95} />);
    await waitFor(() => expect(qualities).toEqual(expect.objectContaining({ options: [80, 32], current: 80 })));
    expect(player().load.mock.calls[0][1]).toBe(95);
    expect(player().manifest).toContain("bilitrack://v1/v80");
    // 上限正好是 1080P 那档的画面加声音。
    expect(player().configure).toHaveBeenCalledWith(
      expect.objectContaining({ abr: expect.objectContaining({ enabled: false, restrictions: { maxBandwidth: 950 } }) }),
    );
    act(() => qualities!.select(32));
    expect(player().selectVariantTrack).toHaveBeenCalledWith(expect.objectContaining({ originalVideoId: "32" }), true, 2);
    expect(qualities!.current).toBe(32);
    expect(localStorage.getItem("course-ai-online-quality")).toBe("32");
    const used = player();
    unmount();
    expect(used.destroy).toHaveBeenCalled();
  });

  it("小窗只要 480P，不改用户选的那档", async () => {
    render(<Host src={streamSource("v1", stream)} limit={32} />);
    await waitFor(() => expect(player()?.configure).toHaveBeenCalled());
    expect(player().configure.mock.calls[0][0]).toMatchObject({ abr: { restrictions: { maxBandwidth: 350 } } });
    expect(localStorage.getItem("course-ai-online-quality")).toBeNull();
  });

  it("手机用着流量、没选过清晰度：从 480P 放起，不算用户选的；存在本机的只有一档就放那一档", async () => {
    phone.on = true;
    const maxBandwidth = () => player().configure.mock.calls[0][0].abr.restrictions.maxBandwidth;
    const { unmount } = render(<Host src={streamSource("v1", stream)} />);
    await waitFor(() => expect(player()?.configure).toHaveBeenCalled());
    expect(maxBandwidth()).toBe(350);
    expect(localStorage.getItem("course-ai-online-quality")).toBeNull();
    unmount();

    render(<Host src={streamSource("v1", { ...stream, video: [stream.video[0]] })} />);
    await waitFor(() => expect(fake.state.players).toHaveLength(2));
    await waitFor(() => expect(player().configure).toHaveBeenCalled());
    expect(maxBandwidth()).toBe(950);
    phone.on = false;
  });

  it("引擎要的字节范围原样去后端取；取不到时把后端说的原因给出来", async () => {
    render(<Host src={streamSource("v1", stream)} />);
    await waitFor(() => expect(qualities).not.toBeNull());
    await fake.state.plugin("bilitrack://v1/v80", { headers: { Range: "bytes=10-19" } }).promise;
    expect(bytes).toHaveBeenCalledWith("v1", "v80", 10, 19);

    bytes.mockRejectedValueOnce("从 cdn 取视频没成功（连接超时）");
    await expect(
      fake.state.plugin("bilitrack://v1/v80", { headers: { Range: "bytes=20-29" } }).promise,
    ).rejects.toMatchObject({ category: 1 });
    ready(1);
    player().fail(new fake.state.ShakaError(1, 1, 1002));
    expect(onProblem).toHaveBeenCalledWith("从 cdn 取视频没成功（连接超时）");
  });

  it("断一下网、缓冲里还有得放时接着放，过几秒再取", async () => {
    render(<Host src={streamSource("v1", stream)} />);
    await waitFor(() => expect(qualities).not.toBeNull());
    ready(4);
    player().fail(new fake.state.ShakaError(1, 1, 1002));
    expect(onProblem).not.toHaveBeenCalled();
    expect(player().retryStreaming).toHaveBeenCalled();
    // 解不了码不是网络的事，重试没用。
    player().fail(new fake.state.ShakaError(2, 3, 3016));
    expect(onProblem).toHaveBeenCalledWith("");
  });

  it("载入就没成的也报", async () => {
    fake.state.loadError = new fake.state.ShakaError(2, 4, 4032);
    render(<Host src={streamSource("v1", stream)} />);
    await waitFor(() => expect(onProblem).toHaveBeenCalledWith(""));
    expect(qualities).toBeNull();
  });
});
