import { OfflineLesson } from "./OfflineLesson";
import { OnlineAI } from "./OnlineAI";
import { OnlineLectureCard } from "./OnlineLectureCard";
import { isAndroid } from "@/lib/platform";
import { ImportRepair } from "./ImportRepair";
import { useRef, useState, type FormEvent, type RefObject } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ipc, type OnlineNote, type OnlineVideo } from "@/lib/ipc";
import { parseTimestamp } from "@/lib/markdownToTiptap";
import { bilibiliShare } from "@/lib/sourceUrl";
import { onlineStudyQuery } from "@/lib/bilibiliOnlineStudy";
import { bilibiliWatchUrl, openBilibili } from "@/lib/onlineLecture";
import { formatMs } from "@/lib/time";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { Modal } from "@/ui/dialog";
import { Select } from "@/ui/select";
import { Pencil, Trash2 } from "lucide-react";
import { ErrorNote } from "@/ui/ErrorNote";
import { Timestamp } from "@/ui/marks";
import { TextSkeleton } from "@/ui/skeleton";

/** 一条在线笔记最多几个字（按字算，和后端 online_study.rs 的 NOTE_MAX_CHARS 一致）。 */
const NOTE_MAX_CHARS = 2000;

/** 分享文案里的 b23.tv 短链码（只认字母数字，后端再校验一遍）。 */
function shortLinkCode(text: string) {
  return text.trim().match(/(?:^|[\s】])https?:\/\/b23\.tv\/([A-Za-z0-9]{1,32})(?=[?/#\s，。！？）]|$)/i)?.[1];
}

const inputClass =
  "mt-1.5 block w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm font-normal text-[var(--text-strong)] outline-none transition-colors placeholder:text-[var(--text-faint)] hover:border-[var(--border-strong)] focus-visible:border-[var(--focus-ring)] focus-visible:ring-[3px] focus-visible:ring-[color-mix(in_srgb,var(--focus-ring)_22%,transparent)]";
const labelClass = "block text-[length:var(--fs-sm)] font-medium text-[var(--text-normal)]";

export function BilibiliOnlineDialog({
  courseId,
  initialLink = "",
  onClose,
  onDownload,
  returnFocusRef,
}: {
  courseId: string;
  initialLink?: string;
  onClose: () => void;
  onDownload?: (url: string) => void;
  returnFocusRef: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const queryKey = onlineStudyQuery(courseId);
  const [link, setLink] = useState(initialLink);
  const [title, setTitle] = useState("");
  const [selected, setSelected] = useState<string>();
  const [clock, setClock] = useState("");
  const [note, setNote] = useState("");
  // AI 草稿接上去超过一条笔记的上限时截掉多余的，并说一声（否则保存时才被后端拒）。
  const [noteCut, setNoteCut] = useState(false);
  const noteInput = useRef<HTMLTextAreaElement>(null);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  /** 移除带笔记的视频要再点一次确认，免得一下把笔记全丢了。 */
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState<string>();
  const [failedLink, setFailedLink] = useState<string>();
  const saved = useQuery({
    queryKey,
    queryFn: () => ipc.onlineStudy.list(courseId),
  });
  const videos = saved.data ?? [];
  const video = videos.find((item) => item.id === selected) ?? videos[0];
  const parts = videos.filter((item) => video && new URL(item.url).pathname === new URL(video.url).pathname)
    .sort((a, b) => Number(new URL(a.url).searchParams.get("p") ?? 1) - Number(new URL(b.url).searchParams.get("p") ?? 1));
  const partIndex = parts.findIndex((item) => item.id === video?.id);
  function movePart(delta: number) {
    const next = parts[partIndex + delta];
    if (!next) return;
    setSelected(next.id);
    resetNote();
    setConfirmRemove(false);
    setError(undefined);
  }

  async function markTime() {
    const label = clock.trim();
    const ms = parseTimestamp(label);
    if (!/^\d{1,3}:\d{2}(?::\d{2})?$/.test(label) || (!ms && !/^0+:00(?::00)?$/.test(label))) {
      setError(t("bilibiliOnline.invalidTime"));
      return;
    }
    setError(undefined);
    setSelected(video.id);
    await save.mutateAsync(() => ipc.onlineStudy.save({
      courseId, url: video.url, title: video.title, startMs: ms, notes: video.notes,
    })).catch(() => {});
  }

  /** 每次改动都是整条写一个视频（或删掉它），写完重读列表。 */
  const save = useMutation({
    onMutate: () => client.cancelQueries({ queryKey }),
    mutationFn: (task: () => Promise<OnlineVideo | void>) => task(),
    onSettled: () => client.invalidateQueries({ queryKey }),
  });
  const write = (item: OnlineVideo, notes: OnlineNote[]) =>
    ipc.onlineStudy.save({
      courseId,
      url: item.url,
      title: item.title,
      startMs: item.start_ms,
      notes,
    });

  function resetNote() {
    setClock("");
    setNote("");
    setNoteCut(false);
    setEditingIndex(null);
  }

  function appendDraft(result: string) {
    const joined = [note, result].filter(Boolean).join("\n");
    const chars = Array.from(joined);
    const cut = chars.length > NOTE_MAX_CHARS;
    setNote(cut ? chars.slice(0, NOTE_MAX_CHARS).join("") : joined);
    setNoteCut(cut);
  }

  // 分享文案里的 b23.tv 短链：保存时直接展开（后端只问 b23.tv、不跟随跳转、只收视频页），不用再点一次。
  const resolving = useMutation({
    mutationFn: (code: string) => ipc.onlineStudy.resolveShort(code),
    onSuccess: async (url) => {
      if (!url || !bilibiliShare(url)) {
        setError(t("bilibiliOnline.invalidLink"));
        return;
      }
      const resolved = (link.trim().match(/^【[^】\r\n]+】/)?.[0] ?? "") + url;
      setLink(resolved);
      await saveVideo(undefined, resolved);
    },
    onError: () => setError(t("bilibiliOnline.invalidLink")),
  });

  async function saveVideo(event?: FormEvent<HTMLFormElement>, input = link) {
    event?.preventDefault();
    setFailedLink(undefined);
    setError(undefined);
    const share = bilibiliShare(input);
    const shortCode = share ? undefined : shortLinkCode(input);
    if (shortCode) {
      if (!resolving.isPending) resolving.mutate(shortCode);
      return;
    }
    if (!share) {
      setError(t("bilibiliOnline.invalidLink"));
      setFailedLink(input);
      return;
    }
    const { url, startMs } = share;
    const existing = videos.find((item) => item.url === url.href);
    let id = existing?.id;
    if (!existing || title.trim() || startMs !== undefined) {
      try {
        const stored = await save.mutateAsync(() =>
          ipc.onlineStudy.save({
            courseId,
            url: url.href,
            title: title.trim() || existing?.title || share.title || "",
            startMs: startMs ?? existing?.start_ms ?? null,
            notes: existing?.notes ?? [],
          }),
        );
        if (stored) id = stored.id;
      } catch {
        setFailedLink(input);
        return;
      }
    }
    setSelected(id);
    setLink("");
    setTitle("");
    resetNote();
  }

  async function saveNote(event: FormEvent<HTMLFormElement>) {
    setFailedLink(undefined);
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
      await save.mutateAsync(() => write(video, notes));
      resetNote();
    } catch {
      // Keep the draft so the user can retry a failed save.
    }
  }

  async function removeNote(index: number) {
    setFailedLink(undefined);
    if (!video) return;
    setError(undefined);
    const notes = video.notes.filter((_, i) => i !== index);
    try {
      await save.mutateAsync(() => write(video, notes));
      if (editingIndex !== null) resetNote();
    } catch {
      // 失败原因在下面的 ErrorNote 里。
    }
  }

  async function removeVideo() {
    setFailedLink(undefined);
    if (!video) return;
    if (video.notes.length > 0 && !confirmRemove) {
      setConfirmRemove(true);
      return;
    }
    setError(undefined);
    try {
      await save.mutateAsync(() => ipc.onlineStudy.remove(video.id));
      setSelected(undefined);
      setConfirmRemove(false);
      resetNote();
    } catch {
      // 同上。
    }
  }

  function play(ms?: number, external = false) {
    if (!video) return;
    const href = bilibiliWatchUrl(video.url, ms ?? video.start_ms ?? 0);
    if (!href) return;
    setError(undefined);
    void openBilibili(href, external).catch((failure: unknown) => setError(String(failure)));
  }

  return (
    <Modal
      open
      locked={save.isPending || resolving.isPending}
      size="xl"
      title={t("bilibiliOnline.title")}
      description={t("bilibiliOnline.hint")}
      onOpenChange={(open) => { if (!open) onClose(); }}
      returnFocusTo={() => returnFocusRef.current}
    >
      {saved.isPending && <TextSkeleton lines={4} className="mt-4 p-0" label={t("bilibiliOnline.loading")} />}
      {saved.isError && <ErrorNote className="mt-4" error={saved.error} onRetry={() => void saved.refetch()} />}
      {saved.isSuccess && (
        <fieldset disabled={resolving.isPending} className={cn("mt-4 grid min-w-0 gap-x-6 gap-y-5", video && "sm:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]")}>
          {video && (
            <div className="min-w-0 space-y-3">
              <div className="space-y-1.5">
                <label htmlFor="bilibili-online-saved" className={labelClass}>
                  {t("bilibiliOnline.saved")}
                </label>
                <div className="flex items-center gap-1.5">
                  <Select
                    id="bilibili-online-saved"
                    className="min-w-0 flex-1"
                    disabled={save.isPending}
                    value={video.id}
                    onChange={(event) => {
                      setSelected(event.target.value);
                      setConfirmRemove(false);
                      resetNote();
                      setError(undefined);
                    }}
                  >
                    {videos.map((item) => (
                      <option key={item.id} value={item.id}>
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
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="primary" onClick={() => play()}>
                  {video.start_ms
                    ? t("bilibiliOnline.playAt", { time: formatMs(video.start_ms) })
                    : t("bilibiliOnline.play")}
                </Button>
                {isAndroid() && <Button size="sm" variant="outline" onClick={() => play(undefined, true)}>{t("bilibiliOnline.openExternal")}</Button>}
                {onDownload && <Button size="sm" variant="outline" disabled={save.isPending} onClick={() => onDownload(video.url)}>{t("bilibiliOnline.download")}</Button>}
              </div>
              {parts.length > 1 && <div className="flex flex-wrap items-center gap-2 text-sm">
                <Button size="sm" disabled={save.isPending || !!note || partIndex <= 0} onClick={() => movePart(-1)}>{t("bilibiliOnline.prevPart")}</Button>
                {t("bilibiliOnline.partOf", { current: partIndex + 1, total: parts.length })}
                <Button size="sm" disabled={save.isPending || !!note || partIndex >= parts.length - 1} onClick={() => movePart(1)}>{t("bilibiliOnline.nextPart")}</Button>
              </div>}
              <OnlineLectureCard
                key={"lecture" + video.id}
                courseId={courseId}
                entry={video}
                parts={parts}
                disabled={save.isPending}
                onOpen={onClose}
              />
              {isAndroid() && <OfflineLesson key={"local" + video.id} entry={video} />}
              {isAndroid() && <OnlineAI key={video.id} draft={appendDraft} />}
              <form onSubmit={saveNote} className="ca-online-note-form">
                <label className={labelClass}>
                  {t("bilibiliOnline.time")}
                  <input className={inputClass} placeholder="07:10" value={clock} onChange={(event) => setClock(event.target.value)} />
                </label>
                <Button type="button" size="sm" variant="outline" disabled={!clock.trim() || save.isPending} onClick={() => void markTime()}>{t("bilibiliOnline.setResume")}</Button>
                <label className={labelClass}>
                  {t("bilibiliOnline.note")}
                  <textarea
                    ref={noteInput}
                    className={inputClass}
                    rows={2}
                    maxLength={NOTE_MAX_CHARS}
                    value={note}
                    onChange={(event) => {
                      setNote(event.target.value);
                      setNoteCut(false);
                    }}
                  />
                </label>
                {noteCut && (
                  <p role="status" className="text-xs text-[var(--text-muted)]">
                    {t("bilibiliOnline.noteCut", { max: NOTE_MAX_CHARS })}
                  </p>
                )}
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
              {/* 时间一列按最宽的那个（01:02:05）对齐，正文从同一条线起。 */}
              <ul className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-start gap-2 border-t border-[var(--border-faint)] pt-3 text-sm empty:hidden">
                {video.notes.map((item, index) => (
                  <li key={index} className="contents">
                    <Timestamp ms={item.ms} onSeek={play} className="ca-hit-expand relative justify-self-start" />
                    <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{item.text}</span>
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
          {/* 有视频时先看视频和笔记，添加新的放旁边（窄屏在下面），隔一道发丝线。 */}
          <div
            className={cn(
              "min-w-0",
              video && "border-t border-[var(--border-faint)] pt-5 sm:border-l sm:border-t-0 sm:pl-6 sm:pt-0",
            )}
          >
            <form onSubmit={saveVideo} className="space-y-3">
              <label className={labelClass}>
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
              <p className="-mt-1.5 text-xs text-[var(--text-muted)]">{t("bilibiliOnline.linkHint")}</p>
              <label className={labelClass}>
                {t("bilibiliOnline.name")}
                <input className={inputClass} value={title} onChange={(event) => setTitle(event.target.value)} />
              </label>
              <Button size="sm" type="submit" disabled={!link.trim() || save.isPending}>{t("bilibiliOnline.saveVideo")}</Button>
            </form>
          </div>
        </fieldset>
      )}
      {(error || save.isError) && <ErrorNote className="mt-3" error={error ?? save.error} />}
      {save.isError && !error && failedLink === link && (
        <ImportRepair source="local" error={save.error} retry={() => saveVideo()} />
      )}
      <div className="mt-4 flex justify-end">
        <Button size="sm" variant="outline" disabled={save.isPending || resolving.isPending} onClick={onClose}>{t("bilibiliOnline.close")}</Button>
      </div>
    </Modal>
  );
}
