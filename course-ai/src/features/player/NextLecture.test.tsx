import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ShellContext, type Shell } from "@/app/shell";
import i18n from "@/i18n";
import { DOC_BASE_MS } from "@/lib/documents";
import { writePlaybackDuration, writePlaybackPosition } from "@/lib/playback";
import type { Video } from "@/lib/types";
import { useClipQueue } from "@/stores/clipQueue";
import { NextLecture } from "./NextLecture";

const openVideoAt = vi.fn();
const lecture = (id: string, title: string, source_uri: string | null = null) =>
  ({ id, title, source_uri, source_type: "local" }) as unknown as Video;
const courseVideos = [
  lecture("v1", "01 导数.mp4"),
  lecture("v2", "02 积分.mp4"),
  lecture("v3", "第三章", "document:pdf:12-40:教材.pdf"),
];

function show(videoId: string) {
  render(
    <ShellContext.Provider value={{ courseVideos, openVideoAt } as unknown as Shell}>
      <NextLecture videoId={videoId} bottom={92} />
    </ShellContext.Provider>,
  );
  return screen.queryByRole("button");
}

describe("NextLecture", () => {
  beforeEach(async () => {
    localStorage.clear();
    openVideoAt.mockClear();
    useClipQueue.getState().clear();
    await i18n.changeLanguage("zh-CN");
  });
  afterEach(cleanup);

  it("给这门课列表里的下一个，点了打开就接着放", () => {
    const button = show("v1")!;
    expect(button).toHaveTextContent("下一讲02 积分");
    expect(button).toHaveStyle({ bottom: "92px" });
    fireEvent.click(button);
    expect(openVideoAt).toHaveBeenCalledWith("v2", 0, { autoplay: true });
  });

  it("下一讲看过一半的接着看，看完了的从头", () => {
    writePlaybackDuration("v2", 600);
    writePlaybackPosition("v2", 125);
    fireEvent.click(show("v1")!);
    expect(openVideoAt).toHaveBeenLastCalledWith("v2", 125_000, { autoplay: true });
    writePlaybackPosition("v2", 600);
    fireEvent.click(screen.getByRole("button"));
    expect(openVideoAt).toHaveBeenLastCalledWith("v2", 0, { autoplay: true });
  });

  it("下一讲是教材：从它的第一页起", () => {
    fireEvent.click(show("v2")!);
    expect(openVideoAt).toHaveBeenCalledWith("v3", DOC_BASE_MS + 11 * 60_000, { autoplay: true });
  });

  it("最后一讲、别的课的视频、正在依次播放几段时都不给", () => {
    expect(show("v3")).toBeNull();
    cleanup();
    expect(show("other")).toBeNull();
    cleanup();
    useClipQueue.setState({ items: [{ videoId: "v1", videoTitle: "01", startMs: 0 }] as never, index: 0 });
    expect(show("v1")).toBeNull();
  });
});
