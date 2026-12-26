import { useRef, useState } from "react";
import { FileUp, Loader2, ScrollText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ipc, type OnlineVideo } from "@/lib/ipc";
import { bilibiliVideoKey } from "@/lib/bilibiliOnlineStudy";
import { lectureOf, SUBTITLE_ACCEPT } from "@/lib/onlineLecture";
import { readPlaybackProgress } from "@/lib/playback";
import { isMobile } from "@/lib/platform";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { useDownloads } from "@/stores/downloads";
import { usePlayer } from "@/stores/player";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { BilibiliQrLogin } from "./BilibiliQrLogin";
import { useImportActions } from "./importStages";

/** 没起名字的在线视频，名字就是 BV 号：建讲次时不用它，换成 B 站上的标题。 */
const lectureTitle = (entry: OnlineVideo) => {
  const bvid = bilibiliVideoKey(entry.url)?.split(":")[0];
  return bvid && entry.title.includes(bvid) ? "" : entry.title;
};

/**
 * B 站在线学习里的「整理成一讲」：视频不下载，取 B 站字幕（或用自己的字幕文件），
 * 生成章节、摘要、笔记、脑图这些，在课程里和别的视频一样打开。
 */
export function OnlineLectureCard({
  courseId,
  entry,
  parts,
  disabled = false,
  onOpen,
}: {
  courseId: string;
  entry: OnlineVideo;
  /** 同一个视频存下来的各 P（含这一 P）：多于一个时给「都整理」。 */
  parts: OnlineVideo[];
  disabled?: boolean;
  /** 打开整理好的那一讲之前把对话框关掉。 */
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const imports = useImportActions();
  const fileRef = useRef<HTMLInputElement>(null);
  const videos = useQuery(queries.videos(courseId));
  const lecture = lectureOf(videos.data, entry.url);
  // 没整理过的各 P：排队时已经在排的由后端认出来，不会重复建。
  const rest = videos.data ? parts.filter((part) => !lectureOf(videos.data, part.url)) : [];
  const [queued, setQueued] = useState(0);

  const create = useMutation({
    mutationFn: (file?: File) =>
      ipc.onlineStudy.createLecture(courseId, { url: entry.url, title: lectureTitle(entry) }, file),
    onSuccess: (result) => {
      if (result.video) void client.invalidateQueries({ queryKey: qk.videos.all() });
    },
  });
  const queueAll = useMutation({
    mutationFn: () =>
      imports.enqueue(
        courseId,
        rest.map((part) => ({ url: part.url, title: lectureTitle(part) || undefined, subtitleOnly: true })),
      ),
    onSuccess: (jobs) => {
      useDownloads.getState().addMany(jobs);
      setQueued(jobs.length);
    },
  });

  const status = create.data?.status;
  const needLogin = !lecture && !create.isPending && status === "needLogin";
  const noSubtitle = !lecture && !create.isPending && status === "noSubtitle";
  const busy = disabled || create.isPending || queueAll.isPending;

  function open() {
    if (!lecture) return;
    const saved = readPlaybackProgress(lecture.id).positionSec * 1000;
    onOpen();
    usePlayer.getState().requestOpenAt(lecture.id, saved || entry.start_ms || 0);
  }

  const hint = lecture
    ? t(
        lecture.processed_status === "done"
          ? "onlineLecture.ready"
          : lecture.processed_status === "failed"
            ? "onlineLecture.failed"
            : "onlineLecture.working",
      )
    : create.isPending
      ? t(create.variables ? "onlineLecture.readingFile" : "onlineLecture.fetching")
      : needLogin
        ? t("onlineLecture.needLogin")
        : noSubtitle
          ? t(isMobile() ? "onlineLecture.noSubtitleMobile" : "onlineLecture.noSubtitle")
          : t("onlineLecture.hint");

  return (
    <section
      aria-label={t("onlineLecture.title")}
      className="rounded-[var(--r-md)] border border-[var(--border-subtle)] px-3 py-2.5"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-[14em] flex-1">
          <p className="text-[length:var(--fs-sm)] font-medium text-[var(--text-strong)]">{t("onlineLecture.title")}</p>
          <p role="status" className="mt-0.5 flex items-center gap-1.5 text-xs leading-relaxed text-[var(--text-muted)]">
            {create.isPending && <Loader2 className="h-3.5 w-3.5 flex-none animate-spin" aria-hidden="true" />}
            <span>{hint}</span>
          </p>
        </div>
        <div className="ml-auto flex flex-wrap justify-end gap-2">
          {lecture ? (
            <Button size="sm" variant="outline" onClick={open}>
              {t("onlineLecture.open")}
            </Button>
          ) : (
            <>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => fileRef.current?.click()}>
                <FileUp aria-hidden="true" />
                {t("onlineLecture.useFile")}
              </Button>
              {!needLogin && (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => create.mutate(undefined)}>
                  <ScrollText aria-hidden="true" />
                  {t(noSubtitle ? "onlineLecture.fetchAgain" : "onlineLecture.fetch")}
                </Button>
              )}
            </>
          )}
        </div>
      </div>
      <input
        ref={fileRef}
        type="file"
        hidden
        aria-label={t("onlineLecture.useFile")}
        // iOS 按 UTI 过滤，不认识 .srt / .vtt 会把文件全置灰；手机上不限类型，交给后端判断。
        accept={isMobile() ? undefined : SUBTITLE_ACCEPT}
        onChange={(event) => {
          const file = event.target.files?.[0];
          // 同一个文件再选一次也要触发。
          event.target.value = "";
          if (file) create.mutate(file);
        }}
      />
      {needLogin && (
        <div className="mt-2.5">
          <BilibiliQrLogin onLoggedIn={() => create.mutate(undefined)} />
        </div>
      )}
      {create.isError && (
        <ErrorNote
          className="mt-2.5"
          error={create.error}
          onRetry={create.variables ? () => fileRef.current?.click() : () => create.mutate(undefined)}
        />
      )}
      {parts.length > 1 && rest.length > 1 && (
        <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-[var(--border-faint)] pt-2 text-xs text-[var(--text-muted)]">
          <span className="min-w-[14em] flex-1">
            {queued > 0
              ? t("onlineLecture.queued", { count: queued })
              : t("onlineLecture.restHint", { count: rest.length })}
          </span>
          {queued === 0 && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => queueAll.mutate()}>
              {t("onlineLecture.queueAll", { count: rest.length })}
            </Button>
          )}
        </div>
      )}
      {queueAll.isError && <ErrorNote className="mt-2.5" error={queueAll.error} onRetry={() => queueAll.mutate()} />}
    </section>
  );
}
