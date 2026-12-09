import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { usePlayer } from "@/stores/player";
import { PauseBoard } from "./PauseBoard";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: { ai: { boardNote: vi.fn(), boardDiscussion: vi.fn() } },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

/** jsdom 没有语音：装一个假的 speechSynthesis，记下念了什么，onend 由测试手动触发。 */
class FakeUtterance {
  text: string;
  lang = "";
  pitch = 1;
  rate = 1;
  voice: unknown = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(text: string) {
    this.text = text;
  }
}

function installSpeech() {
  const spoken: FakeUtterance[] = [];
  const synth = {
    getVoices: () => [{ lang: "zh-CN", name: "婷婷", localService: true }],
    speak: vi.fn((utterance: FakeUtterance) => spoken.push(utterance)),
    cancel: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  Object.defineProperty(window, "speechSynthesis", { value: synth, configurable: true });
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
  return { synth, spoken };
}

function uninstallSpeech() {
  Reflect.deleteProperty(window, "speechSynthesis");
  vi.unstubAllGlobals();
}

function renderBoard(playing: boolean) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <PauseBoard videoId="v1" playing={playing} />
    </QueryClientProvider>,
  );
  return {
    ...view,
    setPlaying: (next: boolean) =>
      view.rerender(
        <QueryClientProvider client={client}>
          <PauseBoard videoId="v1" playing={next} />
        </QueryClientProvider>,
      ),
  };
}

describe("暂停即板书", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    vi.useFakeTimers();
    usePlayer.setState({ currentMs: 664_000, durationMs: 1_583_000 });
    mockIpc.ai.boardNote.mockReset().mockResolvedValue({
      lines: ["随机梯度下降：每步只用一个小批量", "噪声换速度"],
      speech: ["随机梯度下降每一步只用一小批数据", "用一点噪声换来速度"],
      start_ms: 589_000,
      end_ms: 672_000,
    });
    mockIpc.ai.boardDiscussion.mockReset().mockResolvedValue({
      turns: [
        { speaker: "asker", text: "为什么不用全部数据？", say: "为什么不用全部数据" },
        { speaker: "doubter", text: "小批量算出来的梯度是错的吧", say: "小批量算出来的梯度是错的吧" },
        { speaker: "teacher", text: "不是错，是带噪声的估计，平均下来方向对。", say: "不是错，是带噪声的估计" },
      ],
      start_ms: 589_000,
      end_ms: 672_000,
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    uninstallSpeech();
  });

  it("停稳了才露出按钮，点了才请求、写出板书；继续播放就收起", async () => {
    const { setPlaying } = renderBoard(false);
    expect(screen.queryByRole("button", { name: "板书" })).toBeNull();
    act(() => vi.advanceTimersByTime(800));
    expect(mockIpc.ai.boardNote).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "板书" }));
    expect(mockIpc.ai.boardNote).toHaveBeenCalledWith("v1", 664_000);
    vi.useRealTimers();
    expect(await screen.findByText("噪声换速度")).toBeInTheDocument();
    expect(screen.getByText("09:49 – 11:12")).toBeInTheDocument();
    setPlaying(true);
    expect(screen.queryByRole("complementary", { name: "板书" })).toBeNull();
  });

  it("没有系统语音时不放「讲一遍」", async () => {
    renderBoard(false);
    act(() => vi.advanceTimersByTime(800));
    fireEvent.click(screen.getByRole("button", { name: "板书" }));
    vi.useRealTimers();
    await screen.findByText("噪声换速度");
    expect(screen.queryByRole("button", { name: "讲一遍" })).toBeNull();
    expect(screen.getByRole("button", { name: "听同学讨论" })).toBeInTheDocument();
  });

  it("讲一遍：逐行念口语版，念到哪行标哪行；停下、继续播放都掐掉", async () => {
    const { synth, spoken } = installSpeech();
    const { setPlaying } = renderBoard(false);
    act(() => vi.advanceTimersByTime(800));
    fireEvent.click(screen.getByRole("button", { name: "板书" }));
    vi.useRealTimers();
    await screen.findByText("噪声换速度");
    fireEvent.click(screen.getByRole("button", { name: "讲一遍" }));
    expect(spoken.map((u) => u.text)).toEqual(["随机梯度下降每一步只用一小批数据"]);
    expect(spoken[0].lang).toBe("zh-CN");
    const lines = screen.getAllByRole("listitem");
    expect(lines[0]).toHaveAttribute("data-speaking");
    act(() => spoken[0].onend?.());
    expect(spoken.map((u) => u.text)).toEqual(["随机梯度下降每一步只用一小批数据", "用一点噪声换来速度"]);
    expect(lines[0]).not.toHaveAttribute("data-speaking");
    expect(lines[1]).toHaveAttribute("data-speaking");
    fireEvent.click(screen.getByRole("button", { name: "停下" }));
    expect(lines[1]).not.toHaveAttribute("data-speaking");
    // 停下之后旧的 onend 不会接着念下一句。
    act(() => spoken[1].onend?.());
    expect(spoken).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "讲一遍" }));
    const cancels = synth.cancel.mock.calls.length;
    setPlaying(true);
    expect(synth.cancel.mock.calls.length).toBeGreaterThan(cancels);
  });

  it("听同学讨论：点了才请求，三个人各有标签、各用各的音高，能回到板书", async () => {
    const { spoken } = installSpeech();
    renderBoard(false);
    act(() => vi.advanceTimersByTime(800));
    fireEvent.click(screen.getByRole("button", { name: "板书" }));
    vi.useRealTimers();
    await screen.findByText("噪声换速度");
    expect(mockIpc.ai.boardDiscussion).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "听同学讨论" }));
    expect(mockIpc.ai.boardDiscussion).toHaveBeenCalledWith("v1", 664_000);
    expect(await screen.findByText("不是错，是带噪声的估计，平均下来方向对。")).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "课堂讨论" })).toBeInTheDocument();
    expect(screen.getByText("同学甲")).toBeInTheDocument();
    expect(screen.getByText("同学乙")).toBeInTheDocument();
    expect(screen.getByText("老师")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "讲一遍" }));
    act(() => spoken[0].onend?.());
    act(() => spoken[1].onend?.());
    expect(spoken.map((u) => u.text)).toEqual([
      "为什么不用全部数据",
      "小批量算出来的梯度是错的吧",
      "不是错，是带噪声的估计",
    ]);
    // 只有一个声音时靠音高分人：老师低、同学甲高。
    expect(spoken[2].pitch).toBeLessThan(spoken[0].pitch);

    fireEvent.click(screen.getByRole("button", { name: "回到板书" }));
    expect(screen.getByText("噪声换速度")).toBeInTheDocument();
  });
});
