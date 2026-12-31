import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertCircle, Check, RefreshCw } from "lucide-react";
import { ErrorNote } from "@/ui/ErrorNote";
import { humanizeError } from "@/lib/errors";
import { ipc, type RemoteSyncRunState } from "@/lib/ipc";
import { queries } from "@/lib/queries";
import { formatRelativeTime } from "@/lib/time";
import { useNow } from "@/lib/useNow";
import { cn } from "@/lib/utils";

type Variant = "sidebar" | "rail" | "screen";

/** 自己点的那次同步成功后，「同步好了」留多久再换回「刚刚」。 */
const DONE_MS = 2000;

/**
 * 主界面上的「同步」：写着上次什么时候同步过，点一下马上同步一轮，不用进「设置 → 多设备同步」。
 * 三种外形：展开侧栏最下面的一行、收起后 rail 的图标、手机和平板竖屏首页标题下面的一行。
 * 没开同步的人看不到它。
 */
export function SyncButton({ variant }: { variant: Variant }) {
  const { data: status } = useQuery(queries.remoteSyncStatus());
  if (!status?.enabled) return null;
  return <SyncControl variant={variant} run={status.state} />;
}

function SyncControl({ variant, run }: { variant: Variant; run: RemoteSyncRunState }) {
  const { t, i18n } = useTranslation();
  const now = useNow(30_000).getTime();
  const [done, setDone] = useState(false);
  const sync = useMutation({
    mutationFn: () => ipc.remoteSync.now(),
    // 断网时也照样去试：默认会先挂起等联网，按钮一直转，原因也说不出来。
    networkMode: "always",
    onMutate: () => setDone(false),
    onSuccess: () => setDone(true),
  });
  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => setDone(false), DONE_MS);
    return () => window.clearTimeout(timer);
  }, [done]);

  const last = run.lastSuccessAt;
  const running = sync.isPending || run.running;
  // 自己点的那次没成功：说清楚原因。之后后台又同步成功了，这条就不算数了。
  const clickError = sync.error && (last ?? 0) < sync.submittedAt ? sync.error : null;
  const failure = clickError ?? run.lastError;
  const state = running ? "running" : done ? "done" : failure ? "failed" : "idle";

  const time = last ? formatRelativeTime(last, now, i18n.language) : null;
  const lastLine = time ? t("syncButton.last", { time }) : t("syncButton.never");
  const name = t(`syncButton.${state}`);
  const label =
    state === "idle"
      ? t("syncButton.withLast", { action: t("syncButton.now"), last: lastLine })
      : state === "failed"
        ? t("syncButton.withLast", { action: t("syncButton.retry"), last: lastLine })
        : name;
  // 后台那几轮没成功的原因不弹出来打扰，指上去看得到；点一下再试，还不行就写在旁边。
  const tip = state === "failed" ? `${label}\n${humanizeError(failure, i18n.language)}` : label;
  // 行尾的时间：平时就是上次同步，没成功时要说清是上次「成功」的时间。
  const trailing =
    state === "idle" ? (time ?? t("syncButton.never")) : state === "failed" && time ? t("syncButton.lastOk", { time }) : null;

  const Icon = state === "failed" ? AlertCircle : state === "done" ? Check : RefreshCw;
  const icon = (size: string) => (
    <Icon className={cn("ic", size, running && "animate-spin")} aria-hidden="true" />
  );
  const button = {
    type: "button" as const,
    "aria-label": label,
    // 不用 disabled：正在同步时灰掉会丢掉键盘焦点。
    "aria-busy": running,
    "data-sync": state,
    onClick: () => {
      if (!running) sync.mutate();
    },
  };
  const error = clickError && !running && (
    <ErrorNote className="ca-sync-error" error={clickError} settings="sync" onClose={() => sync.reset()} />
  );

  if (variant === "rail") {
    return (
      <div className="relative">
        <button {...button} className="rail-btn" data-tip={error ? undefined : label}>
          {icon("h-[18px] w-[18px]")}
        </button>
        {error && <div className="ca-sync-pop">{error}</div>}
      </div>
    );
  }
  return (
    <div className={variant === "sidebar" ? "ca-side-sync" : "ca-course-screen-sync"}>
      {variant === "sidebar" && error}
      <button {...button} title={tip} className={variant === "sidebar" ? "ca-side-item" : "ca-course-screen-sync-btn"}>
        {icon("h-4 w-4")}
        <span className="nm">{name}</span>
        {trailing && <span className="ca-sync-time">{trailing}</span>}
      </button>
      {variant === "screen" && error}
    </div>
  );
}
