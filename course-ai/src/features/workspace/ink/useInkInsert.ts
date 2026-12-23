import { useEffect, useRef, useState } from "react";
import type { JSONContent } from "@tiptap/core";
import { useQueryClient } from "@tanstack/react-query";
import { markdownToTiptap } from "@/lib/markdownToTiptap";
import { notesCoordinator } from "@/lib/notesCoordinator";
import { qk } from "@/lib/queryKeys";
import { renderStampTemplate } from "@/lib/stampTemplate";
import { useNoteTemplates } from "@/stores/noteTemplates";
import { frameBlocks, storeNoteImage } from "../notes/insertImages";
import { stampContext } from "../notes/stampContext";

/** 「已插进笔记」留这么久。 */
const INSERTED_MS = 2000;

const IDLE = { state: "idle", error: null } as const;

/** 「插进笔记」：接在笔记末尾，笔记没打开也行。图按截图说明的模板，认出来的字按「记一笔」的模板。 */
export function useInkInsert(videoId: string) {
  const client = useQueryClient();
  const timer = useRef(0);
  const [status, setStatus] = useState<{ state: "idle" | "busy" | "done"; error: unknown }>(IDLE);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function append(make: () => Promise<JSONContent[]>) {
    if (status.state === "busy") return;
    setStatus({ state: "busy", error: null });
    try {
      await notesCoordinator.appendBlocks(videoId, await make());
      void client.invalidateQueries({ queryKey: qk.artifact("notes", videoId) });
      setStatus({ state: "done", error: null });
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(
        () => setStatus((current) => (current.state === "done" ? IDLE : current)),
        INSERTED_MS,
      );
    } catch (error) {
      setStatus({ state: "idle", error });
    }
  }

  const insert = (ms: number, compose: () => Promise<Blob>) =>
    append(async () => {
      const image = await storeNoteImage(videoId, await compose());
      const caption = renderStampTemplate(useNoteTemplates.getState().frame, stampContext(client, videoId, ms));
      return frameBlocks(image, ms, caption);
    });

  /** 认出来的字：第一行前面带上时间戳。 */
  const insertText = (ms: number, markdown: string) =>
    append(async () => {
      const stamp = renderStampTemplate(useNoteTemplates.getState().stamp, stampContext(client, videoId, ms));
      const blocks = (markdownToTiptap(markdown) as JSONContent).content ?? [];
      const [first, ...rest] = blocks;
      if (first?.type !== "paragraph") return [{ type: "paragraph", content: stamp }, ...blocks];
      return [{ ...first, content: [...stamp, ...(first.content ?? [])] }, ...rest];
    });

  return { ...status, insert, insertText, reset: () => setStatus(IDLE) };
}
