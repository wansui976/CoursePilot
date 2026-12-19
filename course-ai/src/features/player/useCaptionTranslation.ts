import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ipc } from "@/lib/ipc";
import { humanizeError } from "@/lib/errors";
import { qk } from "@/lib/queryKeys";
import { useAssistantUi } from "@/stores/assistant";
import { useCaptionPrefs } from "@/stores/captionPrefs";
import { usePlayer } from "@/stores/player";
import type { TranscriptSegment } from "@/lib/types";

type Session = { videoId: string; running: boolean; progress?: string; error?: string };

export function useCaptionTranslation(videoId: string, segments: TranscriptSegment[], captionsOn: boolean, show: () => void) {
  const client = useQueryClient();
  const [session, setSession] = useState<Session>();
  const active = useRef<AbortController | null>(null);
  const current = session?.videoId === videoId ? session : undefined;
  const mode = useCaptionPrefs((s) => s.mode);
  // 隐藏字幕或改回单语中文时，不继续为用户看不到的译文消耗额度。
  useEffect(() => {
    if (!current?.running || (captionsOn && mode !== "original")) return;
    active.current?.abort();
    active.current = null;
    setSession(undefined);
  }, [captionsOn, mode, current?.running]);
  useEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, [videoId]);

  async function start() {
    if (active.current || !segments.length) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const queryKey = qk.translations(videoId, "en");
    const refresh = () => void client.invalidateQueries({ queryKey });
    show();
    setSession({ videoId, running: true });
    const prefs = useCaptionPrefs.getState();
    prefs.setLang("en");
    prefs.setMode("bilingual");
    try {
      // 原文未变的句子已由后端筛出。全部命中时连模型配置都不用读。
      const rows = await client.fetchQuery({ queryKey, queryFn: () => ipc.translation.list(videoId, "en") });
      if (signal.aborted) return;
      const done = new Set(rows.filter((row) => row.text.trim()).map((row) => row.segment_idx));
      if (segments.some((s) => s.text.trim() && !done.has(s.segment_idx))) {
        const id = crypto.randomUUID();
        signal.addEventListener("abort", () => { void ipc.translation.cancel(id).catch(() => {}); }, { once: true });
        await ipc.translation.run(videoId, "en", id, (progress) => {
          if (signal.aborted || !progress.done) return;
          if (progress.phase === "translate") {
            setSession({ videoId, running: true, progress: `${progress.done}/${progress.total}` });
            refresh();
          }
        }, {
          captionStartMs: Math.floor(usePlayer.getState().currentMs),
          profileId: useAssistantUi.getState().modelProfileId,
          signal,
        });
        refresh();
      }
      if (!signal.aborted) setSession({ videoId, running: false });
    } catch (error) {
      refresh();
      if (!signal.aborted) setSession({ videoId, running: false, error: humanizeError(error) });
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  const enabled = !!current && !current.error;
  function toggle() {
    if (!enabled) return void start();
    active.current?.abort();
    active.current = null;
    setSession(undefined);
    useCaptionPrefs.getState().setMode("original");
  }
  return { enabled, toggle, running: !!current?.running, progress: current?.progress, error: current?.error };
}
