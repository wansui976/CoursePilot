import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { LoaderCircle } from "lucide-react";
import { Button } from "@/ui/button";
import { ipc } from "@/lib/ipc";
import type { OpenRouterLoginKey } from "@/lib/ipc";
import { EditorRow } from "./llm/EditorRow";
import { BrowserLoginWaiting } from "./llm/BrowserLoginWaiting";
import { useBrowserLogin } from "./llm/useBrowserLogin";

/**
 * OpenRouter 配置里「用 OpenRouter 登录」那一行（官方的 OAuth PKCE，后端 `llm/openrouter.rs`）：
 * 在浏览器里授权后 OpenRouter 给这个账号发一把 Key，交给 `onKey` 填进这份配置并保存，之后和
 * 粘贴的 Key 一样。用量记在用户自己的 OpenRouter 余额上。
 */
export function OpenRouterLogin({ onKey }: { onKey: (key: string) => void | Promise<void> }) {
  const { t } = useTranslation();
  const signedIn = useCallback((result: OpenRouterLoginKey) => onKey(result.key), [onKey]);
  const { phase, login, cancel, copyLink } = useBrowserLogin<OpenRouterLoginKey>(ipc.openrouter, signedIn);

  return (
    <>
      {phase.kind === "waiting" ? (
        <BrowserLoginWaiting
          url={phase.url}
          copied={phase.copied}
          onCopy={() => void copyLink(phase.url)}
          onCancel={cancel}
        />
      ) : (
        <EditorRow label={t("openrouter.account")} hint={t("openrouter.signInHint")}>
          <Button
            size="sm"
            variant="outline"
            disabled={phase.kind === "starting"}
            onClick={() => void login()}
          >
            {phase.kind === "starting" && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
            {t("openrouter.login")}
          </Button>
        </EditorRow>
      )}
      {phase.kind === "error" && (
        <p role="alert" className="px-4 py-2.5 text-sm text-[var(--status-err)] sm:pl-11">
          {t("browserLogin.failed", { error: phase.message })}
        </p>
      )}
    </>
  );
}
