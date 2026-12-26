import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { humanizeError } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { Button } from "./button";

/**
 * 整页、整块面板都靠它的内容没读出来：和空状态同一种摆法，正中写原因、给「重试」。
 * 还有别的内容可看（只是其中一节没读出来）时用 `ErrorNote`。
 */
export function LoadFailed({
  error,
  onRetry,
  title,
  className,
}: {
  error: unknown;
  onRetry: () => void;
  /** 默认「没读出来」。 */
  title?: string;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  return (
    <div className={cn("flex h-full min-h-[220px] w-full items-center justify-center px-4 py-8", className)}>
      <div role="alert" className="ca-empty-state min-w-0">
        <h2 className="ca-empty-state-title">{title ?? t("errors.loadFailed")}</h2>
        <p className="ca-empty-state-description break-words">{humanizeError(error, i18n.language)}</p>
        <div className="ca-empty-state-action">
          <Button type="button" className="ca-touch-44" onClick={onRetry}>
            <RefreshCw className="h-4 w-4" />
            {t("common.retry")}
          </Button>
        </div>
      </div>
    </div>
  );
}
