import { AlertCircle, RefreshCw, Settings, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { errorFixFor, humanizeError } from "@/lib/errors";
import { useOptionalShell } from "@/app/shell";

const FIX_LABEL = { llm: "errors.fixLlm", asr: "errors.fixAsr", sync: "errors.fixSync" } as const;

/**
 * 统一的错误提示：语义错误色 + role=alert（读屏播报）+ 可选「重试」。
 * 报错是配置问题（没配大模型、语音识别密钥无效）时再给一个「去设置」，直达对应分类。
 */
export function ErrorNote({
  error,
  onRetry,
  onLeave,
  onClose,
  settings,
  className,
}: {
  error: unknown;
  onRetry?: () => void;
  /** 点「去设置」时先做的事：报错在整屏的层里时，不收起来就把设置页挡住了。 */
  onLeave?: () => void;
  /** 给了就多一个「×」：一直摆在主界面上的报错，看过了能收起。 */
  onClose?: () => void;
  /** 知道这条报错该去设置里哪一类处理时直接写明，不按报错文字猜。 */
  settings?: keyof typeof FIX_LABEL;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const shell = useOptionalShell();
  const fix = shell ? (settings ?? errorFixFor(error)) : null;
  return (
    <div
      role="alert"
      data-closable={onClose ? "" : undefined}
      className={`ca-callout err ${className ?? ""}`}
    >
      <AlertCircle className="ca-callout-icon" />
      <span className="min-w-0 flex-1 break-words text-[var(--text-normal)]">
        {humanizeError(error, i18n.language)}
      </span>
      {fix && shell && (
        <button
          type="button"
          onClick={() => {
            onLeave?.();
            shell.openSettingsCategory(fix);
          }}
          className="ca-callout-act"
        >
          <Settings className="h-3 w-3" />
          {t(FIX_LABEL[fix])}
        </button>
      )}
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="ca-callout-act"
        >
          <RefreshCw className="h-3 w-3" />
          {t("common.retry")}
        </button>
      )}
      {onClose && (
        <button type="button" aria-label={t("common.close")} onClick={onClose} className="ca-callout-x">
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}
