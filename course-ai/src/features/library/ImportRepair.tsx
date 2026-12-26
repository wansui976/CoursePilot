import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, Wrench } from "lucide-react";
import { useOptionalShell } from "@/app/shell";
import { humanizeError } from "@/lib/errors";
import { ErrorNote } from "@/ui/ErrorNote";
import { repairImport, type RepairTask } from "./repairImport";

// 中性墨色：主题色留给主操作，这里只是报错旁的一个补救办法。
const button = "ca-touch-44 inline-flex items-center gap-1 rounded-md px-2 font-medium text-[var(--text-strong)] hover:bg-[var(--surface-card-hover)] disabled:opacity-60";

// 每次同意只处理当前失败项一次。切换任务、关闭弹窗或手动重试后，丢弃迟到的模型回复。
export function ImportRepair(task: RepairTask) {
  const { t } = useTranslation();
  const shell = useOptionalShell();
  const active = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [result, setResult] = useState<Awaited<ReturnType<typeof repairImport>>>();
  const [failure, setFailure] = useState("");
  useEffect(() => () => active.current?.abort(), []);

  async function run() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setFailure("");
    setResult(undefined);
    try {
      const next = await repairImport(task, controller.signal);
      if (!controller.signal.aborted) setResult(next);
    } catch (error) {
      if (!controller.signal.aborted) setFailure(humanizeError(error));
    } finally {
      if (!controller.signal.aborted) setPending(false);
      active.current = null;
    }
  }

  if (hidden) return null;
  const action = result?.action;
  const settings = action === "storage" || action === "network" || action === "llm" || action === "asr" ? action : null;
  return (
    <div className="my-1 flex min-w-0 flex-wrap items-center gap-x-3 text-xs text-[var(--text-muted)]">
      <span role="status" className="break-words">
        {pending ? t("importRepair.working") : failure || (action ? t(`importRepair.${action}`) : t("importRepair.ask"))}
        {result?.bytes != null && t("importRepair.usage", { mb: Math.ceil(result.bytes / 1048576) })}
      </span>
      {/* 两个按钮一起换行；换到下一行时，图标和上面的字左边对齐。 */}
      <span className="-ml-2 flex flex-none items-center gap-1">
        {settings && shell ? (
          <button type="button" className={button} onClick={() => shell.openSettingsCategory(settings)}>
            {t("importRepair.settings")}
          </button>
        ) : (
          <button type="button" className={button} disabled={pending} onClick={() => void run()}>
            {pending ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" /> : <Wrench aria-hidden="true" className="h-3.5 w-3.5" />}
            {t("importRepair.start")}
          </button>
        )}
        {!pending && (
          <button type="button" className="ca-touch-44 px-2 text-[var(--text-muted)]" onClick={() => setHidden(true)}>
            {t("importRepair.skip")}
          </button>
        )}
      </span>
    </div>
  );
}

export function ImportErrorNote({ className, onRetry, ...task }: RepairTask & { className?: string; onRetry?: () => void }) {
  return (
    // 报错和「让 AI 试着修复」是一件事：包在一起，外面按钮离它们的间距才统一。
    <div className={className}>
      <ErrorNote error={task.error} onRetry={onRetry} />
      <ImportRepair key={String(task.error)} {...task} />
    </div>
  );
}
