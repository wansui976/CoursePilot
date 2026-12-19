import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { ipc } from "@/lib/ipc";
import { Button } from "@/ui/button";

const key = "bili_online_ai_opt_in";
const queryKey = [key];

export function OnlineAI({ draft }: { draft?: (result: string) => void }) {
  const client = useQueryClient();
  const enabled = useQuery({ queryKey, queryFn: () => ipc.settings.get(key) });
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [kind, setKind] = useState("notes");
  const generate = useMutation({
    mutationFn: () => invoke<string>("cmd_online_study_generate", { text, kind }),
    retry: false,
  });
  const toggle = useMutation({
    mutationFn: async (next: boolean) => {
      const value = next ? "1" : "0";
      await ipc.settings.set(key, value);
      client.setQueryData(queryKey, value);
      generate.reset();
    },
  });
  const on = enabled.data === "1";
  return <section className="grid gap-2 rounded-lg border border-[var(--border-subtle)] p-3 text-sm">
    <label><input type="checkbox" checked={on} disabled={toggle.isPending || enabled.isPending}
      onChange={(event) => toggle.mutate(event.target.checked)} /> 启用 B 站在线学习 AI API</label>
    <p>默认关闭。仅点击生成时向已配置的笔记模型发送下方文本，可能产生费用。关闭不撤回已发送的请求。</p>
    {(toggle.isError || enabled.isError) && <p role="alert">无法读取或保存开关，请重试。</p>}
    {on && draft && <>
      <input type="file" aria-label="读取字幕" accept=".srt,.vtt,.txt" onChange={async event => {
        const file = event.target.files?.[0];
        if (!file) return;
        setError("");
        if (file.size > 512000) { setError("请先将字幕拆分至 500 KB 以内"); return; }
        try { setText(await file.text()); } catch { setError("读取失败，请直接粘贴字幕"); }
      }} />
      <textarea className="w-full rounded border bg-transparent p-2" rows={5} value={text}
        placeholder="粘贴或导入你有权使用的字幕，发送前可编辑" onChange={e => setText(e.target.value)} />
      <select value={kind} onChange={e => setKind(e.target.value)}>
        <option value="notes">章节笔记</option><option value="quiz">练习题与解析</option>
      </select>
      {error && <p role="alert">{error}</p>}
      <Button disabled={!text.trim() || text.length > 24000 || generate.isPending || toggle.isPending}
        onClick={() => generate.mutate()}>{generate.isPending ? "生成中…" : "发送并生成"}（{text.length}/24000）</Button>
      {generate.isError && <p role="alert">{String(generate.error)}</p>}
      {generate.data && <><p className="whitespace-pre-wrap">{generate.data}</p>
        <Button onClick={() => draft(generate.data)}>追加到笔记草稿</Button></>}
    </>}
  </section>;
}
