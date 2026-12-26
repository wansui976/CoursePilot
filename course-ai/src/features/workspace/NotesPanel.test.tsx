import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotesPanel } from "./NotesPanel";
import { readVideoResumeState, writeVideoResumeState } from "@/lib/resumeState";
import { useTimestampPrefs } from "@/stores/timestampPrefs";
import { ShellContext, type Shell } from "@/app/shell";

const { mockIpc, editorCapture, confirmMock, editorLinks, editorExtensions } = vi.hoisted(() => ({
  confirmMock: vi.fn(),
  /** 替身正文里摆的 [[链接]]（真节点画出来就是这样一个 span）。 */
  editorLinks: [] as { kind: string; id: string; label: string }[],
  // 面板交给编辑器的扩展（替身不跑它们，测试里直接调它们的回调）。
  editorExtensions: { current: [] as { name: string; options: Record<string, unknown> }[] },
  mockIpc: {
    concepts: {
      list: vi.fn(async () => [] as unknown[]),
    },
    ai: {
      getNotes: vi.fn(),
      getMindmap: vi.fn(async () => null as string | null),
      noteAnnotations: vi.fn(async () => []),
      noteBacklinks: vi.fn(async () => [] as unknown[]),
      noteVersions: vi.fn(),
      generate: vi.fn(),
      saveNotes: vi.fn(),
    },
    export: {
      notes: vi.fn(),
      notesDocx: vi.fn(),
      quiz: vi.fn(),
      mindmap: vi.fn(),
    },
    obsidian: {
      getConfig: vi.fn(async () => ({ enabled: false, write_enabled: true })),
      sendNotes: vi.fn(),
      importCards: vi.fn(),
    },
  },
  editorCapture: (() => {
    // 这个替身要和真的 tiptap 3 一致：setContent **默认会发 update 事件**
    // （2.x 是默认不发，升级时默认值反过来了）。原来的替身是个什么都不做的空函数，
    // 于是「装载内容顺手触发了一次自动保存」这类问题在测试里根本看不见——
    // 替身把被测的那条因果关系整个抹掉了。
    const capture: {
      onUpdate?: (p: { editor: unknown }) => void;
      setContent: ReturnType<typeof vi.fn>;
      getJSON: ReturnType<typeof vi.fn>;
      undo: ReturnType<typeof vi.fn>;
      restore: ReturnType<typeof vi.fn<(doc: unknown) => void>>;
      inserted: ReturnType<typeof vi.fn<(content: unknown) => void>>;
      editorProps?: {
        handlePaste?: (view: unknown, event: unknown) => boolean;
      };
      editor: {
        commands: { setContent: ReturnType<typeof vi.fn>; undo: ReturnType<typeof vi.fn>; focus: () => boolean };
        chain: () => unknown;
        getJSON: ReturnType<typeof vi.fn>;
        isDestroyed: boolean;
      } | null;
    } = {
      onUpdate: undefined,
      setContent: vi.fn(),
      getJSON: vi.fn(),
      undo: vi.fn(),
      restore: vi.fn<(doc: unknown) => void>(),
      inserted: vi.fn<(content: unknown) => void>(),
      editor: null,
    };
    capture.setContent = vi.fn((_content: unknown, options?: { emitUpdate?: boolean }) => {
      if (options?.emitUpdate === false) return;
      capture.onUpdate?.({ editor: capture.editor });
    });
    capture.editor = {
      commands: { setContent: capture.setContent, undo: capture.undo, focus: () => true },
      // 恢复历史版本走 chain().focus().setContent(doc).run()：一次普通（可撤销）编辑。
      chain: () => {
        const focused = {
          setContent: (doc: unknown) => ({ run: () => capture.restore(doc) }),
          insertContent: (content: unknown) => ({ run: () => capture.inserted(content) }),
          // Markdown 粘贴打一个「把网上的图转存」的标记（notes/remoteImages）。
          setMeta: () => focused,
        };
        return { focus: () => focused };
      },
      getJSON: capture.getJSON,
      isDestroyed: false,
    };
    return capture;
  })(),
}));

vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: confirmMock }));
// 替身编辑器不认扩展，也画不出格式条（它要订阅真编辑器的状态）；
// 格式条与图片节点各自用真编辑器测（notes/*.test）。
vi.mock("./notes/extensions", () => ({ notesExtensions: () => [] }));
vi.mock("./notes/NotesToolbar", () => ({ NotesToolbar: () => null }));
// 页边批注要量真编辑器里的文字位置，替身编辑器没有 view；它自己的排版由 lib/pencilLayout.test 测。
vi.mock("./notes/PencilMargin", () => ({ PencilMargin: () => null }));
vi.mock("./notes/NoteTabs", () => ({ NoteTabs: () => null }));
const { storeNoteImage, insertBlocks } = vi.hoisted(() => ({
  storeNoteImage: vi.fn(),
  insertBlocks: vi.fn(),
}));
vi.mock("./notes/insertImages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./notes/insertImages")>()),
  storeNoteImage,
  insertBlocks,
}));
vi.mock("./notes/timestampNode", () => ({
  installTimestampClick: () => undefined,
}));
// 替身编辑器没有 state/view；清历史的那一半由 notes/loadDocument.test 用真编辑器验证。
vi.mock("./notes/loadDocument", () => ({
  loadDocument: (
    editor: { commands: { setContent: (c: unknown, o: { emitUpdate: boolean }) => void } },
    content: unknown,
  ) => editor.commands.setContent(content, { emitUpdate: false }),
}));
vi.mock("@tiptap/react", () => ({
  EditorContent: () => (
    <>
      <div>笔记正文</div>
      {editorLinks.map((link) => (
        <span key={link.label} data-note-link={link.kind} data-id={link.id} className="ca-note-link">
          {link.label}
        </span>
      ))}
    </>
  ),
  useEditor: (opts: {
    onUpdate?: (p: { editor: unknown }) => void;
    editorProps?: typeof editorCapture.editorProps;
    extensions?: { name: string; options: Record<string, unknown> }[];
  }) => {
    editorCapture.onUpdate = opts?.onUpdate;
    editorCapture.editorProps = opts?.editorProps;
    editorExtensions.current = opts?.extensions ?? [];
    return editorCapture.editor;
  },
}));

function renderNotesPanel(videoId = "video-1", instanceKey = "one", strict = false) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  const tree = (
    <QueryClientProvider client={queryClient}>
      <NotesPanel key={instanceKey} videoId={videoId} />
    </QueryClientProvider>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

/**
 * 等笔记正文装进编辑器：滚动位置要在正文到位后才恢复、才开始记。只等「请求发出去」不够：结果隔一两个宏任务才到，机器忙时装载会落到
 * 后面的断言里去（CI 上就这样挂过）。
 */
async function notesLoaded() {
  await waitFor(() => expect(editorCapture.setContent).toHaveBeenCalled());
}

describe("NotesPanel", () => {
  beforeEach(() => {
    localStorage.clear();
    editorCapture.setContent.mockClear();
    editorCapture.undo.mockClear();
    editorCapture.restore.mockClear();
    mockIpc.ai.noteVersions.mockReset().mockResolvedValue([]);
    editorCapture.getJSON.mockReset().mockReturnValue({
      type: "doc",
      content: [{ type: "paragraph" }],
    });
    editorCapture.editor!.isDestroyed = false;
    mockIpc.ai.getNotes.mockReset();
    mockIpc.ai.generate.mockReset();
    mockIpc.ai.saveNotes.mockReset();
    mockIpc.export.notes.mockReset();
    mockIpc.export.quiz.mockReset();
    mockIpc.export.mindmap.mockReset();
    mockIpc.ai.getNotes.mockResolvedValue(
      JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] }),
    );
    mockIpc.ai.generate.mockResolvedValue(undefined);
    mockIpc.ai.saveNotes.mockResolvedValue(undefined);
    confirmMock.mockReset().mockResolvedValue(true);
    useTimestampPrefs.setState({ showTimestamps: true });
  });

  it("shows a timestamp toggle in the notes view", async () => {
    renderNotesPanel("video-1", "toggle-present");
    expect(
      await screen.findByRole("button", { name: "隐藏时间戳" }),
    ).toBeInTheDocument();
  });

  it("flips data-hide-timestamps on the panel root when toggled", async () => {
    const { container } = renderNotesPanel("video-1", "toggle-attr");
    const toggle = await screen.findByRole("button", { name: "隐藏时间戳" });
    const root = container.querySelector<HTMLElement>("[data-notes-root]");
    expect(root).not.toBeNull();
    expect(root).not.toHaveAttribute("data-hide-timestamps");

    fireEvent.click(toggle);

    expect(root).toHaveAttribute("data-hide-timestamps");
  });

  it("restores the last notes scroll position for each video when remounted", async () => {
    const { rerender } = renderNotesPanel("video-1", "one");
    const scroller = await screen.findByLabelText("笔记内容滚动区");
    await notesLoaded();

    act(() => {
      // 用户自己滚（先有一次滚轮）；没有用户输入的滚动在恢复后的钉住期里会被拉回。
      fireEvent.wheel(scroller);
      scroller.scrollTop = 360;
      fireEvent.scroll(scroller);
    });

    expect(readVideoResumeState("video-1").notesScrollTop).toBe(360);

    rerender(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: {
              queries: { retry: false },
              mutations: { retry: false },
            },
          })
        }
      >
        <NotesPanel key="two" videoId="video-1" />
      </QueryClientProvider>,
    );

    const remountedScroller = await screen.findByLabelText("笔记内容滚动区");

    await waitFor(() => {
      expect(remountedScroller.scrollTop).toBe(360);
    });
  });

  it("恢复位置后排版把视区挤走（滚动锚定）不算用户滚的，拉回原位、不覆盖存的值", async () => {
    writeVideoResumeState("video-1", { notesScrollTop: 400 });
    renderNotesPanel("video-1", "one");
    const scroller = await screen.findByLabelText("笔记内容滚动区");
    await waitFor(() => expect(scroller.scrollTop).toBe(400));
    act(() => {
      scroller.scrollTop = 624; // 浏览器自己挪的，没有任何用户输入
      fireEvent.scroll(scroller);
    });
    expect(scroller.scrollTop).toBe(400);
    expect(readVideoResumeState("video-1").notesScrollTop).toBe(400);
  });

  it("卸载时写回最后记下的位置，不现读已经卸掉的容器", async () => {
    const { unmount } = renderNotesPanel("video-1", "one");
    const scroller = await screen.findByLabelText("笔记内容滚动区");
    await notesLoaded();
    act(() => {
      fireEvent.wheel(scroller);
      scroller.scrollTop = 300;
      fireEvent.scroll(scroller);
    });
    // 视图整块卸掉时容器的 scrollTop 读出来是 0。
    scroller.scrollTop = 0;
    unmount();
    expect(readVideoResumeState("video-1").notesScrollTop).toBe(300);
  });

  it("waits for notes content before applying the saved scroll under StrictMode", async () => {
    writeVideoResumeState("video-1", { notesScrollTop: 380 });
    let resolveNotes!: (value: string) => void;
    mockIpc.ai.getNotes.mockReturnValue(
      new Promise<string>((resolve) => {
        resolveNotes = resolve;
      }),
    );

    renderNotesPanel("video-1", "strict-scroll", true);
    const scroller = await screen.findByLabelText("笔记内容滚动区");

    // 骨架阶段不能先恢复（浏览器会把 scrollTop 夹回 0，StrictMode 的首次 cleanup
    // 再把这个 0 写回本地，历史位置就丢了）。
    expect(scroller.scrollTop).toBe(0);

    await act(async () => {
      resolveNotes(
        JSON.stringify({
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "笔记正文" }] }],
        }),
      );
    });
    await screen.findByText("笔记正文");

    await waitFor(() => expect(scroller.scrollTop).toBe(380));
  });

  it("keeps notes scroll positions isolated by video", async () => {
    const { rerender } = renderNotesPanel("video-1", "one");
    const firstScroller = await screen.findByLabelText("笔记内容滚动区");

    act(() => {
      firstScroller.scrollTop = 240;
      fireEvent.scroll(firstScroller);
    });

    rerender(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: {
              queries: { retry: false },
              mutations: { retry: false },
            },
          })
        }
      >
        <NotesPanel key="two" videoId="video-2" />
      </QueryClientProvider>,
    );

    const secondScroller = await screen.findByLabelText("笔记内容滚动区");

    expect(secondScroller.scrollTop).toBe(0);
  });

  it("does not repeat the workbench navigation inside the notes panel", async () => {
    renderNotesPanel("video-1", "flat-navigation");
    await screen.findByText("笔记正文");

    expect(screen.queryByRole("group", { name: "学习工具" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "出题" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "脑图" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "提问" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "搜索" })).not.toBeInTheDocument();
  });

  it("flushes the pending note save on unmount (no data loss in the debounce window)", () => {
    // 不用 fake timers（会全局泄漏、拖垮并行的其它用例）：真实 800ms 定时器在本
    // 同步用例里根本来不及触发，所以卸载后若立刻看到 saveNotes，就证明是刷盘而非去抖。
    mockIpc.ai.getNotes.mockReturnValue(new Promise(() => {})); // 保持 pending，不加载覆盖
    const { unmount } = renderNotesPanel("video-1", "flush");

    // 模拟一次编辑：安排去抖保存（800ms 未到）。
    act(() => {
      editorCapture.onUpdate?.({
        editor: { getJSON: () => ({ type: "doc", content: [{ type: "paragraph" }] }) },
      });
    });
    expect(mockIpc.ai.saveNotes).not.toHaveBeenCalled();

    // 卸载应立刻把未落库的编辑刷盘，而不是丢弃待发的定时器。
    unmount();
    expect(mockIpc.ai.saveNotes).toHaveBeenCalledWith("video-1", expect.any(String));
  });

  it("打开笔记不会把它原样写回一遍", async () => {
    // tiptap 3 的 setContent 默认会发 update 事件，于是「装载」被当成了「编辑」：
    // 光是打开笔记标签就会触发一次去抖自动保存，把刚读出来的内容原样写回、盖上
    // 「用户编辑于此刻」的戳、再推一条云同步——内容一个字都没变。
    mockIpc.ai.getNotes.mockResolvedValue(
      JSON.stringify({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "我写的笔记" }] }],
      }),
    );
    renderNotesPanel("video-load", "load-no-write");
    await screen.findByText("笔记正文");

    // 去抖窗口 800ms，等过去再确认确实一次都没写。
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(mockIpc.ai.saveNotes).not.toHaveBeenCalled();
  });

  it("读不出笔记时绝不把空文档写回去", async () => {
    // 查询失败时 data 是 undefined，和「这个视频没有笔记」长得一模一样。按空笔记处理
    // 就会清空编辑器，而清空又被当成用户的编辑存回库里——用户的笔记就这么没了。
    mockIpc.ai.getNotes.mockRejectedValue(new Error("数据库忙"));
    renderNotesPanel("video-read-error", "read-error");

    // 必须等到查询真的进入失败态再断言。只等「getNotes 被调用过」的话，断言会跑在
    // 拒绝被处理之前，那时 setContent 本来就还没被调用——测试通过，但什么也没验证。
    await screen.findByRole("alert");
    expect(editorCapture.setContent).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(mockIpc.ai.saveNotes).not.toHaveBeenCalled();
  });

  it("shows autosave failures and retries the retained document", async () => {
    mockIpc.ai.saveNotes
      .mockRejectedValueOnce(new Error("save failed"))
      .mockResolvedValueOnce(undefined);
    renderNotesPanel("video-save-error", "save-error");
    await screen.findByText("笔记正文");
    act(() => {
      editorCapture.onUpdate?.({
        editor: {
          getJSON: () => ({ type: "doc", content: [{ type: "paragraph" }] }),
        },
      });
    });

    const unsaved = screen.getByText("未保存");
    expect(unsaved).toHaveAttribute("aria-live", "polite");

    expect(await screen.findByRole("alert", {}, { timeout: 2_000 })).toHaveTextContent(
      "save failed",
    );
    expect(screen.getByText("保存失败")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /重试/ }));
    expect(screen.getByText("保存中")).toBeInTheDocument();
    await waitFor(() => expect(mockIpc.ai.saveNotes).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByText("已保存")).toBeInTheDocument();
  });

  it("reports an unmount flush failure and restores it for that video", async () => {
    mockIpc.ai.saveNotes.mockRejectedValue(new Error("flush failed"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { unmount } = renderNotesPanel("video-flush-error", "flush-error");
    await screen.findByText("笔记正文");
    act(() => {
      editorCapture.onUpdate?.({ editor: editorCapture.editor });
    });

    unmount();
    await waitFor(() =>
      expect(consoleError).toHaveBeenCalledWith(
        "Failed to flush notes for video video-flush-error",
        expect.any(Error),
      ),
    );

    renderNotesPanel("video-flush-error", "flush-error-remount");
    expect(await screen.findByText("保存失败")).toHaveAttribute("aria-live", "polite");
    expect(await screen.findByRole("alert")).toHaveTextContent("flush failed");
    consoleError.mockRestore();
  });

  it("does not expose a blank editor when loading existing notes fails", async () => {
    mockIpc.ai.getNotes
      .mockRejectedValueOnce(new Error("notes load failed"))
      .mockResolvedValueOnce(
        JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] }),
      );
    renderNotesPanel("video-load-error", "load-error");

    expect(await screen.findByRole("alert")).toHaveTextContent("notes load failed");
    expect(screen.queryByText("笔记正文")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /重试/ }));

    expect(await screen.findByText("笔记正文")).toBeInTheDocument();
  });

  it("「从 Obsidian 导入复习卡」只要开了集成就有，导完说导了几张", async () => {
    mockIpc.obsidian.getConfig.mockResolvedValue({ enabled: true, write_enabled: false });
    mockIpc.obsidian.importCards.mockResolvedValue({ path: "CoursePilot/线代/03.md", added: 4, skipped: 2 });
    renderNotesPanel("video-cards", "obsidian-cards");
    await screen.findByText("笔记正文");
    fireEvent.click(screen.getByRole("button", { name: "导出" }));
    // 只读：没有「发送到 Obsidian」，但能导入。
    expect(await screen.findByRole("menuitem", { name: "从 Obsidian 导入复习卡" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "发送到 Obsidian" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "从 Obsidian 导入复习卡" }));
    await waitFor(() => expect(mockIpc.obsidian.importCards).toHaveBeenCalledWith("video-cards"));
    expect(await screen.findByText(/导入了 4 张复习卡（2 张以前导过）/)).toBeInTheDocument();
    mockIpc.obsidian.getConfig.mockResolvedValue({ enabled: false, write_enabled: true });
  });

  it("「发送到 Obsidian」只在开了写入时出现，送完说清楚写到了哪", async () => {
    mockIpc.obsidian.getConfig.mockResolvedValue({ enabled: true, write_enabled: true });
    mockIpc.obsidian.sendNotes.mockResolvedValue({
      path: "CoursePilot/线代/03 特征值.md",
      created: false,
      images_dropped: false,
    });
    editorCapture.getJSON.mockReturnValue({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "要点" }] }],
    });
    renderNotesPanel("video-obsidian", "obsidian-send");
    await screen.findByText("笔记正文");
    fireEvent.click(screen.getByRole("button", { name: "导出" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "发送到 Obsidian" }));
    await waitFor(() => expect(mockIpc.obsidian.sendNotes).toHaveBeenCalledWith("video-obsidian", "要点"));
    expect(await screen.findByText(/已更新 Obsidian《CoursePilot\/线代\/03 特征值.md》/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /在文件夹中显示/ })).not.toBeInTheDocument();
    mockIpc.obsidian.getConfig.mockResolvedValue({ enabled: false, write_enabled: true });
  });

  it("exports the editor snapshot visible at click time", async () => {
    editorCapture.getJSON.mockReturnValue({
      type: "doc",
      content: [
        {
          type: "heading",
          attrs: { level: 1 },
          content: [{ type: "text", text: "当前笔记" }],
        },
      ],
    });
    mockIpc.export.notes.mockResolvedValue("/tmp/notes.md");
    renderNotesPanel("video-export", "export-current");
    await screen.findByText("笔记正文");

    fireEvent.click(screen.getByRole("button", { name: "导出" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Markdown" }));

    await waitFor(() =>
      expect(mockIpc.export.notes).toHaveBeenCalledWith(
        "video-export",
        "# 当前笔记",
      ),
    );
  });

  it("exports the current notes to Word with formulas Word can edit", async () => {
    editorCapture.getJSON.mockReturnValue({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "math", attrs: { latex: "x^2", display: false } }] }],
    });
    mockIpc.export.notesDocx.mockResolvedValue("/exports/v/第 1 讲.docx");
    renderNotesPanel("video-docx", "export-docx");
    await screen.findByText("笔记正文");

    fireEvent.click(screen.getByRole("button", { name: "导出" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Word（.docx）" }));

    expect(await screen.findByText("已导出 · 第 1 讲.docx")).toBeInTheDocument();
    const [videoId, doc, mindmap] = mockIpc.export.notesDocx.mock.calls[0];
    expect(videoId).toBe("video-docx");
    expect(doc.content[0].content[0].attrs.omml).toContain("<m:sSup>");
    expect(mindmap).toBeNull();
  });

  it("hides export while loading existing notes fails", async () => {
    mockIpc.ai.getNotes.mockRejectedValue(new Error("notes load failed"));
    renderNotesPanel("video-export-error", "export-error");

    expect(await screen.findByRole("alert")).toHaveTextContent("notes load failed");
    expect(screen.queryByRole("button", { name: "导出" })).not.toBeInTheDocument();
  });

  it("asks before replacing existing notes and leaves them untouched when cancelled", async () => {
    renderNotesPanel("video-confirm-cancel", "confirm-cancel");
    await screen.findByText("笔记正文");

    fireEvent.click(screen.getByRole("button", { name: "重新生成" }));

    const dialog = await screen.findByRole("dialog", { name: "重新生成笔记" });
    expect(dialog).toHaveTextContent("替换当前笔记");
    expect(screen.getByRole("button", { name: "替换并重新生成" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mockIpc.ai.generate).not.toHaveBeenCalled();
    expect(mockIpc.ai.saveNotes).not.toHaveBeenCalled();
  });

  it("flushes a pending edit before confirmed regeneration", async () => {
    renderNotesPanel("video-confirm-save", "confirm-save");
    await screen.findByText("笔记正文");
    act(() => {
      editorCapture.onUpdate?.({ editor: editorCapture.editor });
    });

    fireEvent.click(screen.getByRole("button", { name: "重新生成" }));
    fireEvent.click(await screen.findByRole("button", { name: "替换并重新生成" }));

    await waitFor(() =>
      expect(mockIpc.ai.saveNotes).toHaveBeenCalledWith(
        "video-confirm-save",
        expect.any(String),
      ),
    );
    await waitFor(() =>
      expect(mockIpc.ai.generate).toHaveBeenCalledWith("video-confirm-save", "notes"),
    );
    expect(mockIpc.ai.saveNotes.mock.invocationCallOrder[0]).toBeLessThan(
      mockIpc.ai.generate.mock.invocationCallOrder[0],
    );
  });

  it("sends the prompt typed for this regeneration and remembers it", async () => {
    localStorage.removeItem("ca.notes.regenerateInstructions");
    renderNotesPanel("video-instruction", "instruction");
    await screen.findByText("笔记正文");

    fireEvent.click(screen.getByRole("button", { name: "重新生成" }));
    const input = await screen.findByRole("textbox", { name: /这次有什么要求/ });
    fireEvent.change(input, { target: { value: "  只写第二部分。 " } });
    // 常用要求点一下接在后面。
    fireEvent.click(screen.getByRole("button", { name: "多写例题的解法" }));
    expect(input).toHaveValue("只写第二部分，多写例题的解法");
    fireEvent.click(screen.getByRole("button", { name: "替换并重新生成" }));

    await waitFor(() =>
      expect(mockIpc.ai.generate).toHaveBeenCalledWith("video-instruction", "notes", {
        instruction: "只写第二部分，多写例题的解法",
      }),
    );
    // 下次打开排在常用要求最前面。
    fireEvent.click(screen.getByRole("button", { name: "重新生成" }));
    const chips = within(await screen.findByRole("group", { name: "常用要求" })).getAllByRole("button");
    expect(chips[0]).toHaveTextContent("只写第二部分，多写例题的解法");
  });

  it("shows a regeneration conflict and reconfirms before retrying", async () => {
    mockIpc.ai.generate
      .mockRejectedValueOnce(
        new Error("笔记在生成期间已被修改，已保留新的人工编辑"),
      )
      .mockResolvedValueOnce(undefined);
    renderNotesPanel("video-regenerate-conflict", "regenerate-conflict");
    await screen.findByText("笔记正文");

    fireEvent.click(screen.getByRole("button", { name: "重新生成" }));
    fireEvent.change(await screen.findByRole("textbox", { name: /这次有什么要求/ }), {
      target: { value: "更简洁" },
    });
    fireEvent.click(screen.getByRole("button", { name: "替换并重新生成" }));

    const conflict = await screen.findByRole("alert");
    expect(conflict).toHaveTextContent("已保留新的人工编辑");
    expect(screen.getByText("笔记正文")).toBeInTheDocument();

    // 重试先回到确认框，带着上次写的要求。
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("textbox", { name: /这次有什么要求/ })).toHaveValue("更简洁");
    expect(mockIpc.ai.generate).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "替换并重新生成" }));

    await waitFor(() => expect(mockIpc.ai.generate).toHaveBeenCalledTimes(2));
    expect(mockIpc.ai.generate).toHaveBeenLastCalledWith("video-regenerate-conflict", "notes", {
      instruction: "更简洁",
    });
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("lays out a note template from the empty state", async () => {
    mockIpc.ai.getNotes.mockResolvedValue(null);
    renderNotesPanel("video-1", "template");
    fireEvent.click(await screen.findByRole("button", { name: "康奈尔" }));
    expect(editorCapture.restore).toHaveBeenCalledTimes(1);
    const doc = editorCapture.restore.mock.calls[0][0] as {
      content: { type: string; content?: { text?: string }[] }[];
    };
    const headings = doc.content
      .filter((node) => node.type === "heading")
      .map((node) => node.content?.[0]?.text);
    expect(headings).toEqual(["线索与问题", "笔记", "总结"]);
  });

  it("clears the editor when switching to a video that has no notes yet", async () => {
    // 面板在标签之间是保活的（不重建）。切到一个还没有笔记的视频时若不清空，
    // 编辑器会继续显示上一讲的笔记；用户接着打字，那份内容就被存到新视频名下了。
    mockIpc.ai.getNotes.mockImplementation((videoId: string) =>
      Promise.resolve(
        videoId === "video-with-notes"
          ? JSON.stringify({
              type: "doc",
              content: [{ type: "paragraph", content: [{ type: "text", text: "上一讲的笔记" }] }],
            })
          : null,
      ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <NotesPanel videoId="video-with-notes" />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(editorCapture.setContent).toHaveBeenCalledWith(
        expect.objectContaining({ type: "doc" }),
        { emitUpdate: false },
      ),
    );
    editorCapture.setContent.mockClear();

    rerender(
      <QueryClientProvider client={queryClient}>
        <NotesPanel videoId="video-without-notes" />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(editorCapture.setContent).toHaveBeenCalledWith(
        { type: "doc", content: [{ type: "paragraph" }] },
        // 装载不是编辑：清空编辑器不能触发一次把空文档写回库的自动保存。
        { emitUpdate: false },
      ),
    );
  });

  it("一次改动删掉大半篇时提示，并能撤销或查看历史", async () => {
    renderNotesPanel("video-1", "drop");
    await screen.findByText("笔记正文");
    const edit = (text: string) =>
      act(() => {
        editorCapture.onUpdate?.({
          editor: {
            getJSON: () => ({ type: "doc", content: [{ type: "paragraph" }] }),
            state: { doc: { textContent: text } },
          },
        });
      });

    edit("字".repeat(300));
    expect(screen.queryByText("笔记一下子少了一大半。")).not.toBeInTheDocument();
    edit("字");
    expect(screen.getByText("笔记一下子少了一大半。")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    expect(editorCapture.undo).toHaveBeenCalledOnce();
    expect(screen.queryByText("笔记一下子少了一大半。")).not.toBeInTheDocument();
  });

  it("从历史版本恢复笔记：装回编辑器当作一次普通编辑", async () => {
    mockIpc.ai.noteVersions.mockResolvedValue([
      {
        id: "h:1",
        source: "history",
        edited_at: Date.now() - 3_600_000,
        captured_at: Date.now() - 60_000,
        content: "## 梯度下降\n- 沿负梯度走",
      },
    ]);
    renderNotesPanel("video-1", "history");
    await screen.findByText("笔记正文");

    fireEvent.click(screen.getByRole("button", { name: "历史版本" }));
    const dialog = await screen.findByRole("dialog", { name: "笔记历史" });
    // 预览用的是只读编辑器（这里被替身顶替）；预览内容由 NoteHistoryDialog.test 用真编辑器验证。
    expect(await screen.findByRole("button", { name: "恢复此版本" })).toBeInTheDocument();
    expect(mockIpc.ai.noteVersions).toHaveBeenCalledWith("video-1");

    fireEvent.click(screen.getByRole("button", { name: "恢复此版本" }));
    expect(editorCapture.restore).toHaveBeenCalledWith(
      expect.objectContaining({ type: "doc" }),
    );
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
  });

  describe("粘贴", () => {
    function paste(data: {
      text?: string;
      html?: string;
      files?: File[];
      items?: { kind: string; type: string; getAsFile: () => File | null }[];
    }) {
      return editorCapture.editorProps!.handlePaste!(null, {
        clipboardData: {
          getData: (type: string) =>
            type === "text/plain" ? (data.text ?? "") : type === "text/html" ? (data.html ?? "") : "",
          files: data.files ?? [],
          items: data.items ?? [],
        },
      });
    }

    beforeEach(() => {
      storeNoteImage.mockReset();
      insertBlocks.mockReset();
      editorCapture.inserted.mockClear();
    });

    it("剪贴板里只有图片时存进库、插进笔记", async () => {
      storeNoteImage.mockResolvedValue({ src: "note-image:a", width: 10, height: 5 });
      renderNotesPanel("video-1", "paste-image");
      await screen.findByText("笔记正文");
      const png = new File(["x"], "shot.png", { type: "image/png" });

      expect(paste({ files: [png] })).toBe(true);

      await waitFor(() => expect(insertBlocks).toHaveBeenCalledTimes(1));
      expect(storeNoteImage).toHaveBeenCalledWith("video-1", png);
      expect(insertBlocks.mock.calls[0][1]).toEqual([
        { type: "image", attrs: { src: "note-image:a", width: 10, height: 5, alt: null } },
      ]);
    });

    it("剪贴板只把图放进 items（WKWebView / Safari 粘贴截图）时也能贴进去", async () => {
      storeNoteImage.mockResolvedValue({ src: "note-image:b", width: 10, height: 5 });
      renderNotesPanel("video-1", "paste-items");
      await screen.findByText("笔记正文");
      const png = new File(["x"], "shot.png", { type: "image/png" });

      expect(paste({ items: [{ kind: "file", type: "image/png", getAsFile: () => png }] })).toBe(true);

      await waitFor(() => expect(insertBlocks).toHaveBeenCalledTimes(1));
      expect(storeNoteImage).toHaveBeenCalledWith("video-1", png);
    });

    it("纯文本的 Markdown 转成格式；带 HTML 的交给编辑器默认处理", async () => {
      renderNotesPanel("video-1", "paste-md");
      await screen.findByText("笔记正文");

      expect(paste({ text: "# 标题\n\n- 一" })).toBe(true);
      expect(editorCapture.inserted).toHaveBeenCalledWith([
        expect.objectContaining({ type: "heading" }),
        expect.objectContaining({ type: "bulletList" }),
      ]);

      expect(paste({ text: "# 标题", html: "<h1>标题</h1>" })).toBe(false);
      expect(paste({ text: "普通的一句话" })).toBe(false);
    });

    it("图片太大压不下来时提示，不插入", async () => {
      const { ImageTooLargeError } = await import("./notes/prepareImage");
      storeNoteImage.mockRejectedValue(new ImageTooLargeError("too large"));
      renderNotesPanel("video-1", "paste-too-large");
      await screen.findByText("笔记正文");

      paste({ files: [new File(["x"], "big.png", { type: "image/png" })] });

      expect(await screen.findByRole("alert")).toHaveTextContent("图片太大");
      expect(insertBlocks).not.toHaveBeenCalled();
    });
  });

  describe("键盘弹出", () => {
    // jsdom 没有 visualViewport：按 iOS 的样子造一个——布局视口 800 不变，视觉视口矮到 400。
    function withKeyboard(height: number) {
      const viewport = {
        height,
        offsetTop: 0,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      };
      Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
      vi.stubGlobal("innerHeight", 800);
    }

    afterEach(() => {
      Reflect.deleteProperty(window, "visualViewport");
      vi.unstubAllGlobals();
    });

    it("格式条改成固定在键盘上沿，并留出等高的占位，正文不上跳", async () => {
      withKeyboard(400);
      renderNotesPanel("video-1", "keyboard-dock");
      await screen.findByText("笔记正文");

      const bar = document.querySelector("[data-notes-bar]") as HTMLElement;
      await waitFor(() => expect(bar.style.position).toBe("fixed"));
      expect(bar).toHaveAttribute("data-docked");
      expect(bar.style.bottom).toBe("400px");
      // 宽度跟着笔记面板走，不是整个窗口。
      expect(bar.style.width).not.toBe("");
      expect(bar.previousElementSibling).toHaveAttribute("aria-hidden", "true");
    });

    it("没有键盘时保持原来的布局（不动 position）", async () => {
      withKeyboard(800);
      renderNotesPanel("video-1", "keyboard-none");
      await screen.findByText("笔记正文");

      const bar = document.querySelector("[data-notes-bar]") as HTMLElement;
      expect(bar).not.toHaveAttribute("data-docked");
      expect(bar.style.position).toBe("");
      expect(bar.previousElementSibling).toBeNull();
    });
  });
  describe("Markdown 源码", () => {
    function toggleSource() {
      const shortcut = editorExtensions.current.find((extension) => extension.name === "sourceModeShortcut");
      act(() => (shortcut!.options.onToggle as () => void)());
    }

    it("改源码后停一会儿转回编辑器，回到排版", async () => {
      editorCapture.getJSON.mockReturnValue({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "旧的" }] }],
      });
      renderNotesPanel();
      await notesLoaded();
      editorCapture.setContent.mockClear();
      toggleSource();
      const source = screen.getByRole("textbox", { name: "笔记的 Markdown 源码" });
      expect((source as HTMLTextAreaElement).value).toBe("旧的");
      fireEvent.change(source, { target: { value: "# 新标题\n\n新的" } });
      await waitFor(() =>
        expect(editorCapture.setContent).toHaveBeenCalledWith({
          type: "doc",
          content: [
            { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "新标题" }] },
            { type: "paragraph", content: [{ type: "text", text: "新的" }] },
          ],
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: "回到排版" }));
      expect(screen.queryByRole("textbox", { name: "笔记的 Markdown 源码" })).toBeNull();
    });

    it("没改就回去时不动编辑器", async () => {
      renderNotesPanel();
      await notesLoaded();
      editorCapture.setContent.mockClear();
      toggleSource();
      toggleSource();
      expect(editorCapture.setContent).not.toHaveBeenCalled();
    });

    it("还没转回去就换了一讲：改的字存给原来那讲", async () => {
      mockIpc.ai.getNotes.mockResolvedValue(null);
      const { rerender } = renderNotesPanel("video-1", "one");
      await notesLoaded();
      toggleSource();
      fireEvent.change(screen.getByRole("textbox", { name: "笔记的 Markdown 源码" }), {
        target: { value: "换讲前写的" },
      });
      rerender(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <NotesPanel key="one" videoId="video-2" />
        </QueryClientProvider>,
      );
      await waitFor(() =>
        expect(mockIpc.ai.saveNotes).toHaveBeenCalledWith("video-1", expect.stringContaining("换讲前写的")),
      );
      expect(screen.queryByRole("textbox", { name: "笔记的 Markdown 源码" })).toBeNull();
    });
  });

  describe("笔记互链", () => {
    const videos = [
      { id: "video-1", course_id: "course-1", title: "绪论" },
      { id: "video-2", course_id: "course-1", title: "梯度下降" },
    ];
    function renderWithShell(shell: Partial<Shell>) {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const value = { courseVideos: videos, selectedVideo: videos[0], ...shell } as unknown as Shell;
      return render(
        <QueryClientProvider client={queryClient}>
          <ShellContext.Provider value={value}>
            <NotesPanel videoId="video-1" />
          </ShellContext.Provider>
        </QueryClientProvider>,
      );
    }

    beforeEach(() => {
      editorLinks.length = 0;
      mockIpc.concepts.list.mockReset().mockResolvedValue([
        { id: "concept-1", name: "反向传播", aliases: ["BP"] },
      ]);
      mockIpc.ai.noteBacklinks.mockReset().mockResolvedValue([]);
    });

    it("点链到另一讲的链接打开那一讲", async () => {
      editorLinks.push({ kind: "video", id: "video-2", label: "梯度下降" });
      const openVideo = vi.fn();
      renderWithShell({ openVideo });
      fireEvent.click(await screen.findByText("梯度下降"));
      expect(openVideo).toHaveBeenCalledWith("video-2");
    });

    it("从 Markdown 转来、没有 id 的链接按名字（含别名）找知识点", async () => {
      editorLinks.push({ kind: "", id: "", label: "BP" });
      const openConcept = vi.fn();
      renderWithShell({ openConcept, openVideo: vi.fn() });
      await waitFor(() => expect(mockIpc.concepts.list).toHaveBeenCalledWith("course-1"));
      // 知识点列表到了以后再点。
      await act(async () => {
        await Promise.resolve();
      });
      fireEvent.click(screen.getByText("BP"));
      expect(openConcept).toHaveBeenCalledWith("course-1", "concept-1", "反向传播");
    });

    it("找不到的链接原地说一句，不跳走", async () => {
      editorLinks.push({ kind: "", id: "", label: "早就删掉的一讲" });
      const openVideo = vi.fn();
      renderWithShell({ openVideo, openConcept: vi.fn() });
      fireEvent.click(await screen.findByText("早就删掉的一讲"));
      expect(await screen.findByText(/找不到「早就删掉的一讲」了/)).toBeInTheDocument();
      expect(openVideo).not.toHaveBeenCalled();
    });

    it("笔记下面列出提到这一讲的笔记，点了跳到那一段的时间", async () => {
      mockIpc.ai.noteBacklinks.mockResolvedValue([
        { video_id: "video-2", video_title: "梯度下降", snippet: "回顾绪论里的记号", mentions: 2, ms: 95000 },
      ]);
      const openVideoAt = vi.fn();
      renderWithShell({ openVideoAt, openVideo: vi.fn() });
      const section = await screen.findByRole("region", { name: "提到这一讲的笔记" });
      expect(mockIpc.ai.noteBacklinks).toHaveBeenCalledWith("course-1", "video", "video-1");
      expect(section).toHaveTextContent("提到 2 次");
      expect(section).toHaveTextContent("01:35");
      fireEvent.click(screen.getByRole("button", { name: /梯度下降/ }));
      expect(openVideoAt).toHaveBeenCalledWith("video-2", 95000);
    });
  });
});
