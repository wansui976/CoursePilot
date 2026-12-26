import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { SlideInkChange, SlideInkPage } from "@/lib/ipc";
import { COORD_MAX } from "@/lib/ink";
import { inkSaver, useInkSaveError } from "@/lib/inkSaver";
import { notesCoordinator } from "@/lib/notesCoordinator";
import { qk } from "@/lib/queryKeys";
import { useInkPrefs } from "@/stores/inkPrefs";
import { useInlineAsk } from "@/stores/inlineAsk";
import { SlidesPanel } from "../SlidesPanel";
import { composeHandwriting, composeInk } from "./composeInk";

const { mockIpc, player, hash } = vi.hoisted(() => ({
  mockIpc: {
    slides: {
      list: vi.fn(),
      screenshots: vi.fn(),
      image: vi.fn(),
      deckStatus: vi.fn(),
      captureImage: vi.fn(),
    },
    slideInk: { list: vi.fn(), save: vi.fn(), marks: vi.fn(), readHandwriting: vi.fn() },
    ai: { getNotes: vi.fn(), saveNotes: vi.fn() },
  },
  player: { currentMs: 0, requestSeek: vi.fn() },
  hash: { value: "0123456789abcdef" },
}));

vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("@/stores/player", () => {
  const usePlayer = (selector: (s: typeof player) => unknown) => selector(player);
  usePlayer.getState = () => player;
  return { usePlayer };
});
// jsdom 没有画布：指纹给个定值，合成图和压缩换成假的。
vi.mock("@/lib/ink", async (original) => ({
  ...(await original<typeof import("@/lib/ink")>()),
  imageHash: () => hash.value,
}));
vi.mock("./composeInk", () => ({
  composeInk: vi.fn(async () => new Blob(["x"], { type: "image/jpeg" })),
  composeHandwriting: vi.fn(async () => new Blob(["x"], { type: "image/png" })),
}));
vi.mock("@/lib/assistantImages", async (original) => ({
  ...(await original<typeof import("@/lib/assistantImages")>()),
  prepareAssistantImage: vi.fn(async (blob: Blob) => `data:${blob.type};base64,AA==`),
}));
vi.mock("../notes/insertImages", async (original) => ({
  ...(await original<typeof import("../notes/insertImages")>()),
  storeNoteImage: vi.fn(async () => ({ id: "img1", src: "note-image:img1", width: 800, height: 450 })),
}));

const SLIDES = [
  { id: 1, video_id: "v1", image_path: "/1.jpg", composed_path: null, start_ms: 0, end_ms: 60_000, page_no: 0, ocr_text: "a", deck_page: null },
  { id: 2, video_id: "v1", image_path: "/2.jpg", composed_path: null, start_ms: 60_000, end_ms: 120_000, page_no: 1, ocr_text: "b", deck_page: null },
];

/** 舞台 1624×924、四边留 12：1600×900 的课件正好从 (12, 12) 铺到 (1612, 912)。 */
const at = (x: number, y: number) => ({ clientX: 12 + x * 1600, clientY: 12 + y * 900 });

let client: QueryClient;

async function openPage(page: number) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SlidesPanel videoId="v1" />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: `在第 ${page} 页上写字` }));
  await loadImage(page);
  return screen.getByRole("dialog");
}

async function loadImage(page: number) {
  const image = await within(screen.getByRole("dialog")).findByRole("img", { name: `第 ${page} 页` });
  Object.defineProperties(image, { naturalWidth: { value: 1600 }, naturalHeight: { value: 900 } });
  fireEvent.load(image);
}

function draw(from: ReturnType<typeof at>, to: ReturnType<typeof at>, pointerType = "pen", pointerId = 1) {
  const stage = screen.getByTestId("ink-stage");
  const base = { pointerType, pointerId, button: 0, pressure: 0.6 };
  fireEvent.pointerDown(stage, { ...base, ...from, buttons: 1 });
  fireEvent.pointerMove(stage, { ...base, ...to, buttons: 1 });
  fireEvent.pointerUp(stage, { ...base, ...to, buttons: 0 });
}

/** 拿「圈一块」圈出一个方框。 */
function circleAround(x0: number, y0: number, x1: number, y1: number, pointerType = "pen") {
  const stage = screen.getByTestId("ink-stage");
  const base = { pointerType, pointerId: 5, button: 0, pressure: 0.5 };
  fireEvent.pointerDown(stage, { ...base, ...at(x0, y0), buttons: 1 });
  for (const point of [at(x1, y0), at(x1, y1), at(x0, y1)]) fireEvent.pointerMove(stage, { ...base, ...point, buttons: 1 });
  fireEvent.pointerUp(stage, { ...base, ...at(x0, y1), buttons: 0 });
}

/** 缓存改了，界面要等一拍才跟上（Query 按批通知）。 */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

const inked = () => client.getQueryData<SlideInkPage[]>(qk.slideInk("v1"))!;
const saved = () => mockIpc.slideInk.save.mock.calls.map(([change]) => change as SlideInkChange);

describe("课件手写批注", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:slide", revokeObjectURL: () => {} }));
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1624);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(924);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    mockIpc.slides.list.mockReset().mockResolvedValue(SLIDES);
    mockIpc.slides.screenshots.mockReset().mockResolvedValue([]);
    mockIpc.slides.deckStatus.mockReset().mockResolvedValue(null);
    mockIpc.slides.image.mockReset().mockResolvedValue(new ArrayBuffer(1));
    mockIpc.slides.captureImage.mockReset().mockResolvedValue(new ArrayBuffer(1));
    mockIpc.slideInk.list.mockReset().mockResolvedValue([]);
    mockIpc.slideInk.save.mockReset().mockResolvedValue(undefined);
    mockIpc.slideInk.readHandwriting.mockReset();
    vi.mocked(composeInk).mockClear();
    vi.mocked(composeHandwriting).mockClear();
    useInlineAsk.setState({ pending: null });
    mockIpc.ai.getNotes.mockReset().mockResolvedValue(null);
    mockIpc.ai.saveNotes.mockReset().mockResolvedValue(undefined);
    player.requestSeek.mockReset();
    hash.value = "0123456789abcdef";
    useInkPrefs.setState({
      tool: "pen", penColor: "red", markerColor: "yellow", penSize: 2, markerSize: 2, finger: false, penSeen: false,
    });
  });

  afterEach(async () => {
    await inkSaver.flush();
    useInkSaveError.setState({ error: null });
    Reflect.deleteProperty(navigator, "maxTouchPoints");
    vi.restoreAllMocks();
  });

  it("用笔写一笔：锚在这页的时刻、按画面坐标存，撤销、重做跟着走", async () => {
    const dialog = await openPage(2);
    expect(within(dialog).getByRole("button", { name: "撤销" })).toBeDisabled();
    draw(at(0.25, 0.5), at(0.5, 0.5));

    const [page] = inked();
    expect(page).toMatchObject({ video_id: "v1", anchor: "slide", at_ms: 63_000, frame_hash: hash.value });
    expect(page.strokes).toHaveLength(1);
    const [stroke] = page.strokes;
    expect(stroke).toMatchObject({ tool: "pen", color: "red", size: 2 });
    expect(stroke.pts.slice(0, 2)).toEqual([Math.round(COORD_MAX * 0.25), Math.round(COORD_MAX * 0.5)]);
    expect(client.getQueryData(qk.slideInkMarks("v1"))).toEqual([63_000]);

    fireEvent.click(within(dialog).getByRole("button", { name: "撤销" }));
    expect(inked()[0].strokes).toEqual([]);
    expect(client.getQueryData(qk.slideInkMarks("v1"))).toEqual([]);
    fireEvent.keyDown(dialog, { key: "z", ctrlKey: true, shiftKey: true });
    expect(inked()[0].strokes).toEqual([stroke]);

    await act(() => inkSaver.flush());
    const { strokes: _, ...place } = inked()[0];
    expect(saved()).toEqual([{ ...place, added: [stroke], erased: [] }]);
  });

  it("手指默认不落笔，左右划翻页；打开「用手指写」才写", async () => {
    Object.defineProperty(navigator, "maxTouchPoints", { value: 5, configurable: true });
    const dialog = await openPage(1);
    draw(at(0.6, 0.5), at(0.3, 0.5), "touch");
    await waitFor(() => expect(within(dialog).getByRole("heading", { name: "第 2 / 2 页" })).toBeInTheDocument());
    expect(inked()).toEqual([]);

    await loadImage(2);
    // 上下划不是翻页，是想写字：说一声怎么开。
    draw(at(0.5, 0.2), at(0.52, 0.6), "touch");
    expect(within(dialog).getByText(/想用手指写/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "用手指写" }));
    expect(within(dialog).queryByText(/想用手指写/)).toBeNull();
    draw(at(0.5, 0.2), at(0.52, 0.6), "touch");
    expect(inked()[0].strokes).toHaveLength(1);
  });

  it("笔刚离开屏幕时手掌碰到不算；第二根手指放下来，写到一半的那笔作废", async () => {
    useInkPrefs.setState({ finger: true });
    await openPage(1);
    draw(at(0.2, 0.2), at(0.3, 0.2));
    draw(at(0.7, 0.7), at(0.8, 0.8), "touch", 2);
    expect(inked()[0].strokes).toHaveLength(1);

    const stage = screen.getByTestId("ink-stage");
    const later = (event: Event) => Object.defineProperty(event, "timeStamp", { value: performance.now() + 5_000 });
    const touch = (type: string, pointerId: number, place: ReturnType<typeof at>) =>
      act(() => {
        const event = new PointerEvent(type, { bubbles: true, pointerType: "touch", pointerId, button: 0, buttons: 1, ...place });
        later(event);
        stage.dispatchEvent(event);
      });
    touch("pointerdown", 5, at(0.2, 0.5));
    touch("pointermove", 5, at(0.25, 0.5));
    touch("pointerdown", 6, at(0.6, 0.5));
    touch("pointermove", 6, at(0.7, 0.5));
    touch("pointerup", 6, at(0.7, 0.5));
    touch("pointermove", 5, at(0.4, 0.5));
    touch("pointerup", 5, at(0.4, 0.5));
    expect(inked()[0].strokes).toHaveLength(1);
  });

  it("开着手指写、手掌先搭上来时，笔照样落笔，手掌那半笔不留", async () => {
    useInkPrefs.setState({ finger: true });
    await openPage(1);
    const stage = screen.getByTestId("ink-stage");
    const palm = { pointerType: "touch", pointerId: 9, button: 0, buttons: 1 };
    fireEvent.pointerDown(stage, { ...palm, ...at(0.8, 0.9) });
    fireEvent.pointerMove(stage, { ...palm, ...at(0.82, 0.9) });
    draw(at(0.1, 0.2), at(0.4, 0.2));
    fireEvent.pointerUp(stage, { ...palm, ...at(0.82, 0.9) });
    expect(inked()[0].strokes).toHaveLength(1);
    expect(inked()[0].strokes[0].pts[0]).toBe(Math.round(COORD_MAX * 0.1));
  });

  it("橡皮碰到哪笔擦哪笔，撤销回到原来的次序", async () => {
    const dialog = await openPage(1);
    draw(at(0.1, 0.2), at(0.4, 0.2));
    draw(at(0.1, 0.6), at(0.4, 0.6));
    await settle();
    const before = inked()[0].strokes;
    fireEvent.click(within(dialog).getByRole("button", { name: /橡皮/ }));
    draw(at(0.25, 0.1), at(0.25, 0.3));
    expect(inked()[0].strokes).toEqual([before[1]]);
    fireEvent.keyDown(dialog, { key: "z", metaKey: true });
    expect(inked()[0].strokes).toEqual(before);
  });

  it("笔迹没读出来之前不落笔，免得和库里那页重复", async () => {
    let finish!: (pages: SlideInkPage[]) => void;
    mockIpc.slideInk.list.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await openPage(1);
    draw(at(0.1, 0.2), at(0.4, 0.2));
    expect(client.getQueryData(qk.slideInk("v1"))).toBeUndefined();
    await act(async () => finish([]));
    await settle();
    draw(at(0.1, 0.2), at(0.4, 0.2));
    expect(inked()).toHaveLength(1);
  });

  it("存不上时说原因，重试存得上就收起", async () => {
    mockIpc.slideInk.save.mockRejectedValueOnce(new Error("no space left"));
    const dialog = await openPage(1);
    draw(at(0.1, 0.2), at(0.4, 0.2));
    await act(() => inkSaver.flush());
    const alert = within(dialog).getByRole("alert");
    fireEvent.click(within(alert).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(within(dialog).queryByRole("alert")).toBeNull());
    expect(saved()).toHaveLength(2);
  });

  it("插进笔记：图和时间接在末尾，留在大图里", async () => {
    const dialog = await openPage(2);
    draw(at(0.1, 0.2), at(0.4, 0.2));
    fireEvent.click(within(dialog).getByRole("button", { name: "插进笔记" }));
    expect(await within(dialog).findByRole("button", { name: "已插进笔记" })).toBeInTheDocument();
    await act(() => notesCoordinator.flush("v1"));
    const document = JSON.parse(mockIpc.ai.saveNotes.mock.calls[0][1]);
    const text = JSON.stringify(document);
    expect(text).toContain("note-image:img1");
    expect(text).toContain("60000");
  });

  it("点时间关掉大图、跳到这页讲的时候", async () => {
    const dialog = await openPage(2);
    fireEvent.click(within(dialog).getByRole("button", { name: "跳到 01:00" }));
    expect(player.requestSeek).toHaveBeenCalledWith(60_000);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("课件重截过、画面变了：说一声，可以换到写的那一刻的原画面", async () => {
    const stroke = { id: "s1", tool: "pen", color: "red", size: 2, pts: [100, 100, 128, 900, 900, 128] };
    mockIpc.slideInk.list.mockResolvedValue([
      { id: "p1", video_id: "v1", anchor: "slide", at_ms: 63_000, frame_hash: "fedcba9876543210", strokes: [stroke] },
    ]);
    const dialog = await openPage(2);
    fireEvent.click(await within(dialog).findByRole("button", { name: "在原画面上看" }));
    await waitFor(() => expect(mockIpc.slides.captureImage).toHaveBeenCalledWith("v1", 63_000));
    expect(await within(dialog).findByRole("button", { name: "回到课件页" })).toBeInTheDocument();
  });

  it("开着大图时别的设备的笔迹同步进来：两边的都在，自己写的只交自己那几笔", async () => {
    const theirs = { id: "a-1", tool: "pen", color: "blue", size: 2, pts: [100, 100, 128, 900, 900, 128] };
    const place = { id: "p1", video_id: "v1", anchor: "slide", at_ms: 3_000, frame_hash: "" };
    mockIpc.slideInk.list.mockResolvedValueOnce([{ ...place, strokes: [] }]);
    await openPage(1);
    draw(at(0.1, 0.2), at(0.4, 0.2));
    const [mine] = inked()[0].strokes;
    mockIpc.slideInk.list.mockResolvedValue([{ ...place, strokes: [theirs] }]);
    await act(() => client.invalidateQueries());
    expect(inked()[0].strokes).toEqual([theirs, mine]);
    await act(() => inkSaver.flush());
    expect(saved()).toEqual([{ ...place, added: [mine], erased: [] }]);
  });

  it("← → 翻页，撤销只动这一页自己写的", async () => {
    const dialog = await openPage(1);
    draw(at(0.1, 0.2), at(0.4, 0.2));
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(within(dialog).getByRole("heading", { name: "第 2 / 2 页" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "撤销" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "下一页" })).toBeDisabled();
    fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    expect(within(dialog).getByRole("button", { name: "撤销" })).toBeEnabled();
  });

  describe("圈一块", () => {
    const menu = () => screen.queryByRole("group", { name: "对圈住的这一块" });
    const pickLasso = (dialog: HTMLElement) =>
      fireEvent.click(within(dialog).getByRole("button", { name: /^圈一块/ }));

    it("圈完不留墨；没写字的地方不给「转成文字」，点一下空处就取消", async () => {
      const dialog = await openPage(1);
      pickLasso(dialog);
      circleAround(0.2, 0.2, 0.6, 0.6);
      expect(menu()).toBeInTheDocument();
      expect(within(menu()!).queryByRole("button", { name: "转成文字" })).toBeNull();
      expect(inked()).toEqual([]);

      draw(at(0.9, 0.9), at(0.9, 0.9));
      expect(menu()).toBeNull();
    });

    it("手指也能圈，不会当成翻页", async () => {
      const dialog = await openPage(1);
      pickLasso(dialog);
      circleAround(0.7, 0.2, 0.2, 0.6, "touch");
      expect(menu()).toBeInTheDocument();
      expect(within(dialog).getByRole("img", { name: "第 1 页" })).toBeInTheDocument();
    });

    it("拿着「圈一块」时，触控笔的橡皮头照样擦", async () => {
      const dialog = await openPage(1);
      draw(at(0.3, 0.3), at(0.4, 0.3));
      await settle();
      pickLasso(dialog);
      const stage = screen.getByTestId("ink-stage");
      const base = { pointerType: "pen", pointerId: 9, button: 5, buttons: 32, pressure: 0.5 };
      fireEvent.pointerDown(stage, { ...base, ...at(0.35, 0.2) });
      fireEvent.pointerMove(stage, { ...base, ...at(0.35, 0.4) });
      fireEvent.pointerUp(stage, { ...base, ...at(0.35, 0.4), buttons: 0 });
      expect(inked()[0].strokes).toEqual([]);
      expect(menu()).toBeNull();
    });

    it("Esc 先取消圈，再按才关大图；换了工具就不算圈着", async () => {
      const dialog = await openPage(1);
      pickLasso(dialog);
      circleAround(0.2, 0.2, 0.6, 0.6);
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(menu()).toBeNull();
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      circleAround(0.2, 0.2, 0.6, 0.6);
      fireEvent.click(within(dialog).getByRole("button", { name: "橡皮（碰到的整笔擦掉）" }));
      expect(menu()).toBeNull();
      pickLasso(dialog);
      expect(menu()).toBeNull();
      fireEvent.keyDown(dialog, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("问 AI：圈的那块图连同时间交给助手，关掉大图", async () => {
      const dialog = await openPage(2);
      pickLasso(dialog);
      circleAround(0.2, 0.2, 0.6, 0.6);
      fireEvent.click(within(menu()!).getByRole("button", { name: "问 AI" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(vi.mocked(composeInk).mock.calls[0][3]).toHaveLength(8);
      expect(useInlineAsk.getState().pending).toMatchObject({
        text: "", startMs: 60_000, template: "region", images: ["data:image/jpeg;base64,AA=="],
      });
    });

    it("转成文字：只交圈里笔写的字，认出来能带着时间插进笔记", async () => {
      mockIpc.slideInk.readHandwriting.mockResolvedValue("步长太大会来回跳");
      const dialog = await openPage(2);
      draw(at(0.3, 0.3), at(0.4, 0.4));
      draw(at(0.8, 0.8), at(0.9, 0.9));
      fireEvent.click(within(dialog).getByRole("button", { name: "荧光笔" }));
      draw(at(0.3, 0.5), at(0.5, 0.5));
      pickLasso(dialog);
      circleAround(0.2, 0.2, 0.6, 0.6);
      fireEvent.click(await within(menu()!).findByRole("button", { name: "转成文字" }));
      expect(await within(menu()!).findByText("步长太大会来回跳")).toBeInTheDocument();
      expect(mockIpc.slideInk.readHandwriting).toHaveBeenCalledWith("v1", 60_000, "data:image/png;base64,AA==");
      expect(vi.mocked(composeHandwriting).mock.calls[0][0].map((s) => s.id)).toEqual([inked()[0].strokes[0].id]);

      const append = vi.spyOn(notesCoordinator, "appendBlocks").mockResolvedValue({} as never);
      fireEvent.click(within(menu()!).getByRole("button", { name: "插进笔记" }));
      expect(await within(menu()!).findByRole("button", { name: "已插进笔记" })).toBeInTheDocument();
      const [video, blocks] = append.mock.calls[0];
      expect(video).toBe("v1");
      expect(blocks).toHaveLength(1);
      expect(JSON.stringify(blocks[0])).toMatch(/timestamp.*步长太大会来回跳/s);
    });

    it("认不出来就在旁边说原因，重新圈一块又是新的", async () => {
      mockIpc.slideInk.readHandwriting.mockRejectedValue(new Error("没认出字来"));
      const dialog = await openPage(1);
      draw(at(0.3, 0.3), at(0.4, 0.4));
      pickLasso(dialog);
      circleAround(0.2, 0.2, 0.6, 0.6);
      fireEvent.click(await within(menu()!).findByRole("button", { name: "转成文字" }));
      expect(await within(menu()!).findByText(/没认出字来/)).toBeInTheDocument();
      circleAround(0.25, 0.25, 0.65, 0.65);
      expect(within(menu()!).queryByText(/没认出字来/)).toBeNull();
      expect(within(menu()!).getByRole("button", { name: "转成文字" })).toBeEnabled();
    });
  });
});
