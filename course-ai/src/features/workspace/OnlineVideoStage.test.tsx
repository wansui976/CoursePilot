import "@testing-library/jest-dom/vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { readPlaybackProgress, writePlaybackPosition } from "@/lib/playback";
import type { Video } from "@/lib/types";
import { useMiniPlayer } from "@/stores/miniPlayer";
import { useOnlinePlayback } from "@/stores/onlinePlayback";
import { usePlayer } from "@/stores/player";
import { createQueryClient } from "@/lib/queryClient";
import { OnlineLectureBar } from "./OnlineLectureBar";
import { OnlineVideoStage } from "./OnlineVideoStage";

const { mobile, open, watching, stream } = vi.hoisted(() => ({
  stream: vi.fn(),
  mobile: { on: false },
  open: vi.fn(() => Promise.resolve()),
  watching: vi.fn(),
}));
vi.mock("@/lib/platform", async (original) => ({
  ...(await original<typeof import("@/lib/platform")>()),
  isMobile: () => mobile.on,
}));
vi.mock("@/lib/onlineLecture", async (original) => ({
  ...(await original<typeof import("@/lib/onlineLecture")>()),
  openBilibili: open,
}));
vi.mock("@/lib/useWatchLogger", () => ({ useWatchLogger: watching }));
vi.mock("@/lib/playback", async (original) => ({
  ...(await original<typeof import("@/lib/playback")>()),
  syncPlaybackProgress: vi.fn(),
}));
vi.mock("@/lib/ipc", async (original) => {
  const { ipc } = await original<typeof import("@/lib/ipc")>();
  return { ipc: { ...ipc, onlineStudy: { ...ipc.onlineStudy, stream } } };
});
vi.mock("@/features/player", () => ({
  VideoPlayer: (props: {
    src: string;
    immersive?: boolean;
    remote: { onGiveUp: () => void; onReconnect: () => Promise<void> };
  }) => (
    <div data-testid="own" data-src={props.src} data-immersive={props.immersive}>
      <button onClick={props.remote.onGiveUp}>换</button>
      <button onClick={() => void props.remote.onReconnect()}>重连</button>
    </div>
  ),
}));
vi.mock("@/features/library/BilibiliLoginDialog", () => ({
  BilibiliLoginDialog: ({ onLoggedIn }: { onLoggedIn: () => void }) => <button onClick={onLoggedIn}>扫好了</button>,
}));
vi.mock("@/features/library/LectureCover", () => ({ LectureCover: () => <span data-testid="cover" /> }));

const video = {
  id: "v1",
  course_id: "c1",
  title: "三视图.mp4",
  source_type: "bilibili",
  source_uri: "https://www.bilibili.com/video/BV1xx411c7mD?p=2",
  bilibili_cid: "279786",
  file_path: "",
  duration_ms: 600_000,
} as unknown as Video;

const frame = () => document.querySelector("iframe");
const startOf = () => new URL(frame()!.src).searchParams.get("t");

describe("OnlineVideoStage", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    localStorage.clear();
    mobile.on = false;
    open.mockClear();
    watching.mockClear();
    usePlayer.setState({ videoId: "v1", currentMs: 0, durationMs: 0, seekRequest: null, pendingSeek: null });
  });

  it("没点之前不连 B 站；点了载入外链播放器，只给它必要的权限", () => {
    render(<OnlineVideoStage video={video} course={undefined} />);
    expect(frame()).toBeNull();
    expect(watching).toHaveBeenLastCalledWith("v1", false);
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    expect(new URL(frame()!.src).origin).toBe("https://player.bilibili.com");
    const sandbox = frame()!.getAttribute("sandbox")!.split(" ");
    expect(sandbox).not.toContain("allow-top-navigation");
    expect(sandbox).not.toContain("allow-popups");
    expect(watching).toHaveBeenLastCalledWith("v1", true);
  });

  it("接着上次看到的地方放", () => {
    writePlaybackPosition("v1", 95);
    render(<OnlineVideoStage video={video} course={undefined} />);
    expect(usePlayer.getState().currentMs).toBe(95_000);
    fireEvent.click(screen.getByRole("button", { name: "从 01:35 播放" }));
    expect(startOf()).toBe("95");
  });

  it("点时间戳从那一刻重新载入；上一个视频留下的跳转不算", () => {
    usePlayer.getState().requestSeek(500_000);
    render(<OnlineVideoStage video={video} course={undefined} />);
    expect(frame()).toBeNull();
    act(() => usePlayer.getState().requestSeek(120_000));
    expect(startOf()).toBe("120");
    act(() => usePlayer.getState().requestSeek(240_000));
    expect(startOf()).toBe("240");
    expect(readPlaybackProgress("v1").positionSec).toBe(240);
  });

  it("从别处点开、要跳到某一刻：等外壳换到这一讲再落位", () => {
    usePlayer.setState({ videoId: null, pendingSeek: { videoId: "v1", ms: 180_000, autoplay: true } });
    render(<OnlineVideoStage video={video} course={undefined} />);
    expect(frame()).toBeNull();
    act(() => usePlayer.setState({ videoId: "v1", currentMs: 0 }));
    expect(startOf()).toBe("180");
    expect(usePlayer.getState().pendingSeek).toBeNull();
  });

  it("要录音时把播放器收起来", () => {
    render(<OnlineVideoStage video={video} course={undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    act(() => usePlayer.getState().requestPause());
    expect(frame()).toBeNull();
  });

  it("手机上应用放不了（iOS 17.0 没有 MSE）就打开 B 站 App，不放外链播放器；点时间戳只换按钮上的时间", () => {
    mobile.on = true;
    render(<OnlineVideoStage video={video} course={undefined} />);
    act(() => usePlayer.getState().requestSeek(120_000));
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "从 02:00 打开 B 站" }));
    expect(open).toHaveBeenCalledWith("https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=120");
    expect(frame()).toBeNull();
  });
});

describe("用应用自己的播放器放", () => {
  const track = (quality: number) => ({ id: `v${quality}`, quality });
  const answer = (qualities: number[], loginQuality: number | null = null) => ({
    durationMs: 600_000,
    video: qualities.map(track),
    audio: null,
    loginQuality,
  });
  const own = () => screen.queryByTestId("own");
  const both = () =>
    render(
      <QueryClientProvider client={createQueryClient()}>
        <OnlineLectureBar video={video} />
        <OnlineVideoStage video={video} course={undefined} />
      </QueryClientProvider>,
    );

  beforeEach(async () => {
    vi.stubGlobal("MediaSource", class {});
    await i18n.changeLanguage("zh-CN");
    localStorage.clear();
    mobile.on = false;
    stream.mockReset().mockResolvedValue(answer([80, 32]));
    watching.mockClear();
    useOnlinePlayback.setState({ byId: {} });
    useMiniPlayer.getState().close();
    usePlayer.setState({ videoId: "v1", currentMs: 0, durationMs: 0, seekRequest: null, pendingSeek: null });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("没点之前不连 B 站；点了从上次看到的地方放，不用外链播放器", async () => {
    writePlaybackPosition("v1", 95);
    both();
    expect(stream).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "从 01:35 播放" }));
    expect(screen.getByRole("status")).toHaveTextContent("正在从 B 站取视频");
    await waitFor(() => expect(own()).toBeInTheDocument());
    expect(frame()).toBeNull();
    expect(usePlayer.getState().pendingSeek).toMatchObject({ videoId: "v1", ms: 95_000, autoplay: true });
    // 位置读得到，不用自己填；学习时长由播放器自己记，这边不再算一遍。
    expect(screen.queryByLabelText("现在看到的时间")).toBeNull();
    expect(screen.queryByRole("button", { name: /登录 B 站/ })).toBeNull();
    expect(watching).toHaveBeenLastCalledWith("v1", false);
    // 正放着时点时间戳：播放器自己跳，这边不重来。
    act(() => usePlayer.getState().requestSeek(120_000));
    expect(stream).toHaveBeenCalledTimes(1);
  });

  it("没登录时给「登录 B 站看 1080P」，登录好了换成高清、从原处接着放", async () => {
    stream.mockResolvedValueOnce(answer([32], 80));
    both();
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    const login = await screen.findByRole("button", { name: "登录 B 站看 1080P" });
    const before = own()!.dataset.src;
    act(() => usePlayer.setState({ currentMs: 70_000, pendingSeek: null }));
    fireEvent.click(login);
    fireEvent.click(await screen.findByRole("button", { name: "扫好了" }));
    await waitFor(() => expect(own()!.dataset.src).not.toBe(before));
    expect(usePlayer.getState().pendingSeek).toMatchObject({ ms: 70_000, autoplay: true });
    expect(screen.queryByRole("button", { name: /登录 B 站/ })).toBeNull();
  });

  it("要不到画面就换 B 站的播放器、说原因，还能换回来", async () => {
    stream.mockRejectedValueOnce("B 站拦下了这次请求");
    both();
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    await waitFor(() => expect(frame()).not.toBeNull());
    expect(screen.getByText(/B 站拦下了这次请求/)).toBeInTheDocument();
    expect(usePlayer.getState().pendingSeek).toBeNull();
    act(() => usePlayer.setState({ currentMs: 42_000 }));
    fireEvent.click(screen.getByRole("button", { name: "用应用播放器" }));
    await waitFor(() => expect(own()).toBeInTheDocument());
    expect(usePlayer.getState().pendingSeek).toMatchObject({ ms: 42_000 });
  });

  it("放到一半放不下去，换 B 站的播放器从那一刻接着；迟到的重连不再抢回来", async () => {
    both();
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    await waitFor(() => expect(own()).toBeInTheDocument());
    act(() => usePlayer.setState({ currentMs: 200_000 }));
    let arrive = (_: unknown) => {};
    stream.mockReturnValueOnce(new Promise((resolve) => (arrive = resolve)));
    fireEvent.click(screen.getByRole("button", { name: "重连" }));
    fireEvent.click(screen.getByRole("button", { name: "换" }));
    expect(startOf()).toBe("200");
    await act(async () => arrive(answer([80, 32])));
    expect(frame()).not.toBeNull();
  });

  it("手机上也在应用里放，点时间戳从那一刻放；要不到画面才说原因、给「打开 B 站」", async () => {
    mobile.on = true;
    open.mockClear();
    const { unmount } = both();
    act(() => usePlayer.getState().requestSeek(120_000));
    await waitFor(() => expect(own()).toBeInTheDocument());
    expect(own()!.dataset.immersive).toBe("true");
    expect(usePlayer.getState().pendingSeek).toMatchObject({ ms: 120_000, autoplay: true });
    // 放到一半放不下去：到 B 站 App 里从那一刻接着看。
    act(() => usePlayer.setState({ currentMs: 200_000 }));
    fireEvent.click(screen.getByRole("button", { name: "换" }));
    expect(open).toHaveBeenLastCalledWith("https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=200");
    expect(own()).toBeNull();
    expect(frame()).toBeNull();
    expect(usePlayer.getState().pendingSeek).toBeNull();
    unmount();

    open.mockClear();
    stream.mockRejectedValueOnce("B 站拦下了这次请求");
    both();
    fireEvent.click(screen.getByRole("button", { name: "从 03:20 播放" }));
    expect(await screen.findByText("没能在应用里放，可以到 B 站看：B 站拦下了这次请求")).toBeInTheDocument();
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "从 03:20 打开 B 站" }));
    expect(open).toHaveBeenCalledTimes(1);
    // 还能再试一次应用的播放器。
    fireEvent.click(screen.getByRole("button", { name: "用应用播放器" }));
    await waitFor(() => expect(own()).toBeInTheDocument());
  });

  it("从角落的小窗回来接着放", async () => {
    useMiniPlayer.getState().open({
      videoId: "v1", courseId: "c1", title: "", src: "bilistream:v1?q=80", ms: 33_000, playing: true, rate: 1, volume: 1, muted: false,
    });
    both();
    await waitFor(() => expect(own()).toBeInTheDocument());
    expect(usePlayer.getState().pendingSeek).toMatchObject({ ms: 33_000, autoplay: true });
  });
});

describe("OnlineLectureBar", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    localStorage.clear();
    mobile.on = false;
    open.mockClear();
    usePlayer.setState({ videoId: "v1", currentMs: 0, durationMs: 0, seekRequest: null, pendingSeek: null });
  });

  it("填上现在看到的时间：文稿、记一笔都用它，不重新载入播放器", () => {
    render(<OnlineLectureBar video={video} />);
    const field = screen.getByLabelText("现在看到的时间");
    fireEvent.change(field, { target: { value: "7：10" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(usePlayer.getState().currentMs).toBe(430_000);
    expect(usePlayer.getState().seekRequest).toBeNull();
    expect(field).toHaveValue("07:10");
    // 超过片长的按片尾算。
    fireEvent.change(field, { target: { value: "99:00" } });
    fireEvent.blur(field);
    expect(usePlayer.getState().currentMs).toBe(600_000);
  });

  it("写得不对时说怎么写，走开就退回原来的", () => {
    render(<OnlineLectureBar video={video} />);
    const field = screen.getByLabelText("现在看到的时间");
    fireEvent.change(field, { target: { value: "七分钟" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.getByRole("alert")).toHaveTextContent("写成 12:34 这样");
    fireEvent.blur(field);
    expect(field).toHaveValue("00:00");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("在 B 站打开从现在看到的地方开始；手机上不给下载", () => {
    usePlayer.setState({ currentMs: 95_000 });
    const { unmount } = render(<OnlineLectureBar video={video} />);
    fireEvent.click(screen.getByRole("button", { name: "在 B 站打开" }));
    expect(open).toHaveBeenCalledWith("https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=95", true);
    expect(screen.getByRole("button", { name: "下载视频" })).toBeInTheDocument();
    unmount();
    mobile.on = true;
    render(<OnlineLectureBar video={video} />);
    expect(screen.queryByRole("button", { name: "下载视频" })).not.toBeInTheDocument();
  });
});
