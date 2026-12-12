import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { ipc } from "@/lib/ipc";
import { storeNoteImage, type StoredImage } from "./insertImages";

/** 这次插入要把网上的图存到本机（Markdown 粘贴走 insertContent，没有 uiEvent，自己打这个标记）。 */
export const LOCALIZE_IMAGES_META = "localizeRemoteImages";

const REMOTE = /^https?:\/\//i;

export interface LocalizeResult {
  saved: number;
  failed: number;
}

export interface RemoteImagesOptions {
  /** 现在编辑的是哪一讲的笔记：存图要记到这一讲名下。 */
  getVideoId: () => string;
  /** 一批下完以后报告存下几张、没存下几张（没存下的还连着原网址）。 */
  onResult?: (result: LocalizeResult) => void;
  /** 下载并存进库；测试里换掉。 */
  store?: (videoId: string, url: string) => Promise<StoredImage>;
}

function remoteSrcs(doc: PMNode): Set<string> {
  const found = new Set<string>();
  doc.descendants((node) => {
    if (node.type.name === "image") {
      const src = String(node.attrs.src ?? "");
      if (REMOTE.test(src)) found.add(src);
    }
    return node.isBlock;
  });
  return found;
}

/** 这次粘贴 / 拖放新带进来的网上图片地址（文档里原来就有的不算，免得一改字就重下老图）。 */
export function addedRemoteImages(tr: Transaction): string[] {
  if (!tr.docChanged) return [];
  const event = tr.getMeta("uiEvent");
  if (event !== "paste" && event !== "drop" && !tr.getMeta(LOCALIZE_IMAGES_META)) return [];
  const before = remoteSrcs(tr.before);
  return [...remoteSrcs(tr.doc)].filter((src) => !before.has(src));
}

/** 按文件头认出图片类型：prepareImage 只有认得类型才肯原样保留（不重新编码）。 */
export function sniffImageType(bytes: Uint8Array): string {
  const head = (n: number) => Array.from(bytes.slice(0, n));
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.slice(from, to));
  if (head(4).join() === [0x89, 0x50, 0x4e, 0x47].join()) return "image/png";
  if (head(3).join() === [0xff, 0xd8, 0xff].join()) return "image/jpeg";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(0, 2) === "BM") return "image/bmp";
  if (ascii(4, 8) === "ftyp") return ascii(8, 12).startsWith("avi") ? "image/avif" : "image/heic";
  return "";
}

async function downloadAndStore(videoId: string, url: string): Promise<StoredImage> {
  const buffer = new Uint8Array(await ipc.ai.fetchRemoteImage(url));
  return storeNoteImage(videoId, new Blob([buffer], { type: sniffImageType(buffer) }));
}

/**
 * 从网页粘进来（或拖进来）的图片下载到本机、存进笔记图片库，换掉原来的网址
 * （借鉴 Vditor / MarkText 粘贴时「把网上的图转存」）：原网址过几天就可能失效、
 * 换设备同步过去也要联网才看得到。下的时候图照常从原网址显示；没下成的留着原网址。
 *
 * 换地址不进撤销记录：撤销一次就撤掉整次粘贴，不会先退回「网上那张」。
 */
export const RemoteImages = Extension.create<RemoteImagesOptions>({
  name: "remoteImages",

  addOptions() {
    return { getVideoId: () => "", onResult: undefined, store: undefined };
  },

  onTransaction({ transaction }) {
    const urls = addedRemoteImages(transaction);
    if (!urls.length) return;
    const videoId = this.options.getVideoId();
    if (!videoId) return;
    const store = this.options.store ?? downloadAndStore;
    const editor = this.editor;
    const onResult = this.options.onResult;
    const getVideoId = this.options.getVideoId;
    void Promise.all(
      urls.map((url) =>
        store(videoId, url).then(
          (image) => ({ url, image }),
          () => ({ url, image: null }),
        ),
      ),
    ).then((results) => {
      // 下载期间换了一讲：这些图存在原来那讲名下，不往现在这篇里换。
      if (editor.isDestroyed || getVideoId() !== videoId) return;
      const byUrl = new Map(results.flatMap(({ url, image }) => (image ? [[url, image] as const] : [])));
      if (byUrl.size) {
        const tr = editor.state.tr;
        editor.state.doc.descendants((node, pos) => {
          if (node.type.name !== "image") return node.isBlock;
          const image = byUrl.get(String(node.attrs.src ?? ""));
          if (image) tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...image });
          return false;
        });
        if (tr.docChanged) editor.view.dispatch(tr.setMeta("addToHistory", false));
      }
      onResult?.({ saved: byUrl.size, failed: results.length - byUrl.size });
    });
  },
});
