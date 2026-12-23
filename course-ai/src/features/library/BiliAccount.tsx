import { useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/ui/button";
import { ipc } from "@/lib/ipc";
import { clearImportProbeCache } from "@/lib/importProbeCache";
import { BilibiliLoginDialog } from "./BilibiliLoginDialog";

export function BiliAccount() {
  const { t } = useTranslation();
  const [login, setLogin] = useState(false);
  const account = useMutation({
    mutationFn: async (logout: boolean) => {
      if (logout) {
        await invoke("cmd_bili_logout");
        clearImportProbeCache();
        return t("biliAccount.loggedOut");
      }
      const state = await ipc.tools.bilibiliLoginState();
      return state == null ? t("biliAccount.unknown") : state ? t("biliAccount.loggedIn") : t("biliAccount.expired");
    },
  });
  return <section className="grid gap-2 p-3 text-sm">
    <strong>{t("biliAccount.title")}</strong>
    <p>{t("biliAccount.hint")}</p>
    <div className="flex flex-wrap gap-2">
      <Button disabled={account.isPending} onClick={() => setLogin(true)}>{t("biliAccount.login")}</Button>
      <Button disabled={account.isPending} onClick={() => account.mutate(false)}>{t("biliAccount.check")}</Button>
      <Button disabled={account.isPending} onClick={() => account.mutate(true)}>{t("biliAccount.logout")}</Button>
    </div>
    <p role="status">{account.isError ? t("biliAccount.failed") : account.data}</p>
    {login && <BilibiliLoginDialog onClose={() => setLogin(false)}
      onLoggedIn={() => { setLogin(false); account.mutate(false); }} />}
  </section>;
}
