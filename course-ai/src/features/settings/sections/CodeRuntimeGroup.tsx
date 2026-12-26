import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { Group, Row } from "@/features/settings/primitives";
import { formatFileSize } from "@/lib/fileSize";
import { useCodeRuntime } from "@/stores/codeRuntime";
import { Button } from "@/ui/button";

/** 设置 → 学习 → 运行代码：Python 运行环境和 numpy 这几个包，装没装、多大，能下能删。手机上跑不了代码，整组不出。 */
export function CodeRuntimeGroup() {
  const { t } = useTranslation();
  const { status, progress, error, load, download, remove } = useCodeRuntime();
  useEffect(() => {
    void load();
  }, [load]);
  if (!status) return null;

  const names = (list: { name: string }[]) => list.map((one) => one.name).join(t("common.listSep"));
  const ready = status.packages.filter((one) => one.installed);
  const lacking = status.packages.filter((one) => !one.installed);
  // 环境都还没下的，一起下：进度和报错写在它那一行。
  const packagesSize = status.packagesDownloadSize + (status.pythonInstalled ? 0 : status.pythonDownloadSize);
  const downloading = progress != null && t("settings.codeRun.downloading", { percent: Math.floor(progress * 100) });

  async function confirmRemove(packagesOnly: boolean) {
    const ok = await confirmDialog(
      packagesOnly
        ? t("settings.codeRun.packagesDeleteConfirm", { names: names(ready) })
        : t("settings.codeRun.deleteConfirm"),
      {
        title: t(packagesOnly ? "settings.codeRun.packagesDeleteTitle" : "settings.codeRun.deleteTitle"),
        kind: "warning",
        okLabel: t("settings.codeRun.delete"),
        cancelLabel: t("common.cancel"),
      },
    ).catch(() => false);
    if (ok) await remove(packagesOnly);
  }

  return (
    <Group header={t("settings.codeRun.title")}>
      <Row
        label={t("settings.codeRun.python")}
        hint={t("settings.codeRun.pythonHint")}
        status={(!status.pythonInstalled && error) || undefined}
        layout="inline"
      >
        <div className="flex items-center gap-3">
          <span className="text-sm tabular-nums text-[var(--text-muted)]">
            {status.pythonInstalled
              ? t("settings.codeRun.installed", {
                  version: status.pythonVersion,
                  size: formatFileSize(status.pythonSizeOnDisk),
                })
              : downloading || t("settings.codeRun.notInstalled")}
          </span>
          {progress == null &&
            (status.pythonInstalled ? (
              <Button size="sm" onClick={() => void confirmRemove(false)}>
                {t("settings.codeRun.delete")}
              </Button>
            ) : (
              <Button size="sm" onClick={() => void download()}>
                {t("settings.codeRun.download", { size: formatFileSize(status.pythonDownloadSize) })}
              </Button>
            ))}
        </div>
      </Row>
      <Row
        label={t("settings.codeRun.packages")}
        hint={t("settings.codeRun.packagesHint")}
        status={(status.pythonInstalled && error) || undefined}
        layout="inline"
      >
        <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1.5">
          <span className="text-sm tabular-nums text-[var(--text-muted)]">
            {status.pythonInstalled && downloading
              ? downloading
              : ready.length === 0
                ? t("settings.codeRun.notInstalled")
                : lacking.length === 0
                  ? formatFileSize(status.packagesSizeOnDisk)
                  : t("settings.codeRun.packagesInstalled", {
                      names: names(ready),
                      size: formatFileSize(status.packagesSizeOnDisk),
                    })}
          </span>
          {progress == null && lacking.length > 0 && (
            <Button size="sm" onClick={() => void download(lacking.map((one) => one.name))}>
              {t("settings.codeRun.download", { size: formatFileSize(packagesSize) })}
            </Button>
          )}
          {progress == null && ready.length > 0 && (
            <Button size="sm" onClick={() => void confirmRemove(true)}>
              {t("settings.codeRun.delete")}
            </Button>
          )}
        </div>
      </Row>
    </Group>
  );
}
