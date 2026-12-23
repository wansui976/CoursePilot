import { isAndroid } from "@/lib/platform";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { NotebookPen } from "lucide-react";
import { ipc } from "@/lib/ipc";
import { bilibiliVideoKey, onlineNotesToAppend, onlineStudyQuery } from "@/lib/bilibiliOnlineStudy";
import { notesCoordinator } from "@/lib/notesCoordinator";
import type { Video } from "@/lib/types";
import { humanizeError } from "@/lib/errors";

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
    setBusy(false);
    setDismissed(false);
    setError(null);
  }, [video?.id]);

  const entry = key ? data?.find((item) => item.notes.length > 0 && bilibiliVideoKey(item.url) === key) : undefined;
  const target = video?.id;
  const marker = target && entry ? "bili.copied." + target + "." + entry.id : "";
  // 自动复制的回调只认发起时的那一讲那一条：换了讲再回来的回调不能把新的提示收掉。
  const markerRef = useRef(marker);
  useEffect(() => {
    markerRef.current = marker;
  }, [marker]);
  // 追加只补这一讲笔记里还没有的几条（排队轮到时按最新的笔记算），所以这里被重跑
  // （列表重新拉取换了 entry 对象）、或别的设备已经并过，都不会接第二遍。
  useEffect(() => {
    if (!isAndroid() || !ready || !target || !entry || !marker) return;
    try {
      if (localStorage.getItem(marker) === String(entry.updated_at)) {
        setDismissed(true);
        return;
      }
      if (localStorage.getItem("bili.copyOnline") !== "1") return;
    } catch { return; }
    setBusy(true);
    setError(null);
    const heading = t("notes.onlineMergeHeading");
    const stamp = String(entry.updated_at);
    void notesCoordinator.appendAnswer(target, (document) => onlineNotesToAppend(heading, entry, document))
      .then(() => {
        try { localStorage.setItem(marker, stamp); } catch { /* 记不下就下次再比一遍，不会重复 */ }
        if (markerRef.current === marker) setDismissed(true);
      })
      .catch((cause) => { if (markerRef.current === marker) setError(humanizeError(cause)); })
      .finally(() => { if (markerRef.current === marker) setBusy(false); });
  }, [ready, target, entry, marker, t]);
  if (!video || !entry || dismissed) return null;

  async function merge() {
    if (!video || !entry) return;
    setBusy(true);
    setError(null);
    const heading = t("notes.onlineMergeHeading");
    try {
      await notesCoordinator.appendAnswer(video.id, (document) => onlineNotesToAppend(heading, entry, document));
      await ipc.onlineStudy.remove(entry.id);
      await qc.invalidateQueries({ queryKey: onlineStudyQuery(video.course_id) });
    } catch (cause) {
      setError(humanizeError(cause));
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
