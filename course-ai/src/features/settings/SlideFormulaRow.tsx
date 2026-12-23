import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Switch } from "@/ui/switch";
import { ipc, type SlideFormulaStatus } from "@/lib/ipc";
import { Row } from "@/features/settings/primitives";
import { humanizeError } from "@/lib/errors";

/**
 * 本地 OCR 认不好公式：像有公式、认成乱码的课件页交给「笔记」那一档配的、能看图的大模型重认，
 * 公式写成 LaTeX。这一行是开关，状态里说清楚现在用哪个模型、为什么用不上。
 */
export function SlideFormulaRow() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<SlideFormulaStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setStatus(await ipc.slides.formulaStatus());
    } catch (err) {
      setError(humanizeError(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function toggle(next: boolean) {
    setError(null);
    setStatus((current) => (current ? { ...current, enabled: next } : current));
    try {
      await ipc.settings.set("slide_formula_vision", next ? "true" : "false");
    } catch (err) {
      setError(humanizeError(err));
    }
    await refresh();
  }

  const line = error
    ? error
    : !status
      ? undefined
      : !status.enabled
        ? t("settings.ocr.formulaOff")
        : !status.model
          ? t("settings.ocr.formulaNoModel")
          : !status.vision
            ? t("settings.ocr.formulaNoVision", { model: status.model })
            : t("settings.ocr.formulaOn", { model: status.model });

  return (
    <Row
      label={t("settings.ocr.formula")}
      hint={t("settings.ocr.formulaHint")}
      status={line}
      htmlFor="slide-formula-vision"
      layout="inline"
    >
      <Switch
        id="slide-formula-vision"
        aria-label={t("settings.ocr.formula")}
        checked={status?.enabled ?? true}
        onCheckedChange={(next) => void toggle(next)}
      />
    </Row>
  );
}
