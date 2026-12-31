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
} = vi.hoisted(() => ({
  addLocalMock: vi.fn(),
  scanFolderMock: vi.fn(),
  addLocalBatchMock: vi.fn(),
  pickPersistedFileMock: vi.fn(),
  pickDirectoryPathMock: vi.fn(),
  isMobileMock: vi.fn(),
  getSettingMock: vi.fn(),
  setSettingMock: vi.fn(),
}));

vi.mock("@/lib/ipc", () => ({
  ipc: {
    settings: { get: getSettingMock, set: setSettingMock },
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
    setSettingMock.mockReset().mockResolvedValue(undefined);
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

  it("offers what works without a downloader on mobile", () => {
    isMobileMock.mockReturnValue(true);
    renderButton();
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    expect(screen.getByRole("menuitem", { name: /导入 B 站收藏夹/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /导入播放列表.*取字幕/ })).toBeInTheDocument();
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
