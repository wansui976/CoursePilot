import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";

/** 浏览器里登录时隔多久问一次后端。 */
const POLL_MS = 2000;
/** 后端的回调端口开 10 分钟；前端多等几秒，让后端先说出超时的原因。 */
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000 + 15_000;

export type BrowserLoginPhase =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "waiting"; id: string; url: string; copied: boolean }
  | { kind: "error"; message: string };

/** 后端那三个命令：开始（拿授权页和编号）、问结果（还在等是 null）、不等了。 */
export interface BrowserLoginApi<T, A extends unknown[]> {
  loginStart: (...args: A) => Promise<{ id: string; url: string }>;
  loginPoll: (id: string) => Promise<T | null>;
  loginCancel: (id: string) => Promise<void>;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 在浏览器里登录、回调回到本机的那一套（ChatGPT 套餐、Hugging Face、OpenRouter 共用，后端
 * `llm/loopback.rs`）：开始后打开浏览器（打不开也不要紧，卡上有链接可以复制），隔两秒问一次，
 * 超时、取消、卸载都把本机的回调端口关掉。`onSignedIn` 拿到结果后做这一种登录自己的事。
 */
export function useBrowserLogin<T, A extends unknown[] = []>(
  api: BrowserLoginApi<T, A>,
  onSignedIn: (result: T) => void | Promise<void>,
) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<BrowserLoginPhase>({ kind: "idle" });
  // 当前这一轮登录的编号：取消、卸载、重新开始都会让旧的那轮自己停下。
  const loginRun = useRef(0);
  const waitingId = useRef<string | null>(null);
  const onSignedInRef = useRef(onSignedIn);
  useEffect(() => {
    onSignedInRef.current = onSignedIn;
  }, [onSignedIn]);

  useEffect(
    () => () => {
      loginRun.current += 1;
      // 离开设置页就关掉本机的回调端口。
      if (waitingId.current) void api.loginCancel(waitingId.current).catch(() => {});
    },
    [api],
  );

  const login = useCallback(
    async (...args: A) => {
      const run = ++loginRun.current;
      setPhase({ kind: "starting" });
      let start;
      try {
        start = await api.loginStart(...args);
      } catch (error) {
        if (run === loginRun.current) setPhase({ kind: "error", message: errorText(error) });
        return;
      }
      if (run !== loginRun.current) {
        void api.loginCancel(start.id).catch(() => {});
        return;
      }
      waitingId.current = start.id;
      setPhase({ kind: "waiting", id: start.id, url: start.url, copied: false });
      void openUrl(start.url).catch(() => {});
      const deadline = Date.now() + LOGIN_TIMEOUT_MS;
      const finish = (next: BrowserLoginPhase) => {
        if (waitingId.current === start.id) waitingId.current = null;
        setPhase(next);
      };
      while (run === loginRun.current) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        if (run !== loginRun.current) return;
        if (Date.now() > deadline) {
          void api.loginCancel(start.id).catch(() => {});
          finish({ kind: "error", message: t("browserLogin.timeout") });
          return;
        }
        try {
          const result = await api.loginPoll(start.id);
          if (run !== loginRun.current) return;
          if (result) {
            finish({ kind: "idle" });
            await onSignedInRef.current(result);
            return;
          }
        } catch (error) {
          if (run === loginRun.current) finish({ kind: "error", message: errorText(error) });
          return;
        }
      }
    },
    [api, t],
  );

  const cancel = useCallback(() => {
    loginRun.current += 1;
    if (waitingId.current) void api.loginCancel(waitingId.current).catch(() => {});
    waitingId.current = null;
    setPhase({ kind: "idle" });
  }, [api]);

  const copyLink = useCallback(async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setPhase((current) => (current.kind === "waiting" ? { ...current, copied: true } : current));
    } catch {
      // 剪贴板不让写：链接就在卡上，选中复制。
    }
  }, []);

  /** 收起上次登录的报错。 */
  const dismiss = useCallback(() => {
    setPhase((current) => (current.kind === "error" ? { kind: "idle" } : current));
  }, []);

  return { phase, login, cancel, copyLink, dismiss };
}
