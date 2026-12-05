import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Editor } from "@tiptap/react";
import i18n from "@/i18n";
import { ObsidianSyncNotice } from "./ObsidianSyncNotice";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: { obsidian: { noteSyncStatus: vi.fn(), noteMarkSynced: vi.fn() } },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "这边的笔记" }] }] };

function fakeEditor() {
  const setContent = vi.fn();
  const chain = { focus: () => chain, setContent: (value: unknown) => (setContent(value), chain), run: () => true };
  return { editor: { isDestroyed: false, getJSON: () => doc, chain: () => chain } as unknown as Editor, setContent };
}

function renderNotice(editor: Editor) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ObsidianSyncNotice videoId="v1" editor={editor} ready />
    </QueryClientProvider>,
  );
}

describe("Obsidian 双向同步提示", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    mockIpc.obsidian.noteSyncStatus.mockReset();
    mockIpc.obsidian.noteMarkSynced.mockReset().mockResolvedValue(undefined);
  });

  it("Obsidian 没改过就什么都不显示", async () => {
    mockIpc.obsidian.noteSyncStatus.mockResolvedValue({
      linked: true, path: "课程/第一讲.md", obsidian_changed: false, local_changed: false, obsidian_markdown: null, missing: false,
    });
    const { editor } = fakeEditor();
    const { container } = renderNotice(editor);
    await waitFor(() => expect(mockIpc.obsidian.noteSyncStatus).toHaveBeenCalledWith("v1", "这边的笔记"));
    expect(container).toBeEmptyDOMElement();
  });

  it("改过就提示；拉回来替换编辑器内容并记下新起点", async () => {
    mockIpc.obsidian.noteSyncStatus.mockResolvedValue({
      linked: true, path: "课程/第一讲.md", obsidian_changed: true, local_changed: true,
      obsidian_markdown: "Obsidian 里改过的笔记", missing: false,
    });
    const { editor, setContent } = fakeEditor();
    renderNotice(editor);
    expect(await screen.findByText(/两边都改过/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "拉回来" }));
    await waitFor(() => expect(mockIpc.obsidian.noteMarkSynced).toHaveBeenCalled());
    expect(JSON.stringify(setContent.mock.calls[0][0])).toContain("Obsidian 里改过的笔记");
    await waitFor(() => expect(screen.queryByText(/两边都改过/)).toBeNull());
  });
});
