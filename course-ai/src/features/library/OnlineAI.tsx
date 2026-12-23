import { useRef, useState } from "react";
import { FileUp } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { ipc } from "@/lib/ipc";
import { decodeTextFile } from "@/lib/manualImport";
import { humanizeError } from "@/lib/errors";
import { Row } from "@/features/settings/primitives";
import { Button } from "@/ui/button";
import { Select } from "@/ui/select";
import { Switch } from "@/ui/switch";

const key = "bili_online_ai_opt_in";
const queryKey = [key];
const MAX_CHARS = 24000;

/** B 站在线学习的 AI 整理：开关一行，打开后贴字幕或取弹幕评论，点了才发给模型。设置里只有开关。 */
export function OnlineAI({ draft, videoId }: { draft?: (result: string) => void; videoId?: string }) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const enabled = useQuery({ queryKey, queryFn: () => ipc.settings.get(key) });
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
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
  const canRun = Boolean(draft || videoId);
  const switchRow = (
    <Row
      label={t("onlineAi.enable")}
      hint={t("onlineAi.hint")}
      status={
        toggle.isError || enabled.isError ? (
          <span role="alert" className="text-[var(--status-err)]">{t("onlineAi.toggleError")}</span>
        ) : undefined
      }
      layout="inline"
    >
      <Switch
        aria-label={t("onlineAi.enable")}
        checked={on}
        disabled={toggle.isPending || enabled.isPending}
        onCheckedChange={(next) => toggle.mutate(next)}
      />
    </Row>
  );
  // 设置里只有这一个开关，跟着那一组的行排。
  if (!canRun) return switchRow;

  return (
    <section className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card)] text-sm">
      {switchRow}
      {on && (
        <div className="grid gap-3 border-t border-[var(--border-faint)] px-4 pb-4 pt-3">
          <div className="flex flex-wrap items-center gap-2">
            {videoId && (
              <Button size="sm" variant="outline" className="ca-touch-44" disabled={prepare.isPending} onClick={() => prepare.mutate()}>
                {t("onlineAi.preview")}
              </Button>
            )}
            <Button size="sm" variant="outline" className="ca-touch-44" onClick={() => fileRef.current?.click()}>
              <FileUp aria-hidden="true" />
              {t("onlineAi.subtitleFile")}
            </Button>
            <input
              ref={fileRef}
              type="file"
              hidden
              aria-label={t("onlineAi.subtitleFile")}
              accept=".srt,.vtt,.txt"
              onChange={async (event) => {
                const file = event.target.files?.[0];
                // 同一个文件再选一次也要触发。
                event.target.value = "";
                if (!file) return;
                setError("");
                if (file.size > 512000) {
                  setError(t("onlineAi.tooLarge"));
                  return;
                }
                // 中文字幕常是 GBK / GB18030 或 UTF-16：和导入题目同一套认法，免得乱码发给模型。
                try {
                  setText(await decodeTextFile(file));
                } catch {
                  setError(t("onlineAi.readFailed"));
                }
              }}
            />
          </div>
          {prepare.isError && <p role="alert" className="text-xs text-[var(--status-err)]">{humanizeError(prepare.error)}</p>}
          {error && <p role="alert" className="text-xs text-[var(--status-err)]">{error}</p>}
          <div>
            <textarea
              className="block w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm text-[var(--text-strong)] outline-none transition-colors placeholder:text-[var(--text-faint)] focus-visible:border-[var(--focus-ring)]"
              rows={5}
              value={text}
              placeholder={t("onlineAi.placeholder")}
              onChange={(event) => setText(event.target.value)}
            />
            <p className="mt-1.5 flex items-baseline gap-3 text-xs leading-5 text-[var(--text-muted)]">
              <span className="min-w-0 flex-1">{videoId && t("onlineAi.privacy")}</span>
              {text && (
                <span className={`flex-none tabular-nums ${text.length > MAX_CHARS ? "text-[var(--status-err)]" : "text-[var(--text-faint)]"}`}>
                  {text.length} / {MAX_CHARS}
                </span>
              )}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Select
              aria-label={t("onlineAi.kindLabel")}
              className="min-w-[10em] flex-1"
              value={kind}
              onChange={(event) => setKind(event.target.value)}
            >
              {videoId && <option value="discussion">{t("onlineAi.kindDiscussion")}</option>}
              <option value="notes">{t("onlineAi.kindNotes")}</option>
              <option value="quiz">{t("onlineAi.kindQuiz")}</option>
            </Select>
            <Button
              variant="outline"
              className="ca-touch-44"
              disabled={!text.trim() || text.length > MAX_CHARS || generate.isPending || toggle.isPending}
              onClick={() => generate.mutate()}
            >
              {t(generate.isPending ? "onlineAi.generating" : "onlineAi.send")}
            </Button>
          </div>
          {generate.isError && <p role="alert" className="text-xs text-[var(--status-err)]">{humanizeError(generate.error)}</p>}
          {generate.data && (
            <div className="border-t border-[var(--border-faint)] pt-3">
              <p className="whitespace-pre-wrap leading-relaxed text-[var(--text-normal)]">{generate.data}</p>
              {draft && (
                <Button size="sm" variant="outline" className="ca-touch-44 mt-2" onClick={() => draft(generate.data)}>
                  {t("onlineAi.appendDraft")}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
