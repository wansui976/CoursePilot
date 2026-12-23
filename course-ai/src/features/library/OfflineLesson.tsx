import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { queries } from "@/lib/queries";
import type { OnlineVideo } from "@/lib/ipc";
import { displayTitle } from "@/lib/videoTitle";
import { Button } from "@/ui/button";
import { Select } from "@/ui/select";
import { humanizeError } from "@/lib/errors";

export function OfflineLesson({ entry }: { entry: OnlineVideo }) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const options = queries.videos(entry.course_id);
  const { data = [] } = useQuery(options);
  const [id, setId] = useState("");
  const local = data.filter(v => v.source_type === "local" && v.file_path);
  const linked = local.filter(v => v.source_uri === entry.url);
  const bind = useMutation({
    mutationFn: (videoId: string) => invoke("cmd_online_study_bind", {
      videoId, entryId: entry.id, unlink: linked.some(v => v.id === videoId),
    }),
    onSuccess: async () => {
      setId("");
      await client.invalidateQueries({ queryKey: options.queryKey });
    },
  });
  return (
    <details className="group rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card)] text-sm">
      <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-1.5 px-4 text-[var(--text-strong)] [&::-webkit-details-marker]:hidden">
        {t("bilibiliOnline.offlineSummary")}
        {linked.length > 0 && <span className="text-xs tabular-nums text-[var(--text-muted)]">{linked.length}</span>}
        <ChevronRight
          aria-hidden="true"
          className="ml-auto h-4 w-4 flex-none text-[var(--text-faint)] transition-transform group-open:rotate-90"
        />
      </summary>
      <div className="grid gap-3 border-t border-[var(--border-faint)] px-4 pb-4 pt-3">
        <p className="text-xs leading-relaxed text-[var(--text-muted)]">{t("bilibiliOnline.offlineHint")}</p>
        {linked.map((video) => (
          <div key={video.id} className="flex items-center gap-3">
            <span className="ca-name min-w-0 flex-1 truncate" title={displayTitle(video.title)}>{displayTitle(video.title)}</span>
            <Button size="sm" variant="ghost" className="ca-touch-44" disabled={bind.isPending} onClick={() => bind.mutate(video.id)}>
              {t("bilibiliOnline.unlink")}
            </Button>
          </div>
        ))}
        {linked.length === 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <Select
              aria-label={t("bilibiliOnline.localVideo")}
              className="min-w-[10em] flex-1"
              value={id}
              onChange={(event) => setId(event.target.value)}
            >
              <option value="">{t("bilibiliOnline.chooseLocal")}</option>
              {local.filter((video) => !video.source_uri).map((video) => (
                <option key={video.id} value={video.id}>{displayTitle(video.title)}</option>
              ))}
            </Select>
            <Button variant="outline" className="ca-touch-44" disabled={!id || bind.isPending} onClick={() => bind.mutate(id)}>
              {t("bilibiliOnline.confirmLink")}
            </Button>
          </div>
        )}
        {bind.isError && <p role="alert" className="text-xs text-[var(--status-err)]">{humanizeError(bind.error)}</p>}
      </div>
    </details>
  );
}
