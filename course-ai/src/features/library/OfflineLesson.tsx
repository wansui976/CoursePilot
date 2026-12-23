import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { queries } from "@/lib/queries";
import type { OnlineVideo } from "@/lib/ipc";
import { Button } from "@/ui/button";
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
  return <details className="text-sm">
    <summary>{t("bilibiliOnline.offlineSummary", { count: linked.length })}</summary>
    <p>{t("bilibiliOnline.offlineHint")}</p>
    {linked.map(v => <div key={v.id}>{v.title}
      <Button size="sm" disabled={bind.isPending} onClick={() => bind.mutate(v.id)}>{t("bilibiliOnline.unlink")}</Button>
    </div>)}
    {!linked.length && <>
      <select aria-label={t("bilibiliOnline.localVideo")} className="w-full" value={id} onChange={e => setId(e.target.value)}>
        <option value="">{t("bilibiliOnline.chooseLocal")}</option>
        {local.filter(v => !v.source_uri).map(v => <option key={v.id} value={v.id}>{v.title}</option>)}
      </select>
      <Button size="sm" disabled={!id || bind.isPending} onClick={() => bind.mutate(id)}>{t("bilibiliOnline.confirmLink")}</Button>
    </>}
    {bind.isError && <p role="alert">{humanizeError(bind.error)}</p>}
  </details>;
}
