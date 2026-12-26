import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { readPlaybackProgress, writePlaybackPosition } from "@/lib/playback";
import type { Video } from "@/lib/types";
import { usePlayer } from "@/stores/player";
import { OnlineLectureBar } from "./OnlineLectureBar";
import { OnlineVideoStage } from "./OnlineVideoStage";

const { mobile, open, watching } = vi.hoisted(() => ({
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

  it("手机上打开 B 站 App，不放外链播放器；点时间戳只换按钮上的时间", () => {
    mobile.on = true;
    render(<OnlineVideoStage video={video} course={undefined} />);
    act(() => usePlayer.getState().requestSeek(120_000));
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "从 02:00 打开 B 站" }));
    expect(open).toHaveBeenCalledWith("https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=120");
    expect(frame()).toBeNull();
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
