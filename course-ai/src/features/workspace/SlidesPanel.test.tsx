import "@testing-library/jest-dom/vitest";
import i18n from "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SlidesPanel } from "./SlidesPanel";
import type { SlidesOcrOutcome } from "@/lib/ipc";
import { OnlineLectureContext } from "@/lib/onlineLecture";

const { mockIpc, player, events } = vi.hoisted(() => ({
  events: new Map<string, (event: { payload: unknown }) => void>(),
  mockIpc: {
    slides: {
      list: vi.fn(),
      screenshots: vi.fn(),
      extract: vi.fn(),
      capture: vi.fn(),
      image: vi.fn(),
      cancelExtract: vi.fn(),
      ocr: vi.fn(),
      cancelOcr: vi.fn(),
      deckStatus: vi.fn(),
      importPptx: vi.fn(),
      removeDeck: vi.fn(),
      ensureImages: vi.fn(),
    },
    slideInk: { list: vi.fn(), save: vi.fn() },
    tools: { ocr: vi.fn() },
    export: { handout: vi.fn() },
  },
  player: { currentMs: 0, requestSeek: vi.fn() },
}));

vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
const platform = vi.hoisted(() => ({ mobile: false }));
vi.mock("@/lib/platform", async (original) => ({
  ...(await original<typeof import("@/lib/platform")>()),
  isMobile: () => platform.mobile,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, handler: (event: { payload: unknown }) => void) => {
    events.set(name, handler);
    return Promise.resolve(() => events.delete(name));
  },
}));
vi.mock("@/stores/player", () => {
  const usePlayer = (selector: (s: typeof player) => unknown) => selector(player);
  usePlayer.getState = () => player;
  return { usePlayer };
});

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

function renderPanel(queryClient = createQueryClient()) {
  return render(
    <QueryClientProvider client={queryClient}>
      <SlidesPanel videoId="video-1" />
    </QueryClientProvider>,
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SlidesPanel", () => {
  beforeEach(() => {
    mockIpc.slides.list.mockReset().mockResolvedValue([]);
    mockIpc.slideInk.list.mockReset().mockResolvedValue([]);
    mockIpc.slides.screenshots.mockReset().mockResolvedValue([]);
    mockIpc.slides.extract.mockReset();
    mockIpc.slides.capture.mockReset();
    mockIpc.slides.image.mockReset();
    mockIpc.slides.cancelExtract.mockReset().mockResolvedValue(undefined);
    mockIpc.slides.ocr.mockReset();
    mockIpc.slides.cancelOcr.mockReset().mockResolvedValue(undefined);
    mockIpc.tools.ocr.mockReset();
    mockIpc.slides.deckStatus.mockReset().mockResolvedValue(null);
    mockIpc.slides.importPptx.mockReset();
    mockIpc.slides.removeDeck.mockReset().mockResolvedValue(undefined);
    mockIpc.slides.ensureImages.mockReset();
  });

  /** 从别的设备同步来的两页：有字，图可能还没到。 */
  const syncedSlides = (images: [string, string]) =>
    images.map((image_path, k) => ({
      id: k + 1,
      video_id: "video-1",
      image_path,
      composed_path: null,
      start_ms: k * 60_000,
      end_ms: null,
      page_no: k,
      ocr_text: k === 0 ? "栈是后进先出" : null,
      deck_page: null,
    }));

  it("同步来的课件缺图时自动去取，写到第几页，取到就换上", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }));
    mockIpc.slides.image.mockResolvedValue(new ArrayBuffer(4));
    mockIpc.slides.list.mockResolvedValue(syncedSlides(["", ""]));
    const pending = deferred<unknown>();
    mockIpc.slides.ensureImages.mockReturnValue(pending.promise);
    renderPanel();

    // 图还没到，先摆认出的字；空路径不去读图。
    expect(await screen.findByText("栈是后进先出")).toBeInTheDocument();
    expect(await screen.findByText("正在取课件图…")).toBeInTheDocument();
    expect(mockIpc.slides.image).not.toHaveBeenCalled();
    await waitFor(() => expect(events.has("slide-images:progress")).toBe(true));
    act(() => events.get("slide-images:progress")?.({ payload: { videoId: "别的讲", done: 9, total: 9 } }));
    act(() => events.get("slide-images:progress")?.({ payload: { videoId: "video-1", done: 1, total: 2 } }));
    expect(screen.getByText("正在取课件图 1/2")).toBeInTheDocument();

    mockIpc.slides.list.mockResolvedValue(syncedSlides(["/a/1.jpg", "/a/2.jpg"]));
    await act(async () => {
      pending.resolve({ total: 2, missing: 0, cloud: "downloaded", captureError: null });
      await pending.promise;
    });
    expect(await screen.findByRole("img", { name: "P1" })).toBeInTheDocument();
    expect(screen.queryByText(/取课件图/)).not.toBeInTheDocument();
    expect(mockIpc.slides.ensureImages).toHaveBeenCalledTimes(1);
  });

  it("取不到图时说清楚该去哪台设备上打开上传，出错给重试", async () => {
    mockIpc.slides.list.mockResolvedValue(syncedSlides(["", ""]));
    mockIpc.slides.ensureImages.mockResolvedValueOnce({ total: 2, missing: 2, cloud: "notUploaded", captureError: null });
    const view = renderPanel();
    expect(await screen.findByText(/2 页课件图还不在这台设备上/)).toBeInTheDocument();
    expect(screen.getByText(/上传课件图/)).toBeInTheDocument();
    mockIpc.slides.ensureImages.mockRejectedValueOnce("连不上网盘");
    fireEvent.click(screen.getByRole("button", { name: "再看一次" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("连不上网盘");
    mockIpc.slides.ensureImages.mockResolvedValueOnce({ total: 2, missing: 2, cloud: "notConnected", captureError: null });
    fireEvent.click(screen.getByRole("button", { name: /重试/ }));
    expect(await screen.findByText(/连上同步用的网盘/)).toBeInTheDocument();
    view.unmount();
  });

  it("图都在本机时不去取", async () => {
    mockIpc.slides.image.mockResolvedValue(new ArrayBuffer(4));
    mockIpc.slides.list.mockResolvedValue(syncedSlides(["/a/1.jpg", "/a/2.jpg"]));
    renderPanel();
    expect(await screen.findByText("P2")).toBeInTheDocument();
    expect(mockIpc.slides.ensureImages).not.toHaveBeenCalled();
  });

  it.each([false, true])("在线看的讲次：电脑上能提取课件、截图，手机上不摆（手机：%s）", async (phone) => {
    platform.mobile = phone;
    render(
      <QueryClientProvider client={createQueryClient()}>
        <OnlineLectureContext.Provider value={true}>
          <SlidesPanel videoId="video-1" />
        </OnlineLectureContext.Provider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/这一讲在线看/)).toBeInTheDocument();
    expect(screen.queryAllByRole("button", { name: /提取课件/ })).toHaveLength(phone ? 0 : 1);
    expect(screen.queryAllByRole("button", { name: /截图/ })).toHaveLength(phone ? 0 : 2);
    expect(screen.getByRole("button", { name: /导入 PPT/ })).toBeInTheDocument();
    platform.mobile = false;
  });

  it("shows extraction progress per phase and can stop it", async () => {
    let capturedRequestId = "";
    let report: ((progress: unknown) => void) | undefined;
    mockIpc.slides.extract.mockImplementation(
      (
        _videoId: string,
        _threshold: number | null,
        requestId: string,
        onProgress: (progress: unknown) => void,
      ) => {
        capturedRequestId = requestId;
        report = onProgress;
        return new Promise<number>(() => {}); // 一直挂起，保持提取中
      },
    );
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /提取课件/ }));

    // 采样阶段给百分比（这一段是通读整段视频，最久），截图阶段给 i/n。
    await waitFor(() => expect(report).toBeDefined());
    // 在线看的讲次先从 B 站取画面（字节数）。
    report?.({ phase: "fetch", done: 1_000, total: 4_000 });
    expect(await screen.findByRole("button", { name: /取画面 25%/ })).toBeInTheDocument();
    report?.({ phase: "sample", done: 30, total: 120 });
    expect(await screen.findByRole("button", { name: /采样 25%/ })).toBeInTheDocument();
    report?.({ phase: "capture", done: 3, total: 12 });
    expect(await screen.findByRole("button", { name: /截图 3\/12/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /停止/ }));
    expect(mockIpc.slides.cancelExtract).toHaveBeenCalledWith(capturedRequestId);
  });

  it("falls back to an indeterminate label when the duration is unknown", async () => {
    let report: ((progress: unknown) => void) | undefined;
    mockIpc.slides.extract.mockImplementation(
      (
        _videoId: string,
        _threshold: number | null,
        _requestId: string,
        onProgress: (progress: unknown) => void,
      ) => {
        report = onProgress;
        return new Promise<number>(() => {});
      },
    );
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /提取课件/ }));
    await waitFor(() => expect(report).toBeDefined());
    // total=0 表示拿不到视频时长，不能显示 Infinity% 之类的假进度。
    report?.({ phase: "sample", done: 42, total: 0 });
    expect(await screen.findByRole("button", { name: /采样中…/ })).toBeInTheDocument();
  });

  it("confirms copying the OCR result with transient feedback", async () => {
    mockIpc.tools.ocr.mockResolvedValue("识别出来的文字");
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    try {
      renderPanel();

      fireEvent.click(await screen.findByRole("button", { name: /截图 OCR/ }));
      fireEvent.click(await screen.findByText("识别出来的文字"));

      await waitFor(() => expect(writeText).toHaveBeenCalledWith("识别出来的文字"));
      // 复制成功要有可见反馈，而不是无声无息。
      expect(await screen.findByText("已复制")).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not crash when the clipboard API is unavailable", async () => {
    mockIpc.tools.ocr.mockResolvedValue("识别出来的文字");
    vi.stubGlobal("navigator", { ...navigator, clipboard: undefined });
    try {
      renderPanel();

      fireEvent.click(await screen.findByRole("button", { name: /截图 OCR/ }));
      fireEvent.click(await screen.findByText("识别出来的文字"));

      // 无 clipboard（权限受限等）时静默降级，面板不崩、也不显示假的成功。
      expect(screen.queryByText("已复制")).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows a retryable error instead of an empty state when slide loading fails", async () => {
    mockIpc.slides.list
      .mockRejectedValueOnce(new Error("slide list failed"))
      .mockResolvedValueOnce([]);
    renderPanel();

    expect(await screen.findByRole("alert")).toHaveTextContent("slide list failed");
    expect(screen.queryByText(/还没有课件页/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /重试/ }));

    await waitFor(() => expect(mockIpc.slides.list).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/还没有课件页/)).toBeInTheDocument();
  });

  it("shows a real loading state and withholds the empty state and extraction entry", async () => {
    const loading = deferred<never[]>();
    mockIpc.slides.list.mockReset().mockReturnValue(loading.promise);
    renderPanel();

    expect(await screen.findByRole("status", { name: "加载中…" })).toBeInTheDocument();
    expect(screen.queryByText(/还没有课件页/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /提取课件/ })).not.toBeInTheDocument();

    await act(async () => {
      loading.resolve([]);
      await loading.promise;
    });
    expect(await screen.findByText(/还没有课件页/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /提取课件/ })).toBeInTheDocument();
  });

  it("keeps extraction locked and cancellable after the panel remounts", async () => {
    const extraction = deferred<number>();
    let requestId = "";
    mockIpc.slides.extract.mockImplementation(
      (
        _videoId: string,
        _threshold: number | null,
        nextRequestId: string,
      ) => {
        requestId = nextRequestId;
        return extraction.promise;
      },
    );
    const queryClient = createQueryClient();
    const first = renderPanel(queryClient);

    fireEvent.click(await screen.findByRole("button", { name: /提取课件/ }));
    await waitFor(() => expect(mockIpc.slides.extract).toHaveBeenCalledTimes(1));
    first.unmount();

    renderPanel(queryClient);
    const pending = await screen.findByRole("button", { name: /提取中/ });
    expect(pending).toBeDisabled();
    fireEvent.click(pending);
    expect(mockIpc.slides.extract).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(mockIpc.slides.cancelExtract).toHaveBeenCalledWith(requestId);

    await act(async () => {
      extraction.resolve(1);
      await extraction.promise;
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /提取课件/ })).toBeEnabled());
  });

  it("keeps screenshot capture locked after the panel remounts", async () => {
    const capture = deferred<unknown>();
    mockIpc.slides.capture.mockReturnValue(capture.promise);
    const queryClient = createQueryClient();
    const first = renderPanel(queryClient);

    fireEvent.click(await screen.findByRole("button", { name: "截图" }));
    await waitFor(() => expect(mockIpc.slides.capture).toHaveBeenCalledTimes(1));
    first.unmount();

    renderPanel(queryClient);
    const pending = await screen.findByRole("button", { name: "截图中…" });
    expect(pending).toBeDisabled();
    fireEvent.click(pending);
    expect(mockIpc.slides.capture).toHaveBeenCalledTimes(1);

    await act(async () => {
      capture.resolve({});
      await capture.promise;
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "截图" })).toBeEnabled());
  });

  it("restores a frame OCR failure after remount and retries without a duplicate start", async () => {
    const firstOcr = deferred<string>();
    mockIpc.tools.ocr
      .mockReturnValueOnce(firstOcr.promise)
      .mockResolvedValueOnce("重试后的文字");
    const queryClient = createQueryClient();
    const first = renderPanel(queryClient);

    fireEvent.click(await screen.findByRole("button", { name: "截图 OCR" }));
    await waitFor(() => expect(mockIpc.tools.ocr).toHaveBeenCalledTimes(1));
    first.unmount();

    renderPanel(queryClient);
    const pending = await screen.findByRole("button", { name: "识别中…" });
    expect(pending).toBeDisabled();
    fireEvent.click(pending);
    expect(mockIpc.tools.ocr).toHaveBeenCalledTimes(1);

    await act(async () => {
      firstOcr.reject(new Error("ocr unavailable"));
      await firstOcr.promise.catch(() => undefined);
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("ocr unavailable");

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(mockIpc.tools.ocr).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("重试后的文字")).toBeInTheDocument();
  });

  it("surfaces screenshot failures and allows retry", async () => {
    mockIpc.slides.capture
      .mockRejectedValueOnce(new Error("capture failed"))
      .mockResolvedValueOnce({});
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "截图" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("capture failed");
    fireEvent.click(screen.getByRole("button", { name: /重试/ }));

    await waitFor(() => expect(mockIpc.slides.capture).toHaveBeenCalledTimes(2));
  });
});

describe("SlidesPanel page OCR", () => {
  beforeEach(() => {
    mockIpc.slides.screenshots.mockReset().mockResolvedValue([]);
    mockIpc.slides.image.mockReset().mockResolvedValue(new ArrayBuffer(1));
    mockIpc.slides.ocr.mockReset();
    mockIpc.slides.cancelOcr.mockReset().mockResolvedValue(undefined);
  });

  function outcome(over: Partial<SlidesOcrOutcome> = {}): SlidesOcrOutcome {
    return {
      recognized: 0,
      failed: 0,
      total: 0,
      attempted: 0,
      stoppedEarly: false,
      canceled: false,
      error: null,
      formulas: 0,
      ...over,
    };
  }

  const pages = [
    {
      id: 1,
      video_id: "video-1",
      image_path: "/p1.jpg",
      composed_path: null,
      start_ms: 0,
      end_ms: 1000,
      page_no: 1,
      ocr_text: "贝叶斯定理",
    },
    {
      id: 2,
      video_id: "video-1",
      image_path: "/p2.jpg",
      composed_path: null,
      start_ms: 2000,
      end_ms: 3000,
      page_no: 2,
      ocr_text: null,
    },
  ];

  it("imports a pptx, says how many pages matched and marks matched pages", async () => {
    const deck = {
      fileName: "第三讲.pptx",
      pages: 12,
      matchedPages: 1,
      matchedSlides: 1,
      slidesWaitingOcr: 1,
      totalSlides: 2,
    };
    mockIpc.slides.list.mockReset().mockResolvedValue(pages);
    mockIpc.slides.importPptx.mockImplementation(async () => {
      mockIpc.slides.deckStatus.mockResolvedValue(deck);
      mockIpc.slides.list.mockResolvedValue([{ ...pages[0], deck_page: 3 }, pages[1]]);
      return deck;
    });
    const { container } = renderPanel();
    await screen.findByText("P2");

    const file = new File([new Uint8Array([80, 75, 3, 4])], "第三讲.pptx");
    const input = container.querySelector<HTMLInputElement>('[data-testid="pptx-input"]')!;
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(mockIpc.slides.importPptx).toHaveBeenCalledWith("video-1", file));
    const status = await screen.findByText(/已导入「第三讲.pptx」，共 12 页/);
    expect(status.closest('[role="status"]')).toHaveTextContent(
      "1 页对上了课件页，课件文字已换成 PPT 原文。还有 1 张课件页没认字，认完会自动对上。重新生成笔记后用上。",
    );
    expect(await screen.findByText("· PPT 3")).toBeInTheDocument();

    mockIpc.slides.deckStatus.mockResolvedValue(null);
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    await waitFor(() => expect(mockIpc.slides.removeDeck).toHaveBeenCalledWith("video-1"));
    await waitFor(() => expect(screen.queryByText(/已导入「第三讲.pptx」/)).not.toBeInTheDocument());
  });

  it("shows why a pptx could not be read", async () => {
    mockIpc.slides.importPptx.mockRejectedValue(new Error("读不出这个 PPT：这是老的 .ppt 格式"));
    const { container } = renderPanel();
    const input = container.querySelector<HTMLInputElement>('[data-testid="pptx-input"]')!;
    fireEvent.change(input, { target: { files: [new File(["x"], "old.ppt")] } });
    expect(await screen.findByText(/这是老的 .ppt 格式/)).toBeInTheDocument();
  });

  it("recognizes only the pages that still need it, and can be stopped", async () => {
    mockIpc.slides.list.mockReset().mockResolvedValue(pages);
    let capturedRequestId = "";
    let report: ((progress: unknown) => void) | undefined;
    mockIpc.slides.ocr.mockImplementation(
      (
        _videoId: string,
        requestId: string,
        _force: boolean,
        onProgress: (progress: unknown) => void,
      ) => {
        capturedRequestId = requestId;
        report = onProgress;
        return new Promise(() => {});
      },
    );
    renderPanel();

    // 还有页没认过时按钮说「识别文字」，而不是含糊的「OCR」。
    fireEvent.click(await screen.findByRole("button", { name: /识别文字/ }));
    await waitFor(() => expect(mockIpc.slides.ocr).toHaveBeenCalled());
    expect(mockIpc.slides.ocr.mock.calls[0][2]).toBe(false);

    report?.({ done: 1, total: 2 });
    const stop = await screen.findByRole("button", { name: /识别 1\/2/ });
    fireEvent.click(stop);
    expect(mockIpc.slides.cancelOcr).toHaveBeenCalledWith(capturedRequestId);
  });

  it("re-recognizes every page when shift-clicked", async () => {
    mockIpc.slides.list
      .mockReset()
      .mockResolvedValue(pages.map((page) => ({ ...page, ocr_text: "已认" })));
    mockIpc.slides.ocr.mockResolvedValue(outcome({ recognized: 2, total: 2 }));
    renderPanel();

    // 都认过了：「重认文字」收在「更多」里，按住 Shift 点才整批重来（换了引擎时用）。
    fireEvent.click(await screen.findByRole("button", { name: "更多" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重认文字" }), { shiftKey: true });

    await waitFor(() => expect(mockIpc.slides.ocr).toHaveBeenCalled());
    expect(mockIpc.slides.ocr.mock.calls[0][2]).toBe(true);
    expect(await screen.findByRole("status")).toHaveTextContent("已识别 2 页");
  });

  it("says how many formula pages the AI model re-read", async () => {
    mockIpc.slides.list.mockReset().mockResolvedValue(pages);
    mockIpc.slides.ocr.mockResolvedValue(outcome({ recognized: 2, total: 2, attempted: 2, formulas: 1 }));
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /识别文字/ }));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "已识别 2 页，其中 1 页公式交给大模型重认",
    );
  });

  it("shows an explicit completion message when no usable text is found", async () => {
    mockIpc.slides.list.mockReset().mockResolvedValue(pages);
    mockIpc.slides.ocr.mockResolvedValue(outcome({ total: 2 }));
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /识别文字/ }));

    expect(await screen.findByRole("status")).toHaveTextContent(
      "识别完成，没有识别到可用文字",
    );
  });

  it("部分失败不能报成一句「已识别 N 页」", async () => {
    // 真实场景：云端 OCR 的额度在第 10 页耗尽。前 9 页认出来了，后 90 页全挂——
    // 旧实现只要有一页成功就返回一个页数，界面弹绿色的「已识别 9 页」，
    // 另外 90 页的失败一个字都不提。
    mockIpc.slides.list.mockReset().mockResolvedValue(pages);
    mockIpc.slides.ocr.mockResolvedValue(
      outcome({
        recognized: 9,
        failed: 90,
        total: 99,
        error: "大模型账户余额不足：请充值或更换 API Key 后重试。",
      }),
    );
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /识别文字/ }));

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("已识别 9 页");
    expect(status).toHaveTextContent("90 页失败");
    expect(status).toHaveTextContent("余额不足");
    // 不能是成功那套绿色：有九成的页没认成。
    expect(status.className).not.toContain("status-ok");
  });

  it("按下停止说的是「已停止」，不是「识别完成」", async () => {
    mockIpc.slides.list.mockReset().mockResolvedValue(pages);
    mockIpc.slides.ocr.mockResolvedValue(
      outcome({ recognized: 4, total: 40, canceled: true }),
    );
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /识别文字/ }));

    expect(await screen.findByRole("status")).toHaveTextContent("已停止，已识别 4 页");
  });

  it("提前停止时说清未尝试页数", async () => {
    mockIpc.slides.list.mockReset().mockResolvedValue(pages);
    mockIpc.slides.ocr.mockResolvedValue(
      outcome({
        recognized: 9,
        failed: 3,
        attempted: 12,
        total: 99,
        stoppedEarly: true,
        error: "余额不足",
      }),
    );
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /识别文字/ }));

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("已尝试 12/99 页");
    expect(status).toHaveTextContent("剩余 87 页未尝试");
    expect(status).toHaveTextContent("余额不足");
  });

  it("认过但没认出文字的页不再算进「还没认」", async () => {
    // 认过、判为乱码的页记的是空串。按「有没有文字」来数的话，一张纯图页会让按钮
    // 永远停在「识别文字」，每次重跑都把它再认一遍——云端 OCR 就是重复付费。
    mockIpc.slides.list
      .mockReset()
      .mockResolvedValue([
        { ...pages[0], ocr_text: "贝叶斯定理" },
        { ...pages[1], ocr_text: "" },
      ]);
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "更多" }));
    expect(screen.getByRole("menuitem", { name: "重认文字" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /识别文字/ })).not.toBeInTheDocument();
  });

  it("surfaces batch OCR failures instead of silently returning to idle", async () => {
    mockIpc.slides.list.mockReset().mockResolvedValue(pages);
    mockIpc.slides.ocr.mockRejectedValue(
      new Error("课件 OCR 无法执行：阿里云 OCR 鉴权失败"),
    );
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: /识别文字/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent("阿里云 OCR 鉴权失败");
  });

  it("keeps page OCR pending across remount and preserves the eventual result", async () => {
    mockIpc.slides.list.mockReset().mockResolvedValue(pages);
    const recognition = deferred<SlidesOcrOutcome>();
    let requestId = "";
    mockIpc.slides.ocr.mockImplementation(
      (
        _videoId: string,
        nextRequestId: string,
      ) => {
        requestId = nextRequestId;
        return recognition.promise;
      },
    );
    const queryClient = createQueryClient();
    const first = renderPanel(queryClient);

    fireEvent.click(await screen.findByRole("button", { name: /识别文字/ }));
    await waitFor(() => expect(mockIpc.slides.ocr).toHaveBeenCalledTimes(1));
    first.unmount();

    renderPanel(queryClient);
    const stop = await screen.findByRole("button", { name: "识别中…" });
    expect(screen.queryByRole("button", { name: /^识别文字$/ })).not.toBeInTheDocument();
    fireEvent.click(stop);
    expect(mockIpc.slides.cancelOcr).toHaveBeenCalledWith(requestId);
    expect(mockIpc.slides.ocr).toHaveBeenCalledTimes(1);

    await act(async () => {
      recognition.resolve(outcome({ recognized: 1, total: 2 }));
      await recognition.promise;
    });
    expect(await screen.findByRole("status")).toHaveTextContent("已识别 1 页");
  });

  it("hides the button when there are no slides to recognize", async () => {
    mockIpc.slides.list.mockReset().mockResolvedValue([]);
    renderPanel();

    await waitFor(() => expect(mockIpc.slides.list).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /识别文字/ })).not.toBeInTheDocument();
  });

  it("lets the toolbar wrap so the main action survives a narrow panel", async () => {
    // 学习面板可以被拖得很窄。这一行原来单行不换行，一窄就把最右边的
    // 「提取课件」挤出可视区——而那是本面板唯一的主操作。jsdom 量不了布局，
    // 这里守的是那条机制：标题行和按钮组都允许换行。
    renderPanel();

    // 主操作在空状态正中，工具条里剩下的几样折行，不把谁挤出面板。
    const main = await screen.findByRole("button", { name: /提取课件/ });
    expect(main.closest(".ca-empty-state-action")).not.toBeNull();
    const group = screen.getByRole("button", { name: "截图" }).parentElement as HTMLElement;
    expect(group.className).toContain("flex-wrap");
    expect((group.parentElement as HTMLElement).className).toContain("flex-wrap");
  });
});

describe("SlidesPanel toolbar with slides", () => {
  const page = {
    id: 1,
    video_id: "video-1",
    image_path: "/p1.jpg",
    composed_path: null,
    start_ms: 0,
    end_ms: 1000,
    page_no: 0,
    ocr_text: null,
    deck_page: null,
  };

  it("keeps one-off actions in the menu and shows them while they run", async () => {
    mockIpc.slides.list.mockReset().mockResolvedValue([page]);
    mockIpc.slides.extract.mockReset().mockReturnValue(new Promise(() => {}));
    renderPanel();

    expect(await screen.findByText("1 页")).toBeInTheDocument();
    // 还有页没认过：「识别文字」留在外面，「重认文字」不出现。
    expect(screen.getByRole("button", { name: "识别文字" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /重新提取|导入 PPT|截图 OCR/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "截图 OCR",
      "导入 PPT",
      "重新提取",
    ]);

    // 选了「重新提取」：菜单收起，进度和「停止」露到工具条上，菜单里那一项不能再点。
    fireEvent.click(screen.getByRole("menuitem", { name: "重新提取" }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "停止" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /提取中/ })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    expect(screen.getByRole("menuitem", { name: "重新提取" })).toBeDisabled();
  });
});

describe("SlidesPanel handout", () => {
  const page = {
    id: 1,
    video_id: "video-1",
    image_path: "/p1.jpg",
    composed_path: null,
    start_ms: 0,
    end_ms: 1000,
    page_no: 1,
    ocr_text: null,
  };

  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    mockIpc.slides.list.mockReset().mockResolvedValue([page]);
    mockIpc.slides.screenshots.mockReset().mockResolvedValue([]);
    mockIpc.slides.image.mockReset().mockResolvedValue(new ArrayBuffer(1));
    mockIpc.export.handout.mockReset();
  });

  it("exports the handout with AI points and opens it on desktop", async () => {
    mockIpc.export.handout.mockResolvedValue("/exports/video-1/handout.html");
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "讲义" }));

    await waitFor(() =>
      expect(mockIpc.export.handout).toHaveBeenCalledWith("video-1", {
        useAi: true,
        english: false,
        open: true,
        ink: [],
      }),
    );
  });

  it("写过字时先问要不要带上手写：带上就把笔迹算成轮廓交过去", async () => {
    mockIpc.export.handout.mockResolvedValue("/exports/video-1/handout.html");
    mockIpc.slideInk.list.mockResolvedValue([
      {
        id: "i1",
        video_id: "video-1",
        anchor: "slide",
        at_ms: 500,
        frame_hash: "",
        strokes: [{ id: "s1", tool: "pen", color: "red", size: 2, pts: [4000, 4000, 128, 8000, 8000, 128] }],
      },
    ]);
    // jsdom 不解码图片：给个 1600×900。
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:p1", revokeObjectURL: () => {} }));
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(1600);
    vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(900);
    HTMLImageElement.prototype.decode = () => Promise.resolve();
    renderPanel();

    const button = await screen.findByRole("button", { name: "讲义" });
    await waitFor(() => expect(button).toHaveAttribute("aria-haspopup", "menu"));
    fireEvent.click(button);
    expect(mockIpc.export.handout).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("menuitem", { name: "带上我的手写" }));
    await waitFor(() => expect(mockIpc.export.handout).toHaveBeenCalledTimes(1));
    const [, options] = mockIpc.export.handout.mock.calls[0];
    expect(options.ink).toEqual([
      { slide_id: 1, view: [0, 0, 1000, 562.5], paths: [{ fill: expect.any(String), d: expect.stringMatching(/^M/) }] },
    ]);

    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("menuitem", { name: "只要课件" }));
    await waitFor(() => expect(mockIpc.export.handout).toHaveBeenCalledTimes(2));
    expect(mockIpc.export.handout.mock.calls[1][1].ink).toEqual([]);
    Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
  });

  it("shows a retryable error when the export fails", async () => {
    mockIpc.export.handout.mockRejectedValue(new Error("no slides to export"));
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "讲义" }));

    expect(await screen.findByText(/no slides to export/)).toBeInTheDocument();
  });

  it("keeps the handout busy after switching away and back, and finishes normally", async () => {
    // 讲义要等大模型逐页写讲解：生成途中切到别的界面再回来，按钮不能变回可点、
    // 「生成讲义中…」也不能消失——任务还在后台跑，再点一次就重复生成、重复计费。
    const handout = deferred<string>();
    mockIpc.export.handout.mockReturnValue(handout.promise);
    const queryClient = createQueryClient();
    const first = renderPanel(queryClient);

    fireEvent.click(await screen.findByRole("button", { name: "讲义" }));
    await waitFor(() => expect(mockIpc.export.handout).toHaveBeenCalledTimes(1));
    first.unmount();

    renderPanel(queryClient);
    const busy = await screen.findByRole("button", { name: "生成讲义中…" });
    expect(busy).toBeDisabled();
    fireEvent.click(busy);
    expect(mockIpc.export.handout).toHaveBeenCalledTimes(1);

    await act(async () => {
      handout.resolve("/exports/video-1/handout.html");
      await handout.promise;
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "讲义" })).toBeEnabled());
  });

  it("keeps a handout failure visible after switching away and back", async () => {
    const handout = deferred<string>();
    mockIpc.export.handout.mockReturnValue(handout.promise);
    const queryClient = createQueryClient();
    const first = renderPanel(queryClient);

    fireEvent.click(await screen.findByRole("button", { name: "讲义" }));
    await waitFor(() => expect(mockIpc.export.handout).toHaveBeenCalledTimes(1));
    first.unmount();
    await act(async () => {
      handout.reject(new Error("model quota exhausted"));
      await handout.promise.catch(() => {});
    });

    renderPanel(queryClient);
    expect(await screen.findByText(/model quota exhausted/)).toBeInTheDocument();
  });

  it("hides the handout button until there are slides", async () => {
    mockIpc.slides.list.mockResolvedValue([]);
    renderPanel();
    await waitFor(() => expect(mockIpc.slides.list).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "讲义" })).not.toBeInTheDocument();
  });
});
