import { lazy, Suspense, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, HardDriveDownload, Loader2 } from "lucide-react";
import { ImportOptionsContext } from "@/features/library/importStages";
import { bilibiliVideoKey } from "@/lib/bilibiliOnlineStudy";
import { describeDownloadJob } from "@/lib/downloadProgress";
import { parseTimestamp } from "@/lib/markdownToTiptap";
import { bilibiliWatchUrl, markOnlinePosition, openBilibili } from "@/lib/onlineLecture";
import { isMobile } from "@/lib/platform";
import { canPlayStreams, qualityName } from "@/lib/onlineStream";
import { canKeepOffline } from "@/lib/offlineLecture";
import { formatMs } from "@/lib/time";
import type { Video } from "@/lib/types";
import { isActiveDownload, useDownloads } from "@/stores/downloads";
import { onlineMode, openOnline, useOnlinePlayback } from "@/stores/onlinePlayback";
import { usePlayer } from "@/stores/player";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { KeepOfflineButton } from "./KeepOfflineButton";

const BilibiliImportDialog = lazy(() =>
  import("@/features/library/BilibiliImportDialog").then((m) => ({ default: m.BilibiliImportDialog })),
);

const BilibiliLoginDialog = lazy(() =>
  import("@/features/library/BilibiliLoginDialog").then((m) => ({ default: m.BilibiliLoginDialog })),
);

const CLOCK = /^\d{1,3}:\d{2}(?::\d{2})?$/;

/**
 * 在线讲次播放区上面那一条：去 B 站看、下载视频（手机上是存到本机）；没登录、登录了会更清楚时给「登录 B 站看 1080P」。
 * 用着 B 站的外链播放器时读不到位置，多一格「现在看到」自己填。
 */
export function OnlineLectureBar({ video }: { video: Video }) {
  const { t } = useTranslation();
  const mobile = isMobile();
  const [downloading, setDownloading] = useState(false);
  const [loggingIn, setLoggingIn] = useState(false);
  const playback = useOnlinePlayback((state) => state.byId[video.id]);
  const mode = onlineMode(playback);
  const [error, setError] = useState<unknown>(null);
  const downloadRef = useRef<HTMLButtonElement>(null);
  const key = bilibiliVideoKey(video.source_uri);
  // 正在下载这一讲：按钮换成进度，下好了文件挂到这一讲上，这条就没了。
  const job = useDownloads((state) => {
    const id = state.order.find((item) => {
      const candidate = state.byId[item];
      return candidate && isActiveDownload(candidate.status) && bilibiliVideoKey(candidate.url) === key;
    });
    return id ? state.byId[id] : undefined;
  });

  const openOutside = () => {
    const href = bilibiliWatchUrl(video.source_uri, usePlayer.getState().currentMs);
    if (!href) return;
    setError(null);
    // 别两边一起出声。
    if (mode === "own") usePlayer.getState().requestPause();
    void openBilibili(href, true).catch(setError);
  };
  /** 换一份画面，从现在的地方接着放。 */
  const reopen = async (keep: boolean) => {
    const player = usePlayer.getState();
    player.requestOpenAt(video.id, player.currentMs, { autoplay: true });
    await openOnline(video.id, { keep });
    // 要来的还是原来那份：播放器没换，留着的跳转没人用。
    if (useOnlinePlayback.getState().byId[video.id]?.src === playback?.src) player.clearPendingSeek();
  };

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-[var(--text-muted)]">
      {mode === "embed" && <PositionField video={video} />}
      {mode === "own" && playback?.loginQuality != null && (
        <Button size="sm" variant="ghost" onClick={() => setLoggingIn(true)} title={t("onlineLecture.loginHint")}>
          {t("onlineLecture.login", { quality: qualityName(playback.loginQuality) })}
        </Button>
      )}
      <span className="flex-1" />
      {mode === "embed" && canPlayStreams() && (
        <Button size="sm" variant="ghost" onClick={() => void reopen(false)} title={t("onlineLecture.useOwnHint")}>
          {t("onlineLecture.useOwn")}
        </Button>
      )}
      <Button size="sm" variant="ghost" onClick={openOutside} title={t("onlineLecture.openOutsideHint")}>
        <ExternalLink className="h-3.5 w-3.5" />
        {t(mobile ? "onlineLecture.openBrowser" : "onlineLecture.openOutside")}
      </Button>
      {!mobile && (
        <Button
          ref={downloadRef}
          size="sm"
          variant="ghost"
          disabled={job !== undefined}
          onClick={() => setDownloading(true)}
          title={t("onlineLecture.downloadHint")}
        >
          {job ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <HardDriveDownload className="h-3.5 w-3.5" />}
          <span className="tabular-nums">{job ? describeDownloadJob(job, t).split("\n")[0] : t("onlineLecture.download")}</span>
        </Button>
      )}
      {canKeepOffline(video) && <KeepOfflineButton video={video} />}
      {error != null && <ErrorNote className="w-full" error={error} onRetry={openOutside} />}
      {mode === "embed" && playback?.problem && (
        <p className="ca-t-xs w-full">
          {t(mobile ? "onlineLecture.appBecause" : "onlineLecture.embedBecause", { reason: playback.problem })}
        </p>
      )}
      {loggingIn && (
        <Suspense fallback={null}>
          <BilibiliLoginDialog
            onClose={() => setLoggingIn(false)}
            onLoggedIn={() => {
              setLoggingIn(false);
              void reopen(true);
            }}
          />
        </Suspense>
      )}
      {downloading && (
        // 文件会挂回这一讲：下载中的占位卡、连带下的别的分 P 也放在它所在的文件夹里。
        <ImportOptionsContext.Provider value={{ folderId: video.folder_id }}>
          <Suspense fallback={null}>
            <BilibiliImportDialog
              courseId={video.course_id}
              initialUrl={video.source_uri ?? ""}
              onClose={() => setDownloading(false)}
              returnFocusRef={downloadRef}
            />
          </Suspense>
        </ImportOptionsContext.Provider>
      )}
    </div>
  );
}

/** 「现在看到 07:10」：填了以后文稿滚到那一句，「记一笔」也用这个时间。 */
function PositionField({ video }: { video: Video }) {
  const { t } = useTranslation();
  const currentMs = usePlayer((state) => Math.floor(state.currentMs / 1000) * 1000);
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);

  const commit = () => {
    if (draft === null) return;
    const text = draft.trim().replace(/：/g, ":");
    const ms = parseTimestamp(text);
    if (!CLOCK.test(text) || (ms === 0 && !/^0+(?::00)+$/.test(text))) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setDraft(null);
    const end = video.duration_ms;
    markOnlinePosition(video.id, end ? Math.min(ms, end) : ms);
  };

  return (
    <label className="ca-online-position" title={t("onlineLecture.positionHint")}>
      {t("onlineLecture.position")}
      <input
        value={draft ?? formatMs(currentMs)}
        inputMode="text"
        autoComplete="off"
        aria-label={t("onlineLecture.positionLabel")}
        aria-invalid={invalid || undefined}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => {
          setDraft(event.target.value);
          setInvalid(false);
        }}
        onBlur={() => {
          // 没填完就走开：填的能用就用，不能用就退回原来的。
          commit();
          setDraft(null);
          setInvalid(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          } else if (event.key === "Escape" && draft !== null) {
            event.stopPropagation();
            setDraft(null);
            setInvalid(false);
          }
        }}
      />
      {invalid && <span role="alert" className="text-[var(--status-err)]">{t("onlineLecture.positionInvalid")}</span>}
    </label>
  );
}
