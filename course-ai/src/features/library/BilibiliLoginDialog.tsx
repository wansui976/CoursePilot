import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/ui/button";
import { Modal } from "@/ui/dialog";
import { ErrorNote } from "@/ui/ErrorNote";
import { pickBilibiliCookies } from "@/lib/bilibiliCookies";
import { BilibiliQrLogin } from "./BilibiliQrLogin";

/**
 * 单独的「登录 B 站」对话框：扫码登录为主，导入 cookies.txt 兜底。
 * 下载因登录失效失败时从处理队列打开，登录好了由调用方重试。
 */
export function BilibiliLoginDialog({
  onClose,
  onLoggedIn,
}: {
  onClose: () => void;
  onLoggedIn: () => void;
}) {
  const { t } = useTranslation();
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const importFile = async () => {
    if (importing) return;
    setImporting(true);
    setError(null);
    try {
      if (await pickBilibiliCookies()) onLoggedIn();
    } catch (cause) {
      setError(cause);
    } finally {
      setImporting(false);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      locked={importing}
      title={t("bilibiliQrLogin.dialogTitle")}
      titleClassName="mb-3"
    >
      <div className="space-y-3">
        <BilibiliQrLogin onLoggedIn={onLoggedIn} />
        {error != null && <ErrorNote error={error} onRetry={() => void importFile()} />}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button size="sm" variant="outline" disabled={importing} onClick={onClose}>
            {t("bilibiliQrLogin.cancel")}
          </Button>
          <Button size="sm" variant="outline" disabled={importing} onClick={() => void importFile()}>
            {importing ? t("bilibiliQrLogin.importing") : t("bilibiliQrLogin.useCookieFile")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
