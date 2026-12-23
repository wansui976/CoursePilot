import { useTranslation } from "react-i18next";
import type { ConceptMastery } from "@/lib/ipc";
import { evidenceRows } from "@/lib/conceptEvidence";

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
      {rows.length === 0 ? (
        <p className="mt-1 text-xs leading-5 text-[var(--text-muted)]">{t("concepts.evidence.none")}</p>
      ) : (
        <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs leading-5 tabular-nums">
          {rows.map((row) => (
            <div key={row.label} className="contents">
              <dt className="text-[var(--text-faint)]">{row.label}</dt>
              <dd className="min-w-0 break-words text-[var(--text-muted)]">{row.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}
