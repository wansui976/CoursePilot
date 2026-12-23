import "@/i18n";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Video } from "@/lib/types";
import type { JSONContent } from "@tiptap/core";
import { onlineNotesMarkdown, onlineNotesToAppend } from "@/lib/bilibiliOnlineStudy";
import { markdownToTiptap } from "@/lib/markdownToTiptap";
import { OnlineNotesMergeNotice } from "./OnlineNotesMergeNotice";

const { list, remove, appendAnswer, android } = vi.hoisted(() => ({
  list: vi.fn(),
  remove: vi.fn(),
  appendAnswer: vi.fn(),
  android: { value: false },
}));
vi.mock("@/lib/ipc", () => ({ ipc: { onlineStudy: { list, remove } } }));
vi.mock("@/lib/notesCoordinator", () => ({ notesCoordinator: { appendAnswer } }));
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  isAndroid: () => android.value,
}));

const doc = (markdown: string) => markdownToTiptap(markdown) as JSONContent;
type AppendSource = string | ((document: JSONContent) => string | null);
/** appendAnswer 收到的追加内容，按给定的现有笔记算出来。 */
const appendedTo = (call: number, existing: string) => {
  const source = appendAnswer.mock.calls[call][1] as AppendSource;
  return typeof source === "string" ? source : source(doc(existing));
};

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
    android.value = false;
    localStorage.clear();
    list.mockReset().mockResolvedValue([entry]);
    remove.mockReset().mockResolvedValue(undefined);
    appendAnswer.mockReset().mockResolvedValue({ contentJson: "{}", appended: true });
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
    expect(appendAnswer).toHaveBeenCalledWith("v1", expect.any(Function));
    expect(appendedTo(0, "# 三视图\n\n课上的笔记")).toBe(onlineNotesMarkdown("在 B 站看时记的", entry));
  });

  it("only appends the online notes the lecture note does not have yet", () => {
    const merged = `# 三视图\n\n${onlineNotesMarkdown("在 B 站看时记的", entry)}`;
    expect(onlineNotesToAppend("在 B 站看时记的", entry, doc(merged))).toBeNull();
    expect(onlineNotesToAppend("在 B 站看时记的", entry, doc("- [01:35] 先找**主视图**"))).toBe(
      "## 在 B 站看时记的\n\n- [07:10] 长对正 高平齐\n",
    );
  });

  it("auto-copies once on Android and still closes the notice when the list refetches mid-copy", async () => {
    android.value = true;
    localStorage.setItem("bili.copyOnline", "1");
    let finish!: () => void;
    appendAnswer.mockImplementationOnce(
      () => new Promise((resolve) => { finish = () => resolve({ contentJson: "{}", appended: true }); }),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <OnlineNotesMergeNotice video={video()} ready />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(appendAnswer).toHaveBeenCalledTimes(1));
    // 列表重新拉取（别处改了名）：同一条换了个对象，自动复制的 effect 重跑。
    list.mockResolvedValue([{ ...entry, title: "三视图（改名）" }]);
    await client.invalidateQueries();
    await waitFor(() => expect(appendAnswer).toHaveBeenCalledTimes(2));
    finish();
    await waitFor(() => expect(screen.queryByRole("note")).not.toBeInTheDocument());
    expect(localStorage.getItem("bili.copied.v1." + entry.id)).toBe("1");
    expect(remove).not.toHaveBeenCalled();
    // 第二次排在第一次后面，看到的笔记已经有这几条了，就不再接。
    const afterFirst = `# 三视图\n\n${appendedTo(0, "# 三视图")}`;
    expect(appendedTo(1, afterFirst)).toBeNull();
  });

  it("keeps the online copy when appending fails", async () => {
    appendAnswer.mockRejectedValue(new Error("磁盘满了"));
    renderNotice(video());
    fireEvent.click(await screen.findByRole("button", { name: "并进笔记" }));
    expect(await screen.findByText(/磁盘空间不足/)).toBeInTheDocument();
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
