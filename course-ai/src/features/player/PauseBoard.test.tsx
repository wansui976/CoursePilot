import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { usePlayer } from "@/stores/player";
import { PauseBoard } from "./PauseBoard";

const { mockIpc } = vi.hoisted(() => ({ mockIpc: { ai: { boardNote: vi.fn() } } }));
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
      start_ms: 589_000,
      end_ms: 672_000,
    });
  });
  afterEach(() => vi.useRealTimers());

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
});
