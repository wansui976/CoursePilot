import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { CourseKnowledgeGroup } from "@/lib/ipc";
import { cardState } from "@/lib/collection";
import { queries } from "@/lib/queries";
import { MistakeDeck } from "@/features/study/MistakeDeck";
import { ErrorNote } from "@/ui/ErrorNote";
import { Skeleton } from "@/ui/skeleton";

/**
 * 知识点收集册：一门课是一本册子，每个知识点是一张小黑板卡。
 * 点亮（记得牢，粉笔字亮度跟着记忆走）· 褪色（快忘了，贴一张「该复习了」）·
 * 待点亮（有卡还没复习过）· 剪影（还没出过题）。没有积分和等级，奖励就是册子慢慢填满。
 */
export function CollectionBook({
  courseId,
  groups,
  placeholder,
  onOpenConcept,
  onReviewMistakes,
}: {
  courseId: string;
  groups: CourseKnowledgeGroup[];
  /** 这门课的知识点还没读出来、读失败或还没分析过时，摆在册子的位置上（不写成「0 / 0」）。 */
  placeholder?: ReactNode;
  onOpenConcept: (conceptId: string) => void;
  onReviewMistakes: () => void;
}) {
  const { t } = useTranslation();
  const masteryQuery = useQuery({
    ...queries.conceptMastery(courseId),
    retry: false,
  });
  const mastery = masteryQuery.data ?? [];
  const byId = new Map(mastery.map((item) => [item.concept_id, item]));
  const all = groups.flatMap((group) => group.concepts);
  const states = all.map((concept) => cardState(byId.get(concept.id)));
  const lit = states.filter((s) => s === "lit").length;
  const fading = states.filter((s) => s === "fading").length;
  const locked = states.filter((s) => s === "locked").length;

  const mistakes = (
    <MistakeDeck courseId={courseId} onReview={onReviewMistakes} className="ca-mistakes--section ca-book-mistakes" />
  );
  // 掌握情况没读出来时不画册子：每张卡都会画成「还没出过题」，数也全是 0。
  const instead =
    placeholder ??
    (masteryQuery.isPending ? (
      <CollectionSkeleton />
    ) : masteryQuery.isError ? (
      <ErrorNote error={masteryQuery.error} onRetry={() => void masteryQuery.refetch()} />
    ) : null);
  if (instead) {
    return (
      <div className="ca-book">
        {instead}
        {mistakes}
      </div>
    );
  }

  return (
    <div className="ca-book">
      <div className="ca-stats">
        <div className="ca-stat">
          <span className="v">
            {lit}
            <small>/ {all.length}</small>
          </span>
          <span className="k">{t("collection.lit")}</span>
        </div>
        <div className="ca-stat">
          <span className="v">{fading}</span>
          <span className="k">{t("collection.fading")}</span>
        </div>
        <div className="ca-stat">
          <span className="v">{locked}</span>
          <span className="k">{t("collection.locked")}</span>
        </div>
      </div>

      {groups.map((group) => (
        <section key={group.title} className="ca-book-group">
          <div className="ca-section-head">
            <h3>{group.title}</h3>
          </div>
          <div className="ca-book-grid">
            {group.concepts.map((concept) => {
              const info = byId.get(concept.id);
              const state = cardState(info);
              const retention = info?.retention ?? 0;
              return (
                <button
                  key={concept.id}
                  type="button"
                  className={`ca-kcard ${state}`}
                  style={{ "--r": state === "lit" || state === "fading" ? retention : 0.3 } as React.CSSProperties}
                  onClick={() => onOpenConcept(concept.id)}
                  aria-label={`${concept.name}，${t(`collection.state.${state}`)}`}
                >
                  <span className="k">{concept.name}</span>
                  {state === "fading" && <span className="tab">{t("collection.dueTab")}</span>}
                  <span className="m">
                    {state === "locked" ? (
                      t("collection.noCards")
                    ) : state === "pending" ? (
                      t("collection.notReviewed", { count: info?.cards ?? 0 })
                    ) : (
                      <>
                        <i>
                          <b />
                        </i>
                        {Math.round(retention * 100)}%
                      </>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      ))}

      {mistakes}
    </div>
  );
}

/** 册子的骨架：三个数、一节小黑板卡，和读出来之后的位置对得上。 */
export function CollectionSkeleton() {
  const { t } = useTranslation();
  return (
    <div role="status" aria-label={t("common.loading")}>
      <div className="ca-stats" aria-hidden="true">
        {[0, 1, 2].map((index) => (
          <div key={index} className="ca-stat">
            <span className="v items-center">
              <Skeleton className="h-6 w-10" />
            </span>
            <span className="k flex items-center">
              <Skeleton className="h-3 w-12" />
            </span>
          </div>
        ))}
      </div>
      <Skeleton className="mt-7 h-5 w-24" />
      <div className="ca-book-grid mt-4">
        {Array.from({ length: 6 }, (_, index) => (
          <Skeleton key={index} className="h-28 w-full" />
        ))}
      </div>
    </div>
  );
}
