import { useRef, useState, type FormEvent, type RefObject } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useTranslation } from "react-i18next";
import { ipc } from "@/lib/ipc";
import { parseTimestamp } from "@/lib/markdownToTiptap";
import { bilibiliShare, bilibiliVideoUrl } from "@/lib/sourceUrl";
import { onlineStudyQuery, onlineStudySetting } from "@/lib/bilibiliOnlineStudy";
import { formatMs } from "@/lib/time";
import { Button } from "@/ui/button";
import { Modal } from "@/ui/dialog";
import { Select } from "@/ui/select";
import { Pencil, Trash2 } from "lucide-react";
import { ErrorNote } from "@/ui/ErrorNote";
import { Timestamp } from "@/ui/marks";

interface OnlineNote {
  ms: number;
  text: string;
}

interface OnlineVideo {
  url: string;
  title: string;
  startMs?: number;
  notes: OnlineNote[];
}

const inputClass = "w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm outline-none focus:border-[var(--focus-ring)]";

function parseOnlineVideos(value: string | null): OnlineVideo[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    const candidates = parsed as unknown[];
    return candidates.flatMap((candidate): OnlineVideo[] => {
      if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return [];
      const record = candidate as Record<string, unknown>;
      const url = typeof record.url === "string" ? bilibiliVideoUrl(record.url) : null;
      if (!url) return [];

      const noteCandidates = Array.isArray(record.notes) ? (record.notes as unknown[]) : [];
      const notes = noteCandidates.flatMap((candidateNote): OnlineNote[] => {
        if (typeof candidateNote !== "object" || candidateNote === null || Array.isArray(candidateNote)) return [];
        const note = candidateNote as Record<string, unknown>;
        if (
          typeof note.ms !== "number" ||
          !Number.isFinite(note.ms) ||
          note.ms < 0 ||
          typeof note.text !== "string"
        ) return [];
        return [{ ms: note.ms, text: note.text }];
      });
      const startMs =
        typeof record.startMs === "number" && Number.isFinite(record.startMs) && record.startMs >= 0
          ? record.startMs
          : undefined;
      const title =
        typeof record.title === "string" && record.title.trim()
          ? record.title.trim()
          : url.pathname.slice("/video/".length);
      return [{ url: url.href, title, startMs, notes }];
    });
  } catch {
    return [];
  }
}

export function BilibiliOnlineDialog({
  courseId,
  onClose,
  onDownload,
  returnFocusRef,
}: {
  courseId: string;
  onClose: () => void;
  onDownload?: (url: string) => void;
  returnFocusRef: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const key = onlineStudySetting(courseId);
  const queryKey = onlineStudyQuery(courseId);
  const [link, setLink] = useState("");
  const [title, setTitle] = useState("");
  const [selected, setSelected] = useState<string>();
  const [clock, setClock] = useState("");
  const [note, setNote] = useState("");
  const noteInput = useRef<HTMLTextAreaElement>(null);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  /** 移除带笔记的视频要再点一次确认，免得一下把笔记全丢了。 */
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState<string>();
  const saved = useQuery({
    queryKey,
    queryFn: async (): Promise<OnlineVideo[]> => {
      const value = await ipc.settings.get(key);
      return parseOnlineVideos(value);
    },
  });
  const videos = saved.data ?? [];
  const video = videos.find((item) => item.url === selected) ?? videos[0];
  const save = useMutation({
    onMutate: () => client.cancelQueries({ queryKey }),
    mutationFn: (next: OnlineVideo[]) => ipc.settings.set(key, JSON.stringify(next)),
    onSuccess: (_, next) => client.setQueryData(queryKey, next),
  });

  function resetNote() {
    setClock("");
    setNote("");
    setEditingIndex(null);
  }

  async function saveVideo(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(undefined);
    const share = bilibiliShare(link);
    if (!share) {
      setError(t("bilibiliOnline.invalidLink"));
      return;
    }
    const { url, startMs } = share;
    const existing = videos.find((item) => item.url === url.href);
    if (!existing || title.trim() || startMs !== undefined) {
      const entry: OnlineVideo = {
        url: url.href,
        title: title.trim() || existing?.title || share.title || url.pathname.slice("/video/".length),
        startMs: startMs ?? existing?.startMs,
        notes: existing?.notes ?? [],
      };
      try {
        await save.mutateAsync(existing
          ? videos.map((item) => item === existing ? entry : item)
          : [...videos, entry]);
      } catch {
        return;
      }
    }
    setSelected(url.href);
    setLink("");
    setTitle("");
    resetNote();
  }

  async function saveNote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!video || !note.trim()) return;
    setError(undefined);
    const label = clock.trim() || "0:00";
    const ms = parseTimestamp(label);
    // parseTimestamp rejects seconds > 59 and the middle field > 59 in hh:mm:ss;
    // mm:ss intentionally permits long-lecture minute counts above 59.
    const hasClockFormat = /^\d{1,3}:\d{2}(?::\d{2})?$/.test(label);
    const isZero = /^0+:00(?::00)?$/.test(label);
    if (!hasClockFormat || (!ms && !isZero)) {
      setError(t("bilibiliOnline.invalidTime"));
      return;
    }
    const notes = [...video.notes];
    notes[editingIndex ?? notes.length] = { ms, text: note.trim() };
    notes.sort((a, b) => a.ms - b.ms);
    try {
      await save.mutateAsync(videos.map((item) => item === video ? { ...item, notes } : item));
      resetNote();
    } catch {
      // Keep the draft so the user can retry a failed save.
    }
  }

  async function removeNote(index: number) {
    if (!video) return;
    setError(undefined);
    const notes = video.notes.filter((_, i) => i !== index);
    try {
      await save.mutateAsync(videos.map((item) => item === video ? { ...item, notes } : item));
      if (editingIndex !== null) resetNote();
    } catch {
      // 失败原因在下面的 ErrorNote 里。
    }
  }

  async function removeVideo() {
    if (!video) return;
    if (video.notes.length > 0 && !confirmRemove) {
      setConfirmRemove(true);
      return;
    }
    setError(undefined);
    try {
      await save.mutateAsync(videos.filter((item) => item !== video));
      setSelected(undefined);
      setConfirmRemove(false);
      resetNote();
    } catch {
      // 同上。
    }
  }

  function play(ms?: number) {
    if (!video) return;
    const url = bilibiliVideoUrl(video.url);
    if (!url) return;
    const startMs = ms ?? video.startMs;
    if (startMs !== undefined) url.searchParams.set("t", String(Math.floor(startMs / 1000)));
    setError(undefined);
    void openUrl(url.href).catch((failure: unknown) => setError(String(failure)));
  }

  return (
    <Modal
      open
      locked={save.isPending}
      size="xl"
      title={t("bilibiliOnline.title")}
      description={t("bilibiliOnline.hint")}
      onOpenChange={(open) => { if (!open) onClose(); }}
      returnFocusTo={() => returnFocusRef.current}
    >
      {saved.isPending && <p role="status">{t("bilibiliOnline.loading")}</p>}
      {saved.isError && <ErrorNote error={saved.error} onRetry={() => void saved.refetch()} />}
      {saved.isSuccess && (
        <div className="mt-4 grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]">
          <div className="space-y-3">
            <form onSubmit={saveVideo} className="space-y-2">
              <label className="block text-sm">
                {t("bilibiliOnline.link")}
                <textarea
                  className={inputClass}
                  rows={2}
                  value={link}
                  onChange={(event) => setLink(event.target.value)}
                  autoCapitalize="off"
                  autoCorrect="off"
                />
              </label>
              <p className="text-xs text-[var(--text-muted)]">{t("bilibiliOnline.linkHint")}</p>
              <label className="block text-sm">
                {t("bilibiliOnline.name")}
                <input className={inputClass} value={title} onChange={(event) => setTitle(event.target.value)} />
              </label>
              <Button size="sm" type="submit" disabled={!link.trim() || save.isPending}>{t("bilibiliOnline.saveVideo")}</Button>
            </form>
            {video && (
              <div className="space-y-1.5">
                <label htmlFor="bilibili-online-saved" className="block text-sm">
                  {t("bilibiliOnline.saved")}
                </label>
                <div className="flex items-center gap-1.5">
                  <Select
                    id="bilibili-online-saved"
                    className="min-w-0 flex-1"
                    disabled={save.isPending}
                    value={video.url}
                    onChange={(event) => {
                      setSelected(event.target.value);
                      setConfirmRemove(false);
                      resetNote();
                      setError(undefined);
                    }}
                  >
                    {videos.map((item) => (
                      <option key={item.url} value={item.url}>
                        {item.title} · P{new URL(item.url).searchParams.get("p") ?? "1"}
                      </option>
                    ))}
                  </Select>
                  <button
                    type="button"
                    className="ca-icon-btn ca-touch-44 flex-none"
                    aria-label={t("bilibiliOnline.removeVideo")}
                    title={t("bilibiliOnline.removeVideo")}
                    disabled={save.isPending}
                    onClick={() => void removeVideo()}
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
                {confirmRemove && (
                  <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
                    <span className="min-w-0 flex-1">{t("bilibiliOnline.removeConfirm", { count: video.notes.length })}</span>
                    <Button size="sm" variant="destructive" disabled={save.isPending} onClick={() => void removeVideo()}>
                      {t("bilibiliOnline.remove")}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmRemove(false)}>
                      {t("bilibiliOnline.cancel")}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
          {video && (
            <div className="min-w-0 space-y-3">
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="primary" onClick={() => play()}>
                  {video.startMs
                    ? t("bilibiliOnline.playAt", { time: formatMs(video.startMs) })
                    : t("bilibiliOnline.play")}
                </Button>
                {onDownload && <Button size="sm" variant="outline" disabled={save.isPending} onClick={() => onDownload(video.url)}>{t("bilibiliOnline.download")}</Button>}
              </div>
              <form onSubmit={saveNote} className="space-y-2">
                <label className="block text-sm">
                  {t("bilibiliOnline.time")}
                  <input className={inputClass} placeholder="07:10" value={clock} onChange={(event) => setClock(event.target.value)} />
                </label>
                <label className="block text-sm">
                  {t("bilibiliOnline.note")}
                  <textarea ref={noteInput} className={inputClass} rows={2} value={note} onChange={(event) => setNote(event.target.value)} />
                </label>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" type="submit" disabled={!note.trim() || save.isPending}>
                    {t(editingIndex === null ? "bilibiliOnline.saveNote" : "bilibiliOnline.saveEdit")}
                  </Button>
                  {editingIndex !== null && (
                    <Button size="sm" type="button" variant="outline" disabled={save.isPending} onClick={resetNote}>
                      {t("bilibiliOnline.cancelEdit")}
                    </Button>
                  )}
                </div>
              </form>
              <ul className="space-y-2">
                {video.notes.map((item, index) => (
                  <li key={index} className="flex items-start gap-2 text-sm">
                    <Timestamp ms={item.ms} onSeek={play} className="ca-touch-44 flex-none" />
                    <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{item.text}</span>
                    <button
                      type="button"
                      className="ca-icon-btn ca-touch-44 flex-none"
                      aria-label={t("bilibiliOnline.editAt", { time: formatMs(item.ms) })}
                      title={t("bilibiliOnline.edit")}
                      disabled={save.isPending}
                      onClick={() => {
                        setEditingIndex(index);
                        setClock(formatMs(item.ms));
                        setNote(item.text);
                        setError(undefined);
                        noteInput.current?.focus();
                      }}
                    >
                      <Pencil className="h-4 w-4" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="ca-icon-btn ca-touch-44 flex-none"
                      aria-label={t("bilibiliOnline.deleteAt", { time: formatMs(item.ms) })}
                      title={t("bilibiliOnline.delete")}
                      disabled={save.isPending}
                      onClick={() => void removeNote(index)}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {(error || save.isError) && <ErrorNote className="mt-3" error={error ?? save.error} />}
      <div className="mt-4 flex justify-end">
        <Button size="sm" variant="outline" disabled={save.isPending} onClick={onClose}>{t("bilibiliOnline.close")}</Button>
      </div>
    </Modal>
  );
}
