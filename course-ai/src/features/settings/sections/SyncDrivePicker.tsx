import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { Button } from "@/ui/button";
import { StackRow } from "@/features/settings/primitives";

/**
 * 「存到哪个网盘」：OpenList 一个地址下面挂着几个网盘，同步只写进选中的那一个。
 * 群晖这类最上层是共享文件夹的也用它，只是说法换成「文件夹」。
 */
export function SyncDrivePicker({
  openList,
  drives,
  current,
  loading,
  disabled,
  onPick,
  onList,
}: {
  openList: boolean;
  /** null = 还没列过。 */
  drives: string[] | null;
  current: string | null;
  loading: boolean;
  disabled: boolean;
  onPick: (drive: string) => void;
  onList: () => void;
}) {
  const { t } = useTranslation();
  const name = useId();
  const label = t(openList ? "settings.remoteSync.drive.label" : "settings.remoteSync.drive.shareLabel");
  const status =
    drives == null || current
      ? undefined
      : t(drives.length === 0 ? "settings.remoteSync.drive.none" : "settings.remoteSync.drive.unpicked");
  return (
    <StackRow
      label={label}
      hint={t(openList ? "settings.remoteSync.drive.hint" : "settings.remoteSync.drive.shareHint")}
      status={status && <span role="status">{status}</span>}
    >
      <div className="flex flex-wrap items-center gap-2">
        {drives != null && drives.length > 0 && (
          <div role="radiogroup" aria-label={label} className="flex min-w-0 flex-wrap gap-2">
            {drives.map((drive) => (
              // 选中用中性底：这一组的绿色留给「保存」。
              <label
                key={drive}
                title={drive}
                className="relative flex min-h-[32px] min-w-0 max-w-full cursor-pointer items-center rounded-md border border-[var(--border-subtle)] px-3 py-1 text-sm text-[var(--text-normal)] transition-colors hover:bg-[var(--surface-card-hover)] has-[:checked]:border-[var(--border-strong)] has-[:checked]:bg-[var(--surface-card-active)] has-[:checked]:font-medium has-[:checked]:text-[var(--text-strong)] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--focus-ring)]"
              >
                <input
                  type="radio"
                  name={name}
                  className="sr-only"
                  checked={drive === current}
                  disabled={disabled}
                  onChange={() => onPick(drive)}
                />
                <span className="truncate">{drive}</span>
              </label>
            ))}
          </div>
        )}
        <Button size="sm" variant={drives?.length ? "ghost" : "outline"} disabled={disabled} onClick={onList}>
          {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {t(drives?.length ? "settings.remoteSync.drive.relist" : "settings.remoteSync.drive.list")}
        </Button>
      </div>
    </StackRow>
  );
}
