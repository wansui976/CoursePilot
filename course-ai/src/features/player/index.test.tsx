import { useCaptionPrefs } from "@/stores/captionPrefs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VideoPlayer } from "./.";
import i18n from "@/i18n";
import { ipc } from "@/lib/ipc";
import { usePlayer } from "@/stores/player";
import { useMiniPlayer } from "@/stores/miniPlayer";
import { usePlaybackTools } from "@/stores/playbackTools";
import { ShellContext, type Shell } from "@/app/shell";

const setFullscreen = vi.hoisted(() => vi.fn());
const platform = vi.hoisted(() => ({ mobile: true, ios: true, android: false }));
const nativeInvoke = vi.hoisted(() => vi.fn());

vi.mock("@/lib/ipc", () => ({
  ipc: {
    translation: { list: vi.fn().mockResolvedValue([]), run: vi.fn(), cancel: vi.fn().mockResolvedValue(undefined) },
    transcripts: { list: vi.fn().mockResolvedValue([]) },
    ai: { getChapters: vi.fn().mockResolvedValue([]) },
    danmaku: {
      list: vi.fn().mockResolvedValue([]),
    },
    lanShare: {
      streamProblem: vi.fn().mockResolvedValue(null),
    },
    videos: {
      // 已探测过、无黑边。
      ensureCrop: vi.fn().mockResolvedValue({
        insets: { top: 0, right: 0, bottom: 0, left: 0 },
        detecting: false,
      }),
      cancelCropDetect: vi.fn().mockResolvedValue(undefined),
      codec: vi.fn().mockResolvedValue("av01"),
      transcodeStatus: vi.fn().mockResolvedValue({ state: "idle", percent: 0 }),
      startTranscode: vi.fn().mockResolvedValue({ state: "running", percent: 1 }),
    },
  },
}));

const streamed = vi.hoisted(() => ({ fail: (_: string) => {} }));
vi.mock("./useStreamSource", () => ({
  useStreamSource: (_: unknown, __: string, { onProblem }: { onProblem: (problem: string) => void }) => {
    streamed.fail = onProblem;
    return null;
  },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setFullscreen }),
}));

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: nativeInvoke,
}));

vi.mock("@/lib/platform", () => ({
  isIOS: () => platform.ios,
  isMobile: () => platform.mobile,
  isAndroid: () => platform.android,
  isTablet: () => false,
  isDesktop: () => false,
}));

function renderPlayer(
  immersive = true,
  onFullscreenChange?: (fullscreen: boolean) => void,
  onTranscoded?: () => void,
  courseId: string | null = null,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <VideoPlayer
        src="http://127.0.0.1:1234/m/abc"
        videoId="video-1"
        courseId={courseId}
        immersive={immersive}
        onFullscreenChange={onFullscreenChange}
        onTranscoded={onTranscoded}
      />
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  platform.mobile = true;
  platform.ios = true;
  platform.android = false;
  nativeInvoke.mockReset();
  nativeInvoke.mockResolvedValue(undefined);
  localStorage.removeItem("course-ai-captions-enabled");
  (ipc.videos.transcodeStatus as unknown as { mockResolvedValue: (v: unknown) => void })
    .mockResolvedValue({ state: "idle", percent: 0 });
  await i18n.changeLanguage("zh-CN");
  localStorage.removeItem("course-ai-playback-rate");
});

function renderRemotePlayer(onReconnect: () => void) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <VideoPlayer
        src="http://127.0.0.1:1234/m/abc?lan=1"
        videoId="video-1"
        remote={{ kind: "lan", onReconnect }}
      />
    </QueryClientProvider>,
  );
}

describe("VideoPlayer 边看边传", () => {
  const streamProblem = () =>
    ipc.lanShare.streamProblem as unknown as { mockResolvedValue: (v: string | null) => void };

  it.each([
    [false, "用 B 站播放器"],
    [true, "打开 B 站"],
  ])("从 B 站边看边放：播放地址只是个名字，不给 <video>；放不下去时可以用 B 站的（手机：%s）", async (phone, name) => {
    platform.mobile = phone;
    const onGiveUp = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <VideoPlayer src="bilistream:video-1?q=80" videoId="video-1" remote={{ kind: "bilibili", onReconnect: vi.fn(), onGiveUp }} />
      </QueryClientProvider>,
    );
    const video = document.querySelector("video")!;
    expect(video).not.toHaveAttribute("src");
    // 元素自己的报错不管：原因由播放引擎报（useStreamSource.test）。
    Object.defineProperty(video, "error", { configurable: true, value: { code: 4 } });
    await act(async () => {
      fireEvent.error(video);
    });
    expect(screen.queryByRole("alert")).toBeNull();
    act(() => streamed.fail("从 cdn 取视频没成功"));
    expect(screen.getByRole("alert")).toHaveTextContent("从 cdn 取视频没成功");
    fireEvent.click(screen.getByRole("button", { name }));
    expect(onGiveUp).toHaveBeenCalled();
  });

  it("还没读到视频信息就点了别处：以后点的为准", () => {
    renderRemotePlayer(vi.fn());
    const video = document.querySelector("video")!;
    act(() => usePlayer.getState().requestOpenAt("video-1", 60_000));
    act(() => usePlayer.getState().requestSeek(150_000));
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(150);
    expect(usePlayer.getState().pendingSeek).toBeNull();
    usePlayer.setState({ seekRequest: null, currentMs: 0 });
  });

  it("转发连不上电脑时说出原因，而不是停在 00:00 / 00:00 或者报成编码问题", async () => {
    streamProblem().mockResolvedValue("连不上 192.168.3.5:10887（connection refused）");
    const onReconnect = vi.fn();
    renderRemotePlayer(onReconnect);
    const before = document.querySelector("video")!;
    Object.defineProperty(before, "error", { configurable: true, value: { code: 4 } });

    await act(async () => {
      fireEvent.error(before);
    });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("视频没有传过来");
    expect(alert).toHaveTextContent("192.168.3.5:10887");
    expect(alert).not.toHaveTextContent("编码");

    fireEvent.click(within(alert).getByRole("button", { name: "重新连接" }));
    expect(onReconnect).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(document.querySelector("video")).not.toBe(before);
  });

  it("网络错误（code 2）以前被直接忽略，现在也给出重新连接", async () => {
    streamProblem().mockResolvedValue(null);
    renderRemotePlayer(vi.fn());
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "error", { configurable: true, value: { code: 2 } });

    await act(async () => {
      fireEvent.error(video);
    });

    expect(await screen.findByRole("alert")).toHaveTextContent("重新连接");
  });

  it("一直在加载却拿不到视频信息：20 秒后说出来", async () => {
    streamProblem().mockResolvedValue(null);
    vi.useFakeTimers();
    try {
      renderRemotePlayer(vi.fn());
      const video = document.querySelector("video")!;
      Object.defineProperty(video, "readyState", { configurable: true, value: 0 });
      Object.defineProperty(video, "networkState", { configurable: true, value: 2 });
      fireEvent.loadStart(video);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(19_000);
      });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(screen.getByRole("alert")).toHaveTextContent("视频没有传过来");
    } finally {
      vi.useRealTimers();
    }
  });

  it("编码不支持（没有转发错误）时仍走解码失败、请电脑转码", async () => {
    streamProblem().mockResolvedValue(null);
    (ipc.videos.codec as unknown as { mockResolvedValue: (v: string) => void }).mockResolvedValue("hvc1");
    renderRemotePlayer(vi.fn());
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "error", { configurable: true, value: { code: 4 } });

    await act(async () => {
      fireEvent.error(video);
    });

    expect(await screen.findByRole("alert")).toHaveTextContent("hvc1");
  });
});

describe("VideoPlayer 播完了", () => {
  const next = () => screen.queryByRole("button", { name: /下一讲/ });
  function renderInCourse() {
    const shell = {
      courseVideos: [
        { id: "video-1", title: "01 导数.mp4" },
        { id: "video-2", title: "02 积分.mp4" },
      ],
      openVideoAt: vi.fn(),
    };
    render(
      <ShellContext.Provider value={shell as unknown as Shell}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <VideoPlayer src="http://127.0.0.1:1234/m/abc" videoId="video-1" />
        </QueryClientProvider>
      </ShellContext.Provider>,
    );
    return { shell, video: document.querySelector("video")! };
  }
  const end = (video: HTMLVideoElement, ended: boolean) =>
    Object.defineProperty(video, "ended", { configurable: true, value: ended });

  it("给下一讲；往回拖、重播就收起", () => {
    const { shell, video } = renderInCourse();
    expect(next()).toBeNull();
    fireEvent.ended(video);
    expect(next()).toHaveTextContent("02 积分");
    fireEvent.seeking(video);
    expect(next()).toBeNull();
    fireEvent.ended(video);
    fireEvent.play(video);
    expect(next()).toBeNull();
    fireEvent.pause(video);
    fireEvent.ended(video);
    fireEvent.click(next()!);
    expect(shell.openVideoAt).toHaveBeenCalledWith("video-2", 0, { autoplay: true });
  });

  it("停着的时候拖到片尾也算（没有 ended 事件）", () => {
    const { video } = renderInCourse();
    end(video, false);
    fireEvent.seeked(video);
    expect(next()).toBeNull();
    end(video, true);
    fireEvent.seeked(video);
    expect(next()).not.toBeNull();
  });

  it("复读的那段贴着片尾：回到起点接着放，不给", () => {
    const { video } = renderInCourse();
    Object.defineProperty(video, "duration", { configurable: true, value: 60 });
    const play = vi.spyOn(video, "play").mockResolvedValue(undefined);
    act(() => usePlaybackTools.getState().setLoop({ videoId: "video-1", startMs: 50_000, endMs: 60_000 }));
    fireEvent.ended(video);
    expect(play).toHaveBeenCalled();
    expect(video.currentTime).toBe(50);
    expect(next()).toBeNull();
    act(() => usePlaybackTools.getState().setLoop(null));
  });
});

describe("VideoPlayer iOS gestures", () => {
  it("有画面轨却解出 0×0 时，不伪装成纯音频，而是说明编码", async () => {
    (ipc.videos.codec as unknown as { mockResolvedValue: (v: string) => void }).mockResolvedValue("av01");
    renderPlayer();
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "videoWidth", { configurable: true, value: 0 });
    Object.defineProperty(video, "videoHeight", { configurable: true, value: 0 });
    Object.defineProperty(video, "duration", { configurable: true, value: 10 });

    await act(async () => {
      fireEvent.loadedMetadata(video);
    });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("av01");
    expect(screen.queryByText("纯音频")).not.toBeInTheDocument();
  });

  it("解码失败后如果后端在转码，卡片改成显示进度", async () => {
    (ipc.videos.transcodeStatus as unknown as { mockResolvedValue: (v: unknown) => void })
      .mockResolvedValue({ state: "running", percent: 42 });
    renderPlayer();
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "error", { configurable: true, value: { code: 4 } });

    await act(async () => {
      fireEvent.error(video);
    });

    expect(await screen.findByRole("progressbar")).toHaveAttribute("aria-valuenow", "42");
    expect(await screen.findByRole("alert")).toHaveTextContent("正在转码");
  });

  it("转码完成后重挂播放器、退掉解码失败卡片，而不是只改 src", async () => {
    (ipc.videos.transcodeStatus as unknown as { mockResolvedValue: (v: unknown) => void })
      .mockResolvedValue({ state: "done", percent: 100 });
    const onTranscoded = vi.fn();
    renderPlayer(true, undefined, onTranscoded);
    const before = document.querySelector("video")!;
    Object.defineProperty(before, "error", { configurable: true, value: { code: 4 } });

    await act(async () => {
      fireEvent.error(before);
    });

    await waitFor(() => expect(onTranscoded).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    // 新元素：同一个元素停在 0×0 / 失败状态时，只改 src 未必会让 WebKit 重新加载。
    expect(document.querySelector("video")).not.toBe(before);
  });

  it("换过源还是打不开时给出重试，而不是永远停在「正在打开」", async () => {
    (ipc.videos.transcodeStatus as unknown as { mockResolvedValue: (v: unknown) => void })
      .mockResolvedValue({ state: "done", percent: 100 });
    const onTranscoded = vi.fn();
    renderPlayer(true, undefined, onTranscoded);
    const first = document.querySelector("video")!;
    Object.defineProperty(first, "error", { configurable: true, value: { code: 4 } });
    await act(async () => {
      fireEvent.error(first);
    });
    await waitFor(() => expect(onTranscoded).toHaveBeenCalledTimes(1));

    // 重挂后的元素仍然打不开（产物有问题 / 媒体服务没起来）：给一个能点的出口。
    const second = document.querySelector("video")!;
    Object.defineProperty(second, "error", { configurable: true, value: { code: 4 } });
    await act(async () => {
      fireEvent.error(second);
    });

    const alert = await screen.findByRole("alert");
    await waitFor(() => expect(alert).toHaveTextContent("还是没能打开"));
    fireEvent.click(within(alert).getByRole("button", { name: "重新加载" }));
    await waitFor(() => expect(onTranscoded).toHaveBeenCalledTimes(2));
  });

  it("解码失败时把编码说出来，而不是留一块黑屏", async () => {
    renderPlayer();
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "error", {
      configurable: true,
      value: { code: 4, message: "" },
    });

    await act(async () => {
      fireEvent.error(video);
    });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("放不出来");
    expect(alert).toHaveTextContent("av01");
  });

  it("文件不在了时说找不到文件，不说编码不支持", async () => {
    const codec = ipc.videos.codec as unknown as { mockResolvedValue: (v: string) => void };
    const transcodeStatus = vi.mocked(ipc.videos.transcodeStatus);
    codec.mockResolvedValue("missing");
    try {
      renderPlayer();
      const before = transcodeStatus.mock.calls.length;
      const video = document.querySelector("video")!;
      Object.defineProperty(video, "error", {
        configurable: true,
        value: { code: 4, message: "" },
      });

      await act(async () => {
        fireEvent.error(video);
      });

      const alert = await screen.findByRole("alert");
      await waitFor(() => expect(alert).toHaveTextContent("找不到这个视频文件"));
      expect(alert).toHaveTextContent("重新选择根目录");
      expect(alert).not.toHaveTextContent("编码");
      // 找不到文件不会有转码，不必轮询转码状态。
      expect(transcodeStatus.mock.calls.length).toBe(before);
    } finally {
      codec.mockResolvedValue("av01");
    }
  });

  it("expands the uncropped video element to every stage edge", () => {
    renderPlayer(false);

    const video = screen.getByLabelText("课程视频播放器");
    expect(video).toHaveClass("h-full", "w-full", "object-contain");
    expect(video).toHaveClass("bg-[var(--surface-stage)]");
    expect(video).not.toHaveClass("bg-black");
    expect(video).toHaveAttribute("data-theme-heavy");
    // 去黑边会放大并偏移 video，所以它套在 stageBox 里（relative overflow-hidden 裁剪负偏移），
    // 而不是原先那个 absolute inset-0 的满铺容器。
    expect(video.parentElement).toHaveClass("relative", "overflow-hidden");
    expect(video.parentElement).not.toHaveClass("absolute");
    expect(video.parentElement).not.toHaveClass("rounded-xl");
  });

  it("gives the video a poster on mobile only", () => {
    // 手机上没播过的视频不画首帧（Android 是灰底大播放图标，iOS 整块留白）；
    // 封面还没取到时先用透明图。
    platform.mobile = true;
    const { unmount } = renderPlayer(false);
    expect(screen.getByLabelText("课程视频播放器").getAttribute("poster")).toMatch(
      /^data:image\/gif;base64,/,
    );
    unmount();

    platform.mobile = false;
    renderPlayer(false);
    expect(screen.getByLabelText("课程视频播放器")).not.toHaveAttribute("poster");
  });

  it("拦掉播放器表面的 contextmenu，长按不弹系统「复制 / 存储到照片」", () => {
    // iPad 上长按的落点是盖在画面上的手势层，系统菜单从那里弹出来。
    // CSS 负责让这一整块不可选中，这里再兜一层，把 contextmenu 也拦下。
    renderPlayer();

    const player = document.querySelector("[data-video-player]")!;
    expect(fireEvent.contextMenu(player)).toBe(false);
  });

  it("moves the playback clock to the seek target as soon as a seek starts", () => {
    // 没缓冲到的位置要先拉数据，跳转完成可能要一两秒；这期间时间不能还停在旧位置。
    renderPlayer(false);
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => 15 });

    fireEvent.seeking(video);

    expect(usePlayer.getState().currentMs).toBe(15_000);
  });

  it("keeps hidden desktop controls out of tab order and reveals them from the stage", () => {
    renderPlayer(false);

    const stage = screen.getByLabelText("课程视频舞台");
    const controls = screen.getByLabelText("视频播放控制栏", { selector: "div" });
    expect(stage).toHaveAttribute("tabindex", "0");
    expect(controls).toHaveAttribute("aria-hidden", "true");
    expect(controls).toHaveAttribute("inert");

    fireEvent.focus(stage);

    expect(controls).toHaveAttribute("aria-hidden", "false");
    expect(controls).not.toHaveAttribute("inert");
    expect(controls).toHaveClass("opacity-100");
  });

  it("plays or pauses on a desktop click and goes fullscreen on double click", async () => {
    setFullscreen.mockClear();
    setFullscreen.mockResolvedValue(undefined);
    renderPlayer(false);
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const play = vi.spyOn(video, "play").mockResolvedValue(undefined);
    const stage = screen.getByLabelText("课程视频舞台");

    fireEvent.click(video);
    expect(play).toHaveBeenCalledTimes(1);

    // 点控制栏里的按钮不算点画面。
    fireEvent.click(screen.getByRole("button", { name: "播放设置", hidden: true }));
    expect(play).toHaveBeenCalledTimes(1);

    fireEvent.doubleClick(stage);
    await waitFor(() => expect(setFullscreen).toHaveBeenCalledWith(true));
  });

  it("小黑板不在裁画面的框里（窄窗口能往下长到黑边上），点黑板上的字不会继续播放", async () => {
    vi.useFakeTimers();
    try {
      act(() => usePlayer.setState({ currentMs: 60_000 }));
      renderPlayer(false);
      const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
      const play = vi.spyOn(video, "play").mockResolvedValue(undefined);
      act(() => vi.advanceTimersByTime(1000));

      fireEvent.click(screen.getByRole("button", { name: "板书" }));
      const board = screen.getByRole("complementary", { name: "板书" });
      expect(video.parentElement).not.toContainElement(board);
      expect(screen.getByLabelText("课程视频舞台")).toContainElement(board);

      fireEvent.click(board);
      expect(play).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores and persists the selected base playback rate", () => {
    localStorage.setItem("course-ai-playback-rate", "1.25");
    renderPlayer();

    fireEvent.click(screen.getByRole("button", { name: "倍速，当前 1.25x" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "1.5x" }));

    expect(localStorage.getItem("course-ai-playback-rate")).toBe("1.5");
    expect(screen.getByRole("button", { name: "倍速，当前 1.5x" })).toBeInTheDocument();
  });

  it("reapplies the persisted rate after a media resource resets playback", () => {
    localStorage.setItem("course-ai-playback-rate", "1.5");
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const setRate = vi.fn();
    Object.defineProperty(video, "playbackRate", {
      configurable: true,
      get: () => 1,
      set: setRate,
    });

    fireEvent.loadedMetadata(video);

    expect(setRate).toHaveBeenLastCalledWith(1.5);
    expect(video.defaultPlaybackRate).toBe(1.5);
  });

  it("toggles fullscreen on double tap", async () => {
    setFullscreen.mockClear();
    setFullscreen.mockResolvedValue(undefined);

    renderPlayer();
    const gestureLayer = screen.getByLabelText("课程视频手势层");

    fireEvent.pointerDown(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 120,
      clientY: 120,
    });
    fireEvent.pointerUp(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 120,
      clientY: 120,
    });
    fireEvent.pointerDown(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 122,
      clientY: 121,
    });
    fireEvent.pointerUp(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 122,
      clientY: 121,
    });

    await waitFor(() => expect(setFullscreen).toHaveBeenCalledWith(true));
  });

  it("reports fullscreen changes and exits fullscreen on Escape", async () => {
    const onFullscreenChange = vi.fn();
    setFullscreen.mockClear();
    setFullscreen.mockResolvedValue(undefined);
    renderPlayer(true, onFullscreenChange);

    fireEvent.click(screen.getByRole("button", { name: "全屏" }));
    await waitFor(() => expect(onFullscreenChange).toHaveBeenLastCalledWith(true));

    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() => expect(setFullscreen).toHaveBeenLastCalledWith(false));
    await waitFor(() => expect(onFullscreenChange).toHaveBeenLastCalledWith(false));
  });

  it("seeks forward on right swipe", () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const gestureLayer = screen.getByLabelText("课程视频手势层");
    const setCurrentTime = vi.fn();

    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => 30,
      set: setCurrentTime,
    });
    Object.defineProperty(video, "duration", {
      configurable: true,
      get: () => 120,
    });

    fireEvent.pointerDown(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 170,
      clientY: 104,
    });
    fireEvent.pointerUp(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 170,
      clientY: 104,
    });

    expect(setCurrentTime).toHaveBeenCalled();
    expect(setCurrentTime.mock.calls[setCurrentTime.mock.calls.length - 1]?.[0]).toBeGreaterThan(30);
  });

  it("bases repeated scrub moves on the initial time", () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const gestureLayer = screen.getByLabelText("课程视频手势层");
    const setCurrentTime = vi.fn();
    let currentTime = 30;

    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value;
        setCurrentTime(value);
      },
    });
    Object.defineProperty(video, "duration", {
      configurable: true,
      get: () => 120,
    });

    fireEvent.pointerDown(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 120,
      clientY: 104,
    });
    fireEvent.pointerMove(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 130,
      clientY: 104,
    });

    expect(setCurrentTime.mock.calls.map(([value]) => value)).toEqual([32, 33]);
  });

  it("seeks backward on left swipe", () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const gestureLayer = screen.getByLabelText("课程视频手势层");
    const setCurrentTime = vi.fn();

    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => 30,
      set: setCurrentTime,
    });
    Object.defineProperty(video, "duration", {
      configurable: true,
      get: () => 120,
    });

    fireEvent.pointerDown(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 170,
      clientY: 100,
    });
    fireEvent.pointerMove(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 95,
      clientY: 104,
    });
    fireEvent.pointerUp(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 95,
      clientY: 104,
    });

    expect(setCurrentTime).toHaveBeenCalled();
    expect(setCurrentTime.mock.calls[setCurrentTime.mock.calls.length - 1]?.[0]).toBeLessThan(30);
  });

  it("shows a brightness overlay while adjusting brightness", () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器");
    const gestureLayer = screen.getByLabelText("课程视频手势层");

    // Default brightness must not force every decoded frame through a CSS filter.
    expect(video).not.toHaveStyle({ filter: "brightness(1)" });

    fireEvent.pointerDown(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 80,
      clientY: 200,
    });
    fireEvent.pointerMove(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 80,
      clientY: 280,
    });

    expect(screen.getByLabelText("播放手势提示")).toBeInTheDocument();
    expect(screen.getByText(/亮度/)).toBeInTheDocument();
    expect(video).toHaveStyle({ filter: "brightness(0.8)" });
  });

  it("shows a volume overlay while adjusting volume", () => {
    renderPlayer();
    const gestureLayer = screen.getByLabelText("课程视频手势层");

    fireEvent.pointerDown(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 780,
      clientY: 200,
    });
    fireEvent.pointerMove(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 780,
      clientY: 120,
    });

    expect(screen.getByLabelText("播放手势提示")).toBeInTheDocument();
    expect(screen.getByText(/音量/)).toBeInTheDocument();
  });

  it("doubles the current playback rate while long pressing", async () => {
    vi.useFakeTimers();
    renderPlayer();
    const gestureLayer = screen.getByLabelText("课程视频手势层");
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const setRate = vi.fn();
    Object.defineProperty(video, "playbackRate", {
      configurable: true,
      get: () => 1,
      set: setRate,
    });

    fireEvent.pointerDown(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 120,
      clientY: 120,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(setRate).toHaveBeenCalledWith(2);

    fireEvent.pointerUp(gestureLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 120,
      clientY: 120,
    });
    expect(setRate).toHaveBeenLastCalledWith(1);
    vi.useRealTimers();
  });

  it("keeps an effective smart rate separate from the base rate during long press", async () => {
    vi.useFakeTimers();
    try {
      renderPlayer();
      const gestureLayer = screen.getByLabelText("课程视频手势层");
      const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
      const setRate = vi.fn();
      let rateValue = 1.5;
      let pitchValue = true;
      Object.defineProperty(video, "playbackRate", {
        configurable: true,
        get: () => rateValue,
        set: (value: number) => {
          rateValue = value;
          setRate(value);
        },
      });
      Object.defineProperty(video, "preservesPitch", {
        configurable: true,
        get: () => pitchValue,
        set: (value: boolean) => {
          pitchValue = value;
        },
      });

      fireEvent.pointerDown(gestureLayer, {
        pointerId: 1,
        pointerType: "touch",
        clientX: 120,
        clientY: 120,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      // 1.5x 已是叠加后的有效速度；Apple 播放内核长按仍封顶 2x。
      expect(setRate).toHaveBeenLastCalledWith(2);
      expect(pitchValue).toBe(true);
      // 临时快进不能污染控制栏里的基础倍速。
      expect(screen.getByRole("button", { name: "倍速，当前 1.0x" })).toBeInTheDocument();

      fireEvent.pointerUp(gestureLayer, {
        pointerId: 1,
        pointerType: "touch",
        clientX: 120,
        clientY: 120,
      });
      expect(setRate).toHaveBeenLastCalledWith(1.5);
      expect(pitchValue).toBe(true);
      expect(screen.getByRole("button", { name: "倍速，当前 1.0x" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not rebuild the empty smart-rate plan while transcripts are pending", async () => {
    localStorage.setItem("smart-rate", "on");
    vi.mocked(ipc.transcripts.list).mockImplementationOnce(
      () => new Promise(() => undefined),
    );
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      renderPlayer();
      await act(async () => {
        await Promise.resolve();
      });

      expect(screen.getByLabelText("课程视频播放器")).toBeInTheDocument();
      expect(consoleError.mock.calls.flat().join(" ")).not.toContain(
        "Maximum update depth exceeded",
      );
    } finally {
      consoleError.mockRestore();
      localStorage.removeItem("smart-rate");
    }
  });

  it("焦点在进度条上时空格照样暂停 / 播放；方向键留给进度条自己", () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const play = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(video, "paused", { configurable: true, get: () => true });
    Object.defineProperty(video, "play", { configurable: true, value: play });
    const setCurrentTime = vi.fn();
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => 100, set: setCurrentTime });

    const progress = screen.getByLabelText("播放进度");
    progress.focus();
    fireEvent.keyDown(progress, { key: " " });
    expect(play).toHaveBeenCalledTimes(1);

    // 进度条自己处理方向键（跳一次）；播放器快捷键不再叠加一次 ±5 秒。
    fireEvent.keyDown(progress, { key: "ArrowRight" });
    fireEvent.keyUp(progress, { key: "ArrowRight" });
    expect(setCurrentTime).toHaveBeenCalledTimes(1);
  });

  it("在文本框里打字时不触发播放器快捷键", () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const play = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(video, "paused", { configurable: true, get: () => true });
    Object.defineProperty(video, "play", { configurable: true, value: play });
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    fireEvent.keyDown(input, { key: " " });
    expect(play).not.toHaveBeenCalled();
    input.remove();
  });

  it("seeks +5s on a short right-arrow tap (committed on release)", () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const setCurrentTime = vi.fn();
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => 100,
      set: setCurrentTime,
    });

    fireEvent.keyDown(window, { key: "ArrowRight" });
    // 需要区分长短按：短按的 seek 在松键时提交。
    expect(setCurrentTime).not.toHaveBeenCalled();
    fireEvent.keyUp(window, { key: "ArrowRight" });
    expect(setCurrentTime).toHaveBeenCalledWith(105);
  });

  it("leaves the video alone while a dialog is open over it", () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const setCurrentTime = vi.fn();
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => 100,
      set: setCurrentTime,
    });
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.appendChild(dialog);
    try {
      fireEvent.keyDown(window, { key: "ArrowRight" });
      fireEvent.keyUp(window, { key: "ArrowRight" });
      expect(setCurrentTime).not.toHaveBeenCalled();
    } finally {
      dialog.remove();
    }
    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.keyUp(window, { key: "ArrowRight" });
    expect(setCurrentTime).toHaveBeenCalledWith(105);
  });

  it("fast-forwards at 2x while the right arrow is held and restores on release", async () => {
    vi.useFakeTimers();
    try {
      renderPlayer();
      const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
      const setCurrentTime = vi.fn();
      const setRate = vi.fn();
      let rateValue = 1;
      Object.defineProperty(video, "currentTime", {
        configurable: true,
        get: () => 100,
        set: setCurrentTime,
      });
      Object.defineProperty(video, "playbackRate", {
        configurable: true,
        get: () => rateValue,
        set: (v: number) => {
          rateValue = v;
          setRate(v);
        },
      });
      // 长按 2x 期间必须保持变速不变调，否则音调明显升高。
      let pitchValue = true;
      Object.defineProperty(video, "preservesPitch", {
        configurable: true,
        get: () => pitchValue,
        set: (v: boolean) => {
          pitchValue = v;
        },
      });

      fireEvent.keyDown(window, { key: "ArrowRight" });
      // 系统 auto-repeat 的 keydown 不应打断长按流程。
      fireEvent.keyDown(window, { key: "ArrowRight", repeat: true });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(220);
      });

      expect(setRate).toHaveBeenCalledWith(2);
      expect(pitchValue).toBe(true);
      expect(screen.getByText("2x 快进中")).toBeInTheDocument();

      fireEvent.keyUp(window, { key: "ArrowRight" });
      expect(setRate).toHaveBeenLastCalledWith(1);
      expect(pitchValue).toBe(true);
      // 长按结束不追加短按的 +5s。
      expect(setCurrentTime).not.toHaveBeenCalled();
      expect(screen.queryByText("2x 快进中")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rewinds continuously while the left arrow is held", async () => {
    vi.useFakeTimers();
    try {
      renderPlayer();
      const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
      const setCurrentTime = vi.fn();
      Object.defineProperty(video, "currentTime", {
        configurable: true,
        get: () => 100,
        set: setCurrentTime,
      });

      fireEvent.keyDown(window, { key: "ArrowLeft" });
      await act(async () => {
        // 200ms 进入扫描后再过 2 个回退周期（各 200ms）。
        await vi.advanceTimersByTimeAsync(200 + 410);
      });

      expect(setCurrentTime).toHaveBeenCalledTimes(2);
      expect(setCurrentTime).toHaveBeenCalledWith(100 - 0.8);
      expect(screen.getByText("快退中")).toBeInTheDocument();

      fireEvent.keyUp(window, { key: "ArrowLeft" });
      setCurrentTime.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });
      // 松开后扫描停止、也不补 ±5s。
      expect(setCurrentTime).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the caption above the control bar zone even while controls are hidden", async () => {
    // 控制栏是悬浮出现的：如果字幕只在控制栏「可见时」才避让，唤出控制栏的
    // 瞬间它会先盖住字幕、等 200ms 过渡才让开。字幕必须常年避开控制栏占位区。
    // 舞台高 400、控制栏高 64：默认字幕框底边 0.94*400=376 落入占位区
    // （400-64-8=328 以下），即使控制栏未显示也要上移 376-328=48px。
    useCaptionPrefs.setState({ below: false });
    localStorage.removeItem("caption-box");
    const offsetDesc = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetHeight",
    )!;
    const clientDesc = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "clientHeight",
    )!;
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get: () => 64,
    });
    Object.defineProperty(Element.prototype, "clientHeight", {
      configurable: true,
      get: () => 400,
    });
    try {
      vi.mocked(ipc.transcripts.list).mockResolvedValueOnce([
        {
          id: 1,
          video_id: "video-1",
          segment_idx: 0,
          start_ms: 0,
          end_ms: 5000,
          text: "这句字幕不能被控制栏挡住",
        },
      ]);
      act(() => usePlayer.getState().setCurrentMs(1000));

      renderPlayer(false);

      const caption = await screen.findByText("这句字幕不能被控制栏挡住");
      // 字幕框的 DOM 层级在可访问性重构后加深了（text → span → button → group），
      // transform 始终加在最外层 .group 上，不能再用 parentElement。
      const group = caption.closest(".group") as HTMLElement;
      expect(group.style.transform).toBe("translateY(-48px)");
    } finally {
      useCaptionPrefs.setState({ below: true });
      Object.defineProperty(HTMLElement.prototype, "offsetHeight", offsetDesc);
      Object.defineProperty(Element.prototype, "clientHeight", clientDesc);
    }
  });
});

describe("VideoPlayer volume (#7)", () => {
  beforeEach(() => {
    localStorage.removeItem("course-ai-volume:course-a");
    localStorage.removeItem("course-ai-volume:course-b");
  });

  // 桌面控制栏要悬停才展开，测试里按隐藏元素去找。
  const slider = () => screen.getByRole("slider", { name: "音量", hidden: true }) as HTMLInputElement;

  it("lets desktop go past 100% with the arrow keys and shows the level", () => {
    platform.mobile = false;
    renderPlayer(false, undefined, undefined, "course-a");
    expect(slider().max).toBe("2");
    for (let i = 0; i < 12; i++) fireEvent.keyDown(document, { key: "ArrowUp" });
    // 100% 起按 12 下，封顶 200%。
    expect(slider()).toHaveValue("2");
    expect(screen.getByText(/音量 200%/)).toBeInTheDocument();
    // jsdom 没有 Web Audio：放大接不上时元素音量停在 100%，不会抛错。
    expect((screen.getByLabelText("课程视频播放器") as HTMLVideoElement).volume).toBe(1);
  });

  it("keeps the Mac app at 100% and off Web Audio (WKWebView stutters at 2x once boosted)", () => {
    platform.mobile = false;
    const ua = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
      );
    try {
      localStorage.setItem("course-ai-volume:course-a", "1.5");
      renderPlayer(false, undefined, undefined, "course-a");
      expect(slider().max).toBe("1");
      // 以前在 Windows 存下的 150% 也收回 100%。
      expect(slider()).toHaveValue("1");
      fireEvent.keyDown(document, { key: "ArrowUp" });
      expect(slider()).toHaveValue("1");
      // 不以 CORS 方式加载：Mac 上不会接进 Web Audio，按 v0.4.0 的方式播放。
      expect(screen.getByLabelText("课程视频播放器")).not.toHaveAttribute("crossorigin");
    } finally {
      ua.mockRestore();
    }
  });

  it("keeps phones at 100% at most", () => {
    platform.mobile = true;
    renderPlayer(false);
    expect(slider().max).toBe("1");
    fireEvent.keyDown(document, { key: "ArrowUp" });
    expect(slider()).toHaveValue("1");
  });

  it("remembers the volume per course", () => {
    platform.mobile = false;
    const first = renderPlayer(false, undefined, undefined, "course-a");
    fireEvent.keyDown(document, { key: "ArrowDown" });
    fireEvent.keyDown(document, { key: "ArrowDown" });
    expect(slider()).toHaveValue("0.8");
    first.unmount();

    // 另一门课没调过：还是 100%。
    const other = renderPlayer(false, undefined, undefined, "course-b");
    expect(slider()).toHaveValue("1");
    other.unmount();

    // 回到第一门课：沿用上次的 80%。
    renderPlayer(false, undefined, undefined, "course-a");
    expect(slider()).toHaveValue("0.8");
  });
});

describe("VideoPlayer 迷你播放器交接", () => {
  beforeEach(() => {
    localStorage.removeItem("course-ai-mini-player");
    useMiniPlayer.getState().close();
    usePlayer.setState({ pendingSeek: null, currentMs: 0 });
  });

  it("正在放的时候离开视频页，交给迷你播放器接着放", () => {
    const view = renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    fireEvent.play(video);
    act(() => usePlayer.getState().setCurrentMs(95_000));
    view.unmount();
    expect(useMiniPlayer.getState().session).toMatchObject({
      videoId: "video-1",
      src: "http://127.0.0.1:1234/m/abc",
      ms: 95_000,
      playing: true,
    });
  });

  it("暂停着离开，或者在设置里关掉了，就不出小窗", () => {
    renderPlayer().unmount();
    expect(useMiniPlayer.getState().session).toBeNull();

    localStorage.setItem("course-ai-mini-player", "0");
    const view = renderPlayer();
    fireEvent.play(screen.getByLabelText("课程视频播放器"));
    view.unmount();
    expect(useMiniPlayer.getState().session).toBeNull();
  });

  it("回到同一个视频时从小窗放到的地方接着放，小窗收起", () => {
    useMiniPlayer.getState().open({
      videoId: "video-1",
      courseId: null,
      title: "梯度下降",
      src: "http://127.0.0.1:1234/m/abc",
      ms: 123_000,
      playing: true,
      rate: 1.5,
      volume: 1,
      muted: false,
    });
    renderPlayer();
    expect(usePlayer.getState().pendingSeek).toEqual({
      videoId: "video-1",
      ms: 123_000,
      autoplay: true,
    });
    expect(useMiniPlayer.getState().session).toBeNull();
  });

  it("打开的是别的视频：小窗收起，不改这个视频的进度", () => {
    useMiniPlayer.getState().open({
      videoId: "other",
      courseId: null,
      title: "",
      src: "x",
      ms: 5_000,
      playing: true,
      rate: 1,
      volume: 1,
      muted: false,
    });
    renderPlayer();
    expect(usePlayer.getState().pendingSeek).toBeNull();
    expect(useMiniPlayer.getState().session).toBeNull();
  });
});

describe("VideoPlayer Android 触屏 (#59)", () => {
  beforeEach(() => {
    platform.ios = false;
    platform.android = true;
    setFullscreen.mockClear();
    setFullscreen.mockResolvedValue(undefined);
  });

  const FULLSCREEN = "plugin:mobile-files|set_video_fullscreen";

  it("单击画面只切控制栏，不暂停也不播放", async () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const play = vi.spyOn(video, "play").mockResolvedValue(undefined);
    const controls = screen.getByLabelText("视频播放控制栏", { selector: "div" });
    expect(controls).toHaveAttribute("aria-hidden", "false");

    fireEvent.click(screen.getByLabelText("课程视频舞台"));

    await waitFor(() => expect(controls).toHaveAttribute("aria-hidden", "true"));
    expect(play).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText("课程视频舞台"));
    await waitFor(() => expect(controls).toHaveAttribute("aria-hidden", "false"));
    expect(play).not.toHaveBeenCalled();
  });

  it("双击画面中间播放 / 暂停，不进全屏", async () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    const play = vi.spyOn(video, "play").mockResolvedValue(undefined);
    const stage = screen.getByLabelText("课程视频舞台");

    fireEvent.click(stage);
    fireEvent.click(stage);

    expect(play).toHaveBeenCalledTimes(1);
    // 双击不再切全屏：全屏只走控制栏右下角的按钮。
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(setFullscreen).not.toHaveBeenCalled();
    expect(nativeInvoke).not.toHaveBeenCalledWith(FULLSCREEN, expect.anything());
  });

  it("全屏按钮把横向视频转成横屏，退出时放开", async () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    Object.defineProperty(video, "videoWidth", { configurable: true, get: () => 1920 });
    Object.defineProperty(video, "videoHeight", { configurable: true, get: () => 1080 });

    fireEvent.click(screen.getByRole("button", { name: "全屏", hidden: true }));
    expect(nativeInvoke).toHaveBeenCalledWith(FULLSCREEN, { active: true, landscape: true });

    fireEvent.click(screen.getByRole("button", { name: "退出全屏", hidden: true }));
    expect(nativeInvoke).toHaveBeenLastCalledWith(FULLSCREEN, { active: false, landscape: false });
  });

  it("竖拍的视频全屏不转横屏", () => {
    renderPlayer();
    const video = screen.getByLabelText("课程视频播放器") as HTMLVideoElement;
    Object.defineProperty(video, "videoWidth", { configurable: true, get: () => 1080 });
    Object.defineProperty(video, "videoHeight", { configurable: true, get: () => 1920 });

    fireEvent.click(screen.getByRole("button", { name: "全屏", hidden: true }));
    expect(nativeInvoke).toHaveBeenCalledWith(FULLSCREEN, { active: true, landscape: false });
  });

  it("全屏着离开视频页时把方向和系统栏还回去", async () => {
    const { unmount } = renderPlayer();
    fireEvent.click(screen.getByRole("button", { name: "全屏", hidden: true }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "退出全屏", hidden: true })).toBeInTheDocument(),
    );
    nativeInvoke.mockClear();

    unmount();

    expect(nativeInvoke).toHaveBeenCalledWith(FULLSCREEN, { active: false, landscape: false });
  });
});

describe("VideoPlayer 字幕开关 (#59)", () => {
  it("关掉字幕后换视频、重开都还是关着", () => {
    const { unmount } = renderPlayer();
    const captions = () => screen.getByRole("button", { name: "字幕", hidden: true });
    expect(captions()).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(captions());
    expect(captions()).toHaveAttribute("aria-pressed", "false");
    expect(localStorage.getItem("course-ai-captions-enabled")).toBe("0");

    unmount();
    renderPlayer();
    expect(captions()).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(captions());
    expect(localStorage.getItem("course-ai-captions-enabled")).toBe("1");
  });
});

describe("播放器下方的中英字幕", () => {
  beforeEach(() => {
    useCaptionPrefs.setState({ mode: "original", below: true, langChosen: false, lang: "en" });
    usePlayer.setState({ currentMs: 200 });
    vi.mocked(ipc.transcripts.list).mockResolvedValueOnce([
      { id: 1, video_id: "video-1", segment_idx: 7, start_ms: 0, end_ms: 500, text: "第一句" },
      { id: 2, video_id: "video-1", segment_idx: 9, start_ms: 1000, end_ms: 1600, text: "第二句" },
    ]);
    vi.mocked(ipc.translation.run).mockReset();
    vi.mocked(ipc.translation.list).mockResolvedValue([]);
  });

  it("跟随媒体跳转，空隙不串句，开关立即生效", async () => {
    const { container } = renderPlayer(false);
    const strip = (await screen.findByText("第一句")).closest<HTMLElement>("[data-caption-strip]");
    expect(strip).not.toBeNull();
    expect(screen.getByLabelText("课程视频舞台")).not.toContainElement(strip);
    const video = container.querySelector("video")!;
    video.currentTime = 0.5;
    fireEvent.seeking(video);
    expect(strip).toHaveTextContent(/^$/);
    video.currentTime = 1.1;
    fireEvent.seeked(video);
    expect(strip).toHaveTextContent("第二句");
    const cc = screen.getByRole("button", { name: "字幕", hidden: true });
    fireEvent.click(cc);
    expect(container.querySelector("[data-caption-strip]")).toBeNull();
    fireEvent.click(cc);
    expect(screen.getByText("第二句")).toBeInTheDocument();
    expect(ipc.translation.run).not.toHaveBeenCalled();
  });

  it("优先用缓存，在仅中文、中英双语和仅英文之间切换", async () => {
    vi.mocked(ipc.translation.list).mockResolvedValue([
      { segment_idx: 9, text: "Second" }, { segment_idx: 7, text: "First" },
    ]);
    renderPlayer(false);
    const strip = (await screen.findByText("第一句")).closest<HTMLElement>("[data-caption-strip]");
    fireEvent.click(screen.getByRole("button", { name: "播放设置", hidden: true }));
    fireEvent.click(await screen.findByText("AI 中译英"));
    await waitFor(() => expect(strip).toHaveTextContent("First"));
    expect(strip).toHaveTextContent("第一句");
    fireEvent.click(screen.getByText("仅英文"));
    expect(strip).not.toHaveTextContent("第一句");
    expect(strip).toHaveTextContent("First");
    fireEvent.click(screen.getByText("仅中文"));
    expect(strip).toHaveTextContent("第一句");
    expect(strip).not.toHaveTextContent("First");
    expect(ipc.translation.run).not.toHaveBeenCalled();
  });

  it("用户开启后才向助手提交当前位置，关闭会中止未完成的翻译", async () => {
    vi.mocked(ipc.translation.run).mockImplementation(() => new Promise(() => {}));
    renderPlayer(false);
    await screen.findByText("第一句");
    fireEvent.click(screen.getByRole("button", { name: "播放设置", hidden: true }));
    const toggle = await screen.findByText("AI 中译英");
    expect(ipc.translation.run).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    await waitFor(() => expect(ipc.translation.run).toHaveBeenCalledOnce());
    const [id, lang, request, , opts] = vi.mocked(ipc.translation.run).mock.calls[0];
    expect([id, lang, opts?.captionStartMs]).toEqual(["video-1", "en", 200]);
    fireEvent.click(toggle);
    expect(ipc.translation.cancel).toHaveBeenCalledWith(request);
    expect(opts?.signal.aborted).toBe(true);
  });
});
