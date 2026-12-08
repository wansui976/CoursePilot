import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ipc, type CourseKnowledgeGroup } from "@/lib/ipc";
import { cardState, masteryTitle } from "@/lib/collection";
import { qk } from "@/lib/queryKeys";
import { MistakeDeck } from "@/features/study/MistakeDeck";

/**
 * 知识点收集册：一门课是一本册子，每个知识点是一张小黑板卡。
 * 点亮（凭证据算的掌握度够、记忆也没在褪，粉笔字亮度跟着掌握度走）·
 * 褪色（还不牢或快忘了，贴一张「该复习了」）· 待点亮（有卡、还没有任何依据）·
 * 剪影（还没出过题）。依据少时进度条画成粉笔虚线，悬停写凭的是什么。
 * 没有积分和等级，奖励就是册子慢慢填满。
 */
export function CollectionBook({
  courseId,
  groups,
  onOpenConcept,
  onReviewMistakes,
}: {
  courseId: string;
  groups: CourseKnowledgeGroup[];
  onOpenConcept: (conceptId: string) => void;
  onReviewMistakes: () => void;
}) {
  const { t } = useTranslation();
  const { data: mastery = [] } = useQuery({
    queryKey: qk.srs.conceptMastery(courseId),
    queryFn: () => ipc.srs.conceptMastery(courseId),
    retry: false,
  });
  const byId = new Map(mastery.map((item) => [item.concept_id, item]));
  const all = groups.flatMap((group) => group.concepts);
  const states = all.map((concept) => cardState(byId.get(concept.id)));
  const lit = states.filter((s) => s === "lit").length;
  const fading = states.filter((s) => s === "fading").length;
  const locked = states.filter((s) => s === "locked").length;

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
              // 粉笔字的亮度跟着掌握度走（凭复习、做题、复述、隔天再考算），不只是记忆。
              const mastery = info?.mastery ?? 0;
              const title = masteryTitle(info, t);
              return (
                <button
                  key={concept.id}
                  type="button"
                  className={`ca-kcard ${state}`}
                  data-confidence={info?.confidence ?? undefined}
                  style={{ "--r": state === "lit" || state === "fading" ? mastery : 0.3 } as React.CSSProperties}
                  onClick={() => onOpenConcept(concept.id)}
                  title={title}
                  aria-label={[concept.name, t(`collection.state.${state}`), title].filter(Boolean).join("，")}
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
                          {/* 依据少时是虚线（有含义的渐变，见 .ca-kcard[data-confidence="low"]）。 */}
                          <b data-allow-gradient={info?.confidence === "low" || undefined} />
                        </i>
                        {Math.round(mastery * 100)}%
                      </>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      ))}

      <MistakeDeck courseId={courseId} onReview={onReviewMistakes} className="ca-book-mistakes" />
    </div>
  );
}
