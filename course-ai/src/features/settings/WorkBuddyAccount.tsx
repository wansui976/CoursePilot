import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { LoaderCircle, TriangleAlert } from "lucide-react";
import { Button } from "@/ui/button";
import { formatCredits } from "@/lib/aiUsageFormat";
import { ipc } from "@/lib/ipc";
import type { WorkBuddyOverview } from "@/lib/ipc";

/** 浏览器里确认登录时隔多久问一次后端。 */
const POLL_MS = 2000;
/** 等这么久还没确认就算了（WorkBuddy 的确认页本身几分钟就过期）。 */
const LOGIN_TIMEOUT_MS = 6 * 60 * 1000;

type Phase =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "waiting"; url: string; copied: boolean }
  | { kind: "error"; message: string };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 设置 → 大模型里 WorkBuddy 配置的那张卡：先写风险，用户勾了「我了解」才能登录；
 * 登录后显示账号、剩余积分和每日签到。登录是整个应用一份（令牌在钥匙串里），
 * 几份 WorkBuddy 配置（不同模型）共用。后端实现见 `llm/workbuddy.rs`。
 */
export function WorkBuddyAccount() {
  const { t, i18n } = useTranslation();
  const [overview, setOverview] = useState<WorkBuddyOverview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [checking, setChecking] = useState(false);
  const [checkinNote, setCheckinNote] = useState<string | null>(null);
  const [checkinError, setCheckinError] = useState<string | null>(null);
  // 当前这一轮登录的编号：取消、卸载、重新开始都会让旧的那轮自己停下。
  const loginRun = useRef(0);

  const refresh = useCallback(async () => {
    try {
      setOverview(await ipc.workbuddy.overview());
      setLoadError(null);
    } catch (error) {
      setLoadError(errorText(error));
    }
  }, []);

  useEffect(() => {
    void refresh();
    return () => {
      loginRun.current += 1;
    };
  }, [refresh]);

  async function login() {
    const run = ++loginRun.current;
    setPhase({ kind: "starting" });
    let start;
    try {
      start = await ipc.workbuddy.loginStart();
    } catch (error) {
      if (run === loginRun.current) setPhase({ kind: "error", message: errorText(error) });
      return;
    }
    if (run !== loginRun.current) return;
    setPhase({ kind: "waiting", url: start.url, copied: false });
    // 打不开浏览器也不要紧：卡上有链接可以复制。
    void openUrl(start.url).catch(() => {});
    const deadline = Date.now() + LOGIN_TIMEOUT_MS;
    while (run === loginRun.current) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      if (run !== loginRun.current) return;
      if (Date.now() > deadline) {
        setPhase({ kind: "error", message: t("workbuddy.loginTimeout") });
        return;
      }
      try {
        const account = await ipc.workbuddy.loginPoll(start.state);
        if (run !== loginRun.current) return;
        if (account) {
          setPhase({ kind: "idle" });
          await refresh();
          return;
        }
      } catch (error) {
        if (run === loginRun.current) setPhase({ kind: "error", message: errorText(error) });
        return;
      }
    }
  }

  function cancelLogin() {
    loginRun.current += 1;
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
    try {
      await ipc.workbuddy.logout();
    } finally {
      setCheckinNote(null);
      setCheckinError(null);
      await refresh();
    }
  }

  async function checkin() {
    setChecking(true);
    setCheckinNote(null);
    setCheckinError(null);
    try {
      const result = await ipc.workbuddy.checkin();
      setCheckinNote(
        result.claimed
          ? t("workbuddy.checkinClaimed", { amount: formatCredits(result.credit, i18n.language) })
          : t("workbuddy.checkinAlready"),
      );
      await refresh();
    } catch (error) {
      setCheckinError(errorText(error));
    } finally {
      setChecking(false);
    }
  }

  const account = overview?.account ?? null;
  const credits = overview?.credits ?? null;
  const status = overview?.checkin ?? null;

  return (
    <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card)] p-3 text-xs">
      <div
        role="note"
        className="flex gap-2 rounded-md bg-[var(--status-warn-bg)] px-2.5 py-2 leading-relaxed text-[var(--text-normal)]"
      >
        <TriangleAlert aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 flex-none text-[var(--status-warn)]" />
        <div className="min-w-0 space-y-1">
          <p className="font-medium text-[var(--status-warn)]">{t("workbuddy.riskTitle")}</p>
          <p>{t("workbuddy.risk")}</p>
        </div>
      </div>

      {loadError && (
        <p role="alert" className="text-[var(--status-err)]">
          {loadError}
        </p>
      )}

      {account ? (
        <>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 flex-1 text-[var(--text-normal)]">
              {t("workbuddy.signedIn", { name: account.nickname ?? t("workbuddy.unnamed") })}
              {account.uidHint && (
                <span className="ml-1.5 font-[family-name:var(--font-mono)] text-[var(--text-faint)]">
                  {account.uidHint}…
                </span>
              )}
            </span>
            <Button size="sm" variant="ghost" onClick={() => void logout()}>
              {t("workbuddy.logout")}
            </Button>
          </div>
          {credits ? (
            <p className="text-[var(--text-muted)]">
              <span className="text-sm font-semibold tabular-nums text-[var(--text-strong)]">
                {t("workbuddy.credits", { amount: formatCredits(credits.remain, i18n.language) })}
              </span>
              {credits.expiresAt && (
                <span className="ml-2">
                  {t("workbuddy.creditsExpire", { date: formatDay(credits.expiresAt, i18n.language) })}
                </span>
              )}
            </p>
          ) : (
            overview?.creditsError && (
              <p className="text-[var(--status-err)]">
                {t("workbuddy.creditsError", { error: overview.creditsError })}
              </p>
            )
          )}
          {status?.active && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0 flex-1 text-[var(--text-muted)]">
                {status.checkedInToday
                  ? t("workbuddy.checkinDone", { count: status.streakDays })
                  : t("workbuddy.checkinAvailable", {
                      amount: formatCredits(status.dailyCredit, i18n.language),
                    })}
              </span>
              {!status.checkedInToday && (
                <Button size="sm" variant="outline" disabled={checking} onClick={() => void checkin()}>
                  {checking && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                  {t("workbuddy.checkin")}
                </Button>
              )}
            </div>
          )}
          {checkinNote && <p role="status" className="text-[var(--status-ok)]">{checkinNote}</p>}
          {checkinError && (
            <p role="alert" className="text-[var(--status-err)]">
              {checkinError}
            </p>
          )}
        </>
      ) : phase.kind === "waiting" ? (
        <div className="space-y-1.5">
          <p role="status" className="flex items-center gap-1.5 text-[var(--text-normal)]">
            <LoaderCircle className="h-3.5 w-3.5 flex-none animate-spin text-[var(--text-muted)]" />
            {t("workbuddy.waiting")}
          </p>
          <p className="break-all font-[family-name:var(--font-mono)] text-[length:var(--fs-2xs)] text-[var(--text-faint)]">
            {phase.url}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => void copyLink(phase.url)}>
              {phase.copied ? t("workbuddy.linkCopied") : t("workbuddy.copyLink")}
            </Button>
            <Button size="sm" variant="ghost" onClick={cancelLogin}>
              {t("workbuddy.cancel")}
            </Button>
          </div>
        </div>
      ) : (
        overview && (
          <div className="space-y-2">
            <label className="flex cursor-pointer items-start gap-2 leading-relaxed text-[var(--text-normal)]">
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(event) => setAcknowledged(event.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 flex-none accent-[var(--accent-text)]"
              />
              {t("workbuddy.acknowledge")}
            </label>
            <Button
              size="sm"
              variant="outline"
              disabled={!acknowledged || phase.kind === "starting"}
              onClick={() => void login()}
            >
              {phase.kind === "starting" && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
              {t("workbuddy.login")}
            </Button>
            {phase.kind === "error" && (
              <p role="alert" className="text-[var(--status-err)]">
                {t("workbuddy.loginFailed", { error: phase.message })}
              </p>
            )}
          </div>
        )
      )}
    </div>
  );
}

/** 「12月20日」/「Dec 20」：到期日按北京时间那天写。 */
function formatDay(iso: string, language: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(language, { month: "short", day: "numeric", timeZone: "Asia/Shanghai" });
}
