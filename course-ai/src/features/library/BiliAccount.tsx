import { useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { useMutation } from "@tanstack/react-query";
import { Row } from "@/features/settings/primitives";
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
  return (
    <Row
      label={t("biliAccount.title")}
      hint={t("biliAccount.hint")}
      status={
        account.isError || account.data ? (
          <span role="status">{account.isError ? t("biliAccount.failed") : account.data}</span>
        ) : undefined
      }
    >
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button size="sm" variant="ghost" className="ca-touch-44" disabled={account.isPending} onClick={() => account.mutate(true)}>
          {t("biliAccount.logout")}
        </Button>
        <Button size="sm" variant="ghost" className="ca-touch-44" disabled={account.isPending} onClick={() => account.mutate(false)}>
          {t("biliAccount.check")}
        </Button>
        <Button size="sm" variant="outline" className="ca-touch-44" disabled={account.isPending} onClick={() => setLogin(true)}>
          {t("biliAccount.login")}
        </Button>
      </div>
      {login && (
        <BilibiliLoginDialog
          onClose={() => setLogin(false)}
          onLoggedIn={() => {
            setLogin(false);
            account.mutate(false);
          }}
        />
      )}
    </Row>
  );
}
