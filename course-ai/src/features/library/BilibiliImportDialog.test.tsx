import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BilibiliImportDialog } from "./BilibiliImportDialog";
import { resetImportProbeCacheForTests } from "@/lib/importProbeCache";
import { useDownloads } from "@/stores/downloads";
import type { DownloadJob } from "@/lib/ipc";

const { mockTools, mockSettings, mockDownloads } = vi.hoisted(() => ({
  mockTools: {
    hasBilibiliCookies: vi.fn(),
    bilibiliLoginState: vi.fn(),
    probeBilibili: vi.fn(),
    setBilibiliCookies: vi.fn(),
    bilibiliQrStart: vi.fn(),
    bilibiliQrPoll: vi.fn(),
  },
  mockSettings: { get: vi.fn() },
  mockDownloads: { enqueue: vi.fn() },
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/ipc", () => ({
  ipc: { tools: mockTools, settings: mockSettings, downloads: mockDownloads },
}));

function downloadJob(overrides: Partial<DownloadJob> = {}): DownloadJob {
  return {
    id: "d1",
    batchId: "b1",
    courseId: "c1",
    folderId: null,
    url: "https://b23.tv/abc",
    title: "示例视频",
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
    attempt: 0,
    ...overrides,
  };
}

function renderDialog(onClose: () => void = () => {}) {
  const qc = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <BilibiliImportDialog courseId="c1" onClose={onClose} />
    </QueryClientProvider>,
  );
}

describe("BilibiliImportDialog", () => {
  beforeEach(() => {
    resetImportProbeCacheForTests();
    mockTools.hasBilibiliCookies.mockReset();
    mockTools.bilibiliLoginState.mockReset();
    mockTools.bilibiliLoginState.mockResolvedValue(true);
    mockTools.probeBilibili.mockReset();
    mockTools.setBilibiliCookies.mockReset();
    // 扫码登录：默认二维码一直在生成中，不发轮询，不影响其他用例。
    mockTools.bilibiliQrStart.mockReset().mockReturnValue(new Promise(() => {}));
    mockTools.bilibiliQrPoll.mockReset();
    mockSettings.get.mockReset();
    mockDownloads.enqueue.mockReset();
    mockSettings.get.mockResolvedValue(null);
    mockDownloads.enqueue.mockResolvedValue([downloadJob()]);
    useDownloads.setState({ byId: {}, order: [] });
  });

  it("starts at the URL step", () => {
    mockTools.hasBilibiliCookies.mockResolvedValue(true);
    renderDialog();
    expect(screen.getByLabelText("视频链接")).toHaveClass(
      "focus:border-[var(--focus-ring)]",
    );
    expect(screen.getByText("下一步")).toBeTruthy();
  });

  it("guides to importing cookies.txt when none is imported", async () => {
    mockTools.hasBilibiliCookies.mockResolvedValue(false);
    renderDialog();

    fireEvent.change(screen.getByLabelText("视频链接"), {
      target: { value: "https://b23.tv/abc" },
    });
    fireEvent.click(screen.getByText("下一步"));

    // 未导入 cookie：引导用户用 Get cookies.txt LOCALLY 扩展导出后导入。
    expect(await screen.findByText(/Get cookies.txt LOCALLY/)).toBeInTheDocument();
    expect(screen.getByText("选择 cookies.txt")).toBeInTheDocument();
    expect(mockTools.probeBilibili).not.toHaveBeenCalled();
  });

  it("logs in by QR code and goes on to probe the video", async () => {
    mockTools.hasBilibiliCookies.mockResolvedValue(false);
    mockTools.bilibiliQrStart.mockReset().mockResolvedValue({
      qrcodeKey: "k1",
      svg: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
      expiresInSecs: 180,
    });
    mockTools.bilibiliQrPoll.mockResolvedValue("loggedIn");
    mockTools.probeBilibili.mockResolvedValue({
      title: "示例视频",
      qualities: [1080],
      tracks: [],
    });
    renderDialog();

    fireEvent.change(screen.getByLabelText("视频链接"), {
      target: { value: "https://b23.tv/abc" },
    });
    fireEvent.click(screen.getByText("下一步"));

    // 二维码和 cookies.txt 兜底同时给出。
    expect(await screen.findByAltText("B 站登录二维码")).toBeInTheDocument();
    expect(screen.getByText("选择 cookies.txt")).toBeInTheDocument();
    // 手机上确认后不用再点什么，直接接着探测。
    await waitFor(
      () => expect(mockTools.probeBilibili).toHaveBeenCalledWith("https://b23.tv/abc"),
      { timeout: 4000 },
    );
    expect(mockTools.bilibiliQrPoll).toHaveBeenCalledWith("k1");
    expect(await screen.findByText("示例视频")).toBeInTheDocument();
  }, 10000);

  it("有字幕的视频可以只要字幕、不下载；认不出是哪个视频的短链不给", async () => {
    mockTools.hasBilibiliCookies.mockResolvedValue(true);
    mockTools.probeBilibili.mockResolvedValue({
      title: "三视图",
      qualities: [1080],
      tracks: [{ lang: "zh-Hans", name: "中文", auto: false }],
    });
    const onClose = vi.fn();
    const { unmount } = renderDialog(onClose);
    fireEvent.change(screen.getByLabelText("视频链接"), {
      target: { value: "https://www.bilibili.com/video/BV1xx411c7mD" },
    });
    fireEvent.click(screen.getByText("下一步"));
    fireEvent.click(await screen.findByRole("button", { name: "只要字幕，不下载" }));
    await waitFor(() => expect(mockDownloads.enqueue).toHaveBeenCalled());
    expect(mockDownloads.enqueue.mock.calls[0][1][0]).toMatchObject({
      url: "https://www.bilibili.com/video/BV1xx411c7mD",
      title: "三视图",
      subtitleOnly: true,
      subLang: "zh-Hans",
    });
    unmount();

    renderDialog();
    fireEvent.change(screen.getByLabelText("视频链接"), { target: { value: "https://b23.tv/abc" } });
    fireEvent.click(screen.getByText("下一步"));
    await screen.findByText("三视图");
    expect(screen.queryByRole("button", { name: "只要字幕，不下载" })).not.toBeInTheDocument();
  });

  it("probes directly when cookies are already imported", async () => {
    mockTools.hasBilibiliCookies.mockResolvedValue(true);
    mockTools.probeBilibili.mockResolvedValue({
      title: "示例视频",
      qualities: [1080],
      tracks: [],
    });
    renderDialog();

    fireEvent.change(screen.getByLabelText("视频链接"), {
      target: { value: "https://b23.tv/abc" },
    });
    fireEvent.click(screen.getByText("下一步"));

    await waitFor(() =>
      expect(mockTools.probeBilibili).toHaveBeenCalledWith("https://b23.tv/abc"),
    );
    expect(await screen.findByText("示例视频")).toBeInTheDocument();
  });

  it("says the login expired instead of claiming the video has no subtitles", async () => {
    mockTools.hasBilibiliCookies.mockResolvedValue(true);
    mockTools.probeBilibili.mockResolvedValue({
      title: "示例视频",
      qualities: [1080],
      tracks: [],
    });
    // cookies 文件在、但不是登录状态：B站不会返回 AI 字幕。
    mockTools.bilibiliLoginState.mockResolvedValue(false);
    renderDialog();

    fireEvent.change(screen.getByLabelText("视频链接"), {
      target: { value: "https://b23.tv/abc" },
    });
    fireEvent.click(screen.getByText("下一步"));

    expect(await screen.findByText(/已不是登录状态/)).toBeInTheDocument();
    expect(screen.getByText(/登录态已失效/)).toBeInTheDocument();
    // 关键：不能把「登录态失效」说成「这个视频没有字幕」。
    expect(screen.queryByText(/未检测到自带字幕/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "选择 cookies.txt" })).toBeInTheDocument();
    // 登录失效时也能直接回到扫码那一步。
    fireEvent.click(screen.getByRole("button", { name: "扫码重新登录" }));
    expect(await screen.findByText("用 B 站 App 扫码登录")).toBeInTheDocument();
  });

  it("exposes quality as a labeled radio group and labels the subtitle selector", async () => {
    mockTools.hasBilibiliCookies.mockResolvedValue(true);
    mockTools.probeBilibili.mockResolvedValue({
      title: "示例视频",
      qualities: [1080, 720],
      tracks: [{ lang: "zh-CN", name: "中文", auto: false }],
    });
    renderDialog();

    fireEvent.change(screen.getByLabelText("视频链接"), { target: { value: "https://b23.tv/abc" } });
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));

    const qualityGroup = await screen.findByRole("group", { name: "清晰度" });
    const quality1080 = within(qualityGroup).getByRole("radio", { name: "1080P" });
    const quality720 = within(qualityGroup).getByRole("radio", { name: "720P" });
    expect(quality1080).toBeChecked();
    fireEvent.click(quality720);
    expect(quality720).toBeChecked();
    expect(
      screen.getByRole("combobox", { name: "检测到自带字幕，可以直接用它，省去语音识别" }),
    ).toBeInTheDocument();
  });

  it("shows cookie-check failures instead of leaving an unhandled rejection", async () => {
    mockTools.hasBilibiliCookies.mockRejectedValue(new Error("cookie check failed"));
    renderDialog();

    fireEvent.change(screen.getByLabelText("视频链接"), {
      target: { value: "https://b23.tv/abc" },
    });
    fireEvent.click(screen.getByText("下一步"));

    expect(await screen.findByRole("alert")).toHaveTextContent("cookie check failed");
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "下一步" })).toBeEnabled();
    expect(mockTools.probeBilibili).not.toHaveBeenCalled();
  });

  it("shows the AI-correct checkbox for subtitle imports, defaulting from the global setting", async () => {
    mockTools.hasBilibiliCookies.mockResolvedValue(true);
    mockSettings.get.mockResolvedValue("false"); // 全局设置关 → 默认不勾选
    mockTools.probeBilibili.mockResolvedValue({
      title: "示例视频",
      qualities: [1080],
      tracks: [{ lang: "zh-CN", name: "中文（中国）", auto: false }],
    });
    renderDialog();

    fireEvent.change(screen.getByLabelText("视频链接"), {
      target: { value: "https://b23.tv/abc" },
    });
    fireEvent.click(screen.getByText("下一步"));

    const checkbox = await screen.findByRole("checkbox", {
      name: "下载后用 AI 纠错字幕",
    });
    await waitFor(() => expect(checkbox).not.toBeChecked());
    expect(mockSettings.get).toHaveBeenCalledWith("subtitle_autocorrect");
  });

  it("enqueues the chosen quality and subtitle options", async () => {
    mockTools.hasBilibiliCookies.mockResolvedValue(true);
    mockSettings.get.mockResolvedValue(null); // 未设置 → 默认开（与后端一致）
    mockTools.probeBilibili.mockResolvedValue({
      title: "示例视频",
      qualities: [1080],
      tracks: [{ lang: "zh-CN", name: "中文（中国）", auto: false }],
    });
    renderDialog();

    fireEvent.change(screen.getByLabelText("视频链接"), {
      target: { value: "https://b23.tv/abc" },
    });
    fireEvent.click(screen.getByText("下一步"));

    const checkbox = await screen.findByRole("checkbox", {
      name: "下载后用 AI 纠错字幕",
    });
    await waitFor(() => expect(checkbox).toBeChecked());
    fireEvent.click(checkbox); // 用户取消勾选
    fireEvent.click(screen.getByText("用所选字幕下载"));

    await waitFor(() =>
      expect(mockDownloads.enqueue).toHaveBeenCalledWith("c1", [
        {
          url: "https://b23.tv/abc",
          title: "示例视频",
          maxHeight: 1080,
          subLang: "zh-CN",
          subtitleAutocorrect: false,
        },
      ]),
    );
  });

  it("closes immediately and keeps the job in the download store", async () => {
    const onClose = vi.fn();
    mockTools.hasBilibiliCookies.mockResolvedValue(true);
    mockTools.probeBilibili.mockResolvedValue({
      title: "示例视频",
      qualities: [1080],
      tracks: [],
    });
    mockDownloads.enqueue.mockResolvedValue([
      downloadJob({ status: "downloading", downloaded: 42, total: 100 }),
    ]);
    renderDialog(onClose);

    fireEvent.change(screen.getByLabelText("视频链接"), {
      target: { value: "https://b23.tv/abc" },
    });
    fireEvent.click(screen.getByText("下一步"));
    fireEvent.click(await screen.findByText("下载"));

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(useDownloads.getState().byId.d1?.downloaded).toBe(42);
  });

  it("shows a queueing label and stays open while enqueueing", async () => {
    mockTools.hasBilibiliCookies.mockResolvedValue(true);
    mockTools.probeBilibili.mockResolvedValue({
      title: "示例视频",
      qualities: [1080],
      tracks: [],
    });
    // 入队请求一直挂着：按钮显示「入队中…」，弹窗也不可关闭。
    mockDownloads.enqueue.mockReturnValue(new Promise(() => {}));
    const onClose = vi.fn();
    renderDialog(onClose);

    fireEvent.change(screen.getByLabelText("视频链接"), {
      target: { value: "https://b23.tv/abc" },
    });
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));
    await screen.findByText("示例视频");
    fireEvent.click(screen.getByRole("button", { name: "下载" }));

    expect(await screen.findByRole("button", { name: "入队中…" })).toBeDisabled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("omits the subtitle options when the video has no subtitles", async () => {
    mockTools.hasBilibiliCookies.mockResolvedValue(true);
    mockTools.probeBilibili.mockResolvedValue({
      title: "示例视频",
      qualities: [1080],
      tracks: [],
    });
    renderDialog();

    fireEvent.change(screen.getByLabelText("视频链接"), {
      target: { value: "https://b23.tv/abc" },
    });
    fireEvent.click(screen.getByText("下一步"));

    await screen.findByText("示例视频");
    expect(
      screen.queryByRole("checkbox", { name: "下载后用 AI 纠错字幕" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("下载"));
    await waitFor(() =>
      expect(mockDownloads.enqueue).toHaveBeenCalledWith("c1", [
        {
          url: "https://b23.tv/abc",
          title: "示例视频",
          maxHeight: 1080,
          subLang: undefined,
          subtitleAutocorrect: undefined,
        },
      ]),
    );
  });

  it("routes an HTTP 412 probe failure back to cookie re-import", async () => {
    mockTools.hasBilibiliCookies.mockResolvedValue(true);
    mockTools.probeBilibili.mockRejectedValue(
      "yt-dlp failed: HTTP Error 412: Precondition Failed",
    );
    renderDialog();

    fireEvent.change(screen.getByLabelText("视频链接"), {
      target: { value: "https://b23.tv/abc" },
    });
    fireEvent.click(screen.getByText("下一步"));

    // 412 多为登录态失效：回到 cookie 步骤引导重新导出导入，
    // 并把原始报错映射成人话（而不是原样抛 yt-dlp 英文）。
    expect(
      await screen.findByText(/服务器拒绝了请求（HTTP 412）/),
    ).toBeInTheDocument();
    expect(screen.getByText("选择 cookies.txt")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("exposes modal dialog semantics labelled by its title", () => {
    mockTools.hasBilibiliCookies.mockResolvedValue(true);
    renderDialog();
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleName("下载网络视频");
    expect(dialog).toHaveClass(
      "max-h-[calc(100dvh-2rem)]",
      "w-full",
      "max-w-[420px]",
      "overflow-y-auto",
    );
    expect(screen.getByTestId("bilibili-import-overlay")).toHaveClass("p-4");
  });

  it("closes on Escape", () => {
    mockTools.hasBilibiliCookies.mockResolvedValue(true);
    const onClose = vi.fn();
    renderDialog(onClose);

    fireEvent.keyDown(document, { key: "Escape" });

    expect(onClose).toHaveBeenCalled();
  });

  it("focuses the URL field and keeps Tab focus inside the dialog", async () => {
    mockTools.hasBilibiliCookies.mockResolvedValue(true);
    renderDialog();

    const input = screen.getByLabelText("视频链接");
    await waitFor(() => expect(input).toHaveFocus());

    const lastButton = screen.getByRole("button", { name: "下一步" });
    lastButton.focus();
    fireEvent.keyDown(lastButton, { key: "Tab" });

    expect(input).toHaveFocus();
  });

  it("passes Xiaoe headers and userId to probe and the download queue", async () => {
    mockTools.probeBilibili.mockResolvedValue({
      title: "第一讲",
      qualities: [],
      tracks: [],
    });
    renderDialog();

    fireEvent.change(screen.getByLabelText("视频链接"), {
      target: { value: "https://app.xet.citv.cn/p/course/video/a.m3u8?sign=s" },
    });
    fireEvent.change(screen.getByLabelText("Cookie（可选）"), {
      target: { value: "Cookie: a=b; c=d" },
    });
    fireEvent.change(screen.getByLabelText("Referer（可选）"), {
      target: { value: "Referer: https://app.xet.citv.cn/" },
    });
    fireEvent.change(screen.getByLabelText("小鹅通 userId（可选）"), {
      target: { value: "u-1" },
    });
    fireEvent.change(screen.getByLabelText("标题（可选）"), {
      target: { value: "第一讲" },
    });
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));

    await waitFor(() =>
      expect(mockTools.probeBilibili).toHaveBeenCalledWith(
        "https://app.xet.citv.cn/p/course/video/a.m3u8?sign=s",
        {
          cookie: "Cookie: a=b; c=d",
          referer: "Referer: https://app.xet.citv.cn/",
        },
        "u-1",
      ),
    );

    fireEvent.click(await screen.findByRole("button", { name: "下载" }));
    await waitFor(() => expect(mockDownloads.enqueue).toHaveBeenCalled());
    const items = mockDownloads.enqueue.mock.calls[0][1];
    expect(items[0]).toMatchObject({
      url: "https://app.xet.citv.cn/p/course/video/a.m3u8?sign=s",
      title: "第一讲",
      headers: {
        cookie: "Cookie: a=b; c=d",
        referer: "Referer: https://app.xet.citv.cn/",
      },
      userId: "u-1",
    });
  });

  it("hides the Xiaoe advanced options for Bilibili links", () => {
    mockTools.hasBilibiliCookies.mockResolvedValue(true);
    renderDialog();

    fireEvent.change(screen.getByLabelText("视频链接"), {
      target: { value: "https://b23.tv/abc" },
    });

    expect(
      screen.queryByText("高级选项（小鹅通 / 防盗链）"),
    ).not.toBeInTheDocument();
  });

  it("小鹅通课程页链接：自动展开导入步骤，下一步不可点", async () => {
    renderDialog();
    const input = screen.getByLabelText("视频链接");
    // 还没贴链接时只是一行可以点开的提示。
    expect(screen.getByText("小鹅通的课怎么导入？")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "https://appabc.h5.xiaoeknow.com/p/course/video/v_123" } });
    expect(screen.getByRole("status")).toHaveTextContent("不能直接导入");
    expect(screen.getByText(/复制链接地址/)).toBeVisible();
    expect(screen.getByRole("button", { name: "下一步" })).toBeDisabled();
    // 换成 m3u8 直链：指引收起，出现高级选项。
    fireEvent.change(input, { target: { value: "https://encrypt-k-vod.xet.tech/x/v.f230.m3u8?sign=1" } });
    expect(screen.queryByText("小鹅通的课怎么导入？")).not.toBeInTheDocument();
    expect(screen.getByText(/高级选项/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "下一步" })).toBeEnabled();
  });
});
