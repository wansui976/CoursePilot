import "@testing-library/jest-dom/vitest";
import i18n from "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ShellContext, type Shell } from "@/app/shell";
import { CommandPalette } from "./CommandPalette";
import { makeNav } from "./testNav";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    courses: { list: vi.fn() },
    folders: { searchAll: vi.fn() },
    onlineStudy: { search: vi.fn() },
    videos: { list: vi.fn() },
  },
}));
const openUrlMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: openUrlMock }));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

const course = {
  id: "c1",
  name: "机器学习",
  root_path: "/tmp/c",
  cover_image: null,
  created_at: 1,
  updated_at: 1,
  video_count: 2,
  sort_order: null,
  color: null,
};
const video = (id: string, title: string) => ({
  id,
  course_id: "c1",
  title,
  source_type: "local",
  source_uri: null,
  file_path: `/tmp/${id}.mp4`,
  duration_ms: 1000,
  width: null,
  height: null,
  order_index: 0,
  data_dir: "/tmp/d",
  processed_status: "done",
  created_at: 1,
  has_transcript: true,
});

function renderPalette(shell: Partial<Shell> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const fullShell = {
    selectCourse: vi.fn(),
    openQueuedVideo: vi.fn(),
    openSettingsCategory: vi.fn(),
    openVideoAt: vi.fn(),
    selectedVideo: undefined,
    selectedCourse: undefined,
    videoReturn: null,
    ...shell,
  } as unknown as Shell;
  const nav = makeNav();
  render(
    <QueryClientProvider client={client}>
      <ShellContext.Provider value={fullShell}>
        <CommandPalette nav={nav} />
      </ShellContext.Provider>
    </QueryClientProvider>,
  );
  return { shell: fullShell, nav };
}

function openPalette() {
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  return screen.getByRole("combobox");
}

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
  mockIpc.courses.list.mockResolvedValue([course]);
  mockIpc.videos.list.mockResolvedValue([video("v1", "01 梯度下降"), video("v2", "02 反向传播")]);
  mockIpc.folders.searchAll.mockReset().mockResolvedValue([]);
  mockIpc.onlineStudy.search.mockReset().mockResolvedValue([]);
});

describe("CommandPalette", () => {
  it("opens with ⌘K and finds videos across courses", async () => {
    const { shell } = renderPalette();
    const input = openPalette();
    fireEvent.change(input, { target: { value: "反向" } });
    const option = await screen.findByRole("option", { name: /02 反向传播/ });
    expect(option).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(shell.openQueuedVideo).toHaveBeenCalledWith(expect.objectContaining({ id: "v2" })));
    expect(screen.queryByTestId("command-palette")).not.toBeInTheDocument();
  });

  it("moves the selection with arrow keys and opens pages", async () => {
    const { nav } = renderPalette();
    const input = openPalette();
    fireEvent.change(input, { target: { value: "回收" } });
    await screen.findByRole("option", { name: "回收站" });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(nav.onOpenRecycleBin).toHaveBeenCalled());
  });

  it("offers a jump when a time is typed while a video is open", async () => {
    const current = video("v1", "01 梯度下降");
    const { shell } = renderPalette({ selectedVideo: current as unknown as Shell["selectedVideo"] });
    const input = openPalette();
    fireEvent.change(input, { target: { value: "12:30" } });
    fireEvent.click(await screen.findByRole("option", { name: /跳到 12:30/ }));
    await waitFor(() => expect(shell.openVideoAt).toHaveBeenCalledWith("v1", 750_000));
  });

  it("opens settings categories", async () => {
    const { shell } = renderPalette();
    const input = openPalette();
    fireEvent.change(input, { target: { value: "快捷键" } });
    fireEvent.click(await screen.findByRole("option", { name: /^快捷键设置/ }));
    await waitFor(() => expect(shell.openSettingsCategory).toHaveBeenCalledWith("shortcuts"));
  });

  it("searches notes and transcripts across courses and jumps to the line", async () => {
    mockIpc.folders.searchAll.mockResolvedValue([
      {
        course_id: "c1",
        course_name: "机器学习",
        video_id: "v2",
        title: "02 反向传播",
        folder_id: null,
        title_match: false,
        note_snippet: "链式法则把误差一层层传回去",
        transcript_hits: [{ start_ms: 65_000, snippet: "所以说链式法则是核心" }],
        transcript_count: 1,
      },
    ]);
    const { shell } = renderPalette();
    const input = openPalette();
    fireEvent.change(input, { target: { value: "链式法则" } });
    const line = await screen.findByRole("option", { name: /所以说链式法则是核心/ });
    expect(mockIpc.folders.searchAll).toHaveBeenCalledWith("链式法则");
    expect(line).toHaveTextContent("01:05");
    expect(line.querySelector("mark")).toHaveTextContent("链式法则");
    expect(screen.getByRole("option", { name: /链式法则把误差/ })).toHaveTextContent("笔记");
    fireEvent.click(line);
    await waitFor(() => expect(shell.openVideoAt).toHaveBeenCalledWith("v2", 63_500));
  });

  it("finds Bilibili online-study notes and opens Bilibili at that second", async () => {
    openUrlMock.mockResolvedValue(undefined);
    mockIpc.onlineStudy.search.mockResolvedValue([
      {
        id: "c1:BV1xx411c7mD:2",
        course_id: "c1",
        course_name: "机械制图",
        url: "https://www.bilibili.com/video/BV1xx411c7mD?p=2",
        title: "组合体三视图",
        ms: 430_000,
        snippet: "长对正、高平齐、宽相等",
      },
    ]);
    renderPalette();
    const input = openPalette();
    fireEvent.change(input, { target: { value: "高平齐" } });
    const hit = await screen.findByRole("option", { name: /长对正/ });
    expect(hit).toHaveTextContent("07:10");
    expect(hit).toHaveTextContent("B 站在线学习");
    fireEvent.click(hit);
    await waitFor(() =>
      expect(openUrlMock).toHaveBeenCalledWith("https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=430"),
    );
  });

  it("says when notes and transcripts could not be searched instead of showing nothing found", async () => {
    mockIpc.folders.searchAll.mockRejectedValueOnce(new Error("database is locked")).mockResolvedValue([]);
    renderPalette();
    fireEvent.change(openPalette(), { target: { value: "没有这个词" } });
    expect(await screen.findByText(/笔记和文稿没搜成：资料库正忙/)).toBeInTheDocument();
    expect(screen.queryByText("没有找到")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("没有找到")).toBeInTheDocument();
    expect(screen.queryByText(/没搜成/)).not.toBeInTheDocument();
  });

  it("does not run a content search for a single character or a time", async () => {
    renderPalette({ selectedVideo: video("v1", "01 梯度下降") as unknown as Shell["selectedVideo"] });
    const input = openPalette();
    fireEvent.change(input, { target: { value: "梯" } });
    fireEvent.change(input, { target: { value: "12:30" } });
    await screen.findByRole("option", { name: /跳到 12:30/ });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(mockIpc.folders.searchAll.mock.calls).toEqual([]);
  });
});
