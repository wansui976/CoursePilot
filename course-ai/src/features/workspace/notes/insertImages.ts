import type { Editor, JSONContent } from "@tiptap/react";
import { ipc } from "@/lib/ipc";
import { primeNoteImage } from "./noteImage";
import { blobToBase64, prepareImage } from "./prepareImage";

export interface StoredImage {
  src: string;
  width: number;
  height: number;
}

/** 压缩并存进库，返回笔记里引用它用的属性。 */
export async function storeNoteImage(videoId: string, input: Blob): Promise<StoredImage> {
  const prepared = await prepareImage(input);
  const saved = await ipc.ai.saveNoteImage(videoId, {
    mime: prepared.mime,
    dataBase64: await blobToBase64(prepared.blob),
    width: prepared.width,
    height: prepared.height,
  });
  primeNoteImage(saved.src, prepared.blob);
  return { src: saved.src, width: prepared.width, height: prepared.height };
}

const IMAGE_NAME = /\.(png|jpe?g|gif|webp|bmp|avif|heic|heif)$/i;

/**
 * 挑出图片文件。Android 的系统选图器给回来的文件常常 type 是空的（content:// 地址认不出类型），
 * 名字也可能只是一串数字：只看 type 的话一张都挑不出来，点了「插入图片」毫无反应。
 * `fromImagePicker`：文件来自 accept="image/*" 的选图器，type 空着也收下，读不出来时再报错。
 */
export function imageFiles(
  list: ArrayLike<File> | null | undefined,
  { fromImagePicker = false }: { fromImagePicker?: boolean } = {},
): File[] {
  return Array.from(list ?? []).filter(
    (file) =>
      file.type.startsWith("image/") || (file.type === "" && (fromImagePicker || IMAGE_NAME.test(file.name))),
  );
}

/** 剪贴板 / 拖放数据的结构：粘贴事件给 ClipboardEvent.clipboardData，拖放给 DragEvent.dataTransfer。 */
interface Transfer {
  files?: ArrayLike<File> | null;
  items?: ArrayLike<Pick<DataTransferItem, "kind" | "getAsFile">> | null;
}

/**
 * 从剪贴板 / 拖放的数据里取图片文件。
 *
 * WebKit（Tauri 的 WKWebView、Safari）粘贴截图时，图有时只进 items、files 是空的；
 * 从访达 / 相册拖进来的也一样。只读 files 的表现就是「粘贴了没反应」——两边都取一遍。
 */
export function imageFilesFromTransfer(data: Transfer | null | undefined): File[] {
  if (!data) return [];
  const direct = imageFiles(data.files);
  if (direct.length) return direct;
  const fromItems: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file && file.type.startsWith("image/")) fromItems.push(file);
  }
  return fromItems;
}

/**
 * 插入一组块。`at` 给定时插在那个位置（拖放落点）；否则编辑器有焦点就插在光标处，
 * 没有焦点（光标还停在开头的默认位置）就接在末尾，免得落到文档开头。
 */
export function insertBlocks(editor: Editor, content: JSONContent[], at?: number) {
  if (at != null) {
    editor.chain().focus().insertContentAt(at, content).run();
    return;
  }
  if (editor.isFocused) {
    editor.chain().focus().insertContent(content).run();
    return;
  }
  editor.chain().insertContentAt(editor.state.doc.content.size, content).focus("end").run();
}

export function imageBlocks(images: StoredImage[]): JSONContent[] {
  return images.map((image) => ({ type: "image", attrs: { ...image, alt: null } }));
}

/** 截下视频这一刻的画面（只取图片字节，不登记成课件页「我的截图」里的一张）。 */
export async function captureFrameImage(videoId: string, ms: number): Promise<Blob> {
  const buffer = await ipc.slides.captureImage(videoId, Math.max(0, Math.round(ms)));
  return new Blob([buffer], { type: "image/jpeg" });
}

/** 一张截图连同下面那行说明（默认只有时间戳；设置里可换模板，见 lib/stampTemplate）。 */
export function frameBlocks(image: StoredImage, ms: number, caption?: JSONContent[]): JSONContent[] {
  return [
    ...imageBlocks([image]),
    {
      type: "paragraph",
      content: caption ?? [
        { type: "timestamp", attrs: { ms: Math.max(0, Math.round(ms)) } },
        { type: "text", text: " " },
      ],
    },
  ];
}

/** 截取视频当前画面：图片下面跟一行带时间戳的说明，光标停在后面接着写。 */
export async function captureFrameBlocks(
  videoId: string,
  ms: number,
  caption?: JSONContent[],
): Promise<JSONContent[]> {
  const image = await storeNoteImage(videoId, await captureFrameImage(videoId, ms));
  return frameBlocks(image, ms, caption);
}
