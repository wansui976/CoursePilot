import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { ipc } from "@/lib/ipc";
import { decodeTextFile } from "@/lib/manualImport";
import { humanizeError } from "@/lib/errors";
import { Button } from "@/ui/button";

const key = "bili_online_ai_opt_in";
const queryKey = [key];
const MAX_CHARS = 24000;

export function OnlineAI({ draft, videoId }: { draft?: (result: string) => void; videoId?: string }) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const enabled = useQuery({ queryKey, queryFn: () => ipc.settings.get(key) });
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [kind, setKind] = useState(videoId ? "discussion" : "notes");
  const prepare = useMutation({
    mutationFn: async () => {
      if (!videoId) return;
      const [comments, danmaku] = await Promise.all([
        ipc.danmaku.comments(videoId), ipc.danmaku.list(videoId),
      ]);
      // 「评论」「秒 弹幕」是发给模型的提示前缀，不是界面文字，不跟界面语言走。
      const rows = [...comments.comments].sort((a, b) => b.like_count - a.like_count).slice(0, 60)
        .map(row => "评论 " + row.text);
      const lines = danmaku.slice(0, 150).map(row => Math.floor(row.start_ms / 1000) + "秒 弹幕 " + row.text);
      setText([...new Set([...rows, ...lines])].join("\n").slice(0, MAX_CHARS));
      if (!rows.length && !lines.length) throw new Error(t("onlineAi.noSource"));
    },
  });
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
      onChange={(event) => toggle.mutate(event.target.checked)} /> {t("onlineAi.enable")}</label>
    <p>{t("onlineAi.hint")}</p>
    {(toggle.isError || enabled.isError) && <p role="alert">{t("onlineAi.toggleError")}</p>}
    {on && (draft || videoId) && <>
      {videoId && <>
        <Button disabled={prepare.isPending} onClick={() => prepare.mutate()}>{t("onlineAi.preview")}</Button>
        <p>{t("onlineAi.privacy")}</p>
        {prepare.isError && <p role="alert">{humanizeError(prepare.error)}</p>}
      </>}
      <input type="file" aria-label={t("onlineAi.subtitleFile")} accept=".srt,.vtt,.txt" onChange={async event => {
        const file = event.target.files?.[0];
        if (!file) return;
        setError("");
        if (file.size > 512000) { setError(t("onlineAi.tooLarge")); return; }
        // 中文字幕常是 GBK / GB18030 或 UTF-16：和导入题目同一套认法，免得乱码发给模型。
        try { setText(await decodeTextFile(file)); } catch { setError(t("onlineAi.readFailed")); }
      }} />
      <textarea className="w-full rounded border bg-transparent p-2" rows={5} value={text}
        placeholder={t("onlineAi.placeholder")} onChange={e => setText(e.target.value)} />
      <select aria-label={t("onlineAi.kindLabel")} value={kind} onChange={e => setKind(e.target.value)}>
        {videoId && <option value="discussion">{t("onlineAi.kindDiscussion")}</option>}
        <option value="notes">{t("onlineAi.kindNotes")}</option><option value="quiz">{t("onlineAi.kindQuiz")}</option>
      </select>
      {error && <p role="alert">{error}</p>}
      <Button disabled={!text.trim() || text.length > MAX_CHARS || generate.isPending || toggle.isPending}
        onClick={() => generate.mutate()}>{t(generate.isPending ? "onlineAi.generating" : "onlineAi.send", { count: text.length, max: MAX_CHARS })}</Button>
      {generate.isError && <p role="alert">{humanizeError(generate.error)}</p>}
      {generate.data && <><p className="whitespace-pre-wrap">{generate.data}</p>
        {draft && <Button onClick={() => draft(generate.data)}>{t("onlineAi.appendDraft")}</Button>}</>}
    </>}
  </section>;
}
