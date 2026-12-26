import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink, LoaderCircle } from "lucide-react";
import { Button } from "@/ui/button";
import { errorText } from "@/lib/errors";
import { ipc } from "@/lib/ipc";
import type { HuggingFaceAccount as Account } from "@/lib/ipc";
import { HUGGINGFACE_BILLING_URL } from "@/lib/llmPresets";
import { AccountLoadError, AccountLoading } from "./llm/AccountState";
import { EditorRow } from "./llm/EditorRow";
import { BrowserLoginWaiting } from "./llm/BrowserLoginWaiting";
import { useBrowserLogin } from "./llm/useBrowserLogin";

/**
 * 设置 → 大模型里展开的 Hugging Face 配置的账号几行（官方的「Sign in with HF」，后端
 * `llm/huggingface.rs`）：没登录时一个登录按钮，下面照旧可以填 Access Token；登录后是账号
 * （PRO 挂小签）和「用量」两行，Key 那一行收起来（`onSignedInChange`）。登录是整个应用一份，
 * 几份 Hugging Face 配置共用。官方接法，不写风险说明；说明收进 ⓘ。
 */
export function HuggingFaceAccount({
  onSignedInChange,
}: {
  onSignedInChange?: (signedIn: boolean) => void;
}) {
  const { t } = useTranslation();
  const [account, setAccount] = useState<Account | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [justSignedIn, setJustSignedIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setAccount(await ipc.huggingface.account());
      setLoadError(null);
    } catch (error) {
      setLoadError(error);
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (loaded) onSignedInChange?.(account !== null);
  }, [account, loaded, onSignedInChange]);

  const signedIn = useCallback(async () => {
    setJustSignedIn(true);
    await refresh();
  }, [refresh]);
  const { phase, login, cancel, copyLink } = useBrowserLogin<Account>(ipc.huggingface, signedIn);

  function startLogin() {
    setActionError(null);
    void login();
  }

  async function logout() {
    setBusy(true);
    setActionError(null);
    setJustSignedIn(false);
    try {
      await ipc.huggingface.logout();
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  const needsRelogin = account !== null && (account.expired || !account.inferenceGranted);

  return (
    <>
      {loadError != null && <AccountLoadError error={loadError} onRetry={() => void refresh()} />}
      {!loaded && <AccountLoading />}

      {phase.kind === "waiting" ? (
        <BrowserLoginWaiting
          url={phase.url}
          copied={phase.copied}
          onCopy={() => void copyLink(phase.url)}
          onCancel={cancel}
        />
      ) : account && phase.kind !== "starting" ? (
        <>
          <EditorRow label={t("huggingface.account")}>
            <span className="min-w-0 truncate text-sm text-[var(--text-normal)]">{account.username}</span>
            {account.isPro && <span className="ca-row-tag ml-0 flex-none">PRO</span>}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void logout()}>
              {t("huggingface.logout")}
            </Button>
          </EditorRow>

          {needsRelogin && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 sm:pl-11">
              <p role="alert" className="min-w-[14em] flex-1 text-sm text-[var(--status-err)]">
                {t("huggingface.expired")}
              </p>
              <Button size="sm" variant="outline" className="ml-auto" onClick={startLogin}>
                {t("huggingface.relogin")}
              </Button>
            </div>
          )}

          {justSignedIn && !needsRelogin && (
            <p role="status" className="px-4 py-2.5 text-sm text-[var(--text-muted)] sm:pl-11">
              {t("huggingface.firstUse")}
            </p>
          )}

          <EditorRow label={t("huggingface.usage")} hint={t("huggingface.usageHint")}>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void openUrl(HUGGINGFACE_BILLING_URL).catch(() => {})}
            >
              {t("huggingface.manageUsage")}
              <ExternalLink className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </EditorRow>
        </>
      ) : (
        loaded &&
        loadError == null && (
          <EditorRow label={t("huggingface.account")} hint={t("huggingface.signInHint")}>
            <Button size="sm" variant="outline" disabled={phase.kind === "starting"} onClick={startLogin}>
              {phase.kind === "starting" && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
              {t("huggingface.login")}
            </Button>
          </EditorRow>
        )
      )}
      {phase.kind === "error" && (
        <p role="alert" className="px-4 py-2.5 text-sm text-[var(--status-err)] sm:pl-11">
          {t("browserLogin.failed", { error: phase.message })}
        </p>
      )}
      {actionError && (
        <p role="alert" className="px-4 py-2.5 text-sm text-[var(--status-err)] sm:pl-11">
          {actionError}
        </p>
      )}
    </>
  );
}
