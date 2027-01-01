import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { ipc } from "@/lib/ipc";
import { isMobile, shareFile } from "@/lib/mobileFiles";
import { qk } from "@/lib/queryKeys";
import { Button } from "@/ui/button";
import { Modal } from "@/ui/dialog";
import { ErrorNote } from "@/ui/ErrorNote";
import { LoadFailed } from "@/ui/LoadFailed";
import { TextSkeleton } from "@/ui/skeleton";

/** 只打开新建 issue 的页面，不替用户带上任何内容：要不要贴、贴哪一段由用户自己定。 */
const NEW_ISSUE_URL = "https://github.com/wansui976/CoursePilot/issues/new";

/** 只有界面知道的几样，后端拼进「应用」一节。 */
function uiInfo(language: string) {
  return {
    language,
    theme: document.documentElement.dataset.theme ?? "",
    window: `${window.innerWidth}×${window.innerHeight} @${window.devicePixelRatio}x`,
    userAgent: navigator.userAgent,
  };
}

/** 「诊断信息」：先摆出全文给用户看一遍，再复制或存成文件（手机走系统分享）。不会自己发到哪儿去。 */
export function DiagnosticsDialog({ onClose }: { onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const mobile = isMobile();
  const text = useRef<HTMLPreElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [copied, setCopied] = useState(false);
  const [savedFile, setSavedFile] = useState<string | null>(null);
  // 每次打开都重新拼一份：刚出的错要在里面。
  const report = useQuery({
    queryKey: qk.diagnostics(),
    queryFn: () => ipc.app.diagnosticsReport(uiInfo(i18n.language)),
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    setError(null);
    try {
      await navigator.clipboard.writeText(report.data ?? "");
      setCopied(true);
    } catch {
      // 剪贴板不给用：把全文选上，用户自己按复制。
      if (text.current) window.getSelection()?.selectAllChildren(text.current);
      setError(t("diagnostics.copyFailed"));
    }
  };

  const save = async () => {
    if (!report.data) return;
    setBusy(true);
    setError(null);
    setSavedFile(null);
    try {
      if (mobile) {
        await shareFile(await ipc.app.saveDiagnostics(report.data), "text/plain");
        return;
      }
      const name = t("diagnostics.fileName");
      const dest = await saveDialog({
        defaultPath: `${name}.txt`,
        filters: [{ name: t("diagnostics.filterName"), extensions: ["txt"] }],
      });
      if (!dest) return;
      const path = await ipc.app.saveDiagnostics(report.data, dest);
      setSavedFile(path.split(/[\\/]/).pop() || `${name}.txt`);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      locked={busy}
      size="lg"
      title={t("diagnostics.title")}
      description={t("diagnostics.description")}
    >
      {report.data != null ? (
        <pre
          ref={text}
          tabIndex={0}
          aria-label={t("diagnostics.title")}
          className="ca-scrollbar mt-4 h-[46vh] min-h-[180px] select-text overflow-auto whitespace-pre-wrap rounded-md border border-[var(--border-faint)] bg-[var(--surface-card-hover)] px-3 py-2.5 font-mono text-xs leading-relaxed text-[var(--text-normal)] [overflow-wrap:anywhere]"
        >
          {report.data}
        </pre>
      ) : report.isError ? (
        <LoadFailed className="mt-4 h-[46vh]" error={report.error} onRetry={() => void report.refetch()} />
      ) : (
        <TextSkeleton
          lines={9}
          className="mt-4 h-[46vh] min-h-[180px] overflow-hidden rounded-md border border-[var(--border-faint)]"
        />
      )}
      {error != null && <ErrorNote className="mt-3" error={error} />}
      {savedFile && (
        <p role="status" className="ca-t-sm mt-3 text-[var(--text-muted)]">
          {t("diagnostics.saved", { file: savedFile })}
        </p>
      )}
      <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="mr-auto -ml-2 [@media(max-height:500px)]:ml-0"
          onClick={() => void openUrl(NEW_ISSUE_URL).catch(setError)}
        >
          {t("diagnostics.github")}
        </Button>
        <Button type="button" size="sm" disabled={report.data == null} onClick={() => void copy()}>
          {copied ? t("diagnostics.copied") : t("diagnostics.copy")}
        </Button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={busy || report.data == null}
          onClick={() => void save()}
        >
          {mobile ? t("diagnostics.share") : t("diagnostics.save")}
        </Button>
      </div>
    </Modal>
  );
}
