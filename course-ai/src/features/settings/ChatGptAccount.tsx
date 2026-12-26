import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink, LoaderCircle } from "lucide-react";
import { Button } from "@/ui/button";
import { Switch } from "@/ui/switch";
import { errorText } from "@/lib/errors";
import { ipc } from "@/lib/ipc";
import type { ChatGptAccount as Account, ChatGptLoginMode, ChatGptOverview } from "@/lib/ipc";
import { CHATGPT_USAGE_URL } from "@/lib/errors";
import { AccountLoadError, AccountLoading } from "./llm/AccountState";
import { EditorRow } from "./llm/EditorRow";
import { BrowserLoginWaiting } from "./llm/BrowserLoginWaiting";
import { useBrowserLogin } from "./llm/useBrowserLogin";

/** 后端说「这次登录的是另一个账号」「应用注册对不上」时，给「换个账号登录」。 */
function wantsNewAccount(message: string): boolean {
  return message.includes("换个账号登录");
}

/** 「plus」→「Plus」：ID 令牌里的套餐名是小写的。 */
function planLabel(plan: string): string {
  return plan.charAt(0).toUpperCase() + plan.slice(1);
}

/**
 * 设置 → 大模型里展开的 ChatGPT 套餐配置的几行（OpenAI 官方的「使用 ChatGPT 登录」，后端
 * `llm/chatgpt.rs`）：没登录时一个登录按钮；登录后是账号、套餐授权（没允许时才出现）、
 * 「后台任务也用套餐」三行。登录是整个应用一份（令牌在钥匙串里），几份 ChatGPT 配置共用。
 * 官方接法，不写风险说明；说明收进 ⓘ。
 */
export function ChatGptAccount() {
  const { t } = useTranslation();
  const [overview, setOverview] = useState<ChatGptOverview | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  // 这次打开里刚登录成功：说一句之后扣的是套餐额度。
  const [justSignedIn, setJustSignedIn] = useState(false);
  // 退出时 OpenAI 那边没确认收回授权：提示去 ChatGPT 里移除。
  const [revokeUnconfirmed, setRevokeUnconfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setOverview(await ipc.chatgpt.overview());
      setLoadError(null);
    } catch (error) {
      setLoadError(error);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const signedIn = useCallback(
    async (signed: Account) => {
      setJustSignedIn(signed.planGranted);
      await refresh();
    },
    [refresh],
  );
  const { phase, login: startLogin, cancel: cancelLogin, copyLink } = useBrowserLogin<
    Account,
    [ChatGptLoginMode]
  >(ipc.chatgpt, signedIn);

  function login(mode: ChatGptLoginMode) {
    setActionError(null);
    setRevokeUnconfirmed(false);
    void startLogin(mode);
  }

  async function logout() {
    setBusy(true);
    setActionError(null);
    setJustSignedIn(false);
    try {
      const result = await ipc.chatgpt.logout();
      setRevokeUnconfirmed(!result.revoked);
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  async function setBackground(allowed: boolean) {
    setActionError(null);
    setOverview((current) => (current ? { ...current, background: allowed } : current));
    try {
      await ipc.chatgpt.setBackground(allowed);
    } catch (error) {
      setActionError(errorText(error));
      await refresh();
    }
  }

  const account = overview?.account ?? null;

  const waitingBlock = phase.kind === "waiting" && (
    <BrowserLoginWaiting
      url={phase.url}
      copied={phase.copied}
      onCopy={() => void copyLink(phase.url)}
      onCancel={cancelLogin}
    />
  );

  const errorBlock = phase.kind === "error" && (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 sm:pl-11">
      <p role="alert" className="min-w-[14em] flex-1 text-sm text-[var(--status-err)]">
        {t("browserLogin.failed", { error: phase.message })}
      </p>
      {wantsNewAccount(phase.message) && (
        <Button size="sm" variant="outline" className="ml-auto" onClick={() => login("new_account")}>
          {t("chatgpt.switchAccount")}
        </Button>
      )}
    </div>
  );

  return (
    <>
      {loadError != null && <AccountLoadError error={loadError} onRetry={() => void refresh()} />}
      {!overview && loadError == null && <AccountLoading />}

      {phase.kind === "waiting" ? (
        waitingBlock
      ) : account && phase.kind !== "starting" ? (
        <>
          <EditorRow label={t("chatgpt.account")}>
            <span className="min-w-0 truncate text-sm text-[var(--text-normal)]">
              {account.email ?? t("chatgpt.unnamed")}
            </span>
            {account.planType && (
              <span className="ca-row-tag ml-0 flex-none">{planLabel(account.planType)}</span>
            )}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void logout()}>
              {t("chatgpt.logout")}
            </Button>
          </EditorRow>

          {account.expired ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 sm:pl-11">
              <p role="alert" className="min-w-[14em] flex-1 text-sm text-[var(--status-err)]">
                {t("chatgpt.expired")}
              </p>
              <Button size="sm" variant="outline" className="ml-auto" onClick={() => login("default")}>
                {t("chatgpt.relogin")}
              </Button>
            </div>
          ) : (
            !account.planGranted && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 sm:pl-11">
                <p role="alert" className="min-w-[14em] flex-1 text-sm text-[var(--status-warn)]">
                  {t("chatgpt.noPlan")}
                </p>
                <Button size="sm" variant="outline" className="ml-auto" onClick={() => login("consent")}>
                  {t("chatgpt.grant")}
                </Button>
              </div>
            )
          )}

          {justSignedIn && account.planGranted && (
            <p role="status" className="px-4 py-2.5 text-sm text-[var(--text-muted)] sm:pl-11">
              {t("chatgpt.firstUse")}
            </p>
          )}

          <EditorRow label={t("chatgpt.background")} hint={t("chatgpt.backgroundHint")}>
            <Switch
              aria-label={t("chatgpt.background")}
              checked={Boolean(overview?.background)}
              onCheckedChange={(next) => void setBackground(next)}
            />
          </EditorRow>

          <EditorRow label={t("chatgpt.usage")} hint={t("chatgpt.usageHint")}>
            <Button size="sm" variant="ghost" onClick={() => void openUrl(CHATGPT_USAGE_URL).catch(() => {})}>
              {t("chatgpt.manageUsage")}
              <ExternalLink className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </EditorRow>
        </>
      ) : (
        overview && (
          <>
            <EditorRow label={t("chatgpt.account")} hint={t("chatgpt.signInHint")}>
              <Button
                size="sm"
                variant="outline"
                disabled={phase.kind === "starting"}
                onClick={() => login("default")}
              >
                {phase.kind === "starting" && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                {t("chatgpt.login")}
              </Button>
            </EditorRow>
            {revokeUnconfirmed && (
              <p role="status" className="px-4 py-2.5 text-sm text-[var(--text-muted)] sm:pl-11">
                {t("chatgpt.revokeUnconfirmed")}
              </p>
            )}
          </>
        )
      )}
      {errorBlock}
      {actionError && (
        <p role="alert" className="px-4 py-2.5 text-sm text-[var(--status-err)] sm:pl-11">
          {actionError}
        </p>
      )}
    </>
  );
}
