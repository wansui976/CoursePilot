import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { LoaderCircle, TriangleAlert } from "lucide-react";
import { Button } from "@/ui/button";
import { Select } from "@/ui/select";
import { ipc } from "@/lib/ipc";
import type { QoderAccount as QoderAccountView } from "@/lib/ipc";

type Region = "cn" | "global";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** PAT 创建页：国内、国际两个站点的入口不一样。 */
const PAT_URL: Record<Region, string> = {
  cn: "https://qoder.com.cn/account/integrations",
  global: "https://qoder.com/account/integrations",
};

/**
 * 设置 → 大模型里 Qoder 配置的那张卡：先写风险，用户勾了「我了解」才能填 PAT。
 * 登录状态整个应用一份（PAT 在钥匙串里），几份 Qoder 配置（不同模型）共用。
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
  const initialRegion: Region = baseUrl.includes("qoder.com.cn") ? "cn" : "global";
  const [account, setAccount] = useState<QoderAccountView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [region, setRegion] = useState<Region>(initialRegion);
  const [token, setToken] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 地址字段被这张卡藏起来了：地区切换必须同步回配置，否则登录的是国内站、请求却发去国际站。
  useEffect(() => {
    setRegion(baseUrl.includes("qoder.com.cn") ? "cn" : "global");
  }, [baseUrl]);

  function chooseRegion(next: Region) {
    setRegion(next);
    onBaseUrlChange(next === "cn" ? "https://qoder.com.cn" : "https://qoder.com");
  }

  const refresh = useCallback(async () => {
    try {
      setAccount(await ipc.qoder.overview());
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

  return (
    <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card)] p-3 text-xs">
      <div
        role="note"
        className="flex gap-2 rounded-md bg-[var(--status-warn-bg)] px-2.5 py-2 leading-relaxed text-[var(--text-normal)]"
      >
        <TriangleAlert aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 flex-none text-[var(--status-warn)]" />
        <div className="min-w-0 space-y-1">
          <p className="font-medium text-[var(--status-warn)]">{t("qoder.riskTitle")}</p>
          <p>{t("qoder.risk")}</p>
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
          {t("qoder.loading")}
        </p>
      ) : account ? (
        <>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 flex-1 text-[var(--text-normal)]">
              {t("qoder.signedIn", { name: account.name ?? t("qoder.unnamed") })}
              {account.uidHint && (
                <span className="ml-1.5 font-[family-name:var(--font-mono)] text-[var(--text-faint)]">
                  {account.uidHint}…
                </span>
              )}
            </span>
            <Button size="sm" variant="ghost" onClick={() => void logout()}>
              {t("qoder.logout")}
            </Button>
          </div>
          <p className="text-[var(--text-muted)]">
            {t("qoder.accountMeta", {
              region: account.region === "cn" ? t("qoder.regionCn") : t("qoder.regionGlobal"),
              userType: account.userType || t("qoder.unknownUserType"),
            })}
          </p>
          {account.region !== region && (
            <p className="text-[var(--status-warn)]">{t("qoder.regionMismatch")}</p>
          )}
        </>
      ) : (
        <div className="space-y-2">
          <label className="block">
            <span className="mb-1 block text-[var(--text-muted)]">{t("qoder.region")}</span>
            <Select
              aria-label={t("qoder.region")}
              value={region}
              onChange={(event) => chooseRegion(event.target.value as Region)}
            >
              <option value="cn">{t("qoder.regionCn")}</option>
              <option value="global">{t("qoder.regionGlobal")}</option>
            </Select>
          </label>
          <label className="block">
            <span className="mb-1 block text-[var(--text-muted)]">{t("qoder.pat")}</span>
            <input
              aria-label={t("qoder.pat")}
              type="password"
              autoComplete="off"
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm text-[var(--text-strong)] outline-none transition placeholder:text-[var(--text-faint)]"
              value={token}
              placeholder="pt-…"
              onChange={(event) => setToken(event.target.value)}
            />
          </label>
          <p className="leading-relaxed text-[var(--text-muted)]">
            {t("qoder.patHint")}{" "}
            <button
              type="button"
              className="text-[var(--accent-text)] underline-offset-2 hover:underline"
              onClick={() => void openUrl(PAT_URL[region]).catch(() => {})}
            >
              {t("qoder.openPatPage")}
            </button>
          </p>
          <label className="flex cursor-pointer items-start gap-2 leading-relaxed text-[var(--text-normal)]">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(event) => setAcknowledged(event.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 flex-none accent-[var(--accent-text)]"
            />
            {t("qoder.acknowledge")}
          </label>
          <Button
            size="sm"
            variant="outline"
            disabled={!acknowledged || busy || token.trim() === ""}
            onClick={() => void login()}
          >
            {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
            {t("qoder.login")}
          </Button>
        </div>
      )}
    </div>
  );
}
