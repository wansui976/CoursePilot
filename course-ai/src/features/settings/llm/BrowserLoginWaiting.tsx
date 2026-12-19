import { useTranslation } from "react-i18next";
import { LoaderCircle } from "lucide-react";
import { Button } from "@/ui/button";

/** 等浏览器那边的几行：在做什么、授权页地址（打不开浏览器时复制）、复制、取消。 */
export function BrowserLoginWaiting({
  url,
  copied,
  onCopy,
  onCancel,
}: {
  url: string;
  copied: boolean;
  onCopy: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1.5 px-4 py-3 text-sm sm:pl-11">
      <p role="status" className="flex items-center gap-1.5 text-[var(--text-normal)]">
        <LoaderCircle className="h-3.5 w-3.5 flex-none animate-spin text-[var(--text-muted)]" />
        {t("browserLogin.waiting")}
      </p>
      <p className="break-all font-[family-name:var(--font-mono)] text-[length:var(--fs-2xs)] text-[var(--text-faint)]">
        {url}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={onCopy}>
          {copied ? t("browserLogin.linkCopied") : t("browserLogin.copyLink")}
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {t("browserLogin.cancel")}
        </Button>
      </div>
    </div>
  );
}
