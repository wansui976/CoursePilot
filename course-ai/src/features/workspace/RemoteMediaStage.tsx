import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { CloudDownload, Loader2, Wifi } from "lucide-react";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { ipc, type RemoteSyncDownloadEvent } from "@/lib/ipc";
import { humanizeError } from "@/lib/errors";
import type { Video } from "@/lib/types";
import { formatFileSize } from "@/lib/fileSize";
import { qk } from "@/lib/queryKeys";


/** 看起来是网盘上的文件（WebDAV，或者夸克的 `quark://`）：只用来决定提示怎么说。 */
const looksLikeDriveFile = (video: Video) =>
  video.source_type === "url" && /^quark:\/\/|\/dav(\/|$)|remote\.php\/dav|:500[56]\//i.test(video.source_uri ?? "");

/**
 * 视频条目是从别的设备同步过来的、这台设备上还没有文件时，舞台上显示这个，而不是让播放器报错。
 * 网盘上有就给「从网盘下载」（带进度，断了可以接着下）；没有就说明要先在有文件的那台设备上传。
 * 字幕、笔记、AI 内容这些照常在右边看——它们已经同步过来了。
 *
 * 舞台出现之前（和同时）工作台已经在局域网里找过开着「局域网直连播放」的电脑；找到了就直接播，
 * 不会显示这里。这里给一句提示和「再找一次」。
 */
export function RemoteMediaStage({
  video,
  driveError = null,
  lanChecking = false,
  onRetryLan,
}: {
  video: Video;
  /** 有能访问它的网盘来源、但网盘那边出错了（登录失效、文件没了）：照实说原因。 */
  driveError?: unknown;
  lanChecking?: boolean;
  onRetryLan?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const [progress, setProgress] = useState<{ received: number; total: number } | null>(null);
  const [error, setError] = useState<unknown>(null);

  const size = useQuery({
    queryKey: qk.remoteMediaSize(video.id),
    queryFn: () => ipc.remoteSync.mediaSize(video.id),
    retry: false,
    staleTime: 30_000,
  });

  useEffect(() => {
    const unlisten = listen<RemoteSyncDownloadEvent>("remote-sync:download", (event) => {
      if (event.payload.videoId !== video.id || event.payload.done) return;
      setProgress({ received: event.payload.received, total: event.payload.total });
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [video.id]);

  async function download() {
    setError(null);
    setProgress({ received: 0, total: size.data ?? 0 });
    try {
      await ipc.remoteSync.downloadVideo(video.id);
      // 文件挂上了：刷新视频条目，工作台换成播放器。
      await queryClient.invalidateQueries({ queryKey: qk.videos.all() });
      await queryClient.invalidateQueries();
    } catch (err) {
      setError(err);
    } finally {
      setProgress(null);
    }
  }

  const percent = progress && progress.total > 0 ? Math.floor((progress.received / progress.total) * 100) : 0;

  return (
    // 手机上舞台只有 16:9 那么高，这段说明比舞台还高：用 m-auto 居中，内容超高时自动
    // 从顶部开始并可滚动。否则 justify-center 会把标题和「再找一次」同时切掉一半。
    <div className="ca-remote-stage flex h-full flex-col overflow-y-auto bg-[var(--surface-stage)] p-4 text-center text-[color-mix(in_srgb,var(--chalk)_85%,transparent)] sm:p-6">
      <div className="m-auto flex w-full flex-col items-center gap-3 sm:gap-4">
        {/* 手机舞台矮，图标占的高度正好把底部的「在局域网里再找一次」挤到画外，窄屏只留文字和按钮。 */}
        <CloudDownload className="h-10 w-10 text-[color-mix(in_srgb,var(--chalk)_50%,transparent)] max-sm:hidden" aria-hidden="true" />
        <div className="max-w-sm space-y-1.5">
          <p className="ca-t-md font-medium">{driveError != null ? t("webdavImport.streamFailed") : t("remoteMedia.title")}</p>
          {/* 网盘「在线看」的视频：说怎么连上那个网盘；不再接着说「从别的设备同步过来」那套，两段话互相打架。 */}
          <p className="ca-t-sm leading-relaxed text-[color-mix(in_srgb,var(--chalk)_55%,transparent)]">
            {driveError != null
              ? humanizeError(driveError, i18n.language)
              : looksLikeDriveFile(video)
                ? t("webdavImport.streamUnavailable")
                : size.isError
                  ? t("remoteMedia.noSync")
                  : size.data === null
                    ? t("remoteMedia.notUploaded")
                    : t("remoteMedia.available")}
          </p>
        </div>
        {size.isPending && <Loader2 className="h-4 w-4 animate-spin text-[color-mix(in_srgb,var(--chalk)_50%,transparent)]" aria-label={t("remoteMedia.checking")} />}
        {typeof size.data === "number" && (
          progress ? (
            <div className="w-full max-w-xs space-y-2">
              <div
                role="progressbar"
                aria-label={t("remoteMedia.downloading")}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                className="h-1.5 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--chalk)_15%,transparent)]"
              >
                <div className="h-full rounded-full bg-[color-mix(in_srgb,var(--chalk)_80%,transparent)] transition-[width] duration-300" style={{ width: `${percent}%` }} />
              </div>
              <p className="ca-t-xs tabular-nums text-[color-mix(in_srgb,var(--chalk)_55%,transparent)]">
                {t("remoteMedia.progress", { received: formatFileSize(progress.received), total: formatFileSize(progress.total || size.data) })}
              </p>
            </div>
          ) : (
            <Button variant="primary" onClick={() => void download()}>
              <CloudDownload className="h-4 w-4" />
              {t("remoteMedia.download", { size: formatFileSize(size.data) })}
            </Button>
          )
        )}
        {error != null && <ErrorNote className="w-full max-w-md text-left" error={error} onRetry={() => void download()} />}
        {onRetryLan && (
          <div className="flex max-w-sm flex-col items-center gap-1.5 border-t border-[color-mix(in_srgb,var(--chalk)_10%,transparent)] pt-4">
            {lanChecking ? (
              <p className="ca-t-xs flex items-center gap-1.5 text-[color-mix(in_srgb,var(--chalk)_55%,transparent)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                {t("remoteMedia.lanChecking")}
              </p>
            ) : (
              <>
                <p className="ca-t-xs text-[color-mix(in_srgb,var(--chalk)_45%,transparent)]">{t("remoteMedia.lanHint")}</p>
                <Button size="sm" variant="ghost" className="text-[color-mix(in_srgb,var(--chalk)_75%,transparent)]" onClick={onRetryLan}>
                  <Wifi className="h-3.5 w-3.5" />
                  {t("remoteMedia.lanRetry")}
                </Button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
