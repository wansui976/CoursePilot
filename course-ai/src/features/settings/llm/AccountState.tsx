import { useTranslation } from "react-i18next";
import { ErrorNote } from "@/ui/ErrorNote";
import { Skeleton } from "@/ui/skeleton";

/** 账号登没登录还没读出来：先占一行，读出来下面几行不跳。 */
export function AccountLoading() {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      aria-label={t("common.loading")}
      className="flex min-h-[48px] items-center justify-between gap-4 px-4 py-2 sm:pl-11"
    >
      <Skeleton className="h-3.5 w-16" />
      <Skeleton className="h-3.5 w-32" />
    </div>
  );
}

/** 账号状态没读出来：原因和重试，和别处的报错同一种写法。 */
export function AccountLoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <div className="px-4 py-2.5 sm:pl-11">
      <ErrorNote error={error} onRetry={onRetry} />
    </div>
  );
}
