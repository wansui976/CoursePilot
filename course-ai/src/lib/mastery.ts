import type { ConceptMastery } from "@/lib/ipc";

/** 复习卡现在平均记得不到这个，就算没掌握牢（知识点页「先补」和考纲对照共用）。 */
export const WEAK_RETENTION = 0.7;

/** 掌握了：复述讲清过，或者复习卡平均记得七成以上；还有没赢回来的错题就不算。 */
export function isSolid(mastery: ConceptMastery | undefined): boolean {
  if (!mastery || mastery.open_mistakes > 0) return false;
  return (
    mastery.feynman?.clear === true ||
    (mastery.retention != null && mastery.retention >= WEAK_RETENTION)
  );
}

/** 练过：复述过、复习过卡，或者做过它的题（有错题、猜对过、变式做过）。 */
export function isPracticed(mastery: ConceptMastery | undefined): boolean {
  if (!mastery) return false;
  return (
    mastery.feynman != null ||
    mastery.reviewed > 0 ||
    mastery.open_mistakes > 0 ||
    mastery.guessed_right > 0 ||
    mastery.sure_wrong > 0 ||
    mastery.variants > 0
  );
}
