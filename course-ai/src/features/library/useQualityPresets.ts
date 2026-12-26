import { useTranslation } from "react-i18next";

export type QualityOption = { value: number | undefined; label: string };

/** 批量下载时的清晰度上限：不填就下能拿到的最高档。 */
export function useQualityPresets(): QualityOption[] {
  const { t } = useTranslation();
  return [
    { value: undefined, label: t("playlistImport.best") },
    { value: 1080, label: "1080P" },
    { value: 720, label: "720P" },
    { value: 480, label: "480P" },
  ];
}
