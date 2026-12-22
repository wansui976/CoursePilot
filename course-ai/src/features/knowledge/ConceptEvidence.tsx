import { useTranslation } from "react-i18next";
import type { ConceptMastery } from "@/lib/ipc";
import { formatRelativeTime } from "@/lib/time";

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
  const feynman = mastery?.feynman ?? null;
  const cards = mastery?.cards ?? 0;
  const mistakes = mastery?.open_mistakes ?? 0;
  const when = (ms: number) => formatRelativeTime(ms, now, i18n.language);

  const rows: { label: string; value: string }[] = [];
  if (feynman) {
    const parts = [
      feynman.clear
        ? t("concepts.evidence.feynmanClear", { covered: feynman.covered, total: feynman.total })
        : t("concepts.evidence.feynmanPartial", { covered: feynman.covered, total: feynman.total }),
    ];
    if (feynman.wrong > 0) parts.push(t("concepts.evidence.feynmanWrong", { count: feynman.wrong }));
    if (feynman.asked > 0) parts.push(t("concepts.evidence.feynmanAsked", { count: feynman.asked }));
    parts.push(when(feynman.at));
    rows.push({ label: t("concepts.evidence.feynman"), value: parts.join(" · ") });
  }
  if (cards > 0 && mastery) {
    const parts = [t("concepts.evidence.cardsReviewed", { count: cards, reviewed: mastery.reviewed })];
    if (mastery.retention != null) {
      parts.push(t("concepts.evidence.recall", { percent: Math.round(mastery.retention * 100) }));
    }
    if (mastery.last_reviewed != null) {
      parts.push(t("concepts.evidence.lastReviewed", { when: when(mastery.last_reviewed) }));
    }
    rows.push({ label: t("concepts.evidence.cards"), value: parts.join(" · ") });
  }
  if (mistakes > 0) {
    rows.push({
      label: t("concepts.evidence.mistakes"),
      value: t("concepts.evidence.openMistakes", { count: mistakes }),
    });
  }
  const variants = mastery?.variants ?? 0;
  if (variants > 0) {
    rows.push({
      label: t("concepts.evidence.variants"),
      value: t("concepts.evidence.variantsRight", { right: mastery?.variants_right ?? 0, total: variants }),
    });
  }
  const guessedRight = mastery?.guessed_right ?? 0;
  const sureWrong = mastery?.sure_wrong ?? 0;
  if (guessedRight > 0 || sureWrong > 0) {
    const parts: string[] = [];
    if (guessedRight > 0) parts.push(t("concepts.evidence.guessedRight", { count: guessedRight }));
    if (sureWrong > 0) parts.push(t("concepts.evidence.sureWrong", { count: sureWrong }));
    rows.push({ label: t("concepts.evidence.quiz"), value: parts.join(" · ") });
  }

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
