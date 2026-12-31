import { ImportRepair, ImportErrorNote } from "./ImportRepair";
import { useImportActions } from "./importStages";
import { qk } from "@/lib/queryKeys";
import { useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, FolderInput } from "lucide-react";
import { Button } from "@/ui/button";
import { humanizeError } from "@/lib/errors";
import type { FolderVideo } from "@/lib/ipc";
import { Modal } from "@/ui/dialog";

/** 文件夹批量导入：勾选清单（默认全选）→ 批量导入所选视频。 */
export function FolderImportDialog({
  courseId,
  videos,
  onClose,
  onImported,
  returnFocusRef,
}: {
  courseId: string;
  videos: FolderVideo[];
  onClose: () => void;
  onImported?: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const { t, i18n } = useTranslation();
  const imports = useImportActions();
  const restoreFocusRef = useRef<HTMLElement | null>(
    typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    () => new Set(videos.map((v) => v.path)),
  );
  const allSelected = selected.size === videos.length;

  const importBatch = useMutation({
    mutationFn: (paths: string[]) => imports.addBatch(courseId, paths),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: qk.videos.list(courseId) });
      onImported?.();
      // 有文件没导进来就留着对话框把它们列出来；原先悄悄跳过、照常关掉，用户以为全导进来了。
      if (result.failed.length === 0) onClose();
    },
  });
  const failed = importBatch.data?.failed ?? [];
  const nameOf = (path: string) => videos.find((v) => v.path === path)?.name ?? path;

  function toggle(path: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }
  function toggleAll() {
    setSelected(allSelected ? new Set() : new Set(videos.map((v) => v.path)));
  }

  const orderedPaths = useMemo(
    () => videos.filter((v) => selected.has(v.path)).map((v) => v.path),
    [videos, selected],
  );

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      locked={importBatch.isPending}
      title={t("folderImport.title")}
      icon={<FolderInput className="h-4 w-4" />}
      titleClassName="mb-1"
      description={t("folderImport.found", { count: videos.length })}
      descriptionClassName="mt-0 mb-3 leading-normal"
      size="lg"
      className="flex flex-col"
      overlayTestId="folder-import-overlay"
      returnFocusTo={() => returnFocusRef?.current ?? restoreFocusRef.current}
    >

      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={toggleAll}
          className="ca-touch-44 text-xs text-[var(--text-muted)] underline-offset-[3px] hover:text-[var(--text-strong)] hover:underline"
        >
          {allSelected ? t("folderImport.deselectAll") : t("folderImport.selectAll")}
        </button>
        <span className="text-xs text-[var(--text-muted)]">
          {t("folderImport.selected", { selected: selected.size, total: videos.length })}
        </span>
      </div>

      <ul className="min-h-0 [@media(max-height:500px)]:min-h-32 flex-1 space-y-1 overflow-y-auto">
        {videos.map((v) => (
          <li key={v.path}>
            <label className="ca-touch-44 flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-[var(--surface-card-hover)]">
              <input
                type="checkbox"
                aria-label={t("folderImport.selectItem", { name: v.name })}
                checked={selected.has(v.path)}
                onChange={() => toggle(v.path)}
              />
              <span title={v.name} className="min-w-0 flex-1 truncate text-sm text-[var(--text-normal)]">
                {v.name}
              </span>
              {v.bilibili_cache && (
                <span
                  className="flex-none rounded bg-[var(--surface-card-hover)] px-1.5 py-0.5 text-[length:var(--fs-2xs)] text-[var(--text-muted)]"
                  title={t("folderImport.bilibiliCacheHint")}
                >
                  {t("folderImport.bilibiliCache")}
                </span>
              )}
            </label>
          </li>
        ))}
      </ul>

      {importBatch.isError && (
        <ImportErrorNote className="mt-2" source="folder" error={importBatch.error}
          retry={() => importBatch.mutate(importBatch.variables)} />
      )}
      {failed.length > 0 && (
        <div role="alert" className="ca-callout err mt-2">
          <AlertCircle className="ca-callout-icon" aria-hidden="true" />
          <div>
            <p className="font-medium text-[var(--text-strong)]">{t("folderImport.failed", { count: failed.length })}</p>
            <ul className="mt-1 space-y-0.5">
              {failed.map((f) => (
                <li key={f.path} className="break-words">
                  {t("folderImport.failedItem", {
                    name: nameOf(f.path),
                    reason: humanizeError(f.error, i18n.language),
                  })}
                </li>
              ))}
            </ul>
            <ImportRepair source="folder" error={failed[0].error}
              retry={() => importBatch.mutate(failed.map((file) => file.path))} />
          </div>
        </div>
      )}

      <div className="mt-3 flex flex-wrap justify-end gap-2">
        <Button
          variant="ghost"
          size="sm"
          disabled={importBatch.isPending}
          onClick={onClose}
        >
          {importBatch.isSuccess ? t("common.close") : t("folderImport.cancel")}
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={selected.size === 0 || importBatch.isPending}
          onClick={() => importBatch.mutate(orderedPaths)}
        >
          {importBatch.isPending ? t("folderImport.importing") : t("folderImport.importCount", { count: selected.size })}
        </Button>
      </div>
    </Modal>
  );
}
