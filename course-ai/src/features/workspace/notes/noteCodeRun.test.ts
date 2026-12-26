import "@/i18n";
import { Editor } from "@tiptap/core";
import { fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { CodeRunEvent, CodeRunInput, CodeTable } from "@/lib/ipc";
import * as platform from "@/lib/platform";
import { markdownToTiptap } from "@/lib/markdownToTiptap";
import { tiptapToMarkdown } from "@/lib/tiptapToMarkdown";
import { useCodeRuntime } from "@/stores/codeRuntime";
import { notesExtensions } from "./extensions";

const mocks = vi.hoisted(() => ({ status: vi.fn(), run: vi.fn(), stop: vi.fn(), onRun: vi.fn() }));
const store = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ipc", () => ({ ipc: { ai: { readNoteImage: vi.fn(async () => new ArrayBuffer(0)) }, code: mocks } }));
vi.mock("./insertImages", () => ({ storeNoteImage: store }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

let editor: Editor | null = null;
let videoId = "v1";

function mount(markdown: string, editable = true) {
  const element = document.createElement("div");
  document.body.append(element);
  editor = new Editor({ element, editable, extensions: notesExtensions(() => videoId), content: markdownToTiptap(markdown) });
  return editor;
}
const block = () => editor!.view.dom.querySelector<HTMLElement>(".ca-note-code")!;
const toMarkdown = () => tiptapToMarkdown(editor!.getJSON()).trim();

/** 点「运行」，假装打印了这些。 */
async function runPrinting(text: string) {
  fireEvent.click(await within(block()).findByRole("button", { name: "运行" }));
  await waitFor(() => expect(mocks.run).toHaveBeenCalled());
  const emit = mocks.onRun.mock.calls[mocks.onRun.mock.calls.length - 1][1] as (event: CodeRunEvent) => void;
  emit({ kind: "output", chunks: [{ err: false, text }] });
  emit({ kind: "done", result: { status: "ok", error: null, line: null, missing: null, prepared: [], ms: 5 } });
  await within(block()).findByText(/用时/);
}

/** 点最后一块的「运行」，假装查出了这些表。 */
async function runQuerying(tables: CodeTable[], error: string | null = null) {
  const last = Array.from(editor!.view.dom.querySelectorAll<HTMLElement>(".ca-note-code")).pop()!;
  mocks.run.mockClear();
  fireEvent.click(await within(last).findByRole("button", { name: "运行" }));
  await waitFor(() => expect(mocks.run).toHaveBeenCalled());
  const emit = mocks.onRun.mock.calls[mocks.onRun.mock.calls.length - 1][1] as (event: CodeRunEvent) => void;
  for (const table of tables) emit({ kind: "table", table });
  const status = error ? "error" : "ok";
  emit({ kind: "done", result: { status, error, line: null, missing: null, prepared: [], ms: 5 } });
  fireEvent.click(await within(last).findByRole("button", { name: "插进笔记" }));
}

describe("笔记里能跑的代码块", () => {
  beforeEach(async () => {
    videoId = "v1";
    await i18n.changeLanguage("zh-CN");
    vi.clearAllMocks();
    mocks.run.mockResolvedValue(null);
    mocks.stop.mockResolvedValue(undefined);
    mocks.onRun.mockResolvedValue(() => {});
    const status = {
      supported: true,
      pythonInstalled: true,
      pythonVersion: "3.14",
      pythonDownloadSize: 1,
      pythonSizeOnDisk: 1,
      pythonDownloading: false,
      packages: [],
      packagesDownloadSize: 0,
      packagesSizeOnDisk: 0,
    };
    mocks.status.mockResolvedValue(status);
    useCodeRuntime.setState({ status });
  });
  afterEach(() => {
    editor?.destroy();
    editor = null;
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("跑的是现在写着的代码，输出不写进笔记", async () => {
    const current = mount("```python\nprint(1)\n```\n\n后面。");
    current.commands.insertContentAt(1, "x = 2\n");
    const before = toMarkdown();
    await runPrinting("1\n");
    expect((mocks.run.mock.calls[0][0] as CodeRunInput).code).toBe("x = 2\nprint(1)");
    expect(block().hasAttribute("data-open")).toBe(true);
    expect(toMarkdown()).toBe(before);
  });

  it("「插进笔记」接一块 output；再插一次换掉旧的，能撤销", async () => {
    const current = mount("```python\nprint(1)\n```\n\n后面。");
    await runPrinting("1\n");
    fireEvent.click(within(block()).getByRole("button", { name: "插进笔记" }));
    expect(toMarkdown()).toBe("```python\nprint(1)\n```\n\n```output\n1\n```\n\n后面。");
    await runPrinting("2\n");
    fireEvent.click(within(block()).getByRole("button", { name: "插进笔记" }));
    expect(toMarkdown()).toBe("```python\nprint(1)\n```\n\n```output\n2\n```\n\n后面。");
    current.commands.undo();
    expect(toMarkdown()).toContain("```output\n1\n```");
  });

  it("SQL 带上前面几块；结果插成表格，再插换掉同样表头的那张", async () => {
    const current = mount("```sql\nCREATE TABLE t(a)\n```\n\n```python\n1\n```\n\n```sql\nSELECT * FROM t\n```\n\n后面。");
    const table = (rows: (string | null)[][], more = false) => ({ columns: ["a", "名|字"], rows, more });
    await runQuerying([table([["1", null]])]);
    expect(mocks.run.mock.calls[0][0]).toMatchObject({ code: "SELECT * FROM t", before: ["CREATE TABLE t(a)"] });
    const inserted = "| a | 名\\|字 |\n| --- | --- |\n| 1 | NULL |";
    expect(toMarkdown()).toContain(`SELECT * FROM t\n\`\`\`\n\n${inserted}\n\n后面。`);
    await runQuerying([table([["2", ""]], true)], "no such column: b");
    expect(toMarkdown()).not.toContain("| 1 |");
    expect(toMarkdown()).toContain("| 2 |  |\n| … | … |\n\n```output\nno such column: b\n```\n\n后面。");
    current.commands.undo();
    expect(toMarkdown()).toContain(`${inserted}\n\n后面。`);
  });

  it("图存进这一讲的图片库，和打印的字按先后插；再插换掉上次的", async () => {
    const current = mount("```python\nplt.show()\n```\n\n后面。");
    store.mockImplementation(async (id: string, blob: Blob) => ({ src: `note-image:${id}-${blob.type}`, width: 4, height: 3 }));
    const image = { dataBase64: btoa("\x89PNG\r\n"), width: 4, height: 3 };
    const plot = async (after: string) => {
      mocks.run.mockClear();
      fireEvent.click(await within(block()).findByRole("button", { name: "运行" }));
      await waitFor(() => expect(mocks.run).toHaveBeenCalled());
      const emit = mocks.onRun.mock.calls[mocks.onRun.mock.calls.length - 1][1] as (event: CodeRunEvent) => void;
      emit({ kind: "output", chunks: [{ err: false, text: "先\n" }] });
      emit({ kind: "image", image });
      emit({ kind: "output", chunks: [{ err: false, text: after }] });
      emit({ kind: "done", result: { status: "ok", error: null, line: null, missing: null, prepared: [], ms: 5 } });
      fireEvent.click(await within(block()).findByRole("button", { name: "插进笔记" }));
    };
    const inserted = (after: string) =>
      `\`\`\`python\nplt.show()\n\`\`\`\n\n\`\`\`output\n先\n\`\`\`\n\n![output](note-image:v1-image/png)\n\n\`\`\`output\n${after}\n\`\`\`\n\n后面。`;
    await plot("后");
    await waitFor(() => expect(toMarkdown()).toBe(inserted("后")));
    await plot("新");
    await waitFor(() => expect(toMarkdown()).toBe(inserted("新")));

    // 存图的时候换了一讲：不插进别的笔记。
    let saved = () => {};
    store.mockImplementation(() => new Promise((resolve) => (saved = () => resolve({ src: "note-image:x", width: 4, height: 3 }))));
    await plot("晚");
    videoId = "v2";
    saved();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(toMarkdown()).toBe(inserted("新"));

    // 没存成：在输出那里说原因，笔记不动。
    store.mockRejectedValue(new Error("磁盘满了"));
    await plot("坏");
    expect(await within(block()).findByText("磁盘满了")).toBeTruthy();
    expect(toMarkdown()).toBe(inserted("新"));
    expect(current.isDestroyed).toBe(false);
  });

  it("别的语言、手机上照旧是普通代码块；只读的能跑、不能插", async () => {
    mount("```json\n{}\n```");
    expect(block()).toBeNull();
    editor!.destroy();
    mount("```js\n1\n```", false);
    await runPrinting("1\n");
    expect(within(block()).queryByRole("button", { name: "插进笔记" })).toBeNull();
    editor!.destroy();
    vi.spyOn(platform, "isMobile").mockReturnValue(true);
    mount("```js\n1\n```");
    expect(block()).toBeNull();
    expect(editor!.view.dom.querySelector("pre > code")?.className).toBe("language-js");
  });

  it("把语言改成能跑的就换上「运行」，改走就收掉", async () => {
    const current = mount("```\nprint(1)\n```");
    expect(block()).toBeNull();
    current.commands.setTextSelection(2);
    current.commands.updateAttributes("codeBlock", { language: "python" });
    expect(await within(block()).findByRole("button", { name: "运行" })).toBeTruthy();
    expect(current.view.dom.querySelector("pre > code")?.textContent).toBe("print(1)");
    current.commands.updateAttributes("codeBlock", { language: "json" });
    expect(block()).toBeNull();
  });
});
