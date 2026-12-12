import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConceptBacklinks, LectureBacklinks } from "./NoteBacklinks";

const { noteBacklinks } = vi.hoisted(() => ({ noteBacklinks: vi.fn() }));
vi.mock("@/lib/ipc", () => ({ ipc: { ai: { noteBacklinks } } }));

function wrap(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{children}</QueryClientProvider>);
}

describe("反链", () => {
  beforeEach(() => noteBacklinks.mockReset());

  it("lists the notes that mention a concept and opens the one clicked", async () => {
    noteBacklinks.mockResolvedValue([
      { video_id: "v3", video_title: "第三讲 反向传播", snippet: "…链式法则就是[[反向传播]]的核心…", mentions: 1, ms: null },
      { video_id: "v5", video_title: "第五讲 训练技巧", snippet: "梯度消失时回去看反向传播", mentions: 3, ms: 3725000 },
    ]);
    const onOpen = vi.fn();
    wrap(<ConceptBacklinks courseId="course-1" conceptId="c1" onOpen={onOpen} />);
    expect(await screen.findByText("笔记里提到它")).toBeInTheDocument();
    expect(noteBacklinks).toHaveBeenCalledWith("course-1", "concept", "c1");
    // 一次的不写次数；超过一小时的时间写成 hh:mm:ss。
    expect(screen.queryByText("提到 1 次")).not.toBeInTheDocument();
    expect(screen.getByText("提到 3 次")).toBeInTheDocument();
    expect(screen.getByText("01:02:05")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /第五讲/ }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ video_id: "v5", ms: 3725000 }));
  });

  it("takes no room when nothing links here, or when the lecture has no course", async () => {
    noteBacklinks.mockResolvedValue([]);
    const { container } = wrap(<LectureBacklinks courseId="course-1" videoId="v1" onOpen={vi.fn()} />);
    await waitFor(() => expect(noteBacklinks).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();

    noteBacklinks.mockClear();
    const other = wrap(<LectureBacklinks courseId={null} videoId="v1" onOpen={vi.fn()} />);
    expect(other.container).toBeEmptyDOMElement();
    expect(noteBacklinks).not.toHaveBeenCalled();
  });
});
