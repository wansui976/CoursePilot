import type { TFunction } from "i18next";
import type { ConceptMastery } from "@/lib/ipc";

/** 记忆不低于这个就算「记得牢」；低于就开始褪色、该复习了（与排期的目标保持率同档）。 */
export const LIT_THRESHOLD = 0.85;
/** 掌握度不低于这个才点亮（凭证据算，一次答对只到 75%）。 */
export const MASTERED_THRESHOLD = 0.75;

export type CardState = "lit" | "fading" | "pending" | "locked";

/**
 * 一个知识点的卡面状态：没有任何依据时是剪影（没卡）或待点亮（有卡没复习）；
 * 有依据时掌握度够、记忆也没在褪就点亮，否则褪色、该复习了。
 */
export function cardState(mastery: ConceptMastery | undefined): CardState {
  if (!mastery) return "locked";
  if (mastery.mastery == null) return mastery.cards === 0 ? "locked" : "pending";
  const forgetting = mastery.retention != null && mastery.retention < LIT_THRESHOLD;
  return !forgetting && mastery.mastery >= MASTERED_THRESHOLD ? "lit" : "fading";
}

/** 掌握度的依据，一类一句（复习 8 次，6 次记得 · 做题 3 道，对 2 道 …），没有的那类不写。 */
export function evidenceParts(mastery: ConceptMastery, t: TFunction): string[] {
  const e = mastery.evidence;
  return [
    e.reviews > 0 && t("mastery.reviews", { count: e.reviews, good: e.reviews_good }),
    e.quiz > 0 && t("mastery.quiz", { count: e.quiz, correct: e.quiz_correct }),
    e.explains > 0 && t("mastery.explains", { count: e.explains, clear: e.explains_clear }),
    e.retests > 0 && t("mastery.retests", { count: e.retests, passed: e.retests_passed }),
  ].filter((part): part is string => typeof part === "string");
}

/** 收集册卡片的悬停说明：掌握多少、依据够不够、凭的是什么。 */
export function masteryTitle(mastery: ConceptMastery | undefined, t: TFunction): string | undefined {
  if (mastery?.mastery == null || !mastery.confidence) return undefined;
  const head = t("mastery.summary", {
    percent: Math.round(mastery.mastery * 100),
    confidence: t(`mastery.confidence.${mastery.confidence}`),
  });
  return [head, evidenceParts(mastery, t).join(" · ")].filter(Boolean).join("\n");
}
