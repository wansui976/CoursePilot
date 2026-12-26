import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { InkStroke, SlideInkChange, SlideInkPage } from "@/lib/ipc";
import { COORD_MAX } from "@/lib/ink";
import { inkSaver, useInkSaveError } from "@/lib/inkSaver";
import { notesCoordinator } from "@/lib/notesCoordinator";
import { qk } from "@/lib/queryKeys";
import { useInkPrefs } from "@/stores/inkPrefs";
import { useInlineAsk } from "@/stores/inlineAsk";
import { usePlayer } from "@/stores/player";
import { VideoPlayer } from ".";

const { mockIpc, picture } = vi.hoisted(() => {
  const list = () => vi.fn().mockResolvedValue([]);
  return {
    mockIpc: {
      translation: { list: list(), run: vi.fn(), cancel: vi.fn().mockResolvedValue(undefined) },
      transcripts: { list: list() },
      ai: { getChapters: list(), getNotes: vi.fn().mockResolvedValue(null), saveNotes: vi.fn().mockResolvedValue(undefined) },
      danmaku: { list: list() },
      clips: { list: list() },
      slides: { list: vi.fn(), image: vi.fn(), captureImage: vi.fn() },
      slideInk: { list: vi.fn(), marks: vi.fn(), save: vi.fn() },
      videos: {
        ensureCrop: vi.fn().mockResolvedValue({ insets: { top: 0, right: 0, bottom: 0, left: 0 }, detecting: false }),
        cancelCropDetect: vi.fn().mockResolvedValue(undefined),
      },
      stats: { logWatch: vi.fn().mockResolvedValue(undefined) },
    },
    /** 现在画面上放的是什么、课件图是什么（指纹）。 */
    picture: { video: "", slide: "" },
  };
});

vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("@/lib/platform", () => ({
  isIOS: () => false,
  isMobile: () => false,
  isAndroid: () => false,
  isTablet: () => false,
  isDesktop: () => true,
}));
vi.mock("@/lib/ink", async (original) => ({
  ...(await original<typeof import("@/lib/ink")>()),
  imageHash: (source: unknown) => (source instanceof HTMLVideoElement ? picture.video : picture.slide),
}));
vi.mock("../workspace/ink/composeInk", () => ({
  composeInk: vi.fn(async () => new Blob(["x"], { type: "image/jpeg" })),
  composeHandwriting: vi.fn(async () => new Blob(["x"], { type: "image/png" })),
}));
vi.mock("@/lib/assistantImages", async (original) => ({
  ...(await original<typeof import("@/lib/assistantImages")>()),
  prepareAssistantImage: vi.fn(async (blob: Blob) => `data:${blob.type};base64,AA==`),
}));
vi.mock("../workspace/notes/insertImages", async (original) => ({
  ...(await original<typeof import("../workspace/notes/insertImages")>()),
  storeNoteImage: vi.fn(async () => ({ id: "img1", src: "note-image:img1", width: 800, height: 450 })),
}));

const COURSEWARE = "00000000000000ff";
/** 同一页上多放出几行字：差 12 位。 */
const MORE_LINES = "0000000000000f00";
const TEACHER = "ffffffffffffff00";

const slide = (id: number, start: number, end: number) => ({
  id, video_id: "v1", image_path: `/${id}.jpg`, composed_path: null, start_ms: start, end_ms: end, page_no: id - 1, ocr_text: "", deck_page: null,
});
const stroke = (id: string): InkStroke => ({ id, tool: "pen", color: "red", size: 2, pts: [8000, 8000, 128, 9000, 8000, 128] });
const page = (id: string, anchor: "slide" | "frame", at_ms: number, frame_hash = COURSEWARE): SlideInkPage => ({
  id, video_id: "v1", anchor, at_ms, frame_hash, strokes: [stroke(`0-${id}`)],
});

let client: QueryClient;
let video: HTMLVideoElement;
let paused = true;

/** 舞台 1600×900，正好铺满 16:9 的画面。 */
async function open(pages: SlideInkPage[], slides = [slide(1, 0, 60_000), slide(2, 60_000, 120_000)]) {
  mockIpc.slides.list.mockResolvedValue(slides);
  mockIpc.slideInk.list.mockResolvedValue(pages);
  mockIpc.slideInk.marks.mockResolvedValue(pages.map((one) => one.at_ms));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <VideoPlayer src="http://127.0.0.1:1234/m/abc" videoId="v1" />
    </QueryClientProvider>,
  );
  video = view.container.querySelector("video")!;
  Object.defineProperties(video, {
    readyState: { configurable: true, value: 4 },
    videoWidth: { configurable: true, value: 1920 },
    videoHeight: { configurable: true, value: 1080 },
    paused: { configurable: true, get: () => paused },
    duration: { configurable: true, value: 120 },
  });
  fireEvent.loadedMetadata(video);
  // 笔迹、课件一个接一个地读（先问有没有写过字）：连着几拍都没有在读的才算读完，机器忙时一拍不够。
  for (let quiet = 0; quiet < 3; ) {
    await settle();
    quiet = client.isFetching() === 0 ? quiet + 1 : 0;
  }
  return view;
}

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

async function moveTo(seconds: number, hash = picture.video) {
  picture.video = hash;
  video.currentTime = seconds;
  fireEvent.seeking(video);
  fireEvent.seeked(video);
  await settle();
}

const overlay = () => screen.queryByTestId("stage-ink");
const inked = () => client.getQueryData<SlideInkPage[]>(qk.slideInk("v1"))!;
const saved = () => mockIpc.slideInk.save.mock.calls.map(([change]) => change as SlideInkChange);

async function startWriting() {
  fireEvent.click(await screen.findByRole("button", { name: "在画面上写字" }, { timeout: 2000 }));
  const layer = await screen.findByRole("group", { name: /上写字$/ });
  // 认画面是不是那页课件要读一张图，认完才落得下笔。
  await settle();
  await settle();
  return layer;
}

function draw(from: [number, number], to: [number, number], pointerType = "pen", pointerId = 1) {
  const stage = screen.getByTestId("ink-stage");
  const at = ([x, y]: [number, number]) => ({ clientX: x * 1600, clientY: y * 900 });
  const base = { pointerType, pointerId, button: 0, pressure: 0.6 };
  fireEvent.pointerDown(stage, { ...base, ...at(from), buttons: 1 });
  fireEvent.pointerMove(stage, { ...base, ...at(to), buttons: 1 });
  fireEvent.pointerUp(stage, { ...base, ...at(to), buttons: 0 });
}

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }));
  HTMLImageElement.prototype.decode = () => Promise.resolve();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1600, 900));
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1600);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(900);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  mockIpc.slides.image.mockReset().mockResolvedValue(new ArrayBuffer(1));
  mockIpc.slides.captureImage.mockReset().mockResolvedValue(new ArrayBuffer(1));
  mockIpc.slideInk.save.mockReset().mockResolvedValue(undefined);
  localStorage.clear();
  paused = true;
  picture.video = COURSEWARE;
  picture.slide = COURSEWARE;
  usePlayer.setState({ currentMs: 0, seekRequest: null, pendingSeek: null });
  useInkPrefs.setState({ tool: "pen", penColor: "red", penSize: 2, finger: false, penSeen: false, onVideo: true });
});

afterEach(async () => {
  await inkSaver.flush();
  useInkSaveError.setState({ error: null });
  vi.restoreAllMocks();
});

describe("播放时叠在画面上的手写", () => {
  it("放到写过的那页课件就露出来，翻到别的页收走", async () => {
    await open([page("p", "slide", 63_000)]);
    await moveTo(30);
    expect(overlay()).toBeNull();
    await moveTo(61);
    expect(overlay()).toBeInTheDocument();
    await moveTo(119);
    expect(overlay()).toBeInTheDocument();
    await moveTo(59);
    expect(overlay()).toBeNull();
  });

  it("镜头切到讲课的人先收起，切回课件再露出来；同一页多放出几行字不收", async () => {
    await open([page("p", "slide", 63_000)]);
    await moveTo(70, MORE_LINES);
    expect(overlay()).toBeInTheDocument();
    await moveTo(80, TEACHER);
    expect(overlay()).toBeNull();
    await moveTo(90, COURSEWARE);
    expect(overlay()).toBeInTheDocument();
  });

  it("到了该收、该露的那一刻自己醒，不等 timeupdate", async () => {
    await open([page("p", "slide", 3_000), page("f", "frame", 62_500)]);
    paused = false;
    await moveTo(59.95);
    expect(overlay()).toBeInTheDocument();
    // 到下一页的那一刻自己收走，再到写在画面上的那一刻前两秒露出来。
    video.currentTime = 60.01;
    await waitFor(() => expect(overlay()).toBeNull());
    video.currentTime = 60.5;
    await waitFor(() => expect(overlay()).toBeInTheDocument(), { timeout: 1500 });
  });

  it("只写在画面上的，前后两秒才露出来", async () => {
    await open([page("f", "frame", 30_000)]);
    for (const [seconds, shown] of [[27.9, false], [28.1, true], [31.9, true], [32, false]] as const) {
      await moveTo(seconds);
      expect(overlay() != null).toBe(shown);
    }
  });

  it("设置里关掉就不叠", async () => {
    await open([page("p", "slide", 3_000)]);
    await moveTo(10);
    expect(overlay()).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "播放设置", hidden: true }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "画面上显示我的手写", hidden: true }));
    expect(overlay()).toBeNull();
    expect(useInkPrefs.getState().onVideo).toBe(false);
  });

  it("没写过字：不出开关，不读笔迹和课件", async () => {
    mockIpc.slideInk.list.mockClear();
    mockIpc.slides.list.mockClear();
    await open([]);
    await moveTo(10);
    fireEvent.click(screen.getByRole("button", { name: "播放设置", hidden: true }));
    expect(screen.queryByRole("menuitemcheckbox", { name: "画面上显示我的手写", hidden: true })).toBeNull();
    expect(mockIpc.slideInk.list).not.toHaveBeenCalled();
    expect(mockIpc.slides.list).not.toHaveBeenCalled();
  });
});

describe("在暂停的画面上写", () => {
  it("画面就是那页课件：写进那页课件，能擦、能撤销", async () => {
    await open([page("p", "slide", 63_000)]);
    await moveTo(75);
    const layer = await startWriting();
    expect(layer).toHaveAccessibleName("在第 2 页课件上写字");
    // 工具在画面下面那一条里，控制栏让开。
    expect(layer.closest("[data-video-player]")!.querySelector("[data-ink-bar]")).toContainElement(
      screen.getByRole("button", { name: "写好了" }),
    );
    expect(screen.queryByRole("group", { name: "播放控制" })).toBeNull();
    draw([0.25, 0.25], [0.75, 0.25]);
    expect(inked()).toHaveLength(1);
    const [old, mine] = inked()[0].strokes;
    expect(mine.pts.slice(0, 2)).toEqual([Math.round(COORD_MAX * 0.25), Math.round(COORD_MAX * 0.25)]);
    await act(() => inkSaver.flush());
    expect(saved()).toMatchObject([{ id: "p", anchor: "slide", added: [mine], erased: [] }]);

    fireEvent.click(screen.getByRole("button", { name: "橡皮（碰到的整笔擦掉）" }));
    draw([0.52, 0.4], [0.52, 0.6]);
    expect(inked()[0].strokes).toEqual([mine]);
    fireEvent.keyDown(layer, { key: "z", ctrlKey: true });
    expect(inked()[0].strokes).toEqual([old, mine]);
  });

  it("要点一条条放出来的课件，停在半页也写进那一页", async () => {
    await open([]);
    await moveTo(75, MORE_LINES);
    expect(await startWriting()).toHaveAccessibleName("在第 2 页课件上写字");
    draw([0.1, 0.1], [0.2, 0.1]);
    // 记的是课件图的指纹，回到课件大图里不会说「课件重新截过」。
    expect(inked()).toMatchObject([{ anchor: "slide", at_ms: 63_000, frame_hash: COURSEWARE }]);
  });

  it("那页课件是同步来的、图还没到：没有图可比，按时段写进那一页", async () => {
    await open([], [slide(1, 0, 60_000), { ...slide(2, 60_000, 120_000), image_path: "" }]);
    await moveTo(75, TEACHER);
    mockIpc.slides.image.mockClear();
    expect(await startWriting()).toHaveAccessibleName("在第 2 页课件上写字");
    draw([0.1, 0.1], [0.2, 0.1]);
    expect(inked()).toMatchObject([{ anchor: "slide", at_ms: 63_000 }]);
    expect(mockIpc.slides.image).not.toHaveBeenCalled();
  });

  it("画面不是课件（切到讲课的人、实拍的黑板）：写在这一刻的画面上，不动那页课件", async () => {
    await open([page("p", "slide", 63_000)]);
    await moveTo(75.4, TEACHER);
    expect(await startWriting()).toHaveAccessibleName("在 01:15 的画面上写字");
    draw([0.1, 0.1], [0.2, 0.1]);
    expect(inked()).toHaveLength(2);
    expect(inked()[1]).toMatchObject({ anchor: "frame", at_ms: 75_400, frame_hash: TEACHER });
    // 课件上那笔这时没露出来，橡皮也碰不到。
    fireEvent.click(screen.getByRole("button", { name: "橡皮（碰到的整笔擦掉）" }));
    draw([0.52, 0.4], [0.52, 0.6]);
    expect(inked()[0].strokes).toHaveLength(1);
  });

  it("一两秒前后又停下来写：接在同一份上", async () => {
    await open([page("f", "frame", 30_000)], []);
    await moveTo(31);
    await startWriting();
    draw([0.1, 0.1], [0.2, 0.1]);
    expect(inked()).toHaveLength(1);
    expect(inked()[0].strokes).toHaveLength(2);
  });

  it("读不出视频的像素（iPad）：请后端截这一帧来比", async () => {
    picture.slide = TEACHER;
    await open([]);
    await moveTo(10, "");
    expect(await startWriting()).toHaveAccessibleName("在第 1 页课件上写字");
    expect(mockIpc.slides.captureImage).toHaveBeenCalledWith("v1", 10_000);
  });

  it("继续播放、跳转都收起；写好了的留在画面上", async () => {
    await open([]);
    await moveTo(75);
    await startWriting();
    draw([0.1, 0.1], [0.2, 0.1]);
    fireEvent.click(screen.getByRole("button", { name: "写好了" }));
    await settle();
    expect(screen.queryByTestId("ink-stage")).toBeNull();
    expect(overlay()).toBeInTheDocument();

    await startWriting();
    fireEvent.play(video);
    expect(screen.queryByTestId("ink-stage")).toBeNull();
    fireEvent.pause(video);
    await startWriting();
    fireEvent.seeking(video);
    expect(screen.queryByTestId("ink-stage")).toBeNull();
  });

  it("写字时点画面不会播放，Esc 只收起写字、不退出全屏", async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    await open([]);
    await moveTo(75);
    fireEvent.click(screen.getByRole("button", { name: "全屏", hidden: true }));
    const layer = await startWriting();
    fireEvent.click(screen.getByTestId("ink-stage"));
    fireEvent.click(screen.getByRole("button", { name: "荧光笔" }));
    expect(play).not.toHaveBeenCalled();
    fireEvent.keyDown(layer, { key: "Escape" });
    expect(screen.queryByTestId("ink-stage")).toBeNull();
    expect(document.querySelector("[data-video-fullscreen]")).toBeInTheDocument();
  });

  it("圈一块问 AI：交出这一刻的画面，收起写字、退出全屏，好看得到助手", async () => {
    useInlineAsk.setState({ pending: null });
    await open([]);
    await moveTo(75);
    fireEvent.click(screen.getByRole("button", { name: "全屏", hidden: true }));
    const layer = await startWriting();
    fireEvent.click(screen.getByRole("button", { name: /^圈一块/ }));
    const circleIt = () => {
      const stage = screen.getByTestId("ink-stage");
      const fire = (type: "pointerDown" | "pointerMove" | "pointerUp", x: number, y: number) =>
        fireEvent[type](stage, { pointerType: "touch", pointerId: 3, button: 0, clientX: x * 1600, clientY: y * 900 });
      fire("pointerDown", 0.2, 0.2);
      fire("pointerMove", 0.6, 0.2);
      fire("pointerMove", 0.6, 0.6);
      fire("pointerUp", 0.2, 0.6);
    };
    circleIt();
    // Esc 先取消圈，写字还开着。
    fireEvent.keyDown(layer, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "对圈住的这一块" })).toBeNull();
    expect(screen.getByTestId("ink-stage")).toBeInTheDocument();
    circleIt();
    expect(inked() ?? []).toEqual([]);
    fireEvent.click(within(screen.getByRole("group", { name: "对圈住的这一块" })).getByRole("button", { name: "问 AI" }));
    await waitFor(() => expect(screen.queryByTestId("ink-stage")).toBeNull());
    expect(mockIpc.slides.captureImage).toHaveBeenCalledWith("v1", 75_000);
    expect(useInlineAsk.getState().pending).toMatchObject({
      startMs: 75_000, template: "region", images: ["data:image/jpeg;base64,AA=="],
    });
    expect(document.querySelector("[data-video-fullscreen]")).toBeNull();
  });

  it("双指放大：视频跟着放大，收起时放回去", async () => {
    await open([]);
    await moveTo(75);
    await startWriting();
    const stage = screen.getByTestId("ink-stage");
    const touch = (type: "pointerDown" | "pointerMove", pointerId: number, clientX: number) =>
      fireEvent[type](stage, { pointerType: "touch", pointerId, button: 0, clientX, clientY: 450 });
    touch("pointerDown", 1, 700);
    touch("pointerDown", 2, 900);
    touch("pointerMove", 1, 600);
    touch("pointerMove", 2, 1000);
    await waitFor(() => expect(video.style.getPropertyValue("scale")).toBe("2"));
    expect(video.style.getPropertyValue("translate")).toBe("-800px -450px");
    fireEvent.click(screen.getByRole("button", { name: "写好了" }));
    expect(video.style.getPropertyValue("scale")).toBe("");
    expect(video.style.getPropertyValue("translate")).toBe("");
  });

  it("插进笔记：这一刻的画面连同笔迹，接在笔记末尾", async () => {
    const append = vi.spyOn(notesCoordinator, "appendBlocks").mockResolvedValue({ contentJson: "{}", appended: true });
    await open([]);
    await moveTo(75);
    await startWriting();
    draw([0.1, 0.1], [0.2, 0.1]);
    fireEvent.click(screen.getByRole("button", { name: "插进笔记" }));
    expect(await screen.findByRole("button", { name: "已插进笔记" })).toBeInTheDocument();
    expect(mockIpc.slides.captureImage).toHaveBeenCalledWith("v1", 75_000);
    expect(append).toHaveBeenCalledWith("v1", expect.anything());
  });

  it("手指划一道但没开「用手指写」：说一声怎么开", async () => {
    await open([]);
    await moveTo(75);
    const layer = await startWriting();
    draw([0.1, 0.1], [0.4, 0.1], "touch", 5);
    expect(within(layer).getByText("想用手指写，打开下面的「用手指写」")).toBeInTheDocument();
    expect(inked()).toEqual([]);
  });
});
