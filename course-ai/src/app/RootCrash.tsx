import { useState } from "react";
import { useTranslation } from "react-i18next";
import { DiagnosticsDialog } from "@/features/settings/DiagnosticsDialog";
import { Button } from "@/ui/button";
import { AppCrash } from "@/ui/ErrorBoundary";

/** 根路由的兜底页：外壳都出错了就进不了设置，诊断信息从这里也能拿。 */
export function RootCrash({ error, reset }: { error: unknown; reset: () => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <>
      <AppCrash error={error} reset={reset}>
        <Button variant="ghost" onClick={() => setOpen(true)}>
          {t("diagnostics.title")}
        </Button>
      </AppCrash>
      {open && <DiagnosticsDialog onClose={() => setOpen(false)} />}
    </>
  );
}
