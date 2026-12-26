import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { createAppRouter } from "@/app/router";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadJob } from "@/lib/ipc";
import type { Course, Folder, Video } from "@/lib/types";
import { durKey, posKey } from "@/lib/playback";
import { readVideoResumeState, writeVideoResumeState } from "@/lib/resumeState";
import { displayTitle } from "@/lib/videoTitle";
import { useDownloads } from "@/stores/downloads";
import { useJobs } from "@/stores/jobs";
import { useAssistantUi } from "@/stores/assistant";
import { usePlayer } from "@/stores/player";

const { mockIpc, confirmMock } = vi.hoisted(() => ({
  confirmMock: vi.fn(),
  mockIpc: {
    courses: {
      list: vi.fn(),
      create: vi.fn(),
    },
    videos: {
      list: vi.fn(),
      mediaUrl: vi.fn(),
      cover: vi.fn(),
      updateTitle: vi.fn(),
      delete: vi.fn(),
    },
    folders: {
      list: vi.fn(),
      create: vi.fn(),
      rename: vi.fn(),
      setColor: vi.fn(),
      delete: vi.fn(),
      move: vi.fn(),
      reorder: vi.fn(),
      search: vi.fn(),
    },
    whisper: { list: vi.fn(async () => []), download: vi.fn() },
    pipeline: {
      asrReady: vi.fn(async () => false),
      prioritize: vi.fn(async () => false),
      process: vi.fn(),
      dismiss: vi.fn(),
      jobs: vi.fn(),
      active: vi.fn(),
      recorrect: vi.fn(),
    },
    ai: {
      generate: vi.fn(),
      getProfiles: vi.fn(),
      detectOllama: vi.fn(),
      lectureEstimate: vi.fn(),
    },
    localLlm: {
      status: vi.fn(async () => ({ supported: false, totalMemory: null, recommendedTier: null, slowTokensPerSecond: 8, models: [] })),
    },
    slides: {
      extract: vi.fn(),
    },
    downloads: {
      list: vi.fn(),
      enqueue: vi.fn(),
      cancel: vi.fn(),
      remove: vi.fn(),
    },
  },
}));
const settingsExitRequestMock = vi.hoisted(() =>
  vi.fn<(continuation: () => void) => void>(),
);

vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), confirm: confirmMock }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock("@/features/library/ImportVideoDialog", () => ({
  ImportVideoButton: ({ folderId, onCreateFolder }: { folderId: string | null; onCreateFolder?: () => void }) => (
    <>
      <button data-folder={folderId ?? "根目录"}>导入</button>
      {onCreateFolder && <button onClick={onCreateFolder}>新建文件夹</button>}
    </>
  ),
}));
vi.mock("@/features/workspace/RagSearchPanel", () => ({
  RagSearchPanel: () => <input aria-label="课程问答" placeholder="向这节课提问或搜索文稿" />,
}));
vi.mock("@/features/settings/SettingsPanel", () => ({
  SettingsPanel: ({
    onRegisterExitRequest,
  }: {
    onRegisterExitRequest?: (
      request: ((continuation: () => void) => void) | null,
    ) => void;
  }) => {
    onRegisterExitRequest?.(settingsExitRequestMock);
    return <div>设置面板</div>;
  },
}));
vi.mock("@/features/workspace/TabsPanel", () => ({
  TabsPanel: () => <aside>学习资料面板</aside>,
}));
vi.mock("@/features/player", () => ({
  VideoPlayer: () => <div aria-label="视频播放器">视频播放器</div>,
}));

const course: Course = {
  id: "course-1",
  name: "申论课程",
  root_path: "/tmp/course",
  cover_image: null,
  created_at: 1,
  updated_at: 1,
  video_count: 1,
  sort_order: null,
  color: null,
  folder_count: 0,
};

const otherCourse: Course = {
  id: "course-2",
  name: "数学课程",
  root_path: "/tmp/course-2",
  cover_image: null,
  created_at: 1,
  updated_at: 1,
  video_count: 1,
  sort_order: null,
  color: null,
  folder_count: 0,
};

const video: Video = {
  id: "video-1",
  course_id: course.id,
  title: "01.【申论之根】底层逻辑.mp4",
  source_type: "local",
  source_uri: null,
  file_path: "/tmp/video.mp4",
  duration_ms: 6_318_000,
  width: 1920,
  height: 1080,
  order_index: 0,
  data_dir: "/tmp/data",
  processed_status: "pending",
  created_at: 1,
  subtitle_path: null,
  subtitle_lang: null,
  subtitle_autocorrect: null,
  subtitle_missing: null,
  bilibili_cid: null,
  crop_top: null,
  crop_right: null,
  crop_bottom: null,
  crop_left: null,
  folder_id: null,
};

// Home 是根路由组件：先让路由器完成首轮匹配，渲染才是同步可断言的。
async function renderHome() {
  const router = createAppRouter();
  await router.load();
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
  };
}

describe("Home", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    // 本文件只测 Home 自身布局；助手停靠让位是集成测试的事，这里固定浮动态。
    useAssistantUi.setState({ open: false, side: "right", width: 380 });
    useJobs.getState().resetVideo(video.id);
    mockIpc.courses.list.mockResolvedValue([course, otherCourse]);
    // 已经配过大模型：首次使用向导不出现（它自己的用例单独测）。
    mockIpc.ai.getProfiles.mockResolvedValue([{ id: "p1" }]);
    mockIpc.videos.list.mockImplementation(async (courseId: string) =>
      courseId === course.id ? [video] : [],
    );
    mockIpc.videos.mediaUrl.mockResolvedValue("http://127.0.0.1:1234/m/video-1");
    mockIpc.videos.cover.mockResolvedValue([]);
    mockIpc.videos.updateTitle.mockResolvedValue({ ...video, title: "重命名.mp4" });
    mockIpc.videos.delete.mockResolvedValue(undefined);
    mockIpc.folders.list.mockReset().mockResolvedValue([]);
    mockIpc.folders.reorder.mockReset().mockResolvedValue(undefined);
    mockIpc.folders.move.mockReset().mockResolvedValue(undefined);
    mockIpc.folders.create.mockReset();
    mockIpc.folders.search.mockReset().mockResolvedValue({ hits: [], transcripts_included: false });
    mockIpc.pipeline.process.mockResolvedValue(undefined);
    mockIpc.pipeline.dismiss.mockReset().mockResolvedValue(undefined);
    mockIpc.pipeline.jobs.mockReset().mockResolvedValue([]);
    mockIpc.pipeline.active.mockReset().mockResolvedValue([]);
    mockIpc.pipeline.recorrect.mockReset().mockResolvedValue(undefined);
    confirmMock.mockReset().mockResolvedValue(true);
    settingsExitRequestMock.mockReset();
    mockIpc.ai.generate.mockResolvedValue(undefined);
    mockIpc.slides.extract.mockResolvedValue(0);
    mockIpc.downloads.list.mockReset().mockResolvedValue([]);
  });

  it("starts in light theme without an in-app macOS titlebar", async () => {
    const { container } = await renderHome();

    expect(container.firstElementChild).toHaveAttribute("data-theme", "light");
    expect(screen.getByRole("button", { name: "切换到夜晚模式" })).toBeInTheDocument();
    expect(screen.queryByText("course-ai")).not.toBeInTheDocument();
  });

  it("toggles to dark theme and stores the selection", async () => {
    const { container } = await renderHome();

    fireEvent.click(screen.getByRole("button", { name: "切换到夜晚模式" }));

    // 从按钮扩散的切色圆：新主题在圆盖满整屏时才落到 DOM（没有 View Transitions 的
    // 环境走覆盖层兜底路径），所以这里等它结算，而不是断言点击后立刻变色。
    await waitFor(() => {
      expect(container.firstElementChild).toHaveAttribute("data-theme", "dark");
    });
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
    expect(localStorage.getItem("course-ai-theme")).toBe("dark");
    expect(screen.getByRole("button", { name: "切换到白天模式" })).toBeInTheDocument();
  });

  it("initializes from a saved light theme", async () => {
    localStorage.setItem("course-ai-theme", "light");

    const { container } = await renderHome();

    expect(container.firstElementChild).toHaveAttribute("data-theme", "light");
    expect(screen.getByRole("button", { name: "切换到夜晚模式" })).toBeInTheDocument();
  });

  it("applies the chosen accent color as a CSS var on the app root", async () => {
    // .ca-app 在 CSS 里本地定义了 --accent，必须把强调色写成 .ca-app 的内联 style 才生效。
    localStorage.setItem("course-ai-accent", "purple");

    const { container } = await renderHome();
    const root = container.firstElementChild as HTMLElement;

    expect(root.style.getPropertyValue("--accent")).toBe("#7c3aed");
    // Tailwind primary 系列也应跟随强调色。
    expect(root.style.getPropertyValue("--color-primary")).toBe("#7c3aed");
  });

  it("applies the user's custom accent color as a CSS var on the app root", async () => {
    localStorage.setItem("course-ai-accent", "custom");
    localStorage.setItem("course-ai-custom-accent", "#123456");

    const { container } = await renderHome();
    const root = container.firstElementChild as HTMLElement;

    expect(root.style.getPropertyValue("--accent")).toBe("#123456");
    expect(root.style.getPropertyValue("--color-primary")).toBe("#123456");
  });

  it("shows the faithful course-library homepage after selecting a course", async () => {
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));

    // 标题层级：h1 是课程名（用户关心「我在哪个课程」），数量降为副标题。
    expect(await screen.findByRole("heading", { name: "申论课程" })).toBeInTheDocument();
    expect(await screen.findByText("1 个视频")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "课程视频" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "导入" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "网格视图" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "列表视图" })).toBeInTheDocument();
    expect(screen.getByText("待处理")).toBeInTheDocument();
    expect(screen.getAllByText("01:45:18").length).toBeGreaterThan(0);
  });

  it("toggles grid density between roomy and compact", async () => {
    await renderHome();
    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    await screen.findByText("1 个视频");

    // 默认舒适；点一下切成紧凑（grid 容器挂 data-density=compact）。
    const toggle = screen.getByRole("button", { name: "紧凑网格" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);
    expect(screen.getByLabelText("课程视频网格")).toHaveAttribute(
      "data-density",
      "compact",
    );
    // 开关的名字固定，状态只看 aria-pressed（读屏：「紧凑网格，已按下」）。
    expect(screen.getByRole("button", { name: "紧凑网格" })).toHaveAttribute("aria-pressed", "true");

    // 再点回舒适。
    fireEvent.click(screen.getByRole("button", { name: "紧凑网格" }));
    expect(screen.getByLabelText("课程视频网格")).toHaveAttribute(
      "data-density",
      "cozy",
    );
  });

  it("opens on a course overview when courses exist but none is selected", async () => {
    await renderHome();

    const courses = await screen.findByRole("region", { name: "全部课程" });
    // 标题下是统计行：课程数，以及已看完 / 总讲数。
    expect(screen.getByText("门课程").previousElementSibling).toHaveTextContent("2");
    expect(screen.getByText("/ 2")).toBeInTheDocument();
    // 有课程时不再显示「还没有课程」这种与侧栏自相矛盾的空态。
    expect(screen.queryByRole("heading", { name: "还没有课程" })).not.toBeInTheDocument();

    fireEvent.click(within(courses).getByRole("button", { name: "打开课程「数学课程」" }));
    expect(await screen.findByRole("heading", { name: "数学课程", level: 1 })).toBeInTheDocument();
  });

  it("opens the setup wizard once on a fresh install, before the library tour", async () => {
    mockIpc.courses.list.mockResolvedValue([]);
    mockIpc.ai.getProfiles.mockResolvedValue([]);
    mockIpc.ai.detectOllama.mockResolvedValue(null);
    mockIpc.ai.lectureEstimate.mockResolvedValue({
      tokens: { promptTokens: 1, cachedTokens: 0, completionTokens: 1, fromHistory: false, videos: 0 },
      costPerHourUsd: [0.06, 0.1],
    });
    await renderHome();
    const dialog = await screen.findByRole("dialog", { name: "开始之前" });
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "开始之前" })).toBeNull());
    expect(localStorage.getItem("course-ai-setup-wizard-done")).toBe("1");
  });

  it("keeps the add-course empty state when there are no courses", async () => {
    mockIpc.courses.list.mockResolvedValue([]);
    await renderHome();

    expect(await screen.findByRole("heading", { name: "课程库" })).toBeInTheDocument();
    // 侧栏的拖动排序也挂着一个 status 播报区：按空态自己的标题找它。
    const emptyState = (await screen.findByRole("heading", { name: "把第一门课放上来" }))
      .closest<HTMLElement>('[role="status"]')!;
    // 第一次打开：一块黑板写着要做的那一步。
    expect(emptyState).toHaveClass("ca-chalk-empty");
    expect(
      within(emptyState).getByRole("button", { name: "添加课程文件夹" }),
    ).toBeInTheDocument();
    expect(within(emptyState).queryByText(/从左侧选择/)).not.toBeInTheDocument();
  });

  it("doesn't pretend there are no courses when the list fails to load", async () => {
    mockIpc.courses.list.mockRejectedValueOnce(new Error("database locked"));
    mockIpc.courses.list.mockResolvedValue([]);
    await renderHome();

    const failed = (await screen.findByRole("heading", { name: "课程没读出来" }))
      .closest<HTMLElement>('[role="alert"]')!;
    expect(screen.queryByRole("heading", { name: "把第一门课放上来" })).not.toBeInTheDocument();
    fireEvent.click(within(failed).getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("heading", { name: "把第一门课放上来" })).toBeInTheDocument();
  });

  it("hides the duration chip instead of showing a fake 00:00", async () => {
    // 时长未知（DB 无、localStorage 也没记录）时不显示「00:00」误导用户。
    mockIpc.videos.list.mockImplementation(async (courseId: string) =>
      courseId === "course-1" ? [{ ...video, duration_ms: null }] : [],
    );

    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    await screen.findByText(displayTitle(video.title));

    expect(screen.queryByText("00:00")).not.toBeInTheDocument();
  });

  it("shows the chalkboard empty state with an import action when a selected course has no videos", async () => {
    mockIpc.videos.list.mockImplementation(async (courseId: string) =>
      courseId === "course-1" ? [] : [],
    );

    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));

    // 侧栏的拖动排序也挂着一个 status 播报区：按空态自己的标题找它。
    const emptyState = (await screen.findByRole("heading", { name: "还没有视频" })).closest<HTMLElement>(
      '[role="status"]',
    )!;
    expect(emptyState).toHaveClass("ca-chalk-empty");
    // 空态就地给「导入」入口，新用户不用去找右上角的按钮。
    expect(within(emptyState).getByRole("button", { name: "导入" })).toBeInTheDocument();
    // 页头不再放同一颗按钮。
    expect(screen.getAllByRole("button", { name: "导入" })).toHaveLength(1);
  });

  it("空课程导进第一个视频，「导入」搬到页头而不重挂", async () => {
    mockIpc.videos.list.mockResolvedValue([]);
    const { queryClient } = await renderHome();
    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    await screen.findByRole("heading", { name: "还没有视频" });
    const button = screen.getByRole("button", { name: "导入" });

    mockIpc.videos.list.mockResolvedValue([video]);
    await act(() => queryClient.invalidateQueries({ queryKey: ["videos"] }));

    await screen.findByText(displayTitle(video.title));
    expect(screen.queryByRole("heading", { name: "还没有视频" })).not.toBeInTheDocument();
    // 同一个元素换了位置、没有重挂：开着的菜单、对话框和失败提示都还在。
    expect(screen.getByRole("button", { name: "导入" })).toBe(button);
  });

  it("turns a selected course and video into the reference-style learning workspace", async () => {
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /底层逻辑/ }));

    expect(screen.getByRole("button", { name: "返回课程库" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "学习工作台" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: displayTitle(video.title) })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "开始处理" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("课程问答")).not.toBeInTheDocument();
    expect(await screen.findByLabelText("视频播放器")).toBeInTheDocument();
    expect(screen.getByLabelText("学习资料面板")).toBeInTheDocument();
    expect(screen.getByRole("separator", { name: "调整学习资料宽度" })).toBeInTheDocument();
  });

  it("resizes the study panel via inline grid-template-columns, not per-frame CSS var writes", async () => {
    // 拖动期间必须内联写 grid-template-columns 而不是每帧改 --study-panel-width：
    // 自定义属性向整棵工作台子树继承，每帧一写会让全量文稿 DOM（数千节点）做样式
    // 重算——这就是右侧打开文稿时拖动分隔条卡顿的来源。
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        cb(0);
        return 1;
      });
    try {
      localStorage.setItem("course-ai-study-panel-width", "480");
      await renderHome();
      fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
      fireEvent.click(await screen.findByRole("button", { name: /底层逻辑/ }));
      const separator = screen.getByRole("separator", {
        name: "调整学习资料宽度",
      });
      const wb = separator.parentElement as HTMLElement;

      fireEvent.pointerDown(separator, { clientX: 800 });
      fireEvent.pointerMove(window, { clientX: 700 });

      // 每帧只写内联 grid-template-columns（样式失效被限制在 .ca-wb 自身）……
      expect(wb.style.gridTemplateColumns).toBe("minmax(0, 1fr) 1px 580px");
      // ……继承型自定义属性保持拖动前的值，不再每帧变化。
      expect(wb.style.getPropertyValue("--study-panel-width")).toBe("480px");

      fireEvent.pointerUp(window);

      // 松手：撤掉内联覆盖，宽度交还给稳态的 CSS 变量。
      expect(wb.style.gridTemplateColumns).toBe("");
      expect(wb.style.getPropertyValue("--study-panel-width")).toBe("580px");
      expect(localStorage.getItem("course-ai-study-panel-width")).toBe("580");
    } finally {
      rafSpy.mockRestore();
    }
  });

  it("defaults the study panel width to 480 when nothing is saved", async () => {
    // 回归：Number(null) === 0 是有限数，曾被夹成下限 360，导致本意的默认 480 不可达。
    await renderHome();
    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /底层逻辑/ }));

    const separator = screen.getByRole("separator", {
      name: "调整学习资料宽度",
    });
    const wb = separator.parentElement as HTMLElement;
    expect(wb.style.getPropertyValue("--study-panel-width")).toBe("480px");
  });

  it("supports keyboard resizing and exposes the current panel width", async () => {
    await renderHome();
    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /底层逻辑/ }));

    const separator = screen.getByRole("separator", {
      name: "调整学习资料宽度",
    });
    expect(separator).toHaveAttribute("tabindex", "0");
    expect(separator).toHaveAttribute("aria-valuemin", "384");
    // 工作台可用 968px（1024 减 56px 工具栏），为播放器保留至少 320px、分隔线占 1px：右栏最大 647px。
    expect(separator).toHaveAttribute("aria-valuemax", "647");
    expect(separator).toHaveAttribute("aria-valuenow", "480");

    fireEvent.keyDown(separator, { key: "ArrowLeft" });
    expect(separator).toHaveAttribute("aria-valuenow", "504");
    expect(localStorage.getItem("course-ai-study-panel-width")).toBe("504");

    fireEvent.keyDown(separator, { key: "ArrowRight", shiftKey: true });
    expect(separator).toHaveAttribute("aria-valuenow", "432");

    fireEvent.keyDown(separator, { key: "Home" });
    expect(separator).toHaveAttribute("aria-valuenow", "384");

    fireEvent.keyDown(separator, { key: "End" });
    expect(separator).toHaveAttribute("aria-valuenow", "647");

    fireEvent.keyDown(separator, { key: "Enter" });
    expect(separator).toHaveAttribute("aria-valuenow", "480");
  });

  it("offers a continue-last banner after opening a video and returning to the library", async () => {
    localStorage.setItem(posKey(video.id), "600");
    localStorage.setItem(durKey(video.id), "3600");

    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    // 打开视频会记录「该课程最近打开的视频」……
    fireEvent.click(await screen.findByRole("button", { name: /底层逻辑/ }));
    await screen.findByRole("region", { name: "学习工作台" });
    fireEvent.click(screen.getByRole("button", { name: "返回课程库" }));

    // ……回到课程库后顶部给「继续学习」hero 卡，点击直达工作台（播放器自带断点续播）。
    const banner = await screen.findByRole("button", { name: /继续学习/ });
    expect(banner).toHaveTextContent(displayTitle(video.title));
    expect(banner).toHaveTextContent("从 10:00 继续");

    fireEvent.click(banner);
    expect(await screen.findByRole("region", { name: "学习工作台" })).toBeInTheDocument();
  });

  it("resumes from the overview in one step: no flash of the course page, one cover transition", async () => {
    localStorage.setItem(posKey(video.id), "600");
    localStorage.setItem(durKey(video.id), "3600");
    localStorage.setItem(`course-ai-last-video:${course.id}`, video.id);
    // 浏览器隔一两帧才拍旧画面：记下那一刻屏幕上是什么、哪个元素要放大。
    const captured: { coursePage: boolean; hero: string | undefined }[] = [];
    const start = vi.fn((update: () => Promise<void>) => {
      const finished = new Promise((resolve) => setTimeout(resolve, 30)).then(() => {
        const hero = [...document.querySelectorAll<HTMLElement>("[data-vt-video]")].find(
          (element) => element.style.viewTransitionName === "ca-hero",
        );
        captured.push({
          coursePage: screen.queryByLabelText("搜索本课程视频") !== null,
          hero: hero?.className,
        });
        return update();
      });
      return { finished, ready: Promise.resolve() };
    });
    Object.defineProperty(document, "startViewTransition", { configurable: true, value: start });
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 160, 90));
    try {
      await renderHome();
      fireEvent.click(await screen.findByRole("button", { name: /继续学习/ }));
      expect(await screen.findByRole("region", { name: "学习工作台" })).toBeInTheDocument();
      expect(usePlayer.getState().pendingSeek).toEqual({ videoId: video.id, ms: 600_000 });
      expect(captured).toEqual([{ coursePage: false, hero: "ca-resume-cover" }]);
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      rect.mockRestore();
      Reflect.deleteProperty(document, "startViewTransition");
      usePlayer.getState().clearPendingSeek();
    }
  });

  it("hides the continue banner when the last video was watched through", async () => {
    localStorage.setItem(posKey(video.id), "3600");
    localStorage.setItem(durKey(video.id), "3600");
    localStorage.setItem(`course-ai-last-video:${course.id}`, video.id);

    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    await screen.findByText(displayTitle(video.title));

    expect(
      screen.queryByRole("button", { name: /继续学习/ }),
    ).not.toBeInTheDocument();
  });

  it("does not show a separate continue-learning button for saved playback progress", async () => {
    localStorage.setItem(posKey(video.id), "600");
    localStorage.setItem(durKey(video.id), "3600");

    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    await screen.findByText(displayTitle(video.title));

    expect(
      screen.queryByRole("button", { name: `继续学习：${video.title}` }),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("已观看 17%")).toBeInTheDocument();
  });

  it("marks fully watched videos instead of leaving them identical to unwatched", async () => {
    // ratio ≥ 0.995 时进度条隐藏；没有任何标记的话「看完」和「没看过」长一样。
    localStorage.setItem(posKey(video.id), "3600");
    localStorage.setItem(durKey(video.id), "3600");

    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    await screen.findByText(displayTitle(video.title));

    expect(screen.queryByLabelText(/已观看/)).not.toBeInTheDocument();
    // 看完态只在信息行写「✓ 已看完」，封面上不再重复挂徽标。
    expect(screen.queryByText("已看完")).not.toBeInTheDocument();
    expect(screen.getByText(/✓ 已看完/)).toBeInTheDocument();
  });

  it("shows a loading skeleton while the course videos query is pending", async () => {
    // 查询挂起：不应闪现空态；顶栏课程名来自 courses 查询（已解析），正文是骨架。
    mockIpc.videos.list.mockImplementationOnce(() => new Promise(() => {}));

    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    expect(
      await screen.findByRole("status", { name: "正在加载课程视频" }),
    ).toBeInTheDocument();
  });

  it("clears the library search with the explicit clear button", async () => {
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    const search = await screen.findByLabelText("搜索本课程视频");
    fireEvent.change(search, { target: { value: "贝叶斯" } });

    const clear = screen.getByRole("button", { name: "清空搜索" });
    expect(clear).toBeInTheDocument();
    fireEvent.click(clear);

    expect(search).toHaveValue("");
    expect(screen.queryByRole("button", { name: "清空搜索" })).not.toBeInTheDocument();
  });

  it("shows the watched count and mini progress in the course subtitle", async () => {
    localStorage.setItem(posKey(video.id), "3600");
    localStorage.setItem(durKey(video.id), "3600");

    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    await screen.findByText(displayTitle(video.title));

    expect(screen.getByText("已看完 1 个")).toBeInTheDocument();
  });

  it("restores the saved study panel width for the selected video", async () => {
    writeVideoResumeState(video.id, { studyPanelWidth: 620 });

    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /底层逻辑/ }));

    expect(screen.getByLabelText("学习工作台响应布局")).toHaveStyle({
      "--study-panel-width": "620px",
    });
  });

  it("collapses the wide study panel and restores that state for the video", async () => {
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /底层逻辑/ }));

    const workbench = screen.getByLabelText("学习工作台响应布局");
    fireEvent.click(screen.getByRole("button", { name: "收起学习资料面板" }));

    expect(workbench).toHaveAttribute("data-panel-collapsed");
    expect(screen.queryByLabelText("学习资料面板")).not.toBeInTheDocument();
    expect(screen.queryByRole("separator", { name: "调整学习资料宽度" })).not.toBeInTheDocument();
    expect(readVideoResumeState(video.id).studyPanelCollapsed).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "展开学习资料面板" }));
    expect(workbench).not.toHaveAttribute("data-panel-collapsed");
    expect(screen.getByLabelText("学习资料面板")).toBeInTheDocument();
  });

  it("loads a saved collapsed study panel when reopening a video", async () => {
    writeVideoResumeState(video.id, { studyPanelCollapsed: true });
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /底层逻辑/ }));

    expect(screen.getByLabelText("学习工作台响应布局")).toHaveAttribute(
      "data-panel-collapsed",
    );
    expect(screen.getByRole("button", { name: "展开学习资料面板" })).toBeInTheDocument();
  });

  it("shows a rail with back button next to the learning workspace on wide screens", async () => {
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /底层逻辑/ }));

    expect(screen.getByRole("navigation", { name: "工具栏" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "返回课程库" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "学习工作台" })).toBeInTheDocument();
    expect(screen.getByLabelText("学习资料面板")).toBeInTheDocument();
  });

  it("collapses and expands the study panel from the workbench", async () => {
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /底层逻辑/ }));

    const wb = screen.getByLabelText("学习工作台响应布局");
    expect(wb).not.toHaveAttribute("data-panel-collapsed");
    expect(screen.getByLabelText("学习资料面板")).toBeInTheDocument();

    // 收起：右栏隐藏，出现展开把手。
    fireEvent.click(screen.getByRole("button", { name: "收起学习资料面板" }));
    expect(wb).toHaveAttribute("data-panel-collapsed");
    expect(screen.queryByLabelText("学习资料面板")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "展开学习资料面板" })).toBeInTheDocument();

    // 展开：右栏回来。
    fireEvent.click(screen.getByRole("button", { name: "展开学习资料面板" }));
    expect(screen.getByLabelText("学习资料面板")).toBeInTheDocument();
  });

  it("collapses the workbench sidebar by default and remembers expansion per view", async () => {
    const { container } = await renderHome();
    const app = container.firstElementChild as HTMLElement;
    // 课程库默认展开
    expect(app).toHaveAttribute("data-sidebar", "expanded");
    expect(screen.getByRole("complementary", { name: "课程侧栏" })).toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /底层逻辑/ }));
    // 工作台默认折叠:图标栏 + 返回按钮
    expect(app).toHaveAttribute("data-sidebar", "collapsed");
    expect(screen.getByRole("navigation", { name: "工具栏" })).toBeInTheDocument();

    // 展开工作台侧栏 → 记忆写入 localStorage
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏" }));
    expect(app).toHaveAttribute("data-sidebar", "expanded");
    expect(
      JSON.parse(localStorage.getItem("course-ai-sidebar-collapsed") as string),
    ).toEqual({ library: false, workbench: false });

    // 回课程库仍展开(分视图记忆互不影响)
    fireEvent.click(screen.getByRole("button", { name: /^申论课程/ }));
    expect(app).toHaveAttribute("data-sidebar", "expanded");
  });

  it("keeps every global action in a single column: the expanded sidebar replaces the rail", async () => {
    await renderHome();
    const sidebar = await screen.findByRole("complementary", { name: "课程侧栏" });
    // 展开时导航与课程在同一列；细 rail 只在收起时出现，同一个入口不会出现两次。
    expect(within(sidebar).getByRole("button", { name: "设置" })).toBeInTheDocument();
    expect(within(sidebar).getByRole("button", { name: "学习面板" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "设置" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "展开侧栏" })).not.toBeInTheDocument();
  });

  it("workbench expanded sidebar lists the course videos inline", async () => {
    localStorage.setItem(
      "course-ai-sidebar-collapsed",
      JSON.stringify({ library: false, workbench: false }),
    );
    await renderHome();
    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /底层逻辑/ }));

    const sidebar = screen.getByRole("complementary", { name: "课程侧栏" });
    expect(
      within(sidebar).getByRole("button", { name: /底层逻辑/ }),
    ).toHaveAttribute("aria-current", "page");
  });

  it("recovers backend processing tasks after the home view remounts", async () => {
    mockIpc.pipeline.active.mockResolvedValue([video]);
    mockIpc.pipeline.jobs.mockResolvedValue([
      {
        id: "asr-job",
        video_id: video.id,
        stage: "asr",
        status: "running",
        progress: 0.35,
        message: "恢复中的识别任务",
        started_at: null,
        finished_at: null,
      },
    ]);
    await renderHome();

    await waitFor(() => expect(mockIpc.pipeline.jobs).toHaveBeenCalledWith(video.id));
    fireEvent.click(screen.getByRole("button", { name: "处理队列" }));

    // 一级视图是按需加载的：等它挂上。
    const queuePage = await screen.findByLabelText("处理队列页面");
    expect(within(queuePage).getByText(displayTitle(video.title))).toBeInTheDocument();
    expect(within(queuePage).getByText("恢复中的识别任务")).toBeInTheDocument();
    expect(within(queuePage).getByText("35%")).toBeInTheDocument();
  });

  it("shows a retryable queue load error instead of an empty queue", async () => {
    mockIpc.pipeline.active
      .mockRejectedValueOnce(new Error("processing queue unavailable"))
      .mockResolvedValueOnce([]);
    await renderHome();

    fireEvent.click(screen.getByRole("button", { name: "处理队列" }));
    const queuePage = await screen.findByLabelText("处理队列页面");

    expect(await within(queuePage).findByRole("alert")).toHaveTextContent(
      "processing queue unavailable",
    );
    expect(within(queuePage).queryByText(/暂无正在处理的视频/)).not.toBeInTheDocument();

    const activeCallsBeforeRetry = mockIpc.pipeline.active.mock.calls.length;
    fireEvent.click(within(queuePage).getByRole("button", { name: "重试" }));

    await waitFor(() =>
      expect(mockIpc.pipeline.active.mock.calls.length).toBeGreaterThan(
        activeCallsBeforeRetry,
      ),
    );
    expect(await within(queuePage).findByText(/暂无正在处理的视频/)).toBeInTheDocument();
  });

  it("routes desktop sidebar navigation through the registered settings exit guard", async () => {
    await renderHome();
    const rail = await screen.findByRole("complementary", { name: "课程侧栏" });

    fireEvent.click(within(rail).getByRole("button", { name: "设置" }));
    expect(await screen.findByText("设置面板")).toBeInTheDocument();

    fireEvent.click(within(rail).getByRole("button", { name: "学习面板" }));

    expect(settingsExitRequestMock).toHaveBeenCalledOnce();
    expect(screen.getByText("设置面板")).toBeInTheDocument();

    const continuation = settingsExitRequestMock.mock.calls[0][0];
    act(() => continuation());

    expect(screen.queryByText("设置面板")).not.toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "学习面板" })).toBeInTheDocument();
  });

  it("guards course selection while settings has an unresolved draft", async () => {
    await renderHome();
    const rail = await screen.findByRole("complementary", { name: "课程侧栏" });
    const sidebar = await screen.findByRole("complementary", { name: "课程侧栏" });
    fireEvent.click(within(rail).getByRole("button", { name: "设置" }));

    fireEvent.click(within(sidebar).getByRole("button", { name: /^申论课程/ }));

    expect(settingsExitRequestMock).toHaveBeenCalledOnce();
    expect(screen.getByText("设置面板")).toBeInTheDocument();

    act(() => settingsExitRequestMock.mock.calls[0][0]());

    expect(screen.queryByText("设置面板")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "申论课程" })).toBeInTheDocument();
  });

  it("shows and retries a per-video jobs load error instead of waiting", async () => {
    mockIpc.pipeline.active.mockResolvedValue([video]);
    mockIpc.pipeline.jobs
      .mockRejectedValueOnce(new Error("jobs database unavailable"))
      .mockResolvedValueOnce([
        {
          id: "asr-job",
          video_id: video.id,
          stage: "asr",
          status: "running",
          progress: 0.4,
          message: "识别任务已恢复",
          started_at: null,
          finished_at: null,
        },
      ]);
    await renderHome();

    await waitFor(() => expect(mockIpc.pipeline.jobs).toHaveBeenCalledWith(video.id));
    fireEvent.click(screen.getByRole("button", { name: "处理队列" }));
    const queuePage = await screen.findByLabelText("处理队列页面");

    expect(await within(queuePage).findByText("任务进度读取失败")).toBeInTheDocument();
    expect(within(queuePage).getByRole("alert")).toHaveTextContent(
      "jobs database unavailable",
    );
    expect(within(queuePage).queryByText("等待中")).not.toBeInTheDocument();

    const jobsCallsBeforeRetry = mockIpc.pipeline.jobs.mock.calls.length;
    fireEvent.click(within(queuePage).getByRole("button", { name: "重试" }));

    await waitFor(() =>
      expect(mockIpc.pipeline.jobs.mock.calls.length).toBeGreaterThan(
        jobsCallsBeforeRetry,
      ),
    );
    expect(await within(queuePage).findByText("识别任务已恢复")).toBeInTheDocument();
  });

  it("starts processing from the homepage video card menu and shows the queue page", async () => {
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));

    expect(screen.getByRole("menuitem", { name: "修改标题" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "删除" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitem", { name: "开始处理" }));
    await waitFor(() => expect(mockIpc.pipeline.process).toHaveBeenCalledWith(video.id));

    fireEvent.click(screen.getByRole("button", { name: "处理队列" }));
    expect(
      within(screen.getByLabelText("处理队列页面")).getByText(displayTitle(video.title)),
    ).toBeInTheDocument();
  });

  it("shows a just-started video as processing before the video list refreshes", async () => {
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    expect(await screen.findByTestId("video-status-badge")).toHaveTextContent("待处理");
    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "开始处理" }));
    await waitFor(() => expect(mockIpc.pipeline.process).toHaveBeenCalledWith(video.id));

    // 列表缓存里仍是 pending（后端稍后才改状态），卡片不该继续显示「待处理」。
    await waitFor(() =>
      expect(screen.getByTestId("video-status-badge")).toHaveTextContent("处理中"),
    );
  });

  it("shows a queued video as failed once a stage fails, even before the list refreshes", async () => {
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "开始处理" }));
    await waitFor(() => expect(mockIpc.pipeline.process).toHaveBeenCalledWith(video.id));
    await waitFor(() =>
      expect(screen.getByTestId("video-status-badge")).toHaveTextContent("处理中"),
    );

    // 列表缓存仍是 pending；失败的视频留在队列里显示原因，卡片不能还说「处理中」。
    act(() => {
      useJobs.getState().setOne({
        video_id: video.id,
        job_id: "audio-job",
        stage: "audio",
        status: "failed",
        progress: 0,
        message: "Unsupported ASR audio export format: m4a",
      });
      useJobs.getState().setOne({
        video_id: video.id,
        job_id: "asr-job",
        stage: "asr",
        status: "pending",
        progress: 0,
        message: null,
      });
    });

    await waitFor(() =>
      expect(screen.getByTestId("video-status-badge")).toHaveTextContent("处理失败"),
    );
  });

  it("keeps queued videos visible and openable after switching courses", async () => {
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "开始处理" }));
    await waitFor(() => expect(mockIpc.pipeline.process).toHaveBeenCalledWith(video.id));

    fireEvent.click(await screen.findByRole("button", { name: /^数学课程/ }));
    fireEvent.click(screen.getByRole("button", { name: "处理队列" }));

    const queuePage = screen.getByLabelText("处理队列页面");
    const queuedTitle = within(queuePage).getByText(displayTitle(video.title));
    expect(queuedTitle).toBeInTheDocument();

    fireEvent.click(queuedTitle);

    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: displayTitle(video.title) }),
      ).toBeInTheDocument(),
    );
  });

  it("moves a video that is still waiting to be processed to the front when it is opened", async () => {
    await renderHome();
    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(displayTitle(video.title)) }));
    await waitFor(() => expect(mockIpc.pipeline.prioritize).toHaveBeenCalledWith(video.id));
  });

  it("lets the processing queue task list use the full main width", async () => {
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "开始处理" }));
    await waitFor(() => expect(mockIpc.pipeline.process).toHaveBeenCalledWith(video.id));

    fireEvent.click(
      within(screen.getByRole("navigation", { name: "工具栏" })).getByRole("button", {
        name: "处理队列",
      }),
    );

    const queuePage = screen.getByLabelText("处理队列页面");
    const queueTitle = within(queuePage).getByText(displayTitle(video.title));
    const queueList = queueTitle.closest(".flex-col");

    expect(queueTitle).toBeInTheDocument();
    expect(queueList).toHaveClass("w-full");
    expect(queueList).not.toHaveClass("max-w-3xl");
  });

  it("shows detailed ASR progress text in the processing queue page", async () => {
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "开始处理" }));
    await waitFor(() => expect(mockIpc.pipeline.process).toHaveBeenCalledWith(video.id));

    act(() => {
      useJobs.getState().setOne({
        video_id: video.id,
        job_id: "asr-job",
        stage: "asr",
        status: "running",
        progress: 0.42,
        message: "识别音频中",
      });
    });

    fireEvent.click(
      within(screen.getByRole("navigation", { name: "工具栏" })).getByRole("button", {
        name: "处理队列",
      }),
    );

    expect(screen.getByText("识别音频中")).toBeInTheDocument();
    expect(screen.getByText("42%")).toBeInTheDocument();
  });

  it("queue progress shows what the backend reported instead of running ahead on a timer", async () => {
    await renderHome();
    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "开始处理" }));
    await waitFor(() => expect(mockIpc.pipeline.jobs).toHaveBeenCalledWith(video.id));

    vi.useFakeTimers();
    try {
      fireEvent.click(
        within(screen.getByRole("navigation", { name: "工具栏" })).getByRole("button", {
          name: "处理队列",
        }),
      );
      const asrRunning = (progress: number) =>
        useJobs.getState().setOne({
          video_id: video.id,
          job_id: "asr-job",
          stage: "asr",
          status: "running",
          progress,
          message: "Whisper 识别中（zh）",
        });
      act(() => asrRunning(0.2));
      // 慢机器上的长课：Whisper 隔好几分钟才报下一个 5%。按时间估着往前爬的话，
      // 这时早跑到真进度前头了，下一条真进度一来就往回跳。
      act(() => vi.advanceTimersByTime(3 * 60_000));
      expect(screen.getByText("20%")).toBeInTheDocument();

      act(() => asrRunning(0.235));
      expect(screen.getByText("23%")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a late jobs snapshot does not pull back progress the queue already received", async () => {
    let resolveJobs: (rows: unknown[]) => void = () => {};
    mockIpc.pipeline.jobs.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveJobs = resolve;
        }),
    );
    await renderHome();
    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "开始处理" }));
    await waitFor(() => expect(mockIpc.pipeline.jobs).toHaveBeenCalledWith(video.id));

    act(() => {
      useJobs.getState().setOne({
        video_id: video.id,
        job_id: "asr-job",
        stage: "asr",
        status: "running",
        progress: 0.6,
        message: "Whisper 识别中（zh）",
      });
    });
    // 细进度只走事件、不落库，快照里只有进入识别时的 18%。
    await act(async () => {
      resolveJobs([
        {
          id: "asr-job",
          video_id: video.id,
          stage: "asr",
          status: "running",
          progress: 0.18,
          message: "Whisper 识别中（zh）",
          started_at: null,
          finished_at: null,
        },
      ]);
    });
    fireEvent.click(
      within(screen.getByRole("navigation", { name: "工具栏" })).getByRole("button", {
        name: "处理队列",
      }),
    );

    expect(screen.getByText("60%")).toBeInTheDocument();
  });

  it("refreshes has_transcript once when ASR finishes without LLM follow-ups", async () => {
    const { queryClient } = await renderHome();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    await screen.findByText(displayTitle(video.title));

    act(() => {
      useJobs.getState().setOne({
        video_id: video.id,
        job_id: "asr-running",
        stage: "asr",
        status: "running",
        progress: 0.5,
        message: null,
      });
    });
    expect(
      invalidate.mock.calls.filter(([filters]) =>
        Array.isArray(filters?.queryKey) && filters.queryKey[0] === "videos",
      ),
    ).toHaveLength(0);

    act(() => {
      useJobs.getState().setOne({
        video_id: video.id,
        job_id: "asr-done",
        stage: "asr",
        status: "done",
        progress: 1,
        message: null,
      });
      for (const stage of ["chapters", "summary", "notes", "quiz", "mindmap"]) {
        useJobs.getState().setOne({
          video_id: video.id,
          job_id: `${stage}-canceled`,
          stage,
          status: "canceled",
          progress: 0,
          message: null,
        });
      }
    });

    await waitFor(() =>
      expect(
        invalidate.mock.calls.filter(([filters]) =>
          Array.isArray(filters?.queryKey) && filters.queryKey[0] === "videos",
        ),
      ).toHaveLength(1),
    );

    act(() => {
      useJobs.getState().setOne({
        video_id: video.id,
        job_id: "asr-done",
        stage: "asr",
        status: "done",
        progress: 1,
        message: "重复终态事件",
      });
    });
    expect(
      invalidate.mock.calls.filter(([filters]) =>
        Array.isArray(filters?.queryKey) && filters.queryKey[0] === "videos",
      ),
    ).toHaveLength(1);
  });

  it("clears a recorrection failure when switching away from its course", async () => {
    const transcribedVideo = {
      ...video,
      processed_status: "done" as const,
      has_transcript: true,
    };
    mockIpc.videos.list.mockImplementation(async (courseId: string) =>
      courseId === course.id ? [transcribedVideo] : [],
    );
    mockIpc.pipeline.recorrect.mockRejectedValueOnce(new Error("纠错服务不可用"));
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重新纠错" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("纠错服务不可用");
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: /^数学课程/ }));

    await waitFor(() =>
      expect(screen.queryByText("纠错服务不可用")).not.toBeInTheDocument(),
    );
    expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    await screen.findByText(displayTitle(video.title));
    expect(screen.queryByText("纠错服务不可用")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
    expect(mockIpc.pipeline.recorrect).toHaveBeenCalledTimes(1);
  });

  it("explains the replacement and does not recorrect when cancelled", async () => {
    const transcribedVideo = {
      ...video,
      processed_status: "done" as const,
      has_transcript: true,
    };
    mockIpc.videos.list.mockImplementation(async (courseId: string) =>
      courseId === course.id ? [transcribedVideo] : [],
    );
    confirmMock.mockResolvedValue(false);
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重新纠错" }));

    await waitFor(() =>
      expect(confirmMock).toHaveBeenCalledWith(
        expect.stringContaining("会替换当前文稿"),
        expect.objectContaining({
          title: "重新纠正文稿？",
          okLabel: "确认重新纠错",
        }),
      ),
    );
    expect(mockIpc.pipeline.recorrect).not.toHaveBeenCalled();
  });

  it("keeps a pending recorrection guarded and preserves its error after returning", async () => {
    const transcribedVideo = {
      ...video,
      processed_status: "done" as const,
      has_transcript: true,
    };
    mockIpc.videos.list.mockImplementation(async (courseId: string) =>
      courseId === course.id ? [transcribedVideo] : [],
    );
    let failRecorrection!: (error: Error) => void;
    mockIpc.pipeline.recorrect.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          failRecorrection = reject;
        }),
    );
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重新纠错" }));
    await waitFor(() => expect(mockIpc.pipeline.recorrect).toHaveBeenCalledTimes(1));

    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));
    const pendingItem = screen.getByRole("menuitem", { name: "纠错中…" });
    expect(pendingItem).toBeDisabled();
    fireEvent.click(pendingItem);
    expect(mockIpc.pipeline.recorrect).toHaveBeenCalledTimes(1);

    fireEvent.click(await screen.findByRole("button", { name: /^数学课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    await screen.findByText(displayTitle(video.title));
    const guardedAfterReturn = screen.queryByRole("menuitem", { name: "纠错中…" });
    if (!guardedAfterReturn) {
      fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));
    }
    expect(screen.getByRole("menuitem", { name: "纠错中…" })).toBeDisabled();
    expect(mockIpc.pipeline.recorrect).toHaveBeenCalledTimes(1);

    await act(async () => failRecorrection(new Error("返回后仍应看到纠错失败")));
    expect(await screen.findByRole("alert")).toHaveTextContent("返回后仍应看到纠错失败");
    expect(screen.getByRole("menuitem", { name: "重新纠错" })).toBeEnabled();
  });

  it("keeps complete failure details and lets users retry or remove a failed task", async () => {
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "开始处理" }));
    await waitFor(() => expect(mockIpc.pipeline.process).toHaveBeenCalledWith(video.id));

    const fullError =
      "语音识别失败：模型文件校验未通过，请重新下载模型后再试。详细信息：checksum mismatch";
    act(() => {
      useJobs.getState().setOne({
        video_id: video.id,
        job_id: "asr-failed",
        stage: "asr",
        status: "failed",
        progress: 0.42,
        message: fullError,
      });
    });

    fireEvent.click(
      within(screen.getByRole("navigation", { name: "工具栏" })).getByRole("button", {
        name: "处理队列",
      }),
    );

    const error = screen.getByText(fullError);
    expect(error).toHaveClass("whitespace-pre-wrap", "break-words");
    // 失败的不再画进度条，写原因就够了。
    expect(
      screen.queryByRole("progressbar", { name: `${displayTitle(video.title)} 的处理进度` }),
    ).not.toBeInTheDocument();
    const processCalls = mockIpc.pipeline.process.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() =>
      expect(mockIpc.pipeline.process).toHaveBeenCalledTimes(processCalls + 1),
    );

    act(() => {
      useJobs.getState().setOne({
        video_id: video.id,
        job_id: "asr-failed-again",
        stage: "asr",
        status: "failed",
        progress: 0.42,
        message: fullError,
      });
    });
    mockIpc.pipeline.dismiss.mockRejectedValueOnce(new Error("任务移除失败"));
    fireEvent.click(screen.getByRole("button", { name: "移除" }));

    const removeError = (await screen.findByText("任务移除失败")).closest(
      '[role="alert"]',
    ) as HTMLElement;
    expect(removeError).toHaveTextContent("任务移除失败");
    expect(screen.getByText(displayTitle(video.title))).toBeInTheDocument();
    fireEvent.click(within(removeError).getByRole("button", { name: "重试" }));

    await waitFor(() => expect(mockIpc.pipeline.dismiss).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByText(displayTitle(video.title))).not.toBeInTheDocument(),
    );
  });

  it("renames a video through an inline editor instead of a browser prompt", async () => {
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    const trigger = await screen.findByRole("button", { name: /视频操作/ });
    fireEvent.click(trigger);
    const editTitle = screen.getByRole("menuitem", { name: "修改标题" });
    expect(editTitle).toHaveFocus();
    fireEvent.click(editTitle);

    const titleInput = screen.getByLabelText("视频标题");
    expect(titleInput).toHaveFocus();
    fireEvent.change(titleInput, { target: { value: "重命名.mp4" } });
    fireEvent.click(screen.getByRole("button", { name: "保存标题" }));

    await waitFor(() =>
      expect(mockIpc.videos.updateTitle).toHaveBeenCalledWith(video.id, "重命名.mp4"),
    );
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "视频标题" })).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it("does not steal focus after an asynchronous title save when the user moved on", async () => {
    let finishSave!: (updated: Video) => void;
    mockIpc.videos.updateTitle.mockImplementationOnce(
      () => new Promise<Video>((resolve) => {
        finishSave = resolve;
      }),
    );
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "修改标题" }));
    fireEvent.change(screen.getByLabelText("视频标题"), {
      target: { value: "异步重命名.mp4" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存标题" }));

    const search = screen.getByLabelText("搜索本课程视频");
    search.focus();
    expect(search).toHaveFocus();
    // 点了保存又失焦，只存一次。
    await waitFor(() => expect(mockIpc.videos.updateTitle).toHaveBeenCalledTimes(1));
    await act(async () => {
      finishSave({ ...video, title: "异步重命名.mp4" });
    });

    await waitFor(() => expect(screen.queryByRole("textbox", { name: "视频标题" })).not.toBeInTheDocument());
    expect(search).toHaveFocus();
  });

  it("keeps the rename box open with the reason when saving fails, and lets you try again", async () => {
    mockIpc.videos.updateTitle.mockRejectedValueOnce(new Error("名字没写进去"));
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "修改标题" }));
    const input = screen.getByRole("textbox", { name: "视频标题" });
    fireEvent.change(input, { target: { value: "新名字" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(await screen.findByText(/名字没写进去/)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "视频标题" })).toHaveValue("新名字");
    fireEvent.click(screen.getByRole("button", { name: "保存标题" }));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "视频标题" })).not.toBeInTheDocument());
    expect(screen.queryByText(/名字没写进去/)).not.toBeInTheDocument();
  });

  it("does not save when the name is unchanged, even if the stored title carries an extension", async () => {
    mockIpc.videos.updateTitle.mockClear();
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "修改标题" }));
    fireEvent.blur(screen.getByRole("textbox", { name: "视频标题" }));

    await waitFor(() => expect(screen.queryByRole("textbox", { name: "视频标题" })).not.toBeInTheDocument());
    expect(mockIpc.videos.updateTitle).not.toHaveBeenCalled();
  });

  describe("folders inside a course", () => {
    const chapter: Folder = {
      id: "ch1",
      course_id: "course-1",
      parent_id: null,
      name: "第1章",
      color: null,
      order_index: 0,
      created_at: 1,
      updated_at: 1,
    };
    const inside: Video = {
      ...video,
      id: "video-2",
      title: "1.1 PN结.mp4",
      order_index: 1,
      folder_id: "ch1",
    };

    beforeEach(() => {
      mockIpc.folders.list.mockImplementation(async (courseId: string) =>
        courseId === "course-1" ? [chapter] : [],
      );
      mockIpc.videos.list.mockImplementation(async (courseId: string) =>
        courseId === "course-1" ? [{ ...video, order_index: 2 }, inside] : [],
      );
    });

    it("shows folders first, opens one, and the breadcrumb leads back", async () => {
      await renderHome();
      fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
      const open = await screen.findByRole("button", { name: "打开文件夹 第1章" });
      // 根目录：文件夹 + 根目录的视频；文件夹里的视频不在这一层。
      expect(screen.getByText(displayTitle(video.title))).toBeInTheDocument();
      expect(screen.queryByText(displayTitle(inside.title))).not.toBeInTheDocument();
      expect(within(open).getByText("1 个视频")).toBeInTheDocument();

      fireEvent.click(open);
      expect(await screen.findByRole("heading", { name: "第1章" })).toBeInTheDocument();
      expect(screen.getByText(displayTitle(inside.title))).toBeInTheDocument();
      expect(screen.queryByText(displayTitle(video.title))).not.toBeInTheDocument();

      const crumbs = screen.getByRole("navigation", { name: "文件夹路径" });
      fireEvent.click(within(crumbs).getByRole("button", { name: "申论课程" }));
      expect(await screen.findByRole("heading", { name: "申论课程" })).toBeInTheDocument();
      expect(screen.getByText(displayTitle(video.title))).toBeInTheDocument();
    });

    it("imports into the open folder, and shows its downloads there (#177)", async () => {
      const job: DownloadJob = {
        id: "d1", batchId: "b1", courseId: "course-1", folderId: "ch1", url: "u1", title: "1.2 二极管.mp4",
        status: "queued", downloaded: 0, total: null, speed: null, eta: null, retryHeight: null,
        subtitle: null, subtitleWait: null, error: null, videoId: null, attempt: 1,
      };
      // 第二个的文件夹在下载期间删掉了：下完会落在根目录，占位也摆在那里。
      const orphan: DownloadJob = { ...job, id: "d2", folderId: "gone", title: "附录.mp4" };
      useDownloads.setState({ byId: { d1: job, d2: orphan }, order: ["d1", "d2"] });
      mockIpc.downloads.list.mockResolvedValue([job, orphan]);
      await renderHome();
      fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
      const open = await screen.findByRole("button", { name: "打开文件夹 第1章" });
      const placeholders = () =>
        screen.getAllByTestId("download-placeholder").map((card) => card.textContent);
      expect(screen.getByRole("button", { name: "导入" })).toHaveAttribute("data-folder", "根目录");
      expect(placeholders()).toEqual([expect.stringContaining("附录")]);

      fireEvent.click(open);
      expect(await screen.findByRole("heading", { name: "第1章" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "导入" })).toHaveAttribute("data-folder", "ch1");
      expect(placeholders()).toEqual([expect.stringContaining("1.2 二极管")]);
      useDownloads.setState({ byId: {}, order: [] });
    });

    it("creates a folder on the current level and goes straight into renaming it", async () => {
      const created: Folder = { ...chapter, id: "new", name: "新建文件夹", order_index: 3 };
      mockIpc.folders.create.mockResolvedValue(created);
      mockIpc.folders.rename.mockResolvedValue(undefined);
      await renderHome();
      fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
      await screen.findByRole("button", { name: "打开文件夹 第1章" });
      mockIpc.folders.list.mockResolvedValue([chapter, created]);

      // 「新建文件夹」收在「导入」菜单里（这里的导入按钮是桩，直接给出那一项）。
      fireEvent.click(screen.getByRole("button", { name: "新建文件夹" }));
      await waitFor(() =>
        expect(mockIpc.folders.create).toHaveBeenCalledWith("course-1", null, "新建文件夹"),
      );
      const name = await screen.findByRole("textbox", { name: "文件夹名称" });
      expect(name).toHaveFocus();
      fireEvent.change(name, { target: { value: "第2章" } });
      fireEvent.keyDown(name, { key: "Enter" });
      await waitFor(() => expect(mockIpc.folders.rename).toHaveBeenCalledWith("new", "第2章"));
    });

    it("moves a video into a folder from its menu", async () => {
      await renderHome();
      fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
      await screen.findByRole("button", { name: "打开文件夹 第1章" });
      fireEvent.click(screen.getAllByRole("button", { name: "视频操作" })[0]);
      fireEvent.click(screen.getByRole("menuitem", { name: "移动到…" }));

      const dialog = await screen.findByRole("dialog", { name: "移动 1 项到…" });
      // 当前就在根目录：根目录这一项不可选。
      expect(within(dialog).getByRole("radio", { name: /课程根目录/ })).toBeDisabled();
      fireEvent.click(await within(dialog).findByRole("radio", { name: "第1章" }));
      fireEvent.click(within(dialog).getByRole("button", { name: "移到这里" }));
      await waitFor(() =>
        expect(mockIpc.folders.move).toHaveBeenCalledWith("course-1", "ch1", [
          { kind: "video", id: "video-1" },
        ]),
      );
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    });

    it("selects with ⌘-click and shift-click, then moves the selection in one go", async () => {
      const extra: Video = { ...video, id: "video-3", title: "补充.mp4", order_index: 3 };
      mockIpc.videos.list.mockImplementation(async (courseId: string) =>
        courseId === "course-1" ? [{ ...video, order_index: 2 }, inside, extra] : [],
      );
      await renderHome();
      fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
      const folderCard = await screen.findByRole("button", { name: "打开文件夹 第1章" });
      // ⌘-click 不打开文件夹，而是进入选择模式并选中它。
      fireEvent.click(folderCard, { metaKey: true });
      expect(await screen.findByText("已选 1 项")).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "第1章" })).not.toBeInTheDocument();
      // Shift-click 最后一个视频：从文件夹到它整段选上（文件夹 + 两个根目录视频）。
      fireEvent.click(screen.getByRole("button", { name: `选择 ${displayTitle(extra.title)}` }), {
        shiftKey: true,
      });
      expect(screen.getByText("已选 3 项")).toBeInTheDocument();
      // 选择模式下普通点击也是勾选 / 取消。
      fireEvent.click(screen.getByRole("button", { name: `选择 ${displayTitle(video.title)}` }));
      expect(screen.getByText("已选 2 项")).toBeInTheDocument();

      const bar = screen.getByRole("toolbar", { name: "批量操作" });
      fireEvent.click(within(bar).getByRole("button", { name: /移动到/ }));
      const dialog = await screen.findByRole("dialog", { name: "移动 2 项到…" });
      // 被移动的文件夹自己不能作为目标。
      expect(await within(dialog).findByRole("radio", { name: "第1章" })).toBeDisabled();
      fireEvent.change(within(dialog).getByRole("combobox", { name: "课程" }), {
        target: { value: "course-2" },
      });
      fireEvent.click(within(dialog).getByRole("radio", { name: /课程根目录/ }));
      fireEvent.click(within(dialog).getByRole("button", { name: "移到这里" }));
      await waitFor(() =>
        expect(mockIpc.folders.move).toHaveBeenCalledWith(
          "course-2",
          null,
          expect.arrayContaining([
            { kind: "folder", id: "ch1" },
            { kind: "video", id: "video-3" },
          ]),
        ),
      );
      await waitFor(() => expect(screen.queryByRole("toolbar", { name: "批量操作" })).not.toBeInTheDocument());
    });

    it("starts processing every unprocessed video in a selection, folders included (#8)", async () => {
      const done: Video = { ...video, id: "video-4", title: "已处理.mp4", order_index: 4, processed_status: "done" };
      const deep: Video = { ...video, id: "video-5", title: "1.2 二极管.mp4", order_index: 5, folder_id: "ch1", processed_status: "failed" };
      mockIpc.videos.list.mockImplementation(async (courseId: string) =>
        courseId === "course-1" ? [{ ...video, order_index: 2 }, inside, done, deep] : [],
      );
      mockIpc.pipeline.process.mockClear();
      await renderHome();
      fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
      await screen.findByRole("button", { name: "打开文件夹 第1章" });
      fireEvent.click(screen.getByRole("button", { name: "选择" }));
      const bar = screen.getByRole("toolbar", { name: "批量操作" });
      expect(within(bar).getByRole("button", { name: "开始处理 0 个" })).toBeDisabled();
      fireEvent.click(within(bar).getByRole("button", { name: "全选" }));
      // 根目录的待处理视频 + 文件夹里的待处理和失败的；已处理完的不算。
      fireEvent.click(within(bar).getByRole("button", { name: "开始处理 3 个" }));
      await waitFor(() => expect(mockIpc.pipeline.process).toHaveBeenCalledTimes(3));
      expect(mockIpc.pipeline.process.mock.calls.map(([id]) => id).sort()).toEqual(
        ["video-1", "video-2", "video-5"].sort(),
      );
      expect(screen.queryByRole("toolbar", { name: "批量操作" })).not.toBeInTheDocument();
    });

    it("leaves selection mode when a search starts, so select-all cannot reach hidden videos", async () => {
      await renderHome();
      fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
      await screen.findByRole("button", { name: "打开文件夹 第1章" });
      fireEvent.click(screen.getByRole("button", { name: "选择" }));
      expect(screen.getByRole("toolbar", { name: "批量操作" })).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("搜索本课程视频"), { target: { value: "申论" } });
      await waitFor(() => expect(screen.queryByRole("toolbar", { name: "批量操作" })).not.toBeInTheDocument());
      // 清掉搜索也不会回到之前的选择。
      fireEvent.change(screen.getByLabelText("搜索本课程视频"), { target: { value: "" } });
      expect(screen.queryByText(/已选/)).not.toBeInTheDocument();
    });

    it("deletes a selection once, without trashing a video twice", async () => {
      confirmMock.mockResolvedValue(true);
      mockIpc.folders.delete.mockResolvedValue(undefined);
      await renderHome();
      fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
      await screen.findByRole("button", { name: "打开文件夹 第1章" });
      fireEvent.click(screen.getByRole("button", { name: "选择" }));
      fireEvent.click(screen.getByRole("button", { name: "选择 第1章" }));
      fireEvent.click(screen.getByRole("button", { name: `选择 ${displayTitle(video.title)}` }));
      const bar = screen.getByRole("toolbar", { name: "批量操作" });
      fireEvent.click(within(bar).getByRole("button", { name: "删除" }));
      await waitFor(() => expect(mockIpc.folders.delete).toHaveBeenCalledWith("ch1"));
      await waitFor(() => expect(mockIpc.videos.delete).toHaveBeenCalledWith("video-1"));
      // 文件夹里的 video-2 由删文件夹带走，不再单独删。
      expect(mockIpc.videos.delete).not.toHaveBeenCalledWith("video-2");
      const calls = confirmMock.mock.calls;
      expect(calls[calls.length - 1]?.[0]).toContain("共 2 个视频会移入回收站");
    });

    it("deletes a folder after a confirmation that mentions its videos", async () => {
      confirmMock.mockResolvedValue(true);
      mockIpc.folders.delete.mockResolvedValue(undefined);
      await renderHome();
      fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
      await screen.findByRole("button", { name: "打开文件夹 第1章" });
      fireEvent.click(screen.getByRole("button", { name: "文件夹操作" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "删除文件夹" }));
      await waitFor(() => expect(mockIpc.folders.delete).toHaveBeenCalledWith("ch1"));
      const calls = confirmMock.mock.calls;
      expect(calls[calls.length - 1]?.[0]).toContain("1 个视频会移入回收站");
    });
  });

  it("offers move up/down in the video menu as a keyboard-accessible reorder path", async () => {
    // 拖拽排序没有键盘替代（刻意去掉了 dnd-kit 的键盘支持），菜单里补上移/下移。
    const video2: Video = {
      ...video,
      id: "video-2",
      title: "02.第二课.mp4",
      order_index: 1,
    };
    mockIpc.videos.list.mockImplementation(async (courseId: string) =>
      courseId === "course-1" ? [video, video2] : [],
    );

    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    await screen.findByText(displayTitle(video2.title));

    fireEvent.click(screen.getAllByRole("button", { name: "视频操作" })[0]);
    // 第一个视频没有「上移」，只有「下移」。
    expect(screen.queryByRole("menuitem", { name: "上移" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "下移" }));

    // 排序以「一层」为单位：根目录（null）这一层的全部子项。
    await waitFor(() =>
      expect(mockIpc.folders.reorder).toHaveBeenCalledWith("course-1", null, [
        { kind: "video", id: "video-2" },
        { kind: "video", id: "video-1" },
      ]),
    );
  });

  it("sorts a level by the lecture numbers in its titles, and can undo it", async () => {
    // 后端按收到的顺序存；这里让列表跟着变，刷新后看到的就是排好的顺序。
    let listed: Video[] = [
      { ...video, id: "v10", title: "第十讲 总结.mp4", order_index: 0 },
      { ...video, id: "v2", title: "第二讲 方法.mp4", order_index: 1 },
      { ...video, id: "v1", title: "第一讲 绪论.mp4", order_index: 2 },
    ];
    mockIpc.videos.list.mockImplementation(async (courseId: string) =>
      courseId === "course-1" ? listed : [],
    );
    mockIpc.folders.reorder.mockImplementation(
      async (_course: string, _folder: string | null, items: { id: string }[]) => {
        listed = items.map(({ id }, order_index) => ({ ...listed.find((v) => v.id === id)!, order_index }));
      },
    );

    await renderHome();
    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: "按讲次排序" }));
    await waitFor(() =>
      expect(mockIpc.folders.reorder).toHaveBeenLastCalledWith("course-1", null, [
        { kind: "video", id: "v1" },
        { kind: "video", id: "v2" },
        { kind: "video", id: "v10" },
      ]),
    );

    // 排好了：按钮变成「撤销排序」，点了回到原来的顺序。
    fireEvent.click(await screen.findByRole("button", { name: "撤销排序" }));
    await waitFor(() =>
      expect(mockIpc.folders.reorder).toHaveBeenLastCalledWith("course-1", null, [
        { kind: "video", id: "v10" },
        { kind: "video", id: "v2" },
        { kind: "video", id: "v1" },
      ]),
    );
    expect(await screen.findByRole("button", { name: "按讲次排序" })).toBeInTheDocument();
  });

  it("does not offer lecture sorting when the order is already right", async () => {
    const video2: Video = { ...video, id: "video-2", title: "02.第二课.mp4", order_index: 1 };
    mockIpc.videos.list.mockImplementation(async (courseId: string) =>
      courseId === "course-1" ? [video, video2] : [],
    );
    await renderHome();
    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    await screen.findByText(displayTitle(video2.title));
    expect(screen.queryByRole("button", { name: "按讲次排序" })).not.toBeInTheDocument();
  });

  it("searches titles and notes from the topbar box and jumps to transcript hits", async () => {
    const video2: Video = {
      ...video,
      id: "video-2",
      title: "02.第二课.mp4",
      order_index: 1,
    };
    mockIpc.videos.list.mockImplementation(async (courseId: string) =>
      courseId === "course-1" ? [video, video2] : [],
    );
    const hit = (id: string, title: string, extra: object = {}) => ({
      video_id: id,
      title,
      folder_id: null,
      title_match: false,
      note_snippet: null,
      transcript_hits: [],
      transcript_count: 0,
      ...extra,
    });
    mockIpc.folders.search.mockImplementation(async (_course: string, _folder: string | null, query: string) => {
      if (query === "第二课") {
        return { hits: [hit("video-2", video2.title, { title_match: true })], transcripts_included: false };
      }
      if (query === "底层逻辑") {
        return {
          hits: [
            hit("video-1", video.title, {
              title_match: true,
              note_snippet: "…先讲清底层逻辑再做题…",
              transcript_hits: [{ start_ms: 125_000, snippet: "所谓底层逻辑就是" }],
              transcript_count: 4,
            }),
          ],
          transcripts_included: true,
        };
      }
      return { hits: [], transcripts_included: false };
    });
    const openAt = vi.spyOn(usePlayer.getState(), "requestOpenAt");

    await renderHome();
    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    await screen.findByText(displayTitle(video2.title));

    const search = screen.getByLabelText("搜索本课程视频");
    expect(search).toHaveAttribute("placeholder", "搜索标题和笔记");
    fireEvent.change(search, { target: { value: "第二课" } });
    const results = await screen.findByRole("list", { name: "搜索结果" });
    expect(within(results).getByRole("button", { name: `打开视频：${displayTitle(video2.title)}` })).toBeInTheDocument();
    expect(within(results).queryByText(/底层逻辑/)).not.toBeInTheDocument();
    expect(mockIpc.folders.search).toHaveBeenLastCalledWith("course-1", null, "第二课");
    // 搜索结果里没有拖动排序，也不出批量选择。
    expect(screen.queryByRole("button", { name: "选择" })).not.toBeInTheDocument();

    // 笔记和文稿命中都带上下文，关键词高亮；文稿还有更多时给出数量。
    fireEvent.change(search, { target: { value: "底层逻辑" } });
    expect(await screen.findByText("笔记")).toBeInTheDocument();
    const marks = (await screen.findAllByText("底层逻辑", { selector: "mark" })).length;
    expect(marks).toBeGreaterThanOrEqual(3);
    expect(screen.getByText("文稿里还有 3 处")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: `跳到 ${displayTitle(video.title)} 的 02:05` }));
    await waitFor(() => expect(openAt).toHaveBeenCalledWith("video-1", 125_000));
    openAt.mockRestore();
  });

  it("explains how to include transcripts when nothing matches, and Escape clears the search", async () => {
    mockIpc.folders.search.mockResolvedValue({ hits: [], transcripts_included: false });
    await renderHome();
    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    const search = await screen.findByLabelText("搜索本课程视频");
    fireEvent.change(search, { target: { value: "不存在的词" } });
    expect(await screen.findByText("没有匹配的视频")).toBeInTheDocument();
    expect(screen.getByText(/打开「也搜文稿」/)).toBeInTheDocument();

    fireEvent.keyDown(search, { key: "Escape" });
    expect(await screen.findByText(displayTitle(video.title))).toBeInTheDocument();
  });

  it("keeps the destructive delete action last in the video menu", async () => {
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));
    fireEvent.click(await screen.findByRole("button", { name: /视频操作/ }));

    const items = screen.getAllByRole("menuitem");
    expect(items[items.length - 1]).toHaveTextContent("删除");
  });

  it("keeps the status badge away from the video action menu", async () => {
    await renderHome();

    fireEvent.click(await screen.findByRole("button", { name: /^申论课程/ }));

    expect(await screen.findByLabelText("视频操作")).toHaveClass("top-3", "right-3");
    expect(screen.getByTestId("video-status-badge")).not.toHaveClass("absolute", "right-3");
  });
});
