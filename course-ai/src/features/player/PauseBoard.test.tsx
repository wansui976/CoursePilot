import "@testing-library/jest-dom/vitest";
import { Profiler } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { useFeynman } from "@/stores/feynman";
import { usePlayer } from "@/stores/player";
import { installSpeech, uninstallSpeech } from "@/test/fakeSpeech";
import { PauseBoard } from "./PauseBoard";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: { ai: { boardNote: vi.fn(), boardDiscussion: vi.fn() } },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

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
      topic: "小批量梯度下降",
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

  it("换我来讲：就读的那一段去讲给同学听，黑板收起来", async () => {
    useFeynman.setState({ request: null });
    renderBoard(false);
    act(() => vi.advanceTimersByTime(800));
    fireEvent.click(screen.getByRole("button", { name: "板书" }));
    vi.useRealTimers();
    await screen.findByText("噪声换速度");
    fireEvent.click(screen.getByRole("button", { name: "听同学讨论" }));
    fireEvent.click(await screen.findByRole("button", { name: "换我来讲" }));
    expect(useFeynman.getState().request).toMatchObject({
      topic: { kind: "passage", video_id: "v1", start_ms: 589_000, end_ms: 672_000, title: "小批量梯度下降" },
      title: "小批量梯度下降",
      cardVideoId: "v1",
      how: "classmate",
    });
    expect(screen.queryByRole("complementary")).toBeNull();
    useFeynman.getState().close();
  });

  it("讨论是空的：不放「换我来讲」", async () => {
    mockIpc.ai.boardDiscussion.mockResolvedValue({ topic: "开场", turns: [], start_ms: 0, end_ms: 9_000 });
    renderBoard(false);
    act(() => vi.advanceTimersByTime(800));
    fireEvent.click(screen.getByRole("button", { name: "板书" }));
    vi.useRealTimers();
    await screen.findByText("噪声换速度");
    fireEvent.click(screen.getByRole("button", { name: "听同学讨论" }));
    await screen.findByText("这一段太短，编不出讨论。");
    expect(screen.queryByRole("button", { name: "换我来讲" })).toBeNull();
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

  it("播放时不跟着进度每一跳重渲染", () => {
    let renders = 0;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Profiler id="board" onRender={() => (renders += 1)}>
          <PauseBoard videoId="v1" playing />
        </Profiler>
      </QueryClientProvider>,
    );
    const before = renders;
    for (let ms = 664_250; ms < 666_000; ms += 250) {
      act(() => usePlayer.setState({ currentMs: ms }));
    }
    expect(renders).toBe(before);
  });
});
