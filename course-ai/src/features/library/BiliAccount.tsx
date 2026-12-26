import { useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Row } from "@/features/settings/primitives";
import { Button } from "@/ui/button";
import { ipc } from "@/lib/ipc";
import { clearImportProbeCache } from "@/lib/importProbeCache";
import { BilibiliLoginDialog } from "./BilibiliLoginDialog";

const queryKey = ["bili-account"];

/** B 站课程账号一行：没登录只给「登录」，登录了给「检查」「退出」，失效了给「登录」「退出」。 */
export function BiliAccount() {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [login, setLogin] = useState(false);
  // 只看本机有没有能用的登录凭证，不联网；登录还管不管用点「检查」才问。
  const saved = useQuery({ queryKey, queryFn: () => ipc.tools.hasBilibiliCookies() });
  const account = useMutation({
    mutationFn: async (action: "check" | "logout") => {
      if (action === "logout") {
        await invoke("cmd_bili_logout");
        clearImportProbeCache();
        return "loggedOut" as const;
      }
      const state = await ipc.tools.bilibiliLoginState();
      return state == null ? ("unknown" as const) : state ? ("loggedIn" as const) : ("expired" as const);
    },
    onSettled: () => client.invalidateQueries({ queryKey }),
  });
  const known = saved.data === true;
  const expired = account.data === "expired";
  const status = account.isError
    ? t("biliAccount.failed")
    : account.data
      ? t(`biliAccount.${account.data}`)
      : saved.isPending
        ? undefined
        : t(known ? "biliAccount.saved" : "biliAccount.notLoggedIn");
  return (
    <>
      <Row
        label={t("biliAccount.title")}
        hint={t("biliAccount.hint")}
        status={
          status && (
            <span role="status" className={account.isError || expired ? "text-[var(--status-err)]" : undefined}>
              {status}
            </span>
          )
        }
        layout="inline"
      >
        <div className="flex flex-wrap items-center justify-end gap-1">
          {known && (
            <Button size="sm" variant="ghost" disabled={account.isPending} onClick={() => account.mutate("logout")}>
              {t("biliAccount.logout")}
            </Button>
          )}
          {known && !expired ? (
            <Button size="sm" variant="outline" disabled={account.isPending} onClick={() => account.mutate("check")}>
              {t("biliAccount.check")}
            </Button>
          ) : (
            <Button size="sm" variant="outline" disabled={account.isPending || saved.isPending} onClick={() => setLogin(true)}>
              {t("biliAccount.login")}
            </Button>
          )}
        </div>
      </Row>
      {login && (
        <BilibiliLoginDialog
          onClose={() => setLogin(false)}
          onLoggedIn={() => {
            setLogin(false);
            account.mutate("check");
          }}
        />
      )}
    </>
  );
}
