import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { Download, LoaderCircle } from "lucide-react";
import { Button } from "@/ui/button";
import { Select } from "@/ui/select";
import { formatFileSize } from "@/lib/fileSize";
import { ipc } from "@/lib/ipc";
import type { LocalLlmModel, LocalLlmStatus } from "@/lib/ipc";
import { AccountLoadError, AccountLoading } from "./AccountState";
import { EditorRow } from "./EditorRow";

/** 下载进度事件（和后端 `commands/whisper.rs` 的 DownloadEvent 同一个形状）。 */
type DownloadEvent = {
  id: string;
  received: number;
  total: number;
  done: boolean;
  error: string | null;
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * 设置 → 大模型里展开的「本机小模型」配置：选一档、下模型文件、测速。地址、Key、模型列表都没有
 * （后端认占位地址，请求发给应用自己起的 llama-server），说明收进 ⓘ。
 *
 * 选哪一档存在配置的 `model` 里（`onModelChange`，和别的配置一样点保存才存）；
 * 下载、删除、测速是这台电脑上的文件，点了就做，不等保存。
 */
export function LocalLlmRows({
  model,
  onModelChange,
  onStatusChange,
}: {
  model: string;
  onModelChange: (model: string) => void;
  /** 下完、删掉了：列表那一行的「还没下载」要跟着变。 */
  onStatusChange?: () => void;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<LocalLlmStatus | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [download, setDownload] = useState<{
    id: string;
    progress: number;
  } | null>(null);
  const [testing, setTesting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [actionError, setActionError] = useState<{
    text: string;
    retry?: () => void;
  } | null>(null);

  const refresh = useCallback(async () => {
    try {
      setStatus(await ipc.localLlm.status());
      setLoadError(null);
    } catch (error) {
      setLoadError(error);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const statusChanged = useRef(onStatusChange);
  useEffect(() => {
    statusChanged.current = onStatusChange;
  }, [onStatusChange]);

  // 下载在后端跑：离开设置再回来也接得上进度；下完（或失败）时重看文件，点下载的那次可能早已卸载。
  useEffect(() => {
    const unlisten = listen<DownloadEvent>("local-llm:download", (event) => {
      const { id, received, total, done, error } = event.payload;
      setDownload(done ? null : { id, progress: total > 0 ? received / total : 0 });
      if (!done) return;
      if (error) setActionError((current) => current ?? { text: error });
      void refresh();
      statusChanged.current?.();
    });
    return () => {
      void unlisten.then((stop) => stop());
    };
  }, [refresh]);

  if (loadError != null) return <AccountLoadError error={loadError} onRetry={() => void refresh()} />;
  if (!status) return <AccountLoading />;
  if (!status.supported) {
    return <p className="px-4 py-2.5 text-sm text-[var(--text-muted)] sm:pl-11">{t("localLlm.unsupported")}</p>;
  }

  const selected: LocalLlmModel | undefined = status.models.find((one) => one.id === model) ?? status.models[0];
  const recommended = status.models.find((one) => one.tier === status.recommendedTier);
  const memoryGb = status.totalMemory ? Math.round(status.totalMemory / 1024 ** 3) : null;
  const tierHint = [
    t("localLlm.tierHint"),
    memoryGb != null && recommended
      ? t("localLlm.tierHintMemory", {
          memory: memoryGb,
          name: recommended.name,
        })
      : memoryGb != null
        ? t("localLlm.tierHintTooSmall", { memory: memoryGb })
        : null,
  ]
    .filter(Boolean)
    .join(" ");

  async function startDownload(target: LocalLlmModel) {
    setActionError(null);
    setDownload({ id: target.id, progress: 0 });
    try {
      await ipc.localLlm.download(target.id);
    } catch (error) {
      setActionError({
        text: errorText(error),
        retry: () => void startDownload(target),
      });
    } finally {
      setDownload(null);
      await refresh();
      onStatusChange?.();
    }
  }

  async function remove(target: LocalLlmModel) {
    const ok = await confirmDialog(t("localLlm.deleteConfirm", { name: target.name }), {
      title: t("localLlm.deleteTitle"),
      kind: "warning",
      okLabel: t("localLlm.delete"),
      cancelLabel: t("common.cancel"),
    }).catch(() => false);
    if (!ok) return;
    setActionError(null);
    setRemoving(true);
    try {
      await ipc.localLlm.remove(target.id);
    } catch (error) {
      setActionError({ text: errorText(error) });
    } finally {
      setRemoving(false);
      await refresh();
      onStatusChange?.();
    }
  }

  async function speedTest(target: LocalLlmModel) {
    setActionError(null);
    setTesting(true);
    try {
      await ipc.localLlm.speedTest(target.id);
    } catch (error) {
      setActionError({
        text: errorText(error),
        retry: () => void speedTest(target),
      });
    } finally {
      setTesting(false);
      await refresh();
    }
  }

  const downloading = download?.id === selected?.id;
  const speed = selected?.speed ?? null;
  const slow = speed != null && speed.tokensPerSecond < status.slowTokensPerSecond;

  return (
    <>
      <EditorRow label={t("localLlm.tier")} hint={tierHint} htmlFor="local-llm-tier" wide>
        <Select id="local-llm-tier" value={selected?.id} onChange={(event) => onModelChange(event.target.value)}>
          {status.models.map((one) => (
            <option key={one.id} value={one.id}>
              {t(one.tier === "standard" ? "localLlm.tierStandard" : "localLlm.tierLight", { name: one.name })}
              {one.tier === status.recommendedTier ? t("localLlm.recommended") : ""}
            </option>
          ))}
        </Select>
      </EditorRow>

      {selected && (
        <EditorRow label={t("localLlm.file")} hint={t("localLlm.fileHint")}>
          {selected.installed ? (
            <>
              <span className="text-sm tabular-nums text-[var(--text-muted)]">
                {formatFileSize(selected.sizeOnDisk)}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={removing || testing}
                className="text-[var(--text-muted)] hover:text-[var(--status-err)]"
                onClick={() => void remove(selected)}
              >
                {removing && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                {t("localLlm.delete")}
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={download != null}
              onClick={() => void startDownload(selected)}
            >
              {downloading ? (
                <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              <span className="tabular-nums">
                {downloading
                  ? t("localLlm.downloading", {
                      percent: Math.floor((download?.progress ?? 0) * 100),
                    })
                  : t("localLlm.download", {
                      size: formatFileSize(selected.size),
                    })}
              </span>
            </Button>
          )}
        </EditorRow>
      )}

      {selected?.installed && (
        <EditorRow label={t("localLlm.speed")} hint={t("localLlm.speedHint")}>
          {speed && (
            <span
              className="text-sm tabular-nums text-[var(--text-muted)]"
              title={t("localLlm.speedDetail", {
                read: Math.round(speed.promptTokensPerSecond),
                load: (speed.loadMs / 1000).toFixed(1),
              })}
            >
              {t("localLlm.speedValue", {
                speed: speed.tokensPerSecond.toFixed(1),
                device: speed.device,
              })}
            </span>
          )}
          <Button size="sm" variant="ghost" disabled={testing || removing} onClick={() => void speedTest(selected)}>
            {testing && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
            {testing ? t("localLlm.testing") : t("localLlm.test")}
          </Button>
        </EditorRow>
      )}

      {slow && (
        <p className="px-4 py-2.5 text-sm text-[var(--status-warn)] sm:pl-11">
          {selected?.tier === "standard" ? t("localLlm.slowStandard") : t("localLlm.slowLight")}
        </p>
      )}

      {actionError && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 sm:pl-11">
          <p role="alert" className="min-w-[14em] flex-1 break-words text-sm text-[var(--status-err)]">
            {actionError.text}
          </p>
          {actionError.retry && (
            <Button size="sm" variant="outline" className="ml-auto" onClick={actionError.retry}>
              {t("common.retry")}
            </Button>
          )}
        </div>
      )}
    </>
  );
}
