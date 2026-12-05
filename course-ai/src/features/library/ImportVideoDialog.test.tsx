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
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: openUrlMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

function renderButton(onCreateFolder?: () => void) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  render(
    <QueryClientProvider client={queryClient}>
      <ImportVideoButton courseId="course-1" onCreateFolder={onCreateFolder} />
    </QueryClientProvider>,
  );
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

  it("saves a Bilibili episode and opens timestamped notes online on mobile", async () => {
    const url = "https://www.bilibili.com/video/BV1xx411c7mD?p=2";
    const key = "bilibili_online_course_course-1";
    setSettingMock.mockImplementation(async (_, value: string) => {
      getSettingMock.mockResolvedValue(value);
    });
    renderButton();

    async function openOnlineStudy() {
      fireEvent.click(screen.getByRole("button", { name: "导入" }));
      fireEvent.click(screen.getByRole("menuitem", { name: /B 站在线学习/ }));
      await screen.findByRole("dialog", { name: "B 站在线学习" });
    }

    await openOnlineStudy();
    const input = await screen.findByLabelText("B 站分享文案、视频长链接或 BV 号");
    expect(screen.getByText("暂不支持 b23.tv 短链自动展开。请先在浏览器打开短链，再复制 B 站视频页地址；也可以直接粘贴 BV 号。")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "https://bilibili.com.invalid/video/BV1xx411c7mD" } });
    fireEvent.click(screen.getByRole("button", { name: "保存视频链接" }));
    expect(screen.getByText(/请输入 B 站视频的完整地址/)).toBeInTheDocument();
    expect(setSettingMock).not.toHaveBeenCalled();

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
    expect(setSettingMock).toHaveBeenLastCalledWith(key, JSON.stringify([
      { url, title: "组合体三视图", startMs: 30000, notes: [{ ms: 430000, text: "从这一条线引投影" }] },
    ]));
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
    const key = "bilibili_online_course_course-1";
    getSettingMock.mockResolvedValue(JSON.stringify([
      { url, title: "三视图", notes: [{ ms: 10000, text: "第一条" }, { ms: 20000, text: "第二条" }] },
    ]));
    setSettingMock.mockImplementation(async (_, value: string) => {
      getSettingMock.mockResolvedValue(value);
    });
    renderButton();
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /B 站在线学习/ }));

    fireEvent.click(await screen.findByRole("button", { name: "删除 00:10 的笔记" }));
    await waitFor(() => expect(screen.queryByText("第一条")).not.toBeInTheDocument());
    expect(setSettingMock).toHaveBeenLastCalledWith(key, JSON.stringify([
      { url, title: "三视图", notes: [{ ms: 20000, text: "第二条" }] },
    ]));

    fireEvent.click(screen.getByRole("button", { name: "移除这个视频" }));
    expect(screen.getByText("这个视频下的 1 条笔记会一起删掉。")).toBeInTheDocument();
    expect(setSettingMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    await waitFor(() => expect(setSettingMock).toHaveBeenLastCalledWith(key, "[]"));
    expect(screen.queryByRole("button", { name: "打开 B 站" })).not.toBeInTheDocument();
  });

  it.each(["{", "null", "{\"not\":\"an array\"}", '[{"url":"https://example.com/video/BV1xx411c7mD","title":null,"notes":null},{"url":"https://www.bilibili.com/video/BV1xx411c7mD","title":null,"notes":null}]'])(
    "recovers from malformed saved online-study data (%s)",
    async (storedValue) => {
      getSettingMock.mockResolvedValue(storedValue);
      renderButton();
      fireEvent.click(screen.getByRole("button", { name: "导入" }));
      fireEvent.click(screen.getByRole("menuitem", { name: /B 站在线学习/ }));
      await screen.findByRole("dialog", { name: "B 站在线学习" });

      expect(await screen.findByLabelText("B 站分享文案、视频长链接或 BV 号")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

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
    expect(setSettingMock).toHaveBeenCalledTimes(1);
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

  it("passes the picked video's duration into addLocal", async () => {
    pickPersistedFileMock.mockResolvedValue({
      path: "/tmp/clip.mov",
      durationMs: 12_345,
    });

    renderButton();
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    fireEvent.click(screen.getByText("上传本地视频 / 音频").closest("button")!);

    await waitFor(() =>
      expect(addLocalMock).toHaveBeenCalledWith("course-1", "/tmp/clip.mov", 12_345),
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
