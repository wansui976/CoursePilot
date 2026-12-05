import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BilibiliFavoritesImportDialog } from "./BilibiliFavoritesImportDialog";
import { useDownloads } from "@/stores/downloads";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    tools: {
      hasBilibiliCookies: vi.fn(),
      bilibiliLoginState: vi.fn(),
      listBilibiliFavorites: vi.fn(),
      probeBilibiliFavorite: vi.fn(),
      setBilibiliCookies: vi.fn(),
    },
    settings: { get: vi.fn(), set: vi.fn() },
    videos: { list: vi.fn() },
    downloads: { enqueue: vi.fn() },
  },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

function downloadJob(id: string, url: string, title: string) {
  return {
    id,
    batchId: "batch-1",
    courseId: "c1",
    url,
    title,
    status: "queued",
    downloaded: 0,
    total: null,
    speed: null,
    eta: null,
    retryHeight: null,
    subtitle: null,
    subtitleWait: null,
    error: null,
    videoId: null,
    attempt: 1,
  };
}

function renderDialog(onClose = vi.fn(), onlineOnly = false) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <BilibiliFavoritesImportDialog courseId="c1" onClose={onClose} onlineOnly={onlineOnly} />
    </QueryClientProvider>,
  );
  return { onClose };
}

describe("BilibiliFavoritesImportDialog", () => {
  beforeEach(() => {
    mockIpc.tools.hasBilibiliCookies.mockReset().mockResolvedValue(true);
    mockIpc.tools.bilibiliLoginState.mockReset().mockResolvedValue(true);
    mockIpc.tools.listBilibiliFavorites.mockReset().mockResolvedValue([
      { id: "10001", title: "学习收藏夹", media_count: 3, is_private: true },
    ]);
    mockIpc.tools.probeBilibiliFavorite.mockReset().mockResolvedValue({
      folder_id: "10001",
      title: "学习收藏夹",
      total_count: 3,
      skipped_count: 0,
      items: [
        {
          bvid: "BV1Et411j72N",
          url: "https://www.bilibili.com/video/BV1Et411j72N",
          title: "第一讲",
          uploader: "老师甲",
          duration_ms: 600000,
          page_count: 2,
          fav_time: 1770000000,
        },
        {
          bvid: "BV1Et411j72M",
          url: "https://www.bilibili.com/video/BV1Et411j72M",
          title: "第二讲",
          uploader: "老师乙",
          duration_ms: null,
          page_count: 1,
          fav_time: 1770000000,
        },
      ],
    });
    mockIpc.settings.get.mockReset().mockResolvedValue(null);
    mockIpc.settings.set.mockReset().mockResolvedValue(undefined);
    mockIpc.videos.list.mockReset().mockResolvedValue([
      { source_uri: "https://www.bilibili.com/video/BV1Et411j72N?p=1" },
    ]);
    mockIpc.downloads.enqueue.mockReset().mockImplementation(
      (_courseId: string, items: { url: string; title?: string }[]) =>
        Promise.resolve(items.map((item, index) =>
          downloadJob(`d${index}`, item.url, item.title ?? "视频"),
        )),
    );
    useDownloads.setState({ byId: {}, order: [] });
  });

  it("lists favorite folders and imports selected multi-P videos without duplicates", async () => {
    const { onClose } = renderDialog();

    const folderButton = await screen.findByRole("button", { name: /学习收藏夹/ });
    expect(folderButton).toHaveTextContent("私有");
    fireEvent.click(folderButton);

    expect(await screen.findByText("第一讲")).toBeInTheDocument();
    expect(screen.getByText("第二讲")).toBeInTheDocument();
    expect(screen.getByText("已选 2 / 2 个视频")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "导入 3 个视频分 P" }));

    await waitFor(() => expect(mockIpc.downloads.enqueue).toHaveBeenCalledWith("c1", [
      {
        url: "https://www.bilibili.com/video/BV1Et411j72N?p=2",
        title: "第一讲 · P2",
        maxHeight: undefined,
        subLang: "ai-zh",
        subtitleAutocorrect: true,
      },
      {
        url: "https://www.bilibili.com/video/BV1Et411j72M",
        title: "第二讲",
        maxHeight: undefined,
        subLang: "ai-zh",
        subtitleAutocorrect: true,
      },
    ]));

    expect(await screen.findByText("已加入下载队列 2 个，跳过重复 1 个。")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(useDownloads.getState().order).toEqual(["d0", "d1"]);
  });

  it("imports mobile favorites into online study without downloading or replacing notes", async () => {
    const saved = { url: "https://www.bilibili.com/video/BV1Et411j72N?p=1", title: "原笔记", notes: [{ ms: 12000, text: "保留" }] };
    mockIpc.settings.get.mockImplementation(async (key: string) => key === "bilibili_online_course_c1" ? JSON.stringify([saved]) : null);
    renderDialog(vi.fn(), true);
    fireEvent.click(await screen.findByRole("button", { name: /学习收藏夹/ }));
    fireEvent.click(await screen.findByRole("button", { name: "保存 3 个在线学习分 P" }));
    expect(await screen.findByText("已保存 2 个在线链接，跳过重复或无效 1 个。")).toBeInTheDocument();
    expect(mockIpc.settings.set).toHaveBeenCalledWith("bilibili_online_course_c1", JSON.stringify([
      saved,
      { url: "https://www.bilibili.com/video/BV1Et411j72N?p=2", title: "第一讲 · P2", notes: [] },
      { url: "https://www.bilibili.com/video/BV1Et411j72M", title: "第二讲", notes: [] },
    ]));
    expect(mockIpc.downloads.enqueue).not.toHaveBeenCalled();
  });

  it("refuses to overwrite malformed online study data", async () => {
    mockIpc.settings.get.mockImplementation(async (key: string) => key === "bilibili_online_course_c1" ? "{" : null);
    renderDialog(vi.fn(), true);
    fireEvent.click(await screen.findByRole("button", { name: /学习收藏夹/ }));
    fireEvent.click(await screen.findByRole("button", { name: "保存 3 个在线学习分 P" }));
    expect(await screen.findByText(/已有在线学习数据无法读取/)).toBeInTheDocument();
    expect(mockIpc.settings.set).not.toHaveBeenCalled();
    expect(mockIpc.downloads.enqueue).not.toHaveBeenCalled();
  });

  it("keeps case-sensitive BV IDs distinct when checking duplicates", async () => {
    mockIpc.videos.list.mockResolvedValue([
      { source_uri: "https://www.bilibili.com/video/BV1Et411j72N" },
    ]);
    mockIpc.tools.probeBilibiliFavorite.mockResolvedValue({
      folder_id: "10001",
      title: "学习收藏夹",
      total_count: 1,
      skipped_count: 0,
      items: [{
        bvid: "BV1et411j72N",
        url: "https://www.bilibili.com/video/BV1et411j72N",
        title: "大小写不同的视频",
        uploader: null,
        duration_ms: null,
        page_count: 1,
        fav_time: null,
      }],
    });

    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: /学习收藏夹/ }));
    fireEvent.click(await screen.findByRole("button", { name: "导入 1 个视频分 P" }));

    await waitFor(() => expect(mockIpc.downloads.enqueue).toHaveBeenCalledWith("c1", [
      expect.objectContaining({
        url: "https://www.bilibili.com/video/BV1et411j72N",
        title: "大小写不同的视频",
      }),
    ]));
  });

  it("shows live pagination progress while a large favorite folder is loading", async () => {
    let finish!: (info: {
      folder_id: string;
      title: string;
      total_count: number;
      skipped_count: number;
      items: {
        bvid: string;
        url: string;
        title: string;
        uploader: string | null;
        duration_ms: number | null;
        page_count: number;
        fav_time: number | null;
      }[];
    }) => void;
    mockIpc.tools.probeBilibiliFavorite.mockImplementation((_mediaId, onProgress) => {
      onProgress({
        type: "progress",
        page: 3,
        fetched_count: 40,
        total_count: 120,
        skipped_count: 2,
        has_more: true,
      });
      return new Promise((resolve) => { finish = resolve; });
    });

    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: /学习收藏夹/ }));

    expect(await screen.findByText("已读取 40 / 120 条（第 3 页）")).toBeInTheDocument();
    expect(screen.getByText("已跳过 2 条失效或非视频资源")).toBeInTheDocument();

    finish({
      folder_id: "10001",
      title: "学习收藏夹",
      total_count: 1,
      skipped_count: 0,
      items: [{
        bvid: "BV1Et411j72N",
        url: "https://www.bilibili.com/video/BV1Et411j72N",
        title: "第一讲",
        uploader: null,
        duration_ms: null,
        page_count: 1,
        fav_time: null,
      }],
    });
    expect(await screen.findByText("第一讲")).toBeInTheDocument();
  });

  it("cancels an in-progress favorite scan without showing a false empty result", async () => {
    let signal!: AbortSignal;
    mockIpc.tools.probeBilibiliFavorite.mockImplementation((_mediaId, _onProgress, abortSignal) => {
      signal = abortSignal;
      return new Promise((_resolve, reject) => {
        abortSignal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      });
    });

    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: /学习收藏夹/ }));
    fireEvent.click(await screen.findByRole("button", { name: "取消读取" }));

    await waitFor(() => expect(signal.aborted).toBe(true));
    expect(await screen.findByRole("button", { name: /学习收藏夹/ })).toBeInTheDocument();
    expect(screen.queryByText(/cancelled/i)).not.toBeInTheDocument();
  });

  it("shows the cookie import step when no Bilibili cookies are configured", async () => {
    mockIpc.tools.hasBilibiliCookies.mockResolvedValue(false);
    renderDialog();
    expect(await screen.findByText("读取收藏夹需要 B 站登录态，请先导入 cookies.txt。")).toBeInTheDocument();
    expect(mockIpc.tools.listBilibiliFavorites).not.toHaveBeenCalled();
  });

  it("reports unavailable resources without treating them as importable videos", async () => {
    mockIpc.tools.probeBilibiliFavorite.mockResolvedValue({
      folder_id: "10001",
      title: "学习收藏夹",
      total_count: 4,
      skipped_count: 2,
      items: [],
    });
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: /学习收藏夹/ }));
    expect(await screen.findByText(/已跳过 2 个失效或非视频条目/)).toBeInTheDocument();
    expect(screen.getByText("这个收藏夹没有可导入的普通视频。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "导入 0 个视频分 P" })).toBeDisabled();
  });
});
