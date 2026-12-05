import "@/i18n";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Video } from "@/lib/types";
import { onlineNotesMarkdown } from "@/lib/bilibiliOnlineStudy";
import { OnlineNotesMergeNotice } from "./OnlineNotesMergeNotice";

const { list, remove, appendAnswer } = vi.hoisted(() => ({
  list: vi.fn(),
  remove: vi.fn(),
  appendAnswer: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ({ ipc: { onlineStudy: { list, remove } } }));
vi.mock("@/lib/notesCoordinator", () => ({ notesCoordinator: { appendAnswer } }));

const entry = {
  id: "c1:BV1xx411c7mD:2",
  course_id: "c1",
  url: "https://www.bilibili.com/video/BV1xx411c7mD?p=2",
  title: "三视图",
  start_ms: null,
  notes: [
    { ms: 95_000, text: "先找主视图" },
    { ms: 430_000, text: "长对正\n高平齐" },
  ],
  created_at: 1,
  updated_at: 1,
};

function video(over: Partial<Video> = {}): Video {
  return {
    id: "v1",
    course_id: "c1",
    source_type: "bilibili",
    source_uri: "https://www.bilibili.com/video/BV1xx411c7mD/?p=2&spm_id_from=x",
    processed_status: "done",
    ...over,
  } as Video;
}

function renderNotice(target: Video) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <OnlineNotesMergeNotice video={target} ready />
    </QueryClientProvider>,
  );
}

describe("OnlineNotesMergeNotice", () => {
  beforeEach(() => {
    list.mockReset().mockResolvedValue([entry]);
    remove.mockReset().mockResolvedValue(undefined);
    appendAnswer.mockReset().mockResolvedValue({ contentJson: "{}" });
  });
  afterEach(cleanup);

  it("writes the notes as a section with clickable times", () => {
    expect(onlineNotesMarkdown("在 B 站看时记的", entry)).toBe(
      "## 在 B 站看时记的\n\n- [01:35] 先找主视图\n- [07:10] 长对正 高平齐\n",
    );
  });

  it("offers to merge online notes into the downloaded lecture, then drops the online copy", async () => {
    renderNotice(video());
    expect(await screen.findByText("在 B 站在线学习时给这一讲记过 2 条笔记。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "并进笔记" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(entry.id));
    expect(appendAnswer).toHaveBeenCalledWith("v1", onlineNotesMarkdown("在 B 站看时记的", entry));
  });

  it("keeps the online copy when appending fails", async () => {
    appendAnswer.mockRejectedValue(new Error("磁盘满了"));
    renderNotice(video());
    fireEvent.click(await screen.findByRole("button", { name: "并进笔记" }));
    expect(await screen.findByText(/磁盘满了/)).toBeInTheDocument();
    expect(remove).not.toHaveBeenCalled();
  });

  it("can be put off for now", async () => {
    renderNotice(video());
    fireEvent.click(await screen.findByRole("button", { name: "先不" }));
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    expect(remove).not.toHaveBeenCalled();
  });

  it.each([
    ["still processing (AI notes would replace it)", { processed_status: "processing" as const }],
    ["a different part", { source_uri: "https://www.bilibili.com/video/BV1xx411c7mD" }],
    ["a local video", { source_type: "local" as const, source_uri: null }],
  ])("stays quiet for %s", async (_, over) => {
    renderNotice(video(over));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });
});
