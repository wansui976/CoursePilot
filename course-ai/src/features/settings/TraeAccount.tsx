import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { LoaderCircle, TriangleAlert } from "lucide-react";
import { Button } from "@/ui/button";
import { ipc } from "@/lib/ipc";
import type { TraeAccount as TraeAccountView } from "@/lib/ipc";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatExpiry(seconds: number, language: string): string {
  if (!seconds || seconds <= 0) return "";
  return new Date(seconds * 1000).toLocaleString(language, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * 设置 → 大模型里 Trae 配置的那张卡：先写风险，勾了「我了解」才能检测本机登录或粘贴凭据。
 * 登录状态整个应用一份（令牌在钥匙串里），几份 Trae 配置（不同模型）共用。
 * 后端实现见 `llm/trae.rs`。
 */
export function TraeAccount() {
  const { t, i18n } = useTranslation();
  const [account, setAccount] = useState<TraeAccountView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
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
      setLoadError(errorText(loadError));
    } finally {
      setLoading(false);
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
    <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card)] p-3 text-xs">
      <div
        role="note"
        className="flex gap-2 rounded-md bg-[var(--status-warn-bg)] px-2.5 py-2 leading-relaxed text-[var(--text-normal)]"
      >
        <TriangleAlert aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 flex-none text-[var(--status-warn)]" />
        <div className="min-w-0 space-y-1">
          <p className="font-medium text-[var(--status-warn)]">{t("trae.riskTitle")}</p>
          <p>{t("trae.risk")}</p>
        </div>
      </div>

      {(loadError || error) && (
        <p role="alert" className="text-[var(--status-err)]">
          {loadError ?? error}
        </p>
      )}

      {loading ? (
        <p role="status" className="flex items-center gap-1.5 text-[var(--text-muted)]">
          <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
          {t("trae.loading")}
        </p>
      ) : account ? (
        <>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 flex-1 text-[var(--text-normal)]">
              {t("trae.signedIn", { name: account.name ?? t("trae.unnamed") })}
              {account.uidHint && (
                <span className="ml-1.5 font-[family-name:var(--font-mono)] text-[var(--text-faint)]">
                  {account.uidHint}…
                </span>
              )}
            </span>
            <Button size="sm" variant="ghost" onClick={() => void logout()}>
              {t("trae.logout")}
            </Button>
          </div>
          <p className="text-[var(--text-muted)]">
            {t("trae.accountMeta", {
              variant: variantLabel,
              expiry: account.expiresAt
                ? formatExpiry(account.expiresAt, i18n.language)
                : t("trae.expiryUnknown"),
            })}
          </p>
          <p className="leading-relaxed text-[var(--text-muted)]">
            {account.canRefresh ? t("trae.canRefresh") : t("trae.noRefresh")}
          </p>
        </>
      ) : (
        <div className="space-y-2">
          <label className="flex cursor-pointer items-start gap-2 leading-relaxed text-[var(--text-normal)]">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(event) => setAcknowledged(event.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 flex-none accent-[var(--accent-text)]"
            />
            {t("trae.acknowledge")}
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!acknowledged || busy !== null}
              onClick={() => void importLocal()}
            >
              {busy === "local" && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
              {t("trae.importLocal")}
            </Button>
            <span className="text-[var(--text-muted)]">{t("trae.importLocalHint")}</span>
          </div>
          {localNote && <p className="text-[var(--status-warn)]">{localNote}</p>}
          <label className="block">
            <span className="mb-1 block text-[var(--text-muted)]">{t("trae.credential")}</span>
            <textarea
              aria-label={t("trae.credential")}
              rows={3}
              className="w-full resize-y rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 font-[family-name:var(--font-mono)] text-[length:var(--fs-2xs)] text-[var(--text-strong)] outline-none transition placeholder:text-[var(--text-faint)]"
              value={credential}
              placeholder={t("trae.credentialPlaceholder")}
              onChange={(event) => setCredential(event.target.value)}
            />
          </label>
          <p className="leading-relaxed text-[var(--text-muted)]">{t("trae.credentialHint")}</p>
          <Button
            size="sm"
            variant="outline"
            disabled={!acknowledged || busy !== null || credential.trim() === ""}
            onClick={() => void importJson()}
          >
            {busy === "json" && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
            {t("trae.importJson")}
          </Button>
        </div>
      )}
    </div>
  );
}
