import type { ConceptMastery, ConceptRoute } from "@/lib/ipc";
import { WEAK_RETENTION } from "@/lib/mastery";

/** 先修关系查起来方便的样子：每个知识点要先懂哪些、学完能接着学哪些（都按学习顺序排），和它在顺序里排第几。 */
export type RouteIndex = {
  needs: Map<string, string[]>;
  unlocks: Map<string, string[]>;
  step: Map<string, number>;
};

export function buildRouteIndex(route: ConceptRoute | undefined): RouteIndex {
  const step = new Map((route?.order ?? []).map((id, index) => [id, index + 1]));
  const needs = new Map<string, string[]>();
  const unlocks = new Map<string, string[]>();
  for (const [concept, prereq] of route?.edges ?? []) {
    needs.set(concept, [...(needs.get(concept) ?? []), prereq]);
    unlocks.set(prereq, [...(unlocks.get(prereq) ?? []), concept]);
  }
  const rank = (id: string) => step.get(id) ?? Number.MAX_SAFE_INTEGER;
  const byStep = (a: string, b: string) => rank(a) - rank(b);
  for (const list of needs.values()) list.sort(byStep);
  for (const list of unlocks.values()) list.sort(byStep);
  return { needs, unlocks, step };
}

/** 复述讲清过，或者复习过它的卡。 */
export function isStarted(mastery: ConceptMastery | undefined): boolean {
  return mastery?.feynman?.clear === true || (mastery?.reviewed ?? 0) > 0;
}

export type WeakPrerequisite =
  | { id: string; kind: "mistakes"; count: number }
  | { id: string; kind: "recall"; percent: number };

/** 前置里第一个还没掌握牢的：有没赢回来的错题，或复习卡现在平均记得不到七成。只看事实，没依据的不算弱。 */
export function findWeakPrerequisite(
  ids: string[],
  masteryById: Map<string, ConceptMastery>,
): WeakPrerequisite | null {
  for (const id of ids) {
    const mastery = masteryById.get(id);
    if (!mastery) continue;
    if (mastery.open_mistakes > 0) return { id, kind: "mistakes", count: mastery.open_mistakes };
    if (mastery.retention != null && mastery.retention < WEAK_RETENTION) {
      return { id, kind: "recall", percent: Math.round(mastery.retention * 100) };
    }
  }
  return null;
}
