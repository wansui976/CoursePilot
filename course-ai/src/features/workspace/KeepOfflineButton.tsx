import { useQueryClient } from "@tanstack/react-query";
import { confirm } from "@tauri-apps/plugin-dialog";
import { Check, HardDriveDownload } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatFileSize } from "@/lib/fileSize";
import { ipc } from "@/lib/ipc";
import { keepOffline, useOfflineCopies, useOfflineProgress, useOfflineTask } from "@/lib/offlineLecture";
import { qk } from "@/lib/queryKeys";
import type { Video } from "@/lib/types";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";

/** 手机上在线讲次的「存到本机」：没网也能放。存着的时候写存了多少、能停；存好了点一下可以删掉。 */
export function KeepOfflineButton({ video }: { video: Video }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const copy = useOfflineCopies()?.find((item) => item.videoId === video.id);
  const task = useOfflineTask(video.id);
  const progress = useOfflineProgress((state) => state.byId[video.id]);
  const othersFirst = useOfflineProgress((state) => Object.keys(state.byId).some((id) => id !== video.id));
  const [error, setError] = useState<unknown>(null);

  if (task?.pending) {
    return (
      <>
        <span className="text-xs tabular-nums" role="status">
          {progress
            ? t("onlineLecture.offline.saving", {
                done: formatFileSize(progress.done),
                total: formatFileSize(progress.total),
              })
            : t(othersFirst ? "onlineLecture.offline.queued" : "onlineLecture.offline.starting")}
        </span>
        <Button size="sm" variant="ghost" onClick={() => void ipc.onlineStudy.offline.stop(video.id)}>
          {t("onlineLecture.offline.stop")}
        </Button>
      </>
    );
  }

  const remove = async () => {
    const ok = await confirm(t("onlineLecture.offline.removeConfirm", { size: formatFileSize(copy?.bytes ?? 0) }), {
      title: t("onlineLecture.offline.removeTitle"),
      kind: "warning",
      okLabel: t("common.delete"),
      cancelLabel: t("common.cancel"),
    });
    if (!ok) return;
    setError(null);
    await ipc.onlineStudy.offline.remove(video.id).catch(setError);
    await queryClient.invalidateQueries({ queryKey: qk.offlineLectures.list() });
  };
  const start = () => void keepOffline(queryClient, [video.id]);
  const failed = copy?.complete ? null : task?.error;
  return (
    <>
      {copy?.complete ? (
        <Button size="sm" variant="ghost" onClick={() => void remove()} title={t("onlineLecture.offline.removeTitle")}>
          <Check className="h-3.5 w-3.5" />
          {t("onlineLecture.offline.saved")}
        </Button>
      ) : (
        <Button size="sm" variant="ghost" onClick={start} title={t("onlineLecture.offline.hint")}>
          <HardDriveDownload className="h-3.5 w-3.5" />
          {t(copy ? "onlineLecture.offline.resume" : "onlineLecture.offline.save")}
        </Button>
      )}
      {(failed ?? error) != null && (
        <ErrorNote className="w-full" error={failed ?? error} onRetry={() => (failed ? start() : void remove())} />
      )}
    </>
  );
}
