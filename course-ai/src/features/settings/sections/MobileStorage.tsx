import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { humanizeError } from "@/lib/errors";
import { ipc } from "@/lib/ipc";
import { useOfflineCopies } from "@/lib/offlineLecture";
import { isAndroid } from "@/lib/platform";
import { qk } from "@/lib/queryKeys";
import type { StorageUsage } from "@/lib/types";
import { Button } from "@/ui/button";
import { Group, GroupError, GroupLoading, HintButton, Row } from "@/features/settings/primitives";

interface CacheReport {
  "shared-files": number;
  feynman: number;
  eligible: number;
  free: number;
  freed: number;
}

/** 四种占用各一档墨色，从深到浅；条和下面那几行的色片是同一套。 */
const PARTS = [
  { key: "videoFiles", ink: 100 },
  { key: "derivedFiles", ink: 58 },
  { key: "trash", ink: 32 },
  { key: "other", ink: 14 },
] as const;

const inkColor = (ink: number) =>
  ink === 100 ? "var(--text-strong)" : `color-mix(in srgb, var(--text-strong) ${ink}%, transparent)`;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

type Place = "usage" | "cache";

/**
 * 手机端的存储页。
 *
 * 手机上视频是导入时复制进应用私有目录的，系统文件管理器访问不到，所以没有「存放位置」可选；
 * 这里写清楚空间去哪了（一个大数、一条按种类分段的墨色条、下面逐行），以及哪些能清。
 */
export function MobileStorage() {
  const { t } = useTranslation();
  const [cache, setCache] = useState<CacheReport>();
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  // 读用量没读成：整组换成原因和「重试」。
  const [loadError, setLoadError] = useState<string | null>(null);
  // 清理的结果写在动手的那一组下面；文案在渲染时按当前语言取。
  const [error, setError] = useState<{ place: Place; key: string; detail: string } | null>(null);
  const [notice, setNotice] = useState<{ place: Place; text: string } | null>(null);
  const [busy, setBusy] = useState<"trash" | "temp" | "web" | "orphans" | "offline" | null>(null);
  const queryClient = useQueryClient();
  const offline = useOfflineCopies() ?? [];
  const offlineSize = formatBytes(offline.reduce((sum, copy) => sum + copy.bytes, 0));
  const [reloadToken, setReloadToken] = useState(0);
  const reload = () => setReloadToken((value) => value + 1);

  useEffect(() => {
    let cancelled = false;
    if (isAndroid()) {
      void invoke<CacheReport>("plugin:mobile-files|cache_report")
        .then((report) => { if (!cancelled) setCache(report); })
        .catch(() => { if (!cancelled) setCache(undefined); });
    }
    void ipc.app
      .storageUsage()
      .then((next) => {
        if (cancelled) return;
        setUsage(next);
        setLoadError(null);
      })
      .catch((cause) => {
        if (!cancelled) setLoadError(humanizeError(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  const trashBytes = usage ? usage.trash_video_bytes + usage.trash_derived_bytes : 0;
  const bytes = {
    videoFiles: usage?.video_bytes ?? 0,
    derivedFiles: usage?.derived_bytes ?? 0,
    trash: trashBytes,
    other: usage?.other_bytes ?? 0,
  };

  /** 问过之后才动手；做完写一句结果，再把用量重读一遍。 */
  async function clean(
    kind: NonNullable<typeof busy>,
    ask: { message: string; title?: string; ok: string },
    failedKey: string,
    run: () => Promise<string>,
  ) {
    if (busy) return;
    const ok = await confirmDialog(ask.message, {
      title: ask.title,
      kind: "warning",
      okLabel: ask.ok,
      cancelLabel: t("common.cancel"),
    });
    if (!ok) return;
    const place: Place = kind === "trash" ? "usage" : "cache";
    setBusy(kind);
    setNotice(null);
    setError(null);
    try {
      setNotice({ place, text: await run() });
      // 列表 / 课程查询在回到对应页面时会按正常失效逻辑重取。
      reload();
    } catch (cause) {
      setError({ place, key: failedKey, detail: humanizeError(cause) });
    } finally {
      setBusy(null);
    }
  }

  const clearTrash = () =>
    clean(
      "trash",
      {
        message: t("settings.storage.clearTrashConfirm", { count: usage?.trashed_count ?? 0, size: formatBytes(trashBytes) }),
        title: t("settings.storage.clearTrashTitle"),
        ok: t("settings.storage.clearTrash"),
      },
      "settings.storage.trashFailed",
      async () => {
        await ipc.trash.purgeAll();
        return t("settings.storage.trashCleared", { size: formatBytes(trashBytes) });
      },
    );
  const cleanTemp = () =>
    clean(
      "temp",
      { message: t("settings.storage.cache.confirmTemp"), ok: t("settings.storage.cleanup") },
      "settings.storage.cache.cleanFailed",
      async () => {
        const report = await invoke<CacheReport>("plugin:mobile-files|clean_cache");
        return t("settings.storage.cache.freed", { size: formatBytes(report.freed) });
      },
    );
  const cleanWeb = () =>
    clean(
      "web",
      { message: t("settings.storage.cache.confirmWeb"), ok: t("settings.storage.cleanup") },
      "settings.storage.cache.cleanFailed",
      async () => {
        await invoke("plugin:mobile-files|clear_web_cache");
        return t("settings.storage.cache.webRequested");
      },
    );
  const cleanOrphans = () =>
    clean(
      "orphans",
      {
        message: t("settings.storage.cleanupConfirm"),
        title: t("settings.storage.cleanupTitle"),
        ok: t("settings.storage.cleanup"),
      },
      "settings.storage.cleanupFailed",
      async () => {
        const result = await ipc.app.cleanupOrphanMedia();
        return t("settings.storage.cleanupDone", {
          size: formatBytes(result.freed_bytes),
          count: result.deleted_files + result.deleted_dirs,
        });
      },
    );

  const cleanOffline = () =>
    clean(
      "offline",
      {
        message: t("settings.storage.cache.offlineConfirm", { count: offline.length, size: offlineSize }),
        title: t("onlineLecture.offline.removeTitle"),
        ok: t("common.delete"),
      },
      "settings.storage.cleanupFailed",
      async () => {
        await ipc.onlineStudy.offline.remove().finally(() =>
          queryClient.invalidateQueries({ queryKey: qk.offlineLectures.list() }),
        );
        return t("settings.storage.cache.freed", { size: offlineSize });
      },
    );

  const feedback = (place: Place) => (
    <>
      {notice?.place === place && (
        <p role="status" className="px-4 py-3 text-xs leading-relaxed text-[var(--status-ok)]">
          {notice.text}
        </p>
      )}
      {error?.place === place && <GroupError error={t(error.key, { error: error.detail })} />}
    </>
  );
  const cleanButton = (kind: "temp" | "web" | "orphans" | "offline", name: string, onClick: () => void, disabled = false) => (
    <Button
      size="sm"
      variant="outline"
      aria-label={t("settings.storage.cleanupTarget", { name })}
      disabled={busy !== null || disabled}
      onClick={onClick}
    >
      {busy === kind ? t("settings.storage.cleaning") : t("settings.storage.cleanup")}
    </Button>
  );

  return (
    <>
      <Group header={t("settings.storage.mobileTitle")} hint={t("settings.storage.mobileHint")}>
        {loadError && <GroupError error={t("settings.storage.usageError", { error: loadError })} onRetry={reload} />}
        {/* 还没读出来：不先写「0 B」，看着像什么都没存。 */}
        {!usage && !loadError && <GroupLoading />}
        {usage && (
          <>
            <div className="px-4 py-4">
              <p className="ca-t-xs text-[var(--text-muted)]">{t("settings.storage.total")}</p>
              <p className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="font-[family-name:var(--font-display)] text-[28px] leading-none tabular-nums text-[var(--text-strong)]">
                  {formatBytes(usage.total_bytes)}
                </span>
                {cache && (
                  <span className="text-sm tabular-nums text-[var(--text-muted)]">
                    {t("settings.storage.cache.freeSpace", { size: formatBytes(cache.free) })}
                  </span>
                )}
              </p>
              {/* 各种占用的比例；具体的数就写在下面几行，读屏时不重复念。 */}
              <div aria-hidden="true" className="mt-4 flex h-2 gap-0.5 overflow-hidden rounded-full">
                {PARTS.filter((part) => bytes[part.key] > 0).map((part) => (
                  <span
                    key={part.key}
                    className="min-w-[3px]"
                    style={{ flexGrow: bytes[part.key], flexBasis: 0, background: inkColor(part.ink) }}
                  />
                ))}
              </div>
            </div>
            {PARTS.map((part) => (
              <UsageRow
                key={part.key}
                color={inkColor(part.ink)}
                label={t(`settings.storage.${part.key}`)}
                note={part.key === "trash" ? t("settings.storage.trashCount", { count: usage.trashed_count }) : undefined}
                hint={part.key === "other" ? t("settings.storage.otherHint") : undefined}
                size={formatBytes(bytes[part.key])}
              >
                {part.key === "trash" && usage.trashed_count > 0 && (
                  <Button
                    size="sm"
                    variant="outline"
                    aria-label={t("settings.storage.clearTrash")}
                    disabled={busy !== null}
                    onClick={() => void clearTrash()}
                  >
                    {busy === "trash" ? t("settings.storage.clearing") : t("settings.storage.empty")}
                  </Button>
                )}
              </UsageRow>
            ))}
          </>
        )}
        {feedback("usage")}
      </Group>

      <Group header={t("settings.storage.cache.title")} hint={t("settings.storage.cache.footnote")}>
        {cache && (
          <Row
            label={t("settings.storage.cache.temp")}
            hint={t("settings.storage.cache.tempHint")}
            status={t("settings.storage.cache.tempDetail", {
              shared: formatBytes(cache["shared-files"]),
              feynman: formatBytes(cache.feynman),
            })}
            layout="inline"
          >
            {cleanButton("temp", t("settings.storage.cache.temp"), () => void cleanTemp(), !cache.eligible)}
          </Row>
        )}
        {isAndroid() && (
          <Row label={t("settings.storage.cache.web")} hint={t("settings.storage.cache.webHint")} layout="inline">
            {cleanButton("web", t("settings.storage.cache.web"), () => void cleanWeb())}
          </Row>
        )}
        {offline.length > 0 && (
          <Row
            label={t("settings.storage.cache.offline")}
            hint={t("settings.storage.cache.offlineHint")}
            status={t("settings.storage.cache.offlineDetail", { count: offline.length, size: offlineSize })}
            layout="inline"
          >
            {cleanButton("offline", t("settings.storage.cache.offline"), () => void cleanOffline())}
          </Row>
        )}
        <Row label={t("settings.storage.orphanTitle")} hint={t("settings.storage.orphanHint")} layout="inline">
          {cleanButton("orphans", t("settings.storage.orphanTitle"), () => void cleanOrphans())}
        </Row>
        {feedback("cache")}
      </Group>
    </>
  );
}

/** 一种占用：色片（和上面那条同色）、名字、多大，回收站那行后面有「清空」。 */
function UsageRow({
  color,
  label,
  note,
  hint,
  size,
  children,
}: {
  color: string;
  label: string;
  note?: string;
  hint?: string;
  size: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-[44px] items-center gap-2.5 px-4 py-2">
      <span aria-hidden="true" className="h-2.5 w-2.5 flex-none rounded-[var(--r-xs)]" style={{ background: color }} />
      <span className="flex min-w-0 flex-1 items-center gap-1.5 text-sm text-[var(--text-strong)]">
        <span className="truncate">{label}</span>
        {hint && <HintButton label={label} hint={hint} />}
        {note && <span className="flex-none text-xs tabular-nums text-[var(--text-muted)]">{note}</span>}
      </span>
      <span className="flex-none text-sm tabular-nums text-[var(--text-normal)]">{size}</span>
      {children}
    </div>
  );
}
