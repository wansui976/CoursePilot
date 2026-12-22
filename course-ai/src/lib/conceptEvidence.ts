import type { TFunction } from "i18next";
import type { ConceptMastery } from "@/lib/ipc";
import { formatRelativeTime } from "@/lib/time";

/** 掌握依据的几行事实（考纲对照展开时每个知识点后面也写这些）。 */
export function evidenceRows(
  mastery: ConceptMastery | undefined,
  t: TFunction,
  language: string,
  now = Date.now(),
): { label: string; value: string }[] {
  const feynman = mastery?.feynman ?? null;
  const cards = mastery?.cards ?? 0;
  const mistakes = mastery?.open_mistakes ?? 0;
  const when = (ms: number) => formatRelativeTime(ms, now, language);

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

  return rows;
}
