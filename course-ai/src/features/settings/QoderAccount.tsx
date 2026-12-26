import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { LoaderCircle } from "lucide-react";
import { Button } from "@/ui/button";
import { Select } from "@/ui/select";
import { FIELD } from "@/features/settings/primitives";
import { ipc } from "@/lib/ipc";
import type { QoderAccount as QoderAccountView } from "@/lib/ipc";
import { AccountLoadError, AccountLoading } from "./llm/AccountState";
import { EditorRow } from "./llm/EditorRow";
import { RiskNote } from "./llm/RiskNote";

type Region = "cn" | "global";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** PAT 创建页：国内、国际两个站点的入口不一样。 */
const PAT_URL: Record<Region, string> = {
  cn: "https://qoder.com.cn/account/integrations",
  global: "https://qoder.com/account/integrations",
};

function regionOf(baseUrl: string): Region {
  return baseUrl.includes("qoder.com.cn") ? "cn" : "global";
}

/**
 * 设置 → 大模型里展开的 Qoder 配置的几行：登录前写风险，勾了「我了解」才能用 PAT 登录；
 * 登录后是账号、地区两行。登录状态整个应用一份（PAT 在钥匙串里），几份 Qoder 配置（不同模型）共用。
 * 后端实现见 `llm/qoder.rs`。
 */
export function QoderAccount({
  baseUrl,
  onBaseUrlChange,
}: {
  baseUrl: string;
  onBaseUrlChange: (url: string) => void;
}) {
  const { t } = useTranslation();
  const region = regionOf(baseUrl);
  const [account, setAccount] = useState<QoderAccountView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [token, setToken] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 地址字段藏起来了：地区就是配置里的地址，切换直接改它，否则登录的是国内站、请求却发去国际站。
  function chooseRegion(next: Region) {
    onBaseUrlChange(next === "cn" ? "https://qoder.com.cn" : "https://qoder.com");
  }

  const refresh = useCallback(async () => {
    try {
      setAccount(await ipc.qoder.overview());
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

  async function login() {
    setBusy(true);
    setError(null);
    try {
      const view = await ipc.qoder.login(token.trim(), region);
      setAccount(view);
      setToken("");
    } catch (loginError) {
      setError(errorText(loginError));
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    try {
      await ipc.qoder.logout();
    } finally {
      setError(null);
      await refresh();
    }
  }

  const regionLabel = (value: Region) => (value === "cn" ? t("qoder.regionCn") : t("qoder.regionGlobal"));
  const patId = "qoder-pat";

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
          <EditorRow label={t("qoder.account")}>
            <span className="min-w-0 truncate text-sm text-[var(--text-normal)]">
              {account.name ?? t("qoder.unnamed")}
            </span>
            {account.uidHint && (
              <span className="flex-none font-[family-name:var(--font-mono)] text-xs text-[var(--text-faint)]">
                {account.uidHint}…
              </span>
            )}
            <Button size="sm" variant="ghost" onClick={() => void logout()}>
              {t("qoder.logout")}
            </Button>
          </EditorRow>
          <EditorRow label={t("qoder.region")}>
            <span className="text-sm text-[var(--text-normal)]">
              {t("qoder.accountMeta", {
                region: regionLabel(account.region === "cn" ? "cn" : "global"),
                userType: account.userType || t("qoder.unknownUserType"),
              })}
            </span>
          </EditorRow>
          {account.region !== region && (
            <p role="alert" className="px-4 py-2.5 text-sm text-[var(--status-warn)] sm:pl-11">
              {t("qoder.regionMismatch")}
            </p>
          )}
        </>
      ) : (
        loaded &&
        loadError == null && (
          <>
            <RiskNote
              title={t("qoder.riskTitle")}
              body={t("qoder.risk")}
              acknowledge={t("qoder.acknowledge")}
              acknowledged={acknowledged}
              onAcknowledgedChange={setAcknowledged}
            />
            <EditorRow label={t("qoder.region")} htmlFor="qoder-region" wide>
              <Select
                id="qoder-region"
                value={region}
                onChange={(event) => chooseRegion(event.target.value as Region)}
              >
                <option value="cn">{regionLabel("cn")}</option>
                <option value="global">{regionLabel("global")}</option>
              </Select>
            </EditorRow>
            <EditorRow
              label={t("qoder.pat")}
              htmlFor={patId}
              hint={
                <>
                  {t("qoder.patHint")}{" "}
                  <button
                    type="button"
                    className="text-[var(--text-strong)] underline underline-offset-2"
                    onClick={() => void openUrl(PAT_URL[region]).catch(() => {})}
                  >
                    {t("qoder.openPatPage")}
                  </button>
                </>
              }
              wide
            >
              <div className="flex gap-2">
                <input
                  id={patId}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  className={FIELD}
                  value={token}
                  placeholder="pt-…"
                  onChange={(event) => setToken(event.target.value)}
                />
                <Button
                  size="sm"
                  variant="outline"
                  className="h-auto flex-none"
                  disabled={!acknowledged || busy || token.trim() === ""}
                  onClick={() => void login()}
                >
                  {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                  {t("qoder.login")}
                </Button>
              </div>
            </EditorRow>
          </>
        )
      )}
    </>
  );
}
