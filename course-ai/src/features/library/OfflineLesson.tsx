import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { queries } from "@/lib/queries";
import type { OnlineVideo } from "@/lib/ipc";
import { Button } from "@/ui/button";

export function OfflineLesson({ entry }: { entry: OnlineVideo }) {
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
    <summary>关联离线视频 · {linked.length}</summary>
    <p>先将有权使用的视频导入同一课程，再选择对应分 P。关联会记录来源，不复制文件。可从课程库离线播放。</p>
    {linked.map(v => <div key={v.id}>{v.title}
      <Button size="sm" disabled={bind.isPending} onClick={() => bind.mutate(v.id)}>解除关联</Button>
    </div>)}
    {!linked.length && <>
      <select aria-label="本地视频" className="w-full" value={id} onChange={e => setId(e.target.value)}>
        <option value="">选择本地视频</option>
        {local.filter(v => !v.source_uri).map(v => <option key={v.id} value={v.id}>{v.title}</option>)}
      </select>
      <Button size="sm" disabled={!id || bind.isPending} onClick={() => bind.mutate(id)}>确认关联</Button>
    </>}
    {bind.isError && <p role="alert">{String(bind.error)}</p>}
  </details>;
}
