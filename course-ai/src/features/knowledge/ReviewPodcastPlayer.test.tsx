import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ReviewChapter } from "@/lib/ipc";
import { installSpeech, uninstallSpeech } from "@/test/fakeSpeech";
import { ReviewPodcastPlayer } from "./ReviewPodcastPlayer";

const { mockIpc } = vi.hoisted(() => ({ mockIpc: { reviewBook: { podcast: vi.fn() } } }));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

const chapter: ReviewChapter = {
  idx: 1,
  title: "优化",
  intro: "",
  content_md: "## 梯度下降\n正文 [N017 03:00]",
  sources: { N017: { video_id: "v3", video_title: "03 梯度下降的直觉", start_ms: 180_000 } },
  error: null,
  stale: false,
  generated_at: 5,
};

const script = {
  chapter_idx: 1,
  generated_at: Date.now() - 60_000,
  lines: [
    { speaker: "host", text: "今天复习梯度下降。", say: "今天复习梯度下降" },
    { speaker: "guest", text: "梯度指向哪儿？", say: "梯度指向哪儿" },
    { speaker: "host", text: "增长最快的方向，所以沿 $-\\nabla L$ 走。[N017 03:00]", say: "所以沿负梯度走" },
    { speaker: "guest", text: "那学习率越大越好？", say: "那学习率越大越好" },
  ],
};

function renderPlayer(onJump = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const renderSource = (refs: { id: string }[], key: string) => (
    <button key={key} type="button" onClick={() => onJump("v3", 180_000)}>
      {`出处 ${refs[0].id}`}
    </button>
  );
  render(
    <QueryClientProvider client={client}>
      <ReviewPodcastPlayer courseId="c1" chapter={chapter} number={2} renderSource={renderSource} onClose={vi.fn()} />
    </QueryClientProvider>,
  );
  return { onJump };
}

describe("复习播客", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    mockIpc.reviewBook.podcast.mockReset().mockResolvedValue(script);
  });
  afterEach(() => uninstallSpeech());

  it("两个人的稿子分说话人列出，出处标签照样能跳回原片", async () => {
    const { onJump } = renderPlayer();
    expect(mockIpc.reviewBook.podcast).toHaveBeenCalledWith("c1", 1);
    expect(await screen.findByText("今天复习梯度下降。")).toBeInTheDocument();
    expect(screen.getAllByText("主讲")).toHaveLength(2);
    expect(screen.getAllByText("同学")).toHaveLength(2);
    expect(screen.getByText(/4 句 · 约 1 分钟/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "出处 N017" }));
    expect(onJump).toHaveBeenCalledWith("v3", 180_000);
    // 没有系统语音：不放播放钮，只说可以照着读。
    expect(screen.queryByRole("button", { name: "播放" })).toBeNull();
    expect(screen.getByText(/没有可用的系统语音/)).toBeInTheDocument();
  });

  it("播放：两个声音轮流念，念到哪句标哪句；点说话人从那句念起；换语速接着念", async () => {
    const { spoken } = installSpeech([
      { lang: "zh-CN", name: "婷婷", localService: true },
      { lang: "zh-CN", name: "云希", localService: true },
    ]);
    renderPlayer();
    await screen.findByText("今天复习梯度下降。");
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    expect(spoken.map((u) => u.text)).toEqual(["今天复习梯度下降"]);
    expect(screen.getByText("今天复习梯度下降。").closest(".ca-podcast-current")).not.toBeNull();
    act(() => spoken[0].onend?.());
    expect((spoken[1].voice as { name: string }).name).toBe("云希");
    expect((spoken[0].voice as { name: string }).name).toBe("婷婷");

    fireEvent.click(screen.getByRole("button", { name: "从第 3 句（主讲）开始念" }));
    expect(spoken[spoken.length - 1]?.text).toBe("所以沿负梯度走");
    fireEvent.click(screen.getByRole("button", { name: "1.5×" }));
    expect(spoken[spoken.length - 1]?.text).toBe("所以沿负梯度走");
    expect(spoken[spoken.length - 1]?.rate).toBe(1.5);

    fireEvent.click(screen.getByRole("button", { name: "停下" }));
    expect(screen.getByRole("button", { name: "播放" })).toBeInTheDocument();
  });

  it("重写稿子会让后端重新写，不用缓存", async () => {
    renderPlayer();
    await screen.findByText("今天复习梯度下降。");
    mockIpc.reviewBook.podcast.mockResolvedValueOnce({
      ...script,
      lines: [...script.lines, { speaker: "host", text: "小结：方向看梯度。", say: "小结" }],
    });
    fireEvent.click(screen.getByRole("button", { name: "重写稿子" }));
    expect(await screen.findByText("小结：方向看梯度。")).toBeInTheDocument();
    expect(mockIpc.reviewBook.podcast).toHaveBeenLastCalledWith("c1", 1, true);
  });
});
