import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { clearImportProbeCache } from "@/lib/importProbeCache";
import { ipc } from "@/lib/ipc";
import type { BilibiliQrTicket } from "@/lib/ipc/types";
import { isMobile } from "@/lib/platform";

type Phase = "loading" | "waiting" | "scanned" | "expired" | "error" | "done";

/** 轮询接口偶尔超时很正常；连着失败这么多次才当真出错，停下来让用户重试。 */
const MAX_POLL_FAILURES = 3;

/**
 * 应用内扫码登录 B 站：显示二维码，每隔 `pollIntervalMs` 查一次扫码状态，
 * 手机上确认后后端把登录凭证存成 cookies 文件，这里调 `onLoggedIn`。
 * 二维码过期（B 站给 180 秒）后显示「刷新二维码」。
 */
export function BilibiliQrLogin({
  onLoggedIn,
  pollIntervalMs = 2000,
}: {
  onLoggedIn: () => void;
  pollIntervalMs?: number;
}) {
  const { t } = useTranslation();
  const [ticket, setTicket] = useState<BilibiliQrTicket | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [error, setError] = useState<unknown>(null);
  // 只认最新一次申请的结果：连点刷新、或开发模式下 effect 跑两遍时，旧的回来直接丢掉。
  const requestRef = useRef(0);
  const onLoggedInRef = useRef(onLoggedIn);
  onLoggedInRef.current = onLoggedIn;

  const start = useCallback(async () => {
    const request = ++requestRef.current;
    setError(null);
    setTicket(null);
    setPhase("loading");
    try {
      const next = await ipc.tools.bilibiliQrStart();
      if (request !== requestRef.current) return;
      if (!next?.qrcodeKey || !next.svg) throw new Error(t("bilibiliQrLogin.badTicket"));
      setTicket(next);
      setPhase("waiting");
    } catch (cause) {
      if (request !== requestRef.current) return;
      setError(cause);
      setPhase("error");
    }
  }, [t]);

  useEffect(() => {
    void start();
  }, [start]);

  useEffect(() => {
    if (!ticket) return;
    let cancelled = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + ticket.expiresInSecs * 1000;
    const tick = async () => {
      if (cancelled) return;
      if (Date.now() >= deadline) {
        setPhase("expired");
        return;
      }
      try {
        const state = await ipc.tools.bilibiliQrPoll(ticket.qrcodeKey);
        if (cancelled) return;
        failures = 0;
        if (state === "loggedIn") {
          setPhase("done");
          clearImportProbeCache();
          onLoggedInRef.current();
          return;
        }
        if (state === "expired") {
          setPhase("expired");
          return;
        }
        setPhase(state === "scanned" ? "scanned" : "waiting");
      } catch (cause) {
        if (cancelled) return;
        failures += 1;
        if (failures >= MAX_POLL_FAILURES) {
          setError(cause);
          setPhase("error");
          return;
        }
      }
      timer = setTimeout(() => void tick(), pollIntervalMs);
    };
    timer = setTimeout(() => void tick(), pollIntervalMs);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [ticket, pollIntervalMs]);

  const statusText =
    phase === "loading"
      ? t("bilibiliQrLogin.loading")
      : phase === "scanned"
        ? t("bilibiliQrLogin.scanned")
        : phase === "expired"
          ? t("bilibiliQrLogin.expired")
          : phase === "done"
            ? t("bilibiliQrLogin.done")
            : phase === "waiting"
              ? t("bilibiliQrLogin.waiting")
              : "";

  return (
    <section
      aria-label={t("bilibiliQrLogin.title")}
      className="rounded-[var(--r-md)] border border-[var(--border-faint)] bg-[var(--surface-card)] p-3"
    >
      <p className="mb-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-strong)]">
        {t("bilibiliQrLogin.title")}
      </p>
      <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
        <div className="relative flex h-44 w-44 flex-none items-center justify-center overflow-hidden rounded-md bg-white">
          {ticket && phase !== "error" ? (
            <img
              src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(ticket.svg)}`}
              alt={t("bilibiliQrLogin.qrAlt")}
              className={`h-full w-full ${phase === "expired" || phase === "done" ? "opacity-20" : ""}`}
            />
          ) : (
            <span className="text-xs text-[var(--text-muted)]">
              {phase === "loading" ? t("bilibiliQrLogin.loading") : ""}
            </span>
          )}
          {phase === "expired" && (
            <Button
              size="sm"
              variant="outline"
              className="absolute"
              onClick={() => void start()}
            >
              <RefreshCw aria-hidden="true" className="mr-1 h-3.5 w-3.5" />
              {t("bilibiliQrLogin.refresh")}
            </Button>
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-2 text-xs leading-relaxed text-[var(--text-muted)]">
          <p
            role="status"
            aria-live="polite"
            className={phase === "scanned" || phase === "done" ? "text-[var(--text-strong)]" : undefined}
          >
            {statusText}
          </p>
          {isMobile() && phase !== "done" && <p>{t("bilibiliQrLogin.mobileHint")}</p>}
          <p className="text-[var(--text-faint)]">{t("bilibiliQrLogin.privacy")}</p>
        </div>
      </div>
      {phase === "error" && (
        <ErrorNote className="mt-2" error={error} onRetry={() => void start()} />
      )}
    </section>
  );
}
