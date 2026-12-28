import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { listen } from "@tauri-apps/api/event";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { Button } from "@/ui/button";
import { ipc } from "@/lib/ipc";
import { humanizeError } from "@/lib/errors";
import { isMobile } from "@/lib/platform";
import { useJobs } from "@/stores/jobs";
import {
  autoCheckForUpdate,
  pendingUpdate,
  useRunningVersion,
  useUpdate,
} from "@/lib/updateCheck";

/** 没查到更新包之后隔多久自动再查（最后一次之后不再自动查，留着「重试」）。 */
const RETRY_DELAYS_MS = [5_000, 30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000];
/** 更新包还没传好时从这一档开始：各平台打包要几十分钟，隔几秒就问没有用。 */
const NOT_READY_FIRST_RETRY = 3;

type Package =
  | { kind: "idle" }
  | { kind: "ready"; version: string }
  | { kind: "notReady" }
  | { kind: "failed"; error: unknown };

/** 有新版本时查它能不能在应用里直接装；查不到说明原因，并自动再查几次。 */
function useUpdatePackage(latest: string | null) {
  const [found, setFound] = useState<Package>({ kind: "idle" });
  const [checking, setChecking] = useState(false);
  const checkNow = useRef<() => void>(() => undefined);

  useEffect(() => {
    // 手机上没有应用内更新，只有「查看更新」。
    if (!latest || isMobile()) return;
    let alive = true;
    let running = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const check = async () => {
      if (running) return;
      running = true;
      clearTimeout(timer);
      setChecking(true);
      let next: Package;
      try {
        const update = await ipc.app.updaterCheck();
        next = update ? { kind: "ready", version: update.version } : { kind: "notReady" };
      } catch (error) {
        next = { kind: "failed", error };
      }
      running = false;
      if (!alive) return;
      setChecking(false);
      setFound(next);
      if (next.kind === "ready") return;
      if (next.kind === "notReady") attempt = Math.max(attempt, NOT_READY_FIRST_RETRY);
      const delay = RETRY_DELAYS_MS[attempt++];
      if (delay !== undefined) timer = setTimeout(() => void check(), delay);
    };

    checkNow.current = () => void check();
    void check();
    return () => {
      alive = false;
      clearTimeout(timer);
      checkNow.current = () => undefined;
      setFound({ kind: "idle" });
      setChecking(false);
    };
  }, [latest]);

  return { found, checking, retry: useCallback(() => checkNow.current(), []) };
}

function rawMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 课程库首页上的一行新版本提示。启动后问一次 GitHub，没有更新就什么都不显示。
 *
 * 电脑上再问一次自动更新（latest.json）：这个版本有签过名的更新包，就给「立即更新」——
 * 下载、校验签名、安装、重启，不用再去发布页下载、也不用再处理 macOS 的「已损坏」。
 * 查不到（网络不通、更新包还没传好）就写明原因、给「重试」，自己也会再查几次；
 * 手机上只有「查看更新」。
 */
export function UpdateNotice({ className = "" }: { className?: string }) {
  const { t } = useTranslation();
  const running = useRunningVersion();
  const result = useUpdate((s) => s.result);
  const ignored = useUpdate((s) => s.ignored);
  const ignore = useUpdate((s) => s.ignore);
  const [progress, setProgress] = useState<number | "unknown" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (running) void autoCheckForUpdate(running);
  }, [running]);

  const update = pendingUpdate(result, ignored, running);
  const latest = update?.latest ?? null;
  const { found, checking, retry } = useUpdatePackage(latest);

  async function install() {
    // 正在处理的视频会被重启打断（重启后标成失败、要手动重试），先问一句。
    const busy = Object.values(useJobs.getState().byVideo).some((stages) =>
      Object.values(stages).some((job) => job.status === "running"),
    );
    if (
      busy &&
      !(await confirmDialog(t("update.busyConfirm"), {
        title: t("update.busyTitle"),
        kind: "warning",
        okLabel: t("update.install"),
        cancelLabel: t("common.cancel"),
      }))
    ) {
      return;
    }
    setError(null);
    setProgress("unknown");
    const unlisten = await listen<{ downloaded: number; total: number | null }>("updater:progress", (event) => {
      const { downloaded, total } = event.payload;
      setProgress(total ? Math.min(1, downloaded / total) : "unknown");
    });
    try {
      // 成功的话装完就重启，这里不会再往下走。
      await ipc.app.updaterInstall();
    } catch (err) {
      setError(humanizeError(err));
      setProgress(null);
    } finally {
      unlisten();
    }
  }

  if (!update) return null;
  const busy = progress !== null;
  const missing = found.kind === "notReady" || found.kind === "failed";
  return (
    <div
      role="status"
      className={`flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card)] px-3 py-2 text-sm text-[var(--text-strong)] ${className}`}
    >
      {/* 正文至少占 14 个字宽，放不下时按钮换到下一行（和提示框同一规矩），不把字挤成一窄条。 */}
      <span className="min-w-0 flex-[1_1_14em]">
        {busy
          ? progress === "unknown"
            ? t("update.installingUnknown")
            : t("update.installing", { percent: Math.floor(progress * 100) })
          : t("update.available", {
              // 版本号一天只查一次，更新包是现查的：这中间又发了一版时，写真正会装上的那个。
              version: found.kind === "ready" ? found.version : update.latest,
            })}
        {missing && (
          <span
            className="mt-1 block text-xs text-[var(--text-muted)]"
            title={found.kind === "failed" ? rawMessage(found.error) : undefined}
          >
            {found.kind === "failed"
              ? t("update.checkFailed", { error: humanizeError(found.error) })
              : t("update.notReady")}
          </span>
        )}
        {error && (
          <span className="mt-1 block text-xs text-[var(--status-err)]">{t("update.failed", { error })}</span>
        )}
      </span>
      <div className="flex flex-none gap-2">
        {missing && (
          <Button variant="outline" size="sm" disabled={checking} onClick={retry}>
            {checking ? t("update.checking") : t("update.retry")}
          </Button>
        )}
        {found.kind === "ready" && (
          <Button size="sm" disabled={busy} onClick={() => void install()}>
            {t("update.install")}
          </Button>
        )}
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void openUrl(update.url)}>
          {t("update.view")}
        </Button>
        {!busy && (
          <Button variant="ghost" size="sm" onClick={() => ignore(update.latest)}>
            {t("update.ignore")}
          </Button>
        )}
      </div>
    </div>
  );
}
