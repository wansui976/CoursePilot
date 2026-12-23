import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { notesCoordinator } from "@/lib/notesCoordinator";
import { qk } from "@/lib/queryKeys";
import { renderStampTemplate } from "@/lib/stampTemplate";
import { useNoteTemplates } from "@/stores/noteTemplates";
import { frameBlocks, storeNoteImage } from "../notes/insertImages";
import { stampContext } from "../notes/stampContext";

/** 「已插进笔记」留这么久。 */
const INSERTED_MS = 2000;

const IDLE = { state: "idle", error: null } as const;

/** 「插进笔记」：把合成好的图按截图说明的模板接在笔记末尾，笔记没打开也行。 */
export function useInkInsert(videoId: string) {
  const client = useQueryClient();
  const timer = useRef(0);
  const [status, setStatus] = useState<{ state: "idle" | "busy" | "done"; error: unknown }>(IDLE);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function insert(ms: number, compose: () => Promise<Blob>) {
    if (status.state === "busy") return;
    setStatus({ state: "busy", error: null });
    try {
      const image = await storeNoteImage(videoId, await compose());
      const caption = renderStampTemplate(useNoteTemplates.getState().frame, stampContext(client, videoId, ms));
      await notesCoordinator.appendBlocks(videoId, frameBlocks(image, ms, caption));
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

  return { ...status, insert, reset: () => setStatus(IDLE) };
}
