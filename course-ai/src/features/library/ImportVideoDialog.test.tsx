import "@/i18n";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ImportVideoButton } from "./ImportVideoDialog";

const {
  addLocalMock,
  scanFolderMock,
  addLocalBatchMock,
  pickPersistedFileMock,
  pickDirectoryPathMock,
  isMobileMock,
  getSettingMock,
  setSettingMock,
  openUrlMock,
  online,
} = vi.hoisted(() => ({
  addLocalMock: vi.fn(),
  scanFolderMock: vi.fn(),
  addLocalBatchMock: vi.fn(),
  pickPersistedFileMock: vi.fn(),
  pickDirectoryPathMock: vi.fn(),
  isMobileMock: vi.fn(),
  getSettingMock: vi.fn(),
  setSettingMock: vi.fn(),
  openUrlMock: vi.fn(),
  // B 站在线学习：内存里的一张表，按「课程:BV:分 P」存，和后端一样整条写。
  online: (() => {
    type Row = { id: string; course_id: string; url: string; title: string; start_ms: number | null; notes: { ms: number; text: string }[]; created_at: number; updated_at: number };
    const rows = new Map<string, Row>();
    const key = (courseId: string, url: string) => {
      const parsed = new URL(url);
      return `${courseId}:${parsed.pathname.slice(7)}:${parsed.searchParams.get("p") ?? "1"}`;
    };
    return {
      rows,
      list: vi.fn(async (courseId: string) => [...rows.values()].filter((row) => row.course_id === courseId)),
      save: vi.fn(async (input: { courseId: string; url: string; title: string; startMs: number | null; notes: { ms: number; text: string }[] }) => {
        const id = key(input.courseId, input.url);
        const row = { id, course_id: input.courseId, url: input.url, title: input.title || "BV", start_ms: input.startMs, notes: input.notes, created_at: rows.get(id)?.created_at ?? rows.size, updated_at: 0 };
        rows.set(id, row);
        return row;
      }),
      remove: vi.fn(async (id: string) => {
        rows.delete(id);
      }),
      resolveShort: vi.fn(),
      addLinks: vi.fn(),
      search: vi.fn(),
    };
  })(),
}));

vi.mock("@/lib/ipc", () => ({
  ipc: {
    settings: { get: getSettingMock, set: setSettingMock },
    onlineStudy: online,
    videos: {
      addLocal: addLocalMock,
      scanFolder: scanFolderMock,
      addLocalBatch: addLocalBatchMock,
    },
  },
}));
vi.mock("@/lib/mobileFiles", () => ({
  pickPersistedFile: pickPersistedFileMock,
  pickDirectoryPath: pickDirectoryPathMock,
  cableImportAvailable: () => isMobileMock(),
}));
// 组件从 @/lib/platform 取 isMobile（不是 mobileFiles）——mock 必须打在这里。
vi.mock("@/lib/platform", () => ({
  isMobile: isMobileMock,
  isDesktop: () => !isMobileMock(),
  isAndroid: () => false,
  isIOS: () => false,
  isTablet: () => false,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: openUrlMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

function renderButton(onCreateFolder?: () => void, folderId: string | null = null) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const tree = (folder: string | null) => (
    <QueryClientProvider client={queryClient}>
      <ImportVideoButton courseId="course-1" folderId={folder} onCreateFolder={onCreateFolder} />
    </QueryClientProvider>
  );
  const view = render(tree(folderId));
  /** 用户走进另一个文件夹：同一颗按钮，换了所在的层级。 */
  return { openFolder: (folder: string | null) => view.rerender(tree(folder)) };
}

describe("ImportVideoButton", () => {
  beforeEach(() => {
    addLocalMock.mockReset();
    scanFolderMock.mockReset();
    addLocalBatchMock.mockReset().mockResolvedValue({ videos: [], failed: [] });
    pickPersistedFileMock.mockReset();
    pickDirectoryPathMock.mockReset();
    isMobileMock.mockReturnValue(true);
    getSettingMock.mockReset().mockResolvedValue(null);
    online.rows.clear();
    online.save.mockClear();
    online.remove.mockClear();
    setSettingMock.mockReset().mockResolvedValue(undefined);
    openUrlMock.mockReset().mockResolvedValue(undefined);
    addLocalMock.mockResolvedValue(undefined);
  });

  it("scans a picked folder and opens the batch import checklist (desktop)", async () => {
    isMobileMock.mockReturnValue(false);
    pickDirectoryPathMock.mockResolvedValue("/course/folder");
    scanFolderMock.mockResolvedValue([
      { path: "/course/folder/01.mp4", name: "01" },
      { path: "/course/folder/02.mp4", name: "02" },
    ]);

    renderButton();
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    fireEvent.click(screen.getByText("导入整个文件夹").closest("button")!);

    await waitFor(() => expect(scanFolderMock).toHaveBeenCalledWith("/course/folder"));
    // 懒加载的清单对话框出现，默认全选两个。
    expect(await screen.findByText("已选 2 / 2")).toBeInTheDocument();
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("returns focus to the import trigger after a child dialog closes", async () => {
    isMobileMock.mockReturnValue(false);
    pickDirectoryPathMock.mockResolvedValue("/course/folder");
    scanFolderMock.mockResolvedValue([
      { path: "/course/folder/01.mp4", name: "01" },
    ]);

    renderButton();
    const trigger = screen.getByRole("button", { name: "导入" });
    fireEvent.click(trigger);
    const folderItem = screen.getByText("导入整个文件夹").closest("button")!;
    await waitFor(() => expect(screen.getAllByRole("menuitem")[0]).toHaveFocus());
    fireEvent.click(folderItem);

    const dialog = await screen.findByRole("dialog");
    expect(trigger).not.toHaveFocus();
    fireEvent.keyDown(dialog, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it("expands a Bilibili short link on save, keeping the part and timestamp", async () => {
    online.resolveShort.mockResolvedValue("https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=45");
    renderButton();
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /B 站在线学习/ }));
    fireEvent.change(await screen.findByLabelText("B 站分享文案、视频长链接或 BV 号"), {
      target: { value: "【导论】https://b23.tv/ABc123?token=private" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存视频链接" }));
    expect(screen.queryByRole("button", { name: "AI 修复" })).toBeNull();
    await waitFor(() => expect(online.save).toHaveBeenCalledWith(expect.objectContaining({
      title: "导论", url: "https://www.bilibili.com/video/BV1xx411c7mD?p=2", startMs: 45000,
    })));
    expect(online.resolveShort).toHaveBeenCalledWith("ABc123");
  });

  it("saves a Bilibili episode and opens timestamped notes online on mobile", async () => {
    const url = "https://www.bilibili.com/video/BV1xx411c7mD?p=2";
    renderButton();

    async function openOnlineStudy() {
      fireEvent.click(screen.getByRole("button", { name: "导入" }));
      fireEvent.click(screen.getByRole("menuitem", { name: /B 站在线学习/ }));
      await screen.findByRole("dialog", { name: "B 站在线学习" });
    }

    await openOnlineStudy();
    const input = await screen.findByLabelText("B 站分享文案、视频长链接或 BV 号");
    expect(screen.getByText("分享文案里的 b23.tv 短链会自动展开。")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "https://bilibili.com.invalid/video/BV1xx411c7mD" } });
    fireEvent.click(screen.getByRole("button", { name: "保存视频链接" }));
    expect(screen.getByText(/请输入 B 站视频的完整地址/)).toBeInTheDocument();
    expect(online.save).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: `【组合体三视图】\n${url}&spm_id_from=333.999&t=30` } });
    fireEvent.click(screen.getByRole("button", { name: "保存视频链接" }));
    const play = await screen.findByRole("button", { name: "从 00:30 打开 B 站" });
    expect(screen.queryByRole("button", { name: "下载并处理" })).not.toBeInTheDocument();
    fireEvent.click(play);
    expect(openUrlMock).toHaveBeenLastCalledWith(`${url}&t=30`);
    fireEvent.change(screen.getByLabelText("播放时间（分:秒或时:分:秒）"), { target: { value: "07:10" } });
    fireEvent.change(screen.getByLabelText("笔记"), { target: { value: "从这一条线引投影" } });
    fireEvent.click(screen.getByRole("button", { name: "保存笔记" }));
    expect(await screen.findByText("从这一条线引投影")).toBeInTheDocument();
    expect(online.save).toHaveBeenLastCalledWith({
      courseId: "course-1",
      url,
      title: "组合体三视图",
      startMs: 30000,
      notes: [{ ms: 430000, text: "从这一条线引投影" }],
    });
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await openOnlineStudy();
    fireEvent.click(await screen.findByRole("button", { name: "07:10" }));
    expect(openUrlMock).toHaveBeenLastCalledWith(`${url}&t=430`);

    fireEvent.click(screen.getByRole("button", { name: "编辑 07:10 的笔记" }));
    expect(screen.getByLabelText("笔记")).toHaveValue("从这一条线引投影");
    fireEvent.change(screen.getByLabelText("播放时间（分:秒或时:分:秒）"), { target: { value: "07:12" } });
    fireEvent.change(screen.getByLabelText("笔记"), { target: { value: "从主视图引投影" } });
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    expect(await screen.findByText("从主视图引投影")).toBeInTheDocument();
    expect(screen.queryByText("从这一条线引投影")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "07:12" }));
    expect(openUrlMock).toHaveBeenLastCalledWith(`${url}&t=432`);
  });

  it("deletes a note, then removes the video only after confirming", async () => {
    const url = "https://www.bilibili.com/video/BV1xx411c7mD";
    await online.save({
      courseId: "course-1",
      url,
      title: "三视图",
      startMs: null,
      notes: [{ ms: 10000, text: "第一条" }, { ms: 20000, text: "第二条" }],
    });
    online.save.mockClear();
    renderButton();
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /B 站在线学习/ }));

    fireEvent.click(await screen.findByRole("button", { name: "删除 00:10 的笔记" }));
    await waitFor(() => expect(screen.queryByText("第一条")).not.toBeInTheDocument());
    expect(online.save).toHaveBeenLastCalledWith({
      courseId: "course-1",
      url,
      title: "三视图",
      startMs: null,
      notes: [{ ms: 20000, text: "第二条" }],
    });

    fireEvent.click(screen.getByRole("button", { name: "移除这个视频" }));
    expect(screen.getByText("这个视频下的 1 条笔记会一起删掉。")).toBeInTheDocument();
    expect(online.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    await waitFor(() => expect(online.remove).toHaveBeenCalledWith("course-1:BV1xx411c7mD:1"));
    expect(screen.queryByRole("button", { name: "打开 B 站" })).not.toBeInTheDocument();
  });

  it.each(["01:99", "01:60:00"])("rejects out-of-range timestamp %s", async (clock) => {
    renderButton();
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /B 站在线学习/ }));
    await screen.findByRole("dialog", { name: "B 站在线学习" });

    fireEvent.change(await screen.findByLabelText("B 站分享文案、视频长链接或 BV 号"), {
      target: { value: "https://www.bilibili.com/video/BV1xx411c7mD" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存视频链接" }));
    await screen.findByRole("button", { name: "打开 B 站" });

    fireEvent.change(screen.getByLabelText("播放时间（分:秒或时:分:秒）"), { target: { value: clock } });
    fireEvent.change(screen.getByLabelText("笔记"), { target: { value: "时间校验测试" } });
    fireEvent.click(screen.getByRole("button", { name: "保存笔记" }));

    expect(await screen.findByText("请输入有效的播放时间，例如 07:10 或 01:02:03。")).toBeInTheDocument();
    // 只写入了视频条目；无效时间没有写入笔记。
    expect(online.save).toHaveBeenCalledTimes(1);
  });

  it("exposes online favorite import on mobile without exposing desktop download", () => {
    isMobileMock.mockReturnValue(true);
    renderButton();
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    expect(screen.getByRole("menuitem", { name: /导入 B 站收藏夹/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /下载网络视频/ })).not.toBeInTheDocument();
  });

  it("hides the folder-import entry on mobile", () => {
    isMobileMock.mockReturnValue(true);
    renderButton();
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    expect(screen.queryByText("导入整个文件夹")).not.toBeInTheDocument();
  });

  it("lets a mobile user opt out of slides, dependent OCR and chapters for one import", async () => {
    pickPersistedFileMock.mockResolvedValue({ path: "/clip.mp4", durationMs: null });
    renderButton();
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /选择处理步骤/ }));
    const slides = screen.getByRole("menuitemcheckbox", { name: /提取课件/ });
    const ocr = screen.getByRole("menuitemcheckbox", { name: /识别课件文字/ });
    await waitFor(() => expect(slides).toBeEnabled());
    fireEvent.click(slides);
    expect(ocr).toBeDisabled();
    expect(ocr).not.toBeChecked();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /生成章节/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /上传本地视频/ }));
    await waitFor(() => expect(addLocalMock).toHaveBeenCalledWith("course-1", "/clip.mp4", null, {
      importStages: { slides: false, slidesOcr: false, chapters: false }, folderId: null,
    }));
    expect(setSettingMock).not.toHaveBeenCalled();
  });

  it("applies OCR choices to a whole folder without changing chapter defaults", async () => {
    isMobileMock.mockReturnValue(false);
    getSettingMock.mockImplementation(async (key: string) => key === "auto_ai_tasks" ? '{"chapters":false}' : null);
    pickDirectoryPathMock.mockResolvedValue("/folder");
    scanFolderMock.mockResolvedValue([{ path: "/folder/a.mp4", name: "a" }]);
    renderButton();
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /选择处理步骤/ }));
    const ocr = screen.getByRole("menuitemcheckbox", { name: /识别课件文字/ });
    await waitFor(() => expect(ocr).toBeEnabled());
    fireEvent.click(ocr);
    fireEvent.click(screen.getByRole("menuitem", { name: /导入整个文件夹/ }));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: /导入.*1/ }));
    await waitFor(() => expect(addLocalBatchMock).toHaveBeenCalledWith("course-1", ["/folder/a.mp4"], {
      importStages: { slides: true, slidesOcr: false, chapters: false }, folderId: null,
    }));
  });

  it("passes the picked video's duration into addLocal", async () => {
    pickPersistedFileMock.mockResolvedValue({
      path: "/tmp/clip.mov",
      durationMs: 12_345,
    });

    renderButton();
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    fireEvent.click(screen.getByText("上传本地视频 / 音频").closest("button")!);

    await waitFor(() =>
      expect(addLocalMock).toHaveBeenCalledWith("course-1", "/tmp/clip.mov", 12_345, { folderId: null }),
    );
  });

  it("offers creating a folder last, only when the page asks for it", () => {
    renderButton();
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    expect(screen.queryByRole("menuitem", { name: /新建文件夹/ })).not.toBeInTheDocument();
    cleanup();

    const onCreateFolder = vi.fn();
    renderButton(onCreateFolder);
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    const items = screen.getAllByRole("menuitem");
    expect(items[items.length - 1]).toHaveTextContent("新建文件夹");
    fireEvent.click(items[items.length - 1]);
    expect(onCreateFolder).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("opens an announced menu and focuses its first item", async () => {
    renderButton();
    const trigger = screen.getByRole("button", { name: "导入" });
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "导入" });
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveAttribute("aria-controls", menu.id);
    await waitFor(() => expect(screen.getAllByRole("menuitem")[0]).toHaveFocus());
  });

  it("supports arrow, Home, End and Escape keyboard navigation", async () => {
    isMobileMock.mockReturnValue(false);
    renderButton();
    const trigger = screen.getByRole("button", { name: "导入" });

    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "导入" });
    const items = screen.getAllByRole("menuitem");
    expect(items.every((item) => item.tabIndex === -1)).toBe(true);
    await waitFor(() => expect(items[0]).toHaveFocus());

    fireEvent.keyDown(items[0], { key: "ArrowDown" });
    expect(items[1]).toHaveFocus();
    fireEvent.keyDown(items[1], { key: "End" });
    expect(items[items.length - 1]).toHaveFocus();
    fireEvent.keyDown(items[items.length - 1]!, { key: "Home" });
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(items[0], { key: "ArrowUp" });
    expect(items[items.length - 1]).toHaveFocus();

    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveFocus();
  });

  it("closes on Tab without forcing focus back to the trigger", async () => {
    renderButton();
    const trigger = screen.getByRole("button", { name: "导入" });
    fireEvent.click(trigger);

    const first = screen.getAllByRole("menuitem")[0];
    await waitFor(() => expect(first).toHaveFocus());
    fireEvent.keyDown(first, { key: "Tab" });

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).not.toHaveFocus();
  });

  it("closes on an outside click and restores trigger focus", async () => {
    renderButton();
    const trigger = screen.getByRole("button", { name: "导入" });

    fireEvent.click(trigger);
    await waitFor(() => expect(screen.getAllByRole("menuitem")[0]).toHaveFocus());
    fireEvent.click(document.body);

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveFocus();
  });

  it("reuses a copied mobile file and the selected stages after consent", async () => {
    pickPersistedFileMock.mockResolvedValue({ path: "/picked/big.mp4", durationMs: 9000 });
    addLocalMock.mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce(undefined);
    renderButton();
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /选择处理步骤/ }));
    const ocr = screen.getByRole("menuitemcheckbox", { name: /识别课件文字/ });
    await waitFor(() => expect(ocr).toBeEnabled());
    fireEvent.click(ocr);
    fireEvent.click(screen.getByRole("menuitem", { name: /上传本地视频/ }));
    const repair = await screen.findByRole("button", { name: "AI 修复" });
    expect(addLocalMock).toHaveBeenCalledTimes(1);
    fireEvent.click(repair);
    await waitFor(() => expect(addLocalMock).toHaveBeenCalledTimes(2));
    expect(addLocalMock.mock.calls[1]).toEqual(addLocalMock.mock.calls[0]);
    expect(addLocalMock.mock.calls[1][3].importStages.slidesOcr).toBe(false);
    expect(pickPersistedFileMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("puts what is imported into the folder that is open (#177)", async () => {
    isMobileMock.mockReturnValue(false);
    pickPersistedFileMock.mockResolvedValue({ path: "/clip.mp4", durationMs: null });
    pickDirectoryPathMock.mockResolvedValue("/folder");
    scanFolderMock.mockResolvedValue([{ path: "/folder/a.mp4", name: "a" }]);
    renderButton(undefined, "ch1");

    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /上传本地视频/ }));
    await waitFor(() =>
      expect(addLocalMock).toHaveBeenCalledWith("course-1", "/clip.mp4", null, { folderId: "ch1" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /导入整个文件夹/ }));
    fireEvent.click(await screen.findByRole("button", { name: /导入.*1/ }));
    await waitFor(() =>
      expect(addLocalBatchMock).toHaveBeenCalledWith("course-1", ["/folder/a.mp4"], { folderId: "ch1" }),
    );
  });

  it("retries into the folder it was started from, wherever the user is by then", async () => {
    pickPersistedFileMock.mockResolvedValue({ path: "/picked/big.mp4", durationMs: 9000 });
    addLocalMock.mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce(undefined);
    const { openFolder } = renderButton(undefined, "ch1");
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /上传本地视频/ }));
    const repair = await screen.findByRole("button", { name: "AI 修复" });
    openFolder(null);
    fireEvent.click(repair);
    await waitFor(() => expect(addLocalMock).toHaveBeenCalledTimes(2));
    expect(addLocalMock.mock.calls[1][3].folderId).toBe("ch1");
  });

  it("only retries the failed paths in a folder", async () => {
    isMobileMock.mockReturnValue(false);
    pickDirectoryPathMock.mockResolvedValue("/folder");
    scanFolderMock.mockResolvedValue([{ path: "/folder/a.mp4", name: "a" }, { path: "/folder/b.mp4", name: "b" }]);
    addLocalBatchMock.mockResolvedValueOnce({ videos: [], failed: [{ path: "/folder/b.mp4", error: "timeout" }] });
    renderButton();
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /导入整个文件夹/ }));
    fireEvent.click(await screen.findByRole("button", { name: /导入.*2/ }));
    fireEvent.click(await screen.findByRole("button", { name: "AI 修复" }));
    await waitFor(() => expect(addLocalBatchMock).toHaveBeenCalledTimes(2));
    expect(addLocalBatchMock.mock.calls[1][1]).toEqual(["/folder/b.mp4"]);
  });

  it("surfaces an import failure as a themed alert", async () => {
    pickPersistedFileMock.mockResolvedValue({ path: "/tmp/clip.mov", durationMs: 1 });
    addLocalMock.mockRejectedValue(new Error("磁盘已满"));

    renderButton();
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    fireEvent.click(screen.getByText("上传本地视频 / 音频").closest("button")!);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/导入失败/);
  });
});
