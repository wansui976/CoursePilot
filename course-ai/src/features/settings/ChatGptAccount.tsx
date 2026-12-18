import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink, LoaderCircle } from "lucide-react";
import { Button } from "@/ui/button";
import { Switch } from "@/ui/switch";
import { ipc } from "@/lib/ipc";
import type { ChatGptLoginMode, ChatGptOverview } from "@/lib/ipc";
import { CHATGPT_USAGE_URL } from "@/lib/errors";
import { EditorRow } from "./llm/EditorRow";

/** 浏览器里登录时隔多久问一次后端。 */
const POLL_MS = 2000;
/** 后端的回调端口开 10 分钟；前端多等几秒，让后端先说出超时的原因。 */
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000 + 15_000;

type Phase =
  | { kind: "idle" }
  | { kind: "starting"; mode: ChatGptLoginMode }
  | { kind: "waiting"; id: string; url: string; copied: boolean }
  | { kind: "error"; message: string };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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
  const [loadError, setLoadError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  // 这次打开里刚登录成功：说一句之后扣的是套餐额度。
  const [justSignedIn, setJustSignedIn] = useState(false);
  // 退出时 OpenAI 那边没确认收回授权：提示去 ChatGPT 里移除。
  const [revokeUnconfirmed, setRevokeUnconfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // 当前这一轮登录的编号：取消、卸载、重新开始都会让旧的那轮自己停下。
  const loginRun = useRef(0);
  const waitingId = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setOverview(await ipc.chatgpt.overview());
      setLoadError(null);
    } catch (error) {
      setLoadError(errorText(error));
    }
  }, []);

  useEffect(() => {
    void refresh();
    return () => {
      loginRun.current += 1;
      // 离开设置页就关掉本机的回调端口。
      if (waitingId.current) void ipc.chatgpt.loginCancel(waitingId.current).catch(() => {});
    };
  }, [refresh]);

  async function login(mode: ChatGptLoginMode) {
    const run = ++loginRun.current;
    setPhase({ kind: "starting", mode });
    setActionError(null);
    setRevokeUnconfirmed(false);
    let start;
    try {
      start = await ipc.chatgpt.loginStart(mode);
    } catch (error) {
      if (run === loginRun.current) setPhase({ kind: "error", message: errorText(error) });
      return;
    }
    if (run !== loginRun.current) {
      void ipc.chatgpt.loginCancel(start.id).catch(() => {});
      return;
    }
    waitingId.current = start.id;
    setPhase({ kind: "waiting", id: start.id, url: start.url, copied: false });
    // 打不开浏览器也不要紧：卡上有链接可以复制。
    void openUrl(start.url).catch(() => {});
    const deadline = Date.now() + LOGIN_TIMEOUT_MS;
    const finish = (next: Phase) => {
      if (waitingId.current === start.id) waitingId.current = null;
      setPhase(next);
    };
    while (run === loginRun.current) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      if (run !== loginRun.current) return;
      if (Date.now() > deadline) {
        void ipc.chatgpt.loginCancel(start.id).catch(() => {});
        finish({ kind: "error", message: t("chatgpt.loginTimeout") });
        return;
      }
      try {
        const account = await ipc.chatgpt.loginPoll(start.id);
        if (run !== loginRun.current) return;
        if (account) {
          finish({ kind: "idle" });
          setJustSignedIn(account.planGranted);
          await refresh();
          return;
        }
      } catch (error) {
        if (run === loginRun.current) finish({ kind: "error", message: errorText(error) });
        return;
      }
    }
  }

  function cancelLogin() {
    loginRun.current += 1;
    if (phase.kind === "waiting") void ipc.chatgpt.loginCancel(phase.id).catch(() => {});
    waitingId.current = null;
    setPhase({ kind: "idle" });
  }

  async function copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setPhase((current) => (current.kind === "waiting" ? { ...current, copied: true } : current));
    } catch {
      // 剪贴板不让写：链接就在卡上，选中复制。
    }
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
    <div className="space-y-1.5 px-4 py-3 text-sm sm:pl-11">
      <p role="status" className="flex items-center gap-1.5 text-[var(--text-normal)]">
        <LoaderCircle className="h-3.5 w-3.5 flex-none animate-spin text-[var(--text-muted)]" />
        {t("chatgpt.waiting")}
      </p>
      <p className="break-all font-[family-name:var(--font-mono)] text-[length:var(--fs-2xs)] text-[var(--text-faint)]">
        {phase.url}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => void copyLink(phase.url)}>
          {phase.copied ? t("chatgpt.linkCopied") : t("chatgpt.copyLink")}
        </Button>
        <Button size="sm" variant="ghost" onClick={cancelLogin}>
          {t("chatgpt.cancel")}
        </Button>
      </div>
    </div>
  );

  const errorBlock = phase.kind === "error" && (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 sm:pl-11">
      <p role="alert" className="min-w-[14em] flex-1 text-sm text-[var(--status-err)]">
        {t("chatgpt.loginFailed", { error: phase.message })}
      </p>
      {wantsNewAccount(phase.message) && (
        <Button size="sm" variant="outline" className="ml-auto" onClick={() => void login("new_account")}>
          {t("chatgpt.switchAccount")}
        </Button>
      )}
    </div>
  );

  return (
    <>
      {loadError && (
        <p role="alert" className="px-4 py-2.5 text-sm text-[var(--status-err)] sm:pl-11">
          {loadError}
        </p>
      )}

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
              <Button size="sm" variant="outline" className="ml-auto" onClick={() => void login("default")}>
                {t("chatgpt.relogin")}
              </Button>
            </div>
          ) : (
            !account.planGranted && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 sm:pl-11">
                <p role="alert" className="min-w-[14em] flex-1 text-sm text-[var(--status-warn)]">
                  {t("chatgpt.noPlan")}
                </p>
                <Button size="sm" variant="outline" className="ml-auto" onClick={() => void login("consent")}>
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
                onClick={() => void login("default")}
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
