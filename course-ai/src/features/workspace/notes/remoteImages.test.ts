import { Editor, type JSONContent } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { notesExtensions } from "./extensions";
import { sniffImageType } from "./imageType";
import { LOCALIZE_IMAGES_META, RemoteImages } from "./remoteImages";

vi.mock("@/lib/ipc", () => ({ ipc: { ai: { readNoteImage: () => new Promise(() => {}) } } }));

const editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

function image(src: string): JSONContent {
  return { type: "image", attrs: { src, alt: null, width: null, height: null } };
}

function setup(options: {
  content?: JSONContent[];
  store?: (videoId: string, url: string) => Promise<{ src: string; width: number; height: number }>;
  videoId?: () => string;
}) {
  const onResult = vi.fn();
  const store = vi.fn(
    options.store ?? (async (_video: string, url: string) => ({ src: `note-image:${url.length}`, width: 40, height: 30 })),
  );
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [
      ...notesExtensions(),
      RemoteImages.configure({ getVideoId: options.videoId ?? (() => "v1"), onResult, store }),
    ],
    content: { type: "doc", content: options.content ?? [{ type: "paragraph" }] },
  });
  editors.push(editor);
  return { editor, onResult, store };
}

function srcs(editor: Editor): string[] {
  const found: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === "image") found.push(String(node.attrs.src));
  });
  return found;
}

function paste(editor: Editor, content: JSONContent[], meta: [string, unknown] = ["uiEvent", "paste"]) {
  editor.chain().setMeta(meta[0], meta[1]).insertContentAt(editor.state.doc.content.size, content).run();
}

describe("网上的图转存到本机", () => {
  it("粘贴进来的网上图片下好后换成本机的", async () => {
    const { editor, onResult, store } = setup({});
    paste(editor, [image("https://example.com/a.png"), { type: "paragraph", content: [{ type: "text", text: "后" }] }]);
    expect(store).toHaveBeenCalledWith("v1", "https://example.com/a.png");
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledWith({ saved: 1, failed: 0 }));
    expect(srcs(editor)).toEqual(["note-image:25"]);
    const node = editor.state.doc.content.content.find((block) => block.type.name === "image");
    expect(node?.attrs).toMatchObject({ width: 40, height: 30 });
  });

  it("Markdown 粘贴打了标记也转存；同一网址只下一次、几处一起换", async () => {
    const { editor, onResult, store } = setup({});
    paste(editor, [image("http://example.com/b.gif"), image("http://example.com/b.gif")], [LOCALIZE_IMAGES_META, true]);
    await vi.waitFor(() => expect(onResult).toHaveBeenCalled());
    expect(store).toHaveBeenCalledTimes(1);
    expect(srcs(editor)).toEqual(["note-image:24", "note-image:24"]);
  });

  it("不是粘贴 / 拖放的改动、已经在文档里的图都不下", () => {
    const { editor, store } = setup({ content: [image("https://example.com/old.png"), { type: "paragraph" }] });
    editor.chain().insertContentAt(editor.state.doc.content.size, [image("https://example.com/typed.png")]).run();
    paste(editor, [{ type: "paragraph", content: [{ type: "text", text: "字" }] }]);
    paste(editor, [image("note-image:abc")]);
    expect(store).not.toHaveBeenCalled();
  });

  it("没下成的留着原网址并报告", async () => {
    const { editor, onResult } = setup({ store: () => Promise.reject(new Error("HTTP 404")) });
    paste(editor, [image("https://example.com/gone.png")]);
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledWith({ saved: 0, failed: 1 }));
    expect(srcs(editor)).toEqual(["https://example.com/gone.png"]);
  });

  it("下载期间换了一讲就不往这篇里换", async () => {
    let video = "v1";
    let release!: () => void;
    const { editor, onResult } = setup({
      videoId: () => video,
      store: () =>
        new Promise((resolve) => {
          release = () => resolve({ src: "note-image:x", width: 1, height: 1 });
        }),
    });
    paste(editor, [image("https://example.com/a.png")]);
    video = "v2";
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(srcs(editor)).toEqual(["https://example.com/a.png"]);
    expect(onResult).not.toHaveBeenCalled();
  });

  it("换地址不进撤销记录：撤销一次撤掉整次粘贴", async () => {
    const { editor, onResult } = setup({});
    paste(editor, [image("https://example.com/a.png")]);
    await vi.waitFor(() => expect(onResult).toHaveBeenCalled());
    expect(srcs(editor)).toEqual(["note-image:25"]);
    editor.commands.undo();
    expect(srcs(editor)).toEqual([]);
  });
});

describe("sniffImageType", () => {
  it("按文件头认类型", () => {
    expect(sniffImageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d]))).toBe("image/png");
    expect(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageType(new TextEncoder().encode("GIF89a"))).toBe("image/gif");
    expect(sniffImageType(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8"))).toBe("image/webp");
    expect(sniffImageType(new TextEncoder().encode("\0\0\0\u001cftypavif"))).toBe("image/avif");
    expect(sniffImageType(new TextEncoder().encode("<svg"))).toBe("");
  });
});
