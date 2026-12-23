import { useTranslation } from "react-i18next";
import type { ConceptMastery } from "@/lib/ipc";
import { evidenceRows } from "@/lib/conceptEvidence";
import { EvidenceRows } from "@/ui/EvidenceRows";

/**
 * 知识点的「掌握依据」：最近一次费曼复述、复习卡现在还记得多少、还没赢回来的错题、
 * 错题变式做对几道、练习里猜对的和有把握却答错的题。
 * 只写看得见的事实，不合成一个说不清来历的分数；一条依据都没有时说怎么攒。
 */
export function ConceptEvidence({
  mastery,
  now = Date.now(),
}: {
  mastery: ConceptMastery | undefined;
  now?: number;
}) {
  const { t, i18n } = useTranslation();
  const rows = evidenceRows(mastery, t, i18n.language, now);

  return (
    <div className="mt-3 border-t border-[var(--border-subtle)] pt-2.5">
      <p className="text-xs font-medium text-[var(--text-faint)]">{t("concepts.evidence.label")}</p>
      <EvidenceRows rows={rows} none={t("concepts.evidence.none")} />
    </div>
  );
}
