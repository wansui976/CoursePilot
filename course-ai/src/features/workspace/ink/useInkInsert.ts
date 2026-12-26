import type { JSONContent } from "@tiptap/core";
import { useQueryClient } from "@tanstack/react-query";
import { markdownToTiptap } from "@/lib/markdownToTiptap";
import { renderStampTemplate } from "@/lib/stampTemplate";
import { useNoteTemplates } from "@/stores/noteTemplates";
import { frameBlocks, storeNoteImage } from "../notes/insertImages";
import { stampContext } from "../notes/stampContext";
import { useNoteAppend } from "../notes/useNoteAppend";

/** 「插进笔记」：接在笔记末尾，笔记没打开也行。图按截图说明的模板，认出来的字按「记一笔」的模板。 */
export function useInkInsert(videoId: string) {
  const client = useQueryClient();
  const { state, error, append, reset } = useNoteAppend(videoId);

  const insert = (ms: number, compose: () => Promise<Blob>) =>
    append(async () => {
      const image = await storeNoteImage(videoId, await compose());
      const caption = renderStampTemplate(useNoteTemplates.getState().frame, stampContext(client, videoId, ms));
      return frameBlocks(image, ms, caption);
    });

  /** 认出来的字：第一行前面带上时间戳。 */
  const insertText = (ms: number, markdown: string) =>
    append(() => {
      const stamp = renderStampTemplate(useNoteTemplates.getState().stamp, stampContext(client, videoId, ms));
      const blocks = (markdownToTiptap(markdown) as JSONContent).content ?? [];
      const [first, ...rest] = blocks;
      if (first?.type !== "paragraph") return [{ type: "paragraph", content: stamp }, ...blocks];
      return [{ ...first, content: [...stamp, ...(first.content ?? [])] }, ...rest];
    });

  return { state, error, insert, insertText, reset };
}
