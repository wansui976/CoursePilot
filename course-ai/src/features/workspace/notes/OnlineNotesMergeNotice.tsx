import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { NotebookPen } from "lucide-react";
import { ipc, type OnlineVideo } from "@/lib/ipc";
import { bilibiliVideoKey, onlineStudyQuery } from "@/lib/bilibiliOnlineStudy";
import { notesCoordinator } from "@/lib/notesCoordinator";
import { formatMs } from "@/lib/time";
import type { Video } from "@/lib/types";

/** 并进笔记时写在这一讲笔记末尾的一节。时间写成 [mm:ss]：下载下来的就是同一个视频（同一 P），点了跳到同一秒。 */
export function onlineNotesMarkdown(heading: string, entry: Pick<OnlineVideo, "notes">): string {
  const lines = entry.notes.map((note) => `- [${formatMs(note.ms)}] ${note.text.replace(/\s*\n\s*/g, " ")}`);
  return `## ${heading}\n\n${lines.join("\n")}\n`;
}

/**
 * 在线学习时给这一讲记过笔记、后来下载处理好了：在笔记上方说一声，给「并进笔记」「先不」。
 * 只在处理完以后出现——处理时 AI 生成的笔记会整份替换这一讲的笔记，早并进去会被盖掉。
 * 并进去之后删掉在线学习里这一条（笔记已经在这一讲里了，留着会搜到两份）。
 */
export function OnlineNotesMergeNotice({ video, ready }: { video: Video | undefined; ready: boolean }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = video?.processed_status === "done" ? bilibiliVideoKey(video.source_uri) : null;
  const courseId = video?.course_id ?? "";
  const { data } = useQuery({
    queryKey: onlineStudyQuery(courseId),
    queryFn: () => ipc.onlineStudy.list(courseId),
    enabled: ready && key != null,
    staleTime: 30_000,
  });
  useEffect(() => {
    setDismissed(false);
    setError(null);
  }, [video?.id]);

  const entry = key ? data?.find((item) => item.notes.length > 0 && bilibiliVideoKey(item.url) === key) : undefined;
  if (!video || !entry || dismissed) return null;

  async function merge() {
    if (!video || !entry) return;
    setBusy(true);
    setError(null);
    try {
      await notesCoordinator.appendAnswer(video.id, onlineNotesMarkdown(t("notes.onlineMergeHeading"), entry));
      await ipc.onlineStudy.remove(entry.id);
      await qc.invalidateQueries({ queryKey: onlineStudyQuery(video.course_id) });
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div role="note" className="ca-callout info mb-3">
      <NotebookPen className="ca-callout-icon" />
      <span className="min-w-0 flex-1 text-[var(--text-normal)]">
        {error ?? t("notes.onlineMergeHint", { count: entry.notes.length })}
      </span>
      <button type="button" className="ca-callout-act" disabled={busy} onClick={() => void merge()}>
        {t("notes.onlineMerge")}
      </button>
      <button type="button" className="ca-callout-act" disabled={busy} onClick={() => setDismissed(true)}>
        {t("notes.onlineMergeLater")}
      </button>
    </div>
  );
}
