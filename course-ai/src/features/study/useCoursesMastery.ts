import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import type { ConceptMastery } from "@/lib/ipc";
import { queries } from "@/lib/queries";

/** 几门课的掌握依据合成一份，按知识点 id 找。没读全之前 `ready` 是 false。 */
export function useCoursesMastery(courseIds: string[]) {
  return useQueries({
    queries: courseIds.map((courseId) => queries.conceptMastery(courseId)),
    combine,
  });
}

function combine(results: UseQueryResult<ConceptMastery[]>[]) {
  const failed = results.filter((result) => result.isError);
  return {
    byId: new Map(results.flatMap((result) => (result.data ?? []).map((one) => [one.concept_id, one] as const))),
    ready: results.every((result) => result.isSuccess),
    error: failed[0]?.error ?? null,
    retry: () => failed.forEach((result) => void result.refetch()),
  };
}
