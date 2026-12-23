import { useCallback, useEffect, useRef, useState } from "react";
import type { JSONContent } from "@tiptap/core";
import { useQueryClient } from "@tanstack/react-query";
import { notesCoordinator } from "@/lib/notesCoordinator";
import { qk } from "@/lib/queryKeys";

/** 「已插进笔记」留这么久。 */
const INSERTED_MS = 2000;

const IDLE = { state: "idle", error: null } as const;

/** 在笔记末尾接几块，笔记没打开也行；`state` 给按钮写「已插进笔记」用。 */
export function useNoteAppend(videoId: string) {
  const client = useQueryClient();
  const timer = useRef(0);
  const [status, setStatus] = useState<{ state: "idle" | "busy" | "done"; error: unknown }>(IDLE);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function append(make: () => JSONContent[] | Promise<JSONContent[]>) {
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

  const reset = useCallback(() => setStatus(IDLE), []);
  return { ...status, append, reset };
}
