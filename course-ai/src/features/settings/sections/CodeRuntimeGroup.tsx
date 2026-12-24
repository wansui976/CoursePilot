import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { Group, Row } from "@/features/settings/primitives";
import { formatFileSize } from "@/lib/fileSize";
import { useCodeRuntime } from "@/stores/codeRuntime";
import { Button } from "@/ui/button";

/** 设置 → 学习 → 运行代码：Python 运行环境装没装、多大，能下能删。手机上跑不了代码，整组不出。 */
export function CodeRuntimeGroup() {
  const { t } = useTranslation();
  const { status, progress, error, load, download, remove } = useCodeRuntime();
  useEffect(() => {
    void load();
  }, [load]);
  if (!status) return null;

  async function confirmRemove() {
    const ok = await confirmDialog(t("settings.codeRun.deleteConfirm"), {
      title: t("settings.codeRun.deleteTitle"),
      kind: "warning",
      okLabel: t("settings.codeRun.delete"),
      cancelLabel: t("common.cancel"),
    }).catch(() => false);
    if (ok) await remove();
  }

  return (
    <Group header={t("settings.codeRun.title")}>
      <Row
        label={t("settings.codeRun.python")}
        hint={t("settings.codeRun.pythonHint")}
        status={error ?? undefined}
        layout="inline"
      >
        <div className="flex items-center gap-3">
          <span className="text-sm tabular-nums text-[var(--text-muted)]">
            {progress != null
              ? t("settings.codeRun.downloading", { percent: Math.floor(progress * 100) })
              : status.pythonInstalled
                ? t("settings.codeRun.installed", {
                    version: status.pythonVersion,
                    size: formatFileSize(status.pythonSizeOnDisk),
                  })
                : t("settings.codeRun.notInstalled")}
          </span>
          {progress == null &&
            (status.pythonInstalled ? (
              <Button size="sm" onClick={() => void confirmRemove()}>
                {t("settings.codeRun.delete")}
              </Button>
            ) : (
              <Button size="sm" onClick={() => void download()}>
                {t("settings.codeRun.download", { size: formatFileSize(status.pythonDownloadSize) })}
              </Button>
            ))}
        </div>
      </Row>
    </Group>
  );
}
