import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { LoaderCircle } from "lucide-react";
import { Button } from "@/ui/button";
import { FIELD } from "@/features/settings/primitives";
import { ipc } from "@/lib/ipc";
import type { TraeAccount as TraeAccountView } from "@/lib/ipc";
import { AccountLoadError, AccountLoading } from "./llm/AccountState";
import { EditorRow } from "./llm/EditorRow";
import { RiskNote } from "./llm/RiskNote";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatExpiry(seconds: number, language: string): string {
  return new Date(seconds * 1000).toLocaleString(language, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * 设置 → 大模型里展开的 Trae 配置的几行：登录前写风险，勾了「我了解」才能检测本机登录或粘贴凭据；
 * 导入后是账号、登录态两行。登录状态整个应用一份（令牌在钥匙串里），几份 Trae 配置（不同模型）共用。
 * 后端实现见 `llm/trae.rs`。
 */
export function TraeAccount() {
  const { t, i18n } = useTranslation();
  const [account, setAccount] = useState<TraeAccountView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [credential, setCredential] = useState("");
  const [busy, setBusy] = useState<"local" | "json" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [localNote, setLocalNote] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setAccount(await ipc.trae.overview());
      setLoadError(null);
    } catch (loadError) {
      setLoadError(loadError);
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function importLocal() {
    setBusy("local");
    setError(null);
    setLocalNote(null);
    try {
      const view = await ipc.trae.importLocal();
      if (view) {
        setAccount(view);
      } else {
        setLocalNote(t("trae.localNotFound"));
      }
    } catch (importError) {
      setError(errorText(importError));
    } finally {
      setBusy(null);
    }
  }

  async function importJson() {
    setBusy("json");
    setError(null);
    setLocalNote(null);
    try {
      const view = await ipc.trae.importJson(credential.trim());
      setAccount(view);
      setCredential("");
    } catch (importError) {
      setError(errorText(importError));
    } finally {
      setBusy(null);
    }
  }

  async function logout() {
    try {
      await ipc.trae.logout();
    } finally {
      setError(null);
      await refresh();
    }
  }

  const variantLabel = account
    ? t(`trae.variants.${account.variant.replace("-", "_")}`, {
        defaultValue: account.variant,
      })
    : "";

  return (
    <>
      {loadError != null && <AccountLoadError error={loadError} onRetry={() => void refresh()} />}
      {!loaded && <AccountLoading />}
      {error && (
        <p role="alert" className="break-words px-4 py-2.5 text-sm text-[var(--status-err)] sm:pl-11">
          {error}
        </p>
      )}

      {account ? (
        <>
          <EditorRow label={t("trae.account")}>
            <span className="min-w-0 truncate text-sm text-[var(--text-normal)]">
              {account.name ?? t("trae.unnamed")}
            </span>
            {account.uidHint && (
              <span className="flex-none font-[family-name:var(--font-mono)] text-xs text-[var(--text-faint)]">
                {account.uidHint}…
              </span>
            )}
            <Button size="sm" variant="ghost" onClick={() => void logout()}>
              {t("trae.logout")}
            </Button>
          </EditorRow>
          <EditorRow
            label={t("trae.session")}
            hint={account.canRefresh ? t("trae.canRefresh") : t("trae.noRefresh")}
          >
            <span className="text-sm text-[var(--text-normal)]">
              {account.expiresAt && account.expiresAt > 0
                ? t("trae.accountMeta", {
                    variant: variantLabel,
                    expiry: formatExpiry(account.expiresAt, i18n.language),
                  })
                : variantLabel}
            </span>
          </EditorRow>
        </>
      ) : (
        loaded &&
        loadError == null && (
          <>
            <RiskNote
              title={t("trae.riskTitle")}
              body={t("trae.risk")}
              acknowledge={t("trae.acknowledge")}
              acknowledged={acknowledged}
              onAcknowledgedChange={setAcknowledged}
            />
            <EditorRow label={t("trae.local")} hint={t("trae.importLocalHint")}>
              {localNote && (
                <span role="status" className="text-sm text-[var(--status-warn)]">
                  {localNote}
                </span>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={!acknowledged || busy !== null}
                onClick={() => void importLocal()}
              >
                {busy === "local" && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                {t("trae.importLocal")}
              </Button>
            </EditorRow>
            <EditorRow label={t("trae.credential")} htmlFor="trae-credential" hint={t("trae.credentialHint")} wide>
              <div className="flex items-start gap-2">
                <textarea
                  id="trae-credential"
                  rows={2}
                  spellCheck={false}
                  className={`${FIELD.replace("text-sm", "text-xs")} resize-y font-[family-name:var(--font-mono)]`}
                  value={credential}
                  placeholder={t("trae.credentialPlaceholder")}
                  onChange={(event) => setCredential(event.target.value)}
                />
                <Button
                  size="sm"
                  variant="outline"
                  className="flex-none"
                  disabled={!acknowledged || busy !== null || credential.trim() === ""}
                  onClick={() => void importJson()}
                >
                  {busy === "json" && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                  {t("trae.importJson")}
                </Button>
              </div>
            </EditorRow>
          </>
        )
      )}
    </>
  );
}
