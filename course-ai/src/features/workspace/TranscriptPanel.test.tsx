import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlaybackTools } from "@/stores/playbackTools";
import { notesCoordinator } from "@/lib/notesCoordinator";
import { TranscriptPanel } from "./TranscriptPanel";
import { useInlineAsk } from "@/stores/inlineAsk";
import { usePlayer } from "@/stores/player";
import { useCaptionPrefs } from "@/stores/captionPrefs";
import type { SubtitleMissing, TranscriptSegment } from "@/lib/types";
import type { TranslateProgress } from "@/lib/ipc";
import { OnlineLectureContext } from "@/lib/onlineLecture";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    transcripts: {
      list: vi.fn(),
      update: vi.fn(),
      importSubtitle: vi.fn(),
      readHardSubtitles: vi.fn(),
      cancelHardSubtitles: vi.fn(async () => {}),
      resegment: vi.fn(),
    },
    obsidian: {
      getConfig: vi.fn(async () => ({ enabled: false, write_enabled: true })),
      saveClip: vi.fn(),
    },
    export: {
      subtitles: vi.fn(),
    },
    srs: {
      addCard: vi.fn(),
    },
    translation: {
      list: vi.fn(),
      run: vi.fn(),
      cancel: vi.fn(),
      glossary: vi.fn(),
      saveGlossary: vi.fn(),
    },
    videos: {
      dismissSubtitleMissing: vi.fn(),
    },
    pipeline: { process: vi.fn() },
  },
}));

vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

function makeSegments(count: number): TranscriptSegment[] {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    video_id: "video-1",
    segment_idx: i,
    start_ms: (i + 1) * 1_000,
    end_ms: (i + 1) * 1_000 + 900,
    text: `第 ${i + 1} 句文稿内容`,
  }));
}

// 原生滚动列表：直接渲染即可（不再需要虚拟列表的视口/行高注入）。
function renderTranscriptPanel(
  instanceKey = "one",
  subtitleMissing: SubtitleMissing | null = null,
  online = false,
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  const ui = (videoId: string) => (
    <QueryClientProvider client={queryClient}>
      <div data-theme="light">
        <OnlineLectureContext.Provider value={online}>
          <TranscriptPanel key={instanceKey} videoId={videoId} subtitleMissing={subtitleMissing} />
        </OnlineLectureContext.Provider>
      </div>
    </QueryClientProvider>
  );
  const view = render(ui("video-1"));
  // 模拟 TabsPanel 保活下的换视频：同一实例仅 prop 变化，不重挂。
  const switchVideo = (videoId: string) => view.rerender(ui(videoId));
  return { ...view, switchVideo };
}

describe("TranscriptPanel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    localStorage.clear();
    mockIpc.transcripts.list.mockReset();
    mockIpc.transcripts.update.mockReset();
    mockIpc.export.subtitles.mockReset();
    mockIpc.transcripts.importSubtitle.mockReset();
    mockIpc.transcripts.list.mockResolvedValue(makeSegments(60));
    mockIpc.srs.addCard.mockReset().mockResolvedValue("m:1");
    mockIpc.translation.list.mockReset().mockResolvedValue([]);
    mockIpc.translation.run.mockReset();
    mockIpc.translation.cancel.mockReset().mockResolvedValue(undefined);
    mockIpc.translation.glossary.mockReset().mockResolvedValue({ courseId: "c", lang: "en", terms: [] });
    mockIpc.translation.saveGlossary.mockReset();
    useCaptionPrefs.setState({ mode: "original", lang: "zh" });
    useInlineAsk.setState({ pending: null });
    usePlayer.setState({
      videoId: null,
      currentMs: 0,
      durationMs: 0,
      seekRequest: null,
      pendingSeek: null,
    });
  });

  it("shows a skeleton while the transcript is loading", () => {
    mockIpc.transcripts.list.mockReturnValue(new Promise(() => {}));

    renderTranscriptPanel("loading");

    expect(screen.getByRole("status", { name: "正在加载文稿" })).toBeInTheDocument();
    expect(screen.queryByText(/尚无文稿/)).not.toBeInTheDocument();
  });

  it("下载时没拿到字幕：顶上说明文稿是语音识别生成的，点「知道了」后不再显示", async () => {
    mockIpc.transcripts.list.mockResolvedValue(makeSegments(2));
    mockIpc.videos.dismissSubtitleMissing.mockResolvedValue(undefined);
    renderTranscriptPanel("missing", "rateLimited");

    const note = await screen.findByRole("note");
    expect(note).toHaveTextContent("一直被网站限流");
    expect(note).toHaveTextContent("语音识别");
    fireEvent.click(within(note).getByRole("button", { name: "知道了" }));

    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    expect(mockIpc.videos.dismissSubtitleMissing).toHaveBeenCalledWith("video-1");
  });

  it("还没生成文稿时，空状态直接说明没拿到字幕", async () => {
    mockIpc.transcripts.list.mockResolvedValue([]);
    renderTranscriptPanel("missing-empty", "failed");

    expect(await screen.findByText(/字幕没下成/)).toBeInTheDocument();
  });

  it("shows transcript load errors and retries them", async () => {
    mockIpc.transcripts.list
      .mockRejectedValueOnce(new Error("transcript load failed"))
      .mockResolvedValueOnce(makeSegments(1));
    renderTranscriptPanel("load-error");

    expect(await screen.findByRole("alert")).toHaveTextContent("transcript load failed");
    fireEvent.click(screen.getByRole("button", { name: /重试/ }));

    expect(await screen.findByText("第 1 句文稿内容")).toBeInTheDocument();
    expect(mockIpc.transcripts.list).toHaveBeenCalledTimes(2);
  });

  it("没有译文时导出菜单只有原文的四种", async () => {
    mockIpc.transcripts.list.mockResolvedValue(makeSegments(2));
    renderTranscriptPanel("plain-export");

    fireEvent.click(await screen.findByRole("button", { name: "导出" }));
    expect(screen.getAllByRole("menuitem")).toHaveLength(4);
    expect(screen.queryByRole("menuitem", { name: /双语/ })).not.toBeInTheDocument();
  });

  it("有译文时导出菜单多出双语字幕和双语文稿，导出时带上译文语言", async () => {
    mockIpc.transcripts.list.mockResolvedValue(makeSegments(2));
    mockIpc.translation.list.mockResolvedValue([{ segment_idx: 0, text: "Sentence one" }]);
    mockIpc.export.subtitles.mockResolvedValue("/exports/video-1/subtitles.bilingual-en.srt");
    renderTranscriptPanel("bilingual-export");

    fireEvent.click(await screen.findByRole("button", { name: "导出" }));
    const bilingual = await screen.findByRole("menuitem", { name: "双语 SRT 字幕（原文 + English）" });
    expect(screen.getAllByRole("menuitem")).toHaveLength(7);
    expect(screen.getByRole("menuitem", { name: /双语文稿 Markdown/ })).toBeInTheDocument();
    fireEvent.click(bilingual);

    await waitFor(() =>
      expect(mockIpc.export.subtitles).toHaveBeenCalledWith("video-1", "srt", "en"),
    );
  });

  it("shows a distinct empty state after an empty transcript loads", async () => {
    mockIpc.transcripts.list.mockResolvedValue([]);

    renderTranscriptPanel("empty");

    expect(await screen.findByText(/尚无文稿/)).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "正在加载文稿" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("没有文稿时，空状态里可以直接导入字幕文件", async () => {
    mockIpc.transcripts.list.mockResolvedValueOnce([]).mockResolvedValue(makeSegments(2));
    mockIpc.transcripts.importSubtitle.mockResolvedValue(2);
    renderTranscriptPanel("import-empty");

    const input = await screen.findByTestId("subtitle-file-input");
    const click = vi.spyOn(input, "click");
    fireEvent.click(await screen.findByRole("button", { name: "导入字幕" }));
    // 还没有文稿：不用确认，直接选文件。
    expect(click).toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    const file = new File(["1\n00:00:01,000 --> 00:00:02,000\n第一句\n"], "lecture.srt");
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() =>
      expect(mockIpc.transcripts.importSubtitle).toHaveBeenCalledWith("video-1", file),
    );
    expect(await screen.findByText("第 1 句文稿内容")).toBeInTheDocument();
    expect(await screen.findByText("已导入 2 句字幕")).toBeInTheDocument();
  });

  it("在线看的讲次没有文稿时：给「取 B 站字幕」和导入字幕，不给从画面读", async () => {
    mockIpc.transcripts.list.mockResolvedValue([]);
    mockIpc.pipeline.process.mockRejectedValueOnce(new Error("B 站登录后才给这个视频的字幕"));
    renderTranscriptPanel("online-empty", null, true);

    fireEvent.click(await screen.findByRole("button", { name: "取 B 站字幕" }));
    await waitFor(() => expect(mockIpc.pipeline.process).toHaveBeenCalledWith("video-1"));
    expect(await screen.findByRole("alert")).toHaveTextContent("登录后才给");
    expect(screen.getByRole("button", { name: "导入字幕" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "从画面读字幕" })).not.toBeInTheDocument();
    expect(screen.getByTestId("subtitle-file-input")).toHaveAttribute("accept", expect.stringContaining(".json"));
  });

  it("已有文稿时导入字幕先确认会替换；导入失败原地说明并保留文稿", async () => {
    mockIpc.transcripts.list.mockResolvedValue(makeSegments(2));
    mockIpc.transcripts.importSubtitle.mockRejectedValue(
      new Error("没有读出带时间轴的字幕：目前支持 SRT 和 VTT 格式"),
    );
    renderTranscriptPanel("import-replace");

    await screen.findByText("第 1 句文稿内容");
    const input = screen.getByTestId("subtitle-file-input");
    const click = vi.spyOn(input, "click");
    // 桌面上工具条的导入是个小菜单：导入字幕文件 / 从画面读字幕。
    fireEvent.click(screen.getByRole("button", { name: "导入字幕" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "导入字幕文件…" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("替换现在的文稿");
    expect(click).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "选择字幕文件" }));
    expect(click).toHaveBeenCalled();

    fireEvent.change(input, { target: { files: [new File(["笔记"], "notes.txt")] } });
    expect(await screen.findByRole("alert")).toHaveTextContent("SRT 和 VTT");
    expect(screen.getByText("第 1 句文稿内容")).toBeInTheDocument();
  });

  it("从画面读字幕：先确认替换，读的时候报进度、能停，读完换上新文稿", async () => {
    mockIpc.transcripts.list.mockResolvedValue(makeSegments(2));
    let report: ((progress: { phase: string; done: number; total: number }) => void) | undefined;
    let finish: ((count: number) => void) | undefined;
    mockIpc.transcripts.readHardSubtitles.mockImplementation(
      (_videoId: string, onProgress: typeof report) =>
        new Promise<number>((resolve) => {
          report = onProgress;
          finish = resolve;
        }),
    );
    renderTranscriptPanel("read-screen");

    await screen.findByText("第 1 句文稿内容");
    fireEvent.click(screen.getByRole("button", { name: "导入字幕" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "从画面读字幕" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("用画面里的字幕替换文稿？");
    expect(mockIpc.transcripts.readHardSubtitles).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "开始读" }));

    await waitFor(() => expect(mockIpc.transcripts.readHardSubtitles).toHaveBeenCalled());
    expect(mockIpc.transcripts.readHardSubtitles.mock.calls[0][0]).toBe("video-1");
    const strip = await screen.findByText(/正在从画面读字幕/);
    expect(strip).toHaveTextContent("准备中");
    act(() => report?.({ phase: "scan", done: 420, total: 1000 }));
    expect(strip).toHaveTextContent("扫描画面 42%");
    act(() => report?.({ phase: "read", done: 12, total: 80 }));
    expect(strip).toHaveTextContent("认字 12 / 80 句");
    expect(screen.getByRole("button", { name: "导入字幕" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(mockIpc.transcripts.cancelHardSubtitles).toHaveBeenCalledWith("video-1");

    mockIpc.transcripts.list.mockResolvedValue(makeSegments(3));
    await act(async () => finish?.(3));
    expect(await screen.findByText("已从画面读出 3 句字幕")).toBeInTheDocument();
    expect(await screen.findByText("第 3 句文稿内容")).toBeInTheDocument();
    expect(screen.queryByText(/正在从画面读字幕/)).not.toBeInTheDocument();
  });

  it("按意思重新断句：先确认，断的时候报状态，断完说几行变几行并换上新文稿", async () => {
    mockIpc.transcripts.list.mockResolvedValue(makeSegments(3));
    let finish: ((outcome: { kind: "applied"; before: number; after: number }) => void) | undefined;
    mockIpc.transcripts.resegment.mockImplementation(
      () => new Promise((resolve) => (finish = resolve)),
    );
    renderTranscriptPanel("resegment");

    await screen.findByText("第 1 句文稿内容");
    fireEvent.click(screen.getByRole("button", { name: "导入字幕" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "按意思重新断句" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("字一个不改");
    expect(mockIpc.transcripts.resegment).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "开始断句" }));

    expect(await screen.findByText("正在按意思重新断句…")).toBeInTheDocument();
    expect(mockIpc.transcripts.resegment).toHaveBeenCalledWith("video-1");
    mockIpc.transcripts.list.mockResolvedValue([
      { ...makeSegments(1)[0], text: "合成一句的文稿", end_ms: 3_900 },
    ]);
    await act(async () => finish?.({ kind: "applied", before: 3, after: 1 }));
    expect(await screen.findByText("重新断好了：3 行 → 1 行")).toBeInTheDocument();
    expect(await screen.findByText("合成一句的文稿")).toBeInTheDocument();
    expect(screen.queryByText("正在按意思重新断句…")).not.toBeInTheDocument();
  });

  it("按意思断句失败时原地说明，文稿不动", async () => {
    mockIpc.transcripts.list.mockResolvedValue(makeSegments(2));
    mockIpc.transcripts.resegment.mockRejectedValue(
      new Error("文稿在断句期间改过了，已保留改动，需要的话再点一次「按意思重新断句」"),
    );
    renderTranscriptPanel("resegment-fail");

    await screen.findByText("第 1 句文稿内容");
    fireEvent.click(screen.getByRole("button", { name: "导入字幕" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "按意思重新断句" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "开始断句" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("文稿在断句期间改过了");
    expect(screen.getByText("第 2 句文稿内容")).toBeInTheDocument();
  });

  it("没有文稿时空状态也能从画面读字幕；按了停止就不报错", async () => {
    mockIpc.transcripts.list.mockResolvedValue([]);
    let fail: ((error: Error) => void) | undefined;
    mockIpc.transcripts.readHardSubtitles.mockImplementation(
      () =>
        new Promise<number>((_resolve, reject) => {
          fail = reject;
        }),
    );
    renderTranscriptPanel("read-screen-empty");

    fireEvent.click(await screen.findByRole("button", { name: "从画面读字幕" }));
    // 还没有文稿：不用确认，直接开始。
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await screen.findByText(/正在从画面读字幕/);
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    await act(async () => fail?.(new Error("已停止")));
    await waitFor(() => expect(screen.queryByText(/正在从画面读字幕/)).not.toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("从画面没读出字幕时原地说明原因，可以重试", async () => {
    mockIpc.transcripts.list.mockResolvedValue([]);
    mockIpc.transcripts.readHardSubtitles.mockRejectedValue(
      new Error("没在画面下方找到字幕：目前只认居中的、浅色带深色描边的字幕"),
    );
    renderTranscriptPanel("read-screen-none");

    fireEvent.click(await screen.findByRole("button", { name: "从画面读字幕" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("没在画面下方找到字幕");
  });

  it("划选后「摘到笔记」：作为引用追加到笔记末尾，带上所在句的时间戳", async () => {
    const append = vi
      .spyOn(notesCoordinator, "appendAnswer")
      .mockResolvedValue({ contentJson: "{}", appended: true });
    renderTranscriptPanel("quote-to-notes");
    const textEl = await screen.findByText("第 1 句文稿内容");
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      anchorNode: textEl.firstChild ?? textEl,
      toString: () => "第 1 句\n文稿内容",
      getRangeAt: () => ({ getBoundingClientRect: () => ({ left: 100, width: 40, top: 200 }) }),
      removeAllRanges: () => {},
    } as unknown as Selection);

    fireEvent.mouseUp(screen.getByLabelText("文稿内容滚动区"));
    fireEvent.click(await screen.findByRole("button", { name: "摘到笔记" }));

    // 跨行选区合成一行；第 1 行 start_ms = 1000。
    await waitFor(() =>
      expect(append).toHaveBeenCalledWith("video-1", "> 第 1 句 文稿内容 [00:01]"),
    );
    expect(await screen.findByRole("status")).toHaveTextContent("已摘到笔记");
    append.mockRestore();
  });

  it("开了 Obsidian 写入时，划选可以「存到 Obsidian」，带上所在句的时间", async () => {
    mockIpc.obsidian.getConfig.mockResolvedValue({ enabled: true, write_enabled: true });
    mockIpc.obsidian.saveClip.mockResolvedValue({ path: "CoursePilot/c/v.md", created: false, images_dropped: false });
    renderTranscriptPanel("obsidian-clip");
    const textEl = await screen.findByText("第 1 句文稿内容");
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      anchorNode: textEl.firstChild ?? textEl,
      toString: () => "第 1 句文稿内容",
      getRangeAt: () => ({ getBoundingClientRect: () => ({ left: 100, width: 40, top: 200 }) }),
      removeAllRanges: () => {},
    } as unknown as Selection);
    fireEvent.mouseUp(screen.getByLabelText("文稿内容滚动区"));
    fireEvent.click(await screen.findByRole("button", { name: "存到 Obsidian" }));
    await waitFor(() =>
      expect(mockIpc.obsidian.saveClip).toHaveBeenCalledWith("video-1", "第 1 句文稿内容", 1000),
    );
    expect(await screen.findByRole("status")).toHaveTextContent("已存进 Obsidian《CoursePilot/c/v.md》的摘录");
    mockIpc.obsidian.getConfig.mockResolvedValue({ enabled: false, write_enabled: true });
  });

  it("划选跨两句时「复读这段」从第一句开头循环到最后一句结尾", async () => {
    usePlaybackTools.setState({ loop: null, kick: 0 });
    renderTranscriptPanel("loop-selection");
    const first = await screen.findByText("第 1 句文稿内容");
    const second = await screen.findByText("第 2 句文稿内容");
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      anchorNode: second.firstChild ?? second,
      focusNode: first.firstChild ?? first,
      toString: () => "第 1 句文稿内容 第 2 句",
      getRangeAt: () => ({ getBoundingClientRect: () => ({ left: 100, width: 40, top: 200 }) }),
      removeAllRanges: () => {},
    } as unknown as Selection);

    fireEvent.mouseUp(screen.getByLabelText("文稿内容滚动区"));
    fireEvent.click(await screen.findByRole("button", { name: "复读这段" }));
    const state = usePlaybackTools.getState();
    expect(state.kick).toBe(1);
    expect(state.loop).toMatchObject({ videoId: "video-1", startMs: 1000 });
    expect(state.loop!.endMs).toBe(2900);
  });

  it("offers 问 AI on a selection and dispatches the text with its timestamp", async () => {
    renderTranscriptPanel("inline-ask");
    const textEl = await screen.findByText("第 1 句文稿内容");

    // jsdom 选区支持有限：直接 stub getSelection 返回一个落在第 1 行的非折叠选区。
    const fakeSelection = {
      isCollapsed: false,
      anchorNode: textEl.firstChild ?? textEl,
      toString: () => "第 1 句文稿内容",
      getRangeAt: () => ({
        getBoundingClientRect: () => ({ left: 100, width: 40, top: 200 }),
      }),
      removeAllRanges: () => {},
    };
    vi.spyOn(window, "getSelection").mockReturnValue(
      fakeSelection as unknown as Selection,
    );

    fireEvent.mouseUp(screen.getByLabelText("文稿内容滚动区"));
    fireEvent.click(await screen.findByRole("button", { name: "问 AI" }));

    // 第 1 行 start_ms = 1000。
    expect(useInlineAsk.getState().pending).toEqual({
      text: "第 1 句文稿内容",
      startMs: 1000,
    });
  });

  it("closes the selection action layer on Escape and restores focus to the transcript", async () => {
    renderTranscriptPanel("selection-back");
    const textEl = await screen.findByText("第 1 句文稿内容");
    const removeAllRanges = vi.fn();
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      anchorNode: textEl.firstChild ?? textEl,
      toString: () => "文稿",
      getRangeAt: () => ({
        getBoundingClientRect: () => ({ left: 100, width: 20, top: 200 }),
      }),
      removeAllRanges,
    } as unknown as Selection);

    const scroller = screen.getByLabelText("文稿内容滚动区");
    fireEvent.mouseUp(scroller);
    const action = await screen.findByRole("button", { name: "问 AI" });
    const layer = action.closest<HTMLElement>("[data-system-back-layer]");
    expect(layer).not.toBeNull();
    expect(action).toHaveFocus();

    const escape = createEvent.keyDown(action, { key: "Escape", cancelable: true });
    fireEvent(action, escape);

    expect(escape.defaultPrevented).toBe(true);
    expect(screen.queryByRole("button", { name: "问 AI" })).not.toBeInTheDocument();
    expect(removeAllRanges).toHaveBeenCalledOnce();
    await waitFor(() => expect(scroller).toHaveFocus());
  });

  it("makes a cloze card from a selected term within a sentence", async () => {
    renderTranscriptPanel("cloze");
    const textEl = await screen.findByText("第 1 句文稿内容");

    // 选中句中的「文稿」两字（落在第 1 行）。
    const fakeSelection = {
      isCollapsed: false,
      anchorNode: textEl.firstChild ?? textEl,
      toString: () => "文稿",
      getRangeAt: () => ({
        getBoundingClientRect: () => ({ left: 100, width: 20, top: 200 }),
      }),
      removeAllRanges: () => {},
    };
    vi.spyOn(window, "getSelection").mockReturnValue(
      fakeSelection as unknown as Selection,
    );

    fireEvent.mouseUp(screen.getByLabelText("文稿内容滚动区"));
    fireEvent.click(await screen.findByRole("button", { name: "挖空成卡" }));

    // 所在句挖空、所选词作答案、带该句时间戳（1000）。
    await waitFor(() =>
      expect(mockIpc.srs.addCard).toHaveBeenCalledWith(
        "video-1",
        "cloze",
        "第 1 句＿＿＿＿内容",
        "文稿",
        1000,
      ),
    );
    expect(await screen.findByText("已加入每日复习")).toBeInTheDocument();
  });

  it("puts segment timestamps in their own mono column (styled by tokens in design.css)", async () => {
    renderTranscriptPanel();

    expect(await screen.findByText("00:01")).toHaveClass("ca-tr-time");
  });

  it("keeps the edit button reachable on touch with a transparent surface", async () => {
    renderTranscriptPanel();
    await screen.findByText("00:01");

    // 触屏没有 hover：.ca-transcript-edit 在 pointer:coarse 下只在当前句（data-active）上露出来。
    const editButtons = screen.getAllByRole("button", { name: "编辑这句文稿" });
    expect(editButtons[0]).toHaveClass(
      "ca-transcript-edit",
      "border-transparent",
      "bg-transparent",
      "shadow-none",
      "hover:bg-transparent",
      "focus-visible:opacity-100",
    );
  });

  it("marks only the current sentence so touch screens show just one edit button", async () => {
    renderTranscriptPanel();
    await screen.findByText("00:01");
    const scroller = screen.getByLabelText("文稿内容滚动区");

    act(() => usePlayer.getState().setCurrentMs(21_500));

    await waitFor(() => expect(scroller.querySelectorAll("[data-active]")).toHaveLength(1));
    const active = scroller.querySelector<HTMLElement>("[data-active]")!;
    expect(active.getAttribute("data-row")).toBe("20");
    // 当前句里的纠错按钮就是这一句的，触屏上只露这一支。
    expect(active.querySelector(".ca-transcript-edit")).not.toBeNull();
  });

  it("recenters every active sentence even while it is fully visible", async () => {
    renderTranscriptPanel();
    await screen.findByText("00:01");

    const scroller = screen.getByLabelText("文稿内容滚动区");
    const row = scroller.querySelector<HTMLElement>('[data-row="20"]');
    expect(row).not.toBeNull();

    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      value: 400,
    });
    Object.defineProperty(row, "clientHeight", {
      configurable: true,
      value: 30,
    });
    scroller.scrollTop = 120;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({
      top: 100,
      bottom: 500,
    } as DOMRect);
    vi.spyOn(row as HTMLElement, "getBoundingClientRect").mockReturnValue({
      top: 300,
      bottom: 330,
    } as DOMRect);
    const scrollTo = vi.fn();
    Object.defineProperty(scroller, "scrollTo", {
      configurable: true,
      value: scrollTo,
    });

    // 第 21 句仍完整位于 100-500 的视区内，也应在换句时回到中线。
    act(() => usePlayer.getState().setCurrentMs(21_500));

    await waitFor(() =>
      expect(scrollTo).toHaveBeenCalledWith({ top: 135, behavior: "smooth" }),
    );
  });

  it("触屏滑过文稿（只有 pointercancel、没有 pointerup）后，跟随播放照常居中", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    renderTranscriptPanel("touch-scroll");
    await screen.findByText("00:01");

    const scroller = screen.getByLabelText("文稿内容滚动区");
    const row = scroller.querySelector<HTMLElement>('[data-row="20"]');
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(row, "clientHeight", { configurable: true, value: 30 });
    scroller.scrollTop = 120;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({ top: 100, bottom: 500 } as DOMRect);
    vi.spyOn(row as HTMLElement, "getBoundingClientRect").mockReturnValue({
      top: 300,
      bottom: 330,
    } as DOMRect);
    const scrollTo = vi.fn();
    Object.defineProperty(scroller, "scrollTo", { configurable: true, value: scrollTo });

    // 手指按下、浏览器接管滚动：只有 pointercancel。之后的滚动（比如自动居中自己引起的）不算手滚。
    fireEvent.pointerDown(scroller);
    fireEvent.pointerCancel(window);
    fireEvent.scroll(scroller);

    act(() => usePlayer.getState().setCurrentMs(21_500));
    await waitFor(() =>
      expect(scrollTo).toHaveBeenCalledWith({ top: 135, behavior: "smooth" }),
    );
  });

  it("远距离跟随先直接定位，块画出来后按真实位置纠偏", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    renderTranscriptPanel("far-jump");
    await screen.findByText("00:01");

    const scroller = screen.getByLabelText("文稿内容滚动区");
    const row = scroller.querySelector<HTMLElement>('[data-row="20"]');
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(row, "clientHeight", { configurable: true, value: 30 });
    scroller.scrollTop = 0;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({ top: 100 } as DOMRect);
    // 第一次量到的是按块估计高度算的位置；块画出来后，同一行的真实位置更靠下。
    vi.spyOn(row as HTMLElement, "getBoundingClientRect")
      .mockReturnValueOnce({ top: 3000 } as DOMRect)
      .mockReturnValue({ top: 3600 } as DOMRect);
    const scrollTo = vi.fn();
    Object.defineProperty(scroller, "scrollTo", { configurable: true, value: scrollTo });

    act(() => usePlayer.getState().setCurrentMs(21_500));

    // 估计目标 3000-100-185 = 2715：远跳不走平滑滚动。
    await waitFor(() =>
      expect(scrollTo).toHaveBeenCalledWith({ top: 2715, behavior: "auto" }),
    );
    // 下一帧按真实位置纠偏：3600-100-185 = 3315（scrollTop 仍为 0，因为 scrollTo 是替身）。
    await waitFor(() =>
      expect(scrollTo).toHaveBeenCalledWith({ top: 3315, behavior: "auto" }),
    );
    expect(scrollTo).not.toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" }));
  });

  it("recenters without animation when reduced motion is requested", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
    }));
    renderTranscriptPanel("reduced-motion");
    await screen.findByText("00:01");

    const scroller = screen.getByLabelText("文稿内容滚动区");
    const row = scroller.querySelector<HTMLElement>('[data-row="20"]');
    expect(row).not.toBeNull();
    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      value: 400,
    });
    Object.defineProperty(row, "clientHeight", {
      configurable: true,
      value: 30,
    });
    scroller.scrollTop = 120;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({ top: 100 } as DOMRect);
    vi.spyOn(row as HTMLElement, "getBoundingClientRect").mockReturnValue({ top: 300 } as DOMRect);
    const scrollTo = vi.fn();
    Object.defineProperty(scroller, "scrollTo", {
      configurable: true,
      value: scrollTo,
    });

    act(() => usePlayer.getState().setCurrentMs(21_500));

    await waitFor(() =>
      expect(scrollTo).toHaveBeenCalledWith({ top: 135, behavior: "auto" }),
    );
  });

  it("surfaces an error when saving a transcript edit fails", async () => {
    mockIpc.transcripts.update.mockRejectedValue(new Error("db locked"));
    renderTranscriptPanel();
    await screen.findByText("00:01");

    fireEvent.click(
      screen.getAllByRole("button", { name: "编辑这句文稿" })[0],
    );
    fireEvent.change(screen.getByLabelText("编辑文稿"), {
      target: { value: "改过的句子" },
    });
    fireEvent.click(screen.getByRole("button", { name: /保存/ }));

    // 失败不能无声无息：编辑框内给出错误提示，编辑内容保留。
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByLabelText("编辑文稿")).toHaveValue("改过的句子");
  });

  it("consumes system back without discarding a dirty transcript draft", async () => {
    renderTranscriptPanel("edit-back");
    await screen.findByText("00:01");

    const trigger = screen.getAllByRole("button", { name: "编辑这句文稿" })[0];
    fireEvent.click(trigger);
    const input = screen.getByLabelText("编辑文稿");
    fireEvent.change(input, { target: { value: "尚未保存的改动" } });
    const layer = input.closest<HTMLElement>("[data-system-back-layer]");
    expect(layer).not.toBeNull();
    expect(layer).toHaveAttribute("data-system-back-dirty");

    const escape = createEvent.keyDown(layer!, { key: "Escape", cancelable: true });
    fireEvent(layer!, escape);

    expect(escape.defaultPrevented).toBe(true);
    expect(screen.getByLabelText("编辑文稿")).toHaveValue("尚未保存的改动");
    expect(mockIpc.transcripts.update).not.toHaveBeenCalled();
  });

  it("closes an unchanged transcript edit on Escape and restores its trigger", async () => {
    renderTranscriptPanel("clean-edit-back");
    await screen.findByText("00:01");

    const trigger = screen.getAllByRole("button", { name: "编辑这句文稿" })[0];
    fireEvent.click(trigger);
    const input = screen.getByLabelText("编辑文稿");
    const layer = input.closest<HTMLElement>("[data-system-back-layer]");
    expect(layer).not.toHaveAttribute("data-system-back-dirty");

    fireEvent.keyDown(layer!, { key: "Escape" });

    expect(screen.queryByLabelText("编辑文稿")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "编辑这句文稿" })[0]).toHaveFocus(),
    );
  });

  it("consumes system back while a save is pending and keeps a failed draft retryable", async () => {
    let rejectUpdate!: (reason: unknown) => void;
    mockIpc.transcripts.update.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        rejectUpdate = reject;
      }),
    );
    renderTranscriptPanel("edit-pending-back");
    await screen.findByText("00:01");

    fireEvent.click(screen.getAllByRole("button", { name: "编辑这句文稿" })[0]);
    const input = screen.getByLabelText("编辑文稿");
    fireEvent.change(input, { target: { value: "等待保存的改动" } });
    fireEvent.click(screen.getByRole("button", { name: /保存/ }));
    const layer = input.closest<HTMLElement>("[data-system-back-layer]");
    expect(layer).not.toBeNull();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /取消/ })).toBeDisabled(),
    );

    const escape = createEvent.keyDown(layer!, { key: "Escape", cancelable: true });
    fireEvent(layer!, escape);

    expect(escape.defaultPrevented).toBe(true);
    expect(screen.getByLabelText("编辑文稿")).toHaveValue("等待保存的改动");

    await act(async () => rejectUpdate(new Error("db locked")));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("db locked");
    expect(screen.getByLabelText("编辑文稿")).toHaveValue("等待保存的改动");
    expect(within(alert).getByRole("button", { name: "重试" })).toBeInTheDocument();
  });

  it("tags the scroller as theme-heavy so theme switches skip the fade", async () => {
    renderTranscriptPanel();
    await screen.findByText("00:01");

    // theme.ts 按 [data-theme-heavy] 判定「重 DOM 在场 → 瞬切」;文稿滚动区必须带此标记。
    expect(screen.getByLabelText("文稿内容滚动区")).toHaveAttribute("data-theme-heavy");
  });

  it("persists the transcript scroll position while scrolling", async () => {
    renderTranscriptPanel();
    await screen.findByText("00:01");
    const scroller = screen.getByLabelText("文稿内容滚动区");

    act(() => {
      scroller.scrollTop = 800;
      fireEvent.scroll(scroller);
    });

    await waitFor(() => {
      const raw = localStorage.getItem("course-ai-resume:video-1");
      expect(raw).not.toBeNull();
      expect(JSON.parse(raw as string).transcriptScrollTop).toBe(800);
    });
  });

  it("restores each video's own scroll position when switching without remount", async () => {
    localStorage.setItem(
      "course-ai-resume:video-2",
      JSON.stringify({ transcriptScrollTop: 300 }),
    );
    const { switchVideo } = renderTranscriptPanel();
    await screen.findByText("00:01");
    const scroller = screen.getByLabelText("文稿内容滚动区");
    act(() => {
      scroller.scrollTop = 800;
      fireEvent.scroll(scroller);
    });

    switchVideo("video-2");

    // 新视频恢复自己保存的位置，而不是停留在旧视频的偏移。
    await waitFor(() => {
      expect(screen.getByLabelText("文稿内容滚动区").scrollTop).toBe(300);
    });
    // 旧视频的位置被正确写回，也没有被新视频的值污染。
    expect(
      JSON.parse(localStorage.getItem("course-ai-resume:video-1") as string)
        .transcriptScrollTop,
    ).toBe(800);
    expect(
      JSON.parse(localStorage.getItem("course-ai-resume:video-2") as string)
        .transcriptScrollTop,
    ).toBe(300);
  });

  it("does not immediately replace a restored scroll position with active-row centering", async () => {
    localStorage.setItem(
      "course-ai-resume:video-1",
      JSON.stringify({ transcriptScrollTop: 300 }),
    );
    usePlayer.setState({ currentMs: 21_500 });

    renderTranscriptPanel("restore-before-follow");

    const scroller = await screen.findByLabelText("文稿内容滚动区");
    await waitFor(() => expect(scroller.scrollTop).toBe(300));
  });

  it("migrates the legacy transcriptTopIndex and clears it after restoring", async () => {
    localStorage.setItem(
      "course-ai-resume:video-1",
      JSON.stringify({ transcriptTopIndex: 30 }),
    );
    renderTranscriptPanel();
    await screen.findByText("00:01");

    await waitFor(() => {
      const saved = JSON.parse(
        localStorage.getItem("course-ai-resume:video-1") as string,
      );
      // jsdom 无布局，换算出的像素值恒为 0；这里验证迁移发生且旧行号被清零。
      expect(saved.transcriptTopIndex).toBe(0);
      expect(saved.transcriptScrollTop).toBeGreaterThanOrEqual(0);
    });
  });

  it("toggles follow playback explicitly and reflects the state", async () => {
    renderTranscriptPanel();
    await screen.findByText("第 1 句文稿内容");

    const toggle = screen.getByRole("button", { name: /跟随/ });
    expect(toggle).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
  });

  it("highlights and steps through search matches in the transcript", async () => {
    renderTranscriptPanel();
    await screen.findByText("第 1 句文稿内容");

    fireEvent.click(screen.getByRole("button", { name: "搜索文稿" }));
    const input = screen.getByRole("searchbox", { name: "搜索文稿" });
    expect(input).toHaveClass("focus:border-[var(--focus-ring)]");
    // 「文稿内容」命中全部 60 段：能验证跨行步进与取模循环。
    fireEvent.change(input, { target: { value: "文稿内容" } });

    // 命中行高亮成 mark，且计数从 1/… 开始。
    await waitFor(() => {
      expect(screen.getAllByText("文稿内容", { selector: "mark" }).length).toBeGreaterThan(0);
      expect(screen.getByText(/1\/\d+/)).toBeInTheDocument();
    });

    // 下一处 → 计数前进。
    fireEvent.click(screen.getByRole("button", { name: "下一处匹配" }));
    expect(screen.getByText(/2\/\d+/)).toBeInTheDocument();

    // 上一处 → 退回。
    fireEvent.click(screen.getByRole("button", { name: "上一处匹配" }));
    expect(screen.getByText(/1\/\d+/)).toBeInTheDocument();
  });

  it("文稿句子不是 <button>：按钮里的文字在 Chromium 里拖不出选区；回车 / 空格仍可跳转", async () => {
    renderTranscriptPanel();
    const text = await screen.findByText("第 3 句文稿内容");
    const row = text.closest("[role=button]") as HTMLElement;
    expect(row.tagName).toBe("DIV");
    expect(row).toHaveAttribute("tabindex", "0");
    fireEvent.keyDown(row, { key: "Enter" });
    expect(usePlayer.getState().seekRequest?.ms).toBe(3_000);
    fireEvent.keyDown(row, { key: " " });
    expect(usePlayer.getState().seekRequest?.ms).toBe(3_000);
  });

  it("搜索高亮时公式照常渲染，不露出 \\(…\\) 源码", async () => {
    mockIpc.transcripts.list.mockResolvedValue([
      { id: 1, video_id: "video-1", segment_idx: 0, start_ms: 0, end_ms: 900, text: "公式是\\(F=ma\\)，加速度与力成正比" },
    ]);
    const { container } = renderTranscriptPanel();
    await screen.findByText(/加速度与力成正比/);
    fireEvent.click(screen.getByRole("button", { name: "搜索文稿" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索文稿" }), { target: { value: "加速度" } });
    await waitFor(() => expect(screen.getAllByText("加速度", { selector: "mark" }).length).toBe(1));
    // KaTeX 是按需异步加载的：这个文件里只有这一条用到公式，机器忙时高亮先出来、公式后到。
    await waitFor(() => expect(container.querySelector(".katex")).not.toBeNull());
    expect(container.textContent).not.toContain("\\(F=ma\\)");
  });

  it("marks transcript search as a system-back layer and restores trigger focus on Escape", async () => {
    renderTranscriptPanel();
    await screen.findByText("第 1 句文稿内容");

    const trigger = screen.getByRole("button", { name: "搜索文稿" });
    fireEvent.click(trigger);
    const input = screen.getByRole("searchbox", { name: "搜索文稿" });
    expect(input).toHaveFocus();
    expect(input.closest("[data-system-back-layer]")).toBeInTheDocument();

    fireEvent.keyDown(input, { key: "Escape" });

    expect(screen.queryByRole("searchbox", { name: "搜索文稿" })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("translates into the chosen language and switches to bilingual when done", async () => {
    mockIpc.translation.run.mockImplementation(
      async (_v: string, _l: string, _id: string, onProgress?: (p: TranslateProgress) => void) => {
        onProgress?.({ phase: "translate", done: 40, total: 60 });
        return { translated: 60, polished: 3, termsAdded: 5 };
      },
    );
    renderTranscriptPanel();
    await screen.findByText("第 1 句文稿内容");

    fireEvent.change(screen.getByRole("combobox", { name: "翻译目标语言" }), { target: { value: "en" } });
    mockIpc.translation.list.mockResolvedValue([{ segment_idx: 0, text: "Line one" }]);
    fireEvent.click(screen.getByRole("button", { name: "翻译" }));

    await waitFor(() =>
      expect(mockIpc.translation.run).toHaveBeenCalledWith("video-1", "en", expect.any(String), expect.any(Function)),
    );
    await waitFor(() => expect(useCaptionPrefs.getState().mode).toBe("bilingual"));
    expect(await screen.findByText("Line one")).toBeInTheDocument();
    expect(screen.getByText("新翻 60 句，检查后改了 3 句，术语表新加 5 条")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "知道了" }));
    expect(screen.queryByText(/新翻 60 句/)).not.toBeInTheDocument();
  });

  it("shows which step translation is on and reports a failure unless the user stopped it", async () => {
    let finish: (error: Error) => void = () => {};
    mockIpc.translation.run.mockImplementation(
      (_v: string, _l: string, _id: string, onProgress?: (p: TranslateProgress) => void) =>
        new Promise((_resolve, reject) => {
          onProgress?.({ phase: "glossary", done: 0, total: 1 });
          finish = reject;
        }),
    );
    renderTranscriptPanel();
    await screen.findByText("第 1 句文稿内容");
    fireEvent.click(screen.getByRole("button", { name: "翻译" }));
    expect(await screen.findByRole("button", { name: "整理术语…" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "术语表" })).toBeDisabled();
    act(() => finish(new Error("网络断了")));
    expect(await screen.findByText(/网络断了/)).toBeInTheDocument();

    // 用户自己点停止：不报错。
    mockIpc.translation.run.mockImplementation(
      (_v: string, _l: string, _id: string, onProgress?: (p: TranslateProgress) => void) =>
        new Promise((_resolve, reject) => {
          onProgress?.({ phase: "polish", done: 2, total: 5 });
          finish = reject;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "翻译" }));
    const stop = await screen.findByRole("button", { name: "校对中 2/5" });
    fireEvent.click(stop);
    expect(mockIpc.translation.cancel).toHaveBeenCalled();
    act(() => finish(new Error("已取消")));
    await waitFor(() => expect(screen.getByRole("button", { name: "翻译" })).toBeInTheDocument());
    expect(screen.queryByText(/已取消/)).not.toBeInTheDocument();
  });

  it("hides translations in original mode", async () => {
    mockIpc.translation.list.mockResolvedValue([{ segment_idx: 0, text: "Line one" }]);
    renderTranscriptPanel();
    await screen.findByText("第 1 句文稿内容");
    await waitFor(() => expect(mockIpc.translation.list).toHaveBeenCalled());
    expect(screen.queryByText("Line one")).not.toBeInTheDocument();
  });
});
