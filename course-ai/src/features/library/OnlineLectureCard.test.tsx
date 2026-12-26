import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { OnlineVideo } from "@/lib/ipc";
import { usePlayer } from "@/stores/player";
import { ImportOptionsContext } from "./importStages";
import { OnlineLectureCard } from "./OnlineLectureCard";

const { mockIpc, login } = vi.hoisted(() => ({
  mockIpc: {
    videos: { list: vi.fn() },
    onlineStudy: { createLecture: vi.fn() },
    downloads: { enqueue: vi.fn() },
    settings: { get: vi.fn(() => Promise.resolve(null)) },
  },
  login: { done: () => {} },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("./BilibiliQrLogin", () => ({
  BilibiliQrLogin: ({ onLoggedIn }: { onLoggedIn: () => void }) => {
    login.done = onLoggedIn;
    return <div data-testid="qr" />;
  },
}));

const part = (p: number, title = "三视图"): OnlineVideo => ({
  id: `c1:BV1xx411c7mD:${p}`,
  course_id: "c1",
  url: `https://www.bilibili.com/video/BV1xx411c7mD${p > 1 ? `?p=${p}` : ""}`,
  title,
  start_ms: null,
  notes: [],
  created_at: 1,
  updated_at: 1,
});
const lecture = {
  id: "v9",
  course_id: "c1",
  title: "三视图",
  source_type: "bilibili",
  source_uri: "https://www.bilibili.com/video/BV1xx411c7mD",
  file_path: "",
  processed_status: "done",
};

function renderCard(entry = part(1), parts = [entry], onOpen = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ImportOptionsContext.Provider value={{ folderId: "ch1" }}>
        <OnlineLectureCard courseId="c1" entry={entry} parts={parts} onOpen={onOpen} />
      </ImportOptionsContext.Provider>
    </QueryClientProvider>,
  );
  return { onOpen };
}

describe("OnlineLectureCard", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    localStorage.clear();
    mockIpc.videos.list.mockReset().mockResolvedValue([]);
    mockIpc.onlineStudy.createLecture.mockReset();
    mockIpc.downloads.enqueue.mockReset().mockResolvedValue([]);
  });

  it("取字幕整理好以后，换成「打开这一讲」", async () => {
    mockIpc.onlineStudy.createLecture.mockImplementation(async () => {
      mockIpc.videos.list.mockResolvedValue([lecture]);
      return { status: "created", video: lecture };
    });
    const openAt = vi.spyOn(usePlayer.getState(), "requestOpenAt");
    const { onOpen } = renderCard();
    fireEvent.click(screen.getByRole("button", { name: "取字幕整理" }));
    await waitFor(() =>
      expect(mockIpc.onlineStudy.createLecture).toHaveBeenCalledWith(
        "c1",
        { url: part(1).url, title: "三视图" },
        undefined,
        "ch1",
      ),
    );
    fireEvent.click(await screen.findByRole("button", { name: "打开这一讲" }));
    expect(onOpen).toHaveBeenCalled();
    expect(openAt).toHaveBeenCalledWith("v9", 0);
  });

  it("B 站要登录：原地扫码，登录后接着取", async () => {
    mockIpc.onlineStudy.createLecture.mockResolvedValue({ status: "needLogin", video: null });
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: "取字幕整理" }));
    expect(await screen.findByTestId("qr")).toBeInTheDocument();
    expect(screen.getByText(/登录后才给这个视频的字幕/)).toBeInTheDocument();
    login.done();
    await waitFor(() => expect(mockIpc.onlineStudy.createLecture).toHaveBeenCalledTimes(2));
  });

  it("没有字幕时照实说，还能用自己的字幕文件", async () => {
    mockIpc.onlineStudy.createLecture.mockResolvedValue({ status: "noSubtitle", video: null });
    // 没起过名字的，标题就是 BV 号：不拿它当讲名，让后端用 B 站上的标题。
    renderCard(part(1, "BV1xx411c7mD"));
    fireEvent.click(screen.getByRole("button", { name: "取字幕整理" }));
    expect(await screen.findByText(/在 B 站上没有字幕/)).toBeInTheDocument();
    const file = new File(["1\n00:00:01,000 --> 00:00:02,000\n你好\n"], "课.srt");
    fireEvent.change(screen.getByLabelText("用字幕文件…", { selector: "input" }), { target: { files: [file] } });
    await waitFor(() =>
      expect(mockIpc.onlineStudy.createLecture).toHaveBeenLastCalledWith(
        "c1",
        { url: part(1).url, title: "" },
        file,
        "ch1",
      ),
    );
  });

  it("多 P：没整理过的一起排队，只取字幕", async () => {
    mockIpc.videos.list.mockResolvedValue([lecture]);
    mockIpc.downloads.enqueue.mockResolvedValue([
      { id: "d1", batchId: "b", courseId: "c1", url: part(2).url, status: "queued" },
      { id: "d2", batchId: "b", courseId: "c1", url: part(3).url, status: "queued" },
    ]);
    renderCard(part(1), [part(1), part(2), part(3)]);
    fireEvent.click(await screen.findByRole("button", { name: "2 P 都整理" }));
    expect(await screen.findByText(/2 P 排上了/)).toBeInTheDocument();
    const [, requests] = mockIpc.downloads.enqueue.mock.calls[0];
    expect(requests.map((item: { url: string; subtitleOnly?: boolean }) => [item.url, item.subtitleOnly])).toEqual([
      [part(2).url, true],
      [part(3).url, true],
    ]);
  });
});
